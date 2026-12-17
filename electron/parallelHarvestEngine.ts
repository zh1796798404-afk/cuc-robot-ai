import { app, BrowserWindow, Notification } from 'electron';
import crypto from 'node:crypto';
import type {
  AppSettings,
  ArticleResult,
  ColumnDef,
  HarvestHistoryItem,
  ParallelBatchResult,
  PluginDetailRule,
  PluginExtractRule,
  PluginFieldRule,
  PluginPaginationRule,
  PluginPreAction,
  PluginRowFilter,
  ScheduleTarget,
  ScheduleWorkerProgress,
  TokenUsage,
  WebHarvesterPlugin,
} from '@shared/types';
import {
  deriveUrlPattern,
  findMatchingPlugins,
  isSameSiteUrl,
  isValidHttpUrl,
  resolvePluginTargetUrl,
  sanitizeUrlPatterns,
  validatePluginPackage,
} from '@shared/pluginSchema';
import {
  isDateColumnDef,
  normalizeDateTime,
  normalizeRowDateColumns,
  pickHigherPrecisionDate,
} from '@shared/dateNormalizer';
import {
  callHarnessStep,
  computeContextBudgets,
  toImageDataUrl,
  type HarnessMessage,
  type HarnessToolDefinition,
} from './aiClient';
import {
  BrowserEngine,
  formatLocalDateYMD,
  normalizeTargetUrl,
  type AiVeilMode,
  type AiVeilStage,
  type InteractiveSnapshotOptions,
  type PageSequenceStep,
} from './browserEngine';
import {
  foldOldSnapshotContent,
  formatCompactSnapshot,
  isSnapshotToolContent,
} from './compactSnapshot';
import type { BrowserTabManager } from './browserTabManager';
import {
  extractDetailFromHtml,
  extractListFromHtml,
  fetchHtmlWithSession,
} from './fastHttpEngine';
import { detectLinkFieldKey } from './harvestOrchestrator';
import { applyRowFilters } from './rowFilter';
import { localStore } from './store';

const DATE_COL_RE = /时间|日期|发布|date|time|publish/i;
const AUTHOR_COL_RE = /作者|来源|发布者|author|byline|source/i;
const LOGIN_URL_RE = /(?:newlogin|passport\.weibo|visitor\.passport|\/login\b|\/signin\b|\/passport\b|captcha|verify)/i;
const ANTIBOT_TEXT_RE =
  /(?:错误码\s*40362|40362|请求存在异常|暂时限制本次访问|访问暂时受限|access\s*denied|just\s*a\s*moment|verify\s+you\s+are\s+human|please\s+enable\s+js|datadome|cloudflare|unusual\s+traffic|请完成安全验证)/i;

function addUsage(a: TokenUsage, b: TokenUsage): TokenUsage {
  return {
    promptTokens: a.promptTokens + (b.promptTokens || 0),
    completionTokens: a.completionTokens + (b.completionTokens || 0),
    totalTokens: a.totalTokens + (b.totalTokens || 0),
    aiCalls: a.aiCalls + (b.aiCalls || 0),
  };
}

function safeJsonParse(raw: string): Record<string, unknown> {
  if (!raw || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/**
 * Extracts explicit POST/ITEM count from prompt while IGNORING comment sub-limits like "热门评论（取top3）"!
 */
function extractRequestedCountFromPrompt(prompt?: string): number | undefined {
  if (!prompt) return undefined;
  // Strip comment/reply count clauses (without eating post-count verbs like "采集30条")
  const cleaned = prompt
    .replace(
      /(?:热门|精选)?(?:评论|热评|回复)(?:[（(][^）)]*[）)]|[^，。,；;\n采抓获]{0,12}?(?:top\s*\d+|前\s*\d+\s*条?|\d+\s*条))/gi,
      ' '
    )
    .replace(/[（(]\s*(?:取|选|保留)?\s*top\s*\d+\s*[）)]/gi, ' ');
  const m = cleaned.match(
    /(?:前|采集|抓取|获取|最多|共|条数)[约大概]?\s*(\d{1,3})\s*(?:条|篇|个|项|则|条微博|条帖子|条新闻|条回答)/i
  );
  if (m?.[1]) {
    const n = Number(m[1]);
    if (Number.isFinite(n) && n >= 1 && n <= 200) return Math.floor(n);
  }
  return undefined;
}

/**
 * Extracts explicit comment limit such as "热门评论（取top3）" -> 3 or "前5条评论" -> 5.
 */
function extractRequestedCommentLimitFromPrompt(prompt?: string): number | undefined {
  if (!prompt) return undefined;
  const m1 = prompt.match(
    /(?:热门|精选)?(?:评论|热评|回复)[^，。,；;\n]{0,18}?(?:top\s*|前\s*|取\s*)(\d{1,2})/i
  );
  if (m1?.[1]) {
    const n = Number(m1[1]);
    if (Number.isFinite(n) && n >= 1 && n <= 50) return Math.floor(n);
  }
  const m2 = prompt.match(/(?:前|取)\s*(\d{1,2})\s*条?(?:热门|精选)?(?:评论|热评)/i);
  if (m2?.[1]) {
    const n = Number(m2[1]);
    if (Number.isFinite(n) && n >= 1 && n <= 50) return Math.floor(n);
  }
  return undefined;
}

function ensureCol(
  columns: ColumnDef[],
  key: string,
  label: string,
  insertBeforeKeys: string[] = []
): void {
  if (columns.some((c) => c.key === key)) return;
  if (insertBeforeKeys.length > 0) {
    const idx = columns.findIndex((c) => insertBeforeKeys.includes(c.key));
    if (idx >= 0) {
      columns.splice(idx, 0, { key, label });
      return;
    }
  }
  columns.push({ key, label });
}

function mergeDetailIntoRow(
  columns: ColumnDef[],
  row: Record<string, string>,
  detailRes: {
    publishedAt?: string;
    author?: string;
    summary?: string;
    markdown?: string;
    commentsText?: string;
  },
  wantSummary: boolean,
  wantComments: boolean,
  explicitDate = false,
  explicitAuthor = false
): void {
  if (detailRes.publishedAt) {
    const existingDateCol = columns.find((c) => isDateColumnDef(c) || DATE_COL_RE.test(`${c.key} ${c.label}`));
    const targetKey = existingDateCol?.key || 'publishedAt';
    if (!existingDateCol) {
      ensureCol(columns, 'publishedAt', '发布时间', ['summary', 'content', 'comments']);
    }
    const existing = String(row[targetKey] || '').trim();
    const linkCol = columns.find((c) => /^(url|link|href|detailurl)$/i.test(c.key));
    const best = pickHigherPrecisionDate({
      existing,
      incoming: detailRes.publishedAt,
      url: linkCol ? row[linkCol.key] : undefined,
    });
    if (best.formatted) {
      row[targetKey] = best.formatted;
    }
  } else if (explicitDate) {
    const existingDateCol = columns.find((c) => isDateColumnDef(c) || DATE_COL_RE.test(`${c.key} ${c.label}`));
    if (!existingDateCol) {
      ensureCol(columns, 'publishedAt', '发布时间', ['summary', 'content', 'comments']);
    }
  }

  if (detailRes.author) {
    const existingAuthorCol = columns.find((c) => AUTHOR_COL_RE.test(`${c.key} ${c.label}`));
    const targetKey = existingAuthorCol?.key || 'author';
    if (!existingAuthorCol) {
      ensureCol(columns, 'author', '作者', ['summary', 'content', 'comments']);
    }
    if (!String(row[targetKey] || '').trim() || explicitAuthor) {
      row[targetKey] = detailRes.author;
    }
  }

  if (wantSummary && detailRes.summary) {
    const summaryCol = columns.find(
      (c) => c.key === 'summary' || /摘要|summary|digest|abstract/i.test(`${c.key} ${c.label}`)
    );
    const sKey = summaryCol?.key || 'summary';
    if (!summaryCol) {
      ensureCol(columns, 'summary', '摘要', ['content', 'comments']);
    }
    row[sKey] = detailRes.summary;
  }

  if (detailRes.markdown) {
    ensureCol(columns, 'content', '正文内容', ['comments']);
    row.content = detailRes.markdown;
  }

  if (wantComments && detailRes.commentsText) {
    ensureCol(columns, 'comments', '评论内容');
    row.comments = detailRes.commentsText;
  }
}

export interface WorkerRuntimeHandle {
  showWindow: () => void;
  hideWindow: () => void;
  isVisible: () => boolean;
  resumeHuman: () => void;
}

interface IsolatedWorkerTab {
  win: BrowserWindow;
  engine: BrowserEngine;
  allowClose: boolean;
  showWindow: (titleOverride?: string) => void;
  hideWindow: () => void;
  isVisible: () => boolean;
}

function createIsolatedWorkerTab(
  title: string,
  onVisibilityChanged?: (visible: boolean) => void
): IsolatedWorkerTab {
  const win = new BrowserWindow({
    show: false,
    title: `cuc robot AI · ${title}`,
    width: 1200,
    height: 820,
    minWidth: 800,
    minHeight: 600,
    backgroundColor: '#FFFFFF',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  const engine = new BrowserEngine();
  engine.attach(win);

  const syncFullBounds = () => {
    if (win.isDestroyed()) return;
    const [w, h] = win.getContentSize();
    engine.setBounds({ x: 0, y: 0, width: Math.max(400, w), height: Math.max(300, h) });
  };
  syncFullBounds();
  // Keep child WebContentsView visible inside this worker window so whenever win.show() is called
  // (by user clicking "查看窗口" or auto-popping on QR/CAPTCHA), the live webpage renders immediately!
  engine.setVisible(true);

  const tab: IsolatedWorkerTab = {
    win,
    engine,
    allowClose: false,
    showWindow: (titleOverride?: string) => {
      if (win.isDestroyed()) return;
      if (titleOverride) {
        win.setTitle(titleOverride);
      }
      syncFullBounds();
      engine.setVisible(true);
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
      onVisibilityChanged?.(true);
    },
    hideWindow: () => {
      if (win.isDestroyed()) return;
      win.hide();
      onVisibilityChanged?.(false);
    },
    isVisible: () => !win.isDestroyed() && win.isVisible(),
  };

  win.on('resize', syncFullBounds);
  win.on('show', () => {
    syncFullBounds();
    onVisibilityChanged?.(true);
  });
  win.on('hide', () => {
    onVisibilityChanged?.(false);
  });
  // If user closes the preview window while worker is still running, hide instead of killing the worker!
  win.on('close', (e) => {
    if (!tab.allowClose) {
      e.preventDefault();
      win.hide();
      onVisibilityChanged?.(false);
    }
  });

  return tab;
}

function destroyIsolatedWorkerTab(tab: IsolatedWorkerTab | null): void {
  if (!tab) return;
  tab.allowClose = true;
  try {
    tab.engine.destroy();
  } catch {
    // Ignore teardown errors
  }
  try {
    if (!tab.win.isDestroyed()) {
      tab.win.destroy();
    }
  } catch {
    // Ignore teardown errors
  }
}

function detectAntiBotBlock(
  url: string,
  snap: {
    candidateLists?: unknown[];
    interactiveElements?: unknown[];
    bodyTextSample?: string;
    obstacleSignals?: {
      hasCaptchaSignal?: boolean;
      visibleTextLength?: number;
    };
  }
): string | null {
  const listCount = snap.candidateLists?.length || 0;
  const body = (snap.bodyTextSample || '').slice(0, 1200);
  const visibleLen = snap.obstacleSignals?.visibleTextLength ?? body.length;
  const hasRealContent = listCount >= 1 && visibleLen >= 450;
  if (hasRealContent) return null;

  if (ANTIBOT_TEXT_RE.test(body)) {
    const match = body.match(ANTIBOT_TEXT_RE);
    return `触发站点风控拦截（${match?.[0] || '反爬验证'}）`;
  }
  if (snap.obstacleSignals?.hasCaptchaSignal) {
    return '触发人机验证拦截';
  }
  if (
    /^https?:\/\//i.test(url) &&
    (snap.interactiveElements?.length || 0) === 0 &&
    listCount === 0 &&
    visibleLen < 120
  ) {
    return '页面返回空白或受限风控页';
  }
  return null;
}

interface WorkerTabDriver {
  kind: 'electron';
  getCurrentUrl: () => string;
  getCurrentTitle: () => string;
  getUserAgent: () => string;
  navigate: (url: string, timeoutMs?: number) => Promise<void>;
  smoothScroll: (times?: number, returnToTop?: boolean) => Promise<void>;
  takeInteractiveSnapshot: (
    opts?: InteractiveSnapshotOptions
  ) => Promise<Awaited<ReturnType<BrowserEngine['takeInteractiveSnapshot']>>>;
  runPageSequence: (
    steps: PageSequenceStep[],
    opts?: {
      returnSnapshot?: boolean;
      snapshotOptions?: InteractiveSnapshotOptions;
      recordPreActions?: boolean;
    }
  ) => Promise<Awaited<ReturnType<BrowserEngine['runPageSequence']>>>;
  captureScreenshotBase64: () => Promise<string | undefined>;
  clickByUid: (uid: string) => Promise<Awaited<ReturnType<BrowserEngine['clickByUid']>>>;
  clickByText: (text: string, selector?: string) => Promise<Awaited<ReturnType<BrowserEngine['clickByText']>>>;
  clickAtPercent: (
    xPercent: number,
    yPercent: number,
    label?: string
  ) => Promise<Awaited<ReturnType<BrowserEngine['clickAtPercent']>>>;
  fillByUid: (uid: string, text: string, submit?: boolean) => Promise<Awaited<ReturnType<BrowserEngine['fillByUid']>>>;
  scrollPage: (
    direction: 'down' | 'up',
    times?: number,
    selector?: string,
    toBottom?: boolean
  ) => Promise<Awaited<ReturnType<BrowserEngine['scrollPage']>>>;
  inspectDom: (opts: {
    selector?: string;
    searchText?: string;
    scrollIntoView?: boolean;
    includeIframes?: boolean;
    maxMatches?: number;
  }) => Promise<Awaited<ReturnType<BrowserEngine['inspectDom']>>>;
  executePluginExtract: (
    rule: PluginExtractRule
  ) => Promise<Awaited<ReturnType<BrowserEngine['executePluginExtract']>>>;
  executePaginationStep: (
    pag: PluginPaginationRule,
    prevCount: number
  ) => Promise<Awaited<ReturnType<BrowserEngine['executePaginationStep']>>>;
  extractDetailArticle: (
    rule?: PluginDetailRule['extract'],
    opts?: { preActions?: PluginPreAction[]; wantSummary?: boolean; wantComments?: boolean }
  ) => Promise<Awaited<ReturnType<BrowserEngine['extractDetailArticle']>>>;
  setAiVeilState: (stage: AiVeilStage, label?: string, progress?: string, mode?: AiVeilMode) => void;
}

function createBrowserEngineTabDriver(engine: BrowserEngine): WorkerTabDriver {
  return {
    kind: 'electron',
    getCurrentUrl: () => engine.getCurrentUrl(),
    getCurrentTitle: () => engine.getCurrentTitle(),
    getUserAgent: () => engine.getUserAgent(),
    navigate: (url, timeoutMs = 16_000) => engine.navigate(url, timeoutMs),
    smoothScroll: (times = 1, returnToTop = true) => engine.smoothScroll(times, returnToTop),
    takeInteractiveSnapshot: (opts) => engine.takeInteractiveSnapshot(opts),
    runPageSequence: (steps, opts) => engine.runPageSequence(steps, opts),
    captureScreenshotBase64: () => engine.captureScreenshotBase64(),
    clickByUid: (uid) => engine.clickByUid(uid),
    clickByText: (text, selector) => engine.clickByText(text, selector),
    clickAtPercent: (xPercent, yPercent, label) => engine.clickAtPercent(xPercent, yPercent, label),
    fillByUid: (uid, text, submit = true) => engine.fillByUid(uid, text, submit),
    scrollPage: (dir, times = 2, selector, toBottom = false) =>
      engine.scrollPage(dir, times, selector, toBottom),
    inspectDom: (opts) => engine.inspectDom(opts),
    executePluginExtract: (rule) => engine.executePluginExtract(rule),
    executePaginationStep: (pag, prevCount) => engine.executePaginationStep(pag, prevCount),
    extractDetailArticle: (rule, opts) => engine.extractDetailArticle(rule, opts),
    setAiVeilState: (stage, label, progress, mode) => {
      if (typeof engine.setAiVeilState === 'function') {
        void engine.setAiVeilState(stage, label, progress, mode).catch(() => {});
      }
    },
  };
}

function detectLoginOrCaptchaObstacle(
  url: string,
  snap: {
    candidateLists?: unknown[];
    bodyTextSample?: string;
    obstacleSignals?: {
      hasPasswordInput?: boolean;
      hasLoginModalText?: boolean;
      hasCaptchaSignal?: boolean;
      visibleTextLength?: number;
      suspiciousKeywords?: string[];
    };
  }
): string | null {
  const sig = snap.obstacleSignals;
  const listCount = snap.candidateLists?.length || 0;
  const body = snap.bodyTextSample || '';
  const visibleLen = sig?.visibleTextLength ?? body.length;
  const hasRealContent = listCount >= 1 && visibleLen >= 450;

  if (sig?.hasCaptchaSignal) {
    return '检测到人机验证/滑块拦截，请在当前标签页中完成验证后点击「我已完成，继续本页」';
  }
  // Visitor/passport interstitial or login URL — ONLY treat as blocking wall if page lacks real content
  // (e.g. weibo.com/newlogin?openLoginLayer=0 already renders real search bar & feed posts!)
  if (LOGIN_URL_RE.test(url) && !hasRealContent) {
    if (/visitor\.passport|passport\.weibo/i.test(url)) {
      return '微博当前停留在访客验证中转页，请在当前标签页中等待跳转或扫码登录后点击「我已完成，继续本页」';
    }
    return '页面跳转到登录或安全验证页，请在当前标签页中完成登录/验证后点击「我已完成，继续本页」';
  }
  if ((sig?.hasPasswordInput || sig?.hasLoginModalText) && !hasRealContent) {
    return '检测到登录/扫码拦截弹窗，请在当前标签页中登录后点击「我已完成，继续本页」';
  }
  if (
    /访客系统|新浪访客|请先登录|扫码登录|安全验证|拖动滑块/i.test(body.slice(0, 600)) &&
    !hasRealContent
  ) {
    return '页面需要扫码登录或安全验证，请在当前标签页中完成后点击「我已完成，继续本页」';
  }
  return null;
}

// ---------------------------------------------------------------------------
// Multi-Step AI Agent Tools for Parallel Worker Tabs
// ---------------------------------------------------------------------------
const WORKER_AGENT_TOOLS: HarnessToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'take_snapshot',
      description:
        '观察当前独立标签页中的网页结构，返回紧凑高密度的页面快照（URL、标题、分组交互控件 uid、列表候选 CandidateLists 及精简 HTML、评论候选与障碍信号），附带截图。支持可选 scope="viewport" 或 scope="subtree" 聚焦局部区域省 Token。',
      parameters: {
        type: 'object',
        properties: {
          include_screenshot: { type: 'boolean' },
          scope: { type: 'string', enum: ['full', 'viewport', 'subtree'] },
          root_selector: { type: 'string' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'run_page_sequence',
      description:
        '【高效批量动作链】在单次调用中顺序执行 1~6 个动作（navigate / fill / click / scroll / wait_selector / wait_ms）并在末尾自动返回最新紧凑快照！适合“输入搜索词回车 + 等待 + 观察结果”或“点频道 Tab + 滚动 + 观察”，将多轮往返压缩为 1 轮。',
      parameters: {
        type: 'object',
        properties: {
          steps: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                action: {
                  type: 'string',
                  enum: ['navigate', 'fill', 'click', 'scroll', 'wait_selector', 'wait_ms'],
                },
                url: { type: 'string' },
                uid: { type: 'string' },
                text: { type: 'string' },
                selector: { type: 'string' },
                label: { type: 'string' },
                submit: { type: 'boolean' },
                direction: { type: 'string', enum: ['down', 'up'] },
                times: { type: 'integer' },
                to_bottom: { type: 'boolean' },
                timeout_ms: { type: 'integer' },
                ms: { type: 'integer' },
              },
              required: ['action'],
            },
          },
          return_snapshot: { type: 'boolean' },
          include_screenshot: { type: 'boolean' },
        },
        required: ['steps'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'navigate',
      description: '在当前独立标签页打开指定网址。',
      parameters: {
        type: 'object',
        properties: { url: { type: 'string' } },
        required: ['url'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'click_element',
      description: '点击页面上的频道、搜索按钮、展开按钮或任意元素（优先传 uid，也可传 text 或 selector）。',
      parameters: {
        type: 'object',
        properties: {
          uid: { type: 'string' },
          text: { type: 'string' },
          selector: { type: 'string' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'type_text',
      description: '在搜索框或输入框中输入文本（可选自动回车提交）。',
      parameters: {
        type: 'object',
        properties: {
          uid: { type: 'string' },
          text: { type: 'string' },
          submit: { type: 'boolean' },
        },
        required: ['uid', 'text'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'scroll_page',
      description: '滚动当前页面或指定容器以触发懒加载或查看更多内容。',
      parameters: {
        type: 'object',
        properties: {
          direction: { type: 'string', enum: ['down', 'up'] },
          times: { type: 'integer' },
          selector: { type: 'string' },
          to_bottom: { type: 'boolean' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'inspect_dom',
      description:
        '【高级 DOM 放大镜探针】深入穿透检查指定 CSS 选择器或关键词命中的真实 DOM、Shadow DOM、同源 iframe 及可滚动祖先容器，用于排查空结果、正文容器、评论容器和精确字段选择器。',
      parameters: {
        type: 'object',
        properties: {
          selector: { type: 'string', description: '待探测的 CSS 选择器' },
          search_text: { type: 'string', description: '按页面可见文本关键词定位对应 DOM 节点' },
          scroll_into_view: { type: 'boolean', description: '是否先滚动触发懒加载再探测（默认 true）' },
          include_iframes: { type: 'boolean', description: '是否列出并穿透检查同源 iframe（默认 true）' },
          max_matches: { type: 'integer', description: '最多返回命中节点数（默认 4，最大 8）' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'click_visual_point',
      description:
        '【视觉坐标兜底点击】当某个普通非标准按钮/Tab/展开控件没有 uid 且无法用 click_element 命中时，根据截图中的相对百分比坐标 (0-100) 点击。严禁用于点击人机验证码/滑块——遇到验证必须调 ask_human！',
      parameters: {
        type: 'object',
        properties: {
          x_percent: { type: 'number', description: '目标水平位置百分比 (0-100)' },
          y_percent: { type: 'number', description: '目标垂直位置百分比 (0-100)' },
          label: { type: 'string', description: '点击目标简短说明' },
        },
        required: ['x_percent', 'y_percent'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'ask_human',
      description:
        '【极其重要】当遇到需要扫码登录、账号密码登录、微博访客验证、人机滑块/验证码拦截时，立刻调用此工具！系统会在主窗口标签栏将当前标签页亮起琥珀提醒并显示「我已完成，继续本页」按钮，等用户完成后自动继续执行后续采集。',
      parameters: {
        type: 'object',
        properties: {
          reason: { type: 'string', description: '明确告诉用户需要在本标签页中完成什么操作' },
        },
        required: ['reason'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'extract_list',
      description:
        '使用声明式 CSS 选择器提取当前列表页数据（支持翻页 pagination_type="click"|"scroll" 与精准条数 max_items）。',
      parameters: {
        type: 'object',
        properties: {
          site_title: { type: 'string' },
          item_selector: { type: 'string' },
          fields: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                key: { type: 'string' },
                label: { type: 'string' },
                selector: { type: 'string' },
                attr: { type: 'string', enum: ['text', 'href', 'src', 'title', 'datetime'] },
                transform: {
                  type: 'string',
                  enum: ['trim', 'number', 'absolute_url', 'collapse_whitespace'],
                },
              },
              required: ['key', 'label', 'selector'],
            },
          },
          max_items: { type: 'integer', description: '目标最大条数（按用户需求如 10 / 20 / 30）' },
          max_pages: { type: 'integer', description: '最多翻页/滚动次数（1-5）' },
          pagination_type: { type: 'string', enum: ['none', 'click', 'scroll'] },
          next_selector: { type: 'string' },
          row_filters: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                field: { type: 'string' },
                operator: {
                  type: 'string',
                  enum: ['is_today', 'includes', 'not_includes', 'not_empty', 'regex'],
                },
                value: { type: 'string' },
              },
              required: ['field', 'operator'],
            },
          },
        },
        required: ['item_selector', 'fields'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'open_and_inspect_detail',
      description:
        '【批量抓正文前推荐步骤】打开已提取列表中第 row_index 条（默认 0，即第 1 篇）的详情页并自动观察结构，返回正文候选 articleCandidate、展开按钮 expandButtons、评论区 commentsCandidate 与滚动容器，以便为 batch_extract_details 传入精准的 content_selector / date_selector / expand_button_text / remove_selectors！',
      parameters: {
        type: 'object',
        properties: {
          row_index: { type: 'integer', description: '要检视的行下标（从 0 开始，默认 0）' },
          link_field_key: { type: 'string', description: '可选：指定链接列 key' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'batch_extract_details',
      description:
        '对已提取列表的每条详情链接，先自动尝试 L1 极速 HTTP（无评论/无前置点击时）并无缝降级 L3 真实标签页，批量零 Token 抓取详情正文、发布时间、作者、摘要和热门评论。',
      parameters: {
        type: 'object',
        properties: {
          link_field_key: { type: 'string' },
          max_items: { type: 'integer' },
          want_summary: { type: 'boolean' },
          want_comments: { type: 'boolean' },
          content_selector: { type: 'string' },
          summary_selector: { type: 'string' },
          date_selector: { type: 'string' },
          author_selector: { type: 'string' },
          expand_button_text: { type: 'string', description: '进入详情页后需自动点击展开的按钮文案（如「展开全文」「查看完整摘要」）' },
          expand_selector: { type: 'string', description: '展开按钮 CSS 选择器' },
          remove_selectors: {
            type: 'array',
            items: { type: 'string' },
            description: '提取正文前需移除的广告/相关推荐/页脚噪声选择器列表',
          },
          comment_container_selector: { type: 'string' },
          comment_item_selector: { type: 'string' },
          comment_scroll_selector: { type: 'string' },
          expand_replies_selector: { type: 'string' },
          max_comments: { type: 'integer' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'extract_single_article',
      description: '当当前页面本身是单篇文章/帖子详情页时直接提取标题、时间、正文与评论。',
      parameters: {
        type: 'object',
        properties: {
          site_title: { type: 'string' },
          content_selector: { type: 'string' },
          date_selector: { type: 'string' },
          want_summary: { type: 'boolean' },
          want_comments: { type: 'boolean' },
          max_comments: { type: 'integer' },
        },
      },
    },
  },
];

function compactOldWorkerSnapshots(messages: HarnessMessage[], keepLatest = 1): HarnessMessage[] {
  const idxs: number[] = [];
  messages.forEach((m, idx) => {
    if (m.role === 'tool' && typeof m.content === 'string' && isSnapshotToolContent(m.content)) {
      idxs.push(idx);
    }
  });
  if (idxs.length <= keepLatest) return messages;
  const keep = new Set(idxs.slice(-keepLatest));
  return messages.map((m, idx) =>
    m.role === 'tool' && idxs.includes(idx) && !keep.has(idx)
      ? { ...m, content: foldOldSnapshotContent(typeof m.content === 'string' ? m.content : '') }
      : m
  );
}

function pruneOldWorkerScreenshots(messages: HarnessMessage[], maxImages = 2): HarnessMessage[] {
  const idxs: number[] = [];
  messages.forEach((m, idx) => {
    if (
      m.role === 'user' &&
      Array.isArray(m.content) &&
      m.content.some((p) => p && typeof p === 'object' && p.type === 'image_url')
    ) {
      idxs.push(idx);
    }
  });
  if (idxs.length <= maxImages) return messages;
  const keep = new Set(idxs.slice(-maxImages));
  return messages.map((m, idx) => {
    if (m.role !== 'user' || !Array.isArray(m.content) || keep.has(idx)) return m;
    const textOnly = m.content
      .filter((p) => p && typeof p === 'object' && p.type === 'text' && typeof p.text === 'string')
      .map((p) => String(p.text))
      .join('\n');
    return { role: 'user', content: textOnly || '（较早截图已省略）' };
  });
}

async function runWorkerAiAgentLoop(params: {
  initialDriver: WorkerTabDriver;
  target: ScheduleTarget;
  targetUrl: string;
  maxItemsLimit: number;
  commentLimit?: number;
  wantDetail: boolean;
  settings: AppSettings;
  signal?: AbortSignal;
  checkAborted: () => boolean;
  updateStage: (stage: string, extra?: Partial<ScheduleWorkerProgress>) => void;
  pushLog: (entry: string) => void;
  pauseForHuman: (reason: string) => Promise<boolean>;
}): Promise<{
  title: string;
  pageType: 'list' | 'article';
  columns: ColumnDef[];
  rows: Record<string, string>[];
  article?: ArticleResult;
  draftPlugin?: WebHarvesterPlugin;
  tokenUsage: TokenUsage;
  detailCount: number;
  aiSummaryNote: string;
}> {
  const {
    target,
    targetUrl,
    maxItemsLimit,
    commentLimit,
    wantDetail,
    settings,
    signal,
    checkAborted,
    updateStage,
    pushLog,
    pauseForHuman,
  } = params;

  const driver: WorkerTabDriver = params.initialDriver;

  let title = target.label || targetUrl;
  let pageType: 'list' | 'article' = 'list';
  let columns: ColumnDef[] = [];
  let rows: Record<string, string>[] = [];
  let article: ArticleResult | undefined;
  let detailCount = 0;
  let aiSummaryNote = '';
  let lastExtractRule: PluginExtractRule | undefined;
  let lastPaginationRule: PluginPaginationRule | undefined;
  let lastDetailRule: PluginDetailRule | undefined;
  const recordedPreActions: PluginPreAction[] = [];
  let resolvedListUrl = targetUrl;
  let tokenUsage: TokenUsage = {
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    aiCalls: 0,
  };

  const countFilledDetails = () =>
    rows.filter((r) => String(r.content || '').trim().length > 0).length;

  // Immediate anti-bot & obstacle check right after initial page load
  driver.setAiVeilState('observe', '正在观察页面', '结构解析');
  updateStage('观察页面结构与风控状态...');
  let initialSnap = await driver.takeInteractiveSnapshot();

  const antiBotReason = detectAntiBotBlock(initialSnap.url || targetUrl, initialSnap);
  const initialObstacle =
    detectLoginOrCaptchaObstacle(initialSnap.url || targetUrl, initialSnap) ||
    (antiBotReason
      ? `${antiBotReason}，请在弹出窗口中登录或完成安全验证后点击「我已完成，继续采集」`
      : null);
  if (initialObstacle && !checkAborted()) {
    pushLog(`触发登录/验证拦截：${initialObstacle.slice(0, 40)}`);
    const resumed = await pauseForHuman(initialObstacle);
    if (!resumed || checkAborted()) {
      return {
        title,
        pageType,
        columns,
        rows,
        tokenUsage,
        detailCount,
        aiSummaryNote: '等待扫码/验证时已停止',
      };
    }
    pushLog('用户已完成协助，继续采集');
    updateStage('已继续，重新观察登录后页面...');
    initialSnap = await driver.takeInteractiveSnapshot();
  }

  const promptText =
    (target.prompt || '').trim() ||
    `采集当前页面的核心列表或正文内容，最多 ${maxItemsLimit} 条`;
  const promptWithoutCounts = promptText.replace(
    /(?:评论|回复|留言)数量?|(?:comment|reply|replies)\s*counts?|number\s+of\s+comments?/gi,
    ' '
  );
  const wantCommentsInPrompt = /评论|热评|回复|comment/i.test(promptWithoutCounts);
  const effectiveCommentLimit = commentLimit || 10;

  const systemPrompt = `你是运行在主窗口独立并发标签页中的全功能自主浏览器采集 Agent（与单页主 Harness 同等能力）。
今天本地日期：${formatLocalDateYMD(new Date())}
当前引擎：主窗口内置独立原生浏览器标签页
目标网址：${targetUrl}
用户采集需求：${promptText}
期望帖子/新闻条数：${maxItemsLimit} 条${wantDetail ? '（用户要求含正文：列表拿到后优先调 open_and_inspect_detail(0) 摸清正文/时间/展开控件结构，再调 batch_extract_details 补齐全部正文！）' : ''}${
    wantCommentsInPrompt ? `（用户要求采集热门评论，每篇取前 ${effectiveCommentLimit} 条，请先 open_and_inspect_detail(0) 查清评论容器再调用 batch_extract_details(want_comments: true, max_comments: ${effectiveCommentLimit})）` : ''
  }

核心工作法则：
1. **遇到任何登录页、扫码弹窗、访客验证页、人机滑块/验证码**：立刻调用 \`ask_human(reason)\` 让用户直接在本标签页操作并点「我已完成，继续本页」，完成后再 \`take_snapshot\` 继续，**绝不空手返回 0 条**！严禁用 \`click_visual_point\` 点击验证码！
2. **需要搜索关键词/切频道/点「资讯」等 Tab 时**：**优先使用 \`run_page_sequence\`（如 \`fill + wait_ms\` 自动附带最新快照一步完成）或在当前搜索框用 \`type_text\` 真实输入并回车搜索**（严禁凭空猜拼 \`/search/关键词\` 网址直跳——现代 SPA 站直跳拼 URL 经常返回空页或报错！），再用 \`click_element\`（或必要时 \`click_visual_point\`）点目标 Tab。
3. **严格遵守条数与防覆盖铁律**：
   - 调用 \`extract_list\` 时传 \`max_items: ${maxItemsLimit}\`（注意「热门评论取 top3」是评论条数，**不是**帖子条数！帖子条数必须按 ${maxItemsLimit} 条采集！）。
   - 需要详情正文/评论时，建议先 \`open_and_inspect_detail(0)\` 检查第 1 篇详情页的 \`articleCandidate\` / \`expandButtons\` / \`commentsCandidate\`，再调用 \`batch_extract_details\`（支持 \`expand_button_text\` / \`remove_selectors\` / L1 极速自动降级 L3）。
   - 若已调用 \`extract_list\` 获取多条列表，**严禁再调用 \`extract_single_article\`**（会覆盖列表！），也**严禁在详情页检视后再次调用 \`extract_list\`** 覆盖主列表！
   - 调用 \`batch_extract_details\` 成功补齐正文/评论后，**严禁再重新调用 \`extract_list\`**（会清空正文！），直接简洁总结即可！
4. 如遇选择器空命中或 iframe/Shadow DOM 嵌套，先调 \`inspect_dom(include_iframes=true, scroll_into_view=true)\` 精准定位；同一失败调用不要重复超过 1 次，拿到合格数据后用简洁中文总结（禁用 Emoji）。`;

  const harnessMessages: HarnessMessage[] = [
    { role: 'system', content: systemPrompt },
    {
      role: 'user',
      content: `我已在当前独立标签页打开 ${initialSnap.url || targetUrl}（标题：${initialSnap.title || '无'}）。请直接开始执行任务：${promptText}\n\n${formatCompactSnapshot(
        initialSnap,
        {
          maxInteractive: 58,
          maxLists: 6,
          maxPagination: 4,
          maxBodyChars: 1400,
        }
      )}`,
    },
  ];

  if (settings.useVision) {
    const shot = await driver.captureScreenshotBase64();
    if (shot) {
      harnessMessages.push({
        role: 'user',
        content: [
          { type: 'text', text: '当前独立标签页实时截图：' },
          { type: 'image_url', image_url: { url: toImageDataUrl(shot) } },
        ],
      });
    }
  }

  const failureCounts = new Map<string, number>();
  const MAX_STEPS = 16;
  let workerInspectDomCalls = 0;
  let workerBatchDetailCalls = 0;
  let workerDeliveryGuardUsed = false;
  let enteredDetailInspection = false;

  const ctxBudgets = computeContextBudgets(settings.contextWindowTokens);

  for (let step = 0; step < MAX_STEPS; step += 1) {
    if (checkAborted()) break;
    updateStage(`AI 第 ${step + 1} 步思考与规划...`, { tokenUsed: tokenUsage.totalTokens });

    const compacted = pruneOldWorkerScreenshots(
      compactOldWorkerSnapshots(harnessMessages, ctxBudgets.maxSnapshots),
      ctxBudgets.maxScreenshots
    );
    let stepRes;
    try {
      stepRes = await callHarnessStep({
        settings,
        messages: compacted,
        tools: WORKER_AGENT_TOOLS,
        signal,
      });
    } catch (stepErr) {
      if (checkAborted() || (stepErr instanceof Error && stepErr.message === 'USER_ABORTED')) {
        break;
      }
      throw stepErr;
    }
    tokenUsage = addUsage(tokenUsage, stepRes.usage);
    updateStage(`AI 第 ${step + 1} 步执行中...`, { tokenUsed: tokenUsage.totalTokens });

    harnessMessages.push(stepRes.assistantMessage);
    const toolCalls = stepRes.assistantMessage.tool_calls || [];

    if (toolCalls.length === 0) {
      // Pre-Delivery Deterministic Guard for parallel worker (max 1 intervention)
      const filledDetails = countFilledDetails();
      const filledComments = rows.filter((r) => String(r.comments || '').trim().length > 5).length;
      if (!workerDeliveryGuardUsed && step < MAX_STEPS - 2 && !checkAborted()) {
        if ((wantDetail || wantCommentsInPrompt) && rows.length > 0 && workerBatchDetailCalls === 0 && filledDetails === 0) {
          workerDeliveryGuardUsed = true;
          pushLog('交付前自检：已采列表但未抓正文/评论，自动补齐');
          harnessMessages.push({
            role: 'user',
            content: `【交付自检守卫】你已采到 ${rows.length} 条列表，但尚未调用 batch_extract_details 补齐正文${wantCommentsInPrompt ? `与前 ${effectiveCommentLimit} 条热门评论` : ''}。请立刻调用 batch_extract_details(max_items: ${Math.min(rows.length, maxItemsLimit)}${wantCommentsInPrompt ? `, want_comments: true, max_comments: ${effectiveCommentLimit}` : ''}) 后再总结！`,
          });
          continue;
        }
        if (wantCommentsInPrompt && rows.length > 0 && filledComments === 0 && workerInspectDomCalls === 0) {
          workerDeliveryGuardUsed = true;
          pushLog('交付前自检：评论 0 条，自动触发 DOM 排查');
          harnessMessages.push({
            role: 'user',
            content: `【交付自检守卫】用户要求采集热门评论（top${effectiveCommentLimit}），当前评论为 0 条。请先打开第 1 篇详情页调用 inspect_dom(search_text="评论", scroll_into_view=true) 排查评论区选择器后再重试 batch_extract_details，或确认无评论再汇报。`,
          });
          continue;
        }
        if (rows.length === 0 && !article?.markdown && workerInspectDomCalls === 0) {
          workerDeliveryGuardUsed = true;
          pushLog('交付前自检：当前 0 条数据，自动触发 DOM 排查');
          harnessMessages.push({
            role: 'user',
            content:
              '【交付自检守卫】当前尚未提取到任何有效数据（0 条），且尚未调用 inspect_dom 排查页面真实结构。请先调用 inspect_dom(scroll_into_view=true) 检查真实列表/搜索框，或若遇到登录/验证码弹窗立刻调用 ask_human。',
          });
          continue;
        }
      }
      aiSummaryNote = (stepRes.assistantMessage.content || '').trim();
      break;
    }

    let pendingShot: { label: string; base64: string } | null = null;

    for (const tc of toolCalls) {
      if (checkAborted()) break;
      const toolName = tc.function.name;
      const args = safeJsonParse(tc.function.arguments);
      const sig = `${toolName}:${JSON.stringify(args)}`;

      if ((failureCounts.get(sig) || 0) >= 2) {
        harnessMessages.push({
          role: 'tool',
          tool_call_id: tc.id,
          content: JSON.stringify({
            ok: false,
            circuitBreaker: true,
            error: '同一失败操作重复达到上限，已熔断，请更换策略或向用户说明。',
          }),
        });
        continue;
      }

      let toolOut: Record<string, unknown> = {};
      let toolOutRawText: string | null = null;
      try {
        if (toolName === 'take_snapshot') {
          driver.setAiVeilState('observe', '正在观察页面', '结构解析');
          updateStage('观察独立标签页最新结构...');
          const scopeOpt =
            args.scope === 'viewport' || args.scope === 'subtree' ? args.scope : 'full';
          const rootSelOpt =
            typeof args.root_selector === 'string' && args.root_selector.trim()
              ? args.root_selector.trim()
              : undefined;
          const snap = await driver.takeInteractiveSnapshot({
            scope: scopeOpt,
            rootSelector: rootSelOpt,
          });
          if (args.include_screenshot !== false && settings.useVision) {
            const b64 = await driver.captureScreenshotBase64();
            if (b64) pendingShot = { label: `页面截图 (${snap.title || snap.url})：`, base64: b64 };
          }
          toolOutRawText = formatCompactSnapshot(snap, {
            enteredDetailInspection,
            maxInteractive: enteredDetailInspection ? 40 : 60,
            maxLists: enteredDetailInspection ? 2 : 6,
            maxPagination: enteredDetailInspection ? 0 : 4,
            maxBodyChars: enteredDetailInspection ? 1800 : 1500,
            scopeLabel: snap.scopeApplied,
          });
        } else if (toolName === 'run_page_sequence') {
          const rawSteps = Array.isArray(args.steps)
            ? (args.steps as PageSequenceStep[]).slice(0, 6)
            : [];
          if (rawSteps.length === 0) {
            toolOut = { ok: false, error: 'steps 不能为空' };
          } else {
            const returnSnap = args.return_snapshot !== false;
            driver.setAiVeilState('observe', '连续操控网页', `${rawSteps.length} 步联动`);
            updateStage(`批量执行 ${rawSteps.length} 步网页动作...`);
            const normalizedSteps = rawSteps.map((s) =>
              s.action === 'navigate'
                ? { ...s, url: normalizeTargetUrl(String(s.url || '')) }
                : s
            );
            const seqRes = await driver.runPageSequence(normalizedSteps, {
              returnSnapshot: returnSnap,
              recordPreActions: !enteredDetailInspection,
            });
            if (seqRes.navigatedAny) enteredDetailInspection = false;
            if (!enteredDetailInspection && seqRes.recordedPreActions.length > 0) {
              recordedPreActions.push(...seqRes.recordedPreActions);
            }
            pushLog(`批量执行 ${seqRes.completedSteps}/${rawSteps.length} 步动作`);
            const wantShot =
              settings.useVision &&
              returnSnap &&
              (typeof args.include_screenshot === 'boolean'
                ? args.include_screenshot
                : seqRes.navigatedAny);
            if (wantShot) {
              const b64 = await driver.captureScreenshotBase64();
              if (b64) {
                pendingShot = {
                  label: `批量动作后截图 (${seqRes.titleAfter || seqRes.urlAfter})：`,
                  base64: b64,
                };
              }
            }
            const header = [
              `[PageSequence ${seqRes.stoppedEarly ? 'STOPPED_EARLY' : 'OK'} ${seqRes.completedSteps}/${rawSteps.length}]`,
              ...seqRes.stepResults.map(
                (sr) => `  step#${sr.index} ${sr.action}: ${sr.ok ? 'OK' : 'FAIL'} (${sr.detail})`
              ),
              ...(seqRes.stopReason ? [`  StopReason: ${seqRes.stopReason}`] : []),
            ].join('\n');
            toolOutRawText = seqRes.snapshot
              ? `${header}\n\n${formatCompactSnapshot(seqRes.snapshot, {
                  enteredDetailInspection,
                  maxInteractive: 60,
                  maxLists: 6,
                  maxPagination: 4,
                  maxBodyChars: 1500,
                })}`
              : header;
            if (seqRes.stoppedEarly && seqRes.completedSteps === 0) {
              toolOut = { ok: false, error: seqRes.stopReason || '批量动作未命中' };
            }
          }
        } else if (toolName === 'navigate') {
          const u = normalizeTargetUrl(String(args.url || ''));
          driver.setAiVeilState('observe', '正在打开目标网页');
          pushLog(`打开网页 ${u.slice(0, 48)}`);
          updateStage(`跳转网页 ${u.slice(0, 40)}...`);
          await driver.navigate(u, 16_000);
          enteredDetailInspection = false;
          toolOut = {
            ok: true,
            url: driver.getCurrentUrl(),
            title: driver.getCurrentTitle(),
          };
        } else if (toolName === 'click_element') {
          const desc = String(args.text || args.uid || args.selector || '').slice(0, 24);
          driver.setAiVeilState('observe', '正在操作网页');
          updateStage(`点击控件 ${desc}...`);
          const res = args.uid
            ? await driver.clickByUid(String(args.uid))
            : await driver.clickByText(
                String(args.text || ''),
                args.selector ? String(args.selector) : undefined
              );
          if (res.ok) {
            pushLog(`点击「${res.clickedText || desc}」`);
          }
          if (res.ok && !enteredDetailInspection && (res.clickedText || (res.selector && res.selectorUnique))) {
            recordedPreActions.push(
              res.clickedText
                ? {
                    type: 'click_text',
                    text: res.clickedText,
                    selector: res.selector && res.selectorUnique ? res.selector : undefined,
                    ms: 900,
                  }
                : { type: 'click', selector: res.selector, ms: 900 }
            );
          }
          toolOut = res as unknown as Record<string, unknown>;
        } else if (toolName === 'click_visual_point') {
          const xPct = Number(args.x_percent);
          const yPct = Number(args.y_percent);
          const desc =
            String(args.label || '').trim() ||
            `(${Number.isFinite(xPct) ? xPct.toFixed(1) : '?'}%, ${Number.isFinite(yPct) ? yPct.toFixed(1) : '?'}%)`;
          driver.setAiVeilState('observe', '正在视觉交互');
          updateStage(`视觉点击「${desc.slice(0, 20)}」...`);
          if (!Number.isFinite(xPct) || !Number.isFinite(yPct)) {
            toolOut = { ok: false, error: 'x_percent 与 y_percent 必须是 0~100 的有效数字' };
          } else {
            const clickRes = await driver.clickAtPercent(xPct, yPct, desc);
            if (clickRes.ok) {
              pushLog(`视觉点击「${clickRes.clickedText || desc}」`);
            }
            toolOut = clickRes as unknown as Record<string, unknown>;
          }
        } else if (toolName === 'type_text') {
          const val = String(args.text || '');
          driver.setAiVeilState('observe', '正在输入检索条件');
          pushLog(`输入「${val.slice(0, 24)}」${args.submit !== false ? '并搜索' : ''}`);
          updateStage(`输入搜索词「${val.slice(0, 20)}」...`);
          const submit = args.submit !== false;
          const res = await driver.fillByUid(String(args.uid || ''), val, submit);
          if (res.ok && res.selector && res.selectorUnique !== false && !enteredDetailInspection) {
            recordedPreActions.push({
              type: 'type',
              selector: res.selector,
              text: val,
              submit,
              ms: submit ? 1500 : 500,
            });
          }
          toolOut = res as unknown as Record<string, unknown>;
        } else if (toolName === 'scroll_page') {
          driver.setAiVeilState('observe', '正在滚动加载内容');
          updateStage('滚动加载更多内容...');
          const res = await driver.scrollPage(
            args.direction === 'up' ? 'up' : 'down',
            typeof args.times === 'number' ? args.times : 2,
            typeof args.selector === 'string' ? args.selector : undefined,
            Boolean(args.to_bottom)
          );
          toolOut = res as unknown as Record<string, unknown>;
        } else if (toolName === 'inspect_dom') {
          workerInspectDomCalls += 1;
          driver.setAiVeilState('observe', '正在检查页面结构', 'DOM 探针');
          updateStage('放大镜检查 DOM / Shadow DOM / iframe...');
          const res = await driver.inspectDom({
            selector: typeof args.selector === 'string' ? args.selector : undefined,
            searchText: typeof args.search_text === 'string' ? args.search_text : undefined,
            scrollIntoView: args.scroll_into_view !== false,
            includeIframes: args.include_iframes !== false,
            maxMatches:
              typeof args.max_matches === 'number' && args.max_matches >= 1
                ? Math.min(8, Math.floor(args.max_matches))
                : 4,
          });
          toolOut = res as unknown as Record<string, unknown>;
        } else if (toolName === 'ask_human') {
          const reason =
            String(args.reason || '').trim() ||
            '页面需要扫码登录或安全验证，请在弹出窗口中操作后点击「我已完成，继续」';
          pushLog(`请求人工协助：${reason.slice(0, 36)}`);
          const resumed = await pauseForHuman(reason);
          if (!resumed || checkAborted()) {
            toolOut = { ok: false, error: '用户中止了当前并行任务' };
          } else {
            pushLog('用户已点击继续');
            updateStage('用户已完成协助，重新观察页面...');
            const curUrl = driver.getCurrentUrl();
            const curTitle = driver.getCurrentTitle();
            toolOut = {
              ok: true,
              resumed: true,
              url: curUrl,
              title: curTitle,
              note: '用户已完成登录/验证并点击继续，请立即调用 take_snapshot 观察最新页面并继续完成采集！',
            };
          }
        } else if (toolName === 'extract_list') {
          // OVERWRITE GUARD #1: Never wipe already-fetched detail articles/comments by re-running extract_list!
          const existingDetails = countFilledDetails();
          if (rows.length > 0 && existingDetails > 0) {
            pushLog(`已阻止重复 extract_list，保护已抓 ${existingDetails} 篇正文`);
            toolOut = {
              ok: false,
              error: `当前结果已包含 ${rows.length} 条记录与 ${existingDetails} 篇已抓详情正文，禁止再次调 extract_list 覆盖清空正文！若采集已完成请直接总结汇报。`,
            };
          } else {
            const itemSelector = String(args.item_selector || '').trim();
            const rawFields = Array.isArray(args.fields) ? args.fields : [];
            const fields: PluginFieldRule[] = rawFields
              .filter((f): f is Record<string, unknown> => Boolean(f && typeof f === 'object'))
              .map((f) => ({
                key: String(f.key || 'field'),
                label: String(f.label || f.key || '字段'),
                selector: String(f.selector || ''),
                attr: (['text', 'href', 'src', 'title', 'datetime'].includes(String(f.attr))
                  ? String(f.attr)
                  : 'text') as PluginFieldRule['attr'],
                transform: (
                  String(f.transform) === 'clean_whitespace'
                    ? 'collapse_whitespace'
                    : ['trim', 'number', 'absolute_url', 'collapse_whitespace'].includes(
                          String(f.transform)
                        )
                      ? String(f.transform)
                      : 'trim'
                ) as PluginFieldRule['transform'],
                ...(typeof f.regex === 'string' && f.regex.trim() ? { regex: f.regex.trim() } : {}),
              }));
            const rawRowFilters = Array.isArray(args.row_filters) ? args.row_filters : undefined;
            const rowFilters: PluginRowFilter[] | undefined = rawRowFilters
              ? rawRowFilters
                  .filter((rf): rf is Record<string, unknown> => Boolean(rf && typeof rf === 'object'))
                  .map((rf) => {
                    const rawOp = String(rf.operator || '').trim().toLowerCase();
                    const mappedOp =
                      rawOp === 'contains'
                        ? 'includes'
                        : rawOp === 'not_contains'
                          ? 'not_includes'
                          : rawOp;
                    return {
                      field: String(rf.field || '*'),
                      operator: (
                        ['includes', 'not_includes', 'regex', 'is_today', 'not_empty'].includes(mappedOp)
                          ? mappedOp
                          : 'includes'
                      ) as PluginRowFilter['operator'],
                      ...(typeof rf.value === 'string' ? { value: rf.value } : {}),
                    };
                  })
              : undefined;
            const reqMaxItems =
              typeof args.max_items === 'number' && args.max_items >= 1
                ? Math.min(200, Math.floor(args.max_items))
                : maxItemsLimit;
            const pagType =
              args.pagination_type === 'click' || args.pagination_type === 'scroll'
                ? args.pagination_type
                : 'none';
            const maxPages = Math.max(
              1,
              Math.min(
                5,
                typeof args.max_pages === 'number'
                  ? Math.floor(args.max_pages)
                  : pagType === 'none'
                    ? 1
                    : 3
              )
            );
            const nextSelector =
              typeof args.next_selector === 'string' ? args.next_selector.trim() : undefined;

            if (typeof args.site_title === 'string' && args.site_title.trim()) {
              title = args.site_title.trim();
            }

            const rule: PluginExtractRule = {
              pageType: 'list',
              itemSelector,
              fields,
              rowFilters,
              maxItems: reqMaxItems,
            };
            const pagRule: PluginPaginationRule = {
              type: pagType,
              nextSelector,
              maxPages,
              delayMsMin: 900,
              delayMsMax: 1600,
            };
            lastExtractRule = rule;
            lastPaginationRule = pagRule;
            const liveAfterExtract = driver.getCurrentUrl();
            if (isValidHttpUrl(liveAfterExtract)) {
              resolvedListUrl = liveAfterExtract;
            }

            const dedup = new Set<string>();
            let collectedCols: ColumnDef[] = fields.map((f) => ({ key: f.key, label: f.label }));
            const collectedRows: Record<string, string>[] = [];

            for (let page = 1; page <= maxPages; page += 1) {
              if (checkAborted()) break;
              driver.setAiVeilState('list', '提取列表', maxPages > 1 ? `第 ${page}/${maxPages} 页` : undefined);
              updateStage(`提取列表第 ${page}/${maxPages} 页...`, {
                rowCount: collectedRows.length,
              });
              const pageRes = await driver.executePluginExtract(rule);
              if (pageRes.columns.length > 0) collectedCols = pageRes.columns;
              const filtered = rowFilters?.length
                ? applyRowFilters(pageRes.rows, rowFilters)
                : pageRes.rows;
              for (const r of filtered) {
                const key = JSON.stringify(r);
                if (!dedup.has(key)) {
                  dedup.add(key);
                  collectedRows.push(r);
                }
                if (collectedRows.length >= reqMaxItems) break;
              }
              if (collectedRows.length >= reqMaxItems || page >= maxPages || pagType === 'none') {
                break;
              }
              const moved = await driver.executePaginationStep(pagRule, collectedRows.length);
              if (!moved.moved) break;
            }

            columns = collectedCols;
            rows = collectedRows.slice(0, reqMaxItems);
            pageType = 'list';
            driver.setAiVeilState('list', '提取列表', `${rows.length} 条`);
            pushLog(`提取列表 ${rows.length} 条（${columns.map((c) => c.label).join('、')}）`);
            updateStage(`已提取列表 ${rows.length} 条`, { rowCount: rows.length });
            toolOut = {
              ok: rows.length > 0,
              rowCount: rows.length,
              columns: columns.map((c) => `${c.key}(${c.label})`),
              sampleRows: rows.slice(0, 4),
              ...(rows.length === 0
                ? {
                    error:
                      '当前 item_selector 未提取到数据，请重新观察 candidateLists 或用 inspect_dom 确认选择器（如遇登录拦截请调 ask_human）。',
                  }
                : {}),
            };
          }
        } else if (toolName === 'open_and_inspect_detail') {
          if (rows.length === 0) {
            toolOut = { ok: false, error: '尚无已提取的列表数据，请先调 extract_list' };
          } else {
            const rowIndex =
              typeof args.row_index === 'number' && args.row_index >= 0
                ? Math.min(rows.length - 1, Math.floor(args.row_index))
                : 0;
            const linkKey = detectLinkFieldKey(
              columns,
              rows,
              typeof args.link_field_key === 'string' ? args.link_field_key : undefined,
              resolvedListUrl
            );
            const rawDetailUrl = linkKey ? rows[rowIndex]?.[linkKey] || '' : '';
            const detailUrl = normalizeTargetUrl(rawDetailUrl);
            if (!linkKey || !detailUrl) {
              toolOut = {
                ok: false,
                error: '目标行缺少有效的详情页链接（请确认 extract_list 包含 attr="href", transform="absolute_url" 的链接列）。',
              };
            } else {
              enteredDetailInspection = true;
              driver.setAiVeilState('detail', '检查详情页结构', `第 ${rowIndex + 1} 篇`);
              pushLog(`打开第 ${rowIndex + 1} 篇详情页检视结构`);
              updateStage(`检视第 ${rowIndex + 1} 篇详情页结构...`);
              await driver.navigate(detailUrl, 16_000);
              await driver.smoothScroll(1, true).catch(() => {});
              const snap = await driver.takeInteractiveSnapshot();
              if (settings.useVision) {
                const b64 = await driver.captureScreenshotBase64();
                if (b64) {
                  pendingShot = {
                    label: `第 ${rowIndex + 1} 篇详情页截图（留意展开按钮、正文容器与评论区）：`,
                    base64: b64,
                  };
                }
              }
              toolOutRawText = `DetailRowIndex: ${rowIndex}\n${formatCompactSnapshot(snap, {
                enteredDetailInspection: true,
                maxInteractive: 40,
                maxLists: 2,
                maxPagination: 0,
                maxBodyChars: 1900,
                modeHint:
                  '已进入详情页检视：batch_extract_details 已内置 JSON-LD / <time datetime> 精确时间与正文智能识别！若上方 [ArticleCandidate] 已有正文容器（len >= 200）且无需排查评论区，请直接调用 batch_extract_details 批量提取（无需额外调 inspect_dom），严禁再调 extract_list 覆盖主列表！',
              })}`;
            }
          }
        } else if (toolName === 'batch_extract_details') {
          workerBatchDetailCalls += 1;
          if (rows.length === 0) {
            toolOut = { ok: false, error: '尚无已提取的列表数据，请先调 extract_list' };
          } else {
            const linkKey = detectLinkFieldKey(
              columns,
              rows,
              typeof args.link_field_key === 'string' ? args.link_field_key : undefined,
              resolvedListUrl
            );
            if (!linkKey) {
              toolOut = { ok: false, error: '列表未包含可用的详情链接列' };
            } else {
              const limit = Math.min(
                rows.length,
                typeof args.max_items === 'number' && args.max_items >= 1
                  ? Math.min(30, Math.floor(args.max_items))
                  : Math.min(maxItemsLimit, 15)
              );
              const wantSum = Boolean(args.want_summary || args.summary_selector);
              const wantCom = Boolean(
                args.want_comments || args.comment_item_selector || wantCommentsInPrompt
              );
              const maxCom =
                typeof args.max_comments === 'number' && args.max_comments >= 1
                  ? Math.min(50, Math.floor(args.max_comments))
                  : effectiveCommentLimit;
              const expandText =
                typeof args.expand_button_text === 'string' ? args.expand_button_text.trim() : '';
              const expandSel =
                typeof args.expand_selector === 'string' ? args.expand_selector.trim() : '';
              const detailPreActions: PluginPreAction[] =
                expandText || expandSel
                  ? [
                      {
                        type: 'click_text',
                        text: expandText || undefined,
                        selector: expandSel || undefined,
                        optional: true,
                      },
                    ]
                  : [];
              const removeSelectors = Array.isArray(args.remove_selectors)
                ? (args.remove_selectors as unknown[]).filter(
                    (s): s is string => typeof s === 'string' && s.trim().length > 0
                  )
                : undefined;
              const detailExtract: PluginDetailRule['extract'] = {
                contentSelector:
                  typeof args.content_selector === 'string' ? args.content_selector : undefined,
                summarySelector:
                  typeof args.summary_selector === 'string' ? args.summary_selector : undefined,
                dateSelector:
                  typeof args.date_selector === 'string' ? args.date_selector : undefined,
                authorSelector:
                  typeof args.author_selector === 'string' ? args.author_selector : undefined,
                ...(removeSelectors?.length ? { removeSelectors } : {}),
                ...(wantCom
                  ? {
                      comments: {
                        enabled: true,
                        containerSelector:
                          typeof args.comment_container_selector === 'string'
                            ? args.comment_container_selector
                            : undefined,
                        itemSelector:
                          typeof args.comment_item_selector === 'string'
                            ? args.comment_item_selector
                            : undefined,
                        scrollContainerSelector:
                          typeof args.comment_scroll_selector === 'string'
                            ? args.comment_scroll_selector
                            : undefined,
                        expandRepliesSelector:
                          typeof args.expand_replies_selector === 'string'
                            ? args.expand_replies_selector
                            : undefined,
                        maxComments: maxCom,
                      },
                    }
                  : {}),
              };
              lastDetailRule = {
                enabled: true,
                linkFieldKey: linkKey,
                maxItems: limit,
                delayMsMin: 600,
                delayMsMax: 1200,
                ...(detailPreActions.length > 0 ? { preActions: detailPreActions } : {}),
                wantSummary: wantSum,
                ...(wantCom ? { wantComments: true } : {}),
                extract: detailExtract,
              };

              const canTryL1 = !wantCom && detailPreActions.length === 0;
              const ua = driver.getUserAgent();
              let lockedToL3 = !canTryL1;
              let consecutiveL1Fails = 0;
              let doneCnt = 0;
              let commentsCnt = 0;
              let l1Hits = 0;

              for (let i = 0; i < limit; i += 1) {
                if (checkAborted()) break;
                const row = rows[i];
                const dUrl = normalizeTargetUrl(row[linkKey] || '');
                if (!dUrl) continue;
                driver.setAiVeilState('detail', '抓取文章正文', `${i + 1} / ${limit}`, 'plugin');
                updateStage(`批量抓取详情 ${i + 1}/${limit}...`, {
                  rowCount: rows.length,
                  detailCount: doneCnt,
                });

                let extractedViaL1 = false;
                if (!lockedToL3) {
                  try {
                    const fetchRes = await fetchHtmlWithSession(dUrl, 10_000, ua);
                    if (fetchRes.ok && fetchRes.html && !fetchRes.blockedReason) {
                      const l1Det = extractDetailFromHtml(
                        fetchRes.html,
                        fetchRes.finalUrl || dUrl,
                        detailExtract,
                        wantSum
                      );
                      const sumOk = !wantSum || Boolean(l1Det.summary && l1Det.summary.length >= 12);
                      if ((l1Det.plainLength >= 120 || l1Det.paywallHint) && (sumOk || l1Det.paywallHint)) {
                        mergeDetailIntoRow(
                          columns,
                          row,
                          {
                            publishedAt: l1Det.publishedAt,
                            author: l1Det.author,
                            summary: l1Det.summary,
                            markdown: l1Det.markdown,
                          },
                          wantSum,
                          false,
                          Boolean(detailExtract.dateSelector),
                          Boolean(detailExtract.authorSelector)
                        );
                        if (l1Det.markdown) doneCnt += 1;
                        l1Hits += 1;
                        consecutiveL1Fails = 0;
                        extractedViaL1 = true;
                      }
                    }
                  } catch {
                    // Fall through to L3 browser
                  }
                  if (!extractedViaL1) {
                    consecutiveL1Fails += 1;
                    if (consecutiveL1Fails >= 2) {
                      lockedToL3 = true;
                    }
                  }
                }

                if (!extractedViaL1) {
                  if (checkAborted()) break;
                  await driver.navigate(dUrl, 14_000).catch(() => {});
                  const dRes = await driver.extractDetailArticle(detailExtract, {
                    preActions: detailPreActions.length > 0 ? detailPreActions : undefined,
                    wantSummary: wantSum,
                    wantComments: wantCom,
                  });
                  mergeDetailIntoRow(
                    columns,
                    row,
                    {
                      publishedAt: dRes.publishedAt,
                      author: dRes.author,
                      summary: dRes.summary,
                      markdown: dRes.markdown,
                      commentsText: dRes.commentsText,
                    },
                    wantSum,
                    wantCom,
                    Boolean(detailExtract.dateSelector),
                    Boolean(detailExtract.authorSelector)
                  );
                  if (dRes.markdown) doneCnt += 1;
                  if (dRes.commentsText) commentsCnt += 1;
                }
              }
              detailCount = countFilledDetails();
              pushLog(
                `批量详情完成：正文 ${detailCount}/${limit} 篇${
                  l1Hits > 0 ? `（L1极速 ${l1Hits} 篇）` : ''
                }${wantCom ? ` · 含评论 ${commentsCnt}/${limit} 篇` : ''}`
              );
              updateStage(`详情提取完成 (${detailCount}/${limit})`, { detailCount });
              toolOut = {
                ok: true,
                extractedDetails: detailCount,
                extractedCommentPosts: commentsCnt,
                l1FastHits: l1Hits,
                totalAttempted: limit,
                columns: columns.map((c) => `${c.key}(${c.label})`),
                note: '列表正文/评论已合并入结果表，请勿再调 extract_list 或 extract_single_article 覆盖！',
              };
            }
          }
        } else if (toolName === 'extract_single_article') {
          // OVERWRITE GUARD #2: NEVER allow extract_single_article to wipe an already-collected multi-row list!
          if (rows.length >= 2) {
            pushLog(`已阻止 extract_single_article 覆盖现有 ${rows.length} 条列表`);
            toolOut = {
              ok: false,
              error: `当前已采集 ${rows.length} 条列表数据，严禁调用 extract_single_article 将其覆盖为单条记录！请调用 batch_extract_details 为列表批量补齐正文与评论。`,
            };
          } else {
            driver.setAiVeilState('detail', '提取文章正文');
            updateStage('提取单篇正文与评论...');
            const wantCom = Boolean(args.want_comments || wantCommentsInPrompt);
            const artRes = await driver.extractDetailArticle(
              {
                contentSelector:
                  typeof args.content_selector === 'string' ? args.content_selector : undefined,
                dateSelector:
                  typeof args.date_selector === 'string' ? args.date_selector : undefined,
                ...(wantCom
                  ? {
                      comments: {
                        enabled: true,
                        maxComments:
                          typeof args.max_comments === 'number'
                            ? Math.min(50, Math.floor(args.max_comments))
                            : effectiveCommentLimit,
                      },
                    }
                  : {}),
              },
              { wantSummary: Boolean(args.want_summary), wantComments: wantCom }
            );
            const curUrl = driver.getCurrentUrl() || targetUrl;
            article = { ...artRes, url: curUrl };
            title =
              (typeof args.site_title === 'string' && args.site_title.trim()) ||
              artRes.title ||
              title;
            pageType = 'article';
            columns = [
              { key: 'title', label: '标题' },
              { key: 'publishedAt', label: '发布时间' },
              { key: 'summary', label: '摘要' },
              { key: 'content', label: '正文内容' },
              ...(artRes.commentsText ? [{ key: 'comments', label: '评论内容' }] : []),
              { key: 'url', label: '原文链接' },
            ];
            rows = [
              {
                title: artRes.title || title,
                publishedAt: artRes.publishedAt || '',
                summary: artRes.summary || '',
                content: artRes.markdown || '',
                ...(artRes.commentsText ? { comments: artRes.commentsText } : {}),
                url: curUrl,
              },
            ];
            detailCount = artRes.markdown ? 1 : 0;
            pushLog(`提取单篇正文 (${artRes.markdown?.length || 0} 字)`);
            toolOut = {
              ok: Boolean(artRes.markdown || artRes.commentsText),
              contentLength: artRes.markdown?.length || 0,
              hasComments: Boolean(artRes.commentsText),
            };
          }
        } else {
          toolOut = { ok: false, error: `未知工具：${toolName}` };
        }

        if (toolOut.ok === false) {
          failureCounts.set(sig, (failureCounts.get(sig) || 0) + 1);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        failureCounts.set(sig, (failureCounts.get(sig) || 0) + 1);
        toolOut = { ok: false, error: msg };
      }

      harnessMessages.push({
        role: 'tool',
        tool_call_id: tc.id,
        content: toolOutRawText ?? JSON.stringify(toolOut),
      });
    }

    if (pendingShot) {
      harnessMessages.push({
        role: 'user',
        content: [
          { type: 'text', text: pendingShot.label },
          { type: 'image_url', image_url: { url: toImageDataUrl(pendingShot.base64) } },
        ],
      });
    }
  }

  // AUTOMATIC FALLBACK DETAIL ENRICHMENT:
  // If user checked 「正文」 (or asked for comments) and AI extracted a list with links but didn't fetch details yet,
  // run a clean 0-Token fallback detail extraction pass automatically!
  if (
    !checkAborted() &&
    (wantDetail || wantCommentsInPrompt) &&
    rows.length > 0 &&
    countFilledDetails() === 0
  ) {
    const linkKey = detectLinkFieldKey(columns, rows, undefined, resolvedListUrl);
    if (linkKey) {
      const limit = Math.min(rows.length, maxItemsLimit, 10);
      pushLog(`自动兜底补齐前 ${limit} 篇正文${wantCommentsInPrompt ? '与热门评论' : ''}`);
      let doneCnt = 0;
      for (let i = 0; i < limit; i += 1) {
        if (checkAborted()) break;
        const row = rows[i];
        const dUrl = normalizeTargetUrl(row[linkKey] || '');
        if (!dUrl) continue;
        updateStage(`自动补齐正文 ${i + 1}/${limit}...`, {
          rowCount: rows.length,
          detailCount: doneCnt,
        });
        await driver.navigate(dUrl, 14_000).catch(() => {});
        const dRes = await driver.extractDetailArticle(
          wantCommentsInPrompt
            ? { comments: { enabled: true, maxComments: effectiveCommentLimit } }
            : undefined,
          { wantSummary: true, wantComments: wantCommentsInPrompt }
        );
        mergeDetailIntoRow(
          columns,
          row,
          {
            publishedAt: dRes.publishedAt,
            author: dRes.author,
            summary: dRes.summary,
            markdown: dRes.markdown,
            commentsText: dRes.commentsText,
          },
          true,
          wantCommentsInPrompt
        );
        if (dRes.markdown) doneCnt += 1;
      }
      detailCount = countFilledDetails();
    }
  }

  // Always compute exact truthful detailCount from final rows!
  detailCount = countFilledDetails();

  let draftPlugin: WebHarvesterPlugin | undefined;
  if (rows.length > 0 && lastExtractRule) {
    const nowIso = new Date().toISOString();
    const safePluginUrl = isValidHttpUrl(resolvedListUrl) ? resolvedListUrl : targetUrl;
    const candidate: WebHarvesterPlugin = {
      kind: 'webharvester-plugin',
      schemaVersion: '1.0',
      id: `plugin_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      name: `${title} 采集插件`,
      version: '1.0.0',
      author: settings.authorName || '我的插件',
      description: aiSummaryNote.slice(0, 140) || promptText,
      createdAt: nowIso,
      updatedAt: nowIso,
      tags: ['定时并行'],
      urlPatterns: sanitizeUrlPatterns([deriveUrlPattern(safePluginUrl)], safePluginUrl, true),
      defaultUrl: safePluginUrl,
      preActions: recordedPreActions.length > 0 ? recordedPreActions : undefined,
      extract: lastExtractRule,
      pagination: lastPaginationRule || {
        type: 'none',
        maxPages: 1,
        delayMsMin: 1000,
        delayMsMax: 1800,
      },
      detail: lastDetailRule,
      execution: {
        tier: 'browser_real',
        autoEscalateToBrowser: true,
      },
      policy: {
        zeroTokenMode: true,
        allowAiSelfHeal: true,
      },
    };
    const validated = validatePluginPackage(candidate);
    draftPlugin = validated.ok ? validated.plugin : candidate;
  }

  return {
    title,
    pageType,
    columns,
    rows,
    article,
    draftPlugin,
    tokenUsage,
    detailCount,
    aiSummaryNote,
  };
}

export interface ParallelRunOptions {
  taskId: string;
  title: string;
  targets: ScheduleTarget[];
  concurrency?: number;
  signal?: AbortSignal;
  tabManager?: BrowserTabManager;
  useInAppTabs?: boolean;
  onProgress?: (workers: ScheduleWorkerProgress[]) => void;
  onRegisterHandle?: (targetId: string, handle: WorkerRuntimeHandle | null) => void;
}

export async function runParallelHarvestBatch(
  options: ParallelRunOptions
): Promise<ParallelBatchResult> {
  const batchStarted = Date.now();
  const targets = options.targets.filter(Boolean);
  const concurrency = Math.max(
    1,
    Math.min(4, Math.floor(Number(options.concurrency) || 3), Math.max(1, targets.length))
  );
  const plugins = localStore.getPlugins();
  const settings = localStore.getSettings();

  const workers: ScheduleWorkerProgress[] = targets.map((t, idx) => {
    const matchedPlugin = t.pluginId ? plugins.find((p) => p.id === t.pluginId) : undefined;
    const resolvedUrl = normalizeTargetUrl(t.url || matchedPlugin?.defaultUrl || '');
    return {
      targetId: t.id || `target_${idx + 1}`,
      label: t.label || matchedPlugin?.name || resolvedUrl || `目标 ${idx + 1}`,
      url: resolvedUrl,
      tabLabel: `标签页 #${idx + 1}`,
      status: 'queued',
      stage: '等待调度...',
      hasWindow: false,
      windowVisible: false,
      logs: [],
      rowCount: 0,
      detailCount: 0,
      tokenUsed: 0,
      elapsedMs: 0,
    };
  });

  const emitProgress = () => {
    options.onProgress?.(workers.map((w) => ({ ...w })));
  };
  emitProgress();

  const useInAppTabs = Boolean(options.useInAppTabs && options.tabManager);

  const runSingleTarget = async (index: number): Promise<void> => {
    const target = targets[index];
    const progress = workers[index];
    const workerStart = Date.now();
    const workerAbortCtrl = new AbortController();
    const onBatchAbort = () => workerAbortCtrl.abort();
    if (options.signal) {
      if (options.signal.aborted) {
        workerAbortCtrl.abort();
      } else {
        options.signal.addEventListener('abort', onBatchAbort, { once: true });
      }
    }
    const checkAborted = () => Boolean(workerAbortCtrl.signal.aborted || options.signal?.aborted);

    if (checkAborted()) {
      if (options.signal) options.signal.removeEventListener('abort', onBatchAbort);
      progress.status = 'failed';
      progress.stage = '已中止';
      progress.error = '任务已手动停止';
      progress.elapsedMs = Date.now() - workerStart;
      emitProgress();
      return;
    }

    progress.status = 'running';
    progress.stage = '准备采集环境...';
    emitProgress();

    let workerTab: IsolatedWorkerTab | null = null;
    let inAppTabId: string | null = null;
    let inAppEngine: BrowserEngine | null = null;
    let resumeResolver: ((resumed: boolean) => void) | null = null;

    const syncTabMeta = () => {
      if (!inAppTabId || !options.tabManager) return;
      const mappedStatus =
        progress.status === 'queued' ? 'running' : progress.status;
      options.tabManager.updateTabAgentMeta(inAppTabId, {
        agentStatus: mappedStatus,
        agentLabel: progress.label,
        agentStage: progress.stage,
        humanReason: progress.humanReason,
        rowCount: progress.rowCount,
        detailCount: progress.detailCount,
        runId: progress.runId,
      });
    };

    const emitWorkerProgress = () => {
      syncTabMeta();
      emitProgress();
    };

    const setWorkerVeil = (
      stage: AiVeilStage,
      label?: string,
      prog?: string,
      veilMode?: AiVeilMode
    ) => {
      const eng = inAppEngine || workerTab?.engine;
      if (eng && typeof eng.setAiVeilState === 'function') {
        void eng.setAiVeilState(stage, label, prog, veilMode).catch(() => {});
      }
    };

    const syncRuntimeHandle = () => {
      if (inAppTabId && options.tabManager) {
        progress.tabId = inAppTabId;
        progress.hasWindow = true;
        progress.windowVisible = options.tabManager.getActiveTabId() === inAppTabId;
        options.onRegisterHandle?.(progress.targetId, {
          showWindow: () => {
            if (inAppTabId) options.tabManager?.switchTab(inAppTabId);
          },
          hideWindow: () => {},
          isVisible: () => Boolean(inAppTabId && options.tabManager?.getActiveTabId() === inAppTabId),
          resumeHuman: () => {
            if (inAppTabId) options.tabManager?.resumeTabHuman(inAppTabId);
          },
        });
        emitWorkerProgress();
        return;
      }

      const hasInteractiveWindow = Boolean(workerTab);
      progress.hasWindow = hasInteractiveWindow;
      progress.windowVisible = workerTab ? workerTab.isVisible() : false;
      options.onRegisterHandle?.(progress.targetId, {
        showWindow: () => {
          workerTab?.showWindow();
        },
        hideWindow: () => {
          workerTab?.hideWindow();
        },
        isVisible: () => Boolean(workerTab?.isVisible()),
        resumeHuman: () => {
          if (resumeResolver) {
            const fn = resumeResolver;
            resumeResolver = null;
            fn(true);
          }
        },
      });
      emitWorkerProgress();
    };

    const ensureRuntimeEngine = async (): Promise<BrowserEngine> => {
      if (useInAppTabs && options.tabManager) {
        if (!inAppEngine || !inAppTabId) {
          const acquired = await options.tabManager.acquireTabForAgent({
            preferredTabId: target.tabId,
            label: progress.label,
            activate: index === 0,
            reuseBlankMain: index === 0,
          });
          inAppTabId = acquired.tabId;
          inAppEngine = acquired.engine;
          options.tabManager.registerTabAbortController(inAppTabId, workerAbortCtrl);
          syncRuntimeHandle();
        }
        return inAppEngine;
      }

      if (!workerTab) {
        workerTab = createIsolatedWorkerTab(progress.label, (visible) => {
          progress.windowVisible = visible;
          emitWorkerProgress();
        });
        syncRuntimeHandle();
      }
      return workerTab.engine;
    };

    const pauseWorkerForHuman = async (reason: string): Promise<boolean> => {
      if (checkAborted()) return false;
      if (inAppTabId && options.tabManager) {
        progress.status = 'paused_human';
        progress.humanReason = reason;
        progress.stage = `待协助：${reason.slice(0, 42)}`;
        emitWorkerProgress();
        const resumed = await options.tabManager.pauseTabForHuman(
          inAppTabId,
          reason,
          workerAbortCtrl.signal
        );
        if (!resumed || checkAborted()) return false;
        progress.status = 'running';
        progress.humanReason = undefined;
        progress.stage = '人工协助完成，继续采集...';
        emitWorkerProgress();
        return true;
      }

      syncRuntimeHandle();
      setWorkerVeil('human', '等待人工验证', '已暂停');
      if (workerTab) {
        workerTab.showWindow(`需要协助：${progress.label}（完成后回主界面点「继续」）`);
      }
      progress.status = 'paused_human';
      progress.humanReason = reason;
      progress.windowVisible = Boolean(workerTab?.isVisible());
      progress.stage = `待协助：${reason.slice(0, 42)}`;
      emitWorkerProgress();

      // Cross-platform urgent OS attention: continuous macOS Dock bounce / Windows Taskbar flash + notification banner with sound
      let workerBounceId: number | null = null;
      const fireWorkerAttention = () => {
        try {
          if (app.dock?.bounce) {
            workerBounceId = app.dock.bounce('critical');
          }
          if (workerTab && !workerTab.win.isDestroyed() && typeof workerTab.win.flashFrame === 'function') {
            workerTab.win.flashFrame(true);
          }
          if (Notification.isSupported()) {
            const n = new Notification({
              title: `cuc robot AI版 ·「${progress.label}」需要你扫码或验证`,
              body: reason,
              silent: false,
            });
            n.on('click', () => {
              workerTab?.showWindow();
            });
            n.show();
          }
        } catch {
          // Ignore notification permission issue
        }
      };

      fireWorkerAttention();
      let workerReminders = 0;
      const workerReminderTimer = setInterval(() => {
        if (progress.status !== 'paused_human' || workerReminders >= 2 || checkAborted()) {
          clearInterval(workerReminderTimer);
          return;
        }
        workerReminders += 1;
        fireWorkerAttention();
      }, 30_000);
      workerReminderTimer.unref?.();

      let onAbortHandler: (() => void) | null = null;
      const resumed = await new Promise<boolean>((resolve) => {
        resumeResolver = resolve;
        const onAbort = () => {
          if (resumeResolver) {
            const fn = resumeResolver;
            resumeResolver = null;
            fn(false);
          }
        };
        onAbortHandler = onAbort;
        if (workerAbortCtrl.signal.aborted) {
          onAbort();
        } else {
          workerAbortCtrl.signal.addEventListener('abort', onAbort, { once: true });
        }
      });

      if (onAbortHandler) {
        workerAbortCtrl.signal.removeEventListener('abort', onAbortHandler);
      }
      clearInterval(workerReminderTimer);
      try {
        if (workerBounceId !== null && app.dock?.cancelBounce) {
          app.dock.cancelBounce(workerBounceId);
        }
        if (workerTab && !workerTab.win.isDestroyed() && typeof workerTab.win.flashFrame === 'function') {
          workerTab.win.flashFrame(false);
        }
      } catch {
        // Ignore cleanup errors
      }

      if (!resumed || checkAborted()) return false;

      progress.status = 'running';
      progress.humanReason = undefined;
      progress.stage = '等待页面登录跳转稳定...';
      setWorkerVeil('observe', '人工验证完成，继续采集');
      emitWorkerProgress();
      await new Promise((r) => setTimeout(r, 900));
      return true;
    };

    try {
      let plugin: WebHarvesterPlugin | undefined =
        target.mode === 'plugin' && target.pluginId
          ? plugins.find((p) => p.id === target.pluginId)
          : undefined;

      const rawUrl = target.url && !/^about:/i.test(target.url.trim()) ? target.url.trim() : '';
      const targetUrl = plugin
        ? resolvePluginTargetUrl(plugin, rawUrl)
        : normalizeTargetUrl(rawUrl);
      if (!targetUrl) {
        throw new Error('缺少有效的目标网址');
      }
      progress.url = targetUrl;

      if (!plugin && target.mode === 'ai_url' && !(target.prompt || '').trim()) {
        plugin = findMatchingPlugins(targetUrl, plugins)[0];
      }

      // Honor explicit count stated inside user's natural-language prompt (e.g. "采集30条")
      const promptCount = extractRequestedCountFromPrompt(target.prompt);
      const maxItemsLimit = promptCount
        ? Math.min(200, promptCount)
        : typeof target.maxItems === 'number' && target.maxItems >= 1
          ? Math.min(200, Math.floor(target.maxItems))
          : plugin?.extract.maxItems || 15;

      let columns: ColumnDef[] = [];
      let rows: Record<string, string>[] = [];
      let article: ArticleResult | undefined;
      let draftPlugin: WebHarvesterPlugin | undefined = plugin;
      let pageType: 'list' | 'article' = plugin?.extract.pageType || 'list';
      let mode: 'ai' | 'plugin' = plugin ? 'plugin' : 'ai';
      let title = target.label || plugin?.name || targetUrl;
      let tokenUsage: TokenUsage = {
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        aiCalls: 0,
      };
      let aiFailHint = '';

      const wantDetail = Boolean(target.fetchDetail ?? plugin?.detail?.enabled);
      const detailRule: PluginDetailRule | undefined = plugin?.detail;

      // -----------------------------------------------------------------------
      // PATH A: Installed 0-Token Plugin
      // -----------------------------------------------------------------------
      if (plugin) {
        const normU = (u?: string) => (u || '').trim().replace(/\/+$/, '').toLowerCase();
        const validResolvedExec =
          isValidHttpUrl(plugin.execution?.resolvedListUrl) &&
          isSameSiteUrl(plugin.execution!.resolvedListUrl, targetUrl)
            ? plugin.execution!.resolvedListUrl!
            : undefined;
        const startUrl =
          validResolvedExec && (!rawUrl || normU(targetUrl) === normU(plugin.defaultUrl))
            ? validResolvedExec
            : targetUrl;
        const preferL1 =
          plugin.execution?.tier === 'http_fast' &&
          (!plugin.preActions || plugin.preActions.length === 0);

        let l1Succeeded = false;

        if (preferL1 && plugin.extract.pageType === 'list') {
          progress.tabLabel = useInAppTabs
            ? `标签页 #${index + 1}`
            : `并发通道 #${index + 1} (L1极速)`;
          progress.stage = '0-Token L1 HTTP 极速抓取列表...';
          emitWorkerProgress();

          // In visible multi-tab mode, open the live page inside its in-app tab in parallel so every site is browsable
          let l1PreviewNav: Promise<void> | null = null;
          if (useInAppTabs) {
            const previewEng = await ensureRuntimeEngine();
            setWorkerVeil('list', '提取列表', 'L1 极速', 'plugin');
            l1PreviewNav = previewEng.navigate(startUrl, 12_000).catch(() => {});
          }

          const fetched = await fetchHtmlWithSession(startUrl, 12_000);
          if (fetched.ok && fetched.html && !fetched.blockedReason) {
            const listRes = extractListFromHtml(
              fetched.html,
              fetched.finalUrl || startUrl,
              plugin.extract,
              plugin.pagination
            );
            columns = listRes.columns;
            rows = listRes.rows;
            if (plugin.extract.rowFilters?.length) {
              rows = applyRowFilters(rows, plugin.extract.rowFilters);
            }
            if (maxItemsLimit > 0 && rows.length > maxItemsLimit) {
              rows = rows.slice(0, maxItemsLimit);
            }
            if (rows.length > 0) {
              l1Succeeded = true;
              progress.rowCount = rows.length;
              progress.stage = `L1 列表完成 (${rows.length} 条)`;
              setWorkerVeil('list', '提取列表', `${rows.length} 条`, 'plugin');
              emitWorkerProgress();

              if (wantDetail && !checkAborted()) {
                const linkKey = detectLinkFieldKey(
                  columns,
                  rows,
                  detailRule?.linkFieldKey,
                  startUrl
                );
                if (linkKey) {
                  const detailTotal = Math.min(
                    rows.length,
                    detailRule?.maxItems || maxItemsLimit || 10
                  );
                  let doneDetails = 0;
                  for (let i = 0; i < detailTotal; i += 1) {
                    if (checkAborted()) break;
                    const row = rows[i];
                    const dUrl = normalizeTargetUrl(row[linkKey] || '');
                    if (!dUrl) continue;
                    progress.stage = `L1 抓取正文 ${i + 1}/${detailTotal}`;
                    setWorkerVeil('detail', '抓取文章正文', `${i + 1} / ${detailTotal}`, 'plugin');
                    emitWorkerProgress();
                    const dFetch = await fetchHtmlWithSession(dUrl, 10_000);
                    if (dFetch.ok && dFetch.html) {
                      const dRes = extractDetailFromHtml(
                        dFetch.html,
                        dFetch.finalUrl || dUrl,
                        detailRule?.extract,
                        Boolean(detailRule?.wantSummary || detailRule?.extract?.summarySelector)
                      );
                      mergeDetailIntoRow(
                        columns,
                        row,
                        {
                          publishedAt: dRes.publishedAt,
                          author: dRes.author,
                          summary: dRes.summary,
                          markdown: dRes.markdown,
                        },
                        Boolean(detailRule?.wantSummary || detailRule?.extract?.summarySelector),
                        false,
                        Boolean(detailRule?.extract?.dateSelector),
                        Boolean(detailRule?.extract?.authorSelector)
                      );
                      if (dRes.markdown) doneDetails += 1;
                    }
                  }
                  progress.detailCount = doneDetails;
                }
              }
            }
          }
          if (l1PreviewNav && l1Succeeded) {
            await Promise.race([l1PreviewNav, new Promise((r) => setTimeout(r, 1500))]);
          }
        }

        if (!l1Succeeded && !checkAborted()) {
          {
            progress.tabLabel = `标签页 #${index + 1}`;
            progress.stage = '正在标签页中打开网页...';
            emitWorkerProgress();

            const tabEngine = await ensureRuntimeEngine();
            setWorkerVeil('observe', '启动插件采集', undefined, 'plugin');
            await tabEngine.navigate(startUrl, 16_000);

            // Auto-detect expired login/QR wall even for saved 0-Token plugins!
            const preSnap = await tabEngine.takeInteractiveSnapshot();
            const preObstacle = detectLoginOrCaptchaObstacle(preSnap.url || startUrl, preSnap);
            if (preObstacle && !checkAborted()) {
              const resumed = await pauseWorkerForHuman(preObstacle);
              if (!resumed || checkAborted()) {
                throw new Error('等待扫码登录/验证时已停止');
              }
            }

            if (plugin.preActions?.length) {
              progress.stage = '执行前置交互动作...';
              setWorkerVeil('observe', '执行前置动作', undefined, 'plugin');
              emitWorkerProgress();
              await tabEngine.runPreActions(plugin.preActions).catch(() => {});
            } else {
              await tabEngine.smoothScroll(1, true).catch(() => {});
            }

            if (plugin.extract.pageType === 'article') {
              progress.stage = '提取单篇正文内容...';
              setWorkerVeil('detail', '提取文章正文', undefined, 'plugin');
              emitWorkerProgress();
              const artRes = await tabEngine.extractDetailArticle(plugin.extract, {
                wantSummary: Boolean(plugin.extract.summarySelector),
                wantComments: Boolean(plugin.extract.comments?.enabled),
              });
              article = { ...artRes, url: startUrl };
              pageType = 'article';
              rows = [
                {
                  title: artRes.title || title,
                  publishedAt: artRes.publishedAt || '',
                  summary: artRes.summary || '',
                  content: artRes.markdown || '',
                  url: startUrl,
                },
              ];
              columns = [
                { key: 'title', label: '标题' },
                { key: 'publishedAt', label: '发布时间' },
                { key: 'summary', label: '摘要' },
                { key: 'content', label: '正文内容' },
                { key: 'url', label: '原文链接' },
              ];
            } else {
              progress.stage = '零 Token 提取列表...';
              setWorkerVeil('list', '提取列表', undefined, 'plugin');
              emitWorkerProgress();
              let listRes = await tabEngine.executePluginExtract(plugin.extract);
              // If 0 rows, re-check if a login popup appeared after preActions!
              if (listRes.rows.length === 0 && !checkAborted()) {
                const postSnap = await tabEngine.takeInteractiveSnapshot();
                const postObstacle = detectLoginOrCaptchaObstacle(
                  postSnap.url || startUrl,
                  postSnap
                );
                if (postObstacle) {
                  const resumed = await pauseWorkerForHuman(postObstacle);
                  if (resumed && !checkAborted()) {
                    if (plugin.preActions?.length) {
                      await tabEngine.runPreActions(plugin.preActions).catch(() => {});
                    }
                    listRes = await tabEngine.executePluginExtract(plugin.extract);
                  }
                }
              }

              columns = listRes.columns;
              rows = listRes.rows;
              if (plugin.extract.rowFilters?.length) {
                rows = applyRowFilters(rows, plugin.extract.rowFilters);
              }
              if (maxItemsLimit > 0 && rows.length > maxItemsLimit) {
                rows = rows.slice(0, maxItemsLimit);
              }
              progress.rowCount = rows.length;
              setWorkerVeil('list', '提取列表', `${rows.length} 条`, 'plugin');
              emitWorkerProgress();

              if (wantDetail && rows.length > 0 && !checkAborted()) {
                const linkKey = detectLinkFieldKey(
                  columns,
                  rows,
                  detailRule?.linkFieldKey,
                  startUrl
                );
                if (linkKey) {
                  const detailTotal = Math.min(
                    rows.length,
                    detailRule?.maxItems || maxItemsLimit || 10
                  );
                  let doneDetails = 0;
                  for (let i = 0; i < detailTotal; i += 1) {
                    if (checkAborted()) break;
                    const row = rows[i];
                    const dUrl = normalizeTargetUrl(row[linkKey] || '');
                    if (!dUrl) continue;
                    progress.stage = `抓取正文 ${i + 1}/${detailTotal}`;
                    setWorkerVeil('detail', '抓取文章正文', `${i + 1} / ${detailTotal}`, 'plugin');
                    emitWorkerProgress();
                    await tabEngine.navigate(dUrl, 14_000).catch(() => {});
                    const dRes = await tabEngine.extractDetailArticle(detailRule?.extract, {
                      wantSummary: Boolean(
                        detailRule?.wantSummary || detailRule?.extract?.summarySelector
                      ),
                      wantComments: Boolean(detailRule?.extract?.comments?.enabled),
                      preActions: detailRule?.preActions,
                    });
                    mergeDetailIntoRow(
                      columns,
                      row,
                      {
                        publishedAt: dRes.publishedAt,
                        author: dRes.author,
                        summary: dRes.summary,
                        markdown: dRes.markdown,
                        commentsText: dRes.commentsText,
                      },
                      Boolean(detailRule?.wantSummary || detailRule?.extract?.summarySelector),
                      Boolean(detailRule?.extract?.comments?.enabled),
                      Boolean(detailRule?.extract?.dateSelector),
                      Boolean(detailRule?.extract?.authorSelector)
                    );
                    if (dRes.markdown) doneDetails += 1;
                  }
                  progress.detailCount = doneDetails;
                }
              }
            }
          }
        }
      } else {
        // ---------------------------------------------------------------------
        // PATH B: True Full-Power Multi-Step AI Sub-Agent Loop (In-App Tab or Worker Window!)
        // ---------------------------------------------------------------------
        mode = 'ai';
        progress.tabLabel = `AI Agent 标签页 #${index + 1}`;
        progress.stage = '正在打开标签页并加载网页...';
        const pushWorkerLog = (entry: string) => {
          if (!progress.logs) progress.logs = [];
          const ts = new Date().toTimeString().slice(0, 8);
          progress.logs = [...progress.logs.slice(-24), `${ts} ${entry}`];
          emitWorkerProgress();
        };
        pushWorkerLog(`打开目标网页 ${targetUrl}`);
        emitWorkerProgress();

        if (!settings.apiBaseUrl || !settings.apiKey) {
          throw new Error('未配置大模型 API Key，无法以 AI 模式采集（可先改用已沉淀的 0-Token 插件）');
        }

        const tabEngine = await ensureRuntimeEngine();
        setWorkerVeil('observe', '正在打开目标网页', undefined, 'ai');
        const curLiveUrl = (tabEngine.getCurrentUrl() || '').trim();
        const alreadyOnTarget =
          Boolean(target.tabId && curLiveUrl && curLiveUrl !== 'about:blank') &&
          curLiveUrl.replace(/\/+$/, '').toLowerCase() === targetUrl.replace(/\/+$/, '').toLowerCase();
        if (!alreadyOnTarget) {
          await tabEngine.navigate(targetUrl, 16_000);
        }
        await tabEngine.smoothScroll(1, true).catch(() => {});
        const commentLimit = extractRequestedCommentLimitFromPrompt(target.prompt);

        const aiResult = await runWorkerAiAgentLoop({
          initialDriver: createBrowserEngineTabDriver(tabEngine),
          target,
          targetUrl,
          maxItemsLimit,
          commentLimit,
          wantDetail,
          settings,
          signal: workerAbortCtrl.signal,
          checkAborted,
          updateStage: (stage, extra) => {
            progress.stage = stage;
            if (extra) Object.assign(progress, extra);
            emitWorkerProgress();
          },
          pushLog: pushWorkerLog,
          pauseForHuman: pauseWorkerForHuman,
        });

        title = aiResult.title;
        pageType = aiResult.pageType;
        columns = aiResult.columns;
        rows = aiResult.rows;
        article = aiResult.article;
        draftPlugin = aiResult.draftPlugin;
        tokenUsage = aiResult.tokenUsage;
        progress.detailCount = aiResult.detailCount;
        aiFailHint = aiResult.aiSummaryNote;
      }

      // Normalize all published date columns uniformly (YYYY-MM-DD HH:mm:ss -> HH:mm -> YYYY-MM-DD -> YYYY-MM -> YYYY)
      normalizeRowDateColumns(
        columns,
        rows,
        detectLinkFieldKey(columns, rows, detailRule?.linkFieldKey, targetUrl)
      );
      if (article?.publishedAt) {
        article = {
          ...article,
          publishedAt: normalizeDateTime(article.publishedAt).formatted || article.publishedAt,
        };
      }

      // Always recompute truthful detailCount directly from final saved rows!
      progress.detailCount = rows.filter(
        (r) => String(r.content || '').trim().length > 0
      ).length;

      // Honest 0-row validation: NEVER mark 0 rows as green "完成" or pollute history!
      const hasValidContent = rows.length > 0 || Boolean(article?.markdown?.trim());
      if (!hasValidContent) {
        const reason =
          (aiFailHint || '').replace(/\s+/g, ' ').trim().slice(0, 90) ||
          '未提取到有效数据（可能被登录/风控拦截或选择器未命中）';
        progress.status = 'failed';
        progress.error = reason;
        progress.stage = `未采到数据：${reason}`;
        progress.rowCount = 0;
        progress.tokenUsed = tokenUsage.totalTokens;
        progress.elapsedMs = Date.now() - workerStart;
        setWorkerVeil('idle');
        emitWorkerProgress();
        return;
      }

      const runId = crypto.randomUUID();
      const finishedIso = new Date().toISOString();
      const historyItem: HarvestHistoryItem = {
        runId,
        url: targetUrl,
        prompt: target.prompt || `[定时/并行] ${options.title}`,
        mode,
        pluginName: plugin?.name || title,
        pageType,
        rowCount: rows.length,
        title,
        tokenUsage,
        startedAt: new Date(workerStart).toISOString(),
        finishedAt: finishedIso,
        columns,
        rows,
        article,
        draftPlugin,
      };
      localStore.addHistory(historyItem);

      progress.status = 'completed';
      progress.runId = runId;
      progress.rowCount = rows.length;
      progress.tokenUsed = tokenUsage.totalTokens;
      progress.elapsedMs = Date.now() - workerStart;
      progress.stage = `完成 · ${rows.length} 条${
        progress.detailCount > 0 ? `（含 ${progress.detailCount} 篇正文）` : ''
      }`;
      setWorkerVeil('done', '采集完成', `${rows.length} 条已同步`, mode);
      emitWorkerProgress();
    } catch (err) {
      progress.status = 'failed';
      progress.error = err instanceof Error ? err.message : String(err);
      progress.stage = `失败：${progress.error.slice(0, 64)}`;
      progress.elapsedMs = Date.now() - workerStart;
      setWorkerVeil('idle');
      emitWorkerProgress();
    } finally {
      if (options.signal) {
        options.signal.removeEventListener('abort', onBatchAbort);
      }
      if (inAppTabId && options.tabManager) {
        options.tabManager.registerTabAbortController(inAppTabId, null);
      }
      progress.hasWindow = Boolean(inAppTabId);
      progress.windowVisible = Boolean(
        inAppTabId && options.tabManager?.getActiveTabId() === inAppTabId
      );
      options.onRegisterHandle?.(progress.targetId, null);
      // Only destroy standalone worker windows; keep in-app browser tabs open for user review!
      destroyIsolatedWorkerTab(workerTab);
      emitWorkerProgress();
    }
  };

  let nextIdx = 0;
  const runner = async () => {
    while (true) {
      if (options.signal?.aborted) break;
      const myIdx = nextIdx;
      nextIdx += 1;
      if (myIdx >= targets.length) break;
      await runSingleTarget(myIdx);
    }
  };

  await Promise.all(Array.from({ length: concurrency }, () => runner()));

  const succeededCount = workers.filter((w) => w.status === 'completed').length;
  const failedCount = workers.filter((w) => w.status === 'failed').length;
  const totalRows = workers.reduce((acc, w) => acc + w.rowCount, 0);
  const totalTokens = workers.reduce((acc, w) => acc + w.tokenUsed, 0);

  return {
    taskId: options.taskId,
    title: options.title,
    totalTargets: targets.length,
    succeededCount,
    failedCount,
    totalRows,
    totalTokens,
    elapsedMs: Date.now() - batchStarted,
    workers: workers.map((w) => ({ ...w })),
  };
}

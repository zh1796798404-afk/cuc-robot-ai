import { BrowserWindow } from 'electron';
import crypto from 'node:crypto';
import type {
  AgentChatMessage,
  AgentTraceStep,
  BrowserTabsState,
  ChatSession,
  ChatSessionSummary,
  ChatSessionsState,
  ChatUiContext,
  HarvestHistoryItem,
  HarvestRunState,
  PluginDetailRule,
  PluginExtractRule,
  PluginFieldRule,
  PluginPaginationRule,
  PluginPreAction,
  PluginRowFilter,
  ScheduleFrequency,
  ScheduleTarget,
  ScheduleTask,
  SendChatMessageRequest,
  TokenUsage,
  WebHarvesterPlugin,
  WorkspaceSyncPayload,
} from '@shared/types';
import { IPC_CHANNELS } from '@shared/ipc';
import {
  encodePluginShareCode,
  findMatchingPlugins,
  isSameSiteUrl,
  isValidHttpUrl,
  resolvePluginTargetUrl,
  validatePluginPackage,
} from '@shared/pluginSchema';
import { exportHarvestData } from './exporter';
import type { SchedulerService } from './schedulerService';
import {
  BrowserEngine,
  formatLocalDateYMD,
  normalizeTargetUrl,
  type AiVeilMode,
  type AiVeilStage,
  type PageSequenceStep,
} from './browserEngine';
import {
  foldOldSnapshotContent,
  formatCompactSnapshot,
  isSnapshotToolContent,
} from './compactSnapshot';
import type { BrowserTabManager } from './browserTabManager';
import {
  detectLinkFieldKey,
  HarvestOrchestrator,
} from './harvestOrchestrator';
import {
  callHarnessStep,
  computeContextBudgets,
  refineRowsWithAi,
  toImageDataUrl,
  type HarnessMessage,
  type HarnessToolDefinition,
} from './aiClient';
import { localStore } from './store';

const MAX_HARNESS_STEPS = 20;

function stripThinkingTags(raw: string): string {
  if (!raw) return '';
  let text = raw
    .replace(/<think\b[^>]*>[\s\S]*?<\/think>/gi, '')
    .replace(/<thinking\b[^>]*>[\s\S]*?<\/thinking>/gi, '');
  text = text.replace(/^\s*<(?:think|thinking)\b[^>]*>[\s\S]*$/i, '');
  return text.trim();
}

function summarizeFieldCompleteness(
  columns: Array<{ key: string; label: string }>,
  rows: Record<string, string>[]
): Array<{
  key: string;
  label: string;
  nonEmptyCount: number;
  emptyCount: number;
  emptyRowIndices: number[];
}> {
  return columns.map((col) => {
    const emptyRowIndices: number[] = [];
    let nonEmptyCount = 0;
    rows.forEach((row, idx) => {
      const val = String(row?.[col.key] ?? '').trim();
      if (val.length > 0) {
        nonEmptyCount += 1;
      } else if (emptyRowIndices.length < 15) {
        emptyRowIndices.push(idx);
      }
    });
    return {
      key: col.key,
      label: col.label,
      nonEmptyCount,
      emptyCount: rows.length - nonEmptyCount,
      emptyRowIndices,
    };
  });
}

function cloneMessages(messages: AgentChatMessage[]): AgentChatMessage[] {
  return JSON.parse(JSON.stringify(messages)) as AgentChatMessage[];
}

function addUsage(a: TokenUsage, b: TokenUsage): TokenUsage {
  return {
    promptTokens: a.promptTokens + (b.promptTokens || 0),
    completionTokens: a.completionTokens + (b.completionTokens || 0),
    totalTokens: a.totalTokens + (b.totalTokens || 0),
    aiCalls: a.aiCalls + (b.aiCalls || 0),
  };
}

function extractFirstUrlFromText(text: string): string | undefined {
  const match = (text || '').match(/https?:\/\/[^\s"'<>，。；！？、）)]+/i);
  if (match?.[0]) return match[0];
  // Also recognize bare hostnames like "quotes.toscrape.com" or "bbc.com/news"
  const bareMatch = (text || '').match(
    /(?:^|[\s，。；！？、：（(])([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9-]{2,})+(?:\/[^\s"'<>，。；！？、）)]*)?)/i
  );
  if (bareMatch?.[1] && /\.(?:com|cn|sg|org|net|io|gov|edu|uk|jp|hk|tw|news|co|ai|tv|me)\b/i.test(bareMatch[1])) {
    return `https://${bareMatch[1]}`;
  }
  return undefined;
}

const KNOWN_SITE_HINT_MAP: Array<{ pattern: RegExp; sampleUrl: string }> = [
  { pattern: /联合早报|早报|zaobao/i, sampleUrl: 'https://www.zaobao.com.sg/realtime' },
  { pattern: /quotes\.toscrape|toscrape|名言金句/i, sampleUrl: 'https://quotes.toscrape.com/' },
  { pattern: /\bbbc\b|bbc\s*news/i, sampleUrl: 'https://www.bbc.com/news' },
  { pattern: /澎湃新闻|澎湃|thepaper/i, sampleUrl: 'https://www.thepaper.cn/' },
  { pattern: /小红书|xiaohongshu/i, sampleUrl: 'https://www.xiaohongshu.com/explore' },
  { pattern: /微博|weibo/i, sampleUrl: 'https://weibo.com/' },
  { pattern: /知乎|zhihu/i, sampleUrl: 'https://www.zhihu.com/hot' },
  { pattern: /hacker\s*news|\bhn\b|ycombinator/i, sampleUrl: 'https://news.ycombinator.com/' },
  { pattern: /快手|kuaishou/i, sampleUrl: 'https://www.kuaishou.com/' },
  { pattern: /抖音|douyin/i, sampleUrl: 'https://www.douyin.com/' },
  { pattern: /哔哩哔哩|b站|bilibili/i, sampleUrl: 'https://www.bilibili.com/' },
];

/**
 * Detects if the user's new prompt in the same chat session explicitly targets a DIFFERENT website
 * from `prevUrl` (e.g., Turn 1 Zaobao -> Turn 2 quotes.toscrape.com -> Turn 3 BBC/ThePaper).
 */
function detectNewSiteTargetUrl(userText: string, prevUrl?: string): string | undefined {
  const cleanText = (userText || '').trim();
  if (!cleanText) return undefined;

  const explicitUrl = extractFirstUrlFromText(cleanText);
  if (explicitUrl && isValidHttpUrl(explicitUrl)) {
    if (!prevUrl || !isValidHttpUrl(prevUrl) || !isSameSiteUrl(explicitUrl, prevUrl)) {
      return explicitUrl;
    }
    return undefined;
  }

  for (const hint of KNOWN_SITE_HINT_MAP) {
    if (hint.pattern.test(cleanText)) {
      if (!prevUrl || !isValidHttpUrl(prevUrl) || !isSameSiteUrl(hint.sampleUrl, prevUrl)) {
        // Also treat zaobao.com and zaobao.com.sg as the same brand
        if (
          prevUrl &&
          /zaobao\./i.test(prevUrl) &&
          /zaobao\./i.test(hint.sampleUrl)
        ) {
          return undefined;
        }
        return hint.sampleUrl;
      }
      return undefined;
    }
  }

  return undefined;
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
 * Keep at most `maxImages` most recent multimodal user image messages to avoid token bloat.
 */
function pruneOldScreenshots(
  messages: HarnessMessage[],
  maxImages = 2
): HarnessMessage[] {
  const imageMsgIndices: number[] = [];
  messages.forEach((m, idx) => {
    if (
      m.role === 'user' &&
      Array.isArray(m.content) &&
      m.content.some((p) => p && typeof p === 'object' && p.type === 'image_url')
    ) {
      imageMsgIndices.push(idx);
    }
  });
  if (imageMsgIndices.length <= maxImages) return messages;
  const keepSet = new Set(imageMsgIndices.slice(-maxImages));
  return messages.map((m, idx) => {
    if (m.role !== 'user' || !Array.isArray(m.content) || keepSet.has(idx)) return m;
    const textOnly = m.content
      .filter((p) => p && typeof p === 'object' && p.type === 'text' && typeof p.text === 'string')
      .map((p) => String(p.text))
      .join('\n');
    return { role: 'user', content: textOnly || '（较早页面的截图已自动省略）' };
  });
}

/**
 * Compact older large snapshot tool results (keep only the latest `keepLatest` full snapshot JSON)
 * to save 70%+ prompt tokens across multi-step tool-calling loops.
 */
function pruneOldToolSnapshots(
  messages: HarnessMessage[],
  keepLatest = 1
): HarnessMessage[] {
  const snapshotToolIndices: number[] = [];
  messages.forEach((m, idx) => {
    if (m.role !== 'tool' || typeof m.content !== 'string') return;
    if (isSnapshotToolContent(m.content)) {
      snapshotToolIndices.push(idx);
    }
  });

  if (snapshotToolIndices.length <= keepLatest) return messages;
  const keepSet = new Set(snapshotToolIndices.slice(-keepLatest));

  return messages.map((m, idx) => {
    if (m.role !== 'tool' || keepSet.has(idx) || !snapshotToolIndices.includes(idx)) {
      return m;
    }
    return {
      ...m,
      content: foldOldSnapshotContent(typeof m.content === 'string' ? m.content : ''),
    };
  });
}

const HARNESS_TOOLS: HarnessToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'take_snapshot',
      description:
        '观察当前左侧浏览器中的网页，返回紧凑高密度的页面结构快照（URL、标题、本地今日日期、按区域分组的交互控件 uid、重复列表候选 CandidateLists 及精简 HTML、翻页候选、正文/评论区候选与障碍信号），并在开启视觉模式时附带实时截图。支持按需指定 scope="viewport" 或 scope="subtree" 聚焦局部区域进一步省 Token。',
      parameters: {
        type: 'object',
        properties: {
          include_screenshot: {
            type: 'boolean',
            description: '是否附带当前网页截图给视觉模型查看，默认 true',
          },
          scope: {
            type: 'string',
            enum: ['full', 'viewport', 'subtree'],
            description: '可选：快照范围，默认 full；仅关注当前屏可传 viewport；仅聚焦某容器可传 subtree 并配合 root_selector',
          },
          root_selector: {
            type: 'string',
            description: '可选：当 scope="subtree" 时指定的根容器 CSS 选择器（如弹窗、评论区或主列表容器）',
          },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'inspect_dom',
      description:
        '只读 DOM 显微镜与自诊断工具（支持穿透开放 Shadow DOM、检测 iframe 子文档、干跑测试 CSS 选择器、按关键词定位区域，并可自动滚入视口等待 950ms 触发底部懒加载 AJAX）。当你怀疑选择器不准、提取结果为 0、页面评论区在底部懒加载或藏在 iframe/Shadow DOM 中时，务必调用此工具亲自排查真实 DOM 并查看 childRepeatedSelectors，自主修复规则后再重试！',
      parameters: {
        type: 'object',
        properties: {
          selector: {
            type: 'string',
            description: '要探测或干跑验证的 CSS 选择器（例如 "#post_comm"、"table.comment-tree"、".comment-item"）',
          },
          search_text: {
            type: 'string',
            description: '按可见文本关键词定位对应 DOM 区域（例如 "评论"、"Comments"、"热评"）',
          },
          scroll_into_view: {
            type: 'boolean',
            description: '是否将首个命中元素滚入视口并等待 950ms 触发懒加载（默认 true）',
          },
          include_iframes: {
            type: 'boolean',
            description: '是否同时检测页面中的 iframe 子文档（默认 true）',
          },
          max_matches: {
            type: 'integer',
            description: '最多返回多少条匹配详情（1~8），默认 4',
          },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'navigate',
      description:
        '让左侧真实浏览器打开指定网址，等待页面加载完成。若刚跑完多标签并行采集且需要针对某个失败标签页重试或排查替代网址，务必传入该失败标签页的 tab_id，切勿覆盖已成功采集的其他标签页。',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: '完整的 https:// 目标网址' },
          tab_id: {
            type: 'string',
            description: '可选：指定要在哪个浏览器标签页中打开（如并行结果中失败站点的 tabId）',
          },
        },
        required: ['url'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'click_element',
      description:
        '按 take_snapshot 返回的 uid 真实点击网页上的频道链接、分类 Tab、排序按钮或“展开/展开全文”按钮。若页面跳转会自动等待加载稳定。',
      parameters: {
        type: 'object',
        properties: {
          uid: { type: 'string', description: 'take_snapshot 返回的元素 uid，如 "e3"' },
          label: { type: 'string', description: '该按钮/链接的文字说明，如 "中国" 或 "展开"' },
          record_as_pre_action: {
            type: 'boolean',
            description:
              '是否将该点击录制为前置动作写入 0-Token 插件（切换频道/点展开建议设为 true，默认 true）',
          },
        },
        required: ['uid'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'fill_input',
      description: '向 take_snapshot 返回的输入框 uid 输入文本，并可选择回车提交搜索。',
      parameters: {
        type: 'object',
        properties: {
          uid: { type: 'string', description: '输入框 uid' },
          text: { type: 'string', description: '要输入的文本' },
          submit: { type: 'boolean', description: '输入后是否回车提交，默认 true' },
          record_as_pre_action: {
            type: 'boolean',
            description: '是否录制为插件前置动作，默认 true',
          },
        },
        required: ['uid', 'text'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'scroll_page',
      description:
        '平滑上下滚动当前网页或前景弹窗/评论区的内层滚动容器，以加载懒加载内容或更多评论。如页面存在前景弹窗（如小红书笔记弹窗 .note-scroller），不传 selector 也会自动优先滚动该内层容器而非背景页！',
      parameters: {
        type: 'object',
        properties: {
          direction: { type: 'string', enum: ['down', 'up'], description: '滚动方向' },
          times: { type: 'integer', description: '滚动屏数（1~5），默认 2' },
          selector: {
            type: 'string',
            description: '可选：指定要滚动的内层容器 CSS 选择器（来自 take_snapshot 的 scrollableContainers 或 commentsCandidate.scrollContainerSelector）',
          },
          to_bottom: {
            type: 'boolean',
            description: '可选：设为 true 时直接平滑滚动到页面/容器最底部（非常适合触发文章底部的懒加载评论区）',
          },
        },
        required: ['direction'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'run_page_sequence',
      description:
        '【高效批量动作链】在单次工具调用中顺序执行 1~6 个网页操作（navigate / fill / click / scroll / wait_selector / wait_ms）并在末尾自动返回最新紧凑快照！强烈推荐用于“打开网页并立刻观察”、“填搜索词回车 + 等待加载 + 观察结果”或“点分类 Tab + 滚动加载 + 观察”，可把 2~4 轮往返压成 1 轮，大幅提速省 Token。若中途失败或页面跳转导致后续旧 uid 失效会自动安全止步并返回最新快照。',
      parameters: {
        type: 'object',
        properties: {
          steps: {
            type: 'array',
            description: '按顺序执行的步骤列表（最多 6 步）',
            items: {
              type: 'object',
              properties: {
                action: {
                  type: 'string',
                  enum: ['navigate', 'fill', 'click', 'scroll', 'wait_selector', 'wait_ms'],
                  description: '动作类型',
                },
                url: { type: 'string', description: 'navigate 时的目标网址' },
                uid: { type: 'string', description: 'fill / click 时的元素 uid（如 "e4"）' },
                text: { type: 'string', description: 'fill 时要输入的文本，或 click 时按可见按钮文本匹配' },
                selector: { type: 'string', description: 'fill / click / scroll / wait_selector 时的可选 CSS 选择器' },
                label: { type: 'string', description: 'click 时的按钮文字说明' },
                submit: { type: 'boolean', description: 'fill 后是否回车提交，默认 true' },
                direction: { type: 'string', enum: ['down', 'up'], description: 'scroll 方向' },
                times: { type: 'integer', description: 'scroll 屏数（1~6）' },
                to_bottom: { type: 'boolean', description: 'scroll 是否直接滚到底部' },
                timeout_ms: { type: 'integer', description: 'wait_selector 超时毫秒数（默认 5000）' },
                ms: { type: 'integer', description: 'wait_ms 等待毫秒数（150~6000）' },
              },
              required: ['action'],
            },
          },
          tab_id: {
            type: 'string',
            description: '可选：若第一步为 navigate 且针对并行结果中某个失败标签页重试，传入对应 tabId',
          },
          return_snapshot: {
            type: 'boolean',
            description: '步骤结束后是否自动返回最新紧凑页面快照，默认 true',
          },
          include_screenshot: {
            type: 'boolean',
            description: '是否附带最新截图给视觉模型（发生页面跳转时默认 true，纯滚动等可设为 false 省 Token）',
          },
          record_as_pre_action: {
            type: 'boolean',
            description: '是否将步骤中的 fill/click 录制为 0-Token 插件前置动作，默认 true',
          },
        },
        required: ['steps'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'extract_list',
      description:
        '用声明式 CSS 规则提取当前页面（及可选多页）的列表数据，并执行本地 0-Token 行级过滤（row_filters，如 is_today、includes）。会返回过滤前后条数及前 5 条真实样例供你亲自核对质量！',
      parameters: {
        type: 'object',
        properties: {
          site_title: { type: 'string', description: '简短清晰的站点/任务中文名称（用于插件命名）' },
          summary: { type: 'string', description: '一句话说明本次采集目标' },
          item_selector: { type: 'string', description: '命中每一条列表项/卡片的稳定 CSS 选择器' },
          fields: {
            type: 'array',
            description:
              '要提取的字段列表。如果后续要抓详情正文/摘要，务必包含指向详情页的绝对链接字段（attr="href", transform="absolute_url"）！',
            items: {
              type: 'object',
              properties: {
                key: { type: 'string', description: '字段英文 key，如 time / title / url / summary' },
                label: { type: 'string', description: '中文显示列名，如 时间 / 标题 / 原文链接 / 摘要' },
                selector: {
                  type: 'string',
                  description:
                    '相对于 item_selector 的子选择器，元素本身用 ":self"；若某字段位于相邻下一个兄弟行（如双行表格 tr.athing 的下一行 tr），可用 "+ <子选择器>"；若同容器有多个同名子标签且需取最后一个，可在末尾加 ":last"（如 "+ .subline a[href^=\'item?id=\']:last"）',
                },
                attr: { type: 'string', description: 'text | href | src | title | alt | class 或任意只读属性' },
                transform: {
                  type: 'string',
                  enum: ['trim', 'number', 'absolute_url', 'collapse_whitespace'],
                },
                regex: {
                  type: 'string',
                  description:
                    '可选正则：当 selector 命中多个子元素时，优先选中文本匹配该正则的那个节点（如 "\\d+\\s*comment|discuss|评论" 用于精准区分评论数与时间链接）',
                },
              },
              required: ['key', 'label', 'selector'],
            },
          },
          row_filters: {
            type: 'array',
            description:
              '本地 0-Token 筛选条件。用户要“今天”时务必加 { field: "时间字段或*", operator: "is_today" }；要按分类/关键词筛选时加 includes / not_includes。',
            items: {
              type: 'object',
              properties: {
                field: { type: 'string', description: '字段 key，或 "*" 表示匹配整行所有字段（含链接中的日期/频道路径）' },
                operator: {
                  type: 'string',
                  enum: ['includes', 'not_includes', 'regex', 'is_today', 'not_empty'],
                },
                value: { type: 'string', description: 'includes / not_includes / regex 时的匹配值' },
              },
              required: ['field', 'operator'],
            },
          },
          pagination: {
            type: 'object',
            properties: {
              type: { type: 'string', enum: ['none', 'click', 'scroll'] },
              next_selector: { type: 'string', description: 'click 翻页时的下一页选择器' },
            },
          },
          max_items: {
            type: 'integer',
            description:
              '可选：若用户明确指定了采集条数（如“前 20 条”“前 10 篇”），务必传入该数字，列表结果与 0-Token 插件都会精准保留前 N 条，不留多余空行',
          },
          max_pages: { type: 'integer', description: '最多采集页数（1~15），默认 1' },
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
        '打开当前已筛选列表中的第 row_index（默认 0，即第 1 篇）篇详情页，并返回该详情页的完整交互快照（含前景弹窗 activeModal、折叠“展开”按钮 expandButtons、正文容器 articleCandidate、评论区结构 commentsCandidate、内层滚动容器 scrollableContainers 及实时截图）。当用户需要摘要、正文或评论时，务必先用此工具检查第 1 篇详情页结构！',
      parameters: {
        type: 'object',
        properties: {
          row_index: { type: 'integer', description: '要打开检查的行索引，默认 0' },
          link_field_key: { type: 'string', description: '详情链接字段 key（可选，自动识别）' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'batch_extract_details',
      description:
        '确定详情页提取规则后，对当前已筛选的目标列表批量纯本地 0-Token 提取全部详情页的摘要、正文、时间以及评论区（自动滚动评论面板并点击“展开回复”）。返回完成篇数、评论总数与真实样例供核验！',
      parameters: {
        type: 'object',
        properties: {
          link_field_key: { type: 'string', description: '详情链接字段 key（可选，自动识别）' },
          expand_button_text: {
            type: 'string',
            description: '详情页提取前需要先点击的折叠按钮文字（如 "展开"、"展开全文"），将在每篇详情页自动点击并沉淀入插件',
          },
          expand_selector: {
            type: 'string',
            description: '可选：折叠按钮的 CSS 选择器（与 expand_button_text 配合）',
          },
          summary_selector: {
            type: 'string',
            description: '详情页摘要/AI摘要容器的 CSS 选择器（可选，不填也会自动智能探测或从导语生成）',
          },
          content_selector: {
            type: 'string',
            description: '详情页正文主容器的 CSS 选择器（强烈建议填稳定选择器，不含导航和推荐区）',
          },
          date_selector: {
            type: 'string',
            description:
              '详情页发布时间选择器（如 "div.published time"）。若用户要求发布时间且列表页没有或不够精确（如缺时分），务必传入此选择器，系统会自动新建/升级「发布时间」列！',
          },
          author_selector: {
            type: 'string',
            description: '详情页作者选择器（可选，传入后若表格无作者列会自动新建「作者」列）',
          },
          remove_selectors: {
            type: 'array',
            items: { type: 'string' },
            description: '需要从正文容器中剔除的广告/分享/相关推荐等无关选择器',
          },
          want_summary: {
            type: 'boolean',
            description: '是否输出独立的「摘要」列，用户提到“摘要”时设为 true',
          },
          want_comments: {
            type: 'boolean',
            description:
              '是否同时采集每篇详情页的评论区（输出「评论数」「评论内容」列，自动滚动评论面板并点击展开回复）。用户提到“评论/回复/留言”时务必设为 true！',
          },
          comment_container_selector: {
            type: 'string',
            description: '可选：评论区总容器选择器（来自 commentsCandidate.containerSelector，不填也会自动探测）',
          },
          comment_item_selector: {
            type: 'string',
            description: '可选：单条评论元素选择器（如 ".comment-item"，不填也会自动探测）',
          },
          comment_author_selector: {
            type: 'string',
            description: '可选：评论人昵称选择器（相对单条评论）',
          },
          comment_content_selector: {
            type: 'string',
            description: '可选：评论正文选择器（相对单条评论）',
          },
          comment_time_selector: {
            type: 'string',
            description: '可选：评论时间/IP归属地选择器（相对单条评论）',
          },
          comment_likes_selector: {
            type: 'string',
            description: '可选：评论点赞数选择器（相对单条评论）',
          },
          comment_scroll_selector: {
            type: 'string',
            description: '可选：评论面板内层滚动容器选择器（如 ".note-scroller"，不填也会自动探测）',
          },
          comment_scroll_times: {
            type: 'integer',
            description: '可选：每篇详情页评论区向下滚动加载次数（0~6），默认 2',
          },
          expand_replies_selector: {
            type: 'string',
            description: '可选：展开二级回复按钮的 CSS 选择器（来自 commentsCandidate.expandRepliesSelector）',
          },
          expand_replies_text: {
            type: 'string',
            description: '可选：展开二级回复按钮文字关键词（如 "展开" / "条回复"）',
          },
          max_comments: {
            type: 'integer',
            description: '可选：每篇最多采集评论条数（1~100），默认 20',
          },
          max_items: {
            type: 'integer',
            description: '最多提取多少篇详情（默认 10 篇、上限 30 篇；若用户明确指定篇数则按用户要求）',
          },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'click_visual_point',
      description:
        '【网页内免权限视觉坐标兜底点击】仅当你在网页截图中清楚看到了某个普通功能按钮（如 Canvas 绘制的翻页箭头、无文字纯图标关闭按钮、封闭 Shadow DOM 控件等），但 take_snapshot 的 interactiveElements 中找不到对应 uid 或 click_element 点击无效时调用。传入该按钮中心点在当前视口截图中的横向/纵向百分比坐标（0~100）。严禁用于点击或拖拽人机验证、滑块、验证码或登录按钮（遇验证码/登录必须调用 ask_human）！',
      parameters: {
        type: 'object',
        properties: {
          x_percent: {
            type: 'number',
            description: '目标按钮中心点在当前视口截图中的横向百分比坐标（0~100，左边缘=0，右边缘=100）',
          },
          y_percent: {
            type: 'number',
            description: '目标按钮中心点在当前视口截图中的纵向百分比坐标（0~100，顶边缘=0，底边缘=100）',
          },
          label: {
            type: 'string',
            description: '简短描述你正在点击的按钮（如「关闭广告弹窗叉号」「下一页图标」）',
          },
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
        '【遇验证码/人机验证/登录时的首选工具】当页面出现任何扫码登录、账号登录、滑块验证、图形/点选验证码、Cloudflare/DataDome/极验等人机验证挑战、或用户要求先手动操作时，必须优先调用本工具！会立刻暂停并发出系统强提醒（macOS Dock 跳动 / Windows 任务栏闪烁 + 系统通知声），保持左侧内置浏览器可见可操作，让用户直接在软件内完成验证或登录并点「我已完成，继续」后恢复执行（Cookie 会持久保留）。',
      parameters: {
        type: 'object',
        properties: {
          reason: {
            type: 'string',
            description: '用简明中文告诉用户需要在左侧内置浏览器完成什么操作（如「请完成人机滑块验证后点击『我已完成，继续』」）',
          },
        },
        required: ['reason'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'run_installed_plugin',
      description:
        '仅当目标网址和用户需求完全匹配某个已安装的本地零 Token 插件（且用户没有要求新过滤条件、新字段或局部框选）时，直接以 0 Token 运行该插件。',
      parameters: {
        type: 'object',
        properties: {
          plugin_id: { type: 'string', description: '已安装插件 ID' },
          url: { type: 'string', description: '目标网址（可选）' },
          max_pages: { type: 'integer', description: '最多页数（可选）' },
          fetch_detail: { type: 'boolean', description: '是否同时采详情正文（可选）' },
          detail_max_items: { type: 'integer', description: '最多详情篇数（可选）' },
        },
        required: ['plugin_id'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'extract_single_article',
      description:
        '当当前页面本身就是单篇文章/文档详情页（而非列表页）时，直接提取标题、时间、摘要和完整 Markdown 正文并沉淀为文章型插件。',
      parameters: {
        type: 'object',
        properties: {
          site_title: { type: 'string', description: '文章/站点名称' },
          title_selector: { type: 'string' },
          date_selector: { type: 'string' },
          author_selector: { type: 'string' },
          summary_selector: { type: 'string' },
          content_selector: { type: 'string' },
          remove_selectors: { type: 'array', items: { type: 'string' } },
          want_summary: { type: 'boolean' },
          want_comments: { type: 'boolean', description: '是否同时采集当前文章/帖子下的评论区' },
          comment_item_selector: { type: 'string' },
          comment_scroll_selector: { type: 'string' },
          max_comments: { type: 'integer' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_results',
      description:
        '【工作台只读工具】列出「结果」工作台中已保存的历史采集结果清单（含 runId、标题、来源网址、行数、列名、模式与时间）。用于回答“我都抓了哪些结果”、定位用户截图对应的那份结果、或准备查询/分析/导出/删除某份结果时调用。',
      parameters: {
        type: 'object',
        properties: {
          limit: {
            type: 'integer',
            description: '最多返回最近多少份结果（1~30），默认 10',
          },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'inspect_result',
      description:
        '【工作台只读工具·排错/分析首选】读取指定采集结果（默认读取用户当前正在查看的结果或最新结果）的完整结构：列定义、字段缺失统计（哪些行缺少发布时间/链接/正文）、实际数据行、单篇正文，以及当时使用的 CSS 提取规则。当用户贴图问“为什么某列没采到”、要求总结/翻译/分析某份结果、或排查某行空值原因时，务必第一时间调用本工具查清事实，切勿盲目重开浏览器！',
      parameters: {
        type: 'object',
        properties: {
          run_id: {
            type: 'string',
            description: '目标结果的 runId（不传则优先读取用户当前在结果页选中的结果，其次读取最新采集结果）',
          },
          offset: {
            type: 'integer',
            description: '起始行索引（从 0 开始），默认 0',
          },
          limit: {
            type: 'integer',
            description: '返回的行数（1~30），默认 12',
          },
          include_body: {
            type: 'boolean',
            description: '是否附带每条的正文/评论内容（默认 false 返回前 260 字预览；做全文总结或分析时设为 true）',
          },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'delete_result',
      description:
        '【工作台管理工具】按 run_id 删除「结果」工作台中的指定采集记录，并立即同步刷新界面。',
      parameters: {
        type: 'object',
        properties: {
          run_id: {
            type: 'string',
            description: '要删除的结果 runId',
          },
        },
        required: ['run_id'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'manage_plugin',
      description:
        '【工作台管理工具】查看、检查规则详情、重命名/修改说明、AI 自动修复或删除本地 0-Token 插件。',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['list', 'inspect', 'update', 'delete', 'heal'],
            description: 'list=列出插件；inspect=查看某插件完整选择器与配置；update=修改插件名称或说明；delete=删除插件；heal=对该插件触发 AI 自愈修复并重试',
          },
          plugin_id: {
            type: 'string',
            description: '目标插件 ID（inspect / update / delete / heal 必填）',
          },
          name: {
            type: 'string',
            description: 'action=update 时的新插件名称',
          },
          description: {
            type: 'string',
            description: 'action=update 时的新插件说明',
          },
          url: {
            type: 'string',
            description: 'action=heal 时的可选同站点目标网址',
          },
        },
        required: ['action'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'manage_schedule',
      description:
        '【工作台管理工具】查看定时采集任务列表、立即运行某定时任务、启用/暂停或删除定时任务。',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['list', 'run_now', 'toggle', 'delete'],
            description: 'list=列出定时任务；run_now=立即触发并行运行；toggle=启停；delete=删除',
          },
          task_id: {
            type: 'string',
            description: '目标定时任务 ID（run_now / toggle / delete 必填）',
          },
          enabled: {
            type: 'boolean',
            description: 'action=toggle 时必填：true 启用，false 暂停',
          },
        },
        required: ['action'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'switch_ui_view',
      description:
        '【工作台导航工具】按用户要求切换左侧主工作台视图（浏览器 / 结果 / 插件 / 定时），并可选定位打开某一份指定采集结果。',
      parameters: {
        type: 'object',
        properties: {
          view: {
            type: 'string',
            enum: ['browser', 'result', 'plugins', 'schedules'],
            description: '目标工作台视图：browser=浏览器，result=结果，plugins=插件，schedules=定时',
          },
          result_run_id: {
            type: 'string',
            description: '当 view=result 时可选传入要定位打开的结果 runId',
          },
        },
        required: ['view'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'refine_current_data',
      description:
        '对指定采集结果（默认用户当前正在看的结果或最新结果）执行二次清洗/删空行/筛选/整表或长正文并发翻译/润色/格式统一，并将修改持久化回「结果」工作台（自动保留原始快照支持一键恢复）。注意：若首次采集过程中发现某字段选择器抓偏了列，请直接修正 extract_list 选择器重采，不要用本工具做慢速重写！',
      parameters: {
        type: 'object',
        properties: {
          instruction: { type: 'string', description: '具体的清洗、删行、筛选或格式微调指令' },
          run_id: { type: 'string', description: '可选：指定要清洗的结果 runId（不传则优先针对用户当前选中的结果）' },
        },
        required: ['instruction'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'save_as_plugin',
      description:
        '当用户要求把某次跑通的采集规则保存为插件、沉淀脚本或生成分享口令给别人零 Token 使用时调用。自动保存到本机插件库并返回可直接发给同事的 cuc-plugin://v1/... 分享口令。',
      parameters: {
        type: 'object',
        properties: {
          run_id: { type: 'string', description: '可选：指定要沉淀的结果 runId（不传则取当前或最新含规则的结果）' },
          name: { type: 'string', description: '插件名称（可选，不填则用默认名称）' },
          description: { type: 'string', description: '插件用途说明（可选）' },
          author: { type: 'string', description: '作者署名（可选）' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'export_current_data',
      description:
        '当用户在对话中直接要求把指定采集结果（默认用户当前正在看的结果或最新结果）导出为 Excel / CSV / Markdown / JSON 文件时调用。',
      parameters: {
        type: 'object',
        properties: {
          format: {
            type: 'string',
            enum: ['xlsx', 'csv', 'markdown', 'json'],
            description: '导出格式，默认 xlsx',
          },
          run_id: { type: 'string', description: '可选：指定要导出的结果 runId' },
          title: { type: 'string', description: '导出文件标题（可选）' },
        },
        required: ['format'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'run_parallel_harvest',
      description:
        '【多 Agent / 多标签页并行采集】当用户要求同时采集多个网页、并发打开多个标签页分别采集时调用。每个目标会在独立标签页中并行执行（已安装插件走 0-Token L1/浏览器，新网页由独立 AI Agent 并行分析采集），每个站点结果独立存入「结果」工作台不互相覆盖。',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string', description: '本次并发批次名称（例如“早间3站点并行采集”）' },
          concurrency: {
            type: 'integer',
            description: '同时打开的并行标签页数量（1-4，默认 3）',
          },
          targets: {
            type: 'array',
            description: '要并行采集的目标站点列表（至少 2 个，也可 1 个）',
            items: {
              type: 'object',
              properties: {
                label: { type: 'string', description: '目标名称（如“联合早报”）' },
                plugin_id: {
                  type: 'string',
                  description: '如已安装对应 0-Token 插件可传 plugin_id（可选）',
                },
                url: { type: 'string', description: '目标网址（https://...）' },
                tab_id: {
                  type: 'string',
                  description: '可选：若要直接采集左侧浏览器已打开的某个标签页，传入其 tabId（如 tab_a1b2c3d4 或 main_stage）',
                },
                prompt: { type: 'string', description: '该网页的采集要求（如“前5条新闻和正文”）' },
                max_items: { type: 'integer', description: '最多采集条数（默认 10）' },
                fetch_detail: { type: 'boolean', description: '是否同时抓详情正文（默认 false）' },
              },
            },
          },
        },
        required: ['targets'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'create_schedule_task',
      description:
        '【创建定时采集/多标签页周期并行任务】当用户要求定时采集（如“每天早上8点”“每小时”“每周一三五”）或建立长期多站点并行任务组时调用。立即持久化保存并自动生效，重启客户端不丢失。',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: '定时任务名称' },
          frequency: {
            type: 'string',
            enum: ['manual', 'interval_15m', 'interval_30m', 'interval_1h', 'interval_4h', 'daily', 'weekly'],
            description: '触发频率：daily=每天定时，interval_1h=每小时，weekly=每周定时，manual=仅手动一键并发',
          },
          daily_time: {
            type: 'string',
            description: '每天/每周的触发时间（24小时制 HH:MM，如 "08:00"）',
          },
          week_days: {
            type: 'array',
            items: { type: 'integer' },
            description: '仅 weekly 时有效：周日=0，周一=1 … 周六=6',
          },
          concurrency: { type: 'integer', description: '并行标签页数量（1-4，默认 3）' },
          run_immediately: {
            type: 'boolean',
            description: '创建后是否立刻试跑一次，默认 false',
          },
          targets: {
            type: 'array',
            description: '定时任务包含的采集站点列表（支持 1 至多个站点并行）',
            items: {
              type: 'object',
              properties: {
                label: { type: 'string' },
                plugin_id: { type: 'string' },
                url: { type: 'string' },
                prompt: { type: 'string' },
                max_items: { type: 'integer' },
                fetch_detail: { type: 'boolean' },
              },
            },
          },
        },
        required: ['name', 'frequency', 'targets'],
      },
    },
  },
];

function buildHarnessSystemPrompt(params: {
  todayDate: string;
  browserUrl: string;
  browserTitle: string;
  openTabs?: BrowserTabsState;
  plugins: WebHarvesterPlugin[];
  recentResults: HarvestHistoryItem[];
  schedules: ScheduleTask[];
  uiContext?: ChatUiContext;
  currentRun?: HarvestRunState | null;
  switchingToNewSiteUrl?: string;
}): string {
  const {
    todayDate,
    browserUrl,
    browserTitle,
    openTabs,
    plugins,
    recentResults,
    schedules,
    uiContext,
    currentRun,
    switchingToNewSiteUrl,
  } = params;
  const pluginLines =
    plugins.length > 0
      ? plugins
          .map(
            (p) =>
              `- id="${p.id}" | 名称="${p.name}" | 匹配=${p.urlPatterns.join(', ')} | 字段=[${(
                p.extract.fields || []
              )
                .map((f) => f.label)
                .join(',')}] | 含详情=${Boolean(p.detail?.enabled)} | 含筛选=${Boolean(
                p.extract.rowFilters?.length
              )}`
          )
          .join('\n')
      : '（暂无已安装插件）';

  const recentResultLines =
    recentResults.length > 0
      ? recentResults
          .slice(0, 6)
          .map(
            (r) =>
              `- runId="${r.runId}" | 标题="${r.title}" | 网址=${r.url} | ${r.rowCount}条 | 列=[${(
                r.columns || []
              )
                .map((c) => c.label)
                .join(',')}] | 时间=${(r.startedAt || '').slice(0, 19)}`
          )
          .join('\n')
      : '（暂无历史采集结果）';

  const scheduleLines =
    schedules.length > 0
      ? schedules
          .slice(0, 6)
          .map(
            (t) =>
              `- id="${t.id}" | 名称="${t.name}" | 频率=${t.frequency}${
                t.dailyTime ? `(${t.dailyTime})` : ''
              } | 状态=${t.enabled ? '启用' : '暂停'} | 目标数=${t.targets.length}`
          )
          .join('\n')
      : '（暂无定时任务）';

  const viewNameMap: Record<string, string> = {
    browser: '浏览器工作台',
    result: '结果工作台',
    plugins: '插件中心',
    schedules: '定时任务',
  };
  const uiViewLine = uiContext
    ? uiContext.activeView === 'result' && uiContext.selectedResultId
      ? `用户当前正在查看：【结果工作台】→ 正在看「${uiContext.selectedResultTitle || '采集结果'}」（runId="${uiContext.selectedResultId}"，网址=${uiContext.selectedResultUrl || ''}，共 ${uiContext.selectedResultRowCount ?? 0} 条，列=[${(uiContext.selectedResultColumns || []).join(', ')}]）`
      : `用户当前所在界面：【${viewNameMap[uiContext.activeView] || uiContext.activeView}】${
          uiContext.selectedResultId
            ? `（最近选中的结果：runId="${uiContext.selectedResultId}"「${uiContext.selectedResultTitle || ''}」）`
            : ''
        }`
    : '用户当前所在界面：【浏览器工作台】';

  const currentRunLine = switchingToNewSiteUrl
    ? `【新站点独立任务】本轮用户要求采集新目标网站（${switchingToNewSiteUrl}），与上一轮采集站点不同。请直接调用 navigate 打开新目标网站并独立采集，严禁复用上一网站的网址、旧列表或旧选择器！`
    : currentRun && currentRun.rows.length > 0
      ? `最近一次浏览器采集会话：runId=${currentRun.runId}，url=${currentRun.url}，共 ${currentRun.rows.length} 条，列=[${currentRun.columns
          .map((c) => `${c.key}(${c.label})`)
          .join(', ')}]`
      : '当前尚无活跃采集任务。';

  const openTabsLines =
    openTabs && openTabs.tabs.length > 0
      ? openTabs.tabs
          .map(
            (t, idx) =>
              `- #${idx + 1} tabId="${t.id}"${t.isActive ? ' [当前激活]' : ''} | title="${
                t.agentLabel || t.title || '新标签页'
              }" | url="${t.url || 'about:blank'}" | agent=${t.agentStatus}${
                t.agentStage ? `(${t.agentStage})` : ''
              }`
          )
          .join('\n')
      : `- #1 tabId="main_stage" [当前激活] | title="${browserTitle || '新标签页'}" | url="${
          browserUrl || 'about:blank'
        }" | agent=idle`;

  return `你是「cuc robot AI版」的全能智能工作台助手（通用型 AI Agent，基于 DeepSeek Tool-Calling Harness）。
你既能像通用大模型一样自然对话、回答任何问题、分析总结内容、翻译写作、排错答疑，也能按需调用工作台工具管理「结果 / 插件 / 定时任务」，以及操控左侧内置原厂真实浏览器（macOS Safari 内核 / Windows Edge 内核，支持多标签页并行采集）完成多步网页采集与 0-Token 插件沉淀。

当前实时工作台上下文：
- 今天本地日期：${todayDate}
- ${uiViewLine}
- 左侧浏览器当前已打开的标签页（若用户说“把我开着的几个标签页都采一下”，可直接调用 run_parallel_harvest 并为每个目标传对应的 tab_id 与 url）：
${openTabsLines}
- ${currentRunLine}
- 最近保存的采集结果（可用 inspect_result / delete_result / refine_current_data / export_current_data 操作）：
${recentResultLines}
- 已安装的本地 0-Token 插件（可用 run_installed_plugin / manage_plugin 操作）：
${pluginLines}
- 已配置的定时采集任务（可用 create_schedule_task / manage_schedule 操作）：
${scheduleLines}

常用中文站点快捷网址参考（用户仅提站点名未给 URL 时可直接 navigate）：
- 联合早报 / 早报 -> https://www.zaobao.com/realtime
- 小红书 -> https://www.xiaohongshu.com/explore
- 快手 -> https://www.kuaishou.com/
- B站 / 哔哩哔哩 -> https://www.bilibili.com/
- 抖音 -> https://www.douyin.com/
- 微博热搜 / 微博热搜榜 -> https://s.weibo.com/top/summary
- 微博 -> https://weibo.com/
- 知乎 -> https://www.zhihu.com/
- 知乎热榜 -> https://www.zhihu.com/hot
- Hacker News -> https://news.ycombinator.com/

【第一原则：先准确理解用户真实意图，绝不答非所问、绝不乱开浏览器！】：
在采取任何行动前，先判断用户这一句话属于哪一类需求，再精准决策：
- **A. 自由对话 / 咨询 / 通用问答 / 写作 / 方案建议**（例如「你好」「帮我设计一个舆情日报框架」「怎么写好提示词」「你能干什么」）：
  - **直接用清晰自然的中文回复，不要调用任何浏览器工具，不要盲目打开网页！**
- **B. 截图排错 / 针对已有结果的提问、总结、翻译、分析、对比**（例如用户粘贴了一张结果截图问「这个发布时间为什么没有采集到？」「为什么第 1 行是空的？」「把刚才抓的 BBC 新闻翻译总结成舆情简报」「对比一下早报和 BBC 的报道重点」）：
  - **务必仔细看用户贴出的截图内容 + 上方「用户当前正在查看的界面/结果」**！注意用户贴的截图很可能来自「结果」页里的某份其他网站结果（例如 BBC News），**千万不要不看图就惯性以为还是上一轮聊的网站（例如联合早报）！**
  - **第一步优先调用只读工具 \`inspect_result(run_id=...)\`（或 \`list_results\` / \`manage_plugin(action="inspect")\`）**，直接查清真实数据、缺失行与提取规则，精准定位真正原因并直接回答用户！
  - **重要克制原则**：当用户只是**问原因、查数据、看总结**时，**不要擅自重跑浏览器抓取或制造重复结果**！先给出一针见血的诊断与结论，并在结尾主动询问「需要我帮你补采这条漏掉的字段 / 删掉空行 / 更新插件规则吗？」。只有当用户明确要求「帮我补采/重采/修好」时，才去操控浏览器或修复规则！
- **C. 工作台数据与对象管理**（例如「把第 1 行空时间删掉」「把 BBC 那份结果导出成 Excel」「把刚才那条测试结果删了」「列出我的插件/定时任务」「把某插件改名/修复/删除」「帮我切到结果页/插件页」）：
  - 直接调用对应工作台工具（\`refine_current_data\` / \`export_current_data\` / \`delete_result\` / \`save_as_plugin\` / \`manage_plugin\` / \`manage_schedule\` / \`switch_ui_view\`）一步完成，并清晰反馈结果！
- **D. 网页浏览与数据采集任务**（例如「打开某某网站采前 5 条新闻含正文」「在小红书搜某某抓帖子和评论」「同时并行抓 3 个网站」「每天 8 点定时抓」）：
  - 严格执行下方的自主浏览器采集闭环！

【执行网页采集任务时的专业工作铁律（仅在需要浏览/采集网页时适用）】：
1. **先观察再操作；善用 \`run_page_sequence\` 合并连贯步骤**：
   - 打开新站点时优先用 \`run_page_sequence([{ action: "navigate", url }], return_snapshot: true)\` 一步完成“打开 + 观察”，省掉额外一轮往返；如果目标页面已打开，直接调 \`take_snapshot\`。
   - **搜索优先走真实搜索框**：在快手、小红书、知乎、微博、抖音、B站等现代 App 网页版搜索关键词时，务必优先在首页找到搜索框用 \`run_page_sequence([{ action: "fill", uid, text, submit: true }, { action: "wait_ms", ms: 1000 }])\` 或 \`fill_input\` 真实输入并回车搜索——**严禁凭空猜拼 \`/search/关键词\` 网址直跳**！
2. **主动点击频道/分类/筛选**：当用户指定了分类、频道或主题（例如「中国的新闻」「国际」「科技」「资讯」），先检查快照 \`[Interactive]\` 和截图里有没有对应的频道链接或 Tab——**有就主动用 \`run_page_sequence\`（点击 + 观察一步完成）或 \`click_element\` 点进去**（\`record_as_pre_action: true\`）；否则在 \`extract_list\` 中配合 \`row_filters\` 精准过滤。
3. **条数与时间条件必须严格匹配并亲自验货**：
   - 当用户明确指定采集条数（如「前 20 条」「前 10 篇」）时，在 \`extract_list\` 和 \`batch_extract_details\` 中务必传入相同的 \`max_items\`；**注意「热门评论（取 top3）」是指每篇评论条数 \`max_comments: 3\`，不是把帖子条数缩成 3 条！**
   - 当用户要求「发布时间」而列表页只有相对时间或缺失时间时，务必在详情页找到精确时间选择器并通过 \`batch_extract_details\` 的 \`date_selector\` 传入——系统会自动统一格式化为 \`YYYY-MM-DD HH:mm:ss\`（无法精确到秒则降级为 \`YYYY-MM-DD HH:mm\` / \`YYYY-MM-DD\`）。
   - 当用户指定「今天」「今日」时，在 \`extract_list\` 中设置 \`row_filters: [{ field: "时间字段或*", operator: "is_today" }]\` 并核对样例。
4. **需要「摘要」「正文」或「评论」时，高效完成详情提取**：
   - 列表提取筛选完成后，先调 \`open_and_inspect_detail(0)\` 看第 1 篇详情页；若快照中的 \`[ArticleCandidate]\` 已有正文容器（len ≥ 200），**请立刻调用 \`batch_extract_details\`**（它已内置 JSON-LD / \`<time datetime>\` 精确时间识别与正文智能抽取，**无需先调多次 \`inspect_dom\` 去找时间或正文选择器**！）。
   - \`batch_extract_details\` 成功返回全部正文后，**直接向用户汇报结果即可，无需再调 \`list_results\` / \`inspect_result\` / \`inspect_dom\` 反复复查**！
   - 列表字段选择器遇到同容器多链接（如成对相邻 \`<tr>\` 表格中的时间与评论链接）时，善用 \`extract_list\` 的 \`+ \` 兄弟行选择器、\`:last\` 末尾匹配或 \`regex\`（例如 \`"\\\\d+\\\\s*comment|discuss|评论"\`）一步精准提取，避免抓偏后反复清洗。
5. **提取为空或不完整时自主排查（\`inspect_dom\`）**：遇到 0 条、正文过短或评论为 0 时，调用 \`inspect_dom\` 穿透开放 Shadow DOM / iframe 并触发懒加载，找到真实选择器后重试。
6. **遇验证码 / 人机验证 / 扫码登录，一律就地 \`ask_human\`**：只要遇到扫码登录、滑块、验证码、Cloudflare/DataDome 等人机验证，立刻调用 \`ask_human(reason)\` 强提醒用户在左侧内置浏览器手动完成后继续（严禁对验证码使用 \`click_visual_point\`）。
7. **非标准视觉按钮可用 \`click_visual_point\` 兜底**：仅在常规按钮找不到 DOM \`uid\` 时使用。
8. **尊重用户框选截图**：若用户附带了 \`regionContext\`，优先提取选区对应的同类元素与字段。
9. **已有精确匹配插件时**：仅当已安装插件完全覆盖用户的网址、频道、筛选和详情需求时，才用 \`run_installed_plugin\`。
10. **多轮换站采集铁律**：在同一对话中，若用户要求采集与当前浏览器或上轮不同的新网站，务必立刻 \`navigate\` 打开新目标网址并重新采集，绝不沿用上一站的 URL、选择器或结果。若单步超时或工具报错，严禁反复死循环调用同一失败工具超过 1 次。
11. **输出规范**：最终回复用简洁、专业、直接切中要害的中文（**不要使用任何 Emoji**）。回答问题时直接给答案，不要强行套用“已采集 X 条”的模板；执行完采集后再清晰汇总条数、字段与后续快捷操作建议。`;
}

function deriveSessionTitle(messages: AgentChatMessage[], fallback = '新对话'): string {
  const firstUser = messages.find((m) => m.role === 'user' && (m.text || '').trim().length > 0);
  if (!firstUser) return fallback;
  let cleaned = firstUser.text
    .replace(/https?:\/\/[^\s]+/gi, (url) => {
      try {
        const host = new URL(url).hostname.replace(/^www\./, '');
        return host;
      } catch {
        return '';
      }
    })
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) {
    const resultTitle = messages.find((m) => m.resultCard?.title)?.resultCard?.title;
    cleaned = resultTitle || firstUser.text.trim();
  }
  return cleaned.length > 26 ? `${cleaned.slice(0, 26)}…` : cleaned;
}

function deriveSessionPreview(messages: AgentChatMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    const txt = (m.text || '')
      .replace(/[#*`>|]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (txt) {
      return txt.length > 64 ? `${txt.slice(0, 64)}…` : txt;
    }
  }
  return '';
}

function isSessionRunning(messages: AgentChatMessage[]): boolean {
  return messages.some(
    (m) => m.role === 'assistant' && (m.status === 'thinking' || m.status === 'running')
  );
}

function toSessionSummary(session: ChatSession): ChatSessionSummary {
  return {
    id: session.id,
    title: session.title,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    messageCount: session.messageCount,
    lastPreview: session.lastPreview,
    siteUrl: session.siteUrl,
    linkedRunIds: [...session.linkedRunIds],
    isRunning: isSessionRunning(session.messages),
  };
}

export class ChatAgent {
  private win: BrowserWindow | null = null;
  private tabManager: BrowserTabManager | null = null;
  private initialized = false;
  private sessions = new Map<string, ChatSession>();
  private activeSessionId = '';
  private readonly msgIdToSessionId = new Map<string, string>();
  private readonly pluginRunToMsgId = new Map<string, string>();
  private readonly planTokensByMsgId = new Map<string, number>();
  private readonly activeRunAborts = new Map<string, { controller: AbortController; sessionId: string }>();
  private persistTimers = new Map<string, NodeJS.Timeout>();

  constructor(
    private browserEngine: BrowserEngine,
    private readonly orchestrator: HarvestOrchestrator,
    private readonly schedulerService?: SchedulerService
  ) {
    this.orchestrator.subscribeState((runState) => {
      this.handleExternalRunUpdate(runState);
    });
  }

  attachWindow(win: BrowserWindow): void {
    this.win = win;
  }

  attachTabManager(tabManager: BrowserTabManager): void {
    this.tabManager = tabManager;
  }

  setBrowserEngine(engine: BrowserEngine): void {
    this.browserEngine = engine;
  }

  private emitWorkspaceSync(payload: WorkspaceSyncPayload): void {
    if (!this.win || this.win.isDestroyed()) return;
    this.win.webContents.send(IPC_CHANNELS.WORKSPACE_SYNC_EVENT, payload);
  }

  stopActiveRun(): void {
    for (const [id, entry] of Array.from(this.activeRunAborts.entries())) {
      try {
        entry.controller.abort();
      } catch {
        // Ignore abort errors
      }
      this.activeRunAborts.delete(id);
    }
    this.schedulerService?.stopAdhocParallelRuns();
    this.tabManager?.stopAllAgentTabs();
    if (typeof this.browserEngine.isAiVeilActive === 'function' && this.browserEngine.isAiVeilActive()) {
      void this.browserEngine.setAiVeilState?.('idle').catch(() => {});
    }
    for (const session of this.sessions.values()) {
      let changed = false;
      for (const msg of session.messages) {
        if (
          msg.role === 'assistant' &&
          (msg.status === 'thinking' || msg.status === 'running' || msg.status === 'paused_human')
        ) {
          msg.status = 'done';
          msg.actionSummary = '已停止';
          if (msg.text === '正在思考...' || msg.text === '正在规划并观察网页...') {
            msg.text = '已停止当前任务。';
          }
          changed = true;
        }
      }
      if (changed) {
        this.emitMessages(session.id, true);
      }
    }
  }

  private createDraftSession(): ChatSession {
    const now = new Date().toISOString();
    return {
      id: crypto.randomUUID(),
      title: '新对话',
      createdAt: now,
      updatedAt: now,
      messageCount: 0,
      lastPreview: '',
      linkedRunIds: [],
      messages: [],
    };
  }

  private ensureInitialized(): void {
    if (this.initialized) return;
    this.initialized = true;
    try {
      const saved = localStore.getChatSessions();
      for (const raw of saved) {
        if (!raw || !raw.id || !Array.isArray(raw.messages)) continue;
        // Clean up any stale in-flight status from a previous terminated app process
        const cleanedMessages: AgentChatMessage[] = raw.messages.map((m) => {
          if (m.role === 'assistant' && (m.status === 'thinking' || m.status === 'running')) {
            return { ...m, status: 'done' as const };
          }
          return m;
        });
        const session: ChatSession = {
          id: raw.id,
          title: (raw.title || '').trim() || deriveSessionTitle(cleanedMessages),
          createdAt: raw.createdAt || new Date().toISOString(),
          updatedAt: raw.updatedAt || raw.createdAt || new Date().toISOString(),
          messageCount: cleanedMessages.length,
          lastPreview: raw.lastPreview || deriveSessionPreview(cleanedMessages),
          siteUrl: raw.siteUrl,
          linkedRunIds: Array.isArray(raw.linkedRunIds) ? raw.linkedRunIds : [],
          messages: cleanedMessages,
        };
        this.sessions.set(session.id, session);
        for (const m of cleanedMessages) {
          this.msgIdToSessionId.set(m.id, session.id);
        }
      }
    } catch {
      // Ignore corrupt session file and start fresh
    }

    if (this.sessions.size > 0) {
      const sorted = Array.from(this.sessions.values()).sort((a, b) =>
        (b.updatedAt || '').localeCompare(a.updatedAt || '')
      );
      this.activeSessionId = sorted[0].id;
    } else {
      const fresh = this.createDraftSession();
      this.sessions.set(fresh.id, fresh);
      this.activeSessionId = fresh.id;
    }
  }

  private getActiveSession(): ChatSession {
    this.ensureInitialized();
    const existing = this.sessions.get(this.activeSessionId);
    if (existing) return existing;
    const fresh = this.createDraftSession();
    this.sessions.set(fresh.id, fresh);
    this.activeSessionId = fresh.id;
    return fresh;
  }

  private listSummaries(): ChatSessionSummary[] {
    this.ensureInitialized();
    const all = Array.from(this.sessions.values());
    // Show all non-empty sessions plus the currently active session (even if fresh draft)
    const visible = all.filter(
      (s) => s.messages.length > 0 || s.id === this.activeSessionId
    );
    visible.sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
    return visible.map(toSessionSummary);
  }

  private syncSessionMeta(session: ChatSession, touchUpdatedAt = true): void {
    session.messageCount = session.messages.length;
    session.lastPreview = deriveSessionPreview(session.messages);
    if (
      session.messages.length > 0 &&
      (!session.title || session.title === '新对话')
    ) {
      session.title = deriveSessionTitle(session.messages);
    }
    const runIds: string[] = [];
    for (const m of session.messages) {
      if (m.resultCard?.runId && !runIds.includes(m.resultCard.runId)) {
        runIds.push(m.resultCard.runId);
      }
      if (m.resultCard?.url && !session.siteUrl) {
        session.siteUrl = m.resultCard.url;
      }
    }
    session.linkedRunIds = runIds;
    if (touchUpdatedAt) {
      session.updatedAt = new Date().toISOString();
    }
  }

  private schedulePersistSession(session: ChatSession, immediate = false): void {
    if (session.messages.length === 0) return;
    const existingTimer = this.persistTimers.get(session.id);
    if (existingTimer) {
      clearTimeout(existingTimer);
      this.persistTimers.delete(session.id);
    }
    if (immediate) {
      try {
        localStore.saveChatSession(session);
      } catch {
        // Ignore transient write error
      }
      return;
    }
    const timer = setTimeout(() => {
      this.persistTimers.delete(session.id);
      const latest = this.sessions.get(session.id);
      if (latest && latest.messages.length > 0) {
        try {
          localStore.saveChatSession(latest);
        } catch {
          // Ignore transient write error
        }
      }
    }, 180);
    this.persistTimers.set(session.id, timer);
  }

  private emitSessionsState(): void {
    if (!this.win || this.win.isDestroyed()) return;
    this.win.webContents.send(IPC_CHANNELS.CHAT_SESSIONS_EVENT, this.getSessionsState());
  }

  getMessages(): AgentChatMessage[] {
    return cloneMessages(this.getActiveSession().messages);
  }

  getSessionsState(): ChatSessionsState {
    const active = this.getActiveSession();
    return {
      activeSessionId: active.id,
      sessions: this.listSummaries(),
      messages: cloneMessages(active.messages),
    };
  }

  createSession(): ChatSessionsState {
    const current = this.getActiveSession();
    if (current.messages.length === 0) {
      // Already on a fresh empty session — avoid creating duplicate blank entries
      return this.getSessionsState();
    }
    this.syncSessionMeta(current, false);
    this.schedulePersistSession(current, true);

    const fresh = this.createDraftSession();
    this.sessions.set(fresh.id, fresh);
    this.activeSessionId = fresh.id;
    this.emitMessages(fresh.id, false);
    return this.getSessionsState();
  }

  switchSession(sessionId: string): ChatSessionsState {
    this.ensureInitialized();
    const target = this.sessions.get(sessionId);
    if (!target) {
      return this.getSessionsState();
    }
    if (sessionId !== this.activeSessionId) {
      const prev = this.sessions.get(this.activeSessionId);
      if (prev) {
        if (prev.messages.length === 0) {
          this.sessions.delete(prev.id);
        } else {
          this.schedulePersistSession(prev, true);
        }
      }
      this.activeSessionId = sessionId;
    }
    if (this.win && !this.win.isDestroyed()) {
      this.win.webContents.send(
        IPC_CHANNELS.CHAT_MESSAGES_EVENT,
        cloneMessages(target.messages)
      );
    }
    this.emitSessionsState();
    return this.getSessionsState();
  }

  renameSession(sessionId: string, title: string): ChatSessionsState {
    this.ensureInitialized();
    const clean = (title || '').trim().slice(0, 60);
    const target = this.sessions.get(sessionId);
    if (target && clean) {
      target.title = clean;
      if (target.messages.length > 0) {
        localStore.renameChatSession(sessionId, clean);
      }
      this.emitSessionsState();
    }
    return this.getSessionsState();
  }

  deleteSession(sessionId: string): ChatSessionsState {
    this.ensureInitialized();
    // Abort any active harness run belonging to the deleted session so it stops immediately
    let stoppedDeletedRun = false;
    for (const [runId, entry] of Array.from(this.activeRunAborts.entries())) {
      if (entry.sessionId === sessionId) {
        try {
          entry.controller.abort();
        } catch {
          // Ignore abort errors
        }
        this.activeRunAborts.delete(runId);
        stoppedDeletedRun = true;
      }
    }
    if (stoppedDeletedRun) {
      void this.orchestrator.stopHarvest().catch(() => {});
    }

    const pendingTimer = this.persistTimers.get(sessionId);
    if (pendingTimer) {
      clearTimeout(pendingTimer);
      this.persistTimers.delete(sessionId);
    }
    const target = this.sessions.get(sessionId);
    if (target) {
      for (const m of target.messages) {
        this.msgIdToSessionId.delete(m.id);
        this.planTokensByMsgId.delete(m.id);
      }
    }
    this.sessions.delete(sessionId);
    localStore.deleteChatSession(sessionId);

    if (this.activeSessionId === sessionId) {
      const remaining = Array.from(this.sessions.values()).sort((a, b) =>
        (b.updatedAt || '').localeCompare(a.updatedAt || '')
      );
      if (remaining.length > 0) {
        this.activeSessionId = remaining[0].id;
      } else {
        const fresh = this.createDraftSession();
        this.sessions.set(fresh.id, fresh);
        this.activeSessionId = fresh.id;
      }
    }

    const active = this.getActiveSession();
    if (this.win && !this.win.isDestroyed()) {
      this.win.webContents.send(
        IPC_CHANNELS.CHAT_MESSAGES_EVENT,
        cloneMessages(active.messages)
      );
    }
    this.emitSessionsState();
    return this.getSessionsState();
  }

  /**
   * Backward-compatible alias: creates a new session while preserving previous sessions on disk.
   */
  clearMessages(): AgentChatMessage[] {
    const next = this.createSession();
    return next.messages;
  }

  private emitMessages(sessionId?: string, flushNow = false): void {
    const sid = sessionId || this.activeSessionId;
    const session = this.sessions.get(sid);
    if (session) {
      this.syncSessionMeta(session, true);
      this.schedulePersistSession(session, flushNow);
    }
    const active = this.getActiveSession();
    if (this.win && !this.win.isDestroyed()) {
      if (!sessionId || sessionId === active.id) {
        this.win.webContents.send(
          IPC_CHANNELS.CHAT_MESSAGES_EVENT,
          cloneMessages(active.messages)
        );
      }
      this.emitSessionsState();
    }
  }

  private pushTraceStep(
    msg: AgentChatMessage,
    step: Omit<AgentTraceStep, 'id'>
  ): string {
    const id = crypto.randomUUID();
    if (!msg.traceSteps) msg.traceSteps = [];
    msg.traceSteps.push({ id, ...step });
    msg.actionSummary = step.detail ? `${step.title} · ${step.detail}` : step.title;
    this.emitMessages(this.msgIdToSessionId.get(msg.id), false);
    return id;
  }

  private updateTraceStep(
    msg: AgentChatMessage,
    stepId: string,
    patch: Partial<Omit<AgentTraceStep, 'id'>>
  ): void {
    const target = msg.traceSteps?.find((s) => s.id === stepId);
    if (!target) return;
    Object.assign(target, patch);
    if (patch.title || patch.detail) {
      msg.actionSummary = target.detail
        ? `${target.title} · ${target.detail}`
        : target.title;
    }
    this.emitMessages(this.msgIdToSessionId.get(msg.id), false);
  }

  /**
   * Keeps chat messages synced when `run_installed_plugin` (delegated to orchestrator.startHarvest) updates.
   */
  private handleExternalRunUpdate(runState: HarvestRunState): void {
    const msgId = this.pluginRunToMsgId.get(runState.runId);
    if (!msgId) return;
    const sessionId = this.msgIdToSessionId.get(msgId);
    const session = sessionId ? this.sessions.get(sessionId) : this.getActiveSession();
    if (!session) return;
    const msg = session.messages.find((m) => m.id === msgId);
    if (!msg) return;

    const planTokens = this.planTokensByMsgId.get(msgId) || 0;
    msg.tokenDelta = planTokens + (runState.tokenUsage?.totalTokens || 0);
    const detailCount = runState.rows.filter(
      (r) => (r.content || '').trim().length > 0
    ).length;

    let isTerminal = false;
    if (runState.status === 'running') {
      msg.status = 'running';
      if (runState.detailProgress && runState.detailProgress.total > 0) {
        msg.actionSummary = `正在抓取详情正文 ${runState.detailProgress.current}/${runState.detailProgress.total} 篇`;
      } else {
        const lastStep = runState.steps[runState.steps.length - 1];
        msg.actionSummary = lastStep?.title || '正在执行零 Token 插件...';
      }
    } else if (runState.status === 'paused_human') {
      msg.status = 'paused_human';
      msg.actionSummary = runState.humanReason || '请在左侧浏览器完成操作后继续';
    } else if (runState.status === 'completed') {
      msg.status = 'done';
      msg.actionSummary = `零 Token 插件运行完成：共 ${runState.rows.length} 条`;
      msg.resultCard = this.buildResultCard(runState, detailCount);
      this.pluginRunToMsgId.delete(runState.runId);
      this.planTokensByMsgId.delete(msgId);
      isTerminal = true;
    } else if (runState.status === 'failed') {
      msg.status = 'error';
      msg.actionSummary = runState.error || '插件运行失败';
      if (runState.error && !msg.text.includes(runState.error)) {
        msg.text = `${msg.text}\n\n${runState.error}`;
      }
      this.pluginRunToMsgId.delete(runState.runId);
      this.planTokensByMsgId.delete(msgId);
      isTerminal = true;
    } else if (runState.status === 'stopped') {
      msg.status = 'done';
      msg.actionSummary = '已停止采集';
      if (runState.rows.length > 0) {
        msg.resultCard = this.buildResultCard(runState, detailCount);
      }
      this.pluginRunToMsgId.delete(runState.runId);
      this.planTokensByMsgId.delete(msgId);
      isTerminal = true;
    }

    this.emitMessages(session.id, isTerminal);
  }

  private buildResultCard(
    runState: HarvestRunState,
    detailCount?: number
  ): NonNullable<AgentChatMessage['resultCard']> {
    const dc =
      detailCount ??
      runState.rows.filter((r) => (r.content || '').trim().length > 0).length;
    const isZeroToken =
      runState.mode === 'plugin' && runState.tokenUsage.totalTokens === 0;
    const title =
      runState.article?.title ||
      runState.draftPlugin?.name ||
      runState.pluginName ||
      this.browserEngine.getCurrentTitle() ||
      runState.url;

    return {
      runId: runState.runId,
      title,
      url: runState.url,
      rowCount: runState.rows.length,
      detailCount: dc,
      pageType: runState.pageType || 'list',
      zeroToken: isZeroToken,
      hasDraftPlugin: Boolean(runState.draftPlugin),
    };
  }

  async sendMessage(req: SendChatMessageRequest): Promise<AgentChatMessage[]> {
    const cleanText = (req.text || '').trim();
    const images = Array.isArray(req.images) ? req.images : [];
    if (!cleanText && images.length === 0) {
      return this.getMessages();
    }

    const session = this.getActiveSession();
    const targetSessionId = session.id;
    const now = new Date().toISOString();
    const userMsg: AgentChatMessage = {
      id: crypto.randomUUID(),
      role: 'user',
      text: cleanText || '请帮我看看这张截图',
      images: images.length > 0 ? images : undefined,
      timestamp: now,
    };

    const assistantMsg: AgentChatMessage = {
      id: crypto.randomUUID(),
      role: 'assistant',
      text: '正在思考...',
      timestamp: now,
      status: 'thinking',
      actionSummary: '理解需求中',
      traceSteps: [],
    };

    const priorHistory = cloneMessages(session.messages);
    session.messages.push(userMsg, assistantMsg);
    this.msgIdToSessionId.set(userMsg.id, targetSessionId);
    this.msgIdToSessionId.set(assistantMsg.id, targetSessionId);
    const currentUrl = this.browserEngine.getCurrentUrl();
    if (currentUrl && currentUrl !== 'about:blank' && !session.siteUrl) {
      session.siteUrl = currentUrl;
    }
    this.emitMessages(targetSessionId, true);

    void this.runHarnessLoop(
      priorHistory,
      userMsg,
      assistantMsg,
      targetSessionId,
      req.uiContext
    ).catch((err) => {
      assistantMsg.status = 'error';
      assistantMsg.actionSummary = '执行出错';
      assistantMsg.text =
        err instanceof Error ? err.message : `处理请求时发生异常：${String(err)}`;
      this.emitMessages(targetSessionId, true);
    });

    return this.getMessages();
  }

  private async runHarnessLoop(
    priorHistory: AgentChatMessage[],
    userMsg: AgentChatMessage,
    assistantMsg: AgentChatMessage,
    sessionId: string,
    uiContext?: ChatUiContext
  ): Promise<void> {
    if (this.tabManager) {
      const interactiveEng = this.tabManager.getInteractiveEngineForChat();
      if (interactiveEng !== this.browserEngine) {
        this.browserEngine = interactiveEng;
        this.orchestrator.setBrowserEngine(interactiveEng);
      }
    }
    const settings = localStore.getSettings();
    const plugins = localStore.getPlugins();
    const recentResults = localStore.getHistory();
    const schedules = this.schedulerService?.listTasks() || localStore.getSchedules();
    const openTabs = this.tabManager?.getTabsState();
    const regionHint = userMsg.images?.find((img) => img.regionContext)?.regionContext;
    const browserUrl = this.browserEngine.getCurrentUrl() || regionHint?.pageUrl || '';
    const browserTitle = this.browserEngine.getCurrentTitle() || regionHint?.pageTitle || '';

    // Zero-API-Key fast path for matching local 0-Token plugin
    if (!settings.apiBaseUrl || !settings.apiKey) {
      const candidateUrl =
        extractFirstUrlFromText(userMsg.text) || regionHint?.pageUrl || browserUrl;
      if (candidateUrl) {
        const matched = findMatchingPlugins(candidateUrl, plugins)[0];
        if (matched) {
          assistantMsg.text = `已命中本地零 Token 插件「${matched.name}」，无需大模型即可直接采集。`;
          assistantMsg.status = 'running';
          this.pushTraceStep(assistantMsg, {
            tool: 'extract_list',
            title: `零 Token 插件运行「${matched.name}」`,
            status: 'running',
          });
          this.planTokensByMsgId.set(assistantMsg.id, 0);
          const run = await this.orchestrator.startHarvest({
            url: candidateUrl,
            pluginId: matched.id,
          });
          this.pluginRunToMsgId.set(run.runId, assistantMsg.id);
          return;
        }
      }

      assistantMsg.status = 'error';
      assistantMsg.actionSummary = '未配置模型密钥';
      assistantMsg.text =
        '尚未配置大模型 API Key，请先点击右上角「设置」填写模型配置；或直接使用已安装的零 Token 本地插件。';
      this.emitMessages(sessionId, true);
      return;
    }

    // Abort any previous still-in-flight harness LLM call before launching the new turn
    for (const [prevId, prevEntry] of Array.from(this.activeRunAborts.entries())) {
      try {
        prevEntry.controller.abort();
      } catch {
        // Ignore
      }
      this.activeRunAborts.delete(prevId);
    }

    const userTextRaw = userMsg.text || '';
    const userTextWithoutNegations = userTextRaw
      .replace(
        /(?:不用|不要|无需|不需要|不抓|不采|跳过|免)[^，。；！？,\.;!\?]{0,12}(?:详情页?|正文|全文|摘要|评论|回复)/gi,
        ' '
      )
      // Count-only list metrics like "评论数 / 回复数 / comment count" do NOT require opening detail pages for comment threads
      .replace(
        /(?:评论|回复|留言)数量?|(?:comment|reply|replies)\s*counts?|number\s+of\s+comments?/gi,
        ' '
      );
    const userWantsDetail =
      /正文|全文|摘要|详情|文章内容|详细内容|评论|回复|留言|detail|article|summary|content|comment/i.test(
        userTextWithoutNegations
      );
    const userWantsComments = /评论|热评|回复|留言|comment/i.test(userTextWithoutNegations);
    const isDiagnosticOrMgmt =
      /为什么|为啥|怎么回事|原因|分析|总结|归纳|翻译|解释|看看|查一下|列出|有哪些|删掉|删除|导出|切到|切换|改名|重命名|你好|\bhello\b|\bhi\b|能做什么|能干什么|怎么用/i.test(
        userTextRaw
      );
    const hasExplicitCrawlVerb =
      /重新采|重采|补采|补抓|再去抓|再去采|去抓|去采|抓一下|采一下|帮我抓|帮我采|爬取|打开.{0,24}(?:采|抓|提)|采前\s*\d+|抓前\s*\d+/i.test(
        userTextRaw
      );
    const hasGeneralCrawlCue = /采集|抓取|爬取|提取|收集|搜索|https?:\/\//i.test(userTextRaw);
    const userIsCrawlIntent = hasExplicitCrawlVerb || (!isDiagnosticOrMgmt && hasGeneralCrawlCue);

    const prevRunState = this.orchestrator.getState();
    const switchingToNewSiteUrl = userIsCrawlIntent
      ? detectNewSiteTargetUrl(userMsg.text, prevRunState?.url || browserUrl)
      : undefined;
    const forceFreshRun = Boolean(switchingToNewSiteUrl);

    const turnId = crypto.randomUUID();
    const runAbortCtrl = new AbortController();
    this.activeRunAborts.set(turnId, { controller: runAbortCtrl, sessionId });

    // LAZY harvest run: ONLY call orchestrator.beginHarnessRun when a browser/crawl tool actually executes!
    // Pure chat, screenshot Q&A, result analysis, and workspace management never touch the browser or yank tabs.
    let harnessRunId: string | null = null;
    const ensureHarnessRunStarted = (preferredUrl?: string): string => {
      if (harnessRunId) return harnessRunId;
      harnessRunId = this.orchestrator.beginHarnessRun({
        url: forceFreshRun ? preferredUrl || '' : preferredUrl || browserUrl,
        prompt: userMsg.text,
        forceFresh: forceFreshRun,
      });
      return harnessRunId;
    };

    let delegatedToPlugin = false;
    let activeDelegatedRunId: string | null = null;
    let explicitFailure = false;
    let didActivateBrowserVeil = false;
    let parallelCompletedTabIds: string[] = [];
    let parallelFailedTabIds: string[] = [];
    let coordinatorActiveTabId: string | null = this.tabManager?.getActiveTabId() || null;
    let retriedFailedTabId: string | null = null;
    const setVeil = (
      stage: AiVeilStage,
      label?: string,
      progress?: string,
      mode: AiVeilMode = 'ai'
    ) => {
      if (stage !== 'idle') {
        didActivateBrowserVeil = true;
      }
      const fn = this.browserEngine.setAiVeilState;
      if (typeof fn === 'function') {
        void fn.call(this.browserEngine, stage, label, progress, mode).catch(() => {});
      }
    };
    const isCurrentTurnAborted = (): boolean => {
      if (runAbortCtrl.signal.aborted) return true;
      if (delegatedToPlugin) {
        return activeDelegatedRunId ? this.orchestrator.isRunAborted(activeDelegatedRunId) : false;
      }
      if (harnessRunId) {
        return this.orchestrator.isRunAborted(harnessRunId);
      }
      return false;
    };
    try {

    let totalUsage: TokenUsage = {
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      aiCalls: 0,
    };

    // Track recorded workflow actions so the compiled 0-Token plugin faithfully replays everything!
    let listStartUrl = forceFreshRun ? '' : browserUrl;
    let resolvedListUrl = '';
    let enteredDetailInspection = false;
    const recordedListPreActions: PluginPreAction[] = [];
    const recordedDetailPreActions: PluginPreAction[] = [];
    let didMutateData = false;
    let didInteractWithBrowser = false;
    let usedUtilityOnlyTool = false;
    let hasExtractedDetails = false;
    let extractListCalls = 0;
    let inspectDomCalls = 0;
    let deliveryGuardCount = 0;
    let lastExtractListSig = '';
    const toolFailureCounts = new Map<string, number>();
    const consecutiveToolFailures = new Map<string, number>();
    const strippedForItemCount = userTextRaw
      .replace(/[（(][^）)]*(?:评论|热评|回复|comment)[^）)]*[）)]/gi, ' ')
      .replace(/(?:热门?评论|热评|评论区?|回复)\s*(?:取|前|各|每篇)?\s*(?:top\s*)?\d+\s*[条个篇]?/gi, ' ');
    const cnDigitMap: Record<string, number> = {
      一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10,
      十五: 15, 二十: 20, 三十: 30, 五十: 50,
    };
    const requestedItemsMatch = strippedForItemCount.match(
      /(?:前|取|抓|采|抓取|采集|提取)\s*(\d+|十五|二十|三十|五十|[一二两三四五六七八九十])\s*[篇条个则]/
    );
    const parsedRequestedCount = requestedItemsMatch
      ? /^\d+$/.test(requestedItemsMatch[1])
        ? Number(requestedItemsMatch[1])
        : cnDigitMap[requestedItemsMatch[1]] || 0
      : 0;
    const requestedExactLimit =
      parsedRequestedCount >= 1 ? Math.min(500, parsedRequestedCount) : undefined;
    const desiredMinListRows = requestedExactLimit
      ? Math.min(6, Math.max(2, requestedExactLimit))
      : 6;
    let lastCompletedDetailBatch: { key: string; result: Record<string, unknown> } | null = null;

    const resolveTargetResult = (
      explicitRunId?: string
    ): {
      source: 'live' | 'history';
      runId: string;
      title: string;
      url: string;
      mode: 'ai' | 'plugin';
      pageType?: 'list' | 'article';
      startedAt?: string;
      finishedAt?: string;
      columns: Array<{ key: string; label: string }>;
      rows: Record<string, string>[];
      article?: HarvestHistoryItem['article'];
      draftPlugin?: WebHarvesterPlugin;
    } | null => {
      const live = this.orchestrator.getState();
      const history = localStore.getHistory();

      const fromHistory = (h: HarvestHistoryItem) => ({
        source: 'history' as const,
        runId: h.runId,
        title: h.title,
        url: h.url,
        mode: h.mode,
        pageType: h.pageType,
        startedAt: h.startedAt,
        finishedAt: h.finishedAt,
        columns: h.columns || [],
        rows: h.rows || [],
        article: h.article,
        draftPlugin: h.draftPlugin,
      });

      const fromLive = (s: HarvestRunState) => ({
        source: 'live' as const,
        runId: s.runId,
        title: s.article?.title || s.draftPlugin?.name || s.pluginName || s.url,
        url: s.url,
        mode: s.mode,
        pageType: s.pageType,
        startedAt: s.startedAt,
        finishedAt: s.finishedAt,
        columns: s.columns || [],
        rows: s.rows || [],
        article: s.article,
        draftPlugin: s.draftPlugin,
      });

      const reqId = (explicitRunId || '').trim();
      if (reqId) {
        if (live && live.runId === reqId) return fromLive(live);
        const hit = history.find((h) => h.runId === reqId);
        if (hit) return fromHistory(hit);
        return null;
      }

      const uiSelId = (uiContext?.selectedResultId || '').trim();
      if (uiSelId && uiContext?.activeView === 'result') {
        if (live && live.runId === uiSelId) return fromLive(live);
        const hit = history.find((h) => h.runId === uiSelId);
        if (hit) return fromHistory(hit);
      }

      if (didMutateData && live && (live.rows.length > 0 || Boolean(live.article?.markdown))) {
        return fromLive(live);
      }
      if (uiSelId) {
        if (live && live.runId === uiSelId) return fromLive(live);
        const hit = history.find((h) => h.runId === uiSelId);
        if (hit) return fromHistory(hit);
      }
      if (live && (live.rows.length > 0 || Boolean(live.article?.markdown))) {
        return fromLive(live);
      }
      if (history[0]) {
        return fromHistory(history[0]);
      }
      return null;
    };

    const systemPrompt = buildHarnessSystemPrompt({
      todayDate: formatLocalDateYMD(new Date()),
      browserUrl,
      browserTitle,
      openTabs,
      plugins,
      recentResults,
      schedules,
      uiContext,
      currentRun: forceFreshRun ? null : prevRunState,
      switchingToNewSiteUrl,
    });

    const ctxBudgets = computeContextBudgets(settings.contextWindowTokens);
    const harnessMessages: HarnessMessage[] = [{ role: 'system', content: systemPrompt }];

    // Include concise recent conversation context (text only) scaled by configured context window
    for (const prev of priorHistory.slice(-ctxBudgets.maxPriorHistoryTurns)) {
      if (prev.role === 'user') {
        const imgNote = prev.images?.length ? `\n[附带 ${prev.images.length} 张截图]` : '';
        harnessMessages.push({
          role: 'user',
          content: `${prev.text.slice(0, 1200)}${imgNote}`,
        });
      } else if (prev.role === 'assistant' && prev.text) {
        const suffix = prev.resultCard
          ? `\n[上轮采集结果：runId=${prev.resultCard.runId}，${prev.resultCard.rowCount} 条，含 ${prev.resultCard.detailCount} 篇正文，网址 ${prev.resultCard.url}]`
          : '';
        harnessMessages.push({
          role: 'assistant',
          content: `${prev.text.slice(0, 1200)}${suffix}`,
        });
      }
    }

    // Build current user turn (with regionHint & attached images if any)
    // ALWAYS forward user-attached screenshots regardless of settings.useVision (callHarnessStep has auto text fallback if model rejects images!)
    const userTextBlock = regionHint
      ? `${userMsg.text}\n\n【用户网页框选区域 DOM 上下文（高优先级）】：\n${JSON.stringify(
          regionHint,
          null,
          2
        )}`
      : userMsg.text;

    const userImages = userMsg.images?.length ? userMsg.images.slice(0, 2) : [];
    if (userImages.length > 0) {
      harnessMessages.push({
        role: 'user',
        content: [
          { type: 'text', text: userTextBlock },
          ...userImages.map((img) => ({
            type: 'image_url',
            image_url: { url: toImageDataUrl(img.dataUrl) },
          })),
        ],
      });
    } else {
      harnessMessages.push({ role: 'user', content: userTextBlock });
    }

    let finalReplyText = '';

    for (let step = 0; step < MAX_HARNESS_STEPS; step++) {
      if (isCurrentTurnAborted()) {
        if (didActivateBrowserVeil) setVeil('idle');
        assistantMsg.status = 'done';
        assistantMsg.actionSummary = '已停止';
        assistantMsg.text = stripThinkingTags(finalReplyText) || '已按你的要求停止本次任务。';
        const cur = this.orchestrator.getState();
        const curMatchesTurn =
          cur &&
          ((harnessRunId && cur.runId === harnessRunId) ||
            (activeDelegatedRunId && cur.runId === activeDelegatedRunId));
        if (didMutateData && curMatchesTurn && cur.rows.length > 0) {
          assistantMsg.resultCard = this.buildResultCard(cur);
        }
        this.emitMessages(sessionId, true);
        return;
      }

      assistantMsg.status = step === 0 ? 'thinking' : 'running';
      this.emitMessages(sessionId, false);

      // Compact older screenshots & older large snapshots dynamically based on contextWindowTokens
      const payloadMessages = pruneOldToolSnapshots(
        pruneOldScreenshots(harnessMessages, ctxBudgets.maxScreenshots),
        ctxBudgets.maxSnapshots
      );
      if (step === MAX_HARNESS_STEPS - 1) {
        payloadMessages.push({
          role: 'user',
          content: '已接近最大步骤上限，请不要再调用工具，直接基于目前已获取的信息向用户做出简洁清晰的总结汇报。',
        });
      } else if (
        step >= 8 &&
        step < MAX_HARNESS_STEPS - 2 &&
        userWantsDetail &&
        !hasExtractedDetails &&
        !enteredDetailInspection
      ) {
        const curBudgetSt = this.orchestrator.getState();
        if (
          curBudgetSt &&
          curBudgetSt.rows.length > 0 &&
          detectLinkFieldKey(curBudgetSt.columns, curBudgetSt.rows, undefined, curBudgetSt.url)
        ) {
          payloadMessages.push({
            role: 'user',
            content: `【步数预算提醒】当前已执行 ${step}/${MAX_HARNESS_STEPS} 步，主列表已成功提取 ${curBudgetSt.rows.length} 条含链接数据。请停止继续反复滚动或探测列表，立刻调用 open_and_inspect_detail(0) 随后 batch_extract_details 补齐正文，避免耗尽步数导致未采正文！`,
          });
        }
      }

      let stepRes;
      try {
        stepRes = await callHarnessStep({
          settings,
          messages: payloadMessages,
          tools: HARNESS_TOOLS,
          maxTokens: 4096,
          signal: runAbortCtrl.signal,
        });
      } catch (stepErr) {
        if (isCurrentTurnAborted()) {
          if (didActivateBrowserVeil) setVeil('idle');
          assistantMsg.status = 'done';
          assistantMsg.actionSummary = '已停止';
          if (assistantMsg.text === '正在思考...' || assistantMsg.text === '正在规划并观察网页...') {
            assistantMsg.text = '已停止当前任务。';
          }
          const cur = this.orchestrator.getState();
          const curMatchesTurn =
            cur &&
            ((harnessRunId && cur.runId === harnessRunId) ||
              (activeDelegatedRunId && cur.runId === activeDelegatedRunId));
          if (didMutateData && curMatchesTurn && cur.rows.length > 0) {
            assistantMsg.resultCard = this.buildResultCard(cur);
          }
          this.emitMessages(sessionId, true);
          return;
        }
        const errText = stepErr instanceof Error ? stepErr.message : String(stepErr);
        const curState = this.orchestrator.getState();
        if (didMutateData && curState && curState.rows.length > 0) {
          finalReplyText = `数据已采集完成（共 ${curState.rows.length} 条），最终总结时模型接口暂时波动（${errText.slice(
            0,
            60
          )}），已为你完整保留结果与零 Token 插件规则。`;
          break;
        }
        explicitFailure = true;
        if (harnessRunId) {
          await this.orchestrator.finalizeHarnessRun(harnessRunId, 'failed', errText, undefined, false);
        } else if (didActivateBrowserVeil) {
          setVeil('idle');
        }
        throw stepErr;
      }

      if (isCurrentTurnAborted()) {
        if (didActivateBrowserVeil) setVeil('idle');
        assistantMsg.status = 'done';
        assistantMsg.actionSummary = '已停止';
        if (assistantMsg.text === '正在思考...' || assistantMsg.text === '正在规划并观察网页...') {
          assistantMsg.text = '已停止当前任务。';
        }
        this.emitMessages(sessionId, true);
        return;
      }

      totalUsage = addUsage(totalUsage, stepRes.usage);
      assistantMsg.tokenDelta = totalUsage.totalTokens;
      if (harnessRunId) {
        this.orchestrator.syncHarnessTokenUsage(harnessRunId, totalUsage);
      }

      // CRITICAL: Preserve raw assistantMessage (including reasoning_content + tool_calls) verbatim!
      harnessMessages.push(stepRes.assistantMessage);

      const toolCalls = stepRes.assistantMessage.tool_calls;
      if (!toolCalls || toolCalls.length === 0) {
        // DeepSeek Harness Pre-Delivery Deterministic Guard:
        // Before accepting the agent's final reply, deterministically verify deliverables against user intent (max 1 intervention/turn).
        const curDeliveryState = harnessRunId ? this.orchestrator.getState() : null;
        const curRows = curDeliveryState?.rows || [];
        const hasArticleBody = Boolean(curDeliveryState?.article?.markdown?.trim());
        const filledContentCnt = curRows.filter(
          (r) => String(r.content || '').trim().length > 20
        ).length;
        const filledCommentsCnt = curRows.filter(
          (r) => String(r.comments || '').trim().length > 5
        ).length;
        const canGuardIntervene =
          deliveryGuardCount < 1 &&
          step < MAX_HARNESS_STEPS - 2 &&
          !delegatedToPlugin &&
          !usedUtilityOnlyTool &&
          userIsCrawlIntent &&
          didInteractWithBrowser;

        let guardFeedback = '';
        let guardLabel = '';
        if (canGuardIntervene) {
          if (
            userWantsDetail &&
            curRows.length > 0 &&
            !hasExtractedDetails &&
            filledContentCnt === 0 &&
            !hasArticleBody
          ) {
            guardLabel = '交付前自检：已采列表但尚未抓详情正文，自动补抓';
            guardFeedback = `【交付前自检守卫拦截】你已采到 ${curRows.length} 条列表数据，但用户明确要求采集正文/摘要/评论，目前正文命中 0 篇且尚未调用 batch_extract_details。请立刻调用 open_and_inspect_detail(0) 检查首篇详情页，并调用 batch_extract_details（${
              userWantsComments ? '务必传 want_comments: true，' : ''
            }max_items: ${requestedExactLimit || Math.min(10, curRows.length)}）补齐后再向用户汇报！`;
          } else if (
            userWantsComments &&
            curRows.length > 0 &&
            filledCommentsCnt === 0 &&
            inspectDomCalls === 0
          ) {
            guardLabel = '交付前自检：评论 0 条且未深度检视 DOM，自动排查';
            guardFeedback =
              '【交付前自检守卫拦截】用户明确要求采集评论，当前评论列命中 0 条且你尚未调用 inspect_dom 排查评论区。请先进入第 1 篇详情页调用 inspect_dom(search_text="评论", scroll_into_view=true, include_iframes=true) 确认真实评论选择器并重试 batch_extract_details；若确认帖子本身确实无评论再如实向用户说明。';
          } else if (curRows.length === 0 && !hasArticleBody && inspectDomCalls === 0) {
            guardLabel = '交付前自检：当前 0 条数据，自动触发一次 DOM 排查';
            guardFeedback =
              '【交付前自检守卫拦截】当前尚未提取到任何有效数据（0 条），且你尚未使用 inspect_dom 检查页面真实 DOM 结构。请先调用 inspect_dom(scroll_into_view=true) 核实页面是否存在可提取列表/正文，或确认是否需要通过首页搜索框 fill_input / ask_human（让用户在左侧内置浏览器完成人机验证或登录）解决拦截，排查后再如实向用户汇报。';
          }
        }

        if (guardFeedback) {
          deliveryGuardCount += 1;
          const guardStepId = this.pushTraceStep(assistantMsg, {
            tool: 'verify',
            title: guardLabel,
            detail: 'DeepSeek Harness 交付守卫已自动触发自愈补采',
            status: 'warning',
          });
          this.updateTraceStep(assistantMsg, guardStepId, { status: 'done' });
          harnessMessages.push({ role: 'user', content: guardFeedback });
          continue;
        }

        finalReplyText = stripThinkingTags(stepRes.assistantMessage.content || '');
        break;
      }

      // Show interim assistant text if model provided a brief status note alongside tool calls
      const interimClean = stripThinkingTags(stepRes.assistantMessage.content || '');
      if (interimClean) {
        assistantMsg.text = interimClean;
        this.emitMessages(sessionId, false);
      }

      let pendingScreenshot: { label: string; base64: string } | null = null;

      for (const tc of toolCalls) {
        if (isCurrentTurnAborted()) break;

        const toolName = tc.function.name;
        const isBrowserCrawlTool = [
          'navigate',
          'take_snapshot',
          'run_page_sequence',
          'click_element',
          'fill_input',
          'type_text',
          'scroll_page',
          'inspect_dom',
          'click_visual_point',
          'extract_list',
          'open_and_inspect_detail',
          'batch_extract_details',
          'extract_single_article',
          'ask_human',
        ].includes(toolName);
        if (isBrowserCrawlTool) {
          didInteractWithBrowser = true;
          ensureHarnessRunStarted();
        } else if (
          [
            'list_results',
            'inspect_result',
            'delete_result',
            'manage_plugin',
            'manage_schedule',
            'switch_ui_view',
            'refine_current_data',
            'save_as_plugin',
            'export_current_data',
            'run_parallel_harvest',
            'create_schedule_task',
          ].includes(toolName)
        ) {
          usedUtilityOnlyTool = true;
        }
        const args = safeJsonParse(tc.function.arguments);
        const callSig = `${toolName}:${JSON.stringify(args)}`;

        let toolResultObj: Record<string, unknown> = {};
        let toolResultRawText: string | null = null;

        // DeepSeek Harness Doom-Loop Circuit Breaker: stop repeated identical failures immediately
        if (
          (toolFailureCounts.get(callSig) || 0) >= 2 ||
          (consecutiveToolFailures.get(toolName) || 0) >= 3
        ) {
          const stepId = this.pushTraceStep(assistantMsg, {
            tool: 'verify',
            title: `触发防死循环熔断 (${toolName})`,
            detail: '已阻止重复失败调用，切换替代策略',
            status: 'warning',
          });
          this.updateTraceStep(assistantMsg, stepId, { status: 'warning' });
          harnessMessages.push({
            role: 'tool',
            tool_call_id: tc.id,
            content: JSON.stringify({
              ok: false,
              circuitBreaker: true,
              error: `工具 ${toolName} 已连续多次失败，触发防死循环熔断，不再重复执行。`,
              diagnosticHint:
                '请立即改用其他策略：例如直接调用 batch_extract_details 使用通用正文/L1提取、或换列表中下一篇非直播文章检视、或向用户客观汇报目前已成功采集的数据。',
            }),
          });
          continue;
        }

        try {
          if (toolName === 'take_snapshot') {
            setVeil('observe', '正在观察页面', '结构解析');
            const scopeOpt =
              args.scope === 'viewport' || args.scope === 'subtree' ? args.scope : 'full';
            const rootSelOpt =
              typeof args.root_selector === 'string' && args.root_selector.trim()
                ? args.root_selector.trim()
                : undefined;
            const stepId = this.pushTraceStep(assistantMsg, {
              tool: 'observe',
              title: '观察当前页面结构',
              detail: rootSelOpt ? `局部聚焦 ${rootSelOpt}` : undefined,
              status: 'running',
            });
            const snap = await this.browserEngine.takeInteractiveSnapshot({
              scope: scopeOpt,
              rootSelector: rootSelOpt,
            });
            if (!listStartUrl && snap.url) listStartUrl = snap.url;

            const includeShot = args.include_screenshot !== false && settings.useVision;
            if (includeShot) {
              const b64 = await this.browserEngine.captureScreenshotBase64();
              if (b64) {
                pendingScreenshot = {
                  label: `当前网页实时截图（${snap.title || snap.url}）：`,
                  base64: b64,
                };
              }
            }

            this.updateTraceStep(assistantMsg, stepId, {
              status: 'done',
              title: '观察页面结构',
              detail: `${snap.interactiveElements.length} 个交互控件 · ${snap.candidateLists.length} 组列表候选${
                snap.commentsCandidate
                  ? ` · 评论区(${snap.commentsCandidate.totalLabel || `${snap.commentsCandidate.count}条`})`
                  : ''
              }${
                snap.expandButtons.length > 0 ? ` · ${snap.expandButtons.length} 个展开按钮` : ''
              }`,
            });

            toolResultRawText = formatCompactSnapshot(snap, {
              enteredDetailInspection,
              maxInteractive: enteredDetailInspection ? 42 : 68,
              maxLists: enteredDetailInspection ? 2 : 5,
              maxPagination: enteredDetailInspection ? 0 : 5,
              maxBodyChars: enteredDetailInspection ? 1900 : 1600,
              scopeLabel: snap.scopeApplied,
              modeHint: enteredDetailInspection
                ? '当前处于详情页检视状态：请直接调用 batch_extract_details 批量提取已筛选列表的摘要、正文与评论（需要评论时传 want_comments: true），严禁调用 extract_list 覆盖主列表。'
                : undefined,
            });
          } else if (toolName === 'run_page_sequence') {
            const rawSteps = Array.isArray(args.steps)
              ? (args.steps as PageSequenceStep[]).slice(0, 6)
              : [];
            if (rawSteps.length === 0) {
              toolResultObj = { ok: false, error: 'steps 不能为空，请至少提供 1 个动作步骤。' };
            } else {
              const requestedTabId =
                typeof args.tab_id === 'string' && args.tab_id.trim()
                  ? args.tab_id.trim()
                  : undefined;
              const recordFlag = args.record_as_pre_action !== false;
              const returnSnap = args.return_snapshot !== false;
              const summaryLabels = rawSteps
                .map((s) =>
                  s.action === 'navigate'
                    ? `打开 ${String(s.url || '').slice(0, 28)}`
                    : s.action === 'fill'
                      ? `输入「${String(s.text || '').slice(0, 14)}」`
                      : s.action === 'click'
                        ? `点击「${String(s.label || s.text || s.uid || '').slice(0, 14)}」`
                        : s.action === 'scroll'
                          ? '滚动'
                          : s.action === 'wait_selector'
                            ? '等待元素'
                            : '等待'
                )
                .join(' → ');
              const stepId = this.pushTraceStep(assistantMsg, {
                tool: 'observe',
                title: `批量执行页面动作 (${rawSteps.length} 步)`,
                detail: summaryLabels.slice(0, 72),
                status: 'running',
              });
              setVeil('observe', '正在连续操控网页', `${rawSteps.length} 步联动`);

              // Preserve strict multi-tab isolation if first step is navigate
              let seqSteps = rawSteps;
              let firstNavPrefix: string | null = null;
              let firstNavDidNavigate = false;
              if (rawSteps[0]?.action === 'navigate' && this.tabManager) {
                const targetUrl = normalizeTargetUrl(String(rawSteps[0].url || ''));
                const resolvedTab = await this.tabManager.resolveTabForCoordinatorNavigate({
                  targetUrl,
                  preferredTabId: requestedTabId,
                  currentTabId: coordinatorActiveTabId || undefined,
                  protectedCompletedTabIds: parallelCompletedTabIds,
                  failedParallelTabIds: parallelFailedTabIds,
                });
                if (resolvedTab.engine !== this.browserEngine) {
                  if (didActivateBrowserVeil) setVeil('idle');
                  this.browserEngine = resolvedTab.engine;
                  this.orchestrator.setBrowserEngine(resolvedTab.engine);
                }
                coordinatorActiveTabId = resolvedTab.tabId;
                if (parallelFailedTabIds.includes(resolvedTab.tabId)) {
                  retriedFailedTabId = resolvedTab.tabId;
                  this.tabManager.updateTabAgentMeta(resolvedTab.tabId, {
                    agentStatus: 'running',
                    agentStage: '正在重试',
                    humanReason: undefined,
                  });
                }
                setVeil('observe', '正在打开目标网页');
                await this.browserEngine.navigate(targetUrl);
                const landedUrl = this.browserEngine.getCurrentUrl() || targetUrl;
                const landedTitle = this.browserEngine.getCurrentTitle();
                enteredDetailInspection = false;
                listStartUrl = landedUrl;
                firstNavDidNavigate = true;
                firstNavPrefix = `step#0 navigate: OK (${landedTitle || landedUrl})`;
                seqSteps = rawSteps.slice(1);
              } else if (rawSteps[0]?.action === 'navigate') {
                seqSteps = rawSteps.map((s) =>
                  s.action === 'navigate' ? { ...s, url: normalizeTargetUrl(String(s.url || '')) } : s
                );
              }

              const seqRes = await this.browserEngine.runPageSequence(seqSteps, {
                returnSnapshot: returnSnap,
                recordPreActions: recordFlag,
              });

              if (seqRes.navigatedAny && enteredDetailInspection) {
                enteredDetailInspection = false;
              }
              if (!listStartUrl && seqRes.urlAfter) listStartUrl = seqRes.urlAfter;

              if (recordFlag && seqRes.recordedPreActions.length > 0) {
                const dest = enteredDetailInspection
                  ? recordedDetailPreActions
                  : recordedListPreActions;
                for (const pa of seqRes.recordedPreActions) {
                  if (
                    !dest.some(
                      (a) =>
                        a.type === pa.type &&
                        a.text === pa.text &&
                        a.selector === pa.selector
                    )
                  ) {
                    dest.push(pa);
                  }
                }
              }

              const anyNavigated = firstNavDidNavigate || seqRes.navigatedAny;
              const wantShot =
                settings.useVision &&
                returnSnap &&
                (typeof args.include_screenshot === 'boolean'
                  ? args.include_screenshot
                  : anyNavigated);
              if (wantShot) {
                const b64 = await this.browserEngine.captureScreenshotBase64();
                if (b64) {
                  pendingScreenshot = {
                    label: `批量动作后实时截图（${seqRes.titleAfter || seqRes.urlAfter}）：`,
                    base64: b64,
                  };
                }
              }

              const totalDone = (firstNavPrefix ? 1 : 0) + seqRes.completedSteps;
              this.updateTraceStep(assistantMsg, stepId, {
                status: seqRes.stoppedEarly ? 'warning' : 'done',
                title: `已执行 ${totalDone}/${rawSteps.length} 步网页动作`,
                detail: seqRes.stoppedEarly
                  ? seqRes.stopReason?.slice(0, 60)
                  : `${seqRes.titleAfter || seqRes.urlAfter}${
                      seqRes.snapshot
                        ? ` · ${seqRes.snapshot.interactiveElements.length} 控件 · ${seqRes.snapshot.candidateLists.length} 列表`
                        : ''
                    }`,
              });

              const headerLines = [
                `[PageSequence ${seqRes.stoppedEarly ? 'STOPPED_EARLY' : 'OK'} ${totalDone}/${rawSteps.length}]${
                  coordinatorActiveTabId ? ` tabId=${coordinatorActiveTabId}` : ''
                }`,
              ];
              if (firstNavPrefix) headerLines.push(`  ${firstNavPrefix}`);
              for (const sr of seqRes.stepResults) {
                const idx = firstNavPrefix ? sr.index + 1 : sr.index;
                headerLines.push(
                  `  step#${idx} ${sr.action}: ${sr.ok ? 'OK' : 'FAIL'} (${sr.detail})`
                );
              }
              if (seqRes.stopReason) {
                headerLines.push(`  StopReason: ${seqRes.stopReason}`);
              }

              if (seqRes.snapshot) {
                const compact = formatCompactSnapshot(seqRes.snapshot, {
                  enteredDetailInspection,
                  maxInteractive: enteredDetailInspection ? 42 : 68,
                  maxLists: enteredDetailInspection ? 2 : 5,
                  maxPagination: enteredDetailInspection ? 0 : 5,
                  maxBodyChars: enteredDetailInspection ? 1900 : 1600,
                  scopeLabel: seqRes.snapshot.scopeApplied,
                });
                toolResultRawText = `${headerLines.join('\n')}\n\n${compact}`;
              } else {
                toolResultRawText = headerLines.join('\n');
              }
              if (seqRes.stoppedEarly && totalDone === 0) {
                toolResultObj = { ok: false, error: seqRes.stopReason || '批量动作未命中' };
              }
            }
          } else if (toolName === 'inspect_dom') {
            inspectDomCalls += 1;
            const curListSt = this.orchestrator.getState();
            const listAlreadyEnough =
              !enteredDetailInspection &&
              userWantsDetail &&
              extractListCalls >= 1 &&
              Boolean(curListSt && curListSt.rows.length >= desiredMinListRows) &&
              Boolean(
                curListSt &&
                  detectLinkFieldKey(curListSt.columns, curListSt.rows, undefined, curListSt.url)
              );
            if (inspectDomCalls > 4 || (listAlreadyEnough && inspectDomCalls > 2)) {
              toolResultObj = {
                ok: false,
                error: listAlreadyEnough
                  ? `主列表已采到 ${curListSt!.rows.length} 条含链接的有效数据，已达本阶段 inspect_dom 上限！请立刻调用 open_and_inspect_detail(0) 检查第 1 篇详情页，随后调用 batch_extract_details 批量抓正文。`
                  : '本阶段 inspect_dom 诊断次数已达上限（4 次），严禁继续重复探测！请立即使用已有选择器调用 extract_list / open_and_inspect_detail / batch_extract_details 推进采集任务。',
              };
            } else {
            const sel = typeof args.selector === 'string' ? args.selector.trim() : undefined;
            const searchTxt =
              typeof args.search_text === 'string' ? args.search_text.trim() : undefined;
            const scrollIntoView = args.scroll_into_view !== false;
            const includeIframes = args.include_iframes !== false;
            const maxMatches =
              typeof args.max_matches === 'number' && args.max_matches >= 1
                ? Math.min(8, Math.floor(args.max_matches))
                : 4;
            const stepId = this.pushTraceStep(assistantMsg, {
              tool: 'observe',
              title: '深入自检页面 DOM 结构',
              detail: sel || (searchTxt ? `关键词「${searchTxt}」` : '检查 iframe 与容器'),
              status: 'running',
            });
            setVeil('observe', '正在检查页面结构', 'DOM 探针');
            const domRes = await this.browserEngine.inspectDom({
              selector: sel,
              searchText: searchTxt,
              scrollIntoView,
              includeIframes,
              maxMatches,
            });
            this.updateTraceStep(assistantMsg, stepId, {
              status: domRes.matchCount > 0 || domRes.iframes.length > 0 ? 'done' : 'warning',
              detail: `命中 ${domRes.matchCount} 处${
                domRes.iframes.length > 0 ? ` · ${domRes.iframes.length} 个 iframe` : ''
              }${domRes.scrolledIntoView ? ' · 已触发懒加载' : ''}`,
            });
            toolResultObj = {
              ...(domRes as unknown as Record<string, unknown>),
              ...(listAlreadyEnough
                ? {
                    nextStepHint: `主列表已成功提取 ${curListSt!.rows.length} 条含链接的有效数据（已满足用户要求），请不要再继续探测列表！立刻调用 open_and_inspect_detail(0) 检查第 1 篇详情页，随后调用 batch_extract_details 抓取正文。`,
                  }
                : inspectDomCalls >= 3
                  ? {
                      nextStepHint: `你已调用 ${inspectDomCalls}/4 次 inspect_dom，请立即用已命中的稳定选择器调用 extract_list / open_and_inspect_detail / batch_extract_details 推进采集任务。`,
                    }
                  : {}),
            };
            }
          } else if (toolName === 'navigate') {
            const targetUrl = normalizeTargetUrl(String(args.url || ''));
            const requestedTabId =
              typeof args.tab_id === 'string' && args.tab_id.trim()
                ? args.tab_id.trim()
                : undefined;

            if (this.tabManager) {
              const resolvedTab = await this.tabManager.resolveTabForCoordinatorNavigate({
                targetUrl,
                preferredTabId: requestedTabId,
                currentTabId: coordinatorActiveTabId || undefined,
                protectedCompletedTabIds: parallelCompletedTabIds,
                failedParallelTabIds: parallelFailedTabIds,
              });
              if (resolvedTab.engine !== this.browserEngine) {
                if (didActivateBrowserVeil) {
                  setVeil('idle');
                }
                this.browserEngine = resolvedTab.engine;
                this.orchestrator.setBrowserEngine(resolvedTab.engine);
              }
              coordinatorActiveTabId = resolvedTab.tabId;
              if (parallelFailedTabIds.includes(resolvedTab.tabId)) {
                retriedFailedTabId = resolvedTab.tabId;
                this.tabManager.updateTabAgentMeta(resolvedTab.tabId, {
                  agentStatus: 'running',
                  agentStage: '正在重试排查替代路径...',
                });
              }
            }

            setVeil('observe', '正在打开目标网页');
            const stepId = this.pushTraceStep(assistantMsg, {
              tool: 'navigate',
              title: '打开目标网页',
              detail: targetUrl,
              status: 'running',
            });
            await this.browserEngine.navigate(targetUrl);
            const landed = this.browserEngine.getCurrentUrl();
            const title = this.browserEngine.getCurrentTitle();
            enteredDetailInspection = false;
            const nextStartUrl = isValidHttpUrl(landed) ? landed : targetUrl;
            const curRunUrl = this.orchestrator.getState()?.url || listStartUrl;
            if (nextStartUrl && (!curRunUrl || !isSameSiteUrl(curRunUrl, nextStartUrl))) {
              recordedListPreActions.length = 0;
              recordedDetailPreActions.length = 0;
              resolvedListUrl = '';
              extractListCalls = 0;
              inspectDomCalls = 0;
              hasExtractedDetails = false;
              lastExtractListSig = '';
              lastCompletedDetailBatch = null;
              this.orchestrator.resetHarnessRunData(ensureHarnessRunStarted(nextStartUrl), nextStartUrl);
            }
            listStartUrl = nextStartUrl;
            this.updateTraceStep(assistantMsg, stepId, {
              status: 'done',
              title: '已打开网页',
              detail: title || landed,
            });
            toolResultObj = {
              ok: true,
              url: landed,
              title,
              ...(coordinatorActiveTabId ? { tabId: coordinatorActiveTabId } : {}),
            };
          } else if (toolName === 'click_element') {
            setVeil('observe', '正在操作网页');
            const uid = String(args.uid || '');
            const label = String(args.label || uid);
            const recordFlag = args.record_as_pre_action !== false;
            const stepId = this.pushTraceStep(assistantMsg, {
              tool: 'click',
              title: `点击「${label}」`,
              status: 'running',
            });

            const res = await this.browserEngine.clickByUid(uid);
            if (res.ok) {
              const btnText = res.clickedText || label;
              if (recordFlag && (btnText || (res.selector && res.selectorUnique))) {
                const preAct: PluginPreAction = {
                  type: 'click_text',
                  text: btnText || undefined,
                  selector: res.selector && res.selectorUnique ? res.selector : undefined,
                  optional: true,
                };
                if (enteredDetailInspection) {
                  if (
                    !recordedDetailPreActions.some(
                      (a) => a.text === preAct.text && a.selector === preAct.selector
                    )
                  ) {
                    recordedDetailPreActions.push(preAct);
                  }
                } else {
                  if (
                    !recordedListPreActions.some(
                      (a) => a.text === preAct.text && a.selector === preAct.selector
                    )
                  ) {
                    recordedListPreActions.push(preAct);
                  }
                }
              }
              if (
                enteredDetailInspection &&
                res.navigated &&
                res.urlAfter.split('#')[0] !== res.urlBefore.split('#')[0]
              ) {
                enteredDetailInspection = false;
              }
              this.updateTraceStep(assistantMsg, stepId, {
                status: 'done',
                title: `已点击「${btnText}」`,
                detail: res.navigated ? `已跳转至 ${res.urlAfter}` : '页面已更新',
              });
            } else {
              this.updateTraceStep(assistantMsg, stepId, {
                status: 'warning',
                title: `点击「${label}」未命中`,
                detail: res.error,
              });
            }
            toolResultObj = res as unknown as Record<string, unknown>;
          } else if (toolName === 'fill_input') {
            setVeil('observe', '正在输入检索条件');
            const uid = String(args.uid || '');
            const text = String(args.text || '');
            const submit = args.submit !== false;
            const recordFlag = args.record_as_pre_action !== false;
            const stepId = this.pushTraceStep(assistantMsg, {
              tool: 'type',
              title: `输入「${text}」`,
              status: 'running',
            });
            const res = await this.browserEngine.fillByUid(uid, text, submit);
            if (res.ok && recordFlag && res.selector && res.selectorUnique !== false && !enteredDetailInspection) {
              recordedListPreActions.push({
                type: 'type',
                selector: res.selector,
                text,
                submit,
                optional: true,
              });
            }
            this.updateTraceStep(assistantMsg, stepId, {
              status: res.ok ? 'done' : 'warning',
              title: res.ok ? `已输入并提交「${text}」` : '输入未成功',
              detail: res.ok ? res.urlAfter : res.error,
            });
            toolResultObj = res as unknown as Record<string, unknown>;
          } else if (toolName === 'scroll_page') {
            setVeil('observe', '正在滚动加载内容');
            const direction = args.direction === 'up' ? 'up' : 'down';
            const times = typeof args.times === 'number' ? args.times : 2;
            const selector =
              typeof args.selector === 'string' && args.selector.trim()
                ? args.selector.trim()
                : undefined;
            const toBottom = Boolean(args.to_bottom);
            const stepId = this.pushTraceStep(assistantMsg, {
              tool: 'observe',
              title: toBottom
                ? '滚动至页面底部'
                : direction === 'up'
                  ? '向上滚动页面'
                  : '向下滚动页面',
              detail: selector,
              status: 'running',
            });
            const pos = await this.browserEngine.scrollPage(direction, times, selector, toBottom);
            this.updateTraceStep(assistantMsg, stepId, {
              status: 'done',
              detail: `${pos.scrolledTarget !== 'window' ? `${pos.scrolledTarget} · ` : ''}scrollY=${pos.scrollY}/${pos.scrollHeight}`,
            });
            const curScrollSt = this.orchestrator.getState();
            const scrollListEnough =
              !enteredDetailInspection &&
              userWantsDetail &&
              extractListCalls >= 1 &&
              Boolean(curScrollSt && curScrollSt.rows.length >= desiredMinListRows) &&
              Boolean(
                curScrollSt &&
                  detectLinkFieldKey(
                    curScrollSt.columns,
                    curScrollSt.rows,
                    undefined,
                    curScrollSt.url
                  )
              );
            toolResultObj = {
              ok: true,
              ...pos,
              ...(scrollListEnough
                ? {
                    nextStepHint: `主列表已采到 ${curScrollSt!.rows.length} 条有效数据（已满足用户需求），请停止滚动列表，立刻调用 open_and_inspect_detail(0) 检查详情页并批量抓取正文！`,
                  }
                : {}),
            };
          } else if (toolName === 'extract_list') {
            const existingState = this.orchestrator.getState();
            if (hasExtractedDetails) {
              toolResultObj = {
                ok: false,
                error:
                  '本轮已成功采集列表与详情正文，严禁再次调用 extract_list 覆盖已采正文！请直接向用户输出最终总结汇报。',
              };
            } else if (enteredDetailInspection && existingState && existingState.rows.length > 0) {
              toolResultObj = {
                ok: false,
                error:
                  '你当前处于详情页检视状态，禁止用 extract_list 覆盖已筛选好的主列表！请直接调用 batch_extract_details 批量提取时间/摘要/正文；若确需重采列表请先 navigate 回列表页。',
              };
            } else if (
              extractListCalls >= 2 &&
              existingState &&
              existingState.rows.length >= desiredMinListRows &&
              userWantsDetail &&
              detectLinkFieldKey(
                existingState.columns,
                existingState.rows,
                undefined,
                existingState.url
              )
            ) {
              toolResultObj = {
                ok: false,
                existingRowCount: existingState.rows.length,
                error: `当前已成功采集到 ${existingState.rows.length} 条有效列表数据（已满足需求），严禁反复重复调用 extract_list！请立刻调用 open_and_inspect_detail(0) 检视第 1 篇详情页，随后调用 batch_extract_details 批量抓正文。`,
              };
            } else {
            extractListCalls += 1;
            const itemSelector = String(args.item_selector || '');
            const fields = Array.isArray(args.fields)
              ? (args.fields as PluginFieldRule[])
              : [];
            const rowFilters = Array.isArray(args.row_filters)
              ? (args.row_filters as PluginRowFilter[])
              : undefined;
            const pagRaw = (args.pagination && typeof args.pagination === 'object'
              ? args.pagination
              : {}) as Record<string, unknown>;
            const maxPages =
              typeof args.max_pages === 'number' && args.max_pages >= 1
                ? Math.min(15, Math.floor(args.max_pages))
                : 1;
            const explicitListMaxItems =
              typeof args.max_items === 'number' && args.max_items >= 1
                ? Math.min(500, Math.floor(args.max_items))
                : requestedExactLimit;

            const stepId = this.pushTraceStep(assistantMsg, {
              tool: rowFilters?.length ? 'filter' : 'extract_list',
              title: rowFilters?.length ? '提取并筛选列表数据' : '提取列表数据',
              detail: itemSelector,
              status: 'running',
            });

            const extractRule: PluginExtractRule = {
              pageType: 'list',
              itemSelector,
              fields,
              rowFilters,
              ...(explicitListMaxItems ? { maxItems: explicitListMaxItems } : {}),
            };
            const paginationRule: PluginPaginationRule = {
              type:
                pagRaw.type === 'click' || pagRaw.type === 'scroll'
                  ? pagRaw.type
                  : 'none',
              nextSelector:
                typeof pagRaw.next_selector === 'string'
                  ? pagRaw.next_selector
                  : undefined,
              maxPages,
              delayMsMin: settings.delayMsMin,
              delayMsMax: settings.delayMsMax,
            };

            const liveUrlNow = this.browserEngine.getCurrentUrl();
            const safeListUrl =
              isValidHttpUrl(listStartUrl) &&
              (!isValidHttpUrl(liveUrlNow) || isSameSiteUrl(listStartUrl, liveUrlNow))
                ? listStartUrl
                : isValidHttpUrl(liveUrlNow)
                  ? liveUrlNow
                  : listStartUrl;
            if (safeListUrl) {
              listStartUrl = safeListUrl;
            }

            setVeil('list', '提取列表');
            const res = await this.orchestrator.runListRuleDirect({
              runId: ensureHarnessRunStarted(safeListUrl),
              url: safeListUrl,
              siteTitle:
                typeof args.site_title === 'string' ? args.site_title : undefined,
              summary: typeof args.summary === 'string' ? args.summary : undefined,
              extract: extractRule,
              pagination: paginationRule,
              preActions:
                recordedListPreActions.length > 0
                  ? [...recordedListPreActions]
                  : undefined,
              maxPages,
            });
            setVeil('list', '提取列表', `${res.filteredCount} 条`);
            const afterExtractUrl = this.browserEngine.getCurrentUrl();
            if (isValidHttpUrl(afterExtractUrl)) {
              resolvedListUrl = afterExtractUrl;
            }
            lastCompletedDetailBatch = null;
            didMutateData = true;

            this.updateTraceStep(assistantMsg, stepId, {
              status: res.filteredCount > 0 ? 'done' : 'warning',
              title: rowFilters?.length ? '筛选列表' : '提取列表',
              detail: rowFilters?.length
                ? `命中 ${res.filteredCount} 条（过滤掉 ${
                    res.totalBeforeFilter - res.filteredCount
                  } 条）`
                : `共 ${res.filteredCount} 条`,
            });

            const detectedLinkKey = detectLinkFieldKey(
              res.columns,
              res.rows,
              undefined,
              this.browserEngine.getCurrentUrl()
            );

            const curExtractSig = `${res.filteredCount}|${JSON.stringify(res.rows[0] || '').slice(0, 80)}`;
            const repeatedSameResult =
              Boolean(lastExtractListSig) && curExtractSig === lastExtractListSig;
            lastExtractListSig = curExtractSig;

            let nextStepHint: string | undefined;
            if (res.totalBeforeFilter === 0) {
              nextStepHint =
                'item_selector 命中 0 条！请调用 inspect_dom 检查真实列表 DOM 与 childRepeatedSelectors，自主修正 item_selector 后重试 extract_list。';
            } else if (
              userWantsDetail &&
              detectedLinkKey &&
              (res.filteredCount >= desiredMinListRows ||
                repeatedSameResult ||
                (step >= 6 && res.filteredCount >= 3) ||
                (step >= 9 && res.filteredCount >= 1))
            ) {
              nextStepHint =
                '已成功提取有效列表，不要再重复调用 extract_list 或继续滚动！请立即调用 open_and_inspect_detail(0) 检视第 1 篇详情页，然后调用 batch_extract_details 抓取正文与摘要。';
            } else if (extractListCalls >= 3 && res.filteredCount >= 4) {
              nextStepHint =
                userWantsDetail && detectedLinkKey
                  ? '已多次提取列表且已获得足够数据，严禁再调用 extract_list 或滚动！请立刻调用 open_and_inspect_detail(0) 检视详情页并批量抓正文。'
                  : '已多次提取列表且已获得有效数据，请立即停止重复调用 extract_list，直接向用户输出简洁清晰的最终总结汇报！';
            }

            toolResultObj = {
              totalBeforeFilter: res.totalBeforeFilter,
              filteredCount: res.filteredCount,
              filteredOutCount: res.totalBeforeFilter - res.filteredCount,
              extractListCalls,
              detectedLinkFieldKey: detectedLinkKey,
              columns: res.columns,
              sampleRows: res.rows.slice(0, 5),
              ...(nextStepHint ? { nextStepHint } : {}),
              ...(res.filteredCount === 0 && res.sampleBeforeFilter.length > 0
                ? { sampleBeforeFilter: res.sampleBeforeFilter }
                : {}),
            };
            }
          } else if (toolName === 'open_and_inspect_detail') {
            const rowIndex =
              typeof args.row_index === 'number' && args.row_index >= 0
                ? Math.floor(args.row_index)
                : 0;
            const curState = this.orchestrator.getState();
            const rows = curState?.rows || [];
            const cols = curState?.columns || [];
            const preferredKey =
              typeof args.link_field_key === 'string' ? args.link_field_key : undefined;
            const linkKey = detectLinkFieldKey(
              cols,
              rows,
              preferredKey,
              curState?.url || this.browserEngine.getCurrentUrl()
            );

            const stepId = this.pushTraceStep(assistantMsg, {
              tool: 'observe',
              title: `打开第 ${rowIndex + 1} 篇详情页检查结构`,
              status: 'running',
            });

            if (!linkKey || !rows[rowIndex] || !rows[rowIndex][linkKey]) {
              this.updateTraceStep(assistantMsg, stepId, {
                status: 'warning',
                detail: '未找到可用的详情链接',
              });
              toolResultObj = {
                ok: false,
                error:
                  '当前已筛选列表中没有找到可用的详情页链接列（请确认 extract_list 包含 attr="href", transform="absolute_url" 的链接字段）。',
              };
            } else {
              enteredDetailInspection = true;
              inspectDomCalls = 0;
              setVeil('detail', '正在检查详情页结构');
              const detailUrl = normalizeTargetUrl(rows[rowIndex][linkKey]);
              await this.browserEngine.navigate(detailUrl, 18_000);
              // Best-effort scroll: never abort detail inspection on heavy streaming/liveblog pages
              await this.browserEngine.smoothScroll(1, true).catch(() => {});
              const snap = await this.browserEngine.takeInteractiveSnapshot();

              if (settings.useVision) {
                const b64 = await this.browserEngine.captureScreenshotBase64();
                if (b64) {
                  pendingScreenshot = {
                    label: `第 ${rowIndex + 1} 篇详情页截图（请特别留意是否有“展开/AI摘要”按钮及正文主容器）：`,
                    base64: b64,
                  };
                }
              }

              this.updateTraceStep(assistantMsg, stepId, {
                status: 'done',
                title: `已检视第 ${rowIndex + 1} 篇详情页`,
                detail: [
                  snap.commentsCandidate
                    ? `评论区(${snap.commentsCandidate.totalLabel || `${snap.commentsCandidate.count}条`})`
                    : '',
                  snap.expandButtons.length > 0
                    ? `${snap.expandButtons.length} 个展开控件`
                    : '',
                ]
                  .filter(Boolean)
                  .join(' · ') || snap.title.slice(0, 32),
              });

              toolResultRawText = `DetailRowIndex: ${rowIndex}\n${formatCompactSnapshot(snap, {
                enteredDetailInspection: true,
                maxInteractive: 42,
                maxLists: 3,
                maxPagination: 0,
                maxBodyChars: 2000,
                modeHint:
                  '已进入详情页检视：batch_extract_details 已内置 JSON-LD / <time datetime> / meta 精确到秒发布时间识别与正文智能提取！若上方 [ArticleCandidate] 已有正文容器（len >= 200）且无需排查缺失评论区，请**直接调用 batch_extract_details** 批量提取（不要先调多次 inspect_dom 找时间或正文选择器）；如有折叠“展开”按钮可传 expand_button_text；仅当需要评论区且未见 [CommentsCandidate] 时再调 inspect_dom。严禁调 extract_list 覆盖主列表！',
              })}`;
            }
          } else if (toolName === 'batch_extract_details') {
            const curState = this.orchestrator.getState();
            const totalAvailable = curState?.rows.length || 0;
            const maxItems =
              typeof args.max_items === 'number' && args.max_items >= 1
                ? Math.min(30, Math.floor(args.max_items))
                : requestedExactLimit
                  ? Math.min(30, requestedExactLimit)
                  : Math.min(10, Math.max(1, totalAvailable));
            const wantComments = Boolean(
              args.want_comments ||
                args.comment_item_selector ||
                args.comment_container_selector
            );
            const firstRowSig = JSON.stringify(curState?.rows?.[0] || '').slice(0, 120);
            const batchKey = `${totalAvailable}|${maxItems}|${wantComments ? 'c1' : 'c0'}|${firstRowSig}`;

            if (lastCompletedDetailBatch && lastCompletedDetailBatch.key === batchKey) {
              toolResultObj = {
                ...lastCompletedDetailBatch.result,
                alreadyCompleted: true,
                nextStepHint:
                  '该批详情正文/摘要/评论此前已全部提取完成，无需重复执行。请立即停止调用工具，直接向用户输出简洁清晰的最终总结汇报！',
              };
            } else {
            const expandText =
              typeof args.expand_button_text === 'string'
                ? args.expand_button_text.trim()
                : '';
            const expandSel =
              typeof args.expand_selector === 'string'
                ? args.expand_selector.trim()
                : '';

            const detailPreActions: PluginPreAction[] = [];
            if (expandText || expandSel) {
              detailPreActions.push({
                type: 'click_text',
                text: expandText || undefined,
                selector: expandSel || undefined,
                optional: true,
              });
            }
            for (const rec of recordedDetailPreActions) {
              if (
                !detailPreActions.some(
                  (a) => a.text === rec.text && a.selector === rec.selector
                )
              ) {
                detailPreActions.push(rec);
              }
            }

            const optStr = (v: unknown) =>
              typeof v === 'string' && v.trim() ? v.trim() : undefined;
            const wantSummary = Boolean(args.want_summary || args.summary_selector);
            const commentsRule = wantComments
              ? {
                  enabled: true as const,
                  containerSelector: optStr(args.comment_container_selector),
                  itemSelector: optStr(args.comment_item_selector),
                  authorSelector: optStr(args.comment_author_selector),
                  contentSelector: optStr(args.comment_content_selector),
                  timeSelector: optStr(args.comment_time_selector),
                  likesSelector: optStr(args.comment_likes_selector),
                  scrollContainerSelector: optStr(args.comment_scroll_selector),
                  scrollTimes:
                    typeof args.comment_scroll_times === 'number' && args.comment_scroll_times >= 0
                      ? Math.min(6, Math.floor(args.comment_scroll_times))
                      : 2,
                  expandRepliesSelector: optStr(args.expand_replies_selector),
                  expandRepliesText: optStr(args.expand_replies_text),
                  maxComments:
                    typeof args.max_comments === 'number' && args.max_comments >= 1
                      ? Math.min(100, Math.floor(args.max_comments))
                      : 20,
                }
              : undefined;
            const detailRule: PluginDetailRule = {
              enabled: true,
              linkFieldKey: optStr(args.link_field_key) || 'url',
              maxItems,
              delayMsMin: settings.delayMsMin,
              delayMsMax: settings.delayMsMax,
              ...(detailPreActions.length > 0 ? { preActions: detailPreActions } : {}),
              wantSummary,
              ...(wantComments ? { wantComments: true } : {}),
              extract: {
                summarySelector: optStr(args.summary_selector),
                contentSelector: optStr(args.content_selector),
                dateSelector: optStr(args.date_selector),
                authorSelector: optStr(args.author_selector),
                removeSelectors: Array.isArray(args.remove_selectors)
                  ? (args.remove_selectors as unknown[]).filter(
                      (s): s is string => typeof s === 'string' && s.trim().length > 0
                    )
                  : undefined,
                ...(commentsRule ? { comments: commentsRule } : {}),
              },
            };

            const expandNote =
              detailPreActions.length > 0
                ? `点开「${detailPreActions[0].text || '展开'}」并`
                : '';
            const targetNoun = wantComments ? '详情与评论' : '详情';
            const stepId = this.pushTraceStep(assistantMsg, {
              tool: 'extract_detail',
              title: `${expandNote}批量提取${targetNoun}（0/${Math.min(maxItems, totalAvailable)}）`,
              status: 'running',
            });

            setVeil('detail', '抓取文章正文', `0 / ${Math.min(maxItems, totalAvailable)}`, 'plugin');
            const batchRes = await this.orchestrator.runDetailBatchDirect({
              runId: ensureHarnessRunStarted(),
              linkFieldKey: optStr(args.link_field_key),
              maxItems,
              detailRule,
              wantSummary,
              wantComments,
              onProgress: (cur, tot) => {
                setVeil('detail', '抓取文章正文', `${cur} / ${tot}`, 'plugin');
                const tierNow = this.orchestrator.getState()?.activeTier;
                const tierLabel = tierNow === 'http_fast' ? 'L1 极速' : 'L3 浏览器';
                this.updateTraceStep(assistantMsg, stepId, {
                  title: `${expandNote}批量提取${targetNoun} ${cur}/${tot}（${tierLabel} · 0 Token）`,
                });
              },
            });
            didMutateData = true;

            const finalTierLabel =
              this.orchestrator.getState()?.activeTier === 'http_fast' ? 'L1 极速' : '本地 0 Token';
            this.updateTraceStep(assistantMsg, stepId, {
              status: batchRes.completedCount > 0 ? 'done' : 'warning',
              title: `${expandNote}完成 ${batchRes.completedCount}/${batchRes.totalTargets} 篇${targetNoun}提取`,
              detail: `${
                wantComments ? `共采评论 ${batchRes.totalCommentsExtracted} 条 · ` : ''
              }全程 ${finalTierLabel} 复用`,
            });

            const commentsMissing = wantComments && batchRes.totalCommentsExtracted === 0;
            if (batchRes.completedCount > 0 && !commentsMissing) {
              hasExtractedDetails = true;
            }
            const hasValidSamples = batchRes.sampleDetails.some(
              (s) => s.contentLength > 80 || Boolean(s.summary) || s.extractedCommentsCount > 0
            );
            let detailNextHint: string | undefined;
            if (commentsMissing && step < MAX_HARNESS_STEPS - 3) {
              detailNextHint =
                '注意：本批详情虽已执行，但提取到 0 条评论！请不要直接结束——先调用 inspect_dom(search_text="评论", scroll_into_view=true, include_iframes=true)（英文站可搜 "comment"）排查评论区是否需要滚动到底部触发懒加载、是否在 iframe/Shadow DOM 中、或查看 childRepeatedSelectors 获取准确选择器，修复参数后再次调用 batch_extract_details 重试（若 inspect_dom 确认帖子本身确实 0 评论再如实汇报）。';
            } else if (batchRes.completedCount > 0 && hasValidSamples) {
              detailNextHint =
                '批量详情与评论提取已全部完成，请立即停止调用工具，直接向用户输出简洁清晰的最终总结汇报（严禁再调用 extract_list 或 batch_extract_details）。';
            }
            toolResultObj = {
              completedCount: batchRes.completedCount,
              totalTargets: batchRes.totalTargets,
              totalCommentsExtracted: batchRes.totalCommentsExtracted,
              linkFieldKey: batchRes.linkFieldKey,
              columns: batchRes.columns,
              sampleDetails: batchRes.sampleDetails,
              ...(detailNextHint ? { nextStepHint: detailNextHint } : {}),
            };
            if (batchRes.completedCount > 0 && hasValidSamples && !commentsMissing) {
              lastCompletedDetailBatch = { key: batchKey, result: toolResultObj };
            }
            }
          } else if (toolName === 'click_visual_point') {
            didInteractWithBrowser = true;
            setVeil('observe', '正在视觉交互');
            const xPct = Number(args.x_percent);
            const yPct = Number(args.y_percent);
            const label = String(args.label || '').trim() || `视觉坐标 (${xPct.toFixed(1)}%, ${yPct.toFixed(1)}%)`;
            const stepId = this.pushTraceStep(assistantMsg, {
              tool: 'click',
              title: `视觉点击「${label}」`,
              status: 'running',
            });

            if (!Number.isFinite(xPct) || !Number.isFinite(yPct)) {
              this.updateTraceStep(assistantMsg, stepId, {
                status: 'error',
                title: '视觉坐标参数无效',
              });
              toolResultObj = { ok: false, error: 'x_percent 与 y_percent 必须是 0~100 的有效数字' };
            } else {
              const clickRes = await this.browserEngine.clickAtPercent(xPct, yPct, label);
              this.updateTraceStep(assistantMsg, stepId, {
                status: clickRes.ok ? 'done' : 'warning',
                title: clickRes.ok
                  ? `已视觉点击「${clickRes.clickedText || label}」`
                  : `视觉点击未生效「${label}」`,
                detail: clickRes.ok
                  ? clickRes.navigated
                    ? `跳转至 ${clickRes.urlAfter}`
                    : clickRes.changedSnippet || '页面已响应点击'
                  : clickRes.error,
              });
              toolResultObj = {
                ok: clickRes.ok,
                clickedText: clickRes.clickedText,
                selector: clickRes.selector,
                navigated: clickRes.navigated,
                urlAfter: clickRes.urlAfter,
                changedSnippet: clickRes.changedSnippet,
                error: clickRes.error,
              };
            }
          } else if (toolName === 'ask_human') {
            const reason =
              String(args.reason || '').trim() ||
              '请在左侧内置浏览器中完成人机验证或登录，完成后点击「我已完成，继续」。';
            const stepId = this.pushTraceStep(assistantMsg, {
              tool: 'human',
              title: '等待人工协助',
              detail: reason,
              status: 'running',
            });
            assistantMsg.status = 'paused_human';
            this.emitMessages(sessionId, true);
            setVeil('human', '等待人工验证', '已暂停');

            const resumed = await this.orchestrator.pauseHarnessForHuman(
              ensureHarnessRunStarted(),
              reason
            );
            if (!resumed) {
              setVeil('idle');
              this.updateTraceStep(assistantMsg, stepId, {
                status: 'warning',
                title: '已取消等待',
              });
              toolResultObj = { resumed: false, reason: '用户已停止任务' };
            } else {
              setVeil('observe', '人工验证完成，继续处理');
              assistantMsg.status = 'running';
              this.updateTraceStep(assistantMsg, stepId, {
                status: 'done',
                title: '人工操作已完成，恢复执行',
              });
              toolResultObj = {
                resumed: true,
                currentUrl: this.browserEngine.getCurrentUrl(),
                currentTitle: this.browserEngine.getCurrentTitle(),
              };
            }
          } else if (toolName === 'run_installed_plugin') {
            const pluginId = String(args.plugin_id || '');
            const targetPlugin = plugins.find((p) => p.id === pluginId);
            const stepId = this.pushTraceStep(assistantMsg, {
              tool: 'extract_list',
              title: `零 Token 插件运行「${targetPlugin?.name || pluginId}」`,
              status: 'running',
            });

            if (!targetPlugin) {
              this.updateTraceStep(assistantMsg, stepId, {
                status: 'warning',
                detail: '未找到指定插件',
              });
              toolResultObj = { ok: false, error: `未找到插件 ID: ${pluginId}` };
            } else {
              delegatedToPlugin = true;
              didMutateData = true;
              this.planTokensByMsgId.set(assistantMsg.id, totalUsage.totalTokens);
              const pluginRun = await this.orchestrator.startHarvest({
                url:
                  typeof args.url === 'string' && args.url.trim()
                    ? args.url.trim()
                    : targetPlugin.defaultUrl,
                pluginId: targetPlugin.id,
                maxPages:
                  typeof args.max_pages === 'number' ? args.max_pages : undefined,
                fetchDetail:
                  typeof args.fetch_detail === 'boolean' ? args.fetch_detail : undefined,
                detailMaxItems:
                  typeof args.detail_max_items === 'number'
                    ? args.detail_max_items
                    : undefined,
              });
              activeDelegatedRunId = pluginRun.runId;
              this.pluginRunToMsgId.set(pluginRun.runId, assistantMsg.id);
              const settled = await this.orchestrator.waitUntilRunSettled(pluginRun.runId);
              this.updateTraceStep(assistantMsg, stepId, {
                status: settled?.status === 'completed' ? 'done' : 'warning',
                detail: settled
                  ? `获取 ${settled.rows.length} 条记录 · 插件消耗 0 Token`
                  : '执行结束',
              });
              toolResultObj = {
                ok: settled?.status === 'completed',
                rowCount: settled?.rows.length || 0,
                detailCount:
                  settled?.rows.filter((r) => (r.content || '').trim().length > 0)
                    .length || 0,
                sampleRows: settled?.rows.slice(0, 3) || [],
                error: settled?.error,
              };
            }
          } else if (toolName === 'extract_single_article') {
            const existingSingleState = this.orchestrator.getState();
            if (
              hasExtractedDetails ||
              (existingSingleState && existingSingleState.rows.length > 1)
            ) {
              toolResultObj = {
                ok: false,
                error: hasExtractedDetails
                  ? '本轮已成功采集列表与详情正文，严禁调用 extract_single_article 覆盖主表格！请直接向用户输出最终总结汇报。'
                  : `当前已采集到 ${existingSingleState!.rows.length} 条列表数据，严禁调用 extract_single_article 将主表格覆盖为单篇！如需抓取多篇文章正文，请使用 open_and_inspect_detail + batch_extract_details。`,
              };
            } else {
            const stepId = this.pushTraceStep(assistantMsg, {
              tool: 'extract_detail',
              title: '提取当前文章正文与摘要',
              status: 'running',
            });
            const wantSingleComments = Boolean(
              args.want_comments || args.comment_item_selector
            );
            setVeil('detail', '正在提取文章正文');
            const artRes = await this.orchestrator.runArticleRuleDirect({
              runId: ensureHarnessRunStarted(),
              url: this.browserEngine.getCurrentUrl(),
              siteTitle:
                typeof args.site_title === 'string' ? args.site_title : undefined,
              preActions:
                recordedListPreActions.length > 0
                  ? [...recordedListPreActions]
                  : undefined,
              wantSummary: args.want_summary !== false,
              wantComments: wantSingleComments,
              extract: {
                titleSelector:
                  typeof args.title_selector === 'string' ? args.title_selector : undefined,
                dateSelector:
                  typeof args.date_selector === 'string' ? args.date_selector : undefined,
                authorSelector:
                  typeof args.author_selector === 'string' ? args.author_selector : undefined,
                summarySelector:
                  typeof args.summary_selector === 'string'
                    ? args.summary_selector
                    : undefined,
                contentSelector:
                  typeof args.content_selector === 'string'
                    ? args.content_selector
                    : undefined,
                removeSelectors: Array.isArray(args.remove_selectors)
                  ? (args.remove_selectors as unknown[]).filter(
                      (s): s is string => typeof s === 'string'
                    )
                  : undefined,
                ...(wantSingleComments
                  ? {
                      comments: {
                        enabled: true,
                        itemSelector:
                          typeof args.comment_item_selector === 'string'
                            ? args.comment_item_selector
                            : undefined,
                        scrollContainerSelector:
                          typeof args.comment_scroll_selector === 'string'
                            ? args.comment_scroll_selector
                            : undefined,
                        maxComments:
                          typeof args.max_comments === 'number' && args.max_comments >= 1
                            ? Math.min(100, Math.floor(args.max_comments))
                            : 20,
                      },
                    }
                  : {}),
              },
            });
            didMutateData = true;
            this.updateTraceStep(assistantMsg, stepId, {
              status:
                artRes.contentLength > 0 || artRes.extractedCommentsCount > 0
                  ? 'done'
                  : 'warning',
              detail: `${artRes.summary ? `摘要 ${artRes.summary.length} 字 · ` : ''}正文 ${artRes.contentLength} 字${
                wantSingleComments ? ` · 评论 ${artRes.extractedCommentsCount} 条` : ''
              }`,
            });
            toolResultObj = artRes as unknown as Record<string, unknown>;
            }
          } else if (toolName === 'list_results') {
            const limit =
              typeof args.limit === 'number' && args.limit >= 1
                ? Math.min(30, Math.floor(args.limit))
                : 10;
            const stepId = this.pushTraceStep(assistantMsg, {
              tool: 'observe',
              title: '查询已保存的采集结果清单',
              status: 'running',
            });
            const allHistory = localStore.getHistory();
            const items = allHistory.slice(0, limit).map((h) => ({
              runId: h.runId,
              title: h.title,
              url: h.url,
              rowCount: h.rowCount,
              columns: (h.columns || []).map((c) => `${c.key}(${c.label})`),
              mode: h.mode,
              pageType: h.pageType || 'list',
              startedAt: h.startedAt,
              hasDraftPlugin: Boolean(h.draftPlugin),
            }));
            this.updateTraceStep(assistantMsg, stepId, {
              status: 'done',
              detail: `共 ${allHistory.length} 份结果`,
            });
            toolResultObj = {
              ok: true,
              total: allHistory.length,
              selectedInUiRunId: uiContext?.selectedResultId || null,
              results: items,
            };
          } else if (toolName === 'inspect_result') {
            const reqRunId = typeof args.run_id === 'string' ? args.run_id.trim() : undefined;
            const offset =
              typeof args.offset === 'number' && args.offset >= 0 ? Math.floor(args.offset) : 0;
            const limit =
              typeof args.limit === 'number' && args.limit >= 1
                ? Math.min(30, Math.floor(args.limit))
                : 12;
            const includeBody = Boolean(args.include_body);
            const stepId = this.pushTraceStep(assistantMsg, {
              tool: 'observe',
              title: '读取采集结果详情与字段完整性',
              detail: reqRunId ? reqRunId.slice(0, 12) : uiContext?.selectedResultTitle || '当前结果',
              status: 'running',
            });
            const target = resolveTargetResult(reqRunId);
            if (!target) {
              this.updateTraceStep(assistantMsg, stepId, {
                status: 'warning',
                detail: '未找到指定采集结果',
              });
              toolResultObj = {
                ok: false,
                error: '未找到对应的采集结果，请先调用 list_results 查看可用的 runId。',
              };
            } else {
              const completeness = summarizeFieldCompleteness(target.columns, target.rows);
              const maxCellLen = includeBody ? (limit <= 6 ? 4500 : 2400) : 260;
              const rowsSlice = target.rows.slice(offset, offset + limit).map((row, idx) => {
                const formatted: Record<string, string | number> = { _rowIndex: offset + idx };
                for (const [k, v] of Object.entries(row || {})) {
                  const s = v === undefined || v === null ? '' : String(v);
                  if (s.length > maxCellLen) {
                    formatted[k] = `${s.slice(0, maxCellLen)}...（共 ${s.length} 字）`;
                  } else {
                    formatted[k] = s;
                  }
                }
                return formatted;
              });
              const dp = target.draftPlugin;
              this.updateTraceStep(assistantMsg, stepId, {
                status: 'done',
                title: `已检查「${target.title.slice(0, 26)}」`,
                detail: `${target.rows.length} 条 · ${target.columns.length} 列`,
              });
              toolResultObj = {
                ok: true,
                runId: target.runId,
                title: target.title,
                url: target.url,
                mode: target.mode,
                pageType: target.pageType || 'list',
                startedAt: target.startedAt,
                totalRows: target.rows.length,
                offset,
                returnedRows: rowsSlice.length,
                columns: target.columns,
                fieldCompleteness: completeness,
                rows: rowsSlice,
                ...(target.article
                  ? {
                      article: {
                        title: target.article.title,
                        url: target.article.url,
                        author: target.article.author,
                        publishedAt: target.article.publishedAt,
                        summary: target.article.summary,
                        markdownPreview: (target.article.markdown || '').slice(
                          0,
                          includeBody ? 4000 : 600
                        ),
                        markdownLength: (target.article.markdown || '').length,
                      },
                    }
                  : {}),
                ...(dp
                  ? {
                      draftPluginRules: {
                        name: dp.name,
                        defaultUrl: dp.defaultUrl,
                        urlPatterns: dp.urlPatterns,
                        itemSelector: dp.extract.itemSelector,
                        fields: dp.extract.fields,
                        rowFilters: dp.extract.rowFilters,
                        pagination: dp.pagination,
                        detail: dp.detail,
                        execution: dp.execution,
                      },
                    }
                  : {}),
              };
            }
          } else if (toolName === 'delete_result') {
            const delId = String(args.run_id || '').trim();
            const stepId = this.pushTraceStep(assistantMsg, {
              tool: 'verify',
              title: '删除指定采集结果',
              detail: delId.slice(0, 14),
              status: 'running',
            });
            const existing = localStore.getHistory().find((h) => h.runId === delId);
            if (!delId || !existing) {
              this.updateTraceStep(assistantMsg, stepId, {
                status: 'warning',
                detail: '未找到待删除的结果',
              });
              toolResultObj = { ok: false, error: `未找到 runId="${delId}" 对应的采集结果` };
            } else {
              const remaining = localStore.deleteHistory(delId);
              this.emitWorkspaceSync({ refreshHistory: true });
              this.updateTraceStep(assistantMsg, stepId, {
                status: 'done',
                title: `已删除结果「${existing.title.slice(0, 24)}」`,
                detail: `剩余 ${remaining.length} 份结果`,
              });
              toolResultObj = {
                ok: true,
                deletedRunId: delId,
                deletedTitle: existing.title,
                remainingCount: remaining.length,
              };
            }
          } else if (toolName === 'manage_plugin') {
            const action = String(args.action || '').trim();
            const pluginId = typeof args.plugin_id === 'string' ? args.plugin_id.trim() : '';
            const latestPlugins = localStore.getPlugins();
            const stepId = this.pushTraceStep(assistantMsg, {
              tool: 'verify',
              title:
                action === 'list'
                  ? '查看已安装插件列表'
                  : action === 'inspect'
                    ? '检查插件规则详情'
                    : action === 'update'
                      ? '更新插件信息'
                      : action === 'delete'
                        ? '删除指定插件'
                        : action === 'heal'
                          ? 'AI 自愈修复插件'
                          : `管理插件 (${action})`,
              status: 'running',
            });

            if (action === 'list') {
              this.updateTraceStep(assistantMsg, stepId, {
                status: 'done',
                detail: `共 ${latestPlugins.length} 个插件`,
              });
              toolResultObj = {
                ok: true,
                total: latestPlugins.length,
                plugins: latestPlugins.map((p) => ({
                  id: p.id,
                  name: p.name,
                  version: p.version,
                  description: p.description,
                  defaultUrl: p.defaultUrl,
                  urlPatterns: p.urlPatterns,
                  builtin: Boolean(p.builtin),
                  hasDetail: Boolean(p.detail?.enabled),
                  tier: p.execution?.tier || 'auto',
                  fields: (p.extract.fields || []).map((f) => `${f.key}(${f.label})`),
                })),
              };
            } else if (action === 'inspect') {
              const found = latestPlugins.find((p) => p.id === pluginId);
              if (!found) {
                this.updateTraceStep(assistantMsg, stepId, { status: 'warning', detail: '未找到插件' });
                toolResultObj = { ok: false, error: `未找到插件 ID="${pluginId}"` };
              } else {
                this.updateTraceStep(assistantMsg, stepId, { status: 'done', detail: found.name });
                toolResultObj = {
                  ok: true,
                  plugin: {
                    id: found.id,
                    name: found.name,
                    version: found.version,
                    author: found.author,
                    description: found.description,
                    defaultUrl: found.defaultUrl,
                    urlPatterns: found.urlPatterns,
                    preActions: found.preActions,
                    extract: found.extract,
                    pagination: found.pagination,
                    detail: found.detail,
                    execution: found.execution,
                  },
                };
              }
            } else if (action === 'update') {
              const found = latestPlugins.find((p) => p.id === pluginId);
              if (!found) {
                this.updateTraceStep(assistantMsg, stepId, { status: 'warning', detail: '未找到插件' });
                toolResultObj = { ok: false, error: `未找到插件 ID="${pluginId}"` };
              } else {
                const updated: WebHarvesterPlugin = {
                  ...found,
                  name:
                    typeof args.name === 'string' && args.name.trim()
                      ? args.name.trim()
                      : found.name,
                  description:
                    typeof args.description === 'string' && args.description.trim()
                      ? args.description.trim()
                      : found.description,
                };
                localStore.savePlugin(updated);
                this.emitWorkspaceSync({ refreshPlugins: true });
                this.updateTraceStep(assistantMsg, stepId, { status: 'done', detail: updated.name });
                toolResultObj = {
                  ok: true,
                  pluginId: updated.id,
                  name: updated.name,
                  description: updated.description,
                };
              }
            } else if (action === 'delete') {
              const found = latestPlugins.find((p) => p.id === pluginId);
              if (!found) {
                this.updateTraceStep(assistantMsg, stepId, { status: 'warning', detail: '未找到插件' });
                toolResultObj = { ok: false, error: `未找到插件 ID="${pluginId}"` };
              } else {
                const remaining = localStore.deletePlugin(pluginId);
                this.emitWorkspaceSync({ refreshPlugins: true });
                this.updateTraceStep(assistantMsg, stepId, {
                  status: 'done',
                  title: `已删除插件「${found.name}」`,
                  detail: `剩余 ${remaining.length} 个插件`,
                });
                toolResultObj = {
                  ok: true,
                  deletedPluginId: pluginId,
                  deletedName: found.name,
                  remainingCount: remaining.length,
                };
              }
            } else if (action === 'heal') {
              const found = latestPlugins.find((p) => p.id === pluginId);
              if (!found) {
                this.updateTraceStep(assistantMsg, stepId, { status: 'warning', detail: '未找到插件' });
                toolResultObj = { ok: false, error: `未找到插件 ID="${pluginId}"` };
              } else {
                const safeHealUrl = resolvePluginTargetUrl(
                  found,
                  typeof args.url === 'string' ? args.url : undefined
                );
                delegatedToPlugin = true;
                didMutateData = true;
                const healRun = await this.orchestrator.healPluginAndRetry(found.id, safeHealUrl);
                activeDelegatedRunId = healRun.runId;
                this.pluginRunToMsgId.set(healRun.runId, assistantMsg.id);
                const settled = await this.orchestrator.waitUntilRunSettled(healRun.runId);
                const refreshedPlugin = localStore.getPlugins().find((p) => p.id === found.id);
                this.emitWorkspaceSync({ refreshPlugins: true, refreshHistory: true });
                this.updateTraceStep(assistantMsg, stepId, {
                  status: settled?.status === 'completed' ? 'done' : 'warning',
                  detail:
                    settled?.status === 'completed'
                      ? `已升级至 v${refreshedPlugin?.version || found.version} · 获取 ${settled.rows.length} 条`
                      : settled?.error || '自愈未完成',
                });
                toolResultObj = {
                  ok: settled?.status === 'completed',
                  pluginId: found.id,
                  pluginName: refreshedPlugin?.name || found.name,
                  version: refreshedPlugin?.version || found.version,
                  rowCount: settled?.rows.length || 0,
                  error: settled?.error,
                };
              }
            } else {
              this.updateTraceStep(assistantMsg, stepId, { status: 'warning', detail: '不支持的操作' });
              toolResultObj = { ok: false, error: `不支持的插件操作：${action}` };
            }
          } else if (toolName === 'manage_schedule') {
            const action = String(args.action || '').trim();
            const taskId = typeof args.task_id === 'string' ? args.task_id.trim() : '';
            const latestSchedules =
              this.schedulerService?.listTasks() || localStore.getSchedules();
            const stepId = this.pushTraceStep(assistantMsg, {
              tool: 'verify',
              title:
                action === 'list'
                  ? '查看定时任务列表'
                  : action === 'run_now'
                    ? '立即触发定时任务'
                    : action === 'toggle'
                      ? `${args.enabled ? '启用' : '暂停'}定时任务`
                      : action === 'delete'
                        ? '删除定时任务'
                        : `管理定时任务 (${action})`,
              status: 'running',
            });

            if (action === 'list') {
              this.updateTraceStep(assistantMsg, stepId, {
                status: 'done',
                detail: `共 ${latestSchedules.length} 个定时任务`,
              });
              toolResultObj = {
                ok: true,
                total: latestSchedules.length,
                schedules: latestSchedules.map((t) => ({
                  id: t.id,
                  name: t.name,
                  enabled: t.enabled,
                  frequency: t.frequency,
                  dailyTime: t.dailyTime,
                  nextRunAt: t.nextRunAt,
                  lastStatus: t.lastStatus,
                  lastSummary: t.lastSummary,
                  targetCount: t.targets.length,
                  targets: t.targets.map((tgt) => ({
                    label: tgt.label,
                    mode: tgt.mode,
                    url: tgt.url,
                    pluginId: tgt.pluginId,
                  })),
                })),
              };
            } else if (!this.schedulerService) {
              this.updateTraceStep(assistantMsg, stepId, { status: 'warning', detail: '调度服务未就绪' });
              toolResultObj = { ok: false, error: '定时调度服务未初始化' };
            } else {
              const found = latestSchedules.find((t) => t.id === taskId);
              if (!found) {
                this.updateTraceStep(assistantMsg, stepId, { status: 'warning', detail: '未找到定时任务' });
                toolResultObj = { ok: false, error: `未找到定时任务 ID="${taskId}"` };
              } else if (action === 'run_now') {
                await this.schedulerService.runTaskNow(taskId);
                this.emitWorkspaceSync({ refreshSchedules: true });
                this.updateTraceStep(assistantMsg, stepId, { status: 'done', detail: `已启动「${found.name}」` });
                toolResultObj = { ok: true, taskId, name: found.name, started: true };
              } else if (action === 'toggle') {
                const nextEnabled = Boolean(args.enabled);
                this.schedulerService.toggleTask(taskId, nextEnabled);
                this.emitWorkspaceSync({ refreshSchedules: true });
                this.updateTraceStep(assistantMsg, stepId, {
                  status: 'done',
                  detail: `${found.name} → ${nextEnabled ? '已启用' : '已暂停'}`,
                });
                toolResultObj = { ok: true, taskId, name: found.name, enabled: nextEnabled };
              } else if (action === 'delete') {
                const remaining = this.schedulerService.deleteTask(taskId);
                this.emitWorkspaceSync({ refreshSchedules: true });
                this.updateTraceStep(assistantMsg, stepId, {
                  status: 'done',
                  title: `已删除定时任务「${found.name}」`,
                  detail: `剩余 ${remaining.length} 个任务`,
                });
                toolResultObj = {
                  ok: true,
                  deletedTaskId: taskId,
                  deletedName: found.name,
                  remainingCount: remaining.length,
                };
              } else {
                this.updateTraceStep(assistantMsg, stepId, { status: 'warning', detail: '不支持的操作' });
                toolResultObj = { ok: false, error: `不支持的定时任务操作：${action}` };
              }
            }
          } else if (toolName === 'switch_ui_view') {
            const rawView = String(args.view || '').trim();
            const validViews = ['browser', 'result', 'plugins', 'schedules'] as const;
            const targetView = (validViews as readonly string[]).includes(rawView)
              ? (rawView as 'browser' | 'result' | 'plugins' | 'schedules')
              : null;
            const resultRunId =
              typeof args.result_run_id === 'string' && args.result_run_id.trim()
                ? args.result_run_id.trim()
                : undefined;
            const stepId = this.pushTraceStep(assistantMsg, {
              tool: 'observe',
              title: '切换工作台视图',
              detail: rawView,
              status: 'running',
            });
            if (!targetView) {
              this.updateTraceStep(assistantMsg, stepId, { status: 'warning', detail: '无效视图名' });
              toolResultObj = { ok: false, error: `无效的工作台视图：${rawView}` };
            } else {
              this.emitWorkspaceSync({
                switchView: targetView,
                ...(resultRunId ? { selectResultRunId: resultRunId } : {}),
              });
              this.updateTraceStep(assistantMsg, stepId, { status: 'done', detail: targetView });
              toolResultObj = {
                ok: true,
                switchedTo: targetView,
                ...(resultRunId ? { selectedResultRunId: resultRunId } : {}),
              };
            }
          } else if (toolName === 'refine_current_data') {
            const instruction = String(args.instruction || userMsg.text);
            const reqRunId = typeof args.run_id === 'string' ? args.run_id.trim() : undefined;
            const target = resolveTargetResult(reqRunId);
            const stepId = this.pushTraceStep(assistantMsg, {
              tool: 'filter',
              title: '清洗表格数据',
              detail: instruction.slice(0, 36),
              status: 'running',
            });
            if (!target || target.rows.length === 0) {
              this.updateTraceStep(assistantMsg, stepId, {
                status: 'warning',
                detail: '暂无可清洗数据',
              });
              toolResultObj = { ok: false, error: '当前没有已采集的数据可供清洗' };
            } else {
              const refined = await refineRowsWithAi({
                settings,
                instruction,
                columns: target.columns,
                rows: target.rows,
                onProgress: (prog) => {
                  this.updateTraceStep(assistantMsg, stepId, {
                    detail: prog.message,
                  });
                },
              });
              totalUsage = addUsage(totalUsage, refined.usage);
              assistantMsg.tokenDelta = totalUsage.totalTokens;
              const liveState = this.orchestrator.getState();
              if (liveState && liveState.runId === target.runId) {
                this.orchestrator.applyRefinedRows(
                  refined.columns,
                  refined.rows,
                  refined.note,
                  refined.usage
                );
              } else {
                localStore.applyRefinedToHistory(
                  target.runId,
                  refined.columns,
                  refined.rows,
                  refined.note
                );
              }
              this.emitWorkspaceSync({
                refreshHistory: true,
                selectResultRunId: target.runId,
              });
              this.updateTraceStep(assistantMsg, stepId, {
                status: 'done',
                detail: `${refined.note}（共 ${refined.rows.length} 条）`,
              });
              toolResultObj = {
                ok: true,
                runId: target.runId,
                title: target.title,
                note: refined.note,
                rowCount: refined.rows.length,
                columns: refined.columns,
                sampleRows: refined.rows.slice(0, 3),
              };
            }
          } else if (toolName === 'save_as_plugin') {
            const reqRunId = typeof args.run_id === 'string' ? args.run_id.trim() : undefined;
            const stepId = this.pushTraceStep(assistantMsg, {
              tool: 'verify',
              title: '沉淀并生成 0-Token 插件分享口令',
              status: 'running',
            });
            const target = resolveTargetResult(reqRunId);
            const fallbackDraft = localStore.getHistory().find((h) => h.draftPlugin)?.draftPlugin;
            const baseDraft = target?.draftPlugin || (reqRunId ? undefined : fallbackDraft);
            if (!baseDraft) {
              this.updateTraceStep(assistantMsg, stepId, {
                status: 'warning',
                detail: '当前尚无可沉淀的采集规则',
              });
              toolResultObj = {
                ok: false,
                error: '未找到可沉淀的采集规则，请先完成一次网页采集后再沉淀为插件。',
              };
            } else {
              const candidate: WebHarvesterPlugin = {
                ...baseDraft,
                id: baseDraft.id || `plugin_${Date.now()}`,
                name:
                  typeof args.name === 'string' && args.name.trim()
                    ? args.name.trim()
                    : baseDraft.name,
                description:
                  typeof args.description === 'string' && args.description.trim()
                    ? args.description.trim()
                    : baseDraft.description,
                author:
                  typeof args.author === 'string' && args.author.trim()
                    ? args.author.trim()
                    : settings.authorName || baseDraft.author || '我的插件',
              };
              const validated = validatePluginPackage(candidate);
              if (!validated.ok) {
                this.updateTraceStep(assistantMsg, stepId, {
                  status: 'warning',
                  detail: validated.error,
                });
                toolResultObj = { ok: false, error: validated.error };
              } else {
                const audit = await this.browserEngine.auditPluginSelectors(validated.plugin);
                const finalPlugin = audit.sanitizedPlugin;
                localStore.savePlugin(finalPlugin);
                this.emitWorkspaceSync({ refreshPlugins: true });
                const shareCode = encodePluginShareCode(finalPlugin);
                this.updateTraceStep(assistantMsg, stepId, {
                  status: 'done',
                  detail: `已保存「${finalPlugin.name}」${
                    audit.audited
                      ? ` · 实时校验 ${audit.visibleItemCount} 项${
                          audit.fixedPreActions > 0 ? ` · 优化 ${audit.fixedPreActions} 处定位器` : ''
                        }`
                      : ''
                  }`,
                });
                toolResultObj = {
                  ok: true,
                  pluginId: finalPlugin.id,
                  pluginName: finalPlugin.name,
                  executionTier: finalPlugin.execution?.tier || 'browser_real',
                  selectorAudit: audit.audited
                    ? {
                        visibleItemCount: audit.visibleItemCount,
                        fieldHitRates: audit.fieldHitRates,
                        fixedPreActions: audit.fixedPreActions,
                        warnings: audit.warnings,
                      }
                    : undefined,
                  shareCode,
                  usageNote:
                    '请把 shareCode 原样用代码块发给用户，对方在软件「插件 → 导入插件」粘贴即可零 Token 运行。',
                };
              }
            }
          } else if (toolName === 'export_current_data') {
            const fmtRaw = String(args.format || 'xlsx').toLowerCase();
            const format = (
              fmtRaw === 'csv' || fmtRaw === 'markdown' || fmtRaw === 'json' ? fmtRaw : 'xlsx'
            ) as 'xlsx' | 'csv' | 'markdown' | 'json';
            const reqRunId = typeof args.run_id === 'string' ? args.run_id.trim() : undefined;
            const stepId = this.pushTraceStep(assistantMsg, {
              tool: 'verify',
              title: `导出采集结果 (${format.toUpperCase()})`,
              status: 'running',
            });
            const target = resolveTargetResult(reqRunId);
            const exportRows = target?.rows || [];
            const exportCols = target?.columns || [];
            const exportArticle = target?.article;
            const exportTitle =
              (typeof args.title === 'string' && args.title.trim()) ||
              target?.title ||
              '采集结果';
            if (exportRows.length === 0 && !exportArticle) {
              this.updateTraceStep(assistantMsg, stepId, {
                status: 'warning',
                detail: '暂无可导出的采集数据',
              });
              toolResultObj = { ok: false, error: '当前没有可导出的采集数据' };
            } else if (!this.win || this.win.isDestroyed()) {
              toolResultObj = { ok: false, error: '主窗口尚未就绪' };
            } else {
              const expRes = await exportHarvestData(this.win, {
                format,
                title: exportTitle,
                columns: exportCols,
                rows: exportRows,
                article: exportArticle,
              });
              if (expRes.ok) {
                this.updateTraceStep(assistantMsg, stepId, {
                  status: 'done',
                  detail: expRes.filePath || '导出成功',
                });
                toolResultObj = { ok: true, filePath: expRes.filePath, format, runId: target?.runId };
              } else if (expRes.cancelled) {
                this.updateTraceStep(assistantMsg, stepId, {
                  status: 'done',
                  detail: '用户取消了保存对话框',
                });
                toolResultObj = { ok: false, cancelled: true, error: '用户取消了文件保存' };
              } else {
                this.updateTraceStep(assistantMsg, stepId, {
                  status: 'warning',
                  detail: expRes.error || '导出失败',
                });
                toolResultObj = { ok: false, error: expRes.error || '导出失败' };
              }
            }
          } else if (toolName === 'run_parallel_harvest') {
            const rawTargets = Array.isArray(args.targets) ? args.targets : [];
            const batchTitle =
              typeof args.title === 'string' && args.title.trim()
                ? args.title.trim()
                : `多标签页并行采集 (${rawTargets.length} 站点)`;
            const concurrency =
              typeof args.concurrency === 'number' && args.concurrency >= 1
                ? Math.min(4, Math.floor(args.concurrency))
                : Math.min(4, Math.max(1, rawTargets.length));
            const stepId = this.pushTraceStep(assistantMsg, {
              tool: 'extract_list',
              title: `多标签页并行采集（${rawTargets.length} 站点 · ${concurrency} 路并发）`,
              detail: '正在主浏览器中开启多标签页并行采集...',
              status: 'running',
            });

            if (!this.schedulerService) {
              toolResultObj = { ok: false, error: '并行采集引擎尚未初始化' };
            } else if (rawTargets.length === 0) {
              toolResultObj = { ok: false, error: '请至少提供 1 个要并行采集的目标网址或插件' };
            } else {
              const parsedTargets: ScheduleTarget[] = rawTargets.map((rt, idx) => {
                const obj = (rt && typeof rt === 'object' ? rt : {}) as Record<string, unknown>;
                const pid = typeof obj.plugin_id === 'string' && obj.plugin_id.trim() ? obj.plugin_id.trim() : undefined;
                const url = typeof obj.url === 'string' ? obj.url.trim() : '';
                const tid = typeof obj.tab_id === 'string' && obj.tab_id.trim() ? obj.tab_id.trim() : undefined;
                return {
                  id: `adhoc_t_${idx + 1}`,
                  label:
                    (typeof obj.label === 'string' && obj.label.trim()) ||
                    url ||
                    `目标 ${idx + 1}`,
                  mode: pid ? 'plugin' : 'ai_url',
                  pluginId: pid,
                  url: url || undefined,
                  tabId: tid,
                  prompt: typeof obj.prompt === 'string' ? obj.prompt.trim() : undefined,
                  maxItems:
                    typeof obj.max_items === 'number' && obj.max_items >= 1
                      ? Math.min(100, Math.floor(obj.max_items))
                      : 10,
                  fetchDetail: Boolean(obj.fetch_detail),
                };
              });

              // Switch main UI to browser view so the user watches all live tabs + Scheme D veil immediately!
              this.emitWorkspaceSync({ switchView: 'browser' });

              const batchRes = await this.schedulerService.runAdhocParallel({
                title: batchTitle,
                targets: parsedTargets,
                concurrency,
                signal: runAbortCtrl.signal,
                onProgress: (ws) => {
                  const summary = ws
                    .map((w) => `${w.label}:${w.status === 'completed' ? `${w.rowCount}条` : w.stage.slice(0, 14)}`)
                    .join(' | ');
                  this.updateTraceStep(assistantMsg, stepId, {
                    status: 'running',
                    detail: summary.slice(0, 110),
                  });
                },
              });

              totalUsage = addUsage(totalUsage, {
                promptTokens: 0,
                completionTokens: 0,
                totalTokens: batchRes.totalTokens,
                aiCalls: 0,
              });
              assistantMsg.tokenDelta = totalUsage.totalTokens;

              this.updateTraceStep(assistantMsg, stepId, {
                status: batchRes.succeededCount > 0 ? 'done' : 'warning',
                detail: `${batchRes.succeededCount}/${batchRes.totalTargets} 站点成功 · 共 ${batchRes.totalRows} 条 · ${(batchRes.elapsedMs / 1000).toFixed(1)}s`,
              });

              const firstOkWorker = batchRes.workers.find((w) => w.status === 'completed' && w.runId);
              if (firstOkWorker?.runId) {
                this.emitWorkspaceSync({ refreshHistory: true });
                assistantMsg.resultCard = {
                  runId: firstOkWorker.runId,
                  title: batchTitle,
                  url: firstOkWorker.url,
                  rowCount: batchRes.totalRows,
                  detailCount: batchRes.workers.reduce((acc, w) => acc + w.detailCount, 0),
                  pageType: 'list',
                  zeroToken: batchRes.totalTokens === 0,
                  hasDraftPlugin: false,
                };
              }

              parallelCompletedTabIds = batchRes.workers
                .filter((w) => w.status === 'completed' && w.tabId)
                .map((w) => w.tabId!);
              parallelFailedTabIds = batchRes.workers
                .filter((w) => w.status === 'failed' && w.tabId)
                .map((w) => w.tabId!);
              if (this.tabManager) {
                coordinatorActiveTabId = this.tabManager.getActiveTabId();
              }

              toolResultObj = {
                ok: batchRes.succeededCount > 0,
                totalTargets: batchRes.totalTargets,
                succeededCount: batchRes.succeededCount,
                failedCount: batchRes.failedCount,
                totalRows: batchRes.totalRows,
                totalTokens: batchRes.totalTokens,
                elapsedSec: Number((batchRes.elapsedMs / 1000).toFixed(1)),
                workers: batchRes.workers.map((w) => ({
                  label: w.label,
                  tab: w.tabLabel,
                  ...(w.tabId ? { tabId: w.tabId } : {}),
                  url: w.url,
                  status: w.status,
                  rowCount: w.rowCount,
                  detailCount: w.detailCount,
                  tokenUsed: w.tokenUsed,
                  elapsedSec: Number((w.elapsedMs / 1000).toFixed(1)),
                  error: w.error,
                })),
                note:
                  batchRes.failedCount > 0
                    ? '每个站点的结果均已独立保存至「结果」工作台。如需排查或重试失败站点，调用 navigate 时务必传入该失败站点的 tabId，切勿覆盖已成功标签页！'
                    : '每个站点的结果均已独立保存至「结果」工作台，互不覆盖。',
              };
            }
          } else if (toolName === 'create_schedule_task') {
            const stepId = this.pushTraceStep(assistantMsg, {
              tool: 'verify',
              title: '创建持久化定时并行采集任务',
              status: 'running',
            });
            const rawTargets = Array.isArray(args.targets) ? args.targets : [];
            if (!this.schedulerService) {
              toolResultObj = { ok: false, error: '定时调度服务未初始化' };
            } else if (rawTargets.length === 0) {
              toolResultObj = { ok: false, error: '定时任务至少需要包含 1 个采集目标' };
            } else {
              const freqRaw = String(args.frequency || 'daily');
              const validFreqs: ScheduleFrequency[] = [
                'manual',
                'interval_15m',
                'interval_30m',
                'interval_1h',
                'interval_4h',
                'daily',
                'weekly',
              ];
              const frequency: ScheduleFrequency = validFreqs.includes(freqRaw as ScheduleFrequency)
                ? (freqRaw as ScheduleFrequency)
                : 'daily';
              const targets: ScheduleTarget[] = rawTargets.map((rt, idx) => {
                const obj = (rt && typeof rt === 'object' ? rt : {}) as Record<string, unknown>;
                const pid = typeof obj.plugin_id === 'string' && obj.plugin_id.trim() ? obj.plugin_id.trim() : undefined;
                const url = typeof obj.url === 'string' ? obj.url.trim() : '';
                return {
                  id: `sched_t_${Date.now()}_${idx}`,
                  label:
                    (typeof obj.label === 'string' && obj.label.trim()) ||
                    url ||
                    `站点 ${idx + 1}`,
                  mode: pid ? 'plugin' : 'ai_url',
                  pluginId: pid,
                  url: url || undefined,
                  prompt: typeof obj.prompt === 'string' ? obj.prompt.trim() : undefined,
                  maxItems:
                    typeof obj.max_items === 'number' && obj.max_items >= 1
                      ? Math.min(100, Math.floor(obj.max_items))
                      : 10,
                  fetchDetail: Boolean(obj.fetch_detail),
                };
              });
              const nowIso = new Date().toISOString();
              const id = `sched_${crypto.randomUUID().slice(0, 8)}`;
              const savedList = this.schedulerService.saveTask({
                id,
                name:
                  (typeof args.name === 'string' && args.name.trim()) ||
                  `定时采集（${targets.length} 站点）`,
                enabled: true,
                frequency,
                dailyTime:
                  typeof args.daily_time === 'string' && args.daily_time.trim()
                    ? args.daily_time.trim()
                    : '08:00',
                weekDays: Array.isArray(args.week_days)
                  ? args.week_days.map(Number).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6)
                  : [1, 2, 3, 4, 5],
                concurrency:
                  typeof args.concurrency === 'number' && args.concurrency >= 1
                    ? Math.min(4, Math.floor(args.concurrency))
                    : Math.min(3, Math.max(1, targets.length)),
                notifyOnComplete: true,
                targets,
                createdAt: nowIso,
                updatedAt: nowIso,
                runCount: 0,
              });
              const created = savedList.find((t) => t.id === id);
              if (args.run_immediately && created) {
                void this.schedulerService.runTaskNow(created.id);
              }
              this.emitWorkspaceSync({ refreshSchedules: true });
              this.updateTraceStep(assistantMsg, stepId, {
                status: 'done',
                detail: `${created?.name || '定时任务'} · ${targets.length} 站点并行`,
              });
              toolResultObj = {
                ok: true,
                taskId: id,
                name: created?.name,
                frequency,
                nextRunAt: created?.nextRunAt,
                concurrency: created?.concurrency,
                targetCount: targets.length,
                startedImmediately: Boolean(args.run_immediately),
                note: '任务已持久化保存，用户可在顶部「定时」标签页随时启停、修改或一键并行运行。',
              };
            }
          } else {
            toolResultObj = { ok: false, error: `未知工具：${toolName}` };
          }

          if (toolResultObj.ok === false && !toolResultObj.cancelled) {
            toolFailureCounts.set(callSig, (toolFailureCounts.get(callSig) || 0) + 1);
            consecutiveToolFailures.set(
              toolName,
              (consecutiveToolFailures.get(toolName) || 0) + 1
            );
          } else {
            consecutiveToolFailures.set(toolName, 0);
          }
        } catch (toolErr) {
          const errMsg = toolErr instanceof Error ? toolErr.message : String(toolErr);
          toolFailureCounts.set(callSig, (toolFailureCounts.get(callSig) || 0) + 1);
          consecutiveToolFailures.set(
            toolName,
            (consecutiveToolFailures.get(toolName) || 0) + 1
          );
          const dangling = assistantMsg.traceSteps?.find((s) => s.status === 'running');
          if (dangling) {
            this.updateTraceStep(assistantMsg, dangling.id, {
              status: 'warning',
              detail: errMsg.slice(0, 60),
            });
          }
          const isTimeout = /超时|timeout/i.test(errMsg);
          toolResultObj = {
            ok: false,
            error: errMsg,
            diagnosticHint: isTimeout
              ? '目标页面可能包含持续加载的直播流/视频或重型脚本导致单步超时。请勿反复重试同一超时操作；若列表已采集成功，可直接调 batch_extract_details 批量提取正文，或换列表中另一篇普通文章检视结构。'
              : '请根据错误信息调整参数或更换替代工具，避免重复完全相同的失败调用。',
          };
        }

        harnessMessages.push({
          role: 'tool',
          tool_call_id: tc.id,
          content: toolResultRawText ?? JSON.stringify(toolResultObj),
        });
      }

      // Append captured screenshot AFTER all tool messages for strict OpenAI/DeepSeek API compliance
      if (pendingScreenshot) {
        harnessMessages.push({
          role: 'user',
          content: [
            { type: 'text', text: pendingScreenshot.label },
            {
              type: 'image_url',
              image_url: { url: toImageDataUrl(pendingScreenshot.base64) },
            },
          ],
        });
      }
    }

    if (isCurrentTurnAborted()) {
      if (didActivateBrowserVeil) setVeil('idle');
      assistantMsg.status = 'done';
      assistantMsg.actionSummary = '已停止';
      if (assistantMsg.text === '正在思考...' || assistantMsg.text === '正在规划并观察网页...') {
        assistantMsg.text = '已按你的要求停止本次任务。';
      }
      this.emitMessages(sessionId, true);
      return;
    }

    // Finalize run (runs ~1s L1 auto-benchmark tiering on draftPlugin) ONLY if a harvest run actually started
    const finalRunState = delegatedToPlugin
      ? this.orchestrator.getState()
      : harnessRunId
        ? (await this.orchestrator.finalizeHarnessRun(
            harnessRunId,
            'completed',
            undefined,
            resolvedListUrl || undefined,
            didMutateData
          )) || this.orchestrator.getState()
        : null;
    if (didActivateBrowserVeil && !delegatedToPlugin && !harnessRunId) {
      setVeil('done', '处理完成');
    }

    if (retriedFailedTabId && this.tabManager) {
      if (didMutateData && finalRunState && finalRunState.rows.length > 0) {
        const dc = finalRunState.rows.filter(
          (r) => (r.content || '').trim().length > 0
        ).length;
        this.tabManager.updateTabAgentMeta(retriedFailedTabId, {
          agentStatus: 'completed',
          agentStage: `重试完成 · ${finalRunState.rows.length} 条`,
          rowCount: finalRunState.rows.length,
          detailCount: dc,
          runId: finalRunState.runId,
        });
      } else {
        this.tabManager.updateTabAgentMeta(retriedFailedTabId, {
          agentStatus: 'failed',
          agentStage: '未提取到有效数据',
        });
      }
    }

    assistantMsg.status = 'done';
    assistantMsg.tokenDelta = totalUsage.totalTokens;

    if (didMutateData && finalRunState && finalRunState.rows.length > 0) {
      const detailCount = finalRunState.rows.filter(
        (r) => (r.content || '').trim().length > 0
      ).length;
      assistantMsg.resultCard = this.buildResultCard(finalRunState, detailCount);
      assistantMsg.actionSummary = `已完成 ${assistantMsg.traceSteps?.length || 1} 步操作 · 共 ${
        finalRunState.rows.length
      } 条`;
    } else {
      assistantMsg.actionSummary =
        assistantMsg.traceSteps && assistantMsg.traceSteps.length > 0
          ? `已完成 ${assistantMsg.traceSteps.length} 步操作`
          : undefined;
    }

    const cleanFinalReply = stripThinkingTags(finalReplyText);
    assistantMsg.text =
      cleanFinalReply ||
      (didMutateData && finalRunState && finalRunState.rows.length > 0
        ? `采集已完成，共获取 ${finalRunState.rows.length} 条记录。你可以点击下方「查看结果」查看表格与正文，或点击「沉淀为插件」保存为零 Token 复用插件。`
        : '已完成处理，如有其他需要请随时告诉我。');

    this.emitMessages(sessionId, true);
    } catch (unhandledErr) {
      if (!explicitFailure && isCurrentTurnAborted()) {
        if (didActivateBrowserVeil) setVeil('idle');
        assistantMsg.status = 'done';
        assistantMsg.actionSummary = '已停止';
        if (assistantMsg.text === '正在思考...' || assistantMsg.text === '正在规划并观察网页...') {
          assistantMsg.text = '已停止当前任务。';
        }
        this.emitMessages(sessionId, true);
        return;
      }
      const errMsg = unhandledErr instanceof Error ? unhandledErr.message : String(unhandledErr);
      const curState = this.orchestrator.getState();
      if (harnessRunId && curState && curState.runId === harnessRunId && curState.status === 'running') {
        await this.orchestrator.finalizeHarnessRun(harnessRunId, 'failed', errMsg, undefined, false).catch(() => {});
      } else if (didActivateBrowserVeil) {
        setVeil('idle');
      }
      throw unhandledErr;
    } finally {
      this.activeRunAborts.delete(turnId);
      if (retriedFailedTabId && this.tabManager) {
        const info = this.tabManager.getTabInfo(retriedFailedTabId);
        if (info && info.agentStatus === 'running') {
          this.tabManager.updateTabAgentMeta(retriedFailedTabId, {
            agentStatus: 'failed',
            agentStage: '重试已结束',
          });
        }
      }
    }
  }
}

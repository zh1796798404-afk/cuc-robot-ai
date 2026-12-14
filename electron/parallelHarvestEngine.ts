import { BrowserWindow } from 'electron';
import crypto from 'node:crypto';
import type {
  ArticleResult,
  ColumnDef,
  HarvestHistoryItem,
  ParallelBatchResult,
  PluginDetailRule,
  PluginExtractRule,
  ScheduleTarget,
  ScheduleWorkerProgress,
  TokenUsage,
  WebHarvesterPlugin,
} from '@shared/types';
import { deriveUrlPattern, findMatchingPlugins } from '@shared/pluginSchema';
import { analyzeAndPlanExtraction } from './aiClient';
import { BrowserEngine, normalizeTargetUrl } from './browserEngine';
import type { ChromeBridgeServer } from './chromeBridgeServer';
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
    const existingDateCol = columns.find((c) => DATE_COL_RE.test(`${c.key} ${c.label}`));
    const targetKey = existingDateCol?.key || 'publishedAt';
    if (!existingDateCol) {
      ensureCol(columns, 'publishedAt', '发布时间', ['summary', 'content', 'comments']);
    }
    const existing = String(row[targetKey] || '').trim();
    const detailHasClock = /\d{1,2}:\d{2}/.test(detailRes.publishedAt);
    const existingHasClock = /\d{1,2}:\d{2}/.test(existing);
    if (!existing || explicitDate || (detailHasClock && !existingHasClock)) {
      row[targetKey] = detailRes.publishedAt;
    }
  } else if (explicitDate) {
    const existingDateCol = columns.find((c) => DATE_COL_RE.test(`${c.key} ${c.label}`));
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

function createIsolatedWorkerTab(): { win: BrowserWindow; engine: BrowserEngine } {
  const win = new BrowserWindow({
    show: false,
    width: 1280,
    height: 900,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  const engine = new BrowserEngine();
  engine.attach(win);
  engine.setBounds({ x: 0, y: 0, width: 1280, height: 900 });
  return { win, engine };
}

function destroyIsolatedWorkerTab(tab: { win: BrowserWindow; engine: BrowserEngine } | null): void {
  if (!tab) return;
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

export interface ParallelRunOptions {
  taskId: string;
  title: string;
  targets: ScheduleTarget[];
  concurrency?: number;
  chromeBridge?: ChromeBridgeServer | null;
  signal?: AbortSignal;
  onProgress?: (workers: ScheduleWorkerProgress[]) => void;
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

  const runSingleTarget = async (index: number): Promise<void> => {
    const target = targets[index];
    const progress = workers[index];
    const workerStart = Date.now();
    const checkAborted = () => Boolean(options.signal?.aborted);

    if (checkAborted()) {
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

    let workerTab: { win: BrowserWindow; engine: BrowserEngine } | null = null;
    let chromeTabId: number | null = null;

    try {
      let plugin: WebHarvesterPlugin | undefined =
        target.mode === 'plugin' && target.pluginId
          ? plugins.find((p) => p.id === target.pluginId)
          : undefined;

      const rawUrl = target.url || plugin?.defaultUrl || '';
      const targetUrl = normalizeTargetUrl(rawUrl);
      if (!targetUrl) {
        throw new Error('缺少有效的目标网址');
      }
      progress.url = targetUrl;

      // In ai_url mode with no custom prompt, opportunistically reuse an exact matching local plugin
      if (!plugin && target.mode === 'ai_url' && !(target.prompt || '').trim()) {
        plugin = findMatchingPlugins(targetUrl, plugins)[0];
      }

      const maxItemsLimit =
        typeof target.maxItems === 'number' && target.maxItems >= 1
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

      const wantDetail = Boolean(target.fetchDetail ?? plugin?.detail?.enabled);
      const detailRule: PluginDetailRule | undefined = plugin?.detail;

      // -----------------------------------------------------------------------
      // PATH A: Installed 0-Token Plugin (L1 Fast HTTP -> Chrome Tab -> Electron Worker Tab)
      // -----------------------------------------------------------------------
      if (plugin) {
        const startUrl = plugin.execution?.resolvedListUrl || targetUrl;
        const preferL1 =
          plugin.execution?.tier === 'http_fast' &&
          (!plugin.preActions || plugin.preActions.length === 0);

        let l1Succeeded = false;

        if (preferL1 && plugin.extract.pageType === 'list') {
          progress.tabLabel = `并发通道 #${index + 1} (L1极速)`;
          progress.stage = '0-Token L1 HTTP 极速抓取列表...';
          emitProgress();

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
              emitProgress();

              // Optional L1 parallel detail extraction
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
                    emitProgress();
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
        }

        // Escalate to Real Browser Tab (Chrome Tab if preferred & connected, otherwise isolated Electron tab!)
        if (!l1Succeeded && !checkAborted()) {
          const useChromeTab = Boolean(
            plugin.execution?.preferredEngine === 'chrome_extension' &&
              options.chromeBridge?.isConnected()
          );

          if (useChromeTab && options.chromeBridge) {
            progress.tabLabel = `Chrome 标签页 #${index + 1}`;
            progress.stage = '正在 Chrome 打开独立后台标签页...';
            emitProgress();

            const created = await options.chromeBridge.call<{ tabId: number; url: string; title: string }>(
              'create_tab',
              { url: startUrl, active: false, timeoutMs: 15_000 },
              20_000
            );
            chromeTabId = created.tabId;

            if (plugin.preActions?.length) {
              progress.stage = '执行插件前置交互...';
              emitProgress();
              await options.chromeBridge
                .call(
                  'run_pre_actions',
                  { tabId: chromeTabId, preActions: plugin.preActions },
                  20_000
                )
                .catch(() => {});
            }

            if (plugin.extract.pageType === 'article') {
              progress.stage = 'Chrome 提取单篇正文...';
              emitProgress();
              const artRes = await options.chromeBridge.call<ArticleResult>(
                'extract_detail_article',
                { tabId: chromeTabId, rule: plugin.extract },
                20_000
              );
              article = artRes;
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
              progress.stage = 'Chrome 提取结构化列表...';
              emitProgress();
              const listRes = await options.chromeBridge.call<{
                columns: ColumnDef[];
                rows: Record<string, string>[];
              }>(
                'execute_plugin_extract',
                { tabId: chromeTabId, rule: plugin.extract },
                20_000
              );
              columns = listRes.columns || [];
              rows = listRes.rows || [];
              if (plugin.extract.rowFilters?.length) {
                rows = applyRowFilters(rows, plugin.extract.rowFilters);
              }
              if (maxItemsLimit > 0 && rows.length > maxItemsLimit) {
                rows = rows.slice(0, maxItemsLimit);
              }
            }
            progress.rowCount = rows.length;
          } else {
            progress.tabLabel = `独立标签页 #${index + 1}`;
            progress.stage = '启动独立浏览器标签页并加载网页...';
            emitProgress();

            workerTab = createIsolatedWorkerTab();
            await workerTab.engine.navigate(startUrl, 16_000);
            if (plugin.preActions?.length) {
              progress.stage = '执行前置交互动作...';
              emitProgress();
              await workerTab.engine.runPreActions(plugin.preActions).catch(() => {});
            } else {
              await workerTab.engine.smoothScroll(1, true).catch(() => {});
            }

            if (plugin.extract.pageType === 'article') {
              progress.stage = '提取单篇正文内容...';
              emitProgress();
              const artRes = await workerTab.engine.extractDetailArticle(plugin.extract, {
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
              emitProgress();
              const listRes = await workerTab.engine.executePluginExtract(plugin.extract);
              columns = listRes.columns;
              rows = listRes.rows;
              if (plugin.extract.rowFilters?.length) {
                rows = applyRowFilters(rows, plugin.extract.rowFilters);
              }
              if (maxItemsLimit > 0 && rows.length > maxItemsLimit) {
                rows = rows.slice(0, maxItemsLimit);
              }
              progress.rowCount = rows.length;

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
                    emitProgress();
                    await workerTab.engine.navigate(dUrl, 14_000).catch(() => {});
                    const dRes = await workerTab.engine.extractDetailArticle(
                      detailRule?.extract,
                      {
                        wantSummary: Boolean(
                          detailRule?.wantSummary || detailRule?.extract?.summarySelector
                        ),
                        wantComments: Boolean(detailRule?.extract?.comments?.enabled),
                        preActions: detailRule?.preActions,
                      }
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
        // PATH B: True Multi-Agent Parallel AI Exploration on Isolated Tab
        // ---------------------------------------------------------------------
        mode = 'ai';
        progress.tabLabel = `AI Agent 标签页 #${index + 1}`;
        progress.stage = '启动独立标签页并打开目标网页...';
        emitProgress();

        if (!settings.apiBaseUrl || !settings.apiKey) {
          throw new Error('未配置大模型 API Key，无法以 AI 模式采集（可先改用已沉淀的 0-Token 插件）');
        }

        workerTab = createIsolatedWorkerTab();
        await workerTab.engine.navigate(targetUrl, 16_000);
        await workerTab.engine.smoothScroll(1, true).catch(() => {});

        progress.stage = 'AI 独立分析页面结构...';
        emitProgress();

        const snapshot = await workerTab.engine.inspectPage();
        const screenshotBase64 = settings.useVision
          ? await workerTab.engine.captureScreenshotBase64()
          : undefined;

        const plan = await analyzeAndPlanExtraction({
          settings,
          snapshot,
          screenshotBase64,
          userPrompt:
            (target.prompt || '').trim() ||
            `采集当前页面的核心列表或正文内容，最多 ${maxItemsLimit} 条`,
          maxPages: 1,
          fetchDetail: wantDetail,
        });

        tokenUsage = plan.usage;
        progress.tokenUsed = tokenUsage.totalTokens;
        title = target.label || plan.siteTitle || snapshot.title || targetUrl;
        pageType = plan.pageType;

        const extractRule: PluginExtractRule = {
          ...plan.extract,
          maxItems: maxItemsLimit,
        };

        if (plan.pageType === 'article') {
          progress.stage = '提取单篇正文内容...';
          emitProgress();
          const artRes = await workerTab.engine.extractDetailArticle(extractRule, {
            wantSummary: true,
          });
          article = { ...artRes, url: targetUrl };
          rows = [
            {
              title: artRes.title || title,
              publishedAt: artRes.publishedAt || '',
              summary: artRes.summary || '',
              content: artRes.markdown || '',
              url: targetUrl,
            },
          ];
          columns = [
            { key: 'title', label: '标题' },
            { key: 'publishedAt', label: '发布时间' },
            { key: 'summary', label: '摘要' },
            { key: 'content', label: '正文内容' },
            { key: 'url', label: '原文链接' },
          ];
          progress.rowCount = 1;
          progress.detailCount = artRes.markdown ? 1 : 0;
        } else {
          progress.stage = '执行 AI 规划的声明式提取规则...';
          emitProgress();
          const listRes = await workerTab.engine.executePluginExtract(extractRule);
          columns = listRes.columns;
          rows = listRes.rows;

          if (rows.length === 0 && plan.fallbackRows && plan.fallbackRows.length > 0) {
            rows = plan.fallbackRows;
            if (columns.length === 0 && rows[0]) {
              columns = Object.keys(rows[0]).map((k) => ({ key: k, label: k }));
            }
          }

          if (extractRule.rowFilters?.length) {
            rows = applyRowFilters(rows, extractRule.rowFilters);
          }
          if (maxItemsLimit > 0 && rows.length > maxItemsLimit) {
            rows = rows.slice(0, maxItemsLimit);
          }

          progress.rowCount = rows.length;

          // Optional detail enrichment inside the same isolated worker tab
          if (wantDetail && rows.length > 0 && !checkAborted()) {
            const linkKey = detectLinkFieldKey(columns, rows, undefined, targetUrl);
            if (linkKey) {
              const detailTotal = Math.min(rows.length, maxItemsLimit, 10);
              let doneDetails = 0;
              for (let i = 0; i < detailTotal; i += 1) {
                if (checkAborted()) break;
                const row = rows[i];
                const dUrl = normalizeTargetUrl(row[linkKey] || '');
                if (!dUrl) continue;
                progress.stage = `独立标签页抓取正文 ${i + 1}/${detailTotal}`;
                emitProgress();
                await workerTab.engine.navigate(dUrl, 14_000).catch(() => {});
                const dRes = await workerTab.engine.extractDetailArticle(undefined, {
                  wantSummary: true,
                });
                mergeDetailIntoRow(
                  columns,
                  row,
                  {
                    publishedAt: dRes.publishedAt,
                    author: dRes.author,
                    summary: dRes.summary,
                    markdown: dRes.markdown,
                  },
                  true,
                  false
                );
                if (dRes.markdown) doneDetails += 1;
              }
              progress.detailCount = doneDetails;
            }
          }
        }

        // Synthesize reusable 0-Token draftPlugin for this site
        const nowIso = new Date().toISOString();
        draftPlugin = {
          kind: 'webharvester-plugin',
          schemaVersion: '1.0',
          id: `plugin_${Date.now()}_${index}`,
          name: `${title} 采集插件`,
          version: '1.0.0',
          author: settings.authorName || '我的插件',
          description: plan.summary || target.prompt || `定时并行采集自 ${targetUrl}`,
          createdAt: nowIso,
          updatedAt: nowIso,
          tags: ['定时并行'],
          urlPatterns: [deriveUrlPattern(targetUrl)],
          defaultUrl: targetUrl,
          extract: extractRule,
          pagination: plan.pagination || {
            type: 'none',
            maxPages: 1,
            delayMsMin: 1200,
            delayMsMax: 2500,
          },
          policy: {
            zeroTokenMode: true,
            allowAiSelfHeal: true,
          },
          ...(wantDetail
            ? {
                detail: {
                  enabled: true,
                  linkFieldKey: detectLinkFieldKey(columns, rows, undefined, targetUrl) || 'url',
                  maxItems: maxItemsLimit,
                  delayMsMin: 600,
                  delayMsMax: 1200,
                  wantSummary: true,
                  extract: {},
                },
              }
            : {}),
        };
      }

      // Persist individual target result into History (visible in Multi-Task Result Workbench!)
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
      progress.stage = `完成 · ${rows.length} 条${progress.detailCount > 0 ? `（含 ${progress.detailCount} 篇正文）` : ''}`;
      emitProgress();
    } catch (err) {
      progress.status = 'failed';
      progress.error = err instanceof Error ? err.message : String(err);
      progress.stage = `失败：${progress.error.slice(0, 48)}`;
      progress.elapsedMs = Date.now() - workerStart;
      emitProgress();
    } finally {
      destroyIsolatedWorkerTab(workerTab);
      if (chromeTabId !== null && options.chromeBridge?.isConnected()) {
        await options.chromeBridge
          .call('close_tab', { tabId: chromeTabId }, 4000)
          .catch(() => {});
      }
    }
  };

  // True bounded parallel worker pool: launch `concurrency` tabs simultaneously!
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

import { app, BrowserWindow, Notification } from 'electron';
import crypto from 'node:crypto';
import type {
  ArticleResult,
  ColumnDef,
  EnrichDetailRequest,
  HarvestHistoryItem,
  HarvestRunState,
  HarvestStepLog,
  PluginDetailRule,
  PluginExecutionProfile,
  PluginExecutionTier,
  PluginExtractRule,
  PluginPaginationRule,
  PluginPreAction,
  RegionDomContext,
  StartHarvestRequest,
  TokenUsage,
  WebHarvesterPlugin,
} from '@shared/types';
import { IPC_CHANNELS } from '@shared/ipc';
import {
  deriveUrlPattern,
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
  BrowserEngine,
  normalizeTargetUrl,
  type AiVeilMode,
  type AiVeilStage,
} from './browserEngine';
import { applyRowFilters } from './rowFilter';
import {
  benchmarkPluginTier,
  extractDetailFromHtml,
  extractListFromHtml,
  fetchHtmlWithSession,
} from './fastHttpEngine';
import {
  analyzeAndPlanExtraction,
  analyzeDetailPageRule,
  healPluginWithAi,
  type PageInspectionSnapshot,
} from './aiClient';
import { localStore } from './store';

const ANTI_BOT_TEXT_RE =
  /访问暂时受限|访问受限|暂时无法访问|异常访问|我不是机器人|人机验证|安全验证|请完成验证|access\s+denied|temporarily\s+restricted|temporarily\s+unavailable|datadome|cloudflare|please\s+enable\s+js|just\s+a\s+moment|attention\s+required|verify\s+you\s+are\s+human|are\s+you\s+a\s+robot|403\s+forbidden/i;

function detectAntiBotObstacle(snapshot: PageInspectionSnapshot): {
  blocked: boolean;
  reason: string;
} {
  const sig = snapshot.obstacleSignals;
  const combinedText = `${snapshot.title || ''} ${(snapshot.bodyTextSample || '').slice(0, 650)}`;
  const kwText = Array.isArray(sig?.suspiciousKeywords) ? sig.suspiciousKeywords.join(' ') : '';

  if (sig?.hasCaptchaSignal || ANTI_BOT_TEXT_RE.test(kwText) || ANTI_BOT_TEXT_RE.test(combinedText)) {
    return {
      blocked: true,
      reason:
        '检测到目标网站出现人机验证或安全检查，请在左侧内置浏览器中完成验证后点击「我已完成，继续」。',
    };
  }
  if ((sig?.visibleTextLength ?? 0) < 120 && (snapshot.candidateLists?.length ?? 0) === 0) {
    return {
      blocked: true,
      reason:
        '目标网页主体尚未加载完成或需要人工验证，请在左侧内置浏览器检查并完成后点击「我已完成，继续」。',
    };
  }
  return { blocked: false, reason: '' };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function randomBetween(min: number, max: number): number {
  const lo = Math.max(300, Math.min(min, max));
  const hi = Math.max(lo, max);
  return Math.floor(lo + Math.random() * (hi - lo + 1));
}

function createEmptyUsage(): TokenUsage {
  return {
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    aiCalls: 0,
  };
}

function addUsage(target: TokenUsage, delta: TokenUsage): TokenUsage {
  return {
    promptTokens: target.promptTokens + (delta.promptTokens || 0),
    completionTokens: target.completionTokens + (delta.completionTokens || 0),
    totalTokens: target.totalTokens + (delta.totalTokens || 0),
    aiCalls: target.aiCalls + (delta.aiCalls || 0),
  };
}

function bumpPatchVersion(version: string): string {
  const parts = (version || '1.0.0').trim().split('.');
  const major = Number.parseInt(parts[0] || '1', 10);
  const minor = Number.parseInt(parts[1] || '0', 10);
  const patch = Number.parseInt(parts[2] || '0', 10);
  if (Number.isNaN(major) || Number.isNaN(minor) || Number.isNaN(patch)) {
    return '1.0.1';
  }
  return `${major}.${minor}.${patch + 1}`;
}

function makeStep(
  level: HarvestStepLog['level'],
  title: string,
  detail?: string
): HarvestStepLog {
  return {
    id: crypto.randomUUID(),
    timestamp: new Date().toISOString(),
    level,
    title,
    detail,
  };
}

function cloneState(state: HarvestRunState): HarvestRunState {
  return JSON.parse(JSON.stringify(state)) as HarvestRunState;
}

function resolveDetailUrl(rawVal: string | undefined, baseUrl: string): string | null {
  const trimmed = (rawVal || '').trim();
  if (!trimmed || trimmed.startsWith('#') || /^javascript:/i.test(trimmed)) return null;
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (!baseUrl) return null;
  try {
    const resolved = new URL(trimmed, baseUrl).href;
    return /^https?:\/\//i.test(resolved) ? resolved : null;
  } catch {
    return null;
  }
}

function isLikelyImageUrl(url: string): boolean {
  return /\.(?:jpg|jpeg|png|gif|webp|svg|ico|bmp)(?:[?#].*)?$/i.test(url);
}

export function detectLinkFieldKey(
  columns: ColumnDef[],
  rows: Record<string, string>[],
  preferredKey?: string,
  baseUrl = ''
): string | null {
  const sampleRows = rows.slice(0, 20);
  const hasResolvableUrl = (key: string): boolean =>
    sampleRows.some((r) => Boolean(resolveDetailUrl(r?.[key], baseUrl)));

  if (preferredKey && hasResolvableUrl(preferredKey)) {
    return preferredKey;
  }

  // 1. Named link columns with non-image URLs
  const namedCandidates = columns.filter((c) =>
    /^(url|link|href|detail_?url|article_?url)$/i.test(c.key) ||
    /(url|link|href|链接|网址|原文)/i.test(`${c.key} ${c.label}`)
  );
  for (const col of namedCandidates) {
    const urls = sampleRows
      .map((r) => resolveDetailUrl(r?.[col.key], baseUrl))
      .filter((u): u is string => Boolean(u));
    if (urls.some((u) => !isLikelyImageUrl(u))) {
      return col.key;
    }
  }

  // 2. Any column whose values start with http(s):// (preferring non-image links)
  const candidateKeys =
    columns.length > 0
      ? columns.map((c) => c.key)
      : Array.from(new Set(sampleRows.flatMap((r) => Object.keys(r || {}))));

  let fallbackImageKey: string | null = null;
  for (const key of candidateKeys) {
    const urls = sampleRows
      .map((r) => (r?.[key] || '').trim())
      .filter((v) => /^https?:\/\//i.test(v));
    if (urls.length === 0) continue;
    if (urls.some((u) => !isLikelyImageUrl(u))) {
      return key;
    }
    if (!fallbackImageKey) fallbackImageKey = key;
  }

  return fallbackImageKey;
}

export class HarvestOrchestrator {
  private win: BrowserWindow | null = null;
  private state: HarvestRunState | null = null;
  private activeRunId: string | null = null;
  private stopRequestedForRun: string | null = null;
  private pauseResolve: (() => void) | null = null;
  private pausePromise: Promise<void> | null = null;
  private attentionReminderTimer: ReturnType<typeof setInterval> | null = null;
  private dockBounceId: number | null = null;
  private readonly stateListeners = new Set<(state: HarvestRunState) => void>();
  private readonly resolvedListUrlByRun = new Map<string, string>();
  private readonly detailBenchHintByRun = new Map<
    string,
    { sampleDetailUrl?: string; browserDetailPlainLen?: number }
  >();

  constructor(private browserEngine: BrowserEngine) {}

  setBrowserEngine(engine: BrowserEngine): void {
    this.browserEngine = engine;
  }

  attachWindow(win: BrowserWindow): void {
    this.win = win;
  }

  subscribeState(listener: (state: HarvestRunState) => void): () => void {
    this.stateListeners.add(listener);
    return () => {
      this.stateListeners.delete(listener);
    };
  }

  waitUntilRunSettled(runId: string): Promise<HarvestRunState | null> {
    const cur = this.state;
    if (
      cur &&
      cur.runId === runId &&
      (cur.status === 'completed' || cur.status === 'failed' || cur.status === 'stopped')
    ) {
      return Promise.resolve(cloneState(cur));
    }
    return new Promise((resolve) => {
      const unsub = this.subscribeState((next) => {
        if (next.runId !== runId) {
          unsub();
          resolve(null);
          return;
        }
        if (
          next.status === 'completed' ||
          next.status === 'failed' ||
          next.status === 'stopped'
        ) {
          unsub();
          resolve(next);
        }
      });
    });
  }

  getState(): HarvestRunState | null {
    return this.state ? cloneState(this.state) : null;
  }

  private emitState(): void {
    if (!this.state) return;
    const snapshot = cloneState(this.state);
    if (this.win && !this.win.isDestroyed()) {
      this.win.webContents.send(IPC_CHANNELS.HARVEST_UPDATE_EVENT, snapshot);
    }
    for (const listener of this.stateListeners) {
      try {
        listener(cloneState(snapshot));
      } catch {
        // Isolate subscriber errors
      }
    }
  }

  private clearHumanAttention(): void {
    if (this.attentionReminderTimer) {
      clearInterval(this.attentionReminderTimer);
      this.attentionReminderTimer = null;
    }
    try {
      if (this.dockBounceId !== null && app.dock?.cancelBounce) {
        app.dock.cancelBounce(this.dockBounceId);
      }
      this.dockBounceId = null;
      if (this.win && !this.win.isDestroyed() && typeof this.win.flashFrame === 'function') {
        this.win.flashFrame(false);
      }
    } catch {
      // Ignore cleanup errors
    }
  }

  private showHumanTakeoverNotification(reason: string): void {
    this.clearHumanAttention();
    const fireOsAttention = (withBanner: boolean) => {
      try {
        // Cross-platform urgent attention:
        // - macOS: continuous Dock bounce ('critical') + Glass alert sound until user switches back to the app
        // - Windows: continuous Taskbar icon flash (flashFrame / FlashWindowEx) until user focuses window
        if (app.dock?.bounce) {
          this.dockBounceId = app.dock.bounce('critical');
        }
        if (this.win && !this.win.isDestroyed() && typeof this.win.flashFrame === 'function') {
          this.win.flashFrame(true);
        }
        if (withBanner && Notification.isSupported()) {
          const notif = new Notification({
            title: 'cuc robot AI版 · 需要你扫码或验证',
            body: reason,
            silent: false,
          });
          notif.on('click', () => {
            if (this.win && !this.win.isDestroyed()) {
              if (this.win.isMinimized()) this.win.restore();
              this.win.show();
              this.win.focus();
            }
          });
          notif.show();
        }
      } catch {
        // Ignore notification errors in non-GUI/restricted environments
      }
    };

    fireOsAttention(true);

    // Gentle follow-up reminder every 30s (up to 2 times) while still paused waiting for human verification
    let remindersSent = 0;
    this.attentionReminderTimer = setInterval(() => {
      if (this.state?.status !== 'paused_human' || remindersSent >= 2) {
        if (this.attentionReminderTimer) {
          clearInterval(this.attentionReminderTimer);
          this.attentionReminderTimer = null;
        }
        return;
      }
      remindersSent += 1;
      fireOsAttention(true);
    }, 30_000);
    this.attentionReminderTimer.unref?.();
  }

  private pushStep(
    runId: string,
    level: HarvestStepLog['level'],
    title: string,
    detail?: string
  ): void {
    if (!this.state || this.state.runId !== runId) return;
    this.state.steps.push(makeStep(level, title, detail));
    this.emitState();
  }

  private isRunCancelled(runId: string): boolean {
    return this.activeRunId !== runId || this.stopRequestedForRun === runId;
  }

  private releasePauseGate(): void {
    this.clearHumanAttention();
    if (this.pauseResolve) {
      const resolve = this.pauseResolve;
      this.pauseResolve = null;
      this.pausePromise = null;
      resolve();
    }
  }

  private setVeil(
    stage: AiVeilStage,
    label?: string,
    progress?: string,
    modeOverride?: AiVeilMode
  ): void {
    const fn = this.browserEngine.setAiVeilState;
    if (typeof fn === 'function') {
      const resolvedMode: AiVeilMode =
        modeOverride ?? (this.state?.mode === 'plugin' ? 'plugin' : 'ai');
      void fn.call(this.browserEngine, stage, label, progress, resolvedMode).catch(() => {});
    }
  }

  private async enterHumanPause(runId: string, reason: string): Promise<boolean> {
    if (this.isRunCancelled(runId) || !this.state || this.state.runId !== runId) {
      return false;
    }
    this.state.status = 'paused_human';
    this.state.humanReason = reason;
    this.pushStep(runId, 'warning', '等待人工接管操作', reason);
    this.showHumanTakeoverNotification(reason);
    this.setVeil('human', '等待人工验证', '已暂停');

    if (!this.pausePromise) {
      this.pausePromise = new Promise<void>((resolve) => {
        this.pauseResolve = resolve;
      });
    }
    await this.pausePromise;

    if (this.isRunCancelled(runId)) {
      return false;
    }
    return true;
  }

  private async waitIfPaused(runId: string): Promise<boolean> {
    if (this.isRunCancelled(runId)) return false;
    if (this.pausePromise) {
      await this.pausePromise;
    }
    return !this.isRunCancelled(runId);
  }

  async pauseForHuman(reason?: string): Promise<void> {
    if (!this.state || this.state.status !== 'running') return;
    this.state.status = 'paused_human';
    this.state.humanReason =
      reason?.trim() || '你已手动暂停采集，可在左侧浏览器完成操作后点击「我已完成，继续」。';
    if (!this.pausePromise) {
      this.pausePromise = new Promise<void>((resolve) => {
        this.pauseResolve = resolve;
      });
    }
    this.pushStep(this.state.runId, 'warning', '已切换至人工接管模式', this.state.humanReason);
    this.showHumanTakeoverNotification(this.state.humanReason);
    this.setVeil('human', '等待人工验证', '已暂停');
  }

  async resumeFromHuman(): Promise<void> {
    if (!this.state || this.state.status !== 'paused_human') return;
    this.state.status = 'running';
    this.state.humanReason = undefined;
    this.pushStep(this.state.runId, 'info', '人工操作完成，正在继续采集...');
    this.setVeil('observe', '人工验证完成，继续采集');
    this.releasePauseGate();
  }

  async stopHarvest(): Promise<void> {
    if (!this.state) {
      this.setVeil('idle');
      return;
    }
    const runId = this.state.runId;
    this.stopRequestedForRun = runId;
    this.releasePauseGate();
    this.setVeil('idle');

    if (this.state.status === 'running' || this.state.status === 'paused_human') {
      this.state.status = 'stopped';
      this.state.humanReason = undefined;
      this.state.finishedAt = new Date().toISOString();
      this.pushStep(runId, 'warning', '已手动停止采集任务');
      if (this.state.rows.length > 0 || this.state.article?.markdown) {
        this.saveStateToHistory(this.state);
      }
    }
  }

  async startHarvest(req: StartHarvestRequest): Promise<HarvestRunState> {
    // Cancel any previous in-flight run cleanly
    if (this.activeRunId) {
      this.stopRequestedForRun = this.activeRunId;
      this.releasePauseGate();
    }

    const settings = localStore.getSettings();
    const runId = crypto.randomUUID();
    this.activeRunId = runId;
    this.stopRequestedForRun = null;

    const isPluginMode = Boolean(req.pluginId);
    const plugin = isPluginMode
      ? localStore.getPlugins().find((p) => p.id === req.pluginId)
      : undefined;

    if (isPluginMode && !plugin) {
      const failedState: HarvestRunState = {
        runId,
        url: normalizeTargetUrl(req.url),
        prompt: req.prompt || '',
        mode: 'plugin',
        pluginId: req.pluginId,
        status: 'failed',
        currentPage: 0,
        maxPages: req.maxPages ?? settings.defaultMaxPages ?? 3,
        steps: [makeStep('error', '未找到指定的本地插件', `插件 ID: ${req.pluginId}`)],
        columns: [],
        rows: [],
        tokenUsage: createEmptyUsage(),
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        error: '未找到指定的本地插件，请检查插件是否已被删除。',
      };
      this.state = failedState;
      this.emitState();
      return cloneState(failedState);
    }

    const rawReqUrl =
      req.url && !/^about:/i.test(req.url.trim()) ? req.url.trim() : '';
    const targetUrl =
      isPluginMode && plugin
        ? resolvePluginTargetUrl(plugin, rawReqUrl)
        : normalizeTargetUrl(rawReqUrl);
    const maxPages = Math.max(
      1,
      Math.min(
        30,
        req.maxPages ??
          (plugin ? plugin.pagination.maxPages : settings.defaultMaxPages) ??
          3
      )
    );

    const promptText = req.prompt?.trim() || '';
    const shouldFetchDetail = isPluginMode
      ? req.fetchDetail === true || (req.fetchDetail !== false && Boolean(plugin?.detail?.enabled))
      : req.fetchDetail === true ||
        (req.fetchDetail !== false && /正文|全文|详情页|文章内容/.test(promptText));
    const detailMaxItems = Math.max(
      1,
      Math.min(50, req.detailMaxItems ?? plugin?.detail?.maxItems ?? 5)
    );

    const initialState: HarvestRunState = {
      runId,
      url: targetUrl,
      prompt: promptText,
      mode: isPluginMode ? 'plugin' : 'ai',
      pluginId: plugin?.id,
      pluginName: plugin?.name,
      status: 'running',
      currentPage: 0,
      maxPages,
      steps: [
        makeStep(
          'info',
          isPluginMode
            ? `启动零 Token 插件采集：${plugin!.name}${shouldFetchDetail ? `（含详情正文 · 最多 ${detailMaxItems} 篇）` : ''}`
            : `启动 AI 智能探索采集${shouldFetchDetail ? `（含详情正文 · 最多 ${detailMaxItems} 篇）` : ''}`,
          targetUrl
        ),
      ],
      columns: [],
      rows: [],
      tokenUsage: createEmptyUsage(),
      startedAt: new Date().toISOString(),
    };

    this.state = initialState;
    this.emitState();
    this.setVeil('observe', isPluginMode ? '启动插件采集' : '正在观察页面', '结构解析');

    if (isPluginMode && plugin) {
      void this.runPluginWorkflow(
        runId,
        plugin,
        targetUrl,
        maxPages,
        req.allowAiSelfHeal,
        shouldFetchDetail,
        detailMaxItems
      ).catch((err) => this.failRun(runId, err));
    } else {
      void this.runAiWorkflow(
        runId,
        targetUrl,
        promptText,
        maxPages,
        shouldFetchDetail,
        detailMaxItems,
        req.regionHint,
        req.referenceImageBase64
      ).catch((err) => this.failRun(runId, err));
    }

    return cloneState(initialState);
  }

  /**
   * Opens target page (if provided), pauses immediately for user login/verification with desktop Notification,
   * and seamlessly continues AI extraction on the live logged-in page once user clicks resume.
   */
  async startHumanAssistedHarvest(params: {
    url?: string;
    prompt: string;
    humanReason: string;
    maxPages?: number;
    fetchDetail?: boolean;
    detailMaxItems?: number;
    regionHint?: RegionDomContext;
    referenceImageBase64?: string;
  }): Promise<HarvestRunState> {
    if (this.activeRunId) {
      this.stopRequestedForRun = this.activeRunId;
      this.releasePauseGate();
    }

    const settings = localStore.getSettings();
    const runId = crypto.randomUUID();
    this.activeRunId = runId;
    this.stopRequestedForRun = null;

    const targetUrl = normalizeTargetUrl(params.url || this.browserEngine.getCurrentUrl() || '');
    const maxPages = Math.max(1, Math.min(30, params.maxPages ?? 1));
    const detailMaxItems = Math.max(1, Math.min(50, params.detailMaxItems ?? 5));
    const fetchDetail =
      params.fetchDetail === true ||
      (params.fetchDetail !== false && /正文|全文|详情页|文章内容/.test(params.prompt || ''));

    const initialState: HarvestRunState = {
      runId,
      url: targetUrl,
      prompt: params.prompt,
      mode: 'ai',
      status: 'running',
      currentPage: 0,
      maxPages,
      steps: [
        makeStep('info', '正在打开目标页面并等待人工协助...', targetUrl || '当前页面'),
      ],
      columns: [],
      rows: [],
      tokenUsage: createEmptyUsage(),
      startedAt: new Date().toISOString(),
    };

    this.state = initialState;
    this.emitState();

    void (async () => {
      if (targetUrl && targetUrl !== this.browserEngine.getCurrentUrl()) {
        await this.browserEngine.navigate(targetUrl);
        if (this.isRunCancelled(runId)) return;
      }

      const resumed = await this.enterHumanPause(runId, params.humanReason);
      if (!resumed) return;

      const liveUrl = this.browserEngine.getCurrentUrl() || targetUrl;
      if (this.state && this.state.runId === runId && liveUrl) {
        this.state.url = liveUrl;
      }

      await this.runAiWorkflow(
        runId,
        liveUrl,
        params.prompt || '请提取当前页面核心内容',
        maxPages,
        fetchDetail,
        detailMaxItems,
        params.regionHint,
        params.referenceImageBase64,
        { skipInitialNavigate: true }
      );
    })().catch((err) => this.failRun(runId, err));

    return cloneState(initialState);
  }

  /**
   * Apply AI-refined columns/rows directly to the active harvest state and sync to history.
   */
  applyRefinedRows(
    columns: ColumnDef[],
    rows: Record<string, string>[],
    note?: string,
    usageDelta?: TokenUsage
  ): HarvestRunState | null {
    if (!this.state) return null;
    if (!this.state.originalSnapshot) {
      this.state.originalSnapshot = {
        columns: this.state.columns.map((c) => ({ ...c })),
        rows: this.state.rows.map((r) => ({ ...r })),
      };
    }
    this.state.columns = columns.map((c) => ({ ...c }));
    this.state.rows = rows.map((r) => ({ ...r }));
    this.state.refinedNote = note || '已完成数据清洗';
    if (usageDelta) {
      this.state.tokenUsage = addUsage(this.state.tokenUsage, usageDelta);
    }
    this.state.steps.push(
      makeStep('success', '已完成数据清洗', note || `当前共 ${rows.length} 条记录`)
    );
    this.emitState();
    const updated = localStore.applyRefinedToHistory(
      this.state.runId,
      this.state.columns,
      this.state.rows,
      this.state.refinedNote
    );
    if (!updated) {
      this.saveStateToHistory(this.state);
    }
    return cloneState(this.state);
  }

  /**
   * Restore original pre-refinement columns/rows if the active harvest state matches runId.
   */
  restoreOriginalRows(runId: string): HarvestRunState | null {
    if (!this.state || this.state.runId !== runId || !this.state.originalSnapshot) {
      return null;
    }
    const { columns, rows } = this.state.originalSnapshot;
    this.state.columns = columns.map((c) => ({ ...c }));
    this.state.rows = rows.map((r) => ({ ...r }));
    delete this.state.refinedNote;
    delete this.state.originalSnapshot;
    this.emitState();
    return cloneState(this.state);
  }

  /**
   * Flow 2: On-demand detail content enrichment for an existing list result or history item.
   */
  async enrichDetailContent(req: EnrichDetailRequest): Promise<HarvestRunState> {
    if (this.activeRunId) {
      this.stopRequestedForRun = this.activeRunId;
      this.releasePauseGate();
    }

    const settings = localStore.getSettings();
    const prev = this.state;
    const runId = crypto.randomUUID();
    this.activeRunId = runId;
    this.stopRequestedForRun = null;

    const sourceRows = (req.rows && req.rows.length > 0 ? req.rows : prev?.rows || []).map((r) => ({
      ...r,
    }));
    const sourceCols = (
      req.columns && req.columns.length > 0 ? req.columns : prev?.columns || []
    ).map((c) => ({ ...c }));
    const sourceUrl = normalizeTargetUrl(
      req.url || req.draftPlugin?.defaultUrl || prev?.url || this.browserEngine.getCurrentUrl() || ''
    );
    const baseDraftPlugin = req.draftPlugin || prev?.draftPlugin;
    const existingDetailRule = baseDraftPlugin?.detail;
    const maxItems = Math.max(
      1,
      Math.min(50, req.maxItems ?? existingDetailRule?.maxItems ?? 5)
    );

    if (sourceRows.length === 0) {
      const failedState: HarvestRunState = {
        runId,
        url: sourceUrl,
        prompt: '补抓详情页正文',
        mode: 'plugin',
        status: 'failed',
        pageType: 'list',
        currentPage: prev?.currentPage || 1,
        maxPages: prev?.maxPages || 1,
        steps: [makeStep('error', '当前没有可补抓正文的列表数据')],
        columns: sourceCols,
        rows: [],
        draftPlugin: baseDraftPlugin,
        tokenUsage: createEmptyUsage(),
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        error: '当前结果为空，无法抓取详情正文。',
      };
      this.state = failedState;
      this.emitState();
      return cloneState(failedState);
    }

    const hasPresetSelector = Boolean(existingDetailRule?.extract?.contentSelector);
    const canUseAiForFirst = !hasPresetSelector && Boolean(settings.apiBaseUrl && settings.apiKey);

    const initialState: HarvestRunState = {
      runId,
      url: sourceUrl,
      prompt: req.title ? `补抓详情正文：${req.title}` : '补抓详情页正文',
      mode: canUseAiForFirst ? 'ai' : 'plugin',
      pluginId: baseDraftPlugin?.id || prev?.pluginId,
      pluginName: baseDraftPlugin?.name || prev?.pluginName,
      status: 'running',
      pageType: 'list',
      currentPage: prev?.currentPage || 1,
      maxPages: prev?.maxPages || 1,
      detailProgress: {
        current: 0,
        total: Math.min(maxItems, sourceRows.length),
      },
      steps: [
        makeStep(
          'info',
          `开始为已有列表补抓详情正文（计划最多 ${maxItems} 篇）`,
          hasPresetSelector
            ? '检测到插件已包含详情正文规则，将全程 0 Token 本地提取'
            : canUseAiForFirst
              ? '仅首篇使用 AI 识别正文容器，后续篇章全程 0 Token 本地复用'
              : '未配置 API Key，将使用本地智能正文引擎 0 Token 提取'
        ),
      ],
      columns: sourceCols,
      rows: sourceRows,
      draftPlugin: baseDraftPlugin,
      tokenUsage: createEmptyUsage(),
      startedAt: new Date().toISOString(),
    };

    this.state = initialState;
    this.emitState();
    this.setVeil(
      'detail',
      '抓取文章正文',
      `0 / ${Math.min(maxItems, sourceRows.length)}`,
      canUseAiForFirst ? 'ai' : 'plugin'
    );

    void this.runStandaloneDetailEnrichWorkflow(
      runId,
      sourceUrl,
      req.linkFieldKey,
      maxItems,
      canUseAiForFirst,
      baseDraftPlugin
    ).catch((err) => this.failRun(runId, err));

    return cloneState(initialState);
  }

  private async runStandaloneDetailEnrichWorkflow(
    runId: string,
    baseUrl: string,
    linkFieldKey: string | undefined,
    maxItems: number,
    allowAiForFirstItem: boolean,
    baseDraftPlugin?: WebHarvesterPlugin
  ): Promise<void> {
    const detailRule = await this.runDetailEnrichmentLoop({
      runId,
      baseUrl,
      linkFieldKey,
      maxItems,
      allowAiForFirstItem,
      existingDetailRule: baseDraftPlugin?.detail,
    });

    if (this.isRunCancelled(runId) || !this.state || this.state.runId !== runId) return;

    let updatedDraft = baseDraftPlugin;
    if (baseDraftPlugin && detailRule) {
      const candidate: WebHarvesterPlugin = {
        ...baseDraftPlugin,
        detail: detailRule,
        tags: Array.from(new Set([...(baseDraftPlugin.tags || []), '含详情正文'])),
        updatedAt: new Date().toISOString(),
      };
      const validated = validatePluginPackage(candidate);
      updatedDraft = validated.ok ? validated.plugin : candidate;
    }

    this.completeRun(runId, updatedDraft);
  }

  async healPluginAndRetry(pluginId: string, url: string): Promise<HarvestRunState> {
    if (this.activeRunId) {
      this.stopRequestedForRun = this.activeRunId;
      this.releasePauseGate();
    }

    const plugin = localStore.getPlugins().find((p) => p.id === pluginId);
    const runId = crypto.randomUUID();
    this.activeRunId = runId;
    this.stopRequestedForRun = null;

    if (!plugin) {
      const failedState: HarvestRunState = {
        runId,
        url: normalizeTargetUrl(url),
        prompt: '',
        mode: 'plugin',
        pluginId,
        status: 'failed',
        currentPage: 0,
        maxPages: 1,
        steps: [makeStep('error', '无法自愈：未找到对应插件')],
        columns: [],
        rows: [],
        tokenUsage: createEmptyUsage(),
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        error: '未找到待修复的插件',
      };
      this.state = failedState;
      this.emitState();
      return cloneState(failedState);
    }

    const rawPassedUrl = (url || '').trim();
    const targetUrl = resolvePluginTargetUrl(plugin, rawPassedUrl);
    const passedUrlNormalized =
      rawPassedUrl && !/^about:/i.test(rawPassedUrl) ? normalizeTargetUrl(rawPassedUrl) : '';
    const ignoredMismatchedUrl =
      Boolean(passedUrlNormalized && targetUrl) && !isSameSiteUrl(passedUrlNormalized, targetUrl);
    const maxPages = Math.max(1, Math.min(30, plugin.pagination.maxPages || 3));

    const initialState: HarvestRunState = {
      runId,
      url: targetUrl,
      prompt: `AI 自愈修复插件：${plugin.name}`,
      mode: 'plugin',
      pluginId: plugin.id,
      pluginName: plugin.name,
      status: 'running',
      currentPage: 0,
      maxPages,
      steps: [
        makeStep(
          'info',
          `正在启动 AI 插件自愈诊断（${plugin.name} v${plugin.version}）`,
          '将在插件所属目标页面验证新选择器可真实提取数据后，再升级保存插件并零 Token 运行'
        ),
        ...(ignoredMismatchedUrl
          ? [
              makeStep(
                'warning',
                '已忽略与插件域名不匹配的当前浏览页网址，自动锁定原目标站点',
                `目标站点：${targetUrl}`
              ),
            ]
          : []),
      ],
      columns: [],
      rows: [],
      tokenUsage: createEmptyUsage(),
      startedAt: new Date().toISOString(),
    };

    this.state = initialState;
    this.emitState();
    this.setVeil('observe', 'AI 自愈诊断', plugin.name.slice(0, 14), 'ai');

    void this.runHealAndRetryWorkflow(runId, plugin, targetUrl, maxPages).catch((err) =>
      this.failRun(runId, err)
    );

    return cloneState(initialState);
  }

  private countValidDryRunItems(
    extractRes: Awaited<ReturnType<BrowserEngine['executePluginExtract']>>,
    extractRule: PluginExtractRule
  ): { rawValidCount: number; filteredValidCount: number } {
    if (extractRule.pageType === 'article') {
      const hasArticle = (extractRes.article?.markdown || '').trim().length >= 40;
      return { rawValidCount: hasArticle ? 1 : 0, filteredValidCount: hasArticle ? 1 : 0 };
    }
    const nonEmptyRows = (extractRes.rows || []).filter((row) =>
      Object.values(row || {}).some((val) => String(val ?? '').trim().length > 0)
    );
    const filteredRows =
      extractRule.rowFilters && extractRule.rowFilters.length > 0
        ? applyRowFilters(nonEmptyRows, extractRule.rowFilters)
        : nonEmptyRows;
    return {
      rawValidCount: nonEmptyRows.length,
      filteredValidCount: filteredRows.length,
    };
  }

  private async runHealAndRetryWorkflow(
    runId: string,
    plugin: WebHarvesterPlugin,
    targetUrl: string,
    maxPages: number
  ): Promise<void> {
    const settings = localStore.getSettings();
    if (!targetUrl || !isValidHttpUrl(targetUrl)) {
      throw new Error('插件缺少有效的目标网址，无法执行自愈修复（已保留原插件未被修改）');
    }
    if (!settings.apiBaseUrl || !settings.apiKey) {
      throw new Error('尚未配置大模型 Base URL 或 API Key，请先在右上角「设置」中配置后再使用 AI 自愈修复。');
    }

    const normComparable = (u?: string) => (u || '').trim().split('#')[0].replace(/\/+$/, '').toLowerCase();
    const currentUrl = this.browserEngine.getCurrentUrl();
    const needNavigate =
      !currentUrl ||
      currentUrl === 'about:blank' ||
      !isSameSiteUrl(currentUrl, targetUrl) ||
      normComparable(currentUrl) !== normComparable(targetUrl);

    if (needNavigate) {
      this.pushStep(runId, 'info', '正在打开插件所属目标网页以分析最新结构...', targetUrl);
      await this.browserEngine.navigate(targetUrl);
      if (this.isRunCancelled(runId)) return;
      await sleep(600);
    }

    if (!(await this.waitIfPaused(runId))) return;

    if (plugin.preActions && plugin.preActions.length > 0) {
      this.pushStep(runId, 'info', `正在执行 ${plugin.preActions.length} 项前置动作并等待页面稳定...`);
      await this.browserEngine.runPreActions(plugin.preActions).catch(() => {});
      if (this.isRunCancelled(runId)) return;
    }

    await this.browserEngine.smoothScroll(1, true).catch(() => {});
    if (this.isRunCancelled(runId)) return;
    await sleep(400);

    if (!(await this.waitIfPaused(runId))) return;

    this.pushStep(runId, 'info', '正在采集目标页面最新 DOM 特征与视觉截图...');
    let snapshot = await this.browserEngine.inspectPage();
    if (this.isRunCancelled(runId)) return;

    // Check for login / anti-bot wall before asking AI to heal against an obstacle page
    const antiBot = detectAntiBotObstacle(snapshot);
    const sig = snapshot.obstacleSignals;
    if (
      antiBot.blocked ||
      sig.hasCaptchaSignal ||
      sig.hasPasswordInput ||
      sig.hasLoginModalText
    ) {
      const reason =
        antiBot.blocked || sig.hasCaptchaSignal
          ? '目标网页出现人机验证或安全检查，请在左侧内置浏览器中完成验证后点击「我已完成，继续」再执行插件自愈。'
          : '目标网页需要登录后才能查看内容，请在左侧内置浏览器中完成登录后点击「我已完成，继续」再执行插件自愈。';
      const resumed = await this.enterHumanPause(runId, reason);
      if (!resumed) return;
      if (plugin.preActions && plugin.preActions.length > 0) {
        await this.browserEngine.runPreActions(plugin.preActions).catch(() => {});
      }
      await this.browserEngine.smoothScroll(1, true).catch(() => {});
      await sleep(500);
      if (this.isRunCancelled(runId)) return;
      snapshot = await this.browserEngine.inspectPage();
      if (this.isRunCancelled(runId)) return;
    }

    const nextVersion = bumpPatchVersion(plugin.version);
    const cleanPatterns = sanitizeUrlPatterns(
      [...(plugin.urlPatterns || []), deriveUrlPattern(targetUrl)],
      targetUrl,
      true
    );

    let verifiedPlugin: WebHarvesterPlugin | null = null;
    let verifiedCount = 0;
    let verifiedNote = '';
    let previousFailureHint: string | undefined;

    for (let attempt = 0; attempt < 2; attempt++) {
      if (this.isRunCancelled(runId) || !this.state || this.state.runId !== runId) return;

      if (attempt > 0) {
        this.pushStep(
          runId,
          'warning',
          '首次修复试采未命中有效数据，正在重新渲染页面并尝试二次自愈诊断...'
        );
        await sleep(1200);
        if (this.isRunCancelled(runId)) return;
        await this.browserEngine.smoothScroll(1, true).catch(() => {});
        await sleep(500);
        if (this.isRunCancelled(runId)) return;
        snapshot = await this.browserEngine.inspectPage();
        if (this.isRunCancelled(runId)) return;
      }

      const screenshotBase64 = settings.useVision
        ? await this.browserEngine.captureScreenshotBase64()
        : undefined;

      this.pushStep(
        runId,
        'info',
        attempt === 0
          ? `正在调用 ${settings.model} 诊断并修复失效选择器...`
          : `正在调用 ${settings.model} 进行二次浏览器 DOM 修复...`
      );

      const healed = await healPluginWithAi({
        settings,
        plugin,
        snapshot,
        screenshotBase64,
        previousFailureHint,
      });
      if (this.isRunCancelled(runId) || !this.state || this.state.runId !== runId) return;

      this.state.tokenUsage = addUsage(this.state.tokenUsage, healed.usage);
      this.emitState();

      // Build candidate plugin with clean domain-locked URLs & reset stale execution profile
      const cleanedDetail: PluginDetailRule | undefined = plugin.detail
        ? {
            ...plugin.detail,
            extract: {
              ...(plugin.detail.extract || {}),
            },
          }
        : undefined;

      const candidateRaw: WebHarvesterPlugin = {
        ...plugin,
        version: nextVersion,
        defaultUrl: targetUrl,
        urlPatterns: cleanPatterns,
        extract: {
          ...healed.extract,
          pageType: healed.extract?.pageType || plugin.extract.pageType,
        },
        pagination: {
          ...plugin.pagination,
          ...healed.pagination,
          maxPages,
        },
        detail: cleanedDetail,
        execution: {
          tier: 'auto',
          ...(cleanedDetail?.enabled ? { detailTier: 'auto' } : {}),
          autoEscalateToBrowser: true,
        },
        policy: {
          zeroTokenMode: true,
          allowAiSelfHeal: plugin.policy?.allowAiSelfHeal ?? true,
        },
        updatedAt: new Date().toISOString(),
      };

      const validated = validatePluginPackage(candidateRaw);
      if (!validated.ok) {
        previousFailureHint = `上一次生成的规则结构无效（${validated.error}），请严格基于 candidateLists 输出合法的 itemSelector 与 fields。`;
        continue;
      }

      this.pushStep(runId, 'info', '正在当前目标页面试采验证修复后的选择器（验证通过前不会覆盖原插件）...');
      const dryRunRes = await this.browserEngine.executePluginExtract(validated.plugin.extract);
      if (this.isRunCancelled(runId) || !this.state || this.state.runId !== runId) return;

      const { rawValidCount, filteredValidCount } = this.countValidDryRunItems(
        dryRunRes,
        validated.plugin.extract
      );

      if (filteredValidCount >= 1) {
        verifiedPlugin = validated.plugin;
        verifiedCount = filteredValidCount;
        verifiedNote = healed.note;
        break;
      }

      // If raw extraction worked but stale rowFilters referenced a renamed/missing field key, verify once without broken key mismatch
      if (
        rawValidCount >= 1 &&
        validated.plugin.extract.rowFilters &&
        validated.plugin.extract.rowFilters.length > 0
      ) {
        const fieldKeys = new Set((validated.plugin.extract.fields || []).map((f) => f.key));
        const hasStaleFilterKey = validated.plugin.extract.rowFilters.some(
          (rf) => rf.field && rf.field !== '*' && !fieldKeys.has(rf.field)
        );
        if (hasStaleFilterKey) {
          const remappedFilters = validated.plugin.extract.rowFilters.map((rf) =>
            rf.field && rf.field !== '*' && !fieldKeys.has(rf.field)
              ? { ...rf, field: '*' }
              : rf
          );
          const remappedExtract: PluginExtractRule = {
            ...validated.plugin.extract,
            rowFilters: remappedFilters,
          };
          const remappedCount = this.countValidDryRunItems(dryRunRes, remappedExtract).filteredValidCount;
          if (remappedCount >= 1) {
            verifiedPlugin = {
              ...validated.plugin,
              extract: remappedExtract,
            };
            verifiedCount = remappedCount;
            verifiedNote = healed.note;
            break;
          }
        }
      }

      const attemptedSel =
        validated.plugin.extract.pageType === 'article'
          ? validated.plugin.extract.contentSelector || '(空)'
          : validated.plugin.extract.itemSelector || '(空)';
      previousFailureHint = `上一次尝试的选择器 "${attemptedSel}" 在页面 ${snapshot.url} 上试采仅提取到 ${filteredValidCount} 条有效数据（原始命中 ${rawValidCount} 条）。请更换为 candidateLists / articleCandidate 中真实存在且有非空文本的稳定选择器！`;
    }

    if (!verifiedPlugin) {
      throw new Error(
        'AI 自愈尝试修复后，在目标页面试采仍未提取到有效数据（0 条），已中止覆盖并完整保留原插件。请确认网页是否需要登录/验证，或通过对话重新探索生成插件。'
      );
    }

    // Audit healed plugin selectors against the live DOM (drops colliding/hidden preAction selectors)
    const auditedHeal = await this.browserEngine.auditPluginSelectors(verifiedPlugin);
    verifiedPlugin = auditedHeal.sanitizedPlugin;

    // ONLY persist & bump version AFTER dry-run verification confirms >= 1 valid non-empty item!
    localStore.savePlugin(verifiedPlugin);
    this.pushStep(
      runId,
      'success',
      `自愈验证通过（试采命中 ${verifiedCount} 条），已升级并保存为 v${verifiedPlugin.version}`,
      `${verifiedNote} · 接下来将以 0 Token 本地完整执行修复后的规则`
    );

    await this.executePluginExtractionLoop(runId, verifiedPlugin, targetUrl, maxPages, {
      skipInitialNavigate: true,
      skipPreActions: true,
      allowAiSelfHealHint: false,
      fetchDetail: Boolean(verifiedPlugin.detail?.enabled),
      detailMaxItems: verifiedPlugin.detail?.maxItems ?? 5,
    });

    // If the verified run completed with rows, calibrate fresh execution tier & update saved plugin cleanly
    if (
      !this.isRunCancelled(runId) &&
      this.state &&
      this.state.runId === runId &&
      this.state.status === 'completed' &&
      this.state.rows.length > 0 &&
      this.state.draftPlugin
    ) {
      const benchmarked = await this.attachExecutionBenchmark(
        runId,
        {
          ...verifiedPlugin,
          detail: this.state.draftPlugin.detail ?? verifiedPlugin.detail,
        },
        targetUrl
      );
      this.state.draftPlugin = benchmarked;
      localStore.savePlugin(benchmarked);
      this.emitState();
    }
  }

  /**
   * Path A: Pure Zero-Token Local Plugin Mode (0 AI calls, works without API key)
   */
  private async runPluginWorkflow(
    runId: string,
    plugin: WebHarvesterPlugin,
    targetUrl: string,
    maxPages: number,
    allowAiSelfHeal: boolean | undefined,
    fetchDetail: boolean,
    detailMaxItems: number
  ): Promise<void> {
    if (!targetUrl) {
      throw new Error('请输入有效的目标网址');
    }

    const settings = localStore.getSettings();
    if (settings.respectRobotsAdvisory) {
      const advisory = await this.browserEngine.checkRobotsAdvisory(targetUrl);
      if (advisory.disallowed && advisory.message) {
        this.pushStep(runId, 'warning', 'robots.txt 友好提示', advisory.message);
      }
    }

    if (!(await this.waitIfPaused(runId))) return;

    await this.executePluginExtractionLoop(runId, plugin, targetUrl, maxPages, {
      skipInitialNavigate: false,
      allowAiSelfHealHint: allowAiSelfHeal ?? plugin.policy?.allowAiSelfHeal ?? true,
      fetchDetail,
      detailMaxItems,
    });
  }

  private async tryRunPluginListFast(
    runId: string,
    plugin: WebHarvesterPlugin,
    l1StartUrl: string,
    maxPages: number
  ): Promise<
    | {
        ok: true;
        pageType: 'list' | 'article';
        columns: ColumnDef[];
        rows: Record<string, string>[];
        article?: ArticleResult;
        currentPage: number;
        finalUrl: string;
        elapsedMs: number;
      }
    | { ok: false; reason: string }
  > {
    const started = Date.now();
    const ua = this.browserEngine.getUserAgent();

    if (plugin.extract.pageType === 'article') {
      const fetchRes = await fetchHtmlWithSession(l1StartUrl, 12_000, ua);
      if (!fetchRes.ok) {
        return { ok: false, reason: fetchRes.blockedReason || 'L1 请求失败' };
      }
      const det = extractDetailFromHtml(
        fetchRes.html,
        fetchRes.finalUrl,
        {
          titleSelector: plugin.extract.titleSelector,
          authorSelector: plugin.extract.authorSelector,
          dateSelector: plugin.extract.dateSelector,
          summarySelector: plugin.extract.summarySelector,
          contentSelector: plugin.extract.contentSelector,
          removeSelectors: plugin.extract.removeSelectors,
        },
        Boolean(plugin.extract.summarySelector)
      );
      if (det.plainLength < 80) {
        return { ok: false, reason: `正文内容过短（L1 仅 ${det.plainLength} 字）` };
      }
      const article: ArticleResult = {
        title: det.title || plugin.name,
        url: fetchRes.finalUrl,
        author: det.author,
        publishedAt: det.publishedAt,
        summary: det.summary,
        markdown: det.content,
      };
      const columns: ColumnDef[] = [
        { key: 'title', label: '标题' },
        { key: 'author', label: '作者' },
        { key: 'publishedAt', label: '发布时间' },
        { key: 'url', label: '链接' },
        { key: 'summary', label: '摘要' },
      ];
      const rows = [
        {
          title: article.title,
          author: article.author || '',
          publishedAt: normalizeDateTime(article.publishedAt).formatted || article.publishedAt || '',
          url: article.url,
          summary: article.summary || '',
        },
      ];
      return {
        ok: true,
        pageType: 'article',
        columns,
        rows,
        article,
        currentPage: 1,
        finalUrl: fetchRes.finalUrl,
        elapsedMs: Date.now() - started,
      };
    }

    // List mode (with L1 multi-page href following!)
    const paginationRule: PluginPaginationRule = {
      ...plugin.pagination,
      maxPages,
    };

    if (paginationRule.type === 'scroll' && maxPages > 1) {
      return { ok: false, reason: '多页无限滚动需 L3 真实浏览器' };
    }

    let currentUrl = l1StartUrl;
    let finalUrl = l1StartUrl;
    let columns: ColumnDef[] = [];
    const seenKeys = new Set<string>();
    const allRows: Record<string, string>[] = [];
    let pagesDone = 0;

    for (let page = 1; page <= maxPages; page++) {
      if (this.isRunCancelled(runId)) {
        return { ok: false, reason: '已取消' };
      }
      if (page > 1) {
        await sleep(250);
        if (this.isRunCancelled(runId)) {
          return { ok: false, reason: '已取消' };
        }
      }

      const fetchRes = await fetchHtmlWithSession(currentUrl, 12_000, ua);
      if (!fetchRes.ok) {
        if (page === 1) {
          return { ok: false, reason: fetchRes.blockedReason || 'L1 请求受阻' };
        }
        break;
      }

      finalUrl = fetchRes.finalUrl;
      const pageRes = extractListFromHtml(
        fetchRes.html,
        fetchRes.finalUrl,
        plugin.extract,
        paginationRule
      );

      if (page === 1) {
        columns = pageRes.columns;
        if (pageRes.matchedCount === 0 || (pageRes.rawCount === 0 && pageRes.rows.length === 0)) {
          return {
            ok: false,
            reason: 'L1 未命中列表元素（可能依赖前端动态渲染）',
          };
        }
      }

      let added = 0;
      for (const row of pageRes.rows) {
        const key = JSON.stringify(row);
        if (!seenKeys.has(key)) {
          seenKeys.add(key);
          allRows.push(row);
          added++;
        }
      }
      pagesDone = page;

      if (plugin.extract.maxItems && plugin.extract.maxItems >= 1 && allRows.length > plugin.extract.maxItems) {
        allRows.length = plugin.extract.maxItems;
      }

      if (this.state && this.state.runId === runId) {
        this.state.currentPage = page;
        this.state.columns = columns;
        this.state.rows = [...allRows];
        this.emitState();
      }

      if (plugin.extract.maxItems && allRows.length >= plugin.extract.maxItems) {
        break;
      }

      if (page < maxPages) {
        if (paginationRule.type !== 'click' || !pageRes.nextPageUrl || added === 0) {
          break;
        }
        currentUrl = pageRes.nextPageUrl;
      }
    }

    if (allRows.length === 0) {
      return {
        ok: false,
        reason: 'L1 提取/筛选结果为空，尝试在真实浏览器校验',
      };
    }

    return {
      ok: true,
      pageType: 'list',
      columns,
      rows: allRows,
      currentPage: Math.max(1, pagesDone),
      finalUrl,
      elapsedMs: Date.now() - started,
    };
  }

  private async executePluginExtractionLoop(
    runId: string,
    plugin: WebHarvesterPlugin,
    targetUrl: string,
    maxPages: number,
    options: {
      skipInitialNavigate: boolean;
      skipPreActions?: boolean;
      allowAiSelfHealHint: boolean;
      fetchDetail: boolean;
      detailMaxItems: number;
    }
  ): Promise<void> {
    const execProfile = plugin.execution;
    const tierPref: PluginExecutionTier = execProfile?.tier ?? 'auto';
    const autoEscalate = execProfile?.autoEscalateToBrowser !== false;
    const hasOnlyPassivePreActions =
      !plugin.preActions?.length ||
      plugin.preActions.every((a) => a.type === 'wait_selector' || a.type === 'wait_ms');

    const tryListFast =
      !options.skipInitialNavigate &&
      (tierPref === 'http_fast' ||
        (tierPref === 'auto' &&
          (hasOnlyPassivePreActions || Boolean(execProfile?.resolvedListUrl))));

    const normUrl = (u?: string) => (u || '').trim().replace(/\/+$/, '').toLowerCase();
    const validResolvedUrl =
      isValidHttpUrl(execProfile?.resolvedListUrl) &&
      isSameSiteUrl(execProfile!.resolvedListUrl, targetUrl)
        ? execProfile!.resolvedListUrl!
        : undefined;
    const useResolvedUrl =
      Boolean(validResolvedUrl) &&
      (!targetUrl ||
        normUrl(targetUrl) === normUrl(plugin.defaultUrl) ||
        normUrl(targetUrl) === normUrl(validResolvedUrl));
    const l1StartUrl = useResolvedUrl ? validResolvedUrl! : targetUrl;

    let effectiveDetailRule: PluginDetailRule | undefined = plugin.detail;

    // --- Tier L1: Ultra-Fast HTTP + Cheerio path (with seamless auto-escalation to L3 Real Browser) ---
    if (tryListFast && this.state && this.state.runId === runId) {
      this.state.activeTier = 'http_fast';
      this.pushStep(
        runId,
        'info',
        '启动 L1 极速通道直采（共享浏览器登录态 · 0 Token）...',
        l1StartUrl
      );

      const fastRes = await this.tryRunPluginListFast(runId, plugin, l1StartUrl, maxPages);
      if (this.isRunCancelled(runId) || !this.state || this.state.runId !== runId) return;

      if (fastRes.ok) {
        normalizeRowDateColumns(
          fastRes.columns,
          fastRes.rows,
          detectLinkFieldKey(fastRes.columns, fastRes.rows, plugin.detail?.linkFieldKey, fastRes.finalUrl || l1StartUrl)
        );
        this.state.pageType = fastRes.pageType;
        this.state.columns = fastRes.columns;
        this.state.rows = fastRes.rows;
        this.state.currentPage = fastRes.currentPage;
        if (fastRes.article) {
          this.state.article = fastRes.article;
        }
        this.pushStep(
          runId,
          'success',
          `L1 极速提取完成：共 ${fastRes.rows.length} 条记录（耗时 ${fastRes.elapsedMs}ms · 0 Token）`,
          fastRes.currentPage > 1 ? `已完成 ${fastRes.currentPage} 页翻页` : fastRes.finalUrl
        );

        if (fastRes.pageType === 'list' && options.fetchDetail && fastRes.rows.length > 0) {
          const detailTier: PluginExecutionTier =
            execProfile?.detailTier ?? (tierPref === 'http_fast' ? 'http_fast' : 'auto');
          effectiveDetailRule =
            (await this.runDetailEnrichmentLoop({
              runId,
              baseUrl: fastRes.finalUrl || targetUrl,
              linkFieldKey: plugin.detail?.linkFieldKey,
              maxItems: options.detailMaxItems,
              allowAiForFirstItem: false,
              existingDetailRule: plugin.detail,
              detailTier,
              autoEscalate,
            })) || effectiveDetailRule;
          if (this.isRunCancelled(runId)) return;
        }

        const now = new Date().toISOString();
        const safeDefaultUrl = isValidHttpUrl(targetUrl) ? targetUrl : plugin.defaultUrl;
        const updatedDraft: WebHarvesterPlugin = {
          ...plugin,
          defaultUrl: safeDefaultUrl,
          urlPatterns: sanitizeUrlPatterns(plugin.urlPatterns, safeDefaultUrl, true),
          pagination: {
            ...plugin.pagination,
            maxPages,
          },
          detail: effectiveDetailRule,
          execution: execProfile,
          tags: effectiveDetailRule?.enabled
            ? Array.from(new Set([...(plugin.tags || []), '含详情正文']))
            : plugin.tags,
          policy: {
            zeroTokenMode: true,
            allowAiSelfHeal: plugin.policy?.allowAiSelfHeal ?? true,
          },
          updatedAt: now,
        };
        this.completeRun(runId, updatedDraft);
        return;
      }

      // Auto-escalate to L3 Real Browser on block / dynamic rendering / empty result
      if (!autoEscalate) {
        this.failRun(runId, new Error(`L1 极速通道执行失败：${fastRes.reason}`));
        return;
      }

      this.state.activeTier = 'browser_real';
      this.pushStep(
        runId,
        'warning',
        'L1 极速通道受限，自动升档至 L3 真实浏览器执行...',
        fastRes.reason
      );
    } else if (this.state && this.state.runId === runId) {
      this.state.activeTier = 'browser_real';
      this.emitState();
    }

    // --- Tier L3: Real Embedded Browser path ---
    if (!options.skipInitialNavigate) {
      this.pushStep(runId, 'info', '正在 L3 真实浏览器中打开目标网页（复用登录态）...', targetUrl);
      await this.browserEngine.navigate(targetUrl);
      if (this.isRunCancelled(runId)) return;
    }

    if (!(await this.waitIfPaused(runId))) return;

    if (!options.skipPreActions && plugin.preActions && plugin.preActions.length > 0) {
      this.pushStep(runId, 'info', `正在执行 ${plugin.preActions.length} 项页面前置动作...`);
      await this.browserEngine.runPreActions(plugin.preActions);
      if (this.isRunCancelled(runId)) return;
    } else if (!options.skipPreActions && plugin.extract.pageType === 'list' && plugin.extract.itemSelector) {
      // Gentle optional wait for SPA hydration when plugin defines no explicit preActions
      await this.browserEngine.runPreActions([
        { type: 'wait_selector', selector: plugin.extract.itemSelector, ms: 4000, optional: true },
      ]);
      if (this.isRunCancelled(runId)) return;
    }

    if (!(await this.waitIfPaused(runId))) return;

    // Extract page 1 locally (0 token)
    this.setVeil('list', '提取列表', '第 1 页');
    this.pushStep(runId, 'info', '正在本地解析第 1 页内容（消耗 0 Token）...');
    let firstRes = await this.browserEngine.executePluginExtract(plugin.extract);
    if (this.isRunCancelled(runId)) return;

    // If 0 results, inspect locally (0 token) to check for login / verification gate
    const firstEmpty =
      firstRes.pageType === 'article'
        ? !firstRes.article?.markdown
        : firstRes.rows.length === 0;

    if (firstEmpty) {
      const snapshot = await this.browserEngine.inspectPage();
      if (this.isRunCancelled(runId)) return;

      const sig = snapshot.obstacleSignals;
      const antiBot = detectAntiBotObstacle(snapshot);

      // Single-browser native policy: ALWAYS pause in-place inside the built-in native browser
      // so the user can complete captcha / human verification / login directly without external Chrome popups.
      const blockedByHumanGate =
        antiBot.blocked ||
        sig.hasCaptchaSignal ||
        sig.hasPasswordInput ||
        sig.hasLoginModalText ||
        Boolean(plugin.requiresLogin);

      if (blockedByHumanGate) {
        const reason =
          antiBot.blocked || sig.hasCaptchaSignal
            ? '检测到目标网站出现人机验证或安全检查，请在左侧内置浏览器中完成验证后点击「我已完成，继续」。'
            : '检测到当前页面需要登录账号才能查看内容，请在左侧内置浏览器中完成登录后点击「我已完成，继续」。';

        const resumed = await this.enterHumanPause(runId, reason);
        if (!resumed) return;

        if (plugin.preActions && plugin.preActions.length > 0) {
          await this.browserEngine.runPreActions(plugin.preActions).catch(() => {});
        }
        this.pushStep(runId, 'info', '重新执行本地插件解析第 1 页（消耗 0 Token）...');
        firstRes = await this.browserEngine.executePluginExtract(plugin.extract);
        if (this.isRunCancelled(runId)) return;
      }
    }

    const stillEmpty =
      firstRes.pageType === 'article'
        ? !firstRes.article?.markdown
        : firstRes.rows.length === 0;

    if (stillEmpty) {
      const hint = options.allowAiSelfHealHint
        ? '插件规则在当前页面未提取到数据（网站可能已改版）。可点击下方「一键 AI 自愈修复插件」自动更新选择器！'
        : '插件规则在当前页面未提取到数据，请检查网址是否匹配或尝试使用 AI 智能探索重新生成规则。';
      this.failRun(runId, new Error(hint));
      return;
    }

    if (!this.state || this.state.runId !== runId) return;

    this.state.pageType = firstRes.pageType;
    this.state.columns = firstRes.columns;
    this.state.currentPage = 1;

    if (firstRes.pageType === 'article' && firstRes.article) {
      this.state.article = firstRes.article;
      this.state.rows = firstRes.rows;
      this.pushStep(
        runId,
        'success',
        `正文提取完成：《${firstRes.article.title || '未命名文章'}》`,
        `共提取 ${firstRes.article.markdown.length} 字 Markdown 内容 · 0 Token`
      );
    } else {
      const seenKeys = new Set<string>();
      const collected: Record<string, string>[] = [];
      for (const row of firstRes.rows) {
        const key = JSON.stringify(row);
        if (!seenKeys.has(key)) {
          seenKeys.add(key);
          collected.push(row);
        }
      }
      this.state.rows = collected;
      this.setVeil('list', '提取列表', `${collected.length} 条`);
      this.pushStep(
        runId,
        'success',
        `第 1 页本地提取完成，获取 ${collected.length} 条记录`,
        '已在右侧网页中以蓝色虚线框高亮标注提取区域'
      );

      // Multi-page zero-token pagination
      const paginationRule: PluginPaginationRule = {
        ...plugin.pagination,
        maxPages,
      };
      if (paginationRule.type !== 'none' && maxPages > 1) {
        await this.runLocalPaginationLoop(
          runId,
          plugin.extract,
          paginationRule,
          collected,
          seenKeys
        );
        if (this.isRunCancelled(runId)) return;
      }

      // Apply declarative local rowFilters (0 Token)
      if (plugin.extract.rowFilters && plugin.extract.rowFilters.length > 0) {
        const beforeFilterCount = collected.length;
        const filtered = applyRowFilters(collected, plugin.extract.rowFilters);
        this.state.rows = filtered;
        this.pushStep(
          runId,
          'info',
          `本地规则筛选完成：保留 ${filtered.length}/${beforeFilterCount} 条目标记录（0 Token）`
        );
      }

      // Apply declarative list maxItems cap (e.g. "前 20 条")
      if (
        plugin.extract.maxItems &&
        plugin.extract.maxItems >= 1 &&
        this.state.rows.length > plugin.extract.maxItems
      ) {
        const prevLen = this.state.rows.length;
        this.state.rows = this.state.rows.slice(0, plugin.extract.maxItems);
        this.pushStep(
          runId,
          'info',
          `按规则截取前 ${plugin.extract.maxItems} 条记录（原 ${prevLen} 条 · 0 Token）`
        );
      }

      normalizeRowDateColumns(
        this.state.columns,
        this.state.rows,
        detectLinkFieldKey(this.state.columns, this.state.rows, plugin.detail?.linkFieldKey, targetUrl)
      );

      // Two-level detail enrichment (strictly 0-token in plugin mode, respects detailTier!)
      if (options.fetchDetail && this.state.rows.length > 0) {
        effectiveDetailRule =
          (await this.runDetailEnrichmentLoop({
            runId,
            baseUrl: this.browserEngine.getCurrentUrl() || targetUrl,
            linkFieldKey: plugin.detail?.linkFieldKey,
            maxItems: options.detailMaxItems,
            allowAiForFirstItem: false,
            existingDetailRule: plugin.detail,
            detailTier: execProfile?.detailTier ?? 'auto',
            autoEscalate,
          })) || effectiveDetailRule;
        if (this.isRunCancelled(runId)) return;
      }
    }

    // Build reusable shareable draft plugin
    const now = new Date().toISOString();
    const nextExecution: PluginExecutionProfile | undefined = execProfile;
    const safeDefaultUrl = isValidHttpUrl(targetUrl) ? targetUrl : plugin.defaultUrl;

    const updatedDraft: WebHarvesterPlugin = {
      ...plugin,
      defaultUrl: safeDefaultUrl,
      urlPatterns: sanitizeUrlPatterns(plugin.urlPatterns, safeDefaultUrl, true),
      pagination: {
        ...plugin.pagination,
        maxPages,
      },
      detail: effectiveDetailRule,
      ...(nextExecution ? { execution: nextExecution } : {}),
      tags: effectiveDetailRule?.enabled
        ? Array.from(new Set([...(plugin.tags || []), '含详情正文']))
        : plugin.tags,
      policy: {
        zeroTokenMode: true,
        allowAiSelfHeal: plugin.policy?.allowAiSelfHeal ?? true,
      },
      updatedAt: now,
    };

    this.completeRun(runId, updatedDraft);
  }

  /**
   * Path B: AI Agent Exploration Mode -> Page 1 Analysis + Local Highlight -> Page 2..N Zero-Token Pagination -> Optional Two-Level Detail Harvest
   */
  private async runAiWorkflow(
    runId: string,
    targetUrl: string,
    userPrompt: string,
    maxPages: number,
    fetchDetail: boolean,
    detailMaxItems: number,
    regionHint?: RegionDomContext,
    referenceImageBase64?: string,
    options?: { skipInitialNavigate?: boolean }
  ): Promise<void> {
    if (!targetUrl) {
      throw new Error('请输入有效的目标网址');
    }

    const settings = localStore.getSettings();
    if (!settings.apiBaseUrl || !settings.apiKey) {
      throw new Error(
        '尚未配置大模型 API Key，请先在右上角「设置」中配置后再使用 AI 探索模式（或直接使用零 Token 本地插件）。'
      );
    }

    if (settings.respectRobotsAdvisory) {
      const advisory = await this.browserEngine.checkRobotsAdvisory(targetUrl);
      if (advisory.disallowed && advisory.message) {
        this.pushStep(runId, 'warning', 'robots.txt 友好提示', advisory.message);
      }
    }

    if (!(await this.waitIfPaused(runId))) return;

    const currentUrl = this.browserEngine.getCurrentUrl();
    const sameLivePage =
      Boolean(currentUrl && currentUrl !== 'about:blank') &&
      currentUrl.replace(/\/+$/, '') === targetUrl.replace(/\/+$/, '');
    const skipNav =
      Boolean(options?.skipInitialNavigate) ||
      (sameLivePage && Boolean(regionHint || referenceImageBase64));

    if (!skipNav) {
      this.pushStep(runId, 'info', '正在真实浏览器中打开目标网页...', targetUrl);
      await this.browserEngine.navigate(targetUrl);
      if (this.isRunCancelled(runId)) return;

      this.pushStep(runId, 'info', '正在平滑预滚动页面以加载可见内容...');
      await this.browserEngine.smoothScroll(2, true);
      if (this.isRunCancelled(runId)) return;
    } else if (regionHint) {
      this.pushStep(
        runId,
        'info',
        '已锁定当前页面与用户框选区域，准备精准分析...',
        `选区 ${regionHint.rect.width}×${regionHint.rect.height}`
      );
    }

    // Analyze with AI (supports up to 3 human-takeover retry cycles)
    let plan: Awaited<ReturnType<typeof analyzeAndPlanExtraction>> | null = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (!(await this.waitIfPaused(runId))) return;

      this.pushStep(runId, 'info', '正在扫描页面 DOM 结构并截取实时画面...');
      const snapshot = await this.browserEngine.inspectPage();
      if (this.isRunCancelled(runId)) return;

      const screenshotBase64 = settings.useVision
        ? await this.browserEngine.captureScreenshotBase64()
        : undefined;

      this.pushStep(
        runId,
        'info',
        `正在调用 ${settings.model} 识别数据结构并生成零 Token 规则...`,
        regionHint || referenceImageBase64
          ? '已附带用户框选/参考截图与选区 DOM 精准定位'
          : screenshotBase64
            ? '已附带实时视觉截图进行多模态理解'
            : '基于精简 DOM 结构摘要分析'
      );

      plan = await analyzeAndPlanExtraction({
        settings,
        snapshot,
        screenshotBase64,
        userPrompt,
        maxPages,
        fetchDetail,
        regionHint,
        referenceImageBase64,
      });

      if (this.isRunCancelled(runId) || !this.state || this.state.runId !== runId) return;
      this.state.tokenUsage = addUsage(this.state.tokenUsage, plan.usage);
      this.emitState();

      if (plan.status === 'needs_human') {
        const reason =
          plan.humanReason ||
          '检测到网站需要登录或人机验证，请在左侧真实浏览器中手动完成后点击「我已完成，继续」。';
        const resumed = await this.enterHumanPause(runId, reason);
        if (!resumed) return;
        await this.browserEngine.smoothScroll(1, true);
        continue;
      }

      break;
    }

    if (!plan || plan.status === 'needs_human') {
      this.failRun(runId, new Error('页面仍处于登录或拦截状态，未能完成内容分析。'));
      return;
    }

    if (!this.state || this.state.runId !== runId) return;
    this.state.pageType = plan.pageType;
    this.pushStep(
      runId,
      'success',
      `AI 识别完成：${plan.pageType === 'article' ? '文章/详情页' : '结构化列表页'}`,
      plan.summary
    );

    // Execute generated declarative rule locally on page 1 (draws highlights)
    this.setVeil('list', '提取列表', '第 1 页');
    this.pushStep(runId, 'info', '正在用生成的声明式规则本地执行第 1 页并高亮元素...');
    const localFirst = await this.browserEngine.executePluginExtract(plan.extract);
    if (this.isRunCancelled(runId) || !this.state || this.state.runId !== runId) return;

    this.state.currentPage = 1;
    let localExtractorSucceeded = false;
    let effectiveDetailRule: PluginDetailRule | undefined = undefined;

    if (plan.pageType === 'article') {
      let article: ArticleResult | undefined = localFirst.article;
      let columns: ColumnDef[] = localFirst.columns;
      let rows: Record<string, string>[] = localFirst.rows;

      const localTextLen = article?.markdown?.trim().length || 0;
      const fallbackLen = plan.articleFallback?.markdown?.trim().length || 0;

      if (localTextLen >= 80) {
        localExtractorSucceeded = true;
        if (article && !article.summary && plan.articleFallback?.summary) {
          article.summary = plan.articleFallback.summary;
        }
      } else if (fallbackLen > 0 && plan.articleFallback) {
        article = {
          title:
            plan.articleFallback.title || plan.siteTitle || this.browserEngine.getCurrentTitle(),
          url: this.browserEngine.getCurrentUrl() || targetUrl,
          author: plan.articleFallback.author,
          publishedAt: plan.articleFallback.publishedAt,
          summary: plan.articleFallback.summary || plan.summary,
          markdown: plan.articleFallback.markdown,
        };
        columns = [
          { key: 'title', label: '标题' },
          { key: 'author', label: '作者' },
          { key: 'publishedAt', label: '发布时间' },
          { key: 'url', label: '链接' },
          { key: 'summary', label: '摘要' },
        ];
        rows = [
          {
            title: article.title,
            author: article.author || '',
            publishedAt: normalizeDateTime(article.publishedAt).formatted || article.publishedAt || '',
            url: article.url,
            summary: article.summary || '',
          },
        ];
        this.pushStep(runId, 'info', '本地正文容器内容较短，已自动无缝回退至 AI 整理正文');
      }

      if (!article?.markdown) {
        this.failRun(
          runId,
          new Error('未能从该页面提取到有效正文内容，请尝试更具体地描述需求或点选页面元素。')
        );
        return;
      }

      this.state.article = article;
      this.state.columns = columns;
      this.state.rows = rows;
      this.pushStep(
        runId,
        'success',
        `正文采集完成：《${article.title}》`,
        `已转换为干净 Markdown（${article.markdown.length} 字）`
      );
    } else {
      // List mode
      const seenKeys = new Set<string>();
      const collected: Record<string, string>[] = [];
      let columns = localFirst.columns;

      const fallbackRows = Array.isArray(plan.fallbackRows) ? plan.fallbackRows : [];
      const useFallback =
        localFirst.rows.length === 0 ||
        (localFirst.rows.length <= 1 && fallbackRows.length >= 3);

      if (!useFallback) {
        localExtractorSucceeded = true;
        for (const row of localFirst.rows) {
          const key = JSON.stringify(row);
          if (!seenKeys.has(key)) {
            seenKeys.add(key);
            collected.push(row);
          }
        }
        this.state.columns = columns;
        this.state.rows = collected;
        this.pushStep(
          runId,
          'success',
          `第 1 页本地规则提取成功，获取 ${collected.length} 条记录`,
          '已在右侧网页绘制蓝色虚线框标记提取元素'
        );
      } else if (fallbackRows.length > 0) {
        if (columns.length === 0) {
          const firstKeys = Object.keys(fallbackRows[0] || {});
          columns = firstKeys.map((k) => ({ key: k, label: k }));
        }
        for (const rawRow of fallbackRows) {
          const cleanRow: Record<string, string> = {};
          for (const col of columns) {
            const val = rawRow?.[col.key];
            cleanRow[col.key] = val === undefined || val === null ? '' : String(val);
          }
          const key = JSON.stringify(cleanRow);
          if (!seenKeys.has(key)) {
            seenKeys.add(key);
            collected.push(cleanRow);
          }
        }
        this.state.columns = columns;
        this.state.rows = collected;
        this.pushStep(
          runId,
          'warning',
          `本地选择器命中较少，已无缝回退使用 AI 识别的 ${collected.length} 条数据`,
          '建议点击「网页点选元素」微调规则，以获得更稳定的多页本地翻页效果'
        );
      } else {
        this.failRun(
          runId,
          new Error(
            '未能提取到有效列表数据。请确认页面已加载完成，或点击「网页点选元素」指定目标区域后再试。'
          )
        );
        return;
      }

      // Page 2..N ALL run locally with 0 Token!
      if (localExtractorSucceeded && maxPages > 1 && plan.pagination.type !== 'none') {
        this.pushStep(
          runId,
          'info',
          `第 2~${maxPages} 页已切换为纯本地规则翻页（后续消耗 0 Token）`,
          plan.pagination.type === 'click'
            ? `翻页按钮：${plan.pagination.nextSelector}`
            : '无限滚动自动加载'
        );
        await this.runLocalPaginationLoop(
          runId,
          plan.extract,
          { ...plan.pagination, maxPages },
          collected,
          seenKeys
        );
        if (this.isRunCancelled(runId)) return;
      }

      // Two-level detail enrichment (article #1 calls AI once to learn rule, #2..N 100% 0-Token local!)
      if (fetchDetail && this.state.rows.length > 0) {
        effectiveDetailRule = await this.runDetailEnrichmentLoop({
          runId,
          baseUrl: targetUrl,
          maxItems: detailMaxItems,
          allowAiForFirstItem: true,
        });
        if (this.isRunCancelled(runId)) return;
      }
    }

    // Assemble reusable zero-token draft plugin & auto-benchmark execution tier (~1s)
    const landedAiUrl = this.browserEngine.getCurrentUrl();
    let draftPlugin = this.buildDraftPlugin({
      siteTitle: plan.siteTitle,
      summary: plan.summary,
      url: targetUrl,
      landedUrl: landedAiUrl,
      requiresLogin: Boolean(plan.requiresLogin),
      extract: plan.extract,
      pagination: {
        ...plan.pagination,
        maxPages,
        delayMsMin: settings.delayMsMin,
        delayMsMax: settings.delayMsMax,
      },
      detail: effectiveDetailRule,
      authorName: settings.authorName || '我的插件',
    });

    if (draftPlugin && !this.isRunCancelled(runId)) {
      draftPlugin = await this.attachExecutionBenchmark(runId, draftPlugin);
    }

    this.completeRun(runId, draftPlugin);
  }

  private commitDetailFieldsToRow(
    rowIndex: number,
    detailRes: {
      title?: string;
      author?: string;
      publishedAt?: string;
      summary?: string;
      content: string;
      extraFields?: Record<string, string>;
      commentCount?: string;
      commentsText?: string;
    },
    activeExtract: PluginDetailRule['extract'],
    wantComments = false
  ): Record<string, string> {
    if (!this.state) return {};
    const nextRows = [...this.state.rows];
    const prevRow = nextRows[rowIndex] || {};
    const updatedRow: Record<string, string> = {
      ...prevRow,
      content: detailRes.content || prevRow.content || '',
    };

    if (detailRes.summary) {
      updatedRow.summary = detailRes.summary;
      if (!this.state.columns.some((c) => c.key === 'summary')) {
        const cIdx = this.state.columns.findIndex((c) => c.key === 'content');
        const nextCols = [...this.state.columns];
        if (cIdx >= 0) nextCols.splice(cIdx, 0, { key: 'summary', label: '摘要' });
        else nextCols.push({ key: 'summary', label: '摘要' });
        this.state.columns = nextCols;
      }
    }

    if (wantComments || detailRes.commentCount || detailRes.commentsText) {
      if (detailRes.commentCount !== undefined) {
        updatedRow.commentCount = detailRes.commentCount;
      } else if (wantComments && !updatedRow.commentCount) {
        updatedRow.commentCount = '0';
      }
      if (detailRes.commentsText !== undefined) {
        updatedRow.comments = detailRes.commentsText;
      } else if (wantComments && updatedRow.comments === undefined) {
        updatedRow.comments = '';
      }
      if (!this.state.columns.some((c) => c.key === 'commentCount')) {
        this.state.columns = [...this.state.columns, { key: 'commentCount', label: '评论数' }];
      }
      if (!this.state.columns.some((c) => c.key === 'comments')) {
        this.state.columns = [...this.state.columns, { key: 'comments', label: '评论内容' }];
      }
    }

    if (detailRes.extraFields) {
      for (const [k, v] of Object.entries(detailRes.extraFields)) {
        updatedRow[k] = v;
        if (!this.state.columns.some((c) => c.key === k)) {
          const label = activeExtract.extraFields?.find((f) => f.key === k)?.label || k;
          this.state.columns = [...this.state.columns, { key: k, label }];
        }
      }
    }

    const insertDetailMetaCol = (key: string, label: string) => {
      if (!this.state || this.state.columns.some((c) => c.key === key)) return;
      const nextCols = [...this.state.columns];
      const anchorIdx = nextCols.findIndex(
        (c) => c.key === 'summary' || c.key === 'content' || c.key === 'commentCount' || c.key === 'comments'
      );
      if (anchorIdx >= 0) {
        nextCols.splice(anchorIdx, 0, { key, label });
      } else {
        const titleIdx = nextCols.findIndex((c) => /^(title|headline|name)$/i.test(c.key));
        if (titleIdx >= 0) nextCols.splice(titleIdx + 1, 0, { key, label });
        else nextCols.push({ key, label });
      }
      this.state.columns = nextCols;
    };

    if (detailRes.author || activeExtract.authorSelector) {
      let authorCol = this.state.columns.find(
        (c) => /^(author|writer|creator|作者)$/i.test(c.key) || /作者/.test(c.label)
      );
      if (!authorCol && activeExtract.authorSelector && detailRes.author) {
        insertDetailMetaCol('author', '作者');
        authorCol = this.state.columns.find((c) => c.key === 'author');
      }
      if (authorCol && detailRes.author) {
        if (!updatedRow[authorCol.key] || activeExtract.authorSelector) {
          updatedRow[authorCol.key] = detailRes.author;
        }
      }
    }

    if (detailRes.publishedAt || activeExtract.dateSelector) {
      let dateCol = this.state.columns.find(
        (c) =>
          /^(date|publishedAt|publishTime|publish_time|time|发布时间|时间|日期)$/i.test(c.key) ||
          /时间|日期/.test(c.label)
      );
      if (!dateCol && (detailRes.publishedAt || activeExtract.dateSelector)) {
        insertDetailMetaCol('publishedAt', '发布时间');
        dateCol = this.state.columns.find((c) => c.key === 'publishedAt');
      }
      if (dateCol && detailRes.publishedAt) {
        const existingDate = (updatedRow[dateCol.key] || '').trim();
        const rowLinkCol = this.state.columns.find((c) => /^(url|link|href|detailurl)$/i.test(c.key));
        const rowUrl = rowLinkCol ? updatedRow[rowLinkCol.key] : undefined;
        const best = pickHigherPrecisionDate({
          existing: existingDate,
          incoming: detailRes.publishedAt,
          url: rowUrl,
        });
        if (best.formatted) {
          updatedRow[dateCol.key] = best.formatted;
        }
      } else if (dateCol) {
        const existingDate = (updatedRow[dateCol.key] || '').trim();
        if (existingDate) {
          const rowLinkCol = this.state.columns.find((c) => /^(url|link|href|detailurl)$/i.test(c.key));
          const best = pickHigherPrecisionDate({
            existing: existingDate,
            url: rowLinkCol ? updatedRow[rowLinkCol.key] : undefined,
          });
          if (best.formatted && best.precision > 0) {
            updatedRow[dateCol.key] = best.formatted;
          }
        }
      }
    } else {
      // Even when detail page had no explicit date, normalize existing list-page date column uniformly!
      const dateCol = this.state.columns.find(isDateColumnDef);
      if (dateCol && updatedRow[dateCol.key]) {
        const rowLinkCol = this.state.columns.find((c) => /^(url|link|href|detailurl)$/i.test(c.key));
        const best = pickHigherPrecisionDate({
          existing: updatedRow[dateCol.key],
          url: rowLinkCol ? updatedRow[rowLinkCol.key] : undefined,
        });
        if (best.formatted && best.precision > 0) {
          updatedRow[dateCol.key] = best.formatted;
        }
      }
    }

    nextRows[rowIndex] = updatedRow;
    this.state.rows = nextRows;
    return updatedRow;
  }

  /**
   * L1 Ultra-Fast 2-concurrency detail fetcher with seamless single-item & batch auto-escalation to L3 Real Browser.
   */
  private async runL1DetailBatchWithEscalation(params: {
    runId: string;
    targets: Array<{ rowIndex: number; detailUrl: string }>;
    linkFieldKey?: string;
    startProgressOffset: number;
    totalTargets: number;
    activeExtract: PluginDetailRule['extract'];
    activePreActions: PluginPreAction[];
    wantSummary: boolean;
    delayMsMin: number;
    delayMsMax: number;
    autoEscalate: boolean;
    onProgress?: (current: number, total: number, title?: string) => void;
    onSample?: (rowIndex: number, updatedRow: Record<string, string>, detailRes: { title: string; publishedAt?: string; content: string; paywallHint?: boolean }) => void;
  }): Promise<{ completedCount: number; escalatedToBrowser: boolean }> {
    const {
      runId,
      targets,
      linkFieldKey,
      startProgressOffset,
      totalTargets,
      activeExtract,
      activePreActions,
      wantSummary,
      delayMsMin,
      delayMsMax,
      autoEscalate,
      onProgress,
      onSample,
    } = params;

    const isRedirectWrapperUrl = (u: string): boolean =>
      /(?:^https?:\/\/[^/]*(?:google\.[^/]+\/(?:goto|url)\b|news\.google\.com\/rss\/articles\/|baidu\.com\/link\b|bing\.com\/ck\/a\b))/i.test(
        u || ''
      );

    const safeHostname = (u: string): string => {
      try {
        return new URL(u).hostname.toLowerCase();
      } catch {
        return '';
      }
    };

    const maybeUpgradeWrapperLink = (rowIndex: number, rawUrl: string, resolvedUrl?: string) => {
      if (!linkFieldKey || !resolvedUrl || !this.state) return;
      if (!isRedirectWrapperUrl(rawUrl)) return;
      if (resolvedUrl === rawUrl || isRedirectWrapperUrl(resolvedUrl)) return;
      if (/\/(sorry|captcha|login|signin)\b/i.test(resolvedUrl)) return;
      const nextRows = [...this.state.rows];
      if (nextRows[rowIndex]) {
        nextRows[rowIndex] = { ...nextRows[rowIndex], [linkFieldKey]: resolvedUrl };
        this.state.rows = nextRows;
      }
    };

    const ua = this.browserEngine.getUserAgent();
    let completedCount = 0;
    let progressDone = startProgressOffset;
    let sameHostConsecutiveEscalations = 0;
    let lastEscalatedHost = '';
    let switchedToL3 = false;

    for (let i = 0; i < targets.length; i += 2) {
      if (!(await this.waitIfPaused(runId))) break;
      if (!this.state || this.state.runId !== runId) break;

      if (switchedToL3) {
        // Finish all remaining same-site items sequentially in L3 Real Browser
        for (let k = i; k < targets.length; k++) {
          if (!(await this.waitIfPaused(runId))) break;
          if (!this.state || this.state.runId !== runId) break;
          if (k > i) {
            await sleep(randomBetween(delayMsMin, delayMsMax));
            if (!(await this.waitIfPaused(runId))) break;
          }
          const item = targets[k];
          progressDone++;
          this.state.detailProgress = { current: progressDone, total: totalTargets };
          this.emitState();
          this.setVeil('detail', '抓取文章正文', `${progressDone} / ${totalTargets}`, 'plugin');
          onProgress?.(progressDone, totalTargets, this.state.rows[item.rowIndex]?.title);
          try {
            await this.browserEngine.navigate(item.detailUrl, 20_000);
            if (this.isRunCancelled(runId)) break;
            const det = await this.browserEngine.extractDetailArticle(activeExtract, {
              preActions: activePreActions,
              wantSummary,
            });
            if (this.isRunCancelled(runId)) break;
            maybeUpgradeWrapperLink(item.rowIndex, item.detailUrl, this.browserEngine.getCurrentUrl());
            const updatedRow = this.commitDetailFieldsToRow(item.rowIndex, det, activeExtract);
            completedCount++;
            onSample?.(item.rowIndex, updatedRow, det);
            this.pushStep(
              runId,
              det.paywallHint ? 'warning' : 'success',
              `详情 ${progressDone}/${totalTargets} 完成（L3 浏览器 · 0 Token）`,
              `${det.summary ? `摘要 ${det.summary.length} 字 · ` : ''}正文 ${det.content.length} 字`
            );
          } catch (err) {
            this.pushStep(
              runId,
              'warning',
              `第 ${progressDone}/${totalTargets} 篇详情加载失败，已跳过`,
              err instanceof Error ? err.message : String(err)
            );
          }
        }
        break;
      }

      if (i > 0) {
        await sleep(250);
        if (!(await this.waitIfPaused(runId))) break;
      }

      const chunk = targets.slice(i, i + 2);
      const l1Results = await Promise.all(
        chunk.map(async (item) => {
          const fetchRes = await fetchHtmlWithSession(item.detailUrl, 12_000, ua);
          const resolvedUrl = fetchRes.finalUrl || item.detailUrl;
          if (!fetchRes.ok) {
            return {
              item,
              resolvedUrl,
              ok: false as const,
              reason: fetchRes.blockedReason || '请求受阻',
            };
          }
          const det = extractDetailFromHtml(
            fetchRes.html,
            resolvedUrl,
            activeExtract,
            wantSummary
          );
          const summaryOk = !wantSummary || Boolean(det.summary && det.summary.length >= 12);
          const contentOk = det.plainLength >= 120 || Boolean(det.paywallHint);
          if (!contentOk || (!summaryOk && !det.paywallHint)) {
            return {
              item,
              resolvedUrl,
              ok: false as const,
              reason: !summaryOk ? 'L1 摘要未展开' : `L1 正文过短 (${det.plainLength} 字)`,
            };
          }
          return { item, resolvedUrl, ok: true as const, det, latencyMs: fetchRes.latencyMs };
        })
      );

      for (const r of l1Results) {
        if (this.isRunCancelled(runId) || !this.state || this.state.runId !== runId) break;
        progressDone++;
        this.state.detailProgress = { current: progressDone, total: totalTargets };
        this.emitState();
        this.setVeil('detail', '抓取文章正文', `${progressDone} / ${totalTargets}`, 'plugin');
        onProgress?.(progressDone, totalTargets, this.state.rows[r.item.rowIndex]?.title);

        if (r.ok) {
          sameHostConsecutiveEscalations = 0;
          lastEscalatedHost = '';
          maybeUpgradeWrapperLink(r.item.rowIndex, r.item.detailUrl, r.resolvedUrl);
          const updatedRow = this.commitDetailFieldsToRow(r.item.rowIndex, r.det, activeExtract);
          completedCount++;
          onSample?.(r.item.rowIndex, updatedRow, r.det);
          this.pushStep(
            runId,
            r.det.paywallHint ? 'warning' : 'success',
            `详情 ${progressDone}/${totalTargets} 完成（L1 极速 ${r.latencyMs}ms · 0 Token）`,
            `${r.det.summary ? `摘要 ${r.det.summary.length} 字 · ` : ''}正文 ${r.det.content.length} 字`
          );
        } else if (autoEscalate) {
          // Always escalate to the resolved destination URL (avoids re-hitting google.com/goto CAPTCHA!)
          const navTargetUrl = r.resolvedUrl || r.item.detailUrl;
          const navHost = safeHostname(navTargetUrl);
          const isWrapper = isRedirectWrapperUrl(r.item.detailUrl);
          if (!isWrapper && navHost && navHost === lastEscalatedHost) {
            sameHostConsecutiveEscalations++;
          } else {
            sameHostConsecutiveEscalations = isWrapper ? 0 : 1;
            lastEscalatedHost = isWrapper ? '' : navHost;
          }

          this.pushStep(
            runId,
            'warning',
            `第 ${progressDone}/${totalTargets} 篇 L1 受限（${r.reason}），单篇升档至 L3 浏览器补抓...`,
            navTargetUrl !== r.item.detailUrl ? navTargetUrl : undefined
          );
          try {
            await this.browserEngine.navigate(navTargetUrl, 20_000);
            if (this.isRunCancelled(runId)) break;
            let det = await this.browserEngine.extractDetailArticle(activeExtract, {
              preActions: activePreActions,
              wantSummary,
            });
            if (this.isRunCancelled(runId)) break;
            // SPA hydration retry: client-rendered pages (e.g. React/Vue articles) may still be fetching JSON right after interactive
            if ((det.content || '').replace(/\s+/g, '').length < 40 && !det.paywallHint) {
              await sleep(1800);
              if (this.isRunCancelled(runId)) break;
              await this.browserEngine.smoothScroll(1, true).catch(() => {});
              await sleep(500);
              if (this.isRunCancelled(runId)) break;
              const retryDet = await this.browserEngine.extractDetailArticle(activeExtract, {
                preActions: activePreActions,
                wantSummary,
              });
              if ((retryDet.content || '').length > (det.content || '').length) {
                det = retryDet;
              }
            }
            maybeUpgradeWrapperLink(
              r.item.rowIndex,
              r.item.detailUrl,
              this.browserEngine.getCurrentUrl() || navTargetUrl
            );
            const updatedRow = this.commitDetailFieldsToRow(r.item.rowIndex, det, activeExtract);
            const hasRealContent = (det.content || '').trim().length > 0;
            if (hasRealContent) completedCount++;
            onSample?.(r.item.rowIndex, updatedRow, det);
            this.pushStep(
              runId,
              !hasRealContent || det.paywallHint ? 'warning' : 'success',
              hasRealContent
                ? `详情 ${progressDone}/${totalTargets} 补抓完成（L3 浏览器 · 0 Token）`
                : `第 ${progressDone}/${totalTargets} 篇 L3 补抓未提取到正文`,
              `${det.summary ? `摘要 ${det.summary.length} 字 · ` : ''}正文 ${det.content.length} 字`
            );
          } catch (err) {
            this.pushStep(
              runId,
              'warning',
              `第 ${progressDone}/${totalTargets} 篇 L3 补抓失败，已跳过`,
              err instanceof Error ? err.message : String(err)
            );
          }

          // Only switch all remaining items permanently to L3 when consecutive failures hit the SAME site domain
          // (never penalize unrelated domains on multi-domain search/news aggregators like Google/Baidu News!)
          if (sameHostConsecutiveEscalations >= 2) {
            switchedToL3 = true;
            this.state.activeTier = 'browser_real';
            this.pushStep(
              runId,
              'warning',
              `同站点（${lastEscalatedHost}）连续 2 篇详情在 L1 受限，剩余篇章自动切换至 L3 真实浏览器`
            );
          }
        } else {
          this.pushStep(
            runId,
            'warning',
            `第 ${progressDone}/${totalTargets} 篇 L1 提取不完整，已跳过`,
            r.reason
          );
        }
      }
    }

    return { completedCount, escalatedToBrowser: switchedToL3 };
  }

  /**
   * Shared two-level detail page harvester:
   * - Supports L1 ultra-fast 2-concurrency path (when `detailTier === 'http_fast'` or auto-probed) with seamless escalation to L3!
   * - Otherwise runs L3 real browser (Article #1 optional AI rule discovery -> #2..N 0-Token local reuse).
   */
  private async runDetailEnrichmentLoop(params: {
    runId: string;
    baseUrl: string;
    linkFieldKey?: string;
    maxItems: number;
    allowAiForFirstItem: boolean;
    existingDetailRule?: PluginDetailRule;
    detailTier?: PluginExecutionTier;
    autoEscalate?: boolean;
  }): Promise<PluginDetailRule | undefined> {
    const {
      runId,
      baseUrl,
      maxItems,
      allowAiForFirstItem,
      existingDetailRule,
      detailTier = 'auto',
      autoEscalate = true,
    } = params;
    if (!this.state || this.state.runId !== runId) return undefined;

    const settings = localStore.getSettings();
    const resolvedLinkKey = detectLinkFieldKey(
      this.state.columns,
      this.state.rows,
      params.linkFieldKey || existingDetailRule?.linkFieldKey,
      baseUrl
    );

    if (!resolvedLinkKey) {
      this.pushStep(
        runId,
        'warning',
        '未在列表中识别到详情页链接列，已跳过详情正文采集',
        '请确认列表结果中包含有效的文章链接（href）字段'
      );
      return undefined;
    }

    const targets: Array<{ rowIndex: number; detailUrl: string }> = [];
    for (let i = 0; i < this.state.rows.length && targets.length < maxItems; i++) {
      const url = resolveDetailUrl(this.state.rows[i]?.[resolvedLinkKey], baseUrl);
      if (url) {
        targets.push({ rowIndex: i, detailUrl: url });
      }
    }

    if (targets.length === 0) {
      this.pushStep(
        runId,
        'warning',
        `链接列「${resolvedLinkKey}」中未找到有效网址，已跳过详情正文采集`
      );
      return undefined;
    }

    const activeExtract: PluginDetailRule['extract'] = {
      ...(existingDetailRule?.extract || {}),
    };
    const activePreActions: PluginPreAction[] = Array.isArray(existingDetailRule?.preActions)
      ? [...existingDetailRule.preActions]
      : [];
    const wantSummary = Boolean(
      existingDetailRule?.wantSummary || activeExtract.summarySelector
    );
    const wantComments = Boolean(
      existingDetailRule?.wantComments || activeExtract.comments?.enabled
    );
    const delayMsMin = existingDetailRule?.delayMsMin ?? settings.delayMsMin ?? 1200;
    const delayMsMax = existingDetailRule?.delayMsMax ?? settings.delayMsMax ?? 2500;

    // Ensure "摘要" (if wanted), "正文内容", and "评论数/评论内容" (if wanted) columns exist cleanly
    if (wantSummary && !this.state.columns.some((c) => c.key === 'summary')) {
      const contentIdx = this.state.columns.findIndex((c) => c.key === 'content');
      if (contentIdx >= 0) {
        const nextCols = [...this.state.columns];
        nextCols.splice(contentIdx, 0, { key: 'summary', label: '摘要' });
        this.state.columns = nextCols;
      } else {
        this.state.columns = [...this.state.columns, { key: 'summary', label: '摘要' }];
      }
    }
    if (!this.state.columns.some((c) => c.key === 'content')) {
      this.state.columns = [...this.state.columns, { key: 'content', label: '正文内容' }];
    }
    if (wantComments) {
      if (!this.state.columns.some((c) => c.key === 'commentCount')) {
        this.state.columns = [...this.state.columns, { key: 'commentCount', label: '评论数' }];
      }
      if (!this.state.columns.some((c) => c.key === 'comments')) {
        this.state.columns = [...this.state.columns, { key: 'comments', label: '评论内容' }];
      }
    }

    this.state.detailProgress = { current: 0, total: targets.length };
    this.setVeil(
      'detail',
      '抓取文章正文',
      `0 / ${targets.length}`,
      allowAiForFirstItem && !activeExtract.contentSelector ? 'ai' : 'plugin'
    );

    // Tier L1 ultra-fast detail batch path (disabled when comments require JS hydration/scrolling)
    const shouldTryL1Detail =
      !allowAiForFirstItem &&
      !wantComments &&
      (detailTier === 'http_fast' ||
        (detailTier === 'auto' && activePreActions.length === 0));

    if (shouldTryL1Detail) {
      this.state.activeTier = 'http_fast';
      this.pushStep(
        runId,
        'info',
        `启动 L1 极速 2 并发抓取详情正文（共 ${targets.length} 篇 · 0 Token）`,
        activeExtract.contentSelector
          ? `正文选择器：${activeExtract.contentSelector}`
          : '使用内置智能正文引擎'
      );

      await this.runL1DetailBatchWithEscalation({
        runId,
        targets,
        linkFieldKey: resolvedLinkKey,
        startProgressOffset: 0,
        totalTargets: targets.length,
        activeExtract,
        activePreActions,
        wantSummary,
        delayMsMin,
        delayMsMax,
        autoEscalate,
      });

      if (this.isRunCancelled(runId)) return undefined;
      return {
        enabled: true,
        linkFieldKey: resolvedLinkKey,
        maxItems,
        delayMsMin,
        delayMsMax,
        ...(activePreActions.length > 0 ? { preActions: activePreActions } : {}),
        ...(wantSummary ? { wantSummary: true } : {}),
        extract: activeExtract,
      };
    }

    this.state.activeTier = 'browser_real';
    this.pushStep(
      runId,
      'info',
      `开始逐篇进入详情页采集正文（共 ${targets.length} 篇）`,
      activeExtract.contentSelector
        ? `使用已保存正文规则（${activeExtract.contentSelector}），全程消耗 0 Token`
        : allowAiForFirstItem && settings.apiBaseUrl && settings.apiKey
          ? '首篇由 AI 识别正文容器规则，第 2 篇起 100% 本地 0 Token 复用'
          : '全程使用内置智能正文识别引擎（消耗 0 Token）'
    );

    let aiAnalyzedDetail = false;

    for (let idx = 0; idx < targets.length; idx++) {
      if (!(await this.waitIfPaused(runId))) return undefined;
      if (!this.state || this.state.runId !== runId) return undefined;

      // Humanized random pause between consecutive detail articles
      if (idx > 0) {
        await sleep(randomBetween(delayMsMin, delayMsMax));
        if (!(await this.waitIfPaused(runId))) return undefined;
      }

      const { rowIndex, detailUrl } = targets[idx];
      this.state.detailProgress = { current: idx + 1, total: targets.length };
      this.setVeil(
        'detail',
        '抓取文章正文',
        `${idx + 1} / ${targets.length}`,
        idx === 0 && allowAiForFirstItem && !activeExtract.contentSelector ? 'ai' : 'plugin'
      );
      this.pushStep(
        runId,
        'info',
        `正在抓取第 ${idx + 1}/${targets.length} 篇详情正文...`,
        detailUrl
      );

      try {
        await this.browserEngine.navigate(detailUrl, 20_000);
        if (this.isRunCancelled(runId)) return undefined;

        if (!(await this.waitIfPaused(runId))) return undefined;

        // Gentle scroll to trigger lazy-rendered paragraphs on first article or news pages
        await this.browserEngine.smoothScroll(1, true);
        if (this.isRunCancelled(runId)) return undefined;

        // Article #1 only: call AI once if no preset selector & AI allowed & API key configured
        if (
          idx === 0 &&
          !activeExtract.contentSelector &&
          allowAiForFirstItem &&
          settings.apiBaseUrl &&
          settings.apiKey
        ) {
          try {
            this.pushStep(
              runId,
              'info',
              `正在调用 ${settings.model} 识别首篇详情页正文结构（仅调用 1 次）...`
            );
            const snapshot = await this.browserEngine.inspectPage();
            if (this.isRunCancelled(runId)) return undefined;

            const screenshotBase64 = settings.useVision
              ? await this.browserEngine.captureScreenshotBase64()
              : undefined;

            const detailPlan = await analyzeDetailPageRule({
              settings,
              snapshot,
              screenshotBase64,
              url: detailUrl,
            });
            if (this.isRunCancelled(runId) || !this.state || this.state.runId !== runId) {
              return undefined;
            }

            this.state.tokenUsage = addUsage(this.state.tokenUsage, detailPlan.usage);
            aiAnalyzedDetail = true;

            if (detailPlan.extract.contentSelector) {
              activeExtract.contentSelector = detailPlan.extract.contentSelector;
            }
            if (detailPlan.extract.titleSelector && !activeExtract.titleSelector) {
              activeExtract.titleSelector = detailPlan.extract.titleSelector;
            }
            if (detailPlan.extract.authorSelector && !activeExtract.authorSelector) {
              activeExtract.authorSelector = detailPlan.extract.authorSelector;
            }
            if (detailPlan.extract.dateSelector && !activeExtract.dateSelector) {
              activeExtract.dateSelector = detailPlan.extract.dateSelector;
            }
            if (detailPlan.extract.removeSelectors?.length) {
              activeExtract.removeSelectors = detailPlan.extract.removeSelectors;
            }

            this.pushStep(
              runId,
              'success',
              '首篇详情正文规则已生成，后续篇章将 0 Token 复用',
              `${detailPlan.note}${activeExtract.contentSelector ? ` · ${activeExtract.contentSelector}` : ''}`
            );
          } catch (aiErr) {
            this.pushStep(
              runId,
              'warning',
              'AI 分析详情规则失败，已自动切换为内置智能正文提取（0 Token）',
              aiErr instanceof Error ? aiErr.message : String(aiErr)
            );
          }
        }

        // Pure local zero-token DOM extraction (with detail.preActions expand + summary + comments + Semi Blue highlight)
        const detailRes = await this.browserEngine.extractDetailArticle(activeExtract, {
          preActions: activePreActions,
          wantSummary,
          wantComments,
        });
        if (this.isRunCancelled(runId) || !this.state || this.state.runId !== runId) {
          return undefined;
        }

        // Remember winning selectors for subsequent articles & exportable zero-token plugin
        if (!activeExtract.contentSelector && detailRes.usedSelector) {
          activeExtract.contentSelector = detailRes.usedSelector;
        }
        if (!activeExtract.summarySelector && detailRes.usedSummarySelector) {
          activeExtract.summarySelector = detailRes.usedSummarySelector;
        }
        if (wantComments) {
          activeExtract.comments = {
            enabled: true,
            ...(activeExtract.comments || {}),
            containerSelector:
              activeExtract.comments?.containerSelector || detailRes.usedCommentsSelector,
            itemSelector:
              activeExtract.comments?.itemSelector || detailRes.usedCommentItemSelector,
            scrollContainerSelector:
              activeExtract.comments?.scrollContainerSelector ||
              detailRes.usedCommentScrollSelector,
          };
        }

        this.commitDetailFieldsToRow(rowIndex, detailRes, activeExtract, wantComments);

        const isZeroTokenStep = idx > 0 || !aiAnalyzedDetail;
        const commentNote = wantComments
          ? ` · 评论 ${detailRes.comments?.length || 0} 条`
          : '';
        if (detailRes.paywallHint) {
          this.pushStep(
            runId,
            'warning',
            `第 ${idx + 1}/${targets.length} 篇已保留可见导语（疑似订阅/登录专享）`,
            `共 ${detailRes.content.length} 字${commentNote}${isZeroTokenStep ? ' · 0 Token' : ''}`
          );
        } else if (detailRes.content || (wantComments && (detailRes.comments?.length || 0) > 0)) {
          this.pushStep(
            runId,
            'success',
            `第 ${idx + 1}/${targets.length} 篇详情提取完成${isZeroTokenStep ? '（0 Token）' : ''}`,
            `正文 ${detailRes.content.length} 字${commentNote}${detailRes.title ? ` · ${detailRes.title.slice(0, 32)}` : ''}`
          );
        } else {
          this.pushStep(
            runId,
            'warning',
            `第 ${idx + 1}/${targets.length} 篇未提取到有效正文`,
            detailUrl
          );
        }
      } catch (articleErr) {
        this.pushStep(
          runId,
          'warning',
          `第 ${idx + 1}/${targets.length} 篇详情页加载或提取失败，已跳过继续下一篇`,
          articleErr instanceof Error ? articleErr.message : String(articleErr)
        );
      }
    }

    return {
      enabled: true,
      linkFieldKey: resolvedLinkKey,
      maxItems,
      delayMsMin,
      delayMsMax,
      ...(activePreActions.length > 0 ? { preActions: activePreActions } : {}),
      ...(wantSummary ? { wantSummary: true } : {}),
      ...(wantComments ? { wantComments: true } : {}),
      extract: activeExtract,
    };
  }

  /**
   * --- Direct atomic methods for the DeepSeek Tool-Calling Harness (`chatAgent.ts`) ---
   */
  beginHarnessRun(params: { url: string; prompt: string; forceFresh?: boolean }): string {
    if (this.activeRunId) {
      this.stopRequestedForRun = this.activeRunId;
      this.releasePauseGate();
    }

    const prev = this.state;
    const runId = crypto.randomUUID();
    this.activeRunId = runId;
    this.stopRequestedForRun = null;

    const cleanParamUrl =
      params.url && !/^about:/i.test(params.url.trim()) ? normalizeTargetUrl(params.url) : '';
    const liveUrl = this.browserEngine.getCurrentUrl();
    const cleanLiveUrl =
      liveUrl && !/^about:/i.test(liveUrl.trim()) ? normalizeTargetUrl(liveUrl) : '';
    const nextUrl = params.forceFresh
      ? cleanParamUrl
      : cleanParamUrl || cleanLiveUrl || prev?.url || '';

    const prevHasUsableData = Boolean(
      prev &&
        prev.status !== 'failed' &&
        (prev.rows.length > 0 || Boolean(prev.article?.markdown?.trim()))
    );
    const sameOriginAsPrev =
      !params.forceFresh &&
      prevHasUsableData &&
      Boolean(prev?.url && nextUrl && isSameSiteUrl(prev.url, nextUrl));

    const initialState: HarvestRunState = {
      runId,
      url: nextUrl,
      prompt: params.prompt,
      mode: 'ai',
      status: 'running',
      pageType: sameOriginAsPrev ? prev?.pageType : undefined,
      currentPage: sameOriginAsPrev ? prev?.currentPage || 0 : 0,
      maxPages: sameOriginAsPrev ? prev?.maxPages || 1 : 1,
      steps: [makeStep('info', '启动多步自主探索代理', params.prompt)],
      columns: sameOriginAsPrev && prev?.columns ? prev.columns.map((c) => ({ ...c })) : [],
      rows: sameOriginAsPrev && prev?.rows ? prev.rows.map((r) => ({ ...r })) : [],
      article: sameOriginAsPrev && prev?.article ? { ...prev.article } : undefined,
      draftPlugin:
        sameOriginAsPrev && prev?.draftPlugin
          ? JSON.parse(JSON.stringify(prev.draftPlugin))
          : undefined,
      tokenUsage: createEmptyUsage(),
      startedAt: new Date().toISOString(),
    };
    this.state = initialState;
    this.emitState();
    return runId;
  }

  /**
   * Clears inherited prior-turn rows/columns/article/draftPlugin when a harness run navigates
   * to a brand-new site domain within the same conversation, preventing cross-site bleed-over.
   */
  resetHarnessRunData(runId: string, newUrl: string): void {
    if (!this.state || this.state.runId !== runId) return;
    this.state.url = isValidHttpUrl(newUrl) ? newUrl.trim() : '';
    this.state.pageType = undefined;
    this.state.currentPage = 0;
    this.state.maxPages = 1;
    this.state.detailProgress = undefined;
    this.state.pluginId = undefined;
    this.state.pluginName = undefined;
    this.state.columns = [];
    this.state.rows = [];
    this.state.article = undefined;
    this.state.draftPlugin = undefined;
    this.resolvedListUrlByRun.delete(runId);
    this.detailBenchHintByRun.delete(runId);
    this.emitState();
  }

  isRunAborted(runId: string): boolean {
    if (this.stopRequestedForRun === runId) return true;
    if (this.state?.runId === runId && this.state.status === 'stopped') return true;
    // Never misclassify an explicitly failed or completed run of this same runId as user-aborted
    if (
      this.state?.runId === runId &&
      (this.state.status === 'failed' || this.state.status === 'completed')
    ) {
      return false;
    }
    return this.activeRunId !== runId;
  }

  syncHarnessTokenUsage(runId: string, usage: TokenUsage): void {
    if (!this.state || this.state.runId !== runId) return;
    this.state.tokenUsage = { ...usage };
    this.emitState();
  }

  async pauseHarnessForHuman(runId: string, reason: string): Promise<boolean> {
    return this.enterHumanPause(runId, reason);
  }

  async runListRuleDirect(params: {
    runId: string;
    url: string;
    siteTitle?: string;
    summary?: string;
    extract: PluginExtractRule;
    pagination?: PluginPaginationRule;
    preActions?: PluginPreAction[];
    maxPages?: number;
  }): Promise<{
    totalBeforeFilter: number;
    filteredCount: number;
    columns: ColumnDef[];
    rows: Record<string, string>[];
    sampleBeforeFilter: Record<string, string>[];
    draftPlugin?: WebHarvesterPlugin;
  }> {
    const { runId, extract, preActions } = params;
    const settings = localStore.getSettings();
    const maxPages = Math.max(1, Math.min(20, params.maxPages ?? params.pagination?.maxPages ?? 1));
    const liveBeforeExtract = this.browserEngine.getCurrentUrl();
    const cleanLiveUrl = isValidHttpUrl(liveBeforeExtract) ? liveBeforeExtract.trim() : '';
    const cleanParamUrl = isValidHttpUrl(params.url) ? params.url.trim() : '';
    // Guard against stale cross-domain params.url (e.g. previous browser tab) leaking into defaultUrl
    const targetUrl =
      cleanParamUrl && (!cleanLiveUrl || isSameSiteUrl(cleanParamUrl, cleanLiveUrl))
        ? cleanParamUrl
        : cleanLiveUrl || normalizeTargetUrl(params.url || '');

    if (this.state && this.state.runId === runId) {
      this.state.url = cleanLiveUrl || targetUrl;
      this.state.maxPages = maxPages;
      this.state.pageType = 'list';
      this.state.article = undefined;
      this.state.detailProgress = undefined;
      this.state.pluginId = undefined;
      this.state.pluginName = undefined;
    }

    const firstRes = await this.browserEngine.executePluginExtract({
      ...extract,
      pageType: 'list',
    });

    const seenKeys = new Set<string>();
    const collected: Record<string, string>[] = [];
    for (const row of firstRes.rows) {
      const key = JSON.stringify(row);
      if (!seenKeys.has(key)) {
        seenKeys.add(key);
        collected.push(row);
      }
    }

    if (this.state && this.state.runId === runId) {
      this.state.currentPage = 1;
      this.state.columns = firstRes.columns;
    }

    const effectivePagination: PluginPaginationRule = {
      type: params.pagination?.type || 'none',
      nextSelector: params.pagination?.nextSelector,
      maxPages,
      delayMsMin: params.pagination?.delayMsMin ?? settings.delayMsMin ?? 1200,
      delayMsMax: params.pagination?.delayMsMax ?? settings.delayMsMax ?? 2500,
    };

    if (
      collected.length > 0 &&
      effectivePagination.type !== 'none' &&
      maxPages > 1 &&
      !this.isRunCancelled(runId)
    ) {
      await this.runLocalPaginationLoop(
        runId,
        { ...extract, pageType: 'list' },
        effectivePagination,
        collected,
        seenKeys
      );
    }

    const totalBeforeFilter = collected.length;
    const filteredAfterRules = applyRowFilters(collected, extract.rowFilters);
    const maxListItems =
      typeof extract.maxItems === 'number' && extract.maxItems >= 1
        ? Math.min(500, Math.floor(extract.maxItems))
        : undefined;
    const filteredRows =
      maxListItems && filteredAfterRules.length > maxListItems
        ? filteredAfterRules.slice(0, maxListItems)
        : filteredAfterRules;
    const rawLandedUrl = this.browserEngine.getCurrentUrl();
    const landedListUrl =
      isValidHttpUrl(rawLandedUrl) && isSameSiteUrl(rawLandedUrl, targetUrl)
        ? rawLandedUrl.trim()
        : targetUrl;
    if (isValidHttpUrl(landedListUrl)) {
      this.resolvedListUrlByRun.set(runId, landedListUrl);
    }

    normalizeRowDateColumns(
      firstRes.columns,
      filteredRows,
      detectLinkFieldKey(firstRes.columns, filteredRows, undefined, landedListUrl)
    );

    const draftPlugin = this.buildDraftPlugin({
      siteTitle: params.siteTitle || this.browserEngine.getCurrentTitle() || '网页采集',
      summary: params.summary || `针对 ${deriveUrlPattern(targetUrl)} 的零 Token 采集插件`,
      url: targetUrl,
      landedUrl: landedListUrl,
      requiresLogin: false,
      preActions,
      extract: {
        ...extract,
        pageType: 'list',
        ...(maxListItems ? { maxItems: maxListItems } : {}),
      },
      pagination: effectivePagination,
      authorName: settings.authorName || '我的插件',
    });

    if (this.state && this.state.runId === runId) {
      this.state.pageType = 'list';
      this.state.columns = firstRes.columns;
      this.state.rows = filteredRows;
      this.state.draftPlugin = draftPlugin;
      this.pushStep(
        runId,
        'success',
        extract.rowFilters?.length
          ? `列表提取并筛选完成：保留 ${filteredRows.length}/${totalBeforeFilter} 条`
          : maxListItems && filteredAfterRules.length > maxListItems
            ? `列表提取完成：按要求截取前 ${filteredRows.length} 条（共 ${filteredAfterRules.length} 条）`
            : `列表提取完成：共 ${filteredRows.length} 条记录`,
        extract.itemSelector ? `选择器：${extract.itemSelector}` : undefined
      );
      if (filteredRows.length > 0) {
        this.saveStateToHistory(this.state);
      }
    }

    return {
      totalBeforeFilter,
      filteredCount: filteredRows.length,
      columns: firstRes.columns,
      rows: filteredRows,
      sampleBeforeFilter: collected.slice(0, 3),
      draftPlugin,
    };
  }

  async runArticleRuleDirect(params: {
    runId: string;
    url: string;
    siteTitle?: string;
    extract: PluginDetailRule['extract'];
    preActions?: PluginPreAction[];
    wantSummary?: boolean;
    wantComments?: boolean;
  }): Promise<{
    title: string;
    author?: string;
    publishedAt?: string;
    summary?: string;
    contentLength: number;
    commentCount?: string;
    extractedCommentsCount: number;
    commentsPreview?: string;
    draftPlugin?: WebHarvesterPlugin;
  }> {
    const settings = localStore.getSettings();
    const wantComments = Boolean(params.wantComments || params.extract.comments?.enabled);
    const detailRes = await this.browserEngine.extractDetailArticle(params.extract, {
      preActions: params.preActions,
      wantSummary: params.wantSummary ?? true,
      wantComments,
    });
    const currentUrl = this.browserEngine.getCurrentUrl() || params.url;
    const article: ArticleResult = {
      title: detailRes.title || params.siteTitle || '未命名文章',
      url: currentUrl,
      author: detailRes.author,
      publishedAt: detailRes.publishedAt,
      summary: detailRes.summary,
      markdown: detailRes.content,
    };
    const columns: ColumnDef[] = [
      { key: 'title', label: '标题' },
      { key: 'publishedAt', label: '发布时间' },
      { key: 'author', label: '作者' },
      { key: 'summary', label: '摘要' },
      { key: 'content', label: '正文内容' },
      ...(wantComments
        ? [
            { key: 'commentCount', label: '评论数' },
            { key: 'comments', label: '评论内容' },
          ]
        : []),
      { key: 'url', label: '原文链接' },
    ];
    const rows: Record<string, string>[] = [
      {
        title: article.title,
        publishedAt: normalizeDateTime(article.publishedAt).formatted || article.publishedAt || '',
        author: article.author || '',
        summary: article.summary || '',
        content: article.markdown,
        ...(wantComments
          ? {
              commentCount: detailRes.commentCount || String(detailRes.comments?.length || 0),
              comments: detailRes.commentsText || '',
            }
          : {}),
        url: article.url,
      },
    ];
    const resolvedCommentsRule = wantComments
      ? {
          enabled: true,
          ...(params.extract.comments || {}),
          containerSelector:
            params.extract.comments?.containerSelector || detailRes.usedCommentsSelector,
          itemSelector:
            params.extract.comments?.itemSelector || detailRes.usedCommentItemSelector,
          scrollContainerSelector:
            params.extract.comments?.scrollContainerSelector ||
            detailRes.usedCommentScrollSelector,
        }
      : undefined;

    const draftPlugin = this.buildDraftPlugin({
      siteTitle: params.siteTitle || article.title,
      summary: article.summary || `文章详情采集插件`,
      url: currentUrl,
      landedUrl: currentUrl,
      requiresLogin: false,
      preActions: params.preActions,
      extract: {
        pageType: 'article',
        titleSelector: params.extract.titleSelector,
        authorSelector: params.extract.authorSelector,
        dateSelector: params.extract.dateSelector,
        summarySelector: detailRes.usedSummarySelector || params.extract.summarySelector,
        contentSelector: detailRes.usedSelector || params.extract.contentSelector,
        removeSelectors: params.extract.removeSelectors,
        ...(resolvedCommentsRule ? { comments: resolvedCommentsRule } : {}),
      },
      pagination: {
        type: 'none',
        maxPages: 1,
        delayMsMin: settings.delayMsMin,
        delayMsMax: settings.delayMsMax,
      },
      authorName: settings.authorName || '我的插件',
    });

    if (this.state && this.state.runId === params.runId) {
      this.state.pageType = 'article';
      this.state.url = currentUrl;
      this.state.detailProgress = undefined;
      this.state.pluginId = undefined;
      this.state.pluginName = undefined;
      this.state.article = article;
      this.state.columns = columns;
      this.state.rows = rows;
      this.state.draftPlugin = draftPlugin;
      this.pushStep(
        params.runId,
        'success',
        `正文提取完成：《${article.title}》`,
        `${article.summary ? `摘要 ${article.summary.length} 字 · ` : ''}正文 ${article.markdown.length} 字${
          wantComments ? ` · 评论 ${detailRes.comments?.length || 0} 条` : ''
        }`
      );
      this.saveStateToHistory(this.state);
    }

    return {
      title: article.title,
      author: article.author,
      publishedAt: article.publishedAt,
      summary: article.summary,
      contentLength: article.markdown.length,
      commentCount: detailRes.commentCount,
      extractedCommentsCount: detailRes.comments?.length || 0,
      commentsPreview: detailRes.commentsText?.slice(0, 320),
      draftPlugin,
    };
  }

  async runDetailBatchDirect(params: {
    runId: string;
    linkFieldKey?: string;
    maxItems?: number;
    detailRule: PluginDetailRule;
    wantSummary?: boolean;
    wantComments?: boolean;
    onProgress?: (current: number, total: number, title?: string) => void;
  }): Promise<{
    completedCount: number;
    totalTargets: number;
    linkFieldKey: string | null;
    columns: ColumnDef[];
    rows: Record<string, string>[];
    draftPlugin?: WebHarvesterPlugin;
    totalCommentsExtracted: number;
    sampleDetails: Array<{
      index: number;
      title: string;
      time: string;
      summary: string;
      contentPreview: string;
      contentLength: number;
      commentCount?: string;
      extractedCommentsCount: number;
      commentsPreview?: string;
      paywallHint: boolean;
    }>;
  }> {
    const { runId, detailRule, onProgress } = params;
    if (!this.state || this.state.runId !== runId || this.state.rows.length === 0) {
      return {
        completedCount: 0,
        totalTargets: 0,
        linkFieldKey: null,
        columns: this.state?.columns || [],
        rows: this.state?.rows || [],
        draftPlugin: this.state?.draftPlugin,
        totalCommentsExtracted: 0,
        sampleDetails: [],
      };
    }

    const settings = localStore.getSettings();
    const baseUrl = this.state.url || this.browserEngine.getCurrentUrl() || '';
    const resolvedLinkKey = detectLinkFieldKey(
      this.state.columns,
      this.state.rows,
      params.linkFieldKey || detailRule.linkFieldKey,
      baseUrl
    );

    if (!resolvedLinkKey) {
      this.pushStep(runId, 'warning', '未找到详情页链接列，跳过批量正文采集');
      return {
        completedCount: 0,
        totalTargets: 0,
        linkFieldKey: null,
        columns: this.state.columns,
        rows: this.state.rows,
        draftPlugin: this.state.draftPlugin,
        totalCommentsExtracted: 0,
        sampleDetails: [],
      };
    }

    const maxItems = Math.max(
      1,
      Math.min(30, params.maxItems ?? detailRule.maxItems ?? Math.min(15, this.state.rows.length))
    );
    const targets: Array<{ rowIndex: number; detailUrl: string }> = [];
    for (let i = 0; i < this.state.rows.length && targets.length < maxItems; i++) {
      const url = resolveDetailUrl(this.state.rows[i]?.[resolvedLinkKey], baseUrl);
      if (url) targets.push({ rowIndex: i, detailUrl: url });
    }

    const wantSummary = Boolean(
      params.wantSummary ?? detailRule.wantSummary ?? detailRule.extract?.summarySelector
    );
    const wantComments = Boolean(
      params.wantComments ?? detailRule.wantComments ?? detailRule.extract?.comments?.enabled
    );
    const activeExtract: PluginDetailRule['extract'] = { ...(detailRule.extract || {}) };
    if (wantComments && !activeExtract.comments) {
      activeExtract.comments = { enabled: true };
    }
    const activePreActions: PluginPreAction[] = Array.isArray(detailRule.preActions)
      ? [...detailRule.preActions]
      : [];
    const delayMsMin = detailRule.delayMsMin ?? settings.delayMsMin ?? 1000;
    const delayMsMax = detailRule.delayMsMax ?? settings.delayMsMax ?? 2000;

    // Ensure columns include publishedAt/author (if selectors provided), summary, content, and comments
    if (
      activeExtract.dateSelector &&
      !this.state.columns.some(
        (c) =>
          /^(date|publishedAt|publishTime|publish_time|time|发布时间|时间|日期)$/i.test(c.key) ||
          /时间|日期/.test(c.label)
      )
    ) {
      const nextCols = [...this.state.columns];
      const cIdx = nextCols.findIndex((c) => c.key === 'summary' || c.key === 'content');
      if (cIdx >= 0) nextCols.splice(cIdx, 0, { key: 'publishedAt', label: '发布时间' });
      else nextCols.push({ key: 'publishedAt', label: '发布时间' });
      this.state.columns = nextCols;
    }
    if (
      activeExtract.authorSelector &&
      !this.state.columns.some(
        (c) => /^(author|writer|creator|作者)$/i.test(c.key) || /作者/.test(c.label)
      )
    ) {
      const nextCols = [...this.state.columns];
      const cIdx = nextCols.findIndex((c) => c.key === 'summary' || c.key === 'content');
      if (cIdx >= 0) nextCols.splice(cIdx, 0, { key: 'author', label: '作者' });
      else nextCols.push({ key: 'author', label: '作者' });
      this.state.columns = nextCols;
    }
    if (wantSummary && !this.state.columns.some((c) => c.key === 'summary')) {
      const cIdx = this.state.columns.findIndex((c) => c.key === 'content');
      const nextCols = [...this.state.columns];
      if (cIdx >= 0) nextCols.splice(cIdx, 0, { key: 'summary', label: '摘要' });
      else nextCols.push({ key: 'summary', label: '摘要' });
      this.state.columns = nextCols;
    }
    if (!this.state.columns.some((c) => c.key === 'content')) {
      this.state.columns = [...this.state.columns, { key: 'content', label: '正文内容' }];
    }
    if (wantComments) {
      if (!this.state.columns.some((c) => c.key === 'commentCount')) {
        this.state.columns = [...this.state.columns, { key: 'commentCount', label: '评论数' }];
      }
      if (!this.state.columns.some((c) => c.key === 'comments')) {
        this.state.columns = [...this.state.columns, { key: 'comments', label: '评论内容' }];
      }
    }

    this.state.detailProgress = { current: 0, total: targets.length };
    this.setVeil('detail', '抓取文章正文', `0 / ${targets.length}`, 'plugin');
    this.emitState();

    let completedCount = 0;
    let totalCommentsExtracted = 0;
    let firstBrowserPlainLen = 0;
    const sampleDetails: Array<{
      index: number;
      title: string;
      time: string;
      summary: string;
      contentPreview: string;
      contentLength: number;
      commentCount?: string;
      extractedCommentsCount: number;
      commentsPreview?: string;
      paywallHint: boolean;
    }> = [];

    const recordSample = (
      rowIndex: number,
      updatedRow: Record<string, string>,
      det: {
        title: string;
        publishedAt?: string;
        content: string;
        commentCount?: string;
        comments?: Array<{ content: string }>;
        commentsText?: string;
        paywallHint?: boolean;
      }
    ) => {
      if (sampleDetails.length >= 3 || !this.state) return;
      const timeCol = this.state.columns.find((c) =>
        /^(date|publishedAt|publishTime|time|发布时间|时间|日期)$/i.test(c.key)
      );
      sampleDetails.push({
        index: rowIndex,
        title: updatedRow.title || det.title || '',
        time: (timeCol ? updatedRow[timeCol.key] : '') || det.publishedAt || '',
        summary: (updatedRow.summary || '').slice(0, 160),
        contentPreview: (det.content || '').slice(0, 180),
        contentLength: (det.content || '').length,
        ...(wantComments
          ? {
              commentCount: det.commentCount || updatedRow.commentCount,
              extractedCommentsCount: det.comments?.length || 0,
              commentsPreview: (det.commentsText || updatedRow.comments || '').slice(0, 260),
            }
          : { extractedCommentsCount: 0 }),
        paywallHint: Boolean(det.paywallHint),
      });
    };

    // Step 1: Extract article #0 (usually already open in L3 Real Browser!)
    if (targets.length > 0 && (await this.waitIfPaused(runId)) && this.state?.runId === runId) {
      const first = targets[0];
      this.state.activeTier = 'browser_real';
      this.state.detailProgress = { current: 1, total: targets.length };
      this.emitState();
      onProgress?.(1, targets.length, this.state.rows[first.rowIndex]?.title);

      try {
        const curLive = this.browserEngine.getCurrentUrl();
        const normalizeUrlKey = (u: string) => {
          try {
            const parsed = new URL(u);
            const segs = parsed.pathname.split('/').filter(Boolean);
            const last = segs[segs.length - 1] || '';
            if (/^[a-f0-9]{16,}$/i.test(last)) {
              return `${parsed.origin}/id/${last.toLowerCase()}`;
            }
            return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}${parsed.search}`;
          } catch {
            return (u || '').split('#')[0].replace(/\/+$/, '');
          }
        };
        const alreadyOnArticle =
          Boolean(curLive) && normalizeUrlKey(curLive) === normalizeUrlKey(first.detailUrl);
        if (!alreadyOnArticle) {
          await this.browserEngine.navigate(first.detailUrl, 20_000);
          if (!this.isRunCancelled(runId)) {
            await this.browserEngine.smoothScroll(1, true);
          }
        }

        if (!this.isRunCancelled(runId)) {
          const detailRes = await this.browserEngine.extractDetailArticle(activeExtract, {
            preActions: activePreActions,
            wantSummary,
            wantComments,
          });
          if (!this.isRunCancelled(runId) && this.state?.runId === runId) {
            if (!activeExtract.contentSelector && detailRes.usedSelector) {
              activeExtract.contentSelector = detailRes.usedSelector;
            }
            if (!activeExtract.summarySelector && detailRes.usedSummarySelector) {
              activeExtract.summarySelector = detailRes.usedSummarySelector;
            }
            if (wantComments) {
              activeExtract.comments = {
                enabled: true,
                ...(activeExtract.comments || {}),
                containerSelector:
                  activeExtract.comments?.containerSelector || detailRes.usedCommentsSelector,
                itemSelector:
                  activeExtract.comments?.itemSelector || detailRes.usedCommentItemSelector,
                scrollContainerSelector:
                  activeExtract.comments?.scrollContainerSelector ||
                  detailRes.usedCommentScrollSelector,
              };
            }
            firstBrowserPlainLen = detailRes.content.replace(/\s+/g, '').length;
            totalCommentsExtracted += detailRes.comments?.length || 0;
            this.detailBenchHintByRun.set(runId, {
              sampleDetailUrl: first.detailUrl,
              browserDetailPlainLen: firstBrowserPlainLen,
            });
            const updatedRow = this.commitDetailFieldsToRow(
              first.rowIndex,
              detailRes,
              activeExtract,
              wantComments
            );
            completedCount++;
            recordSample(first.rowIndex, updatedRow, detailRes);
            this.pushStep(
              runId,
              detailRes.paywallHint ? 'warning' : 'success',
              `详情 1/${targets.length} 提取完成（L3 浏览器 · 0 Token）`,
              `${detailRes.summary ? `摘要 ${detailRes.summary.length} 字 · ` : ''}正文 ${detailRes.content.length} 字${
                wantComments ? ` · 评论 ${detailRes.comments?.length || 0} 条` : ''
              }`
            );
          }
        }
      } catch (err) {
        this.pushStep(
          runId,
          'warning',
          `第 1/${targets.length} 篇详情加载失败，已跳过`,
          err instanceof Error ? err.message : String(err)
        );
      }
    }

    // Step 2: Quick 1-shot L1 probe on article #0 (skipped when wantComments requires real browser scroll/expand)
    const remainingTargets = targets.slice(1);
    let useL1ForRemaining = false;
    if (
      !wantComments &&
      remainingTargets.length > 0 &&
      !this.isRunCancelled(runId) &&
      this.state?.runId === runId
    ) {
      const probeRes = await fetchHtmlWithSession(
        targets[0].detailUrl,
        5000,
        this.browserEngine.getUserAgent()
      );
      if (probeRes.ok) {
        const probeDet = extractDetailFromHtml(
          probeRes.html,
          probeRes.finalUrl,
          activeExtract,
          wantSummary
        );
        const minPlain = Math.min(450, Math.max(150, Math.floor(firstBrowserPlainLen * 0.55)));
        const summaryOk = !wantSummary || Boolean(probeDet.summary && probeDet.summary.length >= 15);
        if (probeDet.plainLength >= minPlain && summaryOk) {
          useL1ForRemaining = true;
          this.state.activeTier = 'http_fast';
          this.pushStep(
            runId,
            'info',
            `详情 L1 极速探测通过（${probeRes.latencyMs}ms），剩余 ${remainingTargets.length} 篇切换 L1 2 并发极速提取（0 Token）`
          );
        }
      }
    }

    if (useL1ForRemaining && remainingTargets.length > 0 && !this.isRunCancelled(runId)) {
      const l1Batch = await this.runL1DetailBatchWithEscalation({
        runId,
        targets: remainingTargets,
        linkFieldKey: resolvedLinkKey,
        startProgressOffset: 1,
        totalTargets: targets.length,
        activeExtract,
        activePreActions,
        wantSummary,
        delayMsMin,
        delayMsMax,
        autoEscalate: true,
        onProgress,
        onSample: recordSample,
      });
      completedCount += l1Batch.completedCount;
    } else {
      for (let idx = 0; idx < remainingTargets.length; idx++) {
        if (!(await this.waitIfPaused(runId))) break;
        if (!this.state || this.state.runId !== runId) break;

        await sleep(randomBetween(delayMsMin, delayMsMax));
        if (!(await this.waitIfPaused(runId))) break;

        const { rowIndex, detailUrl } = remainingTargets[idx];
        const progressNum = idx + 2;
        this.state.detailProgress = { current: progressNum, total: targets.length };
        this.emitState();
        this.setVeil('detail', '抓取文章正文', `${progressNum} / ${targets.length}`, 'plugin');
        onProgress?.(progressNum, targets.length, this.state.rows[rowIndex]?.title);

        try {
          await this.browserEngine.navigate(detailUrl, 20_000);
          if (this.isRunCancelled(runId)) break;
          await this.browserEngine.smoothScroll(1, true);
          if (this.isRunCancelled(runId)) break;

          const detailRes = await this.browserEngine.extractDetailArticle(activeExtract, {
            preActions: activePreActions,
            wantSummary,
            wantComments,
          });
          if (this.isRunCancelled(runId) || !this.state || this.state.runId !== runId) break;

          if (!activeExtract.contentSelector && detailRes.usedSelector) {
            activeExtract.contentSelector = detailRes.usedSelector;
          }
          if (!activeExtract.summarySelector && detailRes.usedSummarySelector) {
            activeExtract.summarySelector = detailRes.usedSummarySelector;
          }
          if (wantComments) {
            activeExtract.comments = {
              enabled: true,
              ...(activeExtract.comments || {}),
              containerSelector:
                activeExtract.comments?.containerSelector || detailRes.usedCommentsSelector,
              itemSelector:
                activeExtract.comments?.itemSelector || detailRes.usedCommentItemSelector,
              scrollContainerSelector:
                activeExtract.comments?.scrollContainerSelector ||
                detailRes.usedCommentScrollSelector,
            };
          }

          totalCommentsExtracted += detailRes.comments?.length || 0;
          const updatedRow = this.commitDetailFieldsToRow(
            rowIndex,
            detailRes,
            activeExtract,
            wantComments
          );
          completedCount++;
          recordSample(rowIndex, updatedRow, detailRes);

          this.pushStep(
            runId,
            detailRes.paywallHint ? 'warning' : 'success',
            `详情 ${progressNum}/${targets.length} 提取完成（L3 浏览器 · 0 Token）`,
            `${detailRes.summary ? `摘要 ${detailRes.summary.length} 字 · ` : ''}正文 ${detailRes.content.length} 字${
              wantComments ? ` · 评论 ${detailRes.comments?.length || 0} 条` : ''
            }`
          );
        } catch (err) {
          this.pushStep(
            runId,
            'warning',
            `第 ${progressNum}/${targets.length} 篇详情加载失败，已跳过`,
            err instanceof Error ? err.message : String(err)
          );
        }
      }
    }

    const effectiveDetailRule: PluginDetailRule = {
      enabled: true,
      linkFieldKey: resolvedLinkKey,
      maxItems,
      delayMsMin,
      delayMsMax,
      ...(activePreActions.length > 0 ? { preActions: activePreActions } : {}),
      ...(wantSummary ? { wantSummary: true } : {}),
      ...(wantComments ? { wantComments: true } : {}),
      extract: activeExtract,
    };

    if (this.state && this.state.runId === runId && this.state.draftPlugin) {
      const candidate: WebHarvesterPlugin = {
        ...this.state.draftPlugin,
        detail: effectiveDetailRule,
        tags: Array.from(
          new Set([
            ...(this.state.draftPlugin.tags || []),
            '含详情正文',
            ...(wantComments ? ['含评论'] : []),
          ])
        ),
        updatedAt: new Date().toISOString(),
      };
      const validated = validatePluginPackage(candidate);
      this.state.draftPlugin = validated.ok ? validated.plugin : candidate;
      this.emitState();
      this.saveStateToHistory(this.state);
    }

    return {
      completedCount,
      totalTargets: targets.length,
      linkFieldKey: resolvedLinkKey,
      columns: this.state?.columns || [],
      rows: this.state?.rows || [],
      draftPlugin: this.state?.draftPlugin,
      totalCommentsExtracted,
      sampleDetails,
    };
  }

  private async attachExecutionBenchmark(
    runId: string,
    draftPlugin: WebHarvesterPlugin,
    explicitResolvedListUrl?: string
  ): Promise<WebHarvesterPlugin> {
    if (!this.state || this.state.runId !== runId) return draftPlugin;
    const resolvedListUrl =
      explicitResolvedListUrl ||
      this.resolvedListUrlByRun.get(runId) ||
      draftPlugin.execution?.resolvedListUrl ||
      draftPlugin.defaultUrl;

    const benchHint = this.detailBenchHintByRun.get(runId);
    let sampleDetailUrl = benchHint?.sampleDetailUrl;
    if (!sampleDetailUrl && draftPlugin.detail?.enabled && this.state.rows.length > 0) {
      const linkKey = detectLinkFieldKey(
        this.state.columns,
        this.state.rows,
        draftPlugin.detail.linkFieldKey,
        resolvedListUrl
      );
      if (linkKey) {
        sampleDetailUrl =
          resolveDetailUrl(this.state.rows[0]?.[linkKey], resolvedListUrl) || undefined;
      }
    }

    try {
      const profile: PluginExecutionProfile | null = await Promise.race([
        benchmarkPluginTier({
          targetUrl: draftPlugin.defaultUrl,
          resolvedListUrl,
          extract: draftPlugin.extract,
          pagination: draftPlugin.pagination,
          detail: draftPlugin.detail,
          browserRowCount: this.state.rows.length,
          sampleDetailUrl,
          browserDetailPlainLen: benchHint?.browserDetailPlainLen,
          userAgent: this.browserEngine.getUserAgent(),
          timeoutMs: 3500,
        }),
        sleep(4000).then(() => null),
      ]);

      if (!profile) {
        return {
          ...draftPlugin,
          execution: {
            tier: 'auto',
            ...(draftPlugin.detail?.enabled ? { detailTier: 'auto' } : {}),
            ...(resolvedListUrl ? { resolvedListUrl } : {}),
            autoEscalateToBrowser: true,
          },
        };
      }

      const finalProfile: PluginExecutionProfile = profile;

      this.pushStep(
        runId,
        'info',
        '插件执行档位自动定级完成',
        finalProfile.benchmarkNote
      );

      const candidate: WebHarvesterPlugin = {
        ...draftPlugin,
        execution: finalProfile,
        updatedAt: new Date().toISOString(),
      };
      const validated = validatePluginPackage(candidate);
      return validated.ok ? validated.plugin : candidate;
    } catch {
      return draftPlugin;
    }
  }

  async finalizeHarnessRun(
    runId: string,
    status: 'completed' | 'failed' | 'stopped',
    error?: string,
    resolvedListUrl?: string,
    shouldPersistHistory = true
  ): Promise<HarvestRunState | null> {
    if (!this.state || this.state.runId !== runId) return null;

    // Immediately mark run completed & emit so TopBar/Chat stop button never lags behind final reply!
    this.state.status = status;
    this.state.humanReason = undefined;
    this.state.finishedAt = new Date().toISOString();
    if (error) this.state.error = error;
    if (this.activeRunId === runId) {
      this.activeRunId = null;
    }
    this.emitState();

    if (
      shouldPersistHistory &&
      status === 'completed' &&
      this.state.draftPlugin &&
      !this.state.draftPlugin.execution?.benchmarkedAt &&
      this.state.rows.length > 0
    ) {
      this.state.draftPlugin = await this.attachExecutionBenchmark(
        runId,
        this.state.draftPlugin,
        resolvedListUrl
      );
    }

    this.emitState();
    if (
      shouldPersistHistory &&
      (status === 'completed' || (status === 'stopped' && this.state.rows.length > 0)) &&
      (this.state.rows.length > 0 || Boolean(this.state.article?.markdown?.trim()))
    ) {
      this.saveStateToHistory(this.state);
    }
    this.resolvedListUrlByRun.delete(runId);
    this.detailBenchHintByRun.delete(runId);
    if (status === 'completed') {
      const doneProg =
        this.state.pageType === 'article'
          ? '正文已同步'
          : this.state.rows.length > 0
            ? `${this.state.rows.length} 条已同步`
            : undefined;
      this.setVeil('done', '采集完成', doneProg);
    } else {
      this.setVeil('idle');
    }
    return cloneState(this.state);
  }

  private async runLocalPaginationLoop(
    runId: string,
    extract: WebHarvesterPlugin['extract'],
    pagination: PluginPaginationRule,
    collected: Record<string, string>[],
    seenKeys: Set<string>
  ): Promise<void> {
    for (let page = 2; page <= pagination.maxPages; page++) {
      if (!(await this.waitIfPaused(runId))) return;

      this.setVeil('list', '提取列表', `第 ${page} / ${pagination.maxPages} 页`);
      this.pushStep(
        runId,
        'info',
        `正在翻至第 ${page}/${pagination.maxPages} 页（本地 0 Token）...`
      );
      const step = await this.browserEngine.executePaginationStep(pagination, collected.length);
      if (this.isRunCancelled(runId)) return;

      if (!step.moved) {
        this.pushStep(runId, 'info', `翻页结束：${step.reason || '已到达末页'}`);
        break;
      }

      if (!(await this.waitIfPaused(runId))) return;

      const pageRes = await this.browserEngine.executePluginExtract(extract);
      if (this.isRunCancelled(runId) || !this.state || this.state.runId !== runId) return;

      let added = 0;
      for (const row of pageRes.rows) {
        const key = JSON.stringify(row);
        if (!seenKeys.has(key)) {
          seenKeys.add(key);
          collected.push(row);
          added++;
        }
      }

      this.state.currentPage = page;
      this.state.rows = [...collected];

      if (added === 0) {
        this.pushStep(runId, 'info', `第 ${page} 页未发现新增数据，已自动结束翻页`);
        break;
      }

      this.pushStep(
        runId,
        'success',
        `第 ${page} 页提取完成，新增 ${added} 条（累计 ${collected.length} 条 · 0 Token）`
      );
    }
  }

  private buildDraftPlugin(params: {
    siteTitle: string;
    summary: string;
    url: string;
    landedUrl?: string;
    requiresLogin: boolean;
    preActions?: PluginPreAction[];
    extract: WebHarvesterPlugin['extract'];
    pagination: PluginPaginationRule;
    detail?: PluginDetailRule;
    authorName: string;
  }): WebHarvesterPlugin | undefined {
    const now = new Date().toISOString();
    const cleanTitle = (params.siteTitle || '网页采集').trim();
    const pluginName = /采集|插件/.test(cleanTitle) ? cleanTitle : `${cleanTitle} 采集插件`;
    const mergedPreActions: WebHarvesterPlugin['preActions'] = [
      ...(Array.isArray(params.preActions) ? params.preActions : []),
    ];
    if (
      params.extract.pageType === 'list' &&
      params.extract.itemSelector &&
      !mergedPreActions.some((a) => a.type === 'wait_selector')
    ) {
      mergedPreActions.push({
        type: 'wait_selector',
        selector: params.extract.itemSelector,
        optional: true,
      });
    }

    const tags = [
      params.extract.pageType === 'article' ? '文章正文' : '列表采集',
      params.pagination.type !== 'none' ? '自动翻页' : '单页',
      ...(params.extract.rowFilters?.length ? ['智能筛选'] : []),
      ...(params.detail?.enabled ? ['含详情正文'] : []),
      '零Token分享',
    ];

    const cleanTargetUrl = isValidHttpUrl(params.url)
      ? params.url.trim()
      : isValidHttpUrl(params.landedUrl)
        ? params.landedUrl!.trim()
        : normalizeTargetUrl(params.url);

    const rawPatterns: string[] = [];
    if (isValidHttpUrl(cleanTargetUrl)) {
      rawPatterns.push(deriveUrlPattern(cleanTargetUrl));
    }
    // NEVER merge a cross-domain browser URL (e.g. previous tab like quotes.toscrape.com) into urlPatterns!
    if (
      params.landedUrl &&
      isValidHttpUrl(params.landedUrl) &&
      isValidHttpUrl(cleanTargetUrl) &&
      isSameSiteUrl(cleanTargetUrl, params.landedUrl)
    ) {
      rawPatterns.push(deriveUrlPattern(params.landedUrl));
    }
    const cleanPatterns = sanitizeUrlPatterns(rawPatterns, cleanTargetUrl, true);

    const candidate: WebHarvesterPlugin = {
      schemaVersion: '1.0',
      kind: 'webharvester-plugin',
      id: `plugin-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      name: pluginName,
      version: '1.0.0',
      author: params.authorName,
      description:
        params.summary || `针对 ${deriveUrlPattern(cleanTargetUrl)} 的零 Token 自动化采集插件`,
      tags,
      defaultUrl: isValidHttpUrl(cleanTargetUrl) ? cleanTargetUrl : '',
      urlPatterns: cleanPatterns,
      requiresLogin: params.requiresLogin,
      preActions: mergedPreActions,
      extract: params.extract,
      pagination: params.pagination,
      detail: params.detail,
      policy: {
        zeroTokenMode: true,
        allowAiSelfHeal: true,
      },
      createdAt: now,
      updatedAt: now,
      builtin: false,
    };

    const validated = validatePluginPackage(candidate);
    return validated.ok ? validated.plugin : undefined;
  }

  private completeRun(runId: string, draftPlugin?: WebHarvesterPlugin): void {
    if (this.isRunCancelled(runId) || !this.state || this.state.runId !== runId) return;
    this.state.status = 'completed';
    this.state.humanReason = undefined;
    this.state.draftPlugin = draftPlugin;
    this.state.finishedAt = new Date().toISOString();

    const detailFilledCount = this.state.rows.filter(
      (r) => (r.content || '').trim().length > 0
    ).length;

    const summaryDetail =
      this.state.pageType === 'article'
        ? `已提取完整 Markdown 正文 · 总消耗 ${this.state.tokenUsage.totalTokens} Tokens`
        : detailFilledCount > 0
          ? `共采集 ${this.state.rows.length} 条记录（其中 ${detailFilledCount} 篇含详情正文） · 总消耗 ${this.state.tokenUsage.totalTokens} Tokens`
          : `共采集 ${this.state.currentPage} 页、${this.state.rows.length} 条记录 · 总消耗 ${this.state.tokenUsage.totalTokens} Tokens`;

    this.pushStep(
      runId,
      'success',
      '采集任务全部完成！可导出数据或一键打包为零 Token 插件',
      summaryDetail
    );
    this.saveStateToHistory(this.state);
    const doneProg =
      this.state.pageType === 'article'
        ? '正文已同步'
        : this.state.rows.length > 0
          ? `${this.state.rows.length} 条已同步`
          : undefined;
    this.setVeil('done', '采集完成', doneProg);
  }

  private failRun(runId: string, err: unknown): void {
    if (this.isRunCancelled(runId) || !this.state || this.state.runId !== runId) return;
    const message = err instanceof Error ? err.message : String(err);
    this.state.status = 'failed';
    this.state.humanReason = undefined;
    this.state.error = message;
    this.state.finishedAt = new Date().toISOString();
    this.pushStep(runId, 'error', '采集未能完成', message);
    this.setVeil('idle');
  }

  private saveStateToHistory(state: HarvestRunState): void {
    const title =
      state.article?.title ||
      state.draftPlugin?.name ||
      state.pluginName ||
      this.browserEngine.getCurrentTitle() ||
      state.url;

    const existingHist = localStore.getHistory().find((h) => h.runId === state.runId);
    const item: HarvestHistoryItem = {
      runId: state.runId,
      url: state.url,
      prompt: state.prompt,
      mode: state.mode,
      pluginName: state.pluginName,
      pageType: state.pageType,
      rowCount: state.rows.length,
      title,
      tokenUsage: { ...state.tokenUsage },
      startedAt: state.startedAt,
      finishedAt: state.finishedAt,
      columns: state.columns,
      rows: state.rows,
      ...(state.refinedNote || existingHist?.refinedNote
        ? { refinedNote: state.refinedNote || existingHist?.refinedNote }
        : {}),
      ...(state.originalSnapshot || existingHist?.originalSnapshot
        ? { originalSnapshot: state.originalSnapshot || existingHist?.originalSnapshot }
        : {}),
      article: state.article,
      draftPlugin: state.draftPlugin,
    };

    try {
      localStore.addHistory(item);
    } catch {
      // Ignore history persistence error
    }
  }
}

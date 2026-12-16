import { app, BrowserWindow, Notification } from 'electron';
import crypto from 'node:crypto';
import type {
  BrowserBounds,
  BrowserState,
  BrowserTabAgentStatus,
  BrowserTabInfo,
  BrowserTabsState,
  WorkspaceSyncPayload,
} from '@shared/types';
import { IPC_CHANNELS } from '@shared/ipc';
import { isSameSiteUrl, isValidHttpUrl } from '@shared/pluginSchema';
import { BrowserEngine, normalizeTargetUrl } from './browserEngine';

const MAX_BROWSER_TABS = 10;

interface ManagedTab {
  id: string;
  engine: BrowserEngine;
  isMain: boolean;
  createdAt: number;
  agentStatus: BrowserTabAgentStatus;
  agentLabel?: string;
  agentStage?: string;
  humanReason?: string;
  rowCount?: number;
  detailCount?: number;
  runId?: string;
  abortController: AbortController | null;
  resumeResolver: ((resumed: boolean) => void) | null;
  reminderTimer: ReturnType<typeof setInterval> | null;
  bounceId: number | null;
}

export interface CreateTabOptions {
  url?: string;
  label?: string;
  activate?: boolean;
  agentStatus?: BrowserTabAgentStatus;
  agentStage?: string;
  awaitNavigate?: boolean;
}

export type TabAgentMetaPatch = Partial<
  Pick<
    BrowserTabInfo,
    | 'agentStatus'
    | 'agentLabel'
    | 'agentStage'
    | 'humanReason'
    | 'rowCount'
    | 'detailCount'
    | 'runId'
  >
>;

export class BrowserTabManager {
  private win: BrowserWindow | null = null;
  private tabs: ManagedTab[] = [];
  private activeTabId = 'main_stage';
  private cachedBounds: BrowserBounds = { x: 0, y: 88, width: 1080, height: 720 };
  private stageVisible = false;
  private readonly mainEngineListeners = new Set<(engine: BrowserEngine) => void>();

  constructor(mainEngine?: BrowserEngine) {
    const engine = mainEngine || new BrowserEngine();
    this.tabs.push(this.makeManagedTab('main_stage', engine, true));
    this.activeTabId = 'main_stage';
  }

  private makeManagedTab(id: string, engine: BrowserEngine, isMain: boolean): ManagedTab {
    return {
      id,
      engine,
      isMain,
      createdAt: Date.now(),
      agentStatus: 'idle',
      abortController: null,
      resumeResolver: null,
      reminderTimer: null,
      bounceId: null,
    };
  }

  onMainEngineChanged(cb: (engine: BrowserEngine) => void): () => void {
    this.mainEngineListeners.add(cb);
    return () => {
      this.mainEngineListeners.delete(cb);
    };
  }

  attachWindow(win: BrowserWindow): void {
    this.win = win;
    const mainTab = this.tabs[0];
    if (mainTab) {
      mainTab.engine.attach(win, {
        webviewId: mainTab.id,
        emitWindowEvents: true,
        manageWindowClose: false,
        onStateChange: () => {
          this.emitTabsState();
        },
      });
      mainTab.engine.setBounds(this.cachedBounds);
      mainTab.engine.setVisible(this.stageVisible);
    }

    win.on('closed', () => {
      this.destroyAll();
    });

    this.emitTabsState();
  }

  private findTab(tabId: string): ManagedTab | undefined {
    return this.tabs.find((t) => t.id === tabId);
  }

  private getActiveManagedTab(): ManagedTab {
    return this.findTab(this.activeTabId) || this.tabs[0];
  }

  getActiveTabId(): string {
    return this.getActiveManagedTab()?.id || 'main_stage';
  }

  getMainEngine(): BrowserEngine {
    const mainTab = this.tabs.find((t) => t.isMain) || this.tabs[0];
    return mainTab.engine;
  }

  getActiveEngine(): BrowserEngine {
    return this.getActiveManagedTab().engine;
  }

  /**
   * Returns an engine suitable for single-page interactive commands:
   * uses the currently active tab if idle/completed/failed, otherwise falls back to main engine
   * so we never clobber an active parallel sub-agent tab.
   */
  getInteractiveEngineForChat(): BrowserEngine {
    const active = this.getActiveManagedTab();
    if (active && active.agentStatus !== 'running' && active.agentStatus !== 'paused_human') {
      return active.engine;
    }
    return this.getMainEngine();
  }

  getTabEngine(tabId: string): BrowserEngine | null {
    return this.findTab(tabId)?.engine || null;
  }

  getTabInfo(tabId: string): BrowserTabInfo | null {
    const tab = this.findTab(tabId);
    return tab ? this.serializeTab(tab) : null;
  }

  /**
   * Clears stale completed/failed agent metadata when the user manually navigates
   * an existing tab to a different site via the address bar.
   */
  clearStaleTabMetaOnManualNavigate(tabId: string, targetUrl: string): void {
    const tab = this.findTab(tabId);
    if (!tab) return;
    if (tab.agentStatus === 'running' || tab.agentStatus === 'paused_human') return;
    const prevUrl = (tab.engine.getCurrentUrl() || '').trim();
    const normTarget = normalizeTargetUrl(targetUrl);
    const sameSite =
      isValidHttpUrl(prevUrl) &&
      isValidHttpUrl(normTarget) &&
      isSameSiteUrl(prevUrl, normTarget);
    if (!sameSite && (tab.agentStatus !== 'idle' || tab.agentLabel || typeof tab.rowCount === 'number')) {
      tab.agentStatus = 'idle';
      tab.agentLabel = undefined;
      tab.agentStage = undefined;
      tab.humanReason = undefined;
      tab.rowCount = undefined;
      tab.detailCount = undefined;
      tab.runId = undefined;
      this.emitTabsState();
    }
  }

  /**
   * Resolves the proper in-app tab for a Coordinator Agent `navigate(url)` call so
   * retrying a failed parallel site (e.g. Tab 3 Xiaohongshu -> fallback tophub.today)
   * NEVER hijacks or overwrites a completed sibling tab (e.g. Tab 1 Weibo [10条])!
   */
  async resolveTabForCoordinatorNavigate(params: {
    targetUrl: string;
    preferredTabId?: string;
    currentTabId?: string;
    protectedCompletedTabIds?: string[];
    failedParallelTabIds?: string[];
  }): Promise<{ tabId: string; engine: BrowserEngine; switched: boolean }> {
    const normTarget = normalizeTargetUrl(params.targetUrl);
    const protectedSet = new Set(params.protectedCompletedTabIds || []);
    const failedIds = params.failedParallelTabIds || [];
    const currentId = params.currentTabId || this.getActiveTabId();

    const isBusy = (t: ManagedTab) =>
      t.agentStatus === 'running' || t.agentStatus === 'paused_human';

    const finishWith = (tab: ManagedTab): { tabId: string; engine: BrowserEngine; switched: boolean } => {
      const switched = tab.id !== currentId || tab.id !== this.activeTabId;
      // Clear stale completed metadata when navigating an unrelated non-protected tab to a different site
      const prevUrl = (tab.engine.getCurrentUrl() || '').trim();
      const sameSite =
        isValidHttpUrl(prevUrl) &&
        isValidHttpUrl(normTarget) &&
        isSameSiteUrl(prevUrl, normTarget);
      if (tab.agentStatus === 'completed' && !sameSite) {
        tab.agentStatus = 'idle';
        tab.agentLabel = undefined;
        tab.agentStage = undefined;
        tab.rowCount = undefined;
        tab.detailCount = undefined;
        tab.runId = undefined;
      }
      this.switchTab(tab.id);
      return { tabId: tab.id, engine: tab.engine, switched };
    };

    // 1. Explicit tab_id passed by Coordinator
    if (params.preferredTabId) {
      const explicit = this.findTab(params.preferredTabId);
      if (explicit && !isBusy(explicit)) {
        return finishWith(explicit);
      }
    }

    const currentTab = this.findTab(currentId) || this.getActiveManagedTab();
    const curUrl = (currentTab?.engine.getCurrentUrl() || '').trim();
    const curSameSite =
      isValidHttpUrl(curUrl) &&
      isValidHttpUrl(normTarget) &&
      isSameSiteUrl(curUrl, normTarget);

    // Protect any completed sibling tab in a multi-tab workspace (especially after run_parallel_harvest!)
    const currentIsProtectedCompleted = Boolean(
      currentTab &&
        (protectedSet.has(currentTab.id) ||
          (this.tabs.length > 1 && currentTab.agentStatus === 'completed' && !curSameSite))
    );

    if (currentIsProtectedCompleted || (currentTab && isBusy(currentTab))) {
      // 2a. Prefer a failed parallel tab whose site already matches targetUrl
      const sameSiteFailed = failedIds
        .map((id) => this.findTab(id))
        .find(
          (t): t is ManagedTab =>
            Boolean(
              t &&
                !isBusy(t) &&
                isValidHttpUrl(t.engine.getCurrentUrl()) &&
                isValidHttpUrl(normTarget) &&
                isSameSiteUrl(t.engine.getCurrentUrl(), normTarget)
            )
        );
      if (sameSiteFailed) {
        return finishWith(sameSiteFailed);
      }

      // 2b. Else prefer the first available failed parallel tab from this turn (e.g. retrying XHS via fallback site!)
      const anyFailed = failedIds
        .map((id) => this.findTab(id))
        .find((t): t is ManagedTab => Boolean(t && !isBusy(t)));
      if (anyFailed) {
        return finishWith(anyFailed);
      }

      // 2c. Else reuse an existing non-protected same-site tab if present
      const sameSiteTab = this.tabs.find(
        (t) =>
          !protectedSet.has(t.id) &&
          !isBusy(t) &&
          isValidHttpUrl(t.engine.getCurrentUrl()) &&
          isValidHttpUrl(normTarget) &&
          isSameSiteUrl(t.engine.getCurrentUrl(), normTarget)
      );
      if (sameSiteTab) {
        return finishWith(sameSiteTab);
      }

      // 2d. Otherwise open a clean new tab so completed sibling tabs remain 100% untouched!
      const created = await this.createTab({ activate: true });
      const createdTab = this.findTab(created.tabId)!;
      return { tabId: createdTab.id, engine: createdTab.engine, switched: true };
    }

    if (currentTab) {
      return finishWith(currentTab);
    }

    const fallback = await this.createTab({ activate: true });
    return { tabId: fallback.tabId, engine: fallback.engine, switched: true };
  }

  getBrowserState(): BrowserState {
    return this.getActiveEngine().getState();
  }

  private serializeTab(tab: ManagedTab): BrowserTabInfo {
    const st = tab.engine.getState();
    return {
      id: tab.id,
      title: st.title || '',
      url: st.url || '',
      isLoading: Boolean(st.isLoading),
      canGoBack: Boolean(st.canGoBack),
      canGoForward: Boolean(st.canGoForward),
      zoomFactor: st.zoomFactor || 1,
      isMain: tab.isMain,
      isActive: tab.id === this.activeTabId,
      agentStatus: tab.agentStatus,
      ...(tab.agentLabel ? { agentLabel: tab.agentLabel } : {}),
      ...(tab.agentStage ? { agentStage: tab.agentStage } : {}),
      ...(tab.humanReason ? { humanReason: tab.humanReason } : {}),
      ...(typeof tab.rowCount === 'number' ? { rowCount: tab.rowCount } : {}),
      ...(typeof tab.detailCount === 'number' ? { detailCount: tab.detailCount } : {}),
      ...(tab.runId ? { runId: tab.runId } : {}),
    };
  }

  getTabsState(): BrowserTabsState {
    return {
      activeTabId: this.getActiveTabId(),
      tabs: this.tabs.map((t) => this.serializeTab(t)),
    };
  }

  emitTabsState(): void {
    if (this.win && !this.win.isDestroyed()) {
      this.win.webContents.send(IPC_CHANNELS.BROWSER_TABS_EVENT, this.getTabsState());
    }
  }

  private emitActiveBrowserState(): void {
    if (this.win && !this.win.isDestroyed()) {
      this.win.webContents.send(IPC_CHANNELS.BROWSER_STATE_EVENT, this.getBrowserState());
    }
  }

  private emitWorkspaceSync(payload: WorkspaceSyncPayload): void {
    if (this.win && !this.win.isDestroyed()) {
      this.win.webContents.send(IPC_CHANNELS.WORKSPACE_SYNC_EVENT, payload);
    }
  }

  setBounds(bounds: BrowserBounds): void {
    const clean: BrowserBounds = {
      x: Math.max(0, Math.round(bounds.x || 0)),
      y: Math.max(0, Math.round(bounds.y || 0)),
      width: Math.max(0, Math.round(bounds.width || 0)),
      height: Math.max(0, Math.round(bounds.height || 0)),
    };
    if (clean.width >= 60 && clean.height >= 60) {
      this.cachedBounds = clean;
      for (const tab of this.tabs) {
        tab.engine.setBounds(clean);
      }
    }
  }

  setVisible(visible: boolean): void {
    this.stageVisible = Boolean(visible);
    for (const tab of this.tabs) {
      if (tab.id === this.activeTabId) {
        if (this.stageVisible) {
          tab.engine.setBounds(this.cachedBounds);
        }
        tab.engine.setVisible(this.stageVisible);
      } else {
        tab.engine.setVisible(false);
      }
    }
  }

  /**
   * Prunes oldest idle/completed/failed non-active tab if we hit MAX_BROWSER_TABS.
   */
  private pruneIfAtCapacity(): void {
    while (this.tabs.length >= MAX_BROWSER_TABS) {
      const candidate =
        this.tabs.find(
          (t) =>
            t.id !== this.activeTabId &&
            !t.isMain &&
            (t.agentStatus === 'idle' ||
              t.agentStatus === 'completed' ||
              t.agentStatus === 'failed')
        ) ||
        this.tabs.find((t) => t.id !== this.activeTabId && !t.isMain);
      if (!candidate) break;
      this.abortTabAgent(candidate);
      this.tabs = this.tabs.filter((t) => t.id !== candidate.id);
      try {
        candidate.engine.destroy();
      } catch {
        // Ignore teardown errors
      }
    }
  }

  async createTab(
    opts: CreateTabOptions = {}
  ): Promise<{ tabId: string; engine: BrowserEngine; state: BrowserTabsState }> {
    this.pruneIfAtCapacity();

    const id = `tab_${crypto.randomBytes(4).toString('hex')}`;
    const engine = new BrowserEngine();
    const managed = this.makeManagedTab(id, engine, false);
    if (opts.label) managed.agentLabel = opts.label;
    if (opts.agentStatus) managed.agentStatus = opts.agentStatus;
    if (opts.agentStage) managed.agentStage = opts.agentStage;

    if (this.win && !this.win.isDestroyed()) {
      engine.attach(this.win, {
        webviewId: id,
        emitWindowEvents: false,
        manageWindowClose: false,
        onStateChange: () => {
          this.emitTabsState();
        },
      });
      engine.setBounds(this.cachedBounds);
      engine.setVisible(false);
    }

    this.tabs.push(managed);

    const shouldActivate = opts.activate !== false;
    if (shouldActivate) {
      this.switchTab(id);
    } else {
      this.emitTabsState();
    }

    const rawUrl = (opts.url || '').trim();
    if (rawUrl && !/^about:/i.test(rawUrl)) {
      const normalized = normalizeTargetUrl(rawUrl);
      if (normalized) {
        if (opts.awaitNavigate) {
          await engine.navigate(normalized).catch(() => {});
        } else {
          void engine.navigate(normalized).catch(() => {});
        }
      }
    }

    return { tabId: id, engine, state: this.getTabsState() };
  }

  /**
   * Acquires an in-app tab for a parallel sub-agent:
   * 1. If preferredTabId exists and is not busy, reuses it.
   * 2. Else if reuseBlankMain is true and main tab is idle + blank (about:blank / empty), reuses main tab
   *    so starting a 4-site fleet from fresh launch produces exactly 4 clean tabs with zero orphan blank tab.
   * 3. Otherwise creates a brand-new tab attached inside main_win.
   */
  async acquireTabForAgent(opts: {
    preferredTabId?: string;
    label?: string;
    activate?: boolean;
    reuseBlankMain?: boolean;
  }): Promise<{ tabId: string; engine: BrowserEngine; reused: boolean }> {
    if (opts.preferredTabId) {
      const existing = this.findTab(opts.preferredTabId);
      if (existing && existing.agentStatus !== 'running' && existing.agentStatus !== 'paused_human') {
        existing.agentStatus = 'running';
        existing.agentLabel = opts.label || existing.agentLabel;
        existing.agentStage = '准备采集...';
        existing.humanReason = undefined;
        existing.rowCount = 0;
        existing.detailCount = 0;
        existing.runId = undefined;
        if (opts.activate) {
          this.switchTab(existing.id);
        } else {
          this.emitTabsState();
        }
        return { tabId: existing.id, engine: existing.engine, reused: true };
      }
    }

    if (opts.reuseBlankMain) {
      const mainTab = this.tabs.find((t) => t.isMain);
      const mainUrl = (mainTab?.engine.getCurrentUrl() || '').trim();
      const isBlank = !mainUrl || mainUrl === 'about:blank';
      if (
        mainTab &&
        isBlank &&
        mainTab.agentStatus === 'idle' &&
        !mainTab.abortController
      ) {
        mainTab.agentStatus = 'running';
        mainTab.agentLabel = opts.label;
        mainTab.agentStage = '准备采集...';
        mainTab.humanReason = undefined;
        mainTab.rowCount = 0;
        mainTab.detailCount = 0;
        mainTab.runId = undefined;
        if (opts.activate) {
          this.switchTab(mainTab.id);
        } else {
          this.emitTabsState();
        }
        return { tabId: mainTab.id, engine: mainTab.engine, reused: true };
      }
    }

    const created = await this.createTab({
      label: opts.label,
      activate: Boolean(opts.activate),
      agentStatus: 'running',
      agentStage: '准备采集...',
    });
    return { tabId: created.tabId, engine: created.engine, reused: false };
  }

  switchTab(tabId: string): BrowserTabsState {
    const target = this.findTab(tabId);
    if (!target) {
      return this.getTabsState();
    }

    this.activeTabId = target.id;
    for (const tab of this.tabs) {
      const isTarget = tab.id === target.id;
      tab.engine.setEmitWindowEvents(isTarget);
      if (!isTarget) {
        tab.engine.setVisible(false);
      }
    }

    target.engine.setBounds(this.cachedBounds);
    target.engine.setVisible(this.stageVisible);

    this.emitTabsState();
    this.emitActiveBrowserState();
    return this.getTabsState();
  }

  private clearTabAttention(tab: ManagedTab): void {
    if (tab.reminderTimer) {
      clearInterval(tab.reminderTimer);
      tab.reminderTimer = null;
    }
    try {
      if (tab.bounceId !== null && app.dock?.cancelBounce) {
        app.dock.cancelBounce(tab.bounceId);
      }
      tab.bounceId = null;
      if (
        this.win &&
        !this.win.isDestroyed() &&
        typeof this.win.flashFrame === 'function' &&
        !this.tabs.some((t) => t.id !== tab.id && t.agentStatus === 'paused_human')
      ) {
        this.win.flashFrame(false);
      }
    } catch {
      // Ignore OS attention cleanup error
    }
  }

  private abortTabAgent(tab: ManagedTab): void {
    this.clearTabAttention(tab);
    if (tab.resumeResolver) {
      const fn = tab.resumeResolver;
      tab.resumeResolver = null;
      fn(false);
    }
    if (tab.abortController) {
      try {
        tab.abortController.abort();
      } catch {
        // Ignore abort error
      }
      tab.abortController = null;
    }
    void tab.engine.setAiVeilState('idle').catch(() => {});
  }

  async closeTab(tabId: string): Promise<BrowserTabsState> {
    const idx = this.tabs.findIndex((t) => t.id === tabId);
    if (idx === -1) return this.getTabsState();

    const tab = this.tabs[idx];
    this.abortTabAgent(tab);

    // Never leave 0 tabs: closing the last tab resets it cleanly to about:blank & idle
    if (this.tabs.length <= 1) {
      tab.agentStatus = 'idle';
      tab.agentLabel = undefined;
      tab.agentStage = undefined;
      tab.humanReason = undefined;
      tab.rowCount = undefined;
      tab.detailCount = undefined;
      tab.runId = undefined;
      void tab.engine.navigate('about:blank').catch(() => {});
      this.emitTabsState();
      this.emitActiveBrowserState();
      return this.getTabsState();
    }

    // Switch cleanly to neighbor before destroying if closing the active tab
    if (this.activeTabId === tab.id) {
      const neighbor = this.tabs[idx - 1] || this.tabs[idx + 1];
      if (neighbor) {
        this.switchTab(neighbor.id);
      }
    }

    const wasMain = tab.isMain;
    this.tabs.splice(idx, 1);

    try {
      tab.engine.destroy();
    } catch {
      // Ignore destroy errors
    }

    if (wasMain && this.tabs.length > 0) {
      this.tabs[0].isMain = true;
      for (const listener of this.mainEngineListeners) {
        try {
          listener(this.tabs[0].engine);
        } catch {
          // Ignore listener error
        }
      }
    }

    this.emitTabsState();
    this.emitActiveBrowserState();
    return this.getTabsState();
  }

  registerTabAbortController(tabId: string, ctrl: AbortController | null): void {
    const tab = this.findTab(tabId);
    if (!tab) return;
    tab.abortController = ctrl;
  }

  updateTabAgentMeta(tabId: string, patch: TabAgentMetaPatch): void {
    const tab = this.findTab(tabId);
    if (!tab) return;
    if (patch.agentStatus !== undefined) tab.agentStatus = patch.agentStatus;
    if ('agentLabel' in patch) tab.agentLabel = patch.agentLabel;
    if ('agentStage' in patch) tab.agentStage = patch.agentStage;
    if ('humanReason' in patch) tab.humanReason = patch.humanReason;
    if ('rowCount' in patch) tab.rowCount = patch.rowCount;
    if ('detailCount' in patch) tab.detailCount = patch.detailCount;
    if ('runId' in patch) tab.runId = patch.runId;
    this.emitTabsState();
  }

  async pauseTabForHuman(
    tabId: string,
    reason: string,
    signal?: AbortSignal
  ): Promise<boolean> {
    const tab = this.findTab(tabId);
    if (!tab || signal?.aborted) return false;

    const cleanReason =
      (reason || '').trim() ||
      '当前页面需要登录或人机验证，请在本标签页中完成后点击「我已完成，继续本页」。';

    tab.agentStatus = 'paused_human';
    tab.humanReason = cleanReason;
    tab.agentStage = `待协助：${cleanReason.slice(0, 40)}`;
    void tab.engine.setAiVeilState('human', '等待人工验证', '已暂停').catch(() => {});

    // Auto-switch to this tab unless the user is already looking at another paused_human tab
    const currentActive = this.getActiveManagedTab();
    if (
      !currentActive ||
      (currentActive.id !== tab.id && currentActive.agentStatus !== 'paused_human')
    ) {
      this.switchTab(tab.id);
    } else {
      this.emitTabsState();
    }

    this.emitWorkspaceSync({ switchView: 'browser' });

    const fireAttention = () => {
      try {
        if (app.dock?.bounce) {
          tab.bounceId = app.dock.bounce('critical');
        }
        if (this.win && !this.win.isDestroyed()) {
          if (typeof this.win.flashFrame === 'function') {
            this.win.flashFrame(true);
          }
          if (!this.win.isVisible()) {
            this.win.show();
          }
        }
        if (Notification.isSupported()) {
          const n = new Notification({
            title: `cuc robot AI版 ·「${tab.agentLabel || '采集标签页'}」需要人工协助`,
            body: cleanReason,
            silent: false,
          });
          n.on('click', () => {
            if (this.win && !this.win.isDestroyed()) {
              if (this.win.isMinimized()) this.win.restore();
              this.win.show();
              this.win.focus();
            }
            this.switchTab(tab.id);
            this.emitWorkspaceSync({ switchView: 'browser' });
          });
          n.show();
        }
      } catch {
        // Ignore OS notification permission issue
      }
    };

    fireAttention();
    let reminders = 0;
    tab.reminderTimer = setInterval(() => {
      if (tab.agentStatus !== 'paused_human' || reminders >= 2 || signal?.aborted) {
        if (tab.reminderTimer) {
          clearInterval(tab.reminderTimer);
          tab.reminderTimer = null;
        }
        return;
      }
      reminders += 1;
      fireAttention();
    }, 30_000);
    tab.reminderTimer.unref?.();

    let onAbortHandler: (() => void) | null = null;
    const resumed = await new Promise<boolean>((resolve) => {
      tab.resumeResolver = resolve;
      const onAbort = () => {
        if (tab.resumeResolver) {
          const fn = tab.resumeResolver;
          tab.resumeResolver = null;
          fn(false);
        }
      };
      onAbortHandler = onAbort;
      if (signal) {
        if (signal.aborted) {
          onAbort();
        } else {
          signal.addEventListener('abort', onAbort, { once: true });
        }
      }
    });

    if (onAbortHandler && signal) {
      signal.removeEventListener('abort', onAbortHandler);
    }
    this.clearTabAttention(tab);

    if (!resumed || signal?.aborted || !this.findTab(tab.id)) {
      return false;
    }

    tab.agentStatus = 'running';
    tab.humanReason = undefined;
    tab.agentStage = '人工验证完成，等待页面稳定...';
    void tab.engine.setAiVeilState('observe', '人工验证完成，继续采集').catch(() => {});
    this.emitTabsState();
    await new Promise((r) => setTimeout(r, 900));
    return true;
  }

  resumeTabHuman(tabId: string): BrowserTabsState {
    const tab = this.findTab(tabId);
    if (tab && tab.resumeResolver) {
      const fn = tab.resumeResolver;
      tab.resumeResolver = null;
      fn(true);
    }
    this.emitTabsState();
    return this.getTabsState();
  }

  stopTab(tabId: string): BrowserTabsState {
    const tab = this.findTab(tabId);
    if (!tab) return this.getTabsState();
    const wasActiveAgent = tab.agentStatus === 'running' || tab.agentStatus === 'paused_human';
    this.abortTabAgent(tab);
    if (wasActiveAgent) {
      tab.agentStatus = 'failed';
      tab.humanReason = undefined;
      tab.agentStage = '已手动停止';
    } else {
      tab.agentStatus = 'idle';
      tab.humanReason = undefined;
      tab.agentStage = undefined;
    }
    this.emitTabsState();
    return this.getTabsState();
  }

  stopAllAgentTabs(): void {
    let changed = false;
    for (const tab of this.tabs) {
      if (tab.agentStatus === 'running' || tab.agentStatus === 'paused_human') {
        this.abortTabAgent(tab);
        tab.agentStatus = 'failed';
        tab.humanReason = undefined;
        tab.agentStage = '已手动停止';
        changed = true;
      }
    }
    if (changed) {
      this.emitTabsState();
    }
  }

  destroyAll(): void {
    for (const tab of this.tabs) {
      this.abortTabAgent(tab);
      try {
        tab.engine.destroy();
      } catch {
        // Ignore teardown error
      }
    }
    this.tabs = [];
    this.win = null;
  }
}

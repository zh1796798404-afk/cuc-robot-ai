import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Modal, SideSheet, Tag } from '@douyinfe/semi-ui-19';
import type {
  AgentChatMessage,
  AppSettings,
  BrowserBounds,
  BrowserState,
  BrowserTabAgentStatus,
  BrowserTabsState,
  ChatImageAttachment,
  ChatSessionSummary,
  ChatUiContext,
  ColumnDef,
  EnrichDetailRequest,
  ExportDataRequest,
  HarvestHistoryItem,
  HarvestRunState,
  RefineProgressEvent,
  ScheduleTask,
  StartHarvestRequest,
  WebHarvesterPlugin,
} from '@shared/types';
import { BUILTIN_STARTER_PLUGINS, encodePluginShareCode } from '@shared/pluginSchema';
import { TopBar } from './components/TopBar';
import { BrowserStagePane } from './components/BrowserStagePane';
import { ResultStagePane } from './components/ResultStagePane';
import { PluginCenterView } from './components/PluginCenterView';
import { ScheduleView } from './components/ScheduleView';
import { AgentChatPane } from './components/AgentChatPane';
import { SettingsView } from './components/SettingsView';
import { OnboardingView } from './components/OnboardingView';
import { PackagePluginModal } from './components/PackagePluginModal';
import { ImportPluginJsonModal } from './components/ImportPluginJsonModal';
import { ToastStack } from './components/Toast';
import {
  resolvePluginHealUrl,
  type AiVeilStage,
  type DetailReaderItem,
  type MainView,
  type ResultSnapshot,
  type ToastItem,
  type ToastLevel,
} from './components/types';

const INITIAL_BROWSER_STATE: BrowserState = {
  url: '',
  title: '',
  isLoading: false,
  canGoBack: false,
  canGoForward: false,
  pickerActive: false,
  zoomFactor: 1.0,
};

async function copyTextUniversal(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fallback for WKWebView / custom-scheme clipboard restrictions
    }
  }
  try {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', '');
    textarea.style.position = 'fixed';
    textarea.style.top = '-9999px';
    textarea.style.left = '-9999px';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.focus();
    textarea.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}

export const App: React.FC = () => {
  // Primary 3-segment view on left stage
  const [activeView, setActiveView] = useState<MainView>('browser');

  // Core data state
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [plugins, setPlugins] = useState<WebHarvesterPlugin[]>(BUILTIN_STARTER_PLUGINS);
  const [history, setHistory] = useState<HarvestHistoryItem[]>([]);
  const [schedules, setSchedules] = useState<ScheduleTask[]>([]);
  const [scheduleModalOpen, setScheduleModalOpen] = useState(false);
  const [schedulePreseedPlugin, setSchedulePreseedPlugin] =
    useState<WebHarvesterPlugin | null>(null);
  const [harvestState, setHarvestState] = useState<HarvestRunState | null>(null);
  const [browserState, setBrowserState] = useState<BrowserState>(INITIAL_BROWSER_STATE);
  const [browserTabsState, setBrowserTabsState] = useState<BrowserTabsState>({
    activeTabId: 'main_stage',
    tabs: [],
  });

  // Conversational multimodal Agent state (persisted multi-session)
  const [chatMessages, setChatMessages] = useState<AgentChatMessage[]>([]);
  const [chatSessions, setChatSessions] = useState<ChatSessionSummary[]>([]);
  const [activeChatSessionId, setActiveChatSessionId] = useState<string>('');
  const [pendingImages, setPendingImages] = useState<ChatImageAttachment[]>([]);
  const [regionCaptureActive, setRegionCaptureActive] = useState(false);
  const [isCapturingViewport, setIsCapturingViewport] = useState(false);
  const [isSendingChat, setIsSendingChat] = useState(false);

  // Selected result runId in multi-task Result workbench
  const [selectedResultRunId, setSelectedResultRunId] = useState<string | null>(null);
  const [refineProgress, setRefineProgress] = useState<RefineProgressEvent | null>(null);

  // Resizable & collapsible right AI Chat panel state (persisted locally)
  const [chatWidth, setChatWidth] = useState<number>(() => {
    try {
      const saved = Number(window.localStorage.getItem('cuc_chat_width'));
      if (Number.isFinite(saved) && saved >= 300 && saved <= 680) {
        return Math.round(saved);
      }
    } catch {
      // ignore storage errors
    }
    return 380;
  });
  const [chatCollapsed, setChatCollapsed] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem('cuc_chat_collapsed') === '1';
    } catch {
      return false;
    }
  });

  const handleChangeChatWidth = useCallback((nextWidth: number) => {
    const clamped = Math.max(300, Math.min(680, Math.round(nextWidth)));
    setChatWidth(clamped);
    try {
      window.localStorage.setItem('cuc_chat_width', String(clamped));
    } catch {
      // ignore storage errors
    }
  }, []);

  const handleToggleChatCollapse = useCallback(() => {
    setChatCollapsed((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem('cuc_chat_collapsed', next ? '1' : '0');
      } catch {
        // ignore storage errors
      }
      return next;
    });
  }, []);

  // All Modals & SideSheets (strictly tracked for native browser view anti-occlusion)
  const [showSettingsSheet, setShowSettingsSheet] = useState(false);
  const [manualOnboardingOpen, setManualOnboardingOpen] = useState(false);
  const [packagingDraft, setPackagingDraft] = useState<WebHarvesterPlugin | null>(null);
  const [showImportJsonModal, setShowImportJsonModal] = useState(false);
  const [enrichModalOpen, setEnrichModalOpen] = useState(false);
  const [readingDetail, setReadingDetail] = useState<DetailReaderItem | null>(null);
  const [inspectingPlugin, setInspectingPlugin] = useState<WebHarvesterPlugin | null>(null);
  const [previewImage, setPreviewImage] = useState<ChatImageAttachment | null>(null);
  const [chatDeleteModalOpen, setChatDeleteModalOpen] = useState(false);
  const [resultDeleteModalOpen, setResultDeleteModalOpen] = useState(false);
  const [pluginDeleteModalOpen, setPluginDeleteModalOpen] = useState(false);
  const [scheduleDeleteModalOpen, setScheduleDeleteModalOpen] = useState(false);

  // Async action flags
  const [isStarting, setIsStarting] = useState(false);
  const [isHealing, setIsHealing] = useState(false);

  // Brief 1.6s serene emerald exhale after active harvest or active tab transitions -> completed
  const [veilDoneActive, setVeilDoneActive] = useState(false);
  const veilDoneTimerRef = useRef<number | null>(null);
  const prevVeilSignalRef = useRef<{
    key: string;
    active: boolean;
  }>({ key: '', active: false });

  // Toasts (docked exclusively inside right chat zone)
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const prevStatusRef = useRef<HarvestRunState['status']>('idle');
  const prevRunIdRef = useRef<string | null>(null);
  const activeChatSessionIdRef = useRef<string>('');
  const uiContextRef = useRef<ChatUiContext>({ activeView: 'browser' });
  const prevBrowserUrlRef = useRef<string>('');
  const lastLiveRunIdRef = useRef<string | null>(null);
  const pausedScheduleWorkersRef = useRef<Set<string>>(new Set());
  const pausedTabsRef = useRef<Set<string>>(new Set());
  const prevTabStatusesRef = useRef<Map<string, BrowserTabAgentStatus>>(new Map());

  const pushToast = useCallback((level: ToastLevel, title: string, detail?: string) => {
    const id = `toast-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    setToasts((prev) => [...prev.slice(-3), { id, level, title, detail }]);
    window.setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 4200);
  }, []);

  const dismissToast = useCallback((id: string) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const refreshHistory = useCallback(async (): Promise<HarvestHistoryItem[]> => {
    const api = window.harvesterAPI;
    if (!api) return [];
    try {
      const list = await api.listHistory();
      setHistory(list);
      return list;
    } catch {
      return [];
    }
  }, []);

  const refreshPlugins = useCallback(async () => {
    const api = window.harvesterAPI;
    if (!api) return;
    try {
      const list = await api.listPlugins();
      setPlugins(list);
    } catch {
      // Ignore silent refresh error
    }
  }, []);

  const applyBrowserTabsState = useCallback(
    (nextTabs: BrowserTabsState | null | undefined, isInitialHydrate = false) => {
      if (!nextTabs || !Array.isArray(nextTabs.tabs)) return;
      setBrowserTabsState(nextTabs);

      const activeTab =
        nextTabs.tabs.find((t) => t.id === nextTabs.activeTabId) ||
        nextTabs.tabs.find((t) => t.isActive) ||
        nextTabs.tabs[0];

      if (activeTab) {
        setBrowserState((prev) => ({
          ...prev,
          url: activeTab.url || '',
          title: activeTab.title || '',
          isLoading: Boolean(activeTab.isLoading),
          canGoBack: Boolean(activeTab.canGoBack),
          canGoForward: Boolean(activeTab.canGoForward),
          zoomFactor: activeTab.zoomFactor || 1.0,
        }));
        if (prevBrowserUrlRef.current && prevBrowserUrlRef.current !== (activeTab.url || '')) {
          setRegionCaptureActive(false);
        }
        prevBrowserUrlRef.current = activeTab.url || '';
      }

      const nextPaused = new Set<string>();
      const nextStatuses = new Map<string, BrowserTabAgentStatus>();
      let anyNewlyCompleted = false;

      for (const tab of nextTabs.tabs) {
        const prevStatus = prevTabStatusesRef.current.get(tab.id);
        nextStatuses.set(tab.id, tab.agentStatus);

        if (tab.agentStatus === 'paused_human') {
          nextPaused.add(tab.id);
          if (!isInitialHydrate && !pausedTabsRef.current.has(tab.id)) {
            setShowSettingsSheet(false);
            pushToast(
              'warning',
              `标签页「${tab.agentLabel || tab.title || '采集页'}」需要你协助`,
              tab.humanReason || '请在左侧浏览器完成登录或验证后点击「我已完成，继续本页」'
            );
          }
        }

        if (
          !isInitialHydrate &&
          (prevStatus === 'running' || prevStatus === 'paused_human') &&
          tab.agentStatus === 'completed'
        ) {
          anyNewlyCompleted = true;
        }
      }

      pausedTabsRef.current = nextPaused;
      prevTabStatusesRef.current = nextStatuses;

      if (anyNewlyCompleted) {
        void refreshHistory();
      }
    },
    [pushToast, refreshHistory]
  );

  // Hydrate initial state and subscribe to Electron IPC push events
  useEffect(() => {
    const api = window.harvesterAPI;
    if (!api) return;

    let mounted = true;

    Promise.all([
      api.getSettings().catch(() => null),
      api.listPlugins().catch(() => BUILTIN_STARTER_PLUGINS),
      api.listHistory().catch(() => []),
      api.getHarvestState().catch(() => null),
      api.listChatSessions().catch(() => null),
      api.listSchedules().catch(() => []),
      api.listBrowserTabs?.().catch(() => null) ?? Promise.resolve(null),
    ]).then(
      ([
        loadedSettings,
        loadedPlugins,
        loadedHistory,
        loadedHarvest,
        loadedChatSessions,
        loadedSchedules,
        loadedBrowserTabs,
      ]) => {
        if (!mounted) return;
        if (loadedSettings) setSettings(loadedSettings);
        if (loadedPlugins) setPlugins(loadedPlugins);
        if (loadedHistory) setHistory(loadedHistory);
        if (loadedHarvest) {
          setHarvestState(loadedHarvest);
          prevStatusRef.current = loadedHarvest.status;
          prevRunIdRef.current = loadedHarvest.runId;
        }
        if (loadedChatSessions) {
          activeChatSessionIdRef.current = loadedChatSessions.activeSessionId;
          setActiveChatSessionId(loadedChatSessions.activeSessionId);
          setChatSessions(loadedChatSessions.sessions);
          setChatMessages(loadedChatSessions.messages);
        }
        if (loadedSchedules) {
          setSchedules(loadedSchedules);
        }
        if (loadedBrowserTabs) {
          applyBrowserTabsState(loadedBrowserTabs, true);
        }
      }
    );

    const unsubHarvest = api.onHarvestUpdate((nextState) => {
      const isNewRun = prevRunIdRef.current !== nextState.runId;
      const prevStatus: HarvestRunState['status'] = isNewRun ? 'idle' : prevStatusRef.current;
      prevRunIdRef.current = nextState.runId;
      prevStatusRef.current = nextState.status;
      setHarvestState(nextState);

      if (
        prevStatus !== 'running' &&
        nextState.status === 'running' &&
        nextState.url &&
        nextState.url !== 'about:blank'
      ) {
        setActiveView('browser');
      }

      const hasDataNow = Boolean(nextState.rows.length > 0 || nextState.article);
      if (hasDataNow && lastLiveRunIdRef.current !== nextState.runId) {
        lastLiveRunIdRef.current = nextState.runId;
        setSelectedResultRunId(nextState.runId);
      }

      if (prevStatus !== 'paused_human' && nextState.status === 'paused_human') {
        setShowSettingsSheet(false);
        setActiveView('browser');
        pushToast(
          'warning',
          '需要你协助操作浏览器',
          nextState.humanReason || '请在左侧浏览器完成登录或验证后点击「我已完成，继续」'
        );
      } else if (prevStatus !== 'completed' && nextState.status === 'completed') {
        void refreshHistory();
        void refreshPlugins();
        const count =
          nextState.article && nextState.rows.length === 0 ? 1 : nextState.rows.length;
        if (count > 0) {
          const unit = nextState.article && nextState.rows.length === 0 ? '篇' : '条';
          const tokenHint =
            nextState.mode === 'plugin' || nextState.tokenUsage.totalTokens === 0
              ? '消耗 0 Token'
              : `消耗 ${nextState.tokenUsage.totalTokens.toLocaleString()} Tokens`;
          pushToast('success', `采集完成，共 ${count} ${unit}`, tokenHint);
        }
      } else if (prevStatus !== 'stopped' && nextState.status === 'stopped') {
        void refreshHistory();
      } else if (prevStatus !== 'failed' && nextState.status === 'failed') {
        pushToast('error', '采集任务未能完成', nextState.error);
      }
    });

    const unsubBrowser = api.onBrowserState((nextBrowser) => {
      setBrowserState(nextBrowser);
      if (prevBrowserUrlRef.current && prevBrowserUrlRef.current !== nextBrowser.url) {
        setRegionCaptureActive(false);
      }
      prevBrowserUrlRef.current = nextBrowser.url;
    });

    const unsubBrowserTabs =
      api.onBrowserTabs?.((nextTabs) => {
        applyBrowserTabsState(nextTabs, false);
      }) ?? (() => {});

    const unsubChat = api.onChatMessages((nextMessages) => {
      setChatMessages(nextMessages);
    });

    const unsubChatSessions = api.onChatSessions((nextState) => {
      const sessionChanged =
        Boolean(nextState.activeSessionId) &&
        nextState.activeSessionId !== activeChatSessionIdRef.current;
      activeChatSessionIdRef.current = nextState.activeSessionId;
      setActiveChatSessionId(nextState.activeSessionId);
      setChatSessions(nextState.sessions);
      if (sessionChanged && Array.isArray(nextState.messages)) {
        setChatMessages(nextState.messages);
      }
    });

    const unsubSchedules = api.onSchedulesUpdate((nextTasks) => {
      setSchedules(nextTasks);
      const nextPaused = new Set<string>();
      for (const t of nextTasks) {
        for (const w of t.activeWorkers || []) {
          if (w.status === 'paused_human') {
            const key = `${t.id}:${w.targetId}`;
            nextPaused.add(key);
            if (!pausedScheduleWorkersRef.current.has(key)) {
              pushToast(
                'warning',
                `并行标签页「${w.label}」需要你协助`,
                w.humanReason || '请在弹出的浏览器窗口完成扫码/验证后点击「我已完成，继续」'
              );
            }
          }
        }
      }
      pausedScheduleWorkersRef.current = nextPaused;
      if (nextTasks.some((t) => t.lastStatus === 'completed' || t.lastStatus === 'partial')) {
        void refreshHistory();
      }
    });

    const unsubRegion = api.onRegionCaptured((attachment) => {
      setRegionCaptureActive(false);
      setPendingImages((prev) => [...prev.slice(-3), attachment]);
      pushToast('success', '已框选网页区域', '已绑定 DOM 结构并加入右侧对话附件');
    });

    const unsubWorkspaceSync = api.onWorkspaceSync?.((payload) => {
      if (payload.refreshHistory) {
        void refreshHistory();
      }
      if (payload.refreshPlugins) {
        void refreshPlugins();
      }
      if (payload.refreshSchedules) {
        api.listSchedules().then(setSchedules).catch(() => {});
      }
      if (payload.selectResultRunId) {
        setReadingDetail(null);
        setSelectedResultRunId(payload.selectResultRunId);
      }
      if (payload.switchView) {
        setShowSettingsSheet(false);
        setActiveView(payload.switchView);
      }
    });

    const unsubRefineProgress = api.onRefineProgress?.((prog) => {
      if (prog.phase === 'done' || prog.phase === 'error') {
        setRefineProgress(null);
      } else {
        setRefineProgress(prog);
      }
    });

    return () => {
      mounted = false;
      unsubHarvest();
      unsubBrowser();
      unsubBrowserTabs();
      unsubChat();
      unsubChatSessions();
      unsubSchedules();
      unsubRegion();
      unsubWorkspaceSync?.();
      unsubRefineProgress?.();
      api.setBrowserVisible(false).catch(() => {});
    };
  }, [applyBrowserTabsState, pushToast, refreshHistory, refreshPlugins]);

  const activeBrowserTab = useMemo(
    () =>
      browserTabsState.tabs.find((t) => t.id === browserTabsState.activeTabId) ||
      browserTabsState.tabs.find((t) => t.isActive) ||
      null,
    [browserTabsState]
  );

  // Derive unified live status for the currently active browser tab (combining per-tab Sub-Agent & single-tab harvestState)
  const effectiveActiveTabLiveStatus:
    | 'idle'
    | 'running'
    | 'paused_human'
    | 'completed'
    | 'stopped'
    | 'failed' = useMemo(() => {
    if (activeBrowserTab) {
      if (activeBrowserTab.agentStatus === 'paused_human') return 'paused_human';
      if (activeBrowserTab.agentStatus === 'running') return 'running';
      if (activeBrowserTab.isMain) {
        if (harvestState?.status === 'paused_human') return 'paused_human';
        if (harvestState?.status === 'running') return 'running';
        if (activeBrowserTab.agentStatus === 'completed' || harvestState?.status === 'completed') {
          return 'completed';
        }
        if (activeBrowserTab.agentStatus === 'failed' || harvestState?.status === 'failed') {
          return 'failed';
        }
        if (harvestState?.status === 'stopped') return 'stopped';
        return 'idle';
      }
      return activeBrowserTab.agentStatus;
    }
    return harvestState?.status ?? 'idle';
  }, [activeBrowserTab, harvestState?.status]);

  const activeVeilSignalKey = `${activeBrowserTab?.id || 'main_stage'}:${
    activeBrowserTab?.runId || (activeBrowserTab?.isMain !== false ? harvestState?.runId || '' : '')
  }`;

  // Synchronize Scheme D AI Veil stage (running / human / brief 1.6s emerald exhale on completion / idle)
  useEffect(() => {
    const prev = prevVeilSignalRef.current;
    const switchedTab = prev.key.split(':')[0] !== activeVeilSignalKey.split(':')[0];
    const isNowActive =
      effectiveActiveTabLiveStatus === 'running' ||
      effectiveActiveTabLiveStatus === 'paused_human';

    if (switchedTab) {
      if (veilDoneTimerRef.current !== null) {
        window.clearTimeout(veilDoneTimerRef.current);
        veilDoneTimerRef.current = null;
      }
      setVeilDoneActive(false);
    } else if (isNowActive) {
      if (veilDoneTimerRef.current !== null) {
        window.clearTimeout(veilDoneTimerRef.current);
        veilDoneTimerRef.current = null;
      }
      setVeilDoneActive(false);
    } else if (effectiveActiveTabLiveStatus === 'completed' && prev.active) {
      if (veilDoneTimerRef.current !== null) {
        window.clearTimeout(veilDoneTimerRef.current);
      }
      setVeilDoneActive(true);
      veilDoneTimerRef.current = window.setTimeout(() => {
        veilDoneTimerRef.current = null;
        setVeilDoneActive(false);
      }, 1600);
    } else {
      if (veilDoneTimerRef.current !== null) {
        window.clearTimeout(veilDoneTimerRef.current);
        veilDoneTimerRef.current = null;
      }
      setVeilDoneActive(false);
    }

    prevVeilSignalRef.current = { key: activeVeilSignalKey, active: isNowActive };
  }, [activeVeilSignalKey, effectiveActiveTabLiveStatus]);

  useEffect(() => {
    return () => {
      if (veilDoneTimerRef.current !== null) {
        window.clearTimeout(veilDoneTimerRef.current);
        veilDoneTimerRef.current = null;
      }
    };
  }, []);

  const aiVeilStage: AiVeilStage =
    effectiveActiveTabLiveStatus === 'running'
      ? 'running'
      : effectiveActiveTabLiveStatus === 'paused_human'
        ? 'human'
        : veilDoneActive
          ? 'done'
          : 'idle';

  // Keep plugins & result history fresh when switching tabs
  useEffect(() => {
    if (activeView === 'plugins') {
      void refreshPlugins();
    } else if (activeView === 'result') {
      void refreshHistory();
    }
  }, [activeView, refreshPlugins, refreshHistory]);

  // Strict Native Browser View Anti-Occlusion Guard:
  // Visible ONLY when activeView === 'browser', active tab has a real page OR active sub-agent, AND zero Modal/SideSheet is open.
  const effectiveBrowserUrl = activeBrowserTab
    ? activeBrowserTab.url || ''
    : browserState.url || '';

  const hasRealUrl = Boolean(
    effectiveBrowserUrl &&
      effectiveBrowserUrl !== 'about:blank' &&
      !effectiveBrowserUrl.startsWith('chrome://')
  );

  const activeTabHasActiveAgent = Boolean(
    activeBrowserTab &&
      (activeBrowserTab.agentStatus === 'running' ||
        activeBrowserTab.agentStatus === 'paused_human')
  );

  const hasRealPage = hasRealUrl || activeTabHasActiveAgent;

  const canOperateBrowser = hasRealPage;

  const showFirstRunOnboarding = Boolean(
    settings && !settings.onboardingCompleted && !settings.apiKey?.trim()
  );
  const showOnboarding = showFirstRunOnboarding || manualOnboardingOpen;

  const hasAnyModalOpen = Boolean(
    showOnboarding ||
      showSettingsSheet ||
      scheduleModalOpen ||
      packagingDraft ||
      showImportJsonModal ||
      enrichModalOpen ||
      readingDetail ||
      inspectingPlugin ||
      previewImage ||
      chatDeleteModalOpen ||
      resultDeleteModalOpen ||
      pluginDeleteModalOpen ||
      scheduleDeleteModalOpen
  );

  const shouldShowBrowser =
    activeView === 'browser' &&
    hasRealPage &&
    !hasAnyModalOpen;

  const browserChromeVeilStage: AiVeilStage =
    activeView === 'browser' && !hasAnyModalOpen ? aiVeilStage : 'idle';

  const canKeepRegionCapture =
    activeView === 'browser' && canOperateBrowser && !hasAnyModalOpen;

  useEffect(() => {
    const api = window.harvesterAPI;
    if (!api) return;
    api.setBrowserVisible(shouldShowBrowser).catch(() => {});
  }, [shouldShowBrowser]);

  // Cancel active region capture if browser view becomes unavailable or user presses Escape
  useEffect(() => {
    if (!canKeepRegionCapture && regionCaptureActive) {
      setRegionCaptureActive(false);
      window.harvesterAPI?.cancelRegionCapture().catch(() => {});
    }
  }, [canKeepRegionCapture, regionCaptureActive]);

  useEffect(() => {
    if (!regionCaptureActive) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setRegionCaptureActive(false);
        window.harvesterAPI?.cancelRegionCapture().catch(() => {});
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [regionCaptureActive]);

  // Browser control callbacks
  const handleSyncBrowserBounds = useCallback((bounds: BrowserBounds) => {
    window.harvesterAPI?.setBrowserBounds(bounds).catch(() => {});
  }, []);

  const handleNavigateBrowser = useCallback((url: string) => {
    setActiveView('browser');
    window.harvesterAPI?.navigateBrowser(url).catch(() => {});
  }, []);

  const handleBrowserBack = useCallback(() => {
    window.harvesterAPI?.browserBack().catch(() => {});
  }, []);

  const handleBrowserForward = useCallback(() => {
    window.harvesterAPI?.browserForward().catch(() => {});
  }, []);

  const handleBrowserReload = useCallback(() => {
    window.harvesterAPI?.browserReload().catch(() => {});
  }, []);

  const handleSetBrowserZoom = useCallback((factor: number) => {
    const clamped = Math.round(Math.min(2.0, Math.max(0.5, factor)) * 100) / 100;
    setBrowserState((prev) => ({ ...prev, zoomFactor: clamped }));
    window.harvesterAPI?.setBrowserZoom(clamped).catch(() => {});
  }, []);

  const handleCreateBrowserTab = useCallback(
    async (url?: string) => {
      const api = window.harvesterAPI;
      if (!api?.createBrowserTab) return;
      setActiveView('browser');
      try {
        const next = await api.createBrowserTab(url);
        applyBrowserTabsState(next, false);
      } catch (err) {
        pushToast(
          'error',
          '新建标签页失败',
          err instanceof Error ? err.message : String(err)
        );
      }
    },
    [applyBrowserTabsState, pushToast]
  );

  const handleSwitchBrowserTab = useCallback(
    async (tabId: string) => {
      const api = window.harvesterAPI;
      if (!api?.switchBrowserTab) return;
      try {
        const next = await api.switchBrowserTab(tabId);
        applyBrowserTabsState(next, false);
      } catch (err) {
        pushToast(
          'error',
          '切换标签页失败',
          err instanceof Error ? err.message : String(err)
        );
      }
    },
    [applyBrowserTabsState, pushToast]
  );

  const handleCloseBrowserTab = useCallback(
    async (tabId: string) => {
      const api = window.harvesterAPI;
      if (!api?.closeBrowserTab) return;
      try {
        const next = await api.closeBrowserTab(tabId);
        applyBrowserTabsState(next, false);
      } catch (err) {
        pushToast(
          'error',
          '关闭标签页失败',
          err instanceof Error ? err.message : String(err)
        );
      }
    },
    [applyBrowserTabsState, pushToast]
  );

  const handleResumeBrowserTabHuman = useCallback(
    async (tabId: string) => {
      const api = window.harvesterAPI;
      if (!api?.resumeBrowserTabHuman) return;
      try {
        const next = await api.resumeBrowserTabHuman(tabId);
        applyBrowserTabsState(next, false);
        pushToast('info', '已继续该标签页采集');
      } catch (err) {
        pushToast(
          'error',
          '继续采集失败',
          err instanceof Error ? err.message : String(err)
        );
      }
    },
    [applyBrowserTabsState, pushToast]
  );

  const handleStopBrowserTab = useCallback(
    async (tabId: string) => {
      const api = window.harvesterAPI;
      if (!api?.stopBrowserTab) return;
      try {
        const next = await api.stopBrowserTab(tabId);
        applyBrowserTabsState(next, false);
        pushToast('info', '已停止该标签页任务');
      } catch (err) {
        pushToast(
          'error',
          '停止标签页任务失败',
          err instanceof Error ? err.message : String(err)
        );
      }
    },
    [applyBrowserTabsState, pushToast]
  );

  // Browser zoom & refresh keyboard shortcuts (Cmd/Ctrl +, -, 0, R)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || !shouldShowBrowser) return;
      if (e.key === '=' || e.key === '+') {
        e.preventDefault();
        handleSetBrowserZoom((browserState.zoomFactor || 1) + 0.1);
      } else if (e.key === '-') {
        e.preventDefault();
        handleSetBrowserZoom((browserState.zoomFactor || 1) - 0.1);
      } else if (e.key === '0') {
        e.preventDefault();
        handleSetBrowserZoom(1.0);
      } else if (e.key.toLowerCase() === 'r') {
        e.preventDefault();
        handleBrowserReload();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [shouldShowBrowser, browserState.zoomFactor, handleSetBrowserZoom, handleBrowserReload]);

  const handleStartRegionCapture = useCallback(() => {
    const api = window.harvesterAPI;
    if (!api) return;
    if (!canOperateBrowser) {
      pushToast('warning', '请先打开目标网页', '打开网页后即可拖拽框选目标区域');
      return;
    }
    const startNow = () => {
      setRegionCaptureActive(true);
      api.startRegionCapture().catch(() => {
        setRegionCaptureActive(false);
      });
    };
    if (activeView !== 'browser') {
      setActiveView('browser');
      window.setTimeout(startNow, 120);
    } else {
      startNow();
    }
  }, [activeView, canOperateBrowser, pushToast]);

  const handleCancelRegionCapture = useCallback(() => {
    setRegionCaptureActive(false);
    window.harvesterAPI?.cancelRegionCapture().catch(() => {});
  }, []);

  const handleCaptureViewport = useCallback(async () => {
    const api = window.harvesterAPI;
    if (!api || isCapturingViewport) return;
    if (!canOperateBrowser) {
      pushToast('warning', '请先打开目标网页');
      return;
    }
    setIsCapturingViewport(true);
    try {
      const attachment = await api.captureViewportScreenshot();
      if (attachment) {
        setPendingImages((prev) => [...prev.slice(-3), attachment]);
        pushToast('success', '已截取当前画面', '已加入右侧对话附件');
      } else {
        pushToast('warning', '暂无法截取当前画面', '请等待页面加载完成后重试');
      }
    } catch {
      pushToast('error', '截屏失败');
    } finally {
      setIsCapturingViewport(false);
    }
  }, [canOperateBrowser, isCapturingViewport, pushToast]);

  // Conversational multimodal Agent callbacks
  const handleSendChatMessage = useCallback(
    async (text: string, images: ChatImageAttachment[]): Promise<boolean> => {
      const api = window.harvesterAPI;
      if (!api) {
        pushToast('warning', '当前不在桌面客户端环境中', '请通过桌面应用启动');
        return false;
      }
      if (regionCaptureActive) {
        setRegionCaptureActive(false);
        api.cancelRegionCapture().catch(() => {});
      }
      setIsSendingChat(true);
      setPendingImages([]);
      try {
        const nextMessages = await api.sendChatMessage({
          text,
          images,
          uiContext: uiContextRef.current,
        });
        setChatMessages(nextMessages);
        return true;
      } catch (err) {
        setPendingImages(images);
        pushToast(
          'error',
          '发送指令失败',
          err instanceof Error ? err.message : String(err)
        );
        return false;
      } finally {
        setIsSendingChat(false);
      }
    },
    [pushToast, regionCaptureActive]
  );

  const handleClearChat = useCallback(async () => {
    const api = window.harvesterAPI;
    if (!api) return;
    try {
      const next = await api.createChatSession();
      activeChatSessionIdRef.current = next.activeSessionId;
      setActiveChatSessionId(next.activeSessionId);
      setChatSessions(next.sessions);
      setChatMessages(next.messages);
      setPendingImages([]);
    } catch (err) {
      pushToast(
        'error',
        '新建对话失败',
        err instanceof Error ? err.message : undefined
      );
    }
  }, [pushToast]);

  const handleSwitchChatSession = useCallback(
    async (sessionId: string) => {
      const api = window.harvesterAPI;
      if (!api) return;
      try {
        const next = await api.switchChatSession(sessionId);
        activeChatSessionIdRef.current = next.activeSessionId;
        setActiveChatSessionId(next.activeSessionId);
        setChatSessions(next.sessions);
        setChatMessages(next.messages);
        setPendingImages([]);
      } catch (err) {
        pushToast(
          'error',
          '切换会话失败',
          err instanceof Error ? err.message : undefined
        );
      }
    },
    [pushToast]
  );

  const handleRenameChatSession = useCallback(
    async (sessionId: string, title: string) => {
      const api = window.harvesterAPI;
      if (!api) return;
      try {
        const next = await api.renameChatSession(sessionId, title);
        activeChatSessionIdRef.current = next.activeSessionId;
        setActiveChatSessionId(next.activeSessionId);
        setChatSessions(next.sessions);
      } catch (err) {
        pushToast(
          'error',
          '重命名会话失败',
          err instanceof Error ? err.message : undefined
        );
      }
    },
    [pushToast]
  );

  const handleDeleteChatSession = useCallback(
    async (sessionId: string) => {
      const api = window.harvesterAPI;
      if (!api) return;
      const deletingActive = sessionId === activeChatSessionId;
      try {
        const next = await api.deleteChatSession(sessionId);
        activeChatSessionIdRef.current = next.activeSessionId;
        setActiveChatSessionId(next.activeSessionId);
        setChatSessions(next.sessions);
        setChatMessages(next.messages);
        if (deletingActive) {
          setPendingImages([]);
          const freshHarvest = await api.getHarvestState().catch(() => null);
          if (freshHarvest) {
            setHarvestState(freshHarvest);
            prevStatusRef.current = freshHarvest.status;
            prevRunIdRef.current = freshHarvest.runId;
          }
        }
        pushToast('info', '已删除历史会话');
      } catch (err) {
        pushToast(
          'error',
          '删除会话失败',
          err instanceof Error ? err.message : undefined
        );
      }
    },
    [activeChatSessionId, pushToast]
  );

  const handleAddPendingImages = useCallback((imgs: ChatImageAttachment[]) => {
    setPendingImages((prev) => [...prev, ...imgs].slice(-4));
  }, []);

  const handleRemovePendingImage = useCallback((id: string) => {
    setPendingImages((prev) => prev.filter((img) => img.id !== id));
  }, []);

  // Harvest orchestration callbacks
  const handleStartHarvest = useCallback(
    async (req: StartHarvestRequest) => {
      const api = window.harvesterAPI;
      if (!api) {
        pushToast('warning', '当前不在桌面客户端环境中', '请通过桌面应用启动以运行采集');
        return;
      }
      setIsStarting(true);
      setActiveView('browser');
      try {
        const nextState = await api.startHarvest(req);
        setHarvestState(nextState);
        prevStatusRef.current = nextState.status;
        prevRunIdRef.current = nextState.runId;
      } catch (err) {
        pushToast(
          'error',
          '启动采集失败',
          err instanceof Error ? err.message : String(err)
        );
      } finally {
        setIsStarting(false);
      }
    },
    [pushToast]
  );

  const handleResumeHuman = useCallback(() => {
    window.harvesterAPI?.resumeFromHuman().catch(() => {});
  }, []);

  const handleStopHarvest = useCallback(async () => {
    const api = window.harvesterAPI;
    if (!api) return;
    pushToast('info', '已发送停止指令');
    try {
      await api.stopHarvest();
      const [freshMessages, freshHarvest] = await Promise.all([
        api.getChatMessages().catch(() => null),
        api.getHarvestState().catch(() => null),
      ]);
      if (freshMessages) setChatMessages(freshMessages);
      if (freshHarvest) {
        setHarvestState(freshHarvest);
        prevStatusRef.current = freshHarvest.status;
        prevRunIdRef.current = freshHarvest.runId;
      }
      void refreshHistory();
    } catch {
      // Ignore transient stop error
    }
  }, [pushToast, refreshHistory]);

  const handleHealPlugin = useCallback(
    async (pluginId: string, url: string) => {
      const api = window.harvesterAPI;
      if (!api || isHealing) return;
      const targetPlugin = plugins.find((p) => p.id === pluginId);
      if (!targetPlugin) {
        pushToast('warning', '未找到待修复插件', '该插件可能已被删除，请刷新插件列表');
        return;
      }
      const safeTargetUrl = resolvePluginHealUrl(targetPlugin, url);
      if (!safeTargetUrl) {
        pushToast('warning', '插件缺少有效目标网址', '无法确定该插件的修复目标页面');
        return;
      }
      setIsHealing(true);
      setActiveView('browser');
      try {
        const nextState = await api.healPluginAndRetry(pluginId, safeTargetUrl);
        setHarvestState(nextState);
        prevStatusRef.current = nextState.status;
        prevRunIdRef.current = nextState.runId;
        await refreshPlugins();
        pushToast('success', '已启动 AI 自动修复', '修复验证通过后将自动更新插件并重试');
      } catch (err) {
        pushToast(
          'error',
          '插件修复失败',
          err instanceof Error ? err.message : String(err)
        );
      } finally {
        setIsHealing(false);
      }
    },
    [isHealing, plugins, pushToast, refreshPlugins]
  );

  const handleEnrichDetail = useCallback(
    async (req: EnrichDetailRequest) => {
      const api = window.harvesterAPI;
      if (!api) {
        pushToast('warning', '当前不在桌面客户端环境中', '请通过桌面应用启动');
        return;
      }
      setReadingDetail(null);
      setActiveView('browser');
      try {
        const nextState = await api.enrichDetailContent(req);
        setHarvestState(nextState);
        prevStatusRef.current = nextState.status;
        prevRunIdRef.current = nextState.runId;
      } catch (err) {
        pushToast(
          'error',
          '抓取详情正文失败',
          err instanceof Error ? err.message : String(err)
        );
      }
    },
    [pushToast]
  );

  const handleViewResultFromChat = useCallback(
    async (runId: string) => {
      setReadingDetail(null);
      setSelectedResultRunId(runId);
      setActiveView('result');
      const hasInMemory =
        harvestState?.runId === runId ||
        history.some((item) => item.runId === runId);
      if (!hasInMemory) {
        const latest = await refreshHistory();
        if (!latest.some((item) => item.runId === runId) && harvestState?.runId !== runId) {
          pushToast('info', '该条采集结果已被删除或已过期');
        }
      }
    },
    [harvestState?.runId, history, pushToast, refreshHistory]
  );

  const handlePackageResultPluginFromChat = useCallback(
    async (runId: string) => {
      if (harvestState?.runId === runId && harvestState.draftPlugin) {
        setPackagingDraft(harvestState.draftPlugin);
        return;
      }
      const matched = history.find((item) => item.runId === runId);
      if (matched?.draftPlugin) {
        setPackagingDraft(matched.draftPlugin);
        return;
      }
      const latestHistory = await refreshHistory();
      const freshMatch = latestHistory.find((item) => item.runId === runId);
      if (freshMatch?.draftPlugin) {
        setPackagingDraft(freshMatch.draftPlugin);
        return;
      }
      pushToast('info', '当前结果未生成可沉淀的插件规则');
    },
    [harvestState, history, pushToast, refreshHistory]
  );

  // Plugin ecosystem callbacks
  const handleRunPlugin = useCallback(
    (plugin: WebHarvesterPlugin, customUrl?: string) => {
      const targetUrl = (customUrl || plugin.defaultUrl || '').trim();
      if (!targetUrl) {
        pushToast('warning', '请先指定采集网址', '点击更多菜单选择「指定网址运行」');
        return;
      }
      void handleStartHarvest({
        url: targetUrl,
        maxPages: plugin.pagination.maxPages || settings?.defaultMaxPages || 3,
        fetchDetail: plugin.detail?.enabled ? true : undefined,
        detailMaxItems: plugin.detail?.enabled ? plugin.detail.maxItems : undefined,
        pluginId: plugin.id,
        allowAiSelfHeal: plugin.policy.allowAiSelfHeal,
      });
    },
    [handleStartHarvest, pushToast, settings?.defaultMaxPages]
  );

  const handleInstallPlugin = useCallback(
    async (plugin: WebHarvesterPlugin) => {
      const api = window.harvesterAPI;
      if (!api) return;
      try {
        const updated = await api.savePlugin(plugin);
        setPlugins(updated);
        pushToast('success', `已安装插件「${plugin.name}」`, '后续访问匹配网址可 0 Token 运行');
      } catch (err) {
        pushToast(
          'error',
          '安装插件失败',
          err instanceof Error ? err.message : String(err)
        );
        throw err;
      }
    },
    [pushToast]
  );

  const handleExportPluginFile = useCallback(
    async (plugin: WebHarvesterPlugin) => {
      const api = window.harvesterAPI;
      if (!api) return;
      try {
        const res = await api.exportPluginFile(plugin);
        if (res.cancelled) return;
        if (res.ok) {
          pushToast('success', '插件文件已导出', res.filePath);
        } else {
          pushToast('error', '导出插件失败', res.error);
        }
      } catch (err) {
        pushToast(
          'error',
          '导出插件失败',
          err instanceof Error ? err.message : String(err)
        );
      }
    },
    [pushToast]
  );

  const handleCopyPluginJson = useCallback(
    async (plugin: WebHarvesterPlugin) => {
      try {
        const shareCode = encodePluginShareCode(plugin);
        const shareText = `【cuc robot AI 零 Token 采集插件】${plugin.name}\n复制本条消息到软件「插件 → 导入插件」即可免 Token 一键运行：\n${shareCode}`;
        const ok = await copyTextUniversal(shareText);
        if (!ok) throw new Error('clipboard failed');
        pushToast(
          'success',
          '已复制插件分享口令',
          '直接发给微信/飞书好友，对方粘贴即可 0 Token 运行'
        );
      } catch {
        pushToast('error', '复制分享口令失败');
      }
    },
    [pushToast]
  );

  const handleDeletePlugin = useCallback(
    async (pluginId: string) => {
      const api = window.harvesterAPI;
      if (!api) return;
      try {
        const updated = await api.deletePlugin(pluginId);
        setPlugins(updated);
        if (inspectingPlugin?.id === pluginId) {
          setInspectingPlugin(null);
        }
        if (schedulePreseedPlugin?.id === pluginId) {
          setSchedulePreseedPlugin(null);
        }
        pushToast('info', '已删除该插件');
      } catch (err) {
        pushToast(
          'error',
          '删除插件失败',
          err instanceof Error ? err.message : String(err)
        );
      }
    },
    [inspectingPlugin?.id, schedulePreseedPlugin?.id, pushToast]
  );

  const handleImportPluginFile = useCallback(async () => {
    const api = window.harvesterAPI;
    if (!api) return;
    try {
      const res = await api.importPluginFile();
      if (res.cancelled) return;
      if (res.ok && res.plugins) {
        setPlugins(res.plugins);
        pushToast('success', `已导入插件「${res.plugin?.name || '采集插件'}」`);
        setActiveView('plugins');
      } else {
        pushToast('error', '导入插件失败', res.error);
      }
    } catch (err) {
      pushToast(
        'error',
        '导入插件失败',
        err instanceof Error ? err.message : String(err)
      );
    }
  }, [pushToast]);

  const handleImportPluginJson = useCallback(
    async (jsonText: string): Promise<boolean> => {
      const api = window.harvesterAPI;
      if (!api) return false;
      try {
        const res = await api.importPluginJson(jsonText);
        if (res.ok && res.plugins) {
          setPlugins(res.plugins);
          pushToast('success', `已导入插件「${res.plugin?.name || '采集插件'}」`);
          setActiveView('plugins');
          return true;
        }
        pushToast('error', '导入失败', res.error);
        return false;
      } catch (err) {
        pushToast(
          'error',
          '导入失败',
          err instanceof Error ? err.message : String(err)
        );
        return false;
      }
    },
    [pushToast]
  );

  // Result export, refine & copy callbacks
  const handleExportData = useCallback(
    async (req: ExportDataRequest) => {
      const api = window.harvesterAPI;
      if (!api) return;
      try {
        const res = await api.exportData(req);
        if (res.cancelled) return;
        if (res.ok) {
          pushToast('success', `已导出 ${req.format.toUpperCase()}`, res.filePath);
        } else {
          pushToast('error', '导出失败', res.error);
        }
      } catch (err) {
        pushToast(
          'error',
          '导出失败',
          err instanceof Error ? err.message : String(err)
        );
      }
    },
    [pushToast]
  );

  const handleRefineRows = useCallback(
    async (params: {
      runId?: string;
      instruction: string;
      columns: ColumnDef[];
      rows: Record<string, string>[];
    }) => {
      const api = window.harvesterAPI;
      if (!api) return { ok: false, error: '桌面接口未就绪' };
      try {
        setRefineProgress({
          runId: params.runId,
          phase: 'meta',
          current: 0,
          total: 1,
          message: '正在分析清洗意图...',
        });
        const res = await api.refineRows(params);
        setRefineProgress(null);
        if (res.ok) {
          void refreshHistory();
          pushToast('success', '数据微调完成', res.note);
        } else {
          pushToast('error', '数据微调失败', res.error);
        }
        return res;
      } catch (err) {
        setRefineProgress(null);
        const msg = err instanceof Error ? err.message : String(err);
        pushToast('error', '数据微调失败', msg);
        return { ok: false, error: msg };
      }
    },
    [pushToast, refreshHistory]
  );

  const handleRestoreOriginal = useCallback(
    async (runId: string) => {
      const api = window.harvesterAPI;
      if (!api?.restoreHistoryOriginal) return;
      try {
        const res = await api.restoreHistoryOriginal(runId);
        if (res.ok) {
          void refreshHistory();
          pushToast('success', '已恢复为原始采集数据');
        } else {
          pushToast('error', '恢复失败', res.error);
        }
      } catch (err) {
        pushToast('error', '恢复失败', err instanceof Error ? err.message : String(err));
      }
    },
    [pushToast, refreshHistory]
  );

  const handleCopyText = useCallback(
    async (text: string, label?: string) => {
      const ok = await copyTextUniversal(text);
      if (ok) {
        pushToast('success', `已复制${label ? `「${label}」` : ''}`);
      } else {
        pushToast('error', '复制失败', '请检查系统剪贴板权限');
      }
    },
    [pushToast]
  );

  // Scheduled & parallel multi-tab callbacks
  const handleSaveSchedule = useCallback(
    async (task: ScheduleTask) => {
      const api = window.harvesterAPI;
      if (!api) return;
      try {
        const updated = await api.saveSchedule(task);
        setSchedules(updated);
        pushToast('success', `已保存任务「${task.name}」`);
      } catch (err) {
        pushToast(
          'error',
          '保存定时任务失败',
          err instanceof Error ? err.message : String(err)
        );
        throw err;
      }
    },
    [pushToast]
  );

  const handleDeleteSchedule = useCallback(
    async (taskId: string) => {
      const api = window.harvesterAPI;
      if (!api) return;
      try {
        const updated = await api.deleteSchedule(taskId);
        setSchedules(updated);
        pushToast('info', '已删除定时任务');
      } catch (err) {
        pushToast(
          'error',
          '删除定时任务失败',
          err instanceof Error ? err.message : String(err)
        );
      }
    },
    [pushToast]
  );

  const handleToggleSchedule = useCallback(
    async (taskId: string, enabled: boolean) => {
      const api = window.harvesterAPI;
      if (!api) return;
      try {
        const updated = await api.toggleSchedule(taskId, enabled);
        setSchedules(updated);
        pushToast('info', enabled ? '已启用定时自动触发' : '已暂停定时自动触发');
      } catch (err) {
        pushToast(
          'error',
          '切换定时状态失败',
          err instanceof Error ? err.message : String(err)
        );
      }
    },
    [pushToast]
  );

  const handleRunScheduleNow = useCallback(
    async (taskId: string) => {
      const api = window.harvesterAPI;
      if (!api) return;
      try {
        const updated = await api.runScheduleNow(taskId);
        setSchedules(updated);
        pushToast('info', '已启动多标签页并行采集', '各个站点将独立并行抓取并保存至「结果」页');
      } catch (err) {
        pushToast(
          'error',
          '启动并行采集失败',
          err instanceof Error ? err.message : String(err)
        );
      }
    },
    [pushToast]
  );

  const handleStopScheduleRun = useCallback(
    async (taskId: string) => {
      const api = window.harvesterAPI;
      if (!api) return;
      try {
        const updated = await api.stopScheduleRun(taskId);
        setSchedules(updated);
        pushToast('info', '已停止当前并行采集任务');
      } catch (err) {
        pushToast(
          'error',
          '停止并行采集失败',
          err instanceof Error ? err.message : String(err)
        );
      }
    },
    [pushToast]
  );

  const handleToggleScheduleWorkerWindow = useCallback(
    async (taskId: string, targetId: string, visible?: boolean) => {
      const api = window.harvesterAPI;
      if (!api) return;
      try {
        const updated = await api.toggleScheduleWorkerWindow(taskId, targetId, visible);
        setSchedules(updated);
      } catch {
        // ignore transient window toggle errors
      }
    },
    []
  );

  const handleResumeScheduleWorker = useCallback(
    async (taskId: string, targetId: string) => {
      const api = window.harvesterAPI;
      if (!api) return;
      try {
        const updated = await api.resumeScheduleWorker(taskId, targetId);
        setSchedules(updated);
        pushToast('info', '已通知该并行标签页继续采集');
      } catch (err) {
        pushToast(
          'error',
          '恢复并行采集失败',
          err instanceof Error ? err.message : String(err)
        );
      }
    },
    [pushToast]
  );

  const historyDraftPlugins = useMemo(() => {
    const map: Record<string, WebHarvesterPlugin> = {};
    for (const item of history) {
      if (item.runId && item.draftPlugin) {
        map[item.runId] = item.draftPlugin;
      }
    }
    return map;
  }, [history]);

  const handleAddPluginToSchedule = useCallback((plugin: WebHarvesterPlugin) => {
    setSchedulePreseedPlugin(plugin);
    setActiveView('schedules');
  }, []);

  const handleOpenScheduleResultRun = useCallback(
    async (runId: string) => {
      await refreshHistory();
      setReadingDetail(null);
      setSelectedResultRunId(runId);
      setActiveView('result');
    },
    [refreshHistory]
  );

  // Settings callbacks (inside SideSheet)
  const handleSaveSettings = useCallback(
    async (patch: Partial<AppSettings>) => {
      const api = window.harvesterAPI;
      if (!api) return;
      try {
        const updated = await api.saveSettings(patch);
        setSettings(updated);
        pushToast('success', '设置已保存');
      } catch (err) {
        pushToast(
          'error',
          '保存设置失败',
          err instanceof Error ? err.message : String(err)
        );
        throw err;
      }
    },
    [pushToast]
  );

  const handleTestAiConnection = useCallback(async (candidate: AppSettings) => {
    const api = window.harvesterAPI;
    if (!api) {
      return { ok: false, message: '未检测到桌面后端连接', latencyMs: 0 };
    }
    return api.testAiConnection(candidate);
  }, []);

  const handleClearBrowserSession = useCallback(async () => {
    const api = window.harvesterAPI;
    if (!api) return;
    try {
      await api.clearBrowserSession();
      pushToast('success', '已清理浏览器登录态', '站点 Cookie 与缓存已清空');
    } catch (err) {
      pushToast(
        'error',
        '清理浏览器登录态失败',
        err instanceof Error ? err.message : String(err)
      );
    }
  }, [pushToast]);

  const handleOpenExternalUrl = useCallback(
    async (url: string) => {
      const api = window.harvesterAPI;
      if (api?.openExternalUrl) {
        await api.openExternalUrl(url).catch(() => {});
      } else {
        window.open(url, '_blank', 'noopener,noreferrer');
      }
    },
    []
  );

  const handleCompleteOnboarding = useCallback(
    async (patch: Partial<AppSettings>) => {
      const api = window.harvesterAPI;
      if (!api) return;
      try {
        const updated = await api.saveSettings({ ...patch, onboardingCompleted: true });
        setSettings(updated);
        setManualOnboardingOpen(false);
        pushToast('success', 'AI 配置完成，可以开始采集了', `当前模型：${updated.model}`);
      } catch (err) {
        pushToast(
          'error',
          '保存 AI 配置失败',
          err instanceof Error ? err.message : String(err)
        );
        throw err;
      }
    },
    [pushToast]
  );

  const handleSkipOnboarding = useCallback(async () => {
    const api = window.harvesterAPI;
    if (!api) {
      setManualOnboardingOpen(false);
      return;
    }
    try {
      const updated = await api.saveSettings({ onboardingCompleted: true });
      setSettings(updated);
      setManualOnboardingOpen(false);
      pushToast('info', '已进入工作台', '可先导入 0-Token 本地插件，随时点击右上角设置配置 AI Key');
    } catch (err) {
      pushToast(
        'error',
        '进入工作台失败',
        err instanceof Error ? err.message : String(err)
      );
    }
  }, [pushToast]);

  // Unified deduplicated reverse-chronological multi-task results list (live run overrides same runId in history)
  const resultItems: ResultSnapshot[] = useMemo(() => {
    const map = new Map<string, ResultSnapshot>();

    for (const item of history) {
      map.set(item.runId, {
        source: 'history',
        runId: item.runId,
        title: item.title,
        url: item.url,
        prompt: item.prompt,
        mode: item.mode,
        pluginName: item.pluginName,
        pageType: item.pageType,
        currentPage: 1,
        columns: item.columns,
        rows: item.rows,
        refinedNote: item.refinedNote,
        hasOriginalBackup: Boolean(item.originalSnapshot),
        article: item.article,
        draftPlugin: item.draftPlugin,
        tokenUsage: item.tokenUsage,
        startedAt: item.startedAt,
        finishedAt: item.finishedAt,
      });
    }

    if (harvestState && (harvestState.rows.length > 0 || harvestState.article)) {
      const existingHistory = map.get(harvestState.runId);
      const browserMatchesHarvest =
        Boolean(browserState.title) &&
        Boolean(browserState.url) &&
        Boolean(harvestState.url) &&
        (() => {
          try {
            return new URL(browserState.url).origin === new URL(harvestState.url).origin;
          } catch {
            return browserState.url === harvestState.url;
          }
        })();
      map.set(harvestState.runId, {
        source: 'live',
        runId: harvestState.runId,
        title:
          harvestState.article?.title ||
          harvestState.draftPlugin?.name ||
          harvestState.pluginName ||
          existingHistory?.title ||
          (browserMatchesHarvest ? browserState.title : '') ||
          harvestState.url,
        url: harvestState.url,
        prompt: harvestState.prompt,
        mode: harvestState.mode,
        activeTier: harvestState.activeTier,
        pluginName: harvestState.pluginName,
        pageType: harvestState.pageType,
        currentPage: harvestState.currentPage,
        columns: harvestState.columns,
        rows: harvestState.rows,
        refinedNote: harvestState.refinedNote || existingHistory?.refinedNote,
        hasOriginalBackup: Boolean(
          harvestState.originalSnapshot || existingHistory?.hasOriginalBackup
        ),
        article: harvestState.article,
        draftPlugin: harvestState.draftPlugin,
        tokenUsage: harvestState.tokenUsage,
        startedAt: harvestState.startedAt,
        finishedAt: harvestState.finishedAt,
      });
    }

    return Array.from(map.values()).sort((a, b) => {
      const ta = Date.parse(a.startedAt || '') || 0;
      const tb = Date.parse(b.startedAt || '') || 0;
      if (tb !== ta) return tb - ta;
      return (b.startedAt || '').localeCompare(a.startedAt || '');
    });
  }, [history, harvestState, browserState.title, browserState.url]);

  const activeSelectedResult = useMemo(() => {
    if (resultItems.length === 0) return null;
    if (selectedResultRunId) {
      const hit = resultItems.find((it) => it.runId === selectedResultRunId);
      if (hit) return hit;
    }
    return resultItems[0] || null;
  }, [resultItems, selectedResultRunId]);

  uiContextRef.current = {
    activeView,
    ...(activeSelectedResult
      ? {
          selectedResultId: activeSelectedResult.runId,
          selectedResultTitle: activeSelectedResult.title,
          selectedResultUrl: activeSelectedResult.url,
          selectedResultRowCount: activeSelectedResult.rows.length,
          selectedResultColumns: activeSelectedResult.columns.map(
            (c) => `${c.key}(${c.label})`
          ),
        }
      : {}),
  };

  const handleSelectResult = useCallback((runId: string) => {
    setReadingDetail(null);
    setSelectedResultRunId(runId);
  }, []);

  const handleDeleteResult = useCallback(
    async (runId: string) => {
      const api = window.harvesterAPI;
      const deletedIdx = resultItems.findIndex((it) => it.runId === runId);
      const remaining = resultItems.filter((it) => it.runId !== runId);
      const isDeletingCurrent =
        selectedResultRunId === runId ||
        (!selectedResultRunId && resultItems[0]?.runId === runId);
      const nextSelectedId = isDeletingCurrent
        ? (deletedIdx >= 0 && deletedIdx < remaining.length
            ? remaining[deletedIdx].runId
            : remaining[remaining.length - 1]?.runId ?? null)
        : selectedResultRunId;

      if (api) {
        try {
          const updated = await api.deleteHistory(runId);
          setHistory(updated);
        } catch (err) {
          pushToast(
            'error',
            '删除采集结果失败',
            err instanceof Error ? err.message : String(err)
          );
          return;
        }
      } else {
        setHistory((prev) => prev.filter((item) => item.runId !== runId));
      }

      if (harvestState?.runId === runId) {
        setHarvestState(null);
        prevStatusRef.current = 'idle';
        prevRunIdRef.current = null;
      }
      if (lastLiveRunIdRef.current === runId) {
        lastLiveRunIdRef.current = null;
      }
      if (isDeletingCurrent) {
        setEnrichModalOpen(false);
      }

      setReadingDetail(null);
      setSelectedResultRunId(nextSelectedId);
      pushToast('info', '已删除采集结果');
    },
    [harvestState?.runId, pushToast, resultItems, selectedResultRunId]
  );

  const handleExportResult = useCallback(
    async (item: ResultSnapshot, format: ExportDataRequest['format']) => {
      await handleExportData({
        format,
        title: item.title || '采集结果',
        columns: item.columns,
        rows: item.rows,
        article: item.article,
      });
    },
    [handleExportData]
  );

  const anyTabPausedHuman = browserTabsState.tabs.some((t) => t.agentStatus === 'paused_human');
  const anyTabRunning = browserTabsState.tabs.some((t) => t.agentStatus === 'running');

  const isLiveActive =
    harvestState?.status === 'running' ||
    harvestState?.status === 'paused_human' ||
    anyTabRunning ||
    anyTabPausedHuman;

  const topBarHarvestStatus: HarvestRunState['status'] =
    anyTabPausedHuman || harvestState?.status === 'paused_human'
      ? 'paused_human'
      : anyTabRunning || harvestState?.status === 'running'
        ? 'running'
        : (harvestState?.status ?? 'idle');

  const runningRunId =
    harvestState &&
    (harvestState.status === 'running' || harvestState.status === 'paused_human')
      ? harvestState.runId
      : null;

  const healablePlugin = useMemo(() => {
    if (!harvestState?.pluginId) return null;
    return plugins.find((p) => p.id === harvestState.pluginId) ?? null;
  }, [harvestState?.pluginId, plugins]);

  return (
    <div className="h-screen w-screen overflow-hidden flex flex-col bg-white text-[#1c1f23]">
      {/* Single 46px Unified macOS Title Bar */}
      <TopBar
        activeView={activeView}
        onChangeView={setActiveView}
        harvestStatus={topBarHarvestStatus}
        resultCount={resultItems.length}
        pluginCount={plugins.length}
        scheduleCount={schedules.length}
        scheduleRunning={schedules.some((s) => s.lastStatus === 'running')}
        scheduleNeedsHuman={schedules.some((s) =>
          (s.activeWorkers || []).some((w) => w.status === 'paused_human')
        )}
        hasApiKey={Boolean(settings?.apiKey?.trim())}
        onOpenSettings={() => setShowSettingsSheet(true)}
        disableDrag={hasAnyModalOpen}
      />

      {/* Dual-Pane Main Stage: Wide Left Stage + Persistent 376px Right Multimodal Agent Chat */}
      <div className="flex-1 flex min-h-0 overflow-hidden">
        {/* Left Primary Stage */}
        <main className="flex-1 min-w-0 min-h-0 flex flex-col overflow-hidden bg-white">
          {activeView === 'browser' && (
            <BrowserStagePane
              browserState={browserState}
              browserTabsState={browserTabsState}
              browserVisible={shouldShowBrowser}
              plugins={plugins}
              regionCaptureActive={regionCaptureActive}
              isBusy={isStarting || isLiveActive}
              aiVeilStage={browserChromeVeilStage}
              onSyncBounds={handleSyncBrowserBounds}
              onNavigate={handleNavigateBrowser}
              onBack={handleBrowserBack}
              onForward={handleBrowserForward}
              onReload={handleBrowserReload}
              onSetZoom={handleSetBrowserZoom}
              onCancelRegionCapture={handleCancelRegionCapture}
              onRunPlugin={handleRunPlugin}
              onCreateTab={handleCreateBrowserTab}
              onSwitchTab={handleSwitchBrowserTab}
              onCloseTab={handleCloseBrowserTab}
              onResumeTabHuman={handleResumeBrowserTabHuman}
              onStopTab={handleStopBrowserTab}
            />
          )}

          {activeView === 'result' && (
            <ResultStagePane
              items={resultItems}
              selectedRunId={selectedResultRunId}
              runningRunId={runningRunId}
              isLiveActive={isLiveActive}
              enrichModalOpen={enrichModalOpen}
              readingDetail={readingDetail}
              onSelectResult={handleSelectResult}
              onDeleteResult={handleDeleteResult}
              onDeleteModalOpenChange={setResultDeleteModalOpen}
              onExportResult={handleExportResult}
              onChangeEnrichModalOpen={setEnrichModalOpen}
              onChangeReadingDetail={setReadingDetail}
              onEnrichDetail={handleEnrichDetail}
              onOpenPackageModal={(draft) => setPackagingDraft(draft)}
              onExportData={handleExportData}
              onRefineRows={handleRefineRows}
              onRestoreOriginal={handleRestoreOriginal}
              refineProgress={refineProgress}
              onCopyText={handleCopyText}
            />
          )}

          {activeView === 'plugins' && (
            <PluginCenterView
              plugins={plugins}
              isStarting={isStarting || isLiveActive}
              inspectingPlugin={inspectingPlugin}
              onInspectPlugin={setInspectingPlugin}
              onRunPlugin={handleRunPlugin}
              onAddToSchedule={handleAddPluginToSchedule}
              onExportPluginFile={handleExportPluginFile}
              onCopyPluginJson={handleCopyPluginJson}
              onDeletePlugin={handleDeletePlugin}
              onDeleteModalOpenChange={setPluginDeleteModalOpen}
              onImportPluginFile={handleImportPluginFile}
              onOpenImportPluginJson={() => setShowImportJsonModal(true)}
            />
          )}

          {activeView === 'schedules' && (
            <ScheduleView
              tasks={schedules}
              plugins={plugins}
              modalOpen={scheduleModalOpen}
              onChangeModalOpen={setScheduleModalOpen}
              onSaveTask={handleSaveSchedule}
              onDeleteTask={handleDeleteSchedule}
              onDeleteModalOpenChange={setScheduleDeleteModalOpen}
              onToggleTask={handleToggleSchedule}
              onRunTaskNow={handleRunScheduleNow}
              onStopTaskRun={handleStopScheduleRun}
              onToggleWorkerWindow={handleToggleScheduleWorkerWindow}
              onResumeWorker={handleResumeScheduleWorker}
              onOpenResultRun={(runId) => void handleOpenScheduleResultRun(runId)}
              preseedPlugin={schedulePreseedPlugin}
              onConsumePreseedPlugin={() => setSchedulePreseedPlugin(null)}
              historyDraftPlugins={historyDraftPlugins}
              onPackageDraftPlugin={(draft) => setPackagingDraft(draft)}
            />
          )}
        </main>

        {/* Right Persistent Resizable & Collapsible Multimodal Agent Chat Pane */}
        <AgentChatPane
          messages={chatMessages}
          sessions={chatSessions}
          activeSessionId={activeChatSessionId}
          runState={harvestState}
          pendingImages={pendingImages}
          regionCaptureActive={regionCaptureActive}
          isCapturingViewport={isCapturingViewport}
          isSending={isSendingChat}
          isHealing={isHealing}
          hasRealPage={canOperateBrowser}
          width={chatWidth}
          collapsed={chatCollapsed}
          onChangeWidth={handleChangeChatWidth}
          onToggleCollapse={handleToggleChatCollapse}
          onCopyText={handleCopyText}
          onSendMessage={handleSendChatMessage}
          onClearChat={handleClearChat}
          onSwitchSession={handleSwitchChatSession}
          onRenameSession={handleRenameChatSession}
          onDeleteSession={handleDeleteChatSession}
          onAddPendingImages={handleAddPendingImages}
          onRemovePendingImage={handleRemovePendingImage}
          onPreviewImage={setPreviewImage}
          onStartRegionCapture={handleStartRegionCapture}
          onCancelRegionCapture={handleCancelRegionCapture}
          onCaptureViewport={() => void handleCaptureViewport()}
          onResumeHuman={handleResumeHuman}
          onStopHarvest={() => void handleStopHarvest()}
          onViewResult={(runId) => void handleViewResultFromChat(runId)}
          onPackageResultPlugin={(runId) => void handlePackageResultPluginFromChat(runId)}
          onHealPlugin={(pluginId, url) => void handleHealPlugin(pluginId, url)}
          healablePlugin={healablePlugin}
          onConfirmModalOpenChange={setChatDeleteModalOpen}
        />
      </div>

      {/* Settings SideSheet */}
      <SideSheet
        title="设置"
        visible={showSettingsSheet}
        motion={false}
        onCancel={() => setShowSettingsSheet(false)}
        width={580}
        bodyStyle={{ padding: '16px 20px' }}
      >
        <SettingsView
          settings={settings}
          embedded
          onSaveSettings={handleSaveSettings}
          onTestAiConnection={handleTestAiConnection}
          onClearBrowserSession={handleClearBrowserSession}
          onOpenOnboarding={() => {
            setShowSettingsSheet(false);
            setManualOnboardingOpen(true);
          }}
          onOpenExternalUrl={handleOpenExternalUrl}
        />
      </SideSheet>

      {/* First-Run Novice Onboarding / Manual Re-Open Guide */}
      {showOnboarding && (
        <OnboardingView
          settings={settings}
          canDismiss={!showFirstRunOnboarding}
          onDismiss={() => setManualOnboardingOpen(false)}
          onComplete={handleCompleteOnboarding}
          onSkip={handleSkipOnboarding}
          onTestAiConnection={handleTestAiConnection}
          onOpenExternalUrl={handleOpenExternalUrl}
        />
      )}

      {/* Package Plugin Modal */}
      {packagingDraft && (
        <PackagePluginModal
          key={packagingDraft.id || packagingDraft.defaultUrl || 'draft'}
          draft={packagingDraft}
          defaultAuthorName={settings?.authorName}
          onClose={() => setPackagingDraft(null)}
          onInstallPlugin={handleInstallPlugin}
          onExportPluginFile={handleExportPluginFile}
          onCopyPluginJson={handleCopyPluginJson}
        />
      )}

      {/* Paste Plugin JSON Import Modal */}
      {showImportJsonModal && (
        <ImportPluginJsonModal
          onClose={() => setShowImportJsonModal(false)}
          onImportJson={handleImportPluginJson}
          onImportFile={handleImportPluginFile}
        />
      )}

      {/* Full-Size Image Attachment Preview Modal */}
      <Modal
        visible={Boolean(previewImage)}
        motion={false}
        title={previewImage?.label || '图片预览'}
        width={720}
        centered
        footer={null}
        maskClosable
        onCancel={() => setPreviewImage(null)}
        bodyStyle={{ padding: '12px 20px 20px' }}
      >
        {previewImage && (
          <div className="space-y-3">
            <div
              className="rounded-[6px] bg-[#fafafa] p-2 flex items-center justify-center max-h-[62vh] overflow-auto"
              style={{ border: '1px solid var(--semi-color-border, rgba(28, 31, 35, 0.08))' }}
            >
              <img
                src={previewImage.dataUrl}
                alt={previewImage.label}
                className="max-w-full max-h-[58vh] object-contain rounded-[4px]"
              />
            </div>

            {previewImage.regionContext && (
              <div
                className="rounded-[6px] bg-[#f9fafb] px-3 py-2.5 text-[12px] space-y-1.5"
                style={{ border: '1px solid var(--semi-color-border, rgba(28, 31, 35, 0.08))' }}
              >
                <div className="flex items-center gap-2">
                  <Tag size="small" color="blue" type="light">
                    已绑定 DOM 上下文
                  </Tag>
                  <span className="font-mono-code text-[11.5px] text-[rgba(28,31,35,0.58)] truncate">
                    {previewImage.regionContext.pageUrl}
                  </span>
                </div>
                {previewImage.regionContext.matchedSelectors.length > 0 && (
                  <div className="font-mono-code text-[11.5px] text-[#0064fa] break-all selectable">
                    {previewImage.regionContext.matchedSelectors.slice(0, 3).join(' , ')}
                  </div>
                )}
                {previewImage.regionContext.sampleText && (
                  <div className="text-[rgba(28,31,35,0.68)] line-clamp-2">
                    {previewImage.regionContext.sampleText}
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </Modal>

      {/* Non-Occluded Floating Toast Stack (strictly inside right chat column) */}
      <ToastStack
        toasts={toasts}
        onDismiss={dismissToast}
        maxWidth={chatCollapsed ? undefined : Math.max(240, chatWidth - 24)}
      />
    </div>
  );
};

export default App;

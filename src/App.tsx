import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Modal, SideSheet, Tag } from '@douyinfe/semi-ui-19';
import type {
  AgentChatMessage,
  AppSettings,
  BrowserBounds,
  BrowserEngineMode,
  BrowserState,
  ChatImageAttachment,
  ChatSessionSummary,
  ChromeBridgeStatus,
  ColumnDef,
  EngineSwitchPrompt,
  EnrichDetailRequest,
  ExportDataRequest,
  HarvestHistoryItem,
  HarvestRunState,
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
import { PackagePluginModal } from './components/PackagePluginModal';
import { ImportPluginJsonModal } from './components/ImportPluginJsonModal';
import { ChromeSwitchModal } from './components/ChromeSwitchModal';
import { ToastStack } from './components/Toast';
import type {
  DetailReaderItem,
  MainView,
  ResultSnapshot,
  ToastItem,
  ToastLevel,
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

const INITIAL_ENGINE_STATUS: ChromeBridgeStatus = {
  mode: 'embedded',
  connected: false,
  port: 17892,
  extensionDirPath: '',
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
  const [engineStatus, setEngineStatus] =
    useState<ChromeBridgeStatus>(INITIAL_ENGINE_STATUS);
  const [chromePreviewUrl, setChromePreviewUrl] = useState<string | null>(null);
  const [isRefreshingPreview, setIsRefreshingPreview] = useState(false);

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

  // All Modals & SideSheets (strictly tracked for WebContentsView anti-occlusion)
  const [showSettingsSheet, setShowSettingsSheet] = useState(false);
  const [engineMenuOpen, setEngineMenuOpen] = useState(false);
  const [packagingDraft, setPackagingDraft] = useState<WebHarvesterPlugin | null>(null);
  const [showImportJsonModal, setShowImportJsonModal] = useState(false);
  const [enrichModalOpen, setEnrichModalOpen] = useState(false);
  const [readingDetail, setReadingDetail] = useState<DetailReaderItem | null>(null);
  const [inspectingPlugin, setInspectingPlugin] = useState<WebHarvesterPlugin | null>(null);
  const [previewImage, setPreviewImage] = useState<ChatImageAttachment | null>(null);
  const [switchPrompt, setSwitchPrompt] = useState<EngineSwitchPrompt | null>(null);
  const [isResolvingSwitchPrompt, setIsResolvingSwitchPrompt] = useState(false);
  const [switchPromptError, setSwitchPromptError] = useState<string | null>(null);

  // Async action flags
  const [isStarting, setIsStarting] = useState(false);
  const [isHealing, setIsHealing] = useState(false);

  // Toasts (docked exclusively inside right 376px chat zone)
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const prevStatusRef = useRef<HarvestRunState['status']>('idle');
  const prevBrowserUrlRef = useRef<string>('');
  const prevChromeConnectedRef = useRef<boolean>(false);
  const lastLiveRunIdRef = useRef<string | null>(null);
  const pausedScheduleWorkersRef = useRef<Set<string>>(new Set());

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
      api.getBrowserEngineStatus().catch(() => null),
      api.listSchedules().catch(() => []),
    ]).then(
      ([
        loadedSettings,
        loadedPlugins,
        loadedHistory,
        loadedHarvest,
        loadedChatSessions,
        loadedEngine,
        loadedSchedules,
      ]) => {
        if (!mounted) return;
        if (loadedSettings) setSettings(loadedSettings);
        if (loadedPlugins) setPlugins(loadedPlugins);
        if (loadedHistory) setHistory(loadedHistory);
        if (loadedHarvest) {
          setHarvestState(loadedHarvest);
          prevStatusRef.current = loadedHarvest.status;
        }
        if (loadedChatSessions) {
          setActiveChatSessionId(loadedChatSessions.activeSessionId);
          setChatSessions(loadedChatSessions.sessions);
          setChatMessages(loadedChatSessions.messages);
        }
        if (loadedEngine) {
          setEngineStatus(loadedEngine);
          prevChromeConnectedRef.current = loadedEngine.connected;
        }
        if (loadedSchedules) {
          setSchedules(loadedSchedules);
        }
      }
    );

    const unsubHarvest = api.onHarvestUpdate((nextState) => {
      const prevStatus = prevStatusRef.current;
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

    const unsubEngine = api.onBrowserEngineStatus((nextEngine) => {
      const wasConnected = prevChromeConnectedRef.current;
      prevChromeConnectedRef.current = nextEngine.connected;
      setEngineStatus(nextEngine);
      if (!nextEngine.connected) {
        setChromePreviewUrl(null);
      } else {
        setSwitchPromptError(null);
        if (!wasConnected && nextEngine.mode === 'chrome_extension') {
          pushToast(
            'success',
            '已连接到本机 Chrome',
            nextEngine.activeTabTitle || nextEngine.activeTabUrl || '可直接通过对话操控采集'
          );
        }
      }
    });

    const unsubSwitchPrompt = api.onBrowserSwitchPrompt((nextPrompt) => {
      setSwitchPrompt(nextPrompt);
      setSwitchPromptError(null);
      setIsResolvingSwitchPrompt(false);
    });

    const unsubChat = api.onChatMessages((nextMessages) => {
      setChatMessages(nextMessages);
    });

    const unsubChatSessions = api.onChatSessions((nextState) => {
      setActiveChatSessionId(nextState.activeSessionId);
      setChatSessions(nextState.sessions);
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

    return () => {
      mounted = false;
      unsubHarvest();
      unsubBrowser();
      unsubEngine();
      unsubSwitchPrompt();
      unsubChat();
      unsubChatSessions();
      unsubSchedules();
      unsubRegion();
      api.setBrowserVisible(false).catch(() => {});
    };
  }, [pushToast, refreshHistory, refreshPlugins]);

  // Keep plugins & result history fresh when switching tabs
  useEffect(() => {
    if (activeView === 'plugins') {
      void refreshPlugins();
    } else if (activeView === 'result') {
      void refreshHistory();
    }
  }, [activeView, refreshPlugins, refreshHistory]);

  // Strict Electron WebContentsView Anti-Occlusion Guard:
  // Visible ONLY when activeView === 'browser', engineMode === 'embedded', a real page is loaded, AND zero Modal/SideSheet is open.
  const isChromeMode = engineStatus.mode === 'chrome_extension';
  const effectiveBrowserUrl = isChromeMode
    ? engineStatus.activeTabUrl || browserState.url || ''
    : browserState.url;

  const hasRealPage = Boolean(
    effectiveBrowserUrl &&
      effectiveBrowserUrl !== 'about:blank' &&
      !effectiveBrowserUrl.startsWith('chrome://')
  );

  const canOperateBrowser = isChromeMode
    ? engineStatus.connected && hasRealPage
    : hasRealPage;

  const hasAnyModalOpen = Boolean(
    showSettingsSheet ||
      engineMenuOpen ||
      scheduleModalOpen ||
      packagingDraft ||
      showImportJsonModal ||
      enrichModalOpen ||
      readingDetail ||
      inspectingPlugin ||
      previewImage ||
      switchPrompt
  );

  const shouldShowBrowser =
    activeView === 'browser' &&
    engineStatus.mode === 'embedded' &&
    hasRealPage &&
    !hasAnyModalOpen;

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

  // Browser zoom & refresh keyboard shortcuts (Cmd/Ctrl +, -, 0, R)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || activeView !== 'browser' || !canOperateBrowser) return;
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
  }, [activeView, canOperateBrowser, browserState.zoomFactor, handleSetBrowserZoom, handleBrowserReload]);

  const handleStartRegionCapture = useCallback(() => {
    const api = window.harvesterAPI;
    if (!api) return;
    if (!canOperateBrowser) {
      pushToast(
        'warning',
        isChromeMode ? '本机 Chrome 尚未连接或无有效网页' : '请先打开目标网页',
        isChromeMode
          ? '请先连接 Chrome 扩展并打开任意网页标签页'
          : '打开网页后即可拖拽框选目标区域'
      );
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
  }, [activeView, canOperateBrowser, isChromeMode, pushToast]);

  const handleCancelRegionCapture = useCallback(() => {
    setRegionCaptureActive(false);
    window.harvesterAPI?.cancelRegionCapture().catch(() => {});
  }, []);

  const handleCaptureViewport = useCallback(async () => {
    const api = window.harvesterAPI;
    if (!api || isCapturingViewport) return;
    if (!canOperateBrowser) {
      pushToast(
        'warning',
        isChromeMode ? '本机 Chrome 尚未连接或无有效网页' : '请先打开目标网页'
      );
      return;
    }
    setIsCapturingViewport(true);
    try {
      const attachment = await api.captureViewportScreenshot();
      if (attachment) {
        if (isChromeMode) {
          setChromePreviewUrl(attachment.dataUrl);
        }
        setPendingImages((prev) => [...prev.slice(-3), attachment]);
        pushToast(
          'success',
          isChromeMode ? '已截取 Chrome 画面' : '已截取当前画面',
          '已加入右侧对话附件'
        );
      } else {
        pushToast('warning', '暂无法截取当前画面', '请等待页面加载完成后重试');
      }
    } catch {
      pushToast('error', '截屏失败');
    } finally {
      setIsCapturingViewport(false);
    }
  }, [canOperateBrowser, isChromeMode, isCapturingViewport, pushToast]);

  const handleChangeEngineMode = useCallback(
    async (mode: BrowserEngineMode) => {
      const api = window.harvesterAPI;
      if (!api) return;
      setActiveView('browser');
      setRegionCaptureActive(false);
      try {
        const nextStatus = await api.setBrowserEngineMode(mode);
        setEngineStatus(nextStatus);
        prevChromeConnectedRef.current = nextStatus.connected;
        if (mode === 'embedded') {
          pushToast('info', '已切换至内置浏览器');
        } else if (nextStatus.connected) {
          pushToast(
            'success',
            '已切换至本机 Chrome',
            nextStatus.activeTabTitle || nextStatus.activeTabUrl || '实时同步中'
          );
        }
      } catch (err) {
        pushToast(
          'error',
          '切换浏览器引擎失败',
          err instanceof Error ? err.message : String(err)
        );
      }
    },
    [pushToast]
  );

  const handleOpenChromeExtensionDir = useCallback(async () => {
    const api = window.harvesterAPI;
    if (!api) return;
    try {
      const res = await api.openChromeExtensionDir();
      if (res.ok) {
        pushToast('info', '已打开扩展目录', res.path);
      } else {
        pushToast('error', '无法打开扩展目录', res.path);
      }
    } catch {
      pushToast('error', '打开扩展目录失败');
    }
  }, [pushToast]);

  const handleActivateChromeApp = useCallback(() => {
    window.harvesterAPI?.activateChromeApp().catch(() => {});
  }, []);

  const handleApproveSwitchPrompt = useCallback(async (rememberDomain = false) => {
    const api = window.harvesterAPI;
    if (!api || !switchPrompt || isResolvingSwitchPrompt) return;
    setIsResolvingSwitchPrompt(true);
    setSwitchPromptError(null);
    try {
      const res = await api.resolveEngineSwitchPrompt(
        switchPrompt.requestId,
        true,
        rememberDomain
      );
      if (!res.ok) {
        setSwitchPromptError(
          res.error || '请先在 Chrome 中加载扩展，显示已连接后再点击允许'
        );
        return;
      }
      setSwitchPrompt(null);
      setActiveView('browser');
      if (rememberDomain) {
        const refreshed = await api.getSettings().catch(() => null);
        if (refreshed) setSettings(refreshed);
      }
      pushToast(
        'success',
        '已切换至本机 Chrome',
        rememberDomain
          ? '已记住该网站审批策略，下次自动切换本机 Chrome'
          : '正在使用你的 Chrome 标签页继续采集'
      );
    } catch (err) {
      setSwitchPromptError(
        err instanceof Error ? err.message : '切换失败，请重试'
      );
    } finally {
      setIsResolvingSwitchPrompt(false);
    }
  }, [isResolvingSwitchPrompt, pushToast, switchPrompt]);

  const handleDeclineSwitchPrompt = useCallback(async () => {
    const api = window.harvesterAPI;
    if (!switchPrompt) return;
    const reqId = switchPrompt.requestId;
    setSwitchPrompt(null);
    setSwitchPromptError(null);
    setIsResolvingSwitchPrompt(false);
    if (api) {
      await api.resolveEngineSwitchPrompt(reqId, false).catch(() => {});
    }
  }, [switchPrompt]);

  const handleRefreshChromePreview = useCallback(async () => {
    const api = window.harvesterAPI;
    if (!api || isRefreshingPreview || !canOperateBrowser) return;
    setIsRefreshingPreview(true);
    try {
      const attachment = await api.captureViewportScreenshot();
      if (attachment) {
        setChromePreviewUrl(attachment.dataUrl);
      } else {
        pushToast(
          'warning',
          '暂无法获取 Chrome 画面预览',
          '请确认 Chrome 窗口未最小化，或在 chrome://extensions 点刷新更新扩展至 v1.0.1（不影响采集）'
        );
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : '';
      pushToast(
        'warning',
        '暂无法刷新 Chrome 预览',
        msg
          ? msg.slice(0, 72)
          : '请在 chrome://extensions 刷新扩展至 v1.0.1 后重试（不影响正常采集）'
      );
    } finally {
      setIsRefreshingPreview(false);
    }
  }, [canOperateBrowser, isRefreshingPreview, pushToast]);

  // Conversational multimodal Agent callbacks
  const handleSendChatMessage = useCallback(
    async (text: string, images: ChatImageAttachment[]) => {
      const api = window.harvesterAPI;
      if (!api) {
        pushToast('warning', '当前不在桌面客户端环境中', '请通过桌面应用启动');
        return;
      }
      setIsSendingChat(true);
      setPendingImages([]);
      try {
        const nextMessages = await api.sendChatMessage({ text, images });
        setChatMessages(nextMessages);
      } catch (err) {
        setPendingImages(images);
        pushToast(
          'error',
          '发送指令失败',
          err instanceof Error ? err.message : String(err)
        );
      } finally {
        setIsSendingChat(false);
      }
    },
    [pushToast]
  );

  const handleClearChat = useCallback(async () => {
    const api = window.harvesterAPI;
    if (!api) return;
    try {
      const next = await api.createChatSession();
      setActiveChatSessionId(next.activeSessionId);
      setChatSessions(next.sessions);
      setChatMessages(next.messages);
      setPendingImages([]);
    } catch {
      // Ignore create session failure
    }
  }, []);

  const handleSwitchChatSession = useCallback(async (sessionId: string) => {
    const api = window.harvesterAPI;
    if (!api) return;
    try {
      const next = await api.switchChatSession(sessionId);
      setActiveChatSessionId(next.activeSessionId);
      setChatSessions(next.sessions);
      setChatMessages(next.messages);
      setPendingImages([]);
    } catch {
      // Ignore switch failure
    }
  }, []);

  const handleRenameChatSession = useCallback(
    async (sessionId: string, title: string) => {
      const api = window.harvesterAPI;
      if (!api) return;
      try {
        const next = await api.renameChatSession(sessionId, title);
        setActiveChatSessionId(next.activeSessionId);
        setChatSessions(next.sessions);
      } catch {
        // Ignore rename failure
      }
    },
    []
  );

  const handleDeleteChatSession = useCallback(
    async (sessionId: string) => {
      const api = window.harvesterAPI;
      if (!api) return;
      try {
        const next = await api.deleteChatSession(sessionId);
        setActiveChatSessionId(next.activeSessionId);
        setChatSessions(next.sessions);
        setChatMessages(next.messages);
        pushToast('info', '已删除历史会话');
      } catch {
        pushToast('error', '删除会话失败');
      }
    },
    [pushToast]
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

  const handleStopHarvest = useCallback(() => {
    window.harvesterAPI?.stopHarvest().catch(() => {});
    pushToast('info', '已发送停止指令');
  }, [pushToast]);

  const handleHealPlugin = useCallback(
    async (pluginId: string, url: string) => {
      const api = window.harvesterAPI;
      if (!api || isHealing) return;
      setIsHealing(true);
      setActiveView('browser');
      try {
        const nextState = await api.healPluginAndRetry(pluginId, url);
        setHarvestState(nextState);
        prevStatusRef.current = nextState.status;
        await refreshPlugins();
        pushToast('success', '已启动 AI 自动修复', '修复完成后将自动更新插件并重试');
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
    [isHealing, pushToast, refreshPlugins]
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
        await refreshHistory();
      }
    },
    [harvestState?.runId, history, refreshHistory]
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
      if (harvestState?.draftPlugin) {
        setPackagingDraft(harvestState.draftPlugin);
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
      const updated = await api.savePlugin(plugin);
      setPlugins(updated);
      pushToast('success', `已安装插件「${plugin.name}」`, '后续访问匹配网址可 0 Token 运行');
    },
    [pushToast]
  );

  const handleExportPluginFile = useCallback(
    async (plugin: WebHarvesterPlugin) => {
      const api = window.harvesterAPI;
      if (!api) return;
      const res = await api.exportPluginFile(plugin);
      if (res.cancelled) return;
      if (res.ok) {
        pushToast('success', '插件文件已导出', res.filePath);
      } else {
        pushToast('error', '导出插件失败', res.error);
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
      const updated = await api.deletePlugin(pluginId);
      setPlugins(updated);
      if (inspectingPlugin?.id === pluginId) {
        setInspectingPlugin(null);
      }
      pushToast('info', '已删除该插件');
    },
    [inspectingPlugin?.id, pushToast]
  );

  const handleImportPluginFile = useCallback(async () => {
    const api = window.harvesterAPI;
    if (!api) return;
    const res = await api.importPluginFile();
    if (res.cancelled) return;
    if (res.ok && res.plugins) {
      setPlugins(res.plugins);
      pushToast('success', `已导入插件「${res.plugin?.name || '采集插件'}」`);
      setActiveView('plugins');
    } else {
      pushToast('error', '导入插件失败', res.error);
    }
  }, [pushToast]);

  const handleImportPluginJson = useCallback(
    async (jsonText: string): Promise<boolean> => {
      const api = window.harvesterAPI;
      if (!api) return false;
      const res = await api.importPluginJson(jsonText);
      if (res.ok && res.plugins) {
        setPlugins(res.plugins);
        pushToast('success', `已导入插件「${res.plugin?.name || '采集插件'}」`);
        setActiveView('plugins');
        return true;
      }
      pushToast('error', '导入失败', res.error);
      return false;
    },
    [pushToast]
  );

  // Result export, refine & copy callbacks
  const handleExportData = useCallback(
    async (req: ExportDataRequest) => {
      const api = window.harvesterAPI;
      if (!api) return;
      const res = await api.exportData(req);
      if (res.cancelled) return;
      if (res.ok) {
        pushToast('success', `已导出 ${req.format.toUpperCase()}`, res.filePath);
      } else {
        pushToast('error', '导出失败', res.error);
      }
    },
    [pushToast]
  );

  const handleRefineRows = useCallback(
    async (params: {
      instruction: string;
      columns: ColumnDef[];
      rows: Record<string, string>[];
    }) => {
      const api = window.harvesterAPI;
      if (!api) return { ok: false, error: '桌面接口未就绪' };
      const res = await api.refineRows(params);
      if (res.ok) {
        pushToast('success', '数据微调完成', res.note);
      } else {
        pushToast('error', '数据微调失败', res.error);
      }
      return res;
    },
    [pushToast]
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
      const updated = await api.saveSchedule(task);
      setSchedules(updated);
      pushToast('success', `已保存任务「${task.name}」`);
    },
    [pushToast]
  );

  const handleDeleteSchedule = useCallback(
    async (taskId: string) => {
      const api = window.harvesterAPI;
      if (!api) return;
      const updated = await api.deleteSchedule(taskId);
      setSchedules(updated);
      pushToast('info', '已删除定时任务');
    },
    [pushToast]
  );

  const handleToggleSchedule = useCallback(
    async (taskId: string, enabled: boolean) => {
      const api = window.harvesterAPI;
      if (!api) return;
      const updated = await api.toggleSchedule(taskId, enabled);
      setSchedules(updated);
      pushToast('info', enabled ? '已启用定时自动触发' : '已暂停定时自动触发');
    },
    [pushToast]
  );

  const handleRunScheduleNow = useCallback(
    async (taskId: string) => {
      const api = window.harvesterAPI;
      if (!api) return;
      const updated = await api.runScheduleNow(taskId);
      setSchedules(updated);
      pushToast('info', '已启动多标签页并行采集', '各个站点将独立并行抓取并保存至「结果」页');
    },
    [pushToast]
  );

  const handleStopScheduleRun = useCallback(
    async (taskId: string) => {
      const api = window.harvesterAPI;
      if (!api) return;
      const updated = await api.stopScheduleRun(taskId);
      setSchedules(updated);
      pushToast('info', '已停止当前并行采集任务');
    },
    [pushToast]
  );

  const handleToggleScheduleWorkerWindow = useCallback(
    async (taskId: string, targetId: string, visible?: boolean) => {
      const api = window.harvesterAPI;
      if (!api) return;
      const updated = await api.toggleScheduleWorkerWindow(taskId, targetId, visible);
      setSchedules(updated);
    },
    []
  );

  const handleResumeScheduleWorker = useCallback(
    async (taskId: string, targetId: string) => {
      const api = window.harvesterAPI;
      if (!api) return;
      const updated = await api.resumeScheduleWorker(taskId, targetId);
      setSchedules(updated);
      pushToast('info', '已通知该并行标签页继续采集');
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
      const updated = await api.saveSettings(patch);
      setSettings(updated);
      pushToast('success', '设置已保存');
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
    await api.clearBrowserSession();
    pushToast('success', '已清理浏览器登录态', '站点 Cookie 与缓存已清空');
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
        article: item.article,
        draftPlugin: item.draftPlugin,
        tokenUsage: item.tokenUsage,
        startedAt: item.startedAt,
        finishedAt: item.finishedAt,
      });
    }

    if (harvestState && (harvestState.rows.length > 0 || harvestState.article)) {
      const existingHistory = map.get(harvestState.runId);
      map.set(harvestState.runId, {
        source: 'live',
        runId: harvestState.runId,
        title:
          harvestState.article?.title ||
          harvestState.draftPlugin?.name ||
          harvestState.pluginName ||
          existingHistory?.title ||
          browserState.title ||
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
  }, [history, harvestState, browserState.title]);

  const handleSelectResult = useCallback((runId: string) => {
    setReadingDetail(null);
    setSelectedResultRunId(runId);
  }, []);

  const handleDeleteResult = useCallback(
    async (runId: string) => {
      const api = window.harvesterAPI;
      const remaining = resultItems.filter((it) => it.runId !== runId);
      const nextSelectedId =
        selectedResultRunId === runId ||
        (!selectedResultRunId && resultItems[0]?.runId === runId)
          ? remaining[0]?.runId ?? null
          : selectedResultRunId;

      if (api) {
        try {
          const updated = await api.deleteHistory(runId);
          setHistory(updated);
        } catch {
          setHistory((prev) => prev.filter((item) => item.runId !== runId));
        }
      } else {
        setHistory((prev) => prev.filter((item) => item.runId !== runId));
      }

      if (harvestState?.runId === runId) {
        setHarvestState(null);
        prevStatusRef.current = 'idle';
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

  const isLiveActive =
    harvestState?.status === 'running' || harvestState?.status === 'paused_human';

  const runningRunId =
    harvestState &&
    (harvestState.status === 'running' || harvestState.status === 'paused_human')
      ? harvestState.runId
      : null;

  return (
    <div className="h-screen w-screen overflow-hidden flex flex-col bg-white text-[#1c1f23]">
      {/* Single 46px Unified macOS Title Bar */}
      <TopBar
        activeView={activeView}
        onChangeView={setActiveView}
        harvestStatus={harvestState?.status ?? 'idle'}
        resultCount={resultItems.length}
        pluginCount={plugins.length}
        scheduleCount={schedules.length}
        scheduleRunning={schedules.some((s) => s.lastStatus === 'running')}
        scheduleNeedsHuman={schedules.some((s) =>
          (s.activeWorkers || []).some((w) => w.status === 'paused_human')
        )}
        hasApiKey={Boolean(settings?.apiKey?.trim())}
        engineMode={engineStatus.mode}
        chromeConnected={engineStatus.connected}
        onChangeEngineMode={(mode) => void handleChangeEngineMode(mode)}
        onOpenSettings={() => setShowSettingsSheet(true)}
        onEngineMenuOpenChange={setEngineMenuOpen}
        disableDrag={hasAnyModalOpen}
      />

      {/* Dual-Pane Main Stage: Wide Left Stage + Persistent 376px Right Multimodal Agent Chat */}
      <div className="flex-1 flex min-h-0 overflow-hidden">
        {/* Left Primary Stage */}
        <main className="flex-1 min-w-0 min-h-0 flex flex-col overflow-hidden bg-white">
          {activeView === 'browser' && (
            <BrowserStagePane
              browserState={browserState}
              browserVisible={shouldShowBrowser}
              engineStatus={engineStatus}
              chromePreviewUrl={chromePreviewUrl}
              isRefreshingPreview={isRefreshingPreview}
              plugins={plugins}
              regionCaptureActive={regionCaptureActive}
              isCapturingViewport={isCapturingViewport}
              isBusy={isStarting || isLiveActive}
              onSyncBounds={handleSyncBrowserBounds}
              onNavigate={handleNavigateBrowser}
              onBack={handleBrowserBack}
              onForward={handleBrowserForward}
              onReload={handleBrowserReload}
              onSetZoom={handleSetBrowserZoom}
              onStartRegionCapture={handleStartRegionCapture}
              onCancelRegionCapture={handleCancelRegionCapture}
              onCaptureViewport={() => void handleCaptureViewport()}
              onRunPlugin={handleRunPlugin}
              onSwitchEngineMode={(mode) => void handleChangeEngineMode(mode)}
              onOpenChromeExtensionDir={() => void handleOpenChromeExtensionDir()}
              onActivateChromeApp={handleActivateChromeApp}
              onRefreshChromePreview={() => void handleRefreshChromePreview()}
              onCopyText={handleCopyText}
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
              onExportResult={handleExportResult}
              onChangeEnrichModalOpen={setEnrichModalOpen}
              onChangeReadingDetail={setReadingDetail}
              onEnrichDetail={handleEnrichDetail}
              onOpenPackageModal={(draft) => setPackagingDraft(draft)}
              onExportData={handleExportData}
              onRefineRows={handleRefineRows}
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
          onStopHarvest={handleStopHarvest}
          onViewResult={(runId) => void handleViewResultFromChat(runId)}
          onPackageResultPlugin={(runId) => void handlePackageResultPluginFromChat(runId)}
          onHealPlugin={(pluginId, url) => void handleHealPlugin(pluginId, url)}
        />
      </div>

      {/* Settings SideSheet */}
      <SideSheet
        title="设置"
        visible={showSettingsSheet}
        motion={false}
        onCancel={() => setShowSettingsSheet(false)}
        width={560}
        bodyStyle={{ padding: '16px 20px' }}
      >
        <SettingsView
          settings={settings}
          embedded
          onSaveSettings={handleSaveSettings}
          onTestAiConnection={handleTestAiConnection}
          onClearBrowserSession={handleClearBrowserSession}
        />
      </SideSheet>

      {/* Package Plugin Modal */}
      {packagingDraft && (
        <PackagePluginModal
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

      {/* AI-Initiated Switch to Local Chrome Confirmation Modal */}
      {switchPrompt && (
        <ChromeSwitchModal
          prompt={switchPrompt}
          engineStatus={engineStatus}
          isResolving={isResolvingSwitchPrompt}
          errorMessage={switchPromptError}
          onApprove={(remember) => void handleApproveSwitchPrompt(remember)}
          onDecline={() => void handleDeclineSwitchPrompt()}
          onOpenChromeExtensionDir={() => void handleOpenChromeExtensionDir()}
          onActivateChromeApp={handleActivateChromeApp}
          onCopyText={handleCopyText}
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

      {/* Non-Occluded Floating Toast Stack (strictly inside right 376px chat column) */}
      <ToastStack toasts={toasts} onDismiss={dismissToast} />
    </div>
  );
};

export default App;

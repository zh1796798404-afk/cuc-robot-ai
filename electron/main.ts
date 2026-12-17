import { app, BrowserWindow, ipcMain, Menu, nativeImage, shell } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { IPC_CHANNELS } from '@shared/ipc';
import { decodePluginShareInput, validatePluginPackage } from '@shared/pluginSchema';
import type {
  AppSettings,
  BrowserBounds,
  ColumnDef,
  EnrichDetailRequest,
  ExportDataRequest,
  ScheduleTask,
  SendChatMessageRequest,
  StartHarvestRequest,
  WebHarvesterPlugin,
} from '@shared/types';
import { applyStealthAppSwitches } from './browserStealth';
import { BrowserEngine } from './browserEngine';
import { BrowserTabManager } from './browserTabManager';
import { HarvestOrchestrator } from './harvestOrchestrator';
import { ChatAgent } from './chatAgent';
import { SchedulerService } from './schedulerService';
import { localStore } from './store';
import { refineRowsWithAi, testAiConnection } from './aiClient';
import {
  exportHarvestData,
  exportPluginPackage,
  importPluginPackageFromFile,
} from './exporter';

// Disable Blink AutomationControlled before app.whenReady() so embedded Chromium matches genuine desktop Chrome
applyStealthAppSwitches();

let mainWindow: BrowserWindow | null = null;
const browserEngine = new BrowserEngine();
const browserTabManager = new BrowserTabManager(browserEngine);
const orchestrator = new HarvestOrchestrator(browserEngine);
const schedulerService = new SchedulerService();
const chatAgent = new ChatAgent(browserEngine, orchestrator, schedulerService);
let ipcRegistered = false;

browserTabManager.onMainEngineChanged((nextMain) => {
  orchestrator.setBrowserEngine(nextMain);
  chatAgent.setBrowserEngine(nextMain);
});

function resolveAppIcon(): Electron.NativeImage | undefined {
  const candidates = [
    path.resolve(__dirname, '../build/icon.png'),
    path.resolve(__dirname, '../public/app-icon.png'),
    path.resolve(process.cwd(), 'build/icon.png'),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) {
      const img = nativeImage.createFromPath(p);
      if (!img.isEmpty()) return img;
    }
  }
  return undefined;
}

function createMainWindow(): BrowserWindow {
  const isMac = process.platform === 'darwin';
  const appIcon = resolveAppIcon();

  if (isMac && appIcon && app.dock) {
    app.dock.setIcon(appIcon);
  }

  const win = new BrowserWindow({
    title: 'cuc robot AI版',
    icon: appIcon,
    width: 1360,
    height: 860,
    minWidth: 1024,
    minHeight: 680,
    show: false,
    backgroundColor: '#FFFFFF',
    ...(isMac
      ? {
          titleBarStyle: 'hiddenInset' as const,
          trafficLightPosition: { x: 16, y: 16 },
        }
      : {}),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  mainWindow = win;
  browserTabManager.attachWindow(win);
  orchestrator.attachWindow(win);
  schedulerService.attachWindow(win);
  schedulerService.attachTabManager(browserTabManager);
  chatAgent.attachWindow(win);
  chatAgent.attachTabManager(browserTabManager);

  win.once('ready-to-show', () => {
    win.show();
  });

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) {
      void shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  win.on('closed', () => {
    if (mainWindow === win) {
      mainWindow = null;
    }
  });

  const devUrl = process.env.VITE_DEV_SERVER_URL;
  if (devUrl) {
    void win.loadURL(devUrl);
  } else {
    void win.loadFile(path.join(__dirname, '../dist/index.html'));
  }

  return win;
}

function registerIpcHandlers(): void {
  if (ipcRegistered) return;
  ipcRegistered = true;

  // Settings & AI
  ipcMain.handle(IPC_CHANNELS.SETTINGS_GET, () => localStore.getSettings());
  ipcMain.handle(IPC_CHANNELS.SETTINGS_SAVE, (_event, patch: Partial<AppSettings>) =>
    localStore.saveSettings(patch)
  );
  ipcMain.handle(IPC_CHANNELS.AI_TEST_CONNECTION, (_event, settings: AppSettings) =>
    testAiConnection(settings)
  );
  ipcMain.handle(IPC_CHANNELS.OS_OPEN_EXTERNAL, async (_event, rawUrl: string) => {
    const url = String(rawUrl || '').trim();
    if (!/^https?:\/\//i.test(url)) {
      return { ok: false, error: '仅允许打开 http/https 外部链接' };
    }
    await shell.openExternal(url);
    return { ok: true };
  });
  ipcMain.handle(
    IPC_CHANNELS.AI_REFINE_ROWS,
    async (
      _event,
      params: {
        runId?: string;
        instruction: string;
        columns: ColumnDef[];
        rows: Record<string, string>[];
      }
    ) => {
      const runId = typeof params.runId === 'string' && params.runId.trim() ? params.runId.trim() : undefined;
      try {
        const settings = localStore.getSettings();
        const result = await refineRowsWithAi({
          settings,
          instruction: params.instruction,
          columns: params.columns,
          rows: params.rows,
          onProgress: (prog) => {
            if (mainWindow && !mainWindow.isDestroyed()) {
              mainWindow.webContents.send(IPC_CHANNELS.AI_REFINE_PROGRESS_EVENT, {
                runId,
                ...prog,
              });
            }
          },
        });
        if (runId) {
          const liveState = orchestrator.getState();
          if (liveState && liveState.runId === runId) {
            orchestrator.applyRefinedRows(
              result.columns,
              result.rows,
              result.note,
              result.usage
            );
          } else {
            localStore.applyRefinedToHistory(runId, result.columns, result.rows, result.note);
          }
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send(IPC_CHANNELS.WORKSPACE_SYNC_EVENT, {
              refreshHistory: true,
              selectResultRunId: runId,
            });
          }
        }
        return {
          ok: true,
          columns: result.columns,
          rows: result.rows,
          note: result.note,
        };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }
  );
  ipcMain.handle(IPC_CHANNELS.HISTORY_RESTORE_ORIGINAL, (_event, rawRunId: string) => {
    const runId = String(rawRunId || '').trim();
    if (!runId) return { ok: false, error: '缺少结果 ID' };
    const restored = localStore.restoreHistoryOriginal(runId);
    orchestrator.restoreOriginalRows(runId);
    if (!restored) return { ok: false, error: '未找到可恢复的历史记录' };
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send(IPC_CHANNELS.WORKSPACE_SYNC_EVENT, {
        refreshHistory: true,
        selectResultRunId: runId,
      });
    }
    return { ok: true };
  });

  // Browser control (proxied cleanly via BrowserTabManager)
  ipcMain.handle(IPC_CHANNELS.BROWSER_SET_BOUNDS, (_event, bounds: BrowserBounds) => {
    browserTabManager.setBounds(bounds);
  });
  ipcMain.handle(IPC_CHANNELS.BROWSER_SET_VISIBLE, (_event, visible: boolean) => {
    browserTabManager.setVisible(visible);
  });
  ipcMain.handle(IPC_CHANNELS.BROWSER_NAVIGATE, async (_event, url: string) => {
    await browserTabManager.getActiveEngine().navigate(url);
  });
  ipcMain.handle(IPC_CHANNELS.BROWSER_BACK, async () => {
    await browserTabManager.getActiveEngine().goBack();
  });
  ipcMain.handle(IPC_CHANNELS.BROWSER_FORWARD, async () => {
    await browserTabManager.getActiveEngine().goForward();
  });
  ipcMain.handle(IPC_CHANNELS.BROWSER_RELOAD, async () => {
    await browserTabManager.getActiveEngine().reload();
  });
  ipcMain.handle(IPC_CHANNELS.BROWSER_SET_ZOOM, async (_event, factor: number) =>
    browserTabManager.getActiveEngine().setZoomFactor(factor)
  );
  ipcMain.handle(IPC_CHANNELS.BROWSER_CLEAR_SESSION, async () => {
    await browserTabManager.getActiveEngine().clearSessionData();
    return { ok: true };
  });
  ipcMain.handle(IPC_CHANNELS.BROWSER_SET_PICKER, async (_event, enabled: boolean) => {
    await browserTabManager.getActiveEngine().setElementPicker(enabled);
  });
  ipcMain.handle(IPC_CHANNELS.BROWSER_CLEAR_HIGHLIGHTS, async () => {
    await browserTabManager.getActiveEngine().clearHighlights();
  });
  ipcMain.handle(IPC_CHANNELS.BROWSER_START_REGION_CAPTURE, async () => {
    await browserTabManager.getActiveEngine().startRegionCapture();
  });
  ipcMain.handle(IPC_CHANNELS.BROWSER_CANCEL_REGION_CAPTURE, async () => {
    await browserTabManager.getActiveEngine().cancelRegionCapture();
  });
  ipcMain.handle(IPC_CHANNELS.BROWSER_CAPTURE_VIEWPORT, async () =>
    browserTabManager.getActiveEngine().captureViewportScreenshot()
  );

  // In-app Multi-Tab Browser IPCs
  ipcMain.handle(IPC_CHANNELS.BROWSER_TABS_LIST, () => browserTabManager.getTabsState());
  ipcMain.handle(IPC_CHANNELS.BROWSER_TABS_CREATE, async (_event, rawUrl?: string) => {
    const url = typeof rawUrl === 'string' && rawUrl.trim() ? rawUrl.trim() : undefined;
    const created = await browserTabManager.createTab({ url, activate: true });
    return created.state;
  });
  ipcMain.handle(IPC_CHANNELS.BROWSER_TABS_SWITCH, (_event, tabId: string) =>
    browserTabManager.switchTab(tabId)
  );
  ipcMain.handle(IPC_CHANNELS.BROWSER_TABS_CLOSE, (_event, tabId: string) =>
    browserTabManager.closeTab(tabId)
  );
  ipcMain.handle(IPC_CHANNELS.BROWSER_TABS_RESUME_HUMAN, (_event, tabId: string) =>
    browserTabManager.resumeTabHuman(tabId)
  );
  ipcMain.handle(IPC_CHANNELS.BROWSER_TABS_STOP, (_event, tabId: string) =>
    browserTabManager.stopTab(tabId)
  );

  // Conversational multimodal Agent (persisted multi-session)
  ipcMain.handle(IPC_CHANNELS.CHAT_SEND, (_event, req: SendChatMessageRequest) =>
    chatAgent.sendMessage(req)
  );
  ipcMain.handle(IPC_CHANNELS.CHAT_GET_MESSAGES, () => chatAgent.getMessages());
  ipcMain.handle(IPC_CHANNELS.CHAT_CLEAR, () => chatAgent.clearMessages());
  ipcMain.handle(IPC_CHANNELS.CHAT_LIST_SESSIONS, () => chatAgent.getSessionsState());
  ipcMain.handle(IPC_CHANNELS.CHAT_CREATE_SESSION, () => chatAgent.createSession());
  ipcMain.handle(IPC_CHANNELS.CHAT_SWITCH_SESSION, (_event, sessionId: string) =>
    chatAgent.switchSession(sessionId)
  );
  ipcMain.handle(
    IPC_CHANNELS.CHAT_RENAME_SESSION,
    (_event, sessionId: string, title: string) =>
      chatAgent.renameSession(sessionId, title)
  );
  ipcMain.handle(IPC_CHANNELS.CHAT_DELETE_SESSION, (_event, sessionId: string) =>
    chatAgent.deleteSession(sessionId)
  );

  // Harvest orchestration
  ipcMain.handle(IPC_CHANNELS.HARVEST_START, (_event, req: StartHarvestRequest) => {
    orchestrator.setBrowserEngine(browserTabManager.getInteractiveEngineForChat());
    return orchestrator.startHarvest(req);
  });
  ipcMain.handle(IPC_CHANNELS.HARVEST_GET_STATE, () => orchestrator.getState());
  ipcMain.handle(IPC_CHANNELS.HARVEST_PAUSE_HUMAN, (_event, reason?: string) =>
    orchestrator.pauseForHuman(reason)
  );
  ipcMain.handle(IPC_CHANNELS.HARVEST_RESUME_HUMAN, () =>
    orchestrator.resumeFromHuman()
  );
  ipcMain.handle(IPC_CHANNELS.HARVEST_STOP, () => {
    chatAgent.stopActiveRun();
    schedulerService.stopAdhocParallelRuns();
    browserTabManager.stopAllAgentTabs();
    return orchestrator.stopHarvest();
  });
  ipcMain.handle(
    IPC_CHANNELS.HARVEST_HEAL_PLUGIN,
    (_event, pluginId: string, url: string) =>
      orchestrator.healPluginAndRetry(pluginId, url)
  );
  ipcMain.handle(
    IPC_CHANNELS.HARVEST_ENRICH_DETAIL,
    (_event, req: EnrichDetailRequest) => orchestrator.enrichDetailContent(req)
  );

  // Plugin ecosystem
  ipcMain.handle(IPC_CHANNELS.PLUGINS_LIST, () => localStore.getPlugins());
  ipcMain.handle(IPC_CHANNELS.PLUGINS_SAVE, async (_event, plugin: WebHarvesterPlugin) => {
    try {
      const activeEngine = browserTabManager.getActiveEngine() || browserEngine;
      const audit = await activeEngine.auditPluginSelectors(plugin);
      return localStore.savePlugin(audit.sanitizedPlugin);
    } catch {
      return localStore.savePlugin(plugin);
    }
  });
  ipcMain.handle(IPC_CHANNELS.PLUGINS_DELETE, (_event, pluginId: string) =>
    localStore.deletePlugin(pluginId)
  );
  ipcMain.handle(
    IPC_CHANNELS.PLUGINS_EXPORT_FILE,
    async (_event, plugin: WebHarvesterPlugin) => {
      if (!mainWindow || mainWindow.isDestroyed()) {
        return { ok: false, error: '主窗口尚未就绪' };
      }
      return exportPluginPackage(mainWindow, plugin);
    }
  );
  ipcMain.handle(IPC_CHANNELS.PLUGINS_IMPORT_FILE, async () => {
    if (!mainWindow || mainWindow.isDestroyed()) {
      return { ok: false, error: '主窗口尚未就绪' };
    }
    const res = await importPluginPackageFromFile(mainWindow);
    if (!res.ok || !res.plugin) {
      return res;
    }
    const plugins = localStore.savePlugin(res.plugin);
    return { ok: true, plugin: res.plugin, plugins };
  });
  ipcMain.handle(IPC_CHANNELS.PLUGINS_IMPORT_JSON, (_event, jsonText: string) => {
    try {
      const decoded = decodePluginShareInput(jsonText);
      if (!decoded.ok) {
        return { ok: false, error: decoded.error };
      }
      const validated = validatePluginPackage(decoded.parsed);
      if (!validated.ok) {
        return { ok: false, error: validated.error };
      }
      const plugins = localStore.savePlugin(validated.plugin);
      return { ok: true, plugin: validated.plugin, plugins };
    } catch (err) {
      return {
        ok: false,
        error: `插件格式无效：${err instanceof Error ? err.message : String(err)}`,
      };
    }
  });

  // History & export
  ipcMain.handle(IPC_CHANNELS.HISTORY_LIST, () => localStore.getHistory());
  ipcMain.handle(IPC_CHANNELS.HISTORY_DELETE, (_event, runId: string) =>
    localStore.deleteHistory(runId)
  );
  ipcMain.handle(IPC_CHANNELS.EXPORT_DATA, async (_event, req: ExportDataRequest) => {
    if (!mainWindow || mainWindow.isDestroyed()) {
      return { ok: false, error: '主窗口尚未就绪' };
    }
    return exportHarvestData(mainWindow, req);
  });

  // Scheduled & parallel multi-tab tasks
  ipcMain.handle(IPC_CHANNELS.SCHEDULES_LIST, () => schedulerService.listTasks());
  ipcMain.handle(IPC_CHANNELS.SCHEDULES_SAVE, (_event, task: ScheduleTask) =>
    schedulerService.saveTask(task)
  );
  ipcMain.handle(IPC_CHANNELS.SCHEDULES_DELETE, (_event, taskId: string) =>
    schedulerService.deleteTask(taskId)
  );
  ipcMain.handle(
    IPC_CHANNELS.SCHEDULES_TOGGLE,
    (_event, taskId: string, enabled: boolean) =>
      schedulerService.toggleTask(taskId, enabled)
  );
  ipcMain.handle(IPC_CHANNELS.SCHEDULES_RUN_NOW, (_event, taskId: string) =>
    schedulerService.runTaskNow(taskId)
  );
  ipcMain.handle(IPC_CHANNELS.SCHEDULES_STOP, (_event, taskId: string) =>
    schedulerService.stopTaskRun(taskId)
  );
  ipcMain.handle(
    IPC_CHANNELS.SCHEDULES_TOGGLE_WORKER_WINDOW,
    (_event, taskId: string, targetId: string, visible?: boolean) =>
      schedulerService.toggleWorkerWindow(taskId, targetId, visible)
  );
  ipcMain.handle(
    IPC_CHANNELS.SCHEDULES_RESUME_WORKER,
    (_event, taskId: string, targetId: string) =>
      schedulerService.resumeWorker(taskId, targetId)
  );
}

function setupApplicationMenu(): void {
  if (process.platform !== 'darwin') return;
  const template: Electron.MenuItemConstructorOptions[] = [
    {
      label: 'cuc robot AI版',
      submenu: [
        { role: 'about', label: '关于 cuc robot AI版' },
        { type: 'separator' },
        { role: 'services', label: '服务' },
        { type: 'separator' },
        { role: 'hide', label: '隐藏 cuc robot AI版' },
        { role: 'hideOthers', label: '隐藏其他' },
        { role: 'unhide', label: '全部显示' },
        { type: 'separator' },
        { role: 'quit', label: '退出 cuc robot AI版' },
      ],
    },
    { role: 'editMenu', label: '编辑' },
    {
      label: '视图',
      submenu: [
        { role: 'toggleDevTools', label: '开发者工具' },
        { type: 'separator' },
        { role: 'togglefullscreen', label: '进入/退出全屏' },
      ],
    },
    { role: 'windowMenu', label: '窗口' },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

app.setName('cuc robot AI版');
app.commandLine.appendSwitch('lang', 'zh-CN');

app.whenReady().then(() => {
  setupApplicationMenu();
  schedulerService.start();
  registerIpcHandlers();
  createMainWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createMainWindow();
    }
  });
});

app.on('before-quit', () => {
  try {
    chatAgent.stopActiveRun();
  } catch {
    // Ignore
  }
  try {
    void orchestrator.stopHarvest();
  } catch {
    // Ignore
  }
  schedulerService.stop();
  browserTabManager.destroyAll();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

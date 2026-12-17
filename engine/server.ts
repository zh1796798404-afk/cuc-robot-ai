import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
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
import { BrowserWindow, setRendererEventBroadcaster, shell } from './electronRuntimeShim';
import { BrowserEngine } from '../electron/browserEngine';
import { BrowserTabManager } from '../electron/browserTabManager';
import { HarvestOrchestrator } from '../electron/harvestOrchestrator';
import { SchedulerService } from '../electron/schedulerService';
import { ChatAgent } from '../electron/chatAgent';
import { localStore } from '../electron/store';
import { refineRowsWithAi, testAiConnection } from '../electron/aiClient';
import {
  exportHarvestData,
  exportPluginPackage,
  importPluginPackageFromFile,
} from '../electron/exporter';

const ENGINE_PORT = Number(process.env.CUC_ENGINE_PORT || 18931);
const AUTH_TOKEN = process.env.CUC_AUTH_TOKEN || '';
const USER_DATA_DIR =
  process.env.CUC_USER_DATA_DIR ||
  (process.platform === 'darwin'
    ? path.join(os.homedir(), 'Library', 'Application Support', 'cuc robot AI版')
    : process.platform === 'win32'
      ? path.join(process.env.APPDATA || os.homedir(), 'cuc robot AI版')
      : path.join(os.homedir(), '.config', 'cuc-robot-ai'));

const ENGINE_LOG_PATH = path.join(USER_DATA_DIR, 'engine.log');
try {
  fs.mkdirSync(USER_DATA_DIR, { recursive: true });
  fs.writeFileSync(
    ENGINE_LOG_PATH,
    `[${new Date().toISOString()}] cuc-engine boot port=${ENGINE_PORT} pid=${process.pid}\n`,
    'utf-8'
  );
} catch {
  // Ignore log init failures
}

function logEngine(msg: string): void {
  const line = `[${new Date().toISOString()}] ${msg}`;
  console.log(`[cuc-engine] ${msg}`);
  try {
    fs.appendFileSync(ENGINE_LOG_PATH, `${line}\n`, 'utf-8');
  } catch {
    // Ignore log append failures
  }
}

process.on('uncaughtException', (err) => {
  logEngine(`uncaughtException: ${err instanceof Error ? err.stack || err.message : String(err)}`);
});
process.on('unhandledRejection', (reason) => {
  logEngine(
    `unhandledRejection: ${reason instanceof Error ? reason.stack || reason.message : String(reason)}`
  );
});

// Active Server-Sent Events (SSE) clients for zero-latency Engine -> UI push
const sseClients = new Set<http.ServerResponse>();

function writeSseEvent(res: http.ServerResponse, channel: string, payload: unknown): boolean {
  if (res.writableEnded || res.destroyed) return false;
  try {
    const serialized = JSON.stringify({ channel, payload });
    res.write(`data: ${serialized}\n\n`);
    return true;
  } catch {
    return false;
  }
}

function broadcastEvent(channel: string, payload: unknown): void {
  if (sseClients.size === 0) return;
  const frame = `data: ${JSON.stringify({ channel, payload })}\n\n`;
  for (const res of Array.from(sseClients)) {
    if (res.writableEnded || res.destroyed) {
      sseClients.delete(res);
      continue;
    }
    try {
      res.write(frame);
    } catch {
      sseClients.delete(res);
      try {
        res.end();
      } catch {
        // Ignore dead response
      }
    }
  }
}

const sseKeepaliveTimer = setInterval(() => {
  if (sseClients.size === 0) return;
  for (const res of Array.from(sseClients)) {
    if (res.writableEnded || res.destroyed) {
      sseClients.delete(res);
      continue;
    }
    try {
      res.write(': ping\n\n');
    } catch {
      sseClients.delete(res);
    }
  }
}, 15_000);
sseKeepaliveTimer.unref?.();

setRendererEventBroadcaster(broadcastEvent);

// Bootstrap core singletons (100% reused from battle-tested TS engine!)
const mainWindow = new BrowserWindow({
  title: 'cuc robot AI版',
  show: true,
  __isMainAppWindow: true,
});
const browserEngine = new BrowserEngine();
const browserTabManager = new BrowserTabManager(browserEngine);
const orchestrator = new HarvestOrchestrator(browserEngine);
const schedulerService = new SchedulerService();
const chatAgent = new ChatAgent(browserEngine, orchestrator, schedulerService);

browserTabManager.onMainEngineChanged((nextMain) => {
  orchestrator.setBrowserEngine(nextMain);
  chatAgent.setBrowserEngine(nextMain);
});
browserTabManager.attachWindow(mainWindow as never);
orchestrator.attachWindow(mainWindow as never);
schedulerService.attachWindow(mainWindow as never);
schedulerService.attachTabManager(browserTabManager);
chatAgent.attachWindow(mainWindow as never);
chatAgent.attachTabManager(browserTabManager);
schedulerService.start();

type ApiHandler = (args: unknown[]) => unknown | Promise<unknown>;

const handlers: Record<string, ApiHandler> = {
  // Settings & AI
  getSettings: () => localStore.getSettings(),
  saveSettings: ([patch]) => localStore.saveSettings(patch as Partial<AppSettings>),
  testAiConnection: ([settings]) => testAiConnection(settings as AppSettings),
  openExternalUrl: async ([rawUrl]) => {
    const url = String(rawUrl || '').trim();
    if (!/^https?:\/\//i.test(url)) {
      return { ok: false, error: '仅允许打开 http/https 外部链接' };
    }
    await shell.openExternal(url);
    return { ok: true };
  },
  refineRows: async ([params]) => {
    const startedAt = Date.now();
    const p = params as {
      runId?: string;
      instruction: string;
      columns: ColumnDef[];
      rows: Record<string, string>[];
    };
    const runId = typeof p.runId === 'string' && p.runId.trim() ? p.runId.trim() : undefined;
    logEngine(
      `refineRows start runId=${runId || '-'} rows=${p.rows?.length || 0} instruction="${(p.instruction || '').slice(0, 60)}"`
    );
    try {
      const settings = localStore.getSettings();
      const refined = await refineRowsWithAi({
        settings,
        instruction: p.instruction,
        columns: p.columns,
        rows: p.rows,
        onProgress: (prog) => {
          broadcastEvent(IPC_CHANNELS.AI_REFINE_PROGRESS_EVENT, {
            runId,
            ...prog,
          });
        },
      });
      if (runId) {
        const liveState = orchestrator.getState();
        if (liveState && liveState.runId === runId) {
          orchestrator.applyRefinedRows(
            refined.columns,
            refined.rows,
            refined.note,
            refined.usage
          );
        } else {
          localStore.applyRefinedToHistory(runId, refined.columns, refined.rows, refined.note);
        }
        broadcastEvent(IPC_CHANNELS.WORKSPACE_SYNC_EVENT, {
          refreshHistory: true,
          selectResultRunId: runId,
        });
      }
      logEngine(
        `refineRows done runId=${runId || '-'} rows=${refined.rows.length} tokens=${refined.usage.totalTokens} elapsed=${Date.now() - startedAt}ms`
      );
      return { ok: true, columns: refined.columns, rows: refined.rows, note: refined.note };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logEngine(`refineRows error runId=${runId || '-'} elapsed=${Date.now() - startedAt}ms err=${msg}`);
      broadcastEvent(IPC_CHANNELS.AI_REFINE_PROGRESS_EVENT, {
        runId,
        phase: 'error',
        current: 0,
        total: 0,
        message: msg,
      });
      return { ok: false, error: msg };
    }
  },
  restoreHistoryOriginal: ([rawRunId]) => {
    const runId = String(rawRunId || '').trim();
    if (!runId) return { ok: false, error: '缺少结果 ID' };
    const restored = localStore.restoreHistoryOriginal(runId);
    orchestrator.restoreOriginalRows(runId);
    if (!restored) {
      return { ok: false, error: '未找到可恢复的历史记录' };
    }
    broadcastEvent(IPC_CHANNELS.WORKSPACE_SYNC_EVENT, {
      refreshHistory: true,
      selectResultRunId: runId,
    });
    logEngine(`restoreHistoryOriginal runId=${runId} rows=${restored.rows.length}`);
    return { ok: true };
  },

  // Browser (proxied cleanly to active tab via BrowserTabManager)
  setBrowserBounds: ([bounds]) => {
    browserTabManager.setBounds(bounds as BrowserBounds);
    return { ok: true };
  },
  setBrowserVisible: ([visible]) => {
    browserTabManager.setVisible(Boolean(visible));
    return { ok: true };
  },
  navigateBrowser: async ([url]) => {
    const nextUrl = String(url || '');
    browserTabManager.clearStaleTabMetaOnManualNavigate(
      browserTabManager.getActiveTabId(),
      nextUrl
    );
    await browserTabManager.getActiveEngine().navigate(nextUrl);
  },
  getBrowserState: () => browserTabManager.getBrowserState(),
  browserBack: async () => {
    await browserTabManager.getActiveEngine().goBack();
  },
  browserForward: async () => {
    await browserTabManager.getActiveEngine().goForward();
  },
  browserReload: async () => {
    await browserTabManager.getActiveEngine().reload();
  },
  setBrowserZoom: ([factor]) => browserTabManager.getActiveEngine().setZoomFactor(Number(factor) || 1),
  clearBrowserSession: async () => {
    await browserTabManager.getActiveEngine().clearSessionData();
    return { ok: true };
  },
  setElementPicker: async ([enabled]) => {
    await browserTabManager.getActiveEngine().setElementPicker(Boolean(enabled));
    return { ok: true };
  },
  clearHighlights: async () => {
    await browserTabManager.getActiveEngine().clearHighlights();
    return { ok: true };
  },
  startRegionCapture: async () => {
    await browserTabManager.getActiveEngine().startRegionCapture();
    return { ok: true };
  },
  cancelRegionCapture: async () => {
    await browserTabManager.getActiveEngine().cancelRegionCapture();
    return { ok: true };
  },
  captureViewportScreenshot: () => browserTabManager.getActiveEngine().captureViewportScreenshot(),

  // In-app Multi-Tab Browser RPCs
  listBrowserTabs: () => browserTabManager.getTabsState(),
  createBrowserTab: async ([rawUrl]) => {
    const url = typeof rawUrl === 'string' && rawUrl.trim() ? rawUrl.trim() : undefined;
    const created = await browserTabManager.createTab({ url, activate: true });
    return created.state;
  },
  switchBrowserTab: ([tabId]) => browserTabManager.switchTab(String(tabId || '')),
  closeBrowserTab: ([tabId]) => browserTabManager.closeTab(String(tabId || '')),
  resumeBrowserTabHuman: ([tabId]) => browserTabManager.resumeTabHuman(String(tabId || '')),
  stopBrowserTab: ([tabId]) => browserTabManager.stopTab(String(tabId || '')),

  // Conversational Agent
  sendChatMessage: ([req]) => chatAgent.sendMessage(req as SendChatMessageRequest),
  getChatMessages: () => chatAgent.getMessages(),
  clearChatMessages: () => chatAgent.clearMessages(),
  listChatSessions: () => chatAgent.getSessionsState(),
  createChatSession: () => chatAgent.createSession(),
  switchChatSession: ([sessionId]) => chatAgent.switchSession(String(sessionId || '')),
  renameChatSession: ([sessionId, title]) =>
    chatAgent.renameSession(String(sessionId || ''), String(title || '')),
  deleteChatSession: ([sessionId]) => {
    const id = String(sessionId || '').trim();
    if (!id) throw new Error('缺少要删除的对话会话 ID');
    return chatAgent.deleteSession(id);
  },

  // Harvest
  startHarvest: ([req]) => {
    orchestrator.setBrowserEngine(browserTabManager.getInteractiveEngineForChat());
    return orchestrator.startHarvest(req as StartHarvestRequest);
  },
  getHarvestState: () => orchestrator.getState(),
  pauseForHuman: ([reason]) =>
    orchestrator.pauseForHuman(typeof reason === 'string' ? reason : undefined),
  resumeFromHuman: () => orchestrator.resumeFromHuman(),
  stopHarvest: () => {
    chatAgent.stopActiveRun();
    schedulerService.stopAdhocParallelRuns();
    browserTabManager.stopAllAgentTabs();
    return orchestrator.stopHarvest();
  },
  healPluginAndRetry: ([pluginId, url]) =>
    orchestrator.healPluginAndRetry(String(pluginId || ''), String(url || '')),
  enrichDetailContent: ([req]) => orchestrator.enrichDetailContent(req as EnrichDetailRequest),

  // Plugins
  listPlugins: () => localStore.getPlugins(),
  savePlugin: ([plugin]) => localStore.savePlugin(plugin as WebHarvesterPlugin),
  deletePlugin: ([pluginId]) => {
    const id = String(pluginId || '').trim();
    if (!id) throw new Error('缺少要删除的插件 ID');
    return localStore.deletePlugin(id);
  },
  exportPluginFile: ([plugin]) =>
    exportPluginPackage(mainWindow as never, plugin as WebHarvesterPlugin),
  importPluginFile: async () => {
    const res = await importPluginPackageFromFile(mainWindow as never);
    if (res.ok && res.plugin) {
      const plugins = localStore.savePlugin(res.plugin);
      return { ...res, plugins };
    }
    return res;
  },
  importPluginJson: ([jsonText]) => {
    try {
      const decoded = decodePluginShareInput(String(jsonText || ''));
      if (!decoded.ok) return { ok: false, error: decoded.error };
      const validated = validatePluginPackage(decoded.parsed);
      if (!validated.ok) return { ok: false, error: validated.error };
      const plugins = localStore.savePlugin(validated.plugin);
      return { ok: true, plugin: validated.plugin, plugins };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  },

  // History & Export
  listHistory: () => localStore.getHistory(),
  deleteHistory: ([runId]) => {
    const id = String(runId || '').trim();
    if (!id) throw new Error('缺少要删除的采集记录 ID');
    return localStore.deleteHistory(id);
  },
  exportData: ([req]) => exportHarvestData(mainWindow as never, req as ExportDataRequest),

  // Scheduled & Multi-Tab Parallel Tasks
  listSchedules: () => schedulerService.listTasks(),
  saveSchedule: ([task]) => schedulerService.saveTask(task as ScheduleTask),
  deleteSchedule: ([taskId]) => {
    const id = String(taskId || '').trim();
    if (!id) throw new Error('缺少要删除的定时任务 ID');
    return schedulerService.deleteTask(id);
  },
  toggleSchedule: ([taskId, enabled]) =>
    schedulerService.toggleTask(String(taskId || ''), Boolean(enabled)),
  runScheduleNow: ([taskId]) => schedulerService.runTaskNow(String(taskId || '')),
  stopScheduleRun: ([taskId]) => schedulerService.stopTaskRun(String(taskId || '')),
  toggleScheduleWorkerWindow: ([taskId, targetId, visible]) =>
    schedulerService.toggleWorkerWindow(
      String(taskId || ''),
      String(targetId || ''),
      typeof visible === 'boolean' ? visible : undefined
    ),
  resumeScheduleWorker: ([taskId, targetId]) =>
    schedulerService.resumeWorker(String(taskId || ''), String(targetId || '')),
};

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')));
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Cuc-Token');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  let urlObj: URL;
  try {
    urlObj = new URL(req.url || '/', `http://127.0.0.1:${ENGINE_PORT}`);
  } catch {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'Invalid request URL' }));
    return;
  }
  if (urlObj.pathname === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  if (req.method === 'GET' && urlObj.pathname === '/events') {
    const queryToken = urlObj.searchParams.get('token') || '';
    const headerToken = typeof req.headers['x-cuc-token'] === 'string' ? req.headers['x-cuc-token'] : '';
    if (AUTH_TOKEN && queryToken !== AUTH_TOKEN && headerToken !== AUTH_TOKEN) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'Unauthorized' }));
      return;
    }

    req.socket?.setTimeout(0);
    req.socket?.setNoDelay?.(true);
    res.setTimeout?.(0);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      'Access-Control-Allow-Origin': '*',
    });
    res.flushHeaders?.();
    try {
      res.write(': connected\n\n');
    } catch {
      try {
        res.end();
      } catch {
        // Ignore dead socket
      }
      return;
    }

    sseClients.add(res);
    logEngine(`SSE client connected (total=${sseClients.size})`);

    // Push immediate state snapshots so freshly connected or reconnected UI is always in sync
    writeSseEvent(res, IPC_CHANNELS.BROWSER_TABS_EVENT, browserTabManager.getTabsState());
    writeSseEvent(res, IPC_CHANNELS.BROWSER_STATE_EVENT, browserTabManager.getBrowserState());
    const currentHarvest = orchestrator.getState();
    if (currentHarvest) {
      writeSseEvent(res, IPC_CHANNELS.HARVEST_UPDATE_EVENT, currentHarvest);
    }

    const cleanup = () => {
      if (sseClients.delete(res)) {
        logEngine(`SSE client disconnected (total=${sseClients.size})`);
      }
    };
    req.on('aborted', cleanup);
    req.on('close', cleanup);
    res.on('close', cleanup);
    res.on('error', cleanup);
    return;
  }

  const token = req.headers['x-cuc-token'];
  if (AUTH_TOKEN && token !== AUTH_TOKEN) {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'Unauthorized' }));
    return;
  }

  if (req.method === 'POST' && urlObj.pathname.startsWith('/api/')) {
    const method = urlObj.pathname.slice('/api/'.length);
    const handler = handlers[method];
    if (!handler) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: `Unknown API method: ${method}` }));
      return;
    }

    try {
      const raw = await readBody(req);
      const body = raw ? (JSON.parse(raw) as { args?: unknown[] }) : {};
      const result = await handler(Array.isArray(body.args) ? body.args : []);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, result }));
    } catch (err) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        })
      );
    }
    return;
  }

  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ ok: false, error: 'Not Found' }));
});

// Disable HTTP idle request timeout so long-lived SSE connections remain open indefinitely
server.requestTimeout = 0;

server.listen(ENGINE_PORT, '127.0.0.1', () => {
  logEngine(`listening on http://127.0.0.1:${ENGINE_PORT}`);
});

// Parent-PID watchdog: auto-exit cleanly if host Tauri process crashes or is killed
const PARENT_PID = Number(process.env.CUC_PARENT_PID || 0);
if (PARENT_PID > 1) {
  setInterval(() => {
    try {
      process.kill(PARENT_PID, 0);
    } catch {
      shutdown();
    }
  }, 1500).unref();
}

let shuttingDown = false;
function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  logEngine('shutting down cleanly');
  clearInterval(sseKeepaliveTimer);
  for (const res of Array.from(sseClients)) {
    try {
      res.end();
    } catch {
      // Ignore
    }
  }
  sseClients.clear();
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
  server.close();
  process.exit(0);
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

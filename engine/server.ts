import http from 'node:http';
import { WebSocketServer, type WebSocket } from 'ws';
import { decodePluginShareInput, validatePluginPackage } from '@shared/pluginSchema';
import type {
  AppSettings,
  BrowserBounds,
  BrowserEngineMode,
  ColumnDef,
  EnrichDetailRequest,
  ExportDataRequest,
  ScheduleTask,
  SendChatMessageRequest,
  StartHarvestRequest,
  WebHarvesterPlugin,
} from '@shared/types';
import { BrowserWindow, setRendererEventBroadcaster } from './electronRuntimeShim';
import { ChromeBridgeServer } from '../electron/chromeBridgeServer';
import { BrowserEngine } from '../electron/browserEngine';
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

const wsClients = new Set<WebSocket>();

function broadcastEvent(channel: string, payload: unknown): void {
  if (wsClients.size === 0) return;
  const msg = JSON.stringify({ channel, payload });
  for (const ws of wsClients) {
    if (ws.readyState === 1) {
      try {
        ws.send(msg);
      } catch {
        // Ignore dead socket
      }
    }
  }
}

setRendererEventBroadcaster(broadcastEvent);

// Bootstrap core singletons (100% reused from battle-tested TS engine!)
const mainWindow = new BrowserWindow({
  title: 'cuc robot AI版',
  show: true,
  __isMainAppWindow: true,
});
const chromeBridgeServer = new ChromeBridgeServer();
const browserEngine = new BrowserEngine(chromeBridgeServer);
const orchestrator = new HarvestOrchestrator(browserEngine);
const schedulerService = new SchedulerService(chromeBridgeServer);
const chatAgent = new ChatAgent(browserEngine, orchestrator, schedulerService);

chromeBridgeServer.start();
browserEngine.attach(mainWindow as never);
orchestrator.attachWindow(mainWindow as never);
schedulerService.attachWindow(mainWindow as never);
chatAgent.attachWindow(mainWindow as never);
schedulerService.start();

type ApiHandler = (args: unknown[]) => unknown | Promise<unknown>;

const handlers: Record<string, ApiHandler> = {
  // Settings & AI
  getSettings: () => localStore.getSettings(),
  saveSettings: ([patch]) => localStore.saveSettings(patch as Partial<AppSettings>),
  testAiConnection: ([settings]) => testAiConnection(settings as AppSettings),
  refineRows: async ([params]) => {
    try {
      const p = params as {
        instruction: string;
        columns: ColumnDef[];
        rows: Record<string, string>[];
      };
      const settings = localStore.getSettings();
      const refined = await refineRowsWithAi({
        settings,
        instruction: p.instruction,
        columns: p.columns,
        rows: p.rows,
      });
      return { ok: true, columns: refined.columns, rows: refined.rows, note: refined.note };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  },

  // Browser
  setBrowserBounds: ([bounds]) => {
    browserEngine.setBounds(bounds as BrowserBounds);
    return { ok: true };
  },
  setBrowserVisible: ([visible]) => {
    browserEngine.setVisible(Boolean(visible));
    return { ok: true };
  },
  navigateBrowser: async ([url]) => {
    await browserEngine.navigate(String(url || ''));
  },
  getBrowserState: () => browserEngine.getState(),
  browserBack: async () => {
    await browserEngine.goBack();
  },
  browserForward: async () => {
    await browserEngine.goForward();
  },
  browserReload: async () => {
    await browserEngine.reload();
  },
  setBrowserZoom: ([factor]) => browserEngine.setZoomFactor(Number(factor) || 1),
  clearBrowserSession: async () => {
    await browserEngine.clearSessionData();
    return { ok: true };
  },
  setElementPicker: async ([enabled]) => {
    await browserEngine.setElementPicker(Boolean(enabled));
    return { ok: true };
  },
  clearHighlights: async () => {
    await browserEngine.clearHighlights();
    return { ok: true };
  },
  startRegionCapture: async () => {
    await browserEngine.startRegionCapture();
    return { ok: true };
  },
  cancelRegionCapture: async () => {
    await browserEngine.cancelRegionCapture();
    return { ok: true };
  },
  captureViewportScreenshot: () => browserEngine.captureViewportScreenshot(),
  getBrowserEngineStatus: () => browserEngine.getEngineStatus(),
  setBrowserEngineMode: ([mode]) => browserEngine.setEngineMode(mode as BrowserEngineMode),
  openChromeExtensionDir: () => browserEngine.openChromeExtensionDir(),
  activateChromeApp: () => browserEngine.activateChromeApp(),
  resolveEngineSwitchPrompt: ([requestId, approved, rememberDomain]) =>
    browserEngine.resolveEngineSwitchPrompt(
      String(requestId || ''),
      Boolean(approved),
      Boolean(rememberDomain)
    ),

  // Conversational Agent
  sendChatMessage: ([req]) => chatAgent.sendMessage(req as SendChatMessageRequest),
  getChatMessages: () => chatAgent.getMessages(),
  clearChatMessages: () => chatAgent.clearMessages(),
  listChatSessions: () => chatAgent.getSessionsState(),
  createChatSession: () => chatAgent.createSession(),
  switchChatSession: ([sessionId]) => chatAgent.switchSession(String(sessionId || '')),
  renameChatSession: ([sessionId, title]) =>
    chatAgent.renameSession(String(sessionId || ''), String(title || '')),
  deleteChatSession: ([sessionId]) => chatAgent.deleteSession(String(sessionId || '')),

  // Harvest
  startHarvest: ([req]) => orchestrator.startHarvest(req as StartHarvestRequest),
  getHarvestState: () => orchestrator.getState(),
  pauseForHuman: ([reason]) =>
    orchestrator.pauseForHuman(typeof reason === 'string' ? reason : undefined),
  resumeFromHuman: () => orchestrator.resumeFromHuman(),
  stopHarvest: () => orchestrator.stopHarvest(),
  healPluginAndRetry: ([pluginId, url]) =>
    orchestrator.healPluginAndRetry(String(pluginId || ''), String(url || '')),
  enrichDetailContent: ([req]) => orchestrator.enrichDetailContent(req as EnrichDetailRequest),

  // Plugins
  listPlugins: () => localStore.getPlugins(),
  savePlugin: ([plugin]) => localStore.savePlugin(plugin as WebHarvesterPlugin),
  deletePlugin: ([pluginId]) => localStore.deletePlugin(String(pluginId || '')),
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
  deleteHistory: ([runId]) => localStore.deleteHistory(String(runId || '')),
  exportData: ([req]) => exportHarvestData(mainWindow as never, req as ExportDataRequest),

  // Scheduled & Multi-Tab Parallel Tasks
  listSchedules: () => schedulerService.listTasks(),
  saveSchedule: ([task]) => schedulerService.saveTask(task as ScheduleTask),
  deleteSchedule: ([taskId]) => schedulerService.deleteTask(String(taskId || '')),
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

  const urlObj = new URL(req.url || '/', `http://127.0.0.1:${ENGINE_PORT}`);
  if (urlObj.pathname === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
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

const wss = new WebSocketServer({ server, path: '/events' });
wss.on('connection', (ws, req) => {
  const urlObj = new URL(req.url || '/', `http://127.0.0.1:${ENGINE_PORT}`);
  if (AUTH_TOKEN && urlObj.searchParams.get('token') !== AUTH_TOKEN) {
    ws.close(1008, 'Unauthorized');
    return;
  }
  wsClients.add(ws);
  ws.on('close', () => {
    wsClients.delete(ws);
  });
});

server.listen(ENGINE_PORT, '127.0.0.1', () => {
  console.log(`[cuc-engine] listening on http://127.0.0.1:${ENGINE_PORT}`);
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

function shutdown() {
  schedulerService.stop();
  browserEngine.destroy();
  chromeBridgeServer.stop();
  server.close();
  process.exit(0);
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

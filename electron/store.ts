import { app } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import type {
  AppSettings,
  ChatSession,
  ColumnDef,
  HarvestHistoryItem,
  ScheduleTask,
  WebHarvesterPlugin,
} from '@shared/types';
import { BUILTIN_STARTER_PLUGINS, isValidHttpUrl, sanitizeUrlPatterns } from '@shared/pluginSchema';

function loadDotEnv(): Record<string, string> {
  const result: Record<string, string> = {};
  const candidates = [
    path.resolve(process.cwd(), '.env'),
    path.resolve(app.getAppPath(), '.env'),
  ];
  for (const envPath of candidates) {
    if (!fs.existsSync(envPath)) continue;
    try {
      const content = fs.readFileSync(envPath, 'utf-8');
      for (const line of content.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const eqIdx = trimmed.indexOf('=');
        if (eqIdx === -1) continue;
        const key = trimmed.slice(0, eqIdx).trim();
        let val = trimmed.slice(eqIdx + 1).trim();
        if (
          (val.startsWith('"') && val.endsWith('"')) ||
          (val.startsWith("'") && val.endsWith("'"))
        ) {
          val = val.slice(1, -1);
        }
        if (key && !(key in result)) {
          result[key] = val;
        }
      }
      break;
    } catch {
      // Ignore unreadable env file
    }
  }
  return result;
}

class LocalStore {
  private dataDir = '';
  private envDefaults: Record<string, string> = {};

  private ensureDir(): string {
    const resolvedDir = path.join(app.getPath('userData'), 'webharvester-data');
    if (this.dataDir !== resolvedDir) {
      this.dataDir = resolvedDir;
      fs.mkdirSync(this.dataDir, { recursive: true });
      this.envDefaults = loadDotEnv();
    }
    return this.dataDir;
  }

  private readJson<T>(filename: string, fallback: T): T {
    const filePath = path.join(this.ensureDir(), filename);
    if (!fs.existsSync(filePath)) return fallback;
    try {
      return JSON.parse(fs.readFileSync(filePath, 'utf-8')) as T;
    } catch {
      return fallback;
    }
  }

  private writeJson(filename: string, data: unknown): void {
    const filePath = path.join(this.ensureDir(), filename);
    const content = JSON.stringify(data, null, 2);
    const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}.tmp`;
    fs.writeFileSync(tmpPath, content, 'utf-8');
    try {
      fs.renameSync(tmpPath, filePath);
    } catch (renameErr) {
      // On Windows, AV or rapid concurrent reads can transiently lock filePath (EPERM/EBUSY)
      try {
        fs.writeFileSync(filePath, content, 'utf-8');
      } finally {
        try {
          if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
        } catch {
          // Ignore temp cleanup error
        }
      }
      if (process.platform !== 'win32') {
        // Non-Windows rename failure already fell back cleanly; only rethrow if direct write failed above
        void renameErr;
      }
    }
  }

  getSettings(): AppSettings {
    this.ensureDir();
    const envApiKey = process.env.DEFAULT_API_KEY || this.envDefaults.DEFAULT_API_KEY || '';
    const envProtocolRaw = (
      process.env.DEFAULT_API_PROTOCOL ||
      this.envDefaults.DEFAULT_API_PROTOCOL ||
      'openai'
    ).toLowerCase();
    const envProtocol: AppSettings['apiProtocol'] =
      envProtocolRaw === 'anthropic' ? 'anthropic' : 'openai';
    const envContextWindow = Number(
      process.env.DEFAULT_CONTEXT_WINDOW_TOKENS ||
        this.envDefaults.DEFAULT_CONTEXT_WINDOW_TOKENS ||
        131072
    );

    const defaults: AppSettings = {
      apiProtocol: envProtocol,
      apiBaseUrl:
        process.env.DEFAULT_API_BASE_URL ||
        this.envDefaults.DEFAULT_API_BASE_URL ||
        'https://api.deepseek.com',
      apiKey: envApiKey,
      model:
        process.env.DEFAULT_MODEL ||
        this.envDefaults.DEFAULT_MODEL ||
        'deepseek-flash',
      contextWindowTokens:
        Number.isFinite(envContextWindow) && envContextWindow >= 16384
          ? Math.min(2_097_152, Math.round(envContextWindow))
          : 131072,
      onboardingCompleted: Boolean(envApiKey.trim()),
      useVision: true,
      defaultMaxPages: 3,
      delayMsMin: 1200,
      delayMsMax: 2500,
      respectRobotsAdvisory: true,
      authorName: '我的插件',
    };

    const saved = this.readJson<Partial<AppSettings>>('settings.json', {});
    const migratedModel =
      saved.model === 'Deepseek-v4.1-Flash-1017'
        ? 'deepseek-v4.1-flash'
        : saved.model || defaults.model;
    const resolvedApiKey = saved.apiKey !== undefined ? saved.apiKey : defaults.apiKey;
    const resolvedProtocol: AppSettings['apiProtocol'] =
      saved.apiProtocol === 'anthropic' || saved.apiProtocol === 'openai'
        ? saved.apiProtocol
        : defaults.apiProtocol;
    const rawCtx = Number(saved.contextWindowTokens);
    const resolvedContextWindow =
      Number.isFinite(rawCtx) && rawCtx >= 16384
        ? Math.min(2_097_152, Math.round(rawCtx))
        : defaults.contextWindowTokens;
    const resolvedOnboarding =
      typeof saved.onboardingCompleted === 'boolean'
        ? saved.onboardingCompleted
        : Boolean(resolvedApiKey.trim());

    const merged: AppSettings = {
      ...defaults,
      ...saved,
      apiProtocol: resolvedProtocol,
      apiBaseUrl: saved.apiBaseUrl || defaults.apiBaseUrl,
      apiKey: resolvedApiKey,
      model: migratedModel,
      contextWindowTokens: resolvedContextWindow,
      onboardingCompleted: resolvedOnboarding,
    };

    // Persist initial seeded config or legacy model auto-migration
    const settingsPath = path.join(this.ensureDir(), 'settings.json');
    if (
      !fs.existsSync(settingsPath) ||
      saved.model === 'Deepseek-v4.1-Flash-1017' ||
      saved.apiProtocol === undefined ||
      saved.contextWindowTokens === undefined ||
      saved.onboardingCompleted === undefined
    ) {
      this.writeJson('settings.json', merged);
    }
    return merged;
  }

  saveSettings(patch: Partial<AppSettings>): AppSettings {
    const current = this.getSettings();
    const rawProtocol = patch.apiProtocol ?? current.apiProtocol;
    const apiProtocol: AppSettings['apiProtocol'] =
      rawProtocol === 'anthropic' ? 'anthropic' : 'openai';
    const rawCtx = Number(patch.contextWindowTokens ?? current.contextWindowTokens);
    const contextWindowTokens =
      Number.isFinite(rawCtx) && rawCtx >= 16384
        ? Math.min(2_097_152, Math.round(rawCtx))
        : 131072;
    const nextApiKey = (patch.apiKey ?? current.apiKey).trim();
    const onboardingCompleted =
      typeof patch.onboardingCompleted === 'boolean'
        ? patch.onboardingCompleted
        : current.onboardingCompleted || Boolean(nextApiKey);

    const next: AppSettings = {
      ...current,
      ...patch,
      apiProtocol,
      apiBaseUrl: (patch.apiBaseUrl ?? current.apiBaseUrl).trim().replace(/\/+$/, ''),
      apiKey: nextApiKey,
      model: (patch.model ?? current.model).trim(),
      contextWindowTokens,
      onboardingCompleted,
    };
    this.writeJson('settings.json', next);
    return next;
  }

  getPlugins(): WebHarvesterPlugin[] {
    const saved = this.readJson<WebHarvesterPlugin[] | null>('plugins.json', null);
    if (!Array.isArray(saved)) {
      this.writeJson('plugins.json', BUILTIN_STARTER_PLUGINS);
      return [...BUILTIN_STARTER_PLUGINS];
    }
    return saved;
  }

  savePlugin(plugin: WebHarvesterPlugin): WebHarvesterPlugin[] {
    const plugins = this.getPlugins();
    const now = new Date().toISOString();
    const cleanDefaultUrl = isValidHttpUrl(plugin.defaultUrl) ? plugin.defaultUrl.trim() : '';
    const updatedPlugin: WebHarvesterPlugin = {
      ...plugin,
      defaultUrl: cleanDefaultUrl,
      urlPatterns: sanitizeUrlPatterns(plugin.urlPatterns, cleanDefaultUrl, false),
      updatedAt: now,
      createdAt: plugin.createdAt || now,
    };
    const idx = plugins.findIndex((p) => p.id === updatedPlugin.id);
    if (idx >= 0) {
      plugins[idx] = updatedPlugin;
    } else {
      plugins.unshift(updatedPlugin);
    }
    this.writeJson('plugins.json', plugins);
    return plugins;
  }

  deletePlugin(pluginId: string): WebHarvesterPlugin[] {
    const plugins = this.getPlugins().filter((p) => p.id !== pluginId);
    this.writeJson('plugins.json', plugins);
    return plugins;
  }

  getHistory(): HarvestHistoryItem[] {
    const raw = this.readJson<HarvestHistoryItem[]>('history.json', []);
    return Array.isArray(raw) ? raw : [];
  }

  addHistory(item: HarvestHistoryItem): HarvestHistoryItem[] {
    const history = this.getHistory().filter((h) => h.runId !== item.runId);
    history.unshift(item);
    const trimmed = history.slice(0, 50);
    this.writeJson('history.json', trimmed);
    return trimmed;
  }

  deleteHistory(runId: string): HarvestHistoryItem[] {
    const history = this.getHistory().filter((h) => h.runId !== runId);
    this.writeJson('history.json', history);
    return history;
  }

  updateHistoryItem(
    runId: string,
    updater: (item: HarvestHistoryItem) => HarvestHistoryItem
  ): HarvestHistoryItem | null {
    const history = this.getHistory();
    const idx = history.findIndex((h) => h.runId === runId);
    if (idx < 0) return null;
    const updated = updater(history[idx]);
    history[idx] = updated;
    this.writeJson('history.json', history);
    return updated;
  }

  applyRefinedToHistory(
    runId: string,
    columns: ColumnDef[],
    rows: Record<string, string>[],
    note?: string
  ): HarvestHistoryItem | null {
    return this.updateHistoryItem(runId, (item) => ({
      ...item,
      originalSnapshot: item.originalSnapshot || {
        columns: item.columns.map((c) => ({ ...c })),
        rows: item.rows.map((r) => ({ ...r })),
      },
      columns: columns.map((c) => ({ ...c })),
      rows: rows.map((r) => ({ ...r })),
      rowCount: rows.length,
      refinedNote: note || item.refinedNote || '已完成数据清洗',
    }));
  }

  restoreHistoryOriginal(runId: string): HarvestHistoryItem | null {
    return this.updateHistoryItem(runId, (item) => {
      if (!item.originalSnapshot) return item;
      const { columns, rows } = item.originalSnapshot;
      const next: HarvestHistoryItem = {
        ...item,
        columns: columns.map((c) => ({ ...c })),
        rows: rows.map((r) => ({ ...r })),
        rowCount: rows.length,
      };
      delete next.refinedNote;
      delete next.originalSnapshot;
      return next;
    });
  }

  getChatSessions(): ChatSession[] {
    const raw = this.readJson<ChatSession[]>('chat-sessions.json', []);
    return Array.isArray(raw) ? raw : [];
  }

  saveChatSession(session: ChatSession): ChatSession[] {
    const sessions = this.getChatSessions().filter((s) => s.id !== session.id);
    sessions.unshift(session);
    sessions.sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
    const trimmed = sessions.slice(0, 50);
    this.writeJson('chat-sessions.json', trimmed);
    return trimmed;
  }

  renameChatSession(sessionId: string, title: string): ChatSession[] {
    const clean = title.trim();
    const sessions = this.getChatSessions().map((s) =>
      s.id === sessionId && clean ? { ...s, title: clean } : s
    );
    this.writeJson('chat-sessions.json', sessions);
    return sessions;
  }

  deleteChatSession(sessionId: string): ChatSession[] {
    const sessions = this.getChatSessions().filter((s) => s.id !== sessionId);
    this.writeJson('chat-sessions.json', sessions);
    return sessions;
  }

  getSchedules(): ScheduleTask[] {
    const raw = this.readJson<ScheduleTask[]>('schedules.json', []);
    return Array.isArray(raw) ? raw : [];
  }

  saveSchedules(tasks: ScheduleTask[]): ScheduleTask[] {
    // Strip transient in-flight worker progress before writing to disk
    const sanitized = tasks.map(({ activeWorkers: _unused, ...rest }) => ({
      ...rest,
      lastStatus: rest.lastStatus === 'running' ? ('idle' as const) : rest.lastStatus,
    }));
    this.writeJson('schedules.json', sanitized);
    return tasks;
  }
}

export const localStore = new LocalStore();

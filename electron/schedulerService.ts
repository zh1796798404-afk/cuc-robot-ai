import { BrowserWindow, Notification } from 'electron';
import crypto from 'node:crypto';
import type {
  ParallelBatchResult,
  ScheduleFrequency,
  ScheduleTarget,
  ScheduleTask,
  ScheduleWorkerProgress,
} from '@shared/types';
import { IPC_CHANNELS } from '@shared/ipc';
import type { BrowserTabManager } from './browserTabManager';
import { runParallelHarvestBatch, type WorkerRuntimeHandle } from './parallelHarvestEngine';
import { localStore } from './store';

function parseHHMM(hhmm?: string): { hour: number; minute: number } {
  const m = /^(\d{1,2}):(\d{2})$/.exec((hhmm || '').trim());
  if (!m) return { hour: 8, minute: 0 };
  return {
    hour: Math.max(0, Math.min(23, Number(m[1]) || 0)),
    minute: Math.max(0, Math.min(59, Number(m[2]) || 0)),
  };
}

export function computeNextRunAt(
  frequency: ScheduleFrequency,
  options: { dailyTime?: string; weekDays?: number[] } = {},
  from: Date = new Date()
): string | undefined {
  if (frequency === 'manual') return undefined;

  const base = from.getTime();
  if (frequency === 'interval_15m') return new Date(base + 15 * 60_000).toISOString();
  if (frequency === 'interval_30m') return new Date(base + 30 * 60_000).toISOString();
  if (frequency === 'interval_1h') return new Date(base + 60 * 60_000).toISOString();
  if (frequency === 'interval_4h') return new Date(base + 4 * 60 * 60_000).toISOString();

  const { hour, minute } = parseHHMM(options.dailyTime);

  if (frequency === 'daily') {
    const next = new Date(from);
    next.setHours(hour, minute, 0, 0);
    if (next.getTime() <= base + 5_000) {
      next.setDate(next.getDate() + 1);
    }
    return next.toISOString();
  }

  if (frequency === 'weekly') {
    const allowed =
      Array.isArray(options.weekDays) && options.weekDays.length > 0
        ? options.weekDays.filter((d) => Number.isInteger(d) && d >= 0 && d <= 6)
        : [1, 2, 3, 4, 5];
    for (let offset = 0; offset <= 7; offset += 1) {
      const candidate = new Date(from);
      candidate.setDate(candidate.getDate() + offset);
      candidate.setHours(hour, minute, 0, 0);
      if (allowed.includes(candidate.getDay()) && candidate.getTime() > base + 5_000) {
        return candidate.toISOString();
      }
    }
  }

  return undefined;
}

export class SchedulerService {
  private win: BrowserWindow | null = null;
  private tabManager: BrowserTabManager | null = null;
  private initialized = false;
  private tasks: ScheduleTask[] = [];
  private tickTimer: ReturnType<typeof setInterval> | null = null;
  private readonly activeAbortControllers = new Map<string, AbortController>();
  private readonly liveWorkers = new Map<string, ScheduleWorkerProgress[]>();
  private readonly workerHandles = new Map<string, WorkerRuntimeHandle>();

  constructor() {}

  attachWindow(win: BrowserWindow): void {
    this.win = win;
    this.ensureInitialized();
  }

  attachTabManager(tabManager: BrowserTabManager): void {
    this.tabManager = tabManager;
  }

  stopAdhocParallelRuns(): void {
    for (const [id, ctrl] of Array.from(this.activeAbortControllers.entries())) {
      if (id.startsWith('adhoc_')) {
        try {
          ctrl.abort();
        } catch {
          // Ignore abort error
        }
        this.activeAbortControllers.delete(id);
      }
    }
  }

  start(): void {
    this.ensureInitialized();
    if (this.tickTimer) return;
    this.tickTimer = setInterval(() => {
      void this.checkDueTasks();
    }, 15_000);
  }

  stop(): void {
    if (this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
    for (const ctrl of this.activeAbortControllers.values()) {
      ctrl.abort();
    }
    this.activeAbortControllers.clear();
  }

  private ensureInitialized(): void {
    if (this.initialized) return;
    this.initialized = true;
    try {
      const loaded = localStore.getSchedules();
      const now = new Date();
      this.tasks = loaded.map((t) => {
        const nextRunAt =
          t.enabled && t.frequency !== 'manual'
            ? t.nextRunAt && new Date(t.nextRunAt).getTime() > now.getTime()
              ? t.nextRunAt
              : computeNextRunAt(t.frequency, t, now)
            : undefined;
        return {
          ...t,
          lastStatus: t.lastStatus === 'running' ? 'idle' : t.lastStatus,
          nextRunAt,
        };
      });
    } catch {
      this.tasks = [];
    }
  }

  private getSnapshot(): ScheduleTask[] {
    this.ensureInitialized();
    return this.tasks.map((t) => ({
      ...t,
      activeWorkers: this.liveWorkers.get(t.id),
    }));
  }

  private persistAndEmit(): void {
    localStore.saveSchedules(this.tasks);
    if (this.win && !this.win.isDestroyed()) {
      this.win.webContents.send(IPC_CHANNELS.SCHEDULES_UPDATE_EVENT, this.getSnapshot());
    }
  }

  listTasks(): ScheduleTask[] {
    return this.getSnapshot();
  }

  saveTask(input: ScheduleTask): ScheduleTask[] {
    this.ensureInitialized();
    const now = new Date();
    const nowIso = now.toISOString();
    const cleanTargets = (input.targets || []).filter(
      (t) => t && ((t.mode === 'plugin' && t.pluginId) || (t.url && t.url.trim()))
    );
    const id = input.id || `sched_${crypto.randomUUID().slice(0, 8)}`;
    const existing = this.tasks.find((t) => t.id === id);

    const task: ScheduleTask = {
      id,
      name: (input.name || '').trim() || '未命名定时任务',
      enabled: Boolean(input.enabled),
      frequency: input.frequency || 'manual',
      dailyTime: input.dailyTime || '08:00',
      weekDays: input.weekDays?.length ? input.weekDays : [1, 2, 3, 4, 5],
      concurrency: Math.max(1, Math.min(4, Math.floor(Number(input.concurrency) || 3))),
      notifyOnComplete: input.notifyOnComplete !== false,
      targets: cleanTargets.map((t, idx) => ({
        ...t,
        id: t.id || `tgt_${Date.now()}_${idx}`,
      })),
      createdAt: existing?.createdAt || input.createdAt || nowIso,
      updatedAt: nowIso,
      lastRunAt: existing?.lastRunAt,
      nextRunAt:
        input.enabled && input.frequency !== 'manual'
          ? computeNextRunAt(input.frequency, input, now)
          : undefined,
      lastStatus: existing?.lastStatus || 'idle',
      lastSummary: existing?.lastSummary,
      lastRunIds: existing?.lastRunIds,
      runCount: existing?.runCount || 0,
    };

    const idx = this.tasks.findIndex((t) => t.id === id);
    if (idx >= 0) {
      this.tasks[idx] = task;
    } else {
      this.tasks.unshift(task);
    }

    this.persistAndEmit();
    return this.getSnapshot();
  }

  deleteTask(taskId: string): ScheduleTask[] {
    this.ensureInitialized();
    const ctrl = this.activeAbortControllers.get(taskId);
    if (ctrl) {
      ctrl.abort();
      this.activeAbortControllers.delete(taskId);
    }
    this.liveWorkers.delete(taskId);
    this.tasks = this.tasks.filter((t) => t.id !== taskId);
    this.persistAndEmit();
    return this.getSnapshot();
  }

  toggleTask(taskId: string, enabled: boolean): ScheduleTask[] {
    this.ensureInitialized();
    const target = this.tasks.find((t) => t.id === taskId);
    if (target) {
      target.enabled = Boolean(enabled);
      target.updatedAt = new Date().toISOString();
      target.nextRunAt =
        target.enabled && target.frequency !== 'manual'
          ? computeNextRunAt(target.frequency, target, new Date())
          : undefined;
      this.persistAndEmit();
    }
    return this.getSnapshot();
  }

  stopTaskRun(taskId: string): ScheduleTask[] {
    const ctrl = this.activeAbortControllers.get(taskId);
    if (ctrl) {
      ctrl.abort();
      this.activeAbortControllers.delete(taskId);
    }
    const target = this.tasks.find((t) => t.id === taskId);
    if (target && target.lastStatus === 'running') {
      target.lastStatus = 'partial';
      target.lastSummary = '已手动停止并行采集';
      this.persistAndEmit();
    }
    return this.getSnapshot();
  }

  toggleWorkerWindow(taskId: string, targetId: string, visible?: boolean): ScheduleTask[] {
    const handle = this.workerHandles.get(`${taskId}:${targetId}`);
    if (handle) {
      const shouldShow = visible !== undefined ? visible : !handle.isVisible();
      if (shouldShow) {
        handle.showWindow();
      } else {
        handle.hideWindow();
      }
    }
    return this.getSnapshot();
  }

  resumeWorker(taskId: string, targetId: string): ScheduleTask[] {
    const handle = this.workerHandles.get(`${taskId}:${targetId}`);
    if (handle) {
      handle.resumeHuman();
    }
    return this.getSnapshot();
  }

  async runTaskNow(taskId: string): Promise<ScheduleTask[]> {
    this.ensureInitialized();
    const task = this.tasks.find((t) => t.id === taskId);
    if (!task) return this.getSnapshot();
    if (this.activeAbortControllers.has(taskId)) {
      return this.getSnapshot();
    }

    // Fire asynchronously so UI returns immediately with live worker cards!
    void this.executeScheduledTask(task);
    return this.getSnapshot();
  }

  /**
   * Direct parallel multi-tab batch entry for AI Chat (`run_parallel_harvest`).
   * Runs inside real visible in-app browser tabs when `tabManager` is attached.
   */
  async runAdhocParallel(params: {
    title: string;
    targets: ScheduleTarget[];
    concurrency?: number;
    signal?: AbortSignal;
    onProgress?: (workers: ScheduleWorkerProgress[]) => void;
  }): Promise<ParallelBatchResult> {
    const batchId = `adhoc_${crypto.randomUUID().slice(0, 8)}`;
    const ctrl = new AbortController();
    const onExternalAbort = () => ctrl.abort();
    if (params.signal) {
      if (params.signal.aborted) {
        ctrl.abort();
      } else {
        params.signal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }
    this.activeAbortControllers.set(batchId, ctrl);
    try {
      return await runParallelHarvestBatch({
        taskId: batchId,
        title: params.title,
        targets: params.targets,
        concurrency: params.concurrency || Math.min(4, Math.max(1, params.targets.length)),
        signal: ctrl.signal,
        tabManager: this.tabManager || undefined,
        useInAppTabs: Boolean(this.tabManager),
        onProgress: params.onProgress,
      });
    } finally {
      if (params.signal) {
        params.signal.removeEventListener('abort', onExternalAbort);
      }
      this.activeAbortControllers.delete(batchId);
    }
  }

  private async checkDueTasks(): Promise<void> {
    this.ensureInitialized();
    const nowMs = Date.now();
    for (const task of this.tasks) {
      if (!task.enabled || task.frequency === 'manual') continue;
      if (this.activeAbortControllers.has(task.id)) continue;
      if (!task.nextRunAt) {
        task.nextRunAt = computeNextRunAt(task.frequency, task, new Date(nowMs));
        this.persistAndEmit();
        continue;
      }
      if (new Date(task.nextRunAt).getTime() <= nowMs) {
        // Advance nextRunAt BEFORE running to guarantee no double-trigger
        task.nextRunAt = computeNextRunAt(task.frequency, task, new Date(nowMs));
        void this.executeScheduledTask(task);
      }
    }
  }

  private async executeScheduledTask(task: ScheduleTask): Promise<void> {
    if (this.activeAbortControllers.has(task.id)) return;
    const ctrl = new AbortController();
    this.activeAbortControllers.set(task.id, ctrl);

    task.lastStatus = 'running';
    task.lastRunAt = new Date().toISOString();
    task.lastSummary = `正在开启 ${Math.min(task.concurrency, task.targets.length)} 个独立标签页并行采集...`;
    this.persistAndEmit();

    try {
      const result = await runParallelHarvestBatch({
        taskId: task.id,
        title: task.name,
        targets: task.targets,
        concurrency: task.concurrency,
        signal: ctrl.signal,
        onRegisterHandle: (targetId, handle) => {
          const key = `${task.id}:${targetId}`;
          if (handle) {
            this.workerHandles.set(key, handle);
          } else {
            this.workerHandles.delete(key);
          }
        },
        onProgress: (workers) => {
          if (!this.tasks.some((t) => t.id === task.id)) return;
          this.liveWorkers.set(task.id, workers);
          if (this.win && !this.win.isDestroyed()) {
            this.win.webContents.send(IPC_CHANNELS.SCHEDULES_UPDATE_EVENT, this.getSnapshot());
          }
        },
      });

      // Task may have been deleted while running; avoid resurrecting liveWorkers or firing notifications!
      if (!this.tasks.some((t) => t.id === task.id)) {
        this.liveWorkers.delete(task.id);
        return;
      }

      this.liveWorkers.set(task.id, result.workers);
      task.runCount = (task.runCount || 0) + 1;
      task.lastRunIds = result.workers
        .map((w) => w.runId)
        .filter((id): id is string => Boolean(id));
      const wasAborted = ctrl.signal.aborted;
      task.lastStatus = wasAborted
        ? 'partial'
        : result.failedCount === 0
          ? 'completed'
          : result.succeededCount > 0
            ? 'partial'
            : 'failed';
      const sec = (result.elapsedMs / 1000).toFixed(1);
      task.lastSummary = wasAborted
        ? `已停止并行采集（已完成 ${result.succeededCount}/${result.totalTargets} 站点 · 共 ${result.totalRows} 条）`
        : `${result.succeededCount}/${result.totalTargets} 站点成功 · 共 ${result.totalRows} 条 · 耗时 ${sec}s${
            result.totalTokens === 0 ? ' · 0 Token' : ` · ${result.totalTokens.toLocaleString()} Tokens`
          }`;
      if (task.enabled && task.frequency !== 'manual') {
        task.nextRunAt = computeNextRunAt(task.frequency, task, new Date());
      }
      this.persistAndEmit();

      if (!wasAborted && task.notifyOnComplete && Notification.isSupported()) {
        try {
          const notif = new Notification({
            title: `定时并行任务「${task.name}」完成`,
            body: task.lastSummary,
          });
          notif.on('click', () => {
            if (this.win && !this.win.isDestroyed()) {
              if (this.win.isMinimized()) this.win.restore();
              this.win.show();
              this.win.focus();
            }
          });
          notif.show();
        } catch {
          // Ignore macOS notification permission issue
        }
      }
    } catch (err) {
      if (!this.tasks.some((t) => t.id === task.id)) {
        this.liveWorkers.delete(task.id);
        return;
      }
      task.lastStatus = ctrl.signal.aborted ? 'partial' : 'failed';
      task.lastSummary = ctrl.signal.aborted
        ? '已手动停止并行采集'
        : err instanceof Error
          ? err.message
          : String(err);
      this.persistAndEmit();
    } finally {
      this.activeAbortControllers.delete(task.id);
    }
  }
}

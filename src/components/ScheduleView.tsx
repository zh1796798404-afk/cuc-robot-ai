import React, { useEffect, useState } from 'react';
import {
  Button,
  Card,
  Checkbox,
  Dropdown,
  Empty,
  Input,
  InputNumber,
  Modal,
  Select,
  Spin,
  Switch,
  Tag,
  Tooltip,
} from '@douyinfe/semi-ui-19';
import {
  IconAlertTriangle,
  IconBolt,
  IconBox,
  IconCheckCircleStroked,
  IconClock,
  IconDelete,
  IconEdit2Stroked,
  IconEyeClosedSolid,
  IconEyeOpenedStroked,
  IconGlobeStroke,
  IconListView,
  IconPlay,
  IconPlus,
  IconStop,
  IconUserStroked,
} from '@douyinfe/semi-icons';
import type {
  ScheduleFrequency,
  ScheduleTarget,
  ScheduleTask,
  WebHarvesterPlugin,
} from '@shared/types';
import { formatDateTime } from './types';

interface ScheduleViewProps {
  tasks: ScheduleTask[];
  plugins: WebHarvesterPlugin[];
  modalOpen: boolean;
  onChangeModalOpen: (open: boolean) => void;
  onSaveTask: (task: ScheduleTask) => Promise<void>;
  onDeleteTask: (taskId: string) => Promise<void>;
  onDeleteModalOpenChange?: (open: boolean) => void;
  onToggleTask: (taskId: string, enabled: boolean) => Promise<void>;
  onRunTaskNow: (taskId: string) => Promise<void>;
  onStopTaskRun: (taskId: string) => Promise<void>;
  onToggleWorkerWindow?: (taskId: string, targetId: string, visible?: boolean) => Promise<void>;
  onResumeWorker?: (taskId: string, targetId: string) => Promise<void>;
  onOpenResultRun: (runId: string) => void;
  preseedPlugin?: WebHarvesterPlugin | null;
  onConsumePreseedPlugin?: () => void;
  historyDraftPlugins?: Record<string, WebHarvesterPlugin>;
  onPackageDraftPlugin?: (draft: WebHarvesterPlugin) => void;
}

const FREQUENCY_OPTIONS: Array<{ value: ScheduleFrequency; label: string }> = [
  { value: 'daily', label: '每天定时' },
  { value: 'interval_15m', label: '每 15 分钟' },
  { value: 'interval_30m', label: '每 30 分钟' },
  { value: 'interval_1h', label: '每 1 小时' },
  { value: 'interval_4h', label: '每 4 小时' },
  { value: 'weekly', label: '每周定时' },
  { value: 'manual', label: '仅手动一键并行' },
];

const WEEKDAY_LABELS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

function formatFrequencyBadge(task: ScheduleTask): string {
  switch (task.frequency) {
    case 'interval_15m':
      return '每 15 分钟';
    case 'interval_30m':
      return '每 30 分钟';
    case 'interval_1h':
      return '每 1 小时';
    case 'interval_4h':
      return '每 4 小时';
    case 'daily':
      return `每天 ${task.dailyTime || '08:00'}`;
    case 'weekly': {
      const days = (task.weekDays || [1, 2, 3, 4, 5])
        .map((d) => WEEKDAY_LABELS[d] || '')
        .filter(Boolean)
        .join('、');
      return `每周 ${days} ${task.dailyTime || '08:00'}`;
    }
    default:
      return '手动批量并行';
  }
}

function createEmptyTask(): ScheduleTask {
  const nowIso = new Date().toISOString();
  return {
    id: '',
    name: '',
    enabled: true,
    frequency: 'daily',
    dailyTime: '08:00',
    weekDays: [1, 2, 3, 4, 5],
    concurrency: 3,
    notifyOnComplete: true,
    targets: [],
    createdAt: nowIso,
    updatedAt: nowIso,
    runCount: 0,
  };
}

export const ScheduleView: React.FC<ScheduleViewProps> = ({
  tasks,
  plugins,
  modalOpen,
  onChangeModalOpen,
  onSaveTask,
  onDeleteTask,
  onDeleteModalOpenChange,
  onToggleTask,
  onRunTaskNow,
  onStopTaskRun,
  onToggleWorkerWindow,
  onResumeWorker,
  onOpenResultRun,
  preseedPlugin,
  onConsumePreseedPlugin,
  historyDraftPlugins,
  onPackageDraftPlugin,
}) => {
  const [draft, setDraft] = useState<ScheduleTask>(createEmptyTask);
  const [isSaving, setIsSaving] = useState(false);
  const [deletingTask, setDeletingTask] = useState<ScheduleTask | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);
  const [expandedLogIds, setExpandedLogIds] = useState<Record<string, boolean>>({});

  useEffect(() => {
    onDeleteModalOpenChange?.(Boolean(deletingTask));
    return () => {
      onDeleteModalOpenChange?.(false);
    };
  }, [deletingTask, onDeleteModalOpenChange]);

  const handleConfirmDelete = async () => {
    if (!deletingTask || isDeleting) return;
    setIsDeleting(true);
    try {
      await onDeleteTask(deletingTask.id);
      setDeletingTask(null);
    } finally {
      setIsDeleting(false);
    }
  };

  useEffect(() => {
    if (!preseedPlugin) return;
    const base = createEmptyTask();
    const target: ScheduleTarget = {
      id: `tgt_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
      label: preseedPlugin.name,
      mode: 'plugin',
      pluginId: preseedPlugin.id,
      url: preseedPlugin.defaultUrl || '',
      maxItems: preseedPlugin.extract.maxItems || 15,
      fetchDetail: Boolean(preseedPlugin.detail?.enabled),
    };
    setDraft({
      ...base,
      name: `定时采集 · ${preseedPlugin.name}`,
      frequency: 'daily',
      dailyTime: '08:00',
      targets: [target],
    });
    onChangeModalOpen(true);
    onConsumePreseedPlugin?.();
  }, [onChangeModalOpen, onConsumePreseedPlugin, preseedPlugin]);

  const toggleWorkerLogs = (workerKey: string) => {
    setExpandedLogIds((prev) => ({ ...prev, [workerKey]: !prev[workerKey] }));
  };

  const openCreateModal = () => {
    setDraft(createEmptyTask());
    onChangeModalOpen(true);
  };

  const openEditModal = (task: ScheduleTask) => {
    setDraft({
      ...task,
      targets: task.targets.map((t) => ({ ...t })),
      weekDays: task.weekDays ? [...task.weekDays] : [1, 2, 3, 4, 5],
    });
    onChangeModalOpen(true);
  };

  const addPluginTarget = (plugin: WebHarvesterPlugin) => {
    const newTarget: ScheduleTarget = {
      id: `tgt_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
      label: plugin.name,
      mode: 'plugin',
      pluginId: plugin.id,
      url: plugin.defaultUrl || '',
      maxItems: plugin.extract.maxItems || 15,
      fetchDetail: Boolean(plugin.detail?.enabled),
    };
    setDraft((prev) => ({
      ...prev,
      name: prev.name || `定时采集 · ${plugin.name}`,
      targets: [...prev.targets, newTarget],
    }));
  };

  const addAiUrlTarget = () => {
    const newTarget: ScheduleTarget = {
      id: `tgt_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
      label: `网页目标 ${draft.targets.length + 1}`,
      mode: 'ai_url',
      url: '',
      prompt: '采集核心新闻列表（含发布时间、标题、链接），最多 10 条',
      maxItems: 10,
      fetchDetail: false,
    };
    setDraft((prev) => ({
      ...prev,
      targets: [...prev.targets, newTarget],
    }));
  };

  const deriveSmartLabelFromUrl = (rawUrl: string): string | null => {
    const trimmed = rawUrl.trim();
    if (!trimmed) return null;
    try {
      const normalized = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
      const host = new URL(normalized).hostname.replace(/^www\./i, '').toLowerCase();
      const map: Array<[RegExp, string]> = [
        [/baidu\.com$/, '百度'],
        [/xiaohongshu\.com$/, '小红书'],
        [/zhihu\.com$/, '知乎'],
        [/weibo\.com$|weibo\.cn$/, '微博'],
        [/kuaishou\.com$/, '快手'],
        [/douyin\.com$/, '抖音'],
        [/bilibili\.com$/, 'B站'],
        [/google\./, 'Google 新闻'],
        [/reuters\.com$/, '路透社'],
        [/zaobao\.com/, '联合早报'],
        [/thepaper\.cn$/, '澎湃新闻'],
        [/voachinese\.com$/, 'VOA 中文'],
        [/bbc\.com$|bbc\.co\.uk$/, 'BBC'],
        [/news\.ycombinator\.com$/, 'Hacker News'],
      ];
      for (const [re, name] of map) {
        if (re.test(host)) return name;
      }
      return host.split('.')[0] ? host : null;
    } catch {
      return null;
    }
  };

  const updateTarget = (id: string, patch: Partial<ScheduleTarget>) => {
    setDraft((prev) => ({
      ...prev,
      targets: prev.targets.map((t) => {
        if (t.id !== id) return t;
        const next: ScheduleTarget = { ...t, ...patch };
        if (
          typeof patch.url === 'string' &&
          patch.label === undefined &&
          (!t.label.trim() || /^网页目标\s*\d+$/.test(t.label.trim()))
        ) {
          const smart = deriveSmartLabelFromUrl(patch.url);
          if (smart) next.label = smart;
        }
        return next;
      }),
    }));
  };

  const removeTarget = (id: string) => {
    setDraft((prev) => ({
      ...prev,
      targets: prev.targets.filter((t) => t.id !== id),
    }));
  };

  const toggleWeekDay = (day: number) => {
    setDraft((prev) => {
      const cur = prev.weekDays || [1, 2, 3, 4, 5];
      const next = cur.includes(day)
        ? cur.filter((d) => d !== day)
        : [...cur, day].sort((a, b) => a - b);
      return { ...prev, weekDays: next.length > 0 ? next : [day] };
    });
  };

  const canSave =
    draft.name.trim().length > 0 &&
    draft.targets.length > 0 &&
    draft.targets.every(
      (t) => (t.mode === 'plugin' && Boolean(t.pluginId)) || Boolean(t.url?.trim())
    );

  const handleConfirmSave = async () => {
    if (!canSave || isSaving) return;
    setIsSaving(true);
    try {
      await onSaveTask(draft);
      onChangeModalOpen(false);
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <div className="flex-1 min-w-0 min-h-0 flex flex-col bg-[#f9f9f9] overflow-hidden">
      {/* Compact 44px Header */}
      <div
        className="h-[44px] shrink-0 bg-white px-4 flex items-center justify-between gap-3"
        style={{ borderBottom: '1px solid var(--semi-color-border, rgba(28,31,35,0.08))' }}
      >
        <div className="flex items-baseline gap-2 min-w-0">
          <span className="text-[13.5px] font-semibold text-[#1c1f23] shrink-0">
            定时与多标签页并行采集
          </span>
          <span className="text-[12px] text-[rgba(28,31,35,0.52)] truncate">
            共 {tasks.length} 个任务 · 支持多 Agent 打开多个独立标签页同时采集，也可直接在右侧对话创建
          </span>
        </div>

        <Button
          size="small"
          theme="solid"
          type="primary"
          icon={<IconPlus size="small" />}
          onClick={openCreateModal}
        >
          新建任务
        </Button>
      </div>

      {/* Main Content */}
      <div className="flex-1 overflow-y-auto px-5 py-4">
        <div className="max-w-[980px] mx-auto space-y-3.5">
          {tasks.length === 0 ? (
            <div
              className="bg-white rounded-[8px] py-16 px-6 text-center"
              style={{ border: '1px solid var(--semi-color-border, rgba(28,31,35,0.08))' }}
            >
              <Empty
                title="暂无定时或并行采集任务"
                description="可点击右上角「新建任务」勾选多个插件/网页并发采集，也可以直接在右侧对 AI 说：「每天早上 8 点定时并行采集联合早报和澎湃新闻」。"
              >
                <div className="mt-4">
                  <Button
                    theme="solid"
                    type="primary"
                    icon={<IconPlus size="small" />}
                    onClick={openCreateModal}
                  >
                    新建定时/并行任务
                  </Button>
                </div>
              </Empty>
            </div>
          ) : (
            tasks.map((task) => {
              const isRunning = task.lastStatus === 'running';
              const workers = task.activeWorkers || [];
              const latestRunId = task.lastRunIds?.[0];

              return (
                <Card
                  key={task.id}
                  shadows="hover"
                  style={{ borderRadius: 8 }}
                  bodyStyle={{ padding: '16px 20px' }}
                >
                  {/* Top Row: Name + Tags + Enable Switch */}
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0 space-y-1.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-[14.5px] font-semibold text-[#1c1f23] truncate">
                          {task.name}
                        </span>
                        <Tag size="small" color="blue" type="light">
                          <span className="inline-flex items-center gap-1">
                            <IconClock size="extra-small" />
                            <span>{formatFrequencyBadge(task)}</span>
                          </span>
                        </Tag>
                        <Tag size="small" color="cyan" type="light">
                          {Math.min(task.concurrency, Math.max(1, task.targets.length))} 路标签页并行
                        </Tag>
                        {isRunning && (
                          <Tag size="small" color="green" type="solid">
                            运行中
                          </Tag>
                        )}
                      </div>

                      {/* Target Badges */}
                      <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                        {task.targets.map((tgt) => (
                          <span
                            key={tgt.id}
                            className="inline-flex items-center gap-1 rounded-[5px] bg-[#f4f5f6] px-2 py-0.5 text-[11.5px] text-[rgba(28,31,35,0.78)]"
                          >
                            {tgt.mode === 'plugin' ? (
                              <IconBolt size="extra-small" style={{ color: '#3bb346' }} />
                            ) : (
                              <IconGlobeStroke size="extra-small" style={{ color: '#0064fa' }} />
                            )}
                            <span className="max-w-[180px] truncate">{tgt.label}</span>
                            {tgt.fetchDetail && (
                              <span className="text-[10.5px] text-[rgba(28,31,35,0.45)]">含正文</span>
                            )}
                          </span>
                        ))}
                      </div>
                    </div>

                    <div className="flex items-center gap-2 shrink-0">
                      {task.frequency !== 'manual' && (
                        <Tooltip
                          content={task.enabled ? '关闭自动定时触发' : '开启自动定时触发'}
                          position="top"
                        >
                          <Switch
                            size="small"
                            checked={task.enabled}
                            onChange={(checked) => void onToggleTask(task.id, checked)}
                          />
                        </Tooltip>
                      )}
                    </div>
                  </div>

                  {/* Metadata Line */}
                  <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-[12px] text-[rgba(28,31,35,0.54)]">
                    <div className="flex flex-wrap items-center gap-3">
                      {task.enabled && task.nextRunAt && task.frequency !== 'manual' && (
                        <span>下次触发：{formatDateTime(task.nextRunAt)}</span>
                      )}
                      {task.lastRunAt && (
                        <span>上次执行：{formatDateTime(task.lastRunAt)}</span>
                      )}
                      {task.lastSummary && (
                        <span
                          className={
                            task.lastStatus === 'failed'
                              ? 'text-[#f93920]'
                              : task.lastStatus === 'completed'
                                ? 'text-[#2b8a3e]'
                                : 'text-[#1c1f23]'
                          }
                        >
                          {task.lastSummary}
                        </span>
                      )}
                    </div>

                    <div className="flex items-center gap-1.5">
                      {isRunning ? (
                        <Button
                          size="small"
                          theme="light"
                          type="danger"
                          icon={<IconStop size="small" />}
                          onClick={() => void onStopTaskRun(task.id)}
                        >
                          停止并行
                        </Button>
                      ) : (
                        <Button
                          size="small"
                          theme="light"
                          type="primary"
                          icon={<IconPlay size="small" />}
                          onClick={() => void onRunTaskNow(task.id)}
                        >
                          立即并行运行
                        </Button>
                      )}
                      {latestRunId && (
                        <Button
                          size="small"
                          theme="borderless"
                          type="tertiary"
                          icon={<IconListView size="small" />}
                          onClick={() => onOpenResultRun(latestRunId)}
                        >
                          查看结果
                        </Button>
                      )}
                      <Button
                        size="small"
                        theme="borderless"
                        type="tertiary"
                        icon={<IconEdit2Stroked size="small" />}
                        disabled={isRunning}
                        onClick={() => openEditModal(task)}
                      >
                        编辑
                      </Button>
                      <Tooltip content="删除任务" position="top">
                        <Button
                          size="small"
                          theme="borderless"
                          type="tertiary"
                          icon={<IconDelete size="small" />}
                          disabled={isRunning}
                          onClick={() => {
                            if (!isRunning) setDeletingTask(task);
                          }}
                          aria-label="删除任务"
                        />
                      </Tooltip>
                    </div>
                  </div>

                  {/* Live Multi-Tab Worker Monitor Grid */}
                  {workers.length > 0 && (
                    <div
                      className="mt-3 pt-3 grid grid-cols-1 xl:grid-cols-2 gap-2.5"
                      style={{
                        borderTop: '1px solid var(--semi-color-border, rgba(28,31,35,0.08))',
                      }}
                    >
                      {workers.map((w) => {
                        const isPaused = w.status === 'paused_human';
                        const isFailed = w.status === 'failed';
                        const isDone = w.status === 'completed' && Boolean(w.runId);
                        return (
                          <div
                            key={w.targetId}
                            onClick={() => {
                              if (isDone && w.runId) onOpenResultRun(w.runId);
                            }}
                            className={`rounded-[7px] px-3 py-2.5 flex flex-col gap-2 transition-colors ${
                              isPaused
                                ? 'bg-[#fff9eb]'
                                : isFailed
                                  ? 'bg-[#fff5f5]'
                                  : isDone
                                    ? 'bg-[#f8faff] hover:bg-[#edf3ff] cursor-pointer'
                                    : 'bg-[#fafafa]'
                            }`}
                            style={{
                              border: isPaused
                                ? '1px solid rgba(252, 136, 0, 0.45)'
                                : isFailed
                                  ? '1px solid rgba(249, 57, 32, 0.28)'
                                  : '1px solid var(--semi-color-border, rgba(28,31,35,0.08))',
                            }}
                          >
                            <div className="flex items-start justify-between gap-2">
                              <div className="min-w-0 flex items-start gap-2">
                                <div className="mt-0.5 shrink-0">
                                  {w.status === 'running' ? (
                                    <Spin size="small" />
                                  ) : isPaused ? (
                                    <IconUserStroked
                                      size="small"
                                      style={{ color: '#fc8800' }}
                                    />
                                  ) : w.status === 'completed' ? (
                                    <IconCheckCircleStroked
                                      size="small"
                                      style={{ color: '#3bb346' }}
                                    />
                                  ) : isFailed ? (
                                    <IconAlertTriangle
                                      size="small"
                                      style={{ color: '#f93920' }}
                                    />
                                  ) : (
                                    <span className="inline-block h-2 w-2 rounded-full bg-[rgba(28,31,35,0.22)]" />
                                  )}
                                </div>
                                <div className="min-w-0">
                                  <div className="flex items-center gap-1.5 flex-wrap">
                                    <span className="text-[11px] font-mono-code text-[#0064fa] shrink-0">
                                      {w.tabLabel}
                                    </span>
                                    <span className="text-[12.5px] font-medium text-[#1c1f23] truncate">
                                      {w.label}
                                    </span>
                                    {isPaused && (
                                      <Tag size="small" color="amber" type="solid">
                                        待扫码 / 验证
                                      </Tag>
                                    )}
                                  </div>
                                  <div
                                    className={`mt-0.5 text-[11.5px] leading-[1.45] break-words ${
                                      isFailed
                                        ? 'text-[#d93025]'
                                        : isPaused
                                          ? 'text-[#b25e00]'
                                          : 'text-[rgba(28,31,35,0.58)]'
                                    }`}
                                  >
                                    {isPaused ? w.humanReason || w.stage : w.stage}
                                  </div>
                                </div>
                              </div>

                              <div
                                className="shrink-0 flex items-center gap-1.5"
                                onClick={(e) => e.stopPropagation()}
                              >
                                {w.hasWindow && onToggleWorkerWindow && !isPaused && (
                                  <Tooltip
                                    content={w.windowVisible ? '隐藏该标签页窗口' : '弹出实时查看该标签页浏览器画面'}
                                    position="top"
                                  >
                                    <Button
                                      size="small"
                                      theme="light"
                                      type="tertiary"
                                      icon={
                                        w.windowVisible ? (
                                          <IconEyeClosedSolid size="extra-small" />
                                        ) : (
                                          <IconEyeOpenedStroked size="extra-small" />
                                        )
                                      }
                                      onClick={() =>
                                        void onToggleWorkerWindow(
                                          task.id,
                                          w.targetId,
                                          !w.windowVisible
                                        )
                                      }
                                    >
                                      {w.windowVisible ? '隐藏窗口' : '查看窗口'}
                                    </Button>
                                  </Tooltip>
                                )}

                                {isDone && (
                                  <div className="flex items-center gap-2">
                                    {w.runId &&
                                      historyDraftPlugins?.[w.runId] &&
                                      onPackageDraftPlugin && (
                                        <Button
                                          size="small"
                                          theme="light"
                                          type="primary"
                                          icon={<IconBox size="extra-small" />}
                                          onClick={(e) => {
                                            e.stopPropagation();
                                            onPackageDraftPlugin(historyDraftPlugins[w.runId!]);
                                          }}
                                        >
                                          沉淀插件
                                        </Button>
                                      )}
                                    <div className="text-right">
                                      <div className="text-[11.5px] font-medium text-[#0064fa]">
                                        查看 ({w.rowCount} 条)
                                      </div>
                                      {w.elapsedMs > 0 && (
                                        <div className="text-[10.5px] font-mono-code text-[rgba(28,31,35,0.44)]">
                                          {(w.elapsedMs / 1000).toFixed(1)}s
                                        </div>
                                      )}
                                    </div>
                                  </div>
                                )}

                                {isFailed && w.elapsedMs > 0 && (
                                  <div className="text-[10.5px] font-mono-code text-[rgba(28,31,35,0.44)]">
                                    {(w.elapsedMs / 1000).toFixed(1)}s
                                  </div>
                                )}
                              </div>
                            </div>

                            {w.logs && w.logs.length > 0 && (
                              <div onClick={(e) => e.stopPropagation()}>
                                <button
                                  type="button"
                                  onClick={() => toggleWorkerLogs(`${task.id}:${w.targetId}`)}
                                  className="text-[11px] text-[rgba(28,31,35,0.52)] hover:text-[#0064fa] transition-colors cursor-pointer bg-transparent border-0 p-0"
                                >
                                  {expandedLogIds[`${task.id}:${w.targetId}`]
                                    ? `收起步骤 (${w.logs.length})`
                                    : `查看执行步骤 (${w.logs.length})`}
                                </button>
                                {expandedLogIds[`${task.id}:${w.targetId}`] && (
                                  <div
                                    className="mt-1.5 rounded-[5px] bg-white px-2.5 py-1.5 max-h-[140px] overflow-y-auto space-y-0.5 font-mono-code text-[11px] text-[rgba(28,31,35,0.68)]"
                                    style={{
                                      border: '1px solid var(--semi-color-border, rgba(28,31,35,0.08))',
                                    }}
                                  >
                                    {w.logs.map((line, lIdx) => (
                                      <div key={lIdx} className="leading-[1.45] break-all">
                                        {line}
                                      </div>
                                    ))}
                                  </div>
                                )}
                              </div>
                            )}

                            {isPaused && (
                              <div
                                className="flex items-center justify-end gap-2 pt-1"
                                onClick={(e) => e.stopPropagation()}
                              >
                                {w.hasWindow && onToggleWorkerWindow && (
                                  <Button
                                    size="small"
                                    theme="light"
                                    type="tertiary"
                                    icon={<IconEyeOpenedStroked size="small" />}
                                    onClick={() =>
                                      void onToggleWorkerWindow(task.id, w.targetId, true)
                                    }
                                  >
                                    置前查看窗口
                                  </Button>
                                )}
                                {onResumeWorker && (
                                  <Button
                                    size="small"
                                    theme="solid"
                                    type="warning"
                                    onClick={() => void onResumeWorker(task.id, w.targetId)}
                                  >
                                    我已完成，继续采集
                                  </Button>
                                )}
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </Card>
              );
            })
          )}
        </div>
      </div>

      {/* Create / Edit Schedule & Parallel Task Modal */}
      <Modal
        visible={modalOpen}
        motion={false}
        title={draft.id ? '编辑定时/并行采集任务' : '新建定时与多标签页并行任务'}
        width={640}
        centered
        maskClosable
        onCancel={() => onChangeModalOpen(false)}
        bodyStyle={{ maxHeight: '68vh', overflowY: 'auto', paddingTop: 10 }}
        footer={
          <div className="flex items-center justify-end gap-2">
            <Button theme="light" type="tertiary" onClick={() => onChangeModalOpen(false)}>
              取消
            </Button>
            <Button
              theme="solid"
              type="primary"
              disabled={!canSave}
              loading={isSaving}
              onClick={() => void handleConfirmSave()}
            >
              保存任务
            </Button>
          </div>
        }
      >
        <div className="space-y-4">
          <div className="grid grid-cols-3 gap-3">
            <div className="col-span-2">
              <label className="block text-[12.5px] font-medium text-[#1c1f23] mb-1">
                任务名称
              </label>
              <Input
                value={draft.name}
                onChange={(val) => setDraft((p) => ({ ...p, name: val }))}
                placeholder="例如：每日早间 3 站点并行热点监控"
              />
            </div>
            <div>
              <label className="block text-[12.5px] font-medium text-[#1c1f23] mb-1">
                并行标签页数
              </label>
              <Select
                value={draft.concurrency}
                onChange={(v) => setDraft((p) => ({ ...p, concurrency: Number(v) || 3 }))}
                style={{ width: '100%' }}
                optionList={[
                  { value: 1, label: '1 路顺序' },
                  { value: 2, label: '2 标签页并行' },
                  { value: 3, label: '3 标签页并行（推荐）' },
                  { value: 4, label: '4 标签页并行' },
                ]}
              />
            </div>
          </div>

          <div className="grid grid-cols-3 gap-3">
            <div className={draft.frequency === 'daily' || draft.frequency === 'weekly' ? 'col-span-2' : 'col-span-3'}>
              <label className="block text-[12.5px] font-medium text-[#1c1f23] mb-1">
                触发频率
              </label>
              <Select
                value={draft.frequency}
                onChange={(v) =>
                  setDraft((p) => ({ ...p, frequency: v as ScheduleFrequency }))
                }
                style={{ width: '100%' }}
                optionList={FREQUENCY_OPTIONS}
              />
            </div>
            {(draft.frequency === 'daily' || draft.frequency === 'weekly') && (
              <div>
                <label className="block text-[12.5px] font-medium text-[#1c1f23] mb-1">
                  触发时刻 (24h)
                </label>
                <Input
                  value={draft.dailyTime || '08:00'}
                  onChange={(val) => setDraft((p) => ({ ...p, dailyTime: val }))}
                  placeholder="08:00"
                />
              </div>
            )}
          </div>

          {draft.frequency === 'weekly' && (
            <div>
              <label className="block text-[12.5px] font-medium text-[#1c1f23] mb-1.5">
                每周触发日
              </label>
              <div className="flex flex-wrap gap-1.5">
                {WEEKDAY_LABELS.map((label, dayIdx) => {
                  const active = (draft.weekDays || []).includes(dayIdx);
                  return (
                    <button
                      key={label}
                      type="button"
                      onClick={() => toggleWeekDay(dayIdx)}
                      className={`px-2.5 py-1 rounded-[5px] text-[12px] cursor-pointer transition-colors ${
                        active
                          ? 'bg-[#0064fa] text-white font-medium'
                          : 'bg-[#f4f5f6] text-[rgba(28,31,35,0.72)] hover:bg-[#e8eaed]'
                      }`}
                      style={{ border: 'none' }}
                    >
                      {label}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {/* Targets Section */}
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[12.5px] font-medium text-[#1c1f23]">
                并行采集目标（{draft.targets.length} 个站点）
              </span>
              <div className="flex items-center gap-1.5">
                {plugins.length > 0 && (
                  <Dropdown
                    trigger="click"
                    position="bottomRight"
                    clickToHide
                    motion={false}
                    render={
                      <Dropdown.Menu>
                        {plugins.map((p) => (
                          <Dropdown.Item
                            key={p.id}
                            icon={<IconBolt style={{ color: '#3bb346' }} />}
                            onClick={() => addPluginTarget(p)}
                          >
                            {p.name}
                          </Dropdown.Item>
                        ))}
                      </Dropdown.Menu>
                    }
                  >
                    <Button size="small" theme="light" type="primary" icon={<IconBolt size="small" />}>
                      添加 0-Token 插件
                    </Button>
                  </Dropdown>
                )}
                <Button
                  size="small"
                  theme="light"
                  type="tertiary"
                  icon={<IconGlobeStroke size="small" />}
                  onClick={addAiUrlTarget}
                >
                  添加网页 (AI)
                </Button>
              </div>
            </div>

            {draft.targets.length === 0 ? (
              <div
                className="rounded-[6px] bg-[#fafafa] py-6 px-4 text-center text-[12px] text-[rgba(28,31,35,0.52)]"
                style={{ border: '1px dashed rgba(28,31,35,0.16)' }}
              >
                点击右上角添加一个或多个采集站点，执行时将自动开启多个独立标签页并行采集
              </div>
            ) : (
              <div className="space-y-2">
                {draft.targets.map((tgt, idx) => (
                  <div
                    key={tgt.id}
                    className="rounded-[6px] bg-[#fafafa] p-3 space-y-2"
                    style={{ border: '1px solid var(--semi-color-border, rgba(28,31,35,0.08))' }}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2 flex-1 min-w-0">
                        <Tag size="small" color={tgt.mode === 'plugin' ? 'green' : 'blue'} type="light">
                          {tgt.mode === 'plugin' ? '0-Token 插件' : 'AI 多 Agent'}
                        </Tag>
                        <Input
                          size="small"
                          value={tgt.label}
                          onChange={(val) => updateTarget(tgt.id, { label: val })}
                          placeholder={`目标 ${idx + 1} 名称`}
                          style={{ flex: 1 }}
                        />
                      </div>
                      <Button
                        size="small"
                        theme="borderless"
                        type="danger"
                        icon={<IconDelete size="small" />}
                        onClick={() => removeTarget(tgt.id)}
                        aria-label="移除目标"
                      />
                    </div>

                    <div className="grid grid-cols-12 gap-2 items-center">
                      <div className="col-span-8">
                        <Input
                          size="small"
                          value={tgt.url || ''}
                          onChange={(val) => updateTarget(tgt.id, { url: val })}
                          placeholder="目标网址，例如 https://www.zaobao.com/realtime"
                        />
                      </div>
                      <div className="col-span-2">
                        <InputNumber
                          size="small"
                          min={1}
                          max={200}
                          value={tgt.maxItems ?? 10}
                          onChange={(val) =>
                            updateTarget(tgt.id, { maxItems: Number(val) || 10 })
                          }
                          suffix="条"
                          style={{ width: '100%' }}
                        />
                      </div>
                      <div className="col-span-2 flex justify-end">
                        <Checkbox
                          checked={Boolean(tgt.fetchDetail)}
                          onChange={(e) =>
                            updateTarget(tgt.id, { fetchDetail: Boolean(e.target.checked) })
                          }
                        >
                          <span className="text-[12px]">正文</span>
                        </Checkbox>
                      </div>
                    </div>

                    {tgt.mode === 'ai_url' && (
                      <Input
                        size="small"
                        value={tgt.prompt || ''}
                        onChange={(val) => updateTarget(tgt.id, { prompt: val })}
                        placeholder="采集要求（如：提取前 5 条新闻的发布时间、标题和摘要）"
                      />
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="flex items-center justify-between pt-1">
            <Checkbox
              checked={draft.notifyOnComplete}
              onChange={(e) =>
                setDraft((p) => ({ ...p, notifyOnComplete: Boolean(e.target.checked) }))
              }
            >
              <span className="text-[12.5px] text-[rgba(28,31,35,0.75)]">
                定时采集完成时弹出系统通知
              </span>
            </Checkbox>
          </div>
        </div>
      </Modal>

      {/* Controlled Delete Schedule Confirmation Modal */}
      <Modal
        visible={Boolean(deletingTask)}
        motion={false}
        title={deletingTask ? `删除定时任务「${deletingTask.name}」？` : '删除定时任务'}
        width={420}
        centered
        maskClosable={!isDeleting}
        closable={!isDeleting}
        onCancel={() => {
          if (!isDeleting) setDeletingTask(null);
        }}
        footer={
          <div className="flex items-center justify-end gap-2">
            <Button
              theme="light"
              type="tertiary"
              disabled={isDeleting}
              onClick={() => setDeletingTask(null)}
            >
              取消
            </Button>
            <Button
              theme="solid"
              type="danger"
              loading={isDeleting}
              onClick={() => void handleConfirmDelete()}
            >
              删除
            </Button>
          </div>
        }
      >
        <div className="text-[13px] leading-[1.6] text-[rgba(28,31,35,0.72)]">
          仅删除该定时配置，已采集到结果页的数据不受影响。
        </div>
      </Modal>
    </div>
  );
};

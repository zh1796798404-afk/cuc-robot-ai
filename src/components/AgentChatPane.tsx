import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Button, Input, Modal, Progress, Spin, Tag, Tooltip } from '@douyinfe/semi-ui-19';
import {
  IconAlertTriangle,
  IconArticle,
  IconBox,
  IconCamera,
  IconCheckChoiceStroked,
  IconCheckCircleStroked,
  IconChevronDown,
  IconChevronLeft,
  IconChevronRight,
  IconClose,
  IconCopy,
  IconCrop,
  IconDeleteStroked,
  IconEdit2Stroked,
  IconEyeOpenedStroked,
  IconFilter,
  IconGlobeStroke,
  IconHistory,
  IconImage,
  IconListView,
  IconPlus,
  IconSearch,
  IconSend,
  IconStop,
  IconTick,
  IconUserStroked,
  IconWrench,
} from '@douyinfe/semi-icons';
import type {
  AgentChatMessage,
  AgentTraceStep,
  ChatImageAttachment,
  ChatSessionSummary,
  HarvestRunState,
  WebHarvesterPlugin,
} from '@shared/types';
import {
  formatTimeOnly,
  getActiveTierBadge,
  isImeComposingKeyEvent,
  openExternalLinkSafe,
  resolvePluginHealUrl,
  stripThinkingBlocks,
  type AiVeilStage,
} from './types';

function formatRelativeSessionTime(iso?: string): string {
  if (!iso) return '';
  const ts = new Date(iso).getTime();
  if (Number.isNaN(ts)) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return '刚刚';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} 分钟前`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr} 小时前`;
  const d = new Date(ts);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  return `${mm}-${dd} ${hh}:${mi}`;
}

function renderTraceToolIcon(tool: AgentTraceStep['tool'], isRunning: boolean): React.ReactNode {
  const style: React.CSSProperties = {
    color: isRunning ? '#0064fa' : 'rgba(28, 31, 35, 0.48)',
    flexShrink: 0,
  };
  switch (tool) {
    case 'observe':
      return <IconEyeOpenedStroked size="extra-small" style={style} />;
    case 'navigate':
      return <IconGlobeStroke size="extra-small" style={style} />;
    case 'click':
      return <IconCheckChoiceStroked size="extra-small" style={style} />;
    case 'type':
      return <IconEdit2Stroked size="extra-small" style={style} />;
    case 'extract_list':
      return <IconListView size="extra-small" style={style} />;
    case 'filter':
      return <IconFilter size="extra-small" style={style} />;
    case 'extract_detail':
      return <IconArticle size="extra-small" style={style} />;
    case 'verify':
      return <IconCheckCircleStroked size="extra-small" style={style} />;
    case 'human':
      return <IconUserStroked size="extra-small" style={style} />;
    default:
      return <IconCheckCircleStroked size="extra-small" style={style} />;
  }
}

const TRACE_DOT_COLORS: Record<AgentTraceStep['status'], string> = {
  running: '#0064fa',
  done: '#3bb346',
  warning: '#fc8800',
  error: '#f93920',
};

interface AgentTraceBlockProps {
  steps: AgentTraceStep[];
  isActive: boolean;
  hasError: boolean;
  activeTier?: 'http_fast' | 'browser_real';
  expandedOverride?: boolean;
  onToggle: (nextExpanded: boolean) => void;
}

const AgentTraceBlock: React.FC<AgentTraceBlockProps> = ({
  steps,
  isActive,
  hasError,
  activeTier,
  expandedOverride,
  onToggle,
}) => {
  if (steps.length === 0) return null;

  const isExpanded = expandedOverride ?? isActive;
  const activeStep = steps.find((s) => s.status === 'running') ?? steps[steps.length - 1];
  const tierBadge = isActive ? getActiveTierBadge(activeTier) : null;

  return (
    <div className="my-1">
      <div className="flex items-center justify-between gap-2">
        <button
          type="button"
          onClick={() => onToggle(!isExpanded)}
          className="group inline-flex items-center gap-1.5 rounded-[5px] px-1.5 py-0.5 -ml-1.5 text-[12px] text-[rgba(28,31,35,0.62)] hover:bg-[rgba(46,50,56,0.05)] hover:text-[#1c1f23] transition-colors cursor-pointer min-w-0 max-w-full"
        >
          {isActive ? (
            <span className="h-1.5 w-1.5 rounded-full bg-[#0064fa] animate-pulse shrink-0" />
          ) : hasError ? (
            <span className="h-1.5 w-1.5 rounded-full bg-[#f93920] shrink-0" />
          ) : (
            <IconCheckCircleStroked
              size="extra-small"
              style={{ color: '#3bb346', flexShrink: 0 }}
            />
          )}

          <span className="truncate font-medium">
            {isActive
              ? activeStep?.title || `正在执行（${steps.length} 步）`
              : `已完成 ${steps.length} 步操作`}
          </span>

          {isExpanded ? (
            <IconChevronDown
              size="extra-small"
              style={{ color: 'rgba(28, 31, 35, 0.42)', flexShrink: 0 }}
            />
          ) : (
            <IconChevronRight
              size="extra-small"
              style={{ color: 'rgba(28, 31, 35, 0.42)', flexShrink: 0 }}
            />
          )}
        </button>

        {tierBadge && (
          <Tag
            size="small"
            color={tierBadge.color}
            type="light"
            style={{ flexShrink: 0 }}
          >
            {tierBadge.label}
          </Tag>
        )}
      </div>

      {isExpanded && (
        <div
          className="mt-1.5 ml-[5px] pl-3 space-y-1.5 animate-subtle-in"
          style={{ borderLeft: '1px solid rgba(28, 31, 35, 0.1)' }}
        >
          {steps.map((step) => {
            const stepRunning = step.status === 'running';
            return (
              <div key={step.id} className="space-y-0.5">
                <div className="flex items-center gap-1.5 min-w-0">
                  <span
                    className={`h-1.5 w-1.5 rounded-full shrink-0 ${
                      stepRunning ? 'animate-pulse' : ''
                    }`}
                    style={{ backgroundColor: TRACE_DOT_COLORS[step.status] }}
                  />
                  {renderTraceToolIcon(step.tool, stepRunning)}
                  <span
                    className={`text-[12px] leading-[1.45] truncate ${
                      stepRunning
                        ? 'font-medium text-[#1c1f23]'
                        : step.status === 'error'
                          ? 'text-[#d93025]'
                          : 'text-[rgba(28,31,35,0.78)]'
                    }`}
                    title={step.title}
                  >
                    {step.title}
                  </span>
                </div>
                {step.detail && (
                  <div className="pl-[26px] text-[11.5px] leading-[1.45] text-[rgba(28,31,35,0.52)] line-clamp-2 break-words">
                    {step.detail}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};

interface AgentChatPaneProps {
  messages: AgentChatMessage[];
  sessions?: ChatSessionSummary[];
  activeSessionId?: string;
  runState: HarvestRunState | null;
  pendingImages: ChatImageAttachment[];
  regionCaptureActive: boolean;
  isCapturingViewport?: boolean;
  isSending: boolean;
  isHealing: boolean;
  hasRealPage: boolean;
  aiVeilStage?: AiVeilStage;
  width?: number;
  collapsed?: boolean;
  onChangeWidth?: (nextWidth: number) => void;
  onToggleCollapse?: () => void;
  onCopyText?: (text: string, label?: string) => void;
  onSendMessage: (text: string, images: ChatImageAttachment[]) => Promise<boolean | void>;
  onClearChat: () => Promise<void>;
  onSwitchSession?: (sessionId: string) => Promise<void>;
  onRenameSession?: (sessionId: string, title: string) => Promise<void>;
  onDeleteSession?: (sessionId: string) => Promise<void>;
  onAddPendingImages: (images: ChatImageAttachment[]) => void;
  onRemovePendingImage: (id: string) => void;
  onPreviewImage: (image: ChatImageAttachment) => void;
  onStartRegionCapture: () => void;
  onCancelRegionCapture: () => void;
  onCaptureViewport?: () => void;
  onResumeHuman: () => void;
  onStopHarvest: () => void;
  onViewResult: (runId: string) => void;
  onPackageResultPlugin: (runId: string) => void;
  onHealPlugin: (pluginId: string, url: string) => void;
  healablePlugin?: WebHarvesterPlugin | null;
  onConfirmModalOpenChange?: (open: boolean) => void;
}

const EXAMPLE_PROMPTS = [
  '打开联合早报，采前 5 篇即时新闻（含发布时间和正文）',
  '打开 BBC News，采前 5 条头条新闻（含时间与正文）',
  '先打开小红书，等我扫码后再采前 5 篇相关帖子',
] as const;

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('读取图片失败'));
    reader.readAsDataURL(file);
  });
}

function renderChatInline(text: string, keyPrefix: string): React.ReactNode[] {
  const nodes: React.ReactNode[] = [];
  const pattern = /(\*\*[^*]+\*\*|~~[^~]+~~|\*[^*\n]+\*|`[^`]+`|\[[^\]]+\]\(https?:\/\/[^)]+\))/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let idx = 0;

  while ((match = pattern.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index));
    }
    const token = match[0];
    if (token.startsWith('**') && token.endsWith('**')) {
      nodes.push(
        <strong key={`${keyPrefix}-b-${idx}`} className="font-semibold text-inherit">
          {token.slice(2, -2)}
        </strong>
      );
    } else if (token.startsWith('~~') && token.endsWith('~~')) {
      nodes.push(
        <del key={`${keyPrefix}-d-${idx}`} className="text-[rgba(28,31,35,0.48)]">
          {token.slice(2, -2)}
        </del>
      );
    } else if (token.startsWith('*') && token.endsWith('*') && token.length > 2) {
      nodes.push(
        <em key={`${keyPrefix}-i-${idx}`} className="italic">
          {token.slice(1, -1)}
        </em>
      );
    } else if (token.startsWith('`') && token.endsWith('`')) {
      nodes.push(
        <code
          key={`${keyPrefix}-c-${idx}`}
          className="font-mono-code text-[11.5px] rounded-[4px] bg-[rgba(46,50,56,0.06)] px-1 py-[1px] text-[#1c1f23] break-all"
        >
          {token.slice(1, -1)}
        </code>
      );
    } else if (token.startsWith('[')) {
      const linkMatch = /^\[([^\]]+)\]\((https?:\/\/[^)]+)\)$/.exec(token);
      if (linkMatch) {
        nodes.push(
          <a
            key={`${keyPrefix}-a-${idx}`}
            href={linkMatch[2]}
            target="_blank"
            rel="noreferrer"
            onClick={(e) => openExternalLinkSafe(e, linkMatch[2])}
            className="text-[#0064fa] hover:underline break-all"
          >
            {linkMatch[1]}
          </a>
        );
      } else {
        nodes.push(token);
      }
    }
    lastIndex = pattern.lastIndex;
    idx += 1;
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }
  return nodes;
}

function splitMarkdownTableRow(line: string): string[] {
  const trimmed = line.trim();
  const stripped = trimmed.replace(/^\|/, '').replace(/\|$/, '');
  const cells: string[] = [];
  let current = '';
  for (let i = 0; i < stripped.length; i += 1) {
    if (stripped[i] === '\\' && stripped[i + 1] === '|') {
      current += '|';
      i += 1;
    } else if (stripped[i] === '|') {
      cells.push(current.trim());
      current = '';
    } else {
      current += stripped[i];
    }
  }
  cells.push(current.trim());
  return cells;
}

function isMarkdownTableSeparator(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes('|') || !trimmed.includes('-')) return false;
  const cells = splitMarkdownTableRow(trimmed);
  return cells.length > 0 && cells.every((c) => /^:?-{2,}:?$/.test(c));
}

function isBlockStarter(line: string, nextLine?: string): boolean {
  const t = line.trim();
  if (!t) return true;
  if (/^(#{1,4}\s|```|>|[-*+]\s|\d+\.\s|-{3,}$|\*{3,}$|_{3,}$)/.test(t)) return true;
  if (t.includes('|') && nextLine !== undefined && isMarkdownTableSeparator(nextLine)) {
    return true;
  }
  return false;
}

interface ChatMarkdownProps {
  text: string;
  isError?: boolean;
}

const ChatMarkdown: React.FC<ChatMarkdownProps> = ({ text, isError = false }) => {
  const lines = stripThinkingBlocks(text).replace(/\r\n/g, '\n').split('\n');
  const blocks: React.ReactNode[] = [];
  let i = 0;

  while (i < lines.length) {
    const trimmed = lines[i].trim();

    if (!trimmed) {
      i += 1;
      continue;
    }

    // Fenced code block
    if (trimmed.startsWith('```')) {
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !lines[i].trim().startsWith('```')) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      blocks.push(
        <pre
          key={`code-${i}`}
          className="my-1.5 overflow-x-auto rounded-[6px] bg-[#f7f8fa] px-2.5 py-2 font-mono-code text-[11.5px] leading-[1.5] text-[#1c1f23]"
          style={{ border: '1px solid var(--semi-color-border, rgba(28, 31, 35, 0.08))' }}
        >
          <code>{codeLines.join('\n')}</code>
        </pre>
      );
      continue;
    }

    // Markdown table (header + separator + body rows)
    if (
      trimmed.includes('|') &&
      i + 1 < lines.length &&
      isMarkdownTableSeparator(lines[i + 1])
    ) {
      const headers = splitMarkdownTableRow(lines[i]);
      i += 2;
      const bodyRows: string[][] = [];
      while (i < lines.length) {
        const rowLine = lines[i].trim();
        if (!rowLine || !rowLine.includes('|')) break;
        bodyRows.push(splitMarkdownTableRow(rowLine));
        i += 1;
      }
      blocks.push(
        <div
          key={`tbl-${i}`}
          className="my-1.5 overflow-x-auto rounded-[6px] bg-white"
          style={{ border: '1px solid var(--semi-color-border, rgba(28, 31, 35, 0.1))' }}
        >
          <table className="w-full border-collapse text-[12px] leading-[1.45] text-[#1c1f23]">
            <thead>
              <tr
                className="bg-[#f7f8fa]"
                style={{
                  borderBottom: '1px solid var(--semi-color-border, rgba(28, 31, 35, 0.08))',
                }}
              >
                {headers.map((h, hIdx) => (
                  <th
                    key={hIdx}
                    className="px-2 py-1.5 text-left font-semibold text-[#1c1f23] whitespace-nowrap"
                  >
                    {renderChatInline(h, `th-${i}-${hIdx}`)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {bodyRows.map((row, rIdx) => (
                <tr
                  key={rIdx}
                  style={{
                    borderTop:
                      rIdx === 0
                        ? undefined
                        : '1px solid var(--semi-color-border, rgba(28, 31, 35, 0.06))',
                  }}
                >
                  {headers.map((_h, cIdx) => (
                    <td
                      key={cIdx}
                      className="px-2.5 py-1.5 align-top text-[rgba(28,31,35,0.82)] min-w-[76px] break-words"
                    >
                      {renderChatInline(row[cIdx] ?? '', `td-${i}-${rIdx}-${cIdx}`)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
      continue;
    }

    // Headings (# / ## / ### / ####)
    const headingMatch = /^(#{1,4})\s+(.+)$/.exec(trimmed);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const content = headingMatch[2];
      const cls =
        level === 1
          ? 'text-[14px] font-semibold mt-2 mb-1 leading-[1.4]'
          : level === 2
            ? 'text-[13.5px] font-semibold mt-2 mb-1 leading-[1.4]'
            : 'text-[13px] font-semibold mt-1.5 mb-0.5 leading-[1.4]';
      blocks.push(
        <div key={`h-${i}`} className={cls}>
          {renderChatInline(content, `h-${i}`)}
        </div>
      );
      i += 1;
      continue;
    }

    // Horizontal rule
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      blocks.push(
        <hr
          key={`hr-${i}`}
          className="my-2 border-0 border-t"
          style={{ borderColor: 'var(--semi-color-border, rgba(28, 31, 35, 0.08))' }}
        />
      );
      i += 1;
      continue;
    }

    // Blockquote
    if (trimmed.startsWith('>')) {
      const quoteLines: string[] = [];
      while (i < lines.length && lines[i].trim().startsWith('>')) {
        quoteLines.push(lines[i].trim().replace(/^>\s?/, ''));
        i += 1;
      }
      blocks.push(
        <blockquote
          key={`bq-${i}`}
          className="my-1.5 rounded-r-[4px] bg-[#f9fafb] pl-2.5 pr-2 py-1 text-[12.5px] text-[rgba(28,31,35,0.72)]"
          style={{ borderLeft: '2.5px solid #0064fa' }}
        >
          {quoteLines.map((ql, qIdx) => (
            <div key={qIdx} className="leading-[1.55]">
              {renderChatInline(ql, `bq-${i}-${qIdx}`)}
            </div>
          ))}
        </blockquote>
      );
      continue;
    }

    // Unordered list
    if (/^[-*+]\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^[-*+]\s+/.test(lines[i].trim())) {
        items.push(lines[i].trim().replace(/^[-*+]\s+/, ''));
        i += 1;
      }
      blocks.push(
        <ul key={`ul-${i}`} className="my-1 pl-4 list-disc space-y-0.5">
          {items.map((item, idx) => (
            <li key={idx} className="leading-[1.55]">
              {renderChatInline(item, `ul-${i}-${idx}`)}
            </li>
          ))}
        </ul>
      );
      continue;
    }

    // Ordered list (preserves explicit start number & keeps indented/continuation lines inside item)
    const olStartMatch = /^(\d+)\.\s+/.exec(trimmed);
    if (olStartMatch) {
      const startNum = Math.max(1, Number(olStartMatch[1]) || 1);
      const items: string[][] = [];
      while (i < lines.length) {
        const curTrim = lines[i].trim();
        const m = /^\d+\.\s+(.*)$/.exec(curTrim);
        if (m) {
          items.push([m[1]]);
          i += 1;
        } else if (
          items.length > 0 &&
          curTrim &&
          !isBlockStarter(lines[i], lines[i + 1]) &&
          (/^\s{2,}/.test(lines[i]) || /^(?:摘要|时间|作者|链接|评论|来源|正文)[:：]/.test(curTrim))
        ) {
          items[items.length - 1].push(curTrim);
          i += 1;
        } else {
          break;
        }
      }
      blocks.push(
        <ol key={`ol-${i}`} start={startNum} className="my-1.5 pl-4 list-decimal space-y-1">
          {items.map((subLines, idx) => (
            <li key={idx} className="leading-[1.55]">
              {subLines.map((sl, sIdx) => (
                <div
                  key={sIdx}
                  className={sIdx > 0 ? 'mt-0.5 text-[12.5px] text-[rgba(28,31,35,0.68)]' : ''}
                >
                  {renderChatInline(sl, `ol-${i}-${idx}-${sIdx}`)}
                </div>
              ))}
            </li>
          ))}
        </ol>
      );
      continue;
    }

    // Regular paragraph (preserve intentional single-line breaks inside chat text)
    const paraLines: string[] = [lines[i]];
    i += 1;
    while (i < lines.length && !isBlockStarter(lines[i], lines[i + 1])) {
      paraLines.push(lines[i]);
      i += 1;
    }
    blocks.push(
      <p key={`p-${i}`} className="my-1 first:mt-0 last:mb-0 leading-[1.6]">
        {paraLines.map((pl, pIdx) => (
          <React.Fragment key={pIdx}>
            {pIdx > 0 && <br />}
            {renderChatInline(pl, `p-${i}-${pIdx}`)}
          </React.Fragment>
        ))}
      </p>
    );
  }

  return (
    <div
      className={`text-[13px] leading-[1.6] break-words selectable ${
        isError ? 'text-[#d93025]' : 'text-[#1c1f23]'
      }`}
    >
      {blocks}
    </div>
  );
};

export const AgentChatPane: React.FC<AgentChatPaneProps> = ({
  messages,
  sessions = [],
  activeSessionId = '',
  runState,
  pendingImages,
  regionCaptureActive,
  isCapturingViewport = false,
  isSending,
  isHealing,
  hasRealPage,
  aiVeilStage = 'idle',
  width = 380,
  collapsed = false,
  onChangeWidth,
  onToggleCollapse,
  onCopyText,
  onSendMessage,
  onClearChat,
  onSwitchSession,
  onRenameSession,
  onDeleteSession,
  onAddPendingImages,
  onRemovePendingImage,
  onPreviewImage,
  onStartRegionCapture,
  onCancelRegionCapture,
  onCaptureViewport,
  onResumeHuman,
  onStopHarvest,
  onViewResult,
  onPackageResultPlugin,
  onHealPlugin,
  healablePlugin,
  onConfirmModalOpenChange,
}) => {
  const [inputText, setInputText] = useState('');
  const [traceExpandedMap, setTraceExpandedMap] = useState<Record<string, boolean>>({});
  const [isDraggingWidth, setIsDraggingWidth] = useState(false);
  const [showSessionsDrawer, setShowSessionsDrawer] = useState(false);
  const [sessionSearch, setSessionSearch] = useState('');
  const [editingSessionId, setEditingSessionId] = useState<string | null>(null);
  const [editingTitle, setEditingTitle] = useState('');
  const [deletingSession, setDeletingSession] = useState<ChatSessionSummary | null>(null);
  const [isDeletingSession, setIsDeletingSession] = useState(false);
  const [dismissedHealRunId, setDismissedHealRunId] = useState<string | null>(null);
  const [measuredWidth, setMeasuredWidth] = useState<number>(width);
  const prevSessionIdRef = useRef<string>(activeSessionId);
  const asideRef = useRef<HTMLElement | null>(null);
  const dragStartRef = useRef<{ startX: number; startWidth: number; pointerId: number } | null>(null);
  const dragCleanupRef = useRef<(() => void) | null>(null);
  const isComposingRef = useRef(false);
  const compositionEndAtRef = useRef(0);
  const feedEndRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    onConfirmModalOpenChange?.(Boolean(deletingSession));
    return () => {
      onConfirmModalOpenChange?.(false);
    };
  }, [deletingSession, onConfirmModalOpenChange]);

  useEffect(() => {
    return () => {
      dragCleanupRef.current?.();
      dragCleanupRef.current = null;
    };
  }, []);

  // Measure actual rendered chat pane width (tracks both drag-resize and narrow-window 55vw clamp)
  useEffect(() => {
    if (collapsed) return;
    const el = asideRef.current;
    if (!el) return;
    const updateWidth = () => {
      const w = Math.round(el.getBoundingClientRect().width);
      if (w > 0) setMeasuredWidth(w);
    };
    updateWidth();
    const observer = new ResizeObserver(updateWidth);
    observer.observe(el);
    return () => observer.disconnect();
  }, [collapsed, width]);

  const effectiveWidth = measuredWidth > 0 ? measuredWidth : width;
  const showActionLabels = effectiveWidth >= 345;
  const showComposerLabels = effectiveWidth >= 340;

  // Dismiss stale plugin self-heal banner when switching to another chat session
  useEffect(() => {
    if (prevSessionIdRef.current && prevSessionIdRef.current !== activeSessionId) {
      if (runState?.runId) {
        setDismissedHealRunId(runState.runId);
      }
      setEditingSessionId(null);
    }
    prevSessionIdRef.current = activeSessionId;
  }, [activeSessionId, runState?.runId]);

  const savedSessions = useMemo(
    () => sessions.filter((s) => s.messageCount > 0 || s.id === activeSessionId),
    [sessions, activeSessionId]
  );
  const persistedHistorySessions = useMemo(
    () => sessions.filter((s) => s.messageCount > 0),
    [sessions]
  );
  const otherRecentSessions = useMemo(
    () => persistedHistorySessions.filter((s) => s.id !== activeSessionId).slice(0, 3),
    [persistedHistorySessions, activeSessionId]
  );
  const filteredSessions = useMemo(() => {
    const q = sessionSearch.trim().toLowerCase();
    if (!q) return savedSessions;
    return savedSessions.filter(
      (s) =>
        s.title.toLowerCase().includes(q) ||
        (s.lastPreview || '').toLowerCase().includes(q) ||
        (s.siteUrl || '').toLowerCase().includes(q)
    );
  }, [savedSessions, sessionSearch]);

  // Close session drawer on Escape (ignore when delete confirm modal is open)
  useEffect(() => {
    if (!showSessionsDrawer) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (deletingSession) return;
        if (editingSessionId) {
          setEditingSessionId(null);
        } else {
          setShowSessionsDrawer(false);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [showSessionsDrawer, editingSessionId, deletingSession]);

  const handleConfirmDeleteSession = async () => {
    if (!deletingSession || isDeletingSession || !onDeleteSession) return;
    const targetId = deletingSession.id;
    setIsDeletingSession(true);
    try {
      await onDeleteSession(targetId);
      if (editingSessionId === targetId) {
        setEditingSessionId(null);
      }
      setDeletingSession(null);
    } finally {
      setIsDeletingSession(false);
    }
  };

  const handleStartNewSession = async () => {
    setShowSessionsDrawer(false);
    setEditingSessionId(null);
    await onClearChat();
    window.setTimeout(() => textareaRef.current?.focus(), 60);
  };

  const handleSelectSession = async (sessionId: string) => {
    setShowSessionsDrawer(false);
    setEditingSessionId(null);
    if (sessionId !== activeSessionId && onSwitchSession) {
      await onSwitchSession(sessionId);
    }
  };

  const handleCommitRename = async (sessionId: string) => {
    const clean = editingTitle.trim();
    setEditingSessionId(null);
    if (clean && onRenameSession) {
      await onRenameSession(sessionId, clean);
    }
  };

  const isPausedHuman = runState?.status === 'paused_human';
  const isHarvestRunning = runState?.status === 'running';
  const hasActiveAssistantMsg = useMemo(
    () =>
      messages.some(
        (m) =>
          m.role === 'assistant' &&
          (m.status === 'thinking' || m.status === 'running')
      ),
    [messages]
  );
  const isBusy = isSending || isHarvestRunning || hasActiveAssistantMsg;

  // Auto-scroll to bottom on new messages or live progress updates
  const lastMsg = messages[messages.length - 1];
  const lastTrace = lastMsg?.traceSteps?.[lastMsg.traceSteps.length - 1];
  useEffect(() => {
    feedEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [
    messages.length,
    lastMsg?.text,
    lastMsg?.actionSummary,
    lastMsg?.resultCard?.runId,
    lastMsg?.traceSteps?.length,
    lastTrace?.id,
    lastTrace?.status,
    lastTrace?.title,
    runState?.steps.length,
    runState?.detailProgress?.current,
    runState?.status,
  ]);

  // Auto-resize textarea height (2 to 5 lines)
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(112, Math.max(48, el.scrollHeight))}px`;
  }, [inputText]);

  const statusIndicator = isPausedHuman
    ? { dot: '#fc8800', label: '待协助', pulse: false }
    : isBusy
      ? { dot: '#0064fa', label: '运行中', pulse: true }
      : { dot: '#3bb346', label: '就绪', pulse: false };

  const lastAssistantId = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i].role === 'assistant') return messages[i].id;
    }
    return null;
  }, [messages]);

  const canHealPlugin = Boolean(
    !isBusy &&
      runState &&
      runState.runId !== dismissedHealRunId &&
      runState.mode === 'plugin' &&
      runState.pluginId &&
      (healablePlugin === undefined || Boolean(healablePlugin)) &&
      (runState.status === 'failed' ||
        (runState.status === 'completed' &&
          runState.rows.length === 0 &&
          !runState.article))
  );

  const handleSubmit = async () => {
    const trimmed = inputText.trim();
    if ((!trimmed && pendingImages.length === 0) || isBusy) return;
    const toSendImages = [...pendingImages];
    if (runState?.runId) {
      setDismissedHealRunId(runState.runId);
    }
    setInputText('');
    const result = await onSendMessage(trimmed, toSendImages);
    if (result === false) {
      setInputText((prev) => (prev ? prev : trimmed));
    }
  };

  const handleQuickPrompt = async (prompt: string) => {
    if (isBusy) return;
    if (runState?.runId) {
      setDismissedHealRunId(runState.runId);
    }
    setInputText('');
    await onSendMessage(prompt, []);
  };

  const handlePaste = async (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    const imageFiles: File[] = [];
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      if (item.type.startsWith('image/')) {
        const file = item.getAsFile();
        if (file) imageFiles.push(file);
      }
    }
    if (imageFiles.length === 0) return;

    const hasPlainText = Boolean(e.clipboardData.getData('text/plain'));
    if (!hasPlainText) {
      e.preventDefault();
    }

    const attachments: ChatImageAttachment[] = [];
    for (const file of imageFiles) {
      try {
        const dataUrl = await readFileAsDataUrl(file);
        if (dataUrl) {
          attachments.push({
            id: `paste-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            dataUrl,
            label: '粘贴图片',
            source: 'paste',
          });
        }
      } catch {
        // Skip unreadable clipboard image
      }
    }
    if (attachments.length > 0) {
      onAddPendingImages(attachments);
    }
  };

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (!files || files.length === 0) return;
    const attachments: ChatImageAttachment[] = [];
    for (let i = 0; i < files.length; i += 1) {
      const file = files[i];
      if (!file.type.startsWith('image/')) continue;
      try {
        const dataUrl = await readFileAsDataUrl(file);
        if (dataUrl) {
          attachments.push({
            id: `upload-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            dataUrl,
            label: file.name || '上传图片',
            source: 'upload',
          });
        }
      } catch {
        // Ignore individual read error
      }
    }
    if (attachments.length > 0) {
      onAddPendingImages(attachments);
    }
    e.target.value = '';
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    const recentlyEndedComposition = Date.now() - compositionEndAtRef.current < 40;
    if (
      e.key === 'Enter' &&
      !e.shiftKey &&
      !isImeComposingKeyEvent(e) &&
      !isComposingRef.current &&
      !recentlyEndedComposition
    ) {
      e.preventDefault();
      if (!isBusy) {
        void handleSubmit();
      }
    }
  };

  const renderLiveProgressBlock = (fallbackSummary?: string) => {
    const isRunActive = runState?.status === 'running';
    const detail = isRunActive ? runState?.detailProgress : undefined;
    const hasDetail = Boolean(detail && detail.total > 0);
    const lastStep = isRunActive ? runState?.steps[runState.steps.length - 1] : undefined;
    const headline = hasDetail
      ? `正文 ${detail!.current} / ${detail!.total}`
      : fallbackSummary || lastStep?.title || '正在处理...';

    const percent = hasDetail
      ? Math.min(100, Math.round((detail!.current / detail!.total) * 100))
      : isRunActive && runState && runState.maxPages > 0
        ? Math.min(100, Math.max(12, Math.round((runState.currentPage / runState.maxPages) * 100)))
        : 0;

    const liveTierBadge = isRunActive ? getActiveTierBadge(runState?.activeTier) : null;

    return (
      <div
        className="mt-2 rounded-[6px] bg-[#f7f9fc] px-2.5 py-2 space-y-1.5"
        style={{ border: '1px solid var(--semi-color-border, rgba(28, 31, 35, 0.08))' }}
      >
        <div className="flex items-center justify-between gap-2 text-[12px]">
          <div className="min-w-0 flex items-center gap-1.5 text-[#1c1f23]">
            <Spin size="small" />
            <span className="truncate font-medium">{headline}</span>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            {liveTierBadge && (
              <Tag size="small" color={liveTierBadge.color} type="light">
                {liveTierBadge.label}
              </Tag>
            )}
            {runState && runState.status === 'running' && (
              <span className="font-mono-code text-[11.5px] text-[rgba(28,31,35,0.55)]">
                {hasDetail
                  ? `${percent}%`
                  : runState.rows.length > 0
                    ? `已采 ${runState.rows.length} 条`
                    : `第 ${runState.currentPage}/${runState.maxPages} 页`}
              </span>
            )}
          </div>
        </div>
        {hasDetail && (
          <Progress
            percent={percent}
            size="small"
            stroke="var(--semi-color-primary, #0064fa)"
          />
        )}
        {!hasDetail && lastStep?.detail && runState?.status === 'running' && (
          <div className="text-[11.5px] text-[rgba(28,31,35,0.55)] truncate">
            {lastStep.detail}
          </div>
        )}
      </div>
    );
  };

  const handleResizePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!onChangeWidth || collapsed) return;
    e.preventDefault();
    dragCleanupRef.current?.();

    const targetEl = e.currentTarget;
    const activePointerId = e.pointerId;
    try {
      targetEl.setPointerCapture(activePointerId);
    } catch {
      // ignore synthetic events without active pointer
    }
    dragStartRef.current = {
      startX: e.clientX,
      startWidth: width,
      pointerId: activePointerId,
    };
    setIsDraggingWidth(true);

    const onWinPointerMove = (ev: PointerEvent) => {
      const drag = dragStartRef.current;
      if (!drag || ev.pointerId !== drag.pointerId) return;
      const deltaX = drag.startX - ev.clientX;
      const maxAllowed = Math.min(680, Math.max(360, Math.floor(window.innerWidth * 0.52)));
      const nextWidth = Math.max(
        300,
        Math.min(maxAllowed, Math.round(drag.startWidth + deltaX))
      );
      onChangeWidth(nextWidth);
    };

    const cleanupDrag = () => {
      dragStartRef.current = null;
      dragCleanupRef.current = null;
      setIsDraggingWidth(false);
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      window.removeEventListener('pointermove', onWinPointerMove);
      window.removeEventListener('pointerup', onWinPointerUp);
      window.removeEventListener('pointercancel', onWinPointerUp);
      try {
        if (targetEl.hasPointerCapture(activePointerId)) {
          targetEl.releasePointerCapture(activePointerId);
        }
      } catch {
        // ignore
      }
    };

    const onWinPointerUp = (ev: PointerEvent) => {
      const drag = dragStartRef.current;
      if (drag && ev.pointerId !== drag.pointerId) return;
      cleanupDrag();
    };

    dragCleanupRef.current = cleanupDrag;
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
    window.addEventListener('pointermove', onWinPointerMove);
    window.addEventListener('pointerup', onWinPointerUp);
    window.addEventListener('pointercancel', onWinPointerUp);
  };

  if (collapsed) {
    return (
      <aside
        className="relative w-[40px] shrink-0 bg-[#fafafa] flex flex-col items-center py-2.5 gap-3 select-none app-no-drag"
        style={{ borderLeft: '1px solid var(--semi-color-border, rgba(28, 31, 35, 0.08))' }}
      >
        {aiVeilStage !== 'idle' && (
          <div
            aria-hidden="true"
            className={`ai-veil-bridge-y ai-veil-bridge-y--left ai-veil-bridge-y--${aiVeilStage}`}
          />
        )}
        <Tooltip content="展开 AI 采集助手" position="topRight">
          <Button
            size="small"
            theme="borderless"
            type="tertiary"
            icon={<IconChevronLeft size="small" />}
            onClick={onToggleCollapse}
            aria-label="展开 AI 采集助手"
          />
        </Tooltip>

        <button
          type="button"
          onClick={onToggleCollapse}
          className="flex flex-col items-center gap-2 py-2 px-1 rounded-[6px] hover:bg-[rgba(46,50,56,0.06)] transition-colors cursor-pointer"
          title={`展开 AI 采集助手（${statusIndicator.label}）`}
        >
          <span
            className={`h-2 w-2 rounded-full ${statusIndicator.pulse ? 'animate-pulse' : ''}`}
            style={{ backgroundColor: statusIndicator.dot }}
          />
          <span
            className="text-[11.5px] font-medium text-[rgba(28,31,35,0.68)] tracking-wider"
            style={{ writingMode: 'vertical-rl' }}
          >
            AI 采集助手
          </span>
        </button>
      </aside>
    );
  }

  return (
    <aside
      ref={asideRef}
      className="relative shrink-0 bg-white flex flex-col min-h-0"
      style={{
        width: `${width}px`,
        maxWidth: '55vw',
        borderLeft: '1px solid var(--semi-color-border, rgba(28, 31, 35, 0.08))',
      }}
    >
      {/* Synchronized 2px Scheme D Silk Bridge along left seam (always visible alongside native WebView) */}
      {aiVeilStage !== 'idle' && !isDraggingWidth && (
        <div
          aria-hidden="true"
          className={`ai-veil-bridge-y ai-veil-bridge-y--left ai-veil-bridge-y--${aiVeilStage}`}
        />
      )}
      {/* Smooth Left-Edge Resizer Handle (kept inside aside so mouseDown never hits native WebContentsView; double-click resets to 380px) */}
      {onChangeWidth && (
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label="拖动调节 AI 助手宽度（双击重置）"
          title="左右拖动调节宽度，双击恢复默认"
          onPointerDown={handleResizePointerDown}
          onDoubleClick={() => onChangeWidth(380)}
          className="group absolute top-0 bottom-0 left-0 w-[6px] z-20 cursor-col-resize app-no-drag flex items-center justify-start"
        >
          <div
            className={`h-full w-[2px] transition-colors ${
              isDraggingWidth
                ? 'bg-[#0064fa]'
                : 'bg-transparent group-hover:bg-[rgba(0,100,250,0.45)]'
            }`}
          />
          <div
            className={`pointer-events-none absolute left-[1px] top-1/2 -translate-y-1/2 h-8 w-[3px] rounded-full transition-opacity ${
              isDraggingWidth
                ? 'bg-[#0064fa] opacity-100'
                : 'bg-[rgba(28,31,35,0.22)] opacity-0 group-hover:opacity-100'
            }`}
          />
        </div>
      )}

      {/* 42px Chat Header */}
      <div
        className="h-[42px] shrink-0 px-3.5 flex items-center justify-between gap-2"
        style={{ borderBottom: '1px solid var(--semi-color-border, rgba(28, 31, 35, 0.08))' }}
      >
        <div className="flex items-center gap-2 min-w-0">
          <span className="text-[13.5px] font-semibold text-[#1c1f23] whitespace-nowrap">
            AI 采集助手
          </span>
          <span className="inline-flex items-center gap-1 text-[11.5px] text-[rgba(28,31,35,0.55)] whitespace-nowrap">
            <span
              className={`h-1.5 w-1.5 rounded-full ${statusIndicator.pulse ? 'animate-pulse' : ''}`}
              style={{ backgroundColor: statusIndicator.dot }}
            />
            <span>{statusIndicator.label}</span>
          </span>
        </div>

        <div className="flex items-center gap-0.5 shrink-0">
          {onSwitchSession && (
            <Tooltip
              content={
                showSessionsDrawer
                  ? '返回当前对话'
                  : `切换历史会话（共 ${persistedHistorySessions.length} 个）`
              }
              position="bottomRight"
            >
              <Button
                size="small"
                theme={showSessionsDrawer ? 'light' : 'borderless'}
                type={showSessionsDrawer ? 'primary' : 'tertiary'}
                icon={<IconHistory size="small" />}
                onClick={() => {
                  setShowSessionsDrawer((v) => !v);
                  setEditingSessionId(null);
                }}
                aria-label="历史会话"
              >
                {showActionLabels
                  ? persistedHistorySessions.length > 0
                    ? `会话 (${persistedHistorySessions.length})`
                    : '会话'
                  : persistedHistorySessions.length > 0
                    ? `${persistedHistorySessions.length}`
                    : undefined}
              </Button>
            </Tooltip>
          )}
          <Tooltip content="新建对话（旧会话自动保留在「会话」中）" position="bottomRight">
            <Button
              size="small"
              theme="borderless"
              type="tertiary"
              icon={<IconPlus size="small" />}
              disabled={isSending || (messages.length === 0 && pendingImages.length === 0)}
              onClick={() => void handleStartNewSession()}
              aria-label="新对话"
            >
              {showActionLabels ? '新对话' : undefined}
            </Button>
          </Tooltip>
          {onToggleCollapse && (
            <Tooltip content="收起 AI 助手" position="bottomRight">
              <Button
                size="small"
                theme="borderless"
                type="tertiary"
                icon={<IconChevronRight size="small" />}
                onClick={onToggleCollapse}
                aria-label="收起 AI 助手"
              />
            </Tooltip>
          )}
        </div>
      </div>

      {/* Zero-Occlusion In-Panel Session History Drawer */}
      {showSessionsDrawer && onSwitchSession && (
        <div
          className="absolute inset-x-0 top-[42px] bottom-0 z-30 bg-white flex flex-col min-h-0 animate-subtle-in"
          role="region"
          aria-label="历史会话列表"
        >
          <div
            className="px-3 py-2.5 flex items-center gap-2 shrink-0 bg-[#fafafa]"
            style={{ borderBottom: '1px solid var(--semi-color-border, rgba(28, 31, 35, 0.08))' }}
          >
            <Input
              size="small"
              prefix={<IconSearch size="small" style={{ color: 'rgba(28, 31, 35, 0.42)' }} />}
              placeholder="搜索历史会话..."
              value={sessionSearch}
              onChange={(val) => setSessionSearch(val)}
              showClear
              className="flex-1"
            />
            <Button
              size="small"
              theme="light"
              type="primary"
              icon={<IconPlus size="small" />}
              onClick={() => void handleStartNewSession()}
              className="shrink-0"
            >
              新对话
            </Button>
          </div>

          <div className="flex-1 min-h-0 overflow-y-auto p-2 space-y-1">
            {filteredSessions.length === 0 ? (
              <div className="py-12 px-4 text-center text-[12.5px] text-[rgba(28,31,35,0.48)]">
                {sessionSearch.trim() ? '未找到匹配的历史会话' : '暂无历史会话，发起对话后将自动保存'}
              </div>
            ) : (
              filteredSessions.map((session) => {
                const isActive = session.id === activeSessionId;
                const isEditing = editingSessionId === session.id;
                return (
                  <div
                    key={session.id}
                    role="button"
                    tabIndex={0}
                    data-session-id={session.id}
                    onClick={() => {
                      if (!isEditing) void handleSelectSession(session.id);
                    }}
                    onKeyDown={(e) => {
                      if (!isEditing && (e.key === 'Enter' || e.key === ' ')) {
                        e.preventDefault();
                        void handleSelectSession(session.id);
                      }
                    }}
                    className={`group rounded-[8px] px-2.5 py-2 transition-colors cursor-pointer ${
                      isActive
                        ? 'bg-[#eff5ff]'
                        : 'bg-white hover:bg-[#f6f7f9]'
                    }`}
                    style={{
                      border: isActive
                        ? '1px solid rgba(0, 100, 250, 0.28)'
                        : '1px solid transparent',
                    }}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="min-w-0 flex-1 flex items-center gap-1.5">
                        {session.isRunning && (
                          <span className="h-1.5 w-1.5 rounded-full bg-[#0064fa] animate-pulse shrink-0" />
                        )}
                        {isEditing ? (
                          <div
                            className="flex items-center gap-1 flex-1 min-w-0"
                            onClick={(e) => e.stopPropagation()}
                          >
                            <input
                              type="text"
                              value={editingTitle}
                              autoFocus
                              onChange={(e) => setEditingTitle(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter' && !isImeComposingKeyEvent(e)) {
                                  e.preventDefault();
                                  void handleCommitRename(session.id);
                                } else if (e.key === 'Escape') {
                                  e.preventDefault();
                                  setEditingSessionId(null);
                                }
                              }}
                              onBlur={() => void handleCommitRename(session.id)}
                              className="w-full rounded-[4px] bg-white px-1.5 py-0.5 text-[12.5px] font-medium text-[#1c1f23] outline-none"
                              style={{ border: '1px solid #0064fa' }}
                            />
                            <button
                              type="button"
                              onMouseDown={(e) => {
                                e.preventDefault();
                                void handleCommitRename(session.id);
                              }}
                              className="p-0.5 text-[#0064fa] hover:bg-[#e6f0ff] rounded cursor-pointer"
                              aria-label="保存会话标题"
                            >
                              <IconTick size="small" />
                            </button>
                          </div>
                        ) : (
                          <span
                            className={`text-[12.5px] leading-[1.4] truncate ${
                              isActive
                                ? 'font-semibold text-[#0052cc]'
                                : 'font-medium text-[#1c1f23]'
                            }`}
                            title={session.title}
                          >
                            {session.title}
                          </span>
                        )}
                      </div>
                      {!isEditing && (
                        <span className="shrink-0 text-[11px] text-[rgba(28,31,35,0.44)] tabular-nums">
                          {formatRelativeSessionTime(session.updatedAt)}
                        </span>
                      )}
                    </div>

                    <div className="mt-0.5 text-[11.5px] leading-[1.45] text-[rgba(28,31,35,0.54)] truncate">
                      {session.lastPreview || '空白对话'}
                    </div>

                    <div className="mt-1.5 flex items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <span className="text-[11px] text-[rgba(28,31,35,0.46)]">
                          {session.messageCount} 条消息
                        </span>
                        {session.linkedRunIds.length > 0 && (
                          <Tag size="small" color="blue" type="light">
                            含采集结果
                          </Tag>
                        )}
                        {isActive && (
                          <Tag size="small" color="cyan" type="light">
                            当前
                          </Tag>
                        )}
                      </div>

                      {!isEditing && (
                        <div
                          className={`flex items-center gap-0.5 transition-opacity shrink-0 ${
                            isActive
                              ? 'opacity-100'
                              : 'opacity-60 group-hover:opacity-100 focus-within:opacity-100'
                          }`}
                          onClick={(e) => e.stopPropagation()}
                        >
                          {onRenameSession && (
                            <Tooltip content="重命名" position="top">
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setEditingSessionId(session.id);
                                  setEditingTitle(session.title);
                                }}
                                className="p-1 rounded text-[rgba(28,31,35,0.52)] hover:text-[#1c1f23] hover:bg-[rgba(46,50,56,0.08)] transition-colors cursor-pointer bg-transparent border-0"
                                aria-label="重命名会话"
                              >
                                <IconEdit2Stroked size="extra-small" />
                              </button>
                            </Tooltip>
                          )}
                          {onDeleteSession && (
                            <Tooltip content="删除会话" position="top">
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setDeletingSession(session);
                                }}
                                className="p-1 rounded text-[rgba(28,31,35,0.52)] hover:text-[#f93920] hover:bg-[rgba(249,57,32,0.08)] transition-colors cursor-pointer bg-transparent border-0"
                                aria-label="删除会话"
                              >
                                <IconDeleteStroked size="extra-small" />
                              </button>
                            </Tooltip>
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                );
              })
            )}
          </div>

          <div
            className="px-3 py-2 bg-[#fafafa] shrink-0 flex items-center justify-between text-[11.5px] text-[rgba(28,31,35,0.5)]"
            style={{ borderTop: '1px solid var(--semi-color-border, rgba(28, 31, 35, 0.08))' }}
          >
            <span>共 {persistedHistorySessions.length} 个已保存会话 · 仅存本机</span>
            <Button
              size="small"
              theme="borderless"
              type="tertiary"
              onClick={() => setShowSessionsDrawer(false)}
            >
              返回对话
            </Button>
          </div>
        </div>
      )}

      {/* Scrollable Message Stream */}
      <div className="flex-1 min-h-0 overflow-y-auto px-3.5 py-3.5 space-y-4">
        {messages.length === 0 ? (
          <div className="pt-4 space-y-5">
            <div className="space-y-1">
              <div className="text-[14.5px] font-semibold text-[#1c1f23]">
                想采集什么？直接告诉我
              </div>
              <div className="text-[12.5px] text-[rgba(28,31,35,0.56)] leading-[1.6]">
                支持自由对话、截图排错、分析/清洗已采结果、管理插件与定时任务，以及自主浏览采集任意中英文网页。
              </div>
            </div>

            <div className="space-y-2">
              <div className="text-[11.5px] text-[rgba(28,31,35,0.45)]">
                点击试试看
              </div>
              {EXAMPLE_PROMPTS.map((prompt) => (
                <button
                  key={prompt}
                  type="button"
                  disabled={isBusy}
                  onClick={() => void handleQuickPrompt(prompt)}
                  className="w-full text-left rounded-[7px] px-3 py-2.5 text-[12.5px] leading-[1.5] text-[#1c1f23] bg-[#f9fafb] hover:bg-[#ebf3ff] hover:text-[#0064fa] transition-colors cursor-pointer disabled:opacity-50"
                  style={{ border: '1px solid var(--semi-color-border, rgba(28, 31, 35, 0.08))' }}
                >
                  {prompt}
                </button>
              ))}
            </div>

            {onSwitchSession && otherRecentSessions.length > 0 && (
              <div className="space-y-1.5 pt-1">
                <div className="flex items-center justify-between">
                  <span className="text-[11.5px] text-[rgba(28,31,35,0.45)]">
                    最近会话（自动保留）
                  </span>
                  <button
                    type="button"
                    onClick={() => setShowSessionsDrawer(true)}
                    className="text-[11.5px] text-[#0064fa] hover:underline cursor-pointer"
                  >
                    查看全部 ({persistedHistorySessions.length})
                  </button>
                </div>
                {otherRecentSessions.map((session) => (
                  <button
                    key={session.id}
                    type="button"
                    onClick={() => void handleSelectSession(session.id)}
                    className="w-full text-left rounded-[7px] px-3 py-2 bg-white hover:bg-[#f5f8ff] transition-colors cursor-pointer"
                    style={{ border: '1px solid var(--semi-color-border, rgba(28, 31, 35, 0.08))' }}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[12.5px] font-medium text-[#1c1f23] truncate">
                        {session.title}
                      </span>
                      <span className="text-[11px] text-[rgba(28,31,35,0.42)] shrink-0">
                        {formatRelativeSessionTime(session.updatedAt)}
                      </span>
                    </div>
                    {session.lastPreview && (
                      <div className="mt-0.5 text-[11.5px] text-[rgba(28,31,35,0.52)] truncate">
                        {session.lastPreview}
                      </div>
                    )}
                  </button>
                ))}
              </div>
            )}
          </div>
        ) : (
          messages.map((msg) => {
            if (msg.role === 'user') {
              return (
                <div key={msg.id} className="flex justify-end animate-subtle-in">
                  <div className="max-w-[90%] rounded-[10px] rounded-tr-[3px] bg-[#edf3fc] px-3 py-2 text-[13px] leading-[1.55] text-[#1c1f23]">
                    {msg.images && msg.images.length > 0 && (
                      <div className="mb-2 flex flex-wrap gap-1.5">
                        {msg.images.map((img) => (
                          <button
                            key={img.id}
                            type="button"
                            onClick={() => onPreviewImage(img)}
                            className="group relative overflow-hidden rounded-[5px] bg-white cursor-zoom-in"
                            style={{ border: '1px solid rgba(28, 31, 35, 0.12)' }}
                            title={`${img.label}（点击查看大图）`}
                          >
                            <img
                              src={img.dataUrl}
                              alt={img.label}
                              className="h-16 w-auto max-w-[148px] object-cover block"
                            />
                            {img.regionContext && (
                              <span className="absolute bottom-0.5 right-0.5 rounded bg-[rgba(0,100,250,0.88)] px-1 py-0.2 text-[10px] text-white leading-tight">
                                DOM
                              </span>
                            )}
                          </button>
                        ))}
                      </div>
                    )}
                    <div className="whitespace-pre-wrap break-words selectable">
                      {msg.text}
                    </div>
                  </div>
                </div>
              );
            }

            // Assistant flat minimalist layout
            const isMsgActive =
              msg.status === 'thinking' || msg.status === 'running';
            const showLiveProgress = isMsgActive;
            const traceSteps = msg.traceSteps ?? [];
            const hasTraceSteps = traceSteps.length > 0;
            const isTraceActive =
              isMsgActive ||
              msg.status === 'paused_human' ||
              traceSteps.some((s) => s.status === 'running');
            const hasDetailProgressBar = Boolean(
              showLiveProgress &&
                runState?.status === 'running' &&
                runState.detailProgress &&
                runState.detailProgress.total > 0
            );

            const card = msg.resultCard;
            const displayText = stripThinkingBlocks(msg.text);

            return (
              <div key={msg.id} className="animate-subtle-in space-y-1.5">
                {/* Lightweight Antigravity/Codex-style Agent Execution Trace */}
                {hasTraceSteps && (
                  <AgentTraceBlock
                    steps={traceSteps}
                    isActive={isTraceActive}
                    hasError={
                      msg.status === 'error' ||
                      traceSteps.some((s) => s.status === 'error')
                    }
                    activeTier={
                      msg.id === lastAssistantId && runState?.status === 'running'
                        ? runState.activeTier
                        : undefined
                    }
                    expandedOverride={traceExpandedMap[msg.id]}
                    onToggle={(next) =>
                      setTraceExpandedMap((prev) => ({ ...prev, [msg.id]: next }))
                    }
                  />
                )}

                {displayText && (
                  <div className="group/msg relative">
                    <ChatMarkdown text={displayText} isError={msg.status === 'error'} />
                    {!isMsgActive && onCopyText && (
                      <div className="mt-1 flex justify-end opacity-0 group-hover/msg:opacity-100 transition-opacity">
                        <button
                          type="button"
                          onClick={() => onCopyText(displayText, '回复内容')}
                          className="inline-flex items-center gap-1 rounded-[4px] px-1.5 py-0.5 text-[11px] text-[rgba(28,31,35,0.48)] hover:bg-[rgba(46,50,56,0.06)] hover:text-[#1c1f23] transition-colors cursor-pointer"
                          title="复制回复 Markdown"
                        >
                          <IconCopy size="extra-small" />
                          <span>复制</span>
                        </button>
                      </div>
                    )}
                  </div>
                )}

                {/* Live Progress (shown when no traceSteps yet, or when detail X / Y bar is active) */}
                {((showLiveProgress && !hasTraceSteps) || hasDetailProgressBar) &&
                  renderLiveProgressBlock(msg.actionSummary)}

                {/* Compact Inline Result Card */}
                {card && (() => {
                  const cardTierBadge =
                    runState?.runId === card.runId
                      ? getActiveTierBadge(runState.activeTier)
                      : null;

                  return (
                    <div
                      className="mt-2 rounded-[8px] bg-[#f9fafb] p-2.5 space-y-2"
                      style={{
                        border: '1px solid var(--semi-color-border, rgba(28, 31, 35, 0.09))',
                      }}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div
                          className="text-[12.5px] font-medium text-[#1c1f23] leading-snug line-clamp-1"
                          title={card.title}
                        >
                          {card.title}
                        </div>
                        <div className="flex items-center gap-1 shrink-0">
                          {cardTierBadge && (
                            <Tag size="small" type="light" color={cardTierBadge.color}>
                              {cardTierBadge.label}
                            </Tag>
                          )}
                          <Tag
                            size="small"
                            type="light"
                            color={card.zeroToken ? 'green' : 'blue'}
                          >
                            {card.zeroToken ? '0 Token' : 'AI'}
                          </Tag>
                        </div>
                      </div>

                      <div className="text-[12px] text-[rgba(28,31,35,0.62)]">
                        {card.pageType === 'article' && card.rowCount <= 1
                          ? '已采 1 篇正文'
                          : `已采 ${card.rowCount} 条${card.detailCount > 0 ? ` · 含 ${card.detailCount} 篇正文` : ''}`}
                        {card.zeroToken
                          ? ' · 0 Token'
                          : msg.tokenDelta && msg.tokenDelta > 0
                            ? ` · AI · ${msg.tokenDelta.toLocaleString()} Tokens`
                            : ' · AI'}
                      </div>

                      <div className="flex items-center gap-2 pt-0.5">
                        <Button
                          size="small"
                          theme="solid"
                          type="primary"
                          onClick={() => onViewResult(card.runId)}
                        >
                          查看结果
                        </Button>
                        {card.hasDraftPlugin && (
                          <Button
                            size="small"
                            theme="light"
                            type="primary"
                            icon={<IconBox size="small" />}
                            onClick={() => onPackageResultPlugin(card.runId)}
                          >
                            沉淀为插件
                          </Button>
                        )}
                      </div>
                    </div>
                  );
                })()}

                {/* Subtle status meta footer for completed non-card messages */}
                {!showLiveProgress && !card && (msg.actionSummary || msg.timestamp) && (
                  <div className="flex items-center gap-2 text-[11px] text-[rgba(28,31,35,0.42)]">
                    {msg.actionSummary && <span>{msg.actionSummary}</span>}
                    {msg.timestamp && (
                      <span className="font-mono-code">
                        {formatTimeOnly(msg.timestamp)}
                      </span>
                    )}
                  </div>
                )}
              </div>
            );
          })
        )}

        {/* Standalone Live Progress when a direct 0-Token plugin run starts outside chat */}
        {isHarvestRunning && !hasActiveAssistantMsg && (
          <div className="animate-subtle-in">
            {renderLiveProgressBlock(
              runState?.pluginName ? `正在运行「${runState.pluginName}」` : undefined
            )}
          </div>
        )}

        {/* Plugin 0-Result Self-Heal Shortcut */}
        {canHealPlugin && runState?.pluginId && (
          <div
            className="animate-subtle-in rounded-[7px] bg-[#fff5f4] p-2.5 space-y-2"
            style={{ border: '1px solid rgba(249, 57, 32, 0.22)' }}
          >
            <div className="text-[12px] text-[#c41d15] leading-[1.5]">
              {healablePlugin?.name || runState.pluginName
                ? `插件「${healablePlugin?.name || runState.pluginName}」未采到有效数据，页面结构可能已变更。`
                : '插件未采到有效数据，页面结构可能已变更。'}
            </div>
            <Button
              size="small"
              theme="light"
              type="primary"
              icon={<IconWrench size="small" />}
              loading={isHealing}
              onClick={() => {
                const targetUrl = healablePlugin
                  ? resolvePluginHealUrl(healablePlugin, runState.url)
                  : runState.url;
                onHealPlugin(runState.pluginId!, targetUrl);
              }}
            >
              AI 修复插件并重试
            </Button>
          </div>
        )}

        <div ref={feedEndRef} />
      </div>

      {/* Human Takeover Collaboration Bar (fixed above input when paused_human) */}
      {isPausedHuman && (
        <div
          className="shrink-0 mx-3 mb-2 rounded-[8px] bg-[#fff7e6] px-3 py-2.5 space-y-2 animate-subtle-in"
          style={{ border: '1px solid rgba(252, 136, 0, 0.35)' }}
        >
          <div className="flex items-start gap-2">
            <IconAlertTriangle
              size="small"
              style={{ color: '#fc8800', marginTop: 2, flexShrink: 0 }}
            />
            <div className="min-w-0 flex-1 text-[12.5px] leading-[1.5] text-[#8a4b00]">
              {runState?.humanReason ||
                '请在左侧浏览器完成登录或验证，完成后点击继续。'}
            </div>
          </div>
          <div className="flex items-center gap-2">
            <Button
              size="small"
              theme="solid"
              type="primary"
              block
              onClick={onResumeHuman}
            >
              我已完成，继续
            </Button>
            <Button
              size="small"
              theme="borderless"
              type="tertiary"
              onClick={onStopHarvest}
            >
              取消
            </Button>
          </div>
        </div>
      )}

      {/* Bottom Lightweight Multimodal Input Area */}
      <div
        className="shrink-0 bg-white px-3 pt-2.5 pb-3"
        style={{ borderTop: '1px solid var(--semi-color-border, rgba(28, 31, 35, 0.08))' }}
      >
        {/* Pending Image Attachments Strip */}
        {pendingImages.length > 0 && (
          <div className="mb-2 flex flex-wrap gap-2">
            {pendingImages.map((img) => (
              <div
                key={img.id}
                className="relative group flex items-center gap-1.5 rounded-[6px] bg-[#f7f8fa] p-1 pr-6 max-w-[168px]"
                style={{ border: '1px solid var(--semi-color-border, rgba(28, 31, 35, 0.1))' }}
              >
                <img
                  src={img.dataUrl}
                  alt={img.label}
                  onClick={() => onPreviewImage(img)}
                  className="h-10 w-10 rounded-[4px] object-cover shrink-0 cursor-zoom-in bg-white"
                />
                <div className="min-w-0 flex flex-col gap-0.5">
                  <span
                    className="text-[11px] text-[#1c1f23] truncate"
                    title={img.label}
                  >
                    {img.label}
                  </span>
                  {img.regionContext ? (
                    <span className="inline-flex items-center self-start rounded bg-[#ebf3ff] px-1 py-0.2 text-[10px] font-medium text-[#0064fa]">
                      已绑定 DOM
                    </span>
                  ) : (
                    <span className="text-[10px] text-[rgba(28,31,35,0.45)]">
                      {img.source === 'viewport'
                        ? '整页截屏'
                        : img.source === 'paste'
                          ? '剪贴板'
                          : '本地图片'}
                    </span>
                  )}
                </div>
                <button
                  type="button"
                  onClick={() => onRemovePendingImage(img.id)}
                  className="absolute top-1 right-1 rounded p-0.5 text-[rgba(28,31,35,0.45)] hover:bg-[rgba(28,31,35,0.08)] hover:text-[#1c1f23] cursor-pointer"
                  aria-label="移除图片"
                >
                  <IconClose size="extra-small" />
                </button>
              </div>
            ))}
          </div>
        )}

        {/* Multi-line Input Box (supports Cmd/Ctrl+V image paste & Enter send with IME guard) */}
        <textarea
          ref={textareaRef}
          rows={2}
          value={inputText}
          onChange={(e) => setInputText(e.target.value)}
          onPaste={(e) => void handlePaste(e)}
          onCompositionStart={() => {
            isComposingRef.current = true;
          }}
          onCompositionEnd={() => {
            isComposingRef.current = false;
            compositionEndAtRef.current = Date.now();
          }}
          onKeyDown={handleKeyDown}
          placeholder={`问问题、分析结果、管理插件，或输入采集需求（${
            typeof window !== 'undefined' &&
            (window.__CUC_ENGINE_BOOTSTRAP__?.platform
              ? window.__CUC_ENGINE_BOOTSTRAP__.platform === 'macos'
              : /Mac/i.test(navigator.platform || ''))
              ? 'Cmd'
              : 'Ctrl'
          }+V 粘贴截图，Enter 发送）`}
          className="w-full resize-none rounded-[7px] border border-[rgba(28,31,35,0.12)] bg-[#f9fafb] px-2.5 py-2 text-[13px] leading-[1.5] text-[#1c1f23] placeholder:text-[rgba(28,31,35,0.42)] focus:border-[#0064fa] focus:bg-white focus:outline-none transition-colors"
        />

        {/* Hidden File Picker */}
        <input
          ref={fileInputRef}
          type="file"
          accept="image/*"
          multiple
          className="hidden"
          onChange={(e) => void handleFileChange(e)}
        />

        {/* Bottom Action Row (Only show active relevant visual tools — compacts cleanly on narrow pane widths so Send is never clipped) */}
        <div className="mt-2 flex items-center justify-between gap-1.5 min-w-0">
          <div className="flex items-center gap-0.5 min-w-0 shrink">
            {hasRealPage && (
              <Tooltip content="框选当前网页区域并绑定 DOM 结构" position="topLeft">
                <Button
                  size="small"
                  theme={regionCaptureActive ? 'light' : 'borderless'}
                  type={regionCaptureActive ? 'primary' : 'tertiary'}
                  icon={<IconCrop size="small" />}
                  aria-label="框选区域"
                  onClick={
                    regionCaptureActive ? onCancelRegionCapture : onStartRegionCapture
                  }
                >
                  {showComposerLabels ? '框选' : undefined}
                </Button>
              </Tooltip>
            )}
            {hasRealPage && onCaptureViewport && (
              <Tooltip content="截取当前网页整屏画面发给 AI" position="top">
                <Button
                  size="small"
                  theme="borderless"
                  type="tertiary"
                  icon={<IconCamera size="small" />}
                  loading={isCapturingViewport}
                  aria-label="截取当前画面"
                  onClick={onCaptureViewport}
                >
                  {showComposerLabels ? '截屏' : undefined}
                </Button>
              </Tooltip>
            )}
            <Tooltip
              content={`上传本地参考图（或直接 ${
                typeof window !== 'undefined' &&
                (window.__CUC_ENGINE_BOOTSTRAP__?.platform
                  ? window.__CUC_ENGINE_BOOTSTRAP__.platform === 'macos'
                  : /Mac/i.test(navigator.platform || ''))
                  ? 'Cmd'
                  : 'Ctrl'
              }+V 粘贴）`}
              position="top"
            >
              <Button
                size="small"
                theme="borderless"
                type="tertiary"
                icon={<IconImage size="small" />}
                aria-label="上传图片"
                onClick={() => fileInputRef.current?.click()}
              >
                {showComposerLabels ? '图片' : undefined}
              </Button>
            </Tooltip>
          </div>

          {isBusy ? (
            <Button
              size="small"
              theme="light"
              type="danger"
              icon={<IconStop size="small" />}
              style={{ flexShrink: 0 }}
              onClick={onStopHarvest}
            >
              停止
            </Button>
          ) : (
            <Button
              size="small"
              theme="solid"
              type="primary"
              icon={<IconSend size="small" />}
              style={{ flexShrink: 0 }}
              disabled={!inputText.trim() && pendingImages.length === 0}
              onClick={() => void handleSubmit()}
            >
              发送
            </Button>
          )}
        </div>
      </div>

      {/* Controlled Delete Chat Session Modal (top-level to avoid row click bubbling & wired into native browser anti-occlusion) */}
      <Modal
        visible={Boolean(deletingSession)}
        motion={false}
        title="删除该历史会话？"
        width={420}
        centered
        maskClosable={!isDeletingSession}
        closable={!isDeletingSession}
        onCancel={() => {
          if (!isDeletingSession) setDeletingSession(null);
        }}
        footer={
          <div className="flex items-center justify-end gap-2">
            <Button
              theme="light"
              type="tertiary"
              disabled={isDeletingSession}
              onClick={() => setDeletingSession(null)}
            >
              取消
            </Button>
            <Button
              theme="solid"
              type="danger"
              loading={isDeletingSession}
              onClick={() => void handleConfirmDeleteSession()}
            >
              删除
            </Button>
          </div>
        }
      >
        <div className="space-y-1.5 text-[13px] leading-[1.6]">
          {deletingSession?.title && (
            <div className="font-medium text-[#1c1f23] break-words">
              {deletingSession.title}
            </div>
          )}
          <div className="text-[rgba(28,31,35,0.62)]">
            仅删除对话记录，已采集的结果数据不受影响。
          </div>
        </div>
      </Modal>
    </aside>
  );
};

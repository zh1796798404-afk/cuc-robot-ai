import React, { useEffect, useMemo, useState } from 'react';
import {
  Banner,
  Button,
  Dropdown,
  Empty,
  Input,
  InputNumber,
  Modal,
  Select,
  Tag,
  Tooltip,
} from '@douyinfe/semi-ui-19';
import {
  IconArticle,
  IconBox,
  IconChevronDown,
  IconDelete,
  IconDownload,
  IconSearch,
  IconSidebar,
} from '@douyinfe/semi-icons';
import type {
  ColumnDef,
  EnrichDetailRequest,
  ExportDataRequest,
  RefineProgressEvent,
  WebHarvesterPlugin,
} from '@shared/types';
import { ResultDataPane } from './ResultDataPane';
import {
  formatDateTime,
  getActiveTierBadge,
  type DetailReaderItem,
  type ResultSnapshot,
} from './types';

interface ResultStagePaneProps {
  items: ResultSnapshot[];
  selectedRunId: string | null;
  runningRunId: string | null;
  isLiveActive: boolean;
  enrichModalOpen: boolean;
  readingDetail: DetailReaderItem | null;
  onSelectResult: (runId: string) => void;
  onDeleteResult: (runId: string) => Promise<void>;
  onDeleteModalOpenChange?: (open: boolean) => void;
  onExportResult: (
    item: ResultSnapshot,
    format: ExportDataRequest['format']
  ) => Promise<void>;
  onChangeEnrichModalOpen: (open: boolean) => void;
  onChangeReadingDetail: (item: DetailReaderItem | null) => void;
  onEnrichDetail: (req: EnrichDetailRequest) => Promise<void>;
  onOpenPackageModal: (plugin: WebHarvesterPlugin) => void;
  onExportData: (req: ExportDataRequest) => Promise<void>;
  onRefineRows: (params: {
    runId?: string;
    instruction: string;
    columns: ColumnDef[];
    rows: Record<string, string>[];
  }) => Promise<{
    ok: boolean;
    columns?: ColumnDef[];
    rows?: Record<string, string>[];
    note?: string;
    error?: string;
  }>;
  onRestoreOriginal?: (runId: string) => Promise<void>;
  refineProgress?: RefineProgressEvent | null;
  onCopyText: (text: string, label?: string) => void;
}

function detectLinkColumn(
  columns: ColumnDef[],
  rows: Record<string, string>[],
  preferredKey?: string
): { bestKey: string; linkColumnKeys: Set<string> } {
  const linkColumnKeys = new Set<string>();
  for (const col of columns) {
    const hasHttp = rows.some((r) =>
      /^https?:\/\/\S+/i.test(String(r[col.key] ?? '').trim())
    );
    if (hasHttp) {
      linkColumnKeys.add(col.key);
    }
  }

  if (preferredKey && columns.some((c) => c.key === preferredKey)) {
    return { bestKey: preferredKey, linkColumnKeys };
  }

  const namedHit = columns.find(
    (c) => /^(url|link|href|detailurl)$/i.test(c.key) && linkColumnKeys.has(c.key)
  );
  if (namedHit) return { bestKey: namedHit.key, linkColumnKeys };

  const anyHttpCol = columns.find((c) => linkColumnKeys.has(c.key));
  if (anyHttpCol) return { bestKey: anyHttpCol.key, linkColumnKeys };

  const fallbackNamed = columns.find((c) =>
    /url|link|href|链接/i.test(`${c.key} ${c.label}`)
  );
  return {
    bestKey: fallbackNamed?.key ?? columns[0]?.key ?? '',
    linkColumnKeys,
  };
}

function extractDomain(rawUrl?: string): string {
  if (!rawUrl) return '';
  try {
    return new URL(rawUrl).hostname.replace(/^www\./i, '');
  } catch {
    return '';
  }
}

function getItemMetaFlags(item: ResultSnapshot): {
  hasContent: boolean;
  hasComments: boolean;
  isZeroToken: boolean;
  recordCount: number;
  recordUnit: '篇' | '条';
} {
  const isArticleOnly = Boolean(item.article && item.rows.length === 0);
  const recordCount = isArticleOnly ? 1 : item.rows.length;
  const recordUnit = isArticleOnly ? '篇' : '条';

  const contentCol = item.columns.find((c) => {
    const k = c.key.toLowerCase();
    if (/^(title|headline|name|subject)$/i.test(k) || /标题/.test(c.label)) {
      return false;
    }
    return (
      k === 'content' ||
      k === 'detailcontent' ||
      k === 'detail_content' ||
      c.label.includes('正文')
    );
  });
  const hasContent =
    Boolean(item.article?.markdown?.trim()) ||
    Boolean(
      contentCol &&
        item.rows.some((r) => String(r[contentCol.key] ?? '').trim().length > 0)
    );

  const commentsCol = item.columns.find((c) => {
    const k = c.key.toLowerCase();
    if (
      k === 'commentcount' ||
      k === 'comment_count' ||
      k === 'comments_count' ||
      /评论数|评论总数/.test(c.label)
    ) {
      return false;
    }
    return (
      k === 'comments' ||
      k === 'comment_list' ||
      k === 'commentlist' ||
      k === 'detailcomments' ||
      k === 'detail_comments' ||
      c.label.includes('评论内容') ||
      c.label.includes('评论')
    );
  });
  const hasComments = Boolean(
    commentsCol &&
      item.rows.some((r) => String(r[commentsCol.key] ?? '').trim().length > 0)
  );

  const isZeroToken =
    item.mode === 'plugin' || (item.tokenUsage?.totalTokens ?? 0) === 0;

  return { hasContent, hasComments, isZeroToken, recordCount, recordUnit };
}

export const ResultStagePane: React.FC<ResultStagePaneProps> = ({
  items,
  selectedRunId,
  runningRunId,
  isLiveActive,
  enrichModalOpen,
  readingDetail,
  onSelectResult,
  onDeleteResult,
  onDeleteModalOpenChange,
  onExportResult,
  onChangeEnrichModalOpen,
  onChangeReadingDetail,
  onEnrichDetail,
  onOpenPackageModal,
  onExportData,
  onRefineRows,
  onRestoreOriginal,
  refineProgress,
  onCopyText,
}) => {
  const [listCollapsed, setListCollapsed] = useState(false);
  const [listSearch, setListSearch] = useState('');
  const [exporting, setExporting] = useState(false);
  const [openExportRunId, setOpenExportRunId] = useState<string | null>(null);
  const [deletingItem, setDeletingItem] = useState<ResultSnapshot | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);
  const [enrichLinkKey, setEnrichLinkKey] = useState('');
  const [enrichMaxItems, setEnrichMaxItems] = useState(5);
  const [isEnrichSubmitting, setIsEnrichSubmitting] = useState(false);

  useEffect(() => {
    onDeleteModalOpenChange?.(Boolean(deletingItem));
    return () => {
      onDeleteModalOpenChange?.(false);
    };
  }, [deletingItem, onDeleteModalOpenChange]);

  // Optimistic local fallback only for unsaved/in-flight refinements; persisted snapshot always wins on sync!
  const [optimisticRefined, setOptimisticRefined] = useState<{
    runId: string;
    columns: ColumnDef[];
    rows: Record<string, string>[];
    note?: string;
  } | null>(null);

  const snapshot = useMemo<ResultSnapshot | null>(() => {
    if (items.length === 0) return null;
    if (selectedRunId) {
      const matched = items.find((it) => it.runId === selectedRunId);
      if (matched) return matched;
    }
    return items[0];
  }, [items, selectedRunId]);

  // Clear optimistic cache once persisted snapshot updates from history/workspace sync
  useEffect(() => {
    if (!optimisticRefined || !snapshot) return;
    if (snapshot.runId === optimisticRefined.runId && snapshot.refinedNote) {
      setOptimisticRefined(null);
    }
  }, [optimisticRefined, snapshot]);

  const filteredItems = useMemo(() => {
    const q = listSearch.trim().toLowerCase();
    if (!q) return items;
    return items.filter(
      (item) =>
        (item.title || '').toLowerCase().includes(q) ||
        (item.url || '').toLowerCase().includes(q) ||
        (item.prompt || '').toLowerCase().includes(q) ||
        (item.pluginName || '').toLowerCase().includes(q)
    );
  }, [items, listSearch]);

  const useOptimistic = Boolean(
    snapshot && optimisticRefined && optimisticRefined.runId === snapshot.runId
  );

  const activeColumns = useMemo(() => {
    if (!snapshot) return [];
    if (useOptimistic && optimisticRefined) {
      return optimisticRefined.columns;
    }
    return snapshot.columns;
  }, [snapshot, useOptimistic, optimisticRefined]);

  const activeRows = useMemo(() => {
    if (!snapshot) return [];
    if (useOptimistic && optimisticRefined) {
      return optimisticRefined.rows;
    }
    return snapshot.rows;
  }, [snapshot, useOptimistic, optimisticRefined]);

  const activeRefinedNote =
    (useOptimistic && optimisticRefined?.note) || snapshot?.refinedNote;

  const isRefined = Boolean(
    snapshot && (useOptimistic || snapshot.hasOriginalBackup || snapshot.refinedNote)
  );

  const linkDetection = useMemo(
    () =>
      detectLinkColumn(
        activeColumns,
        activeRows,
        snapshot?.draftPlugin?.detail?.linkFieldKey
      ),
    [activeColumns, activeRows, snapshot?.draftPlugin?.detail?.linkFieldKey]
  );

  const recordCount = snapshot
    ? snapshot.article && activeRows.length === 0
      ? 1
      : activeRows.length
    : 0;

  const isZeroToken = Boolean(
    snapshot && (snapshot.mode === 'plugin' || snapshot.tokenUsage.totalTokens === 0)
  );
  const activeTierBadge = getActiveTierBadge(snapshot?.activeTier);
  const needsDetailEnrich = useMemo(() => {
    if (!snapshot || activeRows.length === 0 || activeColumns.length === 0) return false;
    const { linkColumnKeys } = detectLinkColumn(activeColumns, activeRows);
    if (linkColumnKeys.size === 0) return false;
    const contentCol = activeColumns.find((c) => {
      const k = c.key.toLowerCase();
      if (/^(title|headline|name|subject)$/i.test(k) || /标题/.test(c.label)) return false;
      return k === 'content' || k === 'detailcontent' || k === 'detail_content' || c.label.includes('正文');
    });
    if (!contentCol) return true;
    // Show "补抓正文" only when at least one row with a link still lacks detail content
    return activeRows.some((r) => String(r[contentCol.key] ?? '').trim().length === 0);
  }, [snapshot, activeRows, activeColumns]);
  const canEnrichDetail = needsDetailEnrich;
  const isSnapshotRunning = Boolean(snapshot && snapshot.runId === runningRunId);

  const handleOpenEnrichModal = () => {
    setEnrichLinkKey(linkDetection.bestKey);
    setEnrichMaxItems(Math.min(5, Math.max(1, activeRows.length)));
    onChangeEnrichModalOpen(true);
  };

  const handleConfirmEnrich = async () => {
    if (!snapshot || !enrichLinkKey || isEnrichSubmitting) return;
    setIsEnrichSubmitting(true);
    try {
      const clampedMax = Math.min(Math.max(1, activeRows.length), Math.max(1, enrichMaxItems));
      onChangeEnrichModalOpen(false);
      await onEnrichDetail({
        linkFieldKey: enrichLinkKey,
        maxItems: clampedMax,
        rows: activeRows,
        columns: activeColumns,
        title: snapshot.title,
        url: snapshot.url,
        draftPlugin: snapshot.draftPlugin,
      });
    } finally {
      setIsEnrichSubmitting(false);
    }
  };

  const handleConfirmDelete = async () => {
    if (!deletingItem || isDeleting || deletingItem.runId === runningRunId) return;
    const targetRunId = deletingItem.runId;
    setIsDeleting(true);
    try {
      await onDeleteResult(targetRunId);
      if (optimisticRefined?.runId === targetRunId) {
        setOptimisticRefined(null);
      }
      setDeletingItem(null);
    } finally {
      setIsDeleting(false);
    }
  };

  const handleExportCurrent = async (format: ExportDataRequest['format']) => {
    if (!snapshot || exporting) return;
    setExporting(true);
    try {
      await onExportData({
        format,
        title: snapshot.title || '采集结果',
        columns: activeColumns,
        rows: activeRows,
        article: snapshot.article,
      });
    } finally {
      setExporting(false);
    }
  };

  const handleQuickExportItem = async (
    item: ResultSnapshot,
    format: ExportDataRequest['format']
  ) => {
    if (snapshot && item.runId === snapshot.runId && isRefined) {
      await handleExportCurrent(format);
      return;
    }
    await onExportResult(item, format);
  };

  // Global Empty State (no harvested results yet)
  if (items.length === 0) {
    return (
      <div className="flex-1 min-w-0 min-h-0 flex items-center justify-center bg-white px-6">
        <Empty
          title="暂无采集结果"
          description="在左侧浏览器打开目标网页，或在右侧告诉 AI 采集需求"
        />
      </div>
    );
  }

  return (
    <div className="flex-1 min-w-0 min-h-0 flex bg-white overflow-hidden">
      {/* Left Multi-Task Results Sidebar (244px, collapsible) */}
      {!listCollapsed && (
        <aside
          className="w-[244px] shrink-0 min-h-0 bg-[#fafafa] flex flex-col overflow-hidden"
          style={{
            borderRight: '1px solid var(--semi-color-border, rgba(28, 31, 35, 0.08))',
          }}
        >
          {/* List Header & Compact Search */}
          <div
            className="shrink-0 px-3 pt-2.5 pb-2 space-y-2 bg-[#fafafa]"
            style={{
              borderBottom: '1px solid var(--semi-color-border, rgba(28, 31, 35, 0.08))',
            }}
          >
            <div className="flex items-center justify-between gap-2 h-[22px]">
              <span className="text-[12.5px] font-semibold text-[#1c1f23] truncate">
                全部结果 ({items.length})
              </span>
            </div>

            <Input
              size="small"
              prefix={<IconSearch />}
              showClear
              value={listSearch}
              onChange={(val) => setListSearch(val)}
              placeholder="筛选标题、域名或指令"
              style={{ backgroundColor: '#ffffff' }}
            />
          </div>

          {/* Scrollable Task Cards */}
          <div className="flex-1 min-h-0 overflow-y-auto p-2 space-y-1.5">
            {filteredItems.length === 0 ? (
              <div className="py-10 px-3 text-center text-[12px] text-[rgba(28,31,35,0.48)]">
                未找到匹配的采集结果
              </div>
            ) : (
              filteredItems.map((item) => {
                const isSelected = snapshot?.runId === item.runId;
                const isItemRunning = item.runId === runningRunId;
                const domain = extractDomain(item.url);
                const flags = getItemMetaFlags(item);
                const displayTitle =
                  item.title || item.pluginName || domain || '网页采集任务';

                return (
                  <div
                    key={item.runId}
                    role="button"
                    tabIndex={0}
                    onClick={() => onSelectResult(item.runId)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        onSelectResult(item.runId);
                      }
                    }}
                    className={`group rounded-[7px] px-2.5 py-2 transition-colors cursor-pointer select-none ${
                      isSelected
                        ? 'bg-white'
                        : 'bg-transparent hover:bg-white'
                    }`}
                    style={{
                      border: isSelected
                        ? '1px solid rgba(0, 100, 250, 0.36)'
                        : '1px solid transparent',
                      boxShadow: isSelected
                        ? '0 1px 4px rgba(0, 100, 250, 0.08)'
                        : undefined,
                    }}
                  >
                    {/* Title (1-2 line clamp) */}
                    <div
                      className={`text-[12.5px] font-medium leading-[1.45] line-clamp-2 break-words ${
                        isSelected ? 'text-[#0064fa]' : 'text-[#1c1f23]'
                      }`}
                      title={displayTitle}
                    >
                      {displayTitle}
                    </div>

                    {/* Meta Line: Domain · Time · Count */}
                    <div className="mt-1 flex items-center gap-1 text-[11px] text-[rgba(28,31,35,0.5)] min-w-0">
                      {domain && (
                        <>
                          <span className="truncate max-w-[92px]" title={item.url}>
                            {domain}
                          </span>
                          <span className="shrink-0 opacity-50">·</span>
                        </>
                      )}
                      <span className="shrink-0">{formatDateTime(item.startedAt)}</span>
                      <span className="shrink-0 opacity-50">·</span>
                      <span className="shrink-0 font-mono-code text-[rgba(28,31,35,0.68)]">
                        {flags.recordCount} {flags.recordUnit}
                      </span>
                    </div>

                    {/* Bottom Row: Restrained Badges + Hover/Selected Quick Actions */}
                    <div className="mt-1.5 flex items-center justify-between gap-1 min-h-[20px]">
                      <div className="flex flex-wrap items-center gap-1 min-w-0">
                        {isItemRunning && (
                          <span className="inline-flex items-center gap-1 rounded-[4px] bg-[#ebf3ff] px-1.5 py-[1px] text-[10.5px] font-medium text-[#0064fa]">
                            <span className="h-1.5 w-1.5 rounded-full bg-[#0064fa] animate-pulse" />
                            <span>采集中</span>
                          </span>
                        )}
                        {flags.hasContent && (
                          <span className="rounded-[4px] bg-[rgba(28,31,35,0.05)] px-1.5 py-[1px] text-[10.5px] text-[rgba(28,31,35,0.62)]">
                            正文
                          </span>
                        )}
                        {flags.hasComments && (
                          <span className="rounded-[4px] bg-[rgba(28,31,35,0.05)] px-1.5 py-[1px] text-[10.5px] text-[rgba(28,31,35,0.62)]">
                            评论
                          </span>
                        )}
                        {flags.isZeroToken && (
                          <span className="rounded-[4px] bg-[#effaf0] px-1.5 py-[1px] text-[10.5px] text-[#2c9337]">
                            0-Token
                          </span>
                        )}
                      </div>

                      <div
                        className={`flex items-center gap-0.5 shrink-0 transition-opacity ${
                          isSelected || openExportRunId === item.runId
                            ? 'opacity-100'
                            : 'opacity-55 group-hover:opacity-100 focus-within:opacity-100'
                        }`}
                        onClick={(e) => e.stopPropagation()}
                      >
                        <Dropdown
                          trigger="click"
                          position="bottomLeft"
                          clickToHide
                          stopPropagation
                          motion={false}
                          onVisibleChange={(visible) => {
                            setOpenExportRunId(visible ? item.runId : null);
                          }}
                          render={
                            <Dropdown.Menu>
                              <Dropdown.Item
                                onClick={() => void handleQuickExportItem(item, 'xlsx')}
                              >
                                导出 Excel (.xlsx)
                              </Dropdown.Item>
                              <Dropdown.Item
                                onClick={() => void handleQuickExportItem(item, 'csv')}
                              >
                                导出 CSV (.csv)
                              </Dropdown.Item>
                              <Dropdown.Item
                                onClick={() => void handleQuickExportItem(item, 'markdown')}
                              >
                                导出 Markdown (.md)
                              </Dropdown.Item>
                              <Dropdown.Item
                                onClick={() => void handleQuickExportItem(item, 'json')}
                              >
                                导出 JSON (.json)
                              </Dropdown.Item>
                            </Dropdown.Menu>
                          }
                        >
                          <button
                            type="button"
                            onClick={(e) => e.stopPropagation()}
                            className="h-5 w-5 inline-flex items-center justify-center rounded-[4px] text-[rgba(28,31,35,0.52)] hover:bg-[rgba(28,31,35,0.07)] hover:text-[#1c1f23] cursor-pointer bg-transparent border-0 p-0"
                            title="快速导出"
                            aria-label="快速导出"
                          >
                            <IconDownload size="extra-small" />
                          </button>
                        </Dropdown>

                        {!isItemRunning && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              setDeletingItem(item);
                            }}
                            className="h-5 w-5 inline-flex items-center justify-center rounded-[4px] text-[rgba(28,31,35,0.48)] hover:bg-[rgba(249,57,32,0.08)] hover:text-[#f93920] cursor-pointer bg-transparent border-0 p-0"
                            title="删除结果"
                            aria-label="删除结果"
                          >
                            <IconDelete size="extra-small" />
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </aside>
      )}

      {/* Right Detail Workbench */}
      <div className="flex-1 min-w-0 min-h-0 flex flex-col bg-white overflow-hidden">
        {/* Clean 44px Result Action Bar */}
        <div
          className="h-[44px] shrink-0 bg-white px-3.5 flex items-center justify-between gap-2.5"
          style={{
            borderBottom: '1px solid var(--semi-color-border, rgba(28, 31, 35, 0.08))',
          }}
        >
          <div className="min-w-0 flex items-center gap-2">
            <Tooltip
              content={listCollapsed ? '展开结果列表' : '收起结果列表'}
              position="bottomLeft"
            >
              <Button
                size="small"
                theme={listCollapsed ? 'light' : 'borderless'}
                type={listCollapsed ? 'primary' : 'tertiary'}
                icon={<IconSidebar size="small" />}
                onClick={() => setListCollapsed((prev) => !prev)}
                aria-label={listCollapsed ? '展开结果列表' : '收起结果列表'}
              />
            </Tooltip>

            <span
              className="text-[13.5px] font-semibold text-[#1c1f23] truncate"
              title={snapshot?.title || snapshot?.pluginName || '采集结果'}
            >
              {snapshot?.title || snapshot?.pluginName || '采集结果'}
            </span>

            {snapshot && (
              <>
                <span className="shrink-0 text-[12px] text-[rgba(28,31,35,0.55)]">
                  共 {recordCount}{' '}
                  {snapshot.article && activeRows.length === 0 ? '篇' : '条'}
                </span>
                {isSnapshotRunning && (
                  <Tag size="small" color="blue" type="light" style={{ flexShrink: 0 }}>
                    采集中
                  </Tag>
                )}
                {isZeroToken ? (
                  <Tooltip
                    content={activeTierBadge ? `执行方式：${activeTierBadge.label}` : '本地声明式规则零 Token 运行'}
                    position="bottom"
                  >
                    <Tag size="small" color="green" type="light" style={{ flexShrink: 0 }}>
                      0 Token
                    </Tag>
                  </Tooltip>
                ) : (
                  <Tooltip
                    content={activeTierBadge ? `执行方式：${activeTierBadge.label}` : '由 AI 辅助采集'}
                    position="bottom"
                  >
                    <Tag size="small" color="blue" type="light" style={{ flexShrink: 0 }}>
                      AI · {snapshot.tokenUsage.totalTokens.toLocaleString()}
                    </Tag>
                  </Tooltip>
                )}
              </>
            )}
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            {canEnrichDetail && (
              <Button
                size="small"
                theme="light"
                type="tertiary"
                icon={<IconArticle size="small" />}
                disabled={isLiveActive}
                onClick={handleOpenEnrichModal}
              >
                补抓正文
              </Button>
            )}

            {snapshot?.draftPlugin && (
              <Button
                size="small"
                theme="light"
                type="primary"
                icon={<IconBox size="small" />}
                onClick={() => onOpenPackageModal(snapshot.draftPlugin!)}
              >
                沉淀为插件
              </Button>
            )}

            {snapshot && (
              <Dropdown
                trigger="click"
                position="bottomRight"
                clickToHide
                motion={false}
                render={
                  <Dropdown.Menu>
                    <Dropdown.Item onClick={() => void handleExportCurrent('xlsx')}>
                      导出 Excel (.xlsx)
                    </Dropdown.Item>
                    <Dropdown.Item onClick={() => void handleExportCurrent('csv')}>
                      导出 CSV (.csv)
                    </Dropdown.Item>
                    <Dropdown.Item onClick={() => void handleExportCurrent('markdown')}>
                      导出 Markdown (.md)
                    </Dropdown.Item>
                    <Dropdown.Item onClick={() => void handleExportCurrent('json')}>
                      导出 JSON (.json)
                    </Dropdown.Item>
                  </Dropdown.Menu>
                }
              >
                <Button
                  size="small"
                  theme="solid"
                  type="primary"
                  loading={exporting}
                  icon={<IconDownload size="small" />}
                >
                  <span className="inline-flex items-center gap-1">
                    <span>导出数据</span>
                    <IconChevronDown size="small" />
                  </span>
                </Button>
              </Dropdown>
            )}

            {snapshot && (
              <Tooltip content="删除当前结果" position="bottomRight">
                <Button
                  size="small"
                  theme="borderless"
                  type="tertiary"
                  icon={<IconDelete size="small" />}
                  disabled={isSnapshotRunning}
                  onClick={() => {
                    if (!isSnapshotRunning) setDeletingItem(snapshot);
                  }}
                  aria-label="删除当前结果"
                />
              </Tooltip>
            )}
          </div>
        </div>

        {/* Data Table / Markdown Viewer / 680px Full-Text & Comments Reader */}
        <ResultDataPane
          snapshot={snapshot}
          activeColumns={activeColumns}
          activeRows={activeRows}
          refinedNote={activeRefinedNote}
          isRefined={isRefined}
          canRestoreOriginal={Boolean(snapshot?.hasOriginalBackup || useOptimistic)}
          refineProgress={
            refineProgress && (!refineProgress.runId || refineProgress.runId === snapshot?.runId)
              ? refineProgress
              : null
          }
          compactHeader
          readingDetail={readingDetail}
          onChangeReadingDetail={onChangeReadingDetail}
          onApplyRefined={(cols, rows, note) => {
            if (!snapshot) return;
            setOptimisticRefined({ runId: snapshot.runId, columns: cols, rows, note });
          }}
          onUndoRefined={() => {
            setOptimisticRefined(null);
            if (snapshot?.runId && onRestoreOriginal) {
              void onRestoreOriginal(snapshot.runId);
            }
          }}
          onRefineRows={onRefineRows}
          onCopyText={onCopyText}
        />
      </div>

      {/* Enrich Detail Content Modal */}
      <Modal
        visible={enrichModalOpen}
        motion={false}
        title="抓取详情页正文"
        width={460}
        centered
        maskClosable
        onCancel={() => onChangeEnrichModalOpen(false)}
        footer={
          <div className="flex items-center justify-end gap-2">
            <Button
              theme="light"
              type="tertiary"
              onClick={() => onChangeEnrichModalOpen(false)}
            >
              取消
            </Button>
            <Button
              theme="solid"
              type="primary"
              loading={isEnrichSubmitting}
              disabled={!enrichLinkKey || linkDetection.linkColumnKeys.size === 0}
              onClick={() => void handleConfirmEnrich()}
            >
              开始抓取正文
            </Button>
          </div>
        }
      >
        <div className="space-y-4">
          {linkDetection.linkColumnKeys.size === 0 && (
            <Banner
              fullMode={false}
              type="warning"
              bordered
              closeIcon={null}
              description="当前表格未检测到以 http:// 或 https:// 开头的详情链接列，请先重新采集包含链接的列表。"
            />
          )}

          <div>
            <label className="block text-[13px] font-medium text-[#1c1f23] mb-1.5">
              详情链接列
            </label>
            <Select
              value={enrichLinkKey}
              onChange={(val) => setEnrichLinkKey(String(val))}
              style={{ width: '100%' }}
              optionList={activeColumns.map((col) => ({
                value: col.key,
                label: linkDetection.linkColumnKeys.has(col.key)
                  ? `${col.label}（含链接）`
                  : col.label,
              }))}
            />
          </div>

          <div>
            <label className="block text-[13px] font-medium text-[#1c1f23] mb-1.5">
              抓取篇数（共 {activeRows.length} 条记录）
            </label>
            <InputNumber
              min={1}
              max={Math.max(1, activeRows.length)}
              value={enrichMaxItems}
              onChange={(v) => {
                const n = Number(v);
                if (!Number.isNaN(n) && n >= 1) {
                  setEnrichMaxItems(Math.min(activeRows.length, Math.floor(n)));
                }
              }}
              style={{ width: '100%' }}
            />
            <div className="mt-1.5 text-[12px] text-[rgba(28,31,35,0.56)]">
              仅首篇使用 AI 识别正文结构，后续篇目及沉淀为插件后全部 0 Token 提取。
            </div>
          </div>
        </div>
      </Modal>

      {/* Controlled Delete Result Confirmation Modal */}
      <Modal
        visible={Boolean(deletingItem)}
        motion={false}
        title="删除采集结果？"
        width={420}
        centered
        maskClosable={!isDeleting}
        closable={!isDeleting}
        onCancel={() => {
          if (!isDeleting) setDeletingItem(null);
        }}
        footer={
          <div className="flex items-center justify-end gap-2">
            <Button
              theme="light"
              type="tertiary"
              disabled={isDeleting}
              onClick={() => setDeletingItem(null)}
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
        <div className="space-y-1.5 text-[13px] leading-[1.6]">
          <div className="font-medium text-[#1c1f23] break-words">
            {deletingItem?.title || deletingItem?.pluginName || deletingItem?.url || '该条采集结果'}
          </div>
          <div className="text-[rgba(28,31,35,0.62)]">
            删除后不可恢复，如需保留请先导出数据。
          </div>
        </div>
      </Modal>
    </div>
  );
};

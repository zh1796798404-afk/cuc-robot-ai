import React, { useEffect, useMemo, useState } from 'react';
import {
  Button,
  Empty,
  Input,
  Radio,
  RadioGroup,
  SideSheet,
  Table,
  Tag,
} from '@douyinfe/semi-ui-19';
import type { ColumnProps } from '@douyinfe/semi-ui-19/lib/es/table';
import {
  IconSearch,
  IconCopy,
  IconExternalOpen,
  IconUndo,
  IconListView,
  IconArticle,
  IconEdit2Stroked,
} from '@douyinfe/semi-icons';
import type { ColumnDef, RefineProgressEvent } from '@shared/types';
import { isDateColumnDef } from '@shared/dateNormalizer';
import { MarkdownPreview } from './MarkdownPreview';
import {
  isImeComposingKeyEvent,
  openExternalLinkSafe,
  type DetailReaderItem,
  type ResultSnapshot,
} from './types';

interface ResultDataPaneProps {
  snapshot: ResultSnapshot | null;
  activeColumns: ColumnDef[];
  activeRows: Record<string, string>[];
  refinedNote?: string;
  isRefined: boolean;
  canRestoreOriginal?: boolean;
  refineProgress?: RefineProgressEvent | null;
  compactHeader?: boolean;
  readingDetail: DetailReaderItem | null;
  onChangeReadingDetail: (item: DetailReaderItem | null) => void;
  onApplyRefined: (columns: ColumnDef[], rows: Record<string, string>[], note?: string) => void;
  onUndoRefined: () => void;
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
  onCopyText: (text: string, label?: string) => void;
}

function isDetailContentColumn(col: ColumnDef): boolean {
  const keyLower = col.key.toLowerCase();
  if (/^(title|headline|name|subject)$/i.test(keyLower) || /标题/.test(col.label)) {
    return false;
  }
  return (
    keyLower === 'content' ||
    keyLower === 'detailcontent' ||
    keyLower === 'detail_content' ||
    col.label.includes('正文')
  );
}

function isSummaryColumn(col: ColumnDef): boolean {
  const keyLower = col.key.toLowerCase();
  return (
    keyLower === 'summary' ||
    keyLower === 'abstract' ||
    keyLower === 'digest' ||
    keyLower === 'ai_summary' ||
    keyLower === 'aisummary' ||
    col.label.includes('摘要')
  );
}

function isCommentCountColumn(col: ColumnDef): boolean {
  const keyLower = col.key.toLowerCase();
  return (
    keyLower === 'commentcount' ||
    keyLower === 'comment_count' ||
    keyLower === 'comments_count' ||
    /评论数|评论总数/.test(col.label)
  );
}

function isCommentsColumn(col: ColumnDef): boolean {
  if (isCommentCountColumn(col)) return false;
  const keyLower = col.key.toLowerCase();
  return (
    keyLower === 'comments' ||
    keyLower === 'comment_list' ||
    keyLower === 'commentlist' ||
    keyLower === 'detailcomments' ||
    keyLower === 'detail_comments' ||
    col.label.includes('评论内容') ||
    col.label.includes('评论')
  );
}

function formatCommentCountBadge(commentCount?: string, comments?: string): string | null {
  const raw = (commentCount || '').trim();
  if (raw) {
    return /^\d+$/.test(raw) ? `${raw} 条评论` : raw;
  }
  if (!comments) return null;
  const numberedItems = comments
    .split(/\r?\n/)
    .filter((line) => /^\s*(?:\d+\.|[-*+])\s+/.test(line)).length;
  if (numberedItems > 0) return `共 ${numberedItems} 条`;
  return null;
}

function toPlainSnippet(markdown: string): string {
  return markdown
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/[*_`>~-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractReaderMeta(
  row: Record<string, string>,
  columns: ColumnDef[],
  contentColKey?: string,
  markdownOverride?: string
): DetailReaderItem {
  const contentCol = contentColKey
    ? columns.find((c) => c.key === contentColKey)
    : columns.find(isDetailContentColumn);
  const commentsCol = columns.find(isCommentsColumn);
  const commentCountCol = columns.find(isCommentCountColumn);

  const isExcludedMetaCol = (c: ColumnDef) =>
    c.key === contentCol?.key || c.key === commentsCol?.key;

  const markdown =
    markdownOverride !== undefined
      ? markdownOverride
      : contentCol
        ? (row[contentCol.key] || '').trim()
        : '';
  const comments = commentsCol ? (row[commentsCol.key] || '').trim() || undefined : undefined;
  const commentCount = commentCountCol
    ? (row[commentCountCol.key] || '').trim() || undefined
    : undefined;

  // Find best title field
  const titleCol = columns.find(
    (c) =>
      !isExcludedMetaCol(c) &&
      (/^(title|headline|name|subject)$/i.test(c.key) || /标题|名称/.test(c.label))
  );
  let title = titleCol ? (row[titleCol.key] || '').trim() : '';
  if (!title) {
    const fallbackCol = columns.find((c) => {
      if (isExcludedMetaCol(c) || isCommentCountColumn(c)) return false;
      const v = (row[c.key] || '').trim();
      return v.length > 0 && !/^https?:\/\//i.test(v);
    });
    title = fallbackCol
      ? (row[fallbackCol.key] || '').trim()
      : !markdown && comments
        ? '评论详情'
        : '详情正文';
  }

  // Find best URL field
  const urlCol = columns.find(
    (c) =>
      !isExcludedMetaCol(c) &&
      (/^(url|link|href|detailurl)$/i.test(c.key) ||
        /^https?:\/\/\S+$/i.test((row[c.key] || '').trim()))
  );
  const urlVal = urlCol ? (row[urlCol.key] || '').trim() : '';
  const url = /^https?:\/\/\S+$/i.test(urlVal) ? urlVal : undefined;

  // Find optional author, date & summary
  const authorCol = columns.find(
    (c) =>
      !isExcludedMetaCol(c) &&
      (/^(author|detailauthor|writer)$/i.test(c.key) || /作者/.test(c.label))
  );
  const dateCol = columns.find(
    (c) =>
      !isExcludedMetaCol(c) &&
      (/^(date|time|publishedat|detaildate|publish_time)$/i.test(c.key) ||
        /时间|日期/.test(c.label))
  );
  const summaryCol = columns.find(
    (c) => !isExcludedMetaCol(c) && isSummaryColumn(c)
  );

  return {
    title,
    url,
    author: authorCol ? (row[authorCol.key] || '').trim() || undefined : undefined,
    publishedAt: dateCol ? (row[dateCol.key] || '').trim() || undefined : undefined,
    summary: summaryCol ? (row[summaryCol.key] || '').trim() || undefined : undefined,
    markdown,
    comments,
    commentCount,
  };
}

function buildRowsMarkdown(
  title: string,
  columns: ColumnDef[],
  rows: Record<string, string>[]
): string {
  if (columns.length === 0 || rows.length === 0) {
    return `# ${title}\n\n暂无表格数据。`;
  }
  const contentCol = columns.find(isDetailContentColumn);
  const commentsCol = columns.find(isCommentsColumn);
  const escapeCell = (val: string) =>
    String(val ?? '')
      .replace(/\|/g, '\\|')
      .replace(/\r?\n/g, ' ');

  const hasLongContent = Boolean(
    contentCol && rows.some((r) => (r[contentCol.key] || '').trim().length > 0)
  );
  const hasComments = Boolean(
    commentsCol && rows.some((r) => (r[commentsCol.key] || '').trim().length > 0)
  );

  if (hasLongContent || hasComments) {
    const summaryCols = columns.filter(
      (c) => c.key !== contentCol?.key && c.key !== commentsCol?.key
    );
    const header = `| ${summaryCols.map((c) => escapeCell(c.label)).join(' | ')} |`;
    const sep = `| ${summaryCols.map(() => '---').join(' | ')} |`;
    const summaryBody = rows.map(
      (r) => `| ${summaryCols.map((c) => escapeCell(r[c.key] ?? '')).join(' | ')} |`
    );
    const sections = rows
      .map((r, idx) => {
        const body = contentCol ? (r[contentCol.key] || '').trim() : '';
        const comments = commentsCol ? (r[commentsCol.key] || '').trim() : '';
        if (!body && !comments) return '';
        const meta = extractReaderMeta(r, columns, contentCol?.key, body);
        const linkLine = meta.url ? `\n\n> 原文链接：[${meta.url}](${meta.url})` : '';
        const summaryLine = meta.summary ? `\n\n> **摘要**：${meta.summary}` : '';
        const bodyPart = body ? `\n\n${body}` : '';
        const commentsPart = meta.comments
          ? `\n\n### 评论区${meta.commentCount ? `（${meta.commentCount}）` : ''}\n\n${meta.comments}`
          : '';
        return `## ${idx + 1}. ${meta.title}${linkLine}${summaryLine}${bodyPart}${commentsPart}`;
      })
      .filter(Boolean);

    const overviewTable =
      summaryCols.length > 0 ? `\n\n${header}\n${sep}\n${summaryBody.join('\n')}` : '';

    return `# ${title}\n\n共采集 ${rows.length} 条记录。${overviewTable}\n\n---\n\n${sections.join('\n\n---\n\n')}`;
  }

  const header = `| ${columns.map((c) => escapeCell(c.label)).join(' | ')} |`;
  const sep = `| ${columns.map(() => '---').join(' | ')} |`;
  const body = rows.map(
    (r) => `| ${columns.map((c) => escapeCell(r[c.key] ?? '')).join(' | ')} |`
  );
  return `# ${title}\n\n共采集 ${rows.length} 条记录。\n\n${header}\n${sep}\n${body.join('\n')}`;
}

export const ResultDataPane: React.FC<ResultDataPaneProps> = ({
  snapshot,
  activeColumns,
  activeRows,
  refinedNote,
  isRefined,
  canRestoreOriginal = false,
  refineProgress = null,
  compactHeader = false,
  readingDetail,
  onChangeReadingDetail,
  onApplyRefined,
  onUndoRefined,
  onRefineRows,
  onCopyText,
}) => {
  const [viewMode, setViewMode] = useState<'table' | 'markdown'>('table');
  const [searchQuery, setSearchQuery] = useState('');
  const [refineOpen, setRefineOpen] = useState(false);
  const [refineInput, setRefineInput] = useState('');
  const [isRefining, setIsRefining] = useState(false);
  const [refineError, setRefineError] = useState<string | null>(null);

  useEffect(() => {
    if (!snapshot) return;
    if (snapshot.article && snapshot.rows.length === 0) {
      setViewMode('markdown');
    } else {
      setViewMode('table');
    }
    setSearchQuery('');
    setRefineInput('');
    setRefineError(null);
    setRefineOpen(false);
  }, [snapshot?.runId, snapshot?.source]);

  const filteredRows = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const base = !q
      ? activeRows
      : activeRows.filter((row) =>
          Object.values(row).some((v) => String(v ?? '').toLowerCase().includes(q))
        );
    return base.map((row, idx) => ({ ...row, __rowKey: String(idx + 1) }));
  }, [activeRows, searchQuery]);

  const markdownContent = useMemo(() => {
    if (!snapshot) return '';
    if (snapshot.article?.markdown) return snapshot.article.markdown;
    return buildRowsMarkdown(snapshot.title || '采集结果', activeColumns, activeRows);
  }, [snapshot, activeColumns, activeRows]);

  const tableColumns = useMemo<ColumnProps<Record<string, string>>[]>(() => {
    const indexCol: ColumnProps<Record<string, string>> = {
      title: '#',
      dataIndex: '__rowKey',
      width: 54,
      fixed: 'left',
      render: (val: string) => (
        <span className="font-mono-code text-[12px] text-[rgba(28,31,35,0.45)]">{val}</span>
      ),
    };

    const dataCols: ColumnProps<Record<string, string>>[] = activeColumns.map((col) => {
      if (isDetailContentColumn(col)) {
        return {
          title: col.label,
          dataIndex: col.key,
          width: 300,
          render: (val: string, record: Record<string, string>) => {
            const raw = String(val ?? '').trim();
            if (!raw) {
              return <span className="text-[rgba(28,31,35,0.3)]">-</span>;
            }
            const snippet = toPlainSnippet(raw);
            return (
              <div className="space-y-1">
                <div className="text-[12.5px] text-[rgba(28,31,35,0.72)] leading-[1.5] line-clamp-2">
                  {snippet}
                </div>
                <button
                  type="button"
                  onClick={() =>
                    onChangeReadingDetail(
                      extractReaderMeta(record, activeColumns, col.key, raw)
                    )
                  }
                  className="text-[12px] font-medium text-[#0064fa] hover:underline cursor-pointer"
                >
                  查看全文
                </button>
              </div>
            );
          },
        };
      }

      if (isCommentsColumn(col)) {
        return {
          title: col.label,
          dataIndex: col.key,
          width: 300,
          render: (val: string, record: Record<string, string>) => {
            const raw = String(val ?? '').trim();
            if (!raw) {
              return <span className="text-[rgba(28,31,35,0.3)]">-</span>;
            }
            const snippet = toPlainSnippet(raw);
            return (
              <div className="space-y-1">
                <div className="text-[12.5px] text-[rgba(28,31,35,0.72)] leading-[1.5] line-clamp-2">
                  {snippet}
                </div>
                <button
                  type="button"
                  onClick={() =>
                    onChangeReadingDetail(extractReaderMeta(record, activeColumns))
                  }
                  className="text-[12px] font-medium text-[#0064fa] hover:underline cursor-pointer"
                >
                  查看评论
                </button>
              </div>
            );
          },
        };
      }

      if (isSummaryColumn(col)) {
        return {
          title: col.label,
          dataIndex: col.key,
          width: 300,
          ellipsis: false,
          render: (val: string) => {
            const raw = String(val ?? '').trim();
            if (!raw) {
              return <span className="text-[rgba(28,31,35,0.3)]">-</span>;
            }
            const clean = toPlainSnippet(raw);
            return (
              <div
                onClick={() => onCopyText(raw, col.label)}
                title={`${raw}\n点击复制`}
                className="text-[12.5px] text-[rgba(28,31,35,0.82)] leading-[1.55] whitespace-normal break-words line-clamp-3 cursor-pointer hover:text-[#0064fa] transition-colors"
              >
                {clean}
              </div>
            );
          },
        };
      }

      const isDateCol = isDateColumnDef(col);
      const isNumericCol =
        /^(rank|likes|like_count|views|reads|score|points|commentcount|comment_count|comments_count)$/i.test(
          col.key
        ) || /点赞|赞同|评论数|阅读|浏览|收藏|转发|排名|热度/.test(col.label);

      const parseNumeric = (v: unknown): number => {
        const s = String(v ?? '').trim();
        const m = s.match(/(-?\d+(?:\.\d+)?)\s*(万|千|w|k)?/i);
        if (!m) return -1;
        let num = Number(m[1]);
        const unit = (m[2] || '').toLowerCase();
        if (unit === '万' || unit === 'w') num *= 10_000;
        else if (unit === '千' || unit === 'k') num *= 1_000;
        return Number.isFinite(num) ? num : -1;
      };

      return {
        title: col.label,
        dataIndex: col.key,
        width: isDateCol ? 172 : isNumericCol ? 110 : 220,
        ellipsis: false,
        ...(isDateCol
          ? {
              sorter: (a?: Record<string, string>, b?: Record<string, string>) =>
                String(a?.[col.key] ?? '').localeCompare(String(b?.[col.key] ?? '')),
            }
          : isNumericCol
            ? {
                sorter: (a?: Record<string, string>, b?: Record<string, string>) =>
                  parseNumeric(a?.[col.key]) - parseNumeric(b?.[col.key]),
              }
            : {}),
        render: (val: string) => {
          const text = String(val ?? '');
          if (!text) {
            return <span className="text-[rgba(28,31,35,0.3)]">-</span>;
          }
          if (isDateCol) {
            return (
              <div
                onClick={() => onCopyText(text, col.label)}
                title={`${text}\n点击复制`}
                className="font-mono-code text-[12.5px] text-[rgba(28,31,35,0.84)] whitespace-nowrap cursor-pointer hover:text-[#0064fa] transition-colors"
              >
                {text}
              </div>
            );
          }
          if (/^https?:\/\/\S+$/i.test(text.trim())) {
            const safeUrl = text.trim();
            return (
              <a
                href={safeUrl}
                target="_blank"
                rel="noreferrer"
                onClick={(e) => openExternalLinkSafe(e, safeUrl)}
                className="inline-flex items-center gap-1 max-w-[260px] text-[#0064fa] hover:underline font-mono-code text-[12px]"
                title={text}
              >
                <span className="truncate">{text}</span>
                <IconExternalOpen size="extra-small" style={{ flexShrink: 0 }} />
              </a>
            );
          }
          return (
            <div
              onClick={() => onCopyText(text, col.label)}
              title={`${text}\n点击复制`}
              className="text-[13px] text-[#1c1f23] leading-[1.5] line-clamp-3 cursor-pointer hover:text-[#0064fa] transition-colors"
            >
              {text}
            </div>
          );
        },
      };
    });

    return [indexCol, ...dataCols];
  }, [activeColumns, onChangeReadingDetail, onCopyText]);

  const handleRefineSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!refineInput.trim() || isRefining || activeRows.length === 0) return;
    setIsRefining(true);
    setRefineError(null);
    try {
      const res = await onRefineRows({
        runId: snapshot?.runId,
        instruction: refineInput.trim(),
        columns: activeColumns,
        rows: activeRows,
      });
      if (res.ok && res.columns && res.rows) {
        onApplyRefined(res.columns, res.rows, res.note);
        setRefineInput('');
        setRefineError(null);
      } else {
        setRefineError(res.error || 'AI 清洗未能完成，请重试或检查模型配置');
      }
    } catch (err) {
      setRefineError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsRefining(false);
    }
  };

  if (!snapshot) {
    return (
      <div className="flex-1 flex items-center justify-center bg-white">
        <Empty
          title="暂无采集结果"
          description="任务完成或产生数据后，将自动在这里展示。"
        />
      </div>
    );
  }

  const isZeroToken = snapshot.mode === 'plugin' || snapshot.tokenUsage.totalTokens === 0;
  const recordCount = snapshot.article && activeRows.length === 0 ? 1 : activeRows.length;

  return (
    <div className="flex-1 min-h-0 flex flex-col bg-white overflow-hidden">
      {/* Sub-header Metadata & View Toggle */}
      <div
        className={`shrink-0 px-4 ${compactHeader ? 'py-2 bg-[#fafafa]' : 'py-3 bg-[#f9f9f9]'} flex flex-wrap items-center justify-between gap-2.5`}
        style={{ borderBottom: '1px solid var(--semi-color-border, rgba(28,31,35,0.08))' }}
      >
        {compactHeader ? (
          <div className="min-w-0 flex items-center gap-2">
            {viewMode === 'table' && activeRows.length > 0 ? (
              <>
                <Input
                  size="small"
                  prefix={<IconSearch />}
                  showClear
                  value={searchQuery}
                  onChange={(val) => setSearchQuery(val)}
                  placeholder="筛选表格内容"
                  style={{ width: 196 }}
                />
                <Button
                  size="small"
                  theme={refineOpen || isRefined ? 'light' : 'borderless'}
                  type={refineOpen || isRefined ? 'primary' : 'tertiary'}
                  icon={<IconEdit2Stroked size="small" />}
                  onClick={() => setRefineOpen((prev) => !prev)}
                >
                  AI 清洗
                </Button>
              </>
            ) : (
              <span className="text-[12px] text-[rgba(28,31,35,0.55)]">
                {snapshot.article ? '文章正文预览' : '列表 Markdown 预览'}
              </span>
            )}
          </div>
        ) : (
          <div className="min-w-0 flex flex-wrap items-center gap-2.5">
            <span className="text-[14px] font-semibold text-[#1c1f23] truncate max-w-[360px]">
              {snapshot.title || snapshot.pluginName || '采集结果'}
            </span>
            <span className="text-[12.5px] text-[rgba(28,31,35,0.62)]">
              共 {recordCount} {snapshot.article && activeRows.length === 0 ? '篇' : '条'}
            </span>
            {isZeroToken ? (
              <Tag size="small" color="green" type="light">
                0 Token 插件
              </Tag>
            ) : (
              <Tag size="small" color="blue" type="light">
                AI · {snapshot.tokenUsage.totalTokens.toLocaleString()} Tokens
              </Tag>
            )}
          </div>
        )}

        <div className="flex items-center gap-2.5 shrink-0">
          {!compactHeader && viewMode === 'table' && activeRows.length > 0 && (
            <Input
              size="small"
              prefix={<IconSearch />}
              showClear
              value={searchQuery}
              onChange={(val) => setSearchQuery(val)}
              placeholder="筛选内容"
              style={{ width: 180 }}
            />
          )}

          <RadioGroup
            type="button"
            buttonSize="small"
            value={viewMode}
            onChange={(e) => setViewMode(e.target.value as 'table' | 'markdown')}
          >
            <Radio value="table">
              <span className="inline-flex items-center gap-1">
                <IconListView size="small" />
                <span>表格</span>
              </span>
            </Radio>
            <Radio value="markdown">
              <span className="inline-flex items-center gap-1">
                <IconArticle size="small" />
                <span>Markdown</span>
              </span>
            </Radio>
          </RadioGroup>
        </div>
      </div>

      {/* Content Body */}
      {viewMode === 'table' ? (
        <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
          {/* On-demand AI Data Refinement Bar (collapsed by default for a calmer, cleaner table) */}
          {activeRows.length > 0 && (refineOpen || isRefined || isRefining || Boolean(refineError)) && (
            <div
              className="shrink-0 px-4 py-2 bg-[#fcfcfd] flex flex-col gap-1.5 animate-subtle-in"
              style={{ borderBottom: '1px solid var(--semi-color-border, rgba(28,31,35,0.08))' }}
            >
              <div className="flex flex-wrap items-center gap-2">
                <form onSubmit={handleRefineSubmit} className="flex-1 min-w-[260px] flex items-center gap-2">
                  <Input
                    size="small"
                    value={refineInput}
                    onChange={(val) => {
                      setRefineInput(val);
                      if (refineError) setRefineError(null);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && isImeComposingKeyEvent(e)) {
                        e.preventDefault();
                      }
                    }}
                    placeholder="AI 清洗或翻译：例如“全部翻译成中文”、“正文内容也要翻译出来”、“去重并提取纯数字”"
                    style={{ flex: 1 }}
                  />
                  <Button
                    htmlType="submit"
                    size="small"
                    theme="light"
                    type="primary"
                    loading={isRefining}
                    disabled={!refineInput.trim()}
                  >
                    {isRefining ? '处理中' : '微调'}
                  </Button>
                </form>

                {isRefined && !isRefining && (
                  <div className="flex items-center gap-2 shrink-0 text-[12px] text-[rgba(28,31,35,0.62)] max-w-full">
                    <span className="truncate max-w-[460px]" title={refinedNote || '已应用微调'}>
                      已应用微调{refinedNote ? `：${refinedNote}` : ''}
                    </span>
                    {canRestoreOriginal && (
                      <Button
                        size="small"
                        theme="borderless"
                        type="tertiary"
                        icon={<IconUndo size="small" />}
                        onClick={onUndoRefined}
                      >
                        恢复原始
                      </Button>
                    )}
                  </div>
                )}
              </div>

              {isRefining && refineProgress?.message && (
                <div className="flex items-center gap-2 text-[12px] text-[#0064fa]">
                  <span className="inline-block w-1.5 h-1.5 rounded-full bg-[#0064fa] animate-pulse shrink-0" />
                  <span className="truncate">{refineProgress.message}</span>
                </div>
              )}

              {!isRefining && refineError && (
                <div className="flex items-center justify-between gap-2 text-[12px] text-[#d92d20] bg-[#fef3f2] border border-[#fecdca] rounded-md px-2.5 py-1">
                  <span className="truncate" title={refineError}>
                    清洗失败：{refineError}
                  </span>
                  <button
                    type="button"
                    onClick={() => setRefineError(null)}
                    className="text-[11px] text-[#b42318] hover:underline shrink-0 cursor-pointer"
                  >
                    关闭
                  </button>
                </div>
              )}
            </div>
          )}

          {/* Standard Semi Table */}
          <div className="flex-1 min-h-0 overflow-auto px-5 py-3">
            {activeRows.length > 0 ? (
              <Table
                size="small"
                rowKey="__rowKey"
                columns={tableColumns}
                dataSource={filteredRows}
                scroll={{ x: 'max-content' }}
                pagination={{
                  pageSize: 50,
                  hideOnSinglePage: true,
                  showSizeChanger: false,
                }}
              />
            ) : snapshot.article ? (
              <div className="py-16 text-center">
                <p className="text-[13.5px] text-[rgba(28,31,35,0.62)] mb-3">
                  本次任务为文章正文提取，请切换至 Markdown 视图阅读。
                </p>
                <Button theme="light" type="primary" onClick={() => setViewMode('markdown')}>
                  查看 Markdown 正文
                </Button>
              </div>
            ) : (
              <div className="py-16">
                <Empty title="未采集到表格数据" />
              </div>
            )}
          </div>
        </div>
      ) : (
        /* Markdown View */
        <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
          <div
            className="shrink-0 px-5 py-2 bg-white flex items-center justify-between text-[12px] text-[rgba(28,31,35,0.52)]"
            style={{ borderBottom: '1px solid var(--semi-color-border, rgba(28,31,35,0.08))' }}
          >
            <div className="flex items-center gap-3">
              <span>{snapshot.article ? '文章正文预览' : '列表 Markdown 预览'}</span>
              {snapshot.article?.author && <span>作者：{snapshot.article.author}</span>}
              {snapshot.article?.publishedAt && <span>{snapshot.article.publishedAt}</span>}
            </div>
            <Button
              size="small"
              theme="borderless"
              type="tertiary"
              icon={<IconCopy size="small" />}
              onClick={() => onCopyText(markdownContent, 'Markdown 全文')}
            >
              复制 Markdown
            </Button>
          </div>
          <div className="flex-1 overflow-y-auto px-8 py-6">
            <div className="max-w-[740px] mx-auto">
              {snapshot.article?.summary && (
                <div
                  className="mb-5 rounded-[6px] bg-[#f9f9f9] px-4 py-3 text-[13px] text-[rgba(28,31,35,0.8)] leading-relaxed"
                  style={{ border: '1px solid var(--semi-color-border, rgba(28,31,35,0.08))' }}
                >
                  <strong className="text-[#1c1f23] mr-1.5">摘要：</strong>
                  {snapshot.article.summary}
                </div>
              )}
              <MarkdownPreview markdown={markdownContent} />
            </div>
          </div>
        </div>
      )}

      {/* Full Article Reading SideSheet (680px, controlled by App to hide WebContentsView) */}
      <SideSheet
        visible={Boolean(readingDetail)}
        motion={false}
        onCancel={() => onChangeReadingDetail(null)}
        width={680}
        title={
          <div className="pr-6 text-[16px] font-semibold text-[#1c1f23] leading-snug">
            {readingDetail?.title || '详情正文'}
          </div>
        }
        headerStyle={{
          borderBottom: '1px solid var(--semi-color-border, rgba(28,31,35,0.08))',
          paddingBottom: 14,
        }}
        bodyStyle={{ padding: '20px 24px' }}
      >
        {readingDetail && (
          <div className="space-y-4">
            {/* Metadata & Quick Actions Bar */}
            <div
              className="flex flex-wrap items-center justify-between gap-2 pb-3 text-[12px] text-[rgba(28,31,35,0.58)]"
              style={{ borderBottom: '1px solid var(--semi-color-border, rgba(28,31,35,0.08))' }}
            >
              <div className="min-w-0 flex flex-wrap items-center gap-x-3 gap-y-1">
                {readingDetail.author && <span>作者：{readingDetail.author}</span>}
                {readingDetail.publishedAt && <span>时间：{readingDetail.publishedAt}</span>}
                {readingDetail.url && (
                  <a
                    href={readingDetail.url}
                    target="_blank"
                    rel="noreferrer"
                    onClick={(e) => openExternalLinkSafe(e, readingDetail.url!)}
                    className="inline-flex items-center gap-1 text-[#0064fa] hover:underline font-mono-code max-w-[340px]"
                    title={readingDetail.url}
                  >
                    <span className="truncate">{readingDetail.url}</span>
                    <IconExternalOpen size="extra-small" style={{ flexShrink: 0 }} />
                  </a>
                )}
              </div>

              <div className="flex items-center gap-1.5 shrink-0">
                {readingDetail.url && (
                  <Button
                    size="small"
                    theme="borderless"
                    type="tertiary"
                    icon={<IconCopy size="small" />}
                    onClick={() => onCopyText(readingDetail.url!, '原文链接')}
                  >
                    复制链接
                  </Button>
                )}
                {readingDetail.markdown.trim().length > 0 && (
                  <Button
                    size="small"
                    theme="light"
                    type="primary"
                    icon={<IconCopy size="small" />}
                    onClick={() => onCopyText(readingDetail.markdown, '正文内容')}
                  >
                    复制正文
                  </Button>
                )}
              </div>
            </div>

            {/* Dedicated Summary Block above Full Article Body */}
            {readingDetail.summary && (
              <div
                className="rounded-[6px] bg-[#f7f9fc] px-4 py-3 space-y-1 selectable"
                style={{
                  border: '1px solid rgba(0, 100, 250, 0.14)',
                  borderLeft: '3px solid #0064fa',
                }}
              >
                <div className="text-[11.5px] font-semibold tracking-wide text-[#0064fa]">
                  摘要
                </div>
                <div className="text-[13.5px] leading-[1.7] text-[#1c1f23] whitespace-pre-wrap break-words">
                  {readingDetail.summary}
                </div>
              </div>
            )}

            {/* Markdown Full Article Body */}
            {readingDetail.markdown.trim().length > 0 && (
              <MarkdownPreview markdown={readingDetail.markdown} />
            )}

            {/* Dedicated Comments Section Card */}
            {readingDetail.comments && (() => {
              const countBadge = formatCommentCountBadge(
                readingDetail.commentCount,
                readingDetail.comments
              );
              return (
                <div
                  className="rounded-[8px] bg-[#fafafa] overflow-hidden"
                  style={{
                    border: '1px solid var(--semi-color-border, rgba(28, 31, 35, 0.09))',
                  }}
                >
                  <div
                    className="px-4 py-2.5 bg-white flex items-center justify-between gap-2"
                    style={{
                      borderBottom: '1px solid var(--semi-color-border, rgba(28, 31, 35, 0.08))',
                    }}
                  >
                    <div className="flex items-center gap-2">
                      <span className="text-[13.5px] font-semibold text-[#1c1f23]">
                        评论区
                      </span>
                      {countBadge && (
                        <Tag size="small" color="grey" type="light">
                          {countBadge}
                        </Tag>
                      )}
                    </div>
                    <Button
                      size="small"
                      theme="light"
                      type="primary"
                      icon={<IconCopy size="small" />}
                      onClick={() => onCopyText(readingDetail.comments!, '评论内容')}
                    >
                      复制评论
                    </Button>
                  </div>
                  <div className="px-4 py-3">
                    <MarkdownPreview markdown={readingDetail.comments} />
                  </div>
                </div>
              );
            })()}
          </div>
        )}
      </SideSheet>
    </div>
  );
};

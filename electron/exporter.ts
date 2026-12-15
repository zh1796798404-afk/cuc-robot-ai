import { BrowserWindow, dialog } from 'electron';
import fs from 'node:fs';
import * as XLSX from 'xlsx';
import type { ExportDataRequest, WebHarvesterPlugin } from '@shared/types';
import { validatePluginPackage } from '@shared/pluginSchema';

const WINDOWS_RESERVED_NAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const EXCEL_MAX_CELL_CHARS = 32_700;

function sanitizeFilename(name: string): string {
  let clean = (name || 'harvest-data')
    .replace(/[\\/:*?"<>|\x00-\x1F]/g, '_')
    .replace(/\s+/g, '_')
    .replace(/^[._]+|[._]+$/g, '')
    .slice(0, 60);
  if (!clean || WINDOWS_RESERVED_NAME_RE.test(clean)) {
    clean = 'harvest-data';
  }
  return clean;
}

function ensureFileExtension(filePath: string, ext: string): string {
  const cleanExt = ext.startsWith('.') ? ext : `.${ext}`;
  if (filePath.toLowerCase().endsWith(cleanExt.toLowerCase())) {
    return filePath;
  }
  return `${filePath}${cleanExt}`;
}

function escapeCsvCell(val: unknown): string {
  const s = val === undefined || val === null ? '' : String(val);
  if (/[",\r\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

function resolveExportColumns(req: ExportDataRequest): Array<{ key: string; label: string }> {
  if (Array.isArray(req.columns) && req.columns.length > 0) {
    return req.columns.map((c) => ({
      key: c.key,
      label: (c.label || c.key || '字段').trim(),
    }));
  }
  if (Array.isArray(req.rows) && req.rows.length > 0) {
    const keys = Array.from(new Set(req.rows.flatMap((r) => Object.keys(r || {}))));
    if (keys.length > 0) {
      return keys.map((k) => ({ key: k, label: k }));
    }
  }
  if (req.article) {
    return [
      { key: 'title', label: '标题' },
      { key: 'author', label: '作者' },
      { key: 'publishedAt', label: '发布时间' },
      { key: 'summary', label: '摘要' },
      { key: 'content', label: '正文内容' },
      { key: 'url', label: '原文链接' },
    ];
  }
  return [];
}

function resolveExportRows(req: ExportDataRequest): Record<string, string>[] {
  if (Array.isArray(req.rows) && req.rows.length > 0) {
    return req.rows;
  }
  if (req.article) {
    return [
      {
        title: req.article.title || req.title || '',
        author: req.article.author || '',
        publishedAt: req.article.publishedAt || '',
        summary: req.article.summary || '',
        content: req.article.markdown || '',
        url: req.article.url || '',
      },
    ];
  }
  return [];
}

function deduplicateLabels(cols: Array<{ key: string; label: string }>): Array<{ key: string; header: string }> {
  const counts = new Map<string, number>();
  return cols.map((col) => {
    const base = col.label || col.key || '列';
    const seen = counts.get(base) || 0;
    counts.set(base, seen + 1);
    return {
      key: col.key,
      header: seen === 0 ? base : `${base} (${seen + 1})`,
    };
  });
}

function truncateExcelCell(raw: unknown): string {
  const str = raw === undefined || raw === null ? '' : String(raw);
  if (str.length <= EXCEL_MAX_CELL_CHARS) return str;
  return `${str.slice(0, EXCEL_MAX_CELL_CHARS - 32)}\n...[内容过长已截断，完整内容请导出 Markdown/JSON]`;
}

function buildMarkdownFromTable(req: ExportDataRequest): string {
  if (req.article?.markdown) {
    const metaLines = [
      `# ${req.article.title || req.title}`,
      '',
      `> 来源：${req.article.url}`,
    ];
    if (req.article.author) metaLines.push(`> 作者：${req.article.author}`);
    if (req.article.publishedAt) metaLines.push(`> 发布时间：${req.article.publishedAt}`);
    if (req.article.summary) metaLines.push(`> 摘要：${req.article.summary}`);
    metaLines.push('', '---', '', req.article.markdown);
    return metaLines.join('\n');
  }

  const contentCol = req.columns.find((c) => c.key === 'content' || c.key === 'detailContent');
  const commentsCol = req.columns.find((c) => c.key === 'comments');
  const hasFullText =
    (Boolean(contentCol) &&
      req.rows.some((r) => (r[contentCol!.key] || '').trim().length > 80)) ||
    (Boolean(commentsCol) &&
      req.rows.some((r) => (r[commentsCol!.key] || '').trim().length > 0));

  if (hasFullText && (contentCol || commentsCol)) {
    const summaryCols = req.columns.filter(
      (c) => c.key !== contentCol?.key && c.key !== commentsCol?.key
    );
    const header = `| ${summaryCols.map((c) => c.label.replace(/\|/g, '\\|')).join(' | ')} |`;
    const sep = `| ${summaryCols.map(() => '---').join(' | ')} |`;
    const body = req.rows.map(
      (row) =>
        `| ${summaryCols
          .map((c) => (row[c.key] || '').replace(/\r?\n/g, ' ').replace(/\|/g, '\\|'))
          .join(' | ')} |`
    );

    const sections: string[] = [];
    req.rows.forEach((row, idx) => {
      const text = contentCol ? (row[contentCol.key] || '').trim() : '';
      const commentsMd = commentsCol ? (row[commentsCol.key] || '').trim() : '';
      if (!text && !commentsMd) return;
      const titleKey =
        summaryCols.find((c) => /title|标题|name/i.test(c.key + c.label))?.key ||
        summaryCols[0]?.key;
      const heading = (titleKey ? row[titleKey] : '') || `第 ${idx + 1} 篇`;
      const meta = summaryCols
        .filter((c) => c.key !== titleKey && (row[c.key] || '').trim())
        .map((c) => `> **${c.label}**：${row[c.key]}`);
      const parts = [`## ${idx + 1}. ${heading}`, '', ...meta];
      if (text) parts.push('', text);
      if (commentsMd) parts.push('', '### 评论区', '', commentsMd);
      parts.push('', '---', '');
      sections.push(...parts);
    });

    return [
      `# ${req.title}`,
      '',
      `共采集 ${req.rows.length} 条记录（其中 ${sections.length} 条包含详情正文）`,
      '',
      header,
      sep,
      ...body,
      '',
      '---',
      '',
      ...sections,
    ].join('\n');
  }

  const cols = req.columns;
  const header = `| ${cols.map((c) => c.label.replace(/\|/g, '\\|')).join(' | ')} |`;
  const sep = `| ${cols.map(() => '---').join(' | ')} |`;
  const body = req.rows.map(
    (row) =>
      `| ${cols
        .map((c) => (row[c.key] || '').replace(/\r?\n/g, ' ').replace(/\|/g, '\\|'))
        .join(' | ')} |`
  );
  return [`# ${req.title}`, '', `共采集 ${req.rows.length} 条记录`, '', header, sep, ...body].join(
    '\n'
  );
}

export async function exportHarvestData(
  win: BrowserWindow,
  req: ExportDataRequest
): Promise<{ ok: boolean; filePath?: string; cancelled?: boolean; error?: string }> {
  const baseName = sanitizeFilename(req.title);
  const extMap: Record<ExportDataRequest['format'], { ext: string; label: string }> = {
    xlsx: { ext: 'xlsx', label: 'Excel 表格 (.xlsx)' },
    csv: { ext: 'csv', label: 'CSV 表格 (.csv)' },
    markdown: { ext: 'md', label: 'Markdown 文档 (.md)' },
    json: { ext: 'json', label: 'JSON 数据 (.json)' },
  };
  const info = extMap[req.format];

  const picked = await dialog.showSaveDialog(win, {
    title: '导出采集数据',
    defaultPath: `${baseName}.${info.ext}`,
    filters: [{ name: info.label, extensions: [info.ext] }],
  });

  if (picked.canceled || !picked.filePath) {
    return { ok: false, cancelled: true };
  }

  const outPath = ensureFileExtension(picked.filePath, info.ext);
  const cols = resolveExportColumns(req);
  const rows = resolveExportRows(req);

  try {
    if (req.format === 'xlsx') {
      const uniqueCols = deduplicateLabels(cols);
      const sheetRows =
        rows.length > 0
          ? rows.map((row) => {
              const obj: Record<string, string> = {};
              for (const col of uniqueCols) {
                obj[col.header] = truncateExcelCell(row?.[col.key]);
              }
              return obj;
            })
          : [
              Object.fromEntries(uniqueCols.map((col) => [col.header, ''])),
            ];
      const ws = XLSX.utils.json_to_sheet(sheetRows);
      ws['!cols'] = uniqueCols.map((c) => ({
        wch: Math.min(50, Math.max(12, c.header.length * 2 + 8)),
      }));
      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, ws, '采集结果');
      // Write via Buffer + fs.writeFileSync for full UTF-8 path compatibility across Bun/Windows/macOS
      const xlsxBuf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
      fs.writeFileSync(outPath, xlsxBuf);
    } else if (req.format === 'csv') {
      const header = cols.map((c) => escapeCsvCell(c.label)).join(',');
      const lines = rows.map((row) =>
        cols.map((c) => escapeCsvCell(row?.[c.key])).join(',')
      );
      // UTF-8 BOM for clean Chinese display in Excel on macOS/Windows
      fs.writeFileSync(outPath, `\uFEFF${[header, ...lines].join('\r\n')}`, 'utf-8');
    } else if (req.format === 'markdown') {
      fs.writeFileSync(outPath, buildMarkdownFromTable({ ...req, columns: cols, rows }), 'utf-8');
    } else {
      const payload = req.article
        ? { article: req.article }
        : { title: req.title, total: rows.length, columns: cols, rows };
      fs.writeFileSync(outPath, JSON.stringify(payload, null, 2), 'utf-8');
    }

    return { ok: true, filePath: outPath };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function exportPluginPackage(
  win: BrowserWindow,
  plugin: WebHarvesterPlugin
): Promise<{ ok: boolean; filePath?: string; cancelled?: boolean; error?: string }> {
  const safeName = sanitizeFilename(plugin.name);
  const picked = await dialog.showSaveDialog(win, {
    title: '打包并导出零 Token 采集插件',
    defaultPath: `${safeName}.whplugin.json`,
    filters: [{ name: '自助爬虫助手插件包 (*.whplugin.json)', extensions: ['json'] }],
  });

  if (picked.canceled || !picked.filePath) {
    return { ok: false, cancelled: true };
  }

  const outPath = ensureFileExtension(picked.filePath, 'json');

  try {
    // Strip internal-only runtime fields and guarantee zero personal cookies/keys
    const shareable: WebHarvesterPlugin = {
      ...plugin,
      schemaVersion: '1.0',
      kind: 'webharvester-plugin',
      builtin: false,
      policy: {
        zeroTokenMode: true,
        allowAiSelfHeal: plugin.policy?.allowAiSelfHeal ?? true,
      },
    };
    fs.writeFileSync(outPath, JSON.stringify(shareable, null, 2), 'utf-8');
    return { ok: true, filePath: outPath };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function importPluginPackageFromFile(
  win: BrowserWindow
): Promise<{ ok: boolean; plugin?: WebHarvesterPlugin; cancelled?: boolean; error?: string }> {
  const picked = await dialog.showOpenDialog(win, {
    title: '导入自助爬虫助手插件包 (.whplugin.json)',
    properties: ['openFile'],
    filters: [{ name: '插件包 (*.whplugin.json, *.json)', extensions: ['json'] }],
  });

  if (picked.canceled || picked.filePaths.length === 0) {
    return { ok: false, cancelled: true };
  }

  try {
    const rawText = fs.readFileSync(picked.filePaths[0], 'utf-8');
    const parsed = JSON.parse(rawText);
    const validated = validatePluginPackage(parsed);
    if (!validated.ok) {
      return { ok: false, error: validated.error };
    }
    return { ok: true, plugin: validated.plugin };
  } catch (err) {
    return {
      ok: false,
      error: `读取或解析插件包失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

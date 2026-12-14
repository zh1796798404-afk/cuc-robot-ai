import { BrowserWindow, dialog } from 'electron';
import fs from 'node:fs';
import * as XLSX from 'xlsx';
import type { ExportDataRequest, WebHarvesterPlugin } from '@shared/types';
import { validatePluginPackage } from '@shared/pluginSchema';

function sanitizeFilename(name: string): string {
  return (name || 'harvest-data')
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/\s+/g, '_')
    .slice(0, 60);
}

function escapeCsvCell(val: string): string {
  const s = val ?? '';
  if (/[",\r\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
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

  try {
    if (req.format === 'xlsx') {
      const sheetRows = req.rows.map((row) => {
        const obj: Record<string, string> = {};
        for (const col of req.columns) {
          obj[col.label] = row[col.key] ?? '';
        }
        return obj;
      });
      const ws = XLSX.utils.json_to_sheet(sheetRows);
      ws['!cols'] = req.columns.map((c) => ({
        wch: Math.min(50, Math.max(12, c.label.length * 2 + 8)),
      }));
      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, ws, '采集结果');
      XLSX.writeFile(wb, picked.filePath);
    } else if (req.format === 'csv') {
      const header = req.columns.map((c) => escapeCsvCell(c.label)).join(',');
      const lines = req.rows.map((row) =>
        req.columns.map((c) => escapeCsvCell(row[c.key] ?? '')).join(',')
      );
      // UTF-8 BOM for clean Chinese display in Excel on macOS/Windows
      fs.writeFileSync(picked.filePath, `\uFEFF${[header, ...lines].join('\r\n')}`, 'utf-8');
    } else if (req.format === 'markdown') {
      fs.writeFileSync(picked.filePath, buildMarkdownFromTable(req), 'utf-8');
    } else {
      const payload = req.article
        ? { article: req.article }
        : { title: req.title, total: req.rows.length, columns: req.columns, rows: req.rows };
      fs.writeFileSync(picked.filePath, JSON.stringify(payload, null, 2), 'utf-8');
    }

    return { ok: true, filePath: picked.filePath };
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
    fs.writeFileSync(picked.filePath, JSON.stringify(shareable, null, 2), 'utf-8');
    return { ok: true, filePath: picked.filePath };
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

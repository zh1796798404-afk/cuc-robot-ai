import type { PluginRowFilter } from '@shared/types';

export function formatLocalDateYMD(date: Date = new Date()): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

const MONTH_NAME_MAP: Record<string, number> = {
  jan: 1,
  january: 1,
  feb: 2,
  february: 2,
  mar: 3,
  march: 3,
  apr: 4,
  april: 4,
  may: 5,
  jun: 6,
  june: 6,
  jul: 7,
  july: 7,
  aug: 8,
  august: 8,
  sep: 9,
  sept: 9,
  september: 9,
  oct: 10,
  october: 10,
  nov: 11,
  november: 11,
  dec: 12,
  december: 12,
};

interface ParsedDateHit {
  year?: number;
  month: number;
  day: number;
  isToday: boolean;
}

function extractExplicitDates(text: string, todayY: number, todayM: number, todayD: number): ParsedDateHit[] {
  const hits: ParsedDateHit[] = [];

  // 1. YYYY-MM-DD / YYYY/MM/DD / YYYY.MM.DD / YYYY年M月D日
  const ymdRe = /(20[2-3]\d)\s*[-/.年]\s*(1[0-2]|0?[1-9])\s*[-/.月]\s*(3[01]|[12]\d|0?[1-9])(?!\d)\s*[日号]?/g;
  for (const m of text.matchAll(ymdRe)) {
    const year = Number(m[1]);
    const month = Number(m[2]);
    const day = Number(m[3]);
    hits.push({
      year,
      month,
      day,
      isToday: year === todayY && month === todayM && day === todayD,
    });
  }

  // 2. Compact 8-digit date e.g. story20261214 or /20261214/
  const compactRe = /(?:^|[^\d])(20[2-3]\d)(1[0-2]|0[1-9])(3[01]|[12]\d|0[1-9])(?!\d)/g;
  for (const m of text.matchAll(compactRe)) {
    const year = Number(m[1]);
    const month = Number(m[2]);
    const day = Number(m[3]);
    hits.push({
      year,
      month,
      day,
      isToday: year === todayY && month === todayM && day === todayD,
    });
  }

  // 3. Chinese M月D日 (without year, skip if preceded by 年)
  const cnMdRe = /(?<!年\s*)(?:^|[^\d])(1[0-2]|0?[1-9])\s*月\s*(3[01]|[12]\d|0?[1-9])(?!\d)\s*[日号]/g;
  for (const m of text.matchAll(cnMdRe)) {
    const month = Number(m[1]);
    const day = Number(m[2]);
    hits.push({
      month,
      day,
      isToday: month === todayM && day === todayD,
    });
  }

  // 4. English dates: "Dec 14, 2026" / "14 Dec 2026" / "Dec 14"
  const enMdYRe = /\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+(3[01]|[12]\d|0?[1-9])(?:st|nd|rd|th)?(?!\d)(?:,?\s*(20[2-3]\d))?\b/gi;
  for (const m of text.matchAll(enMdYRe)) {
    const month = MONTH_NAME_MAP[m[1].toLowerCase()];
    const day = Number(m[2]);
    const year = m[3] ? Number(m[3]) : undefined;
    if (month) {
      hits.push({
        year,
        month,
        day,
        isToday: (year === undefined || year === todayY) && month === todayM && day === todayD,
      });
    }
  }

  const enDmYRe = /\b(3[01]|[12]\d|0?[1-9])\s+(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)(?:\s+(20[2-3]\d))?\b/gi;
  for (const m of text.matchAll(enDmYRe)) {
    const day = Number(m[1]);
    const month = MONTH_NAME_MAP[m[2].toLowerCase()];
    const year = m[3] ? Number(m[3]) : undefined;
    if (month) {
      hits.push({
        year,
        month,
        day,
        isToday: (year === undefined || year === todayY) && month === todayM && day === todayD,
      });
    }
  }

  // 5. Bare MM-DD or MM/DD (only if no full YYYY-MM-DD was already matched, to avoid double counting)
  if (hits.length === 0) {
    const bareMdRe = /(?:^|[^\d:/-])(1[0-2]|0?[1-9])[-/](3[01]|[12]\d|0?[1-9])(?!\d)(?:[^\d:/-]|$)/g;
    for (const m of text.matchAll(bareMdRe)) {
      const month = Number(m[1]);
      const day = Number(m[2]);
      hits.push({
        month,
        day,
        isToday: month === todayM && day === todayD,
      });
    }
  }

  return hits;
}

const NOT_TODAY_RELATIVE_RE =
  /昨天|前天|昨日|前日|\d+\s*天前|\d+\s*周前|\d+\s*个?月前|\d+\s*年前|\byesterday\b|\b\d+\s+days?\s+ago\b|\b\d+\s+weeks?\s+ago\b|\b\d+\s+months?\s+ago\b/i;

const TODAY_RELATIVE_RE =
  /今天|今日|刚刚|刚才|\d+\s*秒前|\d+\s*分钟前|\d+\s*小时前|\btoday\b|\bjust\s+now\b|\b\d+\s*(?:secs?|seconds?|mins?|minutes?|hrs?|hours?)\s+ago\b/i;

const BARE_TIME_RE = /(?:^|[^\d])([01]?\d|2[0-3]):[0-5]\d(?:[^\d]|$)/;

export function isTextToday(text: string, now: Date = new Date()): boolean {
  const clean = (text || '').trim();
  if (!clean) return false;

  // 1. Hard reject explicit non-today relative expressions
  if (NOT_TODAY_RELATIVE_RE.test(clean)) {
    return false;
  }

  const todayY = now.getFullYear();
  const todayM = now.getMonth() + 1;
  const todayD = now.getDate();

  // 2. Check explicit calendar dates (including YYYYMMDD inside URLs like story20261214)
  const explicitDates = extractExplicitDates(clean, todayY, todayM, todayD);
  if (explicitDates.length > 0) {
    return explicitDates.some((hit) => hit.isToday);
  }

  // 3. Relative today expressions
  if (TODAY_RELATIVE_RE.test(clean)) {
    return true;
  }

  // 4. Bare HH:mm time-only indicator (only when no explicit non-today date was present)
  if (BARE_TIME_RE.test(clean)) {
    return true;
  }

  return false;
}

function getFilterTargetText(row: Record<string, string>, field: string): string {
  const f = (field || '*').trim();
  if (f === '*' || !f) {
    return Object.values(row || {})
      .filter((v) => typeof v === 'string' && v.trim().length > 0)
      .join(' ');
  }
  if (Object.prototype.hasOwnProperty.call(row, f)) {
    return String(row[f] ?? '');
  }
  // Fault-tolerant fallback if filter references a slightly mismatched key name
  return Object.values(row || {})
    .filter((v) => typeof v === 'string' && v.trim().length > 0)
    .join(' ');
}

function splitKeywords(rawValue: string): string[] {
  return rawValue
    .split(/[|\s,;，；]+/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

/**
 * Pure local 0-Token declarative row filter.
 */
export function applyRowFilters(
  rows: Record<string, string>[],
  rowFilters?: PluginRowFilter[],
  now: Date = new Date()
): Record<string, string>[] {
  if (!Array.isArray(rowFilters) || rowFilters.length === 0) {
    return rows;
  }

  return rows.filter((row) => {
    for (const filter of rowFilters) {
      if (!filter || !filter.operator) continue;
      const op = String(filter.operator).trim().toLowerCase();
      const target = getFilterTargetText(row, filter.field);
      const targetLower = target.toLowerCase();

      if (op === 'not_empty') {
        if (!target.trim()) return false;
      } else if (op === 'includes' || op === 'contains') {
        const rawVal = (filter.value || '').trim();
        if (!rawVal) continue;
        const fullLower = rawVal.toLowerCase();
        if (targetLower.includes(fullLower)) continue;
        const tokens = splitKeywords(rawVal);
        if (tokens.length > 0 && !tokens.some((tok) => targetLower.includes(tok))) {
          return false;
        }
      } else if (op === 'not_includes' || op === 'not_contains') {
        const rawVal = (filter.value || '').trim();
        if (!rawVal) continue;
        const tokens = splitKeywords(rawVal);
        if (tokens.some((tok) => targetLower.includes(tok))) {
          return false;
        }
      } else if (op === 'equals') {
        const rawVal = (filter.value || '').trim();
        if (!rawVal) continue;
        if (target.trim().toLowerCase() !== rawVal.toLowerCase()) return false;
      } else if (op === 'regex') {
        const pattern = (filter.value || '').trim();
        if (!pattern) continue;
        try {
          if (!new RegExp(pattern, 'i').test(target)) {
            return false;
          }
        } catch {
          // Ignore invalid regex defensively
        }
      } else if (op === 'is_today') {
        // When filtering a specific time field, also cross-check URL dates in the same row
        // so yesterday's item with bare "23:40" + ".../story20261213-..." is accurately rejected!
        if (filter.field && filter.field !== '*') {
          const fieldVal = getFilterTargetText(row, filter.field);
          if (!fieldVal.trim()) {
            const fullRowText = getFilterTargetText(row, '*');
            if (!isTextToday(fullRowText, now)) return false;
          } else {
            const combined = `${fieldVal} ${Object.values(row)
              .filter((v) => typeof v === 'string' && /https?:\/\//i.test(v))
              .join(' ')}`;
            if (!isTextToday(combined, now)) return false;
          }
        } else {
          if (!isTextToday(target, now)) return false;
        }
      }
    }
    return true;
  });
}

/**
 * Unified Published DateTime Normalizer (Precision-First Graceful Fallback)
 *
 * Normalizes heterogeneous web date/time strings into consistent local ISO-like formats:
 *   Tier 5 (second): YYYY-MM-DD HH:mm:ss
 *   Tier 4 (minute): YYYY-MM-DD HH:mm
 *   Tier 3 (day):    YYYY-MM-DD
 *   Tier 2 (month):  YYYY-MM
 *   Tier 1 (year):   YYYY
 *   Tier 0 (raw):    unparseable text kept cleanly trimmed
 */

export type DatePrecisionTier = 0 | 1 | 2 | 3 | 4 | 5;

export interface NormalizedDateResult {
  formatted: string;
  precision: DatePrecisionTier;
}

const pad2 = (n: number): string => String(Math.floor(Math.abs(n))).padStart(2, '0');

function formatLocal(d: Date, precision: Exclude<DatePrecisionTier, 0>): string {
  const y = d.getFullYear();
  if (!Number.isFinite(y) || y < 1990 || y > 2100) return '';
  const m = pad2(d.getMonth() + 1);
  const day = pad2(d.getDate());
  const hh = pad2(d.getHours());
  const mm = pad2(d.getMinutes());
  const ss = pad2(d.getSeconds());

  if (precision === 5) return `${y}-${m}-${day} ${hh}:${mm}:${ss}`;
  if (precision === 4) return `${y}-${m}-${day} ${hh}:${mm}`;
  if (precision === 3) return `${y}-${m}-${day}`;
  if (precision === 2) return `${y}-${m}`;
  return `${y}`;
}

function isValidYmd(y: number, m: number, d: number): boolean {
  if (y < 1990 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(y, m - 1, d);
  return dt.getFullYear() === y && dt.getMonth() === m - 1 && dt.getDate() === d;
}

function isValidHms(h: number, mi: number, s = 0): boolean {
  return h >= 0 && h <= 23 && mi >= 0 && mi <= 59 && s >= 0 && s <= 59;
}

const EN_MONTHS: Record<string, number> = {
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

/**
 * Clean common noisy prefixes/suffixes around web timestamps (e.g., "发布时间：", "编辑于", IP location "北京", "Published ... Updated ...").
 */
function preprocessRawDateText(raw: string): string {
  let s = String(raw || '')
    .replace(/\u00a0/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!s) return '';

  // When a page concatenates "Published 6 hours agoUpdated 2 hours ago" or "发布于... 更新于...", prefer the first (published) segment
  const updatedSplit = s.split(/(?:\bUpdated\b|更新于|最后更新|修改于|编辑于)/i);
  if (updatedSplit.length > 1 && updatedSplit[0].trim().length >= 4) {
    s = updatedSplit[0].trim();
  }

  // Strip common labels
  s = s
    .replace(
      /^(?:发布时间|发表时间|发稿时间|发布于|发表于|发布日期|时间|日期|编辑于|更新于|Published(?:\s+on)?|Posted(?:\s+on)?|Date)\s*[:：]?\s*/i,
      ''
    )
    .trim();

  // Strip trailing IP location / source tags commonly seen on Xiaohongshu/Weibo (e.g. "昨天 21:12 北京", "08-03 浙江", "12-16 IP属地：北京")
  // NEVER strip Chinese relative time units like "天前", "周前", "个月前", "小时前", "分钟前"!
  s = s
    .replace(
      /\s+(?:IP\s*属地\s*[:：]?\s*\S+|来自\s*\S+|(?:北京|上海|天津|重庆|河北|山西|辽宁|吉林|黑龙江|江苏|浙江|安徽|福建|江西|山东|河南|湖北|湖南|广东|海南|四川|贵州|云南|陕西|甘肃|青海|台湾|内蒙古|广西|西藏|宁夏|新疆|香港|澳门|中国香港|中国澳门|中国台湾|美国|英国|日本|韩国|新加坡|加拿大|澳大利亚|德国|法国)(?:省|市)?)$/i,
      ''
    )
    .trim();
  return s;
}

/**
 * Extract a calendar date hint from an article URL when the page lacks a reliable timestamp.
 * Examples: /20261214/, /2026-12-14/, /2026/12/14/, story20261214, _20261214_
 */
export function extractDateFromUrl(url?: string): NormalizedDateResult | null {
  if (!url) return null;
  const s = String(url);
  // /YYYY/MM/DD or YYYY-MM-DD or YYYY_MM_DD (2-digit alternatives FIRST to prevent partial-digit matching!)
  const sepMatch = s.match(/(?:^|[^0-9])(20[0-3]\d)[/_-](1[0-2]|0?[1-9])[/_-](3[01]|[12]\d|0?[1-9])(?:[^0-9]|$)/);
  if (sepMatch) {
    const y = Number(sepMatch[1]);
    const m = Number(sepMatch[2]);
    const d = Number(sepMatch[3]);
    if (isValidYmd(y, m, d)) {
      return { formatted: `${y}-${pad2(m)}-${pad2(d)}`, precision: 3 };
    }
  }
  // /YYYY/MMDD/ (common in Chinese university/gov CMS & blogs, e.g. /2023/0726/...)
  const yearMdMatch = s.match(/(?:^|[^0-9])(20[0-3]\d)[/_-](1[0-2]|0[1-9])(3[01]|[12]\d|0[1-9])(?:[^0-9]|$)/);
  if (yearMdMatch) {
    const y = Number(yearMdMatch[1]);
    const m = Number(yearMdMatch[2]);
    const d = Number(yearMdMatch[3]);
    if (isValidYmd(y, m, d)) {
      return { formatted: `${y}-${pad2(m)}-${pad2(d)}`, precision: 3 };
    }
  }
  // /YYYYMMDD/ or storyYYYYMMDD
  const compactMatch = s.match(/(?:^|[^0-9])(20[0-3]\d)(1[0-2]|0[1-9])(3[01]|[12]\d|0[1-9])(?:[^0-9]|$)/);
  if (compactMatch) {
    const y = Number(compactMatch[1]);
    const m = Number(compactMatch[2]);
    const d = Number(compactMatch[3]);
    if (isValidYmd(y, m, d)) {
      return { formatted: `${y}-${pad2(m)}-${pad2(d)}`, precision: 3 };
    }
  }
  return null;
}

/**
 * Parse and normalize any raw date/time string into unified local YYYY-MM-DD[ HH:mm[:ss]] format.
 */
export function normalizeDateTime(raw?: string, nowInput?: Date): NormalizedDateResult {
  const rawStr = String(raw || '');
  const original = rawStr.replace(/\s+/g, ' ').trim();
  if (!original) return { formatted: '', precision: 0 };

  const now = nowInput || new Date();
  const s = preprocessRawDateText(original);
  if (!s) return { formatted: original, precision: 0 };

  // 1. Pure Unix timestamp (10-digit seconds or 13-digit ms)
  if (/^\d{10}$/.test(s)) {
    const dt = new Date(Number(s) * 1000);
    const out = formatLocal(dt, 5);
    if (out) return { formatted: out, precision: 5 };
  }
  if (/^\d{13}$/.test(s)) {
    const dt = new Date(Number(s));
    const out = formatLocal(dt, 5);
    if (out) return { formatted: out, precision: 5 };
  }

  // 2. ISO 8601 with explicit timezone (Z or +/-HH:MM) -> convert accurately to local time!
  const isoTzMatch = s.match(
    /(19\d{2}|20\d{2})[-/](1[0-2]|0?[1-9])[-/](3[01]|[12]\d|0?[1-9])[T\s](\d{1,2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?\s*(Z|[+-]\d{2}:?\d{2})/i
  );
  if (isoTzMatch) {
    const hasSeconds = Boolean(isoTzMatch[6]);
    const tzNorm = isoTzMatch[7].toUpperCase() === 'Z'
      ? 'Z'
      : isoTzMatch[7].includes(':')
        ? isoTzMatch[7]
        : `${isoTzMatch[7].slice(0, 3)}:${isoTzMatch[7].slice(3)}`;
    const isoStr = `${isoTzMatch[1]}-${pad2(Number(isoTzMatch[2]))}-${pad2(Number(isoTzMatch[3]))}T${pad2(Number(isoTzMatch[4]))}:${isoTzMatch[5]}:${isoTzMatch[6] || '00'}${tzNorm}`;
    const dt = new Date(isoStr);
    if (!Number.isNaN(dt.getTime())) {
      const precision: DatePrecisionTier = hasSeconds ? 5 : 4;
      const out = formatLocal(dt, precision);
      if (out) return { formatted: out, precision };
    }
  }

  // 3. Full numeric / Chinese date with optional clock: YYYY[-/.年]MM[-/.月]DD[日] [HH:mm[:ss]]
  // Note: 2-digit alternatives (1[0-2] and 3[01]|[12]\d) MUST precede 1-digit (0?[1-9])!
  const fullYmdMatch = s.match(
    /(19\d{2}|20\d{2})\s*[-/.年]\s*(1[0-2]|0?[1-9])\s*[-/.月]\s*(3[01]|[12]\d|0?[1-9])日?(?:[T\s,]+(\d{1,2})\s*[:：时点]\s*(\d{1,2})(?:\s*[:：分]\s*(\d{1,2}))?)?/
  );
  if (fullYmdMatch) {
    const y = Number(fullYmdMatch[1]);
    const m = Number(fullYmdMatch[2]);
    const d = Number(fullYmdMatch[3]);
    if (isValidYmd(y, m, d)) {
      if (fullYmdMatch[4] !== undefined && fullYmdMatch[5] !== undefined) {
        const hh = Number(fullYmdMatch[4]);
        const mm = Number(fullYmdMatch[5]);
        const ss = fullYmdMatch[6] !== undefined ? Number(fullYmdMatch[6]) : undefined;
        if (isValidHms(hh, mm, ss ?? 0)) {
          if (ss !== undefined) {
            return {
              formatted: `${y}-${pad2(m)}-${pad2(d)} ${pad2(hh)}:${pad2(mm)}:${pad2(ss)}`,
              precision: 5,
            };
          }
          return {
            formatted: `${y}-${pad2(m)}-${pad2(d)} ${pad2(hh)}:${pad2(mm)}`,
            precision: 4,
          };
        }
      }
      return { formatted: `${y}-${pad2(m)}-${pad2(d)}`, precision: 3 };
    }
  }

  // 4. English named month dates: "Dec 14, 2026 18:28:30 UTC", "14 Dec 2026", "December 14, 2026, 2:30 PM"
  const enMonthFirst = s.match(
    /\b(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t|tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(19\d{2}|20\d{2})(?:[\s,]+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?)?(?:\s*(UTC|GMT))?/i
  );
  if (enMonthFirst) {
    const m = EN_MONTHS[enMonthFirst[1].toLowerCase()];
    const d = Number(enMonthFirst[2]);
    const y = Number(enMonthFirst[3]);
    if (m && isValidYmd(y, m, d)) {
      if (enMonthFirst[4] !== undefined && enMonthFirst[5] !== undefined) {
        let hh = Number(enMonthFirst[4]);
        const mm = Number(enMonthFirst[5]);
        const ss = enMonthFirst[6] !== undefined ? Number(enMonthFirst[6]) : undefined;
        const ampm = enMonthFirst[7]?.toUpperCase();
        if (ampm === 'PM' && hh < 12) hh += 12;
        if (ampm === 'AM' && hh === 12) hh = 0;
        if (isValidHms(hh, mm, ss ?? 0)) {
          if (enMonthFirst[8]) {
            const utc = new Date(Date.UTC(y, m - 1, d, hh, mm, ss ?? 0));
            const precision: DatePrecisionTier = ss !== undefined ? 5 : 4;
            return { formatted: formatLocal(utc, precision), precision };
          }
          return ss !== undefined
            ? { formatted: `${y}-${pad2(m)}-${pad2(d)} ${pad2(hh)}:${pad2(mm)}:${pad2(ss)}`, precision: 5 }
            : { formatted: `${y}-${pad2(m)}-${pad2(d)} ${pad2(hh)}:${pad2(mm)}`, precision: 4 };
        }
      }
      return { formatted: `${y}-${pad2(m)}-${pad2(d)}`, precision: 3 };
    }
  }

  const enDayFirst = s.match(
    /\b(\d{1,2})(?:st|nd|rd|th)?\s+(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t|tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\.?,?\s+(19\d{2}|20\d{2})(?:[\s,]+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?)?(?:\s*(UTC|GMT))?/i
  );
  if (enDayFirst) {
    const d = Number(enDayFirst[1]);
    const m = EN_MONTHS[enDayFirst[2].toLowerCase()];
    const y = Number(enDayFirst[3]);
    if (m && isValidYmd(y, m, d)) {
      if (enDayFirst[4] !== undefined && enDayFirst[5] !== undefined) {
        let hh = Number(enDayFirst[4]);
        const mm = Number(enDayFirst[5]);
        const ss = enDayFirst[6] !== undefined ? Number(enDayFirst[6]) : undefined;
        const ampm = enDayFirst[7]?.toUpperCase();
        if (ampm === 'PM' && hh < 12) hh += 12;
        if (ampm === 'AM' && hh === 12) hh = 0;
        if (isValidHms(hh, mm, ss ?? 0)) {
          if (enDayFirst[8]) {
            const utc = new Date(Date.UTC(y, m - 1, d, hh, mm, ss ?? 0));
            const precision: DatePrecisionTier = ss !== undefined ? 5 : 4;
            return { formatted: formatLocal(utc, precision), precision };
          }
          return ss !== undefined
            ? { formatted: `${y}-${pad2(m)}-${pad2(d)} ${pad2(hh)}:${pad2(mm)}:${pad2(ss)}`, precision: 5 }
            : { formatted: `${y}-${pad2(m)}-${pad2(d)} ${pad2(hh)}:${pad2(mm)}`, precision: 4 };
        }
      }
      return { formatted: `${y}-${pad2(m)}-${pad2(d)}`, precision: 3 };
    }
  }

  // 5. Chinese relative day words: 今天 / 昨天 / 前天 + optional clock (e.g. "昨天 20:55", "前天12:44")
  const cnDayRel = s.match(
    /(今天|今日|昨天|昨日|前天|前日)\s*(?:(\d{1,2})\s*[:：]\s*(\d{2})(?:\s*[:：]\s*(\d{2}))?)?/
  );
  if (cnDayRel) {
    const offset =
      cnDayRel[1].startsWith('今') ? 0 : cnDayRel[1].startsWith('昨') ? -1 : -2;
    const dt = new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset);
    if (cnDayRel[2] !== undefined && cnDayRel[3] !== undefined) {
      const hh = Number(cnDayRel[2]);
      const mm = Number(cnDayRel[3]);
      const ss = cnDayRel[4] !== undefined ? Number(cnDayRel[4]) : undefined;
      if (isValidHms(hh, mm, ss ?? 0)) {
        dt.setHours(hh, mm, ss ?? 0, 0);
        const precision: DatePrecisionTier = ss !== undefined ? 5 : 4;
        return { formatted: formatLocal(dt, precision), precision };
      }
    }
    return { formatted: formatLocal(dt, 3), precision: 3 };
  }

  // 6. Relative offsets (Chinese simplified/traditional & English): 刚刚 / 秒前 / 分钟前 / 小时前 / 天前 / 周前 / 个月前 / 年前
  if (/^(?:刚刚|刚才|just\s+now|moments?\s+ago)$/i.test(s)) {
    return { formatted: formatLocal(now, 5), precision: 5 };
  }

  const relSec = s.match(/(?:^|\b)(\d+)\s*(?:秒钟?前|sec(?:ond)?s?\s*ago|s\s*ago\b)/i);
  if (relSec) {
    const dt = new Date(now.getTime() - Number(relSec[1]) * 1000);
    return { formatted: formatLocal(dt, 5), precision: 5 };
  }

  const relMin = s.match(/(?:^|\b)(\d+)\s*(?:分钟前|分前|min(?:ute)?s?\s*ago|m\s*ago\b)/i);
  if (relMin) {
    const dt = new Date(now.getTime() - Number(relMin[1]) * 60_000);
    return { formatted: formatLocal(dt, 4), precision: 4 };
  }

  const relHour = s.match(/(?:^|\b)(\d+)\s*(?:个?小时前|小時前|hr?s?\s*ago\b|hours?\s*ago\b|h\s*ago\b)/i);
  if (relHour) {
    const dt = new Date(now.getTime() - Number(relHour[1]) * 3_600_000);
    return { formatted: formatLocal(dt, 4), precision: 4 };
  }

  const relDay = s.match(/(?:^|\b)(\d+)\s*(?:天前|日前|days?\s*ago\b|d\s*ago\b)/i);
  if (relDay) {
    const dt = new Date(now.getFullYear(), now.getMonth(), now.getDate() - Number(relDay[1]));
    return { formatted: formatLocal(dt, 3), precision: 3 };
  }

  const relWeek = s.match(/(?:^|\b)(\d+)\s*(?:个?周前|週前|星期前|weeks?\s*ago\b|w\s*ago\b)/i);
  if (relWeek) {
    const dt = new Date(now.getFullYear(), now.getMonth(), now.getDate() - Number(relWeek[1]) * 7);
    return { formatted: formatLocal(dt, 3), precision: 3 };
  }

  const relMonth = s.match(/(?:^|\b)(\d+)\s*(?:[个個]?月前|months?\s*ago\b|mos?\s*ago\b)/i);
  if (relMonth) {
    const dt = new Date(now.getFullYear(), now.getMonth() - Number(relMonth[1]), 1);
    return { formatted: formatLocal(dt, 2), precision: 2 };
  }

  const relYear = s.match(/(?:^|\b)(\d+)\s*(?:年前|years?\s*ago\b|yr?s?\s*ago\b)/i);
  if (relYear) {
    const y = now.getFullYear() - Number(relYear[1]);
    if (y >= 1990 && y <= 2100) return { formatted: String(y), precision: 1 };
  }

  if (/\byesterday\b/i.test(s)) {
    const dt = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
    return { formatted: formatLocal(dt, 3), precision: 3 };
  }
  if (/\btoday\b/i.test(s)) {
    return { formatted: formatLocal(now, 3), precision: 3 };
  }

  // 7. Month-Day without year: "08-03", "12月14日 18:30", "08/03 20:15"
  const mdMatch = s.match(
    /^(1[0-2]|0?[1-9])\s*[-/月]\s*(3[01]|[12]\d|0?[1-9])\s*日?(?:\s+(\d{1,2})\s*[:：]\s*(\d{2})(?:\s*[:：]\s*(\d{2}))?)?$/
  );
  if (mdMatch) {
    const m = Number(mdMatch[1]);
    const d = Number(mdMatch[2]);
    let y = now.getFullYear();
    const candidate = new Date(y, m - 1, d);
    // If MM-DD is more than 2 days in the future, it belongs to the previous year!
    if (candidate.getTime() - now.getTime() > 2 * 86_400_000) {
      y -= 1;
    }
    if (isValidYmd(y, m, d)) {
      if (mdMatch[3] !== undefined && mdMatch[4] !== undefined) {
        const hh = Number(mdMatch[3]);
        const mm = Number(mdMatch[4]);
        const ss = mdMatch[5] !== undefined ? Number(mdMatch[5]) : undefined;
        if (isValidHms(hh, mm, ss ?? 0)) {
          return ss !== undefined
            ? { formatted: `${y}-${pad2(m)}-${pad2(d)} ${pad2(hh)}:${pad2(mm)}:${pad2(ss)}`, precision: 5 }
            : { formatted: `${y}-${pad2(m)}-${pad2(d)} ${pad2(hh)}:${pad2(mm)}`, precision: 4 };
        }
      }
      return { formatted: `${y}-${pad2(m)}-${pad2(d)}`, precision: 3 };
    }
  }

  // 8. Pure Year-Month: "2026-11", "2026年11月"
  const ymMatch = s.match(/^(19\d{2}|20\d{2})\s*[-/.年]\s*(1[0-2]|0?[1-9])\s*月?$/);
  if (ymMatch) {
    return { formatted: `${ymMatch[1]}-${pad2(Number(ymMatch[2]))}`, precision: 2 };
  }

  // 9. Pure Year: "2026" or "2026年"
  const yMatch = s.match(/^(19\d{2}|20\d{2})\s*年?$/);
  if (yMatch) {
    return { formatted: yMatch[1], precision: 1 };
  }

  // 10. Clock-only time (e.g. "18:30", "09:15:20", or multiline "12:01\n新闻标题" on today's newsfeed)
  const firstLine = rawStr.split(/\r?\n/)[0]?.trim() || s;
  const clockSource = /^\d{1,2}:\d{2}(?::\d{2})?$/.test(firstLine) ? firstLine : s;
  const clockOnly = clockSource.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
  if (clockOnly) {
    const hh = Number(clockOnly[1]);
    const mm = Number(clockOnly[2]);
    const ss = clockOnly[3] !== undefined ? Number(clockOnly[3]) : undefined;
    if (isValidHms(hh, mm, ss ?? 0)) {
      const ymd = formatLocal(now, 3);
      return ss !== undefined
        ? { formatted: `${ymd} ${pad2(hh)}:${pad2(mm)}:${pad2(ss)}`, precision: 5 }
        : { formatted: `${ymd} ${pad2(hh)}:${pad2(mm)}`, precision: 4 };
    }
  }

  return { formatted: original, precision: 0 };
}

function extractClockOnlyMatch(raw?: string): { hh: number; mm: number; ss?: number } | null {
  const rawStr = String(raw || '');
  const trimmed = rawStr.replace(/\s+/g, ' ').trim();
  if (!trimmed) return null;
  const firstLine = rawStr.split(/\r?\n/)[0]?.trim() || trimmed;
  const clockSource = /^\d{1,2}:\d{2}(?::\d{2})?$/.test(firstLine)
    ? firstLine
    : preprocessRawDateText(trimmed);
  const m = clockSource.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
  if (!m) return null;
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  const ss = m[3] !== undefined ? Number(m[3]) : undefined;
  if (!isValidHms(hh, mm, ss ?? 0)) return null;
  return { hh, mm, ss };
}

const EXPLICIT_NOW_RE = /(?:刚刚|刚才|just\s+now|moments?\s+ago|\d+\s*(?:秒钟?前|sec(?:ond)?s?\s*ago|s\s*ago\b))/i;

function parseFormattedLocalDate(formatted?: string): Date | null {
  if (!formatted) return null;
  const m = formatted.match(/^(\d{4})-(\d{2})-(\d{2})(?:\s+(\d{2}):(\d{2})(?::(\d{2}))?)?$/);
  if (!m) return null;
  const dt = new Date(
    Number(m[1]),
    Number(m[2]) - 1,
    Number(m[3]),
    m[4] ? Number(m[4]) : 12,
    m[5] ? Number(m[5]) : 0,
    m[6] ? Number(m[6]) : 0
  );
  return Number.isNaN(dt.getTime()) ? null : dt;
}

/**
 * Detects SSR/SPA page-render clock timestamps (exact to the second, within ±120s of crawl time `now`)
 * that are NOT explicitly labeled "刚刚 / just now / N seconds ago".
 * Prevents fake current-clock <meta>/JSON-LD/header timestamps from overwriting real historical publish dates.
 */
export function isLikelyCrawlClockDate(
  raw?: string,
  formatted?: string,
  now = new Date()
): boolean {
  if (!formatted) return false;
  if (raw && EXPLICIT_NOW_RE.test(String(raw))) return false;
  if (!/^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}$/.test(formatted)) return false;
  const parsed = parseFormattedLocalDate(formatted);
  if (!parsed) return false;
  return Math.abs(now.getTime() - parsed.getTime()) <= 120_000;
}

/**
 * Select the most trustworthy, highest-precision publish date across explicit DOM selector,
 * structured metadata (JSON-LD / <meta> / <time datetime>), fallback text, and URL date hints.
 */
export function selectBestPublishDate(params: {
  explicit?: string;
  structured?: Array<string | undefined>;
  fallback?: Array<string | undefined>;
  url?: string;
  now?: Date;
}): NormalizedDateResult {
  const now = params.now || new Date();
  const fromUrl = extractDateFromUrl(params.url);

  const evalCandidate = (
    raw?: string
  ): { raw: string; norm: NormalizedDateResult; isClockNoise: boolean; absDiffMs: number } | null => {
    const clean = String(raw || '').replace(/\s+/g, ' ').trim();
    if (!clean || clean.length > 80) return null;
    let norm: NormalizedDateResult;
    if (fromUrl && fromUrl.precision === 3) {
      const clock = extractClockOnlyMatch(clean);
      if (clock) {
        norm =
          clock.ss !== undefined
            ? {
                formatted: `${fromUrl.formatted} ${pad2(clock.hh)}:${pad2(clock.mm)}:${pad2(clock.ss)}`,
                precision: 5,
              }
            : {
                formatted: `${fromUrl.formatted} ${pad2(clock.hh)}:${pad2(clock.mm)}`,
                precision: 4,
              };
      } else {
        norm = normalizeDateTime(clean, now);
      }
    } else {
      norm = normalizeDateTime(clean, now);
    }
    if (!norm.formatted || norm.precision <= 0) return null;
    const parsed = parseFormattedLocalDate(norm.formatted);
    const absDiffMs = parsed ? Math.abs(now.getTime() - parsed.getTime()) : Number.POSITIVE_INFINITY;
    return {
      raw: clean,
      norm,
      isClockNoise: isLikelyCrawlClockDate(clean, norm.formatted, now),
      absDiffMs,
    };
  };

  const explicitEval = evalCandidate(params.explicit);
  const structEvals = (params.structured || [])
    .map(evalCandidate)
    .filter((x): x is NonNullable<typeof x> => Boolean(x));
  const fallbackEvals = (params.fallback || [])
    .map(evalCandidate)
    .filter((x): x is NonNullable<typeof x> => Boolean(x));

  const nonNoisePool = [
    ...(explicitEval && !explicitEval.isClockNoise ? [explicitEval] : []),
    ...structEvals.filter((e) => !e.isClockNoise),
    ...fallbackEvals.filter((e) => !e.isClockNoise),
  ];

  // If explicit selector (e.g. .note-content span.date -> "昨天 13:22 北京") matched cleanly,
  // trust it as anchor: only upgrade to higher-precision structured metadata on the same publish window (±36h)
  if (explicitEval && !explicitEval.isClockNoise) {
    let best = explicitEval.norm;
    const anchorDt = parseFormattedLocalDate(best.formatted);
    for (const st of structEvals) {
      if (st.isClockNoise || st.norm.precision <= best.precision) continue;
      const stDt = parseFormattedLocalDate(st.norm.formatted);
      if (anchorDt && stDt) {
        const diffMs = Math.abs(stDt.getTime() - anchorDt.getTime());
        if (diffMs > 36 * 3_600_000) continue; // Disagrees with explicit visible date by >36h -> ignore stale/render meta!
      }
      best = st.norm;
    }
    return best;
  }

  // Otherwise pick the highest-precision non-clock-noise candidate (preferring structured over fallback on ties)
  if (nonNoisePool.length > 0) {
    let best = nonNoisePool[0].norm;
    for (let i = 1; i < nonNoisePool.length; i += 1) {
      const c = nonNoisePool[i].norm;
      if (c.precision > best.precision) {
        best = c;
      }
    }
    if (fromUrl && fromUrl.precision > best.precision) {
      best = fromUrl;
    }
    return best;
  }

  if (fromUrl && fromUrl.precision > 0) {
    return fromUrl;
  }

  // Last resort: trust an explicit selector match, or a structured/fallback timestamp older than 45s.
  // Never fabricate a publish time from an unverified SSR/SPA render-clock within ±45s of crawl time.
  if (explicitEval) {
    return explicitEval.norm;
  }
  const nonInstant = [...structEvals, ...fallbackEvals].find((e) => e.absDiffMs > 45_000);
  return nonInstant ? nonInstant.norm : { formatted: '', precision: 0 };
}

/**
 * Given an existing list-page date, a newly fetched detail-page date, and an optional article URL,
 * return the normalized timestamp with the HIGHEST precision (second > minute > day > month > year).
 */
export function pickHigherPrecisionDate(params: {
  existing?: string;
  incoming?: string;
  url?: string;
  now?: Date;
}): NormalizedDateResult {
  const now = params.now || new Date();
  const fromUrl = extractDateFromUrl(params.url);

  const normalizeWithUrlClockHint = (rawVal?: string): NormalizedDateResult => {
    if (fromUrl && fromUrl.precision === 3) {
      const clock = extractClockOnlyMatch(rawVal);
      if (clock) {
        return clock.ss !== undefined
          ? {
              formatted: `${fromUrl.formatted} ${pad2(clock.hh)}:${pad2(clock.mm)}:${pad2(clock.ss)}`,
              precision: 5,
            }
          : {
              formatted: `${fromUrl.formatted} ${pad2(clock.hh)}:${pad2(clock.mm)}`,
              precision: 4,
            };
      }
    }
    return normalizeDateTime(rawVal, now);
  };

  const cur = normalizeWithUrlClockHint(params.existing);
  const inc = normalizeWithUrlClockHint(params.incoming);

  const curIsNoise = isLikelyCrawlClockDate(params.existing, cur.formatted, now);
  const incIsNoise = isLikelyCrawlClockDate(params.incoming, inc.formatted, now);

  let best = cur;
  if (inc.formatted) {
    if (incIsNoise && cur.formatted && cur.precision >= 3 && !curIsNoise) {
      // Never let a fake SSR crawl-clock timestamp overwrite a genuine historical date!
      best = cur;
    } else if (curIsNoise && !incIsNoise && inc.precision >= 3) {
      best = inc;
    } else if (inc.precision > best.precision || (inc.precision === best.precision && !best.formatted)) {
      best = inc;
    } else if (inc.precision >= best.precision && inc.precision >= 4) {
      // Prefer detail page exact timestamp on same high precision tie
      best = inc;
    }
  }

  if (fromUrl && fromUrl.precision > best.precision) {
    best = fromUrl;
  }

  return best;
}

export function isDateColumnDef(col: { key: string; label: string }): boolean {
  const k = (col.key || '').trim();
  const l = (col.label || '').trim();
  if (/^(date|publishedAt|publishTime|publish_time|pub_time|pubDate|pub_date|create_time|created_at|time|发布时间|时间|日期)$/i.test(k)) {
    return true;
  }
  return /发布时间|发表时间|发稿时间|发布日期|时间|日期/i.test(l) && !/相对时间|耗时|时长/.test(l);
}

/**
 * Normalize all date/time columns in a list of extracted rows using unified local precision formatting.
 */
export function normalizeRowDateColumns(
  columns: Array<{ key: string; label: string }>,
  rows: Record<string, string>[],
  linkFieldKey?: string | null,
  now?: Date
): void {
  const dateCols = columns.filter(isDateColumnDef);
  if (dateCols.length === 0 || rows.length === 0) return;
  const refNow = now || new Date();
  for (const row of rows) {
    const rowUrl = linkFieldKey ? row[linkFieldKey] : undefined;
    for (const col of dateCols) {
      const raw = row[col.key];
      if (!raw || !String(raw).trim()) continue;
      const res = pickHigherPrecisionDate({ existing: raw, url: rowUrl, now: refNow });
      if (res.formatted && res.precision > 0) {
        row[col.key] = res.formatted;
      }
    }
  }
}

(() => {
  if (window.__CUC_ROBOT_BRIDGE_LOADED__) {
    return;
  }
  window.__CUC_ROBOT_BRIDGE_LOADED__ = true;

  const HIGHLIGHT_STYLE_ID = '__wh-highlight-style';
  const HIGHLIGHT_BADGE_ID = '__wh-highlight-badge';

  const IGNORE_CLASS_RE =
    /^(active|selected|current|hover|focus|open|opened|closed|show|shown|hide|hidden|visible|disabled|loading|loaded|first|last|odd|even|clearfix|ng-|v-|__wh|js-|is-|has-)/i;
  const HASH_CLASS_RE =
    /(^css-[a-z0-9]{4,}$|^sc-[a-z0-9]{5,}$|^_[a-z0-9]{6,}$|[0-9a-f]{7,}|\[|\]|\/|:)/i;
  const EXPAND_RE =
    /(展开全文|展开摘要|查看完整|显示全部|阅读全文|更多摘要|展开|show\s*more|read\s*more|view\s*more|expand|unfold)/i;

  const DEFAULT_NOISE_SELECTORS = [
    'script',
    'style',
    'noscript',
    'iframe',
    'svg',
    'template',
    'nav',
    'footer',
    'aside',
    '.ad',
    '.advertisement',
    '[class*="related"]',
    '[class*="recommend"]',
    '[class*="share"]',
    '[class*="social"]',
    '[class*="newsletter"]',
    '[class*="comment"]',
    'a[href*="facebook.com/sharer"]',
    'a[href*="twitter.com/intent"]',
    'a[href*="t.me/share"]',
    'a[href*="whatsapp.com/send"]',
    'a[href^="mailto:"]',
    '[role="complementary"]',
    '[aria-hidden="true"]',
  ];

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function randomBetween(min, max) {
    const lo = Math.max(100, Math.min(min, max));
    const hi = Math.max(lo, max);
    return Math.floor(lo + Math.random() * (hi - lo + 1));
  }

  function formatLocalDateYMD(date = new Date()) {
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, '0');
    const d = String(date.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }

  function cssEscape(str) {
    if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
      return CSS.escape(String(str));
    }
    return String(str).replace(/[^a-zA-Z0-9_-]/g, '\\$&');
  }

  function isVisible(el, minSize = 0) {
    if (!el || !(el instanceof Element)) return false;
    const style = window.getComputedStyle(el);
    if (
      !style ||
      style.display === 'none' ||
      style.visibility === 'hidden' ||
      parseFloat(style.opacity || '1') === 0
    ) {
      return false;
    }
    const rect = el.getBoundingClientRect();
    return minSize > 0
      ? rect.width >= minSize && rect.height >= minSize
      : rect.width > 0 && rect.height > 0;
  }

  function stableClasses(el, maxCount = 3) {
    if (!el || !el.classList) return [];
    const out = [];
    for (const cls of Array.from(el.classList)) {
      if (!cls || cls.length > 36) continue;
      if (IGNORE_CLASS_RE.test(cls)) continue;
      if (HASH_CLASS_RE.test(cls)) continue;
      if (/^[a-z]{1,2}-[0-9]+$/.test(cls)) continue;
      out.push(cls);
      if (out.length >= maxCount) break;
    }
    return out;
  }

  function isStableId(id) {
    if (!id || id.length > 40) return false;
    if (/[0-9]{5,}/.test(id)) return false;
    if (/^(ember|react|vue|radix|mui|headlessui|rc-)/i.test(id)) return false;
    return /^[a-zA-Z][a-zA-Z0-9_-]*$/.test(id);
  }

  function safeQuery(sel, root = document) {
    if (!sel || typeof sel !== 'string' || !sel.trim()) return null;
    try {
      return root.querySelector(sel.trim());
    } catch {
      return null;
    }
  }

  function safeQueryAll(sel, root = document) {
    if (!sel || typeof sel !== 'string' || !sel.trim()) return [];
    try {
      return Array.from(root.querySelectorAll(sel.trim()));
    } catch {
      return [];
    }
  }

  function isInShadowDom(el) {
    try {
      return Boolean(
        el && typeof el.getRootNode === 'function' && el.getRootNode() instanceof ShadowRoot
      );
    } catch {
      return false;
    }
  }

  function getParentOrHost(node) {
    if (!node) return null;
    if (node.parentElement) return node.parentElement;
    if (typeof node.getRootNode === 'function') {
      const root = node.getRootNode();
      if (root instanceof ShadowRoot && root.host) {
        return root.host;
      }
    }
    return null;
  }

  function queryAllDeep(root, selector, maxNodes = 800) {
    if (!root || !selector || typeof selector !== 'string' || !selector.trim()) return [];
    const trimmed = selector.trim();
    const out = [];
    const seen = new Set();
    const visitedRoots = new Set();

    const walkRoot = (curRoot, depth) => {
      if (!curRoot || depth > 8 || out.length >= maxNodes || visitedRoots.has(curRoot)) return;
      visitedRoots.add(curRoot);

      try {
        const matched = curRoot.querySelectorAll(trimmed);
        for (const el of matched) {
          if (out.length >= maxNodes) break;
          if (!seen.has(el)) {
            seen.add(el);
            out.push(el);
          }
        }
      } catch {
        // Ignore invalid selector
      }

      if (out.length >= maxNodes) return;

      try {
        const allDescendants = curRoot.querySelectorAll('*');
        const limit = Math.min(allDescendants.length, 3200);
        for (let i = 0; i < limit; i++) {
          if (out.length >= maxNodes) break;
          const node = allDescendants[i];
          if (node && node.shadowRoot) {
            walkRoot(node.shadowRoot, depth + 1);
          }
        }
      } catch {
        // Ignore traversal error
      }
    };

    walkRoot(root, 0);
    if (root instanceof Element && root.shadowRoot && out.length < maxNodes) {
      walkRoot(root.shadowRoot, 1);
    }
    return out;
  }

  function queryOneDeep(root, selector) {
    const res = queryAllDeep(root, selector, 1);
    return res.length > 0 ? res[0] : null;
  }

  function collectAllElementsDeep(root = document, maxNodes = 4500) {
    const out = [];
    const visitedRoots = new Set();

    const walk = (curRoot, depth) => {
      if (!curRoot || depth > 8 || out.length >= maxNodes || visitedRoots.has(curRoot)) return;
      visitedRoots.add(curRoot);
      let list;
      try {
        list = curRoot.querySelectorAll('*');
      } catch {
        return;
      }
      for (let i = 0; i < list.length && out.length < maxNodes; i++) {
        const el = list[i];
        out.push(el);
        if (el.shadowRoot && out.length < maxNodes) {
          walk(el.shadowRoot, depth + 1);
        }
      }
    };

    walk(root, 0);
    if (root instanceof Element && root.shadowRoot && out.length < maxNodes) {
      walk(root.shadowRoot, 1);
    }
    return out;
  }

  function getDeepText(el) {
    if (!el) return '';
    const direct = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
    if (direct || !el.shadowRoot) return direct;
    try {
      return (el.shadowRoot.textContent || '').replace(/\s+/g, ' ').trim();
    } catch {
      return '';
    }
  }

  function buildSelectorForAnyNode(el, options = {}) {
    if (!el || !(el instanceof Element)) return '';
    const root = typeof el.getRootNode === 'function' ? el.getRootNode() : document;
    const queryRoot = root && typeof root.querySelectorAll === 'function' ? root : document;
    const tag = el.tagName.toLowerCase();
    if (options.rejectRoot && (tag === 'body' || tag === 'html')) {
      return undefined;
    }
    if (isStableId(el.id)) {
      const sel = '#' + cssEscape(el.id);
      if (safeQueryAll(sel, queryRoot).length === 1) return sel;
    }
    const testId = el.getAttribute('data-testid') || el.getAttribute('data-qa');
    if (testId && !options.skipTestId) {
      const sel = tag + '[data-testid="' + testId.replace(/"/g, '\\"') + '"]';
      if (safeQueryAll(sel, queryRoot).length === 1) return sel;
    }
    const classes = stableClasses(el, options.maxClasses || 2);
    if (classes.length > 0) {
      const sel = tag + '.' + classes.map(cssEscape).join('.');
      if (safeQueryAll(sel, queryRoot).length === 1) return sel;
    }
    const parts = [];
    let cur = el;
    let depth = 0;
    while (cur && cur.nodeType === 1 && depth < 4) {
      const cTag = cur.tagName.toLowerCase();
      if (cTag === 'body' || cTag === 'html') break;
      if (isStableId(cur.id)) {
        parts.unshift('#' + cssEscape(cur.id));
        const joined = parts.join(' > ');
        if (safeQueryAll(joined, queryRoot).length === 1) return joined;
      }
      const cClasses = stableClasses(cur, 2);
      parts.unshift(cTag + (cClasses.length ? '.' + cClasses.map(cssEscape).join('.') : ''));
      const candidate = parts.join(' > ');
      if (safeQueryAll(candidate, queryRoot).length === 1) return candidate;
      cur = cur.parentElement;
      depth++;
    }
    return parts.join(' > ') || tag;
  }

  function findScrollableAncestorDeep(el) {
    let cur = getParentOrHost(el);
    let depth = 0;
    while (cur && cur !== document.body && cur !== document.documentElement && depth < 12) {
      if (isScrollableEl(cur, 160, 120, 24)) {
        return cur;
      }
      cur = getParentOrHost(cur);
      depth++;
    }
    return null;
  }

  function discoverChildRepeatedSelectors(containerEl) {
    if (!containerEl || !(containerEl instanceof Element)) return [];
    const descendants = collectAllElementsDeep(containerEl, 900);
    const groupMap = new Map();

    for (const el of descendants) {
      if (el === containerEl) continue;
      if (el.id && el.id.startsWith('__wh-')) continue;
      const tag = el.tagName.toLowerCase();
      if (!['li', 'tr', 'article', 'section', 'div'].includes(tag) && !tag.includes('-')) {
        continue;
      }
      if (!isVisible(el)) continue;
      const txt = getDeepText(el);
      if (txt.length < 4) continue;

      const classes = stableClasses(el, 2);
      let sel = '';
      if (classes.length > 0) {
        sel = tag + '.' + classes.map(cssEscape).join('.');
      } else if (tag.includes('-')) {
        sel = tag;
      } else {
        const parent = el.parentElement;
        if (parent && parent !== document.body) {
          const pTag = parent.tagName.toLowerCase();
          const pCls = stableClasses(parent, 1);
          if (isStableId(parent.id)) {
            sel = '#' + cssEscape(parent.id) + ' > ' + tag;
          } else if (pCls.length > 0) {
            sel = pTag + '.' + cssEscape(pCls[0]) + ' > ' + tag;
          }
        }
      }
      if (!sel || sel === 'div' || sel === 'span') continue;
      if (!groupMap.has(sel)) groupMap.set(sel, []);
      groupMap.get(sel).push({ el, txt });
    }

    const ranked = [];
    for (const [selector, items] of groupMap.entries()) {
      if (items.length < 2 || items.length > 250) continue;
      const sample = items.slice(0, 3);
      const avgLen = sample.reduce((acc, it) => acc + it.txt.length, 0) / sample.length;
      if (avgLen < 6) continue;
      const score = Math.min(items.length, 40) * 4 + Math.min(avgLen, 200) * 0.25;
      ranked.push({
        score,
        selector,
        count: items.length,
        sampleText: sample[0].txt.slice(0, 160),
      });
    }

    ranked.sort((a, b) => b.score - a.score);
    return ranked.slice(0, 6).map(({ score: _s, ...rest }) => rest);
  }

  function findByUid(uid) {
    if (!uid || typeof uid !== 'string') return null;
    const nodes = document.querySelectorAll('[data-wh-uid]');
    for (const el of nodes) {
      if (el.getAttribute('data-wh-uid') === uid) {
        return el;
      }
    }
    return null;
  }

  function buildUniqueSelector(el, options = {}) {
    if (!el || !(el instanceof Element)) return '';
    const tag = el.tagName.toLowerCase();
    if (options.rejectRoot && (tag === 'body' || tag === 'html')) {
      return undefined;
    }
    if (isStableId(el.id)) {
      const sel = '#' + cssEscape(el.id);
      if (safeQueryAll(sel).length === 1) return sel;
    }
    if (options.checkItemprop && el.getAttribute('itemprop') === 'articleBody') {
      return '[itemprop="articleBody"]';
    }
    const testId = el.getAttribute('data-testid') || el.getAttribute('data-qa');
    if (testId && !options.skipTestId) {
      const sel = tag + '[data-testid="' + testId.replace(/"/g, '\\"') + '"]';
      if (safeQueryAll(sel).length === 1) return sel;
    }
    if (options.checkRelNext) {
      const rel = el.getAttribute('rel');
      if (rel === 'next' && tag === 'a') {
        if (safeQueryAll('a[rel="next"]').length === 1) return 'a[rel="next"]';
      }
    }
    if (options.checkAriaLabel) {
      const aria = el.getAttribute('aria-label');
      if (aria && aria.length <= 30) {
        const sel = tag + '[aria-label="' + aria.replace(/"/g, '\\"') + '"]';
        if (safeQueryAll(sel).length === 1) return sel;
      }
    }
    const classes = stableClasses(el, options.maxClasses || 2);
    if (classes.length > 0) {
      const sel = tag + '.' + classes.map(cssEscape).join('.');
      if (safeQueryAll(sel).length === 1) return sel;
    }
    if (options.allowSemanticTag && (tag === 'article' || tag === 'main')) {
      if (safeQueryAll(tag).length === 1) return tag;
    }

    const parts = [];
    let cur = el;
    let depth = 0;
    while (cur && cur.nodeType === 1 && depth < 4) {
      const cTag = cur.tagName.toLowerCase();
      if (cTag === 'body' || cTag === 'html') break;
      if (isStableId(cur.id)) {
        parts.unshift('#' + cssEscape(cur.id));
        const joined = parts.join(' > ');
        if (safeQueryAll(joined).length === 1) return joined;
      }
      const cClasses = stableClasses(cur, 2);
      parts.unshift(cTag + (cClasses.length ? '.' + cClasses.map(cssEscape).join('.') : ''));
      const candidate = parts.join(' > ');
      if (safeQueryAll(candidate).length === 1) return candidate;
      cur = cur.parentElement;
      depth++;
    }
    return parts.join(' > ') || tag;
  }

  function computeRegionSelector(el) {
    if (!el || !(el instanceof Element)) return '';
    const tag = el.tagName.toLowerCase();
    if (tag === 'body' || tag === 'html') return '';
    if (isStableId(el.id)) {
      const sel = '#' + cssEscape(el.id);
      if (safeQueryAll(sel).length >= 1) return sel;
    }
    const classes = stableClasses(el, 2);
    if (classes.length > 0) {
      return tag + '.' + classes.map(cssEscape).join('.');
    }
    const parent = el.parentElement;
    if (parent && parent.tagName) {
      const pTag = parent.tagName.toLowerCase();
      const pCls = stableClasses(parent, 2);
      if (pCls.length > 0) {
        return pTag + '.' + pCls.map(cssEscape).join('.') + ' > ' + tag;
      }
      if (isStableId(parent.id)) {
        return '#' + cssEscape(parent.id) + ' > ' + tag;
      }
    }
    return tag;
  }

  function simplifyHtml(el, maxLen) {
    try {
      const clone = el.cloneNode(true);
      clone
        .querySelectorAll('script, style, svg, noscript, iframe, path, template')
        .forEach((n) => n.remove());
      const all = [clone, ...Array.from(clone.querySelectorAll('*'))];
      const keep = new Set([
        'class',
        'id',
        'href',
        'src',
        'title',
        'alt',
        'data-testid',
        'rel',
        'datetime',
      ]);
      for (const node of all) {
        if (!(node instanceof Element)) continue;
        for (const attr of Array.from(node.attributes)) {
          if (!keep.has(attr.name.toLowerCase())) {
            node.removeAttribute(attr.name);
          } else if (attr.value && attr.value.length > 140) {
            node.setAttribute(attr.name, attr.value.slice(0, 140) + '...');
          }
        }
      }
      const html = clone.outerHTML.replace(/\s+/g, ' ').trim();
      if (el.shadowRoot && html.length < 180) {
        const shadowParts = [];
        for (const child of Array.from(el.shadowRoot.children).slice(0, 6)) {
          if (!(child instanceof Element)) continue;
          const cTag = child.tagName.toLowerCase();
          if (['style', 'script', 'link', 'template'].includes(cTag)) continue;
          shadowParts.push(simplifyHtml(child, Math.max(120, Math.floor(maxLen / 2))));
        }
        if (shadowParts.length > 0) {
          const combined = html + ' /* shadowRoot: ' + shadowParts.join(' ') + ' */';
          return combined.length > maxLen ? combined.slice(0, maxLen) + '...' : combined;
        }
      }
      return html.length > maxLen ? html.slice(0, maxLen) + '...' : html;
    } catch {
      return '';
    }
  }

  function flashElementFeedback(el, durationMs = 380) {
    if (!el || !(el instanceof HTMLElement || el instanceof SVGElement)) return;
    try {
      const prevOutline = el.style.outline;
      const prevOutlineOffset = el.style.outlineOffset;
      el.style.outline = '2px solid #0064FA';
      el.style.outlineOffset = '2px';
      setTimeout(() => {
        try {
          el.style.outline = prevOutline;
          el.style.outlineOffset = prevOutlineOffset;
        } catch {
          // Element may have detached
        }
      }, durationMs);
    } catch {
      // Ignore non-styleable nodes
    }
  }

  function clearHighlights() {
    document.querySelectorAll('[data-wh-hl]').forEach((el) => el.removeAttribute('data-wh-hl'));
    document.getElementById(HIGHLIGHT_STYLE_ID)?.remove();
    document.getElementById(HIGHLIGHT_BADGE_ID)?.remove();
  }

  function applyHighlights(elements, badgeText) {
    clearHighlights();
    if (!elements || elements.length === 0) return;
    const style = document.createElement('style');
    style.id = HIGHLIGHT_STYLE_ID;
    style.textContent = `
      [data-wh-hl="1"] {
        outline: 2px dashed #0064FA !important;
        outline-offset: 2px !important;
        background-color: rgba(0, 100, 250, 0.08) !important;
      }
      #${HIGHLIGHT_BADGE_ID} {
        position: fixed;
        right: 16px;
        bottom: 16px;
        z-index: 2147483646;
        background: rgba(255, 255, 255, 0.96);
        color: #0064FA;
        border: 1px solid rgba(0, 100, 250, 0.28);
        border-radius: 6px;
        padding: 6px 12px;
        font: 500 12px/1.4 -apple-system, BlinkMacSystemFont, "PingFang SC", "Helvetica Neue", sans-serif;
        box-shadow: 0 4px 14px rgba(0, 0, 0, 0.1);
        backdrop-filter: blur(8px);
        pointer-events: none;
      }
    `;
    (document.head || document.documentElement).appendChild(style);
    for (const el of elements) {
      if (el instanceof Element) {
        el.setAttribute('data-wh-hl', '1');
      }
    }
    const badge = document.createElement('div');
    badge.id = HIGHLIGHT_BADGE_ID;
    badge.textContent = badgeText;
    (document.body || document.documentElement).appendChild(badge);
  }

  function applyTransform(value, transform) {
    const raw = String(value ?? '');
    if (!transform || transform === 'trim') return raw.trim();
    if (transform === 'collapse_whitespace') return raw.replace(/\s+/g, ' ').trim();
    if (transform === 'number') {
      const m = raw.match(/-?\d+(?:,\d{3})*(?:\.\d+)?/);
      return m ? m[0].replace(/,/g, '') : raw.trim();
    }
    if (transform === 'absolute_url') {
      const t = raw.trim();
      if (!t) return '';
      try {
        return new URL(t, window.location.href).href;
      } catch {
        return t;
      }
    }
    return raw.trim();
  }

  function readAttr(el, attr) {
    if (!el) return '';
    const mode = typeof attr === 'string' && attr.trim() ? attr.trim() : 'text';
    if (mode === 'text') {
      return el.innerText || el.textContent || '';
    }
    if (mode === 'href') {
      return el.getAttribute('href') || el.href || '';
    }
    if (mode === 'src') {
      return (
        el.getAttribute('src') ||
        el.getAttribute('data-src') ||
        el.getAttribute('data-original') ||
        el.src ||
        ''
      );
    }
    if (mode === 'title') {
      return el.getAttribute('title') || '';
    }
    if (mode === 'alt') {
      return el.getAttribute('alt') || '';
    }
    if (mode === 'class') {
      return el.getAttribute('class') || (typeof el.className === 'string' ? el.className : '');
    }
    return typeof el.getAttribute === 'function' ? el.getAttribute(mode) || '' : '';
  }

  function nodeToMarkdown(node, listDepth = 0, detailMode = false) {
    if (!node) return '';
    if (node.nodeType === 3) {
      return (node.nodeValue || '').replace(/[ \t\r\n]+/g, ' ');
    }
    if (node.nodeType !== 1) return '';
    const tag = node.tagName.toLowerCase();
    const skipTags = detailMode
      ? ['script', 'style', 'noscript', 'svg', 'iframe', 'template', 'button', 'form', 'input', 'select']
      : ['script', 'style', 'noscript', 'svg', 'iframe', 'template', 'button'];
    if (skipTags.includes(tag)) {
      return '';
    }

    const childrenMd = () =>
      Array.from(node.childNodes)
        .map((child) => nodeToMarkdown(child, listDepth, detailMode))
        .join('');

    if (/^h[1-6]$/.test(tag)) {
      const rawLevel = Number(tag.slice(1));
      const level = detailMode ? Math.max(2, rawLevel) : rawLevel;
      const text = childrenMd().trim();
      return text ? '\n\n' + '#'.repeat(level) + ' ' + text + '\n\n' : '';
    }
    if (tag === 'br') return '  \n';
    if (tag === 'hr') return '\n\n---\n\n';
    if (tag === 'p') {
      const text = childrenMd().trim();
      return text ? '\n\n' + text + '\n\n' : '';
    }
    if (tag === 'strong' || tag === 'b') {
      const text = childrenMd().trim();
      return text ? '**' + text + '**' : '';
    }
    if (tag === 'em' || tag === 'i') {
      const text = childrenMd().trim();
      return text ? '*' + text + '*' : '';
    }
    if (tag === 'code') {
      if (node.parentElement && node.parentElement.tagName.toLowerCase() === 'pre') {
        return node.textContent || '';
      }
      const text = (node.textContent || '').trim();
      return text ? '`' + text.replace(/`/g, '\\`') + '`' : '';
    }
    if (tag === 'pre') {
      const codeText = (node.textContent || '').replace(/^\n+|\n+$/g, '');
      return codeText ? '\n\n```\n' + codeText + '\n```\n\n' : '';
    }
    if (tag === 'blockquote') {
      const text = childrenMd().trim();
      if (!text) return '';
      return (
        '\n\n' +
        text
          .split('\n')
          .map((l) => '> ' + l)
          .join('\n') +
        '\n\n'
      );
    }
    if (tag === 'a') {
      const text = childrenMd().trim();
      const rawHref = node.getAttribute('href') || '';
      if (!rawHref || rawHref.startsWith('javascript:')) return text;
      let absHref = rawHref;
      try {
        absHref = new URL(rawHref, window.location.href).href;
      } catch {
        // Keep raw href
      }
      if (text) return '[' + text + '](' + absHref + ')';
      return detailMode ? '' : absHref;
    }
    if (tag === 'img') {
      const rawSrc = node.getAttribute('src') || node.getAttribute('data-src') || '';
      if (!rawSrc || (detailMode && rawSrc.startsWith('data:'))) return '';
      let absSrc = rawSrc;
      try {
        absSrc = new URL(rawSrc, window.location.href).href;
      } catch {
        // Keep raw src
      }
      const fallbackAlt = detailMode ? '配图' : '图片';
      const alt = (node.getAttribute('alt') || fallbackAlt).replace(/[\[\]]/g, '').trim();
      return '\n\n![' + (alt || fallbackAlt) + '](' + absSrc + ')\n\n';
    }
    if (tag === 'ul' || tag === 'ol') {
      const items = Array.from(node.children).filter((c) => c.tagName.toLowerCase() === 'li');
      const lines = items
        .map((li, idx) => {
          const prefix = tag === 'ol' ? idx + 1 + '. ' : '- ';
          const indent = '  '.repeat(listDepth);
          const content = Array.from(li.childNodes)
            .map((c) => nodeToMarkdown(c, listDepth + 1, detailMode))
            .join('')
            .replace(/\n{2,}/g, '\n')
            .trim();
          return content ? indent + prefix + content : '';
        })
        .filter(Boolean);
      return lines.length ? '\n\n' + lines.join('\n') + '\n\n' : '';
    }
    if (tag === 'table') {
      const rows = Array.from(node.querySelectorAll('tr'));
      if (rows.length === 0) return '';
      const matrix = rows
        .map((tr) =>
          Array.from(tr.querySelectorAll('th, td')).map((cell) =>
            (cell.innerText || cell.textContent || '')
              .replace(/\s+/g, ' ')
              .replace(/\|/g, '\\|')
              .trim()
          )
        )
        .filter((r) => r.length > 0);
      if (matrix.length === 0) return '';
      const colCount = Math.max(...matrix.map((r) => r.length));
      const pad = (r) => Array.from({ length: colCount }, (_, i) => r[i] || '');
      const header = '| ' + pad(matrix[0]).join(' | ') + ' |';
      const sep = '| ' + Array.from({ length: colCount }, () => '---').join(' | ') + ' |';
      const body = matrix.slice(1).map((r) => '| ' + pad(r).join(' | ') + ' |');
      return '\n\n' + [header, sep, ...body].join('\n') + '\n\n';
    }
    if (['div', 'section', 'article', 'main', 'figure', 'figcaption'].includes(tag)) {
      const text = childrenMd().trim();
      return text ? '\n' + text + '\n' : '';
    }
    return childrenMd();
  }

  function extractCleanDetailMarkdown(el, extraRemovals) {
    if (!el) return { markdown: '', plainLength: 0 };
    const clone = el.cloneNode(true);
    const removals = DEFAULT_NOISE_SELECTORS.concat(
      Array.isArray(extraRemovals) ? extraRemovals : []
    );
    for (const sel of removals) {
      if (!sel || typeof sel !== 'string') continue;
      try {
        clone.querySelectorAll(sel).forEach((n) => n.remove());
      } catch {
        // Ignore invalid selector
      }
    }
    const markdown = nodeToMarkdown(clone, 0, true)
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
    const plainLength = (clone.textContent || '').replace(/\s+/g, '').length;
    return { markdown, plainLength };
  }

  // ---------------------------------------------------------------------------
  // 0. Foreground modal, inner scroll container, and comment area detection
  // ---------------------------------------------------------------------------
  const MODAL_SELECTORS =
    'dialog[open], [role="dialog"], [aria-modal="true"], [class*="modal" i], [class*="dialog" i], [class*="drawer" i], [class*="mask" i], [class*="overlay" i]';

  const COMMENT_CONTAINER_SELECTORS =
    '[class*="comments-container" i], [class*="comment-list" i], [class*="comments-list" i], [class*="comment-tree" i], [class*="comments-el" i], [class*="comment-area" i], [class*="comment-box" i], [class*="comm_list" i], [class*="comm-list" i], [class*="reply-list" i], [class*="discussion" i], section[aria-label*="comment" i], [id*="comment" i], [id*="post_comm" i], [data-testid*="comment" i]';

  const COMMENT_ITEM_SELECTORS = [
    '.comtr',
    '[class*="comment-item" i]',
    '[class*="comment_item" i]',
    '[class*="commentitem" i]',
    '[class*="comment-card" i]',
    '[class*="reply-item" i]',
    '[class*="replyitem" i]',
    '[data-testid*="comment-item" i]',
    'li[class*="comment" i]',
    'li[class*="entry" i]',
    'article[class*="comment" i]',
    'tr[class*="comtr" i]',
  ];

  const COMMENT_COUNT_TEXT_RE =
    /(?:共\s*\d+(?:[.,]\d+)?\s*[万千kKwW]?\s*条?评论|\d+(?:[.,]\d+)?\s*[万千kKwW]?\s*条评论|全部评论|热门评论|最新评论|评论区|\d+(?:[.,]\d+)?\s*[kKmM]?\s*comments?|all\s*comments?)/i;

  const EXPAND_REPLIES_RE =
    /(展开.*回复|查看.*回复|展开更多评论|更多回复|更多评论|show\s*more\s*repl|view\s*\d*\s*repl|load\s*more\s*comment)/i;

  function getEffectiveZIndex(el) {
    let cur = el;
    let maxZ = 0;
    let depth = 0;
    while (cur && cur.nodeType === 1 && cur !== document.body && cur !== document.documentElement && depth < 6) {
      const style = window.getComputedStyle(cur);
      if (style) {
        const z = parseInt(style.zIndex, 10);
        if (Number.isFinite(z) && z > maxZ) maxZ = z;
      }
      cur = cur.parentElement;
      depth++;
    }
    return maxZ;
  }

  function hasOverlayPositioning(el) {
    let cur = el;
    let depth = 0;
    while (cur && cur.nodeType === 1 && cur !== document.body && cur !== document.documentElement && depth < 4) {
      const style = window.getComputedStyle(cur);
      if (style && (style.position === 'fixed' || style.position === 'absolute' || style.position === 'sticky')) {
        const z = parseInt(style.zIndex, 10);
        if (style.position === 'fixed' || (Number.isFinite(z) && z >= 10)) {
          return true;
        }
      }
      cur = cur.parentElement;
      depth++;
    }
    return false;
  }

  function isScrollableEl(el, minW = 160, minH = 120, minOverflow = 24) {
    if (!el || !(el instanceof Element)) return false;
    if (el === document.body || el === document.documentElement) return false;
    if (el.id && el.id.startsWith('__wh-')) return false;
    if (!isVisible(el)) return false;
    const style = window.getComputedStyle(el);
    if (!style) return false;
    const oy = style.overflowY;
    if (oy !== 'auto' && oy !== 'scroll' && oy !== 'overlay') return false;
    const rect = el.getBoundingClientRect();
    if (rect.width < minW || rect.height < minH) return false;
    return el.scrollHeight > el.clientHeight + minOverflow;
  }

  function detectActiveModal() {
    const raw = safeQueryAll(MODAL_SELECTORS)
      .slice(0, 120)
      .concat(
        safeQueryAll('body > div, body > section, body > aside, #app > div, #root > div, #__next > div').slice(0, 100)
      );
    const candidates = [];
    const seen = new Set();

    for (const el of raw) {
      if (seen.has(el)) continue;
      seen.add(el);
      if (el === document.body || el === document.documentElement) continue;
      if (el.id && el.id.startsWith('__wh-')) continue;
      if (!isVisible(el)) continue;

      const rect = el.getBoundingClientRect();
      if (rect.width < 320 || rect.height < 260) continue;
      if (rect.height < 180 && rect.width > window.innerWidth * 0.7) continue;
      if (
        rect.bottom <= 0 ||
        rect.top >= window.innerHeight ||
        rect.right <= 0 ||
        rect.left >= window.innerWidth
      ) {
        continue;
      }

      const fullText = (el.innerText || '').replace(/\s+/g, ' ').trim();
      if (fullText.length < 40) continue;

      const isExplicit =
        el.tagName.toLowerCase() === 'dialog' ||
        el.getAttribute('role') === 'dialog' ||
        el.getAttribute('aria-modal') === 'true';

      const zIndex = getEffectiveZIndex(el);
      if (!isExplicit) {
        const st = window.getComputedStyle(el);
        const isFixedOverlay = st.position === 'fixed' && zIndex >= 10 && rect.height >= window.innerHeight * 0.35;
        const positioned = isFixedOverlay || hasOverlayPositioning(el);
        if (!positioned) continue;
      }

      candidates.push({
        el,
        rect,
        fullText,
        textLength: fullText.length,
        isExplicit,
        zIndex,
      });
    }

    if (candidates.length === 0) return null;

    const filtered = candidates.filter((cand) => {
      const hasInnerMain = candidates.some((other) => {
        if (other === cand) return false;
        if (!cand.el.contains(other.el)) return false;
        return other.textLength >= Math.max(40, cand.textLength * 0.68);
      });
      return !hasInnerMain;
    });

    const pool = filtered.length > 0 ? filtered : candidates;
    pool.sort((a, b) => {
      if (a.zIndex !== b.zIndex) return b.zIndex - a.zIndex;
      if (a.isExplicit !== b.isExplicit) return a.isExplicit ? -1 : 1;
      return b.textLength - a.textLength;
    });

    let chosenEl = pool[0].el;
    let curLen = pool[0].textLength;
    for (let depth = 0; depth < 3; depth++) {
      const kids = Array.from(chosenEl.children).filter((k) => isVisible(k));
      const parentArea = chosenEl.getBoundingClientRect().width * chosenEl.getBoundingClientRect().height;
      const dominant = kids.find((k) => {
        const kr = k.getBoundingClientRect();
        const kt = (k.innerText || '').replace(/\s+/g, ' ').trim().length;
        return kr.width >= 320 && kr.height >= 260 && kt >= curLen * 0.78 && kr.width * kr.height < parentArea * 0.96;
      });
      if (!dominant) break;
      chosenEl = dominant;
      curLen = (chosenEl.innerText || '').replace(/\s+/g, ' ').trim().length;
    }
    const chosenText = (chosenEl.innerText || '').replace(/\s+/g, ' ').trim();
    const selector = buildUniqueSelector(chosenEl, { rejectRoot: true, maxClasses: 2 }) || '';
    if (!selector) return null;

    return {
      el: chosenEl,
      selector,
      textLength: chosenText.length,
      sampleText: chosenText.slice(0, 1800),
      fullText: chosenText,
    };
  }

  function detectScrollableContainers(activeModalEl) {
    const ordered = [];
    const seen = new Set();

    const pushNodes = (nodes) => {
      for (const n of nodes) {
        if (ordered.length >= 2200) break;
        if (!seen.has(n)) {
          seen.add(n);
          ordered.push(n);
        }
      }
    };

    if (activeModalEl) {
      pushNodes([activeModalEl]);
      pushNodes(Array.from(activeModalEl.querySelectorAll('div, section, main, aside, ul, article')));
    }
    pushNodes(Array.from(document.querySelectorAll('div, section, main, aside, ul, article')));

    const results = [];
    const seenSel = new Set();
    const scrollScanDeadline = performance.now() + 350;

    for (const el of ordered) {
      if (performance.now() > scrollScanDeadline) break;
      if (!isScrollableEl(el, 200, 160, 30)) continue;
      const selector = buildUniqueSelector(el, { rejectRoot: true, maxClasses: 2 });
      if (!selector || seenSel.has(selector)) continue;
      seenSel.add(selector);

      const inModal = Boolean(activeModalEl && (activeModalEl === el || activeModalEl.contains(el)));
      const textSample = (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 180);
      results.push({
        el,
        selector,
        inModal,
        scrollTop: Math.round(el.scrollTop || 0),
        scrollHeight: Math.round(el.scrollHeight || 0),
        clientHeight: Math.round(el.clientHeight || 0),
        textSample,
      });
    }

    results.sort((a, b) => {
      if (a.inModal !== b.inModal) return a.inModal ? -1 : 1;
      const aComment = /comment|note-scroller|scroller/i.test(a.selector) ? 1 : 0;
      const bComment = /comment|note-scroller|scroller/i.test(b.selector) ? 1 : 0;
      if (aComment !== bComment) return bComment - aComment;
      return b.scrollHeight - b.clientHeight - (a.scrollHeight - a.clientHeight);
    });

    return results.slice(0, 10);
  }

  function findScrollContainerForComment(containerEl, activeModalEl) {
    if (!containerEl) return null;
    if (isScrollableEl(containerEl, 160, 120, 24)) {
      return containerEl;
    }
    const inner = Array.from(containerEl.querySelectorAll('div, ul, section')).slice(0, 120);
    for (const child of inner) {
      if (isScrollableEl(child, 160, 120, 24)) {
        return child;
      }
    }
    let cur = containerEl.parentElement;
    let depth = 0;
    while (cur && cur !== document.body && cur !== document.documentElement && depth < 6) {
      if (isScrollableEl(cur, 160, 120, 24)) {
        return cur;
      }
      if (activeModalEl && cur === activeModalEl) break;
      cur = cur.parentElement;
      depth++;
    }
    return null;
  }

  function findCommentItemsInContainer(containerEl) {
    if (!containerEl) return { itemSelector: '', items: [] };

    // 1. Try known comment-item selectors first (supports open Shadow DOM + allows count >= 1!)
    for (const sel of COMMENT_ITEM_SELECTORS) {
      const matched = queryAllDeep(containerEl, sel, 260).filter((el) => {
        if (!isVisible(el)) return false;
        if (el.id && el.id.startsWith('__wh-')) return false;
        const txt = getDeepText(el);
        return txt.length >= 2;
      });
      if (matched.length >= 1) {
        const leafItems = matched.filter((el) => {
          let nestedCount = 0;
          for (const other of matched) {
            if (other !== el && el.contains(other)) nestedCount++;
          }
          return nestedCount < 2;
        });
        const finalItems = leafItems.length >= 1 ? leafItems : matched;
        const firstSel = computeRegionSelector(finalItems[0]) || sel;
        const scopedSel =
          firstSel && queryAllDeep(containerEl, firstSel, 2).length >= 1 ? firstSel : sel;
        return { itemSelector: scopedSel, items: finalItems };
      }
    }

    // 2. Fallback: discover repeating item blocks inside comment container (including open Shadow DOM)
    const groupMap = new Map();
    const candidates = queryAllDeep(containerEl, 'li, article, div, tr', 500);
    for (const el of candidates) {
      if (el === containerEl) continue;
      if (!isVisible(el)) continue;
      if (el.closest && el.closest('form, textarea, input')) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width < 120 || rect.height < 22 || rect.height > 900) continue;
      const txt = getDeepText(el);
      if (txt.length < 4 || txt.length > 1500) continue;
      if (COMMENT_COUNT_TEXT_RE.test(txt) && txt.length <= 24) continue;

      const sel = computeRegionSelector(el);
      if (!sel || sel === 'div' || sel === 'li' || sel === 'span' || sel === 'tr') continue;
      if (!groupMap.has(sel)) groupMap.set(sel, []);
      groupMap.get(sel).push(el);
    }

    let bestSel = '';
    let bestItems = [];
    let bestScore = 0;
    for (const [sel, els] of groupMap.entries()) {
      if (els.length < 1 || els.length > 200) continue;
      const avgLen =
        els.slice(0, 6).reduce((acc, n) => acc + getDeepText(n).length, 0) /
        Math.min(els.length, 6);
      if (avgLen < 6) continue;
      const isCommentClass = /comment|reply|item|feed|row|comtr/i.test(sel);
      if (els.length === 1 && !isCommentClass) continue;
      const score = els.length * 10 + (isCommentClass ? 40 : 0) + Math.min(avgLen, 160) * 0.3;
      if (score > bestScore) {
        bestScore = score;
        bestSel = sel;
        bestItems = els;
      }
    }

    return { itemSelector: bestSel, items: bestItems };
  }

  function extractTotalCommentLabel(containerEl, scopeRoot) {
    const roots = [containerEl, scopeRoot].filter(Boolean);
    for (const root of roots) {
      const nodes = queryAllDeep(
        root,
        '.total, [class*="total" i], [class*="comment-count" i], h2, h3, h4, div, span, p',
        320
      );
      for (const node of nodes) {
        if (!isVisible(node)) continue;
        const txt = getDeepText(node);
        if (txt.length < 2 || txt.length > 36) continue;
        if (COMMENT_COUNT_TEXT_RE.test(txt)) {
          return txt;
        }
      }
    }
    if (containerEl) {
      const headText = getDeepText(containerEl).slice(0, 240);
      const m = headText.match(COMMENT_COUNT_TEXT_RE);
      if (m && m[0]) return m[0].trim();
    }
    return undefined;
  }

  function findExpandRepliesControl(containerEl) {
    if (!containerEl) return null;
    const nodes = queryAllDeep(containerEl, 'a, button, [role="button"], div, span', 550);
    for (const el of nodes) {
      if (el.id && el.id.startsWith('__wh-')) continue;
      if (!isVisible(el)) continue;
      const txt = getDeepText(el);
      if (txt.length < 2 || txt.length > 32) continue;
      if (!EXPAND_REPLIES_RE.test(txt)) continue;
      if (el.children.length > 2) continue;
      const sel =
        computeRegionSelector(el) ||
        buildSelectorForAnyNode(el, { rejectRoot: true, maxClasses: 2 }) ||
        '';
      return { el, selector: sel, text: txt };
    }
    return null;
  }

  function detectCommentsCandidate(scopeRoot, activeModalEl) {
    const root = scopeRoot || document;
    const containerCandidates = [];
    const seen = new Set();

    const addCandidate = (el, explicitBonus = 0) => {
      if (!el || seen.has(el)) return;
      if (el === document.body || el === document.documentElement) return;
      if (el.id && el.id.startsWith('__wh-')) return;
      if (!isVisible(el)) return;
      const tag = el.tagName.toLowerCase();
      if (['input', 'textarea', 'button', 'svg', 'img', 'a', 'script', 'style'].includes(tag)) return;
      const clsStr = typeof el.className === 'string' ? el.className : '';
      if (/(comment-?input|comment-?bar|comment-?btn|comment-?icon|comment-?editor)/i.test(clsStr)) {
        return;
      }
      const rect = el.getBoundingClientRect();
      if (rect.width < 150 || rect.height < 40) return;
      seen.add(el);
      containerCandidates.push({ el, explicitBonus });
    };

    // 1. Semantic comment container selectors (piercing open Shadow DOM)
    for (const el of queryAllDeep(root, COMMENT_CONTAINER_SELECTORS, 100)) {
      addCandidate(el, 50);
    }

    // 2. Text-labeled comment sections (e.g. "共 12 条评论", "全部评论", "comments")
    const textNodes = queryAllDeep(root, 'div, section, h2, h3, h4, span, p', 950);
    for (const node of textNodes) {
      if (!isVisible(node)) continue;
      const txt = getDeepText(node);
      if (txt.length < 2 || txt.length > 36) continue;
      if (!COMMENT_COUNT_TEXT_RE.test(txt)) continue;
      let box = getParentOrHost(node);
      for (let d = 0; d < 2 && box && box !== document.body && box !== root; d++) {
        const bRect = box.getBoundingClientRect();
        if (bRect.width >= 180 && bRect.height >= 60) {
          addCandidate(box, 25);
          break;
        }
        box = getParentOrHost(box);
      }
    }

    if (containerCandidates.length === 0) return null;

    let best = null;
    for (const cand of containerCandidates) {
      const containerText = getDeepText(cand.el);
      if (containerText.length < 4) continue;

      const { itemSelector, items } = findCommentItemsInContainer(cand.el);
      const totalLabel = extractTotalCommentLabel(cand.el, cand.el);
      if (items.length === 0 && !totalLabel) continue;

      const inModal = Boolean(activeModalEl && (activeModalEl === cand.el || activeModalEl.contains(cand.el)));
      const scrollEl = findScrollContainerForComment(cand.el, activeModalEl);
      const expandCtrl = findExpandRepliesControl(cand.el);
      const containerSelector = buildSelectorForAnyNode(cand.el, { rejectRoot: true, maxClasses: 2 });
      if (!containerSelector) continue;

      const score =
        cand.explicitBonus +
        (inModal ? 60 : 0) +
        Math.min(items.length, 30) * 12 +
        (items.length >= 1 ? 35 : 0) +
        (totalLabel ? 20 : 0) +
        (scrollEl ? 15 : 0) -
        (containerText.length > 20000 ? 15 : 0);

      if (!best || score > best.score) {
        const sampleNodes = items.length > 0 ? items.slice(0, 2) : [cand.el];
        best = {
          score,
          containerEl: cand.el,
          scrollEl,
          containerSelector,
          itemSelector: itemSelector || '',
          count: items.length,
          totalLabel: totalLabel || undefined,
          scrollContainerSelector: scrollEl
            ? buildSelectorForAnyNode(scrollEl, { rejectRoot: true, maxClasses: 2 }) || undefined
            : undefined,
          expandRepliesSelector: expandCtrl?.selector || undefined,
          expandRepliesText: expandCtrl?.text || undefined,
          sampleHtml: sampleNodes.map((n) => simplifyHtml(n, 720)).join('\n'),
          sampleText: sampleNodes
            .map((n) => getDeepText(n).slice(0, 220))
            .join(' | '),
        };
      }
    }

    return best;
  }

  // ---------------------------------------------------------------------------
  // 0b. Read-only inspect_dom RPC (open Shadow DOM + lazy scroll trigger + iframes)
  // ---------------------------------------------------------------------------
  async function inspectDom(params = {}) {
    const selector = typeof params.selector === 'string' ? params.selector.trim() : '';
    const searchText = typeof params.searchText === 'string' ? params.searchText.trim() : '';
    const scrollIntoView = params.scrollIntoView !== false;
    const includeIframes = params.includeIframes !== false;
    const rawMax = Number(params.maxMatches);
    const maxMatches = Math.max(1, Math.min(8, Number.isFinite(rawMax) ? Math.floor(rawMax) : 4));

    const findMatchesNow = () => {
      const needle = searchText.toLowerCase();
      if (selector) {
        let matched = queryAllDeep(document, selector, 300).filter(
          (el) => !(el.id && el.id.startsWith('__wh-'))
        );
        if (needle) {
          matched = matched.filter((el) => getDeepText(el).toLowerCase().includes(needle));
        }
        matched.sort((a, b) => Number(isVisible(b)) - Number(isVisible(a)));
        return matched;
      }

      if (needle) {
        const all = collectAllElementsDeep(document, 4500);
        const hits = [];
        const skipTags = new Set([
          'script',
          'style',
          'noscript',
          'svg',
          'path',
          'meta',
          'link',
          'head',
          'html',
          'body',
          'title',
        ]);
        for (const el of all) {
          if (el.id && el.id.startsWith('__wh-')) continue;
          const tag = el.tagName.toLowerCase();
          if (skipTags.has(tag)) continue;
          const txt = getDeepText(el);
          if (!txt || !txt.toLowerCase().includes(needle)) continue;
          hits.push({ el, len: txt.length, visible: isVisible(el) });
        }
        // Keep innermost/shortest matching elements (drop ancestors that wrap another hit)
        const hitSet = new Set(hits.map((h) => h.el));
        const innermost = hits.filter((h) => {
          for (const other of hitSet) {
            if (other !== h.el && h.el.contains(other)) {
              return false;
            }
          }
          return true;
        });
        const pool = innermost.length > 0 ? innermost : hits;
        pool.sort((a, b) => {
          if (a.visible !== b.visible) return a.visible ? -1 : 1;
          return a.len - b.len;
        });
        return pool.map((h) => h.el);
      }

      return [];
    };

    let matchedNodes = findMatchesNow();
    let scrolledIntoView = false;

    if (scrollIntoView && matchedNodes.length > 0) {
      const first = matchedNodes[0];
      try {
        first.scrollIntoView({ behavior: 'auto', block: 'center' });
        const scrollAnc = findScrollableAncestorDeep(first);
        if (scrollAnc) {
          scrollAnc.dispatchEvent(new Event('scroll'));
        }
        window.dispatchEvent(new Event('scroll'));
        scrolledIntoView = true;
      } catch {
        // Ignore scroll error on detached element
      }
      await sleep(950);
      // Re-query after lazy-load render settle so DOM metrics/children are fresh
      const refreshed = findMatchesNow();
      if (refreshed.length > 0) {
        matchedNodes = refreshed;
      }
    }

    const iframes = [];
    if (includeIframes) {
      const rawIframes = queryAllDeep(document, 'iframe', 60);
      let idx = 0;
      for (const frame of rawIframes) {
        if (!isVisible(frame)) continue;
        const rect = frame.getBoundingClientRect();
        if (rect.width < 20 || rect.height < 20) continue;
        let sameOrigin = false;
        let textLength = 0;
        let sampleText = '';
        try {
          const doc = frame.contentDocument;
          if (doc && doc.body) {
            sameOrigin = true;
            const txt = (doc.body.innerText || doc.body.textContent || '')
              .replace(/\s+/g, ' ')
              .trim();
            textLength = txt.length;
            sampleText = txt.slice(0, 300);
          }
        } catch {
          sameOrigin = false;
        }
        iframes.push({
          index: idx++,
          id: frame.id || '',
          src: frame.getAttribute('src') || frame.src || '',
          width: Math.round(rect.width),
          height: Math.round(rect.height),
          sameOrigin,
          textLength,
          sampleText,
        });
      }
    }

    const matches = matchedNodes.slice(0, maxMatches).map((el) => {
      const r = el.getBoundingClientRect();
      const txt = getDeepText(el);
      const scrollAnc = findScrollableAncestorDeep(el);
      return {
        selector: buildSelectorForAnyNode(el, { maxClasses: 2 }) || el.tagName.toLowerCase(),
        tag: el.tagName.toLowerCase(),
        inShadowDom: isInShadowDom(el),
        visible: isVisible(el),
        textLength: txt.length,
        rect: {
          x: Math.round(r.left),
          y: Math.round(r.top),
          width: Math.round(r.width),
          height: Math.round(r.height),
        },
        scrollableAncestor: scrollAnc
          ? buildSelectorForAnyNode(scrollAnc, { rejectRoot: true, maxClasses: 2 }) || undefined
          : undefined,
        textSample: txt.slice(0, 1200),
        outerHtmlSample: simplifyHtml(el, 1200),
        childRepeatedSelectors: discoverChildRepeatedSelectors(el),
      };
    });

    return {
      ok: true,
      url: window.location.href,
      matchCount: matchedNodes.length,
      scrolledIntoView,
      iframes,
      matches,
    };
  }

  // ---------------------------------------------------------------------------
  // 1. take_interactive_snapshot (100% parity with BrowserEngine.takeInteractiveSnapshot)
  // ---------------------------------------------------------------------------
  function takeInteractiveSnapshot() {
    const activeModalInfo = detectActiveModal();
    const activeModalEl = activeModalInfo?.el || null;
    const scrollableList = detectScrollableContainers(activeModalEl);
    const commentsInfo = detectCommentsCandidate(activeModalEl || document, activeModalEl);
    const commentsContainerEl = commentsInfo?.containerEl || null;

    // Part A: Base page inspection (prioritize activeModal nodes first; time-budgeted to prevent freezes on giant liveblogs)
    const groupMap = new Map();
    const orderedEls = [];
    const seenScan = new Set();
    const maxScanNodes = 2400;
    const scanDeadline = performance.now() + 1100;

    const pushScanNodes = (nodes) => {
      for (const n of nodes) {
        if (orderedEls.length >= maxScanNodes) break;
        if (!seenScan.has(n)) {
          seenScan.add(n);
          orderedEls.push(n);
        }
      }
    };

    if (activeModalEl) {
      pushScanNodes(Array.from(activeModalEl.querySelectorAll('tr, li, article, section, div')));
    }
    pushScanNodes(Array.from(document.querySelectorAll('tr, li, article, section, div')));

    for (const el of orderedEls) {
      if (performance.now() > scanDeadline) break;
      if (!el.parentElement) continue;
      if (el.id && el.id.startsWith('__wh-')) continue;
      if (el.closest('nav, header, footer, script, style, noscript')) continue;
      // Fast textContent length check BEFORE getBoundingClientRect() to avoid forced layout thrashing
      const rawText = (el.textContent || '').replace(/\s+/g, ' ').trim();
      if (rawText.length < 10) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width < 120 || rect.height < 18 || rect.height > 1600) continue;

      const tag = el.tagName.toLowerCase();
      const classes = stableClasses(el, 3);
      const parent = el.parentElement;
      const parentTag = parent.tagName.toLowerCase();
      const parentClasses = stableClasses(parent, 3);
      const parentKey = isStableId(parent.id)
        ? '#' + cssEscape(parent.id)
        : parentTag +
          (parentClasses.length ? '.' + parentClasses.slice(0, 2).map(cssEscape).join('.') : '');

      let itemSelector = '';
      if (classes.length > 0) {
        itemSelector = tag + '.' + classes.slice(0, 2).map(cssEscape).join('.');
      } else if (parentKey && parentTag !== 'div' && parentTag !== 'body') {
        itemSelector = parentKey + ' > ' + tag;
      } else if (parentClasses.length > 0 || isStableId(parent.id)) {
        itemSelector = parentKey + ' > ' + tag;
      } else {
        continue;
      }

      if (!groupMap.has(itemSelector)) {
        groupMap.set(itemSelector, []);
      }
      groupMap.get(itemSelector).push(el);
    }

    const candidateLists = [];
    for (const [selector, els] of groupMap.entries()) {
      const inModalOrComments = els.some(
        (n) =>
          (activeModalEl && activeModalEl.contains(n)) ||
          (commentsContainerEl && commentsContainerEl.contains(n))
      );
      const minCount = inModalOrComments ? 2 : 3;
      if (els.length < minCount) continue;
      const realNodes = safeQueryAll(selector);
      if (realNodes.length < minCount || realNodes.length > 250) continue;

      const sampleNodes = realNodes.slice(0, 5);
      const avgTextLen =
        sampleNodes.reduce((acc, n) => acc + (n.innerText || '').trim().length, 0) /
        sampleNodes.length;
      if (avgTextLen < 12) continue;

      const hasLinks = sampleNodes.some((n) => n.querySelector('a[href]'));
      const hasRichInner = sampleNodes.some((n) => n.querySelector('h1,h2,h3,h4,p,span,img,td'));
      const avgArea =
        sampleNodes.reduce((acc, n) => {
          const r = n.getBoundingClientRect();
          return acc + Math.min(r.width * r.height, 400000);
        }, 0) / sampleNodes.length;

      const score =
        Math.min(realNodes.length, 40) * 3 +
        Math.min(avgTextLen, 240) * 0.4 +
        (hasLinks ? 18 : 0) +
        (hasRichInner ? 15 : 0) +
        Math.min(avgArea / 4000, 40) +
        (inModalOrComments ? 45 : 0);

      const firstTwo = realNodes.slice(0, 2);
      candidateLists.push({
        score,
        itemSelector: selector,
        count: realNodes.length,
        sampleHtml: firstTwo.map((n) => simplifyHtml(n, 780)).join('\n'),
        sampleText: firstTwo
          .map((n) => (n.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 240))
          .join(' | '),
      });
    }

    candidateLists.sort((a, b) => b.score - a.score);
    const topLists = candidateLists.slice(0, 8).map(({ score: _s, ...rest }) => rest);

    // Pagination candidates
    const nextPattern =
      /(下一页|下页|加载更多|查看更多|展开更多|更多结果|next\s*page|^next$|^more$|load\s*more|show\s*more|older\s*posts|^»$|^›$|^>$)/i;
    const nextAttrPattern = /(next|morelink|load-?more|pagination[-_]?next|pager[-_]?next)/i;
    const pagSeen = new Set();
    const paginationCandidates = [];
    const clickables = Array.from(
      document.querySelectorAll('a, button, [role="button"], input[type="button"], input[type="submit"]')
    ).slice(0, 1200);
    for (const el of clickables) {
      if (!isVisible(el)) continue;
      const text = (
        el.innerText ||
        el.getAttribute('aria-label') ||
        el.getAttribute('title') ||
        el.getAttribute('value') ||
        ''
      )
        .replace(/\s+/g, ' ')
        .trim();
      const rel = (el.getAttribute('rel') || '').toLowerCase();
      const cls = typeof el.className === 'string' ? el.className : '';
      const id = el.id || '';
      const parentCls =
        el.parentElement && typeof el.parentElement.className === 'string'
          ? el.parentElement.className
          : '';

      const matchedText = text.length > 0 && text.length <= 28 && nextPattern.test(text);
      const matchedAttr =
        rel === 'next' ||
        nextAttrPattern.test(cls) ||
        nextAttrPattern.test(id) ||
        nextAttrPattern.test(parentCls);
      if (!matchedText && !matchedAttr) continue;
      if (/prev|previous|上一页|上页|back|返回/i.test(text + ' ' + cls)) continue;

      const selector = buildUniqueSelector(el, { checkRelNext: true, maxClasses: 3 });
      if (!selector || pagSeen.has(selector)) continue;
      pagSeen.add(selector);
      const href = el.tagName.toLowerCase() === 'a' ? el.getAttribute('href') || undefined : undefined;
      paginationCandidates.push({
        selector,
        text: text || rel || 'Next',
        href,
      });
      if (paginationCandidates.length >= 8) break;
    }

    // Main article candidate
    let articleCandidate = undefined;
    const articleSelectors = [
      '[itemprop="articleBody"]',
      '[class*="article-body"]',
      '[class*="article-content"]',
      '[class*="story-body"]',
      'main article',
      'article',
      '.markdown-body',
      '.post-content',
      '.entry-content',
      '.rich_media_content',
      '[role="main"]',
      'main',
      '#content',
      '.content',
    ];
    let bestArticleEl = null;
    let bestArticleScore = 0;
    let bestArticleLen = 0;
    for (let i = 0; i < articleSelectors.length; i++) {
      const nodes = safeQueryAll(articleSelectors[i]);
      for (const node of nodes) {
        if (!isVisible(node)) continue;
        const pNodes = Array.from(node.querySelectorAll('p, h2, h3, blockquote, li, pre'));
        const pText = pNodes.map((p) => (p.innerText || '').trim()).join(' ');
        const rawLen = Math.max(pText.length, (node.innerText || '').trim().length);
        if (rawLen < 120) continue;
        const linkLen = Array.from(node.querySelectorAll('a'))
          .map((a) => (a.innerText || '').trim().length)
          .reduce((a, b) => a + b, 0);
        const linkRatio = linkLen / Math.max(1, rawLen);
        const priorityBonus = i < 4 ? 1.6 : i < 10 ? 1.2 : 1.0;
        const score = (pText.length * 1.4 + rawLen * 0.3) * Math.max(0.2, 1 - linkRatio) * priorityBonus;
        if (score > bestArticleScore) {
          bestArticleScore = score;
          bestArticleLen = rawLen;
          bestArticleEl = node;
        }
      }
    }
    if (!bestArticleEl) {
      const containers = Array.from(document.querySelectorAll('div, section')).slice(0, 800);
      for (const node of containers) {
        if (!isVisible(node) || node.closest('nav, header, footer, aside')) continue;
        const directPs = Array.from(node.querySelectorAll('p'));
        if (directPs.length < 2) continue;
        const pText = directPs.map((p) => (p.innerText || '').trim()).join(' ');
        if (pText.length < 180) continue;
        const linkLen = Array.from(node.querySelectorAll('a'))
          .map((a) => (a.innerText || '').trim().length)
          .reduce((a, b) => a + b, 0);
        const linkRatio = linkLen / Math.max(1, pText.length);
        if (linkRatio > 0.45) continue;
        const score = pText.length * (1 - linkRatio);
        if (score > bestArticleScore) {
          bestArticleScore = score;
          bestArticleLen = pText.length;
          bestArticleEl = node;
        }
      }
    }
    if (bestArticleEl) {
      const h1 = bestArticleEl.querySelector('h1') || document.querySelector('h1');
      articleCandidate = {
        containerSelector: buildUniqueSelector(bestArticleEl, { maxClasses: 3 }),
        titleSelector: h1 ? buildUniqueSelector(h1, { maxClasses: 3 }) : 'h1',
        textLength: bestArticleLen,
        sampleText: (bestArticleEl.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 1200),
      };
    }

    // Read-only obstacle signals (strictly for pausing to let human intervene)
    const passwordInputs = Array.from(document.querySelectorAll('input[type="password"]')).filter(
      (el) => isVisible(el)
    );
    const hasPasswordInput = passwordInputs.length > 0;
    const bodyText = (document.body?.innerText || '').replace(/\s+/g, ' ').trim();
    const visibleTextLength = bodyText.length;

    const suspiciousKeywords = [];
    const loginKeywords = [
      '请先登录',
      '扫码登录',
      '手机号登录',
      '密码登录',
      '登录查看',
      '登录后查看',
      'Sign in to continue',
      'Log in to continue',
      'Login required',
    ];
    const captchaKeywords = [
      '人机验证',
      '安全验证',
      '滑块验证',
      '行为验证',
      '完成验证',
      'Verify you are human',
      'Just a moment',
      'Checking your browser',
      'Are you a robot',
    ];

    const overlayNodes = Array.from(
      document.querySelectorAll('[role="dialog"], [aria-modal="true"], .modal, .login-modal, .captcha, #captcha')
    ).filter((el) => isVisible(el));
    const overlayText = overlayNodes.map((n) => n.innerText || '').join(' ');
    const checkScope = visibleTextLength < 600 ? bodyText : overlayText + ' ' + document.title;

    let hasLoginModalText = false;
    for (const kw of loginKeywords) {
      if (checkScope.toLowerCase().includes(kw.toLowerCase())) {
        hasLoginModalText = true;
        suspiciousKeywords.push(kw);
      }
    }

    const captchaEls = Array.from(
      document.querySelectorAll(
        'iframe[src*="recaptcha"], iframe[src*="hcaptcha"], iframe[src*="turnstile"], iframe[src*="captcha"], .g-recaptcha, .h-captcha, .cf-turnstile, #cf-challenge-running'
      )
    );
    let hasCaptchaSignal = captchaEls.some((el) => {
      if (el.id === 'cf-challenge-running') return true;
      if (!isVisible(el)) return false;
      const r = el.getBoundingClientRect();
      const isSubstantialWidget = r.width >= 60 && r.height >= 36;
      const inBlockingOverlay = overlayNodes.some((ov) => ov.contains(el));
      return isSubstantialWidget && (visibleTextLength < 1500 || inBlockingOverlay);
    });
    const captchaTextScope =
      visibleTextLength < 1500
        ? (document.title + ' ' + bodyText.slice(0, 1500)).toLowerCase()
        : (document.title + ' ' + overlayText).toLowerCase();
    for (const kw of captchaKeywords) {
      if (captchaTextScope.includes(kw.toLowerCase())) {
        hasCaptchaSignal = true;
        suspiciousKeywords.push(kw);
      }
    }
    if (visibleTextLength < 400 && /(?:请稍候|please\s+wait|attention\s+required|access\s+denied)/i.test(document.title || '')) {
      hasCaptchaSignal = true;
      suspiciousKeywords.push((document.title || '').trim());
    }

    const metaDesc =
      document.querySelector('meta[name="description"]')?.getAttribute('content') || '';

    // Part B: Tag up to 75 high-value visible interactive elements with data-wh-uid="e1".."e75"
    function detectRegion(el) {
      if (
        (activeModalEl && activeModalEl.contains(el)) ||
        el.closest('dialog[open], [role="dialog"], [aria-modal="true"], [class*="modal" i], [class*="drawer" i]')
      ) {
        return 'modal';
      }
      if (el.closest('header, [role="banner"]')) return 'header';
      if (
        el.closest(
          'nav, [role="navigation"], [role="tablist"], [class*="navbar"], [class*="nav-"], [class*="channel"], [class*="subnav"]'
        )
      ) {
        return 'nav';
      }
      if (el.closest('footer, [role="contentinfo"]')) return 'footer';
      if (el.closest('aside, [role="complementary"], [class*="sidebar"]')) return 'sidebar';
      return 'main';
    }

    document.querySelectorAll('[data-wh-uid]').forEach((el) => el.removeAttribute('data-wh-uid'));

    const interactiveQuery =
      'a[href], button, [role="button"], [role="tab"], [role="link"], [role="menuitem"], input:not([type="hidden"]), textarea, select, summary, [onclick], [class*="expand"], [class*="unfold"], [class*="toggle"], [class*="show-more"]';
    const rawNodes = [];
    const seenRaw = new Set();
    const pushInteractive = (nodes) => {
      for (const n of nodes) {
        if (rawNodes.length >= 1600) break;
        if (!seenRaw.has(n)) {
          seenRaw.add(n);
          rawNodes.push(n);
        }
      }
    };
    if (activeModalEl) {
      pushInteractive(Array.from(activeModalEl.querySelectorAll(interactiveQuery)));
    }
    pushInteractive(Array.from(document.querySelectorAll(interactiveQuery)));

    const scored = [];
    const seenEl = new Set();

    for (const el of rawNodes) {
      if (seenEl.has(el)) continue;
      if (el.id && el.id.startsWith('__wh-')) continue;
      if (!isVisible(el, 6)) continue;
      seenEl.add(el);

      const tag = el.tagName.toLowerCase();
      const role =
        el.getAttribute('role') ||
        (tag === 'a'
          ? 'link'
          : tag === 'input' || tag === 'textarea'
            ? 'textbox'
            : tag === 'select'
              ? 'combobox'
              : 'button');
      const text = (
        el.innerText ||
        el.getAttribute('aria-label') ||
        el.getAttribute('title') ||
        el.getAttribute('placeholder') ||
        el.getAttribute('value') ||
        ''
      )
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 64);

      const isInput = tag === 'input' || tag === 'textarea' || tag === 'select';
      if (!isInput && !text) continue;

      const region = detectRegion(el);
      const isExpand =
        !isInput &&
        text.length <= 24 &&
        (EXPAND_RE.test(text) || /expand|unfold|show-?more/i.test(String(el.className || '')));

      let priority = 10;
      if (isExpand) priority += 120;
      if (isInput) priority += 90;
      if (region === 'header' || region === 'nav') priority += 75;
      if (region === 'modal') priority += 65;
      if (tag === 'button' || role === 'button' || role === 'tab') priority += 40;
      if (region === 'footer') priority -= 25;

      const rect = el.getBoundingClientRect();
      if (rect.top >= 0 && rect.top <= 900) priority += 20;
      if (tag === 'a' && text.length >= 2 && text.length <= 16) priority += 25;
      if (tag === 'a' && text.length > 26 && region === 'main') priority -= 15;

      const hrefAttr = el.getAttribute('href');
      const href =
        tag === 'a' && hrefAttr && !hrefAttr.startsWith('javascript:')
          ? el.href || hrefAttr
          : undefined;

      scored.push({
        el,
        priority,
        isExpand,
        role,
        text: text || el.getAttribute('placeholder') || el.getAttribute('name') || tag,
        href,
        region,
        tagName: tag,
        inputType: tag === 'input' ? el.getAttribute('type') || 'text' : undefined,
      });
    }

    scored.sort((a, b) => b.priority - a.priority);

    const interactiveElements = [];
    const expandButtons = [];
    const seenDedup = new Set();
    let uidCounter = 1;

    for (const item of scored) {
      if (interactiveElements.length >= 75) break;
      const dedupKey = item.region + '|' + item.role + '|' + item.text + '|' + (item.href || '');
      if (seenDedup.has(dedupKey) && !item.isExpand) continue;
      seenDedup.add(dedupKey);

      const uid = 'e' + uidCounter++;
      item.el.setAttribute('data-wh-uid', uid);
      const selector = buildUniqueSelector(item.el, { checkAriaLabel: true, maxClasses: 2 });

      interactiveElements.push({
        uid,
        role: item.role,
        text: item.text,
        href: item.href,
        region: item.region,
        selector,
        tagName: item.tagName,
        inputType: item.inputType,
      });

      if (item.isExpand) {
        expandButtons.push({
          uid,
          text: item.text,
          selector,
        });
      }
    }

    let bodyTextSample = bodyText.slice(0, 4800);
    if (activeModalInfo) {
      const modalPrefix = '[当前弹窗/详情面板内容]：' + activeModalInfo.fullText.slice(0, 3600);
      const remainingBudget = Math.max(0, 4800 - modalPrefix.length - 12);
      if (remainingBudget > 80) {
        bodyTextSample = (
          modalPrefix +
          '\n[页面背景内容]：' +
          bodyText.slice(0, remainingBudget)
        ).slice(0, 4800);
      } else {
        bodyTextSample = modalPrefix.slice(0, 4800);
      }
    }

    const activeModal = activeModalInfo
      ? {
          selector: activeModalInfo.selector,
          textLength: activeModalInfo.textLength,
          sampleText: activeModalInfo.sampleText,
        }
      : undefined;

    const scrollableContainers = scrollableList.map(({ el: _el, ...rest }) => rest);

    const commentsCandidate = commentsInfo
      ? {
          containerSelector: commentsInfo.containerSelector,
          itemSelector: commentsInfo.itemSelector,
          count: commentsInfo.count,
          totalLabel: commentsInfo.totalLabel,
          scrollContainerSelector: commentsInfo.scrollContainerSelector,
          expandRepliesSelector: commentsInfo.expandRepliesSelector,
          expandRepliesText: commentsInfo.expandRepliesText,
          sampleHtml: commentsInfo.sampleHtml,
          sampleText: commentsInfo.sampleText,
        }
      : undefined;

    return {
      url: window.location.href,
      title: document.title || '',
      metaDescription: metaDesc.slice(0, 400),
      todayDate: formatLocalDateYMD(new Date()),
      bodyTextSample,
      interactiveElements,
      expandButtons,
      candidateLists: topLists,
      paginationCandidates,
      articleCandidate,
      activeModal,
      scrollableContainers,
      commentsCandidate,
      obstacleSignals: {
        hasPasswordInput,
        hasLoginModalText,
        hasCaptchaSignal,
        suspiciousKeywords: Array.from(new Set(suspiciousKeywords)),
        visibleTextLength,
      },
    };
  }

  // ---------------------------------------------------------------------------
  // 2. Interactive click / fill / scroll actions
  // ---------------------------------------------------------------------------
  function performClickByUid(uid) {
    const el = findByUid(uid);
    if (!el) {
      return {
        ok: false,
        error: '未找到对应 uid 元素（页面可能已变化，请重新 take_snapshot）',
      };
    }

    const tag = el.tagName.toLowerCase();
    const text = (
      el.innerText ||
      el.getAttribute('aria-label') ||
      el.getAttribute('title') ||
      ''
    )
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 64);
    const classes = stableClasses(el, 2);
    const selector =
      el.id && /^[a-zA-Z][a-zA-Z0-9_-]{0,36}$/.test(el.id)
        ? '#' + el.id
        : tag + (classes.length ? '.' + classes.join('.') : '');

    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    flashElementFeedback(el, 380);
    el.click();

    return { ok: true, clickedText: text, selector };
  }

  function performClickByText(text, selector) {
    const targetText = String(text || '').trim().toLowerCase();
    const targetSel = String(selector || '').trim();

    function getLabel(el) {
      return (
        el.innerText ||
        el.getAttribute('aria-label') ||
        el.getAttribute('title') ||
        el.textContent ||
        ''
      )
        .replace(/\s+/g, ' ')
        .trim();
    }

    let chosen = null;

    if (targetSel) {
      const matched = safeQueryAll(targetSel).filter((el) => isVisible(el));
      if (targetText) {
        chosen =
          matched.find((el) => getLabel(el).toLowerCase() === targetText) ||
          matched.find((el) => getLabel(el).toLowerCase().includes(targetText)) ||
          matched[0] ||
          null;
      } else {
        chosen = matched[0] || null;
      }
    }

    if (!chosen && targetText) {
      const clickables = Array.from(
        document.querySelectorAll(
          'a, button, [role="button"], [role="tab"], [role="menuitem"], summary, span[onclick], div[onclick], [class*="expand"], [class*="more"]'
        )
      ).filter((el) => isVisible(el));

      chosen =
        clickables.find((el) => getLabel(el).toLowerCase() === targetText) ||
        clickables.find((el) => {
          const lbl = getLabel(el).toLowerCase();
          return lbl.length <= 28 && lbl.includes(targetText);
        }) ||
        null;
    }

    if (!chosen) {
      return {
        ok: false,
        error: '未找到匹配的可点击元素: ' + (String(text || '').trim() || targetSel),
      };
    }

    chosen.scrollIntoView({ behavior: 'smooth', block: 'center' });
    flashElementFeedback(chosen, 350);
    chosen.click();

    return {
      ok: true,
      clickedText: getLabel(chosen).slice(0, 64),
      selector: targetSel || chosen.tagName.toLowerCase(),
    };
  }

  function setInputValueCompat(el, textValue) {
    const str = String(textValue ?? '');
    if (el.isContentEditable) {
      el.textContent = str;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return;
    }
    const tag = el.tagName.toUpperCase();
    const proto =
      tag === 'TEXTAREA'
        ? HTMLTextAreaElement.prototype
        : tag === 'SELECT'
          ? HTMLSelectElement.prototype
          : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    if (setter) {
      setter.call(el, str);
    } else {
      el.value = str;
    }
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function submitElementCompat(el) {
    el.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true })
    );
    el.dispatchEvent(
      new KeyboardEvent('keypress', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true })
    );
    el.dispatchEvent(
      new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true })
    );
    if (el.form && typeof el.form.requestSubmit === 'function') {
      el.form.requestSubmit();
    } else if (el.form && typeof el.form.submit === 'function') {
      el.form.submit();
    }
  }

  function performFillByUid(uid, text, submit) {
    const el = findByUid(uid);
    if (!el) {
      return { ok: false, error: '未找到对应 uid 输入框' };
    }
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    flashElementFeedback(el, 380);
    el.focus();
    setInputValueCompat(el, text);

    if (submit) {
      submitElementCompat(el);
    }

    const tag = el.tagName.toLowerCase();
    const selector = el.id
      ? '#' + el.id
      : tag + (el.getAttribute('name') ? '[name="' + el.getAttribute('name') + '"]' : '');
    return { ok: true, selector };
  }

  function findAutoScrollTarget(explicitSelector) {
    const selTrim = typeof explicitSelector === 'string' ? explicitSelector.trim() : '';
    if (selTrim && selTrim !== 'window') {
      const explicitEl = safeQuery(selTrim);
      if (explicitEl && explicitEl !== document.body && explicitEl !== document.documentElement) {
        if (explicitEl.scrollHeight > explicitEl.clientHeight + 4) {
          return { el: explicitEl, scrolledTarget: selTrim };
        }
        const nestedScroll = Array.from(explicitEl.querySelectorAll('div, section, ul')).find((n) =>
          isScrollableEl(n, 160, 120, 24)
        );
        if (nestedScroll) {
          const nestedSel =
            buildUniqueSelector(nestedScroll, { rejectRoot: true, maxClasses: 2 }) || selTrim;
          return { el: nestedScroll, scrolledTarget: nestedSel };
        }
        return { el: explicitEl, scrolledTarget: selTrim };
      }
    }

    const activeModalInfo = detectActiveModal();
    const activeModalEl = activeModalInfo?.el || null;

    if (activeModalEl) {
      const modalScrolls = detectScrollableContainers(activeModalEl).filter((c) => c.inModal);
      if (modalScrolls.length > 0) {
        return { el: modalScrolls[0].el, scrolledTarget: modalScrolls[0].selector };
      }
      // Relaxed threshold inside modal (height >= 120, overflow > 24)
      const modalNodes = [
        activeModalEl,
        ...Array.from(activeModalEl.querySelectorAll('div, section, ul, main, article')),
      ].slice(0, 600);
      let bestEl = null;
      let bestOverflow = 0;
      for (const n of modalNodes) {
        if (!isScrollableEl(n, 160, 120, 24)) continue;
        const overflow = n.scrollHeight - n.clientHeight;
        if (overflow > bestOverflow) {
          bestOverflow = overflow;
          bestEl = n;
        }
      }
      if (bestEl) {
        const bestSel =
          buildUniqueSelector(bestEl, { rejectRoot: true, maxClasses: 2 }) || activeModalInfo.selector;
        return { el: bestEl, scrolledTarget: bestSel };
      }
    }

    // Outside modal: check explicit comment scrollable container or full-viewport SPA scroller
    const commentInfo = detectCommentsCandidate(document, null);
    if (commentInfo?.scrollEl && isScrollableEl(commentInfo.scrollEl, 240, 200, 24)) {
      return {
        el: commentInfo.scrollEl,
        scrolledTarget:
          commentInfo.scrollContainerSelector ||
          buildUniqueSelector(commentInfo.scrollEl, { rejectRoot: true, maxClasses: 2 }) ||
          'window',
      };
    }

    const windowCanScroll =
      (document.documentElement.scrollHeight || 0) > window.innerHeight + 40;
    if (!windowCanScroll) {
      const pageScrolls = detectScrollableContainers(null);
      if (pageScrolls.length > 0) {
        return { el: pageScrolls[0].el, scrolledTarget: pageScrolls[0].selector };
      }
    }

    return { el: null, scrolledTarget: 'window' };
  }

  function getScrollPosition(targetEl = null, scrolledTarget = 'window') {
    if (targetEl && targetEl instanceof Element) {
      const scrollY = Math.round(targetEl.scrollTop || 0);
      const scrollHeight = Math.round(targetEl.scrollHeight || 0);
      const clientHeight = targetEl.clientHeight || 0;
      const atBottom = targetEl.scrollTop + clientHeight >= scrollHeight - 40;
      return { scrollY, scrollHeight, atBottom, scrolledTarget };
    }
    const scrollY = Math.round(window.scrollY || 0);
    const scrollHeight = Math.round(document.documentElement.scrollHeight || 0);
    const atBottom = window.scrollY + window.innerHeight >= scrollHeight - 40;
    return { scrollY, scrollHeight, atBottom, scrolledTarget: 'window' };
  }

  async function scrollTargetToBottom(targetEl = null, stepDelayMs = 420) {
    for (let step = 1; step <= 3; step++) {
      if (targetEl) {
        const maxTop = Math.max(0, (targetEl.scrollHeight || 0) - (targetEl.clientHeight || 0));
        const curTop = targetEl.scrollTop || 0;
        const nextTop = step === 3 ? maxTop : Math.round(curTop + ((maxTop - curTop) * step) / 3);
        if (typeof targetEl.scrollTo === 'function') {
          targetEl.scrollTo({ top: nextTop, behavior: 'smooth' });
        } else {
          targetEl.scrollTop = nextTop;
        }
        targetEl.dispatchEvent(new Event('scroll'));
      } else {
        const docH = Math.max(
          document.documentElement.scrollHeight || 0,
          document.body?.scrollHeight || 0
        );
        const maxY = Math.max(0, docH - window.innerHeight);
        const curY = window.scrollY || 0;
        const nextY = step === 3 ? maxY : Math.round(curY + ((maxY - curY) * step) / 3);
        window.scrollTo({ top: nextY, behavior: 'smooth' });
      }
      window.dispatchEvent(new Event('scroll'));
      await sleep(stepDelayMs);
    }
  }

  function performScrollStep(params = {}) {
    const direction = params.direction === 'up' ? 'up' : 'down';
    const sign = direction === 'up' ? -1 : 1;
    const selector =
      typeof params.selector === 'string' && params.selector.trim()
        ? params.selector.trim()
        : undefined;
    const { el: targetEl, scrolledTarget } = findAutoScrollTarget(selector);

    if (params.returnToTop) {
      if (targetEl) {
        if (typeof targetEl.scrollTo === 'function') {
          targetEl.scrollTo({ top: 0, behavior: 'auto' });
        } else {
          targetEl.scrollTop = 0;
        }
        targetEl.dispatchEvent(new Event('scroll'));
      } else {
        window.scrollTo({ top: 0, behavior: 'auto' });
      }
      window.dispatchEvent(new Event('scroll'));
      return getScrollPosition(targetEl, scrolledTarget);
    }

    if (params.toBottom) {
      const stepIndex = Math.max(1, Number(params.stepIndex) || 1);
      const totalSteps = Math.max(stepIndex, Number(params.totalSteps) || 3);
      if (targetEl) {
        const maxTop = Math.max(0, (targetEl.scrollHeight || 0) - (targetEl.clientHeight || 0));
        const curTop = targetEl.scrollTop || 0;
        const nextTop =
          stepIndex >= totalSteps
            ? maxTop
            : Math.round(curTop + ((maxTop - curTop) * stepIndex) / totalSteps);
        if (typeof targetEl.scrollTo === 'function') {
          targetEl.scrollTo({ top: nextTop, behavior: 'auto' });
        } else {
          targetEl.scrollTop = nextTop;
        }
        targetEl.dispatchEvent(new Event('scroll'));
      } else {
        const docH = Math.max(
          document.documentElement.scrollHeight || 0,
          document.body?.scrollHeight || 0
        );
        const maxY = Math.max(0, docH - window.innerHeight);
        const curY = window.scrollY || 0;
        const nextY =
          stepIndex >= totalSteps
            ? maxY
            : Math.round(curY + ((maxY - curY) * stepIndex) / totalSteps);
        window.scrollTo({ top: nextY, behavior: 'auto' });
      }
      window.dispatchEvent(new Event('scroll'));
      return getScrollPosition(targetEl, scrolledTarget);
    }

    if (targetEl) {
      const delta = Math.max(240, Math.floor((targetEl.clientHeight || 400) * 0.72)) * sign;
      if (typeof targetEl.scrollBy === 'function') {
        targetEl.scrollBy({ top: delta, behavior: 'auto' });
      } else {
        targetEl.scrollTop += delta;
      }
      targetEl.dispatchEvent(new Event('scroll'));
    } else {
      const delta = Math.max(320, Math.floor(window.innerHeight * 0.72)) * sign;
      window.scrollBy({ top: delta, behavior: 'auto' });
    }
    window.dispatchEvent(new Event('scroll'));
    return getScrollPosition(targetEl, scrolledTarget);
  }

  async function performScrollPage(
    direction = 'down',
    times = 2,
    returnToTop = false,
    selector = undefined,
    toBottom = false
  ) {
    const steps = Math.max(1, Math.min(10, Math.floor(Number(times) || 2)));
    const sign = direction === 'up' ? -1 : 1;
    const { el: targetEl, scrolledTarget } = findAutoScrollTarget(selector);

    if (toBottom) {
      await scrollTargetToBottom(targetEl, 450);
    } else {
      for (let i = 0; i < steps; i++) {
        if (targetEl) {
          const delta = Math.max(240, Math.floor((targetEl.clientHeight || 400) * 0.72)) * sign;
          if (typeof targetEl.scrollBy === 'function') {
            targetEl.scrollBy({ top: delta, behavior: 'smooth' });
          } else {
            targetEl.scrollTop += delta;
          }
          targetEl.dispatchEvent(new Event('scroll'));
        } else {
          const delta = Math.max(320, Math.floor(window.innerHeight * 0.72)) * sign;
          window.scrollBy({ top: delta, behavior: 'smooth' });
        }
        window.dispatchEvent(new Event('scroll'));
        await sleep(randomBetween(400, 680));
      }
    }

    if (returnToTop) {
      if (targetEl) {
        if (typeof targetEl.scrollTo === 'function') {
          targetEl.scrollTo({ top: 0, behavior: 'smooth' });
        } else {
          targetEl.scrollTop = 0;
        }
        targetEl.dispatchEvent(new Event('scroll'));
      } else {
        window.scrollTo({ top: 0, behavior: 'smooth' });
      }
      window.dispatchEvent(new Event('scroll'));
      await sleep(450);
    }

    return getScrollPosition(targetEl, scrolledTarget);
  }

  function performPreActionClick(selector) {
    const el = safeQuery(selector);
    if (!el) return { ok: false };
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    flashElementFeedback(el, 320);
    el.click();
    return { ok: true };
  }

  function performPreActionType(selector, text, submit) {
    const el = safeQuery(selector);
    if (!el) return { ok: false };
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    flashElementFeedback(el, 320);
    el.focus();
    setInputValueCompat(el, text);
    if (submit) {
      submitElementCompat(el);
    }
    return { ok: true };
  }

  function performPaginationClick(selector) {
    const el = safeQuery(selector);
    if (!el) return { found: false, reason: '未找到下一页按钮' };
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') {
      return { found: false, reason: '下一页按钮已隐藏' };
    }
    if (
      el.disabled ||
      el.getAttribute('aria-disabled') === 'true' ||
      el.classList.contains('disabled')
    ) {
      return { found: false, reason: '下一页按钮已禁用（已到末页）' };
    }
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    flashElementFeedback(el, 350);
    el.click();
    return { found: true };
  }

  // ---------------------------------------------------------------------------
  // 3. execute_plugin_extract (pure declarative CSS list / article extraction)
  // ---------------------------------------------------------------------------
  function executePluginExtract(rule) {
    if (!rule || typeof rule !== 'object') {
      return { pageType: 'list', columns: [], rows: [], matchedCount: 0 };
    }

    if (rule.pageType === 'article') {
      const titleEl = safeQuery(rule.titleSelector) || document.querySelector('h1');
      const authorEl = safeQuery(rule.authorSelector);
      const dateEl = safeQuery(rule.dateSelector);
      const contentEl =
        safeQuery(rule.contentSelector) ||
        document.querySelector('article') ||
        document.querySelector('main') ||
        document.body;

      if (contentEl) {
        applyHighlights([contentEl], '已高亮提取正文容器');
      }

      const title = (titleEl?.innerText || titleEl?.textContent || document.title || '')
        .replace(/\s+/g, ' ')
        .trim();
      const author = authorEl
        ? (authorEl.innerText || authorEl.textContent || '').replace(/\s+/g, ' ').trim()
        : undefined;
      const publishedAt = dateEl
        ? (dateEl.innerText || dateEl.textContent || '').replace(/\s+/g, ' ').trim()
        : undefined;

      let markdown = '';
      let plainSummary = '';
      if (contentEl) {
        const clone = contentEl.cloneNode(true);
        const defaultRemovals = ['script', 'style', 'noscript', 'iframe', 'svg', 'template'];
        const allRemovals = defaultRemovals.concat(
          Array.isArray(rule.removeSelectors) ? rule.removeSelectors : []
        );
        for (const remSel of allRemovals) {
          if (!remSel || typeof remSel !== 'string') continue;
          try {
            clone.querySelectorAll(remSel).forEach((n) => n.remove());
          } catch {
            // Ignore invalid selector
          }
        }
        markdown = nodeToMarkdown(clone, 0, false)
          .replace(/[ \t]+\n/g, '\n')
          .replace(/\n{3,}/g, '\n\n')
          .trim();
        plainSummary = (clone.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 180);
      }

      const columns = [
        { key: 'title', label: '标题' },
        { key: 'author', label: '作者' },
        { key: 'publishedAt', label: '发布时间' },
        { key: 'url', label: '链接' },
        { key: 'summary', label: '摘要' },
      ];
      const rows = markdown
        ? [
            {
              title,
              author: author || '',
              publishedAt: publishedAt || '',
              url: window.location.href,
              summary: plainSummary,
            },
          ]
        : [];

      return {
        pageType: 'article',
        columns,
        rows,
        article: {
          title,
          url: window.location.href,
          author,
          publishedAt,
          summary: plainSummary,
          markdown,
        },
        matchedCount: markdown ? 1 : 0,
      };
    }

    // List mode
    const fields = Array.isArray(rule.fields) ? rule.fields : [];
    const columns = fields.map((f) => ({ key: f.key, label: f.label || f.key }));
    if (!rule.itemSelector || !String(rule.itemSelector).trim()) {
      return { pageType: 'list', columns, rows: [], matchedCount: 0 };
    }

    const items = safeQueryAll(rule.itemSelector);
    if (items.length === 0) {
      clearHighlights();
      return { pageType: 'list', columns, rows: [], matchedCount: 0 };
    }

    applyHighlights(items, '已高亮提取 ' + items.length + ' 项');

    function splitTopLevelSelectors(sel) {
      const parts = [];
      let cur = '';
      let paren = 0;
      let bracket = 0;
      let quote = null;
      for (let i = 0; i < sel.length; i++) {
        const ch = sel[i];
        if (quote) {
          cur += ch;
          if (ch === quote && sel[i - 1] !== '\\') quote = null;
          continue;
        }
        if (ch === '"' || ch === "'") { quote = ch; cur += ch; }
        else if (ch === '(') { paren++; cur += ch; }
        else if (ch === ')') { paren = Math.max(0, paren - 1); cur += ch; }
        else if (ch === '[') { bracket++; cur += ch; }
        else if (ch === ']') { bracket = Math.max(0, bracket - 1); cur += ch; }
        else if (ch === ',' && paren === 0 && bracket === 0) {
          if (cur.trim()) parts.push(cur.trim());
          cur = '';
        } else {
          cur += ch;
        }
      }
      if (cur.trim()) parts.push(cur.trim());
      return parts.length > 0 ? parts : [sel];
    }

    function queryBestFieldElement(scope, sel, attr) {
      if (!scope || !sel) return null;
      const mode = typeof attr === 'string' && attr.trim() ? attr.trim() : 'text';
      const parts = splitTopLevelSelectors(sel);
      let firstMatched = null;
      for (const part of parts) {
        const matches = safeQueryAll(part, scope);
        if (matches.length === 0) continue;
        if (!firstMatched) firstMatched = matches[0];
        const limit = Math.min(matches.length, 12);
        for (let i = 0; i < limit; i++) {
          const cand = matches[i];
          const val = readAttr(cand, mode).trim();
          if (!val) continue;
          if (mode === 'href' && (/^javascript:/i.test(val) || val === '#')) continue;
          return cand;
        }
      }
      return firstMatched;
    }

    const rows = [];
    for (const item of items) {
      const row = {};
      let hasValue = false;
      for (const field of fields) {
        let target = null;
        const sel = (field.selector || '').trim();
        if (!sel || sel === ':self') {
          target = item;
        } else if (sel.startsWith('+')) {
          const sib = item.nextElementSibling;
          if (sib) {
            let sub = sel.slice(1).trim();
            const sibTag = sib.tagName.toLowerCase();
            if (sub.toLowerCase().startsWith(sibTag + ' ')) {
              sub = sub.slice(sibTag.length).trim();
            } else if (sub.toLowerCase() === sibTag || sub === ':self') {
              sub = '';
            }
            target = !sub ? sib : queryBestFieldElement(sib, sub, field.attr);
          }
        } else {
          target = queryBestFieldElement(item, sel, field.attr);
        }
        const rawVal = readAttr(target, field.attr);
        const cleanVal = applyTransform(rawVal, field.transform);
        row[field.key] = cleanVal;
        if (cleanVal) hasValue = true;
      }
      if (hasValue) {
        rows.push(row);
      }
    }

    return {
      pageType: 'list',
      columns,
      rows,
      matchedCount: items.length,
    };
  }

  // ---------------------------------------------------------------------------
  // 4. extract_detail_article (clean Markdown + summary + modal + comments)
  // ---------------------------------------------------------------------------
  function extractSingleCommentData(itemEl, cRule = {}, containerEl = null) {
    if (!itemEl || !(itemEl instanceof Element)) return null;

    const clsStr = typeof itemEl.className === 'string' ? itemEl.className : '';
    const replyParent =
      itemEl.closest &&
      itemEl.closest(
        '[class*="reply-container" i], [class*="sub-comment" i], [class*="replies" i], [class*="reply-list" i]'
      );
    const isReply = Boolean(
      /reply|sub-?comment|comment-item-sub|child-?comment/i.test(clsStr) ||
        (replyParent && (!containerEl || containerEl.contains(replyParent)))
    );

    const queryText = (selectors, maxLen = 120) => {
      for (const sel of selectors) {
        if (!sel || typeof sel !== 'string' || !sel.trim()) continue;
        const node = queryOneDeep(itemEl, sel);
        if (!node) continue;
        const txt = getDeepText(node);
        if (txt && txt.length <= maxLen) return txt;
      }
      return '';
    };

    const author = queryText(
      [
        cRule.authorSelector,
        '.hnuser',
        '.nick',
        '#user-name',
        '.author .name',
        '.author-wrapper .name',
        '.name',
        '[class*="author" i]',
        '[class*="username" i]',
        '[class*="user-name" i]',
        '[class*="nick" i]',
        'a[href*="/user/"]',
      ],
      60
    );

    let content = '';
    const contentSelectors = [
      cRule.contentSelector,
      '.commtext',
      '.p_content',
      '[slot="comment"]',
      '.content .note-text',
      '.comment-content',
      '.content',
      '[class*="commtext" i]',
      '[class*="p_content" i]',
      '[class*="comment-text" i]',
      '[class*="comment-content" i]',
      '[class*="note-text" i]',
      '[class*="reply-content" i]',
      'p',
    ];
    for (const sel of contentSelectors) {
      if (!sel || typeof sel !== 'string' || !sel.trim()) continue;
      const node = queryOneDeep(itemEl, sel);
      if (!node) continue;
      const clone = node.cloneNode(true);
      clone
        .querySelectorAll(
          'script, style, svg, button, [role="button"], [class*="reply-container" i], [class*="sub-comment" i]'
        )
        .forEach((n) => n.remove());
      let txt = (clone.innerText || clone.textContent || '').replace(/\s+/g, ' ').trim();
      if (!txt && node.shadowRoot) {
        txt = getDeepText(node);
      }
      if (txt) {
        content = txt;
        break;
      }
    }

    const time = queryText(
      [
        cRule.timeSelector,
        '.age',
        '.info .date',
        '.date',
        'time',
        '[class*="age" i]',
        '[class*="time" i]',
        '[class*="date" i]',
        '[class*="location" i]',
      ],
      48
    );

    let likes = queryText(
      [
        cRule.likesSelector,
        '[class*="support" i]',
        '.like-wrapper .count',
        '.like .count',
        '[class*="like" i] [class*="count" i]',
        '[class*="like-count" i]',
        '[class*="upvote" i]',
        '[class*="digg" i]',
        '[class*="score" i]',
      ],
      24
    );
    if (likes && !/\d/.test(likes)) {
      likes = '';
    }

    if (!content) {
      const clone = itemEl.cloneNode(true);
      clone
        .querySelectorAll(
          'script, style, svg, button, [role="button"], [class*="reply-container" i], [class*="sub-comment" i], [class*="like-wrapper" i], [class*="interactions" i]'
        )
        .forEach((n) => n.remove());
      let fallback = (clone.innerText || clone.textContent || '').replace(/\s+/g, ' ').trim();
      if (!fallback && itemEl.shadowRoot) {
        fallback = getDeepText(itemEl);
      }
      if (author && fallback.startsWith(author)) {
        fallback = fallback.slice(author.length).trim();
      }
      if (time && fallback.endsWith(time)) {
        fallback = fallback.slice(0, fallback.length - time.length).trim();
      }
      fallback = fallback
        .replace(/(?:^|\s)(?:回复|点赞|赞|举报|收起|作者|楼主)(?=\s|$)/g, ' ')
        .replace(/展开\s*\d*\s*条?回复/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      if (!fallback) {
        const imgInContent = queryOneDeep(
          itemEl,
          '[class*="content" i] img, [class*="note-text" i] img, [class*="comment-picture" i] img'
        );
        if (imgInContent) {
          const alt = (imgInContent.getAttribute('alt') || '').trim();
          fallback = alt ? `[${alt.replace(/[\[\]]/g, '')}]` : '[图片/表情]';
        }
      }
      content = fallback;
    }

    content = content.replace(/\s+/g, ' ').trim().slice(0, 1200);
    if (!content) return null;

    return {
      author: author || '',
      content,
      time: time || '',
      likes: likes || '',
      isReply,
    };
  }

  function findCommentAnchorEl(searchRoot, cRule = {}) {
    if (cRule.containerSelector && String(cRule.containerSelector).trim()) {
      const sel = String(cRule.containerSelector).trim();
      const found =
        queryOneDeep(searchRoot, sel) ||
        (searchRoot !== document ? queryOneDeep(document, sel) : null);
      if (found) return found;
    }

    const containerHits = queryAllDeep(searchRoot, COMMENT_CONTAINER_SELECTORS, 50).filter((el) => {
      if (el === document.body || el === document.documentElement) return false;
      if (el.id && el.id.startsWith('__wh-')) return false;
      const tag = el.tagName.toLowerCase();
      if (['input', 'textarea', 'button', 'svg', 'img', 'a', 'script', 'style'].includes(tag)) {
        return false;
      }
      const clsStr = typeof el.className === 'string' ? el.className : '';
      if (/(comment-?input|comment-?bar|comment-?btn|comment-?icon|comment-?editor)/i.test(clsStr)) {
        return false;
      }
      const style = window.getComputedStyle(el);
      return Boolean(style && style.display !== 'none' && style.visibility !== 'hidden');
    });
    if (containerHits.length > 0) {
      return containerHits[0];
    }

    // Fallback: short heading/label node mentioning 评论 / Comments
    const headingRe = /(?:评论|comments?)/i;
    const nodes = queryAllDeep(searchRoot, 'h1, h2, h3, h4, section, div, span, p', 1200);
    for (const node of nodes) {
      if (node.id && node.id.startsWith('__wh-')) continue;
      if (node.closest && node.closest('nav, header')) continue;
      if (node.children.length > 3) continue;
      const txt = getDeepText(node);
      if (txt.length < 2 || txt.length > 36) continue;
      if (headingRe.test(txt)) {
        return node;
      }
    }
    return null;
  }

  async function extractCommentsFromPage(cRule = {}, modalEl = null) {
    const searchRoot = modalEl || document;
    const scrollTimes = Math.max(
      0,
      Math.min(8, Number.isFinite(Number(cRule.scrollTimes)) ? Number(cRule.scrollTimes) : 2)
    );
    const maxComments = Math.max(1, Math.min(100, Number(cRule.maxComments) || 20));

    // 0. Anchor scroll to trigger lazy-loaded comment AJAX (e.g. bottom-of-article comments)
    const anchorEl = findCommentAnchorEl(searchRoot, cRule);
    if (anchorEl) {
      try {
        anchorEl.scrollIntoView({ behavior: 'auto', block: 'center' });
        const scrollAnc = findScrollableAncestorDeep(anchorEl);
        if (scrollAnc) {
          scrollAnc.dispatchEvent(new Event('scroll'));
        }
        window.dispatchEvent(new Event('scroll'));
      } catch {
        // Ignore transient scroll error
      }
      await sleep(1000);
    } else if (!modalEl) {
      await scrollTargetToBottom(null, 350);
      await sleep(950);
    }

    // 1. Scroll comment container to trigger lazy-loaded comments
    const initialDetected = detectCommentsCandidate(searchRoot, modalEl);
    let scrollEl = null;
    let usedCommentScrollSelector = undefined;

    if (cRule.scrollContainerSelector && String(cRule.scrollContainerSelector).trim()) {
      const sel = String(cRule.scrollContainerSelector).trim();
      if (sel !== 'window') {
        scrollEl = queryOneDeep(document, sel);
      }
      usedCommentScrollSelector = sel;
    } else if (initialDetected?.scrollEl) {
      scrollEl = initialDetected.scrollEl;
      usedCommentScrollSelector =
        initialDetected.scrollContainerSelector ||
        buildSelectorForAnyNode(scrollEl, { rejectRoot: true, maxClasses: 2 }) ||
        undefined;
    } else {
      const auto = findAutoScrollTarget();
      scrollEl = auto.el;
      usedCommentScrollSelector = auto.scrolledTarget;
    }

    for (let i = 0; i < scrollTimes; i++) {
      if (scrollEl) {
        const delta = Math.max(240, Math.floor((scrollEl.clientHeight || 400) * 0.78));
        if (typeof scrollEl.scrollBy === 'function') {
          scrollEl.scrollBy({ top: delta, behavior: 'smooth' });
        } else {
          scrollEl.scrollTop += delta;
        }
        scrollEl.dispatchEvent(new Event('scroll'));
      } else {
        const delta = Math.max(320, Math.floor(window.innerHeight * 0.75));
        window.scrollBy({ top: delta, behavior: 'smooth' });
      }
      window.dispatchEvent(new Event('scroll'));
      await sleep(400);
    }

    // 2. Expand up to 5 reply buttons (piercing open Shadow DOM)
    const afterScrollDetected = detectCommentsCandidate(searchRoot, modalEl);
    const commentScope =
      (cRule.containerSelector &&
        (queryOneDeep(searchRoot, cRule.containerSelector) ||
          queryOneDeep(document, cRule.containerSelector))) ||
      afterScrollDetected?.containerEl ||
      searchRoot;

    const replyTextNeedle = String(cRule.expandRepliesText || '').trim().toLowerCase();
    const clickedButtons = new Set();
    let expandClicks = 0;

    let expandCandidates = [];
    if (cRule.expandRepliesSelector && String(cRule.expandRepliesSelector).trim()) {
      expandCandidates = queryAllDeep(commentScope, cRule.expandRepliesSelector, 40).filter((el) =>
        isVisible(el)
      );
    }
    if (expandCandidates.length === 0) {
      const rawBtns = queryAllDeep(
        commentScope,
        'a, button, [role="button"], div, span',
        750
      );
      for (const el of rawBtns) {
        if (el.id && el.id.startsWith('__wh-')) continue;
        if (!isVisible(el)) continue;
        if (el.children.length > 2) continue;
        const txt = getDeepText(el);
        if (txt.length < 2 || txt.length > 36) continue;
        const matchesCustom = replyTextNeedle && txt.toLowerCase().includes(replyTextNeedle);
        if (matchesCustom || EXPAND_REPLIES_RE.test(txt)) {
          expandCandidates.push(el);
        }
      }
    }

    for (const btn of expandCandidates) {
      if (expandClicks >= 5) break;
      if (clickedButtons.has(btn)) continue;
      if (!btn.isConnected || !isVisible(btn)) continue;
      let duplicateFamily = false;
      for (const prev of clickedButtons) {
        if (prev.contains(btn) || btn.contains(prev)) {
          duplicateFamily = true;
          break;
        }
      }
      if (duplicateFamily) continue;

      clickedButtons.add(btn);
      try {
        btn.scrollIntoView({ behavior: 'smooth', block: 'center' });
        flashElementFeedback(btn, 280);
        btn.click();
        expandClicks++;
        await sleep(320);
      } catch {
        // Ignore click error on transient reply toggle
      }
    }

    if (expandClicks > 0) {
      await sleep(250);
    }

    // 3. Re-detect comment container & extract up to maxComments deduplicated items (open Shadow DOM aware)
    const finalDetected = detectCommentsCandidate(searchRoot, modalEl);
    const containerEl =
      (cRule.containerSelector &&
        (queryOneDeep(searchRoot, cRule.containerSelector) ||
          queryOneDeep(document, cRule.containerSelector))) ||
      finalDetected?.containerEl ||
      null;

    const usedCommentsSelector =
      (cRule.containerSelector && String(cRule.containerSelector).trim()) ||
      finalDetected?.containerSelector ||
      undefined;

    let itemNodes = [];
    let usedCommentItemSelector = undefined;

    if (cRule.itemSelector && String(cRule.itemSelector).trim()) {
      const sel = String(cRule.itemSelector).trim();
      itemNodes = queryAllDeep(containerEl || searchRoot, sel, 300);
      if (itemNodes.length === 0) {
        itemNodes = queryAllDeep(document, sel, 300);
      }
      if (itemNodes.length > 0) {
        usedCommentItemSelector = sel;
      }
    }

    if (itemNodes.length === 0 && containerEl) {
      const found = findCommentItemsInContainer(containerEl);
      itemNodes = found.items;
      usedCommentItemSelector = found.itemSelector || undefined;
    }

    if (itemNodes.length === 0) {
      for (const sel of COMMENT_ITEM_SELECTORS) {
        const matched = queryAllDeep(searchRoot, sel, 300).filter((el) => isVisible(el));
        if (matched.length > 0) {
          itemNodes = matched;
          usedCommentItemSelector = sel;
          break;
        }
      }
    }

    // Avoid outer wrappers containing >= 2 other matched comment items
    if (itemNodes.length > 1) {
      const leafNodes = itemNodes.filter((el) => {
        let nested = 0;
        for (const other of itemNodes) {
          if (other !== el && el.contains(other)) nested++;
        }
        return nested < 2;
      });
      if (leafNodes.length > 0) {
        itemNodes = leafNodes;
      }
    }

    const comments = [];
    const seenComments = new Set();
    for (const itemEl of itemNodes) {
      if (comments.length >= maxComments) break;
      const parsed = extractSingleCommentData(itemEl, cRule, containerEl);
      if (!parsed) continue;
      const dedupKey = (parsed.author + '|' + parsed.content).toLowerCase().replace(/\s+/g, ' ');
      if (seenComments.has(dedupKey)) continue;
      seenComments.add(dedupKey);
      comments.push(parsed);
    }

    const rawTotalLabel =
      extractTotalCommentLabel(containerEl, searchRoot) || finalDetected?.totalLabel || '';
    const commentCount =
      rawTotalLabel || (comments.length > 0 ? String(comments.length) : undefined);

    const commentsText =
      comments.length > 0
        ? comments
            .map((c, idx) => {
              const prefix = c.isReply ? `${idx + 1}. [回复] ` : `${idx + 1}. `;
              const authorPart = c.author ? `**${c.author}**` : '**匿名用户**';
              const metaParts = [];
              if (c.time) metaParts.push(c.time);
              if (c.likes) metaParts.push(`赞 ${c.likes}`);
              const meta = metaParts.length > 0 ? `（${metaParts.join(' · ')}）` : '';
              return `${prefix}${authorPart}${meta}：${c.content}`;
            })
            .join('\n')
        : undefined;

    return {
      comments: comments.length > 0 ? comments : undefined,
      commentCount,
      commentsText,
      usedCommentsSelector,
      usedCommentItemSelector,
      usedCommentScrollSelector,
    };
  }

  async function extractDetailArticle(rule = {}) {
    const activeModalInfo = detectActiveModal();
    const modalEl = activeModalInfo?.el || null;
    const primaryRoot = modalEl || document;

    let chosenEl = null;
    let chosenResult = { markdown: '', plainLength: 0 };
    let usedSelector = undefined;

    if (rule && typeof rule.contentSelector === 'string' && rule.contentSelector.trim()) {
      const matched = safeQuery(rule.contentSelector, primaryRoot) || safeQuery(rule.contentSelector);
      if (matched) {
        const res = extractCleanDetailMarkdown(matched, rule.removeSelectors);
        if (res.plainLength >= 60 || res.plainLength > chosenResult.plainLength) {
          chosenEl = matched;
          chosenResult = res;
          usedSelector = rule.contentSelector.trim();
        }
      }
    }

    // Prioritize foreground activeModal body selectors when no explicit contentSelector was given
    if ((!chosenEl || chosenResult.plainLength < 40) && modalEl) {
      const modalContentSelectors = [
        '#detail-desc',
        '.note-content',
        '.desc',
        '[class*="note-text"]',
        '[class*="detail-desc"]',
        '[class*="post-content"]',
        '[class*="article-content"]',
      ];
      for (const sel of modalContentSelectors) {
        const nodes = safeQueryAll(sel, modalEl);
        for (const node of nodes) {
          if (!isVisible(node)) continue;
          if (node.closest('[class*="comment"]')) continue;
          const res = extractCleanDetailMarkdown(node, rule?.removeSelectors);
          if (res.plainLength >= 10 && res.plainLength > chosenResult.plainLength) {
            chosenEl = node;
            chosenResult = res;
            usedSelector =
              buildUniqueSelector(node, {
                rejectRoot: true,
                skipTestId: true,
                maxClasses: 2,
              }) || sel;
          }
        }
        if (chosenResult.plainLength >= 40) break;
      }
    }

    if (!chosenEl || chosenResult.plainLength < 60) {
      const semanticSelectors = [
        '[itemprop="articleBody"]',
        '[class*="article-body"]',
        '[class*="article-content"]',
        '[class*="story-body"]',
        '[class*="post-content"]',
        '[class*="entry-content"]',
        '.rich_media_content',
        '.markdown-body',
        'main article',
        'article',
        'main',
        '[role="main"]',
      ];

      let bestEl = chosenEl;
      let bestRes = chosenResult;
      let bestScore = chosenResult.plainLength;

      const scanRoots = modalEl ? [modalEl, document] : [document];
      for (const root of scanRoots) {
        for (const sel of semanticSelectors) {
          const nodes = safeQueryAll(sel, root);
          for (const node of nodes) {
            if (!isVisible(node)) continue;
            if (modalEl && root === modalEl && node.closest('[class*="comment"]')) continue;
            const res = extractCleanDetailMarkdown(node, rule?.removeSelectors);
            if (res.plainLength < 40) continue;
            const pTextLen = Array.from(node.querySelectorAll('p'))
              .map((p) => (p.innerText || '').trim().length)
              .reduce((a, b) => a + b, 0);
            const linkLen = Array.from(node.querySelectorAll('a'))
              .map((a) => (a.innerText || '').trim().length)
              .reduce((a, b) => a + b, 0);
            const linkRatio = linkLen / Math.max(1, res.plainLength);
            const modalBonus = root === modalEl ? 1.35 : 1.0;
            const score =
              (pTextLen * 1.4 + res.plainLength * 0.6) * Math.max(0.2, 1 - linkRatio) * modalBonus;
            if (score > bestScore) {
              bestScore = score;
              bestEl = node;
              bestRes = res;
            }
          }
          if (bestRes.plainLength >= 200) break;
        }
        if (bestRes.plainLength >= 60) break;
      }

      if (bestRes.plainLength < 120) {
        const pRoot = modalEl || document;
        const allPs = Array.from(pRoot.querySelectorAll('p')).filter((p) => {
          if (!isVisible(p)) return false;
          if (p.closest('nav, header, footer, aside, [class*="comment"]')) return false;
          return (p.innerText || '').trim().length >= 20;
        });
        const parentScores = new Map();
        for (const p of allPs) {
          const pLen = (p.innerText || '').trim().length;
          let anc = p.parentElement;
          let depth = 0;
          while (anc && anc !== document.body && anc !== document.documentElement && depth < 3) {
            const weight = depth === 0 ? 1.0 : depth === 1 ? 0.75 : 0.45;
            parentScores.set(anc, (parentScores.get(anc) || 0) + pLen * weight);
            anc = anc.parentElement;
            depth++;
          }
        }
        let topParent = null;
        let topParentScore = 0;
        for (const [el, sc] of parentScores.entries()) {
          const linkLen = Array.from(el.querySelectorAll('a'))
            .map((a) => (a.innerText || '').trim().length)
            .reduce((a, b) => a + b, 0);
          const totalLen = Math.max(1, (el.innerText || '').trim().length);
          if (linkLen / totalLen > 0.45) continue;
          if (sc > topParentScore) {
            topParentScore = sc;
            topParent = el;
          }
        }
        if (topParent) {
          const res = extractCleanDetailMarkdown(topParent, rule?.removeSelectors);
          if (res.plainLength > bestRes.plainLength) {
            bestEl = topParent;
            bestRes = res;
          }
        }
      }

      if (bestEl && bestRes.plainLength >= chosenResult.plainLength) {
        chosenEl = bestEl;
        chosenResult = bestRes;
        usedSelector =
          buildUniqueSelector(bestEl, {
            rejectRoot: true,
            checkItemprop: true,
            skipTestId: true,
            allowSemanticTag: true,
            maxClasses: 2,
          }) || usedSelector;
      }
    }

    if (chosenEl) {
      applyHighlights([chosenEl], '已高亮提取正文');
    }

    // Metadata extraction (prioritize activeModal when open)
    const modalTitleEl = modalEl
      ? safeQuery('#detail-title, .title, [class*="note-title"], h1, h2', modalEl)
      : null;
    const titleEl =
      safeQuery(rule?.titleSelector, primaryRoot) ||
      safeQuery(rule?.titleSelector) ||
      modalTitleEl ||
      document.querySelector('article h1, main h1, h1');
    const ogTitle =
      document.querySelector('meta[property="og:title"]')?.getAttribute('content') || '';
    const title = (titleEl?.innerText || titleEl?.textContent || ogTitle || document.title || '')
      .replace(/\s+/g, ' ')
      .trim();

    const findNonCommentInModal = (sel) => {
      if (!modalEl) return null;
      const nodes = safeQueryAll(sel, modalEl);
      return nodes.find((n) => isVisible(n) && !n.closest('[class*="comment"]')) || null;
    };

    const authorEl =
      safeQuery(rule?.authorSelector, primaryRoot) ||
      safeQuery(rule?.authorSelector) ||
      findNonCommentInModal(
        '.author-wrapper .username, .username, [class*="author-name"], [class*="user-name"], [rel="author"], [itemprop="author"]'
      ) ||
      document.querySelector(
        '[rel="author"], [itemprop="author"], [class*="byline"], [class*="author-name"]'
      );
    const metaAuthor =
      document.querySelector('meta[name="author"]')?.getAttribute('content') || '';
    let author = (authorEl?.innerText || authorEl?.textContent || metaAuthor || '')
      .replace(/\s+/g, ' ')
      .trim();
    if (author.length > 80) author = '';

    const dateEl =
      safeQuery(rule?.dateSelector, primaryRoot) ||
      safeQuery(rule?.dateSelector) ||
      findNonCommentInModal(
        '.bottom-container .date, .date, time[datetime], [itemprop="datePublished"], time, [class*="publish-time"]'
      ) ||
      document.querySelector(
        'time[datetime], [itemprop="datePublished"], time, [class*="publish-time"], [class*="article-date"]'
      );
    const metaDate =
      document
        .querySelector('meta[property="article:published_time"]')
        ?.getAttribute('content') || '';
    let publishedAt = (
      dateEl?.innerText ||
      dateEl?.textContent ||
      dateEl?.getAttribute('datetime') ||
      metaDate ||
      ''
    )
      .replace(/\s+/g, ' ')
      .trim();
    if (publishedAt.length > 80) publishedAt = '';

    const extraFields = {};
    if (rule && Array.isArray(rule.extraFields)) {
      for (const field of rule.extraFields) {
        if (!field || !field.key || !field.selector) continue;
        const target = safeQuery(field.selector, primaryRoot) || safeQuery(field.selector);
        const rawVal = readAttr(target, field.attr);
        extraFields[field.key] = applyTransform(rawVal, field.transform);
      }
    }

    // Dedicated summary extraction (AI摘要 / 导语 / summarySelector)
    let summary = '';
    let usedSummarySelector = undefined;
    const cleanSummaryText = (rawText) =>
      String(rawText || '')
        .replace(
          /^(?:AI\s*摘要|AI\s*总结|智能摘要|文章摘要|内容摘要|核心要点|摘要)\s*[:：]?\s*/i,
          ''
        )
        .replace(
          /\s*(?:展开全文|展开摘要|展开|收起|折叠|阅读全文|查看完整摘要|\.\.\.\s*展开)\s*$/g,
          ''
        )
        .replace(/\s+/g, ' ')
        .trim();

    if (rule && typeof rule.summarySelector === 'string' && rule.summarySelector.trim()) {
      const sumEl = safeQuery(rule.summarySelector, primaryRoot) || safeQuery(rule.summarySelector);
      if (sumEl) {
        const sumClone = sumEl.cloneNode(true);
        sumClone
          .querySelectorAll('button, [role="button"], script, style, svg')
          .forEach((n) => n.remove());
        const candidate = cleanSummaryText(sumClone.innerText || sumClone.textContent || '');
        if (candidate.length >= 12) {
          summary = candidate.slice(0, 600);
          usedSummarySelector = rule.summarySelector.trim();
        }
      }
    }

    if (!summary) {
      const summarySelectors = [
        '[class*="ai-summary"]',
        '[class*="aisummary"]',
        '[class*="article-summary"]',
        '[class*="story-summary"]',
        '[class*="news-summary"]',
        '[class*="summary-content"]',
        '[class*="summary-box"]',
        '[class*="abstract"]',
        '[class*="digest"]',
        '[data-testid*="summary"]',
      ];
      for (const sSel of summarySelectors) {
        const el = safeQuery(sSel, primaryRoot) || safeQuery(sSel);
        if (!el || !isVisible(el)) continue;
        const clone = el.cloneNode(true);
        clone
          .querySelectorAll('button, [role="button"], script, style, svg')
          .forEach((n) => n.remove());
        const txt = cleanSummaryText(clone.innerText || clone.textContent || '');
        if (txt.length >= 12 && txt.length <= 900) {
          summary = txt.slice(0, 600);
          usedSummarySelector =
            buildUniqueSelector(el, { rejectRoot: true, skipTestId: true, maxClasses: 2 }) || sSel;
          break;
        }
      }
    }

    if (!summary) {
      const labelNodes = Array.from(
        primaryRoot.querySelectorAll('div, section, aside, p, span, h2, h3, h4')
      ).slice(0, 1200);
      for (const node of labelNodes) {
        if (!isVisible(node)) continue;
        const directTxt = (node.innerText || '').trim();
        if (directTxt.length < 2 || directTxt.length > 18) continue;
        if (!/^(?:AI\s*摘要|AI\s*总结|智能摘要|文章摘要|内容摘要|核心要点)$/i.test(directTxt)) {
          continue;
        }
        let box = node.parentElement;
        for (let d = 0; d < 3 && box && box !== document.body; d++) {
          const clone = box.cloneNode(true);
          clone
            .querySelectorAll('button, [role="button"], script, style, svg')
            .forEach((n) => n.remove());
          const txt = cleanSummaryText(clone.innerText || clone.textContent || '');
          if (txt.length >= 20 && txt.length <= 900) {
            summary = txt.slice(0, 600);
            usedSummarySelector = buildUniqueSelector(box, {
              rejectRoot: true,
              skipTestId: true,
              maxClasses: 2,
            });
            break;
          }
          box = box.parentElement;
        }
        if (summary) break;
      }
    }

    if (!summary && rule && rule.wantSummary && chosenResult.markdown) {
      const plainBody = chosenResult.markdown
        .replace(/!\[[^\]]*\]\([^)]+\)/g, '')
        .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
        .replace(/^[#>*\-\d.\s]+/gm, '')
        .replace(/\s+/g, ' ')
        .trim();
      if (plainBody) {
        const sentences = plainBody.match(/[^。！？.!?]+[。！？.!?]?/g) || [plainBody];
        let lead = '';
        for (const s of sentences) {
          if ((lead + s).length > 165 && lead.length >= 45) break;
          lead += s;
          if (lead.length >= 110) break;
        }
        summary = (lead || plainBody.slice(0, 140)).trim();
      }
    }

    // Optional comment extraction (scroll + expand replies + deduplicated comment list)
    let commentResult = {};
    const wantComments = Boolean(rule?.comments?.enabled || rule?.wantComments);
    if (wantComments) {
      const cRule = rule && typeof rule.comments === 'object' && rule.comments ? rule.comments : {};
      commentResult = await extractCommentsFromPage(cRule, modalEl);
    }

    // Gentle paywall / subscription detection (non-blocking)
    const paywallKeywords = [
      '订户专享',
      '订阅早报',
      '成为订户',
      '继续阅读全文',
      '订户限定',
      '会员专享',
      '付费阅读',
      '订阅解锁',
      '登录后阅读全文',
      'Subscribe to read',
      'Subscribe to continue',
      'Subscriber-only',
      'Members only',
    ];
    const pageTextSample = (document.body?.innerText || '').slice(0, 5000);
    const hasPaywallKeyword = paywallKeywords.some((kw) =>
      pageTextSample.toLowerCase().includes(kw.toLowerCase())
    );
    const paywallHint = Boolean(hasPaywallKeyword && chosenResult.plainLength < 650);
    const paywallNotice = paywallHint
      ? '（注：该篇可能为订阅/登录专享内容，可在当前 Chrome 标签页登录后重试）'
      : undefined;

    let finalContent = chosenResult.markdown;
    if (paywallNotice) {
      finalContent = finalContent ? finalContent + '\n\n' + paywallNotice : paywallNotice;
    }

    return {
      title,
      author: author || undefined,
      publishedAt: publishedAt || undefined,
      summary: summary || undefined,
      content: finalContent,
      markdown: finalContent,
      usedSelector,
      usedSummarySelector,
      extraFields: Object.keys(extraFields).length > 0 ? extraFields : undefined,
      paywallHint,
      paywallNotice,
      ...commentResult,
    };
  }

  // ---------------------------------------------------------------------------
  // 5. Region capture overlay (Semi Blue #0064FA crosshair + RegionDomContext)
  // ---------------------------------------------------------------------------
  function collectRegionContext(rect) {
    const intersects = (r) => {
      if (!r || r.width <= 0 || r.height <= 0) return 0;
      const ix = Math.max(0, Math.min(r.right, rect.x + rect.width) - Math.max(r.left, rect.x));
      const iy = Math.max(0, Math.min(r.bottom, rect.y + rect.height) - Math.max(r.top, rect.y));
      return ix * iy;
    };

    const allNodes = Array.from(
      document.querySelectorAll('article, section, li, tr, div, p, a, h1, h2, h3, h4, span, img')
    ).slice(0, 2600);
    const hitElements = [];
    const textSnippets = [];
    const seenTexts = new Set();

    for (const el of allNodes) {
      if (el.id && el.id.startsWith('__wh-')) continue;
      if (!isVisible(el)) continue;
      const r = el.getBoundingClientRect();
      const overlap = intersects(r);
      if (overlap <= 0) continue;

      const elArea = Math.max(1, r.width * r.height);
      const boxArea = Math.max(1, rect.width * rect.height);
      const coverageOfEl = overlap / elArea;
      const coverageOfBox = overlap / boxArea;

      if (elArea > boxArea * 12 && !['article', 'li', 'tr'].includes(el.tagName.toLowerCase())) {
        continue;
      }

      hitElements.push({ el, overlap, coverageOfEl, coverageOfBox, area: elArea });

      if (coverageOfEl >= 0.35 && el.children.length <= 4) {
        const txt = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
        if (txt.length >= 2 && txt.length <= 240 && !seenTexts.has(txt)) {
          seenTexts.add(txt);
          textSnippets.push(txt);
        }
      }
    }

    hitElements.sort(
      (a, b) => b.coverageOfEl * 2 + b.coverageOfBox - (a.coverageOfEl * 2 + a.coverageOfBox)
    );

    const matchedSelectors = [];
    const seenSel = new Set();
    for (const item of hitElements) {
      const sel = computeRegionSelector(item.el);
      if (!sel || sel === 'div' || sel === 'span' || seenSel.has(sel)) continue;
      seenSel.add(sel);
      matchedSelectors.push(sel);
      if (matchedSelectors.length >= 12) break;
    }

    const listGroups = new Map();
    for (const item of hitElements) {
      const tag = item.el.tagName.toLowerCase();
      if (!['tr', 'li', 'article', 'section', 'div', 'a'].includes(tag)) continue;
      const txt = (item.el.innerText || '').replace(/\s+/g, ' ').trim();
      if (txt.length < 6) continue;
      const sel = computeRegionSelector(item.el);
      if (!sel || sel === 'div' || sel === 'a' || sel === 'section') continue;
      if (!listGroups.has(sel)) {
        listGroups.set(sel, []);
      }
      listGroups.get(sel).push(item.el);
    }

    const candidateLists = [];
    for (const [sel, inRegionEls] of listGroups.entries()) {
      const pageNodes = safeQueryAll(sel);
      if (pageNodes.length < 2 || pageNodes.length > 250) continue;
      const sampleNodes = inRegionEls.slice(0, 2);
      const avgLen =
        sampleNodes.reduce((acc, n) => acc + (n.innerText || '').trim().length, 0) /
        sampleNodes.length;
      if (avgLen < 8) continue;

      const score =
        Math.min(inRegionEls.length, 10) * 18 +
        Math.min(pageNodes.length, 40) * 3 +
        Math.min(avgLen, 200) * 0.35 +
        (sampleNodes.some((n) => n.querySelector('a[href]') || n.tagName.toLowerCase() === 'a')
          ? 16
          : 0);

      candidateLists.push({
        score,
        itemSelector: sel,
        count: pageNodes.length,
        sampleHtml: sampleNodes.map((n) => simplifyHtml(n, 820)).join('\n'),
        sampleText: sampleNodes
          .map((n) => (n.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 240))
          .join(' | '),
      });
    }

    candidateLists.sort((a, b) => b.score - a.score);

    return {
      rect,
      pageUrl: window.location.href,
      pageTitle: document.title || '',
      sampleText: textSnippets.join(' | ').slice(0, 1400),
      matchedSelectors,
      candidateLists: candidateLists.slice(0, 6).map(({ score: _s, ...rest }) => rest),
    };
  }

  function cancelRegionCapture() {
    const ctrl = window.__whRegionCaptureController;
    if (ctrl && typeof ctrl.disable === 'function') {
      ctrl.disable();
    }
  }

  function startRegionCapture() {
    cancelRegionCapture();

    const overlay = document.createElement('div');
    overlay.id = '__wh-region-overlay';
    Object.assign(overlay.style, {
      position: 'fixed',
      inset: '0',
      zIndex: '2147483646',
      cursor: 'crosshair',
      background: 'rgba(28, 31, 35, 0.14)',
      userSelect: 'none',
    });

    const hint = document.createElement('div');
    hint.id = '__wh-region-hint';
    hint.textContent = '拖拽框选目标区域 · 按 Esc 取消';
    Object.assign(hint.style, {
      position: 'fixed',
      top: '14px',
      left: '50%',
      transform: 'translateX(-50%)',
      zIndex: '2147483647',
      background: 'rgba(28, 31, 35, 0.88)',
      color: '#FFFFFF',
      padding: '6px 14px',
      borderRadius: '6px',
      font: '500 12px/1.4 -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif',
      boxShadow: '0 4px 12px rgba(0,0,0,0.18)',
      pointerEvents: 'none',
    });

    const selBox = document.createElement('div');
    selBox.id = '__wh-region-box';
    Object.assign(selBox.style, {
      position: 'fixed',
      zIndex: '2147483647',
      border: '2px solid #0064FA',
      background: 'rgba(0, 100, 250, 0.12)',
      borderRadius: '3px',
      pointerEvents: 'none',
      display: 'none',
    });

    const dimLabel = document.createElement('div');
    dimLabel.id = '__wh-region-dim';
    Object.assign(dimLabel.style, {
      position: 'fixed',
      zIndex: '2147483647',
      background: '#0064FA',
      color: '#FFFFFF',
      padding: '2px 6px',
      borderRadius: '4px',
      font: '500 11px/1.3 "SF Mono", Menlo, monospace',
      pointerEvents: 'none',
      display: 'none',
    });

    const mountRoot = document.body || document.documentElement;
    mountRoot.appendChild(overlay);
    mountRoot.appendChild(hint);
    mountRoot.appendChild(selBox);
    mountRoot.appendChild(dimLabel);

    let dragging = false;
    let startX = 0;
    let startY = 0;

    const cleanup = () => {
      overlay.removeEventListener('mousedown', onMouseDown, true);
      window.removeEventListener('mousemove', onMouseMove, true);
      window.removeEventListener('mouseup', onMouseUp, true);
      window.removeEventListener('keydown', onKeyDown, true);
      overlay.remove();
      hint.remove();
      selBox.remove();
      dimLabel.remove();
      delete window.__whRegionCaptureController;
    };

    const onMouseDown = (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      dragging = true;
      startX = e.clientX;
      startY = e.clientY;
      selBox.style.display = 'block';
      selBox.style.left = startX + 'px';
      selBox.style.top = startY + 'px';
      selBox.style.width = '0px';
      selBox.style.height = '0px';
      dimLabel.style.display = 'none';
    };

    const onMouseMove = (e) => {
      if (!dragging) return;
      e.preventDefault();
      const curX = Math.max(0, Math.min(window.innerWidth, e.clientX));
      const curY = Math.max(0, Math.min(window.innerHeight, e.clientY));
      const x = Math.min(startX, curX);
      const y = Math.min(startY, curY);
      const w = Math.abs(curX - startX);
      const h = Math.abs(curY - startY);
      selBox.style.left = x + 'px';
      selBox.style.top = y + 'px';
      selBox.style.width = w + 'px';
      selBox.style.height = h + 'px';
      if (w >= 16 && h >= 16) {
        dimLabel.textContent = Math.round(w) + ' × ' + Math.round(h);
        dimLabel.style.display = 'block';
        dimLabel.style.left = x + 'px';
        dimLabel.style.top = Math.max(8, y > 26 ? y - 24 : y + h + 6) + 'px';
      }
    };

    const onMouseUp = (e) => {
      if (!dragging) return;
      dragging = false;
      e.preventDefault();
      e.stopPropagation();
      const curX = Math.max(0, Math.min(window.innerWidth, e.clientX));
      const curY = Math.max(0, Math.min(window.innerHeight, e.clientY));
      const rect = {
        x: Math.round(Math.min(startX, curX)),
        y: Math.round(Math.min(startY, curY)),
        width: Math.round(Math.abs(curX - startX)),
        height: Math.round(Math.abs(curY - startY)),
      };
      if (rect.width < 16 || rect.height < 16) {
        selBox.style.display = 'none';
        dimLabel.style.display = 'none';
        return;
      }
      cleanup();
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          const regionContext = collectRegionContext(rect);
          try {
            chrome.runtime.sendMessage({
              type: 'region_selected',
              regionContext,
              dpr: window.devicePixelRatio || 1,
              viewportWidth: window.innerWidth || 0,
              viewportHeight: window.innerHeight || 0,
            });
          } catch {
            // Extension context may have reloaded
          }
        });
      });
    };

    const onKeyDown = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        cleanup();
      }
    };

    overlay.addEventListener('mousedown', onMouseDown, true);
    window.addEventListener('mousemove', onMouseMove, true);
    window.addEventListener('mouseup', onMouseUp, true);
    window.addEventListener('keydown', onKeyDown, true);

    window.__whRegionCaptureController = {
      disable: cleanup,
    };
  }

  // ---------------------------------------------------------------------------
  // 6. Message router (declarative commands only)
  // ---------------------------------------------------------------------------
  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || typeof message !== 'object') {
      return false;
    }

    const type = message.type;
    if (type === '__bridge_ping') {
      sendResponse({ ok: true, loaded: true });
      return false;
    }

    const params = message.params || {};

    const handleAsync = async () => {
      switch (type) {
        case 'get_page_state': {
          const bodyText = document.body?.innerText || '';
          const pos = getScrollPosition();
          return {
            url: window.location.href,
            title: document.title || '',
            snippet: bodyText.replace(/\s+/g, ' ').trim().slice(0, 500),
            len: bodyText.length,
            ...pos,
          };
        }

        case 'take_interactive_snapshot':
          return takeInteractiveSnapshot();

        case 'inspect_dom':
          return await inspectDom(params);

        case 'click_by_uid':
          return performClickByUid(params.uid);

        case 'click_by_text':
          return performClickByText(params.text, params.selector);

        case 'fill_by_uid':
          return performFillByUid(
            params.uid,
            params.text !== undefined ? params.text : params.value,
            params.submit !== undefined ? Boolean(params.submit) : true
          );

        case 'scroll_step':
          return performScrollStep(params || {});

        case 'scroll_page':
          return await performScrollPage(
            params.direction || 'down',
            params.times ?? 2,
            Boolean(params.returnToTop),
            params.selector,
            Boolean(params.toBottom)
          );

        case 'scroll_to_bottom': {
          window.scrollTo({ top: document.documentElement.scrollHeight, behavior: 'smooth' });
          return getScrollPosition();
        }

        case 'check_selector':
          return { found: Boolean(safeQuery(params.selector)) };

        case 'pre_action_click':
          return performPreActionClick(params.selector);

        case 'pre_action_type':
          return performPreActionType(params.selector, params.text, Boolean(params.submit));

        case 'click_pagination_next':
          return performPaginationClick(params.selector);

        case 'execute_plugin_extract':
          return executePluginExtract(params.rule || params.extract || params);

        case 'extract_detail_article':
          return await extractDetailArticle(params.rule || params);

        case 'clear_highlights':
          clearHighlights();
          return { ok: true };

        case 'start_region_capture':
          startRegionCapture();
          return { ok: true };

        case 'cancel_region_capture':
          cancelRegionCapture();
          return { ok: true };

        default:
          throw new Error('未知的页面桥接指令: ' + String(type));
      }
    };

    handleAsync()
      .then((result) => sendResponse({ ok: true, result }))
      .catch((err) =>
        sendResponse({
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        })
      );

    return true;
  });
})();

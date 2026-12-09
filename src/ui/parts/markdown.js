async function copyTextSafe(text) {
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* ignore */
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return Boolean(ok);
  } catch {
    return false;
  }
}

function isSafeLinkUrl(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s) return false;
  return /^(?:https?:\/\/|file:\/\/\/|mailto:)/iu.test(s);
}

function findClosingBracket(src, startIdx) {
  let depth = 0;
  let inCode = false;
  for (let i = startIdx; i < src.length; i += 1) {
    const ch = src[i];
    if (ch === '\\' && !inCode) {
      i += 1;
      continue;
    }
    if (ch === '`') {
      inCode = !inCode;
      continue;
    }
    if (inCode) continue;
    if (ch === '[') depth += 1;
    else if (ch === ']') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function findClosingParen(src, startIdx) {
  let depth = 0;
  for (let i = startIdx; i < src.length; i += 1) {
    const ch = src[i];
    if (ch === '\\') {
      i += 1;
      continue;
    }
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function createSafeLinkNode(label, url, allowNested) {
  const cleanUrl = String(url || '').trim();
  if (!isSafeLinkUrl(cleanUrl)) {
    const span = el('span', '');
    if (allowNested) appendInlineRichNodes(span, label);
    else span.textContent = label;
    return span;
  }
  const a = el('a', 'braid-md-link');
  a.href = cleanUrl;
  a.title = cleanUrl;
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  if (allowNested) appendInlineRichNodes(a, label);
  else a.textContent = label;
  return a;
}

function tryConsumeInlineToken(src, idx) {
  const ch = src[idx];
  if (ch === '`') {
    const end = src.indexOf('`', idx + 1);
    if (end > idx + 1) {
      return {
        node: el('code', 'braid-md-code-inline', src.slice(idx + 1, end)),
        next: end + 1,
      };
    }
  }
  if (ch === '[') {
    const closeB = findClosingBracket(src, idx);
    if (closeB > idx && src[closeB + 1] === '(') {
      const closeP = findClosingParen(src, closeB + 1);
      if (closeP > closeB + 2) {
        const label = src.slice(idx + 1, closeB);
        const url = src.slice(closeB + 2, closeP).trim();
        return { node: createSafeLinkNode(label, url, true), next: closeP + 1 };
      }
    }
  }
  if (ch === '*' && src[idx + 1] === '*') {
    const end = src.indexOf('**', idx + 2);
    if (end > idx + 2) {
      const strong = el('strong', '');
      appendInlineRichNodes(strong, src.slice(idx + 2, end));
      return { node: strong, next: end + 2 };
    }
  }
  if (ch === '~' && src[idx + 1] === '~') {
    const end = src.indexOf('~~', idx + 2);
    if (end > idx + 2) {
      const del = el('del', 'braid-md-del');
      appendInlineRichNodes(del, src.slice(idx + 2, end));
      return { node: del, next: end + 2 };
    }
  }
  if (ch === '*' && src[idx + 1] && src[idx + 1] !== ' ' && src[idx + 1] !== '*') {
    const end = src.indexOf('*', idx + 1);
    if (end > idx + 1 && src[end - 1] !== ' ') {
      const em = el('em', '');
      appendInlineRichNodes(em, src.slice(idx + 1, end));
      return { node: em, next: end + 1 };
    }
  }
  if (ch === 'h' && (src.startsWith('https://', idx) || src.startsWith('http://', idx))) {
    const m = /^https?:\/\/[^\s<>)\]]+/u.exec(src.slice(idx));
    if (m) {
      const rawUrl = m[0].replace(/[.,;:!?]+$/u, '');
      return { node: createSafeLinkNode(rawUrl, rawUrl, false), next: idx + rawUrl.length };
    }
  }
  return null;
}

function appendInlineRichNodes(parent, rawLine) {
  const src = String(rawLine || '');
  let i = 0;
  let plainStart = 0;
  const flushPlain = (end) => {
    if (end > plainStart) {
      parent.appendChild(document.createTextNode(src.slice(plainStart, end)));
    }
  };
  while (i < src.length) {
    const ch = src[i];
    if (ch === '`' || ch === '[' || ch === '*' || ch === '~' || ch === 'h') {
      const token = tryConsumeInlineToken(src, i);
      if (token && token.next > i) {
        flushPlain(i);
        parent.appendChild(token.node);
        i = token.next;
        plainStart = i;
        continue;
      }
    }
    i += 1;
  }
  flushPlain(src.length);
}

function splitTableCells(line) {
  let trimmed = String(line || '').trim();
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1);
  if (trimmed.endsWith('|') && !trimmed.endsWith('\\|')) trimmed = trimmed.slice(0, -1);
  const cells = [];
  let cur = '';
  let inCode = false;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (ch === '\\' && trimmed[i + 1] === '|') {
      cur += '|';
      i += 1;
      continue;
    }
    if (ch === '`') inCode = !inCode;
    if (ch === '|' && !inCode) {
      cells.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  cells.push(cur.trim());
  return cells;
}

function parseTableAlignments(sepLine) {
  const trimmed = String(sepLine || '').trim();
  if (!trimmed.includes('|') || !/^[\s|:-]+$/u.test(trimmed)) return null;
  const parts = splitTableCells(trimmed);
  if (parts.length === 0) return null;
  const aligns = [];
  for (const part of parts) {
    if (!/^:?-{3,}:?$/u.test(part)) return null;
    if (part.startsWith(':') && part.endsWith(':')) aligns.push('center');
    else if (part.endsWith(':')) aligns.push('right');
    else aligns.push('left');
  }
  return aligns;
}

function buildCodeBlockNode(codeText, lang, opts) {
  const wrap = el('div', 'braid-md-codeblock');
  const bar = el('div', 'braid-md-codebar');
  bar.appendChild(el('span', 'braid-md-codelang braid-mono', lang || 'text'));
  const copyLabel = (opts && opts.copyLabel) || 'Copy';
  const copiedLabel = (opts && opts.copiedLabel) || 'Copied';
  const copyBtn = el('button', 'braid-md-code-copy', copyLabel);
  copyBtn.type = 'button';
  copyBtn.addEventListener('click', (ev) => {
    ev.stopPropagation();
    void copyTextSafe(codeText).then((ok) => {
      if (!ok) return;
      copyBtn.dataset.copied = 'true';
      copyBtn.textContent = copiedLabel;
      setTimeout(() => {
        copyBtn.dataset.copied = 'false';
        copyBtn.textContent = copyLabel;
      }, 1400);
    });
  });
  bar.appendChild(copyBtn);
  const pre = el('pre', 'braid-md-pre');
  pre.appendChild(el('code', '', codeText));
  wrap.append(bar, pre);
  appendCodeFoldToggle(wrap, pre, String(codeText || '').split('\n').length);
  return wrap;
}

const CODE_FOLD_LINES = 24;

/** A block past 24 lines folds to a fixed-height preview; copying still takes the full text. */
function appendCodeFoldToggle(wrap, pre, lines) {
  if (lines <= CODE_FOLD_LINES) return;
  const tr = I18N[readSavedLang()] || I18N.en;
  const toggle = el('button', 'braid-md-code-more');
  toggle.type = 'button';
  const paint = (folded) => {
    pre.classList[folded ? 'add' : 'remove']('is-folded');
    toggle.textContent = folded ? tr.codeShowAll(lines) : tr.codeCollapse;
    toggle.setAttribute('aria-expanded', String(!folded));
  };
  paint(true);
  toggle.addEventListener('click', (ev) => {
    ev.stopPropagation();
    paint(!pre.classList.contains('is-folded'));
  });
  wrap.appendChild(toggle);
}

function buildTableNode(headerCells, aligns, bodyRows) {
  const wrap = el('div', 'braid-md-table-wrap');
  const table = el('table', 'braid-md-table');
  const thead = el('thead', '');
  const headTr = el('tr', '');
  headerCells.forEach((cell, idx) => {
    const th = el('th', '');
    if (aligns[idx] && aligns[idx] !== 'left') th.style.textAlign = aligns[idx];
    appendInlineRichNodes(th, cell);
    headTr.appendChild(th);
  });
  thead.appendChild(headTr);
  table.appendChild(thead);

  const tbody = el('tbody', '');
  for (const row of bodyRows) {
    const tr = el('tr', '');
    for (let c = 0; c < headerCells.length; c += 1) {
      const td = el('td', '');
      if (aligns[c] && aligns[c] !== 'left') td.style.textAlign = aligns[c];
      appendInlineRichNodes(td, row[c] || '');
      tr.appendChild(td);
    }
    tbody.appendChild(tr);
  }
  table.appendChild(tbody);
  wrap.appendChild(table);
  return wrap;
}

function renderFormattedMarkdown(rawText, opts) {
  const text = String(rawText || '').trim();
  const root = el('div', 'braid-md');
  if (!text) return root;
  const lines = text.split(/\r?\n/u);
  let listEl = null;
  let listKind = '';
  let quoteLines = [];
  let i = 0;

  const flushList = () => {
    if (listEl) {
      root.appendChild(listEl);
      listEl = null;
      listKind = '';
    }
  };
  const flushQuote = () => {
    if (!quoteLines.length) return;
    const bq = el('blockquote', 'braid-md-quote');
    for (const ql of quoteLines) {
      const p = el('p', 'braid-md-p');
      appendInlineRichNodes(p, ql);
      bq.appendChild(p);
    }
    root.appendChild(bq);
    quoteLines = [];
  };

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    // CommonMark: the info string may hold several tokens; only the first one is the language.
    const fenceMatch = /^(`{3,})\s*([^`]*)$/u.exec(trimmed) || /^(~{3,})\s*(.*)$/u.exec(trimmed);
    if (fenceMatch) {
      flushList();
      flushQuote();
      const fenceChar = fenceMatch[1][0];
      const fenceLen = fenceMatch[1].length;
      const lang = (fenceMatch[2] || '').trim().split(/\s+/u)[0] || '';
      const codeLines = [];
      i += 1;
      while (i < lines.length) {
        const endTrim = lines[i].trim();
        if (endTrim.startsWith(fenceChar.repeat(fenceLen)) && /^(`+|~+)$/u.test(endTrim)) {
          i += 1;
          break;
        }
        codeLines.push(lines[i]);
        i += 1;
      }
      root.appendChild(buildCodeBlockNode(codeLines.join('\n'), lang, opts));
      continue;
    }

    if (!trimmed) {
      flushList();
      flushQuote();
      i += 1;
      continue;
    }

    if (/^>\s?/u.test(trimmed)) {
      flushList();
      quoteLines.push(trimmed.replace(/^>\s?/u, ''));
      i += 1;
      continue;
    }
    flushQuote();

    if (trimmed.includes('|') && i + 1 < lines.length) {
      const aligns = parseTableAlignments(lines[i + 1]);
      if (aligns) {
        flushList();
        const headers = splitTableCells(trimmed);
        const bodyRows = [];
        i += 2;
        while (i < lines.length) {
          const rowTrim = lines[i].trim();
          if (!rowTrim || !rowTrim.includes('|') || /^(?:```|~~~|#{1,4}\s)/u.test(rowTrim)) break;
          bodyRows.push(splitTableCells(rowTrim));
          i += 1;
        }
        root.appendChild(buildTableNode(headers, aligns, bodyRows));
        continue;
      }
    }

    if (/^(?:-{3,}|\*{3,}|_{3,})$/u.test(trimmed)) {
      flushList();
      root.appendChild(el('hr', 'braid-md-hr'));
      i += 1;
      continue;
    }

    const hMatch = /^(#{1,4})\s+(.+)$/u.exec(trimmed);
    if (hMatch) {
      flushList();
      const hEl = el('div', 'braid-md-h');
      hEl.dataset.level = String(hMatch[1].length);
      appendInlineRichNodes(hEl, hMatch[2]);
      root.appendChild(hEl);
      i += 1;
      continue;
    }

    const taskMatch = /^[-*+]\s+\[([ xX])\]\s+(.+)$/u.exec(trimmed);
    if (taskMatch) {
      if (listKind !== 'task') {
        flushList();
        listEl = el('ul', 'braid-md-list is-task');
        listKind = 'task';
      }
      const checked = taskMatch[1].toLowerCase() === 'x';
      const li = el('li', 'braid-md-task-item');
      const box = el('span', 'braid-md-task-box', checked ? '✓' : '');
      box.dataset.checked = String(checked);
      const body = el('span', '');
      appendInlineRichNodes(body, taskMatch[2]);
      li.append(box, body);
      listEl.appendChild(li);
      i += 1;
      continue;
    }

    const ulMatch = /^[-*+]\s+(.+)$/u.exec(trimmed);
    if (ulMatch) {
      if (listKind !== 'ul') {
        flushList();
        listEl = el('ul', 'braid-md-list');
        listKind = 'ul';
      }
      const li = el('li', '');
      appendInlineRichNodes(li, ulMatch[1]);
      listEl.appendChild(li);
      i += 1;
      continue;
    }

    const olMatch = /^\d+\.\s+(.+)$/u.exec(trimmed);
    if (olMatch) {
      if (listKind !== 'ol') {
        flushList();
        listEl = el('ol', 'braid-md-list is-ordered');
        listKind = 'ol';
      }
      const li = el('li', '');
      appendInlineRichNodes(li, olMatch[1]);
      listEl.appendChild(li);
      i += 1;
      continue;
    }

    flushList();
    const pEl = el('p', 'braid-md-p');
    appendInlineRichNodes(pEl, trimmed);
    root.appendChild(pEl);
    i += 1;
  }

  flushList();
  flushQuote();
  return root;
}

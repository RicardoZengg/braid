function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function svgNode(markup) {
  const wrap = document.createElement('span');
  wrap.innerHTML = markup;
  return wrap.firstChild;
}

function pixelRowsSvg(rows, width, height, viewBox) {
  const rects = [];
  for (let y = 0; y < rows.length; y += 1) {
    const row = rows[y];
    let x = 0;
    while (x < row.length) {
      if (row[x] !== 'X') {
        x += 1;
        continue;
      }
      let end = x;
      while (end < row.length && row[end] === 'X') end += 1;
      rects.push(`<rect x="${x * 2}" y="${y * 2}" width="${(end - x) * 2}" height="2"/>`);
      x = end;
    }
  }
  return (
    `<svg width="${width}" height="${height}" viewBox="${viewBox}" shape-rendering="crispEdges" ` +
    `fill="currentColor" aria-hidden="true" style="flex:none;display:block">${rects.join('')}</svg>`
  );
}

const PIXEL_BRAID_SVG =
  '<svg width="17" height="17" viewBox="0 0 20 20" fill="none" shape-rendering="crispEdges" aria-hidden="true">' +
  '<g fill="#3B35B5"><rect x="3" y="1" width="14" height="1"/><rect x="2" y="2" width="16" height="1"/>' +
  '<rect x="0" y="3" width="20" height="4"/><rect x="5" y="7" width="10" height="1"/>' +
  '<rect x="7" y="8" width="6" height="1"/><rect x="8" y="9" width="4" height="1"/>' +
  '<rect x="9" y="10" width="2" height="1"/><rect x="0" y="13" width="2" height="1"/>' +
  '<rect x="18" y="13" width="2" height="1"/><rect x="0" y="14" width="4" height="1"/>' +
  '<rect x="16" y="14" width="4" height="1"/><rect x="0" y="15" width="5" height="1"/>' +
  '<rect x="15" y="15" width="5" height="1"/><rect x="0" y="16" width="6" height="1"/>' +
  '<rect x="14" y="16" width="6" height="1"/><rect x="1" y="17" width="5" height="1"/>' +
  '<rect x="14" y="17" width="5" height="1"/><rect x="2" y="18" width="5" height="1"/>' +
  '<rect x="13" y="18" width="5" height="1"/><rect x="3" y="19" width="4" height="1"/>' +
  '<rect x="13" y="19" width="4" height="1"/></g>' +
  '<g fill="#4C46CC"><rect x="3" y="0" width="14" height="1"/><rect x="2" y="1" width="1" height="1"/>' +
  '<rect x="17" y="1" width="1" height="1"/><rect x="1" y="2" width="1" height="1"/>' +
  '<rect x="18" y="2" width="1" height="1"/></g>' +
  '<g fill="#00C48C"><rect x="0" y="7" width="5" height="1"/><rect x="0" y="8" width="7" height="1"/>' +
  '<rect x="0" y="9" width="8" height="1"/><rect x="0" y="10" width="9" height="1"/>' +
  '<rect x="0" y="11" width="10" height="1"/><rect x="0" y="12" width="9" height="1"/>' +
  '<rect x="2" y="13" width="6" height="1"/><rect x="4" y="14" width="4" height="1"/>' +
  '<rect x="5" y="15" width="3" height="1"/><rect x="6" y="16" width="1" height="2"/></g>' +
  '<g fill="#00B4FF"><rect x="15" y="7" width="5" height="1"/><rect x="13" y="8" width="7" height="1"/>' +
  '<rect x="12" y="9" width="8" height="1"/><rect x="11" y="10" width="9" height="1"/>' +
  '<rect x="10" y="11" width="10" height="1"/><rect x="11" y="12" width="9" height="1"/>' +
  '<rect x="12" y="13" width="6" height="1"/><rect x="12" y="14" width="4" height="1"/>' +
  '<rect x="12" y="15" width="3" height="1"/><rect x="13" y="16" width="1" height="2"/></g>' +
  '<g fill="#FFE03D"><rect x="9" y="12" width="2" height="1"/><rect x="8" y="13" width="4" height="3"/>' +
  '<rect x="7" y="16" width="6" height="4"/></g></svg>';

const TARGET_PIXEL_SVGS = {
  agy:
    '<svg width="16" height="16" viewBox="0 0 16 16" shape-rendering="crispEdges" aria-hidden="true">' +
    '<g fill="#3D85FC"><rect x="9" y="8" width="1" height="1"/><rect x="10" y="9" width="1" height="1"/>' +
    '<rect x="10" y="10" width="2" height="1"/><rect x="11" y="11" width="2" height="1"/>' +
    '<rect x="12" y="12" width="2" height="1"/></g>' +
    '<g fill="#64B6F5"><rect x="6" y="8" width="1" height="1"/><rect x="4" y="10" width="2" height="1"/>' +
    '<rect x="4" y="11" width="1" height="1"/><rect x="2" y="12" width="2" height="1"/></g>' +
    '<g fill="#85C64E"><rect x="5" y="4" width="1" height="1"/><rect x="5" y="5" width="2" height="1"/>' +
    '<rect x="4" y="6" width="2" height="1"/><rect x="4" y="7" width="1" height="1"/><rect x="4" y="8" width="1" height="1"/></g>' +
    '<g fill="#F6912E"><rect x="7" y="2" width="2" height="1"/><rect x="7" y="3" width="2" height="1"/>' +
    '<rect x="7" y="4" width="2" height="1"/><rect x="8" y="5" width="1" height="1"/></g>' +
    '<g fill="#955FA5"><rect x="9" y="6" width="3" height="1"/><rect x="11" y="7" width="1" height="1"/>' +
    '<rect x="11" y="8" width="1" height="1"/></g>' +
    '<g fill="#EF5441"><rect x="9" y="3" width="1" height="1"/><rect x="9" y="4" width="2" height="1"/>' +
    '<rect x="9" y="5" width="2" height="1"/></g>' +
    '<g fill="#6C73D8"><rect x="9" y="7" width="2" height="1"/><rect x="10" y="8" width="1" height="1"/>' +
    '<rect x="11" y="9" width="1" height="1"/><rect x="12" y="10" width="1" height="1"/></g>' +
    '<g fill="#D9B031"><rect x="6" y="3" width="1" height="1"/><rect x="6" y="4" width="1" height="1"/>' +
    '<rect x="7" y="5" width="1" height="1"/></g>' +
    '<g fill="#43AEAA"><rect x="6" y="6" width="1" height="1"/><rect x="5" y="7" width="2" height="1"/>' +
    '<rect x="5" y="8" width="1" height="1"/><rect x="4" y="9" width="2" height="1"/>' +
    '<rect x="3" y="10" width="1" height="1"/><rect x="3" y="11" width="1" height="1"/></g></svg>',
  codex:
    '<svg width="16" height="16" viewBox="0 0 20 20" shape-rendering="crispEdges" aria-hidden="true">' +
    '<g fill="#B1A7FF"><rect x="6" y="1" width="4" height="1"/><rect x="5" y="2" width="6" height="1"/>' +
    '<rect x="5" y="3" width="10" height="1"/></g>' +
    '<g fill="#8FA2FF"><rect x="4" y="4" width="12" height="1"/><rect x="2" y="5" width="15" height="1"/>' +
    '<rect x="1" y="6" width="16" height="1"/><rect x="1" y="7" width="16" height="1"/></g>' +
    '<g fill="#6E89FF"><rect x="1" y="8" width="5" height="1"/><rect x="8" y="8" width="9" height="1"/>' +
    '<rect x="1" y="9" width="6" height="1"/><rect x="9" y="9" width="9" height="1"/>' +
    '<rect x="2" y="10" width="6" height="1"/><rect x="10" y="10" width="9" height="1"/>' +
    '<rect x="3" y="11" width="4" height="1"/><rect x="9" y="11" width="10" height="1"/></g>' +
    '<g fill="#5064FF"><rect x="3" y="12" width="3" height="1"/><rect x="8" y="12" width="3" height="1"/>' +
    '<rect x="15" y="12" width="4" height="1"/><rect x="3" y="13" width="16" height="1"/>' +
    '<rect x="3" y="14" width="15" height="1"/><rect x="4" y="15" width="12" height="1"/></g>' +
    '<g fill="#3941FF"><rect x="5" y="16" width="10" height="1"/><rect x="9" y="17" width="6" height="1"/>' +
    '<rect x="10" y="18" width="4" height="1"/></g>' +
    '<g fill="#FFFFFF"><rect x="6" y="8" width="2" height="1"/><rect x="7" y="9" width="2" height="1"/>' +
    '<rect x="8" y="10" width="2" height="1"/><rect x="7" y="11" width="2" height="1"/>' +
    '<rect x="6" y="12" width="2" height="1"/><rect x="11" y="12" width="4" height="1"/></g></svg>',
  claude:
    '<svg width="16" height="16" viewBox="0 0 16 16" shape-rendering="crispEdges" aria-hidden="true">' +
    '<g fill="#D97757"><rect x="2" y="3" width="12" height="1"/><rect x="2" y="4" width="12" height="1"/>' +
    '<rect x="2" y="5" width="2" height="1"/><rect x="5" y="5" width="6" height="1"/>' +
    '<rect x="12" y="5" width="2" height="1"/><rect x="2" y="6" width="2" height="1"/>' +
    '<rect x="5" y="6" width="6" height="1"/><rect x="12" y="6" width="2" height="1"/>' +
    '<rect x="0" y="7" width="16" height="1"/><rect x="0" y="8" width="16" height="1"/>' +
    '<rect x="2" y="9" width="12" height="1"/><rect x="2" y="10" width="12" height="1"/>' +
    '<rect x="3" y="11" width="1" height="1"/><rect x="5" y="11" width="1" height="1"/>' +
    '<rect x="10" y="11" width="1" height="1"/><rect x="12" y="11" width="1" height="1"/>' +
    '<rect x="3" y="12" width="1" height="1"/><rect x="5" y="12" width="1" height="1"/>' +
    '<rect x="10" y="12" width="1" height="1"/><rect x="12" y="12" width="1" height="1"/></g></svg>',
  dsh:
    '<svg width="17" height="15" viewBox="0 0 22 20" shape-rendering="crispEdges" aria-hidden="true">' +
    '<g fill="#5B6E8C"><rect x="10" y="2" width="2" height="1"/><rect x="15" y="2" width="1" height="1"/>' +
    '<rect x="4" y="3" width="7" height="1"/><rect x="15" y="3" width="2" height="1"/>' +
    '<rect x="20" y="3" width="2" height="1"/><rect x="2" y="4" width="5" height="1"/>' +
    '<rect x="15" y="4" width="1" height="1"/><rect x="19" y="4" width="2" height="1"/>' +
    '<rect x="1" y="5" width="3" height="1"/><rect x="1" y="6" width="2" height="1"/></g>' +
    '<g fill="#4285F4"><rect x="7" y="4" width="5" height="1"/><rect x="16" y="4" width="2" height="1"/>' +
    '<rect x="21" y="4" width="1" height="1"/><rect x="4" y="5" width="9" height="1"/>' +
    '<rect x="16" y="5" width="5" height="1"/><rect x="3" y="6" width="11" height="1"/>' +
    '<rect x="16" y="6" width="4" height="1"/><rect x="0" y="7" width="15" height="1"/>' +
    '<rect x="16" y="7" width="3" height="1"/><rect x="0" y="8" width="2" height="1"/>' +
    '<rect x="5" y="8" width="7" height="1"/><rect x="14" y="8" width="4" height="1"/>' +
    '<rect x="0" y="9" width="2" height="1"/><rect x="7" y="9" width="6" height="1"/>' +
    '<rect x="15" y="9" width="3" height="1"/><rect x="0" y="10" width="2" height="1"/>' +
    '<rect x="8" y="10" width="3" height="1"/><rect x="12" y="10" width="2" height="1"/>' +
    '<rect x="15" y="10" width="3" height="1"/><rect x="9" y="11" width="5" height="1"/>' +
    '<rect x="10" y="12" width="3" height="1"/></g>' +
    '<g fill="#2554A8"><rect x="0" y="11" width="2" height="1"/><rect x="14" y="11" width="3" height="1"/>' +
    '<rect x="1" y="12" width="2" height="1"/><rect x="13" y="12" width="3" height="1"/>' +
    '<rect x="1" y="13" width="2" height="1"/><rect x="11" y="13" width="4" height="1"/>' +
    '<rect x="2" y="14" width="2" height="1"/><rect x="7" y="14" width="2" height="1"/>' +
    '<rect x="12" y="14" width="4" height="1"/><rect x="3" y="15" width="14" height="1"/>' +
    '<rect x="4" y="16" width="9" height="1"/><rect x="6" y="17" width="6" height="1"/></g>' +
    '<g fill="#FFFFFF"><rect x="2" y="8" width="3" height="1"/><rect x="12" y="8" width="2" height="1"/>' +
    '<rect x="2" y="9" width="5" height="1"/><rect x="13" y="9" width="2" height="1"/>' +
    '<rect x="2" y="10" width="6" height="1"/><rect x="11" y="10" width="1" height="1"/>' +
    '<rect x="14" y="10" width="1" height="1"/><rect x="2" y="11" width="7" height="1"/>' +
    '<rect x="3" y="12" width="7" height="1"/><rect x="3" y="13" width="8" height="1"/>' +
    '<rect x="4" y="14" width="3" height="1"/><rect x="9" y="14" width="3" height="1"/></g></svg>',
  grok:
    '<svg width="16" height="16" viewBox="0 0 20 20" shape-rendering="crispEdges" aria-hidden="true">' +
    '<g fill="#475569"><rect x="4" y="0" width="12" height="1"/><rect x="2" y="1" width="2" height="1"/>' +
    '<rect x="16" y="1" width="2" height="1"/><rect x="1" y="2" width="1" height="2"/>' +
    '<rect x="18" y="2" width="1" height="2"/><rect x="0" y="4" width="1" height="6"/>' +
    '<rect x="19" y="4" width="1" height="6"/></g>' +
    '<g fill="#334155"><rect x="4" y="1" width="12" height="1"/><rect x="0" y="10" width="1" height="6"/>' +
    '<rect x="19" y="10" width="1" height="6"/><rect x="1" y="16" width="1" height="2"/>' +
    '<rect x="18" y="16" width="1" height="2"/><rect x="2" y="18" width="2" height="1"/>' +
    '<rect x="16" y="18" width="2" height="1"/><rect x="4" y="19" width="12" height="1"/></g>' +
    '<g fill="#1E293B"><rect x="2" y="2" width="16" height="1"/><rect x="2" y="3" width="14" height="1"/>' +
    '<rect x="17" y="3" width="1" height="1"/><rect x="1" y="4" width="7" height="1"/>' +
    '<rect x="13" y="4" width="2" height="1"/><rect x="17" y="4" width="2" height="1"/>' +
    '<rect x="1" y="5" width="5" height="1"/><rect x="12" y="5" width="2" height="1"/>' +
    '<rect x="16" y="5" width="3" height="1"/><rect x="1" y="6" width="4" height="2"/>' +
    '<rect x="8" y="6" width="5" height="1"/><rect x="7" y="7" width="5" height="1"/>' +
    '<rect x="15" y="6" width="4" height="2"/><rect x="1" y="8" width="3" height="2"/>' +
    '<rect x="6" y="8" width="5" height="1"/><rect x="13" y="8" width="1" height="1"/>' +
    '<rect x="6" y="9" width="4" height="1"/><rect x="12" y="9" width="2" height="1"/>' +
    '<rect x="16" y="8" width="3" height="2"/></g>' +
    '<g fill="#0F172A"><rect x="1" y="10" width="3" height="2"/><rect x="6" y="10" width="3" height="1"/>' +
    '<rect x="11" y="10" width="3" height="1"/><rect x="6" y="11" width="8" height="1"/>' +
    '<rect x="16" y="10" width="3" height="2"/><rect x="1" y="12" width="4" height="2"/>' +
    '<rect x="7" y="12" width="6" height="1"/><rect x="7" y="13" width="5" height="1"/>' +
    '<rect x="15" y="12" width="4" height="2"/><rect x="1" y="14" width="3" height="1"/>' +
    '<rect x="6" y="14" width="2" height="1"/><rect x="14" y="14" width="5" height="1"/>' +
    '<rect x="1" y="15" width="2" height="1"/><rect x="5" y="15" width="2" height="1"/>' +
    '<rect x="12" y="15" width="7" height="1"/><rect x="2" y="16" width="1" height="1"/>' +
    '<rect x="4" y="16" width="14" height="1"/><rect x="2" y="17" width="16" height="1"/>' +
    '<rect x="4" y="18" width="12" height="1"/></g>' +
    '<g fill="#CBD5E1"><rect x="12" y="4" width="1" height="1"/><rect x="9" y="10" width="1" height="1"/>' +
    '<rect x="7" y="15" width="1" height="1"/></g>' +
    '<g fill="#FFFFFF"><rect x="16" y="3" width="1" height="1"/><rect x="8" y="4" width="4" height="1"/>' +
    '<rect x="15" y="4" width="2" height="1"/><rect x="6" y="5" width="6" height="1"/>' +
    '<rect x="14" y="5" width="2" height="1"/><rect x="5" y="6" width="3" height="1"/>' +
    '<rect x="13" y="6" width="2" height="1"/><rect x="5" y="7" width="2" height="1"/>' +
    '<rect x="12" y="7" width="3" height="1"/><rect x="4" y="8" width="2" height="4"/>' +
    '<rect x="11" y="8" width="2" height="1"/><rect x="10" y="9" width="2" height="1"/>' +
    '<rect x="10" y="10" width="1" height="1"/><rect x="14" y="8" width="2" height="4"/>' +
    '<rect x="5" y="12" width="2" height="2"/><rect x="13" y="12" width="2" height="1"/>' +
    '<rect x="12" y="13" width="3" height="1"/><rect x="4" y="14" width="2" height="1"/>' +
    '<rect x="8" y="14" width="6" height="1"/><rect x="3" y="15" width="2" height="1"/>' +
    '<rect x="8" y="15" width="4" height="1"/><rect x="3" y="16" width="1" height="1"/></g></svg>',
  flow:
    '<svg width="16" height="16" viewBox="0 0 20 20" shape-rendering="crispEdges" aria-hidden="true">' +
    '<g fill="#3B35B5"><rect x="3" y="1" width="14" height="1"/><rect x="2" y="2" width="16" height="1"/>' +
    '<rect x="0" y="3" width="20" height="14"/><rect x="1" y="17" width="18" height="1"/>' +
    '<rect x="2" y="18" width="16" height="1"/><rect x="3" y="19" width="14" height="1"/></g>' +
    '<g fill="#4C46CC"><rect x="3" y="0" width="14" height="1"/><rect x="2" y="1" width="1" height="1"/>' +
    '<rect x="17" y="1" width="1" height="1"/><rect x="1" y="2" width="1" height="1"/>' +
    '<rect x="18" y="2" width="1" height="1"/></g>' +
    '<g fill="#9DB0FF"><rect x="4" y="8" width="1" height="1"/><rect x="5" y="7" width="1" height="1"/>' +
    '<rect x="4" y="11" width="1" height="1"/><rect x="5" y="12" width="1" height="1"/>' +
    '<rect x="9" y="4" width="1" height="1"/><rect x="10" y="3" width="1" height="1"/>' +
    '<rect x="9" y="15" width="1" height="1"/><rect x="10" y="16" width="1" height="1"/>' +
    '<rect x="9" y="7" width="1" height="1"/><rect x="10" y="8" width="1" height="1"/>' +
    '<rect x="9" y="12" width="1" height="1"/><rect x="10" y="11" width="1" height="1"/>' +
    '<rect x="14" y="5" width="1" height="2"/><rect x="15" y="7" width="1" height="1"/>' +
    '<rect x="14" y="9" width="2" height="1"/><rect x="14" y="13" width="1" height="2"/>' +
    '<rect x="15" y="12" width="1" height="1"/></g>' +
    '<rect x="1" y="9" width="3" height="2" fill="#FFFFFF"/>' +
    '<rect x="6" y="5" width="3" height="3" fill="#00C48C"/>' +
    '<rect x="6" y="12" width="3" height="3" fill="#00B4FF"/>' +
    '<rect x="11" y="2" width="3" height="3" fill="#00C48C"/>' +
    '<rect x="11" y="9" width="3" height="2" fill="#FFFFFF"/>' +
    '<rect x="11" y="15" width="3" height="3" fill="#00B4FF"/>' +
    '<rect x="16" y="8" width="3" height="4" fill="#FFE03D"/></svg>',
};

const QUERY_GLYPH_SVG = pixelRowsSvg(
  ['.XXXXX.', 'XXXXXXX', 'XX.X.XX', 'XXXXXXX', '.XXXXX.', '.XX....', '.X.....'],
  14,
  14,
  '0 0 14 14'
);
const TASKS_GLYPH_SVG = pixelRowsSvg(
  ['XX.XXXX', '.......', 'XX.XXXX', '.......', 'XX.XXX.'],
  14,
  14,
  '0 -2 14 14'
);
const REFRESH_GLYPH_SVG = pixelRowsSvg(
  ['.XXXX.X', 'X....XX', '....XXX', '.......', 'XXX....', 'XX....X', 'X.XXXX.'],
  14,
  14,
  '0 0 14 14'
);

const PIXEL_ZH_SVG = pixelRowsSvg(
  ['...X...', 'XXXXXXX', 'X..X..X', 'X..X..X', 'XXXXXXX', '...X...', '...X...', '...X...'],
  10.5,
  12,
  '0 0 14 16'
);
const PIXEL_SLASH_SVG = pixelRowsSvg(
  ['....', '...X', '..X.', '..X.', '.X..', '.X..', 'X...', '....'],
  6,
  12,
  '0 0 8 16'
);
const PIXEL_EN_SVG = pixelRowsSvg(
  [
    '...........',
    'XXXXX.X...X',
    'X.....XX..X',
    'XXXX..X.X.X',
    'X.....X..XX',
    'X.....X...X',
    'XXXXX.X...X',
    '...........',
  ],
  16.5,
  12,
  '0 0 22 16'
);

const CHECK_INLINE_SVG =
  '<svg width="11" height="11" viewBox="0 0 14 14" fill="none" aria-hidden="true">' +
  '<path d="M2.5 7.4L5.6 10.5L11.5 3.8" stroke="currentColor" stroke-width="1.8" ' +
  'stroke-linecap="round" stroke-linejoin="round"/></svg>';

const CHEVRON_DOWN_SVG =
  '<svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">' +
  '<path d="M3 4.5L6 7.5L9 4.5" stroke="currentColor" stroke-width="1.4" ' +
  'stroke-linecap="round" stroke-linejoin="round"/></svg>';

const MODEL_FAMILY_SVGS = {
  gemini:
    '<svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">' +
    '<path d="M8 1.2C8.42 4.82 11.18 7.58 14.8 8C11.18 8.42 8.42 11.18 8 14.8' +
    'C7.58 11.18 4.82 8.42 1.2 8C4.82 7.58 7.58 4.82 8 1.2Z"/></svg>',
  claude:
    '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" ' +
    'stroke-width="1.35" stroke-linecap="round" aria-hidden="true">' +
    '<path d="M8 1.6V5.5M8 10.5V14.4M1.6 8H5.5M10.5 8H14.4' +
    'M10.1 6.8L13.5 4.8M5.9 9.2L2.5 11.2M9.2 5.9L11.2 2.5M6.8 10.1L4.8 13.5' +
    'M6.8 5.9L4.8 2.5M9.2 10.1L11.2 13.5M5.9 6.8L2.5 4.8M10.1 9.2L13.5 11.2"/></svg>',
  openai:
    '<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">' +
    '<path d="M22.282 9.821a5.985 5.985 0 0 0-.516-4.91 6.046 6.046 0 0 0-6.51-2.9' +
    'A6.065 6.065 0 0 0 4.981 4.18a5.985 5.985 0 0 0-3.998 2.9 6.046 6.046 0 0 0 .743 7.097' +
    ' 5.98 5.98 0 0 0 .51 4.911 6.051 6.051 0 0 0 6.515 2.9A5.985 5.985 0 0 0 13.26 24' +
    'a6.056 6.056 0 0 0 5.772-4.206 5.99 5.99 0 0 0 3.997-2.9 6.056 6.056 0 0 0-.747-7.073z' +
    'M13.26 22.43a4.476 4.476 0 0 1-2.876-1.04l.141-.081 4.779-2.758a.795.795 0 0 0 .392-.681' +
    'v-6.737l2.02 1.168a.071.071 0 0 1 .038.052v5.583a4.504 4.504 0 0 1-4.494 4.494z' +
    'M3.6 18.304a4.47 4.47 0 0 1-.535-3.014l.142.085 4.783 2.759a.771.771 0 0 0 .78 0' +
    'l5.843-3.369v2.332a.08.08 0 0 1-.033.062L9.74 19.95a4.5 4.5 0 0 1-6.14-1.646z' +
    'M2.34 7.896a4.485 4.485 0 0 1 2.366-1.973V11.6a.766.766 0 0 0 .388.676l5.815 3.355' +
    '-2.02 1.168a.076.076 0 0 1-.071 0l-4.83-2.786A4.504 4.504 0 0 1 2.34 7.872z' +
    'm16.597 3.855l-5.833-3.387L15.119 7.2a.076.076 0 0 1 .071 0l4.83 2.791' +
    'a4.494 4.494 0 0 1-.676 8.105v-5.678a.79.79 0 0 0-.407-.667z' +
    'm2.01-3.023l-.141-.085-4.774-2.782a.776.776 0 0 0-.785 0L9.409 9.23V6.897' +
    'a.066.066 0 0 1 .028-.061l4.83-2.787a4.5 4.5 0 0 1 6.68 4.66z' +
    'm-12.64 4.135l-2.02-1.164a.08.08 0 0 1-.038-.057V6.075a4.5 4.5 0 0 1 7.375-3.453' +
    'l-.142.08L8.704 5.46a.795.795 0 0 0-.393.681z' +
    'm1.097-2.365l2.602-1.5 2.607 1.5v2.999l-2.597 1.5-2.607-1.5z"/></svg>',
  deepseek:
    '<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">' +
    '<path d="M22.3 5.7c-.6-.1-1.7.1-2.8.8-.3-1.1-.8-2.2-1.6-2.8-.4-.3-.9-.1-.9.4' +
    ' 0 1.2-.5 2.7-1.7 3.6-1.4-1.3-3.5-2.2-6-2.2-4.6 0-7.8 3.1-7.8 7.4 0 3.7 2.8 6.4 7.1 6.4' +
    ' 1.6 0 3-.3 4.2-.9.8.8 1.9 1.3 3.1 1.1.4-.1.6-.6.3-.9-.6-.6-.9-1.4-.9-2.1' +
    ' 1.4-1.3 2.3-3.1 2.5-5.3 1.8-.3 3.4-1.4 4.4-2.8.4-.5.9-1.5.8-2.1-.1-.4-.3-.5-.7-.6z' +
    'M7.4 13.6c-.7 0-1.3-.6-1.3-1.3s.6-1.3 1.3-1.3 1.3.6 1.3 1.3-.6 1.3-1.3 1.3z' +
    'm5.5 2.7c-1.8.8-4.2.9-6.2.1-.4-.2-.6-.6-.4-1 .2-.4.6-.5 1-.3 1.5.6 3.5.5 4.9-.1' +
    '.4-.2.8 0 1 .4.2.3 0 .7-.3.9z"/></svg>',
  glm:
    '<svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">' +
    '<path d="M2.6 2.8H13.4L11.7 5.3H2.6V2.8Z"/>' +
    '<path d="M13.4 5.3L6.1 13.2H2.6L9.9 5.3H13.4Z"/>' +
    '<path d="M6.6 10.7H13.4V13.2H4.9L6.6 10.7Z"/></svg>',
  hunyuan:
    '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" ' +
    'stroke-width="1.75" stroke-linecap="round" aria-hidden="true">' +
    '<path d="M12.6 5.2A5.3 5.3 0 0 0 3.4 7.4C3.3 9.2 4.9 10 6.7 9.4L9.3 8.4"/>' +
    '<path d="M3.4 10.8A5.3 5.3 0 0 0 12.6 8.6C12.7 6.8 11.1 6 9.3 6.6L6.7 7.6"/></svg>',
  qwen:
    '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" ' +
    'stroke-width="1.45" stroke-linejoin="round" aria-hidden="true">' +
    '<path d="M8 1.6L13.5 4.8V11.2L8 14.4L2.5 11.2V4.8L8 1.6Z"/>' +
    '<path d="M8 4.4L11.1 6.2V9.8L8 11.6L4.9 9.8V6.2L8 4.4Z"/>' +
    '<path d="M10.4 10.4L13.6 13.4" stroke-linecap="round"/></svg>',
  kimi:
    '<svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">' +
    '<rect x="3" y="2.6" width="2.2" height="10.8" rx="0.9"/>' +
    '<path d="M6.1 8L10.7 2.8H13.3L8.5 8L13.4 13.4H10.7L6.1 8Z"/>' +
    '<circle cx="12.6" cy="3.2" r="1.25"/></svg>',
  minimax:
    '<svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">' +
    '<rect x="2" y="6.2" width="1.8" height="5.6" rx="0.9"/>' +
    '<rect x="4.6" y="3.2" width="1.8" height="9.6" rx="0.9"/>' +
    '<rect x="7.1" y="5.4" width="1.8" height="7.4" rx="0.9"/>' +
    '<rect x="9.6" y="3.2" width="1.8" height="9.6" rx="0.9"/>' +
    '<rect x="12.2" y="6.2" width="1.8" height="5.6" rx="0.9"/></svg>',
  grok:
    '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" ' +
    'stroke-width="1.6" stroke-linecap="round" aria-hidden="true">' +
    '<path d="M12.4 5.4A5.1 5.1 0 1 0 13.1 8H8.6"/>' +
    '<path d="M4.2 12.6L13.2 2.8"/></svg>',
  llama:
    '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" ' +
    'stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<path d="M4.8 11.4C2.8 11.4 1.8 9.9 1.8 8C1.8 6.1 2.9 4.6 4.7 4.6C6.4 4.6 7.5 6.4 8 8' +
    'C8.5 9.6 9.6 11.4 11.3 11.4C13.1 11.4 14.2 9.9 14.2 8C14.2 6.1 13.1 4.6 11.3 4.6' +
    'C9.6 4.6 8.5 6.4 8 8C7.5 9.6 6.4 11.4 4.8 11.4Z"/></svg>',
  mistral:
    '<svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">' +
    '<rect x="2" y="3" width="2.4" height="2.4"/><rect x="11.6" y="3" width="2.4" height="2.4"/>' +
    '<rect x="2" y="5.6" width="4.8" height="2.4"/><rect x="9.2" y="5.6" width="4.8" height="2.4"/>' +
    '<rect x="2" y="8.2" width="12" height="2.4"/>' +
    '<rect x="2" y="10.8" width="2.4" height="2.4"/>' +
    '<rect x="6.8" y="10.8" width="2.4" height="2.4"/>' +
    '<rect x="11.6" y="10.8" width="2.4" height="2.4"/></svg>',
  doubao:
    '<svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">' +
    '<circle cx="8" cy="4.2" r="2.2"/><circle cx="8" cy="11.8" r="2.2"/>' +
    '<circle cx="4.2" cy="8" r="2.2"/><circle cx="11.8" cy="8" r="2.2"/></svg>',
  inherit:
    '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" ' +
    'stroke-width="1.4" aria-hidden="true">' +
    '<circle cx="8" cy="8" r="4.8" stroke-dasharray="2.4 2.1"/></svg>',
};

function modelFamilyFor(targetId, modelId, modelLabel) {
  const rawId = String(modelId || '').toLowerCase();
  if (!rawId || rawId === 'inherit') return 'inherit';
  const text = `${rawId} ${String(modelLabel || '').toLowerCase()}`;
  if (/(claude|anthropic|opus|sonnet|haiku|fable)/u.test(text)) return 'claude';
  if (/(gemini|orchestrator|gemma)/u.test(text)) return 'gemini';
  if (/(deepseek|(?:^|[/\-_\s])ds[_.-]?(?:v|r|\d))/u.test(text)) return 'deepseek';
  if (/(zglm|chatglm|zhipu|(?:^|[/\-_\s])glm\b|glm[_.0-9-])/u.test(text)) return 'glm';
  if (/(hunyuan|(?:^|[/\-_\s])hy\d)/u.test(text)) return 'hunyuan';
  if (/(gpt|openai|chatgpt|codex|(?:^|[/\-_\s])o[1-9](?:$|[.\s-]))/u.test(text)) return 'openai';
  if (/(qwen|qwq)/u.test(text)) return 'qwen';
  if (/(kimi|moonshot)/u.test(text)) return 'kimi';
  if (/(minimax|abab)/u.test(text)) return 'minimax';
  if (/(grok|(?:^|[/\-_\s])xai\b)/u.test(text)) return 'grok';
  if (/(llama|meta-llama)/u.test(text)) return 'llama';
  if (/(mistral|codestral|devstral|mixtral)/u.test(text)) return 'mistral';
  if (/(doubao|bytedance|(?:^|[/\-_\s])seed[_.0-9-])/u.test(text)) return 'doubao';
  if (targetId === 'claude') return 'claude';
  if (targetId === 'codex') return 'openai';
  if (targetId === 'dsh') return 'deepseek';
  return 'gemini';
}

function createDisclosureEl(open, size) {
  const px = size === 'sm' ? 14 : 16;
  const span = el('span', 'braid-disclosure');
  span.dataset.open = String(Boolean(open));
  span.dataset.size = size || 'md';
  span.setAttribute('aria-hidden', 'true');
  span.appendChild(
    svgNode(
      `<svg width="${px}" height="${px}" viewBox="0 0 16 16" shape-rendering="crispEdges">` +
        '<rect class="braid-disclosure-dot" x="2" y="7" width="2" height="2"/>' +
        '<g fill="currentColor">' +
        '<rect x="6" y="3" width="2" height="10"/><rect x="8" y="5" width="2" height="6"/>' +
        '<rect x="10" y="6" width="2" height="4"/><rect x="12" y="7" width="2" height="2"/>' +
        '</g></svg>'
    )
  );
  return span;
}

function createPixelStatusIcon(status) {
  const s = String(status || 'done').toLowerCase();
  const wrap = el('span', 'braid-status-icon-wrap');
  if (s === 'running' || s === 'queued') {
    wrap.classList.add('braid-pixel-hourglass');
    wrap.title = 'Running';
    wrap.appendChild(
      svgNode(
        '<svg width="16" height="16" viewBox="0 0 16 16" shape-rendering="crispEdges">' +
          '<g fill="var(--braid-secondary)">' +
          '<rect x="2" y="1" width="12" height="2"/><rect x="2" y="13" width="12" height="2"/>' +
          '<rect x="3" y="3" width="2" height="3"/><rect x="11" y="3" width="2" height="3"/>' +
          '<rect x="5" y="6" width="2" height="2"/><rect x="9" y="6" width="2" height="2"/>' +
          '<rect x="5" y="8" width="2" height="2"/><rect x="9" y="8" width="2" height="2"/>' +
          '<rect x="3" y="10" width="2" height="3"/><rect x="11" y="10" width="2" height="3"/></g>' +
          '<g fill="#FBBC04"><rect x="7" y="5" width="2" height="2"/>' +
          '<rect x="7" y="8" width="2" height="2"/><rect x="5" y="10" width="6" height="3"/></g></svg>'
      )
    );
    return wrap;
  }
  const palette =
    s === 'error' || s === 'crashed'
      ? {
          color: '#C8553D',
          title: 'Failed',
          glyph:
            '<rect x="5" y="5" width="2" height="2"/><rect x="9" y="5" width="2" height="2"/><rect x="7" y="7" width="2" height="2"/><rect x="5" y="9" width="2" height="2"/><rect x="9" y="9" width="2" height="2"/>',
        }
      : s === 'canceled' || s === 'cancelled'
        ? {
            color: '#6E7781',
            title: 'Canceled',
            glyph: '<rect x="5" y="7" width="6" height="2"/>',
          }
        : s === 'attention'
          ? {
              color: '#E3B04B',
              title: 'Attention',
              glyph:
                '<rect x="7" y="4" width="2" height="5"/><rect x="7" y="10" width="2" height="2"/>',
            }
          : {
              color: '#34A853',
              title: 'Completed',
              glyph:
                '<rect x="4" y="8" width="2" height="2"/><rect x="6" y="10" width="2" height="2"/>' +
                '<rect x="8" y="7" width="2" height="3"/><rect x="10" y="5" width="2" height="2"/>',
            };
  wrap.title = palette.title;
  wrap.appendChild(
    svgNode(
      `<svg width="16" height="16" viewBox="0 0 16 16" shape-rendering="crispEdges">` +
        `<rect x="4" y="2" width="8" height="12" fill="${palette.color}" fill-opacity="0.14"/>` +
        `<rect x="2" y="4" width="12" height="8" fill="${palette.color}" fill-opacity="0.14"/>` +
        `<g fill="${palette.color}" fill-opacity="0.85">` +
        '<rect x="4" y="1" width="8" height="1"/><rect x="4" y="14" width="8" height="1"/>' +
        '<rect x="1" y="4" width="1" height="8"/><rect x="14" y="4" width="1" height="8"/>' +
        '<rect x="2" y="2" width="2" height="2"/><rect x="12" y="2" width="2" height="2"/>' +
        '<rect x="2" y="12" width="2" height="2"/><rect x="12" y="12" width="2" height="2"/>' +
        `</g><g fill="${palette.color}">${palette.glyph}</g></svg>`
    )
  );
  return wrap;
}

const GEAR_GLYPH_SVG =
  '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" ' +
  'stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
  '<circle cx="8" cy="8" r="2.4"/>' +
  '<path d="M8 1.8v1.5M8 12.7v1.5M1.8 8h1.5M12.7 8h1.5' +
  'M3.6 3.6l1.1 1.1M11.3 11.3l1.1 1.1M12.4 3.6l-1.1 1.1M4.7 11.3l-1.1 1.1"/></svg>';

const TRASH_GLYPH_SVG =
  '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" ' +
  'stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
  '<path d="M2.5 4.2h11M6 4.2V2.8h4v1.4M4.2 4.2l.6 8.8h6.4l.6-8.8M6.8 6.8v4M9.2 6.8v4"/></svg>';

const EXPAND_GLYPH_SVG =
  '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" ' +
  'stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
  '<path d="M9.5 2.5h4v4M6.5 13.5h-4v-4M13.5 2.5L9 7M2.5 13.5L7 9"/></svg>';

const CLOSE_GLYPH_SVG =
  '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" ' +
  'stroke-width="1.5" stroke-linecap="round" aria-hidden="true">' +
  '<path d="M4 4l8 8M12 4l-8 8"/></svg>';

const BOLT_GLYPH_SVG =
  '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" ' +
  'stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
  '<path d="M9 1.8L3.5 9h4.2l-.7 5.2L12.5 7H8.3L9 1.8z"/></svg>';

const WB_TASKS_GLYPH_SVG =
  '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" ' +
  'stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
  '<rect x="2.5" y="2.2" width="11" height="11.6" rx="2"/>' +
  '<path d="M5.5 6h5M5.5 9h5M5.5 11.5h3"/></svg>';

const SLIDERS_GLYPH_SVG =
  '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" ' +
  'stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
  '<path d="M2.5 4.5h11M2.5 8h11M2.5 11.5h11"/>' +
  '<circle cx="6" cy="4.5" r="1.4" fill="var(--braid-surface)"/>' +
  '<circle cx="10.5" cy="8" r="1.4" fill="var(--braid-surface)"/>' +
  '<circle cx="5.5" cy="11.5" r="1.4" fill="var(--braid-surface)"/></svg>';

const SEARCH_GLYPH_SVG =
  '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" ' +
  'stroke-width="1.45" stroke-linecap="round" aria-hidden="true">' +
  '<circle cx="7" cy="7" r="4.5"/><path d="M10.5 10.5L14 14"/></svg>';

const SIDEBAR_LEFT_GLYPH_SVG =
  '<svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" ' +
  'stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
  '<rect x="2" y="2.5" width="12" height="11" rx="2"/><path d="M6 2.5v11"/></svg>';

const PANEL_RIGHT_GLYPH_SVG =
  '<svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" ' +
  'stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
  '<rect x="2" y="2.5" width="12" height="11" rx="2"/><path d="M10.5 2.5v11"/></svg>';

const ARCHIVE_GLYPH_SVG =
  '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" ' +
  'stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
  '<rect x="2" y="2.5" width="12" height="3" rx="1"/>' +
  '<path d="M3.2 5.5v7.5a1 1 0 0 0 1 1h7.6a1 1 0 0 0 1-1V5.5M6.5 8.5h3"/></svg>';

const SUN_GLYPH_SVG =
  '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" ' +
  'stroke-width="1.4" stroke-linecap="round" aria-hidden="true">' +
  '<circle cx="8" cy="8" r="3"/>' +
  '<path d="M8 1.8v1.4M8 12.8v1.4M1.8 8h1.4M12.8 8h1.4M3.6 3.6l1 1M11.4 11.4l1 1M12.4 3.6l-1 1M4.6 11.4l-1 1"/></svg>';

const MOON_GLYPH_SVG =
  '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" ' +
  'stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
  '<path d="M13.2 9.8A5.5 5.5 0 0 1 6.2 2.8a5.5 5.5 0 1 0 7 7z"/></svg>';

const SPLIT_GLYPH_SVG =
  '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" ' +
  'stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
  '<rect x="2" y="2.5" width="12" height="11" rx="2"/><path d="M8 2.5v11"/></svg>';

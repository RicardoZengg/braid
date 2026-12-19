import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { callTool, TOOLS } from './tools.mjs';

const surfaces = ['global', 'thread'];
const ASSET_URLS = [
  new URL('../ui/braid-board.js', import.meta.url),
  new URL('../ui/braid-board.css', import.meta.url),
  new URL('./codex-view.mjs', import.meta.url),
];
const htmlCache = new Map();

function readAssetsSnapshot() {
  const sig = ASSET_URLS.map((u) => {
    const st = fs.statSync(u);
    return `${st.mtimeMs}:${st.size}`;
  }).join('|');
  const cached = htmlCache.get('__assets__');
  if (cached && cached.sig === sig) return cached;
  const [boardJs, boardCss, viewJs] = ASSET_URLS.map((u) => fs.readFileSync(u, 'utf8'));
  const rev = createHash('sha256')
    .update(boardJs)
    .update(boardCss)
    .update(viewJs)
    .digest('hex')
    .slice(0, 8);
  const entry = { sig, rev, boardJs, boardCss, viewJs };
  htmlCache.clear();
  htmlCache.set('__assets__', entry);
  return entry;
}

// Content-hashed query busts Codex Desktop's persistent MCP App cache across local in-place builds
// without requiring a package.json version bump on every UI edit.
const UI_REV = readAssetsSnapshot().rev;
export const resources = surfaces.map((type) => ({
  uri: `ui://braid/${type}?v=${UI_REV}`,
  name: `Braid ${type}`,
  mimeType: 'text/html;profile=mcp-app',
}));

export function supportsApps({ capabilities, clientInfo } = {}) {
  return (
    /codex|chatgpt/i.test(clientInfo?.name || '') ||
    Boolean(
      (capabilities?.extensions || capabilities?.experimental)?.['io.modelcontextprotocol/ui']
    )
  );
}

// 仅在 Apps 客户端省去重复的参数说明，保留所有类型、枚举和必填约束。
const compact = structuredClone(TOOLS);
for (const tool of compact) {
  const props = tool.inputSchema.properties;
  for (const key of [
    'cwd',
    'id',
    'to',
    'prompt',
    'effort',
    'caller_session',
    'caller_title',
    'stage',
  ]) {
    if (props[key]) delete props[key].description;
  }
}
export const appTools = [
  ...compact,
  ...surfaces.map((type, index) => ({
    name: `braid_${type}`,
    title: 'Braid',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true },
    _meta: {
      ui: { resourceUri: resources[index].uri, visibility: ['app'] },
      'openai/ui': { entrypoints: [{ type }] },
    },
  })),
  {
    name: 'braid_board',
    inputSchema: {
      type: 'object',
      properties: {
        surface: { enum: surfaces },
        action: { type: 'string' },
        payload: { type: 'object' },
      },
      required: ['surface', 'action'],
    },
    _meta: { ui: { visibility: ['app'] } },
  },
];

export function readAppResource(uri) {
  const baseUri = String(uri || '').split('?')[0];
  const surfaceIndex = surfaces.findIndex((type) => `ui://braid/${type}` === baseUri);
  if (surfaceIndex < 0) {
    throw Object.assign(new Error('Unknown Braid resource'), { code: -32002 });
  }
  const surface = surfaces[surfaceIndex];
  const assets = readAssetsSnapshot();
  let text = htmlCache.get(surface);
  if (!text) {
    const script = `${assets.boardJs}\n${assets.viewJs}`;
    text = `<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Braid</title>
<style>${assets.boardCss}
html,body,#board{height:100%;margin:0;min-height:0}
body{display:flex;flex-direction:column;font:14px system-ui;
background:var(--braid-bg,#faf9f5);color:var(--braid-ink,#141413)}
:root[data-braid-theme='dark'] body{
background:var(--braid-bg,#262624);color:var(--braid-ink,#eceae4)}
#board{flex:1;overflow:auto}#notice:not(:empty){padding:12px}
.braid-codex-gate{padding:12px;justify-content:flex-start}
.braid-codex-card{width:100%;max-width:440px;margin:0 auto;padding:12px;border-radius:10px;
border:1px solid var(--braid-border);background:var(--braid-surface);
display:flex;flex-direction:column;gap:10px;min-width:0}
.braid-codex-head{display:flex;align-items:center;justify-content:space-between;gap:8px;min-width:0}
.braid-codex-brand{display:inline-flex;align-items:center;gap:6px;flex:none}
.braid-codex-dot{width:7px;height:7px;border-radius:999px;background:var(--braid-accent)}
.braid-codex-title{font-size:12.5px;font-weight:650;color:var(--braid-ink)}
.braid-codex-session{max-width:66%;padding:2px 7px;border-radius:6px;
border:1px solid var(--braid-border);background:var(--braid-surface-subtle);
color:var(--braid-secondary);font-size:11px;white-space:nowrap;overflow:hidden;
text-overflow:ellipsis}
.braid-codex-lead{margin:0;font-size:12px;line-height:1.45;color:var(--braid-secondary)}
.braid-codex-section,.braid-codex-form{display:flex;flex-direction:column;gap:6px;min-width:0}
.braid-codex-label{font-size:11px;font-weight:600;color:var(--braid-muted)}
.braid-codex-roots{display:flex;flex-direction:column;gap:5px;min-width:0}
.braid-codex-root-btn{width:100%;padding:7px 9px;border-radius:8px;text-align:left;cursor:pointer;
border:1px solid var(--braid-border);background:var(--braid-surface-subtle);
display:flex;flex-direction:column;gap:2px;min-width:0;transition:border-color .14s,background .14s}
.braid-codex-root-btn:hover:not(:disabled){border-color:var(--braid-border-strong);
background:var(--braid-surface-hover)}
.braid-codex-root-btn[data-selected='true']{border-color:var(--braid-accent-border);
background:var(--braid-accent-tint)}
.braid-codex-root-btn:disabled{opacity:.58;cursor:wait}
.braid-codex-root-name{font-size:12px;font-weight:600;color:var(--braid-ink);
white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.braid-codex-root-path{font-size:11px;color:var(--braid-muted);
white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.braid-codex-input-row{display:flex;gap:6px;align-items:center;min-width:0}
.braid-codex-input{flex:1;min-width:0;height:32px;padding:0 9px;border-radius:7px;
border:1px solid var(--braid-border-strong);background:var(--braid-bg);color:var(--braid-ink);
font-size:12px}
.braid-codex-input:focus{outline:2px solid var(--braid-accent-border);outline-offset:-1px}
.braid-codex-input:disabled{opacity:.65}
.braid-codex-submit{flex:none;height:32px;padding:0 11px;border:none;border-radius:7px;
background:var(--braid-ink);color:var(--braid-bg);font-size:12px;font-weight:600;
white-space:nowrap;cursor:pointer;transition:opacity .14s}
.braid-codex-submit:hover:not(:disabled){opacity:.88}
.braid-codex-submit:disabled{opacity:.55;cursor:wait}
.braid-codex-status{padding:7px 9px;border-radius:8px;font-size:11.5px;line-height:1.45;
border:1px solid var(--braid-border);background:var(--braid-surface-subtle);
color:var(--braid-secondary);word-break:break-word}
.braid-codex-status[data-tone='error']{
border-color:color-mix(in srgb,var(--braid-red) 32%,transparent);
background:var(--braid-red-tint);color:var(--braid-red-ink)}
@media (max-width:280px){.braid-codex-input-row{flex-direction:column;align-items:stretch}}
dialog{width:min(420px,92vw);padding:0;
border:1px solid var(--braid-border-strong,GrayText);border-radius:10px;background:transparent}
dialog form{padding:12px;display:grid;gap:8px}
dialog form input,dialog form button,dialog form textarea{font:inherit;padding:6px;min-width:0;
border:1px solid var(--braid-border-strong,GrayText);border-radius:6px;
background:var(--braid-surface);color:inherit}
dialog form.braid-settings-root{display:grid;height:auto;
background:var(--braid-bg);color:var(--braid-ink)}
dialog .braid-model-lines.is-inline-grid{grid-template-columns:1fr}
dialog textarea{resize:vertical;background:var(--braid-surface);color:inherit}
</style></head><body data-surface="${surface}">
<div id="notice" role="status"></div><div id="board"></div>
<script>${script.replace(/<\/script/giu, '<\\/script')}</script></body></html>`;
    htmlCache.set(surface, text);
  }
  return { contents: [{ uri, mimeType: resources[surfaceIndex].mimeType, text }] };
}

function validSession(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  return trimmed && trimmed.length <= 256 && !trimmed.includes('\0') ? trimmed : '';
}

export function appCaller(params, host) {
  const meta = params?._meta;
  const session =
    validSession(meta?.threadId) ||
    validSession(meta?.['openai/session']) ||
    validSession(process.env.BRAID_CALLER_SESSION_ID);
  if (!session) return { BRAID_CALLER_HOST: process.env.BRAID_CALLER_HOST || host || 'codex' };
  return { BRAID_CALLER_HOST: 'codex', BRAID_CALLER_SESSION_ID: session };
}

export async function callAppTool(braidBin, params, env) {
  const surface = surfaces.find((type) => params?.name === `braid_${type}`);
  if (surface) return { content: [], structuredContent: { surface } };
  const args = params?.arguments || {};
  if (params?.name !== 'braid_board') {
    return callTool(braidBin, params?.name, args, { env, authoritativeCaller: true });
  }
  try {
    // 本地市场包通过安装时记录的 CLI 路径加载同一套状态与操作逻辑。
    const modulePath = path.resolve(path.dirname(braidBin), '../src/codex-board.mjs');
    const { boardAction } = await import(pathToFileURL(modulePath).href);
    const data = await boardAction(args, env.BRAID_CALLER_SESSION_ID, async (input) => {
      const result = await callTool(braidBin, 'braid_send', input, {
        env,
        authoritativeCaller: true,
      });
      if (result.isError) throw new Error(result.content[0].text);
      return { ok: true, ...JSON.parse(result.content[0].text) };
    });
    return { content: [], structuredContent: data };
  } catch (error) {
    return { isError: true, content: [{ type: 'text', text: error.message }] };
  }
}

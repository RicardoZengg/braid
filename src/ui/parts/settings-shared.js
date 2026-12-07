/* Settings constants and pure helpers shared by the panel shell and its tab renderers. */
const SETTINGS_AGENT_META = [
  { id: 'agy', label: 'Antigravity', sub: 'Google Antigravity CLI (agy)' },
  { id: 'codex', label: 'OpenAI Codex', sub: 'OpenAI Codex CLI (codex)' },
  { id: 'claude', label: 'Claude Code', sub: 'Anthropic Claude CLI (claude)' },
  { id: 'dsh', label: 'DeepSeek Harness', sub: 'DeepSeek Harness CLI (dsh)' },
  { id: 'grok', label: 'Grok Build', sub: 'xAI Grok Build CLI (grok)' },
];

const FOLDER_GLYPH_SVG =
  '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" ' +
  'stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
  '<path d="M2 4.2A1.2 1.2 0 0 1 3.2 3h3.3l1.3 1.5h5A1.2 1.2 0 0 1 14 5.7v6.1a1.2 1.2 0 0 1-1.2 1.2H3.2A1.2 1.2 0 0 1 2 11.8V4.2z"/></svg>';

function deriveSecurityMode(config) {
  if (!config || typeof config !== 'object') return 'full';
  if (config.defaultReadonly) return 'readonly';
  if (config.permissions === 'restricted') return 'restricted';
  return 'full';
}

function projectShortName(rawPath, fallback) {
  const s = String(rawPath || '')
    .trim()
    .replace(/[/\\]+$/u, '');
  if (!s) return fallback || 'Workspace';
  const parts = s.split(/[/\\]/u).filter(Boolean);
  const last = parts[parts.length - 1] || s;
  if (last === 'repo' && parts.length >= 2) {
    return parts[parts.length - 2].replace(/^\./u, '') || last;
  }
  return last;
}

function groupJobsBySession(jobs, sessionTitles, currentSessionId, tr, prebuiltTree) {
  const tree =
    prebuiltTree && Array.isArray(prebuiltTree.sessions)
      ? prebuiltTree
      : buildClientSessionTreeFallback(jobs, sessionTitles, currentSessionId);
  const byId = new Map((Array.isArray(jobs) ? jobs : []).map((j) => [j.id, j]));
  const out = [];
  for (const s of tree.sessions || []) {
    const sJobs = [];
    const seen = new Set();
    for (const th of s.threads || []) {
      const ids = Array.isArray(th.turn_ids) && th.turn_ids.length ? th.turn_ids : [th.head_job_id];
      for (const id of ids) {
        if (seen.has(id)) continue;
        const hit = byId.get(id);
        if (hit) {
          seen.add(id);
          sJobs.push(hit);
        }
      }
    }
    if (sJobs.length === 0) continue;
    sJobs.sort((a, b) =>
      String(b.finished_at || b.started_at || '').localeCompare(
        String(a.finished_at || a.started_at || '')
      )
    );
    const title = formatParentSessionTitle(s, tr);
    out.push({
      key: s.session_id || s.key,
      treeKey: s.key,
      sessionId: s.session_id || null,
      host: s.host || null,
      isCurrent: Boolean(s.is_current),
      latestAt: s.latest_at || '',
      jobs: sJobs,
      title,
      fullTitle: title,
    });
  }
  return out;
}

function formatWorkspaceBlockTip(reason, tr) {
  if (reason === 'active_workspace') return tr.setWsDeleteTipActive;
  if (reason === 'corrupt_state') return tr.setWsDeleteTipCorrupt;
  if (reason === 'not_empty' || reason === 'has_running_jobs' || reason === 'active_workflow') {
    return tr.setWsDeleteTipNotEmpty;
  }
  return tr.setWsDeleteTipBlocked;
}

function buildSettingsToggle(checked, label, onChange) {
  const btn = el('button', `braid-set-toggle${checked ? ' is-on' : ''}`);
  btn.type = 'button';
  btn.setAttribute('role', 'switch');
  btn.setAttribute('aria-checked', checked ? 'true' : 'false');
  btn.setAttribute('aria-label', label);
  btn.appendChild(el('span', 'braid-set-toggle-knob'));
  btn.addEventListener('click', () => onChange(!checked));
  return btn;
}

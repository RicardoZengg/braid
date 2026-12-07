function readSavedLang() {
  try {
    const saved = localStorage.getItem(LANG_STORAGE_KEY);
    if (saved === 'zh' || saved === 'en') return saved;
  } catch {
    /* ignore */
  }
  if (typeof navigator !== 'undefined' && /^zh/i.test(navigator.language || '')) return 'zh';
  return 'en';
}

function formatClockDuration(ms) {
  const s = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${m}:${String(rem).padStart(2, '0')}`;
}

function formatTimeTag(isoStr, t) {
  if (!isoStr) return '';
  const ms = Date.parse(isoStr);
  if (!Number.isFinite(ms)) return '';
  const now = new Date();
  const d = new Date(ms);
  const diffSec = Math.floor((now.getTime() - ms) / 1000);
  if (diffSec >= 0 && diffSec < 60) return t.justNow;
  if (diffSec >= 60 && diffSec < 3600) return t.minsAgo(Math.floor(diffSec / 60));
  const pad = (n) => String(n).padStart(2, '0');
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  if (sameDay) return t.todayAt(hm);
  const yest = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  const isYest =
    d.getFullYear() === yest.getFullYear() &&
    d.getMonth() === yest.getMonth() &&
    d.getDate() === yest.getDate();
  if (isYest) return t.yesterdayAt(hm);
  if (d.getFullYear() === now.getFullYear()) {
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${hm}`;
  }
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function shortModelLabel(model, effort) {
  const base = String(model || '').trim();
  if (!base) return effort ? `default · ${effort}` : 'default';
  const compact = base
    .replace(/^gemini-/, '')
    .replace(/^deepseek-/, '')
    .replace(/^claude-/, '')
    .replace(/^gpt-/, '')
    .replace(/^grok-/, '');
  if (effort && !compact.endsWith(`-${effort}`)) return `${compact} · ${effort}`;
  return compact;
}

function focusSafe(node) {
  if (node && typeof node.focus === 'function') node.focus();
}

// Shell-safe inside a double-quoted argument: escape \ " $ ` and fold newlines.
function shellQuotePrompt(value) {
  return String(value == null ? '' : value)
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\$/g, '\\$')
    .replace(/`/g, '\\`')
    .replace(/\s*\r?\n\s*/g, ' ');
}

// Re-rendering mid-composition destroys the input and kills the IME candidate window.
function bindImeInput(node, handler) {
  let composing = false;
  node.addEventListener('compositionstart', () => {
    composing = true;
  });
  node.addEventListener('compositionend', (ev) => {
    composing = false;
    handler(ev);
  });
  node.addEventListener('input', (ev) => {
    if (!composing) handler(ev);
  });
}

// A hidden container (`display:none`) still polls and holds an SSE stream unless it is watched.
function createVisibilityMonitor(container, onChange) {
  let visible = true;
  let intersecting = true;
  const read = () => {
    if (!intersecting) return false;
    if (typeof document !== 'undefined' && document.hidden === true) return false;
    if (!container) return true;
    if ('isConnected' in container && !container.isConnected) return false;
    if (typeof container.getClientRects === 'function' && container.getClientRects().length === 0) {
      return false;
    }
    return true;
  };
  // Start from the real state: a board mounted into a hidden tab must not fetch,
  // and the first visibilitychange must still fire onChange.
  visible = read();
  const apply = () => {
    const next = read();
    if (next === visible) return;
    visible = next;
    if (typeof onChange === 'function') onChange(next);
  };
  const onDoc = () => apply();
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', onDoc);
  }
  let observer = null;
  if (typeof IntersectionObserver === 'function' && container) {
    observer = new IntersectionObserver(
      (entries) => {
        // A scrolled-away / `content-visibility` container reports no intersection at all.
        const last = entries[entries.length - 1];
        if (last) intersecting = last.isIntersecting !== false;
        apply();
      },
      { threshold: 0 }
    );
    observer.observe(container);
  }
  return {
    isVisible: read,
    apply,
    destroy() {
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', onDoc);
      }
      if (observer) {
        try {
          observer.disconnect();
        } catch {}
      }
    },
  };
}

function setStyleProp(node, prop, val) {
  if (!node || !node.style) return;
  if (typeof node.style.setProperty === 'function') node.style.setProperty(prop, val);
  else node.style[prop] = val;
}

function effortFillRatio(idx, count, isInherit) {
  if (isInherit || count <= 0) return 0;
  if (count === 1) return 1;
  const clamped = Math.min(Math.max(0, idx), count - 1);
  return Number((clamped / (count - 1)).toFixed(4));
}

function formatEffortLabel(effort) {
  const raw = String(effort || '').trim();
  if (!raw) return '';
  if (raw.toLowerCase() === 'xhigh') return 'Extra High';
  return raw.charAt(0).toUpperCase() + raw.slice(1);
}

function formatPickerModelLabel(model) {
  const id = String((model && model.id) || '').trim();
  const label = String((model && model.label) || '').trim();
  if (label && label !== id) return label;
  if (id.includes('/')) {
    const parts = id.split('/').filter(Boolean);
    if (parts.length > 1) return parts[parts.length - 1];
  }
  return id;
}

function formatWorkspaceLabel(raw) {
  const s = String(raw || '').trim();
  if (!s) return 'Active workspace';
  const sep = s.includes('\\') && !s.includes('/') ? '\\' : '/';
  const parts = s
    .replace(/[/\\]+$/u, '')
    .split(/[/\\]/u)
    .filter(Boolean);
  if (parts.length <= 2) return s;
  return `…${sep}${parts.slice(-2).join(sep)}`;
}

function formatShortFilePath(rawPath, workspace) {
  const norm = String(rawPath || '').replaceAll('\\', '/');
  if (!norm) return '';
  const ws = String(workspace || '')
    .replaceAll('\\', '/')
    .replace(/\/+$/u, '');
  if (ws && norm.toLowerCase().startsWith(`${ws.toLowerCase()}/`)) {
    return norm.slice(ws.length + 1);
  }
  const parts = norm.split('/').filter(Boolean);
  if (parts.length <= 3) return parts.join('/');
  return parts.slice(-3).join('/');
}

function formatActivityItem(act) {
  if (!act) return '';
  if (typeof act === 'string') return act.trim();
  const tool = String(act.tool || act.kind || act.label || 'step').trim();
  let detail = '';
  const rawPreview = act.input_preview || act.detail || '';
  if (typeof rawPreview === 'string' && rawPreview.trim()) {
    const trimmed = rawPreview.trim();
    if (trimmed.startsWith('{')) {
      try {
        const parsed = JSON.parse(trimmed);
        const candidate =
          parsed.Path ||
          parsed.path ||
          parsed.file_path ||
          parsed.filePath ||
          parsed.target_file ||
          parsed.CommandLine ||
          parsed.command ||
          parsed.query ||
          '';
        if (typeof candidate === 'string' && candidate.trim()) {
          const parts = candidate.trim().split(/[/\\]/);
          detail = parts[parts.length - 1] || candidate.trim();
        }
      } catch {
        /* ignore */
      }
    }
    if (!detail) detail = trimmed.slice(0, 42);
  }
  return detail ? `${tool}: ${detail.slice(0, 42)}` : tool;
}

function collapseActivities(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const act of list) {
    const label = formatActivityItem(act);
    if (!label) continue;
    const prev = out[out.length - 1];
    if (prev && prev.label === label) prev.count += 1;
    else out.push({ label, count: 1 });
  }
  return out.reverse();
}

function isLongBlock(text, maxLines, maxChars) {
  if (!text) return false;
  return text.split(/\r?\n/u).length > maxLines || text.length > maxChars;
}

// Worker failure replies are "Job failed:\n<detail>\n\n{ ...40-line JSON... }". Split them so the
// sidebar can show a compact callout and keep the raw diagnostic payload collapsed.
function parseJobFailureReply(text) {
  const raw = String(text || '');
  const match =
    /^(Job failed|Job needs attention):\r?\n([\s\S]*?)\r?\n\r?\n(\{[\s\S]*\})\s*$/u.exec(raw);
  if (!match) return null;
  let payload;
  try {
    payload = JSON.parse(match[3]);
  } catch {
    return null;
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const headline = match[2].trim();
  const chips = [];
  const pushChip = (label, value) => {
    const v = String(value ?? '').trim();
    if (v) chips.push({ label, value: v });
  };
  pushChip('status', payload.status);
  pushChip('exit_code', payload.exit_code);
  if (Number.isFinite(Number(payload.elapsed_seconds))) {
    pushChip('elapsed', formatClockDuration(Number(payload.elapsed_seconds) * 1000));
  }
  const model = [payload.model, payload.effort].filter(Boolean).join(' · ');
  pushChip('model', model);
  const recovery = payload.recovery;
  const hint =
    recovery && typeof recovery === 'object'
      ? String(recovery.continue || recovery.restart || '')
      : '';
  return {
    headline,
    chips,
    hint,
    payloadText: match[3].trim(),
    isAttention: match[1] === 'Job needs attention' || payload.status === 'attention',
    reason: String(payload.reason || ''),
    recovery: recovery && typeof recovery === 'object' ? recovery : null,
  };
}

function buildFailureCallout(failure, tr, rawOpen, onToggleRaw) {
  const box = el(
    'div',
    failure.isAttention ? 'braid-err-callout is-attention' : 'braid-err-callout'
  );
  box.setAttribute('data-braid-error', 'true');
  if (failure.isAttention) box.setAttribute('data-braid-tone', 'attention');
  box.appendChild(el('div', 'braid-err-headline', failure.headline));
  if (failure.chips.length > 0) {
    const chipRow = el('div', 'braid-err-chips');
    for (const chip of failure.chips) {
      const chipEl = el('span', 'braid-err-chip');
      chipEl.appendChild(el('span', 'braid-err-chip-key', chip.label));
      chipEl.appendChild(el('span', 'braid-err-chip-val braid-mono', chip.value));
      chipRow.appendChild(chipEl);
    }
    box.appendChild(chipRow);
  }
  if (failure.hint) {
    box.appendChild(el('div', 'braid-err-hint braid-mono', failure.hint));
  }
  const rawBtn = el('button', 'braid-link-btn braid-err-raw-toggle');
  rawBtn.type = 'button';
  rawBtn.dataset.action = 'raw-diagnostics';
  rawBtn.setAttribute('aria-expanded', String(rawOpen));
  rawBtn.textContent = rawOpen ? tr.errRawDiagnosticsHide : tr.errRawDiagnosticsShow;
  rawBtn.addEventListener('click', (ev) => {
    ev.stopPropagation();
    onToggleRaw();
  });
  box.appendChild(rawBtn);
  if (rawOpen) {
    box.appendChild(el('pre', 'braid-err-raw braid-mono', failure.payloadText));
  }
  return box;
}

const HOST_DISPLAY_NAMES = {
  dsh: 'DSH',
  agy: 'Antigravity',
  codex: 'Codex',
  claude: 'Claude',
  grok: 'Grok',
};

function formatDelegatorLabel(job, tr) {
  const hostId = String((job && job.caller_host) || '').toLowerCase();
  const hostName = HOST_DISPLAY_NAMES[hostId] || (job && job.caller_host) || '';
  if (hostName && job && job.caller_match) {
    return tr.delegatorFrom(`${hostName} · ${tr.thisSession}`);
  }
  if (hostName) return tr.delegatorFrom(hostName);
  if (job && job.caller_match) return tr.delegatorFrom(tr.thisSession);
  return tr.delegatorDefault;
}

function defaultEnabledAgents() {
  const map = {};
  for (const id of AGENT_IDS) map[id] = true;
  return map;
}

function collapseThreadedJobs(jobs, groupThreads, expandedThreadRoots) {
  if (!groupThreads || !Array.isArray(jobs) || jobs.length < 2) return jobs;
  const byId = new Map(jobs.map((j) => [j.id, j]));
  const superseded = new Set();
  for (const job of jobs) {
    const parentId = job.continued_from || job.restarted_from || null;
    if (parentId && byId.has(parentId)) superseded.add(parentId);
  }
  if (superseded.size === 0) return jobs;
  const rootOf = (job) => {
    let cur = job;
    const seen = new Set();
    while (cur && (cur.continued_from || cur.restarted_from)) {
      const pId = cur.continued_from || cur.restarted_from;
      if (!byId.has(pId) || seen.has(pId)) break;
      seen.add(pId);
      cur = byId.get(pId);
    }
    return cur ? cur.id : job.id;
  };
  return jobs.filter((job) => {
    if (!superseded.has(job.id)) return true;
    return Boolean(expandedThreadRoots && expandedThreadRoots.has(rootOf(job)));
  });
}

function mount(container, adapter) {
  if (!container) throw new Error('BraidBoard.mount requires a container element');
  const host = adapter && adapter.host === 'dsh' ? 'dsh' : 'agy';
  const initial = (adapter && adapter.getInitialState && adapter.getInitialState()) || {};

  const state = {
    destroyed: false,
    lang: readSavedLang(),
    settingsOpen: false,
    enabledAgents: defaultEnabledAgents(),
    uiPrefs: { groupThreads: true, notifyOnFinish: false, soundOnFinish: 'off' },
    searchQuery: '',
    expandedThreadRoots: new Set(),
    scope: 'workspace',
    userPinnedScope: false,
    lastAutoSessionId: initial.sessionId || null,
    workspace: initial.workspaceLabel || '',
    callerSessionId: initial.sessionId || null,
    jobs: [],
    notice: '',
    error: '',
    manualRefreshing: false,
    inFlight: false,
    queuedRefresh: false,
    expanded: new Set(),
    expandedBlocks: new Set(),
    expandedEnvelopes: new Set(),
    expandedTraces: new Set(),
    collapsedTraces: new Set(),
    expandedFiles: new Set(),
    expandedDiagnostics: new Set(),
    rawReplyMode: new Set(),
    details: new Map(),
    detailLoading: new Set(),
    detailQueued: new Set(),
    fullLoading: new Set(),
    canceling: new Set(),
    deletingIds: new Set(),
    deleteConfirmId: null,
    deleteConfirmTimer: null,
    cascadeDeleteId: null,
    copiedKeys: new Set(),
    models: null,
    modelsLoading: false,
    modelsError: '',
    modelsExpanded: false,
    modelsNotice: '',
    modelsNoticeTone: '',
    openMenuKey: null,
    modelsRenderRev: 0,
    lastSavedTarget: '',
    lastSavedSeq: 0,
    sseConnected: false,
    sseRefreshTimer: null,
    pollTimer: null,
    tickTimer: null,
  };

  const t = () => I18N[state.lang] || I18N.en;

  container.textContent = '';
  const root = el('div', 'braid-board');
  root.dataset.braidHost = host;
  applyBraidAppearance(readSavedPalette(), readSavedThemeMode(), root);
  const scrollEl = el('div', 'braid-scroll');
  root.appendChild(scrollEl);
  container.appendChild(root);

  // Compact Top Card: Brand + Enabled Agent Pills + Language + Quick Settings Drawer
  const capCard = el('div', 'braid-cap-card');
  const capHeader = el('div', 'braid-cap-header');
  const capBrand = el('div', 'braid-cap-brand');
  const capLogo = svgNode(PIXEL_BRAID_SVG);
  const capTitle = el('span', 'braid-cap-title', 'braid');
  const capSub = el('span', 'braid-cap-subtitle');
  capBrand.append(capLogo, capTitle, capSub);

  const langBtn = el('button', 'braid-lang-btn braid-mono');
  langBtn.type = 'button';
  langBtn.title = '切换中英文 (中 / EN)';
  const zhOpt = el('span', 'braid-lang-opt');
  zhOpt.appendChild(svgNode(PIXEL_ZH_SVG));
  const slashOpt = el('span', 'braid-lang-sep');
  slashOpt.appendChild(svgNode(PIXEL_SLASH_SVG));
  const enOpt = el('span', 'braid-lang-opt');
  enOpt.appendChild(svgNode(PIXEL_EN_SVG));
  langBtn.append(zhOpt, slashOpt, enOpt);

  const gearBtn = el('button', 'braid-gear-btn');
  gearBtn.type = 'button';
  gearBtn.appendChild(svgNode(GEAR_GLYPH_SVG));
  const hasQuickSettings = Boolean(
    adapter &&
    (typeof adapter.patchSettings === 'function' || typeof adapter.listModels === 'function')
  );
  gearBtn.hidden = !hasQuickSettings;

  const capActions = el('div', 'braid-cap-header-actions');
  capActions.append(langBtn, gearBtn);
  capHeader.append(capBrand, capActions);

  const quickStrip = el('div', 'braid-quick-strip');

  const drawerCollapse = el('div', 'braid-collapse');
  drawerCollapse.dataset.open = 'false';
  drawerCollapse.setAttribute('aria-hidden', 'true');
  const drawerCollapseInner = el('div', 'braid-collapse-inner');
  const drawerBody = el('div', 'braid-settings-drawer');

  const agentsGroup = el('div', 'braid-drawer-group');
  const agentsHead = el('div', 'braid-drawer-head');
  const agentsTitle = el('span', 'braid-drawer-title');
  const agentsSub = el('span', 'braid-drawer-sub');
  agentsHead.append(agentsTitle, agentsSub);
  const agentsGrid = el('div', 'braid-agent-toggles');
  agentsGroup.append(agentsHead, agentsGrid);

  const modelHost = el('div', '');
  const fullSettingsBtn = el('button', 'braid-drawer-full-btn');
  fullSettingsBtn.type = 'button';
  fullSettingsBtn.addEventListener('click', () => {
    if (adapter && typeof adapter.openSettings === 'function') {
      adapter.openSettings();
      return;
    }
    openSettingsModal(adapter, {
      initialEnabledAgents: state.enabledAgents,
      onSettingsChanged: () => void refresh({ force: true }),
    });
  });
  drawerBody.append(agentsGroup, modelHost, fullSettingsBtn);
  drawerCollapseInner.appendChild(drawerBody);
  drawerCollapse.appendChild(drawerCollapseInner);
  capCard.append(capHeader, quickStrip, drawerCollapse);

  const modelPicker = createModelPicker({
    state,
    adapter,
    host,
    root,
    scrollEl,
    mountHost: modelHost,
    t,
    isTargetEnabled: (targetId) => state.enabledAgents[targetId] !== false,
  });

  // Delegated Tasks Section
  const section = el('div', 'braid-section');
  const sectionBar = el('div', 'braid-section-bar');
  const sectionTitle = el('span', 'braid-section-title');
  const sectionGlyph = el('span', 'braid-section-glyph');
  sectionGlyph.appendChild(svgNode(TASKS_GLYPH_SVG));
  const sectionTitleText = el('span');
  sectionTitle.append(sectionGlyph, sectionTitleText);

  const sectionControls = el('div', 'braid-section-controls');
  const segmented = el('div', 'braid-segmented');
  segmented.setAttribute('role', 'tablist');

  const sessionBtn = el('button', 'braid-seg-btn');
  sessionBtn.type = 'button';
  const sessionBtnText = el('span');
  const sessionCountEl = el('span', 'braid-seg-count braid-mono', '0');
  sessionBtn.append(sessionBtnText, sessionCountEl);

  const workspaceBtn = el('button', 'braid-seg-btn');
  workspaceBtn.type = 'button';
  const workspaceBtnText = el('span');
  const workspaceCountEl = el('span', 'braid-seg-count braid-mono', '0');
  workspaceBtn.append(workspaceBtnText, workspaceCountEl);
  segmented.append(sessionBtn, workspaceBtn);

  const refreshBtn = el('button', 'braid-icon-btn braid-mono');
  refreshBtn.type = 'button';
  const refreshGlyph = el('span', 'braid-refresh-glyph');
  refreshGlyph.appendChild(svgNode(REFRESH_GLYPH_SVG));
  refreshBtn.appendChild(refreshGlyph);

  sectionControls.append(segmented, refreshBtn);
  sectionBar.append(sectionTitle, sectionControls);

  const workspaceStrip = el('div', 'braid-workspace-strip braid-mono');
  const filterRow = el('div', 'braid-board-filter');
  filterRow.hidden = true;
  const filterInput = el('input', 'braid-board-filter-input');
  filterInput.type = 'search';
  filterInput.addEventListener('input', (ev) => {
    state.searchQuery = (ev && ev.target && ev.target.value) || '';
    renderAll();
  });
  filterRow.appendChild(filterInput);
  const errorBanner = el('div', 'braid-error-banner');
  errorBanner.hidden = true;
  const listEl = el('div', 'braid-task-list');
  section.append(sectionBar, workspaceStrip, filterRow, errorBanner, listEl);
  scrollEl.append(capCard, section);

  const cardRecords = new Map();
  let quickStripSig = '';
  let agentTogglesSig = '';

  function clearInlineDeleteConfirm() {
    if (state.deleteConfirmTimer) {
      clearTimeout(state.deleteConfirmTimer);
      state.deleteConfirmTimer = null;
    }
    state.deleteConfirmId = null;
  }

  function markCopied(key) {
    state.copiedKeys.add(key);
    renderAll();
    setTimeout(() => {
      if (state.destroyed) return;
      state.copiedKeys.delete(key);
      renderAll();
    }, 1500);
  }

  async function triggerDraftOrCopy(text, copyKey) {
    if (adapter && typeof adapter.prefillInput === 'function') {
      try {
        await adapter.prefillInput(text);
      } catch {
        /* ignore */
      }
    }
    await copyTextSafe(text);
    markCopied(copyKey);
  }

  function applyScopeSelection(nextScope, pinned) {
    state.scope = nextScope === 'session' ? 'session' : 'workspace';
    if (pinned) state.userPinnedScope = true;
    renderAll();
  }

  async function toggleAgentEnabled(agentId) {
    if (!adapter || typeof adapter.patchSettings !== 'function') return;
    const prev = state.enabledAgents[agentId] !== false;
    const nextVal = !prev;
    state.enabledAgents = { ...state.enabledAgents, [agentId]: nextVal };
    renderHeaderAndCaps();
    try {
      const res = await adapter.patchSettings({ agents: { [agentId]: { enabled: nextVal } } });
      if (state.destroyed) return;
      if (!res || res.ok === false) {
        throw new Error((res && res.error) || 'Failed to save agent toggle.');
      }
      if (res.enabled_agents) {
        state.enabledAgents = { ...defaultEnabledAgents(), ...res.enabled_agents };
      }
    } catch (err) {
      if (!state.destroyed) {
        state.enabledAgents = { ...state.enabledAgents, [agentId]: prev };
        state.error = (err && err.message) || 'Failed to update agent setting.';
      }
    }
    if (!state.destroyed) renderHeaderAndCaps();
  }

  function toggleSettingsDrawer() {
    state.settingsOpen = !state.settingsOpen;
    if (!state.settingsOpen) {
      modelPicker.closeMenu();
    } else {
      if (adapter && typeof adapter.listModels === 'function') {
        state.modelsExpanded = true;
        modelPicker.ensureLoaded(false);
      }
      if (adapter && typeof adapter.getSettings === 'function') {
        void adapter
          .getSettings()
          .then((res) => {
            if (!state.destroyed && res && res.enabled_agents) {
              state.enabledAgents = { ...defaultEnabledAgents(), ...res.enabled_agents };
              renderHeaderAndCaps();
            }
          })
          .catch(() => {});
      }
    }
    renderHeaderAndCaps();
  }

  gearBtn.addEventListener('click', toggleSettingsDrawer);

  langBtn.addEventListener('click', () => {
    state.lang = state.lang === 'zh' ? 'en' : 'zh';
    try {
      localStorage.setItem(LANG_STORAGE_KEY, state.lang);
    } catch {
      /* ignore */
    }
    renderAll();
  });

  sessionBtn.addEventListener('click', () => applyScopeSelection('session', true));
  workspaceBtn.addEventListener('click', () => applyScopeSelection('workspace', true));
  refreshBtn.addEventListener('click', () => {
    void handleManualRefresh();
  });

  async function loadDetail(jobId, force, opts) {
    if (state.destroyed || !adapter || !adapter.fetchDetail) return;
    const wantFull = Boolean(opts && opts.full);
    if (state.detailLoading.has(jobId)) {
      if (force || wantFull) state.detailQueued.add(jobId);
      return;
    }
    state.detailLoading.add(jobId);
    if (wantFull) {
      state.fullLoading.add(jobId);
      renderCardById(jobId);
    }
    try {
      const existing = state.details.get(jobId);
      const useFull = wantFull || Boolean(existing && existing.full);
      const detail = await adapter.fetchDetail(jobId, useFull ? { full: true } : undefined);
      if (!state.destroyed && detail && detail.ok !== false) {
        state.details.set(jobId, detail);
      }
    } catch {
      /* ignore */
    } finally {
      state.detailLoading.delete(jobId);
      state.fullLoading.delete(jobId);
    }
    if (state.destroyed) return;
    renderCardById(jobId);
    if (state.detailQueued.has(jobId)) {
      const stillRelevant = state.expanded.has(jobId) && state.jobs.some((j) => j.id === jobId);
      if (!stillRelevant) {
        state.detailQueued.delete(jobId);
      } else if (isVisible()) {
        state.detailQueued.delete(jobId);
        void loadDetail(jobId, false);
      }
    }
  }

  async function handleCancel(jobId) {
    if (state.destroyed || !adapter || !adapter.cancelJob || state.canceling.has(jobId)) return;
    state.canceling.add(jobId);
    renderCardById(jobId);
    try {
      const res = await adapter.cancelJob(jobId);
      if (res && res.ok === false && res.message) state.error = res.message;
    } catch (err) {
      state.error = (err && err.message) || 'Failed to cancel task.';
    } finally {
      state.canceling.delete(jobId);
      await refresh();
    }
  }

  async function executeDelete(jobId, opts) {
    if (state.destroyed || !adapter || typeof adapter.deleteJobs !== 'function') return;
    if (state.deletingIds.has(jobId)) return;
    clearInlineDeleteConfirm();
    state.cascadeDeleteId = null;
    state.deletingIds.add(jobId);
    renderCardById(jobId);
    try {
      const res = await adapter.deleteJobs(Object.assign({ ids: [jobId] }, opts || {}));
      if (state.destroyed) return;
      if (!res || res.ok === false) {
        state.error = (res && (res.error || res.message)) || 'Failed to delete task.';
      } else if (Array.isArray(res.deleted) && res.deleted.length > 0) {
        const gone = new Set(res.deleted);
        state.jobs = state.jobs.filter((j) => !gone.has(j.id));
        for (const id of gone) {
          state.expanded.delete(id);
          state.details.delete(id);
          state.expandedBlocks.delete(`${id}:q`);
          state.expandedBlocks.delete(`${id}:r`);
          state.expandedEnvelopes.delete(id);
          state.expandedTraces.delete(id);
          state.rawReplyMode.delete(id);
        }
        state.error = '';
      } else if (Array.isArray(res.skipped_running) && res.skipped_running.length > 0) {
        state.cascadeDeleteId = jobId;
      }
    } catch (err) {
      if (!state.destroyed) {
        state.error = (err && err.message) || 'Failed to delete task.';
      }
    } finally {
      state.deletingIds.delete(jobId);
      if (!state.destroyed) {
        renderAll();
        void refresh({ force: true });
      }
    }
  }

  function requestDeleteJob(job) {
    if (!adapter || typeof adapter.deleteJobs !== 'function' || state.deletingIds.has(job.id)) {
      return;
    }
    const needsCascade =
      job.status === 'running' || (job.thread_size || 1) > 1 || (job.flow_child_count || 0) > 0;
    if (needsCascade) {
      clearInlineDeleteConfirm();
      state.cascadeDeleteId = state.cascadeDeleteId === job.id ? null : job.id;
      renderAll();
      return;
    }
    state.cascadeDeleteId = null;
    if (state.deleteConfirmId === job.id) {
      void executeDelete(job.id, {});
      return;
    }
    clearInlineDeleteConfirm();
    state.deleteConfirmId = job.id;
    state.deleteConfirmTimer = setTimeout(() => {
      if (state.destroyed) return;
      const prev = state.deleteConfirmId;
      clearInlineDeleteConfirm();
      if (prev) renderCardById(prev);
    }, DELETE_CONFIRM_MS);
    renderAll();
  }

  function updateTraceBox(detailRec, job, detail) {
    const tr = t();
    const isRunning = job.status === 'running';
    const progress = (detail && detail.progress) || {};
    const timeline = detail && detail.timeline;
    // A clean done can unlink progress.json, so fall back to the event timeline / git delta.
    const timelineTools =
      timeline && Array.isArray(timeline.items)
        ? timeline.items.filter((item) => item && item.kind === 'tool')
        : [];
    const acts =
      (progress.activities && progress.activities.length ? progress.activities : null) ||
      (timelineTools.length > 0 ? timelineTools : null) ||
      (progress.recent_activities && progress.recent_activities.length
        ? progress.recent_activities
        : null) ||
      job.recent_activities ||
      [];
    const files =
      (progress.touched_files && progress.touched_files.length ? progress.touched_files : null) ||
      (detail && detail.workspace_delta && detail.workspace_delta.length
        ? detail.workspace_delta
        : null) ||
      job.touched_files ||
      [];
    const toolTotal =
      timeline && Number.isFinite(timeline.total_tool_calls)
        ? timeline.total_tool_calls
        : acts.length;
    const steps = collapseActivities(acts);
    const visible = isRunning || steps.length > 0 || toolTotal > 0;
    detailRec.traceBox.hidden = !visible;
    if (!visible) return;

    // Running jobs auto-show the latest activity so monitoring needs zero clicks; finished jobs
    // stay collapsed unless the user opened them.
    const isOpen =
      state.expandedTraces.has(job.id) || (isRunning && !state.collapsedTraces.has(job.id));
    detailRec.traceBox.dataset.running = String(isRunning);
    detailRec.traceToggle.setAttribute('aria-expanded', String(isOpen));
    detailRec.traceSteps.hidden = !isOpen;
    const summaryText =
      isRunning && steps.length > 0
        ? tr.traceRunning(steps[0].label, steps.length)
        : isRunning
          ? tr.liveWaiting
          : tr.traceSummary(toolTotal, files.length);
    const filesOpen = state.expandedFiles.has(job.id);
    const nextSig = JSON.stringify([
      isRunning,
      isOpen,
      filesOpen,
      summaryText,
      steps,
      toolTotal,
      files.length,
      state.lang,
    ]);
    if (detailRec.traceSig === nextSig) return;
    detailRec.traceSig = nextSig;

    detailRec.traceLabel.textContent = summaryText;
    detailRec.traceCaret.textContent = isOpen ? '▴' : '▾';
    detailRec.traceMeta.textContent =
      files.length > 0 ? `${tr.traceFilesCount(files.length)} ${filesOpen ? '▴' : '▾'}` : '';
    detailRec.traceMeta.setAttribute('aria-expanded', String(filesOpen));
    detailRec.traceMeta.hidden = files.length === 0;
    detailRec.traceSteps.textContent = '';
    if (steps.length === 0) {
      detailRec.traceSteps.appendChild(el('div', 'braid-trace-step', tr.liveWaiting));
    } else {
      const shown = steps.slice(0, 6);
      for (const step of shown) {
        const row = el('div', 'braid-trace-step');
        row.appendChild(el('span', 'braid-trace-step-label braid-mono', step.label));
        if (step.count > 1) {
          row.appendChild(el('span', 'braid-trace-step-count braid-mono', `×${step.count}`));
        }
        detailRec.traceSteps.appendChild(row);
      }
      if (steps.length > shown.length) {
        detailRec.traceSteps.appendChild(
          el('div', 'braid-trace-step is-more', tr.traceMoreSteps(steps.length - shown.length))
        );
      }
    }
  }

  function createQaCardRecord(kind, jobId, blockKey, isReply) {
    const card = el('div', 'braid-qa-card');
    card.dataset.kind = kind;

    const head = el('div', 'braid-qa-head');
    const badge = el('span', 'braid-qa-badge');
    const glyph = el('span', 'braid-qa-glyph');
    glyph.dataset.kind = kind;
    if (!isReply) glyph.appendChild(svgNode(QUERY_GLYPH_SVG));
    const labelEl = el('span', 'braid-qa-badge-text');
    badge.append(glyph, labelEl);

    const actions = el('div', 'braid-qa-actions');
    const auxBtn = el('button', 'braid-link-btn');
    auxBtn.type = 'button';
    auxBtn.dataset.action = isReply ? 'mode' : 'envelope';
    auxBtn.hidden = !isReply;

    const copyKey = `copy:${blockKey}`;
    const copyBtn = el('button', 'braid-link-btn');
    copyBtn.type = 'button';
    copyBtn.dataset.action = 'copy';

    const envBox = isReply ? null : el('div', 'braid-envelope-box braid-mono');
    if (envBox) envBox.hidden = true;

    const viewport = el('div', 'braid-qa-viewport');
    viewport.dataset.kind = kind;

    // Single unified footer control: loads the full text when the server truncated it, and
    // toggles expand/collapse once everything is loaded.
    const expBar = el('button', 'braid-expand-bar');
    expBar.type = 'button';
    expBar.hidden = true;
    expBar.dataset.action = 'expand';
    expBar.addEventListener('click', (ev) => {
      ev.stopPropagation();
      if (qaRec.truncSig === 'truncated') {
        state.expandedBlocks.add(blockKey);
        void loadDetail(jobId, true, { full: true });
        return;
      }
      if (state.expandedBlocks.has(blockKey)) state.expandedBlocks.delete(blockKey);
      else state.expandedBlocks.add(blockKey);
      renderCardById(jobId);
    });

    const qaRec = {
      card,
      glyph,
      labelEl,
      auxBtn,
      copyBtn,
      envBox,
      viewport,
      expBar,
      isReply,
      jobId,
      blockKey,
      copyKey,
      currentText: '',
      glyphTarget: '',
      labelText: '',
      auxSig: '',
      expLabel: '',
      copySig: '',
      textSig: null,
      viewState: '',
      truncSig: '',
    };

    auxBtn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      if (isReply) {
        if (state.rawReplyMode.has(jobId)) state.rawReplyMode.delete(jobId);
        else state.rawReplyMode.add(jobId);
      } else if (state.expandedEnvelopes.has(jobId)) {
        state.expandedEnvelopes.delete(jobId);
      } else {
        state.expandedEnvelopes.add(jobId);
      }
      renderCardById(jobId);
    });

    copyBtn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      void copyTextSafe(qaRec.currentText).then((ok) => {
        if (ok && !state.destroyed) markCopied(copyKey);
      });
    });

    actions.append(auxBtn, copyBtn);
    head.append(badge, actions);
    if (envBox) card.append(head, envBox, viewport, expBar);
    else card.append(head, viewport, expBar);
    return qaRec;
  }

  function updateQaCardRecord(qaRec, text, meta) {
    const tr = t();
    const safeText = String(text || '');
    qaRec.currentText = safeText;

    if (qaRec.isReply) {
      const targetId = (meta && meta.targetId) || 'agy';
      if (qaRec.glyphTarget !== targetId) {
        qaRec.glyph.textContent = '';
        qaRec.glyph.appendChild(svgNode(TARGET_PIXEL_SVGS[targetId] || TARGET_PIXEL_SVGS.agy));
        qaRec.glyphTarget = targetId;
      }
    }

    const nextLabel = (meta && meta.label) || (qaRec.isReply ? tr.replyLabel : tr.queryLabel);
    if (qaRec.labelText !== nextLabel) {
      qaRec.labelEl.textContent = nextLabel;
      qaRec.labelText = nextLabel;
    }

    const isRawMode = qaRec.isReply && state.rawReplyMode.has(qaRec.jobId);
    if (qaRec.isReply) {
      const auxLabel = isRawMode ? tr.modeRendered : tr.modeRaw;
      const nextAuxSig = `mode:${isRawMode}:${auxLabel}`;
      if (qaRec.auxSig !== nextAuxSig) {
        qaRec.auxSig = nextAuxSig;
        qaRec.auxBtn.hidden = false;
        qaRec.auxBtn.dataset.active = String(isRawMode);
        qaRec.auxBtn.textContent = auxLabel;
      }
    } else {
      const hasEnv = Boolean(meta && meta.hasEnvelope && meta.envelope);
      const envOpen = hasEnv && state.expandedEnvelopes.has(qaRec.jobId);
      const auxLabel = envOpen ? tr.envelopeHide : tr.envelopeShow;
      const nextAuxSig = `env:${hasEnv}:${envOpen}:${auxLabel}`;
      if (qaRec.auxSig !== nextAuxSig) {
        qaRec.auxSig = nextAuxSig;
        qaRec.auxBtn.hidden = !hasEnv;
        qaRec.auxBtn.dataset.active = String(envOpen);
        qaRec.auxBtn.textContent = auxLabel;
      }
      if (qaRec.envBox) {
        qaRec.envBox.hidden = !envOpen;
        if (envOpen) qaRec.envBox.textContent = meta.envelope;
      }
    }

    const failure = qaRec.isReply && !isRawMode ? parseJobFailureReply(safeText) : null;
    const long = failure
      ? false
      : qaRec.isReply
        ? isLongBlock(safeText, 8, 360)
        : isLongBlock(safeText, 5, 220);
    const isExp = state.expandedBlocks.has(qaRec.blockKey);

    const showTrunc = Boolean(
      meta && meta.truncated && !meta.isFull && adapter && typeof adapter.fetchDetail === 'function'
    );
    const fullBusy = state.fullLoading.has(qaRec.jobId);
    qaRec.truncSig = showTrunc ? 'truncated' : '';
    qaRec.expBar.hidden = !(showTrunc || long);
    if (showTrunc || long) {
      const expandWord = qaRec.isReply ? tr.expandText : tr.expandPrompt;
      const nextExpLabel = fullBusy
        ? tr.loadingFull
        : showTrunc
          ? `${tr.expandPrompt} ▾`
          : isExp
            ? `${tr.collapseText} ▴`
            : `${expandWord} ▾`;
      if (qaRec.expLabel !== nextExpLabel) {
        qaRec.expBar.textContent = nextExpLabel;
        qaRec.expLabel = nextExpLabel;
      }
      qaRec.expBar.disabled = fullBusy;
    }

    const copied = state.copiedKeys.has(qaRec.copyKey);
    const copyLabel = copied ? tr.copiedInline : tr.copyText;
    const nextCopySig = `${copied}:${copyLabel}`;
    if (qaRec.copySig !== nextCopySig) {
      qaRec.copySig = nextCopySig;
      qaRec.copyBtn.dataset.copied = String(copied);
      qaRec.copyBtn.textContent = '';
      if (copied) {
        qaRec.copyBtn.append(svgNode(CHECK_INLINE_SVG), el('span', '', copyLabel));
      } else {
        qaRec.copyBtn.appendChild(el('span', '', copyLabel));
      }
    }

    const nextState = !long ? 'short' : isExp ? 'expanded' : 'collapsed';
    if (qaRec.viewState !== nextState) {
      qaRec.viewport.dataset.state = nextState;
      qaRec.viewState = nextState;
      if (nextState !== 'expanded') {
        qaRec.viewport.scrollTop = 0;
      }
    }

    const rawOpen = failure && state.expandedDiagnostics.has(qaRec.blockKey);
    const renderKey = qaRec.isReply
      ? `${isRawMode ? 'raw' : failure ? `err:${rawOpen}` : 'md'}:${state.lang}:${safeText}`
      : safeText;
    if (qaRec.textSig !== renderKey) {
      const prevTop = qaRec.viewport.scrollTop || 0;
      if (qaRec.isReply) {
        let contentNode;
        if (isRawMode) {
          contentNode = el('pre', 'braid-md-raw', safeText);
        } else if (failure) {
          contentNode = buildFailureCallout(failure, tr, rawOpen, () => {
            if (state.expandedDiagnostics.has(qaRec.blockKey)) {
              state.expandedDiagnostics.delete(qaRec.blockKey);
            } else {
              state.expandedDiagnostics.add(qaRec.blockKey);
            }
            renderCardById(qaRec.jobId);
          });
        } else {
          contentNode = renderFormattedMarkdown(safeText, {
            copyLabel: tr.copyText,
            copiedLabel: tr.copiedInline,
          });
        }
        if (typeof qaRec.viewport.replaceChildren === 'function') {
          qaRec.viewport.replaceChildren(contentNode);
        } else {
          qaRec.viewport.textContent = '';
          qaRec.viewport.appendChild(contentNode);
        }
      } else {
        qaRec.viewport.textContent = safeText;
      }
      if (nextState === 'expanded' && prevTop > 0) {
        qaRec.viewport.scrollTop = prevTop;
      }
      qaRec.textSig = renderKey;
    }
  }

  function createDetailRecord(jobId) {
    const wrap = el('div', 'braid-task-detail');

    const qaStack = el('div', 'braid-qa-stack');
    const queryCard = createQaCardRecord('query', jobId, `${jobId}:q`, false);

    const traceBox = el('div', 'braid-trace-box');
    traceBox.hidden = true;
    const traceHead = el('div', 'braid-trace-head');
    const traceToggle = el('button', 'braid-trace-toggle');
    traceToggle.type = 'button';
    const traceSummary = el('span', 'braid-trace-summary');
    const traceDot = el('span', 'braid-trace-dot');
    const traceLabel = el('span', '');
    traceSummary.append(traceDot, traceLabel);
    const traceCaret = el('span', 'braid-trace-caret', '▾');
    traceToggle.append(traceSummary, traceCaret);
    const traceMeta = el('button', 'braid-trace-meta braid-mono');
    traceMeta.type = 'button';
    traceMeta.hidden = true;
    traceMeta.addEventListener('click', (ev) => {
      ev.stopPropagation();
      if (state.expandedFiles.has(jobId)) state.expandedFiles.delete(jobId);
      else state.expandedFiles.add(jobId);
      renderCardById(jobId);
    });
    traceHead.append(traceToggle, traceMeta);
    const traceSteps = el('div', 'braid-trace-steps');
    traceSteps.hidden = true;
    traceToggle.addEventListener('click', (ev) => {
      ev.stopPropagation();
      // aria-expanded is the rendered truth: a collapsed finished trace must open on the first click.
      const currentlyOpen =
        traceToggle.getAttribute('aria-expanded') === 'true' ||
        (traceBox.dataset.running === 'true' && !state.collapsedTraces.has(jobId));
      if (currentlyOpen) {
        state.expandedTraces.delete(jobId);
        state.collapsedTraces.add(jobId);
      } else {
        state.collapsedTraces.delete(jobId);
        state.expandedTraces.add(jobId);
      }
      renderCardById(jobId);
    });
    traceBox.append(traceHead, traceSteps);

    const filesList = el('div', 'braid-files-list');
    filesList.hidden = true;

    const replyCard = createQaCardRecord('reply', jobId, `${jobId}:r`, true);
    qaStack.append(queryCard.card, traceBox, filesList, replyCard.card);

    const footer = el('div', 'braid-continue-bar');
    const meta = el('div', 'braid-footer-meta');
    const footerActions = el('div', 'braid-footer-actions');

    const cancelBtn = el('button', 'braid-cancel-btn');
    cancelBtn.type = 'button';
    cancelBtn.hidden = true;
    cancelBtn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      void handleCancel(jobId);
    });

    const delBtn = el('button', 'braid-footer-del-btn');
    delBtn.type = 'button';
    delBtn.hidden = !(adapter && typeof adapter.deleteJobs === 'function');

    const inspectBtn = el('button', 'braid-footer-inspect-btn');
    inspectBtn.type = 'button';

    const contBtn = el('button', 'braid-continue-btn');
    contBtn.type = 'button';

    const detailRec = {
      wrap,
      queryCard,
      traceBox,
      traceToggle,
      traceLabel,
      traceMeta,
      traceCaret,
      traceSteps,
      replyCard,
      filesList,
      meta,
      cancelBtn,
      delBtn,
      inspectBtn,
      contBtn,
      traceSig: '',
      filesSig: '',
      metaSig: '',
      cancelSig: '',
      delSig: '',
      contSig: '',
      contDraft: '',
      contKey: '',
      jobRef: null,
    };

    delBtn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      if (detailRec.jobRef) requestDeleteJob(detailRec.jobRef);
    });

    inspectBtn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      if (!detailRec.jobRef) return;
      openInspector({
        job: detailRec.jobRef,
        detail: state.details.get(detailRec.jobRef.id) || null,
        adapter,
        getLang: () => state.lang,
        getEnabledAgents: () => state.enabledAgents,
        getParentTitle: (j) => findParentSessionTitleForJob(state.sessionTree, j, t()),
        onDeleted: () => void refresh({ force: true }),
        onChanged: () => void refresh({ force: true }),
      });
    });

    contBtn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      void triggerDraftOrCopy(detailRec.contDraft, detailRec.contKey);
    });

    footerActions.append(cancelBtn, delBtn, inspectBtn, contBtn);
    footer.append(meta, footerActions);
    wrap.append(qaStack, footer);
    return detailRec;
  }

  function updateDetailRecord(detailRec, job) {
    const tr = t();
    detailRec.jobRef = job;
    const detail = state.details.get(job.id);
    const isRunning = job.status === 'running';

    updateTraceBox(detailRec, job, detail);

    const qText = (detail && detail.prompt) || job.prompt_preview || job.id;
    const liveText =
      (detail && detail.timeline && detail.timeline.streaming_text) ||
      (detail && detail.progress && detail.progress.latest_text) ||
      job.latest_text ||
      '';
    const rText = isRunning
      ? liveText || tr.noReplyYet
      : (detail && detail.result_text) ||
        liveText ||
        (detail && detail.log_tail) ||
        (state.detailLoading.has(job.id) ? tr.loadingDetail : tr.noReplyYet);

    const targetId = job.target || 'agy';
    const modelTag =
      targetId === 'flow'
        ? String(job.model || '').trim() || 'flow'
        : shortModelLabel(job.model, job.effort);

    updateQaCardRecord(detailRec.queryCard, qText, {
      label: formatDelegatorLabel(job, tr),
      hasEnvelope: Boolean(detail && detail.has_envelope),
      envelope: (detail && detail.envelope) || '',
      truncated: Boolean(detail && detail.prompt_truncated),
      isFull: Boolean(detail && detail.full),
    });

    updateQaCardRecord(detailRec.replyCard, rText, {
      targetId,
      label: `${targetId} · ${modelTag}`,
      truncated: Boolean(detail && detail.result_truncated),
      isFull: Boolean(detail && detail.full),
    });

    const files =
      (detail && detail.progress && detail.progress.touched_files) || job.touched_files || [];
    const visibleFiles = files.slice(0, 12);
    const filesOpen = state.expandedFiles.has(job.id);
    detailRec.filesList.hidden = visibleFiles.length === 0 || !filesOpen;
    if (visibleFiles.length > 0 && filesOpen) {
      const nextFilesSig = JSON.stringify([visibleFiles, state.workspace]);
      if (detailRec.filesSig !== nextFilesSig) {
        detailRec.filesSig = nextFilesSig;
        detailRec.filesList.textContent = '';
        for (const f of visibleFiles) {
          const pill = el(
            'span',
            'braid-file-pill braid-mono',
            formatShortFilePath(f, state.workspace)
          );
          pill.title = String(f);
          detailRec.filesList.appendChild(pill);
        }
      }
    }

    const nextMetaSig = JSON.stringify([
      job.id,
      job.flow_id || '',
      job.flow_stage || '',
      job.target || '',
      job.conversation_id || '',
    ]);
    if (detailRec.metaSig !== nextMetaSig) {
      detailRec.metaSig = nextMetaSig;
      detailRec.meta.textContent = '';
      detailRec.meta.appendChild(el('span', 'braid-meta-chip braid-mono', job.id));
      if (job.flow_id && job.target !== 'flow') {
        const flowChip = el('span', 'braid-meta-chip braid-mono', job.flow_id);
        flowChip.title = `Flow: ${job.flow_id}${job.flow_stage ? ` · ${job.flow_stage}` : ''}`;
        detailRec.meta.appendChild(flowChip);
      }
      if (job.conversation_id) {
        const convChip = el('span', 'braid-meta-chip braid-mono', job.conversation_id);
        convChip.title = `Session: ${job.conversation_id}`;
        detailRec.meta.appendChild(convChip);
      }
    }

    detailRec.cancelBtn.hidden = !isRunning;
    if (isRunning) {
      const isCanceling = state.canceling.has(job.id);
      const cancelLabel = isCanceling ? tr.cancelingBtn : tr.cancelBtn;
      const nextCancelSig = `${isCanceling}:${cancelLabel}`;
      if (detailRec.cancelSig !== nextCancelSig) {
        detailRec.cancelSig = nextCancelSig;
        detailRec.cancelBtn.disabled = isCanceling;
        detailRec.cancelBtn.textContent = cancelLabel;
      }
    }

    if (adapter && typeof adapter.deleteJobs === 'function') {
      const isDeleting = state.deletingIds.has(job.id);
      const isConfirm = state.deleteConfirmId === job.id;
      const delLabel = isDeleting
        ? tr.deletingBtn
        : isConfirm
          ? tr.deleteConfirmInline
          : tr.deleteBtn;
      const nextDelSig = `${isDeleting}:${isConfirm}:${delLabel}`;
      if (detailRec.delSig !== nextDelSig) {
        detailRec.delSig = nextDelSig;
        detailRec.delBtn.disabled = isDeleting;
        detailRec.delBtn.textContent = delLabel;
      }
    }

    const canInsert = Boolean(adapter && typeof adapter.prefillInput === 'function');
    const isFlowJob = job.target === 'flow';
    const contKey = `${isFlowJob ? 'trace' : 'cont'}:${job.id}`;
    const contCopied = state.copiedKeys.has(contKey);
    const contDraft = isFlowJob
      ? canInsert
        ? `/braid-flow Inspect trace for ${job.id} `
        : `braid flow trace ${job.id} --markdown`
      : canInsert
        ? `/braid-${job.target || 'agy'} Continue task ${job.id}: `
        : `braid continue --id ${job.id} --prompt "..."`;
    detailRec.inspectBtn.textContent = `⤢ ${tr.inspectBtn}`;
    detailRec.inspectBtn.title = tr.inspectTip;
    const contLabel = isFlowJob
      ? canInsert
        ? tr.traceInsert
        : tr.traceCopy
      : canInsert
        ? tr.continueInsert
        : tr.continueCopy;
    const doneLabel = canInsert ? tr.insertedInline : tr.copiedInline;
    detailRec.contKey = contKey;
    detailRec.contDraft = contDraft;
    const nextContSig = JSON.stringify([contCopied, contLabel, doneLabel, contDraft]);
    if (detailRec.contSig !== nextContSig) {
      detailRec.contSig = nextContSig;
      detailRec.contBtn.dataset.copied = String(contCopied);
      detailRec.contBtn.title = contDraft;
      detailRec.contBtn.textContent = '';
      if (contCopied) {
        detailRec.contBtn.append(svgNode(CHECK_INLINE_SVG), el('span', '', doneLabel));
      } else {
        detailRec.contBtn.appendChild(el('span', '', `${contLabel} ↗`));
      }
    }
  }

  function renderCascadeConfirmBar(rec, job) {
    const show = state.cascadeDeleteId === job.id;
    rec.confirmBar.hidden = !show;
    if (!show) return;
    const tr = t();
    const isRunning = job.status === 'running';
    const threadSize = job.thread_size || 1;
    const flowChildren = job.flow_child_count || 0;
    const busy = state.deletingIds.has(job.id);
    const sig = JSON.stringify([isRunning, threadSize, flowChildren, busy, state.lang]);
    if (rec.confirmSig === sig) return;
    rec.confirmSig = sig;
    rec.confirmBar.textContent = '';

    let msgText = tr.deleteRunningMsg;
    if (!isRunning && flowChildren > 0) msgText = tr.deleteFlowMsg(flowChildren);
    else if (!isRunning && threadSize > 1) msgText = tr.deleteThreadMsg(threadSize);

    rec.confirmBar.appendChild(el('div', 'braid-del-confirm-msg', msgText));
    rec.confirmBar.appendChild(el('div', 'braid-del-confirm-note', tr.deleteScopeNote));
    const btns = el('div', 'braid-del-confirm-actions');

    if (isRunning) {
      const stopDel = el(
        'button',
        'braid-del-btn-danger',
        busy ? tr.deletingBtn : tr.deleteStopAndDel
      );
      stopDel.type = 'button';
      stopDel.disabled = busy;
      stopDel.addEventListener('click', (ev) => {
        ev.stopPropagation();
        void executeDelete(job.id, { cancelRunning: true });
      });
      btns.appendChild(stopDel);
    } else {
      const onlyBtn = el('button', 'braid-del-btn-secondary', tr.deleteOnlyThis);
      onlyBtn.type = 'button';
      onlyBtn.disabled = busy;
      onlyBtn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        void executeDelete(job.id, {});
      });
      btns.appendChild(onlyBtn);

      if (flowChildren > 0) {
        const allFlowBtn = el('button', 'braid-del-btn-danger', tr.deleteFlowAll(flowChildren));
        allFlowBtn.type = 'button';
        allFlowBtn.disabled = busy;
        allFlowBtn.addEventListener('click', (ev) => {
          ev.stopPropagation();
          void executeDelete(job.id, { includeFlowChildren: true });
        });
        btns.appendChild(allFlowBtn);
      } else if (threadSize > 1) {
        const allThreadBtn = el('button', 'braid-del-btn-danger', tr.deleteWholeThread(threadSize));
        allThreadBtn.type = 'button';
        allThreadBtn.disabled = busy;
        allThreadBtn.addEventListener('click', (ev) => {
          ev.stopPropagation();
          void executeDelete(job.id, { includeThread: true });
        });
        btns.appendChild(allThreadBtn);
      }
    }

    const cancelAction = el('button', 'braid-del-btn-secondary', tr.cancelAction);
    cancelAction.type = 'button';
    cancelAction.addEventListener('click', (ev) => {
      ev.stopPropagation();
      state.cascadeDeleteId = null;
      renderCardById(job.id);
    });
    btns.appendChild(cancelAction);
    rec.confirmBar.appendChild(btns);
  }

  function createCardRecord(jobId) {
    const card = el('article', 'braid-task-card');
    const headRow = el('div', 'braid-task-head-row');
    const summary = el('button', 'braid-task-summary');
    summary.type = 'button';

    let chevEl = createDisclosureEl(false, 'sm');
    const iconBox = el('div', 'braid-task-icon');
    const main = el('div', 'braid-task-main');
    const top = el('div', 'braid-task-top');
    const roleEl = el('span', 'braid-task-role braid-mono');
    const statusPill = el('span', 'braid-task-status');
    top.append(roleEl, statusPill);

    const pillsWrap = el('div', 'braid-task-pills-row');
    const preview = el('div', 'braid-task-query-preview');
    main.append(top, preview, pillsWrap);

    const right = el('div', 'braid-task-right');
    const timeEl = el('span', 'braid-time-tag');
    let statusIcon = createPixelStatusIcon('done');
    right.append(timeEl, statusIcon);

    summary.append(chevEl, iconBox, main, right);

    const rowInspectBtn = el('button', 'braid-row-inspect-btn');
    rowInspectBtn.type = 'button';
    rowInspectBtn.appendChild(svgNode(EXPAND_GLYPH_SVG));

    const rowDelBtn = el('button', 'braid-row-del-btn');
    rowDelBtn.type = 'button';
    rowDelBtn.hidden = !(adapter && typeof adapter.deleteJobs === 'function');

    const confirmBar = el('div', 'braid-del-confirm-bar');
    confirmBar.hidden = true;

    headRow.append(summary, rowInspectBtn, rowDelBtn);
    card.append(headRow, confirmBar);

    const rec = {
      card,
      summary,
      rowInspectBtn,
      rowDelBtn,
      confirmBar,
      getChev: () => chevEl,
      setChev: (next) => {
        chevEl.replaceWith(next);
        chevEl = next;
      },
      iconBox,
      roleEl,
      statusPill,
      pillsWrap,
      preview,
      timeEl,
      getStatusIcon: () => statusIcon,
      setStatusIcon: (next) => {
        statusIcon.replaceWith(next);
        statusIcon = next;
      },
      iconTarget: '',
      statusSig: '',
      statusPillSig: '',
      pillsSig: '',
      rowDelSig: '',
      confirmSig: '',
      jobRef: null,
      detail: null,
    };

    summary.addEventListener('click', () => {
      if (state.expanded.has(jobId)) {
        state.expanded.delete(jobId);
        state.detailQueued.delete(jobId);
      } else {
        state.expanded.add(jobId);
        void loadDetail(jobId, false);
      }
      renderCardById(jobId);
    });

    rowInspectBtn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      if (!rec.jobRef) return;
      openInspector({
        job: rec.jobRef,
        detail: state.details.get(rec.jobRef.id) || null,
        adapter,
        getLang: () => state.lang,
        getEnabledAgents: () => state.enabledAgents,
        getParentTitle: (j) => findParentSessionTitleForJob(state.sessionTree, j, t()),
        onDeleted: () => void refresh({ force: true }),
        onChanged: () => void refresh({ force: true }),
      });
    });

    rowDelBtn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      if (rec.jobRef) requestDeleteJob(rec.jobRef);
    });

    return rec;
  }

  function updateCardRecord(rec, job) {
    const tr = t();
    rec.jobRef = job;
    const isRunning = job.status === 'running';
    const isExpanded = state.expanded.has(job.id);
    rec.card.dataset.running = String(isRunning);
    rec.summary.setAttribute('aria-expanded', isExpanded ? 'true' : 'false');

    if (rec.getChev().dataset.open !== String(isExpanded)) {
      rec.getChev().dataset.open = String(isExpanded);
    }

    const targetId = job.target || 'agy';
    if (rec.iconTarget !== targetId) {
      rec.iconBox.textContent = '';
      rec.iconBox.appendChild(svgNode(TARGET_PIXEL_SVGS[targetId] || TARGET_PIXEL_SVGS.agy));
      rec.iconTarget = targetId;
    }

    const modelTag =
      targetId === 'flow'
        ? String(job.model || '').trim() || 'flow'
        : shortModelLabel(job.model, job.effort);
    const nextRole = `${targetId} · ${modelTag}`;
    if (rec.roleEl.textContent !== nextRole) rec.roleEl.textContent = nextRole;

    const statusKey = String(job.status || 'done').toLowerCase();
    const nextStatusSig = `${statusKey}:${state.lang}`;
    if (rec.statusPillSig !== nextStatusSig) {
      rec.statusPillSig = nextStatusSig;
      const pillTone =
        statusKey === 'running' || statusKey === 'queued'
          ? 'is-running'
          : statusKey === 'attention'
            ? 'is-attention'
            : statusKey === 'error' || statusKey === 'crashed'
              ? 'is-error'
              : statusKey === 'canceled' || statusKey === 'cancelled'
                ? 'is-canceled'
                : 'is-done';
      const pillText =
        pillTone === 'is-running'
          ? tr.statusRunning
          : pillTone === 'is-attention'
            ? tr.insStepAttention || tr.statusFailed
            : pillTone === 'is-error'
              ? tr.statusFailed
              : pillTone === 'is-canceled'
                ? tr.statusCanceled
                : tr.statusDone;
      rec.statusPill.className = `braid-task-status ${pillTone}`;
      rec.statusPill.textContent = pillText;
    }

    const nextPillsSig = JSON.stringify([
      Boolean(job.caller_match),
      job.worktree_name || '',
      job.workspace_root || '',
      job.target || '',
      job.flow_stage || '',
      job.flow_id || '',
      job.flow_role || '',
      job.thread_size || 1,
      job.flow_child_count || 0,
      Boolean(job.readonly),
      state.lang,
    ]);
    if (rec.pillsSig !== nextPillsSig) {
      rec.pillsSig = nextPillsSig;
      rec.pillsWrap.textContent = '';
      if (job.caller_match) {
        rec.pillsWrap.appendChild(el('span', 'braid-pill is-session', tr.thisSession));
      }
      if ((job.thread_size || 1) > 1) {
        rec.pillsWrap.appendChild(
          el('span', 'braid-pill is-thread', tr.threadBadge(job.thread_size))
        );
      }
      if ((job.flow_child_count || 0) > 0) {
        rec.pillsWrap.appendChild(
          el('span', 'braid-pill is-flow', tr.flowBadge(job.flow_child_count))
        );
      }
      if (job.worktree_name) {
        const wtPill = el('span', 'braid-pill is-worktree braid-mono', `wt:${job.worktree_name}`);
        wtPill.title = job.workspace_root || job.worktree_name;
        rec.pillsWrap.appendChild(wtPill);
      }
      if (job.target !== 'flow' && job.flow_stage) {
        const stagePill = el('span', 'braid-pill is-flow braid-mono', job.flow_stage);
        stagePill.title = `${job.flow_id || 'flow'}${job.flow_role ? ` · ${job.flow_role}` : ''}`;
        rec.pillsWrap.appendChild(stagePill);
      }
      if (job.readonly) {
        rec.pillsWrap.appendChild(el('span', 'braid-pill', tr.readOnly));
      }
      rec.pillsWrap.hidden = rec.pillsWrap.children.length === 0;
    }

    const nextPreview = job.prompt_preview || job.id;
    if (rec.preview.textContent !== nextPreview) rec.preview.textContent = nextPreview;

    if (isRunning && job.started_at) {
      if (rec.timeEl.className !== 'braid-running-timer braid-mono') {
        rec.timeEl.className = 'braid-running-timer braid-mono';
      }
      rec.timeEl.dataset.runningStart = job.started_at;
      const nextClock = formatClockDuration(Date.now() - Date.parse(job.started_at));
      if (rec.timeEl.textContent !== nextClock) rec.timeEl.textContent = nextClock;
    } else {
      if (rec.timeEl.className !== 'braid-time-tag') {
        rec.timeEl.className = 'braid-time-tag';
      }
      delete rec.timeEl.dataset.runningStart;
      const tag = formatTimeTag(job.finished_at || job.started_at, tr);
      const dur = formatClockDuration(job.elapsed_ms);
      const nextTime = tag || dur;
      if (rec.timeEl.textContent !== nextTime) rec.timeEl.textContent = nextTime;
      rec.timeEl.title = tag ? `${tag} · ${dur}` : dur;
    }

    if (rec.statusSig !== job.status) {
      rec.setStatusIcon(createPixelStatusIcon(job.status));
      rec.statusSig = job.status;
    }

    rec.rowInspectBtn.title = tr.inspectTip;
    if (adapter && typeof adapter.deleteJobs === 'function') {
      const isConfirm = state.deleteConfirmId === job.id;
      const isDeleting = state.deletingIds.has(job.id);
      const nextDelSig = `${isConfirm}:${isDeleting}:${state.lang}`;
      if (rec.rowDelSig !== nextDelSig) {
        rec.rowDelSig = nextDelSig;
        rec.rowDelBtn.disabled = isDeleting;
        rec.rowDelBtn.dataset.confirm = String(isConfirm);
        rec.rowDelBtn.title = tr.deleteTip;
        rec.rowDelBtn.textContent = '';
        if (isDeleting) rec.rowDelBtn.textContent = '…';
        else if (isConfirm) rec.rowDelBtn.textContent = tr.deleteConfirmInline;
        else rec.rowDelBtn.appendChild(svgNode(TRASH_GLYPH_SVG));
      }
    }

    renderCascadeConfirmBar(rec, job);

    if (!isExpanded) {
      if (rec.detail) {
        rec.detail.wrap.remove();
        rec.detail = null;
      }
      return;
    }

    if (!rec.detail) {
      rec.detail = createDetailRecord(job.id);
      rec.card.appendChild(rec.detail.wrap);
    }
    updateDetailRecord(rec.detail, job);
  }

  function renderCardById(jobId) {
    const rec = cardRecords.get(jobId);
    const job = state.jobs.find((j) => j.id === jobId);
    if (rec && job) updateCardRecord(rec, job);
  }

  function renderQuickStrip(tr, canInsert) {
    const enabledList = AGENT_IDS.filter((id) => state.enabledAgents[id] !== false);
    const sig = JSON.stringify([
      state.lang,
      canInsert,
      enabledList,
      [...state.copiedKeys].filter((k) => k.startsWith('cap:')),
    ]);
    if (quickStripSig === sig) return;
    quickStripSig = sig;
    quickStrip.textContent = '';
    if (enabledList.length === 0) {
      const empty = el('div', 'braid-quick-empty');
      empty.appendChild(el('span', '', tr.quickEmpty));
      if (hasQuickSettings) {
        const openBtn = el('button', 'braid-link-btn', tr.quickEmptyOpen);
        openBtn.type = 'button';
        openBtn.addEventListener('click', () => {
          if (!state.settingsOpen) toggleSettingsDrawer();
        });
        empty.appendChild(openBtn);
      }
      quickStrip.appendChild(empty);
      return;
    }
    quickStrip.appendChild(el('span', 'braid-quick-tag', tr.quickDispatchTag));
    for (const id of enabledList) {
      const cmd = `/braid-${id}`;
      const copyKey = `cap:${id}`;
      const copied = state.copiedKeys.has(copyKey);
      const btn = el('button', 'braid-cap-pill braid-mono');
      btn.type = 'button';
      btn.dataset.target = id;
      btn.dataset.copied = String(copied);
      btn.title = `${cmd} · ${canInsert ? tr.capHintInsert : tr.capHintCopy}`;
      const icon = el('span', 'braid-cap-pill-icon');
      icon.appendChild(svgNode(TARGET_PIXEL_SVGS[id]));
      const label = copied ? (canInsert ? tr.insertedInline : tr.copiedInline) : `+ ${id}`;
      btn.append(icon, el('span', '', label));
      btn.addEventListener('click', () => void triggerDraftOrCopy(`${cmd} `, copyKey));
      quickStrip.appendChild(btn);
    }
  }

  function renderAgentToggles(tr) {
    const canPatch = Boolean(adapter && typeof adapter.patchSettings === 'function');
    agentsGroup.hidden = !canPatch;
    if (!canPatch || !state.settingsOpen) return;
    agentsTitle.textContent = tr.settingsAgentsTitle;
    agentsSub.textContent = tr.settingsAgentsSub;
    const sig = JSON.stringify([state.lang, state.enabledAgents]);
    if (agentTogglesSig === sig) return;
    agentTogglesSig = sig;
    agentsGrid.textContent = '';
    for (const id of AGENT_IDS) {
      const enabled = state.enabledAgents[id] !== false;
      const item = el('button', 'braid-agent-toggle');
      item.type = 'button';
      item.dataset.target = id;
      item.dataset.enabled = String(enabled);
      item.setAttribute('aria-pressed', String(enabled));
      const left = el('span', 'braid-agent-toggle-left braid-mono');
      const icon = el('span', 'braid-cap-pill-icon');
      icon.appendChild(svgNode(TARGET_PIXEL_SVGS[id]));
      left.append(icon, el('span', '', id));
      const sw = el('span', 'braid-switch');
      sw.setAttribute('aria-hidden', 'true');
      item.append(left, sw);
      item.addEventListener('click', () => void toggleAgentEnabled(id));
      agentsGrid.appendChild(item);
    }
  }

  function renderHeaderAndCaps() {
    const tr = t();
    const canInsert = Boolean(adapter && typeof adapter.prefillInput === 'function');
    capSub.textContent = tr.capSub;
    zhOpt.dataset.active = String(state.lang === 'zh');
    enOpt.dataset.active = String(state.lang === 'en');
    gearBtn.dataset.active = String(state.settingsOpen);
    gearBtn.setAttribute('aria-expanded', String(state.settingsOpen));
    gearBtn.title = tr.settingsTip;
    drawerCollapse.dataset.open = String(state.settingsOpen);
    drawerCollapse.setAttribute('aria-hidden', String(!state.settingsOpen));

    fullSettingsBtn.textContent = tr.openFullSettingsBtn;
    renderQuickStrip(tr, canInsert);
    renderAgentToggles(tr);
    if (state.settingsOpen) modelPicker.render();

    sectionTitleText.textContent = tr.tasksTitle;
    const sessionMatches = state.jobs.filter((j) => j.caller_match).length;
    sessionBtnText.textContent = tr.scopeSession;
    workspaceBtnText.textContent = tr.scopeWorkspace;
    sessionCountEl.textContent = String(sessionMatches);
    workspaceCountEl.textContent = String(state.jobs.length);
    sessionBtn.dataset.active = String(state.scope === 'session');
    workspaceBtn.dataset.active = String(state.scope === 'workspace');
    sessionBtn.setAttribute('aria-selected', String(state.scope === 'session'));
    workspaceBtn.setAttribute('aria-selected', String(state.scope === 'workspace'));

    refreshBtn.dataset.refreshing = String(state.manualRefreshing);
    refreshBtn.title = tr.refreshTip;

    workspaceStrip.textContent = formatWorkspaceLabel(state.workspace);
    workspaceStrip.title = state.workspace || '';
    errorBanner.hidden = !state.error;
    errorBanner.textContent = state.error || '';
  }

  function renderEmptyState(visibleJobs) {
    if (visibleJobs.length > 0) return false;
    const tr = t();
    cardRecords.clear();
    listEl.textContent = '';
    const box = el('div', 'braid-empty-state');
    if (state.notice) {
      box.append(
        el('div', 'braid-empty-title', tr.waitingSessionTitle),
        el('div', 'braid-empty-sub', state.notice)
      );
    } else if (state.scope === 'session' && state.jobs.length > 0) {
      box.append(
        el('div', 'braid-empty-title', tr.emptySessionTitle),
        el('div', 'braid-empty-sub', tr.emptySessionSub)
      );
      const btn = el('button', 'braid-action-btn', tr.showWorkspaceBtn(state.jobs.length));
      btn.type = 'button';
      btn.addEventListener('click', () => applyScopeSelection('workspace', true));
      box.appendChild(btn);
    } else {
      box.append(
        el('div', 'braid-empty-title', tr.emptyWorkspaceTitle),
        el('div', 'braid-empty-sub', tr.emptyWorkspaceSub)
      );
    }
    listEl.appendChild(box);
    return true;
  }

  function renderAll() {
    renderHeaderAndCaps();
    const tr = t();
    filterInput.placeholder = tr.boardSearchPlaceholder;
    filterRow.hidden = state.jobs.length < 4 && !state.searchQuery;
    const scopedJobs =
      state.scope === 'session' ? state.jobs.filter((j) => j.caller_match) : state.jobs;
    const q = state.searchQuery.trim().toLowerCase();
    const searched = q
      ? scopedJobs.filter((j) =>
          `${j.id} ${j.target} ${j.model || ''} ${j.prompt_preview || ''}`.toLowerCase().includes(q)
        )
      : scopedJobs;
    const visibleJobs = collapseThreadedJobs(
      searched,
      state.uiPrefs.groupThreads !== false,
      state.expandedThreadRoots
    );
    if (renderEmptyState(visibleJobs)) return;

    const emptyNode = listEl.querySelector('.braid-empty-state');
    if (emptyNode) emptyNode.remove();

    const visibleIds = new Set(visibleJobs.map((j) => j.id));
    for (const [id, rec] of cardRecords.entries()) {
      if (!visibleIds.has(id)) {
        rec.card.remove();
        cardRecords.delete(id);
      }
    }

    let cursor = listEl.firstElementChild;
    for (const job of visibleJobs) {
      let rec = cardRecords.get(job.id);
      if (!rec) {
        rec = createCardRecord(job.id);
        cardRecords.set(job.id, rec);
      }
      updateCardRecord(rec, job);
      if (rec.card !== cursor) {
        const qTop = rec.detail ? rec.detail.queryCard.viewport.scrollTop || 0 : 0;
        const rTop = rec.detail ? rec.detail.replyCard.viewport.scrollTop || 0 : 0;
        listEl.insertBefore(rec.card, cursor);
        if (rec.detail) {
          if (qTop > 0) rec.detail.queryCard.viewport.scrollTop = qTop;
          if (rTop > 0) rec.detail.replyCard.viewport.scrollTop = rTop;
        }
      } else {
        cursor = cursor.nextElementSibling;
      }
    }
  }

  function isVisible() {
    if (state.destroyed) return false;
    return visibilityMonitor.isVisible();
  }

  function stopTimers() {
    if (state.pollTimer) {
      clearTimeout(state.pollTimer);
      state.pollTimer = null;
    }
    if (state.sseRefreshTimer) {
      clearTimeout(state.sseRefreshTimer);
      state.sseRefreshTimer = null;
    }
    if (state.tickTimer) {
      clearInterval(state.tickTimer);
      state.tickTimer = null;
    }
  }

  function scheduleNextPoll() {
    if (state.pollTimer) {
      clearTimeout(state.pollTimer);
      state.pollTimer = null;
    }
    if (!isVisible()) {
      stopTimers();
      return;
    }
    const hasRunning = state.jobs.some((j) => j.status === 'running');
    const delay = state.sseConnected
      ? hasRunning
        ? SSE_RUNNING_POLL_MS
        : SSE_IDLE_POLL_MS
      : hasRunning
        ? RUNNING_POLL_MS
        : IDLE_POLL_MS;
    state.pollTimer = setTimeout(() => {
      state.pollTimer = null;
      void refresh();
    }, delay);

    if (hasRunning && !state.tickTimer) {
      state.tickTimer = setInterval(() => {
        const nodes = listEl.querySelectorAll('[data-running-start]');
        for (const node of nodes) {
          const started = Date.parse(node.dataset.runningStart || '');
          if (Number.isFinite(started)) {
            node.textContent = formatClockDuration(Date.now() - started);
          }
        }
      }, TICK_MS);
    } else if (!hasRunning && state.tickTimer) {
      clearInterval(state.tickTimer);
      state.tickTimer = null;
    }
  }

  async function refresh(refreshOpts) {
    if (state.destroyed || !adapter || !adapter.fetchBoard) return;
    if (!(refreshOpts && refreshOpts.force) && !isVisible()) {
      stopTimers();
      return;
    }
    if (state.inFlight) {
      state.queuedRefresh = true;
      return;
    }
    if (state.pollTimer) {
      clearTimeout(state.pollTimer);
      state.pollTimer = null;
    }
    state.inFlight = true;
    try {
      const board = await adapter.fetchBoard({ scope: state.scope });
      if (state.destroyed) return;
      const prevStatuses = new Map(state.jobs.map((j) => [j.id, j.status]));
      state.jobs = Array.isArray(board && board.jobs) ? board.jobs : [];
      state.sessionTree = resolveSessionTree(board, state.jobs);
      if (board && typeof board.workspace === 'string') state.workspace = board.workspace;
      state.callerSessionId = (board && board.caller_session_id) || state.callerSessionId || null;
      if (board && board.enabled_agents && typeof board.enabled_agents === 'object') {
        state.enabledAgents = { ...defaultEnabledAgents(), ...board.enabled_agents };
      }
      const trNow = t();
      for (const job of state.jobs) {
        if (prevStatuses.get(job.id) === 'running' && job.status !== 'running') {
          if (typeof notifyBraidJobFinished === 'function') {
            notifyBraidJobFinished(job, state.uiPrefs, trNow);
          }
        }
      }
      state.notice = (board && board.notice) || '';
      state.error = '';

      if (state.lastAutoSessionId !== null && state.callerSessionId !== state.lastAutoSessionId) {
        state.userPinnedScope = false;
      }
      if (state.callerSessionId) state.lastAutoSessionId = state.callerSessionId;
      if (!state.userPinnedScope) {
        const hasMatch = Boolean(state.callerSessionId) && state.jobs.some((j) => j.caller_match);
        state.scope = hasMatch ? 'session' : 'workspace';
      }

      renderAll();

      for (const id of state.expanded) {
        const job = state.jobs.find((j) => j.id === id);
        if (!job) {
          state.detailQueued.delete(id);
          continue;
        }
        const prev = prevStatuses.get(id);
        if (
          !state.details.has(id) ||
          job.status === 'running' ||
          prev !== job.status ||
          state.detailQueued.has(id)
        ) {
          state.detailQueued.delete(id);
          void loadDetail(id, true);
        }
      }
    } catch (err) {
      if (!state.destroyed) {
        state.error = (err && err.message) || 'Unable to load workspace tasks.';
        renderHeaderAndCaps();
      }
    } finally {
      state.inFlight = false;
      if (!state.destroyed) {
        if (state.queuedRefresh && isVisible()) {
          state.queuedRefresh = false;
          void refresh();
        } else {
          state.queuedRefresh = false;
          renderHeaderAndCaps();
          scheduleNextPoll();
        }
      }
    }
  }

  async function handleManualRefresh() {
    if (state.destroyed || state.manualRefreshing) return;
    state.manualRefreshing = true;
    renderHeaderAndCaps();
    const minSpin = new Promise((resolve) => setTimeout(resolve, 560));
    try {
      await Promise.all([refresh({ force: true }), minSpin]);
    } finally {
      if (!state.destroyed) {
        state.manualRefreshing = false;
        renderHeaderAndCaps();
      }
    }
  }

  let sseReleaseTimer = null;

  function onVisibilityChange(visible) {
    if (state.destroyed) return;
    if (visible === false) {
      stopTimers();
      // Only boards with a live SSE stream owe the server a disconnect.
      if (unsubscribeEvents && !sseReleaseTimer) {
        sseReleaseTimer = setTimeout(() => {
          sseReleaseTimer = null;
          if (unsubscribeEvents) {
            unsubscribeEvents();
            unsubscribeEvents = null;
          }
        }, SSE_RELEASE_GRACE_MS);
      }
      return;
    }
    if (sseReleaseTimer) {
      clearTimeout(sseReleaseTimer);
      sseReleaseTimer = null;
    }
    if (!unsubscribeEvents) unsubscribeEvents = attachEvents();
    if (!state.pollTimer && !state.inFlight) void refresh();
  }

  const visibilityMonitor = createVisibilityMonitor(container, onVisibilityChange);

  const unsubscribe =
    adapter && adapter.subscribe
      ? adapter.subscribe((update) => {
          if (state.destroyed) return;
          if (update && update.workspaceLabel !== undefined) {
            state.workspace = update.workspaceLabel || '';
          }
          if (
            update &&
            update.sessionId !== undefined &&
            update.sessionId !== state.callerSessionId
          ) {
            state.callerSessionId = update.sessionId || null;
            state.userPinnedScope = false;
          }
          if (isVisible()) void refresh();
        })
      : null;

  function attachEvents() {
    if (!adapter || typeof adapter.subscribeEvents !== 'function') return null;
    return adapter.subscribeEvents(
      () => {
        if (state.destroyed || !isVisible()) return;
        if (!state.sseRefreshTimer) {
          state.sseRefreshTimer = setTimeout(() => {
            state.sseRefreshTimer = null;
            if (!state.destroyed && isVisible()) void refresh();
          }, 150);
        }
      },
      (connected) => {
        state.sseConnected = Boolean(connected);
        if (!state.destroyed && isVisible()) scheduleNextPoll();
      }
    );
  }
  // A board mounted into a hidden tab must not open an SSE stream it will never consume.
  let unsubscribeEvents = isVisible() ? attachEvents() : null;

  renderAll();
  if (adapter && typeof adapter.getSettings === 'function') {
    void adapter
      .getSettings({ includeTargets: false })
      .then((res) => {
        if (!state.destroyed && res && res.ok && res.config && res.config.ui) {
          state.uiPrefs = Object.assign({}, state.uiPrefs, res.config.ui);
          renderAll();
        }
      })
      .catch(() => {});
  }
  if (isVisible()) void refresh();

  return {
    refresh,
    setScope(nextScope) {
      applyScopeSelection(nextScope, true);
    },
    destroy() {
      state.destroyed = true;
      clearInlineDeleteConfirm();
      modelPicker.destroy();
      stopTimers();
      visibilityMonitor.destroy();
      if (sseReleaseTimer) {
        clearTimeout(sseReleaseTimer);
        sseReleaseTimer = null;
      }
      if (typeof unsubscribe === 'function') unsubscribe();
      if (typeof unsubscribeEvents === 'function') unsubscribeEvents();
      container.textContent = '';
    },
  };
}

/* Policy Routing visual configuration view mounted under Workbench System navigation. */
const ROUTING_EFFORT_OPTIONS = ['', 'low', 'medium', 'high', 'xhigh', 'max'];
const ROUTING_ISOLATION_OPTIONS = ['none', 'readonly', 'worktree', 'any'];
const ROUTING_SCENARIO_MODE_OPTIONS = ['', 'suggest', 'auto_safe', 'off'];

function parseRoutingLineList(text) {
  return String(text || '')
    .split(/[\r\n,]+/u)
    .map((item) => item.trim())
    .filter(Boolean);
}

function cloneRoutingDraft(raw, fallback) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const fb = fallback && typeof fallback === 'object' ? fallback : {};
  const fbCd = fb.cooldown && typeof fb.cooldown === 'object' ? fb.cooldown : {};
  const cd = src.cooldown && typeof src.cooldown === 'object' ? src.cooldown : {};
  const autoSet = new Set(Array.isArray(src.autoSafeScenarios) ? src.autoSafeScenarios : []);
  const scenarios = {};
  if (src.scenarios && typeof src.scenarios === 'object' && !Array.isArray(src.scenarios)) {
    for (const [name, entry] of Object.entries(src.scenarios)) {
      if (!name || !entry || typeof entry !== 'object') continue;
      scenarios[name] = {
        mode:
          entry.mode === 'off' || entry.mode === 'suggest' || entry.mode === 'auto_safe'
            ? entry.mode
            : '',
        candidates: Array.isArray(entry.candidates) ? [...entry.candidates] : [],
        requireIsolation:
          typeof entry.requireIsolation === 'string' ? entry.requireIsolation : 'none',
        effort: typeof entry.effort === 'string' ? entry.effort : '',
        useAskModel: entry.useAskModel === true,
        autoSafe: entry.autoSafe === true || autoSet.has(name),
      };
    }
  }
  const extraAutoSafe = [...autoSet].filter((name) => !Object.hasOwn(scenarios, name));
  const fbWindowMs = Number.isInteger(fbCd.windowMs) && fbCd.windowMs > 0 ? fbCd.windowMs : 900_000;
  const fbDurationMs =
    Number.isInteger(fbCd.durationMs) && fbCd.durationMs > 0 ? fbCd.durationMs : 300_000;
  const windowMs = Number.isInteger(cd.windowMs) && cd.windowMs > 0 ? cd.windowMs : fbWindowMs;
  const durationMs =
    Number.isInteger(cd.durationMs) && cd.durationMs > 0 ? cd.durationMs : fbDurationMs;
  const fbMode = fb.mode === 'auto_safe' ? 'auto_safe' : 'suggest';
  const limit = src.maxAutoDelegatesPerSession ?? fb.maxAutoDelegatesPerSession ?? 3;
  const fbThreshold =
    Number.isInteger(fbCd.failureThreshold) &&
    fbCd.failureThreshold >= 1 &&
    fbCd.failureThreshold <= 10
      ? fbCd.failureThreshold
      : 2;
  return {
    mode:
      src.mode === 'off' || src.mode === 'suggest' || src.mode === 'auto_safe' ? src.mode : fbMode,
    candidates: Array.isArray(src.candidates) ? [...src.candidates] : [],
    maxAutoDelegatesPerSession: Number.isInteger(limit) && limit <= 0 ? 0 : limit,
    limitEdited: false,
    denyPathsText: Array.isArray(src.denyPaths) ? src.denyPaths.join('\n') : '',
    denyPatternsText: Array.isArray(src.denyPatterns) ? src.denyPatterns.join('\n') : '',
    cooldown: {
      enabled: cd.enabled !== undefined ? cd.enabled !== false : fbCd.enabled !== false,
      failureThreshold:
        Number.isInteger(cd.failureThreshold) &&
        cd.failureThreshold >= 1 &&
        cd.failureThreshold <= 10
          ? cd.failureThreshold
          : fbThreshold,
      windowMin: Math.max(1, Math.min(1440, Math.round(windowMs / 60_000))),
      durationMin: Math.max(1, Math.min(1440, Math.round(durationMs / 60_000))),
    },
    scenarios,
    extraAutoSafe,
  };
}

function buildRoutingDraftFields(draft) {
  const autoSafeScenarios = [...draft.extraAutoSafe];
  const scenarios = {};
  for (const [name, entry] of Object.entries(draft.scenarios)) {
    const cleanName = String(name || '').trim();
    if (!cleanName) continue;
    const item = {
      mode:
        entry.mode === 'off' || entry.mode === 'suggest' || entry.mode === 'auto_safe'
          ? entry.mode
          : null,
      candidates: Array.isArray(entry.candidates) ? [...entry.candidates] : [],
      requireIsolation: entry.requireIsolation || 'none',
      effort: entry.effort ? String(entry.effort).trim() : null,
      useAskModel: Boolean(entry.useAskModel),
      autoSafe: Boolean(entry.autoSafe),
    };
    scenarios[cleanName] = item;
    if (entry.autoSafe && !autoSafeScenarios.includes(cleanName)) {
      autoSafeScenarios.push(cleanName);
    }
  }
  const threshold = Math.max(
    1,
    Math.min(10, Math.round(Number(draft.cooldown.failureThreshold) || 2))
  );
  const winMin = Math.max(1, Math.min(1440, Math.round(Number(draft.cooldown.windowMin) || 15)));
  const durMin = Math.max(1, Math.min(1440, Math.round(Number(draft.cooldown.durationMin) || 5)));
  return {
    mode: draft.mode,
    candidates: [...draft.candidates],
    autoSafeScenarios,
    maxAutoDelegatesPerSession: Number(draft.maxAutoDelegatesPerSession),
    denyPaths: parseRoutingLineList(draft.denyPathsText),
    denyPatterns: parseRoutingLineList(draft.denyPatternsText),
    cooldown: {
      enabled: Boolean(draft.cooldown.enabled),
      failureThreshold: threshold,
      windowMs: winMin * 60_000,
      durationMs: durMin * 60_000,
    },
    scenarios,
  };
}

function routingDraftSnapshot(st) {
  const routing = buildRoutingDraftFields(st.draft);
  routing.activeProfile = st.activeProfile;
  routing.profiles = {};
  for (const [id, prof] of Object.entries(st.profiles)) {
    const fields = buildRoutingDraftFields(prof.draft);
    // A cloned profile inherits a disabled limit. Explicit edits must be in 1..20.
    if (!prof.draft.limitEdited && fields.maxAutoDelegatesPerSession <= 0) {
      delete fields.maxAutoDelegatesPerSession;
    }
    routing.profiles[id] = { label: prof.label, ...fields };
  }
  routing.mode = st.masterEnabled ? routing.mode : 'off';
  return routing;
}

// Compare equally normalized snapshots so untouched defaults and inherited values stay sparse.
function changedRoutingFields(before, after) {
  const patch = {};
  for (const key of Object.keys(before)) {
    if (!Object.hasOwn(after, key)) patch[key] = null;
  }
  for (const [key, value] of Object.entries(after)) {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const nested = changedRoutingFields(before[key] || {}, value);
      if (Object.keys(nested).length) patch[key] = nested;
    } else if (JSON.stringify(value) !== JSON.stringify(before[key])) {
      patch[key] = value;
    }
  }
  return patch;
}

function mergeDisplayOrder(raw, ids) {
  const available = [...ids];
  const seen = new Set();
  const ordered = [];
  for (const id of Array.isArray(raw) ? raw : []) {
    if (available.includes(id) && !seen.has(id)) {
      seen.add(id);
      ordered.push(id);
    }
  }
  for (const id of available) {
    if (!seen.has(id)) ordered.push(id);
  }
  return ordered;
}

function routingScenarioOrderKey(activeProfile) {
  if (!activeProfile) return '__global__';
  return activeProfile === '__global__' || activeProfile.startsWith('profile:')
    ? 'profile:' + activeProfile
    : activeProfile;
}

function routingPatchMatches(actual, patch) {
  if (patch === null) return actual == null;
  if (typeof patch !== 'object' || Array.isArray(patch)) {
    return JSON.stringify(actual) === JSON.stringify(patch);
  }
  return Object.entries(patch).every(([key, value]) => routingPatchMatches(actual?.[key], value));
}

function invalidRoutingLimit(draft) {
  const limit = Number(draft.maxAutoDelegatesPerSession);
  if (!draft.limitEdited && limit === 0) return false;
  return !Number.isInteger(limit) || limit < 1 || limit > 20;
}

function mountRoutingPanel(container, adapter, opts) {
  if (!container) throw new Error('BraidBoard.mountRoutingPanel requires a container element');
  const host = adapter?.host || 'agy';
  const embedded = Boolean(opts && opts.embedded);
  const onClose = opts && opts.onClose;
  const onSettingsChanged = opts && opts.onSettingsChanged;
  const scope = opts?.trajectoryId ? { trajectoryId: opts.trajectoryId } : {};

  const st = {
    destroyed: false,
    lang: readSavedLang(),
    loading: true,
    loadError: '',
    saving: false,
    resetting: false,
    dirty: false,
    saveError: '',
    masterEnabled: true,
    activeProfile: null,
    profiles: {},
    presets: {},
    baseline: null,
    revision: undefined,
    editSeq: 0,
    loadSeq: 0,
    overrides: [],
    effective: null,
    uiBaseline: {},
    order: {},
    pendingSave: null,
    preview: {
      version: 0,
      scenario: 'default',
      prompt: '',
      source: 'effective',
      loading: false,
      error: '',
      result: null,
      stale: false,
    },
    draft: cloneRoutingDraft(null),
    newProfileName: '',
    enabledAgents: Object.assign(
      defaultEnabledAgents(),
      opts && opts.initialEnabledAgents && typeof opts.initialEnabledAgents === 'object'
        ? opts.initialEnabledAgents
        : null
    ),
    uiPrefs: Object.assign(
      { showSecondaryAgents: false },
      opts && opts.initialUiPrefs && typeof opts.initialUiPrefs === 'object'
        ? opts.initialUiPrefs
        : null
    ),
    cooldowns: [],
    sessions: [],
    maxPerSession: 3,
    configPath: '',
    newScenarioName: '',
  };

  const t = () => I18N[st.lang] || I18N.en;
  const reorder = createListReorder();
  const root = el('div', 'braid-settings-root braid-rt-root');
  root.setAttribute('data-braid-host', host);
  root.setAttribute('data-routing-panel', 'true');
  container.textContent = '';
  container.appendChild(root);
  const status = el('div', 'braid-order-status');
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');
  container.appendChild(status);
  function announceMove(label, moved) {
    status.textContent = t().orderMoved(label, moved.position, moved.count);
  }

  function currentDraft() {
    if (st.activeProfile && Object.hasOwn(st.profiles, st.activeProfile)) {
      return st.profiles[st.activeProfile].draft;
    }
    return st.draft;
  }

  function markDirty() {
    st.editSeq += 1;
    st.dirty = Boolean(
      Object.keys(changedRoutingFields(st.baseline || {}, routingDraftSnapshot(st))).length ||
      Object.keys(changedRoutingFields(st.uiBaseline, st.order)).length
    );
    if (!st.pendingSave) st.saveError = '';
    invalidatePreview();
    const discard = root.querySelector('[data-action="routing-discard"]');
    if (discard) discard.hidden = !st.dirty;
    const save = root.querySelector('[data-action="routing-save"]');
    if (save) save.classList[st.dirty ? 'add' : 'remove']('is-primary');
    updateChangeSummary();
  }

  function updateChangeSummary() {
    const summary = root.querySelector('[data-routing-changes]');
    if (!summary || !st.baseline) return;
    const lines = [];
    function describe(prefix, patch) {
      for (const [key, value] of Object.entries(patch)) {
        const path = prefix + '.' + key;
        if (value && typeof value === 'object' && !Array.isArray(value)) describe(path, value);
        else if (
          Array.isArray(value) &&
          ['candidates', 'profileOrder', 'scenarioOrder'].some((field) =>
            path.split('.').includes(field)
          )
        ) {
          lines.push(path + ' · ' + (value.join(' → ') || '∅'));
        } else lines.push(path);
      }
    }
    describe('routing', changedRoutingFields(st.baseline, routingDraftSnapshot(st)));
    describe('ui', changedRoutingFields(st.uiBaseline, st.order));
    summary.hidden = !lines.length;
    summary.querySelector('pre').textContent = lines.join('\n');
  }

  function invalidatePreview() {
    st.preview.version += 1;
    if (!st.preview.result) return;
    st.preview.stale = true;
    root.querySelector('[data-routing-preview-result]')?.setAttribute('data-preview-stale', 'true');
    const hint = root.querySelector('[data-routing-preview-stale]');
    if (hint) hint.hidden = false;
  }

  function renderCandidateChain(card, entry, tr, scenario) {
    const order = [...new Set(entry.candidates)];
    const visible = visibleAgentIds(
      st.uiPrefs,
      SETTINGS_AGENT_META.map((agent) => agent.id)
    );
    const selected = el('div', 'braid-rt-chip-row');
    selected.setAttribute('data-routing-list', scenario ? 'scenario:' + scenario : 'default');
    const remaining = el('div', 'braid-rt-chip-row');
    function change(next) {
      entry.candidates = next;
      markDirty();
      render();
    }
    function move(id, anchor, after, label) {
      const moved = reorder.move(order, order, id, anchor, after);
      if (moved) {
        change(moved.order);
        announceMove(label || id, moved);
      }
    }
    const bind = reorder.bind(selected, tr, move, { wrapped: true });
    for (const id of [...order, ...visible.filter((item) => !order.includes(item))]) {
      const index = order.indexOf(id);
      const active = index >= 0;
      const agent = SETTINGS_AGENT_META.find((item) => item.id === id);
      const label = agent?.label || id;
      const reason = !agent
        ? tr.rtUnavailable
        : st.enabledAgents[id] === false
          ? tr.dispatchDisabled
          : !visible.includes(id)
            ? tr.rtHidden
            : '';
      const chip = el('div', 'braid-rt-cand-item' + (active ? ' is-active' : ''));
      chip.setAttribute('data-routing-candidate', id);
      if (active) chip.appendChild(bind(chip, id, label));
      const button = el('button', 'braid-rt-cand-toggle');
      button.dataset.routingFocus = JSON.stringify([scenario, id]);
      button.type = 'button';
      button.setAttribute('aria-pressed', String(active));
      button.textContent =
        (active ? index + 1 + '. ' : '') + label + (reason ? ' (' + reason + ')' : '');
      button.addEventListener('click', () =>
        change(active ? order.filter((item) => item !== id) : [...order, id])
      );
      chip.appendChild(button);
      if (active && !scenario) {
        for (const delta of [-1, 1]) {
          const step = el('button', 'braid-mini-btn braid-rt-order-btn', delta < 0 ? '↑' : '↓');
          step.type = 'button';
          step.disabled = !order[index + delta];
          step.setAttribute('aria-label', tr.rtMoveCandidate(label, delta));
          step.dataset.routingFocus = JSON.stringify([scenario, id, delta]);
          step.addEventListener('click', () => move(id, order[index + delta], delta > 0, label));
          chip.appendChild(step);
        }
      }
      (active ? selected : remaining).appendChild(chip);
    }
    if (order.length) card.appendChild(selected);
    if (remaining.children.length) card.appendChild(remaining);
  }

  function applyLoadedPayload(res) {
    if (!res || typeof res !== 'object') return;
    if (res.routing_presets) st.presets = res.routing_presets;
    if (res.enabled_agents && typeof res.enabled_agents === 'object') {
      st.enabledAgents = Object.assign(defaultEnabledAgents(), res.enabled_agents);
    }
    const uiCfg = res.ui || res.config?.ui || null;
    if (uiCfg && typeof uiCfg === 'object') {
      st.uiPrefs = Object.assign({}, st.uiPrefs, uiCfg);
    }
    const routingCfg = res.global_routing ?? res.routing ?? res.config?.routing;
    if (routingCfg) {
      st.revision = res.routing_revision;
      st.overrides = res.routing_overrides || [];
      st.effective = res.effective_routing || res.routing;
      st.draft = cloneRoutingDraft(routingCfg);
      const rawProfiles =
        routingCfg.profiles &&
        typeof routingCfg.profiles === 'object' &&
        !Array.isArray(routingCfg.profiles)
          ? routingCfg.profiles
          : {};
      const nextProfiles = {};
      for (const [id, entry] of Object.entries(rawProfiles)) {
        if (!id || !entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
        const pDraft = cloneRoutingDraft(entry, routingCfg);
        nextProfiles[id] = {
          label: typeof entry.label === 'string' && entry.label.trim() ? entry.label.trim() : id,
          draft: pDraft,
        };
      }
      st.profiles = nextProfiles;
      const reqActive =
        typeof routingCfg.activeProfile === 'string' ? routingCfg.activeProfile.trim() : '';
      st.activeProfile = reqActive && Object.hasOwn(nextProfiles, reqActive) ? reqActive : null;
      st.masterEnabled = st.draft.mode !== 'off';
      st.baseline = routingDraftSnapshot(st);
      const order = res.global_routing_ui ?? uiCfg ?? {};
      st.uiBaseline = {
        ...(Array.isArray(order.profileOrder) && {
          profileOrder: [...order.profileOrder],
        }),
        ...(order.scenarioOrder &&
          typeof order.scenarioOrder === 'object' &&
          !Array.isArray(order.scenarioOrder) && {
            scenarioOrder: structuredClone(order.scenarioOrder),
          }),
      };
      st.order = structuredClone(st.uiBaseline);
      st.dirty = false;
      st.pendingSave = null;
      invalidatePreview();
    }
    if (Array.isArray(res.cooldowns)) st.cooldowns = res.cooldowns;
    if (Array.isArray(res.sessions)) st.sessions = res.sessions;
    if (Number.isInteger(res.max_auto_delegates_per_session)) {
      st.maxPerSession = res.max_auto_delegates_per_session;
    } else if (routingCfg && Number.isInteger(routingCfg.maxAutoDelegatesPerSession)) {
      st.maxPerSession = routingCfg.maxAutoDelegatesPerSession;
    }
    if (typeof res.config_path === 'string' && res.config_path) st.configPath = res.config_path;
  }

  async function readRouting() {
    const res =
      typeof adapter?.getRoutingStatus === 'function'
        ? await adapter.getRoutingStatus(scope)
        : await adapter?.getSettings?.({ includeTargets: false });
    const routing = res?.global_routing ?? res?.routing ?? res?.config?.routing;
    if (res?.ok === false || !routing || typeof routing !== 'object' || Array.isArray(routing)) {
      throw new Error(res?.error || t().rtLoadFailed);
    }
    // Older bridges may expose only the merged project policy.
    if (
      !res.global_routing &&
      Object.entries(res.overrides || {}).some(
        ([key, field]) => key.startsWith('routing.') && field.scope !== 'global'
      )
    ) {
      throw new Error(t().rtLoadFailed);
    }
    return res;
  }

  async function loadRouting() {
    if (st.saving) return;
    const seq = ++st.loadSeq;
    st.loading = true;
    st.loadError = '';
    st.saveError = '';
    render();
    try {
      const res = await readRouting();
      if (!st.destroyed && seq === st.loadSeq) applyLoadedPayload(res);
    } catch (err) {
      if (seq === st.loadSeq) st.loadError = err.message || t().rtLoadFailed;
    } finally {
      if (!st.destroyed && seq === st.loadSeq) {
        st.loading = false;
        render();
      }
    }
  }

  async function saveRouting() {
    if (
      st.saving ||
      st.loading ||
      st.pendingSave ||
      st.loadError ||
      !st.baseline ||
      !st.dirty ||
      !adapter?.patchSettings
    )
      return;
    const invalidProfile = Object.values(st.profiles).find((p) => invalidRoutingLimit(p.draft));
    if (invalidProfile || invalidRoutingLimit(st.draft)) {
      st.saveError = [invalidProfile?.label, t().rtInvalidLimit].filter(Boolean).join(' · ');
      render();
      return;
    }
    const snapshot = routingDraftSnapshot(st);
    const routing = changedRoutingFields(st.baseline, snapshot);
    const uiSnapshot = structuredClone(st.order);
    const ui = changedRoutingFields(st.uiBaseline, uiSnapshot);
    const patch = {};
    if (Object.keys(routing).length) patch.routing = routing;
    if (Object.keys(ui).length) patch.ui = ui;
    if (!Object.keys(patch).length) {
      st.dirty = false;
      render();
      return;
    }
    const seq = st.editSeq;
    st.saving = true;
    st.saveError = '';
    render();
    try {
      const res = await adapter.patchSettings(patch, {
        scope: 'global',
        routing_revision: st.revision,
      });
      if (st.destroyed) return;
      if (!res || res.ok === false) {
        st.saveError =
          res?.code === 'ROUTING_CONFLICT' ? t().rtConflict : res?.error || t().rtSaveFailed;
        showBraidToast(st.saveError, 'error');
        return;
      }
      st.pendingSave = { patch, snapshot, uiSnapshot, seq, revision: res.routing_revision };
      if (typeof onSettingsChanged === 'function') onSettingsChanged(res);
      await verifySave();
    } catch (err) {
      if (!st.destroyed) {
        st.saveError = err.status === 409 ? t().rtConflict : err.message || t().rtSaveFailed;
        showBraidToast(st.saveError, 'error');
      }
    } finally {
      if (!st.destroyed) {
        st.saving = false;
        render();
      }
    }
  }

  async function verifySave() {
    const pending = st.pendingSave;
    if (!pending) return;
    try {
      const fresh = await readRouting();
      if (st.destroyed || pending !== st.pendingSave) return;
      const actual = {
        routing: fresh.global_routing ?? fresh.routing ?? fresh.config?.routing,
        ui: fresh.global_routing_ui ?? fresh.ui ?? fresh.config?.ui,
      };
      if (!routingPatchMatches(actual, pending.patch)) {
        st.saveError = t().rtVerifyMismatch;
        return;
      }
      st.pendingSave = null;
      st.saveError = '';
      if (pending.seq === st.editSeq) applyLoadedPayload(fresh);
      else {
        // 读回期间仍可编辑。只前移已提交的基线，保留后来编辑的字段与冲突保护。
        st.baseline = pending.snapshot;
        st.uiBaseline = pending.uiSnapshot;
        st.revision = pending.revision ?? st.revision;
        st.effective = fresh.effective_routing ?? fresh.routing;
        st.overrides = fresh.routing_overrides || [];
        invalidatePreview();
      }
      showBraidToast(t().rtSavedToast, 'ok');
    } catch {
      if (!st.destroyed) st.saveError = t().rtVerifyPending;
    }
  }

  async function retryVerification() {
    if (st.saving || st.loading || !st.pendingSave) return;
    st.saving = true;
    render();
    await verifySave();
    st.saving = false;
    render();
  }

  async function runPreview() {
    if (st.preview.loading || st.loading || !adapter?.previewRouting) return;
    const prompt = String(st.preview.prompt || '').trim();
    if (!prompt) {
      st.preview.error = t().rtPreviewPromptRequired;
      st.preview.result = null;
      st.preview.stale = false;
      render();
      return;
    }
    const version = st.preview.version;
    st.preview.loading = true;
    st.preview.error = '';
    render();
    try {
      const payload = {
        ...scope,
        scenario: st.preview.scenario || 'default',
        prompt,
        source: st.preview.source,
      };
      if (st.preview.source === 'draft') {
        if (
          invalidRoutingLimit(st.draft) ||
          Object.values(st.profiles).some((p) => invalidRoutingLimit(p.draft))
        ) {
          throw new Error(t().rtInvalidLimit);
        }
        payload.routing = changedRoutingFields(st.baseline, routingDraftSnapshot(st));
      }
      const result = await adapter.previewRouting(payload);
      if (st.destroyed) return;
      if (!result || result.ok === false) {
        st.preview.error = result?.error || t().rtPreviewFailed;
        st.preview.result = null;
      } else {
        st.preview.result = result;
        st.preview.stale = version !== st.preview.version;
      }
    } catch (err) {
      if (!st.destroyed) {
        st.preview.error = err.message || t().rtPreviewFailed;
        st.preview.result = null;
      }
    } finally {
      if (!st.destroyed) {
        st.preview.loading = false;
        render();
      }
    }
  }

  async function runReset(payload) {
    if (st.resetting || !adapter || typeof adapter.resetRoutingState !== 'function') return;
    st.resetting = true;
    render();
    try {
      const res = await adapter.resetRoutingState(payload);
      if (st.destroyed) return;
      if (!res || res.ok === false) {
        showBraidToast((res && res.error) || t().rtResetFailed, 'error');
        return;
      }
      if (Array.isArray(res.cooldowns)) st.cooldowns = res.cooldowns;
      if (Array.isArray(res.sessions)) st.sessions = res.sessions;
      invalidatePreview();
      showBraidToast(t().rtResetToast, 'ok');
    } catch (err) {
      if (!st.destroyed) showBraidToast((err && err.message) || t().rtResetFailed, 'error');
    } finally {
      if (!st.destroyed) {
        st.resetting = false;
        render();
      }
    }
  }

  function setMasterEnabled(next) {
    if (st.saving || st.loading || st.pendingSave) return;
    st.masterEnabled = next;
    if (next) {
      if (st.draft.mode === 'off') st.draft.mode = 'suggest';
      if (currentDraft().mode === 'off') currentDraft().mode = 'suggest';
    }
    markDirty();
    render();
  }

  function addProfile(rawName, presetId) {
    const label = String(rawName || '').trim();
    if (!label) return;
    const slug = label
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/gu, '-')
      .replace(/^-+|-+$/gu, '')
      .slice(0, 64);
    let id = presetId || slug;
    if (!id) {
      let n = Object.keys(st.profiles).length + 1;
      while (Object.hasOwn(st.profiles, `profile-${n}`)) n += 1;
      id = `profile-${n}`;
    } else if (Object.hasOwn(st.profiles, id)) {
      showBraidToast(t().rtProfileExists(id), 'error');
      return;
    }
    const fields = buildRoutingDraftFields(currentDraft());
    if (presetId) {
      Object.assign(fields, st.presets[presetId], { mode: 'suggest', autoSafeScenarios: [] });
    }
    const cloned = cloneRoutingDraft(fields);
    if (cloned.mode === 'off') cloned.mode = 'suggest';
    st.profiles[id] = {
      label: label.slice(0, 64),
      draft: cloned,
    };
    st.activeProfile = id;
    st.newProfileName = '';
    markDirty();
    render();
  }

  function addScenario(name, preset) {
    const draft = currentDraft();
    const key = String(name || '').trim();
    if (!key) return;
    if (Object.hasOwn(draft.scenarios, key)) {
      showBraidToast(t().rtScenarioExists(key), 'error');
      return;
    }
    const base = preset || {
      mode: '',
      candidates: [],
      requireIsolation: 'readonly',
      effort: '',
      autoSafe: false,
    };
    draft.scenarios[key] = {
      mode: base.mode || '',
      candidates: [...(base.candidates || [])],
      requireIsolation: base.requireIsolation || 'none',
      effort: base.effort || '',
      useAskModel: Boolean(base.useAskModel),
      autoSafe: Boolean(base.autoSafe),
    };
    draft.extraAutoSafe = draft.extraAutoSafe.filter((item) => item !== key);
    st.newScenarioName = '';
    markDirty();
    render();
  }

  function renderMasterSwitchCard(tr) {
    const sec = el('div', 'braid-set-section');
    const enabled = st.masterEnabled && currentDraft().mode !== 'off';
    const card = el(
      'div',
      `braid-set-card braid-rt-master-card${enabled ? ' is-enabled' : ' is-disabled'}`
    );
    const info = el('div', 'braid-rt-master-info');
    const titleRow = el('div', 'braid-rt-master-title-row');
    titleRow.appendChild(el('strong', 'braid-rt-master-title', tr.rtMasterTitle));
    const effectiveMode = st.effective?.mode ?? st.baseline?.mode ?? 'suggest';
    const pillCls = enabled ? 'braid-set-pill is-ok' : 'braid-set-pill is-neutral';
    const activeId = st.effective ? st.effective.activeProfile : st.baseline?.activeProfile;
    const activeLabel =
      st.effective?.profiles?.[activeId]?.label ||
      st.baseline?.profiles?.[activeId]?.label ||
      activeId;
    const baselineEnabled =
      st.baseline?.mode !== 'off' &&
      st.baseline?.profiles?.[st.baseline.activeProfile]?.mode !== 'off';
    const pendingToggle = st.dirty && baselineEnabled !== enabled;
    const pillText = pendingToggle
      ? enabled
        ? tr.rtMasterStatusPendingOn
        : tr.rtMasterStatusPendingOff
      : enabled
        ? tr.rtMasterStatusOn
        : tr.rtMasterStatusOff;
    info.appendChild(titleRow);
    info.appendChild(
      el('div', 'braid-set-group-desc', tr.rtMasterEffective(activeLabel, effectiveMode))
    );
    if (!st.masterEnabled || effectiveMode === 'off') {
      info.appendChild(el('div', 'braid-set-group-desc', tr.rtMasterDesc));
    }
    card.appendChild(info);

    const controls = el('div', 'braid-rt-master-controls');
    controls.appendChild(el('span', pillCls, pillText));
    const toggle = buildSettingsToggle(enabled, tr.rtMasterTitle, (next) => {
      setMasterEnabled(next);
      root.querySelector('[data-routing-master-toggle]')?.focus?.({ preventScroll: true });
    });
    toggle.disabled = st.loading || st.saving || Boolean(st.pendingSave);
    toggle.setAttribute('data-routing-master-toggle', 'true');
    controls.appendChild(toggle);
    card.appendChild(controls);
    sec.appendChild(card);
    return sec;
  }

  function renderProfilesCard(tr) {
    const sec = el('div', 'braid-set-section');
    const hdr = el('div', 'braid-set-group-hdr');
    hdr.appendChild(el('div', 'braid-set-group-title', tr.rtProfilesTitle));
    hdr.appendChild(el('div', 'braid-set-group-desc', tr.rtProfilesDesc));
    sec.appendChild(hdr);

    const card = el('div', 'braid-set-card braid-set-form');
    const profileIds = mergeDisplayOrder(st.order.profileOrder, Object.keys(st.profiles));
    const entries = profileIds.map((id) => [id, st.profiles[id]]).filter(([, prof]) => prof);
    if (entries.length === 0) {
      card.appendChild(el('div', 'braid-rt-hint', tr.rtProfilesEmpty));
    } else {
      const grid = el('div', 'braid-rt-profile-grid');
      grid.setAttribute('data-routing-list', 'profiles');
      const bindProfileHandle = reorder.bind(
        grid,
        tr,
        (id, anchor, after) => {
          const moved = reorder.move(profileIds, profileIds, id, anchor, after);
          if (!moved) return;
          announceMove(st.profiles[id].label || id, moved);
          const original = mergeDisplayOrder(st.uiBaseline.profileOrder, Object.keys(st.profiles));
          if (JSON.stringify(moved.order) !== JSON.stringify(original))
            st.order.profileOrder = moved.order;
          else if (st.uiBaseline.profileOrder) st.order.profileOrder = st.uiBaseline.profileOrder;
          else delete st.order.profileOrder;
          markDirty();
          render();
        },
        { wrapped: true }
      );
      for (const [id, prof] of entries) {
        const isSelected = st.activeProfile === id;
        const isLive = st.masterEnabled && isSelected && prof.draft.mode !== 'off';
        const box = el(
          'div',
          `braid-rt-profile-card${isLive ? ' is-active' : ''}${isSelected ? ' is-selected' : ''}`
        );
        box.setAttribute('data-routing-profile', id);

        const top = el('div', 'braid-rt-profile-top');
        top.appendChild(bindProfileHandle(box, id, prof.label || id));
        const nameBtn = el('button', 'braid-rt-profile-select');
        nameBtn.type = 'button';
        nameBtn.setAttribute('data-select-profile', id);
        nameBtn.appendChild(el('strong', 'braid-rt-profile-label', prof.label || id));
        nameBtn.appendChild(el('span', 'braid-mono braid-rt-profile-id', id));
        nameBtn.addEventListener('click', () => {
          if (st.activeProfile === id) return;
          st.activeProfile = id;
          markDirty();
          render();
        });
        top.appendChild(nameBtn);

        const pToggle = buildSettingsToggle(isLive, `${prof.label || id} enabled`, (next) => {
          if (next) st.activeProfile = id;
          setMasterEnabled(next);
        });
        pToggle.disabled = st.saving || Boolean(st.pendingSave);
        pToggle.setAttribute('data-profile-toggle', id);
        top.appendChild(pToggle);
        box.appendChild(top);

        const meta = el('div', 'braid-rt-profile-meta');
        meta.appendChild(
          el(
            'span',
            `braid-set-pill ${isLive ? 'is-ok' : 'is-neutral'}`,
            isLive ? tr.rtProfileStateOn(prof.draft.mode) : tr.rtProfileStateOff
          )
        );
        const scCount = Object.keys(prof.draft.scenarios || {}).length;
        meta.appendChild(el('span', 'braid-rt-hint', tr.rtProfileMeta(prof.draft.mode, scCount)));
        const delBtn = el('button', 'braid-mini-btn braid-rt-del-btn', tr.rtRemoveScenarioBtn);
        delBtn.type = 'button';
        delBtn.setAttribute('data-remove-profile', id);
        delBtn.addEventListener('click', () => {
          delete st.profiles[id];
          const remaining = Object.keys(st.profiles);
          if (st.activeProfile === id) {
            st.activeProfile = remaining.length > 0 ? remaining[0] : null;
          }
          markDirty();
          render();
        });
        meta.appendChild(delBtn);
        box.appendChild(meta);
        grid.appendChild(box);
      }
      card.appendChild(grid);
    }

    const addBar = el('div', 'braid-rt-add-bar');
    const pInput = el('input', 'braid-rt-input');
    pInput.type = 'text';
    pInput.placeholder = tr.rtProfileNamePlaceholder;
    pInput.value = st.newProfileName;
    pInput.setAttribute('data-routing-new-profile', 'true');
    pInput.addEventListener('input', () => {
      st.newProfileName = pInput.value;
    });
    const pAddBtn = el('button', 'braid-mini-btn', tr.rtAddProfileBtn);
    pAddBtn.type = 'button';
    pAddBtn.setAttribute('data-action', 'routing-add-profile');
    pAddBtn.addEventListener('click', () => addProfile(st.newProfileName));
    addBar.appendChild(pInput);
    addBar.appendChild(pAddBtn);
    card.appendChild(addBar);
    const templates = el('div', 'braid-rt-add-bar');
    for (const id of Object.keys(st.presets)) {
      if (Object.hasOwn(st.profiles, id)) continue;
      const label = tr.rtPresetName(id);
      const button = el('button', 'braid-mini-btn', '+ ' + label);
      button.type = 'button';
      button.setAttribute('data-routing-preset', id);
      button.addEventListener('click', () => addProfile(label, id));
      templates.appendChild(button);
    }
    if (templates.children.length) card.appendChild(templates);

    sec.appendChild(card);
    return sec;
  }

  function renderModeCard(tr) {
    const draft = currentDraft();
    const sec = el('div', 'braid-set-section');
    const hdr = el('div', 'braid-set-group-hdr');
    hdr.appendChild(el('div', 'braid-set-group-title', tr.rtModeTitle));
    hdr.appendChild(el('div', 'braid-set-group-desc', tr.rtModeDesc));
    sec.appendChild(hdr);

    const grid = el('div', 'braid-set-radio-grid');
    const modes = [
      { id: 'off', label: tr.rtModeOff, desc: tr.rtModeOffDesc },
      { id: 'suggest', label: tr.rtModeSuggest, desc: tr.rtModeSuggestDesc },
      { id: 'auto_safe', label: tr.rtModeAutoSafe, desc: tr.rtModeAutoSafeDesc },
    ];
    const displayedMode = st.masterEnabled ? draft.mode : 'off';
    for (const m of modes) {
      const selected = displayedMode === m.id;
      const card = el('button', `braid-set-radio-card${selected ? ' is-selected' : ''}`);
      card.type = 'button';
      card.setAttribute('data-routing-mode', m.id);
      const top = el('div', 'braid-set-radio-top');
      top.appendChild(el('span', `braid-set-radio-dot${selected ? ' is-on' : ''}`));
      top.appendChild(el('strong', '', m.label));
      card.appendChild(top);
      card.appendChild(el('div', 'braid-set-radio-desc', m.desc));
      card.addEventListener('click', () => {
        if (m.id === 'off') {
          setMasterEnabled(false);
          return;
        }
        st.masterEnabled = true;
        if (st.draft.mode === 'off') st.draft.mode = 'suggest';
        draft.mode = m.id;
        markDirty();
        render();
      });
      grid.appendChild(card);
    }
    sec.appendChild(grid);
    return sec;
  }

  function renderCandidatesCard(tr) {
    const draft = currentDraft();
    const sec = el('div', 'braid-set-section');
    const hdr = el('div', 'braid-set-group-hdr');
    hdr.appendChild(el('div', 'braid-set-group-title', tr.rtCandidatesTitle));
    hdr.appendChild(el('div', 'braid-set-group-desc', tr.rtCandidatesDesc));
    sec.appendChild(hdr);

    const card = el('div', 'braid-set-card braid-rt-cand-card');
    renderCandidateChain(card, draft, tr);
    if (!draft.candidates.length) {
      card.appendChild(el('div', 'braid-rt-hint', tr.rtCandidatesAutoHint));
    }
    sec.appendChild(card);
    return sec;
  }

  function renderScenariosCard(tr) {
    const draft = currentDraft();
    const sec = el('div', 'braid-set-section');
    const hdr = el('div', 'braid-set-group-hdr');
    hdr.appendChild(el('div', 'braid-set-group-title', tr.rtScenariosTitle));
    hdr.appendChild(el('div', 'braid-set-group-desc', tr.rtScenariosDesc));
    sec.appendChild(hdr);

    const card = el('div', 'braid-set-card braid-set-form');
    const bar = el('div', 'braid-rt-add-bar');
    const presets = st.presets[st.activeProfile]?.scenarios || st.presets.balanced?.scenarios || {};
    for (const presetName of Object.keys(presets)) {
      if (Object.hasOwn(draft.scenarios, presetName)) continue;
      const pBtn = el('button', 'braid-mini-btn', `+ ${presetName}`);
      pBtn.type = 'button';
      pBtn.setAttribute('data-add-preset', presetName);
      pBtn.addEventListener('click', () =>
        addScenario(presetName, {
          ...presets[presetName],
          autoSafe:
            draft.extraAutoSafe.includes(presetName) ||
            ['review', 'implement', 'search'].includes(presetName),
        })
      );
      bar.appendChild(pBtn);
    }
    const nameInput = el('input', 'braid-rt-input');
    nameInput.type = 'text';
    nameInput.placeholder = tr.rtScenarioNamePlaceholder;
    nameInput.value = st.newScenarioName;
    nameInput.setAttribute('data-routing-new-scenario', 'true');
    nameInput.addEventListener('input', () => {
      st.newScenarioName = nameInput.value;
    });
    const addBtn = el('button', 'braid-mini-btn', tr.rtAddScenarioBtn);
    addBtn.type = 'button';
    addBtn.setAttribute('data-action', 'routing-add-scenario');
    addBtn.addEventListener('click', () => addScenario(st.newScenarioName));
    bar.appendChild(nameInput);
    bar.appendChild(addBtn);
    card.appendChild(bar);

    const scenarioKey = routingScenarioOrderKey(st.activeProfile);
    const savedScenarioOrder = st.order.scenarioOrder?.[scenarioKey];
    const scenarioIds = mergeDisplayOrder(savedScenarioOrder, Object.keys(draft.scenarios));
    const entries = scenarioIds.map((id) => [id, draft.scenarios[id]]).filter(([, entry]) => entry);
    const scenarioList = el('div', 'braid-rt-scenario-list');
    scenarioList.setAttribute('data-routing-list', 'scenarios');
    const bindScenarioHandle = reorder.bind(scenarioList, tr, (id, anchor, after) => {
      const moved = reorder.move(scenarioIds, scenarioIds, id, anchor, after);
      if (!moved) return;
      announceMove(id, moved);
      const saved = st.uiBaseline.scenarioOrder?.[scenarioKey];
      const original = mergeDisplayOrder(saved, Object.keys(draft.scenarios));
      const orders = { ...st.order.scenarioOrder };
      if (JSON.stringify(moved.order) !== JSON.stringify(original))
        orders[scenarioKey] = moved.order;
      else if (saved) orders[scenarioKey] = saved;
      else delete orders[scenarioKey];
      if (Object.keys(orders).length || st.uiBaseline.scenarioOrder)
        st.order.scenarioOrder = orders;
      else delete st.order.scenarioOrder;
      markDirty();
      render();
    });
    if (entries.length === 0) {
      card.appendChild(el('div', 'braid-rt-hint', tr.rtScenariosEmpty));
    }
    for (const [name, entry] of entries) {
      const enabled = entry.mode !== 'off';
      const box = el('div', `braid-rt-scenario${enabled ? '' : ' is-disabled'}`);
      box.setAttribute('data-routing-scenario', name);

      const top = el('div', 'braid-rt-scenario-hdr');
      const nameWrap = el('div', 'braid-rt-scenario-title-wrap');
      nameWrap.appendChild(bindScenarioHandle(box, name, name));
      nameWrap.appendChild(el('span', 'braid-mono braid-rt-scenario-name', name));
      if (!enabled) {
        nameWrap.appendChild(el('span', 'braid-set-pill is-neutral', tr.rtProfileStateOff));
      }
      top.appendChild(nameWrap);
      const right = el('div', 'braid-rt-scenario-actions');
      right.appendChild(el('span', 'braid-rt-inline-label', tr.rtScenarioEnabledToggle));
      const enToggle = buildSettingsToggle(enabled, `${name} enabled`, (next) => {
        entry.mode = next ? '' : 'off';
        markDirty();
        render();
      });
      enToggle.setAttribute('data-scenario-enabled', name);
      right.appendChild(enToggle);
      right.appendChild(el('span', 'braid-rt-inline-label', tr.rtAutoSafeToggle));
      right.appendChild(
        buildSettingsToggle(Boolean(entry.autoSafe), `${name} autoSafe`, (next) => {
          entry.autoSafe = next;
          markDirty();
          render();
        })
      );
      const del = el('button', 'braid-mini-btn braid-rt-del-btn', tr.rtRemoveScenarioBtn);
      del.type = 'button';
      del.setAttribute('data-remove-scenario', name);
      del.addEventListener('click', () => {
        delete draft.scenarios[name];
        markDirty();
        render();
      });
      right.appendChild(del);
      top.appendChild(right);
      box.appendChild(top);

      const fields = el('div', 'braid-rt-scenario-fields');
      const modeWrap = el('label', 'braid-rt-field');
      modeWrap.appendChild(el('span', 'braid-rt-field-label', tr.rtScenarioModeLabel));
      const modeSel = el('select', 'braid-rt-select');
      modeSel.setAttribute('data-scenario-mode', name);
      for (const m of ROUTING_SCENARIO_MODE_OPTIONS) {
        const opt = el('option', '', m || tr.rtScenarioModeInherit);
        opt.value = m;
        if ((entry.mode || '') === m) opt.selected = true;
        modeSel.appendChild(opt);
      }
      modeSel.value = entry.mode || '';
      modeSel.addEventListener('change', () => {
        entry.mode = modeSel.value;
        if (entry.mode === 'auto_safe') entry.autoSafe = true;
        markDirty();
        render();
      });
      modeWrap.appendChild(modeSel);
      fields.appendChild(modeWrap);

      const isoWrap = el('label', 'braid-rt-field');
      isoWrap.appendChild(el('span', 'braid-rt-field-label', tr.rtIsolationLabel));
      const isoSel = el('select', 'braid-rt-select');
      isoSel.setAttribute('data-scenario-isolation', name);
      for (const iso of ROUTING_ISOLATION_OPTIONS) {
        const opt = el('option', '', iso);
        opt.value = iso;
        if (entry.requireIsolation === iso) opt.selected = true;
        isoSel.appendChild(opt);
      }
      isoSel.value = entry.requireIsolation || 'none';
      isoSel.addEventListener('change', () => {
        entry.requireIsolation = isoSel.value;
        markDirty();
      });
      isoWrap.appendChild(isoSel);
      fields.appendChild(isoWrap);

      const effWrap = el('label', 'braid-rt-field');
      effWrap.appendChild(el('span', 'braid-rt-field-label', tr.rtEffortLabel));
      const effSel = el('select', 'braid-rt-select');
      effSel.setAttribute('data-scenario-effort', name);
      for (const eff of ROUTING_EFFORT_OPTIONS) {
        const opt = el('option', '', eff || tr.dispatchDefaultEffort);
        opt.value = eff;
        if ((entry.effort || '') === eff) opt.selected = true;
        effSel.appendChild(opt);
      }
      effSel.value = entry.effort || '';
      effSel.addEventListener('change', () => {
        entry.effort = effSel.value;
        markDirty();
      });
      effWrap.appendChild(effSel);
      fields.appendChild(effWrap);
      const modelWrap = el('div', 'braid-rt-field');
      modelWrap.appendChild(el('span', 'braid-rt-field-label', tr.rtAskModel));
      const toggle = buildSettingsToggle(entry.useAskModel, tr.rtAskModel, (value) => {
        entry.useAskModel = value;
        markDirty();
        render();
      });
      toggle.setAttribute('data-scenario-ask-model', name);
      modelWrap.appendChild(toggle);
      fields.appendChild(modelWrap);
      box.appendChild(fields);

      box.appendChild(el('span', 'braid-rt-field-label', tr.rtScenarioCandidatesLabel));
      renderCandidateChain(box, entry, tr, name);
      scenarioList.appendChild(box);
    }
    if (entries.length > 0) card.appendChild(scenarioList);
    sec.appendChild(card);
    return sec;
  }

  function renderGuardrailsCard(tr) {
    const draft = currentDraft();
    const sec = el('div', 'braid-set-section');
    const hdr = el('div', 'braid-set-group-hdr');
    hdr.appendChild(el('div', 'braid-set-group-title', tr.rtGuardrailsTitle));
    hdr.appendChild(el('div', 'braid-set-group-desc', tr.rtGuardrailsDesc));
    sec.appendChild(hdr);

    const card = el('div', 'braid-set-card braid-set-form');
    const numRow = el('div', 'braid-rt-num-grid');

    const addNumField = (label, value, min, max, attr, onVal) => {
      const wrap = el('label', 'braid-rt-field');
      wrap.appendChild(el('span', 'braid-rt-field-label', label));
      const inp = el('input', 'braid-rt-input braid-rt-num');
      inp.type = 'number';
      inp.min = String(min);
      inp.max = String(max);
      inp.value = String(value);
      inp.setAttribute(attr, 'true');
      const isLimit = attr === 'data-routing-max-session';
      const hint = el('span', 'braid-rt-hint');
      function updateLimitHint() {
        const invalid = invalidRoutingLimit(draft);
        inp.setAttribute('aria-invalid', String(invalid));
        hint.textContent = invalid
          ? tr.rtInvalidLimit
          : !draft.limitEdited && value === 0
            ? tr.rtLimitDisabled
            : '';
      }
      inp.addEventListener('input', () => {
        onVal(isLimit ? inp.value : Number(inp.value));
        if (isLimit) updateLimitHint();
        markDirty();
      });
      wrap.appendChild(inp);
      if (isLimit) {
        updateLimitHint();
        wrap.appendChild(hint);
      }
      numRow.appendChild(wrap);
    };

    addNumField(
      tr.rtMaxPerSessionLabel,
      draft.maxAutoDelegatesPerSession,
      1,
      20,
      'data-routing-max-session',
      (v) => {
        draft.maxAutoDelegatesPerSession = v;
        draft.limitEdited = true;
      }
    );
    addNumField(
      tr.rtCooldownThresholdLabel,
      draft.cooldown.failureThreshold,
      1,
      10,
      'data-routing-cd-threshold',
      (v) => {
        draft.cooldown.failureThreshold = v;
      }
    );
    addNumField(
      tr.rtCooldownWindowLabel,
      draft.cooldown.windowMin,
      1,
      1440,
      'data-routing-cd-window',
      (v) => {
        draft.cooldown.windowMin = v;
      }
    );
    addNumField(
      tr.rtCooldownDurationLabel,
      draft.cooldown.durationMin,
      1,
      1440,
      'data-routing-cd-duration',
      (v) => {
        draft.cooldown.durationMin = v;
      }
    );

    const cdToggleRow = el('div', 'braid-set-form-row');
    cdToggleRow.appendChild(el('span', 'braid-set-form-label', tr.rtCooldownEnabledLabel));
    cdToggleRow.appendChild(
      buildSettingsToggle(draft.cooldown.enabled, tr.rtCooldownEnabledLabel, (next) => {
        draft.cooldown.enabled = next;
        markDirty();
        render();
      })
    );
    card.appendChild(cdToggleRow);
    card.appendChild(numRow);

    const denyGrid = el('div', 'braid-rt-deny-grid');
    const pathsWrap = el('label', 'braid-rt-field');
    pathsWrap.appendChild(el('span', 'braid-rt-field-label', tr.rtDenyPathsLabel));
    const pathsArea = el('textarea', 'braid-rt-textarea');
    pathsArea.rows = 3;
    pathsArea.placeholder = tr.rtDenyPathsPlaceholder;
    pathsArea.value = draft.denyPathsText;
    pathsArea.setAttribute('data-routing-deny-paths', 'true');
    pathsArea.addEventListener('input', () => {
      draft.denyPathsText = pathsArea.value;
      markDirty();
    });
    pathsWrap.appendChild(pathsArea);
    denyGrid.appendChild(pathsWrap);

    const patsWrap = el('label', 'braid-rt-field');
    patsWrap.appendChild(el('span', 'braid-rt-field-label', tr.rtDenyPatternsLabel));
    const patsArea = el('textarea', 'braid-rt-textarea');
    patsArea.rows = 3;
    patsArea.placeholder = tr.rtDenyPatternsPlaceholder;
    patsArea.value = draft.denyPatternsText;
    patsArea.setAttribute('data-routing-deny-patterns', 'true');
    patsArea.addEventListener('input', () => {
      draft.denyPatternsText = patsArea.value;
      markDirty();
    });
    patsWrap.appendChild(patsArea);
    denyGrid.appendChild(patsWrap);
    card.appendChild(denyGrid);

    sec.appendChild(card);
    return sec;
  }

  function renderPreviewCard(tr) {
    const sec = el('div', 'braid-set-section');
    const hdr = el('div', 'braid-set-group-hdr');
    hdr.appendChild(el('div', 'braid-set-group-title', tr.rtPreviewTitle));
    hdr.appendChild(el('div', 'braid-set-group-desc', tr.rtPreviewDesc));
    sec.appendChild(hdr);

    const card = el('div', 'braid-set-card braid-set-form braid-rt-preview-card');
    const controls = el('div', 'braid-rt-preview-controls');
    const scenarioWrap = el('label', 'braid-rt-field');
    scenarioWrap.appendChild(el('span', 'braid-rt-field-label', tr.rtPreviewScenarioLabel));
    const scenarioInput = el('input', 'braid-rt-input');
    scenarioInput.type = 'text';
    scenarioInput.value = st.preview.scenario;
    scenarioInput.setAttribute('data-routing-preview-scenario', 'true');
    scenarioInput.addEventListener('input', () => {
      st.preview.scenario = scenarioInput.value;
      invalidatePreview();
    });
    scenarioWrap.appendChild(scenarioInput);
    controls.appendChild(scenarioWrap);

    const sourceWrap = el('label', 'braid-rt-field');
    sourceWrap.appendChild(el('span', 'braid-rt-field-label', tr.rtPreviewSourceLabel));
    const sourceSelect = el('select', 'braid-rt-select');
    sourceSelect.setAttribute('data-routing-preview-source', 'true');
    for (const [value, label] of [
      ['effective', tr.rtPreviewSourceEffective],
      ['draft', tr.rtPreviewSourceDraft],
    ]) {
      const option = el('option', '', label);
      option.value = value;
      option.selected = st.preview.source === value;
      sourceSelect.appendChild(option);
    }
    sourceSelect.value = st.preview.source;
    sourceSelect.addEventListener('change', () => {
      st.preview.source = sourceSelect.value === 'draft' ? 'draft' : 'effective';
      invalidatePreview();
    });
    sourceWrap.appendChild(sourceSelect);
    controls.appendChild(sourceWrap);

    const runBtn = el(
      'button',
      'braid-mini-btn',
      st.preview.loading ? tr.rtPreviewRunning : tr.rtPreviewBtn
    );
    runBtn.type = 'button';
    runBtn.disabled = st.preview.loading || st.loading;
    runBtn.setAttribute('data-action', 'routing-preview');
    runBtn.addEventListener('click', () => void runPreview());
    controls.appendChild(runBtn);
    card.appendChild(controls);

    const prompt = el('textarea', 'braid-rt-textarea');
    prompt.rows = 3;
    prompt.placeholder = tr.rtPreviewPromptPlaceholder;
    prompt.value = st.preview.prompt;
    prompt.setAttribute('data-routing-preview-prompt', 'true');
    prompt.addEventListener('input', () => {
      st.preview.prompt = prompt.value;
      invalidatePreview();
    });
    card.appendChild(prompt);

    if (st.preview.error) {
      const error = el('div', 'braid-set-warnbar', st.preview.error);
      error.setAttribute('role', 'alert');
      card.appendChild(error);
    }
    if (st.preview.result) {
      const result = st.preview.result;
      const resultBox = el('div', 'braid-rt-preview-result');
      resultBox.setAttribute('data-routing-preview-result', 'true');
      resultBox.setAttribute('data-preview-stale', String(Boolean(st.preview.stale)));
      const stale = el('div', 'braid-rt-hint', tr.rtPreviewStale);
      stale.setAttribute('data-routing-preview-stale', 'true');
      stale.hidden = !st.preview.stale;
      resultBox.appendChild(stale);
      resultBox.appendChild(
        el(
          'div',
          'braid-rt-preview-summary',
          `${result.decision || '-'} · ${result.effective_mode || result.mode || '-'} · ${
            result.source || st.preview.source
          }`
        )
      );
      resultBox.appendChild(el('div', 'braid-rt-hint', result.summary || ''));
      const budget = result.remaining_budget;
      resultBox.appendChild(
        el(
          'div',
          'braid-rt-preview-budget',
          `${tr.rtPreviewBudget}: ${budget === null || budget === undefined ? '-' : budget}`
        )
      );
      const rules = result.matched_rules || [];
      resultBox.appendChild(
        el('div', 'braid-rt-hint', tr.rtPreviewRules + ' · ' + (rules.join(', ') || '-'))
      );
      const order =
        result.attempts?.map(({ target, model, effort }) => {
          const detail = [model, effort].filter(Boolean).join(' · ');
          return detail ? target + ' (' + detail + ')' : target;
        }) ??
        result.attempt_order ??
        [];
      resultBox.appendChild(
        el('div', 'braid-rt-preview-order', `${tr.rtPreviewOrder}: ${order.join(' → ') || '-'}`)
      );
      const exclusions = Array.isArray(result.exclusions) ? result.exclusions : [];
      const chosen = result.evaluation?.recommended;
      if (chosen) {
        const fallback = result.evaluation.fallback;
        const route = fallback
          ? [...fallback.skipped.map((item) => item.target), chosen.target].join(' → ')
          : chosen.target;
        const label = fallback ? tr.rtFallback : tr.rtSelected;
        const why = el(
          'div',
          'braid-rt-hint',
          [label, route, ...(chosen.reasons || [])].join(' · ')
        );
        why.setAttribute('data-routing-selected', chosen.target);
        resultBox.appendChild(why);
      }
      if (exclusions.length) {
        const list = el('ul', 'braid-rt-preview-exclusions');
        for (const item of exclusions) {
          const remaining = item.cooled_until - Date.now();
          const cooldown =
            remaining > 0 ? ' · ' + tr.rtCooldownLeft(Math.ceil(remaining / 60000)) : '';
          list.appendChild(
            el(
              'li',
              '',
              `${item.target}: ${Array.isArray(item.reasons) ? item.reasons.join(', ') : '-'}` +
                cooldown
            )
          );
        }
        resultBox.appendChild(list);
      }
      card.appendChild(resultBox);
    }
    sec.appendChild(card);
    return sec;
  }

  function renderRuntimeCard(tr) {
    const sec = el('div', 'braid-set-section');
    const hdr = el('div', 'braid-set-group-hdr');
    hdr.appendChild(el('div', 'braid-set-group-title', tr.rtRuntimeTitle));
    hdr.appendChild(el('div', 'braid-set-group-desc', tr.rtRuntimeDesc));
    sec.appendChild(hdr);

    const card = el('div', 'braid-set-card braid-set-form');
    const topBar = el('div', 'braid-rt-runtime-bar');
    topBar.appendChild(
      el(
        'span',
        'braid-set-pill is-neutral',
        tr.rtCooldownCount(st.cooldowns.length, st.sessions.length)
      )
    );
    const actions = el('div', 'braid-rt-runtime-actions');
    const refBtn = el('button', 'braid-mini-btn', tr.rtRefreshBtn);
    refBtn.type = 'button';
    refBtn.disabled = st.loading;
    refBtn.setAttribute('data-action', 'routing-refresh');
    refBtn.addEventListener('click', () => void loadRouting(false));
    const resetAllBtn = el('button', 'braid-mini-btn', tr.rtResetAllBtn);
    resetAllBtn.type = 'button';
    resetAllBtn.disabled = st.resetting || (st.cooldowns.length === 0 && st.sessions.length === 0);
    resetAllBtn.setAttribute('data-action', 'routing-reset-all');
    resetAllBtn.addEventListener('click', () => void runReset({ all: true }));
    actions.appendChild(refBtn);
    actions.appendChild(resetAllBtn);
    topBar.appendChild(actions);
    card.appendChild(topBar);

    if (st.cooldowns.length === 0) {
      card.appendChild(el('div', 'braid-rt-hint', tr.rtNoCooldowns));
    } else {
      const list = el('div', 'braid-rt-list');
      for (const cd of st.cooldowns) {
        const row = el('div', 'braid-rt-list-row');
        row.setAttribute('data-cooldown-key', cd.key || `${cd.target}::${cd.model || ''}`);
        const info = el('div', 'braid-rt-list-info');
        info.appendChild(el('span', 'braid-mono', `${cd.target}::${cd.model || 'default'}`));
        const mins = Math.max(1, Math.ceil((Number(cd.cooled_until) - Date.now()) / 60_000));
        info.appendChild(el('span', 'braid-set-pill is-warn', tr.rtCooldownLeft(mins)));
        if (cd.last_reason) info.appendChild(el('span', 'braid-rt-reason', cd.last_reason));
        row.appendChild(info);
        const btn = el('button', 'braid-mini-btn', tr.rtResetOneBtn);
        btn.type = 'button';
        btn.disabled = st.resetting;
        btn.setAttribute('data-reset-target', cd.target);
        btn.addEventListener(
          'click',
          () => void runReset({ target: cd.target, model: cd.model || null })
        );
        row.appendChild(btn);
        list.appendChild(row);
      }
      card.appendChild(list);
    }

    if (st.sessions.length > 0) {
      const sList = el('div', 'braid-rt-list');
      for (const s of st.sessions) {
        const row = el('div', 'braid-rt-list-row');
        row.appendChild(el('span', 'braid-mono', s.session_key));
        row.appendChild(el('span', 'braid-set-pill is-neutral', `${s.count}/${st.maxPerSession}`));
        sList.appendChild(row);
      }
      card.appendChild(sList);
    }

    sec.appendChild(card);
    return sec;
  }

  function renderSnippetCard(tr) {
    const sec = el('div', 'braid-set-section');
    const hdr = el('div', 'braid-set-group-hdr');
    hdr.appendChild(el('div', 'braid-set-group-title', tr.rtSnippetTitle));
    hdr.appendChild(el('div', 'braid-set-group-desc', tr.rtSnippetDesc));
    sec.appendChild(hdr);

    const card = el('div', 'braid-set-card braid-set-form');
    const pre = el('pre', 'braid-rt-snippet', tr.rtHostRuleSnippet);
    card.appendChild(pre);
    const copyBtn = el('button', 'braid-mini-btn', tr.rtCopySnippetBtn);
    copyBtn.type = 'button';
    copyBtn.setAttribute('data-action', 'routing-copy-snippet');
    copyBtn.addEventListener('click', async () => {
      const ok = await copyTextSafe(tr.rtHostRuleSnippet);
      showBraidToast(ok ? tr.rtSnippetCopiedToast : tr.rtSnippetCopyFailed, ok ? 'ok' : 'error');
    });
    const row = el('div', 'braid-rt-snippet-actions');
    row.appendChild(copyBtn);
    card.appendChild(row);
    sec.appendChild(card);
    return sec;
  }

  function render() {
    if (st.destroyed) return;
    reorder.cancel();
    const focused = document.activeElement;
    const focusKey = (node) =>
      node?.dataset?.routingFocus ||
      node?.dataset?.routingMode ||
      node?.getAttribute?.('aria-label');
    const controlKey = focused && root.contains(focused) && focusKey(focused);
    const focusId = focused?.dataset?.orderId;
    const focusList = focused?.closest?.('[data-routing-list]')?.dataset.routingList;
    const tr = t();
    root.textContent = '';

    const hdr = el('header', `braid-set-hdr${embedded ? ' is-embedded' : ''}`);
    const brand = el('div', 'braid-set-brand');
    if (!embedded) brand.appendChild(svgNode(ROUTE_GLYPH_SVG));
    const titleWrap = el('div', '');
    titleWrap.appendChild(el('h1', 'braid-set-title', tr.wbNavRouting));
    titleWrap.appendChild(el('div', 'braid-set-sub', tr.rtSubtitle));
    brand.appendChild(titleWrap);
    hdr.appendChild(brand);

    const hdrActions = el('div', 'braid-set-hdr-actions');
    const discard = el('button', 'braid-mini-btn', tr.rtReload);
    discard.type = 'button';
    discard.setAttribute('data-action', 'routing-discard');
    discard.hidden = !st.dirty || st.saveError === tr.rtConflict;
    discard.disabled = st.saving || st.loading;
    discard.addEventListener('click', () => void loadRouting());
    hdrActions.appendChild(discard);
    const saveBtn = el('button', `braid-set-cta${st.dirty ? ' is-primary' : ''}`);
    saveBtn.type = 'button';
    saveBtn.disabled = st.saving || st.loading || Boolean(st.loadError || st.pendingSave);
    saveBtn.setAttribute('data-action', 'routing-save');
    saveBtn.textContent = st.saving ? tr.rtSavingBtn : tr.rtSaveBtn;
    saveBtn.addEventListener('click', () => void saveRouting());
    hdrActions.appendChild(saveBtn);

    if (typeof onClose === 'function') {
      const closeBtn = el('button', 'braid-ins-icon-btn');
      closeBtn.type = 'button';
      closeBtn.title = 'Close (Esc)';
      closeBtn.appendChild(svgNode(CLOSE_GLYPH_SVG));
      closeBtn.addEventListener('click', () => onClose());
      hdrActions.appendChild(closeBtn);
    }
    hdr.appendChild(hdrActions);
    root.appendChild(hdr);

    if (st.loadError || st.saveError) {
      const warn = el('div', 'braid-set-warnbar');
      warn.setAttribute('role', 'status');
      warn.appendChild(el('span', 'braid-set-warnbar-text', st.saveError || st.loadError));
      if (st.pendingSave && !st.loadError) {
        const retry = el('button', 'braid-mini-btn braid-set-warnbar-retry', tr.rtVerifyRetry);
        retry.type = 'button';
        retry.setAttribute('data-action', 'routing-verify');
        retry.disabled = st.saving;
        retry.addEventListener('click', () => void retryVerification());
        warn.appendChild(retry);
      } else if (st.loadError || st.saveError === tr.rtConflict) {
        const retry = el(
          'button',
          'braid-mini-btn braid-set-warnbar-retry',
          st.loadError ? tr.setLoadRetry : tr.rtReload
        );
        retry.type = 'button';
        retry.addEventListener('click', () => void loadRouting());
        warn.appendChild(retry);
      }
      root.appendChild(warn);
    }

    if (st.loadError) return;
    const body = el('div', 'braid-set-body braid-rt-body');
    if (st.loading) {
      body.appendChild(el('div', 'braid-rt-hint', tr.rtLoading));
    } else {
      body.appendChild(el('div', 'braid-rt-hint', tr.rtGlobalScope(st.configPath)));
      const changes = el('details', 'braid-rt-hint');
      changes.setAttribute('data-routing-changes', 'true');
      changes.appendChild(el('summary', '', tr.rtPendingChanges));
      changes.appendChild(el('pre', 'braid-mono'));
      body.appendChild(changes);
      if (st.overrides.length) {
        const info = el('details', 'braid-rt-hint');
        info.setAttribute('data-routing-overrides', 'true');
        info.appendChild(
          el('summary', '', tr.rtOverrides(st.effective.mode, st.effective.candidates.join(', ')))
        );
        for (const layer of st.overrides) {
          info.appendChild(el('div', '', layer.scope + ' · ' + layer.path));
          info.appendChild(el('pre', 'braid-mono', JSON.stringify(layer.routing, null, 2)));
        }
        body.appendChild(info);
      }
      body.appendChild(renderMasterSwitchCard(tr));
      body.appendChild(renderProfilesCard(tr));
      body.appendChild(renderModeCard(tr));
      body.appendChild(renderCandidatesCard(tr));
      body.appendChild(renderScenariosCard(tr));
      body.appendChild(renderGuardrailsCard(tr));
      body.appendChild(renderPreviewCard(tr));
      body.appendChild(renderRuntimeCard(tr));
      body.appendChild(renderSnippetCard(tr));
    }
    root.appendChild(body);
    updateChangeSummary();
    if (focusId && focusList) {
      const list = [...root.querySelectorAll('[data-routing-list]')].find(
        (node) => node.dataset.routingList === focusList
      );
      const handle =
        list &&
        [...list.querySelectorAll('[data-order-id]')].find(
          (node) => node.dataset.orderId === focusId && node.closest('[data-routing-list]') === list
        );
      handle?.focus();
    } else if (controlKey) {
      const buttons = [...root.querySelectorAll('button')];
      const next = buttons.find((button) => focusKey(button) === controlKey);
      (next?.disabled
        ? next.closest?.('[data-routing-candidate]')?.querySelector('.braid-rt-cand-toggle')
        : next
      )?.focus?.({ preventScroll: true });
    }
  }

  render();
  void loadRouting();

  return {
    reload: () => void loadRouting(),
    setLang(nextLang) {
      st.lang = nextLang === 'en' ? 'en' : 'zh';
      render();
    },
    destroy() {
      st.destroyed = true;
      reorder.cancel();
      container.textContent = '';
    },
  };
}

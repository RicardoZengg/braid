/* P1-08: shared lightweight single-task dispatch panel for AGY, DSH and Codex.
   DOM and model discovery are created only when the panel opens (lazyInit guard). */
const DISPATCH_DRAFTS_STORAGE_KEY = 'braid-board-dispatch-drafts';
const DISPATCH_TARGET_STORAGE_KEY = 'braid-board-dispatch-target';
const DISPATCH_DRAFT_MAX_ENTRIES = 30;
const DISPATCH_PRIMARY_TARGETS = ['agy', 'codex', 'dsh'];
const DISPATCH_TARGET_LABELS = {
  agy: 'AGY',
  codex: 'Codex',
  dsh: 'DSH',
  claude: 'Claude',
  grok: 'Grok',
};
const DISPATCH_TIMEOUT_OPTIONS = ['none', '15m', '30m', '1h'];
const dispatchDraftMemory = new Map();
let dispatchDraftsHydrated = false;
let dispatchRecentTargetCache = '';

function dispatchStorage() {
  try {
    if (typeof localStorage !== 'undefined' && localStorage) return localStorage;
  } catch {}
  try {
    if (typeof window !== 'undefined' && window.localStorage) return window.localStorage;
  } catch {}
  return null;
}

function hydrateDispatchDrafts() {
  if (dispatchDraftsHydrated) return;
  dispatchDraftsHydrated = true;
  const store = dispatchStorage();
  if (!store) return;
  try {
    const raw = store.getItem(DISPATCH_DRAFTS_STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
    for (const [key, value] of Object.entries(parsed)) {
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        dispatchDraftMemory.set(key, value);
      }
    }
  } catch {}
}

function dispatchDraftSlotKey(source, workspace, sessionId) {
  return JSON.stringify([
    String(source || 'workbench'),
    String(workspace || '').trim(),
    String(sessionId || '').trim(),
  ]);
}

function loadDispatchDraft(slotKey) {
  hydrateDispatchDrafts();
  return dispatchDraftMemory.get(slotKey) || null;
}

function persistDispatchDraftMap() {
  const store = dispatchStorage();
  if (!store) return;
  try {
    const entries = [...dispatchDraftMemory.entries()]
      .sort((a, b) => Number(b[1]?.updatedAt || 0) - Number(a[1]?.updatedAt || 0))
      .slice(0, DISPATCH_DRAFT_MAX_ENTRIES);
    store.setItem(DISPATCH_DRAFTS_STORAGE_KEY, JSON.stringify(Object.fromEntries(entries)));
  } catch {}
}

function saveDispatchDraft(slotKey, record) {
  if (!slotKey) return;
  hydrateDispatchDrafts();
  dispatchDraftMemory.set(slotKey, Object.assign({}, record, { updatedAt: Date.now() }));
  persistDispatchDraftMap();
}

function clearDispatchDraft(slotKey) {
  if (!slotKey) return;
  hydrateDispatchDrafts();
  dispatchDraftMemory.delete(slotKey);
  persistDispatchDraftMap();
}

function readRecentDispatchTarget() {
  if (dispatchRecentTargetCache) return dispatchRecentTargetCache;
  try {
    const value = dispatchStorage()?.getItem(DISPATCH_TARGET_STORAGE_KEY) || '';
    if (AGENT_IDS.includes(value)) dispatchRecentTargetCache = value;
  } catch {}
  return dispatchRecentTargetCache;
}

function rememberDispatchTarget(targetId) {
  if (!AGENT_IDS.includes(targetId)) return;
  dispatchRecentTargetCache = targetId;
  try {
    dispatchStorage()?.setItem(DISPATCH_TARGET_STORAGE_KEY, targetId);
  } catch {}
}

function normalizeDispatchPath(value) {
  return String(value || '')
    .trim()
    .replace(/\\/gu, '/')
    .replace(/\/+$/u, '');
}

function sameDispatchWorkspace(a, b) {
  const left = normalizeDispatchPath(a);
  const right = normalizeDispatchPath(b);
  if (!left || !right) return false;
  if (/^[a-z]:\//iu.test(left) || /^[a-z]:\//iu.test(right)) {
    return left.toLowerCase() === right.toLowerCase();
  }
  return left === right;
}

function createDispatchDraftProxy(data, onChange) {
  return {
    get model() {
      return data.model || '';
    },
    set model(value) {
      data.model = typeof value === 'string' ? value : '';
      if (typeof onChange === 'function') onChange('model');
    },
    get effort() {
      return data.effort || '';
    },
    set effort(value) {
      data.effort = typeof value === 'string' ? value : '';
      if (typeof onChange === 'function') onChange('effort');
    },
  };
}

function normalizeDispatchDraft(raw, defaults) {
  const out = Object.assign({}, defaults);
  if (!raw || typeof raw !== 'object') return out;
  if (typeof raw.prompt === 'string') out.prompt = raw.prompt;
  if (typeof raw.target === 'string' && AGENT_IDS.includes(raw.target)) out.target = raw.target;
  if (typeof raw.model === 'string') out.model = raw.model;
  if (typeof raw.effort === 'string') out.effort = raw.effort;
  if (typeof raw.readonly === 'boolean') out.readonly = raw.readonly;
  if (typeof raw.worktree === 'boolean') out.worktree = raw.worktree;
  if (typeof raw.cwd === 'string') out.cwd = raw.cwd;
  if (typeof raw.timeout === 'string' && raw.timeout) out.timeout = raw.timeout;
  if (typeof raw.verifyCmd === 'string') out.verifyCmd = raw.verifyCmd;
  if (typeof raw.raw === 'boolean') out.raw = raw.raw;
  if (typeof raw.advancedOpen === 'boolean') out.advancedOpen = raw.advancedOpen;
  return out;
}

function pickDispatchTarget(enabled, saved, settingsTargets, uiPrefs) {
  const visible = visibleAgentIds(uiPrefs, MODEL_ORDER);
  const isEnabled = (id) => enabled[id] !== false;
  const isInstalled = (id) => {
    if (!settingsTargets || typeof settingsTargets !== 'object') return true;
    const info = settingsTargets[id];
    return !info || info.installed !== false;
  };
  if (saved && visible.includes(saved) && isEnabled(saved) && isInstalled(saved)) return saved;
  const enabledIds = visible.filter(isEnabled);
  if (settingsTargets && typeof settingsTargets === 'object') {
    const installed = enabledIds.find((id) => isInstalled(id));
    if (installed) return installed;
  }
  if (enabledIds.length) return enabledIds[0];
  return DEFAULT_TARGET_ID;
}

function dispatchWorkspaceLabel(workspace, given) {
  const label =
    typeof given === 'string'
      ? given.trim()
      : given && typeof given === 'object'
        ? String(given.name || '').trim()
        : '';
  return label || projectShortName(workspace) || formatWorkspaceLabel(workspace);
}

function openDispatchPanel(options) {
  const opts = options || {};
  if (typeof document === 'undefined' || !document.body) return null;
  const adapter = opts.adapter || null;
  const lang = opts.lang === 'en' || opts.lang === 'zh' ? opts.lang : readSavedLang();
  const tr = () => I18N[lang] || I18N.en;
  if (!adapter || typeof adapter.sendJob !== 'function') {
    showBraidToast(tr().wbDispatchNotReady, 'info');
    return false;
  }
  const host = opts.host || adapter.host || 'agy';
  const source = opts.source === 'sidebar' ? 'sidebar' : 'workbench';
  const trigger = opts.trigger || (typeof document !== 'undefined' ? document.activeElement : null);
  const enabledAgents = Object.assign(defaultEnabledAgents(), opts.enabledAgents || {});
  let sessionId = typeof opts.sessionId === 'string' ? opts.sessionId.trim() : '';
  let currentWorkspace = String(opts.workspace || '').trim();
  let currentTrajectoryId = typeof opts.trajectoryId === 'string' ? opts.trajectoryId.trim() : '';
  let defaultReadonly = opts.defaultReadonly === true;
  let defaultTimeout = opts.defaultTimeout || 'none';
  let settingsTargets = null;
  let uiPrefs = Object.assign({ showSecondaryAgents: false }, opts.uiPrefs || {});
  const workspaces = [];
  if (currentWorkspace) {
    workspaces.push({
      workspace: currentWorkspace,
      label: dispatchWorkspaceLabel(currentWorkspace, opts.projectName),
      trajectoryId: currentTrajectoryId,
    });
  }

  const initialSlotKey = dispatchDraftSlotKey(source, currentWorkspace, sessionId);
  const storedDraft = loadDispatchDraft(initialSlotKey);
  const restoredFromDraft = Boolean(storedDraft);
  let draftRestoredFromStorage = restoredFromDraft;
  const initialDefaults = {
    target: pickDispatchTarget(enabledAgents, readRecentDispatchTarget(), null, uiPrefs),
    readonly: defaultReadonly,
    timeout: defaultTimeout,
  };
  let draftData = storedDraft
    ? normalizeDispatchDraft(storedDraft, initialDefaults)
    : Object.assign({}, initialDefaults, {
        prompt: '',
        model: '',
        effort: '',
        worktree: false,
        cwd: '',
        verifyCmd: '',
        raw: false,
        advancedOpen: false,
      });
  let modelsData = null;
  let modelsFailed = false;
  let pickerDestroy = null;
  let closed = false;
  let submitting = false;
  let moreOpen = false;
  let moreBtnEl = null;
  let moreMenuEl = null;
  const targetButtons = new Map();
  let targetSig = '';
  let userTouchedTarget = false;
  let userTouchedReadonly = false;
  let userTouchedTimeout = false;

  const overlay = el('div', 'braid-dispatch-overlay');
  overlay.setAttribute('data-dispatch-root', 'true');
  overlay.setAttribute('data-dispatch-source', source);
  overlay.setAttribute('data-braid-host', host);
  overlay.setAttribute('data-braid-palette', readSavedPalette());
  const dialog = el('div', 'braid-dispatch-dialog');
  dialog.tabIndex = -1;
  dialog.setAttribute('role', 'dialog');
  dialog.setAttribute('aria-modal', 'true');
  dialog.setAttribute('aria-labelledby', 'braid-dispatch-title');
  overlay.appendChild(dialog);

  const head = el('div', 'braid-dispatch-head');
  const title = el('div', 'braid-dispatch-title', tr().dispatchTitle);
  title.id = 'braid-dispatch-title';
  title.setAttribute('data-dispatch-title', '');
  const closeBtn = el('button', 'braid-dispatch-close', '×');
  closeBtn.type = 'button';
  closeBtn.setAttribute('data-action', 'dispatch-close');
  closeBtn.setAttribute('aria-label', tr().dispatchClose);
  closeBtn.title = tr().dispatchClose;
  head.append(title, closeBtn);

  const targetSection = el('div', 'braid-dispatch-field');
  targetSection.appendChild(el('div', 'braid-dispatch-label', tr().dispatchTargetLabel));
  const targetRow = el('div', 'braid-dispatch-target-row');
  targetSection.appendChild(targetRow);
  const targetNotice = el('div', 'braid-dispatch-target-notice');
  targetNotice.setAttribute('data-dispatch-target-notice', '');
  targetNotice.setAttribute('role', 'status');
  targetNotice.hidden = true;
  targetSection.appendChild(targetNotice);

  const modelSection = el('div', 'braid-dispatch-field');
  modelSection.appendChild(el('div', 'braid-dispatch-label', tr().dispatchModelLabel));
  const modelHost = el('div', 'braid-dispatch-model');
  modelHost.setAttribute('data-dispatch-model-host', '');
  const defaultHintEl = el('div', 'braid-dispatch-hint');
  defaultHintEl.setAttribute('data-dispatch-default-hint', '');
  modelSection.append(modelHost, defaultHintEl);

  const workspaceSection = el('div', 'braid-dispatch-field');
  workspaceSection.appendChild(el('div', 'braid-dispatch-label', tr().dispatchWorkspaceLabel));
  const workspaceHost = el('div', 'braid-dispatch-workspace-host');
  const sessionHintEl = el('div', 'braid-dispatch-session-hint');
  sessionHintEl.setAttribute('data-dispatch-session-hint', '');
  sessionHintEl.hidden = !(source === 'sidebar' && sessionId);
  if (source === 'sidebar' && sessionId) {
    const shortId = sessionId.length > 16 ? `${sessionId.slice(0, 12)}…` : sessionId;
    sessionHintEl.textContent = tr().dispatchSessionHint(shortId);
    sessionHintEl.title = tr().dispatchSessionHint(sessionId);
    sessionHintEl.dataset.sessionId = sessionId;
  }
  workspaceSection.append(workspaceHost, sessionHintEl);

  const promptSection = el('div', 'braid-dispatch-field');
  promptSection.appendChild(el('div', 'braid-dispatch-label', tr().dispatchPromptLabel));
  const promptInput = el('textarea', 'braid-dispatch-prompt');
  promptInput.setAttribute('data-dispatch-prompt', '');
  promptInput.rows = 6;
  promptInput.placeholder = tr().dispatchPromptPlaceholder;
  promptInput.value = draftData.prompt || '';
  promptSection.appendChild(promptInput);

  const optionsSection = el('div', 'braid-dispatch-field');
  const optionsRow = el('div', 'braid-dispatch-options');
  const readonlyLabel = el('label', 'braid-dispatch-check');
  const readonlyInput = el('input', 'braid-dispatch-checkbox');
  readonlyInput.type = 'checkbox';
  readonlyInput.setAttribute('data-dispatch-readonly', '');
  readonlyInput.checked = Boolean(draftData.readonly);
  readonlyLabel.append(readonlyInput, el('span', '', tr().dispatchReadonlyLabel));
  const worktreeLabel = el('label', 'braid-dispatch-check');
  worktreeLabel.title = tr().dispatchWorktreeHint;
  const worktreeInput = el('input', 'braid-dispatch-checkbox');
  worktreeInput.type = 'checkbox';
  worktreeInput.setAttribute('data-dispatch-worktree', '');
  worktreeInput.checked = Boolean(draftData.worktree);
  worktreeLabel.append(worktreeInput, el('span', '', tr().dispatchWorktreeLabel));
  optionsRow.append(readonlyLabel, worktreeLabel);

  const advancedToggle = el('button', 'braid-dispatch-advanced-toggle');
  advancedToggle.type = 'button';
  advancedToggle.setAttribute('data-action', 'dispatch-toggle-advanced');
  advancedToggle.setAttribute('aria-expanded', 'false');

  const advancedBox = el('div', 'braid-dispatch-advanced');
  advancedBox.setAttribute('data-dispatch-advanced', '');
  const cwdInput = el('input', 'braid-dispatch-input braid-mono');
  cwdInput.type = 'text';
  cwdInput.setAttribute('data-dispatch-cwd', '');
  cwdInput.placeholder = tr().dispatchCwdPlaceholder;
  cwdInput.value = draftData.cwd || '';
  const timeoutSelect = el('select', 'braid-dispatch-select');
  timeoutSelect.setAttribute('data-dispatch-timeout', '');
  const timeoutValues = [];
  function addTimeoutOption(value) {
    const raw = String(value || '').trim();
    if (!raw || timeoutValues.includes(raw)) return;
    timeoutValues.push(raw);
    const option = el('option', '', raw === 'none' ? tr().dispatchTimeoutDefault : raw);
    option.value = raw;
    timeoutSelect.appendChild(option);
  }
  for (const value of DISPATCH_TIMEOUT_OPTIONS) addTimeoutOption(value);
  if (draftData.timeout) addTimeoutOption(draftData.timeout);
  timeoutSelect.value = draftData.timeout || 'none';
  const verifyInput = el('input', 'braid-dispatch-input braid-mono');
  verifyInput.type = 'text';
  verifyInput.setAttribute('data-dispatch-verify', '');
  verifyInput.placeholder = tr().dispatchVerifyPlaceholder;
  verifyInput.value = draftData.verifyCmd || '';
  const rawLabel = el('label', 'braid-dispatch-check');
  rawLabel.title = tr().dispatchRawHint;
  const rawInput = el('input', 'braid-dispatch-checkbox');
  rawInput.type = 'checkbox';
  rawInput.setAttribute('data-dispatch-raw', '');
  rawInput.checked = Boolean(draftData.raw);
  rawLabel.append(rawInput, el('span', '', tr().dispatchRawLabel));
  const subfield = (labelText, control) => {
    const box = el('label', 'braid-dispatch-subfield');
    box.appendChild(el('span', 'braid-dispatch-sublabel', labelText));
    box.appendChild(control);
    return box;
  };
  advancedBox.append(
    subfield(tr().dispatchCwdLabel, cwdInput),
    subfield(tr().dispatchTimeoutLabel, timeoutSelect),
    subfield(tr().dispatchVerifyLabel, verifyInput),
    rawLabel
  );
  advancedBox.hidden = !draftData.advancedOpen;
  advancedToggle.setAttribute('aria-expanded', String(Boolean(draftData.advancedOpen)));
  advancedToggle.textContent = `${draftData.advancedOpen ? '▾' : '▸'} ${tr().dispatchAdvancedLabel}`;
  optionsSection.append(optionsRow, advancedToggle, advancedBox);

  const errorBox = el('div', 'braid-dispatch-error');
  errorBox.setAttribute('data-dispatch-error', '');
  errorBox.setAttribute('role', 'alert');
  errorBox.hidden = true;
  const summaryEl = el('div', 'braid-dispatch-summary');
  summaryEl.setAttribute('data-dispatch-summary', '');
  summaryEl.setAttribute('aria-live', 'polite');
  const actions = el('div', 'braid-dispatch-actions');
  const cancelBtn = el('button', 'braid-btn-secondary', tr().dispatchCancel);
  cancelBtn.type = 'button';
  cancelBtn.setAttribute('data-action', 'dispatch-cancel');
  cancelBtn.setAttribute('data-dispatch-cancel', '');
  const submitBtn = el('button', 'braid-btn-primary', tr().dispatchSubmit);
  submitBtn.type = 'button';
  submitBtn.setAttribute('data-action', 'dispatch-submit');
  submitBtn.setAttribute('data-dispatch-submit', '');
  actions.append(cancelBtn, submitBtn);

  dialog.append(
    head,
    targetSection,
    modelSection,
    workspaceSection,
    promptSection,
    optionsSection,
    errorBox,
    summaryEl,
    actions
  );

  function slotKey() {
    return dispatchDraftSlotKey(source, currentWorkspace, sessionId);
  }

  function isOverride(value) {
    return typeof value === 'string' && Boolean(value.trim()) && value !== 'inherit';
  }

  function resolveEffective(targetId) {
    const eff = modelsData && modelsData.effective && modelsData.effective[targetId];
    const send = (eff && eff.send) || {};
    const defaults = (modelsData && modelsData.defaults && modelsData.defaults[targetId]) || {};
    const model = send.model || send.baseModel || defaults.model || '';
    const effort = send.effort || defaults.effort || '';
    return {
      model: isOverride(model) ? model : '',
      effort: isOverride(effort) ? effort : '',
      modelSource: send.modelSource || '',
      effortSource: send.effortSource || '',
    };
  }

  function renderDefaultHint() {
    const targetId = draftData.target;
    const def = resolveEffective(targetId);
    const parts = [];
    if (def.model) parts.push(def.model);
    if (def.effort) parts.push(formatEffortLabel(def.effort));
    let text;
    if (parts.length) {
      const sourceKey = def.modelSource || def.effortSource || '';
      const sourceLabel =
        sourceKey && typeof tr().modelScope === 'function' ? tr().modelScope(sourceKey) : '';
      text = tr().dispatchDefaultHint(parts.join(' · '), sourceLabel);
    } else if (modelsData || modelsFailed) {
      text = tr().dispatchDefaultHintFailed;
    } else {
      text = tr().dispatchDefaultHintLoading;
    }
    defaultHintEl.textContent = text;
    defaultHintEl.dataset.override = String(
      isOverride(draftData.model) || isOverride(draftData.effort)
    );
  }

  function renderSummary() {
    const trNow = tr();
    const targetId = draftData.target;
    const targetLabel = DISPATCH_TARGET_LABELS[targetId] || targetId;
    const def = resolveEffective(targetId);
    const modelLabel = isOverride(draftData.model)
      ? draftData.model.trim()
      : def.model
        ? def.model
        : trNow.dispatchDefaultModel;
    const effortLabel = isOverride(draftData.effort)
      ? formatEffortLabel(draftData.effort)
      : def.effort
        ? formatEffortLabel(def.effort)
        : trNow.dispatchDefaultEffort;
    const permLabel = draftData.readonly ? trNow.dispatchReadonly : trNow.dispatchWritable;
    const dirRaw = String(draftData.cwd || '').trim() || String(currentWorkspace || '').trim();
    const dirLabel = dirRaw || trNow.dispatchNoWorkspace;
    const parts = [targetLabel, modelLabel, effortLabel, permLabel, dirLabel];
    if (draftData.worktree) parts.push(trNow.dispatchWorktree);
    summaryEl.textContent = parts.join(' · ');
    summaryEl.title = summaryEl.textContent;
    summaryEl.dataset.target = targetId;
    summaryEl.dataset.readonly = String(Boolean(draftData.readonly));
    summaryEl.dataset.worktree = String(Boolean(draftData.worktree));
    renderTargetState();
  }

  function syncMoreState() {
    if (moreBtnEl) {
      moreBtnEl.setAttribute('aria-expanded', String(moreOpen));
      moreBtnEl.textContent = `${tr().dispatchMoreTargets} ${moreOpen ? '▴' : '▾'}`;
    }
    if (moreMenuEl) moreMenuEl.hidden = !moreOpen;
  }

  function syncTargetSelection() {
    for (const [id, btn] of targetButtons) {
      const selected = id === draftData.target;
      btn.setAttribute('aria-pressed', String(selected));
      if (selected) btn.classList.add('is-selected');
      else btn.classList.remove('is-selected');
    }
    syncMoreState();
  }

  function targetBlockState() {
    const targetId = draftData.target;
    const name = DISPATCH_TARGET_LABELS[targetId] || targetId;
    if (!visibleAgentIds(uiPrefs, MODEL_ORDER).includes(targetId)) {
      return { blocked: true, kind: 'hidden', name };
    }
    const info = settingsTargets ? settingsTargets[targetId] : null;
    if (enabledAgents[targetId] === false || Boolean(info && info.installed === false)) {
      return { blocked: true, kind: 'unavailable', name };
    }
    return { blocked: false, kind: '', name };
  }

  function renderTargetState() {
    const stateNow = targetBlockState();
    if (stateNow.blocked) {
      targetNotice.hidden = false;
      targetNotice.dataset.reason = stateNow.kind;
      targetNotice.textContent =
        stateNow.kind === 'hidden'
          ? tr().dispatchTargetHiddenHint(stateNow.name)
          : tr().dispatchTargetUnavailableHint(stateNow.name);
      targetNotice.title = tr().dispatchTargetBlocked;
    } else {
      targetNotice.hidden = true;
      targetNotice.dataset.reason = '';
      targetNotice.textContent = '';
      targetNotice.title = '';
    }
    submitBtn.disabled = submitting || stateNow.blocked;
    submitBtn.title = stateNow.blocked ? tr().dispatchTargetBlocked : '';
  }

  function targetLists() {
    const visible = visibleAgentIds(uiPrefs, MODEL_ORDER);
    const primaryVisible = visible.filter((id) => DISPATCH_PRIMARY_TARGETS.includes(id));
    const primaryEnabled = primaryVisible.filter((id) => enabledAgents[id] !== false);
    const primaryList = primaryEnabled.length ? primaryEnabled : primaryVisible;
    const remaining = visible.filter((id) => !primaryList.includes(id));
    return { primaryList, remaining };
  }

  function targetSignature() {
    const { primaryList, remaining } = targetLists();
    const visibleSig = primaryList
      .concat(remaining)
      .map((id) => {
        const enabled = enabledAgents[id] !== false;
        const installed = !settingsTargets || settingsTargets[id]?.installed !== false;
        return `${enabled ? '1' : '0'}${installed ? '1' : '0'}`;
      })
      .join('');
    return `${primaryList.join(',')}|${remaining.join(',')}|${visibleSig}`;
  }

  function ensureTargetsRendered() {
    if (targetButtons.size > 0 && targetSig === targetSignature()) {
      syncTargetSelection();
      return;
    }
    renderTargets();
  }

  function renderTargets() {
    const trNow = tr();
    targetRow.textContent = '';
    targetButtons.clear();
    targetSig = targetSignature();
    moreBtnEl = null;
    moreMenuEl = null;
    const current = draftData.target;
    const { primaryList, remaining } = targetLists();
    const pills = el('div', 'braid-dispatch-targets');
    const makePill = (id) => {
      const enabled = enabledAgents[id] !== false;
      const installed = !settingsTargets || settingsTargets[id]?.installed !== false;
      const available = enabled && installed;
      const btn = el('button', 'braid-dispatch-target');
      btn.type = 'button';
      btn.setAttribute('data-dispatch-target', id);
      btn.setAttribute('data-enabled', String(available));
      btn.setAttribute('aria-pressed', String(id === current));
      btn.textContent = DISPATCH_TARGET_LABELS[id] || id;
      if (id === current) btn.classList.add('is-selected');
      if (!available) {
        btn.disabled = true;
        btn.title = !enabled
          ? trNow.dispatchDisabled
          : trNow.dispatchTargetUnavailableHint(DISPATCH_TARGET_LABELS[id] || id);
      } else {
        btn.addEventListener('click', () => selectTarget(id));
      }
      targetButtons.set(id, btn);
      return btn;
    };
    for (const id of primaryList) {
      pills.appendChild(makePill(id));
    }
    if (remaining.length) {
      const moreWrap = el('div', 'braid-dispatch-more-wrap');
      const moreBtn = el('button', 'braid-dispatch-more');
      moreBtnEl = moreBtn;
      moreBtn.type = 'button';
      moreBtn.setAttribute('data-action', 'dispatch-more-targets');
      moreBtn.setAttribute('aria-expanded', String(moreOpen));
      moreBtn.textContent = `${trNow.dispatchMoreTargets} ${moreOpen ? '▴' : '▾'}`;
      moreBtn.addEventListener('click', () => {
        moreOpen = !moreOpen;
        syncMoreState();
      });
      moreWrap.appendChild(moreBtn);
      const menu = el('div', 'braid-dispatch-more-menu');
      moreMenuEl = menu;
      menu.setAttribute('data-dispatch-more-menu', '');
      menu.hidden = !moreOpen;
      for (const id of remaining) {
        const enabled = enabledAgents[id] !== false;
        const installed = !settingsTargets || settingsTargets[id]?.installed !== false;
        const available = enabled && installed;
        const item = el('button', 'braid-dispatch-more-item');
        item.type = 'button';
        item.setAttribute('data-dispatch-target', id);
        item.setAttribute('data-enabled', String(available));
        item.setAttribute('aria-pressed', String(id === current));
        const label = DISPATCH_TARGET_LABELS[id] || id;
        item.textContent = available ? label : `${label} · ${trNow.dispatchDisabled}`;
        targetButtons.set(id, item);
        if (!available) {
          item.disabled = true;
          item.title = !enabled
            ? trNow.dispatchDisabled
            : trNow.dispatchTargetUnavailableHint(label);
        } else {
          item.addEventListener('click', () => {
            moreOpen = false;
            selectTarget(id);
          });
        }
        menu.appendChild(item);
      }
      moreWrap.appendChild(menu);
      pills.appendChild(moreWrap);
    } else {
      moreOpen = false;
    }
    targetRow.appendChild(pills);
  }

  function destroyPicker() {
    if (pickerDestroy) {
      try {
        pickerDestroy();
      } catch {}
      pickerDestroy = null;
    }
    modelHost.textContent = '';
  }

  function mountPickerForTarget() {
    destroyPicker();
    modelsData = null;
    modelsFailed = false;
    const targetId = draftData.target;
    const draftProxy = createDispatchDraftProxy(draftData, () => {
      persistCurrentDraft();
      renderSummary();
      renderDefaultHint();
    });
    const pickerAdapter = {
      host: adapter.host || host,
      listModels: async (listOpts) => {
        if (!adapter || typeof adapter.listModels !== 'function') {
          modelsFailed = true;
          return { ok: false, targets: {}, defaults: {}, effective: {} };
        }
        try {
          const res = await adapter.listModels(listOpts);
          if (!closed) {
            if (res && res.ok !== false) {
              modelsData = res;
              modelsFailed = false;
            } else {
              modelsData = null;
              modelsFailed = true;
            }
            renderDefaultHint();
            renderSummary();
          }
          return res;
        } catch (err) {
          if (!closed) {
            modelsData = null;
            modelsFailed = true;
            renderDefaultHint();
            renderSummary();
          }
          throw err;
        }
      },
    };
    try {
      pickerDestroy = mountDispatchPicker(
        modelHost,
        pickerAdapter,
        targetId,
        draftProxy,
        lang,
        uiPrefs
      );
    } catch {
      pickerDestroy = null;
      modelHost.textContent = '';
    }
    renderDefaultHint();
    renderSummary();
  }

  function syncDraftFromControls() {
    draftData.prompt = String(promptInput.value || '');
    draftData.readonly = Boolean(readonlyInput.checked);
    draftData.worktree = Boolean(worktreeInput.checked);
    draftData.cwd = String(cwdInput.value || '');
    draftData.timeout = String(timeoutSelect.value || 'none');
    draftData.verifyCmd = String(verifyInput.value || '');
    draftData.raw = Boolean(rawInput.checked);
    draftData.advancedOpen = !advancedBox.hidden;
  }

  function persistCurrentDraft() {
    syncDraftFromControls();
    saveDispatchDraft(slotKey(), draftData);
  }

  function renderWorkspaceControl() {
    const trNow = tr();
    workspaceHost.textContent = '';
    const locked = source === 'sidebar' && Boolean(sessionId) && Boolean(currentWorkspace);
    if (workspaces.length > 0) {
      const select = el('select', 'braid-dispatch-select');
      select.setAttribute('data-dispatch-workspace', '');
      select.setAttribute('aria-label', trNow.dispatchWorkspaceLabel);
      if (locked) {
        select.disabled = true;
        select.classList.add('is-locked');
        select.setAttribute('data-dispatch-locked', 'true');
        select.title = trNow.dispatchWorkspaceLocked;
      }
      for (const item of workspaces) {
        const option = el(
          'option',
          '',
          `${dispatchWorkspaceLabel(item.workspace, item.label)} · ${item.workspace}`
        );
        option.value = item.workspace;
        select.appendChild(option);
      }
      select.value = currentWorkspace || workspaces[0].workspace;
      select.addEventListener('change', () => {
        if (select.disabled) return;
        const next = String(select.value || '').trim();
        if (next) switchWorkspace(next);
      });
      workspaceHost.appendChild(select);
      return;
    }
    const input = el('input', 'braid-dispatch-input braid-mono');
    input.type = 'text';
    input.setAttribute('data-dispatch-workspace', '');
    input.setAttribute('aria-label', trNow.dispatchWorkspaceLabel);
    input.placeholder = trNow.dispatchWorkspacePlaceholder;
    input.value = currentWorkspace;
    if (locked) {
      input.disabled = true;
      input.classList.add('is-locked');
      input.setAttribute('data-dispatch-locked', 'true');
    }
    bindImeInput(input, () => {
      if (input.disabled) return;
      const next = String(input.value || '').trim();
      if (next === currentWorkspace) return;
      currentWorkspace = next;
      renderSummary();
      persistCurrentDraft();
    });
    input.addEventListener('change', () => {
      if (input.disabled) return;
      const next = String(input.value || '').trim();
      if (next !== currentWorkspace) switchWorkspace(next);
    });
    workspaceHost.appendChild(input);
  }

  function ensureWorkspaceEntry(workspace, label, trajectoryId) {
    const value = String(workspace || '').trim();
    if (!value) return;
    const existing = workspaces.find((item) => sameDispatchWorkspace(item.workspace, value));
    if (existing) {
      if (trajectoryId && !existing.trajectoryId) existing.trajectoryId = trajectoryId;
      if (label && !existing.label) existing.label = label;
      return;
    }
    workspaces.push({
      workspace: value,
      label: dispatchWorkspaceLabel(value, label),
      trajectoryId: trajectoryId || '',
    });
  }

  function defaultsForSlot() {
    return {
      target: pickDispatchTarget(
        enabledAgents,
        readRecentDispatchTarget(),
        settingsTargets,
        uiPrefs
      ),
      readonly: defaultReadonly,
      timeout: defaultTimeout,
    };
  }

  function applyDraftToControls() {
    promptInput.value = draftData.prompt || '';
    readonlyInput.checked = Boolean(draftData.readonly);
    worktreeInput.checked = Boolean(draftData.worktree);
    cwdInput.value = draftData.cwd || '';
    if (draftData.timeout && !timeoutValues.includes(draftData.timeout)) {
      addTimeoutOption(draftData.timeout);
    }
    timeoutSelect.value = draftData.timeout || 'none';
    verifyInput.value = draftData.verifyCmd || '';
    rawInput.checked = Boolean(draftData.raw);
    advancedBox.hidden = !draftData.advancedOpen;
    advancedToggle.setAttribute('aria-expanded', String(Boolean(draftData.advancedOpen)));
    advancedToggle.textContent = `${draftData.advancedOpen ? '▾' : '▸'} ${tr().dispatchAdvancedLabel}`;
    ensureTargetsRendered();
    mountPickerForTarget();
    renderSummary();
    renderDefaultHint();
  }

  function selectTarget(nextTarget) {
    if (closed || !visibleAgentIds(uiPrefs, MODEL_ORDER).includes(nextTarget)) return;
    if (enabledAgents[nextTarget] === false) return;
    if (settingsTargets?.[nextTarget]?.installed === false) return;
    if (nextTarget === draftData.target) return;
    syncDraftFromControls();
    draftData.target = nextTarget;
    draftData.model = '';
    draftData.effort = '';
    userTouchedTarget = true;
    moreOpen = false;
    clearError();
    rememberDispatchTarget(nextTarget);
    if (targetButtons.has(nextTarget)) syncTargetSelection();
    else renderTargets();
    mountPickerForTarget();
    persistCurrentDraft();
    renderDefaultHint();
    renderSummary();
  }

  function switchWorkspace(nextWorkspace) {
    const next = String(nextWorkspace || '').trim();
    if (next === currentWorkspace) return;
    syncDraftFromControls();
    saveDispatchDraft(slotKey(), draftData);
    currentWorkspace = next;
    const entry = workspaces.find((item) =>
      sameDispatchWorkspace(item.workspace, currentWorkspace)
    );
    currentTrajectoryId = entry?.trajectoryId || '';
    const stored = loadDispatchDraft(slotKey());
    draftRestoredFromStorage = Boolean(stored);
    const defaults = defaultsForSlot();
    draftData = stored
      ? normalizeDispatchDraft(stored, defaults)
      : Object.assign({}, defaults, {
          prompt: '',
          model: '',
          effort: '',
          worktree: false,
          cwd: '',
          verifyCmd: '',
          raw: false,
          advancedOpen: false,
        });
    applyDraftToControls();
    persistCurrentDraft();
  }

  function showError(message) {
    errorBox.textContent = String(message || tr().dispatchSendFailed);
    errorBox.title = errorBox.textContent;
    errorBox.hidden = false;
    errorBox.dataset.tone = 'error';
  }

  function clearError() {
    errorBox.textContent = '';
    errorBox.hidden = true;
    errorBox.dataset.tone = '';
  }

  function setSubmittingUi(active) {
    submitBtn.disabled = Boolean(active) || targetBlockState().blocked;
    submitBtn.textContent = active ? tr().dispatchSubmitting : tr().dispatchSubmit;
  }

  function buildSendPayload(promptText, workspace) {
    const targetId = draftData.target;
    const payload = {
      workspace,
      to: targetId,
      prompt: promptText,
      readonly: Boolean(draftData.readonly),
    };
    if (isOverride(draftData.model)) payload.model = draftData.model.trim();
    if (isOverride(draftData.effort)) payload.effort = draftData.effort.trim();
    if (draftData.worktree) payload.worktree = true;
    if (draftData.raw) payload.raw = true;
    const cwd = String(draftData.cwd || '').trim();
    if (cwd) payload.cwd = cwd;
    const timeout = String(draftData.timeout || '').trim();
    if (timeout && (timeout !== defaultTimeout || userTouchedTimeout)) {
      payload.timeout = timeout;
    }
    const verifyCmd = String(draftData.verifyCmd || '').trim();
    if (verifyCmd) payload.verifyCmd = verifyCmd;
    if (source === 'workbench' && currentTrajectoryId) {
      payload.trajectoryId = currentTrajectoryId;
    }
    if (sessionId) payload.sessionId = sessionId;
    return payload;
  }

  async function submitPanel() {
    if (closed || submitting) return;
    const trNow = tr();
    if (targetBlockState().blocked) {
      showError(trNow.dispatchTargetBlocked);
      focusSafe(targetRow);
      return;
    }
    const promptText = String(promptInput.value || '').trim();
    if (!promptText) {
      showError(trNow.dispatchPromptRequired);
      focusSafe(promptInput);
      return;
    }
    const workspace = String(currentWorkspace || '').trim();
    if (!workspace) {
      showError(trNow.dispatchWorkspaceRequired);
      focusSafe(workspaceHost);
      return;
    }
    clearError();
    submitting = true;
    setSubmittingUi(true);
    syncDraftFromControls();
    const targetId = draftData.target;
    const submitSlotKey = slotKey();
    const payload = buildSendPayload(promptText, workspace);
    let res;
    try {
      res = await adapter.sendJob(payload);
    } catch (err) {
      if (closed) return;
      submitting = false;
      setSubmittingUi(false);
      showError((err && err.message) || trNow.dispatchSendFailed);
      return;
    }
    if (!res || res.ok === false || !res.job_id) {
      if (closed) return;
      submitting = false;
      setSubmittingUi(false);
      showError((res && (res.error || res.message)) || trNow.dispatchSendFailed);
      return;
    }
    submitting = false;
    clearDispatchDraft(submitSlotKey);
    rememberDispatchTarget(targetId);
    patchSharedUi({ lastDispatchAt: Date.now(), lastDispatchJobId: res.job_id });
    if (!closed) closePanel({ submitted: true });
    if (typeof opts.onDispatched === 'function') {
      try {
        const out = opts.onDispatched(res);
        if (out && typeof out.catch === 'function') out.catch(() => {});
      } catch {}
    }
  }

  function onKeyDown(ev) {
    if (closed || !ev) return;
    if (ev.key === 'Escape') {
      if (ev.isComposing) return;
      if (typeof ev.preventDefault === 'function') ev.preventDefault();
      if (typeof ev.stopPropagation === 'function') ev.stopPropagation();
      closePanel();
      return;
    }
    if (ev.key === 'Enter' && (ev.ctrlKey || ev.metaKey)) {
      if (ev.isComposing) return;
      if (typeof ev.preventDefault === 'function') ev.preventDefault();
      if (typeof ev.stopPropagation === 'function') ev.stopPropagation();
      void submitPanel();
    }
  }

  function closePanel(closeOpts) {
    if (closed) return;
    const submitted = Boolean(closeOpts && closeOpts.submitted);
    closed = true;
    if (!submitted) persistCurrentDraft();
    if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
      document.removeEventListener('keydown', onKeyDown);
    }
    destroyPicker();
    if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
    else if (typeof overlay.remove === 'function') overlay.remove();
    focusSafe(trigger);
    if (typeof opts.onClose === 'function') {
      try {
        opts.onClose();
      } catch {}
    }
  }

  function loadWorkspaces() {
    if (!adapter || typeof adapter.listTrajectories !== 'function') {
      renderWorkspaceControl();
      return;
    }
    Promise.resolve()
      .then(() => adapter.listTrajectories())
      .then((res) => {
        if (closed) return;
        const rows =
          res && res.ok !== false && Array.isArray(res.trajectories)
            ? res.trajectories
            : Array.isArray(res)
              ? res
              : [];
        if (currentWorkspace) {
          ensureWorkspaceEntry(currentWorkspace, opts.projectName || '', currentTrajectoryId);
        }
        for (const row of rows) {
          const ws = String(row?.workspace_root || row?.workspace || '').trim();
          if (!ws) continue;
          ensureWorkspaceEntry(ws, row.project?.name || '', row.id || '');
        }
        let inferred = false;
        if (!currentWorkspace && workspaces.length > 0) {
          currentWorkspace = workspaces[0].workspace;
          currentTrajectoryId = workspaces[0].trajectoryId || '';
          inferred = true;
        }
        renderWorkspaceControl();
        if (inferred) {
          const stored = loadDispatchDraft(slotKey());
          draftRestoredFromStorage = Boolean(stored);
          if (stored) {
            draftData = normalizeDispatchDraft(stored, defaultsForSlot());
            applyDraftToControls();
          } else {
            renderSummary();
            renderDefaultHint();
          }
        } else {
          renderSummary();
        }
      })
      .catch(() => {
        if (!closed) renderWorkspaceControl();
      });
  }

  function loadSettings() {
    if (!adapter || typeof adapter.getSettings !== 'function') return;
    Promise.resolve()
      .then(() => adapter.getSettings({ includeTargets: true }))
      .then((res) => {
        if (closed || !res || res.ok === false) return;
        if (res.enabled_agents && typeof res.enabled_agents === 'object') {
          for (const id of AGENT_IDS) {
            if (res.enabled_agents[id] !== undefined) {
              enabledAgents[id] = res.enabled_agents[id] !== false;
            }
          }
        }
        if (res.targets && typeof res.targets === 'object') settingsTargets = res.targets;
        const config = res.config || {};
        if (config.ui && typeof config.ui === 'object') {
          Object.assign(uiPrefs, config.ui);
        }
        if (
          !restoredFromDraft &&
          !userTouchedReadonly &&
          typeof config.defaultReadonly === 'boolean'
        ) {
          defaultReadonly = config.defaultReadonly;
          draftData.readonly = defaultReadonly;
          readonlyInput.checked = defaultReadonly;
        }
        if (
          !restoredFromDraft &&
          !userTouchedTimeout &&
          config.timeouts &&
          typeof config.timeouts.send === 'string' &&
          config.timeouts.send.trim()
        ) {
          defaultTimeout = config.timeouts.send.trim();
          if (!timeoutValues.includes(defaultTimeout)) addTimeoutOption(defaultTimeout);
          draftData.timeout = defaultTimeout;
          timeoutSelect.value = defaultTimeout;
        }
        if (!userTouchedTarget && !draftRestoredFromStorage && targetBlockState().blocked) {
          const nextTarget = pickDispatchTarget(enabledAgents, null, settingsTargets, uiPrefs);
          if (nextTarget !== draftData.target) {
            draftData.target = nextTarget;
            draftData.model = '';
            draftData.effort = '';
            mountPickerForTarget();
          }
        }
        ensureTargetsRendered();
        renderDefaultHint();
        renderSummary();
        if (!closed) persistCurrentDraft();
      })
      .catch(() => {});
  }

  bindImeInput(promptInput, () => {
    draftData.prompt = String(promptInput.value || '');
    persistCurrentDraft();
    renderSummary();
  });
  promptInput.addEventListener('keydown', onKeyDown);
  readonlyInput.addEventListener('change', () => {
    userTouchedReadonly = true;
    draftData.readonly = Boolean(readonlyInput.checked);
    persistCurrentDraft();
    renderSummary();
  });
  worktreeInput.addEventListener('change', () => {
    draftData.worktree = Boolean(worktreeInput.checked);
    persistCurrentDraft();
    renderSummary();
  });
  advancedToggle.addEventListener('click', () => {
    draftData.advancedOpen = !draftData.advancedOpen;
    advancedBox.hidden = !draftData.advancedOpen;
    advancedToggle.setAttribute('aria-expanded', String(draftData.advancedOpen));
    advancedToggle.textContent = `${draftData.advancedOpen ? '▾' : '▸'} ${tr().dispatchAdvancedLabel}`;
    persistCurrentDraft();
  });
  bindImeInput(cwdInput, () => {
    draftData.cwd = String(cwdInput.value || '');
    persistCurrentDraft();
    renderSummary();
  });
  timeoutSelect.addEventListener('change', () => {
    userTouchedTimeout = true;
    draftData.timeout = String(timeoutSelect.value || 'none');
    persistCurrentDraft();
  });
  bindImeInput(verifyInput, () => {
    draftData.verifyCmd = String(verifyInput.value || '');
    persistCurrentDraft();
  });
  rawInput.addEventListener('change', () => {
    draftData.raw = Boolean(rawInput.checked);
    persistCurrentDraft();
  });
  closeBtn.addEventListener('click', () => closePanel());
  cancelBtn.addEventListener('click', () => closePanel());
  submitBtn.addEventListener('click', () => void submitPanel());
  overlay.addEventListener('click', (ev) => {
    if (ev && ev.target === overlay) closePanel();
  });
  overlay.addEventListener('keydown', onKeyDown);
  if (typeof document.addEventListener === 'function') {
    document.addEventListener('keydown', onKeyDown);
  }

  renderWorkspaceControl();
  applyDraftToControls();
  document.body.appendChild(overlay);
  focusSafe(promptInput);
  loadSettings();
  loadWorkspaces();

  return {
    close: () => closePanel(),
    destroy: () => closePanel(),
    isOpen: () => !closed,
    element: overlay,
  };
}

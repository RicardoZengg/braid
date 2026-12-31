/* global window, document, BraidBoard */
// MCP Apps 的 iframe 脚本，作为内联资源交付。与 DSH / AGY 共用看板和可见性轮询。
const surface = document.body.dataset.surface;
const board = document.getElementById('board');
const notice = document.getElementById('notice');
const pending = new Map();
let nextId = 0;
let instance;
let disposed = false;
let zh = navigator.language.startsWith('zh');

function post(message) {
  window.parent.postMessage({ jsonrpc: '2.0', ...message }, '*');
}

function request(method, params) {
  if (disposed) return Promise.reject(new Error('Braid closed'));
  const id = ++nextId;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => {
        pending.delete(id);
        reject(
          new Error(
            zh
              ? '连接超时，请刷新并核实任务状态。'
              : 'Connection timed out. Refresh to check task status.'
          )
        );
      },
      BraidBoard.controlTimeoutMs?.(params?.arguments?.action, params?.arguments?.payload) ?? 30000
    );
    pending.set(id, { resolve, reject, timer });
    post({ id, method, params });
  });
}

function dispose() {
  disposed = true;
  instance?.destroy();
  window.removeEventListener('message', receive);
  window.removeEventListener('pagehide', dispose);
  for (const call of pending.values()) {
    clearTimeout(call.timer);
    call.reject(new Error('Braid closed'));
  }
  pending.clear();
}

function receive({ source, data }) {
  if (source !== window.parent || data?.jsonrpc !== '2.0') return;
  if (data.method === 'ui/resource-teardown') {
    dispose();
    post({ id: data.id, result: {} });
    return;
  }
  if (data.method === 'ui/notifications/host-context-changed') {
    applyTheme(data.params);
    return;
  }
  if (data.method) return;
  const call = pending.get(data.id);
  if (!call) return;
  clearTimeout(call.timer);
  pending.delete(data.id);
  if (data.error)
    call.reject(
      Object.assign(new Error(data.error.message), {
        status: data.error.data?.status,
        code: data.error.data?.code ?? data.error.code,
      })
    );
  else call.resolve(data.result);
}

function applyTheme(context) {
  if (context?.locale) zh = context.locale.startsWith('zh');
  if (context?.theme === 'light' || context?.theme === 'dark') {
    const root = document.documentElement;
    root.dataset.braidHostTheme = context.theme;
    if (!root.dataset.braidMode || root.dataset.braidMode === 'system') {
      root.dataset.braidTheme = context.theme;
    }
  }
}

async function invoke(action, payload = {}) {
  const result = await request('tools/call', {
    name: 'braid_board',
    arguments: { surface, action, payload },
  });
  const data = result.structuredContent;
  if (result.isError || (data?.ok === false && data.status >= 400)) {
    if (Array.isArray(data?.not_found)) return data;
    if (action.startsWith('steer') && data?.reason && [403, 409].includes(data.status)) return data;
    const message = data?.error || data?.message || result.content?.[0]?.text || 'Braid error';
    throw Object.assign(new Error(message), data, {
      status: data?.status ?? result._meta?.status,
      code: data?.code ?? data?.reason ?? result._meta?.code,
    });
  }
  return data;
}

function button(label, type = 'button') {
  const btn = document.createElement('button');
  btn.type = type;
  btn.textContent = label;
  return btn;
}

function adapterFor(run, overrides) {
  const base = {
    deleteTrajectory: undefined,
    fetchUsage: undefined,
    openConfig: undefined,
    fetchTrajectoryJobs: undefined,
    deleteJobs: (payload) => run('delete', payload),
    listWorktrees: (o) =>
      run('worktree:list', {
        allWorkspaces: Boolean(o && o.allWorkspaces),
        trajectoryId: o && o.trajectoryId,
      }),
    cleanupWorktree: (o) =>
      run('worktree:cleanup', {
        name: (o && o.name) || undefined,
        path: (o && o.path) || undefined,
        force: Boolean(o && o.force),
        trajectoryId: o && o.trajectoryId,
      }),
    ...overrides,
  };
  if (typeof BraidBoard.createControlAdapter === 'function') {
    return BraidBoard.createControlAdapter({ host: 'codex', invoke: run, overrides: base });
  }
  return {
    host: 'codex',
    listModels: (opts) => run('models', opts),
    getSettings: (opts) => run('settings:get', opts),
    saveConfig: (payload) => run('config', payload),
    patchSettings: (patch) => run('settings:patch', { patch }),
    runDoctor: () => run('doctor'),
    fetchDetail: (id, opts) => run('detail', { ...opts, id }),
    fetchDiff: (id, opts) => run('diff', { ...opts, id }),
    exportMarkdown: (id, opts) => run('export-markdown', { ...opts, id }),
    handoffSummary: (id, opts) => run('handoff-summary', { ...opts, id }),
    setSessionNote: (payload) => run('session:note', payload),
    continueJob: (payload) => run('continue', payload),
    handoffJob: (payload) => run('handoff', payload),
    cancelJob: (id, opts) => run('cancel', { ...opts, id }),
    ...base,
  };
}

function mountGlobal(context) {
  let initial = context.trajectories;
  let initialBoard = context.primaryBoard || null;
  const primaryWorkspace = (initialBoard && initialBoard.workspace) || context.workspace || '';
  const list = (trajectoryId) => invoke('list', { trajectoryId });
  instance = BraidBoard.mountWorkbench(
    board,
    adapterFor(invoke, {
      fetchBoard: () => {
        if (!initialBoard) return list(context.primary);
        const seeded = initialBoard;
        initialBoard = null;
        return Promise.resolve(seeded);
      },
      listTrajectories: () => {
        if (!initial) return invoke('trajectories:list');
        const trajectories = initial;
        initial = null;
        return { ok: true, trajectories };
      },
      fetchTrajectoryJobs: list,
      archiveJobs: (payload) => invoke('archive', payload),
      sendJob: (payload) => {
        const next = Object.assign({}, payload || {});
        if (!next.workspace && !next.trajectoryId) {
          if (context.primary) next.trajectoryId = context.primary;
          else if (primaryWorkspace) next.workspace = primaryWorkspace;
        }
        return invoke('send', next);
      },
    })
  );
}

function mountThread({ sessionId, workspace }, initialBoard = null) {
  let seed = initialBoard;
  const run = (action, payload) => invoke(action, { ...payload, sessionId, workspace });
  board.textContent = '';
  instance = BraidBoard.mount(
    board,
    adapterFor(run, {
      getInitialState: () => ({ sessionId, workspaceLabel: workspace }),
      async fetchBoard() {
        const result = seed || (await run('list'));
        seed = null;
        return result;
      },
      archiveJobs: undefined,
    })
  );
}

function node(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}

function readSavedWorkspace(key) {
  try {
    return (window.localStorage.getItem(key) || '').trim();
  } catch {
    return '';
  }
}

function writeSavedWorkspace(key, value) {
  try {
    window.localStorage.setItem(key, value);
  } catch {}
}

function normalizeRoots(roots) {
  const out = [];
  const seen = new Set();
  for (const item of Array.isArray(roots) ? roots : []) {
    const value = typeof item === 'string' ? item.trim() : '';
    if (value && !seen.has(value)) {
      seen.add(value);
      out.push(value);
    }
  }
  return out;
}

function workspaceName(fullPath) {
  const clean = String(fullPath || '').replace(/[\\/]+$/u, '');
  const parts = clean.split(/[\\/]/u).filter(Boolean);
  return parts.at(-1) || fullPath;
}

function formatWorkspaceError(error, mode) {
  const raw = String(error?.message || error || '').trim();
  let detail = raw || (zh ? '无法打开该工作区。' : 'Could not open this workspace.');
  if (raw === 'Enter an absolute workspace path.') {
    detail = zh
      ? '请输入工作区绝对路径（例如 D:\\repo 或 /path/to/repo）。'
      : 'Enter an absolute workspace path (e.g. /path/to/repo).';
  } else if (raw === 'Open Braid in the current Codex thread.') {
    detail = zh
      ? '会话上下文已变化，请在当前 Codex 会话中重新打开 Braid。'
      : 'Thread context changed. Reopen Braid in this Codex thread.';
  }
  if (mode === 'restore') {
    return zh ? '上次工作区恢复失败：' + detail : 'Could not restore last workspace: ' + detail;
  }
  return detail;
}

function renderGateShell(context) {
  board.textContent = '';
  const shell = node('div', 'braid-board braid-codex-shell');
  shell.dataset.braidHost = 'codex';
  const gate = node('div', 'braid-scroll braid-codex-gate');
  const card = node('section', 'braid-codex-card');
  const head = node('header', 'braid-codex-head');
  const brand = node('div', 'braid-codex-brand');
  const dot = node('span', 'braid-codex-dot');
  dot.setAttribute('aria-hidden', 'true');
  brand.append(dot, node('span', 'braid-codex-title', 'Braid'));
  const sessionLabel = context.sessionTitle || context.sessionId || '';
  const session = node('span', 'braid-codex-session braid-mono', sessionLabel);
  session.title = context.sessionId || sessionLabel;
  head.append(brand, session);
  card.append(head);
  gate.append(card);
  shell.append(gate);
  board.append(shell);
  return { shell, card };
}

function showRestoring(context, targetPath, mode) {
  const { card } = renderGateShell(context);
  card.setAttribute('aria-busy', 'true');
  const label = workspaceName(targetPath);
  const text =
    mode === 'restore'
      ? zh
        ? '正在恢复上次工作区 · ' + label
        : 'Restoring workspace · ' + label
      : zh
        ? '正在打开工作区 · ' + label
        : 'Opening workspace · ' + label;
  const status = node('div', 'braid-codex-status', text);
  status.dataset.tone = 'busy';
  status.setAttribute('role', 'status');
  card.append(status);
}

function buildLeadCopy(roots, canRetry) {
  if (canRetry) {
    return zh
      ? '未能自动进入上次工作区，请确认路径重试或改选其他工作区。'
      : 'Could not open the previous workspace. Retry or pick another root.';
  }
  if (roots.length > 1) {
    return zh
      ? '当前会话有多个可用工作区，选择一个或输入绝对路径进入。'
      : 'Multiple workspaces are available. Pick one or enter an absolute path.';
  }
  return zh
    ? '暂未识别到工作区根目录，请输入项目绝对路径以绑定当前会话。'
    : 'No workspace root detected yet. Enter an absolute project path for this thread.';
}

function buildRootCandidates(roots, onPick) {
  if (!roots.length) return { section: null, buttons: [] };
  const section = node('div', 'braid-codex-section');
  const title = zh ? `候选工作区 (${roots.length})` : `Workspace candidates (${roots.length})`;
  section.append(node('div', 'braid-codex-label', title));
  const list = node('div', 'braid-codex-roots');
  const buttons = [];
  for (const root of roots) {
    const choice = node('button', 'braid-codex-root-btn');
    choice.type = 'button';
    choice.dataset.workspace = root;
    choice.title = root;
    choice.append(
      node('span', 'braid-codex-root-name', workspaceName(root)),
      node('span', 'braid-codex-root-path braid-mono', root)
    );
    choice.addEventListener('click', () => onPick(root));
    buttons.push(choice);
    list.append(choice);
  }
  section.append(list);
  return { section, buttons };
}

function chooseWorkspace(context, { roots, storageKey, initialValue = '', error = '', canRetry }) {
  const { card } = renderGateShell(context);
  let busy = false;
  let active = true;
  let retryMode = Boolean(canRetry);

  const lead = node('p', 'braid-codex-lead', buildLeadCopy(roots, retryMode));
  const candidates = buildRootCandidates(roots, (root) => {
    if (busy) return;
    input.value = root;
    syncSelection(root);
    void submitWorkspace(root);
  });
  const syncSelection = (value) => {
    const trimmed = String(value || '').trim();
    for (const item of candidates.buttons) {
      item.dataset.selected = String(item.dataset.workspace === trimmed);
    }
  };

  const form = node('form', 'braid-codex-form');
  form.setAttribute('novalidate', '');
  const label = node(
    'label',
    'braid-codex-label',
    zh ? '工作区绝对路径' : 'Absolute workspace path'
  );
  label.setAttribute('for', 'braid-codex-ws-input');
  const row = node('div', 'braid-codex-input-row');
  const input = node('input', 'braid-codex-input braid-mono');
  input.id = 'braid-codex-ws-input';
  input.type = 'text';
  input.value = initialValue;
  input.placeholder = zh ? '例如 D:\\repo 或 /path/to/repo' : '/path/to/workspace';
  const idleLabel = (retry) => (retry ? (zh ? '重试' : 'Retry') : zh ? '继续' : 'Continue');
  const submit = button(idleLabel(retryMode), 'submit');
  submit.className = 'braid-codex-submit';
  row.append(input, submit);
  form.append(label, row);

  const status = node('div', 'braid-codex-status');
  status.setAttribute('role', 'status');
  const setStatus = (text, tone) => {
    status.textContent = text;
    status.hidden = !text;
    if (tone) status.dataset.tone = tone;
    else delete status.dataset.tone;
  };
  setStatus(error, error ? 'error' : '');
  syncSelection(initialValue);

  const setBusy = (nextBusy, nextRetry = retryMode) => {
    busy = nextBusy;
    retryMode = nextRetry;
    card.setAttribute('aria-busy', String(nextBusy));
    input.disabled = nextBusy;
    submit.disabled = nextBusy;
    for (const item of candidates.buttons) item.disabled = nextBusy;
    if (nextBusy) {
      submit.textContent = zh ? '验证中…' : 'Opening…';
      setStatus(zh ? '正在验证工作区…' : 'Checking workspace…', 'busy');
    } else {
      submit.textContent = idleLabel(retryMode);
    }
  };

  async function submitWorkspace(rawValue) {
    if (busy || !active || disposed) return;
    const workspace = String(rawValue ?? input.value).trim();
    if (!workspace) {
      setStatus(
        formatWorkspaceError(new Error('Enter an absolute workspace path.'), 'open'),
        'error'
      );
      input.focus?.();
      return;
    }
    setBusy(true);
    try {
      const result = await invoke('list', { workspace, sessionId: context.sessionId });
      if (disposed || !active) return;
      active = false;
      const root = (typeof result?.workspace === 'string' && result.workspace.trim()) || workspace;
      writeSavedWorkspace(storageKey, root);
      mountThread({ ...context, workspace: root }, result);
    } catch (err) {
      if (disposed || !active) return;
      input.value = workspace;
      syncSelection(workspace);
      setBusy(false, true);
      setStatus(formatWorkspaceError(err, 'open'), 'error');
    }
  }

  input.addEventListener('input', () => {
    syncSelection(input.value);
    if (!busy && retryMode) {
      retryMode = false;
      submit.textContent = idleLabel(false);
    }
  });
  form.addEventListener('submit', (event) => {
    event?.preventDefault?.();
    void submitWorkspace(input.value);
  });

  card.append(lead);
  if (candidates.section) card.append(candidates.section);
  card.append(form, status);
}

async function tryAutoEnter(context, roots, storageKey, candidate, mode) {
  showRestoring(context, candidate, mode);
  try {
    const result = await invoke('list', { workspace: candidate, sessionId: context.sessionId });
    if (disposed) return;
    const root = (typeof result?.workspace === 'string' && result.workspace.trim()) || candidate;
    writeSavedWorkspace(storageKey, root);
    mountThread({ ...context, workspace: root }, result);
  } catch (error) {
    if (disposed) return;
    chooseWorkspace(context, {
      roots,
      storageKey,
      initialValue: candidate,
      error: formatWorkspaceError(error, mode),
      canRetry: true,
    });
  }
}

async function startThread(context) {
  const roots = normalizeRoots(context.roots);
  const direct = typeof context.workspace === 'string' ? context.workspace.trim() : '';
  const storageKey = 'braid-workspace:' + context.sessionId;
  if (direct) {
    writeSavedWorkspace(storageKey, direct);
    mountThread({ ...context, workspace: direct });
    return;
  }
  const saved = readSavedWorkspace(storageKey);
  if (saved) {
    await tryAutoEnter(context, roots, storageKey, saved, 'restore');
    return;
  }
  if (roots.length === 1) {
    await tryAutoEnter(context, roots, storageKey, roots[0], 'auto');
    return;
  }
  chooseWorkspace(context, { roots, storageKey });
}

async function start() {
  const result = await request('ui/initialize', {
    protocolVersion: '2026-01-26',
    appInfo: { name: 'Braid', version: '1.0.0' },
    appCapabilities: {},
  });
  applyTheme(result.hostContext);
  post({ method: 'ui/notifications/initialized' });
  const context = await invoke('context');
  if (disposed) return;
  if (surface === 'global') mountGlobal(context);
  else if (!context.identified)
    notice.textContent = zh
      ? '无法识别当前会话。请从左侧 Braid 工作台选择任务，或使用 braid_wait / braid_observe。'
      : 'Open the Braid workbench or use braid_wait / braid_observe to find this task.';
  else await startThread(context);
}

window.addEventListener('message', receive);
window.addEventListener('pagehide', dispose);
start().catch((error) => {
  if (!disposed) notice.textContent = error.message;
});

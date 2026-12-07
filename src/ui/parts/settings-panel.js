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

function mountSettings(container, adapter, opts) {
  if (!container) throw new Error('BraidBoard.mountSettings requires a container element');
  const host = adapter && adapter.host === 'dsh' ? 'dsh' : 'agy';
  const onClose = opts && opts.onClose;
  const onSettingsChanged = opts && opts.onSettingsChanged;
  const initialTab =
    opts && opts.initialTab === 'models'
      ? 'agents'
      : opts && (opts.initialTab === 'security' || opts.initialTab === 'general')
        ? 'runtime'
        : (opts && opts.initialTab) || 'agents';

  const st = {
    destroyed: false,
    lang: readSavedLang(),
    palette: readSavedPalette(),
    themeMode: readSavedThemeMode(),
    activeTab: initialTab,
    loading: true,
    scanning: false,
    saving: false,
    config: null,
    configPath: '',
    enabledAgents: Object.assign(
      defaultEnabledAgents(),
      opts && opts.initialEnabledAgents && typeof opts.initialEnabledAgents === 'object'
        ? opts.initialEnabledAgents
        : null
    ),
    targets: null,
    contracts: null,
    trajectories: null,
    trajectoriesLoading: false,
    sessionTitles: {},
    currentSessionId:
      (adapter && adapter.getInitialState && adapter.getInitialState()?.sessionId) || null,
    expandedProjs: new Set(),
    expandedSessions: new Set(),
    showDisabledAgents: false,
    trajJobs: new Map(),
    trajTrees: new Map(),
    trajLoading: new Set(),
    selectedJobs: new Map(),
    sessionSearch: '',
    deleteConfirmKey: null,
    deleteConfirmTimer: null,
    showConfigJson: false,
    usageLedger: null,
    usageLoading: false,
    pendingRender: false,
  };

  const mpState = {
    destroyed: false,
    lang: st.lang,
    models: null,
    modelsLoading: false,
    modelsRefreshing: false,
    modelsError: '',
    modelsExpanded: true,
    modelsNotice: '',
    modelsNoticeTone: '',
    openMenuKey: null,
    modelsRenderRev: 0,
    lastSavedTarget: '',
    lastSavedSeq: 0,
  };
  let mpInstance = null;
  let refModelsBtnRef = null;
  let sessionSearchRef = null;

  const t = () => I18N[st.lang] || I18N.en;

  const root = el('div', 'braid-settings-root');
  root.setAttribute('data-braid-host', host);
  container.textContent = '';
  container.appendChild(root);

  function ensureModelPicker(slotMap, savedSlotMap) {
    if (!mpInstance) {
      mpInstance = createModelPicker({
        state: mpState,
        adapter,
        host,
        root,
        scrollEl: root,
        slotMap,
        savedSlotMap,
        t,
        isTargetEnabled: (id) => st.enabledAgents[id] !== false,
        onMenuClosed: () => {
          if (!st.pendingRender || st.destroyed) return false;
          st.pendingRender = false;
          render();
          return true;
        },
        onRefreshStateChange: (busy) => {
          if (refModelsBtnRef) refModelsBtnRef.disabled = Boolean(busy);
        },
      });
      void mpInstance.ensureLoaded(false);
    } else {
      mpInstance.setSlots(slotMap);
      mpInstance.setSavedSlots(savedSlotMap);
    }
    mpState.lang = st.lang;
    mpInstance.render(true);
  }

  function clearDelConfirm() {
    if (st.deleteConfirmTimer) {
      clearTimeout(st.deleteConfirmTimer);
      st.deleteConfirmTimer = null;
    }
    st.deleteConfirmKey = null;
  }

  async function loadSettings(includeTargets) {
    if (!adapter || !adapter.getSettings) {
      st.loading = false;
      render();
      return null;
    }
    let res = null;
    try {
      res = await adapter.getSettings({ includeTargets: Boolean(includeTargets) });
      if (st.destroyed) return null;
      if (res && res.ok) {
        st.config = res.config || {};
        st.configPath = res.config_path || '';
        if (res.enabled_agents && typeof res.enabled_agents === 'object') {
          st.enabledAgents = Object.assign(defaultEnabledAgents(), res.enabled_agents);
        }
        if (res.config && res.config.ui) {
          if (res.config.ui.palette) st.palette = res.config.ui.palette;
          if (res.config.ui.theme) st.themeMode = res.config.ui.theme;
          applyBraidAppearance(st.palette, st.themeMode, root);
        }
        if (res.targets) st.targets = res.targets;
      }
    } catch {
      /* ignore transient read error */
    } finally {
      st.loading = false;
      if (!st.destroyed) {
        if (mpInstance && mpInstance.hasOpenMenu()) {
          st.pendingRender = true;
        } else {
          render();
        }
      }
    }
    return res;
  }

  async function runDoctorScan() {
    if (st.scanning || !adapter || !adapter.runDoctor) return;
    st.scanning = true;
    render();
    try {
      const res = await adapter.runDoctor();
      if (!st.destroyed && res && res.ok) {
        st.targets = res.targets || st.targets;
        st.contracts = res.contracts || {};
        st.dshConfigDrift = res.dsh_config_drift || null;
        showBraidToast(t().setScanDone, 'ok');
      }
    } catch (err) {
      showBraidToast((err && err.message) || t().setSaveErrToast, 'error');
    } finally {
      st.scanning = false;
      if (!st.destroyed) render();
    }
  }

  async function applyPatch(patch, silent) {
    if (!adapter || !adapter.patchSettings) return false;
    st.saving = true;
    try {
      const res = await adapter.patchSettings(patch);
      if (st.destroyed) return false;
      if (res && res.ok) {
        if (res.config) st.config = res.config;
        if (res.enabled_agents) {
          st.enabledAgents = Object.assign(defaultEnabledAgents(), res.enabled_agents);
        }
        if (!silent) showBraidToast(t().setSavedToast, 'ok');
        if (typeof onSettingsChanged === 'function') onSettingsChanged(res);
        render();
        return true;
      }
      showBraidToast((res && res.error) || t().setSaveErrToast, 'error');
      return false;
    } catch (err) {
      showBraidToast((err && err.message) || t().setSaveErrToast, 'error');
      return false;
    } finally {
      st.saving = false;
    }
  }

  async function handleOpenConfig() {
    if (adapter && adapter.openConfig) {
      try {
        const res = await adapter.openConfig();
        if (res && res.ok) {
          showBraidToast(res.path || t().setOpenConfigBtn, 'ok');
          return;
        }
      } catch {
        /* fallback to inline JSON view */
      }
    }
    st.activeTab = 'runtime';
    st.showConfigJson = true;
    render();
  }

  async function loadTrajectories(opts) {
    if (!adapter || !adapter.listTrajectories || st.trajectoriesLoading) return;
    const silent = Boolean(opts && opts.silent && st.trajectories);
    const refreshExpanded = Boolean(opts && opts.refreshExpanded);
    st.trajectoriesLoading = true;
    if (!silent) render();
    try {
      const res = await adapter.listTrajectories();
      if (!st.destroyed && res && res.ok) {
        st.trajectories = Array.isArray(res.trajectories) ? res.trajectories : [];
        if (res.session_titles && typeof res.session_titles === 'object') {
          Object.assign(st.sessionTitles, res.session_titles);
        }
        if (st.expandedProjs.size === 0 && st.trajectories.length > 0) {
          const active = st.trajectories.find((x) => x.is_active) || st.trajectories[0];
          if (active && active.id) {
            st.expandedProjs.add(active.id);
            void loadTrajectoryJobs(active.id);
          }
        } else if (refreshExpanded) {
          const validIds = new Set(st.trajectories.map((x) => x.id));
          for (const id of st.expandedProjs) {
            if (validIds.has(id)) void loadTrajectoryJobs(id, { silent });
          }
        }
      }
    } finally {
      st.trajectoriesLoading = false;
      if (!st.destroyed) render();
    }
  }

  async function loadTrajectoryJobs(trajId, opts) {
    if (!adapter || !adapter.fetchTrajectoryJobs || st.trajLoading.has(trajId)) return;
    const silent = Boolean(opts && opts.silent && st.trajJobs.has(trajId));
    st.trajLoading.add(trajId);
    if (!silent) render();
    try {
      const res = await adapter.fetchTrajectoryJobs(trajId);
      if (!st.destroyed && res && res.ok) {
        const list = Array.isArray(res.jobs) ? res.jobs : [];
        st.trajJobs.set(trajId, list);
        if (res.session_titles && typeof res.session_titles === 'object') {
          Object.assign(st.sessionTitles, res.session_titles);
        }
        const resolvedTree = resolveSessionTree(res, list);
        st.trajTrees.set(trajId, resolvedTree);
        if (res.caller_session_id) st.currentSessionId = res.caller_session_id;
        // Auto-expand the top session group of this project
        const groups = groupJobsBySession(
          list,
          st.sessionTitles,
          st.currentSessionId,
          t(),
          resolvedTree
        );
        if (groups.length > 0) st.expandedSessions.add(`${trajId}::${groups[0].key}`);
      }
    } finally {
      st.trajLoading.delete(trajId);
      if (!st.destroyed) render();
    }
  }

  async function deleteTrajJobs(trajId, ids, cancelRunning) {
    if (!adapter || !adapter.deleteJobs || !ids.length) return;
    try {
      const res = await adapter.deleteJobs({
        ids,
        trajectoryId: trajId,
        cancelRunning: Boolean(cancelRunning),
      });
      if (res && res.ok) {
        const deletedIds = Array.isArray(res.deleted) ? res.deleted : [];
        const skippedCount = Array.isArray(res.skipped_running) ? res.skipped_running.length : 0;
        const missingCount = Array.isArray(res.not_found) ? res.not_found.length : 0;
        const sel = st.selectedJobs.get(trajId);
        if (sel) for (const id of deletedIds) sel.delete(id);
        if (deletedIds.length > 0 && skippedCount === 0 && missingCount === 0) {
          showBraidToast(`${t().deleteBtn} (${deletedIds.length}) ✓`, 'ok');
        } else if (deletedIds.length > 0) {
          showBraidToast(
            t().setSessionsDelPartial(deletedIds.length, skippedCount, missingCount),
            'ok'
          );
        } else if (skippedCount > 0) {
          showBraidToast(t().setSessionsDelSkippedRunning(skippedCount), 'error');
        } else {
          showBraidToast((res && res.error) || 'Delete failed', 'error');
        }
        await Promise.all([loadTrajectoryJobs(trajId), loadTrajectories()]);
      } else {
        showBraidToast((res && res.error) || 'Delete failed', 'error');
      }
    } catch (err) {
      showBraidToast((err && err.message) || 'Delete failed', 'error');
    }
  }

  async function archiveTrajJobs(trajId, ids, archived) {
    if (!adapter || typeof adapter.archiveJobs !== 'function' || !ids.length) return;
    try {
      const res = await adapter.archiveJobs({
        ids,
        trajectoryId: trajId,
        includeThread: true,
        archived: archived !== false,
      });
      if (res && res.ok) {
        const updated = Array.isArray(res.updated) ? res.updated : ids;
        const sel = st.selectedJobs.get(trajId);
        if (sel) for (const id of updated) sel.delete(id);
        showBraidToast(
          archived !== false
            ? t().batchArchivedToast(updated.length)
            : t().batchUnarchivedToast(updated.length),
          'ok'
        );
        await Promise.all([loadTrajectoryJobs(trajId), loadTrajectories()]);
      } else {
        showBraidToast((res && res.error) || t().diffReviewErrToast, 'error');
      }
    } catch (err) {
      showBraidToast((err && err.message) || t().diffReviewErrToast, 'error');
    }
  }

  async function deleteWorkspaceRecord(traj) {
    if (!adapter || typeof adapter.deleteTrajectory !== 'function' || !traj || !traj.id) return;
    const extrasList = Array.isArray(traj.extra_files) ? traj.extra_files : [];
    const includeExtras = Boolean(
      extrasList.length > 0 || traj.has_config || (!traj.can_delete && traj.can_delete_with_extras)
    );
    try {
      const res = await adapter.deleteTrajectory({
        trajectoryId: traj.id,
        includeExtras,
      });
      if (st.destroyed) return;
      if (res && res.ok && res.deleted) {
        st.expandedProjs.delete(traj.id);
        st.trajJobs.delete(traj.id);
        st.trajTrees.delete(traj.id);
        st.selectedJobs.delete(traj.id);
        if (Array.isArray(st.trajectories)) {
          st.trajectories = st.trajectories.filter((item) => item.id !== traj.id);
        }
        showBraidToast(t().setWsDeletedToast, 'ok');
        render();
        void loadTrajectories();
      } else {
        showBraidToast((res && res.error) || t().setWsDeleteErr, 'error');
      }
    } catch (err) {
      showBraidToast((err && err.message) || t().setWsDeleteErr, 'error');
    }
  }

  function formatWorkspaceBlockTip(reason, tr) {
    if (reason === 'active_workspace') return tr.setWsDeleteTipActive;
    if (reason === 'corrupt_state') return tr.setWsDeleteTipCorrupt;
    if (reason === 'not_empty' || reason === 'has_running_jobs' || reason === 'active_workflow') {
      return tr.setWsDeleteTipNotEmpty;
    }
    return tr.setWsDeleteTipBlocked;
  }

  function buildToggle(checked, label, onChange) {
    const btn = el('button', `braid-set-toggle${checked ? ' is-on' : ''}`);
    btn.type = 'button';
    btn.setAttribute('role', 'switch');
    btn.setAttribute('aria-checked', checked ? 'true' : 'false');
    btn.setAttribute('aria-label', label);
    btn.appendChild(el('span', 'braid-set-toggle-knob'));
    btn.addEventListener('click', () => onChange(!checked));
    return btn;
  }

  function renderAgentsAndModelsTab(tr) {
    const frag = el('div', 'braid-set-section');
    const gRow = el('div', 'braid-set-group-row');
    const gHdr = el('div', 'braid-set-group-hdr');
    gHdr.appendChild(el('div', 'braid-set-group-title', tr.setAgentsGroup));
    gHdr.appendChild(el('div', 'braid-set-group-desc', tr.setAgentsDesc));
    gRow.appendChild(gHdr);
    if (adapter && typeof adapter.listModels === 'function') {
      const refModelsBtn = el('button', 'braid-mini-btn', `↻ ${tr.setRefreshModelsBtn}`);
      refModelsBtn.type = 'button';
      refModelsBtn.setAttribute('data-action', 'settings-refresh-models');
      refModelsBtn.disabled = Boolean(mpState.modelsRefreshing || mpState.modelsLoading);
      refModelsBtn.addEventListener('click', () => {
        if (mpInstance) mpInstance.ensureLoaded(true);
      });
      refModelsBtnRef = refModelsBtn;
      gRow.appendChild(refModelsBtn);
    }
    frag.appendChild(gRow);

    if (
      st.dshConfigDrift &&
      !st.dshConfigDrift.ok &&
      Array.isArray(st.dshConfigDrift.findings) &&
      st.dshConfigDrift.findings.length > 0
    ) {
      const driftCard = el('div', 'braid-set-card braid-set-drift-card');
      driftCard.setAttribute('data-dsh-config-drift', 'true');
      driftCard.appendChild(el('div', 'braid-set-drift-title', tr.setDshDriftTitle));
      for (const f of st.dshConfigDrift.findings) {
        const item = el('div', 'braid-set-drift-item');
        item.appendChild(el('div', 'braid-set-drift-msg', f.message || f.code));
        if (f.hint) item.appendChild(el('div', 'braid-ins-muted braid-mono', f.hint));
        driftCard.appendChild(item);
      }
      frag.appendChild(driftCard);
    }

    const slotMap = {};
    const savedSlotMap = {};
    const enabledWrap = el('div', 'braid-set-agent-cards');
    const disabledWrap = el('div', 'braid-set-agent-cards is-disabled-group');
    let disabledCount = 0;
    for (const meta of SETTINGS_AGENT_META) {
      const enabled = st.enabledAgents[meta.id] !== false;
      if (!enabled) disabledCount += 1;
      const tInfo = st.targets && st.targets[meta.id];
      const contract = st.contracts && st.contracts[meta.id];
      const card = el('div', `braid-set-card braid-set-agent-card${enabled ? '' : ' is-disabled'}`);
      card.setAttribute('data-agent-id', meta.id);
      const row = el('div', 'braid-set-agent-row');
      const left = el('div', 'braid-set-agent-left');
      left.appendChild(brandIcon(meta.id, 18));
      const info = el('div', 'braid-set-agent-info');
      const nameLine = el('div', 'braid-set-agent-name-line');
      nameLine.appendChild(el('span', 'braid-set-agent-name', meta.label));
      const statusText = !enabled
        ? tInfo && tInfo.installed
          ? tr.setStatusDisabledCliReady(tInfo.version)
          : tInfo
            ? tr.setStatusDisabledCliMiss
            : tr.setStatusDisabled
        : tInfo && tInfo.installed
          ? `${tr.setStatusReady}${tInfo.version ? ` · ${tInfo.version}` : ''}`
          : tInfo
            ? tr.setStatusMissing
            : meta.id;
      const statusCls = !enabled
        ? 'is-off'
        : tInfo && tInfo.installed
          ? 'is-ok'
          : tInfo
            ? 'is-miss'
            : 'is-neutral';
      nameLine.appendChild(el('span', `braid-set-pill ${statusCls}`, statusText));
      if (contract) {
        nameLine.appendChild(
          el(
            'span',
            `braid-set-pill ${contract.ok ? 'is-ok' : 'is-warn'}`,
            contract.ok ? tr.setContractOk(contract.verified_flags || 0) : tr.setContractWarn
          )
        );
      }
      info.appendChild(nameLine);
      const subText = (tInfo && tInfo.binary) || meta.sub;
      const subEl = el('div', 'braid-set-agent-sub braid-mono', subText);
      subEl.title = subText;
      info.appendChild(subEl);
      left.appendChild(info);
      row.appendChild(left);
      // Reserved, zero-height status slot: saving a model/effort never shifts the card.
      const savedSlot = el('span', 'braid-model-saved-slot');
      savedSlot.setAttribute('data-saved-slot', meta.id);
      savedSlotMap[meta.id] = savedSlot;
      row.appendChild(savedSlot);
      row.appendChild(
        buildToggle(enabled, meta.label, (next) => {
          st.enabledAgents[meta.id] = next;
          void applyPatch({ agents: { [meta.id]: { enabled: next } } });
        })
      );
      card.appendChild(row);

      if (
        enabled &&
        MODEL_ORDER.includes(meta.id) &&
        adapter &&
        typeof adapter.listModels === 'function'
      ) {
        const modelStrip = el('div', 'braid-set-agent-model-strip');
        modelStrip.setAttribute('data-model-slot', meta.id);
        slotMap[meta.id] = modelStrip;
        card.appendChild(modelStrip);
      }
      (enabled ? enabledWrap : disabledWrap).appendChild(card);
    }

    const hasEnabled = enabledWrap.children.length > 0;
    // All-disabled workspaces show everything; otherwise disabled cards fold behind a toggle bar.
    const foldDisabled = hasEnabled && disabledCount > 0;
    const showDisabled = !foldDisabled || st.showDisabledAgents;
    frag.appendChild(enabledWrap);
    if (foldDisabled) {
      const toggleBtn = el('button', 'braid-set-fold-toggle');
      toggleBtn.type = 'button';
      toggleBtn.setAttribute('data-fold-disabled', 'true');
      toggleBtn.setAttribute('aria-expanded', String(showDisabled));
      toggleBtn.textContent = showDisabled
        ? tr.setAgentsFoldCollapse
        : tr.setAgentsFoldShow(disabledCount);
      toggleBtn.addEventListener('click', () => {
        st.showDisabledAgents = !st.showDisabledAgents;
        render();
      });
      frag.appendChild(toggleBtn);
      if (showDisabled) {
        frag.appendChild(el('div', 'braid-set-fold-label', tr.setAgentsFoldDisabledLabel));
      }
    }
    if (showDisabled) {
      disabledWrap.hidden = disabledWrap.children.length === 0;
      frag.appendChild(disabledWrap);
    }

    if (Object.keys(slotMap).length > 0) ensureModelPicker(slotMap, savedSlotMap);

    const fHdr = el('div', 'braid-set-group-hdr');
    fHdr.appendChild(el('div', 'braid-set-group-title', tr.setFlowGroup));
    fHdr.appendChild(el('div', 'braid-set-group-desc', tr.setFlowDesc));
    frag.appendChild(fHdr);

    const flowCard = el('div', 'braid-set-card');
    const flowOn = st.enabledAgents.flow !== false;
    const fRow = el('div', 'braid-set-agent-row');
    const fLeft = el('div', 'braid-set-agent-left');
    fLeft.appendChild(brandIcon('flow', 18));
    const fInfo = el('div', 'braid-set-agent-info');
    fInfo.appendChild(el('span', 'braid-set-agent-name', 'Braid Flow (/braid-flow)'));
    fInfo.appendChild(el('div', 'braid-set-agent-sub', tr.setFlowQuickHint));
    fLeft.appendChild(fInfo);
    fRow.appendChild(fLeft);
    fRow.appendChild(
      buildToggle(flowOn, 'flow', (next) => {
        st.enabledAgents.flow = next;
        void applyPatch({ agents: { flow: { enabled: next } } });
      })
    );
    flowCard.appendChild(fRow);
    frag.appendChild(flowCard);
    return frag;
  }

  function renderSessionsTab(tr) {
    const frag = el('div', 'braid-set-section');
    if (st.trajectoriesLoading && !st.trajectories) {
      frag.appendChild(el('div', 'braid-ins-muted', tr.setSessionsLoading));
      return frag;
    }
    const trajs = Array.isArray(st.trajectories) ? st.trajectories : [];
    const totalJobs = trajs.reduce((s, x) => s + (x.total || 0), 0);
    const totalRunning = trajs.reduce((s, x) => s + (x.running || 0), 0);
    const totalBytes = trajs.reduce((s, x) => s + (x.bytes || 0), 0);

    const sumBar = el('div', 'braid-set-summary-bar');
    sumBar.appendChild(
      el(
        'span',
        'braid-set-summary-text',
        tr.setSessionsSummary(trajs.length, totalJobs, totalRunning, formatByteSize(totalBytes))
      )
    );
    const searchInput = el('input', 'braid-set-search');
    searchInput.type = 'search';
    searchInput.value = st.sessionSearch;
    searchInput.placeholder = tr.wbSearchPlaceholder;
    bindImeInput(searchInput, (ev) => {
      st.sessionSearch = (ev && ev.target && ev.target.value) || '';
      render();
    });
    sessionSearchRef = searchInput;
    sumBar.appendChild(searchInput);
    const refSessBtn = el('button', 'braid-mini-btn', `↻ ${tr.setSessionsRefreshBtn}`);
    refSessBtn.type = 'button';
    refSessBtn.setAttribute('data-action', 'settings-refresh-sessions');
    refSessBtn.title = tr.setSessionsRefreshBtn;
    refSessBtn.disabled = Boolean(st.trajectoriesLoading);
    refSessBtn.addEventListener('click', () => {
      void loadTrajectories({ refreshExpanded: true });
    });
    sumBar.appendChild(refSessBtn);
    frag.appendChild(sumBar);

    if (trajs.length === 0) {
      frag.appendChild(el('div', 'braid-set-card braid-set-empty', tr.setSessionsEmpty));
      return frag;
    }

    const q = st.sessionSearch.trim().toLowerCase();
    for (const traj of trajs) {
      const projName = projectShortName(traj.workspace_root || traj.id, tr.setProjShortFallback);
      const card = el('div', 'braid-set-card braid-set-proj-card');
      card.setAttribute('data-project-id', traj.id);
      const expanded = st.expandedProjs.has(traj.id);
      const hdr = el('div', 'braid-set-proj-hdr');
      const toggleBtn = el('button', 'braid-set-traj-toggle');
      toggleBtn.type = 'button';
      toggleBtn.appendChild(el('span', 'braid-diff-chev', expanded ? '▾' : '▸'));
      toggleBtn.appendChild(svgNode(FOLDER_GLYPH_SVG));
      toggleBtn.appendChild(el('span', 'braid-set-proj-name', projName));
      if (traj.is_active) {
        toggleBtn.appendChild(el('span', 'braid-set-pill is-ok', tr.setSessionsActiveBadge));
      }
      if (traj.workspace_exists === false) {
        toggleBtn.appendChild(el('span', 'braid-set-pill is-warn', tr.setWsMissingBadge));
      } else if (!traj.workspace_root) {
        toggleBtn.appendChild(el('span', 'braid-set-pill is-neutral', tr.setWsUnknownPathBadge));
      }
      toggleBtn.appendChild(
        el(
          'span',
          'braid-set-proj-path braid-mono',
          formatWorkspaceLabel(traj.workspace_root || traj.id)
        )
      );
      toggleBtn.appendChild(
        el(
          'span',
          'braid-ins-muted braid-set-proj-meta',
          `${tr.setProjItemCount(traj.total || 0)} · ${formatByteSize(traj.bytes)}`
        )
      );
      toggleBtn.addEventListener('click', () => {
        if (st.expandedProjs.has(traj.id)) st.expandedProjs.delete(traj.id);
        else {
          st.expandedProjs.add(traj.id);
          if (!st.trajJobs.has(traj.id)) void loadTrajectoryJobs(traj.id);
        }
        render();
      });
      hdr.appendChild(toggleBtn);

      const trajJobs = st.trajJobs.get(traj.id) || [];
      const selSet = st.selectedJobs.get(traj.id) || new Set();
      const canSupportWsDel = Boolean(adapter && typeof adapter.deleteTrajectory === 'function');
      const bulkWrap = el('div', 'braid-set-traj-actions');
      if (expanded && trajJobs.length > 0) {
        const canArchive = Boolean(adapter && typeof adapter.archiveJobs === 'function');
        const unarchivedDoneIds = trajJobs
          .filter((j) => !j.archived_at && (j.status === 'done' || j.status === 'canceled'))
          .map((j) => j.id);
        if (canArchive && unarchivedDoneIds.length > 0) {
          const archDoneBtn = el('button', 'braid-mini-btn', tr.setSessionsArchiveDone);
          archDoneBtn.type = 'button';
          archDoneBtn.setAttribute('data-action', 'settings-archive-done');
          archDoneBtn.addEventListener(
            'click',
            () => void archiveTrajJobs(traj.id, unarchivedDoneIds, true)
          );
          bulkWrap.appendChild(archDoneBtn);
        }
        const finishedIds = trajJobs
          .filter((j) => j.status === 'done' || j.status === 'canceled')
          .map((j) => j.id);
        if (finishedIds.length > 0) {
          const cleanBtn = el('button', 'braid-mini-btn', tr.setSessionsCleanDone);
          cleanBtn.type = 'button';
          cleanBtn.addEventListener(
            'click',
            () => void deleteTrajJobs(traj.id, finishedIds, false)
          );
          bulkWrap.appendChild(cleanBtn);
        }
        if (selSet.size > 0) {
          if (canArchive) {
            const archSelBtn = el(
              'button',
              'braid-mini-btn',
              tr.setSessionsBatchArchive(selSet.size)
            );
            archSelBtn.type = 'button';
            archSelBtn.setAttribute('data-action', 'settings-batch-archive');
            archSelBtn.addEventListener(
              'click',
              () => void archiveTrajJobs(traj.id, [...selSet], true)
            );
            bulkWrap.appendChild(archSelBtn);
          }
          const delSelBtn = el(
            'button',
            'braid-mini-btn is-danger',
            tr.setSessionsBatchDel(selSet.size)
          );
          delSelBtn.type = 'button';
          delSelBtn.addEventListener(
            'click',
            () => void deleteTrajJobs(traj.id, [...selSet], false)
          );
          bulkWrap.appendChild(delSelBtn);
        }
      }
      if (canSupportWsDel) {
        // `can_delete_with_extras` is the explicit-confirm path (config.json / extra files).
        const wsCanDelete =
          traj.can_delete_with_extras !== undefined
            ? Boolean(traj.can_delete_with_extras)
            : traj.can_delete !== undefined
              ? Boolean(traj.can_delete)
              : !traj.is_active && (traj.total || 0) === 0;
        const wsKey = `ws:${traj.id}`;
        const wsConfirm = st.deleteConfirmKey === wsKey;
        const extrasList = Array.isArray(traj.extra_files) ? traj.extra_files : [];
        const extrasLabel = extrasList.length ? extrasList : traj.has_config ? ['config.json'] : [];
        const confirmLabel =
          extrasLabel.length > 0
            ? tr.setWsDeleteConfirmExtras(extrasLabel.slice(0, 2).join(', '))
            : tr.setWsDeleteConfirm;
        const delWsBtn = el(
          'button',
          `braid-mini-btn braid-set-ws-del${wsConfirm ? ' is-danger' : ''}`,
          wsConfirm ? confirmLabel : tr.setWsDeleteBtn
        );
        delWsBtn.type = 'button';
        delWsBtn.setAttribute('data-delete-trajectory', traj.id);
        delWsBtn.disabled = !wsCanDelete;
        delWsBtn.title = wsCanDelete
          ? tr.setWsDeleteScopeNote
          : formatWorkspaceBlockTip(
              traj.delete_block_reason || (traj.is_active ? 'active_workspace' : 'not_empty'),
              tr
            );
        delWsBtn.addEventListener('click', () => {
          if (!wsCanDelete) return;
          if (st.deleteConfirmKey === wsKey) {
            clearDelConfirm();
            void deleteWorkspaceRecord(traj);
            return;
          }
          clearDelConfirm();
          st.deleteConfirmKey = wsKey;
          st.deleteConfirmTimer = setTimeout(() => {
            st.deleteConfirmKey = null;
            st.deleteConfirmTimer = null;
            if (!st.destroyed) render();
          }, DELETE_CONFIRM_MS);
          render();
        });
        bulkWrap.appendChild(delWsBtn);
      }
      if (bulkWrap.children.length > 0) hdr.appendChild(bulkWrap);
      card.appendChild(hdr);

      if (expanded) {
        const body = el('div', 'braid-set-proj-body');
        if (st.trajLoading.has(traj.id) && !st.trajJobs.has(traj.id)) {
          body.appendChild(el('div', 'braid-ins-muted', tr.setSessionsLoading));
        } else {
          const sessionGroups = groupJobsBySession(
            trajJobs,
            st.sessionTitles,
            st.currentSessionId,
            tr,
            st.trajTrees.get(traj.id)
          );
          const visibleGroups = sessionGroups
            .map((grp) => {
              if (!q) return grp;
              const matchGrp =
                projName.toLowerCase().includes(q) || grp.title.toLowerCase().includes(q);
              const matchedJobs = matchGrp
                ? grp.jobs
                : grp.jobs.filter((j) =>
                    `${j.id} ${j.target} ${j.model || ''} ${j.prompt_preview || ''}`
                      .toLowerCase()
                      .includes(q)
                  );
              return matchedJobs.length > 0 ? Object.assign({}, grp, { jobs: matchedJobs }) : null;
            })
            .filter(Boolean);

          if (visibleGroups.length === 0) {
            body.appendChild(el('div', 'braid-ins-muted', tr.emptyWorkspaceTitle));
          } else {
            for (const grp of visibleGroups) {
              const sKey = `${traj.id}::${grp.key}`;
              const sOpen = st.expandedSessions.has(sKey) || Boolean(q);
              const sBox = el('div', `braid-set-sess-group${grp.isCurrent ? ' is-current' : ''}`);
              sBox.setAttribute('data-session-group', grp.key);

              const sHdr = el('div', 'braid-set-sess-hdr');
              const sToggle = el('button', 'braid-set-sess-btn');
              sToggle.type = 'button';
              sToggle.appendChild(el('span', 'braid-diff-chev', sOpen ? '▾' : '▸'));
              const sTitle = el('span', 'braid-set-sess-title', grp.title);
              sTitle.title = grp.fullTitle || grp.title;
              sToggle.appendChild(sTitle);
              if (grp.isCurrent) {
                sToggle.appendChild(el('span', 'braid-set-pill is-ok', tr.setSessionCurrentBadge));
              }
              if (grp.host) {
                sToggle.appendChild(
                  el('span', 'braid-set-pill is-neutral braid-mono', grp.host.toUpperCase())
                );
              }
              sToggle.appendChild(
                el('span', 'braid-ins-muted', tr.setSessionCount(grp.jobs.length))
              );
              sToggle.appendChild(el('span', 'braid-ins-muted', formatTimeTag(grp.latestAt, tr)));
              sToggle.addEventListener('click', () => {
                if (st.expandedSessions.has(sKey)) st.expandedSessions.delete(sKey);
                else st.expandedSessions.add(sKey);
                render();
              });
              sHdr.appendChild(sToggle);

              const scKey = `sess:${sKey}`;
              const scConfirm = st.deleteConfirmKey === scKey;
              const delSessBtn = el(
                'button',
                `braid-mini-btn braid-set-sess-del${scConfirm ? ' is-danger' : ''}`,
                scConfirm ? tr.deleteConfirmInline : tr.setSessionDelBtn
              );
              delSessBtn.type = 'button';
              delSessBtn.setAttribute('data-delete-session', grp.key);
              delSessBtn.addEventListener('click', () => {
                if (st.deleteConfirmKey === scKey) {
                  clearDelConfirm();
                  const ids = grp.jobs.map((j) => j.id);
                  const hasRun = grp.jobs.some((j) => j.status === 'running');
                  void deleteTrajJobs(traj.id, ids, hasRun);
                  return;
                }
                clearDelConfirm();
                st.deleteConfirmKey = scKey;
                st.deleteConfirmTimer = setTimeout(() => {
                  st.deleteConfirmKey = null;
                  st.deleteConfirmTimer = null;
                  if (!st.destroyed) render();
                }, DELETE_CONFIRM_MS);
                render();
              });
              sHdr.appendChild(delSessBtn);
              sBox.appendChild(sHdr);

              if (sOpen) {
                const jList = el('div', 'braid-set-sess-jobs');
                for (const job of grp.jobs) {
                  const row = el('div', 'braid-set-job-row');
                  const chk = el('input', 'braid-set-chk');
                  chk.type = 'checkbox';
                  chk.checked = selSet.has(job.id);
                  chk.addEventListener('change', () => {
                    let s = st.selectedJobs.get(traj.id);
                    if (!s) {
                      s = new Set();
                      st.selectedJobs.set(traj.id, s);
                    }
                    if (chk.checked) s.add(job.id);
                    else s.delete(job.id);
                    render();
                  });
                  row.appendChild(chk);
                  row.appendChild(brandIcon(job.target, 14));
                  row.appendChild(
                    el(
                      'span',
                      'braid-set-job-model braid-mono',
                      `${job.target} · ${shortModelLabel(job.model, job.effort)}`
                    )
                  );
                  row.appendChild(el('span', 'braid-set-job-prompt', job.prompt_preview || job.id));
                  row.appendChild(el('span', 'braid-ins-muted', formatTimeTag(job.started_at, tr)));
                  row.appendChild(statusIcon(job.status));

                  const openBtn = el('button', 'braid-ins-icon-btn');
                  openBtn.type = 'button';
                  openBtn.title = tr.inspectTip;
                  openBtn.appendChild(svgNode(EXPAND_GLYPH_SVG));
                  openBtn.addEventListener('click', () => {
                    openInspector({
                      job,
                      trajectoryId: traj.id,
                      adapter,
                      getLang: () => st.lang,
                      getEnabledAgents: () => st.enabledAgents,
                      onDeleted: () => {
                        void loadTrajectoryJobs(traj.id);
                        void loadTrajectories();
                      },
                    });
                  });
                  row.appendChild(openBtn);

                  const cKey = `${traj.id}:${job.id}`;
                  const isConfirm = st.deleteConfirmKey === cKey;
                  const delBtn = el(
                    'button',
                    isConfirm ? 'braid-mini-btn is-danger' : 'braid-ins-icon-btn braid-set-row-del',
                    isConfirm ? tr.deleteConfirmInline : ''
                  );
                  delBtn.type = 'button';
                  delBtn.title = tr.deleteTip;
                  if (!isConfirm) delBtn.appendChild(svgNode(TRASH_GLYPH_SVG));
                  delBtn.addEventListener('click', () => {
                    if (st.deleteConfirmKey === cKey) {
                      clearDelConfirm();
                      void deleteTrajJobs(traj.id, [job.id], job.status === 'running');
                      return;
                    }
                    clearDelConfirm();
                    st.deleteConfirmKey = cKey;
                    st.deleteConfirmTimer = setTimeout(() => {
                      st.deleteConfirmKey = null;
                      st.deleteConfirmTimer = null;
                      if (!st.destroyed) render();
                    }, DELETE_CONFIRM_MS);
                    render();
                  });
                  row.appendChild(delBtn);
                  jList.appendChild(row);
                }
                sBox.appendChild(jList);
              }
              body.appendChild(sBox);
            }
          }
        }
        card.appendChild(body);
      }
      frag.appendChild(card);
    }
    return frag;
  }

  function renderRuntimeTab(tr) {
    const frag = el('div', 'braid-set-section');
    const cfg = st.config || {};
    const uiCfg = cfg.ui || {};

    // Appearance & 6 Claude-Style Color Palettes
    const aHdr = el('div', 'braid-set-group-hdr');
    aHdr.appendChild(el('div', 'braid-set-group-title', tr.setAppearanceGroup));
    aHdr.appendChild(el('div', 'braid-set-group-desc', tr.setAppearanceDesc));
    frag.appendChild(aHdr);

    const appCard = el('div', 'braid-set-card braid-set-form');
    const themeRow = el('div', 'braid-set-form-row');
    themeRow.appendChild(el('span', 'braid-set-form-label', tr.setThemeModeLabel));
    const curTheme = uiCfg.theme || st.themeMode || 'system';
    const themeSeg = el('div', 'braid-set-seg');
    for (const opt of [
      { id: 'system', label: tr.setThemeSystem },
      { id: 'light', label: tr.setThemeLight },
      { id: 'dark', label: tr.setThemeDark },
    ]) {
      const b = el(
        'button',
        `braid-set-seg-btn${curTheme === opt.id ? ' is-active' : ''}`,
        opt.label
      );
      b.type = 'button';
      b.setAttribute('data-theme-mode', opt.id);
      b.addEventListener('click', () => {
        st.themeMode = opt.id;
        applyBraidAppearance(st.palette, st.themeMode, root);
        void applyPatch({ ui: { theme: opt.id } }, true);
        render();
      });
      themeSeg.appendChild(b);
    }
    themeRow.appendChild(themeSeg);
    appCard.appendChild(themeRow);
    appCard.appendChild(el('div', 'braid-set-divider'));

    const palLabel = el('div', 'braid-set-form-label', tr.setPaletteLabel);
    appCard.appendChild(palLabel);
    const curPal = uiCfg.palette || st.palette || 'claude';
    const isDarkPreview = curTheme === 'dark';
    const palGrid = el('div', 'braid-palette-grid');
    for (const pal of BRAID_PALETTES) {
      const active = curPal === pal.id;
      const card = el('button', `braid-palette-card${active ? ' is-selected' : ''}`);
      card.type = 'button';
      card.setAttribute('data-palette-id', pal.id);
      const prev = el('div', 'braid-palette-preview');
      const sb = el('span', 'braid-palette-prev-sb');
      sb.style.background = isDarkPreview ? pal.darkSb : pal.sb;
      const main = el('span', 'braid-palette-prev-main');
      main.style.background = isDarkPreview ? pal.darkBg : pal.bg;
      const bub = el('span', 'braid-palette-prev-bubble');
      bub.style.background = isDarkPreview ? 'rgba(255,255,255,0.12)' : pal.bubble;
      const dot = el('span', 'braid-palette-prev-dot');
      dot.style.background = pal.accent;
      main.appendChild(bub);
      main.appendChild(dot);
      prev.appendChild(sb);
      prev.appendChild(main);
      card.appendChild(prev);

      const meta = el('div', 'braid-palette-meta');
      meta.appendChild(el('span', 'braid-palette-name', st.lang === 'zh' ? pal.zh : pal.en));
      if (active) meta.appendChild(el('span', 'braid-palette-check', '✓'));
      card.appendChild(meta);

      card.addEventListener('click', () => {
        st.palette = pal.id;
        applyBraidAppearance(st.palette, st.themeMode, root);
        void applyPatch({ ui: { palette: pal.id } }, true);
        render();
      });
      palGrid.appendChild(card);
    }
    appCard.appendChild(palGrid);
    frag.appendChild(appCard);

    const gHdr = el('div', 'braid-set-group-hdr');
    gHdr.appendChild(el('div', 'braid-set-group-title', tr.setSecurityGroup));
    gHdr.appendChild(el('div', 'braid-set-group-desc', tr.setSecurityDesc));
    frag.appendChild(gHdr);

    const mode = deriveSecurityMode(cfg);
    const radioGrid = el('div', 'braid-set-radio-grid');
    const modes = [
      {
        id: 'full',
        title: tr.setPermFullTitle,
        desc: tr.setPermFullDesc,
        patch: { permissions: 'unrestricted', defaultReadonly: false },
      },
      {
        id: 'restricted',
        title: tr.setPermRestrictedTitle,
        desc: tr.setPermRestrictedDesc,
        patch: { permissions: 'restricted', defaultReadonly: false },
      },
      {
        id: 'readonly',
        title: tr.setPermReadonlyTitle,
        desc: tr.setPermReadonlyDesc,
        patch: { defaultReadonly: true },
      },
    ];
    for (const m of modes) {
      const card = el('button', `braid-set-radio-card${mode === m.id ? ' is-selected' : ''}`);
      card.type = 'button';
      card.setAttribute('data-security-mode', m.id);
      const top = el('div', 'braid-set-radio-top');
      top.appendChild(el('span', `braid-set-radio-dot${mode === m.id ? ' is-on' : ''}`));
      top.appendChild(el('strong', '', m.title));
      card.appendChild(top);
      card.appendChild(el('div', 'braid-set-radio-desc', m.desc));
      card.addEventListener('click', () => void applyPatch(m.patch));
      radioGrid.appendChild(card);
    }
    frag.appendChild(radioGrid);

    const pHdr = el('div', 'braid-set-group-hdr');
    pHdr.appendChild(el('div', 'braid-set-group-title', tr.setPrefsGroup));
    frag.appendChild(pHdr);

    const prefCard = el('div', 'braid-set-card braid-set-form');

    // Notifications toggle
    const notifyRow = el('div', 'braid-set-form-row');
    const nInfo = el('div', 'braid-set-agent-info');
    nInfo.appendChild(el('span', 'braid-set-form-label', tr.setNotifyLabel));
    nInfo.appendChild(el('div', 'braid-set-agent-sub', tr.setNotifyDesc));
    notifyRow.appendChild(nInfo);
    notifyRow.appendChild(
      buildToggle(Boolean(uiCfg.notifyOnFinish), tr.setNotifyLabel, (next) => {
        if (next && typeof Notification !== 'undefined' && Notification.permission === 'default') {
          try {
            void Notification.requestPermission();
          } catch {}
        }
        void applyPatch({ ui: { notifyOnFinish: next } });
      })
    );
    prefCard.appendChild(notifyRow);
    prefCard.appendChild(el('div', 'braid-set-divider'));

    // Sound level segmented picker with live chime preview
    const soundRow = el('div', 'braid-set-form-row');
    const sInfo = el('div', 'braid-set-agent-info');
    sInfo.appendChild(el('span', 'braid-set-form-label', tr.setSoundLabel));
    sInfo.appendChild(el('div', 'braid-set-agent-sub', tr.setSoundDesc));
    soundRow.appendChild(sInfo);
    const curSound = uiCfg.soundOnFinish || 'off';
    const soundSeg = el('div', 'braid-set-seg');
    for (const opt of [
      { id: 'off', label: tr.setSoundOff },
      { id: 'soft', label: tr.setSoundSoft },
      { id: 'crisp', label: tr.setSoundCrisp },
    ]) {
      const b = el(
        'button',
        `braid-set-seg-btn${curSound === opt.id ? ' is-active' : ''}`,
        opt.label
      );
      b.type = 'button';
      b.setAttribute('data-sound-mode', opt.id);
      b.addEventListener('click', () => {
        if (opt.id !== 'off' && typeof playBraidChime === 'function') playBraidChime(opt.id);
        void applyPatch({ ui: { soundOnFinish: opt.id } });
      });
      soundSeg.appendChild(b);
    }
    soundRow.appendChild(soundSeg);
    prefCard.appendChild(soundRow);
    prefCard.appendChild(el('div', 'braid-set-divider'));

    // Group multi-turn threads toggle
    const grpRow = el('div', 'braid-set-form-row');
    const gInfo = el('div', 'braid-set-agent-info');
    gInfo.appendChild(el('span', 'braid-set-form-label', tr.setGroupThreadsLabel));
    gInfo.appendChild(el('div', 'braid-set-agent-sub', tr.setGroupThreadsDesc));
    grpRow.appendChild(gInfo);
    grpRow.appendChild(
      buildToggle(uiCfg.groupThreads !== false, tr.setGroupThreadsLabel, (next) => {
        void applyPatch({ ui: { groupThreads: next } });
      })
    );
    prefCard.appendChild(grpRow);
    prefCard.appendChild(el('div', 'braid-set-divider'));

    // Language switch
    const langRow = el('div', 'braid-set-form-row');
    langRow.appendChild(el('span', 'braid-set-form-label', tr.setGeneralLang));
    const langSeg = el('div', 'braid-set-seg');
    for (const code of ['zh', 'en']) {
      const b = el(
        'button',
        `braid-set-seg-btn${st.lang === code ? ' is-active' : ''}`,
        code === 'zh' ? '中文' : 'English'
      );
      b.type = 'button';
      b.addEventListener('click', () => {
        st.lang = code;
        try {
          localStorage.setItem(LANG_STORAGE_KEY, code);
        } catch {}
        void applyPatch({ ui: { lang: code } }, true);
        render();
      });
      langSeg.appendChild(b);
    }
    langRow.appendChild(langSeg);
    prefCard.appendChild(langRow);
    frag.appendChild(prefCard);

    // Timeouts, retention & config file
    const tHdr = el('div', 'braid-set-group-hdr');
    tHdr.appendChild(el('div', 'braid-set-group-title', tr.setTimeoutGroup));
    frag.appendChild(tHdr);

    const timeouts = cfg.timeouts || {};
    const formCard = el('div', 'braid-set-card braid-set-form');
    const makeRow = (label, inputEl, hintText) => {
      const row = el('div', 'braid-set-form-row');
      const lCol = el('div', 'braid-set-form-label-col');
      lCol.appendChild(el('label', 'braid-set-form-label', label));
      if (hintText) lCol.appendChild(el('div', 'braid-set-form-hint', hintText));
      row.appendChild(lCol);
      row.appendChild(inputEl);
      formCard.appendChild(row);
    };

    const initSend = timeouts.send || '60m';
    const initAsk = timeouts.ask || '2m';
    const initRet = Math.max(1, Math.min(500, parseInt(cfg.maxRetainedJobs, 10) || 50));
    const committed = { send: initSend, ask: initAsk, maxRet: initRet };

    const sendTo = el('input', 'braid-set-input braid-mono');
    sendTo.type = 'text';
    sendTo.value = initSend;
    sendTo.setAttribute('data-setting-input', 'timeout-send');
    makeRow(tr.setSendTimeout, sendTo, tr.setTimeoutHint);

    const askTo = el('input', 'braid-set-input braid-mono');
    askTo.type = 'text';
    askTo.value = initAsk;
    askTo.setAttribute('data-setting-input', 'timeout-ask');
    makeRow(tr.setAskTimeout, askTo, tr.setTimeoutHint);

    const retInp = el('input', 'braid-set-input braid-mono');
    retInp.type = 'number';
    retInp.min = '1';
    retInp.max = '500';
    retInp.value = String(initRet);
    retInp.setAttribute('data-setting-input', 'max-retained');
    makeRow(tr.setMaxRetained, retInp, tr.setRetainedHint);

    const commitRuntimeFields = () => {
      const nextSend = sendTo.value.trim() || '60m';
      const nextAsk = askTo.value.trim() || '2m';
      const nextRet = Math.max(1, Math.min(500, parseInt(retInp.value, 10) || 50));
      retInp.value = String(nextRet);
      if (
        nextSend === committed.send &&
        nextAsk === committed.ask &&
        nextRet === committed.maxRet
      ) {
        return;
      }
      const prev = { ...committed };
      committed.send = nextSend;
      committed.ask = nextAsk;
      committed.maxRet = nextRet;
      void applyPatch({
        maxRetainedJobs: nextRet,
        timeouts: { send: nextSend, ask: nextAsk },
      }).then((ok) => {
        if (!ok) Object.assign(committed, prev);
      });
    };
    for (const inp of [sendTo, askTo, retInp]) {
      inp.addEventListener('change', commitRuntimeFields);
      inp.addEventListener('blur', commitRuntimeFields);
      inp.addEventListener('keydown', (ev) => {
        if (ev && ev.key === 'Enter') {
          commitRuntimeFields();
          if (typeof inp.blur === 'function') inp.blur();
        }
      });
    }

    const hideCostWrap = el('label', 'braid-toggle');
    const hideCostCb = el('input', '');
    hideCostCb.type = 'checkbox';
    hideCostCb.checked = Boolean(cfg.ui && cfg.ui.hideCostWarnings);
    hideCostCb.setAttribute('data-setting-toggle', 'hide-cost');
    hideCostCb.addEventListener('change', () => {
      void applyPatch({ ui: { hideCostWarnings: Boolean(hideCostCb.checked) } });
    });
    hideCostWrap.appendChild(hideCostCb);
    hideCostWrap.appendChild(el('span', 'braid-toggle-track'));
    makeRow(tr.setUsageHideCost, hideCostWrap, tr.setUsageHideCostHint);

    if (st.usageLedger && st.usageLedger.totals) {
      const ut = st.usageLedger.totals;
      const hideCost = Boolean(cfg.ui && cfg.ui.hideCostWarnings);
      const uCard = el('div', 'braid-usage-card');
      uCard.setAttribute('data-usage-ledger', 'true');
      uCard.appendChild(el('div', 'braid-set-form-label', tr.setUsageTitle));
      if (ut.jobs === 0) {
        uCard.appendChild(el('div', 'braid-ins-muted', tr.setUsageEmpty));
      } else {
        const statsLine = el('div', 'braid-usage-stats braid-mono');
        const parts = [
          `${ut.jobs} jobs`,
          `in ${formatNumberCompact(ut.input_tokens)}`,
          `out ${formatNumberCompact(ut.output_tokens)}`,
        ];
        if (ut.cached_tokens > 0) parts.push(`cache ${formatNumberCompact(ut.cached_tokens)}`);
        if (!hideCost && ut.cost_usd > 0) parts.push(`$${ut.cost_usd.toFixed(4)}`);
        statsLine.textContent = parts.join(' · ');
        uCard.appendChild(statsLine);
      }
      formCard.appendChild(uCard);
    }

    formCard.appendChild(el('div', 'braid-set-divider'));
    const pathRow = el('div', 'braid-set-form-row');
    const pathLeft = el('div', 'braid-set-agent-info');
    pathLeft.appendChild(el('span', 'braid-set-form-label', tr.setGeneralConfigPath));
    pathLeft.appendChild(
      el('div', 'braid-set-agent-sub braid-mono', st.configPath || '~/.braid/config.json')
    );
    pathRow.appendChild(pathLeft);
    const pathBtns = el('div', 'braid-set-inline-btns');
    const viewBtn = el('button', 'braid-ins-btn', tr.setViewConfigBtn);
    viewBtn.type = 'button';
    viewBtn.addEventListener('click', () => {
      st.showConfigJson = !st.showConfigJson;
      render();
    });
    pathBtns.appendChild(viewBtn);
    const openBtn = el('button', 'braid-ins-btn', tr.setOpenConfigBtn);
    openBtn.type = 'button';
    openBtn.addEventListener('click', () => void handleOpenConfig());
    pathBtns.appendChild(openBtn);
    pathRow.appendChild(pathBtns);
    formCard.appendChild(pathRow);
    if (st.showConfigJson) {
      formCard.appendChild(el('pre', 'braid-ins-raw braid-mono', JSON.stringify(cfg, null, 2)));
    }
    frag.appendChild(formCard);
    return frag;
  }

  function render() {
    if (st.destroyed) return;
    const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
    const keepSearchFocus = Boolean(sessionSearchRef && activeEl === sessionSearchRef);
    const prevSelStart =
      keepSearchFocus && typeof sessionSearchRef.selectionStart === 'number'
        ? sessionSearchRef.selectionStart
        : null;
    const prevSelEnd =
      keepSearchFocus && typeof sessionSearchRef.selectionEnd === 'number'
        ? sessionSearchRef.selectionEnd
        : null;
    sessionSearchRef = null;
    refModelsBtnRef = null;

    const tr = t();
    root.textContent = '';

    const hdr = el('header', 'braid-set-hdr');
    const brand = el('div', 'braid-set-brand');
    brand.appendChild(svgNode(PIXEL_BRAID_SVG));
    const titleWrap = el('div', '');
    titleWrap.appendChild(el('h1', 'braid-set-title', tr.setTitle));
    titleWrap.appendChild(el('div', 'braid-set-sub', tr.setSub));
    brand.appendChild(titleWrap);
    hdr.appendChild(brand);

    const hdrActions = el('div', 'braid-set-hdr-actions');

    if (adapter && adapter.runDoctor) {
      const scanBtn = el('button', 'braid-set-cta');
      scanBtn.type = 'button';
      scanBtn.disabled = st.scanning;
      scanBtn.appendChild(svgNode(BOLT_GLYPH_SVG));
      scanBtn.appendChild(el('span', '', st.scanning ? tr.setScanningBtn : tr.setScanBtn));
      scanBtn.addEventListener('click', () => void runDoctorScan());
      hdrActions.appendChild(scanBtn);
    }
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

    const tabs = el('nav', 'braid-set-tabs');
    const tabDefs = [
      { id: 'agents', label: tr.setTabAgents },
      { id: 'sessions', label: tr.setTabSessions },
      { id: 'runtime', label: tr.setTabRuntime },
    ];
    for (const def of tabDefs) {
      const btn = el(
        'button',
        `braid-set-tab${st.activeTab === def.id ? ' is-active' : ''}`,
        def.label
      );
      btn.type = 'button';
      btn.setAttribute('data-settings-tab', def.id);
      btn.addEventListener('click', () => {
        if (st.activeTab !== def.id && mpInstance && mpInstance.hasOpenMenu()) {
          mpInstance.closeMenu();
        }
        st.activeTab = def.id;
        if (def.id === 'sessions') {
          void loadTrajectories({
            silent: Boolean(st.trajectories),
            refreshExpanded: Boolean(st.trajectories),
          });
        }
        if (
          def.id === 'runtime' &&
          !st.usageLedger &&
          !st.usageLoading &&
          adapter &&
          adapter.fetchUsage
        ) {
          st.usageLoading = true;
          void adapter
            .fetchUsage({ days: 30, all: true })
            .then((res) => {
              if (!st.destroyed && res && res.ok) st.usageLedger = res;
            })
            .catch(() => {})
            .finally(() => {
              st.usageLoading = false;
              if (!st.destroyed) render();
            });
        }
        render();
      });
      tabs.appendChild(btn);
    }
    root.appendChild(tabs);

    const body = el('div', 'braid-set-body');
    if (st.activeTab === 'agents') body.appendChild(renderAgentsAndModelsTab(tr));
    else if (st.activeTab === 'sessions') body.appendChild(renderSessionsTab(tr));
    else body.appendChild(renderRuntimeTab(tr));
    root.appendChild(body);

    if (keepSearchFocus && sessionSearchRef) {
      focusSafe(sessionSearchRef);
      if (
        prevSelStart !== null &&
        prevSelEnd !== null &&
        typeof sessionSearchRef.setSelectionRange === 'function'
      ) {
        try {
          sessionSearchRef.setSelectionRange(prevSelStart, prevSelEnd);
        } catch {
          /* ignore unsupported input types */
        }
      }
    }
  }

  applyBraidAppearance(st.palette, st.themeMode, root);
  render();
  if (st.activeTab === 'sessions') void loadTrajectories();
  void loadSettings(false).then((res) => {
    if (!st.destroyed && !(res && res.targets)) void loadSettings(true);
  });

  return {
    refresh() {
      void loadSettings(true);
    },
    setTab(tabId) {
      const nextTab =
        tabId === 'models'
          ? 'agents'
          : tabId === 'security' || tabId === 'general'
            ? 'runtime'
            : tabId;
      if (st.activeTab !== nextTab && mpInstance && mpInstance.hasOpenMenu()) {
        mpInstance.closeMenu();
      }
      st.activeTab = nextTab;
      if (st.activeTab === 'sessions') {
        void loadTrajectories({
          silent: Boolean(st.trajectories),
          refreshExpanded: Boolean(st.trajectories),
        });
      }
      render();
    },
    destroy() {
      st.destroyed = true;
      mpState.destroyed = true;
      clearDelConfirm();
      if (mpInstance) mpInstance.destroy();
      container.textContent = '';
    },
  };
}

function openSettingsModal(adapter, opts) {
  if (typeof document === 'undefined' || !document.body) return null;
  const host = adapter && adapter.host === 'dsh' ? 'dsh' : 'agy';
  const overlay = el('div', 'braid-modal-overlay');
  overlay.setAttribute('data-braid-host', host);
  overlay.setAttribute('data-braid-palette', readSavedPalette());
  const dialog = el('div', 'braid-modal-dialog braid-modal-settings');
  overlay.appendChild(dialog);
  let inst = null;
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    if (typeof document.removeEventListener === 'function') {
      document.removeEventListener('keydown', onKey);
    }
    if (inst) inst.destroy();
    if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
  };
  const onKey = (ev) => {
    if (ev && ev.key === 'Escape') close();
  };
  overlay.addEventListener('click', (ev) => {
    if (ev && ev.target === overlay) close();
  });
  if (typeof document.addEventListener === 'function') {
    document.addEventListener('keydown', onKey);
  }
  document.body.appendChild(overlay);
  inst = mountSettings(dialog, adapter, Object.assign({}, opts, { onClose: close }));
  return { close };
}

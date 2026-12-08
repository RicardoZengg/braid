/* Board header: quick agent strip, settings drawer, agent toggles and section counters. */
function createBoardHeader(ctx) {
  const {
    state,
    t,
    adapter,
    capSub,
    zhOpt,
    enOpt,
    gearBtn,
    quickStrip,
    drawerCollapse,
    agentsGroup,
    agentsTitle,
    agentsSub,
    agentsGrid,
    fullSettingsBtn,
    sectionTitleText,
    workspaceBtn,
    workspaceBtnText,
    workspaceCountEl,
    archivedBtn,
    archivedBtnText,
    archivedCountEl,
    refreshBtn,
    workspaceStrip,
    errorBanner,
    modelPicker,
    hasQuickSettings,
  } = ctx;

  function renderQuickStrip(tr, canInsert) {
    const enabledList = AGENT_IDS.filter((id) => state.enabledAgents[id] !== false);
    const sig = JSON.stringify([
      state.lang,
      canInsert,
      enabledList,
      [...state.copiedKeys].filter((k) => k.startsWith('cap:')),
    ]);
    if (state.quickStripSig === sig) return;
    state.quickStripSig = sig;
    quickStrip.textContent = '';
    if (enabledList.length === 0) {
      const empty = el('div', 'braid-quick-empty');
      empty.appendChild(el('span', '', tr.quickEmpty));
      if (hasQuickSettings) {
        const openBtn = el('button', 'braid-link-btn', tr.quickEmptyOpen);
        openBtn.type = 'button';
        openBtn.addEventListener('click', () => {
          if (!state.settingsOpen) ctx.toggleSettingsDrawer();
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
      btn.addEventListener('click', () => void ctx.triggerDraftOrCopy(`${cmd} `, copyKey));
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
    if (state.agentTogglesSig === sig) return;
    state.agentTogglesSig = sig;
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
      item.addEventListener('click', () => void ctx.toggleAgentEnabled(id));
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
    if (state.settingsOpen) {
      // First open is what pulls UI prefs; the board's first paint stays fetch-free.
      if (typeof ctx.loadUiPrefs === 'function') ctx.loadUiPrefs();
      modelPicker.render();
    }

    sectionTitleText.textContent = tr.tasksTitle;
    // Count the collapsed thread roots, not raw jobs: the list, the workbench and these two
    // counters must agree even when a conversation has several turns. An empty expansion set
    // keeps a user-expanded thread from making the header jump.
    const groupThreads = state.uiPrefs.groupThreads !== false;
    const countRows = (list) => collapseThreadedJobs(list, groupThreads, new Set()).length;
    const activeCount = countRows(state.jobs.filter((j) => !j.archived_at));
    const archivedCount = countRows(state.jobs.filter((j) => Boolean(j.archived_at)));
    workspaceBtnText.textContent = tr.scopeWorkspace;
    archivedBtnText.textContent = tr.scopeArchived;
    workspaceCountEl.textContent = String(activeCount);
    archivedCountEl.textContent = String(archivedCount);
    workspaceBtn.dataset.active = String(state.scope === 'workspace');
    archivedBtn.dataset.active = String(state.scope === 'archived');
    workspaceBtn.setAttribute('aria-selected', String(state.scope === 'workspace'));
    archivedBtn.setAttribute('aria-selected', String(state.scope === 'archived'));

    refreshBtn.dataset.refreshing = String(state.manualRefreshing);
    refreshBtn.title = tr.refreshTip;

    workspaceStrip.textContent = formatWorkspaceLabel(state.workspace);
    workspaceStrip.title = state.workspace || '';
    errorBanner.hidden = !state.error;
    errorBanner.textContent = state.error || '';
  }

  return { renderQuickStrip, renderAgentToggles, renderHeaderAndCaps };
}

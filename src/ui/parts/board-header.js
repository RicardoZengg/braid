/* Board header: settings drawer, agent toggles and section counters. */
function createBoardHeader(ctx) {
  const {
    state,
    t,
    adapter,
    capSub,
    zhOpt,
    enOpt,
    gearBtn,
    drawerCollapse,
    agentsGroup,
    agentsTitle,
    agentsSub,
    agentsGrid,
    fullSettingsBtn,
    sectionTitleText,
    sessionBadgeText,
    sessionCountEl,
    refreshBtn,
    dispatchBtn,
    dispatchBtnText,
    workspaceStrip,
    errorBanner,
    modelPicker,
  } = ctx;

  function renderAgentToggles(tr) {
    const canPatch = Boolean(adapter && typeof adapter.patchSettings === 'function');
    agentsGroup.hidden = !canPatch;
    if (!canPatch || !state.settingsOpen) return;
    agentsTitle.textContent = tr.settingsAgentsTitle;
    agentsSub.textContent = tr.settingsAgentsSub;
    const sig = JSON.stringify([
      state.lang,
      state.enabledAgents,
      state.uiPrefs?.agentOrder,
      showSecondaryAgentsEnabled(state.uiPrefs),
    ]);
    if (state.agentTogglesSig === sig) return;
    state.agentTogglesSig = sig;
    agentsGrid.textContent = '';
    for (const id of visibleAgentIds(state.uiPrefs)) {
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
    capSub.textContent = tr.capSub;
    zhOpt.dataset.active = String(state.lang === 'zh');
    enOpt.dataset.active = String(state.lang === 'en');
    gearBtn.dataset.active = String(state.settingsOpen);
    gearBtn.setAttribute('aria-expanded', String(state.settingsOpen));
    gearBtn.title = tr.settingsTip;
    drawerCollapse.dataset.open = String(state.settingsOpen);
    drawerCollapse.setAttribute('aria-hidden', String(!state.settingsOpen));

    fullSettingsBtn.textContent = tr.openFullSettingsBtn;
    renderAgentToggles(tr);
    if (state.settingsOpen) {
      // First open is what pulls UI prefs; the board's first paint stays fetch-free.
      if (typeof ctx.loadUiPrefs === 'function') ctx.loadUiPrefs();
      modelPicker.render();
    }

    sectionTitleText.textContent = tr.tasksTitle;
    // The count mirrors the visible cards: collapsed thread roots of this session's live jobs.
    // An empty expansion set keeps a user-expanded thread from making the header jump.
    const groupThreads = state.uiPrefs.groupThreads !== false;
    const sessionJobs = state.jobs.filter((j) => Boolean(j.caller_match) && !j.archived_at);
    sessionBadgeText.textContent = tr.thisSession;
    sessionCountEl.textContent = String(
      collapseThreadedJobs(sessionJobs, groupThreads, new Set()).length
    );
    sessionCountEl.dataset.sessionCount = sessionCountEl.textContent;

    refreshBtn.dataset.refreshing = String(state.manualRefreshing);
    refreshBtn.title = tr.refreshTip;
    refreshBtn.setAttribute('aria-label', tr.refreshTip);
    if (dispatchBtn) {
      dispatchBtn.title = tr.dispatchTaskBtn;
      dispatchBtn.setAttribute('aria-label', tr.dispatchTaskBtn);
    }
    if (dispatchBtnText && dispatchBtnText.textContent !== tr.dispatchTaskBtn) {
      dispatchBtnText.textContent = tr.dispatchTaskBtn;
    }

    workspaceStrip.textContent = formatWorkspaceLabel(state.workspace);
    workspaceStrip.title = state.workspace || '';
    workspaceStrip.dataset.workspacePath = state.workspace || '';
    errorBanner.hidden = !state.error;
    errorBanner.textContent = state.error || '';
  }

  return { renderAgentToggles, renderHeaderAndCaps };
}

/* Agents & models settings tab. */
function renderSettingsAgentsTab(ctx, tr) {
  const { st, mpState, adapter } = ctx;
  const render = () => ctx.render();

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
      ctx.refreshModels();
    });
    ctx.refModelsBtnRef = refModelsBtn;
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
  const cards = new Map(SETTINGS_AGENT_META.map((meta) => [meta.id, meta]));
  const enabledHandle = ctx.order.bind(enabledWrap, '', true);
  const disabledHandle = ctx.order.bind(disabledWrap, '', false);
  ctx.order.feedback(frag, '');
  for (const id of visibleAgentIds(st.uiPrefs, cards.keys(), ctx.order.ids('', cards.keys()))) {
    const meta = cards.get(id);
    if (!meta) continue;
    const enabled = st.enabledAgents[meta.id] !== false;
    if (!enabled) disabledCount += 1;
    const tInfo = st.targets && st.targets[meta.id];
    const contract = st.contracts && st.contracts[meta.id];
    const card = el('div', `braid-set-card braid-set-agent-card${enabled ? '' : ' is-disabled'}`);
    card.setAttribute('data-agent-id', meta.id);
    const row = el('div', 'braid-set-agent-row');
    const left = el('div', 'braid-set-agent-left');
    const handle = enabled ? enabledHandle : disabledHandle;
    left.appendChild(handle(card, meta.id, meta.label));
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
    if (enabled && adapter?.listModels) {
      const reload = el('button', 'braid-mini-btn braid-set-agent-reload', '↻');
      reload.type = 'button';
      reload.title = tr.setRefreshModelsBtn + ' · ' + meta.label;
      reload.setAttribute('aria-label', reload.title);
      reload.setAttribute('data-action', 'refresh-agent-models');
      reload.addEventListener('click', () => ctx.refreshModel(meta.id));
      row.appendChild(reload);
    }
    row.appendChild(
      buildSettingsToggle(enabled, meta.label, (next) => {
        st.enabledAgents[meta.id] = next;
        void ctx.applyPatch({ agents: { [meta.id]: { enabled: next } } });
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
    if (enabled) {
      const curStall =
        (st.config &&
          st.config.defaults &&
          st.config.defaults[meta.id] &&
          st.config.defaults[meta.id].stallTimeout) ||
        null;
      const slowRow = el('div', 'braid-set-agent-slow-row');
      slowRow.setAttribute('data-slow-tolerance-target', meta.id);
      const slowInfo = el('div', 'braid-set-agent-slow-info');
      slowInfo.appendChild(el('span', 'braid-set-agent-slow-label', tr.setSlowToleranceLabel));
      const activeText = curStall
        ? curStall === 'none'
          ? tr.setSlowToleranceNoLimit
          : curStall
        : tr.setSlowToleranceDefault;
      slowInfo.appendChild(el('span', 'braid-set-agent-slow-sep', '·'));
      slowInfo.appendChild(el('span', 'braid-set-agent-slow-sub', activeText));
      slowRow.appendChild(slowInfo);
      const slowControls = el('div', 'braid-set-agent-slow-controls');
      const slowToggle = buildSettingsToggle(
        Boolean(curStall),
        tr.setSlowToleranceLabel,
        (next) => {
          void ctx.applyPatch({ defaults: { [meta.id]: { stallTimeout: next ? '10m' : null } } });
        }
      );
      slowToggle.classList.add('is-compact');
      slowToggle.setAttribute('data-action', 'toggle-slow-tolerance');
      slowToggle.setAttribute('data-target', meta.id);
      slowControls.appendChild(slowToggle);
      if (curStall) {
        const seg = el('div', 'braid-set-slow-seg');
        for (const preset of ['5m', '10m', '15m', 'none']) {
          const presets = el(
            'button',
            `braid-set-slow-seg-btn${curStall === preset ? ' is-active' : ''}`,
            preset === 'none' ? tr.setSlowToleranceNoLimit : preset
          );
          presets.type = 'button';
          presets.setAttribute('data-stall-preset', preset);
          presets.addEventListener('click', () => {
            void ctx.applyPatch({ defaults: { [meta.id]: { stallTimeout: preset } } });
          });
          seg.appendChild(presets);
        }
        slowControls.appendChild(seg);
      }
      slowRow.appendChild(slowControls);
      card.appendChild(slowRow);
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

  const secondaryIds = AGENT_IDS.filter((id) => !PRIMARY_AGENT_IDS.includes(id));
  const allSecondaryEnabled =
    showSecondaryAgentsEnabled(st.uiPrefs) &&
    secondaryIds.every((id) => st.enabledAgents[id] !== false);
  if (!allSecondaryEnabled) {
    const secondaryRow = el('div', 'braid-set-form-row braid-set-secondary-card');
    const secondaryInfo = el('div', 'braid-set-agent-info');
    secondaryInfo.appendChild(el('span', 'braid-set-form-label', tr.setShowSecondaryAgents));
    secondaryInfo.appendChild(el('div', 'braid-set-agent-sub', tr.setShowSecondaryAgentsDesc));
    secondaryRow.appendChild(secondaryInfo);
    const secondaryToggle = buildSettingsToggle(
      showSecondaryAgentsEnabled(st.uiPrefs),
      tr.setShowSecondaryAgents,
      (next) => {
        void ctx.applyPatch({ ui: { showSecondaryAgents: next } });
      }
    );
    secondaryToggle.setAttribute('data-action', 'toggle-secondary-agents');
    secondaryToggle.setAttribute('data-setting', 'showSecondaryAgents');
    secondaryRow.appendChild(secondaryToggle);
    frag.appendChild(secondaryRow);
  }

  if (Object.keys(slotMap).length > 0) ctx.ensureModelPicker(slotMap, savedSlotMap);
  return frag;
}

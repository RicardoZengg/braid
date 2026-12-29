/* Runtime settings tab: appearance, palettes, security, prefs, timeouts, usage, config. */
function renderSettingsRuntimeTab(ctx, tr) {
  const { st, root } = ctx;
  const render = () => ctx.render();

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
  const curTheme = st.themeMode || uiCfg.theme || 'system';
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
      void ctx.applyPatch({ ui: { theme: opt.id } }, true);
      render();
    });
    themeSeg.appendChild(b);
  }
  themeRow.appendChild(themeSeg);
  appCard.appendChild(themeRow);
  appCard.appendChild(el('div', 'braid-set-divider'));

  const palLabel = el('div', 'braid-set-form-label', tr.setPaletteLabel);
  appCard.appendChild(palLabel);
  const curPal = st.palette || uiCfg.palette || 'claude';
  const isDarkPreview =
    curTheme === 'dark' ||
    (curTheme === 'system' && document.documentElement?.dataset?.braidTheme === 'dark');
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
    bub.style.background = isDarkPreview
      ? 'color-mix(in srgb, var(--braid-on-solid) 12%, transparent)'
      : pal.bubble;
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
      void ctx.applyPatch({ ui: { palette: pal.id } }, true);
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
    card.addEventListener('click', () => void ctx.applyPatch(m.patch));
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
    buildSettingsToggle(Boolean(uiCfg.notifyOnFinish), tr.setNotifyLabel, (next) => {
      if (next && typeof Notification !== 'undefined' && Notification.permission === 'default') {
        try {
          void Notification.requestPermission();
        } catch {}
      }
      void ctx.applyPatch({ ui: { notifyOnFinish: next } });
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
      void ctx.applyPatch({ ui: { soundOnFinish: opt.id } });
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
    buildSettingsToggle(uiCfg.groupThreads !== false, tr.setGroupThreadsLabel, (next) => {
      void ctx.applyPatch({ ui: { groupThreads: next } });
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
      void ctx.applyPatch({ ui: { lang: code } }, true);
      render();
    });
    langSeg.appendChild(b);
  }
  langRow.appendChild(langSeg);
  prefCard.appendChild(langRow);
  prefCard.appendChild(el('div', 'braid-set-divider'));

  // Delegated reply language (progress + final report)
  const replyLangRow = el('div', 'braid-set-form-row');
  replyLangRow.appendChild(el('span', 'braid-set-form-label', tr.setResponseLang));
  const curReplyLang = uiCfg.responseLanguage || 'auto';
  const replySeg = el('div', 'braid-set-seg');
  for (const opt of [
    { id: 'auto', label: tr.setResponseLangAuto },
    { id: 'zh', label: tr.setResponseLangZh },
    { id: 'en', label: tr.setResponseLangEn },
    { id: 'off', label: tr.setResponseLangOff },
  ]) {
    const b = el(
      'button',
      `braid-set-seg-btn${curReplyLang === opt.id ? ' is-active' : ''}`,
      opt.label
    );
    b.type = 'button';
    b.setAttribute('data-response-language', opt.id);
    b.addEventListener('click', () => {
      void ctx.applyPatch({ ui: { responseLanguage: opt.id } }, true);
      render();
    });
    replySeg.appendChild(b);
  }
  replyLangRow.appendChild(replySeg);
  prefCard.appendChild(replyLangRow);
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
    const caption = el('label', 'braid-set-form-label', label);
    if (inputEl.id) caption.htmlFor = inputEl.id;
    lCol.appendChild(caption);
    if (hintText) lCol.appendChild(el('div', 'braid-set-form-hint', hintText));
    row.appendChild(lCol);
    row.appendChild(inputEl);
    formCard.appendChild(row);
    return lCol;
  };

  const initSend = timeouts.send || 'none';
  const initAsk = timeouts.ask || '2m';
  const initRet = Math.max(1, Math.min(500, parseInt(cfg.maxRetainedJobs, 10) || 50));
  const parsedDays = parseInt(cfg.maxRetainedDays, 10);
  // 0 is a legal "off" value, so it must not be swallowed by a fallback default.
  const initDays = Number.isInteger(parsedDays) ? Math.max(0, Math.min(365, parsedDays)) : 5;
  function addField(key, label, hint, initial, normalize, patchFor, range) {
    const input = el('input', 'braid-set-input braid-mono');
    input.id = `${root.id}-${key}`;
    input.type = range ? 'number' : 'text';
    if (range) [input.min, input.max] = range;
    input.setAttribute('data-setting-input', key);
    const draft = st.runtimeDrafts.get(key);
    input.value = String(draft?.value ?? initial);
    const col = makeRow(label, input, hint);
    if (draft && !draft.pending) {
      const message = draft.invalidTimeout ? tr.setInvalidTimeout : tr.setFieldNotSaved;
      const error = el('div', 'braid-set-field-error', message);
      error.id = `${input.id}-error`;
      error.setAttribute('role', 'alert');
      input.setAttribute('aria-invalid', 'true');
      input.setAttribute('aria-describedby', error.id);
      col.appendChild(error);
    }

    const commit = () => {
      if (ctx.replacingFields) return;
      const value = normalize(input.value);
      input.value = String(value);
      const current = st.runtimeDrafts.get(key);
      if (current?.pending && current.value === value) return;
      if (!current?.pending && String(value) === String(initial)) {
        if (current) {
          st.runtimeDrafts.delete(key);
          // Do not replace the focused input while Tab is moving to the next field.
          col.querySelector('.braid-set-field-error')?.remove();
          input.removeAttribute?.('aria-invalid');
          input.removeAttribute?.('aria-describedby');
        }
        return;
      }
      ctx.saveRuntimeField(key, value, patchFor(value));
    };
    input.addEventListener('change', commit);
    input.addEventListener('blur', commit);
    input.addEventListener('keydown', (ev) => {
      if (ev.key !== 'Enter') return;
      commit();
      input.blur?.();
    });
  }

  addField(
    'timeout-send',
    tr.setSendTimeout,
    tr.setTimeoutHint,
    initSend,
    (v) => v.trim() || 'none',
    (send) => ({ timeouts: { send } })
  );
  addField(
    'timeout-ask',
    tr.setAskTimeout,
    tr.setAskTimeoutHint,
    initAsk,
    (v) => v.trim() || '2m',
    (ask) => ({ timeouts: { ask } })
  );
  addField(
    'max-retained',
    tr.setMaxRetained,
    tr.setRetainedHint,
    initRet,
    (v) => Math.max(1, Math.min(500, parseInt(v, 10) || 50)),
    (maxRetainedJobs) => ({ maxRetainedJobs }),
    ['1', '500']
  );
  addField(
    'max-retained-days',
    tr.setMaxRetainedDays,
    '',
    initDays,
    (v) => {
      const days = parseInt(v, 10);
      return Number.isInteger(days) ? Math.max(0, Math.min(365, days)) : initDays;
    },
    (maxRetainedDays) => ({ maxRetainedDays }),
    ['0', '365']
  );

  const pruneWrap = el('label', 'braid-toggle');
  const pruneCb = el('input', '');
  pruneCb.type = 'checkbox';
  pruneCb.checked = cfg.pruneDeletedHostSessions !== false;
  pruneCb.setAttribute('data-setting-toggle', 'prune-deleted-host');
  pruneCb.addEventListener('change', () => {
    void ctx.applyPatch({ pruneDeletedHostSessions: Boolean(pruneCb.checked) });
  });
  pruneWrap.appendChild(pruneCb);
  pruneWrap.appendChild(el('span', 'braid-toggle-track'));
  makeRow(tr.setPruneDeletedHost, pruneWrap, tr.setPruneDeletedHostHint);

  const hideCostWrap = el('label', 'braid-toggle');
  const hideCostCb = el('input', '');
  hideCostCb.type = 'checkbox';
  hideCostCb.checked = Boolean(cfg.ui && cfg.ui.hideCostWarnings);
  hideCostCb.setAttribute('data-setting-toggle', 'hide-cost');
  hideCostCb.addEventListener('change', () => {
    void ctx.applyPatch({ ui: { hideCostWarnings: Boolean(hideCostCb.checked) } });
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
  openBtn.addEventListener('click', () => void ctx.handleOpenConfig());
  pathBtns.appendChild(openBtn);
  pathRow.appendChild(pathBtns);
  formCard.appendChild(pathRow);
  if (st.showConfigJson) {
    formCard.appendChild(el('pre', 'braid-ins-raw braid-mono', JSON.stringify(cfg, null, 2)));
  }
  frag.appendChild(formCard);

  // Version & Updates — cached snapshot only on render; network only on explicit Check.
  const uInfo = st.updateInfo || null;
  const uHdr = el('div', 'braid-set-group-hdr');
  uHdr.appendChild(el('div', 'braid-set-group-title', tr.setUpdateGroup));
  uHdr.appendChild(el('div', 'braid-set-group-desc', tr.setUpdateDesc));
  frag.appendChild(uHdr);

  const uCard = el('div', 'braid-set-card braid-set-form');
  uCard.setAttribute('data-update-card', 'true');

  const uHead = el('div', 'braid-set-form-row');
  const uHeadInfo = el('div', 'braid-set-agent-info');
  const uVersion = uInfo && uInfo.current_version ? `v${uInfo.current_version}` : '';
  uHeadInfo.appendChild(el('span', 'braid-set-form-label', tr.setUpdateCurrent + ' ' + uVersion));
  let uStatus = tr.setUpdateUnknown;
  if (uInfo) {
    if (uInfo.update_available) {
      uStatus = tr.setUpdateAvailableLine(uInfo.current_version, uInfo.latest_version);
    } else if (uInfo.error) {
      uStatus = tr.setUpdateCheckError + ': ' + uInfo.error;
    } else {
      uStatus = tr.setUpdateUpToDate;
    }
    if (uInfo.checked_at) {
      uStatus += ' · ' + tr.setUpdateLastChecked(new Date(uInfo.checked_at).toLocaleString());
    }
  }
  uHeadInfo.appendChild(el('div', 'braid-set-agent-sub', uStatus));
  uHead.appendChild(uHeadInfo);
  const uReleases = el('a', 'braid-set-link', tr.setUpdateReleases);
  uReleases.setAttribute(
    'href',
    (uInfo && uInfo.releases_url) || 'https://github.com/RicardoZengg/braid/releases'
  );
  uReleases.setAttribute('target', '_blank');
  uReleases.setAttribute('rel', 'noopener noreferrer');
  uHead.appendChild(uReleases);
  uCard.appendChild(uHead);
  uCard.appendChild(el('div', 'braid-set-divider'));

  const bgRow = el('div', 'braid-set-form-row');
  const bgInfo = el('div', 'braid-set-agent-info');
  bgInfo.appendChild(el('span', 'braid-set-form-label', tr.setUpdateBackgroundLabel));
  bgInfo.appendChild(
    el(
      'div',
      'braid-set-agent-sub',
      uInfo && uInfo.disabled_by_env ? tr.setUpdateEnvDisabledNote : tr.setUpdateBackgroundHint
    )
  );
  bgRow.appendChild(bgInfo);
  const bgToggle = buildSettingsToggle(
    !(uInfo && uInfo.update_check_enabled === false),
    tr.setUpdateBackgroundLabel,
    (next) => {
      // Optimistically reflect the switch; revert if the config write is rejected.
      if (st.updateInfo) st.updateInfo.update_check_enabled = next;
      void ctx.applyPatch({ updateCheck: next }).then((ok) => {
        if (!ok && st.updateInfo) {
          st.updateInfo.update_check_enabled = !next;
          render();
        }
      });
    }
  );
  bgToggle.setAttribute('data-setting-toggle', 'update-check');
  if (uInfo && uInfo.disabled_by_env) {
    bgToggle.disabled = true;
    bgToggle.setAttribute('aria-disabled', 'true');
  }
  bgRow.appendChild(bgToggle);
  uCard.appendChild(bgRow);
  uCard.appendChild(el('div', 'braid-set-divider'));

  const uActions = el('div', 'braid-set-form-row');
  const checkBtn = el(
    'button',
    'braid-ins-btn',
    st.updateChecking ? tr.setUpdateCheckingBtn : tr.setUpdateCheckBtn
  );
  checkBtn.type = 'button';
  checkBtn.setAttribute('data-action', 'check-update');
  checkBtn.disabled = Boolean(st.updateChecking);
  checkBtn.addEventListener('click', () => void ctx.checkUpdate());
  uActions.appendChild(checkBtn);
  if (uInfo && uInfo.update_available && uInfo.can_auto_update) {
    const applyBtn = el(
      'button',
      'braid-ins-btn braid-btn-primary',
      st.updateApplying ? tr.setUpdateApplyingBtn : tr.setUpdateApplyBtn
    );
    applyBtn.type = 'button';
    applyBtn.setAttribute('data-action', 'apply-update');
    applyBtn.disabled = Boolean(st.updateApplying);
    applyBtn.addEventListener('click', () => void ctx.applyUpdate());
    uActions.appendChild(applyBtn);
  }
  uCard.appendChild(uActions);

  if (st.updateApplyResult && st.updateApplyResult.restart_required) {
    uCard.appendChild(el('div', 'braid-set-agent-sub', tr.setUpdateRestartNote));
  }

  const showDowngrade =
    uInfo &&
    (!uInfo.can_auto_update || (st.updateApplyResult && st.updateApplyResult.downgraded)) &&
    (uInfo.update_available || st.updateApplyResult);
  if (showDowngrade) {
    const reason =
      (st.updateApplyResult && st.updateApplyResult.reason) || uInfo.downgrade_reason || '';
    if (reason) {
      uCard.appendChild(el('div', 'braid-set-agent-sub', tr.setUpdateDowngradeReason(reason)));
    }
    if (uInfo.upgrade_command) {
      const cmdWrap = el('div', 'braid-set-update-cmd');
      cmdWrap.appendChild(el('code', 'braid-mono', uInfo.upgrade_command));
      const copyBtn = el('button', 'braid-ins-btn', tr.setUpdateCopyBtn);
      copyBtn.type = 'button';
      copyBtn.setAttribute('data-action', 'copy-upgrade-cmd');
      copyBtn.addEventListener('click', () => {
        void copyTextSafe(uInfo.upgrade_command);
        showBraidToast(tr.setUpdateCopiedToast, 'ok');
      });
      cmdWrap.appendChild(copyBtn);
      uCard.appendChild(cmdWrap);
    }
  }
  frag.appendChild(uCard);

  frag.appendChild(renderSettingsCallbacksSection(ctx, tr));
  return frag;
}

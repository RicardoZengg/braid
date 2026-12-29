/* Inspector metadata aside plus the redacted Markdown export used by the reply footer. */
function redactExportMarkdown(raw) {
  return String(raw || '')
    .replace(
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gu,
      '[REDACTED:PEM_PRIVATE_KEY]'
    )
    .replace(
      /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{22,}\b/gu,
      '[REDACTED:GITHUB_TOKEN]'
    )
    .replace(/\bAKIA[0-9A-Z]{16}\b/gu, '[REDACTED:AWS_ACCESS_KEY]')
    .replace(/\bAIza[0-9A-Za-z_-]{35}\b/gu, '[REDACTED:GOOGLE_API_KEY]')
    .replace(/\bxox[baprs]-[0-9A-Za-z-]{16,}\b/gu, '[REDACTED:SLACK_TOKEN]')
    .replace(/\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}\b/gu, '[REDACTED:API_KEY]')
    .replace(
      /(\bAuthorization\s*:\s*Bearer\s+)([A-Za-z0-9._~+/=-]{16,})/giu,
      '$1[REDACTED:BEARER_TOKEN]'
    );
}

function buildJobMarkdownExport(job, detail) {
  const title = `${job.target || 'agent'} · ${shortModelLabel(job.model, job.effort)}`;
  const prompt = (detail && detail.prompt) || job.prompt_preview || '';
  const reply = (detail && detail.result_text) || '';
  return redactExportMarkdown(
    `# Braid Delegation: ${title}\n\n` +
      `- **Job ID**: \`${job.id}\`\n` +
      `- **Status**: ${job.status}\n` +
      (job.branch ? `- **Branch**: \`${job.branch}\`\n` : '') +
      `- **Duration**: ${formatClockDuration(job.elapsed_ms)}\n\n` +
      `## Prompt\n\n${prompt}\n\n` +
      `## Reply\n\n${reply || '*(no reply yet)*'}\n`
  );
}

function reinjectStatusLabel(receipt, tr) {
  if (!receipt || !receipt.status) return '';
  if (receipt.status === 'delivered') return tr.reinjectDelivered;
  if (receipt.status === 'unknown') {
    return receipt.reason ? `${tr.callbackUnknown} · ${receipt.reason}` : tr.callbackUnknown;
  }
  if (receipt.status === 'pending')
    return receipt.reason === 'host_api_unavailable'
      ? tr.reinjectPending + ' · wait / observe'
      : tr.reinjectPending;
  if (receipt.status === 'dropped') return tr.reinjectDropped(receipt.reason || '—');
  return String(receipt.status);
}

/** Board rows ship a digest, the detail read ships the raw receipts: accept both shapes. */
function summarizeCallbackStatus(raw) {
  if (!raw) return null;
  if (!Array.isArray(raw)) return raw.status ? raw : null;
  if (raw.length === 0) return null;
  const statuses = raw.map((item) => {
    if (!item || typeof item !== 'object') return 'missing';
    if (item.status === 'unknown' || item.outcome_unknown) return 'unknown';
    return item.status ? String(item.status) : 'missing';
  });
  const delivered = statuses.filter((s) => s === 'delivered').length;
  const status = statuses.includes('unknown')
    ? 'unknown'
    : statuses.includes('pending')
      ? 'pending'
      : statuses.includes('missing')
        ? 'missing'
        : statuses.includes('partial')
          ? 'partial'
          : delivered === raw.length
            ? 'delivered'
            : delivered
              ? 'partial'
              : 'failed';
  return { count: raw.length, delivered, status };
}

function callbackLabel(status, tr) {
  return (
    {
      delivered: tr.callbackDelivered,
      failed: tr.callbackFailed,
      pending: tr.callbackPending,
      partial: tr.callbackPartial,
      missing: tr.callbackMissing,
    }[status] || tr.callbackUnknown
  );
}

function callbackStatusLabel(summary, tr) {
  if (!summary) return '';
  const base = callbackLabel(summary.status, tr);
  return `${base} · ${summary.delivered || 0}/${summary.count || 0}`;
}

function appendAsideStatusRow(table, key, label, attr, status, tone) {
  const row = el('div', 'braid-ins-kv');
  row.setAttribute(attr, status);
  row.appendChild(el('span', 'braid-ins-k', key));
  row.appendChild(el('span', `braid-ins-v braid-mono${tone ? ` ${tone}` : ''}`, label));
  table.appendChild(row);
}

/** The raw `unrestricted` flag never reaches the aside: the permission mode reads in the UI. */
function permissionModeLabel(job, tr) {
  const raw = String((job && job.permissions) || '').trim();
  const mode = raw.toLowerCase();
  if ((job && job.readonly) || /^read-?only$/u.test(mode)) return tr.readOnly;
  // Unrestricted is tested first: `unrestricted` contains the substring `restricted`.
  if (!mode || /unrestricted|full/u.test(mode)) return tr.permUnrestricted;
  if (/restricted|sandbox|workspace-write|default/u.test(mode)) return tr.permRestricted;
  return raw;
}

/** `M src/a.mjs` / `?? src/b.mjs` / `R old -> new`: split the porcelain code from the clean path. */
function parseTouchedFile(raw, wsRoot) {
  const text = String(raw || '').trim();
  const match = /^([A-Z?]{1,2})\s+(.+)$/u.exec(text);
  if (!match) return { code: '', path: relativeToRoot(text, wsRoot) };
  const arrow = match[2].lastIndexOf(' -> ');
  const path = (arrow === -1 ? match[2] : match[2].slice(arrow + 4)).trim();
  return { code: match[1], path: relativeToRoot(path, wsRoot) };
}

// A worker often reports workspace-absolute paths; the aside shows the path it can filter a diff by.
function relativeToRoot(path, wsRoot) {
  const flat = path.replace(/\\/gu, '/');
  const root = String(wsRoot || '')
    .replace(/\\/gu, '/')
    .replace(/\/+$/u, '');
  // An empty root would turn the boundary check into `startsWith('/')` and eat a POSIX root slash.
  if (!root) return flat;
  // The trailing slash keeps the match on a directory boundary: `braid-2` is not inside `braid`.
  return flat.toLowerCase().startsWith(`${root.toLowerCase()}/`)
    ? flat.slice(root.length + 1)
    : flat;
}

// Porcelain order matters: `AM` is a modification, `??` an addition, `R` a rename.
function touchedFileBadge(code, tr) {
  if (!code) return null;
  if (/[RC]/u.test(code)) return { text: tr.insFileRen, tone: 'is-ren' };
  if (/D/u.test(code)) return { text: tr.insFileDel, tone: 'is-del' };
  if (/\?/u.test(code)) return { text: tr.insFileAdd, tone: 'is-add' };
  if (/M/u.test(code)) return { text: tr.insFileMod, tone: 'is-mod' };
  return /A/u.test(code) ? { text: tr.insFileAdd, tone: 'is-add' } : null;
}

function callbackToneClass(status) {
  if (status === 'delivered') return 'is-done';
  if (status === 'failed') return 'is-error';
  return 'is-attention';
}

function callbackStatusTone(status) {
  if (status === 'delivered') return 'is-ok';
  if (status === 'failed') return 'is-bad';
  return 'is-warn';
}

function verificationTone(v, freshness) {
  const stale = freshness === 'stale';
  if (v?.ok === false || v?.timed_out || (v?.exit_code != null && Number(v.exit_code) !== 0))
    return { state: 'fail', stale: false };
  if (v?.ok !== true || (!stale && freshness !== 'current'))
    return { state: 'unknown', stale: false };
  return { state: stale ? 'stale' : 'pass', stale };
}

function verificationBadgeText(v, freshness, tr) {
  const { state, stale } = verificationTone(v, freshness);
  if (state === 'unknown') return tr.recoveryUnknown;
  const exitCode = v && v.exit_code != null ? v.exit_code : null;
  if (state === 'fail') {
    return exitCode !== null && tr.verifyFailedWithExit
      ? tr.verifyFailedWithExit(exitCode)
      : tr.verifyFailedBadge;
  }
  if (stale) {
    return exitCode !== null && tr.verifyStaleWithExit
      ? tr.verifyStaleWithExit(exitCode)
      : tr.verifyStaleBadge;
  }
  return exitCode !== null && tr.verifyPassedWithExit
    ? tr.verifyPassedWithExit(exitCode)
    : tr.verifyPassedBadge;
}

function createInspectorAside(ctx) {
  const {
    st,
    adapter,
    activeTrajectoryId,
    render,
    ensureDiff,
    getParentTitle,
    onSelectJobId,
    onChanged,
  } = ctx;

  function appendDetailRow(host, key, value, attr) {
    if (value === undefined || value === null || value === '') return null;
    const row = el('div', 'braid-ins-kv braid-callback-kv');
    if (attr) row.setAttribute(attr, String(value));
    row.appendChild(el('span', 'braid-ins-k', key));
    const val = el('span', 'braid-ins-v braid-mono', String(value));
    val.title = String(value);
    row.appendChild(val);
    host.appendChild(row);
    return val;
  }

  function renderVerificationBlock(tr) {
    const v = (st.detail && st.detail.verification) || (st.job && st.job.verification) || null;
    if (!v) return null;
    const freshness =
      (st.detail && st.detail.verification_freshness) ||
      (st.job && st.job.verification_freshness) ||
      null;
    const { state } = verificationTone(v, freshness);
    const box = el('details', `braid-aside-verify is-${state}`);
    box.setAttribute('data-verification-detail', 'true');
    box.setAttribute('data-verify-state', state);
    const summary = el('summary', 'braid-aside-verify-summary');
    summary.appendChild(
      el('span', `braid-verify-badge is-${state}`, verificationBadgeText(v, freshness, tr))
    );
    if (v.duration_ms !== undefined && v.duration_ms !== null) {
      summary.appendChild(
        el('span', 'braid-ins-muted braid-mono', formatClockDuration(v.duration_ms))
      );
    }
    box.appendChild(summary);
    const body = el('div', 'braid-aside-verify-body');
    appendDetailRow(body, tr.verifyCommandLabel, v.command || '—', 'data-verify-command');
    appendDetailRow(
      body,
      tr.verifyExitCodeLabel,
      v.exit_code != null ? String(v.exit_code) : '—',
      'data-verify-exit-code'
    );
    appendDetailRow(
      body,
      tr.verifyDurationLabel,
      v.duration_ms != null ? formatClockDuration(v.duration_ms) : '—',
      null
    );
    if (v.duration_ms != null) {
      const durRow = body.children[body.children.length - 1];
      const durVal = durRow && durRow.children && durRow.children[1];
      if (durVal) durVal.setAttribute('data-verify-duration', String(v.duration_ms));
    }
    if (v.stdout_tail) {
      const pre = el('pre', 'braid-ins-raw braid-mono braid-aside-verify-log', v.stdout_tail);
      pre.setAttribute('data-verify-log', 'true');
      body.appendChild(pre);
    }
    box.appendChild(body);
    return box;
  }

  function renderCallbackChannel(item, tr, { currentSeq, job }) {
    const status = callbackChannelStatus(item);
    const seq = Number(item.execution_seq ?? currentSeq) || 1;
    const isOld = seq !== currentSeq;
    const kind = item.kind;
    const box = el('div', `braid-callback-channel is-${status}${isOld ? ' is-previous' : ''}`);
    box.setAttribute('data-callback-channel', kind);
    box.setAttribute('data-callback-kind', kind);
    box.setAttribute('data-callback-status', status);
    box.setAttribute('data-callback-execution-seq', String(seq));
    const head = el('div', 'braid-callback-channel-head');
    head.appendChild(el('span', 'braid-callback-kind', callbackKindLabel(kind, tr)));
    head.appendChild(
      el('span', `braid-status-chip ${callbackToneClass(status)}`, callbackLabel(status, tr))
    );
    const codeText = callbackChannelCodeText(item);
    if (codeText) head.appendChild(el('span', 'braid-callback-code braid-mono', codeText));
    if (isOld) {
      head.appendChild(el('span', 'braid-callback-old-tag', tr.callbackPreviousRound(seq)));
    }
    box.appendChild(head);

    const det = el('details', 'braid-callback-details');
    det.appendChild(el('summary', 'braid-callback-details-summary', tr.callbackDetailsToggle));
    const rows = el('div', 'braid-callback-detail-rows');
    appendDetailRow(rows, tr.callbackExecRound(seq), String(seq), 'data-callback-exec-seq');
    if (item.event) appendDetailRow(rows, 'Event', item.event, 'data-callback-event');
    if (item.status_code != null) {
      appendDetailRow(rows, 'HTTP', `HTTP ${item.status_code}`, 'data-callback-http');
    }
    if (item.exit_code != null) {
      appendDetailRow(rows, 'Exit', `exit ${item.exit_code}`, 'data-callback-exit');
    }
    const reason = redactExportMarkdown(item.error || '');
    if (reason) appendDetailRow(rows, tr.callbackReason, reason, 'data-callback-reason');
    if (item.attempts) {
      appendDetailRow(
        rows,
        tr.callbackAttempts(item.attempts),
        String(item.attempts),
        'data-callback-attempts'
      );
    }
    const idem = callbackIdempotencyKeyFor(job, item);
    if (idem)
      appendDetailRow(rows, tr.callbackIdempotencyKey, idem, 'data-callback-idempotency-key');
    if (item.at) appendDetailRow(rows, tr.callbackAt, item.at, 'data-callback-at');
    det.appendChild(rows);
    box.appendChild(det);

    const actions = el('div', 'braid-callback-channel-actions');
    if (status === 'unknown') {
      const notice = el('div', 'braid-callback-unknown-notice', tr.callbackUnknownVerifyNotice);
      notice.setAttribute('data-callback-unknown-notice', 'true');
      box.appendChild(notice);
      const verifyBtn = el('button', 'braid-mini-btn', tr.callbackVerifyBtn);
      verifyBtn.type = 'button';
      verifyBtn.setAttribute('data-action', 'verify-callback-unknown');
      verifyBtn.setAttribute('data-callback-kind', kind);
      verifyBtn.addEventListener('click', () => {
        if (typeof ctx.handleVerifyCallbackUnknown === 'function') {
          void ctx.handleVerifyCallbackUnknown(kind, item);
        }
      });
      actions.appendChild(verifyBtn);
      const retryBtn = el('button', 'braid-mini-btn', tr.callbackRetryBtn);
      retryBtn.type = 'button';
      retryBtn.disabled = true;
      retryBtn.title = tr.callbackUnknownVerifyNotice;
      retryBtn.setAttribute('data-action', 'retry-callback');
      retryBtn.setAttribute('data-callback-kind', kind);
      actions.appendChild(retryBtn);
    } else if (status === 'failed') {
      const retryBtn = el(
        'button',
        'braid-mini-btn',
        st.retryingCallback === kind ? tr.callbackRetryingBtn : tr.callbackRetryBtn
      );
      retryBtn.type = 'button';
      const blocked = ctx.recoveryBlocked('callback:retry');
      retryBtn.disabled =
        isOld ||
        Boolean(st.retryingCallback || blocked) ||
        !ctx.adapter?.retryCallback ||
        !st.detail?.recovery?.retryable_channels?.includes(kind);
      if (retryBtn.disabled) retryBtn.title = tr.recoveryReadOnly;
      if (blocked) retryBtn.title = recoveryMessage(blocked, tr);
      if (isOld) retryBtn.title = tr.callbackPreviousRound(seq);
      retryBtn.setAttribute('data-action', 'retry-callback');
      retryBtn.setAttribute('data-callback-kind', kind);
      retryBtn.addEventListener('click', () => {
        if (!retryBtn.disabled && typeof ctx.handleRetryCallback === 'function') {
          void ctx.handleRetryCallback(kind);
        }
      });
      actions.appendChild(retryBtn);
    }
    if (actions.children.length > 0) box.appendChild(actions);
    return box;
  }

  function renderDeliveryCard(tr) {
    const job = st.job;
    const reinject = (st.detail && st.detail.report_reinject) || job.report_reinject || null;
    const rawReceipts = st.detail?.callback_receipts ?? job.callback_receipts;
    const receipts = collectCallbackReceipts(st.detail, job);
    const currentSeq = Number(
      (job.workflow && job.workflow.execution_seq) ??
        st.detail?.workflow?.execution_seq ??
        st.detail?.job?.workflow?.execution_seq ??
        1
    );
    const currentList = Array.isArray(rawReceipts)
      ? rawReceipts.filter((item) => item && item.kind)
      : [];
    const currentReceipts = currentList.filter(
      (item) => Number(item?.execution_seq ?? currentSeq) === currentSeq
    );
    const callbacks = summarizeCallbackStatus(
      Array.isArray(rawReceipts)
        ? currentReceipts.length
          ? currentReceipts
          : rawReceipts
        : rawReceipts
    );
    const verifyBox = renderVerificationBlock(tr);
    const hasChannels = receipts.length > 0;
    const shouldShowMissing =
      !callbacks && !hasChannels && Boolean(st.detail) && !isLiveRunning(job.status);
    if (
      !verifyBox &&
      !(reinject && reinject.status) &&
      !callbacks &&
      !hasChannels &&
      !shouldShowMissing
    ) {
      return null;
    }
    const card = el('div', 'braid-ins-meta-card braid-delivery-card');
    card.appendChild(el('div', 'braid-ins-aside-title', tr.insCompletionTitle));
    if (verifyBox) card.appendChild(verifyBox);
    if (reinject && reinject.status) {
      const box = el('div', 'braid-reinject-detail');
      box.setAttribute('data-reinject-detail', 'true');
      box.setAttribute('data-reinject-status', reinject.status);
      box.appendChild(el('span', 'braid-ins-k', tr.insReinjectTitle));
      box.appendChild(el('span', 'braid-ins-v', reinjectStatusLabel(reinject, tr)));
      if (reinject.reason) {
        const r = el('span', 'braid-ins-muted braid-mono', String(reinject.reason));
        r.setAttribute('data-reinject-reason', 'true');
        box.appendChild(r);
      }
      card.appendChild(box);
    }
    const reinjectHistory = Array.isArray(st.detail?.report_reinject_history)
      ? st.detail.report_reinject_history
      : [];
    for (const old of reinjectHistory) {
      if (!old || !old.status) continue;
      const box = el('div', 'braid-reinject-detail is-previous');
      box.setAttribute('data-reinject-history', 'true');
      box.setAttribute('data-reinject-status', old.status);
      box.appendChild(
        el('span', 'braid-ins-k', `${tr.insReinjectTitle} · ${tr.callbackPreviousRound(1)}`)
      );
      box.appendChild(el('span', 'braid-ins-v', reinjectStatusLabel(old, tr)));
      card.appendChild(box);
    }
    if (callbacks) {
      const row = el('div', 'braid-callback-aggregate');
      row.setAttribute('data-callback-status', callbacks.status);
      row.appendChild(el('span', 'braid-ins-k', tr.insCallbackTitle));
      row.appendChild(
        el(
          'span',
          `braid-ins-v ${callbackStatusTone(callbacks.status)}`,
          callbackStatusLabel(callbacks, tr)
        )
      );
      card.appendChild(row);
    } else if (st.detail && !isLiveRunning(job.status)) {
      const row = el('div', 'braid-callback-aggregate');
      row.setAttribute('data-callback-status', 'missing');
      row.setAttribute('data-callback-missing', 'true');
      row.appendChild(el('span', 'braid-ins-k', tr.insCallbackTitle));
      row.appendChild(el('span', 'braid-ins-v', tr.callbackMissing));
      card.appendChild(row);
    }
    if (hasChannels) {
      const { groups } = groupCallbackReceipts(receipts, job, currentSeq);
      for (const [seq, items] of groups) {
        const groupBox = el('div', 'braid-callback-round');
        groupBox.setAttribute('data-callback-round', String(seq));
        if (groups.length > 1) {
          groupBox.appendChild(
            el(
              'div',
              'braid-callback-round-title',
              seq === currentSeq ? tr.callbackExecRound(seq) : tr.callbackPreviousRound(seq)
            )
          );
        }
        for (const item of items) {
          groupBox.appendChild(renderCallbackChannel(item, tr, { currentSeq, job }));
        }
        card.appendChild(groupBox);
      }
    }
    return card;
  }

  function renderMetaAside(tr) {
    const aside = el('aside', 'braid-ins-aside');
    aside.hidden = !st.asideOpen;
    const card = el('div', 'braid-ins-meta-card');
    card.appendChild(el('div', 'braid-ins-aside-title', tr.insMetaTitle));
    const table = el('div', 'braid-ins-kv-list');
    const addKv = (k, v, mono, onClick) => {
      if (v === undefined || v === null || v === '') return null;
      const row = el('div', 'braid-ins-kv');
      row.appendChild(el('span', 'braid-ins-k', k));
      const valNode = el(onClick ? 'button' : 'span', `braid-ins-v${mono ? ' braid-mono' : ''}`, v);
      if (mono) valNode.title = String(v);
      if (onClick) {
        valNode.type = 'button';
        valNode.classList.add('is-clickable');
        valNode.addEventListener('click', onClick);
      }
      row.appendChild(valNode);
      table.appendChild(row);
      return valNode;
    };

    const parentName = getParentTitle(st.job);
    if (parentName) addKv(tr.insParentSession, parentName, false);
    const wsRoot = st.job.workspace_root || (st.detail && st.detail.workspace) || '';
    addKv(tr.insMetaRepo, formatWorkspaceLabel(wsRoot), true);
    addKv(tr.insMetaBranch, st.job.branch, true);
    if (st.job.worktree_path) {
      addKv(
        'Worktree',
        st.job.worktree_branch || st.job.worktree_name || st.job.worktree_path,
        true
      );
    }
    const modelNode = addKv(tr.insMetaModel, shortModelLabel(st.job.model, st.job.effort), true);
    // The label is shortened for width; hover still reveals the full namespaced model id.
    if (modelNode) {
      modelNode.title = `${st.job.model || 'default'}${st.job.effort ? ` · ${st.job.effort}` : ''}`;
    }
    addKv(tr.insMetaMode, permissionModeLabel(st.job, tr));
    const turns =
      st.detail && Array.isArray(st.detail.thread_job_ids) ? st.detail.thread_job_ids.length : 1;
    if (turns > 1) addKv(tr.insMetaTurns, tr.threadBadge(turns));
    if (st.job.handed_off_from) {
      const hoMeta = st.detail && st.detail.handed_off_from_meta;
      const hoLabel =
        hoMeta && hoMeta.target
          ? `${hoMeta.target} · ${st.job.handed_off_from}`
          : st.job.handed_off_from;
      addKv(
        tr.insMetaHandedOffFrom,
        hoLabel,
        true,
        typeof onSelectJobId === 'function' ? () => onSelectJobId(st.job.handed_off_from) : null
      );
    }
    if (st.job.forked_from) {
      const fkMeta = st.detail && st.detail.forked_from_meta;
      const fkLabel =
        fkMeta && fkMeta.target ? `${fkMeta.target} · ${st.job.forked_from}` : st.job.forked_from;
      addKv(
        tr.insMetaForkedFrom,
        fkLabel,
        true,
        typeof onSelectJobId === 'function' ? () => onSelectJobId(st.job.forked_from) : null
      );
    }
    if (st.job.worktree_base_commit) {
      addKv(tr.insMetaWorktreeBase, String(st.job.worktree_base_commit).slice(0, 10), true);
    }
    addKv(tr.insMetaDuration, formatClockDuration(st.job.elapsed_ms), true);
    const exitCode = jobExecutionExitCode(st.job);
    if (exitCode !== null) {
      appendAsideStatusRow(
        table,
        tr.insExecExitCode,
        tr.insExecExitCodeValue(exitCode),
        'data-exec-exit-code',
        String(exitCode),
        exitCode === 0 ? 'is-ok' : exitCode === 5 ? 'is-warn' : 'is-bad'
      );
    }
    if (st.job.worktree_status) {
      addKv(
        tr.wtStatusTitle,
        st.job.worktree_status === 'missing' ? tr.wtMissingBadge : String(st.job.worktree_status),
        true
      );
    }
    if (st.job.needs_cleanup) addKv(tr.wtNeedsCleanup, tr.wtNeedsCleanup);
    addKv(tr.insMetaJobId, st.job.id, true, () => {
      void copyTextSafe(st.job.id).then((ok) => ok && showBraidToast(tr.copiedInline, 'ok'));
    });
    if (st.job.conversation_id) {
      const sid = String(st.job.conversation_id);
      const sNode = addKv(tr.insMetaSession, sid, true, () => {
        void copyTextSafe(sid).then((ok) => ok && showBraidToast(tr.copiedInline, 'ok'));
      });
      if (sNode) sNode.setAttribute('data-copy-session', 'true');
    }
    card.appendChild(table);
    if (st.job.worktree_path && st.job.status !== 'running') {
      const wtBranch =
        st.job.worktree_branch ||
        st.job.worktree_name ||
        st.job.worktree_path.split(/[/\\]/u).pop();
      const wtActions = el('div', 'braid-ins-wt-actions');
      const addCopy = (label, command, kind) => {
        const btn = el('button', 'braid-ins-link-btn', label);
        btn.type = 'button';
        btn.setAttribute('data-worktree-copy', kind);
        btn.addEventListener('click', () => {
          void copyTextSafe(command).then((ok) => ok && showBraidToast(tr.copiedInline, 'ok'));
        });
        wtActions.appendChild(btn);
      };
      if (wtBranch) {
        addCopy(tr.wtCopyDiff, `git diff HEAD...${wtBranch}`, 'diff');
        addCopy(tr.wtCopyMerge, `git merge --no-ff ${wtBranch}`, 'merge');
      }
      if (adapter && typeof adapter.cleanupWorktree === 'function') {
        const epoch = st.selectionEpoch;
        const path = st.job.worktree_path;
        const confirmation = st.cleanupConfirm;
        const blocked = () =>
          st.destroyed ||
          epoch !== st.selectionEpoch ||
          st.job?.worktree_path !== path ||
          st.job.status === 'running' ||
          st.cleaningWorktree ||
          ctx.recoveryBlocked('cleanup-worktree');
        const cleanup = async (force) => {
          if (
            blocked() ||
            (force && (confirmation !== st.cleanupConfirm || confirmation.path !== path))
          )
            return;
          st.cleaningWorktree = true;
          st.cleanupConfirm = null;
          render();
          try {
            const res = await adapter.cleanupWorktree({
              path,
              trajectoryId: activeTrajectoryId(),
              force,
            });
            if (st.destroyed || epoch !== st.selectionEpoch) return;
            if (res && res.ok) {
              showBraidToast(tr.wtCleanedToast, 'ok');
              if (typeof onChanged === 'function') onChanged();
            } else if (res && Array.isArray(res.active_jobs) && res.active_jobs.length > 0) {
              showBraidToast(
                `${tr.wtCleanupBlockedRunning}: ${res.active_jobs.join(', ')}`,
                'error'
              );
            } else if (!force && res?.dirty) {
              st.cleanupConfirm = { path, count: Number(res.dirty_count) || 0 };
            } else {
              showBraidToast((res && res.error) || tr.diffReviewErrToast, 'error');
            }
          } catch (err) {
            showBraidToast((err && err.message) || tr.diffReviewErrToast, 'error');
          } finally {
            if (epoch === st.selectionEpoch) {
              st.cleaningWorktree = false;
              if (!st.destroyed) render();
            }
          }
        };
        if (confirmation?.path === path) {
          const strip = el('div', 'braid-set-wt-confirm');
          strip.setAttribute('role', 'alert');
          const force = el('button', 'braid-mini-btn is-danger', tr.wtForceConfirmBtn);
          force.type = 'button';
          force.disabled = Boolean(blocked());
          force.setAttribute('data-action', 'force-cleanup-worktree');
          force.addEventListener('click', () => void cleanup(true));
          const cancel = el('button', 'braid-mini-btn', tr.wtCancelBtn);
          cancel.type = 'button';
          cancel.addEventListener('click', () => {
            if (confirmation !== st.cleanupConfirm) return;
            st.cleanupConfirm = null;
            render();
          });
          strip.append(
            el('span', 'braid-set-wt-confirm-text', tr.wtForceWarning(confirmation.count)),
            force,
            cancel
          );
          wtActions.appendChild(strip);
        } else {
          const wtBtn = el('button', 'braid-ins-btn', tr.wtCleanupBtn);
          wtBtn.type = 'button';
          wtBtn.disabled = Boolean(blocked());
          wtBtn.setAttribute('data-action', 'cleanup-worktree');
          wtBtn.addEventListener('click', () => void cleanup(false));
          wtActions.appendChild(wtBtn);
        }
      }
      if (wtActions.children.length > 0) card.appendChild(wtActions);
    }
    aside.appendChild(card);
    const deliveryCard = renderDeliveryCard(tr);
    if (deliveryCard) aside.appendChild(deliveryCard);

    const steps = ctx.resolveToolCallCount();
    const jobData = (st.detail && st.detail.job) || st.job;
    const usage = extractUsageSummary(jobData);
    const ctxWin = resolveContextWindow(st.job, st.detail);
    if (usage || steps > 0 || ctxWin) {
      const uCard = el('div', 'braid-ins-meta-card');
      uCard.appendChild(el('div', 'braid-ins-aside-title', tr.insUsageTitle));
      const uRow = renderInspectorMetrics(tr, st, {
        slot: 'aside',
        steps,
        usage,
        ctxWin,
        usageStats: jobData.usage_stats || null,
        telemetry:
          jobData.telemetry || (st.detail && st.detail.timeline && st.detail.timeline.telemetry),
        threadUsage: (st.detail && st.detail.thread_usage) || null,
        rerender: render,
        onHandoff: handoffAction(st.job, () => {
          st.showHandoffMenu = true;
          render();
        }),
      });
      if (uRow) uCard.appendChild(uRow);
      aside.appendChild(uCard);
    }

    const touched =
      (st.detail && st.detail.workspace_delta && st.detail.workspace_delta.length > 0
        ? st.detail.workspace_delta
        : st.detail && st.detail.progress && st.detail.progress.touched_files) ||
      (st.job && st.job.touched_files) ||
      [];
    if (touched.length > 0) {
      const fCard = el('div', 'braid-ins-meta-card');
      fCard.appendChild(
        el('div', 'braid-ins-aside-title', `${tr.insFilesTitle} (${touched.length})`)
      );
      const fList = el('div', 'braid-ins-touched-list');
      const jump = Boolean(adapter?.fetchDiff);
      for (const raw of touched.slice(0, 12)) {
        const file = parseTouchedFile(raw, wsRoot);
        const row = el(jump ? 'button' : 'div', 'braid-ins-touched-item');
        const badge = touchedFileBadge(file.code, tr);
        if (badge) row.appendChild(el('span', `braid-ins-file-badge ${badge.tone}`, badge.text));
        row.appendChild(el('span', 'braid-ins-touched-path braid-mono', file.path));
        row.title = file.path;
        if (jump) {
          row.type = 'button';
          // Jump straight to this file's hunks instead of making the reader retype the path.
          row.addEventListener('click', () => {
            st.diffFilterQuery = file.path;
            st.activeTab = 'diff';
            void ensureDiff();
            render();
          });
        }
        fList.appendChild(row);
      }
      fCard.appendChild(fList);
      if (jump) {
        const diffBtn = el('button', 'braid-ins-link-btn', tr.insViewDiffBtn);
        diffBtn.type = 'button';
        diffBtn.setAttribute('data-action', 'open-diff');
        diffBtn.addEventListener('click', () => {
          st.activeTab = 'diff';
          void ensureDiff();
          render();
        });
        fCard.appendChild(diffBtn);
      }
      aside.appendChild(fCard);
    }
    return aside;
  }

  return { renderMetaAside };
}

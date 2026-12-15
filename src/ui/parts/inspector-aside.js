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
  if (receipt.status === 'unknown') return tr.callbackUnknown;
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
  const statuses = raw.map((item) => item?.status || 'unknown');
  const delivered = statuses.filter((s) => s === 'delivered').length;
  const status = statuses.includes('unknown')
    ? 'unknown'
    : statuses.includes('pending')
      ? 'pending'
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
    addKv(tr.insMetaDuration, formatClockDuration(st.job.elapsed_ms), true);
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
    const reinject = (st.detail && st.detail.report_reinject) || st.job.report_reinject || null;
    if (reinject && reinject.status) {
      const tone =
        reinject.status === 'delivered'
          ? 'is-ok'
          : reinject.status === 'dropped'
            ? 'is-bad'
            : 'is-warn';
      appendAsideStatusRow(
        table,
        tr.reinjectTitle,
        reinjectStatusLabel(reinject, tr),
        'data-reinject-status',
        reinject.status,
        tone
      );
    }
    const receipts = st.detail?.callback_receipts || st.job.callback_receipts;
    const callbacks = summarizeCallbackStatus(receipts);
    if (callbacks) {
      const tone =
        callbacks.status === 'delivered'
          ? 'is-ok'
          : callbacks.status === 'failed'
            ? 'is-bad'
            : 'is-warn';
      appendAsideStatusRow(
        table,
        tr.callbackTitle,
        callbackStatusLabel(callbacks, tr),
        'data-callback-status',
        callbacks.status,
        tone
      );
      if (Array.isArray(receipts)) {
        for (const item of receipts) {
          if (!item?.kind) continue;
          const code =
            item.status_code != null
              ? 'HTTP ' + item.status_code
              : item.exit_code != null
                ? 'exit ' + item.exit_code
                : '';
          addKv(
            item.kind,
            [callbackLabel(item.status, tr), code, redactExportMarkdown(item.error || '')]
              .filter(Boolean)
              .join(' · '),
            true
          );
        }
      }
    } else if (st.detail && !isLiveRunning(st.job.status)) {
      addKv(tr.callbackTitle, tr.callbackMissing);
    }
    card.appendChild(table);
    if (
      st.job.worktree_path &&
      st.job.status !== 'running' &&
      adapter &&
      typeof adapter.cleanupWorktree === 'function'
    ) {
      const wtBtn = el('button', 'braid-ins-btn', tr.wtCleanupBtn);
      wtBtn.type = 'button';
      wtBtn.setAttribute('data-action', 'cleanup-worktree');
      wtBtn.addEventListener('click', async () => {
        const cleanup = (force) =>
          adapter.cleanupWorktree({
            path: st.job.worktree_path,
            trajectoryId: activeTrajectoryId(),
            force: Boolean(force),
          });
        try {
          let res = await cleanup(false);
          if (res && !res.ok && res.dirty) {
            const count = res.dirty_count || 0;
            const confirmFn =
              typeof globalThis.confirm === 'function' ? globalThis.confirm.bind(globalThis) : null;
            if (!confirmFn || !confirmFn(tr.wtForceConfirm(count))) return;
            res = await cleanup(true);
          }
          if (res && res.ok) {
            showBraidToast(tr.wtCleanedToast, 'ok');
            if (typeof onChanged === 'function') onChanged();
          } else {
            showBraidToast((res && res.error) || tr.diffReviewErrToast, 'error');
          }
        } catch (err) {
          showBraidToast((err && err.message) || tr.diffReviewErrToast, 'error');
        }
      });
      card.appendChild(wtBtn);
    }
    aside.appendChild(card);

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

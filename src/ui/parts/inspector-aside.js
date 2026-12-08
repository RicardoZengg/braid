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
    addKv(
      tr.insMetaRepo,
      formatWorkspaceLabel(st.job.workspace_root || (st.detail && st.detail.workspace)),
      true
    );
    addKv(tr.insMetaBranch, st.job.branch, true);
    if (st.job.worktree_path) {
      addKv(
        'Worktree',
        st.job.worktree_branch || st.job.worktree_name || st.job.worktree_path,
        true
      );
    }
    addKv(tr.insMetaModel, shortModelLabel(st.job.model, st.job.effort), true);
    addKv(tr.insMetaMode, st.job.readonly ? tr.readOnly : st.job.permissions || 'unrestricted');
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
    const usage = extractUsageSummary(st.job);
    if (usage || steps > 0) {
      const uCard = el('div', 'braid-ins-meta-card');
      uCard.appendChild(el('div', 'braid-ins-aside-title', tr.insUsageTitle));
      const uList = el('div', 'braid-ins-kv-list');
      const addU = (k, v) => {
        const r = el('div', 'braid-ins-kv');
        r.appendChild(el('span', 'braid-ins-k', k));
        r.appendChild(el('span', 'braid-ins-v braid-mono', v));
        uList.appendChild(r);
      };
      if (steps > 0) addU(tr.insUsageSteps, String(steps));
      if (usage && usage.input !== null) addU(tr.insUsageIn, formatNumberCompact(usage.input));
      if (usage && usage.output !== null) addU(tr.insUsageOut, formatNumberCompact(usage.output));
      if (usage && usage.cached !== null) addU(tr.insUsageCache, formatNumberCompact(usage.cached));
      uCard.appendChild(uList);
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
      for (const fp of touched.slice(0, 12)) {
        fList.appendChild(el('div', 'braid-ins-touched-item braid-mono', String(fp)));
      }
      fCard.appendChild(fList);
      if (adapter && adapter.fetchDiff) {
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

/* Inline Diff Line Review & One-Click Continue Feedback Loop */
function annotateDiffSectionLines(lines) {
  const out = [];
  let oldNum = 0;
  let newNum = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const text = lines[i];
    if (text.startsWith('@@')) {
      const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/u.exec(text);
      if (m) {
        oldNum = Number(m[1]) || 0;
        newNum = Number(m[2]) || 0;
      }
      out.push({ idx: i, text, kind: 'hunk', oldNum: null, newNum: null });
      continue;
    }
    if (text.startsWith('+')) {
      const cur = newNum || 1;
      out.push({ idx: i, text, kind: 'add', oldNum: null, newNum: cur });
      newNum = cur + 1;
    } else if (text.startsWith('-')) {
      const cur = oldNum || 1;
      out.push({ idx: i, text, kind: 'del', oldNum: cur, newNum: null });
      oldNum = cur + 1;
    } else {
      const o = oldNum || null;
      const n = newNum || null;
      out.push({ idx: i, text, kind: 'ctx', oldNum: o, newNum: n });
      if (oldNum) oldNum += 1;
      if (newNum) newNum += 1;
    }
  }
  return out;
}

function composeDiffReviewPrompt(comments) {
  const list = Array.isArray(comments) ? comments : [];
  if (list.length === 0) return '';
  const lines = ['Please address the following inline diff review comments:', ''];
  list.forEach((c, idx) => {
    const loc = c.lineNum ? `${c.path}:${c.lineNum}` : c.path;
    const snip = String(c.codeLine || '')
      .trim()
      .slice(0, 120);
    lines.push(`${idx + 1}. \`${loc}\`${snip ? ` (\`${snip.replace(/`/g, "'")}\`)` : ''}:`);
    lines.push(`   ${String(c.body || '').trim()}`);
  });
  return lines.join('\n');
}

function renderInteractiveDiffTab({
  st,
  tr,
  adapter,
  trajectoryId,
  render,
  onContinueLaunched,
  emitCmd,
}) {
  const wrap = el('div', 'braid-ins-diff');
  if (st.diffLoading) {
    wrap.appendChild(el('div', 'braid-ins-muted', tr.insDiffLoading));
    return wrap;
  }
  const d = st.diff;
  const emptyMsg = st.job && st.job.readonly ? tr.insDiffReadonlyEmpty : tr.insDiffEmpty;
  if (!d) {
    wrap.appendChild(el('div', 'braid-ins-muted', emptyMsg));
    return wrap;
  }
  if (!d.is_git) {
    wrap.appendChild(el('div', 'braid-ins-notice', tr.insDiffNonGit));
    if (Array.isArray(d.files) && d.files.length > 0) {
      const list = el('ul', 'braid-ins-file-ul');
      for (const f of d.files) list.appendChild(el('li', 'braid-mono', f));
      wrap.appendChild(list);
    }
    return wrap;
  }
  const sections = parseUnifiedDiffSections(d.diff);
  if (sections.length === 0) {
    wrap.appendChild(el('div', 'braid-ins-muted', emptyMsg));
    return wrap;
  }

  const canDirectContinue = Boolean(
    st.job &&
    st.job.target !== 'flow' &&
    st.job.status !== 'running' &&
    st.job.conversation_id &&
    adapter &&
    typeof adapter.continueJob === 'function'
  );

  const summary = el('div', 'braid-diff-summary');
  summary.appendChild(el('span', '', `${sections.length} files`));
  if (d.totals) {
    summary.appendChild(el('span', 'braid-diff-add-badge', `+${d.totals.added}`));
    summary.appendChild(el('span', 'braid-diff-del-badge', `-${d.totals.removed}`));
  }
  if (d.base_head) {
    summary.appendChild(
      el('span', 'braid-pill-tag braid-mono', `@${String(d.base_head).slice(0, 7)}`)
    );
  }
  summary.appendChild(el('span', 'braid-diff-hint', tr.diffReviewHint));
  wrap.appendChild(summary);
  if (d.truncated) wrap.appendChild(el('div', 'braid-ins-notice', tr.insDiffTruncated));

  if (!Array.isArray(st.diffComments)) st.diffComments = [];

  for (const sec of sections) {
    const card = el('div', 'braid-diff-file');
    const collapsed = st.collapsedDiffFiles.has(sec.path);
    const hdr = el('button', 'braid-diff-file-hdr');
    hdr.type = 'button';
    hdr.appendChild(el('span', 'braid-diff-chev', collapsed ? '▸' : '▾'));
    hdr.appendChild(el('span', 'braid-diff-path braid-mono', sec.path));
    const stat = el('span', 'braid-diff-stat');
    stat.appendChild(el('span', 'braid-diff-add-badge', `+${sec.added}`));
    stat.appendChild(el('span', 'braid-diff-del-badge', `-${sec.removed}`));
    hdr.appendChild(stat);
    hdr.addEventListener('click', () => {
      if (st.collapsedDiffFiles.has(sec.path)) st.collapsedDiffFiles.delete(sec.path);
      else st.collapsedDiffFiles.add(sec.path);
      render();
    });
    card.appendChild(hdr);
    if (!collapsed) {
      const pre = el('div', 'braid-diff-code braid-mono');
      const annotated = annotateDiffSectionLines(sec.lines);
      for (const item of annotated) {
        const lineKey = `${sec.path}#${item.idx}`;
        const row = el(
          'div',
          `braid-diff-line is-${item.kind}${item.kind !== 'hunk' ? ' is-annotatable' : ''}`
        );
        if (item.kind !== 'hunk') {
          const gutter = el('button', 'braid-diff-gutter', '+');
          gutter.type = 'button';
          gutter.title = tr.diffAddCommentTip;
          gutter.setAttribute('data-diff-comment-line', lineKey);
          gutter.addEventListener('click', () => {
            st.activeCommentKey = st.activeCommentKey === lineKey ? null : lineKey;
            st.activeCommentDraft = '';
            render();
          });
          row.appendChild(gutter);
          const ln =
            item.newNum != null
              ? String(item.newNum)
              : item.oldNum != null
                ? String(item.oldNum)
                : '';
          row.appendChild(el('span', 'braid-diff-lnum', ln));
        }
        row.appendChild(el('span', 'braid-diff-ltext', item.text));
        pre.appendChild(row);

        const existing = st.diffComments.filter((c) => c.key === lineKey);
        for (const c of existing) {
          const pill = el('div', 'braid-diff-comment-saved');
          pill.appendChild(el('span', 'braid-diff-comment-body', c.body));
          const rm = el('button', 'braid-mini-btn', '×');
          rm.type = 'button';
          rm.title = tr.deleteBtn;
          rm.addEventListener('click', () => {
            st.diffComments = st.diffComments.filter((x) => x.id !== c.id);
            render();
          });
          pill.appendChild(rm);
          pre.appendChild(pill);
        }

        if (st.activeCommentKey === lineKey) {
          const editor = el('div', 'braid-diff-comment-box');
          const ta = el('textarea', 'braid-diff-comment-ta');
          ta.rows = 2;
          ta.placeholder = tr.diffCommentPlaceholder;
          ta.value = st.activeCommentDraft || '';
          ta.addEventListener('input', (ev) => {
            st.activeCommentDraft = (ev && ev.target && ev.target.value) || '';
          });
          editor.appendChild(ta);
          const bar = el('div', 'braid-diff-comment-actions');
          const saveBtn = el('button', 'braid-ins-btn is-primary', tr.diffSaveCommentBtn);
          saveBtn.type = 'button';
          saveBtn.addEventListener('click', () => {
            const body = String(st.activeCommentDraft || '').trim();
            if (!body) return;
            st.diffComments.push({
              id: `${Date.now()}-${Math.random().toString(16).slice(2, 6)}`,
              key: lineKey,
              path: sec.path,
              lineNum: item.newNum || item.oldNum || null,
              codeLine: item.text,
              body,
            });
            st.activeCommentKey = null;
            st.activeCommentDraft = '';
            render();
          });
          const cancelBtn = el('button', 'braid-ins-btn', tr.diffCancelCommentBtn);
          cancelBtn.type = 'button';
          cancelBtn.addEventListener('click', () => {
            st.activeCommentKey = null;
            st.activeCommentDraft = '';
            render();
          });
          bar.appendChild(saveBtn);
          bar.appendChild(cancelBtn);
          editor.appendChild(bar);
          pre.appendChild(editor);
        }
      }
      card.appendChild(pre);
    }
    wrap.appendChild(card);
  }

  if (st.diffComments.length > 0) {
    const tray = el('div', 'braid-diff-review-tray');
    tray.appendChild(
      el('span', 'braid-diff-tray-count', tr.diffReviewCount(st.diffComments.length))
    );
    const acts = el('div', 'braid-diff-tray-actions');
    const clearBtn = el('button', 'braid-ins-btn', tr.diffClearCommentsBtn);
    clearBtn.type = 'button';
    clearBtn.addEventListener('click', () => {
      st.diffComments = [];
      st.activeCommentKey = null;
      render();
    });
    const sendBtn = el(
      'button',
      'braid-ins-btn is-primary',
      st.sendingReview ? tr.diffSendingReviewBtn : tr.diffSendReviewBtn
    );
    sendBtn.type = 'button';
    sendBtn.disabled = Boolean(st.sendingReview);
    sendBtn.setAttribute('data-action', 'send-diff-review');
    sendBtn.addEventListener('click', async () => {
      const prompt = composeDiffReviewPrompt(st.diffComments);
      if (!prompt) return;
      if (canDirectContinue) {
        st.sendingReview = true;
        render();
        try {
          const res = await adapter.continueJob({
            id: st.job.id,
            prompt,
            trajectoryId: trajectoryId || undefined,
          });
          if (res && res.ok) {
            st.diffComments = [];
            st.activeCommentKey = null;
            showBraidToast(tr.diffReviewSentToast, 'ok');
            if (typeof onContinueLaunched === 'function') onContinueLaunched(res.job_id);
          } else {
            showBraidToast((res && res.error) || tr.diffReviewErrToast, 'error');
          }
        } catch (err) {
          showBraidToast((err && err.message) || tr.diffReviewErrToast, 'error');
        } finally {
          st.sendingReview = false;
          if (!st.destroyed) render();
        }
      } else {
        const escaped = prompt.replace(/"/g, '\\"');
        emitCmd(`braid continue --id ${st.job.id} --prompt "${escaped}"`);
      }
    });
    acts.appendChild(clearBtn);
    acts.appendChild(sendBtn);
    tray.appendChild(acts);
    wrap.appendChild(tray);
  }
  return wrap;
}

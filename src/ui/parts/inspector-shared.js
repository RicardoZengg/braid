/* Shared inspector helpers: brand icons, toasts, chimes, formatting and job stamps. */
function brandIcon(targetId, size) {
  const wrap = el('span', 'braid-brand-icon-wrap');
  wrap.style.display = 'inline-flex';
  wrap.style.alignItems = 'center';
  wrap.style.justifyContent = 'center';
  if (size) {
    wrap.style.width = `${size}px`;
    wrap.style.height = `${size}px`;
  }
  wrap.appendChild(svgNode(TARGET_PIXEL_SVGS[targetId] || TARGET_PIXEL_SVGS.agy));
  return wrap;
}

function statusIcon(status) {
  return createPixelStatusIcon(status);
}

function buildContinueCmd(job) {
  if (!job || !job.id) return '';
  if (job.target === 'flow') return `braid flow trace ${job.id} --markdown`;
  if (!job.conversation_id) return `braid restart ${job.id}`;
  return `braid continue --id ${job.id} --prompt "..."`;
}

function formatByteSize(bytes) {
  const n = Math.max(0, Number(bytes) || 0);
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function formatNumberCompact(num) {
  const n = Number(num);
  if (!Number.isFinite(n)) return '—';
  try {
    return n.toLocaleString();
  } catch {
    return String(n);
  }
}

function playBraidChime(mode) {
  if (!mode || mode === 'off') return;
  try {
    const AudioCtor =
      typeof window !== 'undefined' && (window.AudioContext || window.webkitAudioContext);
    if (!AudioCtor) return;
    const ctx = new AudioCtor();
    const now = ctx.currentTime || 0;
    const freqs = mode === 'crisp' ? [587.33, 880] : [523.25, 659.25];
    const type = mode === 'crisp' ? 'triangle' : 'sine';
    const gainPeak = mode === 'crisp' ? 0.1 : 0.07;
    freqs.forEach((hz, idx) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = type;
      osc.frequency.setValueAtTime(hz, now + idx * 0.09);
      gain.gain.setValueAtTime(0.0001, now + idx * 0.09);
      gain.gain.exponentialRampToValueAtTime(gainPeak, now + idx * 0.09 + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + idx * 0.09 + 0.22);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + idx * 0.09);
      osc.stop(now + idx * 0.09 + 0.24);
    });
    setTimeout(() => {
      try {
        void ctx.close();
      } catch {}
    }, 600);
  } catch {}
}

function notifyBraidJobFinished(job, uiPrefs, tr) {
  if (!job || !uiPrefs) return;
  const sound = uiPrefs.soundOnFinish || 'off';
  if (sound && sound !== 'off') playBraidChime(sound);
  if (uiPrefs.notifyOnFinish && typeof Notification !== 'undefined') {
    try {
      if (Notification.permission === 'granted') {
        const isDone = job.status === 'done';
        const title = isDone
          ? tr.notifyDoneTitle(job.target || 'agent')
          : tr.notifyErrTitle(job.target || 'agent');
        new Notification(title, {
          body: (job.prompt_preview || job.id || '').slice(0, 120),
        });
      }
    } catch {}
  }
}

function showBraidToast(message, tone) {
  if (typeof document === 'undefined' || !document.body || !message) return;
  let stack =
    typeof document.getElementById === 'function'
      ? document.getElementById('braid-toast-stack')
      : null;
  if (!stack && typeof document.body.appendChild === 'function') {
    stack = el('div', 'braid-toast-stack');
    stack.id = 'braid-toast-stack';
    document.body.appendChild(stack);
  }
  if (!stack) return;
  const item = el('div', `braid-toast braid-toast-${tone || 'info'}`, String(message));
  stack.appendChild(item);
  while (stack.children && stack.children.length > 3 && stack.firstChild) {
    stack.removeChild(stack.firstChild);
  }
  setTimeout(() => {
    if (item.parentNode) item.parentNode.removeChild(item);
  }, 2600);
}

function parseUnifiedDiffSections(diffText) {
  const sections = [];
  let cur = null;
  let inHunk = false;
  for (const line of String(diffText || '').split(/\r?\n/u)) {
    const hdr = /^diff --git a\/(.+?) b\/(.+)$/u.exec(line);
    if (hdr) {
      cur = { path: hdr[2], added: 0, removed: 0, lines: [] };
      sections.push(cur);
      inHunk = false;
      continue;
    }
    if (!cur) continue;
    // Only the file header precedes a hunk: inside one, "-- x" / "++ x" are real content lines.
    if (line.startsWith('@@ ')) inHunk = true;
    if (
      !inHunk &&
      (line.startsWith('index ') ||
        line.startsWith('--- ') ||
        line.startsWith('+++ ') ||
        line.startsWith('new file') ||
        line.startsWith('deleted file'))
    ) {
      continue;
    }
    if (line.startsWith('+')) cur.added += 1;
    else if (line.startsWith('-')) cur.removed += 1;
    cur.lines.push(line);
  }
  return sections;
}

function jobContentStamp(job) {
  if (!job) return '';
  const wfPhase = (job.workflow && job.workflow.phase) || job.workflow_phase || '';
  const wfSeq = (job.workflow && job.workflow.execution_seq) || 0;
  return [
    job.id,
    job.status || '',
    job.finished_at || '',
    job.last_event_at || '',
    wfPhase,
    wfSeq,
    job.archived_at || '',
    job.turn_count || 0,
  ].join('|');
}

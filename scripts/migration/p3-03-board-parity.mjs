// Offline fixture replay. Rust receives raw facts, never the JS expected list or its digests.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readBoardPreferences } from '../../src/board-cache.mjs';
import { workspaceTrajectoryDir } from '../../src/config.mjs';
import { gitBranch } from '../../src/envelope.mjs';
import { buildRedactedMarkdownExport } from '../../src/export-markdown.mjs';
import { captureGitBaseline, collectGitManifest } from '../../src/flow/git-delta.mjs';
import { formatDuration, shortModelLabel } from '../../src/flow/trace-render.mjs';
import { buildCompactHandoffSummary } from '../../src/handoff.mjs';
import { readJobWorkspaceDiff } from '../../src/job-diff.mjs';
import { readJobEventTimeline } from '../../src/job-events-stream.mjs';
import { estimateUsageCostUsd } from '../../src/pricing.mjs';
import { deriveProjectKey } from '../../src/session-tree.mjs';
import { listWorkspaceBoard, readBoardJobDetail } from '../../src/sidebar-state.mjs';
import { collectUsageLedger, normalizeJobUsage } from '../../src/usage-ledger.mjs';
import {
  captureWorkspaceFingerprint,
  computeVerificationFreshness,
  verificationResult,
} from '../../src/verify-runner.mjs';
import { FAKE_FILES } from '../../tests/helpers/paths.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const base = join(root, 'rust', 'target', 'tmp');
fs.mkdirSync(base, { recursive: true });
const dir = fs.mkdtempSync(join(base, 'p3-board-'));
const now = '2026-12-30T00:00:00.000Z';
const clock = Date;
const plan = [];
const checks = [];
const opts = { cwd: root, encoding: 'utf8', windowsHide: true, maxBuffer: 32 * 1024 ** 2 };

function add(op, input, expected, render = (v) => v) {
  plan.push({ op, input });
  checks.push({ op, expected: JSON.parse(JSON.stringify(expected)), render });
}

function isolate() {
  for (const key of [
    'BRAID_HOME',
    'BRAID_CONFIG_DIR',
    'CODEX_HOME',
    'DSH_HOME',
    'ANTIGRAVITY_APP_DATA_DIR',
  ]) {
    process.env[key] = join(dir, 'home');
  }
  for (const [target, file] of Object.entries(FAKE_FILES)) {
    process.env[`${target.toUpperCase()}_BIN`] = file;
  }
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'BRAID_STALL_WARN_MS']) {
    delete process.env[key];
  }
  globalThis.Date = class extends clock {
    constructor(...args) {
      super(...(args.length ? args : [now]));
    }
    static now() {
      return clock.parse(now);
    }
  };
}

function save(file, data) {
  fs.writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data));
}

function workspace(name) {
  const path = join(dir, name);
  execFileSync('git', ['init', '--quiet', path], opts);
  return fs.realpathSync.native(path);
}

// Preserve the original nested JSON key order at the serde_json boundary.
function wire(job) {
  const fields = Object.entries(job).filter(([, v]) => v && typeof v === 'object');
  const out = Object.fromEntries(fields.map(([k, v]) => [k, JSON.stringify(v)]));
  out.callback_receipts = (job.callback_receipts || []).map((r) => JSON.stringify(r));
  return out;
}

function snapshot(ws, rows) {
  const trajectoryDir = workspaceTrajectoryDir(ws);
  const files = join(trajectoryDir, 'jobs');
  fs.mkdirSync(files, { recursive: true });
  const entries = rows.map(({ job: raw, spec, result, progress, ...extra }) => {
    const job = { cwd: ws, ...raw };
    for (const [key, value] of Object.entries({ spec, result, progress })) {
      if (value === undefined) continue;
      const file = join(files, `${job.id}.${key}`);
      save(file, value);
      job[`${key}_file`] = file;
    }
    if (extra.final) save(`${job.result_file}.status.json`, extra.final);
    return { job, spec, result, progress, ...extra, wire: wire(job) };
  });
  save(join(trajectoryDir, 'state.json'), { jobs: entries.map((r) => r.job), workspace_root: ws });
  return {
    now,
    workspace: ws,
    trajectory: basename(trajectoryDir),
    entries,
    project: deriveProjectKey(ws),
    preferences: readBoardPreferences(ws),
  };
}

function boards(input, options = {}) {
  const { workspace: ws, session_id, caller_host, live_titles } = input;
  const board = listWorkspaceBoard(ws, {
    trajectoryDir: workspaceTrajectoryDir(ws),
    callerSessionId: session_id,
    currentHost: caller_host,
    liveTitles: live_titles,
    ...options,
  });
  add('board', input, board);
}

function boardCases(ws) {
  const baseJob = { target: 'codex', status: 'done', started_at: '2026-12-28T00:00:00Z' };
  const first = {
    ...baseJob,
    id: 'first',
    finished_at: '2026-12-28T00:00:13Z',
    model: 'gpt-5.4',
    usage: { input_tokens: 3000, output_tokens: 31, cached_input_tokens: 750 },
    caller_host: 'codex-cli',
    caller_session_id: 's1',
    workspace_delta: [' M report', '?? brand-new', ' M report'],
    verification: { ok: true, command: 'cargo test', verified_at: now, git_head: 'old' },
  };
  const second = {
    ...baseJob,
    id: 'second',
    target: 'claude',
    model: 'sonnet',
    started_at: '2026-12-29T00:00:00Z',
    finished_at: '2026-12-29T00:00:12Z',
    root_caller: { host: 'codex', session_id: 's1', title_snapshot: 'Plan' },
    continued_from: 'first',
    thread_id: 'thread',
    native: { total_cost_usd: 0.015 },
    usage: { input_tokens: 100, cache_read_input_tokens: 300, cache_creation_input_tokens: 50 },
    callback_receipts: [
      { kind: 'command', status: 'failed', at: now },
      { kind: 'webhook', status: 'delivered' },
    ],
  };
  const flow = {
    ...baseJob,
    id: 'flow',
    status: 'attention',
    target: 'flow',
    reason: 'waiting_approval',
    workflow: { phase: 'waiting_approval', execution_seq: 2, waiting_stage: 'build' },
    callback_receipts: [
      { kind: 'command', status: 'failed' },
      { kind: 'webhook', execution_seq: 2, status: 'failed', outcome_unknown: true },
    ],
  };
  const data = snapshot(ws, [
    {
      job: first,
      spec: { prompt: '[braid delegation context]\nbranch: main\n\n[Task]\n**Plan** now' },
      result: '# Notes\nStatus: DONE\nFirst **finding**.\nNext line.\n---\n[braid workspace delta]',
    },
    { job: second, spec: { prompt: 'Follow up' }, result: 'Second reply.' },
    { job: flow, result: 'Previous', final: { execution_seq: 1, status: 'done' } },
    { job: { ...baseJob, id: 'child', flow_id: flow.id } },
    { job: { ...baseJob, id: 'hidden', caller_host: 'agy', archived_at: now } },
    { job: { ...baseJob, id: 'legacy', archived_at: now, caller_host: 'cli' } },
    {
      job: { ...baseJob, id: 'live', status: 'running', conversation_id: 'c' },
      progress: { latest_text: 'working', last_event_at: now, total_tool_calls: 4 },
      inspection: { worker_check: { state: 'matched' } },
    },
  ]);
  const probe = () => ({ state: 'matched' });
  boards(data, { probe });
  const session_notes = { 'codex:s1': 'Local note' };
  const trajectoryDir = workspaceTrajectoryDir(ws);
  save(join(trajectoryDir, 'session-notes.json'), session_notes);
  const scoped = {
    ...data,
    caller_host: 'codex',
    session_id: 's1',
    live_titles: { 'codex:s1': 'Live' },
    session_notes,
  };
  boards(scoped, { probe });
  const fingerprint = captureWorkspaceFingerprint(ws);
  const entries = data.entries.map((row) => ({
    ...row,
    fingerprint,
    timeline: readJobEventTimeline(null),
  }));
  for (const id of ['first', 'second', 'live']) {
    const timelineOnly = id === 'live';
    const detail = readBoardJobDetail(ws, id, { trajectoryDir, timelineOnly, probe });
    // P3-02 owns diagnostic text and action authorization; neither is a board projection.
    delete detail.diagnostics;
    delete detail.recovery;
    add('board', { ...data, entries, detail: { id, timeline_only: timelineOnly } }, detail);
  }
  return data;
}

// Layout only: no rereads, selection, cropping, deduplication or redaction here.
function markdown({ turns, ...header }) {
  const sections = [`# Delegation debrief: ${header.job_id}`, ''];
  if (turns.length > 1) {
    const graph = ['```mermaid', 'flowchart LR'];
    for (const [i, t] of turns.entries()) {
      graph.push(`  t${i}["${t.id} · ${t.target}"]`);
      const parent = turns.findIndex((p) => p.id === t.continued_from);
      if (parent >= 0) graph.push(`  t${parent} -->|continue| t${i}`);
    }
    sections.push([...graph, '```'].join('\n'), '');
  }
  for (const [i, t] of turns.entries()) {
    const duration = Date.parse(t.finished_at) - Date.parse(t.started_at);
    const v = t.verification;
    const status = v?.ok ? 'PASS' : v?.timed_out ? 'FAIL (timeout)' : 'FAIL';
    sections.push(
      [
        `## Turn ${i + 1}: ${t.id}`,
        `- Job: ${t.id}`,
        `- Status: ${t.status}`,
        `- Target/model: ${t.target}/${shortModelLabel(t.model, t.target, t.effort)}`,
        `- Duration: ${formatDuration(duration)}`,
        '',
        '### Verification',
        v ? `- ${t.id}: --verify **${status}** — ${v.command}` : `- ${t.id}: --verify not recorded`,
        '',
        '### Changed files',
        t.files.map((f) => `- ${f}`).join('\n') || 'None recorded.',
        '',
        '### Prompt',
        t.prompt || '(Prompt unavailable.)',
        '',
        '### Reply',
        t.reply || '(Reply unavailable.)',
      ].join('\n')
    );
  }
  return { ...header, markdown: `${sections.join('\n\n')}\n` };
}

function deliveryCases({ workspace: ws, entries }) {
  const trajectoryDir = workspaceTrajectoryDir(ws);
  for (const mode of ['workspace', 'branch', 'turn']) {
    const facts = { workspace: ws, is_git: true, branch: gitBranch(ws) || null };
    const expected = readJobWorkspaceDiff(ws, 'first', { mode, trajectoryDir });
    add('diff', { row: entries[0], facts, mode }, expected);
  }
  save(join(ws, 'old'), 'abc');
  save(join(ws, 'edit'), 'abc');
  const before = captureGitBaseline(ws);
  save(join(ws, 'edit'), 'def');
  save(join(ws, 'new'), 'new');
  const after = captureGitBaseline(ws);
  const facts = (s) => ({
    head: s.head,
    status: [...s.statusMap].map(([path, v]) => ({ path, ...v })),
  });
  add('delta', { before: facts(before), after: facts(after) }, collectGitManifest(ws, before));
  const live = { git_head: 'current', status_fingerprint: 'same' };
  for (const v of [
    null,
    { ok: true, verified_at: 'invalid' },
    { ok: false, verified_at: now, git_head: 'old' },
    { ok: true, exit_code: '1', verified_at: now, ...live },
    { ok: true, timed_out: true, verified_at: now, status_fingerprint: 'different' },
    { ok: true, verified_at: now, ...live },
  ]) {
    add(
      'verify',
      { v, live },
      {
        result: verificationResult(v),
        freshness: computeVerificationFreshness(v, ws, new Map([[ws, live]])),
      }
    );
  }
  const row = structuredClone(entries[1]);
  row.result = `Conclusion: ghp_${'z'.repeat(24)} ${'交接'.repeat(400)}`;
  save(row.job.result_file, row.result);
  for (const limit of [50, 512, 2048]) {
    add('handoff', { row, limit }, buildCompactHandoffSummary({ job: row.job, maxBytes: limit }));
  }
  for (const thread of [true, false]) {
    const id = row.job.id;
    const expected = buildRedactedMarkdownExport(ws, id, { trajectoryDir, includeThread: thread });
    add('export', { entries: [entries[0], row], id, thread }, expected, markdown);
  }
}

function usageCases(a, b) {
  const jobs = [a, b].flatMap((s) =>
    s.entries.map(({ job }) => ({ ...job, workspace: s.workspace }))
  );
  for (const job of jobs) {
    add('normalize', job, normalizeJobUsage(job));
    add('price', job, estimateUsageCostUsd({ ...job, nativeCostUsd: job.native?.total_cost_usd }));
  }
  for (const all of [false, true]) {
    for (const days of [undefined, 0, 1]) {
      const workspace = b.workspace;
      const expected = collectUsageLedger({ workspace, allWorkspaces: all, days });
      add('usage', { jobs, workspace, all, days }, expected);
    }
  }
}

function run() {
  save(join(dir, 'input.json'), plan);
  const args = [
    'test',
    '--manifest-path',
    'rust/Cargo.toml',
    '--locked',
    '--release',
    '-p',
    'braid-core',
    '--test',
    'board',
    '--no-run',
    '--message-format=json',
  ];
  const build = execFileSync('cargo', args, opts).trim().split('\n');
  const binary = build.map((s) => JSON.parse(s)).find((m) => m.executable)?.executable;
  assert.ok(binary);
  const output = execFileSync(binary, ['--exact', 'parity_probe', '--ignored', '--nocapture'], {
    ...opts,
    env: { ...process.env, BRAID_P3_FIXTURE: basename(dir) },
  });
  const results = output
    .split(/\r?\n/u)
    .filter((line) => line.startsWith('P3 '))
    .map((line) => JSON.parse(line.slice(3)));
  const timing = results.pop();
  assert.equal(results.length, checks.length);
  let fields = 0;
  function compare(actual, expected, key) {
    if (expected && typeof expected === 'object') {
      assert.equal(Array.isArray(actual), Array.isArray(expected), key);
      assert.deepEqual(Object.keys(actual).sort(), Object.keys(expected).sort(), `${key}: keys`);
      for (const [k, v] of Object.entries(expected)) compare(actual[k], v, `${key}.${k}`);
    } else {
      assert.ok(Object.is(actual, expected), `difference: ${key}`);
      fields++;
    }
  }
  for (const [i, { op, render, expected }] of checks.entries()) {
    compare(render(results[i]), expected, `${op}[${i}]`);
  }
  assert.equal(timing.rows, 500);
  function stats(ms) {
    assert.equal(ms.length, 15);
    ms.sort((a, b) => a - b);
    return { p50: ms[7], p90: ms[13] };
  }
  const rebuild = stats(timing.rebuild);
  const hot = stats(timing.hot);
  assert.ok(hot.p50 < rebuild.p50);
  console.log(`P3-03: ${checks.length} cases, ${fields} fields, 0 differences`);
  console.log('Rust release, 500 rows, 15 pairs (ms):', { rebuild, hot });
}

try {
  isolate();
  const a = boardCases(workspace('alpha'));
  const b = snapshot(workspace('beta'), [
    {
      job: {
        id: 'historical',
        target: 'grok',
        model: 'grok-mini',
        started_at: '2026-11-29T23:59:59Z',
        status: 'done',
        usage: { input: 50, output: 10 },
      },
    },
    {
      job: {
        id: 'boundary',
        target: 'dsh',
        model: 'deepseek-v4-pro',
        started_at: '2026-11-30T00:00:00Z',
        status: 'done',
        usage: { input_tokens: 320, cached_tokens: 220, input_includes_cache: true },
      },
    },
  ]);
  boards(b);
  usageCases(a, b);
  deliveryCases(a);
  const many = Array.from({ length: 500 }, (_, i) => ({
    job: { id: `j${i}`, target: 'codex', status: 'done', started_at: now, finished_at: now },
  }));
  boards(snapshot(workspace('many'), many));
  run();
} finally {
  globalThis.Date = clock;
  assert.equal(dirname(dir), base);
  assert.ok(basename(dir).startsWith('p3-board-'));
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
}

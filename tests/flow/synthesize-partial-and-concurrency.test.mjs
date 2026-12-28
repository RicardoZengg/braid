import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeTempGitRepo, rmFlowDir, runFlowBraid } from '../helpers/flow.mjs';

// Long enough that child starts overlap under parallel test-file load.
const DELAY_ENV = { FAKE_FLOW_DELAY_MS: '800' };
const DEFAULT_CAP_DELAY_ENV = { FAKE_FLOW_DELAY_MS: '1500' };

function writeFlow(repo, name, lines) {
  const file = path.join(repo, name);
  fs.writeFileSync(file, lines.join('\n'));
  return file;
}

function readTurns(traceDir) {
  const file = path.join(traceDir, 'turns.log');
  if (!fs.existsSync(file)) return { turns: 0, maxOverlap: 0 };
  const starts = new Map();
  const intervals = [];
  for (const raw of fs.readFileSync(file, 'utf8').split('\n')) {
    const [phase, id, ts] = raw.trim().split(' ');
    if (!phase) continue;
    if (phase === 'start') starts.set(id, Number(ts));
    else if (phase === 'end' && starts.has(id)) intervals.push([starts.get(id), Number(ts)]);
  }
  const points = intervals
    .flatMap(([start, end]) => [
      [start, 1],
      [end, -1],
    ])
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let active = 0;
  let maxOverlap = 0;
  for (const [, delta] of points) {
    active += delta;
    maxOverlap = Math.max(maxOverlap, active);
  }
  return { turns: intervals.length, maxOverlap };
}

const FOUR_AGENTS = [
  "import { agent, synthesize } from 'braid/flow';",
  "const synth = agent('codex/gpt-6.2-sol', { readonly: true });",
  'const agents = [',
  "  agent('agy/gemini-4.1-neon', { readonly: true, role: 'a' }),",
  "  agent('agy/gemini-4.1-carbon', { readonly: true, role: 'b' }),",
  "  agent('agy/gemini-4.1-hydrogen', { readonly: true, role: 'c' }),",
  "  agent('agy/gemini-4.1-oxygen', { readonly: true, role: 'd' }),",
  '];',
  'export default async ({ prompt }) => {',
  '  const res = await synthesize(prompt, { agents, synthesizer: synth${EXTRA} });',
  '  return `KIND=${res.kind} N=${res.proposals.length}`;',
  '};',
];

function fourAgentFlow(repo, extra = '') {
  return writeFlow(
    repo,
    'synth-concurrency.mjs',
    FOUR_AGENTS.map((line) => line.replace('${EXTRA}', extra))
  );
}

const SIX_AGENTS = [
  "import { agent, synthesize } from 'braid/flow';",
  "const synth = agent('codex/gpt-6.2-sol', { readonly: true });",
  'const agents = [',
  "  agent('agy/gemini-4.1-neon', { readonly: true, role: 'a' }),",
  "  agent('agy/gemini-4.1-carbon', { readonly: true, role: 'b' }),",
  "  agent('agy/gemini-4.1-hydrogen', { readonly: true, role: 'c' }),",
  "  agent('agy/gemini-4.1-oxygen', { readonly: true, role: 'd' }),",
  "  agent('agy/gemini-4.1-opus', { readonly: true, role: 'e' }),",
  "  agent('agy/gemini-4.1-sonnet', { readonly: true, role: 'f' }),",
  '];',
  'export default async ({ prompt }) => {',
  '  const res = await synthesize(prompt, { agents, synthesizer: synth });',
  '  return `KIND=${res.kind} N=${res.proposals.length}`;',
  '};',
];

function sixAgentFlow(repo) {
  return writeFlow(repo, 'synth-six.mjs', SIX_AGENTS);
}

test('synthesize defaults to a 4-wide fan-out even with fewer or more agents', () => {
  const repo = makeTempGitRepo();
  const cfgDir = `${repo}-braid-cfg`;
  const traceDir = fs.mkdtempSync(path.join(repo, '.trace-default-'));
  try {
    const flowFile = sixAgentFlow(repo);
    const res = runFlowBraid(['flow', flowFile, '--foreground', '--prompt', 'probe default'], {
      cwd: repo,
      env: { ...DEFAULT_CAP_DELAY_ENV, FAKE_FLOW_TRACE_DIR: traceDir },
    });
    assert.equal(res.code, 0, `${res.stdout}\n${res.stderr}`);
    assert.match(res.stdout, /KIND=synthesize N=6/u);
    const { turns, maxOverlap } = readTurns(traceDir);
    assert.equal(turns, 7);
    // Default cap is 4 (not unbounded): six analysts never run more than four at once.
    // The lower bound only proves the fan-out really overlaps; wall-clock stagger under load
    // can make the observed peak smaller than the cap.
    assert.ok(maxOverlap <= 4, `default cap is 4, saw ${maxOverlap}`);
    assert.ok(maxOverlap >= 2, 'children actually run concurrently');
  } finally {
    rmFlowDir(traceDir);
    rmFlowDir(repo);
    rmFlowDir(cfgDir);
  }
});

test('synthesize clamps an explicit larger maxConcurrency to agents.length', () => {
  const repo = makeTempGitRepo();
  const cfgDir = `${repo}-braid-cfg`;
  const traceDir = fs.mkdtempSync(path.join(repo, '.trace-clamp-'));
  try {
    const flowFile = fourAgentFlow(repo, ', maxConcurrency: 9');
    const res = runFlowBraid(['flow', flowFile, '--foreground', '--prompt', 'probe clamp'], {
      cwd: repo,
      env: { ...DELAY_ENV, FAKE_FLOW_TRACE_DIR: traceDir },
    });
    assert.equal(res.code, 0, `${res.stdout}\n${res.stderr}`);
    assert.match(res.stdout, /KIND=synthesize N=4/u);
    const { turns, maxOverlap } = readTurns(traceDir);
    assert.equal(turns, 5);
    assert.ok(maxOverlap <= 4, 'fan-out can never exceed the number of agents');
  } finally {
    rmFlowDir(traceDir);
    rmFlowDir(repo);
    rmFlowDir(cfgDir);
  }
});

test('synthesize maxConcurrency caps observed child overlap', () => {
  const repo = makeTempGitRepo();
  const cfgDir = `${repo}-braid-cfg`;
  const traceDir = fs.mkdtempSync(path.join(repo, '.trace-capped-'));
  try {
    const flowFile = fourAgentFlow(repo, ', maxConcurrency: 2');
    const res = runFlowBraid(['flow', flowFile, '--foreground', '--prompt', 'probe capped'], {
      cwd: repo,
      env: { ...DELAY_ENV, FAKE_FLOW_TRACE_DIR: traceDir },
    });
    assert.equal(res.code, 0, `${res.stdout}\n${res.stderr}`);
    assert.match(res.stdout, /KIND=synthesize N=4/u);
    const { turns, maxOverlap } = readTurns(traceDir);
    assert.equal(turns, 5);
    assert.ok(maxOverlap <= 2, 'explicit cap holds');
  } finally {
    rmFlowDir(traceDir);
    rmFlowDir(repo);
    rmFlowDir(cfgDir);
  }
});

test('synthesize allowPartial returns a partial envelope instead of aborting', () => {
  const repo = makeTempGitRepo();
  const cfgDir = `${repo}-braid-cfg`;
  try {
    const flowFile = writeFlow(repo, 'synth-partial.mjs', [
      "import { agent, synthesize } from 'braid/flow';",
      "const ok = agent('agy/gemini-4.1-neon', { readonly: true, role: 'keeper' });",
      "const synth = agent('agy/gemini-4.1-carbon', { readonly: true });",
      "const broken = agent('codex/gpt-6.2-sol', {",
      "  readonly: true, role: 'broken', instructions: 'TRIGGER_STEP_FAIL',",
      '});',
      'export default async ({ prompt }) => {',
      '  const strict = await synthesize(prompt, { agents: [ok, broken], synthesizer: synth })',
      "    .then(() => 'unexpected', () => 'aborted');",
      '  const partial = await synthesize(prompt, {',
      '    agents: [ok, broken], synthesizer: synth, allowPartial: true,',
      '  });',
      '  const single = await synthesize(prompt, { agents: [ok], synthesizer: synth });',
      '  return `STRICT=${strict} PARTIAL=${partial.partial} N=${partial.proposals.length} ` +',
      "    `MISSING=${partial.missing[0].role} DEFAULT_PARTIAL=${'partial' in single}`;",
      '};',
    ]);
    const res = runFlowBraid(['flow', flowFile, '--foreground', '--prompt', 'probe partial'], {
      cwd: repo,
      env: { FAKE_FLOW_DELAY_MS: '50' },
    });
    assert.equal(res.code, 0, `${res.stdout}\n${res.stderr}`);
    assert.match(res.stdout, /STRICT=aborted/u);
    assert.match(res.stdout, /PARTIAL=true N=1 MISSING=broken/u);
    assert.match(res.stdout, /DEFAULT_PARTIAL=false/u);
  } finally {
    rmFlowDir(repo);
    rmFlowDir(cfgDir);
  }
});

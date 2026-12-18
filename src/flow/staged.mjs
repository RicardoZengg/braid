import { createHash } from 'node:crypto';
import { parseFiniteTimeout } from '../cli-args.mjs';
import { getDriver } from '../drivers/index.mjs';
import { FlowError } from './errors.mjs';
import { validateSchemaDefinition } from './schema.mjs';

const KEY_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/u;
// A bounded loop: at most five rounds per declarative task before it hard-fails.
export const MAX_TASK_RETRY_ROUNDS = 5;
const TERMINAL_BAD = new Set(['failed', 'error', 'crashed', 'canceled', 'attention']);
const MANIFEST_PATH_FIELDS = new Set([
  'output',
  'artifact',
  'artifacts',
  'script',
  'scriptPath',
  'script_path',
  'worktree',
]);
const DRIVE_RE = /^[a-zA-Z]:/u;

function keyError(why) {
  return new FlowError('invalid_stage_key', {
    why,
    expected: '1-48 alphanumeric, _ or - characters',
    nextSteps: ['rename the stage/task/pool with a valid key'],
  });
}

function assertKey(val, label) {
  if (typeof val !== 'string' || !KEY_RE.test(val.trim())) {
    throw keyError(`Invalid ${label} "${val}": use 1-48 alphanumeric, _ or - characters.`);
  }
  return val.trim();
}

function normalizeTaskInputs(rawInputs, key, priorStageTasks) {
  const inputs = [];
  for (const inp of Array.isArray(rawInputs) ? rawInputs : []) {
    const sKey = assertKey(inp?.stageKey, `input.stageKey in task "${key}"`);
    const tKey = inp?.taskKey ? assertKey(inp.taskKey, `input.taskKey in task "${key}"`) : null;
    if (!priorStageTasks.has(sKey)) {
      throw new FlowError('unknown_stage', {
        why: `Task "${key}" references unknown or forward stage "${sKey}".`,
        expected: 'a stage declared earlier in `stages`',
        nextSteps: ['move the referenced stage before this task or fix the input'],
      });
    }
    if (tKey && !priorStageTasks.get(sKey).has(tKey)) {
      throw new FlowError('unknown_stage', {
        why: `Task "${key}" references unknown task "${sKey}/${tKey}".`,
        expected: 'a task declared in that earlier stage',
        nextSteps: ['fix the input task key'],
      });
    }
    inputs.push({ stageKey: sKey, taskKey: tKey });
  }
  return inputs;
}

// `retry` is attached only when configured, so flows without it keep the exact same hash.
function normalizeTaskRetry(rawTask, key) {
  const raw = rawTask.retry;
  if (raw === undefined || raw === null) return undefined;
  const fail = (why, expected) => {
    throw new FlowError('invalid_stage:retry', {
      why,
      expected,
      nextSteps: ['fix the task retry block'],
    });
  };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    fail(`Task "${key}" retry must be an object.`, 'a retry object');
  }
  const maxRounds = raw.maxRounds;
  if (!Number.isInteger(maxRounds) || maxRounds < 1 || maxRounds > MAX_TASK_RETRY_ROUNDS) {
    fail(
      `Task "${key}" retry.maxRounds must be an integer 1..${MAX_TASK_RETRY_ROUNDS}.`,
      `an integer 1..${MAX_TASK_RETRY_ROUNDS}`
    );
  }
  const onFail = raw.onFail === undefined ? 'continue' : raw.onFail;
  if (onFail !== 'continue' && onFail !== 'handoff') {
    fail(`Task "${key}" retry.onFail must be "continue" or "handoff".`, '"continue" or "handoff"');
  }
  let handoffContextPercent = null;
  if (raw.handoffContextPercent !== undefined && raw.handoffContextPercent !== null) {
    const pct = raw.handoffContextPercent;
    if (typeof pct !== 'number' || !Number.isFinite(pct) || pct < 50 || pct > 99) {
      fail(
        `Task "${key}" retry.handoffContextPercent must be a finite number 50..99.`,
        'a number 50..99'
      );
    }
    handoffContextPercent = pct;
  }
  let handoffTo = null;
  if (raw.handoffTo !== undefined && raw.handoffTo !== null) {
    if (typeof raw.handoffTo !== 'string' || !raw.handoffTo.trim()) {
      fail(`Task "${key}" retry.handoffTo must be a target id.`, 'agy|codex|claude|dsh|grok');
    }
    try {
      handoffTo = getDriver(String(raw.handoffTo).trim()).id;
    } catch (err) {
      fail(`Task "${key}" retry.handoffTo: ${err?.message || 'unknown target'}.`, 'a known target');
    }
  }
  // A retry loop with no wall clock could spin forever: require a finite, explicit timeout.
  if (maxRounds > 1) {
    if (rawTask.timeout === undefined || rawTask.timeout === null) {
      throw new FlowError('invalid_stage:retry_timeout', {
        why: `Task "${key}" enables retry (maxRounds ${maxRounds}) but has no explicit timeout.`,
        expected: 'a finite timeout such as "2m"',
        nextSteps: ['add a finite `timeout` to the retrying task'],
      });
    }
    try {
      parseFiniteTimeout(rawTask.timeout, undefined, {
        label: `task "${key}" retry timeout`,
      });
    } catch (err) {
      throw new FlowError('invalid_stage:retry_timeout', {
        why: err?.message || `Task "${key}" has an invalid retry timeout.`,
        expected: 'a finite duration such as "2m"',
        nextSteps: ['set `timeout` to a finite duration'],
      });
    }
  }
  return { maxRounds, onFail, handoffContextPercent, handoffTo };
}

function normalizeTask(rawTask, stageIdx, priorStageTasks) {
  if (!rawTask || typeof rawTask !== 'object' || Array.isArray(rawTask)) {
    throw new FlowError('invalid_stage:task', {
      why: `Stage #${stageIdx} task must be an object.`,
      expected: 'a task object with key, target and prompt',
      nextSteps: ['fix the task entry'],
    });
  }
  const key = assertKey(rawTask.key, `stage #${stageIdx} task key`);
  const driver = getDriver(String(rawTask.target || '').trim());
  const prompt = typeof rawTask.prompt === 'string' ? rawTask.prompt.trim() : '';
  if (!prompt) {
    throw new FlowError('invalid_stage:prompt', {
      why: `Task "${key}" requires a non-empty prompt.`,
      expected: 'a non-empty prompt string',
      nextSteps: ['add a prompt to the task'],
    });
  }
  const schema = rawTask.schema !== undefined ? rawTask.schema : null;
  validateSchemaDefinition(schema);
  const verify =
    typeof rawTask.verify === 'string' && rawTask.verify.trim() ? rawTask.verify.trim() : null;
  const normalized = {
    key,
    target: driver.id,
    model: rawTask.model || null,
    effort: rawTask.effort || null,
    readonly: Boolean(rawTask.readonly),
    timeout: rawTask.timeout || null,
    worktree: rawTask.worktree || null,
    mirrorEnv: Boolean(rawTask.mirrorEnv),
    verify,
    pool: rawTask.pool ? assertKey(rawTask.pool, `pool in task "${key}"`) : driver.id,
    prompt,
    schema,
    inputs: normalizeTaskInputs(rawTask.inputs, key, priorStageTasks),
  };
  const retry = normalizeTaskRetry(rawTask, key);
  if (retry) normalized.retry = retry;
  return normalized;
}

function normalizePools(rawPools) {
  const pools = {};
  if (!rawPools || typeof rawPools !== 'object' || Array.isArray(rawPools)) return pools;
  for (const [k, v] of Object.entries(rawPools)) {
    const key = assertKey(k, 'pool name');
    const n = Number(v);
    if (!Number.isInteger(n) || n < 1) {
      throw new FlowError('invalid_stage:pool', {
        why: `Pool "${key}" concurrency limit must be a positive integer.`,
        expected: 'a positive integer',
        nextSteps: ['fix the pool limit'],
      });
    }
    pools[key] = n;
  }
  return pools;
}

function normalizeStageDependsOn(raw, key, priorStageTasks) {
  const fail = (why) => {
    throw new FlowError('invalid_stage:depends_on', {
      why,
      expected: 'an array of stage keys declared earlier in `stages`',
      nextSteps: ['set dependsOn to [] for a root stage or list earlier stage keys'],
    });
  };
  if (!Array.isArray(raw)) fail(`Stage "${key}" dependsOn must be an array of stage keys.`);
  const out = [];
  for (const dep of raw) {
    const depKey = typeof dep === 'string' ? dep.trim() : '';
    if (!depKey || !KEY_RE.test(depKey)) {
      fail(`Stage "${key}" dependsOn has an invalid stage key "${dep}".`);
    }
    if (!priorStageTasks.has(depKey)) {
      fail(`Stage "${key}" dependsOn references unknown or forward stage "${depKey}".`);
    }
    if (!out.includes(depKey)) out.push(depKey);
  }
  return out;
}

function normalizeStageWhen(raw, key, priorStageTasks) {
  const fail = (why) => {
    throw new FlowError('invalid_stage:when', {
      why,
      expected: 'when = { stage, task?, status, match? } referencing an earlier stage',
      nextSteps: ['fix the when predicate to reference an earlier stage'],
    });
  };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    fail(`Stage "${key}" when must be an object.`);
  }
  const stageKey = typeof raw.stage === 'string' ? raw.stage.trim() : '';
  if (!stageKey || !priorStageTasks.has(stageKey)) {
    fail(`Stage "${key}" when.stage must reference an earlier stage.`);
  }
  if (raw.status !== 'done' && raw.status !== 'failed' && raw.status !== 'skipped') {
    fail(`Stage "${key}" when.status must be "done", "failed" or "skipped".`);
  }
  let task = null;
  if (raw.task !== undefined && raw.task !== null) {
    const taskKey = typeof raw.task === 'string' ? raw.task.trim() : '';
    if (!taskKey || !priorStageTasks.get(stageKey).has(taskKey)) {
      fail(`Stage "${key}" when.task must be a task declared in stage "${stageKey}".`);
    }
    task = taskKey;
  }
  let match = null;
  if (raw.match !== undefined && raw.match !== null) {
    if (typeof raw.match !== 'string' || !raw.match) {
      fail(`Stage "${key}" when.match must be a non-empty string.`);
    }
    match = raw.match;
  }
  return {
    stage: stageKey,
    status: raw.status,
    ...(task ? { task } : {}),
    ...(match ? { match } : {}),
  };
}

// Second pass: onFail.goto must point strictly forward so a fallback can never form a cycle.
function attachStageOnFail(rawStages, stages) {
  const indexByKey = new Map(stages.map((stage, i) => [stage.key, i]));
  for (let i = 0; i < stages.length; i += 1) {
    const rawOnFail = rawStages[i]?.onFail;
    if (rawOnFail === undefined || rawOnFail === null) continue;
    const fail = (why) => {
      throw new FlowError('invalid_stage:on_fail', {
        why,
        expected: 'onFail.goto set to a stage declared later in `stages`',
        nextSteps: ['point goto at a later stage or remove onFail'],
      });
    };
    if (typeof rawOnFail !== 'object' || Array.isArray(rawOnFail)) {
      fail(`Stage "${stages[i].key}" onFail must be an object with a goto target.`);
    }
    const goto = typeof rawOnFail.goto === 'string' ? rawOnFail.goto.trim() : '';
    const targetIdx = goto && indexByKey.has(goto) ? indexByKey.get(goto) : -1;
    if (targetIdx <= i) {
      fail(
        `Stage "${stages[i].key}" onFail.goto "${rawOnFail.goto}" must reference a later stage.`
      );
    }
    stages[i].onFail = { goto };
  }
}

function manifestPathProblem(value) {
  const raw = String(value).trim();
  if (!raw) return null;
  const slashed = raw.replace(/\\/gu, '/');
  if (slashed.startsWith('//')) return 'UNC path';
  if (DRIVE_RE.test(raw)) return 'Windows drive path';
  if (slashed.startsWith('/')) return 'absolute path';
  if (slashed.split('/').some((segment) => segment === '..')) return '`..` segment';
  return null;
}

function checkManifestFields(obj, label) {
  if (!obj || typeof obj !== 'object') return;
  for (const [field, raw] of Object.entries(obj)) {
    if (!MANIFEST_PATH_FIELDS.has(field)) continue;
    for (const value of Array.isArray(raw) ? raw : [raw]) {
      if (typeof value !== 'string') continue;
      const problem = manifestPathProblem(value);
      if (!problem) continue;
      throw new FlowError('invalid_stage_path', {
        why: `${label}.${field} must stay inside the workspace: "${value}" is a ${problem}.`,
        expected: 'a relative artifact/script path inside the workspace',
        nextSteps: ['use a workspace-relative path without .., drive letters or UNC prefixes'],
      });
    }
  }
}

/** Reject absolute, `..`, Windows drive and UNC paths in every stage-manifest path field. */
export function validateStageManifestPaths(manifest) {
  if (!manifest || typeof manifest !== 'object') return manifest;
  const modules = Array.isArray(manifest.modules) ? manifest.modules : [];
  for (const mod of modules) checkManifestFields(mod, 'module');
  const stages = Array.isArray(manifest.stages) ? manifest.stages : [];
  for (const [i, stage] of stages.entries()) {
    checkManifestFields(stage, `stage #${i}`);
    for (const [j, task] of (Array.isArray(stage?.tasks) ? stage.tasks : []).entries()) {
      checkManifestFields(task, `stage #${i} task #${j}`);
    }
  }
  return manifest;
}

export function validateStagedWorkflowDefinition(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new FlowError('invalid_stage:shape', {
      why: 'Staged workflow export must be an object with `stages`.',
      expected: 'export default ({ prompt }) => ({ stages: [...] })',
      nextSteps: ['see `braid flow init` for a template'],
    });
  }
  if (!Array.isArray(raw.stages) || raw.stages.length === 0) {
    throw new FlowError('invalid_stage:shape', {
      why: 'Staged workflow requires a non-empty `stages` array.',
      expected: 'at least one stage',
      nextSteps: ['add a stage to the workflow'],
    });
  }
  validateStageManifestPaths(raw);
  const pools = normalizePools(raw.pools);
  const priorStageTasks = new Map();
  const stages = [];
  for (let i = 0; i < raw.stages.length; i += 1) {
    const rs = raw.stages[i];
    if (!rs || typeof rs !== 'object' || Array.isArray(rs)) {
      throw new FlowError('invalid_stage:stage', {
        why: `Stage #${i} must be an object.`,
        expected: 'a stage object with key and tasks',
        nextSteps: ['fix the stage entry'],
      });
    }
    const key = assertKey(rs.key, `stage #${i} key`);
    if (priorStageTasks.has(key)) {
      throw new FlowError('invalid_stage_key:duplicate', {
        why: `Duplicate stage key "${key}".`,
        expected: 'unique stage keys',
        nextSteps: ['rename one of the stages'],
      });
    }
    if (!Array.isArray(rs.tasks) || rs.tasks.length === 0) {
      throw new FlowError('invalid_stage:tasks', {
        why: `Stage "${key}" requires a non-empty \`tasks\` array.`,
        expected: 'at least one task',
        nextSteps: ['add a task to the stage'],
      });
    }
    const taskKeys = new Set();
    const tasks = [];
    for (const rt of rs.tasks) {
      const task = normalizeTask(rt, i, priorStageTasks);
      if (taskKeys.has(task.key)) {
        throw new FlowError('invalid_stage_key:duplicate', {
          why: `Duplicate task key "${task.key}" in stage "${key}".`,
          expected: 'unique task keys within a stage',
          nextSteps: ['rename one of the tasks'],
        });
      }
      taskKeys.add(task.key);
      tasks.push(task);
    }
    const stage = {
      key,
      title: typeof rs.title === 'string' && rs.title.trim() ? rs.title.trim() : key,
      requiresApproval: Boolean(rs.requiresApproval),
      tasks,
    };
    if (rs.dependsOn !== undefined) {
      stage.dependsOn = normalizeStageDependsOn(rs.dependsOn, key, priorStageTasks);
    }
    if (rs.when !== undefined) {
      stage.when = normalizeStageWhen(rs.when, key, priorStageTasks);
    }
    if (rs.verifyGate !== undefined) {
      if (rs.verifyGate !== 'required') {
        throw new FlowError('invalid_stage_key:verify_gate', {
          why: `Stage "${key}" has an unknown verifyGate "${rs.verifyGate}".`,
          expected: "verifyGate: 'required' or omit it",
          nextSteps: ['set verifyGate to "required" only when a preceding verify must pass'],
        });
      }
      stage.verifyGate = 'required';
    }
    priorStageTasks.set(key, taskKeys);
    stages.push(stage);
  }
  attachStageOnFail(raw.stages, stages);
  const canonical = JSON.stringify({ stages, pools });
  const definitionHash = createHash('sha256').update(canonical).digest('hex').slice(0, 16);
  return { stages, pools, definitionHash };
}

/** The dependencies a stage actually honors: explicit `dependsOn`, else the previous stage. */
export function effectiveStageDependencies(def, stageIndex) {
  const stage = def.stages[stageIndex];
  if (Array.isArray(stage?.dependsOn)) return stage.dependsOn;
  return stageIndex > 0 ? [def.stages[stageIndex - 1].key] : [];
}

/**
 * Ordered stage keys affected by rerunning `fromStageKey`: itself plus every transitive downstream
 * stage linked by dependsOn, when.stage, task inputs, or an affected stage's onFail.goto.
 */
export function computeAffectedStages(def, fromStageKey) {
  const start = def.stages.findIndex((s) => s.key === fromStageKey);
  if (start === -1) {
    throw new FlowError('unknown_stage', {
      why: `Unknown stage "${fromStageKey}".`,
      expected: 'a stage key declared in the workflow',
      nextSteps: ['braid flow trace <flow-id>'],
    });
  }
  const affected = new Set([fromStageKey]);
  let changed = true;
  while (changed) {
    changed = false;
    for (let i = 0; i < def.stages.length; i += 1) {
      const stage = def.stages[i];
      if (affected.has(stage.key)) continue;
      const deps = new Set(effectiveStageDependencies(def, i));
      if (stage.when?.stage) deps.add(stage.when.stage);
      for (const task of stage.tasks || []) {
        for (const inp of task.inputs || []) deps.add(inp.stageKey);
      }
      let hit = [...deps].some((dep) => affected.has(dep));
      if (!hit) {
        for (const affectedKey of affected) {
          const affectedStage = def.stages.find((s) => s.key === affectedKey);
          if (affectedStage?.onFail?.goto === stage.key) {
            hit = true;
            break;
          }
        }
      }
      if (hit) {
        affected.add(stage.key);
        changed = true;
      }
    }
  }
  return def.stages.filter((s) => affected.has(s.key)).map((s) => s.key);
}

export function renderStageTaskPrompt(
  task,
  basePrompt,
  stageOutputs,
  prevStageKey = null,
  skippedStages = null
) {
  const skipped =
    skippedStages === null || skippedStages === undefined
      ? null
      : skippedStages instanceof Set
        ? skippedStages
        : new Set(skippedStages);
  const isSkipped = (key) => Boolean(skipped && skipped.has(key));
  let out = String(task.prompt || '');
  out = out.replaceAll('{{prompt}}', String(basePrompt || ''));
  if (prevStageKey && isSkipped(prevStageKey)) {
    out = out.replaceAll('{{prev}}', '');
  } else if (prevStageKey && stageOutputs[prevStageKey] !== undefined) {
    out = out.replaceAll('{{prev}}', JSON.stringify(stageOutputs[prevStageKey], null, 2));
  }
  out = out.replace(
    /\{\{stages\.([a-zA-Z0-9_-]+)(?:\.([a-zA-Z0-9_-]+))?\}\}/gu,
    (full, sKey, tKey) => {
      if (isSkipped(sKey)) return '';
      const stageVal = stageOutputs[sKey];
      if (stageVal === undefined) return full;
      if (!tKey) return JSON.stringify(stageVal, null, 2);
      if (stageVal[tKey] === undefined) return full;
      const v = stageVal[tKey];
      return typeof v === 'string' ? v : JSON.stringify(v, null, 2);
    }
  );
  for (const inp of task.inputs || []) {
    if (isSkipped(inp.stageKey)) continue;
    const stageVal = stageOutputs[inp.stageKey];
    if (stageVal === undefined) {
      throw new FlowError('invalid_stage_output:missing', {
        why: `Missing required output for stage "${inp.stageKey}".`,
        expected: 'a completed earlier stage',
        nextSteps: ['re-run the stage or drop the input dependency'],
      });
    }
    if (inp.taskKey && stageVal[inp.taskKey] === undefined) {
      throw new FlowError('invalid_stage_output:missing', {
        why: `Missing required output for task "${inp.stageKey}/${inp.taskKey}".`,
        expected: 'a completed earlier task',
        nextSteps: ['re-run the task or drop the input dependency'],
      });
    }
  }
  return out;
}

export function taskSlotKey(stageKey, taskKey) {
  return `${stageKey}/${taskKey}`;
}

function applySingleTaskObservation(taskDef, tState, obs) {
  if (obs.job_id && obs.job_id !== tState.job_id) return;
  if (tState.phase === 'failed') return;
  // 完成标记可能先于验证证据到达。只补读同一子任务的证据，避免重复处理产物。
  if (obs.status === 'done' && 'verification' in obs) {
    tState.verification = obs.verification || null;
  }
  // A retryable task whose verification failed must stay open so the runner's bounded retry
  // evaluator can pick another round or record a terminal failure.
  if (
    obs.status === 'done' &&
    taskDef.retry &&
    taskDef.retry.maxRounds > 1 &&
    taskDef.verify &&
    obs.verification?.ok === false
  ) {
    tState.phase = 'running';
    tState.error = null;
    return;
  }
  if (tState.phase === 'done') return;
  if (obs.status === 'done') {
    if (taskDef.schema && !obs.result_ref && !tState.result_ref) {
      tState.phase = 'failed';
      tState.error = 'missing structured result';
      return;
    }
    tState.phase = 'done';
    if (obs.result_ref) tState.result_ref = obs.result_ref;
    tState.error = null;
    return;
  }
  if (TERMINAL_BAD.has(obs.status)) {
    tState.phase = obs.status === 'attention' ? 'attention' : 'failed';
    tState.error = obs.error || `task ended with status "${obs.status}"`;
  } else if (obs.status === 'running') {
    tState.phase = 'running';
  }
}

function applyTaskObservations(def, next, observations) {
  for (const stageDef of def.stages) {
    for (const taskDef of stageDef.tasks) {
      const slot = taskSlotKey(stageDef.key, taskDef.key);
      const tState = next.tasks[slot];
      const obs = observations?.[slot];
      if (!tState || !obs) continue;
      applySingleTaskObservation(taskDef, tState, obs);
    }
  }
}

// Lowercase, collapse whitespace and normalize volatile digits (hex, hashes, timestamps) so
// two identical failures fingerprint identically across rounds.
function normalizeSignatureText(text, limit = 240) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/\d{4}-\d{2}-\d{2}[t ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:z|[+-]\d{2}:?\d{2})?/gu, '<ts>')
    .replace(/\b\d{10,13}\b/gu, '<ts>')
    .replace(/0x[0-9a-f]+/gu, '<hex>')
    .replace(/\b[0-9a-f]{7,40}\b/gu, '<hash>')
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, limit);
}

/** Deterministic, compact fingerprint of one failed observation (verification/stuck/status). */
export function normalizeRetryErrorSignature(obs) {
  if (!obs || typeof obs !== 'object') return '';
  const verification = obs.verification;
  if (verification && verification.ok === false) {
    const command = normalizeSignatureText(verification.command);
    const exit = verification.exit_code !== undefined ? verification.exit_code : '';
    const excerpt = normalizeSignatureText(
      verification.stdout_tail ||
        verification.output ||
        verification.error ||
        verification.stderr ||
        ''
    );
    return `verify:${command}:exit=${exit}:${excerpt}`;
  }
  const notice = obs.stuck_notice;
  if (notice) {
    const raw =
      notice.summary ||
      notice.reason ||
      `${notice.pattern || ''} ${notice.count || ''} ${notice.tool || ''}`;
    const summary = normalizeSignatureText(raw);
    return `stuck:${summary}`;
  }
  const status = normalizeSignatureText(obs.status);
  const detail = normalizeSignatureText(obs.error || obs.reason || '');
  return `error:${status}:${detail}`;
}

/**
 * Return the trusted context-window percent only when the snapshot is complete and sane.
 * Missing, partial or implausible telemetry yields `null` — never a guess or an estimate.
 */
export function readTrustedContextPercent(job, progressSnapshot = null) {
  const cw = progressSnapshot?.context_window || job?.context_window;
  if (!cw || typeof cw !== 'object') return null;
  const percent = Number(cw.percent);
  const used = Number(cw.used_tokens);
  const limit = Number(cw.limit_tokens);
  if (!Number.isFinite(percent) || percent < 0) return null;
  if (!Number.isFinite(used) || used <= 0) return null;
  if (!Number.isFinite(limit) || limit <= 0) return null;
  return percent;
}

function boundedErrorSummary(obs) {
  let raw = '';
  if (obs.verification && obs.verification.ok === false) {
    raw = obs.verification.stdout_tail || obs.verification.error || '';
  }
  if (!raw) raw = obs.error || obs.reason || '';
  return String(raw).replace(/\s+/gu, ' ').trim().slice(0, 300);
}

/**
 * Pure decision for one finished round of a declarative retrying task: retry (and how) or stop.
 * Returns `null` when there is no retry configured, no retry round left, or the round succeeded.
 */
export function evaluateTaskRetryDecision(taskDef, tState, obs, { contextPercent = null } = {}) {
  if (!taskDef?.retry || taskDef.retry.maxRounds <= 1) return null;
  const verifyFailed =
    obs.status === 'done' && Boolean(taskDef.verify) && obs.verification?.ok === false;
  const taskFailed = ['error', 'crashed', 'attention', 'canceled'].includes(obs.status);
  if (!verifyFailed && !taskFailed) return null;

  const attempts = Array.isArray(tState?.attempts) ? tState.attempts : [];
  const currentRound = Math.max(1, Number(tState?.round) || attempts.length + 1);
  const errorSig = normalizeRetryErrorSignature(obs);
  const attempt = {
    round: currentRound,
    job_id: obs.job_id || tState?.job_id || null,
    target: obs.target || tState?.active_target || taskDef.target,
    mode: tState?.retry_mode || 'initial',
    status: obs.status,
    verify_ok: obs.verification ? Boolean(obs.verification.ok) : null,
    error_sig: errorSig,
    error: boundedErrorSummary(obs),
    ...(contextPercent !== null ? { context_percent: contextPercent } : {}),
    finished_at: obs.finished_at || new Date().toISOString(),
  };
  const stop = (stop_reason) => ({ action: 'stop', stop_reason, attempt });

  if (obs.status === 'canceled') return stop('canceled');
  if (obs.stuck_notice) return stop('stuck_detector');
  if (errorSig && attempts.some((prev) => prev && prev.error_sig === errorSig)) {
    return stop('duplicate_error');
  }
  if (currentRound >= taskDef.retry.maxRounds) return stop('max_rounds_reached');

  const handoffTarget = taskDef.retry.handoffTo || taskDef.target;
  let mode;
  let target;
  let reason;
  if (taskDef.retry.onFail === 'handoff') {
    mode = 'handoff';
    target = handoffTarget;
    reason = 'on_fail_handoff';
  } else if (
    taskDef.retry.handoffContextPercent !== null &&
    contextPercent !== null &&
    contextPercent >= taskDef.retry.handoffContextPercent
  ) {
    mode = 'handoff';
    target = handoffTarget;
    reason = 'context_watermark';
  } else if (obs.conversation_id) {
    mode = 'continue';
    target = taskDef.target;
    reason = 'continue_fix';
  } else {
    mode = 'handoff';
    target = handoffTarget;
    reason = 'no_conversation_handoff';
  }
  return { action: 'retry', next_round: currentRound + 1, mode, target, reason, attempt };
}

function findUnmetVerification(def, wf, gateStageKey) {
  let missing = null;
  for (const stage of def.stages) {
    if (stage.key === gateStageKey) break;
    const sState = wf.stages?.find((s) => s.key === stage.key);
    // A skipped or fallback-recovered branch contributes no evidence and must not block a gate.
    if (sState?.phase === 'skipped') continue;
    if (sState?.phase === 'failed' && sState.fallback_routed === true) continue;
    for (const task of stage.tasks) {
      if (!task.verify) continue;
      const tState = wf.tasks[taskSlotKey(stage.key, task.key)];
      const verification = tState?.verification;
      const matching = verification?.command === task.verify;
      if (matching && verification.ok === true) continue;
      const issue = {
        stage: stage.key,
        task: task.key,
        target: task.target,
        job_id: tState?.job_id || null,
        command: task.verify,
      };
      if (verification?.ok === false && (matching || !verification.command)) {
        return { ...issue, reason: 'failed' };
      }
      missing ??= { ...issue, reason: 'missing' };
    }
  }
  return missing;
}

function checkVerificationGate(def, next, stage, expired) {
  const issue = findUnmetVerification(def, next, stage.key);
  if (next.gate_blocked?.gate_stage === stage.key) {
    delete next.gate_blocked;
    next.error = null;
    stage.error = null;
    stage.phase = 'pending';
  }
  if (!issue) return null;

  next.waiting_stage = null;
  if (issue.reason === 'missing' && !expired) {
    next.phase = 'running';
    return { next, toDispatch: [], enteredApproval: null, waitingForVerification: true };
  }
  const reason = issue.reason === 'missing' ? 'has no matching evidence' : 'failed';
  stage.phase = 'attention';
  stage.error =
    `verify_gate_blocked: mandatory verification "${issue.command}" ${reason} ` +
    `in ${issue.stage}/${issue.task}` +
    (issue.job_id ? ` (job ${issue.job_id})` : '') +
    `; stage "${stage.key}" not started`;
  next.phase = 'attention';
  next.error = stage.error;
  next.gate_blocked = { code: 'verify_gate_blocked', ...issue, gate_stage: stage.key };
  return { next, toDispatch: [], enteredApproval: null, gateBlocked: next.gate_blocked };
}

function selectPoolBoundedDispatches(stageDef, next) {
  const activeByPool = {};
  for (const taskDef of stageDef.tasks) {
    const st = next.tasks[taskSlotKey(stageDef.key, taskDef.key)];
    if (st && (st.phase === 'claimed' || st.phase === 'running')) {
      activeByPool[taskDef.pool] = (activeByPool[taskDef.pool] || 0) + 1;
    }
  }
  const toDispatch = [];
  for (const taskDef of stageDef.tasks) {
    const slot = taskSlotKey(stageDef.key, taskDef.key);
    const st = next.tasks[slot];
    if (!st || st.phase !== 'pending') continue;
    const cap = next.pools?.[taskDef.pool];
    const used = activeByPool[taskDef.pool] || 0;
    if (Number.isInteger(cap) && used >= cap) continue;
    activeByPool[taskDef.pool] = used + 1;
    toDispatch.push({ stageKey: stageDef.key, task: taskDef, slot });
  }
  return toDispatch;
}

function markStageSkipped(stageDef, sState, next, reason) {
  sState.phase = 'skipped';
  sState.skipped_reason = reason;
  sState.error = null;
  for (const taskDef of stageDef.tasks) {
    const tState = next.tasks[taskSlotKey(stageDef.key, taskDef.key)];
    if (!tState) continue;
    tState.phase = 'skipped';
    tState.error = null;
  }
}

function evaluateStageWhen(when, wf, stageOutputs) {
  const refPhase = when.task
    ? wf.tasks?.[taskSlotKey(when.stage, when.task)]?.phase
    : wf.stages.find((s) => s.key === when.stage)?.phase;
  if (refPhase !== when.status) return false;
  if (when.match === undefined || when.match === null) return true;
  const value = when.task ? stageOutputs?.[when.stage]?.[when.task] : stageOutputs?.[when.stage];
  const text = typeof value === 'string' ? value : JSON.stringify(value ?? '');
  return text.includes(when.match);
}

/**
 * Pure reducer advancing a staged workflow snapshot against child task observations.
 * Stages execute strictly sequentially; tasks within a stage run concurrently up to pool limits.
 */
export function reduceStagedWorkflow(def, snapshot, observations = {}, options = {}) {
  const next = JSON.parse(JSON.stringify(snapshot));
  applyTaskObservations(def, next, observations);
  const stageOutputs = options.stageOutputs || {};

  for (let i = 0; i < def.stages.length; i += 1) {
    const stageDef = def.stages[i];
    const sState = next.stages.find((s) => s.key === stageDef.key);
    if (!sState) continue;
    if (sState.phase === 'done' || sState.phase === 'skipped') continue;

    if (sState.phase === 'failed') {
      // A fallback-routed failure was already recovered; keep it failed and move past it.
      if (stageDef.onFail?.goto && sState.fallback_routed === true) continue;
      next.phase = 'failed';
      next.waiting_stage = null;
      next.error = sState.error || next.error || null;
      return { next, toDispatch: [], enteredApproval: null };
    }

    let upstreamBlocked = false;
    for (const depKey of effectiveStageDependencies(def, i)) {
      const depStage = next.stages.find((s) => s.key === depKey);
      if (depStage?.phase !== 'failed') continue;
      const depDef = def.stages.find((s) => s.key === depKey);
      const handled =
        stageDef.key === depDef?.onFail?.goto ||
        (stageDef.when?.stage === depKey && stageDef.when.status === 'failed');
      if (!handled) {
        markStageSkipped(stageDef, sState, next, 'upstream_failed:' + depKey);
        upstreamBlocked = true;
        break;
      }
    }
    if (upstreamBlocked) continue;

    if (stageDef.when && !evaluateStageWhen(stageDef.when, next, stageOutputs)) {
      markStageSkipped(stageDef, sState, next, 'when_unmet');
      continue;
    }

    if (stageDef.verifyGate === 'required') {
      const gate = checkVerificationGate(def, next, sState, options.verificationExpired);
      if (gate) return gate;
    }

    if (stageDef.requiresApproval && !sState.approved_at) {
      sState.phase = 'waiting_approval';
      next.phase = 'waiting_approval';
      next.waiting_stage = stageDef.key;
      return { next, toDispatch: [], enteredApproval: stageDef.key };
    }

    const taskStates = stageDef.tasks.map((t) => next.tasks[taskSlotKey(stageDef.key, t.key)]);
    const failedTask = taskStates.find((t) => t.phase === 'failed' || t.phase === 'attention');
    if (failedTask) {
      if (failedTask.phase === 'failed' && stageDef.onFail?.goto) {
        sState.phase = 'failed';
        sState.error = failedTask.error || 'stage task failed';
        sState.fallback_target = stageDef.onFail.goto;
        sState.fallback_routed = true;
        if (!Array.isArray(next.recovered_via_fallback)) next.recovered_via_fallback = [];
        if (!next.recovered_via_fallback.some((r) => r.from === stageDef.key)) {
          next.recovered_via_fallback.push({
            from: stageDef.key,
            to: stageDef.onFail.goto,
            error: sState.error,
          });
        }
        const gotoIdx = def.stages.findIndex((s) => s.key === stageDef.onFail.goto);
        for (let j = i + 1; j < gotoIdx; j += 1) {
          const intermediate = next.stages.find((s) => s.key === def.stages[j].key);
          if (intermediate?.phase === 'pending') {
            markStageSkipped(
              def.stages[j],
              intermediate,
              next,
              'on_fail_goto:' + stageDef.onFail.goto
            );
          }
        }
        continue;
      }
      sState.phase = failedTask.phase === 'attention' ? 'attention' : 'failed';
      sState.error = failedTask.error || 'stage task failed';
      next.phase = sState.phase;
      next.waiting_stage = null;
      next.error = sState.error;
      return { next, toDispatch: [], enteredApproval: null };
    }

    if (taskStates.every((t) => t.phase === 'done')) {
      sState.phase = 'done';
      sState.error = null;
      continue;
    }

    sState.phase = 'running';
    next.phase = 'running';
    next.waiting_stage = null;
    const toDispatch = selectPoolBoundedDispatches(stageDef, next);
    return { next, toDispatch, enteredApproval: null };
  }

  next.phase = 'done';
  next.waiting_stage = null;
  next.error = null;
  return { next, toDispatch: [], enteredApproval: null };
}

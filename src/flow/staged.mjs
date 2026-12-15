import { createHash } from 'node:crypto';
import { getDriver } from '../drivers/index.mjs';
import { FlowError } from './errors.mjs';
import { validateSchemaDefinition } from './schema.mjs';

const KEY_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/u;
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
  return {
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
    priorStageTasks.set(key, taskKeys);
    const stage = {
      key,
      title: typeof rs.title === 'string' && rs.title.trim() ? rs.title.trim() : key,
      requiresApproval: Boolean(rs.requiresApproval),
      tasks,
    };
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
    stages.push(stage);
  }
  const canonical = JSON.stringify({ stages, pools });
  const definitionHash = createHash('sha256').update(canonical).digest('hex').slice(0, 16);
  return { stages, pools, definitionHash };
}

export function renderStageTaskPrompt(task, basePrompt, stageOutputs, prevStageKey = null) {
  let out = String(task.prompt || '');
  out = out.replaceAll('{{prompt}}', String(basePrompt || ''));
  if (prevStageKey && stageOutputs[prevStageKey] !== undefined) {
    out = out.replaceAll('{{prev}}', JSON.stringify(stageOutputs[prevStageKey], null, 2));
  }
  out = out.replace(
    /\{\{stages\.([a-zA-Z0-9_-]+)(?:\.([a-zA-Z0-9_-]+))?\}\}/gu,
    (full, sKey, tKey) => {
      const stageVal = stageOutputs[sKey];
      if (stageVal === undefined) return full;
      if (!tKey) return JSON.stringify(stageVal, null, 2);
      if (stageVal[tKey] === undefined) return full;
      const v = stageVal[tKey];
      return typeof v === 'string' ? v : JSON.stringify(v, null, 2);
    }
  );
  for (const inp of task.inputs || []) {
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

function findUnmetVerification(def, wf, gateStageKey) {
  let missing = null;
  for (const stage of def.stages) {
    if (stage.key === gateStageKey) break;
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

/**
 * Pure reducer advancing a staged workflow snapshot against child task observations.
 * Stages execute strictly sequentially; tasks within a stage run concurrently up to pool limits.
 */
export function reduceStagedWorkflow(def, snapshot, observations = {}, options = {}) {
  const next = JSON.parse(JSON.stringify(snapshot));
  applyTaskObservations(def, next, observations);

  for (const stageDef of def.stages) {
    const sState = next.stages.find((s) => s.key === stageDef.key);
    if (!sState || sState.phase === 'done') continue;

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

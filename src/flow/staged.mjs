import { createHash } from 'node:crypto';
import { getDriver } from '../drivers/index.mjs';
import { validateSchemaDefinition } from './schema.mjs';

const KEY_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/u;
const TERMINAL_BAD = new Set(['failed', 'error', 'crashed', 'canceled', 'attention']);

function assertKey(val, label) {
  if (typeof val !== 'string' || !KEY_RE.test(val.trim())) {
    throw new Error(`Invalid ${label} "${val}": use 1-48 alphanumeric, _ or - characters.`);
  }
  return val.trim();
}

function normalizeTaskInputs(rawInputs, key, priorStageTasks) {
  const inputs = [];
  for (const inp of Array.isArray(rawInputs) ? rawInputs : []) {
    const sKey = assertKey(inp?.stageKey, `input.stageKey in task "${key}"`);
    const tKey = inp?.taskKey ? assertKey(inp.taskKey, `input.taskKey in task "${key}"`) : null;
    if (!priorStageTasks.has(sKey)) {
      throw new Error(`Task "${key}" references unknown or forward stage "${sKey}".`);
    }
    if (tKey && !priorStageTasks.get(sKey).has(tKey)) {
      throw new Error(`Task "${key}" references unknown task "${sKey}/${tKey}".`);
    }
    inputs.push({ stageKey: sKey, taskKey: tKey });
  }
  return inputs;
}

function normalizeTask(rawTask, stageIdx, priorStageTasks) {
  if (!rawTask || typeof rawTask !== 'object' || Array.isArray(rawTask)) {
    throw new Error(`Stage #${stageIdx} task must be an object.`);
  }
  const key = assertKey(rawTask.key, `stage #${stageIdx} task key`);
  const driver = getDriver(String(rawTask.target || '').trim());
  const prompt = typeof rawTask.prompt === 'string' ? rawTask.prompt.trim() : '';
  if (!prompt) throw new Error(`Task "${key}" requires a non-empty prompt.`);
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
      throw new Error(`Pool "${key}" concurrency limit must be a positive integer.`);
    }
    pools[key] = n;
  }
  return pools;
}

export function validateStagedWorkflowDefinition(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Staged workflow export must be an object with `stages`.');
  }
  if (!Array.isArray(raw.stages) || raw.stages.length === 0) {
    throw new Error('Staged workflow requires a non-empty `stages` array.');
  }
  const pools = normalizePools(raw.pools);
  const priorStageTasks = new Map();
  const stages = [];
  for (let i = 0; i < raw.stages.length; i += 1) {
    const rs = raw.stages[i];
    if (!rs || typeof rs !== 'object' || Array.isArray(rs)) {
      throw new Error(`Stage #${i} must be an object.`);
    }
    const key = assertKey(rs.key, `stage #${i} key`);
    if (priorStageTasks.has(key)) throw new Error(`Duplicate stage key "${key}".`);
    if (!Array.isArray(rs.tasks) || rs.tasks.length === 0) {
      throw new Error(`Stage "${key}" requires a non-empty \`tasks\` array.`);
    }
    const taskKeys = new Set();
    const tasks = [];
    for (const rt of rs.tasks) {
      const task = normalizeTask(rt, i, priorStageTasks);
      if (taskKeys.has(task.key)) {
        throw new Error(`Duplicate task key "${task.key}" in stage "${key}".`);
      }
      taskKeys.add(task.key);
      tasks.push(task);
    }
    priorStageTasks.set(key, taskKeys);
    stages.push({
      key,
      title: typeof rs.title === 'string' && rs.title.trim() ? rs.title.trim() : key,
      requiresApproval: Boolean(rs.requiresApproval),
      tasks,
    });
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
      throw new Error(`Missing required output for stage "${inp.stageKey}".`);
    }
    if (inp.taskKey && stageVal[inp.taskKey] === undefined) {
      throw new Error(`Missing required output for task "${inp.stageKey}/${inp.taskKey}".`);
    }
  }
  return out;
}

export function taskSlotKey(stageKey, taskKey) {
  return `${stageKey}/${taskKey}`;
}

function applySingleTaskObservation(taskDef, tState, obs) {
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
      if (tState.phase === 'done' || tState.phase === 'failed') continue;
      applySingleTaskObservation(taskDef, tState, obs);
    }
  }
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
export function reduceStagedWorkflow(def, snapshot, observations = {}) {
  const next = JSON.parse(JSON.stringify(snapshot));
  applyTaskObservations(def, next, observations);

  for (const stageDef of def.stages) {
    const sState = next.stages.find((s) => s.key === stageDef.key);
    if (!sState || sState.phase === 'done') continue;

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

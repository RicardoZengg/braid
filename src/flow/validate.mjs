/* Zero-token `braid flow validate`: import and statically inspect a flow without dispatching a
   single agent or touching `state.json`. */
import { parseValidSendTimeout } from '../cli-args.mjs';
import { loadEffectiveConfig } from '../config.mjs';
import { resolveTargetBinary } from '../targets.mjs';
import { loadFlowModule, resolveFlowFile } from './loader.mjs';
import { nativeFlow } from './native.mjs';
import { validateStagedWorkflowDefinition } from './staged.mjs';
import { buildStagedGraphSnapshot, renderDagMermaid } from './trace-render.mjs';

const FUNCTIONAL_NOTE =
  'Functional flow validated via local ESM import (top-level statements execute locally; ' +
  'runner body was not invoked and zero agents were dispatched).';

function validateStagedTimeouts(def, errors) {
  for (const stage of def.stages) {
    for (const task of stage.tasks) {
      if (task.timeout === undefined || task.timeout === null) continue;
      try {
        parseValidSendTimeout(task.timeout);
      } catch (err) {
        errors.push({
          code: 'invalid_timeout',
          message: `Task "${stage.key}/${task.key}" timeout is invalid: ${err.message}`,
          expected: 'a finite duration such as "2m"',
          next_steps: [],
        });
      }
    }
  }
}

function targetFacts(def, config) {
  const facts = {};
  const inspect = (target) => {
    if (!target || Object.hasOwn(facts, target)) return;
    facts[target] = {
      enabled: config.agents?.[target]?.enabled !== false,
      binary_found: Boolean(resolveTargetBinary(target)),
    };
  };
  for (const stage of def.stages) {
    for (const task of stage.tasks) {
      inspect(task.target);
      if (task.retry?.handoffTo) inspect(task.retry.handoffTo);
    }
  }
  return facts;
}

function checkTargets(def, facts) {
  const result = nativeFlow('validate_flow', () => ({
    kind: 'staged',
    source: JSON.stringify(def),
    facts,
  }));
  if (result?.definition_hash === def.definitionHash) return result;

  const targets = Object.entries(facts).map(([id, info]) => ({ id, ...info }));
  return {
    targets,
    errors: targets
      .filter((t) => !t.enabled)
      .map(({ id }) => ({ code: 'target_disabled', target: id })),
    warnings: targets
      .filter((t) => !t.binary_found)
      .map(({ id }) => ({ code: 'target_binary_missing', target: id })),
    stages: buildStagedGraphSnapshot(def, null).stages,
    stage_count: def.stages.length,
    task_count: def.stages.reduce((sum, stage) => sum + stage.tasks.length, 0),
  };
}

/**
 * Validate a flow file in-process. Returns a structured result; never spawns a worker, never
 * runs an agent CLI, and never writes `state.json`.
 */
export async function validateFlowFile(specifier, { workspaceRoot, explicitConfigPath } = {}) {
  let resolved;
  try {
    resolved = resolveFlowFile(specifier, workspaceRoot || process.cwd());
  } catch (err) {
    return {
      ok: false,
      specifier,
      errors: [{ code: 'flow_not_found', message: err.message }],
      warnings: [],
    };
  }

  let loaded;
  try {
    loaded = await loadFlowModule(resolved.filePath);
  } catch (err) {
    return {
      ok: false,
      name: resolved.name,
      path: resolved.filePath,
      scope: resolved.scope,
      errors: [{ code: 'flow_load_error', message: err.message }],
      warnings: [],
    };
  }

  if (loaded.kind === 'functional') {
    const result = nativeFlow('validate_flow', { kind: 'functional', source: '{}', facts: {} });
    return {
      ok: result?.ok ?? true,
      kind: 'functional',
      name: resolved.name,
      path: resolved.filePath,
      scope: resolved.scope,
      note: FUNCTIONAL_NOTE,
      warnings: result?.warnings ?? [],
      errors: result?.errors ?? [],
    };
  }

  const errors = [];
  const warnings = [];
  let def = null;
  try {
    def = validateStagedWorkflowDefinition(loaded.workflow);
  } catch (err) {
    errors.push({
      code: err.code || 'flow_validation_error',
      message: err.why || err.message,
      expected: err.expected || null,
      next_steps: err.nextSteps || [],
    });
  }

  const base = {
    kind: 'staged',
    name: resolved.name,
    path: resolved.filePath,
    scope: resolved.scope,
  };
  if (!def) return { ok: false, ...base, errors, warnings };

  validateStagedTimeouts(def, errors);

  let config = {};
  try {
    config = loadEffectiveConfig({ workspaceRoot, explicitConfigPath }).config;
  } catch (err) {
    errors.push({
      code: 'config_load_error',
      message: err.message,
      expected: null,
      next_steps: [],
    });
  }
  const result = checkTargets(def, targetFacts(def, config));
  for (const issue of result.errors) {
    errors.push({ ...issue, message: `Target "${issue.target}" is disabled in Braid config.` });
  }
  for (const issue of result.warnings) {
    warnings.push({ ...issue, message: `Target CLI "${issue.target}" not found on PATH.` });
  }
  return {
    ok: errors.length === 0,
    ...base,
    definition_hash: def.definitionHash,
    stage_count: result.stage_count,
    task_count: result.task_count,
    stages: result.stages,
    targets: result.targets,
    mermaid: renderDagMermaid({ stages: result.stages, parallelStages: def.parallelStages }),
    warnings,
    errors,
  };
}

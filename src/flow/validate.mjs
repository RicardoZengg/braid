/* Zero-token `braid flow validate`: import and statically inspect a flow without dispatching a
   single agent or touching `state.json`. */
import { parseValidSendTimeout } from '../cli-args.mjs';
import { loadEffectiveConfig } from '../config.mjs';
import { resolveTargetBinary } from '../targets.mjs';
import { loadFlowModule, resolveFlowFile } from './loader.mjs';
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

function checkTargets(def, { config, errors, warnings }) {
  const targets = [];
  const seen = new Set();
  const inspect = (target) => {
    if (!target || seen.has(target)) return;
    seen.add(target);
    const enabled = config.agents?.[target]?.enabled !== false;
    const binary = resolveTargetBinary(target);
    if (!enabled) {
      errors.push({
        code: 'target_disabled',
        target,
        message: `Target "${target}" is disabled in Braid config.`,
      });
    }
    if (!binary) {
      warnings.push({
        code: 'target_binary_missing',
        target,
        message: `Target CLI "${target}" not found on PATH.`,
      });
    }
    targets.push({ id: target, enabled, binary_found: Boolean(binary) });
  };
  for (const stage of def.stages) {
    for (const task of stage.tasks) {
      inspect(task.target);
      if (task.retry?.handoffTo) inspect(task.retry.handoffTo);
    }
  }
  return targets;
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
    return {
      ok: true,
      kind: 'functional',
      name: resolved.name,
      path: resolved.filePath,
      scope: resolved.scope,
      note: FUNCTIONAL_NOTE,
      warnings: [],
      errors: [],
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
  const targets = checkTargets(def, { config, errors, warnings });

  const graph = buildStagedGraphSnapshot(def, null);
  const taskCount = def.stages.reduce((sum, stage) => sum + stage.tasks.length, 0);
  return {
    ok: errors.length === 0,
    ...base,
    definition_hash: def.definitionHash,
    stage_count: def.stages.length,
    task_count: taskCount,
    stages: graph.stages,
    targets,
    mermaid: renderDagMermaid(graph),
    warnings,
    errors,
  };
}

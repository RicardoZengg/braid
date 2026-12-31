import fs from 'node:fs';
import { invokeNativeFlowOp, resolveCoreBackend } from '../native-core.mjs';

// Host objects can contain optional undefined fields. Keep the wire JSON-only,
// and let legacy validators supply the public FlowError and its exact diagnostics.
export function nativeFlow(operation, payload, { strict = false } = {}) {
  if (resolveCoreBackend() === 'js') return null;
  const input = typeof payload === 'function' ? payload() : payload;
  if (!input) return null;
  try {
    return invokeNativeFlowOp(operation, JSON.parse(JSON.stringify(input)));
  } catch (err) {
    if (
      !strict &&
      err.effect === 'not_applied' &&
      ['invalid_input', 'not_found'].includes(err.category)
    )
      return null;
    throw err;
  }
}

export function frozenFlowSource(job) {
  if (resolveCoreBackend() === 'js' || !job?.spec_file) return null;
  try {
    const def = JSON.parse(fs.readFileSync(job.spec_file, 'utf8')).workflow_definition;
    if (
      !def ||
      (def.definitionHash &&
        job.workflow?.definition_hash &&
        def.definitionHash !== job.workflow.definition_hash)
    )
      return null;
    return JSON.stringify(def);
  } catch {
    return null;
  }
}

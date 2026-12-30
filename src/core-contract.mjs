// Internal wire contract, not a backend. No host state, I/O or implicit clock reads.
/**
 * Persisted names follow JS, including UTC strings (not epoch numbers). Unknown fields survive
 * reads. Optional evidence is not authority to perform the corresponding action.
 * @typedef {Record<string, unknown>} Fields
 * @typedef {'queued'|'running'|'done'|'error'|'crashed'|'canceled'|'attention'} JobStatus
 * @typedef {{pid: number, parent?: number, born?: string, linux_start?: string}} ProcessIdentity
 * @typedef {{host: string|null, session_id: string|null, title_snapshot?: string}} RootCaller
 * @typedef {{
 *   kind: 'command'|'webhook', status: 'pending'|'delivered'|'failed'|'unknown',
 *   job_id?: string|null, execution_seq?: number, event?: string, at?: string,
 *   parent_job_id?: string|null, flow_id?: string|null, flow_stage?: string|null,
 *   waiting_stage?: string|null, attempts?: number, attempt_id?: string,
 *   target_fingerprint?: string|null, outcome_unknown?: boolean, error?: string,
 *   status_code?: number|null, exit_code?: number|null
 * }} CallbackReceipt
 * @typedef {{
 *   key: string, phase: string, title?: string, requires_approval?: boolean,
 *   depends_on?: string[], verify_gate?: string|null, approved_at?: string|null,
 *   approved_via?: string|null, started_at?: string|null, finished_at?: string|null,
 *   error?: string|null, readonly?: boolean, worktrees?: string[], max_retries?: number
 * }} StageCheckpoint
 * @typedef {{
 *   stage_key?: string, task_key?: string, target?: string, phase: string, pool?: string|null,
 *   verify?: string, job_id?: string|null, result_ref?: string|null, error?: string|null,
 *   execution_seq?: number, claimed_at?: string, attempts?: Fields[]
 * }} TaskCheckpoint
 * @typedef {{
 *   phase: string, version?: number, definition_hash?: string, execution_seq?: number,
 *   waiting_stage?: string|null, waiting_stages?: string[], pools?: Record<string, number>,
 *   stages?: StageCheckpoint[], tasks?: Record<string, TaskCheckpoint>, error?: string|null,
 *   resume_claim_token?: string, resume_claimed_at?: string, gate_blocked?: Fields,
 *   recovered_via_fallback?: Fields[]
 * }} WorkflowCheckpoint
 * @typedef {{
 *   id: string, target: string, status: JobStatus, cwd?: string, reason?: string|null,
 *   readonly?: boolean, raw?: boolean, permissions?: string|null, routing_depth?: number,
 *   model?: string|null, effort?: string|null, model_inherit?: boolean, effort_inherit?: boolean,
 *   timeout?: string, stall_timeout?: string|null, dsh_session_isolated?: boolean,
 *   started_at?: string, finished_at?: string|null, archived_at?: string|null,
 *   worker_started_at?: string|null, execution_started_at?: string|null,
 *   hard_deadline_at?: string|null, cancel_requested_at?: string|null,
 *   owner_pid?: number, pid?: number|null, target_pid?: number|null,
 *   worker_identity?: ProcessIdentity|null, target_identity?: ProcessIdentity|null,
 *   owner_identity?: ProcessIdentity|null, worker_check?: Fields,
 *   tree_cleanup?: {confirmed: boolean, reason?: string, descendants?: ProcessIdentity[]},
 *   spec_file?: string, log_file?: string, events_file?: string, progress_file?: string,
 *   result_file?: string, conversation_id?: string|null, thread_id?: string,
 *   root_caller?: RootCaller, continued_from?: string, restarted_from?: string,
 *   caller_host?: string|null, caller_session_id?: string|null, caller_session_title?: string,
 *   handed_off_from?: string, forked_from?: string,
 *   parent_job_id?: string, flow_id?: string, flow_stage?: string, flow_role?: string,
 *   flow_specifier?: string, steer_operation_id?: string, steer_execution_id?: string,
 *   workflow_task?: Fields, workflow?: WorkflowCheckpoint, callback_receipts?: CallbackReceipt[],
 *   callback_summary?: string, report_reinject?: Fields, native?: Fields, usage?: Fields,
 *   worktree_path?: string, worktree_branch?: string, worktree_name?: string,
 *   worktree_base_commit?: string, worktree_status?: string, needs_cleanup?: boolean,
 *   worktree_dirty?: boolean, workspace_delta?: string[], branch?: string, end_head?: string,
 *   verify_cmd?: string, verification?: Fields, verification_freshness?: string,
 *   failure_certainty?: 'definite'|'unknown', routing_failure?: boolean
 * }} JobRecord
 */

/**
 * @typedef {{
 *   execution_seq?: number, worker_started_at?: string|null, worker_check?: Fields,
 *   cancel_requested_at?: string, next_step?: string, delivery?: Fields
 * }} Monitor
 * @typedef {{key: string, step_index?: number, text: string, truncated: boolean,
 *   updated_at: string, incomplete: boolean, status: string}} LatestText
 * @typedef {Monitor & {
 *   job_id: string, target: string, status: JobStatus, readonly?: boolean,
 *   started_at?: string, finished_at?: string|null, observed_at?: string, elapsed_seconds?: number,
 *   phase?: string, live_state?: string, turn_seq?: number, active_tool?: Fields|null,
 *   reconnect_attempt?: number, total_tool_calls?: number, usage?: Fields|null,
 *   last_event_at?: string|null, last_progress_at?: string|null,
 *   heartbeat_age_seconds?: number|null,
 *   progress_age_seconds?: number|null, stale_busy?: boolean, stale_silence_ms?: number,
 *   stuck_notice?: Fields|null, pending_decision?: Fields|null, recent_activities?: Fields[],
 *   touched_files?: string[], touched_files_count?: number, latest_text?: LatestText|string|null,
 *   warnings?: string[], context_window?: Fields|null, details?: Fields, summary?: string,
 *   reason?: string, failure_certainty?: 'definite'|'unknown', recovery?: Fields,
 *   conversation_id?: string|null, model?: string|null, effort?: string|null, native?: Fields,
 *   log_state?: string, log_bytes?: number|null, result_file?: string, result_available?: boolean,
 *   collection?: {command: string, instruction: string}, liveness_note?: string,
 *   stall_signal?: Fields|null, step_intervals_ms?: number[], decision_truncated?: boolean,
 *   truncated?: boolean, details_truncated?: boolean
 * }} TaskObservation
 * @typedef {{
 *   target: string, model: string|null, effort: string|null, isolation_options: string[],
 *   reasons: string[]
 * }} RouteCandidate
 * @typedef {{target: string, reasons: string[], cooled_until?: number}} Exclusion
 * @typedef {{
 *   decision: 'keep_local'|'suggest'|'auto_safe', mode: 'off'|'suggest'|'auto_safe',
 *   scenario: string, caller_host: string|null, required_isolation: string, routing_depth: number,
 *   session_scope: 'explicit'|'host'|'host_workspace',
 *   session_budget: {used: number, limit: number, remaining: number}|null,
 *   auto_safe_isolation?: string, recommended: RouteCandidate|null, candidates: RouteCandidate[],
 *   excluded: Exclusion[], fallback?: {skipped: Exclusion[], selected: string},
 *   matched_rules: string[],
 *   redaction: {detected_count: number, types: string[], has_secrets: boolean},
 *   summary: string
 * }} RoutingDecision
 * @typedef {Monitor & {
 *   id: string, trajectory_id: string|null, execution_id: string,
 *   target: string, status: JobStatus,
 *   workspace_root: string|null, worker_state?: string, worker_reason?: string,
 *   execution_started_at?: string, started_at: string|null, finished_at: string|null,
 *   elapsed_ms: number|null, readonly: boolean, permissions: string, branch: string|null,
 *   model: string|null, effort: string|null, total_cost_usd: number|null, usage?: Fields|null,
 *   worktree_path: string|null, worktree_name: string|null, worktree_branch: string|null,
 *   worktree_base_commit: string|null, worktree_status: string|null, needs_cleanup: boolean|null,
 *   workspace_delta_count: number, caller_host: string|null, caller_session_id: string|null,
 *   caller_session_title: string|null, root_caller?: RootCaller, caller_match: boolean,
 *   conversation_id: string|null, thread_id: string|null, thread_size?: number,
 *   continued_from: string|null, restarted_from: string|null, handed_off_from: string|null,
 *   forked_from: string|null, archived_at: string|null, workflow?: WorkflowCheckpoint,
 *   workflow_phase: string|null, flow_id?: string, flow_stage?: string, flow_role?: string,
 *   parent_job_id?: string, flow_child_count?: number, waiting_approval_count?: number,
 *   prompt_preview: string, latest_text: string|null, live_state: string, reason: string|null,
 *   phase: string|null, active_tool: Fields|null, turn_seq: number, reconnect_attempt: number,
 *   touched_files: string[], recent_activities: Fields[], total_tool_calls: number,
 *   usage_stats?: Fields|null, context_window?: Fields|null, heartbeat_age_seconds: number|null,
 *   stuck_notice: Fields|null, stall_signal: Fields|null, stale_busy?: boolean,
 *   last_event_at?: string|null, last_progress_at?: string|null, steer_capability?: string,
 *   has_result: boolean, verification?: Fields, failure_certainty: 'definite'|'unknown'|null,
 *   report_reinject: Fields|null, callback_receipts: null|{count: number, delivered: number,
 *     failed: number, status: string, revision: string},
 *   recovery: {revision: string, reasons: string[], blocked: string|null, verification: string,
 *     delivery: string, latest_at: string|null}
 * }} BoardJob
 */

export const CORE_CONTRACT_VERSION = 1;
export const CORE_ERROR_CATEGORIES = Object.freeze([
  'invalid_input',
  'unauthorized',
  'not_found',
  'corrupt_state',
  'stale_evidence',
  'capability_unavailable',
  'execution_failed',
]);
export const CORE_EFFECT_STATES = Object.freeze(['not_applied', 'applied', 'unknown']);

/**
 * @typedef {'invalid_input'|'unauthorized'|'not_found'|'corrupt_state'|'stale_evidence'|
 *   'capability_unavailable'|'execution_failed'} ErrorCategory
 * @typedef {'not_applied'|'applied'|'unknown'} EffectState
 * @typedef {{category: ErrorCategory, effect: EffectState}} CoreError
 * @typedef {{kind: 'ms', ms: number}|{kind: 'infinite'}} Duration
 * @typedef {{kind: 'absent'}|{kind: 'null'}|{kind: 'value', value: string|boolean|number}} Value
 * @typedef {{version: number, operations: readonly string[]}} Capabilities
 * @typedef {{
 *   entry: 'cli'|'control'|'host', host: string, sessionId: string|null, workspace: string|null
 * }} TrustedHostScope
 * @typedef {{version: number, operation: string, scope: TrustedHostScope}} RequestHeader
 * @typedef {RequestHeader & {kind: 'query', payload: Fields, fixedFacts?: Fields}} QueryRequest
 * @typedef {RequestHeader & {kind: 'action', payload: Fields & {
 *   id?: string, trajectoryId?: string, executionId?: string, recoveryRevision?: string,
 *   routing_revision?: string, approvalRevision?: string, operationId?: string
 * }}} ActionRequest
 * @typedef {{kind: 'exit', code: number|null, signal: string|null}|
 *   {kind: 'event', sequence: number, event: Fields}|
 *   {kind: 'delivery', ack: boolean|null}} HostFact
 * @typedef {RequestHeader & {kind: 'hostFact', payload: {
 *   requestId: string, executionId: string, attemptId: string, fact: HostFact
 * }}} HostFactRequest
 * @typedef {{version: number, ok: false, error: CoreError}} CoreFailure
 * @typedef {CoreFailure|{version: number, ok: true, result: Fields, reasons: string[],
 *   evidenceVersion: string|null}} QueryResponse
 * @typedef {CoreFailure|{version: number, ok: true, effect: 'applied', result: Fields,
 *   operationId?: string}} ActionResponse
 * @typedef {CoreFailure|{version: number, ok: true, requestId: string,
 *   disposition: 'accepted'|'duplicate'|'stale'}} HostFactResponse
 */

/**
 * @param {ErrorCategory} category
 * @param {EffectState} effect
 * @returns {CoreError}
 */
export function coreError(category, effect) {
  if (!CORE_ERROR_CATEGORIES.includes(category) || !CORE_EFFECT_STATES.includes(effect)) {
    throw new TypeError('Invalid core error');
  }
  return { category, effect };
}

/** @param {ErrorCategory} [category] @returns {never} */
function reject(category = 'invalid_input') {
  throw Object.assign(new Error(category), coreError(category, 'not_applied'));
}

function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function exact(value, keys) {
  return (
    object(value) &&
    Object.keys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key))
  );
}

function unsigned(value, minimum = 0) {
  if (!Number.isSafeInteger(value) || value < minimum) reject();
  return value;
}

function jsonNumber(value) {
  return Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value));
}

// Reject values JSON would silently drop, round or replace with null, even in nested arrays.
export function encodeCoreJson(value) {
  try {
    return JSON.stringify(value, (_key, item) => {
      if (item === null || ['string', 'boolean'].includes(typeof item)) return item;
      if (jsonNumber(item) || Array.isArray(item)) return item;
      if (object(item) && [Object.prototype, null].includes(Object.getPrototypeOf(item))) {
        return item;
      }
      reject();
    });
  } catch {
    reject();
  }
}

/** @param {string|boolean|number|null|undefined} value @returns {Value} */
export function encodeValue(value) {
  if (value === undefined) return { kind: 'absent' };
  if (value === null) return { kind: 'null' };
  if (!['string', 'boolean'].includes(typeof value) && !jsonNumber(value)) reject();
  return { kind: 'value', value };
}

/** @param {Value} value @returns {string|boolean|number|null|undefined} */
export function decodeValue(value) {
  if (exact(value, ['kind'])) {
    if (value.kind === 'absent') return undefined;
    if (value.kind === 'null') return null;
  }
  if (exact(value, ['kind', 'value']) && value.kind === 'value') {
    if (encodeValue(value.value).kind === 'value') return value.value;
  }
  reject();
}

/** @param {number} ms @returns {Duration} */
export function encodeDuration(ms) {
  return ms === Infinity ? { kind: 'infinite' } : { kind: 'ms', ms: unsigned(ms) };
}

/** @param {Duration} value @returns {number} */
export function decodeDuration(value) {
  if (exact(value, ['kind']) && value.kind === 'infinite') return Infinity;
  if (exact(value, ['kind', 'ms']) && value.kind === 'ms') return unsigned(value.ms);
  reject();
}

/** @param {number} ms Epoch milliseconds, not a date string or a platform birth stamp. */
export const validateTimestamp = (ms) => unsigned(ms);
/** @param {number} offset */
export const validateByteOffset = (offset) => unsigned(offset);
/** @param {number} pid */
export const validatePid = (pid) => unsigned(pid, 1);

function parseJson(text) {
  if (typeof text !== 'string') reject();
  try {
    return JSON.parse(text, (_key, item) => {
      if (typeof item === 'number' && !jsonNumber(item)) reject();
      return item;
    });
  } catch {
    reject();
  }
}

function nonempty(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function checkDate(value) {
  if (value == null) return;
  if (typeof value !== 'string') reject();
  const ms = validateTimestamp(Date.parse(value));
  if (new Date(ms).toISOString() !== value.replace(/(\d\d:\d\d:\d\d)Z$/u, '$1.000Z')) reject();
}

function normalizeWorkflow(workflow) {
  if (!object(workflow) || !nonempty(workflow.phase)) reject();
  const { phase, stages = [], waiting_stage: single, waiting_stages: multiple = [] } = workflow;
  if (!Array.isArray(stages) || !Array.isArray(multiple)) reject();
  checkDate(workflow.resume_claimed_at);
  for (const stage of stages) {
    if (!nonempty(stage?.key) || !nonempty(stage.phase)) reject();
    checkDate(stage.started_at);
    checkDate(stage.finished_at);
    checkDate(stage.approved_at);
  }
  if (!object(workflow.tasks ?? {})) reject();
  for (const task of Object.values(workflow.tasks ?? {})) {
    if (!nonempty(task?.phase)) reject();
    checkDate(task.claimed_at);
    if (task.execution_seq != null) unsigned(task.execution_seq, 1);
  }
  const pending = stages.filter((s) => s.phase === 'waiting_approval' && !s.approved_at);
  const keys = pending.length ? pending.map((s) => s.key) : multiple.length ? multiple : [single];
  const waiting = ['done', 'canceled', 'failed'].includes(phase)
    ? []
    : [...new Set(keys.filter(nonempty))];
  return {
    ...workflow,
    execution_seq: unsigned(workflow.execution_seq ?? 1, 1),
    waiting_stage: waiting[0] ?? null,
    waiting_stages: waiting,
  };
}

function normalizeReceipt(receipt) {
  if (!['command', 'webhook'].includes(receipt?.kind)) reject();
  if (!['pending', 'delivered', 'failed', 'unknown'].includes(receipt.status)) reject();
  if (receipt.attempts != null) unsigned(receipt.attempts, 1);
  checkDate(receipt.at);
  return { ...receipt, execution_seq: unsigned(receipt.execution_seq ?? 1, 1) };
}

function checkIdentity(identity) {
  validatePid(identity?.pid);
  if (identity.parent != null) unsigned(identity.parent);
}

const jobStatuses = ['queued', 'running', 'done', 'error', 'crashed', 'canceled', 'attention'];

function normalizeJob(job) {
  if (!nonempty(job?.id) || !nonempty(job.target) || !jobStatuses.includes(job.status)) reject();
  for (const field of ['pid', 'target_pid', 'owner_pid']) {
    if (job[field] != null) validatePid(job[field]);
  }
  for (const identity of [job.worker_identity, job.target_identity, job.owner_identity]) {
    if (identity != null) checkIdentity(identity);
  }
  for (const descendant of job.tree_cleanup?.descendants ?? []) checkIdentity(descendant);
  for (const date of [
    job.started_at,
    job.finished_at,
    job.archived_at,
    job.worker_started_at,
    job.execution_started_at,
    job.hard_deadline_at,
    job.cancel_requested_at,
  ]) {
    checkDate(date);
  }
  const workflow = job.workflow == null ? null : normalizeWorkflow(job.workflow);
  return {
    ...job,
    ...(workflow && { workflow }),
    execution_seq: workflow?.execution_seq ?? 1,
    callback_receipts: (job.callback_receipts ?? []).map(normalizeReceipt),
  };
}

/**
 * Read projection only: never write back defaults or hash this instead of the original evidence.
 * @param {string} text
 * @returns {{jobs: (JobRecord & {execution_seq: number})[], sessions: Fields} & Fields}
 */
export function decodeState(text) {
  try {
    const state = parseJson(text);
    if (!object(state) || !object(state.sessions ?? {})) reject();
    return { ...state, sessions: state.sessions ?? {}, jobs: (state.jobs ?? []).map(normalizeJob) };
  } catch {
    reject('corrupt_state');
  }
}

const readErrors = Object.freeze(CORE_ERROR_CATEGORIES.filter((e) => e !== 'stale_evidence'));

function operation(phase, kind, cancel, kib, errors = CORE_ERROR_CATEGORIES) {
  return Object.freeze({
    phase,
    kind,
    mode: kind === 'query' ? 'sync' : 'async',
    cancel,
    maxBytes: kib * 1024,
    replayable: kind === 'query',
    errors,
  });
}

const query = (phase, kib, pinned = false) =>
  operation(phase, 'query', 'none', kib, pinned ? CORE_ERROR_CATEGORIES : readErrors);
const action = (phase, cancel, kib) => operation(phase, 'action', cancel, kib);

// KiB per result/page. These are wire budgets, not new public output limits.
export const CORE_OPERATIONS = Object.freeze({
  readJobEventTimeline: query('P2', 4096),
  'query.status': query('P3', 1024),
  'query.observe': query('P3', 8),
  'query.result': query('P3', 1024, true),
  'query.board': query('P3', 4096),
  'query.detail': query('P3', 8192, true),
  'query.context': query('P3', 64),
  'query.trajectories': query('P3', 1024),
  'query.diff': query('P3', 1024, true),
  'query.export': query('P3', 1024, true),
  'query.handoff': query('P3', 64, true),
  'query.usage': query('P3', 1024),
  'query.worktree': query('P3', 256, true),
  'query.trace': query('P3', 1024, true),
  'query.flow': query('P3', 1024, true),
  'policy.effective': query('P3', 1024),
  'policy.models': query('P3', 1024),
  'policy.route': query('P3', 256),
  'policy.status': query('P3', 256),
  'policy.cooldown': query('P3', 256),
  'workspace.plan': query('P3', 256),
  'workspace.list': query('P3', 1024),
  'workspace.preflight': query('P3', 256, true),
  'recovery.preview': query('P3', 256, true),
  'recovery.receipt': query('P3', 64, true),
  'dispatch.preflight': query('P3', 64, true),
  'admin.diagnose': query('P3', 1024),
  'store.registerJob': action('P4', 'before_commit', 64),
  'store.recordWorker': action('P4', 'before_commit', 64),
  'store.recordTarget': action('P4', 'before_commit', 64),
  'store.publishResult': action('P4', 'before_commit', 64),
  'store.claimFollowup': action('P4', 'before_commit', 64),
  'store.settleFollowup': action('P4', 'before_commit', 64),
  'store.claimSteer': action('P4', 'before_commit', 64),
  'store.settleSteer': action('P4', 'before_commit', 64),
  'store.claimDelivery': action('P4', 'before_commit', 64),
  'store.settleDelivery': action('P4', 'before_commit', 64),
  'store.checkpoint': action('P4', 'before_commit', 64),
  'store.note': action('P4', 'before_commit', 64),
  'store.archive': action('P4', 'before_commit', 256),
  'store.delete': action('P4', 'before_commit', 256),
  'store.prune': action('P4', 'before_commit', 256),
  'store.retain': action('P4', 'before_commit', 256),
  'store.reconcileSessions': action('P4', 'before_commit', 256),
  'workspace.create': action('P4', 'before_commit', 64),
  'workspace.cleanup': action('P4', 'before_commit', 256),
  'workspace.delete': action('P4', 'before_commit', 256),
  'policy.init': action('P4', 'before_commit', 64),
  'policy.patch': action('P4', 'before_commit', 256),
  'policy.cacheModels': action('P4', 'before_commit', 64),
  'policy.reserve': action('P4', 'before_commit', 64),
  'policy.release': action('P4', 'before_commit', 64),
  'policy.reset': action('P4', 'before_commit', 64),
  'policy.recordOutcome': action('P4', 'before_commit', 64),
  'admin.repair': action('P4', 'before_commit', 256),
  'runtime.ask': action('P5', 'stop_tree', 32768),
  'runtime.run': action('P5', 'stop_tree', 1024),
  'runtime.verify': action('P5', 'stop_tree', 256),
  'runtime.wait': action('P5', 'stop_wait', 1024),
  'runtime.cancel': action('P5', 'detach', 256),
  'runtime.watchDelivery': action('P5', 'stop_wait', 64),
  'runtime.recoverExit': action('P5', 'before_commit', 64),
  'dispatch.send': action('P5', 'detach', 64),
  continueJob: action('P5', 'detach', 64),
  'dispatch.restart': action('P5', 'detach', 64),
  'dispatch.handoff': action('P5', 'detach', 64),
  'dispatch.fork': action('P5', 'detach', 64),
  'dispatch.auto': action('P5', 'detach', 256),
  'recovery.steer': action('P5', 'detach', 64),
  'delivery.dispatch': action('P5', 'detach', 64),
  'delivery.enqueue': action('P5', 'before_commit', 64),
  'delivery.retry': action('P5', 'detach', 64),
  'delivery.reconcile': action('P5', 'detach', 256),
  'host.reportFact': operation('P5', 'hostFact', 'before_commit', 64),
  'flow.list': query('P6', 1024),
  'flow.validate': query('P6', 256),
  'flow.init': action('P6', 'before_commit', 64),
  'flow.start': action('P6', 'detach', 64),
  'flow.run': action('P6', 'stop_tree', 1024),
  'flow.spawn': action('P6', 'detach', 64),
  'flow.turn': action('P6', 'stop_tree', 1024),
  'flow.synthesize': action('P6', 'stop_tree', 1024),
  'flow.orchestrate': action('P6', 'stop_tree', 1024),
  'flow.refine': action('P6', 'stop_tree', 1024),
  'flow.repair': action('P6', 'before_commit', 256),
  'flow.approve': action('P6', 'detach', 64),
  'flow.resume': action('P6', 'detach', 64),
  'flow.rerun': action('P6', 'detach', 64),
  'flow.cancel': action('P6', 'detach', 256),
  'admin.install': action('P6', 'detach', 256),
  'admin.uninstall': action('P6', 'detach', 256),
  'admin.check': action('P6', 'before_commit', 64),
  'admin.update': action('P6', 'detach', 256),
  'admin.openConfig': action('P6', 'detach', 64),
});

/** Schema inventory, not an assertion that a native backend has been loaded. */
export const CORE_CAPABILITIES = Object.freeze({
  version: CORE_CONTRACT_VERSION,
  operations: Object.freeze(Object.keys(CORE_OPERATIONS)),
});

function checkFact(payload) {
  if (!exact(payload, ['requestId', 'executionId', 'attemptId', 'fact'])) reject();
  const { requestId, executionId, attemptId, fact } = payload;
  if (![requestId, executionId, attemptId].every(nonempty)) reject();
  if (fact?.kind === 'exit' && exact(fact, ['kind', 'code', 'signal'])) {
    if (fact.code === null ? !nonempty(fact.signal) : fact.signal !== null) reject();
    if (fact.code !== null) unsigned(fact.code);
  } else if (fact?.kind === 'event' && exact(fact, ['kind', 'sequence', 'event'])) {
    unsigned(fact.sequence);
    if (!object(fact.event)) reject();
  } else if (fact?.kind === 'delivery' && exact(fact, ['kind', 'ack'])) {
    if (fact.ack !== null && typeof fact.ack !== 'boolean') reject();
  } else reject();
}

/**
 * The current card comes from the scoped read, never from payload. This comparison does not
 * replace re-reading and claiming the execution under lock at launch.
 * @param {TrustedHostScope} scope
 * @param {Fields} payload
 * @param {BoardJob} [current]
 */
export function validateContinueJob(scope, payload, current) {
  if (!nonempty(scope?.workspace) || !['cli', 'control'].includes(scope.entry)) {
    reject('unauthorized');
  }
  if (!object(payload)) reject();
  const control = scope.entry === 'control';
  const { id, last, to, prompt, readonly, permissions } = payload;
  const intent = { ...payload };
  if (control) {
    const { trajectoryId, executionId, recoveryRevision } = payload;
    if (
      ![id, trajectoryId, executionId, recoveryRevision].every(nonempty) ||
      !current ||
      id !== current.id ||
      trajectoryId !== current.trajectory_id ||
      executionId !== current.execution_id ||
      recoveryRevision !== current.recovery?.revision
    ) {
      reject('stale_evidence');
    }
    if (
      (current.readonly && readonly !== undefined && readonly !== true) ||
      (permissions && permissions !== current.permissions) ||
      payload.config ||
      payload.explicitConfigPath
    ) {
      reject('unauthorized');
    }
  } else {
    if (last !== undefined && typeof last !== 'boolean') reject();
    if (to != null && !nonempty(to)) reject();
    if (last) delete intent.id;
    else if (!nonempty(id)) reject();
  }
  const shared = ['id', 'prompt', 'readonly', 'permissions', 'model', 'effort', 'timeout'];
  const options = control
    ? ['trajectoryId', 'executionId', 'recoveryRevision']
    : ['last', 'to', 'raw', 'stallTimeout', 'explicitConfigPath'];
  if (Object.keys(payload).some((k) => !shared.includes(k) && !options.includes(k))) reject();
  for (const key of ['model', 'effort', 'permissions', 'explicitConfigPath']) {
    if (payload[key] != null && typeof payload[key] !== 'string') reject();
  }
  if (readonly !== undefined && typeof readonly !== 'boolean') reject();
  if (payload.raw !== undefined && typeof payload.raw !== 'boolean') reject();
  if (typeof prompt !== 'string' || !prompt.trim()) reject();
  const text = control ? prompt.trim() : prompt;
  if (new TextEncoder().encode(text).length > (control ? 32 : 512) * 1024) reject();
  return { ...intent, prompt: text };
}

/**
 * Project a launch receipt, not a second lookup or the full record with paths and caller data.
 * @param {'cli'|'control'} entry
 * @param {JobRecord} record
 */
export function projectContinueJob(entry, record) {
  const { id, continued_from, conversation_id, target, status } = record;
  const result = { job_id: id, continued_from, conversation_id, target, status };
  if (entry === 'control') return { ok: true, ...result };
  if (entry !== 'cli') throw new TypeError('Invalid continuation projection');
  const { readonly, permissions, model, effort } = record;
  return { ...result, readonly, permissions, model, effort };
}

/** @param {CoreError} error */
export function continueControlStatus({ category, effect }) {
  if (effect !== 'not_applied') return 500;
  if (category === 'stale_evidence' || category === 'unauthorized') return 409;
  if (category === 'invalid_input') return 400;
  if (category === 'not_found') return 404;
  return category === 'capability_unavailable' ? 503 : 500;
}

/**
 * Decode the untrusted part only. The adapter supplies authenticated scope and negotiated
 * capabilities separately. This check neither authorizes a write nor dispatches an operation.
 * @param {string} text
 * @param {TrustedHostScope} scope
 * @param {Capabilities} capabilities
 * @param {BoardJob} [current] Fresh, independently read evidence for control continuations.
 * @returns {QueryRequest|ActionRequest|HostFactRequest}
 */
export function decodeRequest(text, scope, capabilities, current) {
  const request = parseJson(text);
  if (!exact(request, ['version', 'kind', 'operation', 'payload'])) reject();
  const { version, kind, operation: name, payload } = request;
  if (!nonempty(name) || !object(payload)) reject();
  if (
    version !== CORE_CONTRACT_VERSION ||
    capabilities?.version !== version ||
    !Object.hasOwn(CORE_OPERATIONS, name) ||
    !Array.isArray(capabilities.operations) ||
    !capabilities.operations.includes(name)
  ) {
    reject('capability_unavailable');
  }
  if (CORE_OPERATIONS[name].kind !== kind) reject();
  if (
    !['cli', 'control', 'host'].includes(scope?.entry) ||
    !nonempty(scope.host) ||
    !(scope.sessionId === null || nonempty(scope.sessionId)) ||
    !(scope.workspace === null || nonempty(scope.workspace)) ||
    (kind === 'hostFact' && scope.entry !== 'host')
  ) {
    reject('unauthorized');
  }
  if (name === 'readJobEventTimeline') {
    if (!nonempty(payload.eventsFile)) reject();
    if ('byteOffset' in payload) validateByteOffset(payload.byteOffset);
    if ('maxItems' in payload) unsigned(payload.maxItems, 1);
  }
  if (kind === 'hostFact') checkFact(payload);
  const writesRecord = ['job', 'jobRecord', 'mutator'].some((key) => Object.hasOwn(payload, key));
  if (kind === 'action' && writesRecord) reject();
  if (name === 'continueJob') request.payload = validateContinueJob(scope, payload, current);
  return { ...request, scope: { ...scope } };
}

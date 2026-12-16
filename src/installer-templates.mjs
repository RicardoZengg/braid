import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getAgentSpec, mapAgentSpecs } from './agent-registry.mjs';
import { TARGET_MODEL_SHORTCUTS } from './config.mjs';
import { listActiveTargetIds } from './drivers/index.mjs';

const SELF_DIR = path.dirname(fileURLToPath(import.meta.url));
export const PACKAGE_ROOT = path.resolve(SELF_DIR, '..');
export const BRAID_BIN_PATH = path.join(PACKAGE_ROOT, 'bin', 'braid.mjs');
export const SIDECAR_SERVER_PATH = path.join(PACKAGE_ROOT, 'src', 'sidecar', 'server.mjs');

export function resolveBraidBinPath() {
  return process.env.BRAID_BIN || BRAID_BIN_PATH;
}

function shellQuote(p) {
  return `"${String(p).replaceAll('\\', '/').replaceAll('"', '\\"')}"`;
}

export function cliCommandPrefix(braidBin = BRAID_BIN_PATH) {
  return `node ${shellQuote(braidBin)}`;
}

export const MOUNTABLE_TARGET_IDS = listActiveTargetIds();

export const TARGET_DOCS = Object.freeze(mapAgentSpecs((spec) => spec.skill));

function formatTargetModelShortcuts(targetId) {
  return (TARGET_MODEL_SHORTCUTS[targetId] || []).map((s) => `\`${s}\``).join(', ');
}

const DELEGATION_TEST_SCOPE_NOTE =
  '**Scoped verification & timeout hygiene**: In `--prompt` / `prompt`, instruct the sub-agent ' +
  'to run only targeted checks/tests for changed files and **avoid repeatedly running the full ' +
  'test suite** (or stashing/re-running baselines) inside the delegated turn—leave the final ' +
  'full test gate to the host session, and split broad multi-module tasks into smaller waves to ' +
  'avoid hitting timeouts.';

function formatModelsContractNote(targetId, doc) {
  const shortcuts = formatTargetModelShortcuts(targetId);
  return (
    `**Models & effort (verbatim shortcut contract)**: pass user model shortcuts ` +
    `**verbatim** to \`model\` / \`--model\` (${shortcuts}), pass explicit full model IDs ` +
    `or \`<provider>/<model>\` verbatim when specified, or omit \`model\` / \`--model\` ` +
    `when unspecified so \`braid\` uses effective target defaults (${doc.defaultNote}). ` +
    `**Never guess or expand version numbers (such as \`gpt-6.0-*\`) or append effort ` +
    `suffixes (such as \`-medium\`) on the host side**—always pass reasoning effort ` +
    `separately via \`effort\` / \`--effort\` (${doc.effortsNote}) and let \`braid\` ` +
    `resolve shortcuts deterministically at runtime.`
  );
}

function renderAgyWaitRecipeSection(cmd, useInlineWait) {
  if (useInlineWait) {
    return (
      `## 2. Antigravity (\`agy\`) Zero-Polling Wait Recipe (Windows Single-Command)\n\n` +
      `Collect delegations using Antigravity's native background task wakeup—**never poll in a ` +
      `loop**:\n\n` +
      `1. Run \`send --wait\` (or \`continue --wait\`) via \`run_command\` with ` +
      `\`WaitMsBeforeAsync: 500\`. It prints \`[braid] job <id> started\` to stderr ` +
      `immediately, keeps the worker alive inside the Windows Job Object, and exits directly ` +
      `with the full report once settled.\n` +
      `   - **Never split \`send\` and \`wait\` across separate \`run_command\` calls on ` +
      `Windows** (Antigravity closes each command's Job Object on exit and kills detached ` +
      `workers). For parallel tasks, launch multiple \`send --wait\` \`run_command\` calls in ` +
      `the same turn.\n` +
      `2. **End your turn (call no more tools)** unless you have genuinely independent local ` +
      `work to do first. Antigravity will automatically wake you as soon as the command exits ` +
      `with the deliverable output!\n` +
      `3. Exit codes of \`--wait\` / \`wait\`: \`0\` = done (stdout has the full report), \`2\` ` +
      `= still running (re-run \`wait <job-id>\`), \`3\` = error, \`4\` = canceled, \`5\` = ` +
      `timed out with a resumable session (ask the user before continuing).\n\n`
    );
  }
  return (
    `## 2. Antigravity (\`agy\`) Zero-Polling Wait Recipe\n\n` +
    `After \`send\` prints \`Job <id> started\`, collect it using Antigravity's native ` +
    `background task wakeup—**never poll in a loop**:\n\n` +
    `1. Run \`send\` with \`run_command\` (\`WaitMsBeforeAsync: 5000\`) ` +
    `to capture \`<job-id>\`.\n` +
    `2. Immediately launch \`wait\` with \`WaitMsBeforeAsync: 500\` so Antigravity backgrounds ` +
    `the wait task:\n` +
    `   \`\`\`bash\n` +
    `   ${cmd} wait <job-id> --timeout 30m\n` +
    `   # Or batch WaitAll across multiple parallel jobs (allSettled barrier):\n` +
    `   ${cmd} wait <id1> <id2> --timeout 30m\n` +
    `   \`\`\`\n` +
    `   - **Batch vs. separate \`wait\`:**\n` +
    `     - **Batch (\`wait id1 id2 ...\`):** use when the next step needs all parallel ` +
    `outputs together (e.g., merging multi-module reviews or validating parallel subtasks ` +
    `together)—wakes the host only once.\n` +
    `     - **Separate (\`wait id1\` & \`wait id2\`):** use when parallel jobs are independent ` +
    `with uneven runtimes (e.g., 2 min vs. 15 min) and you want to act on whichever finishes ` +
    `first.\n` +
    `   - **Single-command option (\`--wait\`):** Pass \`--wait\` on \`send\` / \`continue\` / ` +
    `\`restart\` (with \`WaitMsBeforeAsync: 500\`) to submit and wait in one call—especially ` +
    `useful in process-reaping sandboxes where detached workers cannot outlive a command.\n` +
    `3. **End your turn (call no more tools)** unless you have genuinely independent local ` +
    `work to do first. Antigravity will automatically wake you as soon as \`wait\` exits with ` +
    `the deliverable output!\n` +
    `4. Exit codes of \`wait\` / \`--wait\`: \`0\` = done (stdout has the full report), \`2\` ` +
    `= still running (launch \`wait\` again; batch timeout emits bounded <= 8 KiB status JSON ` +
    `without duplicating completed bodies), \`3\` = error, \`4\` = canceled, \`5\` = timed out ` +
    `with a resumable session (ask the user before continuing).\n\n`
  );
}

function renderAgyLaunchAndWaitSections(targetId, cmd, doc, useInlineWait) {
  const waitFlag = useInlineWait ? ' --wait' : '';
  const launchTitle = useInlineWait
    ? 'Managed delegation (`send --wait`, default for any real task or tool-using work)'
    : 'Background session (`send`, default for any real task or tool-using work)';
  return (
    `## 1. Launch (\`send${waitFlag}\` vs \`ask\`)\n\n` +
    `- **${launchTitle}:**\n` +
    `  \`\`\`bash\n` +
    `  ${cmd} send --to ${targetId}${waitFlag} [--readonly] [--restricted] [--raw] \\\n` +
    `    [--model <id>] [--effort <low|medium|high|xhigh>] [--timeout none] --prompt "<task>"\n` +
    `  \`\`\`\n` +
    `  - **Permissions**: Runs \`unrestricted\` by default so cross-directory reads, builds, ` +
    `and tool caches never stall on OS sandbox prompts. Pass \`--restricted\` (or set ` +
    `\`"permissions": "restricted"\` in \`config.json\`) only when OS sandboxing is explicitly ` +
    `desired.\n` +
    `  - Add \`--readonly\` for research, review, or verification where ${targetId} must NOT ` +
    `modify workspace files.\n` +
    `  - Omit \`--readonly\` when ${targetId} should edit files in the current workspace ` +
    `(pre-existing dirty paths are automatically listed in the envelope, and post-run file ` +
    `deltas are appended to the result).\n` +
    `  - Add \`--raw\` only when passing a pre-framed machine protocol prompt with zero ` +
    `envelope wrapping.\n` +
    `  - \`--timeout\` defaults to \`none\` (no wall-clock hard kill); pass a finite limit such ` +
    `as \`60m\` only when the task must stop after a fixed window.\n` +
    `  - For multi-paragraph prompts, write to a scratch file and pass \`--prompt-file <path>\` ` +
    `(or pipe via \`--stdin\`).\n` +
    `  - ${formatModelsContractNote(targetId, doc)}\n` +
    `  - ${DELEGATION_TEST_SCOPE_NOTE}\n\n` +
    `- **Fast zero-tool foreground check (\`ask\`, seconds-long factual Q&A only):**\n` +
    `  \`\`\`bash\n` +
    `  ${cmd} ask --to ${targetId} --prompt "<short question>"\n` +
    `  \`\`\`\n\n` +
    renderAgyWaitRecipeSection(cmd, useInlineWait)
  );
}

/**
 * Parent-as-decision-maker loop: decide in-authority choices, escalate the rest, always
 * continue from a decision instead of re-waiting on a blocked child.
 */
function renderDecisionProtocolLines({ resume }) {
  return (
    `- **Parent-as-decision-maker** — an early-exit wait (\`5\` / attention) may carry a ` +
    `bounded \`pending_decision\` (\`kind\`, \`summary\`, \`options\`, \`resume\`):\n` +
    `  - Decide in-authority choices yourself (technical approach, implementation detail, ` +
    `non-destructive gates) and answer with ${resume}.\n` +
    `  - Summarize out-of-bounds decisions to the user first (product direction, destructive ` +
    `migration, external contract change, ambiguous requirements), then relay their answer.\n` +
    `  - Children are headless and never wait on stdin: they emit a \`<braid-decision>\` block ` +
    `and end their turn. Never leave a job blocked on a decision you are allowed to make.\n`
  );
}

export function renderAgyHostTargetSkill({ targetId, braidBin, platform = process.platform }) {
  const doc = TARGET_DOCS[targetId];
  const cmd = cliCommandPrefix(braidBin);
  const useInlineWait = platform === 'win32';
  const waitFlag = useInlineWait ? ' --wait' : '';
  const selfNote = doc.agySelfNote ? ` ${doc.agySelfNote}` : '';
  const desc =
    `Point-to-point headless delegation to ${doc.title} via braid. ` +
    `${doc.strengths} Model shortcuts include ${formatTargetModelShortcuts(targetId)}.${selfNote}`;
  const extraSection = doc.agyExtraSection || '';
  const continueNote = useInlineWait
    ? `(Run with \`WaitMsBeforeAsync: 500\` and end your turn; send only the delta instruction ` +
      `rather than restating the whole prior prompt.)\n`
    : `(Send only the delta instruction rather than restating the whole prior prompt; ` +
      `collect the new linked job ID with \`wait\`, or pass \`--wait\` to wait in one call.)\n`;
  return (
    `---\nname: braid-${targetId}\ndescription: ${desc}\n---\n\n` +
    `# braid-${targetId} — Delegate to ${doc.title}\n\n` +
    `\`braid-${targetId}\` is a **persona-free** point-to-point delegation primitive. Do not ` +
    `rely on hidden role personas—state what you want inspected, reviewed, or changed directly ` +
    `in \`--prompt\`, and choose workspace write intent explicitly (\`--readonly\` vs default ` +
    `writable).\n\n` +
    renderAgyLaunchAndWaitSections(targetId, cmd, doc, useInlineWait) +
    `## 3. Multi-Turn Continuation & Result Discipline\n\n` +
    `- **Follow up in the exact same ${targetId} session:**\n` +
    `  \`\`\`bash\n` +
    `  ${cmd} continue --id <job-id>${waitFlag} --prompt "<delta follow-up instructions>"\n` +
    `  # or resume the latest finished ${targetId} job in this workspace:\n` +
    `  ${cmd} continue --last --to ${targetId}${waitFlag} ` +
    `--prompt "<delta follow-up instructions>"\n` +
    `  \`\`\`\n` +
    `  ${continueNote}` +
    `- **Bounded progress peek (<= 8 KiB JSON with \`phase\` & \`touched_files\`, ` +
    `only if the user asks mid-flight):**\n` +
    `  \`\`\`bash\n` +
    `  ${cmd} observe <job-id>\n` +
    `  \`\`\`\n` +
    `- **Cancel a running job:** \`${cmd} cancel <job-id>\`\n` +
    `- **Result handling & evidence boundaries:**\n` +
    `  - Preserve ${targetId}'s \`file:line\` citations, observed facts vs hypotheses, ` +
    `and severity ordering accurately.\n` +
    `  - Never mask a failed or timed-out delegation with a silent host-side substitute—report ` +
    `the delegation failure first.\n` +
    `  - When \`--readonly\` was used for a review, present the findings to the user before ` +
    `auto-applying controversial edits if they only asked for a review.\n` +
    renderDecisionProtocolLines({
      resume: `\`${cmd} continue --id <job-id> --prompt "<decision>"\``,
    }) +
    extraSection
  );
}

export function renderAgyHostJobsSkill({ braidBin, platform = process.platform }) {
  const cmd = cliCommandPrefix(braidBin);
  const useInlineWait = platform === 'win32';
  const desc =
    'Internal job collection and lifecycle protocol for braid background jobs in Antigravity.';
  const waitLines = useInlineWait
    ? `- \`${cmd} send --to <target> --wait ...\` / \`continue ... --wait\` / ` +
      `\`restart <id> --wait\` — required single-command path on Windows (\`WaitMsBeforeAsync: ` +
      `500\`); keeps the worker alive inside the Windows Job Object and wakes Antigravity ` +
      `directly on completion.\n` +
      `- \`${cmd} wait <id...> --timeout 30m\` — collect an already-running job inside the same ` +
      `execution context.\n`
    : `- \`${cmd} wait <id...> --timeout 30m\` — run via \`run_command\` with ` +
      `\`WaitMsBeforeAsync: 500\` and stop calling tools so Antigravity wakes you on completion ` +
      `(pass multiple IDs for a pure WaitAll barrier when all parallel outputs are needed ` +
      `together; use separate \`wait\` calls when runtimes are uneven and you want to act on ` +
      `whichever finishes first).\n` +
      `- \`${cmd} send --to <target> --wait ...\` / \`continue ... --wait\` / ` +
      `\`restart <id> --wait\` — single-command submit-and-wait (\`WaitMsBeforeAsync: 500\`), ` +
      `useful in process-reaping sandboxes where detached workers cannot outlive a command.\n`;
  return (
    `---\nname: braid-jobs\ndescription: ${desc}\nuser-invocable: false\n---\n\n` +
    `# braid-jobs (Antigravity Host Protocol)\n\n` +
    `Manage detached \`braid\` jobs and trajectories recorded for the current workspace ` +
    `(stored out-of-tree under \`~/.braid/trajectories/\`):\n\n` +
    waitLines +
    `- \`${cmd} observe <id>\` — immediate <= 8 KiB JSON activity snapshot with \`phase\` and ` +
    `\`touched_files\` (never consumes \`result\`).\n` +
    `- \`${cmd} result <id>\` — print stored deliverable of a completed job.\n` +
    `- \`${cmd} continue (--id <id> | --last [--to <target>]) [--wait] --prompt "..."\` — ` +
    `resume the recorded target session in a linked job.\n` +
    `- \`${cmd} cancel <id>\` — terminate a running worker and its descendant process group ` +
    `safely.\n` +
    `- \`${cmd} status [id]\` — list recent jobs or inspect one job record.\n` +
    `- \`${cmd} config\` — inspect effective config & model mappings (\`~/.braid/config.json\` ` +
    `+ \`<workspace>/.braid/config.json\`).\n\n` +
    renderDecisionProtocolLines({
      resume: `\`${cmd} continue --id <job-id> --prompt "<decision>"\``,
    })
  );
}

export function renderAgySidecarManifest({ sidecarServerPath = SIDECAR_SERVER_PATH } = {}) {
  return {
    command: process.execPath,
    args: [sidecarServerPath],
    restart_policy: 'always',
    display_name: 'Braid',
    description:
      'Live workspace delegation board for Braid tasks across Antigravity, Codex, ' +
      'Claude Code, DeepSeek Harness, and Grok Build.',
    has_web_ui: true,
    agent_permissions: {
      allows_user_interactions: false,
    },
    ui_config: {
      display_name: 'Braid',
      views: [
        {
          path: '/?view=pane',
          entrypoint: 'SIDECAR_UI_ENTRYPOINT_AUX_PANE',
          title: 'Braid',
        },
        {
          path: '/?view=sidebar',
          entrypoint: 'SIDECAR_UI_ENTRYPOINT_SIDEBAR',
          title: 'Braid',
        },
      ],
    },
  };
}

function renderCodexMcpDetails(targetId, doc) {
  return (
    `## 1. Preferred Path: Bundled \`braid\` MCP Tools\n\n` +
    `Always prefer the bundled \`braid\` MCP tools over raw shell command calls—they run ` +
    `outside host command sandboxing and block cleanly inside a single tool call without polling ` +
    `overhead:\n\n` +
    `1. **Dispatch (\`braid_send\`):**\n` +
    `   Call MCP tool \`braid_send\` with:\n` +
    `   - \`cwd\`: **required** absolute path of your current repository/workspace\n` +
    `   - \`to\`: \`"${targetId}"\`\n` +
    `   - \`prompt\`: your task instructions\n` +
    `   - \`readonly\`: \`true\` for read-only inspection/review, \`false\` (default) when file ` +
    `edits are allowed\n` +
    `   - \`restricted\` *(optional)*: \`true\` to opt into strict OS sandboxing (defaults to ` +
    `\`unrestricted\`)\n` +
    `   - \`model\` *(optional)* / \`effort\` *(optional)* / \`raw\` *(optional)* / ` +
    `\`timeout\` *(optional, default \`"none"\` = no wall clock; e.g. \`"60m"\`)*\n` +
    `   - ${formatModelsContractNote(targetId, doc)}\n` +
    `   - ${DELEGATION_TEST_SCOPE_NOTE}\n\n` +
    `2. **Collect (\`braid_wait\`):**\n` +
    `   Call MCP tool \`braid_wait\` with ` +
    `\`{ "cwd": "<workspace>", "id": "<job_id>", "timeout": "20m" }\` (or ` +
    `\`{ "cwd": "<workspace>", "ids": ["<id1>", "<id2>"], "timeout": "20m" }\` for batch ` +
    `WaitAll).\n` +
    `   - \`braid_wait\` blocks quietly until the detached worker(s) finish and returns ` +
    `\`status\` + full deliverable outputs in one shot.\n` +
    `   - **Batch vs. separate \`braid_wait\`:** pass \`ids: [id1, id2, ...]\` when the next ` +
    `step needs all parallel outputs together (e.g., merging multi-module reviews or validating ` +
    `parallel subtasks together)—wakes the host only once. Issue separate \`braid_wait\` calls ` +
    `when parallel jobs are independent with uneven runtimes (e.g., 2 min vs. 15 min) and you ` +
    `want to act on whichever finishes first.\n` +
    `   - If \`exit_code === 2\` (\`status === "running"\`), call \`braid_wait\` again ` +
    `(batch timeout returns bounded <= 8 KiB JSON without duplicating completed bodies).\n` +
    `   - If \`exit_code === 5\` (\`status === "attention"\`), ask the user before calling ` +
    `\`braid_continue\`.\n\n` +
    `3. **Follow-up / Peek / Fast Q&A:**\n` +
    `   - Multi-turn continuation in the same ${targetId} session: \`braid_continue\` ` +
    `(\`cwd\`, \`id\` or \`last: true\`, \`prompt\` with only the delta instruction) -> ` +
    `then \`braid_wait\` on the new job ID.\n` +
    `   - Mid-flight bounded snapshot (<= 8 KiB JSON with \`phase\` and \`touched_files\`): ` +
    `\`braid_observe\` (\`cwd\`, \`id\`).\n` +
    `   - Fast zero-tool foreground Q&A: \`braid_ask\` (\`cwd\`, \`to: "${targetId}"\`, ` +
    `\`prompt\`).\n` +
    `   - Cancel: \`braid_cancel\` (\`cwd\`, \`id\`).\n\n`
  );
}

export function renderCodexHostTargetSkill({ targetId, braidBin }) {
  const doc = TARGET_DOCS[targetId];
  const cmd = cliCommandPrefix(braidBin);
  const selfNote = doc.codexSelfNote ? ` ${doc.codexSelfNote}` : '';
  const desc =
    `Point-to-point headless delegation to ${doc.title} via braid ($braid:${targetId}). ` +
    `${doc.strengths} Model shortcuts include ${formatTargetModelShortcuts(targetId)}.${selfNote}`;
  const extraSection = doc.codexExtraSection || '';
  return (
    `---\nname: ${targetId}\ndescription: ${desc}\n---\n\n` +
    `# $braid:${targetId} — Delegate to ${doc.title}\n\n` +
    `\`$braid:${targetId}\` is a **persona-free** point-to-point delegation primitive. State ` +
    `the concrete task directly in \`prompt\`, and select \`readonly: true\` ` +
    `(research/review/verification) vs \`readonly: false\` (default writable workspace edits). ` +
    `Runs \`unrestricted\` by default unless \`restricted: true\` or \`config.json\` opts into ` +
    `OS sandboxing.\n\n` +
    renderCodexMcpDetails(targetId, doc) +
    `4. **Result Handling & Evidence Boundaries:**\n` +
    `   - Preserve ${targetId}'s \`file:line\` citations, observed facts vs inferences, ` +
    `and severity ordering verbatim.\n` +
    `   - Never mask a failed or incomplete delegation with a silent host-side ` +
    `substitute—surface the delegation failure first.\n` +
    `   - When \`readonly: true\` was used for a review, present the findings before ` +
    `auto-applying controversial edits if the user only asked for a review.\n\n` +
    renderDecisionProtocolLines({
      resume: '`braid_continue {cwd, id, prompt}`',
    }) +
    `\n## 2. CLI Fallback (only if \`braid\` MCP server is unavailable)\n\n` +
    `Run unsandboxed in your workspace directory:\n` +
    `\`\`\`bash\n${cmd} send --to ${targetId} [--readonly] --prompt "<task>"\n` +
    `${cmd} wait <job-id...> --timeout 10m\n\`\`\`\n` +
    extraSection
  );
}

export function renderCodexHostJobsSkill() {
  return (
    `---\nname: jobs\ndescription: Internal lifecycle reference for braid detached jobs ` +
    `inside Codex.\nuser-invocable: false\n---\n\n` +
    `# braid:jobs (Codex Host Protocol)\n\n` +
    `Use the \`braid\` MCP tools with \`cwd\` set to your active workspace root ` +
    `(state & trajectories live under \`~/.braid/trajectories/\`):\n` +
    `- \`braid_wait\` — block cleanly on a single \`id\` or batch WaitAll \`ids: [...]\` ` +
    `(batch when all parallel outputs are needed together; separate calls when runtimes are ` +
    `uneven and you want to act on whichever finishes first).\n` +
    `- \`braid_observe\` — bounded <= 8 KiB JSON progress snapshot without reading the full ` +
    `result body.\n` +
    `- \`braid_continue\` — continue a prior \`job_id\`'s native conversation thread ` +
    `(or \`last: true\`).\n` +
    `- \`braid_result\` — read the stored output of a finished \`job_id\`.\n` +
    `- \`braid_cancel\` — cancel a running \`job_id\`.\n` +
    `- \`braid_status\` — list recorded jobs for \`cwd\`.\n\n` +
    renderDecisionProtocolLines({
      resume: '`braid_continue {cwd, id, prompt}`',
    })
  );
}

export function renderGrokSearchReference() {
  return (
    `# Real-Time Web & X Research via Grok Build\n\n` +
    `Use the standard dispatch, wait, and continue flow in \`SKILL.md\` to leverage Grok Build's ` +
    `built-in live search tools.\n\n` +
    `- **Built-in web tools**: \`web_search\`, \`web_fetch\`, \`open_page\`, and ` +
    `\`open_page_with_find\`.\n` +
    `- **Built-in live X tools**: \`x_keyword_search\`, \`x_semantic_search\`, ` +
    `\`x_user_search\`, and \`x_thread_fetch\`.\n` +
    `- **Recommended flags**: Keep \`readonly\` enabled (\`--readonly\` / \`readonly: true\`); ` +
    `omit \`model\` (\`inherit\`) or pass \`fast\` verbatim; use \`effort\` \`low\` for quick ` +
    `lookups or \`high\` for deeper synthesis; follow up in the same thread via \`continue\`.\n` +
    `- **Auth & network boundary**: Requires a signed-in \`grok\` CLI (\`grok login\`) with ` +
    `network access. Never run interactive \`grok login\` from an agent turn.\n` +
    `- **Citation discipline**: Ask for exact URLs, post/thread links, dates/timestamps, and ` +
    `verbatim quotes; separate verified external facts from local \`file:line\` observations; ` +
    `report offline, missing, or blocked lookups explicitly without guessing.\n`
  );
}

function renderCodexDrawAgyBlock(braidBin, platform = process.platform) {
  const cmd = cliCommandPrefix(braidBin);
  const useInlineWait = platform === 'win32';
  const launchBlock = useInlineWait
    ? `- **Launch & collect in one command without polling ` +
      `(\`WaitMsBeforeAsync: 500\`, then end turn)**:\n` +
      `  \`\`\`bash\n` +
      `  ${cmd} send --to codex --wait --effort low --timeout 10m --prompt '$imagegen <spec>. ` +
      `Use built-in image_gen without asking for confirmation, copy the final PNG to ` +
      `"<abs-output-path>", and report the saved path.'\n` +
      `  \`\`\`\n`
    : `- **Launch & collect without polling**:\n` +
      `  \`\`\`bash\n` +
      `  # 1) Launch detached job (WaitMsBeforeAsync: 5000)\n` +
      `  ${cmd} send --to codex --effort low --timeout 10m --prompt '$imagegen <spec>. ` +
      `Use built-in image_gen without asking for confirmation, copy the final PNG to ` +
      `"<abs-output-path>", and report the saved path.'\n\n` +
      `  # 2) Background wait immediately (WaitMsBeforeAsync: 500), then end turn\n` +
      `  ${cmd} wait <job-id> --timeout 10m\n` +
      `  \`\`\`\n`;
  const contWait = useInlineWait ? ' --wait' : '';
  return (
    `## 1. Dispatch & Zero-Polling Wait (Antigravity Host)\n\n` +
    `- **Writable access required**: Omit \`--readonly\` so Codex can copy the generated PNG ` +
    `from \`$CODEX_HOME/generated_images/<thread_id>/\` to your destination path.\n` +
    `- **Reasoning effort**: Pass \`--effort low\` (or \`medium\` at most)—image generation ` +
    `does not benefit from \`high\`/\`xhigh\` reasoning overhead.\n` +
    launchBlock +
    `- **Multi-turn refinement in the same visual thread (\`continue${contWait}\`)**:\n` +
    `  Codex's built-in \`image_gen\` edit mode operates on images already present in the ` +
    `conversation context. Refine a generated output in-place via \`continue${contWait}\`:\n` +
    `  \`\`\`bash\n` +
    `  ${cmd} continue --id <job-id>${contWait} --effort low --timeout 10m \\\n` +
    `    --prompt 'Keep <invariants> unchanged; change only <delta>; ` +
    `copy the updated PNG to "<abs-v2-path>".'\n` +
    `  \`\`\`\n\n`
  );
}

function renderCodexDrawMcpBlock(braidBin) {
  const cmd = cliCommandPrefix(braidBin);
  return (
    `## 1. Dispatch & Collection (MCP Hosts: Claude Code / DeepSeek Harness)\n\n` +
    `- **Writable access required**: Set \`readonly: false\` (default) so Codex can copy the ` +
    `generated PNG from \`$CODEX_HOME/generated_images/<thread_id>/\` to your destination path.\n` +
    `- **Reasoning effort**: Pass \`effort: "low"\` (or \`"medium"\` at most)—image generation ` +
    `does not benefit from \`high\`/\`xhigh\` reasoning overhead.\n` +
    `- **Dispatch via \`braid_send\` + \`braid_wait\`**:\n` +
    `  1. Call \`braid_send\` with \`{ "cwd": "<workspace>", "to": "codex", ` +
    `"readonly": false, "effort": "low", "timeout": "10m", "prompt": "$imagegen <spec>. ` +
    `Use built-in image_gen without asking for confirmation, copy the final PNG to ` +
    `\\"<abs-output-path>\\", and report the saved path." }\`.\n` +
    `  2. Call \`braid_wait\` with \`{ "cwd": "<workspace>", "id": "<job_id>", ` +
    `"timeout": "10m" }\`.\n` +
    `- **Multi-turn refinement in the same visual thread (\`braid_continue\`)**:\n` +
    `  Codex's built-in \`image_gen\` edit mode operates on images already in the thread. ` +
    `Call \`braid_continue\` (\`id: "<job_id>"\`, \`effort: "low"\`, delta \`prompt\` ` +
    `listing invariants + new \`<abs-v2-path>\`), then \`braid_wait\`.\n` +
    `- **CLI fallback (only if \`braid\` MCP is unavailable)**:\n` +
    `  \`\`\`bash\n` +
    `  ${cmd} send --to codex --effort low --timeout 10m --prompt '$imagegen <spec>...'\n` +
    `  ${cmd} wait <job-id> --timeout 10m\n` +
    `  \`\`\`\n\n`
  );
}

function renderCodexDrawDoc({ hostMode = 'agy', braidBin, platform = process.platform } = {}) {
  const dispatchSection =
    hostMode === 'agy'
      ? renderCodexDrawAgyBlock(braidBin, platform)
      : renderCodexDrawMcpBlock(braidBin);
  return (
    `# Raster Image Generation & Editing via Codex (\`$imagegen\`)\n\n` +
    `Delegate bitmap image generation and iterative editing to OpenAI Codex CLI's built-in ` +
    `\`image_gen\` tool (uses the user's ChatGPT subscription quota; no \`OPENAI_API_KEY\` ` +
    `required).\n\n` +
    `## 0. Scope & Opt-In Boundaries\n\n` +
    `- **Explicit opt-in only**: Use this path ONLY when the user explicitly asks to generate ` +
    `or edit an image via Codex / \`braid-codex\`. Do not intercept generic image requests ` +
    `meant for the host's own image tools, and inside Codex itself invoke \`$imagegen\` ` +
    `directly instead of delegating through \`braid\`.\n` +
    `- **Bitmap assets only**: Use for raster outputs (icons, logo explorations, illustrations, ` +
    `textures, product/UI mockups, diagrams, cutouts). Do NOT use when editing existing ` +
    `repo-native \`SVG\`/vector systems or building deterministic \`HTML/CSS/Canvas\` visuals.\n` +
    `- **Prerequisites & auth boundary**: Requires \`codex\` CLI signed in with ChatGPT ` +
    `(\`codex login status\`). Never run interactive \`codex login\` yourself, and never ` +
    `silently switch to API-key fallback scripts unless the user explicitly asks.\n\n` +
    dispatchSection +
    `## 2. File Paths, Dimensions, Transparency & Local Inputs\n\n` +
    `- **Explicit save path & non-destructive edits**: Built-in \`image_gen\` writes raw files ` +
    `under \`$CODEX_HOME/generated_images/<thread_id>/\`. Always give Codex an explicit ` +
    `absolute destination path to copy the final PNG to. Never overwrite an existing asset ` +
    `unless requested—save iterations to sibling paths such as \`asset-v2.png\`.\n` +
    `- **Aspect orientation vs exact pixel size**: Built-in \`image_gen\` natively renders ` +
    `aspect orientations (square, landscape, portrait) rather than arbitrary exact pixel ` +
    `dimensions. Ask for orientation by default; ask Codex to resample/resize afterwards only ` +
    `when an exact pixel dimension (e.g. \`1024x1024\` or \`512x512\`) is required.\n` +
    `- **Transparent backgrounds**: Ask built-in \`image_gen\` directly for a genuinely ` +
    `transparent background and preserved alpha channel. If a solid background is returned ` +
    `when alpha is required, refine via \`continue\` or prompt a flat uniform chroma/white ` +
    `backdrop and key it out locally.\n` +
    `- **Local reference or edit-target images**: Pass absolute file paths in the prompt and ` +
    `label each file's role (\`edit target\` vs \`style/composition reference\`). Instruct ` +
    `Codex to load local edit targets with \`view_image\` first so they enter thread context ` +
    `before calling \`image_gen\`.\n` +
    `- **Host verification**: Always inspect the saved PNG locally after \`wait\` completes ` +
    `before presenting it to the user.\n\n` +
    `## 3. Structured Prompting Checklist\n\n` +
    `Prefix the task with \`$imagegen\` and state concrete visual constraints without ` +
    `unrequested creative invention:\n\n` +
    `- **Asset type & intended use**: e.g. app icon, flat logo mark, landing hero, UI mockup.\n` +
    `- **Subject & framing**: focal metaphor/subject, centering, camera angle, negative space.\n` +
    `- **Style / medium**: e.g. minimalist flat vector-style mark, line icon, studio photo.\n` +
    `- **Palette & backdrop**: 1-3 specific colors/hex codes; solid backdrop vs transparent.\n` +
    `- **Text & negative constraints**: quote exact text verbatim, or state ` +
    `\`no text, no lettering, no watermark\`.\n` +
    `- **Edit invariants (for edits)**: \`change only <X>; keep <Y> unchanged\`.\n`
  );
}

const REFERENCE_DOC_RENDERERS = Object.freeze({
  'draw.md': ({ hostMode, braidBin, platform }) =>
    renderCodexDrawDoc({ hostMode, braidBin, platform }),
  'live-search.md': () => renderGrokSearchReference(),
});

export function renderTargetReferenceDocs(
  targetId,
  hostMode = 'agy',
  braidBin = BRAID_BIN_PATH,
  platform = process.platform
) {
  const fileNames = getAgentSpec(targetId)?.skill?.referenceDocs || [];
  return fileNames
    .map((fileName) => {
      const render = REFERENCE_DOC_RENDERERS[fileName];
      return render ? { fileName, content: render({ hostMode, braidBin, platform }) } : null;
    })
    .filter(Boolean);
}

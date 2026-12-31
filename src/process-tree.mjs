import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import { invokeNativeRuntimeOp } from './native-core.mjs';
import { createProbeQueue, probeDeadline, probeResult, runProbeCommand } from './process-probe.mjs';

export { runProbeCommand };

const nativeSpawn = spawn;
const nativeSpawnSync = spawnSync;

// Windows OS probes must not inherit the caller's cwd: a lingering handle on the workspace
// directory makes the job/test teardown fail with EBUSY.
const probeCwd = () => ({ cwd: os.tmpdir() });
const DEFAULT_IDENTITY_PROBE_TIMEOUT_MS = 15_000;

function normalizeProbeOptions(options, limit) {
  const opts = typeof options === 'function' ? { runner: options } : options || {};
  return { ...opts, deadlineAt: probeDeadline(opts, limit) };
}

function parseWindowsProcessTableDetailed(stdout, source) {
  const rows = [];
  let malformed = 0;
  let dataLines = 0;
  let wmic = source === 'wmic';
  for (const raw of typeof stdout === 'string' ? stdout.split(/\r?\n/) : []) {
    const line = raw.trim();
    if (!line) continue;
    if (/^CreationDate\b/i.test(line)) wmic = true;
    if (/^(ProcessId|ParentProcessId|CreationDate|--+)/i.test(line)) continue;
    dataLines++;
    const match = wmic
      ? /^(?:(\S+)\s+)?(\d+)\s+(\d+)$/.exec(line)
      : /^(\d+)\s+(\d+)(?:\s+(.+))?$/.exec(line);
    if (!match) {
      malformed++;
      continue;
    }
    const pid = Number(wmic ? match[3] : match[1]);
    const parent = Number(match[2]);
    const born = (wmic ? match[1] : match[3]) || 'unknown';
    if (!Number.isSafeInteger(pid) || !Number.isSafeInteger(parent)) {
      malformed++;
      continue;
    }
    rows.push({ pid, parent, group: pid, born });
  }
  return { rows, malformed, dataLines };
}

// 同一 PID 有多行时不能任选一行作为身份，也不能沿它的父子关系扩展。
function indexProcessRows(rows) {
  const current = new Map();
  for (const row of rows || []) {
    current.set(row.pid, current.has(row.pid) ? null : row);
  }
  return current;
}

// 子进程关闭、解析完成和调用方取证之间都有可能收到取消或越过截止时间。
function checkDelivery(result, options) {
  const { signal, now = Date.now, deadlineAt } = options || {};
  const expired = Number.isFinite(deadlineAt) && now() >= deadlineAt;
  if (!signal?.aborted && !expired) return result;
  const status = signal?.aborted ? 'canceled' : 'timeout';
  return {
    ...result,
    status,
    state: status,
    reason: signal?.aborted ? 'canceled' : 'deadline_expired',
    checked_at: new Date(now()).toISOString(),
    rows: [],
  };
}

function finalizeTableProbe(raw, options) {
  const command = checkDelivery(raw, options);
  const { stdout, ...details } = command;
  if (command.status !== 'success' && command.reason !== 'command_failed') {
    return { ...details, rows: [] };
  }
  const { rows, malformed, dataLines } = parseWindowsProcessTableDetailed(stdout, command.source);
  if (command.status !== 'success' && !rows.length) return { ...details, rows: [] };
  // 清理只允许忽略无关行的创建时间缺失，不能让它掩盖命令失败或读取错误。
  let reason = 'completed';
  if (command.status !== 'success') reason = command.reason;
  else if (!dataLines) reason = 'empty_output';
  else if (malformed) reason = 'malformed_rows';
  else if (indexProcessRows(rows).size < rows.length) reason = 'duplicate_pid';
  else if (command.stderr?.trim()) reason = 'stderr_output';
  else if (rows.some((row) => row.pid > 1 && identityTicks(row.born) === null)) {
    reason = 'creation_time_unavailable';
  }
  const status = reason === 'completed' ? 'success' : 'partial';
  return {
    ...details,
    ...probeResult(status, options, { source: command.source, reason }),
    rows,
    malformed_rows: malformed,
    data_lines: dataLines,
  };
}

function readableRows(result) {
  if (Array.isArray(result)) return result;
  return result?.status === 'success' || result?.status === 'partial' ? result.rows : null;
}

const windowsTableScript =
  'Get-CimInstance Win32_Process -ErrorAction Stop ' +
  '-Property ProcessId,ParentProcessId,CreationDate | ' +
  'Select-Object ProcessId,ParentProcessId,' +
  "@{Name='CreationDate';Expression={if ($_.CreationDate) " +
  "{ $_.CreationDate.ToString('o') } else { '' }}}";

const windowsIdentityScript = (pid) =>
  'foreach ($p in ' +
  (pid
    ? '[Diagnostics.Process]::GetProcessById(' + pid + ')'
    : '[Diagnostics.Process]::GetProcesses()') +
  ') { $t=$p.StartTime; if ($t) { ' +
  "[Console]::WriteLine(('{0} 0 {1}' -f $p.Id,$t.ToString('yyyy-MM-ddTHH:mm:ss.fffffffK'))) } }";

export function signalGroup(pid, signal, runner = spawnSync, platform = process.platform) {
  if (!Number.isInteger(pid) || pid <= 1) return;
  if (platform === 'win32') {
    try {
      const res = runner('taskkill', ['/PID', String(pid), '/F'], {
        ...probeCwd(),
        windowsHide: true,
        stdio: 'ignore',
      });
      if (res?.error || (res?.status != null && res.status !== 0)) {
        try {
          process.kill(pid);
        } catch {}
      }
    } catch {
      try {
        process.kill(pid);
      } catch {}
    }
    return;
  }
  try {
    process.kill(-pid, signal);
  } catch {}
}

export function parseWindowsProcessTable(stdout) {
  return parseWindowsProcessTableDetailed(stdout).rows;
}

function nativeWindowsProcessRows(pid, identityOnly) {
  try {
    const res = invokeNativeRuntimeOp('win32_process_probe', {
      ...(pid != null ? { pid } : {}),
      identityOnly: Boolean(identityOnly),
    });
    return Array.isArray(res?.rows) ? res.rows : null;
  } catch {
    return null;
  }
}

export function windowsProcessTable(runner = spawnSync) {
  if (runner === nativeSpawnSync && process.platform === 'win32') {
    const native = nativeWindowsProcessRows(null, false);
    if (native) return native;
  }
  let res;
  const psScript = windowsTableScript;
  try {
    res = runner('powershell', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', psScript], {
      ...probeCwd(),
      encoding: 'utf8',
      timeout: 15000,
      windowsHide: true,
    });
  } catch (err) {
    res = { error: err };
  }
  if (res?.error || res?.status !== 0) {
    try {
      res = runner('wmic', ['process', 'get', 'ProcessId,ParentProcessId,CreationDate'], {
        ...probeCwd(),
        encoding: 'utf8',
        timeout: 15000,
        windowsHide: true,
      });
    } catch (err) {
      res = { error: err };
    }
  }
  if (res?.error || res?.status !== 0 || !res?.stdout) return null;
  return parseWindowsProcessTable(res.stdout);
}

/**
 * Read the Windows process tree without blocking the event loop. CIM is attempted once, then WMIC
 * is used only for a command failure while the shared deadline still has time remaining.
 */
export async function probeWindowsProcessTable(options = {}) {
  const opts = normalizeProbeOptions(options);
  const common = { ...opts, purpose: opts.purpose || 'tree' };
  if ((opts.platform || process.platform) !== 'win32') {
    const rows = processTable();
    return probeResult(rows ? 'success' : 'failure', common, {
      rows: rows || [],
      source: 'ps',
      reason: rows ? 'completed' : 'probe_failed',
    });
  }
  if (!opts.runner && spawn === nativeSpawn && process.platform === 'win32') {
    const pre = checkDelivery({ status: 'success', source: 'win32', exit_confirmed: true }, common);
    if (pre.status !== 'success') return pre;
    const rows = nativeWindowsProcessRows(null, false);
    if (rows) {
      let reason = 'completed';
      if (!rows.length) reason = 'empty_output';
      else if (indexProcessRows(rows).size < rows.length) reason = 'duplicate_pid';
      else if (rows.some((row) => row.pid > 1 && identityTicks(row.born) === null)) {
        reason = 'creation_time_unavailable';
      }
      const status = reason === 'completed' ? 'success' : 'partial';
      return checkDelivery(
        {
          ...probeResult(status, common, { source: 'win32', reason, exit_confirmed: true }),
          rows,
          malformed_rows: 0,
          data_lines: rows.length,
        },
        common
      );
    }
  }
  const run = async (source, command, args) =>
    finalizeTableProbe(await runProbeCommand(command, args, { ...common, source }), common);
  const cim = checkDelivery(
    await run('cim', 'powershell', [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      windowsTableScript,
    ]),
    common
  );
  if (
    (cim.status !== 'failure' && cim.reason !== 'command_failed') ||
    cim.reason === 'output_limit' ||
    cim.exit_confirmed === false
  )
    return cim;

  const wmic = checkDelivery(
    await run('wmic', 'wmic', ['process', 'get', 'ProcessId,ParentProcessId,CreationDate']),
    common
  );
  const diagnostic = ({ source, reason, exit_code, error_code }) => ({
    source,
    reason,
    exit_code,
    error_code,
  });
  // 回退无法取表时保留同轮可读的 CIM 行，不能拼接两次采样的父子链。
  if (
    cim.rows.length &&
    !wmic.rows.length &&
    (wmic.status === 'failure' || wmic.status === 'partial') &&
    wmic.exit_confirmed &&
    wmic.reason !== 'output_limit'
  ) {
    return { ...cim, fallback_error: diagnostic(wmic) };
  }
  return { ...wmic, fallback_from: diagnostic(cim) };
}

export async function processTableAsync(options = {}) {
  const opts = normalizeProbeOptions(options);
  const result = checkDelivery(await probeWindowsProcessTable(opts), opts);
  return opts.detailed ? result : readableRows(result);
}

export const windowsProcessTableAsync = processTableAsync;

export function createProcessProbeScheduler({ probe = probeWindowsProcessTable, onResult } = {}) {
  return createProbeQueue(probe, onResult);
}

let inspectionUnavailable = false;

export function isInspectionUnavailable() {
  return inspectionUnavailable;
}

function markInspectionUnavailable() {
  if (!inspectionUnavailable) {
    process.stderr.write(
      'braid warning: process-tree inspection unavailable; ' +
        'run unsandboxed to verify descendant cleanup.\n'
    );
  }
  inspectionUnavailable = true;
  return null;
}

// /proc 的 starttime 相对本次启动单调计时。boot_id 防止重启后复用同一 PID 和 tick。
let bootId;
function linuxStart(pid) {
  try {
    bootId ??= fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    // comm 可以含空格和右括号，最后一个右括号后从第 3 字段开始。
    const ticks = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
    if (bootId && /^\d+$/u.test(ticks)) return `${bootId}:${ticks}`;
  } catch {
    // 进程已退出或 procfs 不可读，回退到 ps 精度。
  }
}

export function processTable() {
  if (process.platform === 'win32') {
    return windowsProcessTable() || markInspectionUnavailable();
  }
  const ps = spawnSync('ps', ['-axo', 'pid=,ppid=,pgid=,lstart='], {
    encoding: 'utf8',
    timeout: 1000,
    windowsHide: true,
    env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
  });
  if (ps.error || ps.status !== 0) {
    return markInspectionUnavailable();
  }
  return (ps.stdout || '')
    .trim()
    .split('\n')
    .flatMap((line) => {
      const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.+)$/.exec(line);
      return match
        ? [
            {
              pid: Number(match[1]),
              parent: Number(match[2]),
              group: Number(match[3]),
              born: match[4].trim(),
              ...(process.platform === 'linux' && { linux_start: linuxStart(Number(match[1])) }),
            },
          ]
        : [];
    });
}

export function parseBorn(born) {
  if (typeof born !== 'string' || !born || born === 'unknown') return null;
  const iso =
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,7}))?(Z|[+-]\d{2}:\d{2})?$/.exec(
      born
    );
  if (iso) {
    const seconds =
      BigInt(Date.UTC(+iso[1], +iso[2] - 1, +iso[3], +iso[4], +iso[5], +iso[6])) / 1000n;
    const ticks = BigInt((iso[7] || '').padEnd(7, '0'));
    const zoneMinutes =
      iso[8] && iso[8] !== 'Z'
        ? (iso[8].startsWith('-') ? -1n : 1n) *
          (BigInt(iso[8].slice(1, 3)) * 60n + BigInt(iso[8].slice(4, 6)))
        : 0n;
    return (seconds - zoneMinutes * 60n) * 10_000_000n + ticks;
  }
  const wmic = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})\.(\d{6})([+-]\d{3})$/.exec(born);
  if (wmic) {
    const seconds =
      BigInt(Date.UTC(+wmic[1], +wmic[2] - 1, +wmic[3], +wmic[4], +wmic[5], +wmic[6])) / 1000n;
    return (seconds - BigInt(wmic[8]) * 60n) * 10_000_000n + BigInt(wmic[7]) * 10n;
  }
  const legacy = Date.parse(born);
  return Number.isNaN(legacy) ? null : BigInt(legacy) * 10_000n;
}

export function bornAfterParent(child, parent) {
  const c = parseBorn(child?.born);
  const p = parseBorn(parent?.born);
  if (c === null || p === null) return true;
  return c >= p;
}

export function tree(pid, rows = processTable()) {
  if (!rows || !pid) return [];
  const root = rows.find((row) => row.pid === pid);
  if (!root) return [];
  const found = new Map([[pid, root]]);
  for (let changed = true; changed;) {
    changed = false;
    for (const row of rows) {
      if (found.has(row.pid) || !found.has(row.parent)) continue;
      if (!bornAfterParent(row, found.get(row.parent))) continue;
      found.set(row.pid, row);
      changed = true;
    }
  }
  return rows.filter((row) => row.pid !== pid && found.has(row.pid));
}

// The identity-only path does not need CIM parentage. StartTime is truncated to CIM's
// microsecond precision so a switch between providers cannot manufacture a reused PID.
function identityTable(pid) {
  if (process.platform !== 'win32') return processTable();
  if (spawnSync === nativeSpawnSync) {
    const native = nativeWindowsProcessRows(pid ?? null, true);
    if (native) return native;
  }
  const script = windowsIdentityScript(pid);
  const res = spawnSync(
    'powershell',
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script],
    {
      ...probeCwd(),
      encoding: 'utf8',
      windowsHide: true,
      timeout: DEFAULT_IDENTITY_PROBE_TIMEOUT_MS,
    }
  );
  if (res.error || res.status !== 0) return null;
  return parseWindowsProcessTable(res.stdout);
}

// A missing PID explicitly requests one batch snapshot for a single read pass.
export async function probeIdentityTable(pid, options = {}) {
  const opts = normalizeProbeOptions(options, DEFAULT_IDENTITY_PROBE_TIMEOUT_MS);
  const common = {
    ...opts,
    purpose: opts.purpose || (pid == null ? 'identity_batch' : 'identity'),
  };
  if (pid != null && (!Number.isSafeInteger(pid) || pid <= 1 || pid > 0xffffffff)) {
    return probeResult('failure', common, { rows: [], reason: 'invalid_pid' });
  }
  if ((opts.platform || process.platform) !== 'win32') {
    const rows = processTable()?.filter((row) => !pid || row.pid === pid);
    return probeResult(!rows ? 'failure' : rows.length ? 'success' : 'partial', common, {
      rows: rows || [],
      source: 'ps',
      reason: rows?.length ? 'completed' : 'identity_unavailable',
    });
  }
  if (!opts.runner && spawn === nativeSpawn && process.platform === 'win32') {
    const pre = checkDelivery({ status: 'success', source: 'win32', exit_confirmed: true }, common);
    if (pre.status !== 'success') return pre;
    const rows = nativeWindowsProcessRows(pid ?? null, true);
    if (rows) {
      const status = rows.length ? 'success' : 'partial';
      const reason = rows.length ? 'completed' : 'identity_unavailable';
      return checkDelivery(
        {
          ...probeResult(status, common, { source: 'win32', reason, exit_confirmed: true }),
          rows,
          malformed_rows: 0,
          data_lines: rows.length,
        },
        common
      );
    }
  }
  const command = await runProbeCommand(
    'powershell',
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', windowsIdentityScript(pid)],
    { ...common, source: 'powershell' }
  );
  const result = finalizeTableProbe(command, common);
  if (pid != null && readableRows(result)) {
    result.rows = result.rows.filter((row) => row.pid === pid);
    if (!result.rows.length && result.status === 'success') {
      return { ...result, status: 'partial', state: 'partial', reason: 'identity_unavailable' };
    }
  }
  return result;
}

export async function identityTableAsync(pid, options = {}) {
  const opts = normalizeProbeOptions(options, DEFAULT_IDENTITY_PROBE_TIMEOUT_MS);
  const result = checkDelivery(await probeIdentityTable(pid, opts), opts);
  return opts.detailed ? result : readableRows(result);
}

function workerStamp(row) {
  return row && identityTicks(row.born) !== null
    ? { pid: row.pid, born: row.born, ...(row.linux_start && { linux_start: row.linux_start }) }
    : null;
}

export function workerIdentity(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return null;
  return workerStamp(indexProcessRows(identityTable(pid)).get(pid));
}

export async function workerIdentityAsync(pid, options = {}) {
  if (pid == null) return null;
  const opts = normalizeProbeOptions(options, DEFAULT_IDENTITY_PROBE_TIMEOUT_MS);
  const result = checkDelivery(await probeIdentityTable(pid, opts), opts);
  const identity = workerStamp(indexProcessRows(readableRows(result)).get(pid));
  return opts.detailed ? { ...result, identity } : identity;
}

export function processIdentity(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return null;
  return indexProcessRows(processTable()).get(pid) || null;
}

export async function processIdentityAsync(pid, options = {}) {
  if (!Number.isInteger(pid) || pid <= 1) return null;
  const opts = normalizeProbeOptions(options);
  const result = checkDelivery(await probeWindowsProcessTable(opts), opts);
  const row = indexProcessRows(readableRows(result)).get(pid) || null;
  return opts.detailed ? { ...result, row } : row;
}

// ps is run with LC_ALL=C, TZ=UTC. Locale-dependent Windows dates have no usable zone.
function identityTicks(value) {
  if (typeof value !== 'string') return null;
  if (/^[A-Z][a-z]{2} [A-Z][a-z]{2} +\d{1,2} \d{2}:\d{2}:\d{2} \d{4}$/.test(value)) {
    return parseBorn(value + ' UTC');
  }
  const wmic = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})\.(\d{6})([+-]\d{3})$/.exec(value);
  const iso =
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,7}))?(Z|[+-]\d{2}:\d{2})$/.exec(
      value
    );
  const m = iso || wmic;
  if (
    !m ||
    +m[2] < 1 ||
    +m[2] > 12 ||
    +m[3] < 1 ||
    +m[3] > new Date(Date.UTC(+m[1], +m[2], 0)).getUTCDate() ||
    +m[4] > 23 ||
    +m[5] > 59 ||
    +m[6] > 59
  )
    return null;
  if (iso && !Number.isFinite(Date.parse(value))) return null;
  return parseBorn(value);
}

export function sameBorn(a, b) {
  const pa = identityTicks(a);
  const pb = identityTicks(b);
  return pa !== null && pb !== null && pa === pb;
}

function checkWorkerPid({ pid, worker_identity: saved, worker_started_at: started }, kill) {
  if (!Number.isInteger(pid) || pid <= 1) return { state: 'unknown', reason: 'startup_pending' };
  try {
    kill(pid, 0);
  } catch (err) {
    if (err?.code === 'ESRCH') return { state: 'exited', reason: 'pid_absent' };
    return {
      state: 'unknown',
      reason: err?.code === 'EPERM' ? 'permission_denied' : 'probe_failed',
    };
  }
  if (!saved && !started) return { state: 'unknown', reason: 'startup_pending' };
  if (saved && saved.pid !== pid) return { state: 'unknown', reason: 'inconsistent_pid' };
  return null;
}

function compareWorker(
  { pid, worker_identity: saved, worker_started_at: started },
  current,
  selfRow
) {
  const unknown = (reason) => ({ state: 'unknown', reason });
  if (!current || current.pid !== pid) return unknown('identity_unavailable');
  if (saved?.linux_start && current.linux_start)
    return saved.linux_start === current.linux_start
      ? { state: 'matched', reason: 'creation_time_matches' }
      : { state: 'reused', reason: 'creation_time_changed' };
  const actual = identityTicks(current.born);
  if (actual === null) return unknown('creation_time_unavailable');
  const expected = identityTicks(saved?.born);
  if (expected === null) {
    const confirmed = identityTicks(started);
    // A confirmed start is an upper bound, never positive identity evidence.
    const birth = birthWindow(current, selfRow);
    if (
      confirmed !== null &&
      birth.ms > Number(confirmed / 10_000n) + Math.max(1000, birth.tolerance)
    )
      return { state: 'reused', reason: 'created_after_start' };
    return unknown('missing_identity');
  }
  if (actual === expected) return { state: 'matched', reason: 'creation_time_matches' };
  if (
    /^[A-Z]/u.test(current.born) &&
    (actual - expected === 10_000_000n || expected - actual === 10_000_000n)
  )
    return unknown('ambiguous_precision');
  // Different timestamp resolutions may describe the very same process.
  const precision = (value) => 10n ** BigInt(7 - (/[.]([0-9]+)/.exec(value)?.[1].length || 0));
  if (actual < expected + precision(saved.born) && expected < actual + precision(current.born))
    return unknown('ambiguous_precision');
  return { state: 'reused', reason: 'creation_time_changed' };
}

// One lazy snapshot per read pass. A missing row alone never proves exit: tables can be partial.
export function createWorkerProbe({
  table = identityTable,
  getProcessIdentity,
  kill = process.kill,
  now = Date.now,
} = {}) {
  let rows;
  return (job) => {
    const check = checkWorkerPid(job, kill);
    let current;
    if (!check) {
      try {
        if (getProcessIdentity) current = getProcessIdentity(job.pid);
        else {
          if (rows === undefined) rows = indexProcessRows(table());
          current = rows?.get(job.pid);
        }
      } catch {
        rows = null;
      }
    }
    return {
      ...(check || compareWorker(job, current, rows?.get(process.pid))),
      checked_at: new Date(now()).toISOString(),
    };
  };
}

export const DEFAULT_EXIT_WAIT_RECHECK_MS = process.platform === 'win32' ? 5_000 : 1_000;

let pendingReadTable;

// 只用于可重读的同步查询。已结束的任务和本地 PID 检查都不需要启动 PowerShell。
// 首次需要身份表时暂停查询，异步取表后重读状态。只合并并发读取，不缓存已完成的快照。
export async function readWithWorkerProbe(read) {
  if (process.platform !== 'win32') return read(createWorkerProbe());
  const needTable = Symbol('identity table');
  try {
    return read((job) => {
      const check = checkWorkerPid(job, process.kill);
      if (!check) throw needTable;
      return { ...check, checked_at: new Date().toISOString() };
    });
  } catch (error) {
    if (error !== needTable) throw error;
  }
  pendingReadTable ??= identityTableAsync()
    .catch(() => null)
    .finally(() => {
      pendingReadTable = null;
    });
  const rows = await pendingReadTable;
  return read(createWorkerProbe({ table: () => rows }));
}

function needsIdentityLookup(job, kill) {
  if (!job) return false;
  if (checkWorkerPid(job, kill) === null) return true;
  if (
    job.target_pid &&
    checkWorkerPid(
      {
        pid: job.target_pid,
        worker_identity: job.target_identity,
        worker_started_at: job.execution_started_at,
      },
      kill
    ) === null
  )
    return true;
  return false;
}

// 供异步取消/纠偏等待循环按节流窗口非阻塞刷新进程表，同时保持每次 kill(pid, 0) 即时感知退出。
export function createAsyncExitProbe(opts = {}) {
  const {
    probe,
    table,
    getProcessIdentity,
    kill = process.kill,
    now = Date.now,
    recheckMs = DEFAULT_EXIT_WAIT_RECHECK_MS,
    tableAsync = identityTableAsync,
  } = opts || {};
  const custom = Boolean(probe || table || getProcessIdentity);
  const interval = Number.isFinite(recheckMs)
    ? Math.max(0, recheckMs)
    : DEFAULT_EXIT_WAIT_RECHECK_MS;
  let cachedRows;
  let fetchedAt = -Infinity;

  return {
    async next({ jobs = null, fresh = false, deadlineAt } = {}) {
      if (probe) return probe;
      if (custom) return createWorkerProbe({ table, getProcessIdentity, kill, now });
      if (Array.isArray(jobs) && !jobs.some((job) => needsIdentityLookup(job, kill))) {
        return createWorkerProbe({ table: () => null, kill, now });
      }
      const ts = now();
      if (fresh || cachedRows === undefined || ts - fetchedAt >= interval) {
        try {
          const rows = await tableAsync(undefined, {
            now,
            ...(Number.isFinite(deadlineAt) ? { deadlineAt } : {}),
          });
          cachedRows = Array.isArray(rows) ? rows : null;
        } catch {
          cachedRows = null;
        }
        fetchedAt = cachedRows ? now() : -Infinity;
      }
      const snapshot = cachedRows;
      return createWorkerProbe({ table: () => snapshot, kill, now });
    },
  };
}

export function createWorkerProbeAsync({
  table = identityTableAsync,
  getProcessIdentity,
  isPidAlive,
  kill = process.kill,
  now = Date.now,
  ...options
} = {}) {
  let snapshot;
  const invalidated = () =>
    options.signal?.aborted || (Number.isFinite(options.deadlineAt) && now() >= options.deadlineAt);
  const checkPid = isPidAlive
    ? (pid) => {
        if (!isPidAlive(pid)) throw Object.assign(new Error('pid absent'), { code: 'ESRCH' });
      }
    : kill;
  return async (job) => {
    const check = invalidated()
      ? { state: 'unknown', reason: 'identity_unavailable' }
      : checkWorkerPid(job, checkPid);
    let current, selfRow;
    if (!check) {
      try {
        if (getProcessIdentity) current = await getProcessIdentity(job.pid, { ...options, now });
        else {
          snapshot ??= Promise.resolve()
            .then(() => table(undefined, { ...options, now }))
            .then((result) => indexProcessRows(readableRows(result)));
          const rows = await snapshot;
          current = rows.get(job.pid);
          selfRow = rows.get(process.pid);
        }
        if (invalidated()) current = null;
      } catch {
        current = null;
      }
    }
    return {
      ...(check || compareWorker(job, current, selfRow)),
      checked_at: new Date(now()).toISOString(),
    };
  };
}

export function isProcessIdentityAlive(
  pid,
  identity = null,
  { isPidAlive = pidAliveFast, getProcessIdentity = workerIdentity, checkIdentity = true } = {}
) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  if (!isPidAlive(pid)) return false;
  if (!checkIdentity || !identity?.born) return true;
  const check = createWorkerProbe({ getProcessIdentity, kill: () => {} });
  return check({ pid, worker_identity: identity }).state !== 'reused';
}

export async function isProcessIdentityAliveAsync(
  pid,
  identity = null,
  {
    isPidAlive = pidAliveFast,
    getProcessIdentity = workerIdentityAsync,
    checkIdentity = true,
    signal,
    deadlineAt,
    now = Date.now,
  } = {}
) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  if (!isPidAlive(pid)) return false;
  if (!checkIdentity || !identity?.born) return true;
  const check = createWorkerProbeAsync({
    getProcessIdentity,
    isPidAlive: () => true,
    signal,
    deadlineAt,
    now,
  });
  return (await check({ pid, worker_identity: identity })).state !== 'reused';
}

export function matchesProcessIdentity(rows, identity) {
  return Boolean(
    identity && sameBorn(indexProcessRows(rows).get(identity.pid)?.born, identity.born)
  );
}

function adoptDescendants(children, rows, excluded) {
  if (!rows) return;
  for (let changed = true; changed;) {
    changed = false;
    for (const row of rows) {
      if (
        !Number.isSafeInteger(row.pid) ||
        row.pid <= 1 ||
        row.pid === process.pid ||
        children.has(row.pid) ||
        excluded?.has(row.pid)
      )
        continue;
      const parent = children.get(row.parent);
      if (!parent) continue;
      // children 中只有本轮复核通过的行，父子创建时间统一按 UTC 比较。
      const born = identityTicks(row.born);
      if (born === null || born < identityTicks(parent.born)) continue;
      children.set(row.pid, row);
      changed = true;
    }
  }
}

export function verifiedDescendants(root, rows) {
  const current = indexProcessRows(rows);
  if (!root || !sameBorn(current.get(root.pid)?.born, root.born)) return [];
  const children = new Map([[root.pid, root]]);
  adoptDescendants(children, [...current.values()].filter(Boolean));
  children.delete(root.pid);
  return [...children.values()];
}

function pidAliveFast(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function birthWindow(row, selfRow = null) {
  const born = identityTicks(row?.born);
  if (born === null) return null;
  const ms = Number(born / 10_000n);
  if (!/^[A-Z]/.test(row.born)) {
    // Windows 的系统时钟可能落后一个时钟周期，保持 16ms 精确窗口。
    return { born, ms, tolerance: 16, selfBorn: null };
  }
  const selfBorn = selfRow ? identityTicks(selfRow.born) : null;
  if (selfBorn !== null) {
    const selfStartedAt = Date.now() - Math.round(process.uptime() * 1000);
    const vmOffset = Number(selfBorn / 10_000n) - selfStartedAt;
    return { born, ms: ms - vmOffset, tolerance: 3000, selfBorn };
  }
  return { born, ms, tolerance: 5000, selfBorn: null };
}

function startedHere(row, startedAt, spawnedAt, selfRow = null) {
  if (row?.parent !== process.pid) return false;
  const birth = birthWindow(row, selfRow);
  if (!birth) return false;
  // 同核 ps 时钟下，直接子进程不可能早于当前父进程启动。
  if (birth.selfBorn !== null && birth.born < birth.selfBorn) return false;
  return birth.ms >= startedAt - birth.tolerance && birth.ms <= spawnedAt + birth.tolerance;
}

function bornBeforeStart(row, startedAt, selfRow = null) {
  if (!Number.isFinite(startedAt)) return false;
  const birth = birthWindow(row, selfRow);
  if (!birth) return false;
  if (birth.selfBorn !== null && birth.born < birth.selfBorn) return true;
  return birth.ms < startedAt - birth.tolerance;
}

function bornAfterWindow(row, limitAt, selfRow = null) {
  if (!Number.isFinite(limitAt)) return false;
  const birth = birthWindow(row, selfRow);
  return birth ? birth.ms > limitAt + birth.tolerance : false;
}

function absent(pid) {
  try {
    process.kill(pid, 0);
  } catch (err) {
    return err?.code === 'ESRCH';
  }
  return false;
}

// 每个执行独占一份归属记录。历史记录只能用于比对，每次发信号都要重新生成 verified。
export function createExecutionTree({ child, startedAt, spawnedAt, root = null, known = [] }) {
  const members = new Map();
  const retired = new Set();
  const candidates = new Set();
  const rootPid = child?.pid ?? root?.pid;
  const childRunning = () =>
    Number.isSafeInteger(rootPid) &&
    rootPid > 1 &&
    rootPid !== process.pid &&
    child?.pid === rootPid &&
    child.exitCode === null &&
    child.signalCode === null;
  let exitedAt = null;
  const noteExit = () => {
    if (child && !childRunning()) exitedAt ??= Date.now();
  };
  if (childRunning()) {
    child?.once?.('exit', () => {
      exitedAt ??= Date.now();
    });
  } else {
    noteExit();
  }
  const remember = (row) => {
    if (Number.isSafeInteger(row?.pid) && row.pid > 1 && row.pid !== process.pid)
      members.set(row.pid, { ...row });
  };
  for (const row of known) remember(row);
  if (root) remember(root);

  function retire(pid) {
    members.delete(pid);
    retired.add(pid);
  }

  function sample(rows) {
    const current = indexProcessRows(rows);
    if (!root && childRunning()) {
      const row = current.get(rootPid);
      if (startedHere(row, startedAt, spawnedAt, current.get(process.pid))) {
        root = { ...row };
        remember(root);
      }
    }

    const verified = new Map();
    for (const [pid, saved] of members) {
      const row = current.get(pid);
      const { state } = compareWorker({ pid, worker_identity: saved }, row);
      if (state === 'reused') retire(pid);
      if (child && pid === rootPid && (!childRunning() || row?.parent !== process.pid)) continue;
      if (state === 'matched') verified.set(pid, saved);
    }
    // 不让已复用、精度有歧义或本轮缺行的 PID 经父子关系重新加入。
    const blocked = new Set([...retired, ...members.keys(), rootPid]);
    const unique = [...current.values()].filter(Boolean);
    adoptDescendants(verified, unique, blocked);
    for (const row of verified.values()) {
      if (!members.has(row.pid)) remember(row);
    }
    const selfRow = current.get(process.pid);
    const live = childRunning();
    if (child && !live) noteExit();
    const rootRow = !live && child ? current.get(rootPid) : null;
    const recycledRootBorn =
      rootRow && bornAfterWindow(rootRow, spawnedAt, selfRow) ? identityTicks(rootRow.born) : null;
    // 父 PID 只能产生待查候选。补查时缺行不等于退出，候选也不能成为扩展子树的依据。
    for (const row of rows) {
      if (
        !Number.isSafeInteger(row.pid) ||
        row.pid <= 1 ||
        row.pid === process.pid ||
        members.has(row.pid) ||
        retired.has(row.pid) ||
        retired.has(row.parent)
      )
        continue;
      const parent = members.get(row.parent);
      if (!parent && !(child && row.parent === rootPid)) continue;
      const born = identityTicks(row.born);
      const uniqueRow = current.get(row.pid);
      if (parent) {
        const parentBorn = identityTicks(parent.born);
        if (uniqueRow && born !== null && parentBorn !== null && born < parentBorn) continue;
      } else if (uniqueRow && born !== null) {
        // 未捕获 root 时排除启动前残留死 PPID 孤儿与退出后复用 rootPid 的子进程。
        if (bornBeforeStart(row, startedAt, selfRow)) continue;
        if (!live) {
          if (bornAfterWindow(row, exitedAt, selfRow)) continue;
          if (recycledRootBorn !== null && born >= recycledRootBorn) continue;
        }
      }
      candidates.add(row.pid);
    }
    for (const pid of candidates) {
      if (members.has(pid) || retired.has(pid) || (!current.has(pid) && absent(pid)))
        candidates.delete(pid);
    }
    return { verified, uncertain: candidates.size > 0 };
  }

  function pending(verified) {
    let waiting = childRunning();
    let missing = false;
    for (const pid of members.keys()) {
      if (child && pid === rootPid) continue;
      if (absent(pid)) retire(pid);
      else if (verified.has(pid)) waiting = true;
      else missing = true;
    }
    return { waiting, missing };
  }

  async function waitForExit(verified, until) {
    for (;;) {
      const { waiting, missing } = pending(verified);
      if (!waiting && !missing) return true;
      const left = until - Date.now();
      if (left <= 0) return false;
      await new Promise((resolve) => setTimeout(resolve, Math.min(25, left)));
      // 只剩待核验 PID 时直接取下一张新表，不能凭 kill(pid, 0) 等足整段宽限。
      if (!waiting) return false;
    }
  }

  async function cleanup(table, deadlineAt, { graceMs = 500, fallbackSignal = 'SIGKILL' } = {}) {
    noteExit();
    const sent = new Map();
    const retryWait = () =>
      new Promise((resolve) =>
        setTimeout(resolve, Math.min(50, Math.max(0, deadlineAt - Date.now())))
      );
    const signal = (pid, kind) => {
      if (sent.get(pid) === kind || sent.get(pid) === 'SIGKILL') return;
      sent.set(pid, kind);
      try {
        if (child && pid === rootPid) {
          if (childRunning()) child.kill(kind);
        } else process.kill(pid, kind);
      } catch {
        // 发信号的返回值不是退出证据，下面统一复核。
      }
    };

    let reason = null;
    // 首轮、缺行补查和升级复核共用截止时间。每次只消费这一轮的新表。
    for (let pass = 0; pass < 3 && Date.now() < deadlineAt; pass++) {
      let result;
      try {
        result = await table({ priority: 'cleanup', purpose: 'cleanup', deadlineAt });
      } catch {
        reason = 'inspection_unavailable';
        break;
      }
      if (Date.now() >= deadlineAt) break;
      const rows = readableRows(result);
      if (
        !Array.isArray(rows) ||
        result.exit_confirmed === false ||
        (result.purpose && result.purpose !== 'cleanup')
      ) {
        reason = result?.reason || 'inspection_unavailable';
        break;
      }
      // 短任务可能先于首次采样退出。退出事件和无遗留候选的新表可以确认已知范围，
      // 此时仍然不登记目标身份，也不根据复用的 PID 收养后代。
      const { verified, uncertain } = sample(rows);
      // 父进程一旦退出，就无法再靠父 PID 核实新分支。先给缺行或缺创建时间的候选一次补查。
      if (pass === 0 && uncertain && childRunning() && deadlineAt - Date.now() > graceMs) {
        await new Promise((resolve) => setTimeout(resolve, Math.min(25, graceMs)));
        continue;
      }
      const incomplete =
        !rows.length ||
        (result.status === 'partial' && result.reason !== 'creation_time_unavailable');
      if (reason === 'target_identity_unknown' && verified.has(rootPid)) reason = null;
      if (reason === 'descendant_identity_unknown' && !uncertain) reason = null;
      if (incomplete && !reason) reason = 'incomplete_snapshot';
      if (!incomplete && reason === 'incomplete_snapshot') reason = null;
      if ((!child && !root) || (childRunning() && !verified.has(rootPid)))
        reason = 'target_identity_unknown';
      if (uncertain) reason ||= 'descendant_identity_unknown';
      for (const pid of [...verified.keys()].reverse()) {
        if (child && pid === rootPid) continue;
        if (Date.now() >= deadlineAt) break;
        signal(pid, sent.has(pid) ? 'SIGKILL' : 'SIGTERM');
      }
      if (childRunning()) signal(rootPid, sent.has(rootPid) ? 'SIGKILL' : 'SIGTERM');
      const exited = await waitForExit(verified, Math.min(deadlineAt, Date.now() + graceMs));
      if (Date.now() >= deadlineAt) break;
      if (exited) {
        if (
          (reason === 'descendant_identity_unknown' || reason === 'incomplete_snapshot') &&
          pass < 2 &&
          Date.now() < deadlineAt
        ) {
          await retryWait();
          continue;
        }
        return reason ? { confirmed: false, reason } : { confirmed: true };
      }
    }
    // 取表失败或预算耗尽仍可操作本轮持有的直接子进程句柄，不能借此扩大信号范围。
    if (childRunning() && sent.get(rootPid) !== 'SIGKILL') {
      signal(rootPid, sent.has(rootPid) ? 'SIGKILL' : fallbackSignal);
      await waitForExit(new Map(), Math.min(deadlineAt, Date.now() + graceMs));
    }
    return {
      confirmed: false,
      reason: Date.now() >= deadlineAt ? 'cleanup_timeout' : reason || 'exit_unconfirmed',
    };
  }

  let stopping;
  return {
    sample(rows) {
      if (!stopping) return sample(rows);
    },
    stop(table = probeWindowsProcessTable, deadlineAt = probeDeadline({}), options) {
      if (stopping) return stopping;
      // 流式任务沿用本轮队列。独立清理和前台 ask 的同步替身也要受同一个截止时间约束。
      const owned = typeof table === 'function';
      const scheduler = owned ? createProcessProbeScheduler({ probe: table }) : table;
      stopping = Promise.resolve()
        .then(() => cleanup(scheduler.request, deadlineAt, options))
        .finally(() => {
          if (owned) scheduler.dispose();
        });
      return stopping;
    },
    getRoot: () => root,
    getKnown: () => [...members.values()].filter((row) => row.pid !== rootPid),
  };
}

export async function stopExecution(
  root,
  known = [],
  table = probeWindowsProcessTable,
  graceMs = 500,
  deadlineAt = probeDeadline({})
) {
  if (!root && !known.length) return false;
  const tree = createExecutionTree({ root, known });
  return (await tree.stop(table, deadlineAt, { graceMs })).confirmed;
}

import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const launcher = fileURLToPath(new URL('./win-job-launcher.mjs', import.meta.url));
const KILL_ON_JOB_CLOSE = 0x2000;
const PROCESS_SET_QUOTA_TERMINATE_QUERY = 0x0100 | 0x0001 | 0x1000;

function openKernel() {
  const ffi = process.getBuiltinModule?.('node:ffi');
  if (!ffi) return null;
  const ptr = 'pointer';
  const int = 'int32';
  const uint = 'uint32';
  const buf = 'buffer';
  const fn = (type, ...args) => ({ return: type, arguments: args });
  return ffi.dlopen('kernel32.dll', {
    CreateJobObjectW: fn(ptr, ptr, ptr),
    SetInformationJobObject: fn(int, ptr, int, buf, uint),
    QueryInformationJobObject: fn(int, ptr, int, buf, uint, ptr),
    AssignProcessToJobObject: fn(int, ptr, ptr),
    TerminateJobObject: fn(int, ptr, uint),
    OpenProcess: fn(ptr, uint, int, uint),
    GetProcessTimes: fn(int, ptr, buf, buf, buf, buf),
    CloseHandle: fn(int, ptr),
  });
}

function creationTime(api, handle) {
  const created = Buffer.alloc(8);
  const other = Buffer.alloc(24);
  if (!api.GetProcessTimes(handle, created, other, other.subarray(8), other.subarray(16)))
    return null;
  // Match the six fractional digits used by the Windows identity probe.
  const micros = created.readBigUInt64LE() / 10n - 11644473600000000n;
  const iso = new Date(Number(micros / 1000n)).toISOString();
  return iso.slice(0, -1) + String(micros % 1000n).padStart(3, '0') + 'Z';
}

// The challenge is sent *after* OpenProcess. A reused PID cannot answer over this child's IPC.
function ready(child, signal) {
  return new Promise((resolve) => {
    const fail = () => finish(false);
    const reply = (message) => finish(message === 'ready');
    const timer = setTimeout(fail, 2000);
    function finish(ok) {
      clearTimeout(timer);
      child.off('message', reply);
      child.off('exit', fail);
      child.off('error', fail);
      signal.removeEventListener('abort', fail);
      resolve(ok);
    }
    child.once('message', reply);
    child.once('exit', fail);
    child.once('error', fail);
    signal.addEventListener('abort', fail, { once: true });
    child.send('prepare', (err) => {
      if (err) fail();
    });
  });
}

// Only the worker holds the unnamed, non-inheritable job handle. No breakaway flags: even
// detached grandchildren die on worker exit. Older Node / restricted hosts use the sampler.
export async function prepareWindowsJob({ cwd, signal, stdinText }) {
  if (process.platform !== 'win32' || process.arch !== 'x64' || signal.aborted) return null;
  let kernel, api, job, child, handle;
  let assigned = false;
  function dispose() {
    if (job) api.CloseHandle(job);
    job = null;
    kernel?.lib.close();
    kernel = null;
  }
  try {
    kernel = openKernel();
    if (!kernel) return null;
    api = kernel.functions;
    job = api.CreateJobObjectW(0n, 0n);
    // x64 JOBOBJECT_EXTENDED_LIMIT_INFORMATION, BasicLimitInformation.LimitFlags.
    const limits = Buffer.alloc(144);
    limits.writeUInt32LE(KILL_ON_JOB_CLOSE, 16);
    if (!job || !api.SetInformationJobObject(job, 9, limits, limits.length)) return null;
    child = spawn(process.execPath, [launcher], {
      cwd,
      windowsHide: true,
      env: { ...process.env, NODE_OPTIONS: '' },
      stdio: [stdinText != null ? 'pipe' : 'ignore', 'pipe', 'pipe', 'ipc'],
    });
    child.on('error', () => {});
    if (!child.pid) return null;
    handle = api.OpenProcess(PROCESS_SET_QUOTA_TERMINATE_QUERY, 0, child.pid);
    if (!handle || !(await ready(child, signal)) || signal.aborted) return null;
    const born = creationTime(api, handle);
    if (!born || !api.AssignProcessToJobObject(job, handle)) return null;
    assigned = true;
    const activeProcesses = () => {
      const info = Buffer.alloc(48); // JOBOBJECT_BASIC_ACCOUNTING_INFORMATION
      if (!api.QueryInformationJobObject(job, 1, info, info.length, 0n)) return null;
      return info.readUInt32LE(40);
    };
    return {
      child,
      identity: { pid: child.pid, parent: process.pid, born },
      descendantCount() {
        const count = activeProcesses();
        // Neither the gate nor the harness itself is a descendant of the harness.
        return count === null ? undefined : Math.max(0, count - 2);
      },
      launch({ binary, args, env = process.env, windowsVerbatimArguments = false }) {
        child.once('message', ({ code, message }) => {
          child.emit('error', Object.assign(new Error(message), { code }));
        });
        child.send({ binary, args, env, windowsVerbatimArguments }, (err) => {
          if (err) child.emit('error', err);
        });
      },
      async stop(deadlineAt) {
        // Termination is asynchronous. Only ActiveProcesses == 0 confirms containment cleanup.
        if (!api.TerminateJobObject(job, 1)) return false;
        for (;;) {
          const count = activeProcesses();
          if (count === null) return false;
          if (!count) return true;
          const remaining = deadlineAt - Date.now();
          if (remaining <= 0) return false;
          await delay(Math.min(20, remaining));
        }
      },
      dispose,
    };
  } catch {
    return null;
  } finally {
    if (handle) api.CloseHandle(handle);
    if (!assigned) {
      child?.kill();
      dispose();
    }
  }
}

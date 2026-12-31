//! Track W: no launch outside the Job, no PID-based termination, no retry via a shell.
use super::{CleanupEvidence, ProcessIdentity, SpawnSpec, StdinMode};
use std::collections::BTreeMap;
use std::ffi::OsStr;
use std::fs::File;
use std::io::{self, PipeReader, PipeWriter};
use std::os::windows::ffi::OsStrExt;
use std::os::windows::io::OwnedHandle;
use std::process::ExitStatus;
use std::time::{Duration, Instant};

pub(super) use ffi::{probe, probe_born, snapshot};
pub(super) const METHOD: &str = "win_job";

fn wide(value: &OsStr) -> io::Result<Vec<u16>> {
    let mut units: Vec<_> = value.encode_wide().collect();
    if units.contains(&0) {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    units.push(0);
    Ok(units)
}

fn environment(spec: &SpawnSpec) -> Vec<u16> {
    // Fold only keys for replacement and ordering. Pass inherited values through as UTF-16.
    let mut vars: BTreeMap<_, _> = std::env::vars_os()
        .map(|(k, v)| (k.to_string_lossy().to_uppercase(), (k, v)))
        .collect();
    for key in &spec.env_remove {
        vars.remove(&key.to_uppercase());
    }
    for (key, value) in &spec.env_overrides {
        vars.insert(key.to_uppercase(), (key.into(), value.into()));
    }
    let mut block = Vec::new();
    for (k, v) in vars.into_values() {
        block.extend(k.encode_wide());
        block.push(b'=' as u16);
        block.extend(v.encode_wide());
        block.push(0);
    }
    if block.is_empty() {
        block.push(0);
    }
    block.push(0);
    block
}

// Double backslashes before delimiters. Paired quotes keep cmd metacharacters quoted.
fn quote(value: &str, batch: bool) -> io::Result<String> {
    if batch && value.contains(['%', '\n', '\r']) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "unsupported batch expansion or newline",
        ));
    }
    let mut out = String::from("\"");
    let mut slashes = 0;
    for ch in value.chars() {
        if ch == '"' {
            out.extend(std::iter::repeat_n('\\', slashes));
            out.push(if batch { '"' } else { '\\' });
        }
        out.push(ch);
        slashes = if ch == '\\' { slashes + 1 } else { 0 };
    }
    out.extend(std::iter::repeat_n('\\', slashes));
    out.push('"');
    Ok(out)
}

fn command(spec: &SpawnSpec) -> io::Result<(String, String)> {
    let binary = spec.program.to_str().ok_or(io::ErrorKind::InvalidInput)?;
    if binary.contains(['"', '\0']) {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    let ext = spec
        .program
        .extension()
        .and_then(OsStr::to_str)
        .unwrap_or_default();
    let batch = ext.eq_ignore_ascii_case("cmd") || ext.eq_ignore_ascii_case("bat");
    let mut line = quote(binary, batch)?;
    for arg in &spec.args {
        line.push(' ');
        line.push_str(&quote(arg, batch)?);
    }
    if batch {
        let cmd = ffi::cmd_exe()?;
        let line = format!(r#""{cmd}" /d /s /v:off /c "{line}""#);
        if line.encode_utf16().count() > 8191 {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        Ok((cmd, line))
    } else {
        Ok((binary.into(), line))
    }
}

pub(super) struct Process {
    job: ffi::Job,
    root: OwnedHandle,
    thread: Option<OwnedHandle>,
    pub(super) fail_query: bool,
}

impl Process {
    pub(super) fn suspend(
        spec: &SpawnSpec,
        input: PipeReader,
        out: Option<PipeWriter>,
        err: Option<PipeWriter>,
    ) -> io::Result<(Self, ProcessIdentity)> {
        if !cfg!(target_arch = "x86_64") {
            return Err(io::ErrorKind::Unsupported.into());
        }
        let (app, line) = command(spec)?;
        let input = match spec.stdin_mode {
            StdinMode::Null => File::open("NUL")?.into(),
            StdinMode::Piped => input.into(),
        };
        let output = |pipe: Option<PipeWriter>| match pipe {
            Some(writer) => Ok(writer.into()),
            None => File::create("NUL").map(OwnedHandle::from),
        };
        let handles = [input, output(out)?, output(err)?];
        let job = ffi::Job::new()?;
        let (root, thread, pid) = job.create(spec, &app, &line, handles)?;
        let identity = ffi::identity(pid, &root)?;
        Ok((
            Self {
                job,
                root,
                thread: Some(thread),
                fail_query: false,
            },
            identity,
        ))
    }

    pub(super) fn reject(&self) {
        let _ = self.job.terminate();
    }

    pub(super) fn stop(&self, timeout: Duration) -> CleanupEvidence {
        let start = Instant::now();
        let mut remaining = Vec::new();
        if self.job.terminate().is_ok() {
            while let Ok(members) = self.job.members(self.fail_query) {
                if members.is_empty() && matches!(self.try_wait(), Ok(Some(_))) {
                    return CleanupEvidence::new(None, members);
                }
                remaining = members;
                let left = timeout.saturating_sub(start.elapsed());
                if left.is_zero() {
                    break;
                }
                std::thread::sleep(Duration::from_millis(20).min(left));
            }
        }
        CleanupEvidence::new(Some("job_exit_unconfirmed"), remaining)
    }

    pub(super) fn resume(&mut self, _: &mut PipeWriter) -> io::Result<()> {
        ffi::resume(self.thread.take().expect("suspended primary thread"))
    }

    pub(super) fn try_wait(&self) -> io::Result<Option<ExitStatus>> {
        ffi::wait(&self.root, 0)
    }

    pub(super) fn wait_exit(&self) -> io::Result<ExitStatus> {
        ffi::wait(&self.root, u32::MAX)?.ok_or_else(|| io::ErrorKind::TimedOut.into())
    }
}

// The only unsafe code in process/. No raw pointer or unowned handle escapes this adapter.
#[allow(unsafe_code)]
mod ffi {
    use super::{ProcessIdentity, SpawnSpec, environment, wide};
    use std::io;
    use std::mem::{size_of, size_of_val, zeroed};
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle, RawHandle as Handle};
    use std::os::windows::process::ExitStatusExt;
    use std::process::ExitStatus;
    use std::ptr::{null, null_mut};

    const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: u32 = 0x2000;
    const EXTENDED_LIMIT_INFORMATION: u32 = 9;
    const BASIC_PROCESS_ID_LIST: u32 = 3;
    const CREATE_SUSPENDED: u32 = 4;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    const CREATE_UNICODE_ENVIRONMENT: u32 = 0x400;
    const EXTENDED_STARTUPINFO_PRESENT: u32 = 0x0008_0000;
    const STARTF_USESTDHANDLES: u32 = 0x100;
    const STARTF_USESHOWWINDOW: u32 = 1;
    const PROC_THREAD_ATTRIBUTE_HANDLE_LIST: usize = 0x20002;
    const PROC_THREAD_ATTRIBUTE_JOB_LIST: usize = 0x2000d;
    const TH32CS_SNAPPROCESS: u32 = 0x0000_0002;
    const INVALID_HANDLE_VALUE: isize = -1;

    #[repr(C)]
    struct ProcessEntry32W {
        size: u32,
        usage: u32,
        pid: u32,
        default_heap_id: usize,
        module_id: u32,
        threads: u32,
        parent_pid: u32,
        pri_class_base: i32,
        flags: u32,
        exe_file: [u16; 260],
    }

    #[cfg(target_arch = "x86_64")]
    const _: () = assert!(size_of::<ProcessEntry32W>() == 568);

    #[repr(C)]
    struct StartupInfoEx {
        size: u32,
        reserved: *mut u16,
        desktop: *mut u16,
        title: *mut u16,
        position_size_chars_fill: [u32; 7],
        flags: u32,
        show: u16,
        reserved_size: u16,
        reserved_data: *mut u8,
        stdio: [Handle; 3],
        attributes: Handle,
    }

    #[repr(C)]
    struct ProcessInfo {
        process: Handle,
        thread: Handle,
        pid: u32,
        tid: u32,
    }

    #[repr(C)]
    struct ProcessIds {
        assigned: u32,
        listed: u32,
        ids: [usize; 256],
    }

    #[cfg(target_arch = "x86_64")]
    const _: () = assert!(size_of::<StartupInfoEx>() == 112 && size_of::<ProcessInfo>() == 24);

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn CreateJobObjectW(security: Handle, name: *const u16) -> Handle;
        fn SetInformationJobObject(job: Handle, class: u32, data: Handle, len: u32) -> i32;
        fn QueryInformationJobObject(
            job: Handle,
            class: u32,
            data: *mut ProcessIds,
            len: u32,
            written: *mut u32,
        ) -> i32;
        fn TerminateJobObject(job: Handle, code: u32) -> i32;
        fn InitializeProcThreadAttributeList(
            list: Handle,
            count: u32,
            flags: u32,
            size: *mut usize,
        ) -> i32;
        fn UpdateProcThreadAttribute(
            list: Handle,
            flags: u32,
            key: usize,
            data: *const Handle,
            size: usize,
            old: Handle,
            len: *mut usize,
        ) -> i32;
        fn DeleteProcThreadAttributeList(list: Handle);
        fn SetHandleInformation(handle: Handle, mask: u32, flags: u32) -> i32;
        fn CreateProcessW(
            app: *const u16,
            line: *mut u16,
            process_security: Handle,
            thread_security: Handle,
            inherit: i32,
            flags: u32,
            env: Handle,
            cwd: *const u16,
            startup: *mut StartupInfoEx,
            info: *mut ProcessInfo,
        ) -> i32;
        fn OpenProcess(access: u32, inherit: i32, pid: u32) -> isize;
        fn GetProcessTimes(
            process: Handle,
            creation: *mut u64,
            exit: *mut u64,
            kernel: *mut u64,
            user: *mut u64,
        ) -> i32;
        fn FileTimeToSystemTime(time: *const u64, utc: *mut [u16; 8]) -> i32;
        fn ResumeThread(thread: Handle) -> u32;
        fn WaitForSingleObject(handle: Handle, millis: u32) -> u32;
        fn GetExitCodeProcess(process: isize, code: *mut u32) -> i32;
        fn GetSystemDirectoryW(buffer: *mut u16, len: u32) -> u32;
        fn CreateToolhelp32Snapshot(flags: u32, pid: u32) -> isize;
        fn Process32FirstW(snapshot: Handle, entry: *mut ProcessEntry32W) -> i32;
        fn Process32NextW(snapshot: Handle, entry: *mut ProcessEntry32W) -> i32;
    }

    fn check(ok: i32) -> io::Result<()> {
        if ok == 0 {
            Err(io::Error::last_os_error())
        } else {
            Ok(())
        }
    }

    pub(super) fn cmd_exe() -> io::Result<String> {
        let mut dir = [0; 32768];
        // SAFETY: size in UTF-16 units including space for the terminator.
        let len = unsafe { GetSystemDirectoryW(dir.as_mut_ptr(), dir.len() as u32) } as usize;
        if len == 0 || len >= dir.len() {
            return Err(io::Error::last_os_error());
        }
        let dir = String::from_utf16(&dir[..len]).map_err(io::Error::other)?;
        Ok(format!(r"{dir}\cmd.exe"))
    }

    pub(super) struct Job(OwnedHandle);

    impl Job {
        pub(super) fn new() -> io::Result<Self> {
            // SAFETY: unnamed, non-inheritable job. The owned handle closes on every error path.
            unsafe {
                let handle = CreateJobObjectW(null_mut(), null());
                if handle.is_null() {
                    return Err(io::Error::last_os_error());
                }
                let job = Self(OwnedHandle::from_raw_handle(handle));
                // x64 JOBOBJECT_EXTENDED_LIMIT_INFORMATION: 144 bytes, LimitFlags at byte 16.
                let mut limits = [0u64; 18];
                limits[2] = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE.into();
                check(SetInformationJobObject(
                    handle,
                    EXTENDED_LIMIT_INFORMATION,
                    limits.as_mut_ptr().cast(),
                    size_of_val(&limits) as u32,
                ))?;
                Ok(job)
            }
        }

        pub(super) fn create(
            &self,
            spec: &SpawnSpec,
            app: &str,
            line: &str,
            stdio: [OwnedHandle; 3],
        ) -> io::Result<(OwnedHandle, OwnedHandle, u32)> {
            let handles = stdio.each_ref().map(AsRawHandle::as_raw_handle);
            let jobs = [self.0.as_raw_handle()];
            let app = wide(app.as_ref())?;
            let mut line = wide(line.as_ref())?;
            let cwd = spec.cwd.as_ref().map(|p| wide(p.as_os_str())).transpose()?;
            let mut env = environment(spec);
            let mut bytes = 0;
            // SAFETY: aligned attribute storage, handles, writable command line, double-NUL
            // environment and both attribute values outlive CreateProcessW. JOB_LIST is the
            // atomic AssignProcessToJobObject equivalent: no orphan window on owner crash.
            unsafe {
                InitializeProcThreadAttributeList(null_mut(), 2, 0, &mut bytes);
                if bytes == 0 {
                    return Err(io::Error::last_os_error());
                }
                let mut storage = vec![0usize; bytes.div_ceil(size_of::<usize>())];
                let list = storage.as_mut_ptr().cast();
                for handle in handles {
                    check(SetHandleInformation(handle, 1, 1))?;
                }
                check(InitializeProcThreadAttributeList(list, 2, 0, &mut bytes))?;
                let result = (|| {
                    for (key, values) in [
                        (PROC_THREAD_ATTRIBUTE_HANDLE_LIST, &handles[..]),
                        (PROC_THREAD_ATTRIBUTE_JOB_LIST, &jobs[..]),
                    ] {
                        check(UpdateProcThreadAttribute(
                            list,
                            0,
                            key,
                            values.as_ptr(),
                            size_of_val(values),
                            null_mut(),
                            null_mut(),
                        ))?;
                    }
                    let mut startup: StartupInfoEx = zeroed();
                    startup.size = size_of::<StartupInfoEx>() as u32;
                    startup.flags = STARTF_USESTDHANDLES | STARTF_USESHOWWINDOW;
                    startup.stdio = handles;
                    startup.attributes = list;
                    let mut info: ProcessInfo = zeroed();
                    check(CreateProcessW(
                        app.as_ptr(),
                        line.as_mut_ptr(),
                        null_mut(),
                        null_mut(),
                        1,
                        CREATE_SUSPENDED
                            | CREATE_NO_WINDOW
                            | EXTENDED_STARTUPINFO_PRESENT
                            | CREATE_UNICODE_ENVIRONMENT,
                        env.as_mut_ptr().cast(),
                        cwd.as_ref().map_or(null(), |s| s.as_ptr()),
                        &mut startup,
                        &mut info,
                    ))?;
                    Ok((
                        OwnedHandle::from_raw_handle(info.process),
                        OwnedHandle::from_raw_handle(info.thread),
                        info.pid,
                    ))
                })();
                DeleteProcThreadAttributeList(list);
                result
            }
        }

        pub(super) fn terminate(&self) -> io::Result<()> {
            // SAFETY: only this supervisor's pinned Job, never a reopened PID.
            check(unsafe { TerminateJobObject(self.0.as_raw_handle(), 1) })
        }

        pub(super) fn members(&self, inject: bool) -> io::Result<Vec<u32>> {
            let mut ids = ProcessIds {
                assigned: 0,
                listed: 0,
                ids: [0; 256],
            };
            let len = if inject {
                0
            } else {
                size_of::<ProcessIds>() as u32
            };
            // SAFETY: aligned output with capacity >= len. A short buffer must never confirm.
            check(unsafe {
                QueryInformationJobObject(
                    self.0.as_raw_handle(),
                    BASIC_PROCESS_ID_LIST,
                    &mut ids,
                    len,
                    null_mut(),
                )
            })?;
            if ids.assigned != ids.listed || ids.listed as usize > ids.ids.len() {
                return Err(io::ErrorKind::InvalidData.into());
            }
            Ok(ids.ids[..ids.listed as usize]
                .iter()
                .map(|&pid| pid as u32)
                .collect())
        }
    }

    pub(super) fn identity(pid: u32, process: &OwnedHandle) -> io::Result<ProcessIdentity> {
        let (mut born, mut exit, mut kernel, mut user) = (0, 0, 0, 0);
        let mut utc = [0; 8];
        // SAFETY: four distinct FILETIMEs and a writable eight-WORD SYSTEMTIME.
        unsafe {
            check(GetProcessTimes(
                process.as_raw_handle(),
                &mut born,
                &mut exit,
                &mut kernel,
                &mut user,
            ))?;
            check(FileTimeToSystemTime(&born, &mut utc))?;
        }
        let [y, m, _, d, h, min, sec, _] = utc;
        let fraction = born % 10_000_000;
        let stamp = format!("{y:04}-{m:02}-{d:02}T{h:02}:{min:02}:{sec:02}.{fraction:07}Z");
        Ok(ProcessIdentity {
            pid,
            born: Some(stamp),
            linux_start: None,
        })
    }

    fn born_micros(process: &OwnedHandle) -> io::Result<String> {
        let (mut born, mut exit, mut kernel, mut user) = (0, 0, 0, 0);
        let mut utc = [0; 8];
        // SAFETY: four distinct FILETIMEs and a writable eight-WORD SYSTEMTIME.
        unsafe {
            check(GetProcessTimes(
                process.as_raw_handle(),
                &mut born,
                &mut exit,
                &mut kernel,
                &mut user,
            ))?;
            check(FileTimeToSystemTime(&born, &mut utc))?;
        }
        let [y, m, _, d, h, min, sec, _] = utc;
        let micros = (born % 10_000_000) / 10;
        Ok(format!(
            "{y:04}-{m:02}-{d:02}T{h:02}:{min:02}:{sec:02}.{micros:06}Z"
        ))
    }

    pub(in crate::process) fn probe_born(pid: u32) -> io::Result<Option<String>> {
        const QUERY_LIMITED_AND_SYNCHRONIZE: u32 = 0x1000 | 0x0010_0000;
        // SAFETY: non-inheritable, read-only observation. A successful handle is owned once.
        let handle = unsafe { OpenProcess(QUERY_LIMITED_AND_SYNCHRONIZE, 0, pid) };
        if handle == 0 {
            let e = io::Error::last_os_error();
            return if e.raw_os_error() == Some(87) {
                Ok(None)
            } else {
                Err(e)
            };
        }
        // SAFETY: OpenProcess succeeded above.
        let handle = unsafe { OwnedHandle::from_raw_handle(handle as Handle) };
        if wait(&handle, 0)?.is_some() {
            return Ok(None);
        }
        born_micros(&handle).map(Some)
    }

    pub(in crate::process) fn snapshot() -> io::Result<Vec<(u32, u32, Option<String>)>> {
        // SAFETY: TH32CS_SNAPPROCESS returns an owned handle or INVALID_HANDLE_VALUE.
        let raw = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
        if raw == INVALID_HANDLE_VALUE || raw == 0 {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: raw is a valid snapshot handle.
        let snap = unsafe { OwnedHandle::from_raw_handle(raw as Handle) };
        // SAFETY: ProcessEntry32W is plain C data; size is set before calling Process32FirstW.
        let mut entry: ProcessEntry32W = unsafe { zeroed() };
        entry.size = size_of::<ProcessEntry32W>() as u32;
        if unsafe { Process32FirstW(snap.as_raw_handle(), &mut entry) } == 0 {
            return Err(io::Error::last_os_error());
        }
        let mut rows = Vec::new();
        loop {
            if entry.pid > 0 {
                let born = probe_born(entry.pid).ok().flatten();
                rows.push((entry.pid, entry.parent_pid, born));
            }
            if unsafe { Process32NextW(snap.as_raw_handle(), &mut entry) } == 0 {
                break;
            }
        }
        Ok(rows)
    }

    pub(in crate::process) fn probe(pid: u32) -> io::Result<Option<ProcessIdentity>> {
        const QUERY_LIMITED_AND_SYNCHRONIZE: u32 = 0x1000 | 0x0010_0000;
        // SAFETY: non-inheritable, read-only observation. A successful handle is owned once.
        let handle = unsafe { OpenProcess(QUERY_LIMITED_AND_SYNCHRONIZE, 0, pid) };
        if handle == 0 {
            let e = io::Error::last_os_error();
            return if e.raw_os_error() == Some(87) {
                Ok(None)
            } else {
                Err(e)
            };
        }
        // SAFETY: OpenProcess succeeded above.
        let handle = unsafe { OwnedHandle::from_raw_handle(handle as Handle) };
        if wait(&handle, 0)?.is_some() {
            return Ok(None);
        }
        identity(pid, &handle).map(Some)
    }

    pub(super) fn resume(thread: OwnedHandle) -> io::Result<()> {
        // SAFETY: primary thread from a successful suspended launch; consume it exactly once.
        match unsafe { ResumeThread(thread.as_raw_handle()) } {
            1 => Ok(()),
            u32::MAX => Err(io::Error::last_os_error()),
            _ => Err(io::Error::other("unexpected suspend count")),
        }
    }

    pub(super) fn wait(process: &OwnedHandle, millis: u32) -> io::Result<Option<ExitStatus>> {
        let mut code = 0;
        // SAFETY: process stays pinned through the wait and exit-code read. 259 can be a real exit code.
        unsafe {
            match WaitForSingleObject(process.as_raw_handle(), millis) {
                258 => return Ok(None), // WAIT_TIMEOUT
                0 => check(GetExitCodeProcess(
                    process.as_raw_handle() as isize,
                    &mut code,
                ))?,
                _ => return Err(io::Error::last_os_error()),
            }
        }
        Ok(Some(ExitStatus::from_raw(code)))
    }
}

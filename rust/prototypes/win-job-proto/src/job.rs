//! Windows x64 only. Keep all raw Win32 types, handles and ABI assumptions here.
use std::io;
use std::mem::{size_of, size_of_val, zeroed};
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle, RawHandle as Handle};
use std::ptr::{null, null_mut};
use std::time::{Duration, Instant};

const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: u32 = 0x2000;
const EXTENDED_LIMIT_INFORMATION: u32 = 9;
const BASIC_PROCESS_ID_LIST: u32 = 3;
const CREATE_SUSPENDED: u32 = 4;
const CREATE_NO_WINDOW: u32 = 0x0800_0000;
const EXTENDED_STARTUPINFO_PRESENT: u32 = 0x0008_0000;
const STARTF_USESTDHANDLES: u32 = 0x100;
const PROC_THREAD_ATTRIBUTE_HANDLE_LIST: usize = 0x20002;
const PROC_THREAD_ATTRIBUTE_JOB_LIST: usize = 0x2000d;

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
    fn GetProcessTimes(
        process: Handle,
        creation: *mut u64,
        exit: *mut u64,
        kernel: *mut u64,
        user: *mut u64,
    ) -> i32;
    fn ResumeThread(thread: Handle) -> u32;
    fn WaitForSingleObject(handle: Handle, millis: u32) -> u32;
    fn GetExitCodeProcess(process: Handle, code: *mut u32) -> i32;
    fn GetSystemDirectoryW(buffer: *mut u16, len: u32) -> u32;
}

fn check(ok: i32) -> io::Result<()> {
    if ok == 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

pub fn cmd_exe() -> io::Result<String> {
    let mut dir = [0; 32768];
    // SAFETY: the size is in UTF-16 code units, including space for the terminator.
    let len = unsafe { GetSystemDirectoryW(dir.as_mut_ptr(), dir.len() as u32) } as usize;
    if len == 0 || len >= dir.len() {
        return Err(io::Error::last_os_error());
    }
    let dir = String::from_utf16(&dir[..len]).map_err(io::Error::other)?;
    Ok(format!(r"{dir}\cmd.exe"))
}

pub struct Job(OwnedHandle);

impl Job {
    pub fn new() -> io::Result<Self> {
        // SAFETY: null security/name creates a private non-inheritable handle, owned exactly once.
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

    pub fn suspend(
        &self,
        app: &str,
        command: &str,
        input: io::PipeReader,
        output: io::PipeWriter,
    ) -> io::Result<Target> {
        use std::os::windows::io::AsHandle;
        let stderr = io::stderr().as_handle().try_clone_to_owned()?;
        let handles = [
            input.as_raw_handle(),
            output.as_raw_handle(),
            stderr.as_raw_handle(),
        ];
        let jobs = [self.0.as_raw_handle()];
        let app: Vec<_> = app.encode_utf16().chain([0]).collect();
        let mut line: Vec<_> = command.encode_utf16().chain([0]).collect();
        let mut bytes = 0;
        // SAFETY: both attribute values, all handles and the aligned list live through creation.
        // The Job list assigns atomically: even a crash inside CreateProcess cannot strand a
        // suspended process. Only the three explicitly listed stdio handles are inherited.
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
                startup.flags = STARTF_USESTDHANDLES;
                startup.stdio = handles;
                startup.attributes = list;
                let mut info: ProcessInfo = zeroed();
                check(CreateProcessW(
                    app.as_ptr(),
                    line.as_mut_ptr(),
                    null_mut(),
                    null_mut(),
                    1,
                    CREATE_SUSPENDED | CREATE_NO_WINDOW | EXTENDED_STARTUPINFO_PRESENT,
                    null_mut(),
                    null(),
                    &mut startup,
                    &mut info,
                ))?;
                Ok(Target {
                    pid: info.pid,
                    process: OwnedHandle::from_raw_handle(info.process),
                    thread: OwnedHandle::from_raw_handle(info.thread),
                })
            })();
            DeleteProcThreadAttributeList(list);
            result
        }
    }

    pub fn stop(&self, inject: bool) -> (&'static str, u32, i32) {
        let job = self.0.as_raw_handle();
        let until = Instant::now() + Duration::from_secs(2);
        let mut polls = 0;
        // SAFETY: the list is aligned, live and writable. Inject a real API failure with length 0.
        unsafe {
            if TerminateJobObject(job, 1) != 0 {
                let mut ids: ProcessIds = zeroed();
                let len = if inject {
                    0
                } else {
                    size_of::<ProcessIds>() as u32
                };
                loop {
                    polls += 1;
                    if QueryInformationJobObject(
                        job,
                        BASIC_PROCESS_ID_LIST,
                        &mut ids,
                        len,
                        null_mut(),
                    ) == 0
                    {
                        let error = io::Error::last_os_error().raw_os_error().unwrap_or(-1);
                        return ("job_exit_unconfirmed", polls, error);
                    }
                    if ids.assigned == 0 && ids.listed == 0 {
                        return ("confirmed", polls, 0);
                    }
                    if Instant::now() >= until {
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(20));
                }
            }
        }
        ("job_exit_unconfirmed", polls, 0)
    }
}

pub struct Target {
    pub pid: u32,
    process: OwnedHandle,
    thread: OwnedHandle,
}

impl Target {
    pub fn created(&self) -> io::Result<u64> {
        let (mut born, mut exit, mut kernel, mut user) = (0, 0, 0, 0);
        // SAFETY: four separate 8-byte FILETIMEs; the handle pins this process, not a PID.
        unsafe {
            check(GetProcessTimes(
                self.process.as_raw_handle(),
                &mut born,
                &mut exit,
                &mut kernel,
                &mut user,
            ))?;
        }
        Ok(born)
    }

    pub fn resume(&self) -> io::Result<()> {
        // SAFETY: the primary thread is owned and was created with suspend count one.
        match unsafe { ResumeThread(self.thread.as_raw_handle()) } {
            1 => Ok(()),
            u32::MAX => Err(io::Error::last_os_error()),
            _ => Err(io::Error::other("unexpected suspend count")),
        }
    }

    pub fn wait(&self) -> io::Result<u32> {
        let mut code = 0;
        // SAFETY: the handle stays live throughout the blocking wait and exit-code read.
        unsafe {
            let handle = self.process.as_raw_handle();
            if WaitForSingleObject(handle, u32::MAX) != 0 {
                return Err(io::Error::last_os_error());
            }
            check(GetExitCodeProcess(handle, &mut code))?;
        }
        Ok(code)
    }
}

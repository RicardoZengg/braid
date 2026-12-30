use braid_core::process::{
    IdentityCheckResult, ManagedProcess, ProcessIdentity, SpawnSpec, StdinMode,
};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant};
use std::{fs, io, thread};

const LIMIT: Duration = Duration::from_secs(5);

struct Fixture(PathBuf);

impl Fixture {
    fn new(case: &str) -> Self {
        let root = option_env!("CARGO_TARGET_TMPDIR")
            .map(PathBuf::from)
            .unwrap_or_else(std::env::temp_dir);
        fs::create_dir_all(&root).unwrap();
        let path = root.join(format!("p5 process {case} {}", std::process::id()));
        fs::create_dir(&path).unwrap();
        Self(path)
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let result = fs::remove_dir_all(&self.0);
        if !thread::panicking() {
            result.unwrap();
        }
    }
}

fn hidden(program: impl AsRef<std::ffi::OsStr>) -> Command {
    let mut cmd = Command::new(program);
    cmd.stdin(std::process::Stdio::null());
    #[cfg(windows)]
    std::os::windows::process::CommandExt::creation_flags(&mut cmd, 0x0800_0000);
    cmd
}

fn node(cwd: &Path, script: &str) -> SpawnSpec {
    static NODE: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();
    let binary = NODE.get_or_init(|| {
        let output = hidden("node")
            .args(["-p", "process.execPath"])
            .env_remove("NODE_OPTIONS")
            .output()
            .unwrap();
        assert!(output.status.success());
        String::from_utf8(output.stdout).unwrap().trim().into()
    });
    let mut spec = SpawnSpec::new(binary);
    spec.cwd = Some(cwd.into());
    spec.args = vec!["-e".into(), script.into()];
    spec.env_remove.push("NODE_OPTIONS".into());
    for key in ["BRAID_HOME", "BRAID_CONFIG_DIR"] {
        spec.env_overrides
            .insert(key.into(), cwd.to_str().unwrap().into());
    }
    spec
}

fn eventually(mut done: impl FnMut() -> bool) {
    let start = Instant::now();
    while !done() {
        assert!(
            start.elapsed() < LIMIT,
            "process did not reach expected state"
        );
        thread::sleep(Duration::from_millis(10));
    }
}

#[test]
fn registration_rejects_and_errors_start_zero_targets() {
    let dir = Fixture::new("gate");
    let spec = node(&dir.0, "require('node:fs').appendFileSync('starts', 'R')");
    let starts = dir.0.join("starts");
    for error in [false, true] {
        let mut saved = None;
        let result = ManagedProcess::spawn_gated(spec.clone(), |id| {
            assert_eq!(id.check(), IdentityCheckResult::Matched);
            saved = Some(id.clone());
            thread::sleep(Duration::from_millis(150));
            assert!(!starts.exists());
            if error {
                Err(io::Error::other("registration failed"))
            } else {
                Ok(false)
            }
        });
        assert_eq!(
            result.err().unwrap().kind(),
            if error {
                io::ErrorKind::Other
            } else {
                io::ErrorKind::PermissionDenied
            }
        );
        eventually(|| saved.as_ref().unwrap().check() == IdentityCheckResult::Dead);
        assert!(!starts.exists());
    }
    let mut child = ManagedProcess::spawn_gated(spec, |_| Ok(true)).unwrap();
    assert!(child.wait_exit().unwrap().success());
    assert_eq!(fs::read(starts).unwrap(), b"R");
    assert!(child.try_wait().unwrap().unwrap().success());
}

fn sleeper(path: &Path) -> ManagedProcess {
    ManagedProcess::spawn_gated(node(path, "setTimeout(() => {}, 30000)"), |_| Ok(true)).unwrap()
}

// Real children, not a list supplied to the supervisor. Each has a finite watchdog.
fn tree(cwd: &Path) -> ManagedProcess {
    fs::write(
        cwd.join("chain.cjs"),
        r#"
const fs = require('node:fs');
const role = process.argv[2];
fs.writeFileSync(role, String(process.pid), { flag: 'wx' });
const next = { R: 'M', M: 'L' }[role];
if (next) {
  require('node:child_process').spawn(process.execPath, [__filename, next], {
    detached: process.platform === 'win32' && next === 'L',
    windowsHide: true, stdio: 'ignore',
  }).unref();
}
const timer = setInterval(() => {
  if (role !== 'L' && fs.existsSync('orphan')) process.exit(7);
}, 20);
setTimeout(() => clearInterval(timer), 30000);
"#,
    )
    .unwrap();
    let mut spec = node(cwd, "");
    spec.args = vec!["chain.cjs".into(), "R".into()];
    ManagedProcess::spawn_gated(spec, |_| Ok(true)).unwrap()
}

fn live_chain(cwd: &Path) -> Vec<ProcessIdentity> {
    ["R", "M", "L"]
        .map(|role| {
            let read = || fs::read_to_string(cwd.join(role)).ok()?.parse::<u32>().ok();
            eventually(|| read().is_some());
            ProcessIdentity::probe(read().unwrap())
                .unwrap()
                .expect("live member")
        })
        .to_vec()
}

#[test]
fn cleanup_reaps_chain_and_orphan_without_waiting_for_sibling() {
    for orphan in [false, true] {
        let dir = Fixture::new(if orphan { "orphan" } else { "chain" });
        let mut sibling = sleeper(&dir.0);
        let mut owner = tree(&dir.0);
        let family = live_chain(&dir.0);
        assert_eq!(
            owner.identity().compare(&family[0]),
            IdentityCheckResult::Matched
        );
        assert!(
            family
                .iter()
                .all(|id| id.check() == IdentityCheckResult::Matched)
        );
        assert_eq!(sibling.identity().check(), IdentityCheckResult::Matched);
        if orphan {
            fs::write(dir.0.join("orphan"), []).unwrap();
            eventually(|| owner.try_wait().unwrap().is_some());
            assert_eq!(owner.wait_exit().unwrap().code(), Some(7));
            eventually(|| family[1].check() == IdentityCheckResult::Dead);
            assert_eq!(family[2].check(), IdentityCheckResult::Matched);
        }
        let start = Instant::now();
        let evidence = owner.terminate_and_confirm(LIMIT);
        assert!(start.elapsed() < LIMIT);
        assert!(evidence.confirmed, "{evidence:?}");
        assert_eq!(
            evidence.method,
            if cfg!(windows) {
                "win_job"
            } else {
                "posix_pgid"
            }
        );
        assert_eq!(evidence.reason, None);
        assert!(evidence.remaining_pids.is_empty());
        // Job membership may drain before the last exiting process object is signaled.
        // Keep the owner alive so KILL_ON_JOB_CLOSE cannot mask a failed explicit stop.
        eventually(|| {
            family
                .iter()
                .all(|id| id.check() == IdentityCheckResult::Dead)
        });
        assert_eq!(owner.terminate_and_confirm(LIMIT), evidence);
        assert!(sibling.try_wait().unwrap().is_none());
        assert_eq!(sibling.identity().check(), IdentityCheckResult::Matched);
        assert!(sibling.terminate_and_confirm(LIMIT).confirmed);
    }
}

#[test]
fn owner_exit_without_destructors_reaps_descendants() {
    use std::io::{Read, Write};
    const FIXTURE: &str = "P5_TEST_CRASH_OWNER_DIR";
    if let Some(dir) = std::env::var_os(FIXTURE) {
        let _owner = tree(Path::new(&dir));
        let mut byte = [0];
        io::stdin().read_exact(&mut byte).unwrap();
        std::process::exit(91);
    }
    let dir = Fixture::new("crash");
    let mut supervisor = hidden(std::env::current_exe().unwrap())
        .args([
            "--exact",
            "owner_exit_without_destructors_reaps_descendants",
        ])
        .env(FIXTURE, &dir.0)
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::null())
        .spawn()
        .unwrap();
    let family = live_chain(&dir.0);
    supervisor.stdin.take().unwrap().write_all(b"x").unwrap();
    assert_eq!(supervisor.wait().unwrap().code(), Some(91));
    eventually(|| {
        family
            .iter()
            .all(|id| id.check() == IdentityCheckResult::Dead)
    });
}

#[test]
fn dropping_owner_stops_the_live_root() {
    let dir = Fixture::new("drop");
    let owner = sleeper(&dir.0);
    let id = owner.identity().clone();
    drop(owner);
    eventually(|| id.check() == IdentityCheckResult::Dead);
}

#[test]
fn stale_or_missing_identity_refuses_cleanup_without_signaling_or_waiting() {
    let dir = Fixture::new("stale");
    let mut child = sleeper(&dir.0);
    let mut saved = child.identity().clone();
    if let Some(stamp) = saved.linux_start.as_mut() {
        stamp.push('0');
    } else {
        saved.born = Some("1970-01-01T00:00:00.0000001Z".into());
    }
    assert_eq!(saved.check(), IdentityCheckResult::Reused);
    for reason in ["identity_reused", "identity_unknown"] {
        let start = Instant::now();
        let receipt = child.terminate_if_matches(&saved, LIMIT);
        assert!(!receipt.confirmed);
        assert_eq!(receipt.reason.as_deref(), Some(reason));
        assert!(start.elapsed() < LIMIT);
        assert!(child.try_wait().unwrap().is_none());
        saved.born = None;
        saved.linux_start = None;
    }
    let registered = child.identity().clone();
    assert!(child.terminate_if_matches(&registered, LIMIT).confirmed);
    assert!(!child.wait_exit().unwrap().success());
}

#[cfg(windows)]
#[test]
fn failed_member_query_stays_job_exit_unconfirmed_even_after_root_exit() {
    let dir = Fixture::new("query");
    let mut child =
        ManagedProcess::spawn_gated(node(&dir.0, "process.exit(0)"), |_| Ok(true)).unwrap();
    assert!(child.wait_exit().unwrap().success());
    child.inject_job_query_failure();
    let receipt = child.terminate_and_confirm(LIMIT);
    assert_eq!(receipt.method, "win_job");
    assert!(!receipt.confirmed);
    assert_eq!(receipt.reason.as_deref(), Some("job_exit_unconfirmed"));
    assert_eq!(child.terminate_and_confirm(LIMIT), receipt);
}

#[cfg(windows)]
fn assert_no_visible_window(root: u32, target: u32) {
    // Sample both cmd and Node while the target is blocked on stdin, not after exit.
    let script = format!(
        r#"
        $ErrorActionPreference = 'Stop'
        foreach ($n in 1..3) {{
          foreach ($id in @({root},{target})) {{
            $p = Get-Process -Id $id
            if ($p.HasExited -or $p.MainWindowHandle -ne 0) {{ exit 1 }}
          }}
          Start-Sleep -Milliseconds 20
        }}
        exit 0"#
    );
    let status = hidden("powershell.exe")
        .args(["-NoProfile", "-NonInteractive", "-Command", &script])
        .status()
        .unwrap();
    assert!(status.success());
}

#[test]
fn raw_pipes_preserve_crlf_and_quoted_argv_through_hidden_wrappers() {
    use std::io::{Read, Write};
    let dir = Fixture::new("space io");
    fs::write(
        dir.0.join("fake tool.cjs"),
        r#"
const fs = require('node:fs');
if (process.env.P5_VALUE !== '环境 ok' || 'CARGO_PKG_NAME' in process.env) process.exit(33);
fs.writeFileSync('ready', String(process.pid));
process.stdout.write(JSON.stringify(process.argv.slice(2)) + '\r\n');
process.stderr.write('once\r\n');
process.stdin.on('data', chunk => process.stdout.write(chunk));
process.stdin.on('end', () => { process.exitCode = 37; });
setTimeout(() => process.exit(45), 15000).unref();
"#,
    )
    .unwrap();
    let args = [
        "two \"words\" & 空格\\",
        "",
        "a|b",
        "two words",
        "\\\"",
        "end\\",
    ];
    let input = b"one & %OS% | x\r\ntwo\r\n\0\xff";
    let mut base = node(&dir.0, "");
    base.stdin_mode = StdinMode::Piped;
    base.args = args.iter().map(|s| s.to_string()).collect();
    base.env_overrides
        .insert("P5_VALUE".into(), "环境 ok".into());
    base.env_remove.push(
        if cfg!(windows) {
            "cargo_pkg_name"
        } else {
            "CARGO_PKG_NAME"
        }
        .into(),
    );
    for kind in if cfg!(windows) {
        &["exe", "cmd", "bat"][..]
    } else {
        &["exe"][..]
    } {
        let mut spec = base.clone();
        if *kind == "exe" {
            spec.args.insert(0, "fake tool.cjs".into());
        } else {
            spec.env_overrides
                .insert("P5_NODE".into(), spec.program.to_str().unwrap().into());
            spec.program = dir.0.join(format!("custom tool.{kind}"));
            fs::write(
                &spec.program,
                "@\"%P5_NODE%\" \"%~dp0fake tool.cjs\" %*\r\n@exit /b %errorlevel%\r\n",
            )
            .unwrap();
        }
        let mut child = ManagedProcess::spawn_gated(spec, |_| Ok(true)).unwrap();
        let ready = dir.0.join("ready");
        eventually(|| fs::read_to_string(&ready).is_ok_and(|s| s.parse::<u32>().is_ok()));
        #[cfg(windows)]
        assert_no_visible_window(
            child.identity().pid,
            fs::read_to_string(&ready).unwrap().parse().unwrap(),
        );
        child.stdin.take().unwrap().write_all(input).unwrap();
        let mut stdout = Vec::new();
        child
            .stdout
            .take()
            .unwrap()
            .read_to_end(&mut stdout)
            .unwrap();
        let mut expected = serde_json::to_vec(&args).unwrap();
        expected.extend_from_slice(b"\r\n");
        expected.extend_from_slice(input);
        assert_eq!(stdout, expected, "{kind}");
        assert_eq!(
            io::read_to_string(child.stderr.take().unwrap()).unwrap(),
            "once\r\n"
        );
        assert_eq!(child.wait_exit().unwrap().code(), Some(37));
        assert!(child.terminate_and_confirm(LIMIT).confirmed);
        fs::remove_file(ready).unwrap();
    }
}

#[test]
fn missing_program_and_bad_cwd_never_reach_registration() {
    let dir = Fixture::new("missing");
    let mut spec = node(&dir.0, "process.exit(0)");
    spec.cwd = Some(dir.0.join("bad cwd"));
    assert!(ManagedProcess::spawn_gated(spec.clone(), |_| panic!("bad cwd registered")).is_err());
    spec.cwd = Some(dir.0.clone());
    spec.program = dir.0.join("missing tool.cmd");
    let error = ManagedProcess::spawn_gated(spec, |_| panic!("missing program registered"))
        .err()
        .unwrap();
    assert_eq!(error.kind(), io::ErrorKind::NotFound);
}

#[test]
fn wait_closes_unused_stdin_while_both_pipes_drain_concurrently() {
    use std::io::Read;
    let dir = Fixture::new("stream");
    let mut spec = node(
        &dir.0,
        r#"
process.stdin.on('end', () => {
  process.stdout.write(Buffer.alloc(262144, 1));
  process.stderr.write(Buffer.alloc(262144, 2));
});
process.stdin.resume();
setTimeout(() => process.exit(45), 15000).unref();
"#,
    );
    spec.stdin_mode = StdinMode::Piped;
    let mut owner = ManagedProcess::spawn_gated(spec, |_| Ok(true)).unwrap();
    let drain = |mut pipe: io::PipeReader| {
        thread::spawn(move || {
            let mut bytes = Vec::new();
            pipe.read_to_end(&mut bytes).unwrap();
            bytes
        })
    };
    let out = drain(owner.stdout.take().unwrap());
    let err = drain(owner.stderr.take().unwrap());
    assert!(owner.try_wait().unwrap().is_none());
    assert!(owner.wait_exit().unwrap().success());
    assert!(owner.terminate_and_confirm(LIMIT).confirmed);
    assert!(out.join().unwrap() == vec![1; 262144]);
    assert!(err.join().unwrap() == vec![2; 262144]);
}

#[test]
fn null_stdio_and_invalid_inputs_are_not_silently_reinterpreted() {
    let dir = Fixture::new("validation");
    let mut spec = node(
        &dir.0,
        "process.stdin.resume(); process.stdout.write('out'); process.stderr.write('err')",
    );
    spec.stdout_piped = false;
    spec.stderr_piped = false;
    let mut child = ManagedProcess::spawn_gated(spec.clone(), |_| Ok(true)).unwrap();
    assert!(child.stdin.is_none() && child.stdout.is_none() && child.stderr.is_none());
    assert!(child.wait_exit().unwrap().success());
    assert!(child.terminate_and_confirm(LIMIT).confirmed);
    for value in ["a\0b", "%OS%", "a\rb", "c\nd"] {
        if cfg!(windows) {
            spec.program = dir.0.join("tool.cmd");
            fs::write(&spec.program, "@exit /b 0\r\n").unwrap();
        } else if !value.contains('\0') {
            continue;
        }
        spec.args = vec![value.into()];
        let err = ManagedProcess::spawn_gated(spec.clone(), |_| panic!("invalid gate"))
            .err()
            .unwrap();
        assert_eq!(err.kind(), io::ErrorKind::InvalidInput);
    }
}

#[test]
fn live_identity_round_trips_for_the_js_observer() {
    let observer = std::env::var("P5_OBSERVER_PID").ok();
    let pid = observer
        .as_ref()
        .map_or_else(std::process::id, |s| s.parse().unwrap());
    let identity = ProcessIdentity::probe(pid)
        .unwrap()
        .expect("observer is live");
    let json = serde_json::to_string(&identity).unwrap();
    let saved: ProcessIdentity = serde_json::from_str(&json).unwrap();
    assert_eq!(saved.check(), IdentityCheckResult::Matched);
    if observer.is_some() {
        println!("P5_IDENTITY={json}");
    }
}

#[test]
fn identity_needs_more_than_a_pid_and_preserves_filetime_ticks() {
    use IdentityCheckResult::{Matched, Reused, Unknown};
    let id = |born: &str| ProcessIdentity {
        pid: 42,
        born: Some(born.into()),
        linux_start: None,
    };
    let expected = id("1970-01-01T00:00:00.0000001Z");
    assert_eq!(expected.compare(&id("116444736000000001")), Matched);
    assert_eq!(
        expected.compare(&id("1970-01-01T08:00:00.0000001+08:00")),
        Matched
    );
    assert_eq!(expected.compare(&id("116444736000000002")), Reused);
    assert_eq!(
        expected.compare(&id("1970-01-01T00:00:00.000000Z")),
        Unknown
    );
    assert_eq!(
        id("Thu Jan  1 00:00:00 1970").compare(&id("1970-01-01T00:00:00Z")),
        Matched
    );
    for bad in [
        "",
        "unknown",
        "2026-02-29T12:00:00Z",
        "0",
        "unknown Jan 1 00:00:00 1970",
    ] {
        assert_eq!(id(bad).compare(&id(bad)), Unknown);
    }
    let mut other = expected.clone();
    other.pid += 1;
    assert_eq!(expected.compare(&other), Unknown);
    other.pid = expected.pid;
    other.born = None;
    assert_eq!(other.compare(&other), Unknown);
    let boot = "7e644980-55cc-4a8d-a03d-9ff5e13ddccc";
    other.linux_start = Some(format!("{boot}:10"));
    assert_eq!(other.compare(&other), Matched);
    let mut reused = other.clone();
    reused.linux_start = Some(format!("{boot}:11"));
    assert_eq!(other.compare(&reused), Reused);
}

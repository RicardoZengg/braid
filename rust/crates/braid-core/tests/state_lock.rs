use braid_core::lock::{
    LockOptions, acquire_lock, named_lock_path, read_modify_write_json, state_lock_path,
    update_trajectory_state, with_lock, write_atomic,
};
use serde_json::{Value, json};
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::process;
use std::thread;
use std::time::{Duration, Instant};

fn temp_base() -> PathBuf {
    option_env!("CARGO_TARGET_TMPDIR")
        .map(PathBuf::from)
        .unwrap_or_else(std::env::temp_dir)
}

struct Fixture(PathBuf);

impl Fixture {
    fn new() -> Self {
        let base = temp_base();
        fs::create_dir_all(&base).unwrap();
        let root = base.join(format!(
            "lock-{}-{}",
            process::id(),
            thread::current().name().unwrap()
        ));
        fs::create_dir(&root).unwrap();
        Self(root)
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.0).unwrap();
    }
}

fn entries(dir: &Path) -> Vec<String> {
    fs::read_dir(dir)
        .unwrap()
        .map(|entry| entry.unwrap().file_name().into_string().unwrap())
        .collect()
}

fn short() -> LockOptions {
    LockOptions {
        timeout: Duration::from_millis(35),
    }
}

#[test]
fn publishes_empty_owner_marker_and_reentry_times_out() {
    let dir = Fixture::new();
    let lock = dir.0.join("state.lock");
    let guard = acquire_lock(&lock, LockOptions::default()).unwrap();
    let names = entries(&lock);
    assert_eq!(names.len(), 1);
    let uuid = names[0]
        .strip_prefix(&format!("owner-{}-", process::id()))
        .unwrap();
    assert_eq!(uuid.len(), 36);
    assert_eq!(&uuid[14..15], "4");
    assert!(matches!(&uuid[19..20], "8" | "9" | "a" | "b"));
    assert_eq!(fs::read(lock.join(&names[0])).unwrap(), b"");
    assert_eq!(
        acquire_lock(&lock, short()).unwrap_err().kind(),
        ErrorKind::TimedOut
    );
    assert_eq!(entries(&lock), names);
    assert_eq!(entries(&dir.0), ["state.lock"]);
    drop(guard);
    assert!(entries(&dir.0).is_empty());
}

#[test]
fn empty_or_single_dead_marker_needs_no_age_grace() {
    let dir = Fixture::new();
    let lock = dir.0.join("state.lock");
    for dead in [false, true] {
        fs::create_dir(&lock).unwrap();
        if dead {
            fs::write(lock.join("owner-2147483647-dead"), "").unwrap();
        }
        let options = LockOptions {
            timeout: Duration::from_secs(2),
        };
        with_lock(&lock, options, || {
            let names = entries(&lock);
            assert_eq!(names.len(), 1);
            assert!(names[0].starts_with(&format!("owner-{}-", process::id())));
            Ok(())
        })
        .unwrap();
        assert!(entries(&dir.0).is_empty());
    }
}

#[test]
fn ambiguous_or_reserved_owners_are_never_reaped() {
    let dir = Fixture::new();
    let lock = dir.0.join("state.lock");
    fs::create_dir(&lock).unwrap();
    for name in [
        "unknown",
        "owner-1-dead",
        "owner-0-dead",
        "owner-2147483647-NOTHEX",
        "owner-2147483647-",
    ] {
        fs::write(lock.join(name), "keep").unwrap();
        assert_eq!(
            acquire_lock(&lock, short()).unwrap_err().kind(),
            ErrorKind::TimedOut
        );
        assert_eq!(entries(&lock), [name]);
        fs::remove_file(lock.join(name)).unwrap();
    }
    fs::write(lock.join("owner-2147483647-dead"), "").unwrap();
    fs::write(lock.join("other"), "").unwrap();
    assert_eq!(
        acquire_lock(&lock, short()).unwrap_err().kind(),
        ErrorKind::TimedOut
    );
    assert_eq!(entries(&lock).len(), 2);
    assert_eq!(entries(&dir.0), ["state.lock"]);
}

#[test]
fn guard_does_not_release_a_successor_even_in_the_same_process() {
    let dir = Fixture::new();
    let lock = dir.0.join("state.lock");
    let first = acquire_lock(&lock, short()).unwrap();
    fs::rename(&lock, dir.0.join("retired")).unwrap();
    let second = acquire_lock(&lock, short()).unwrap();
    let names = entries(&lock);
    assert_ne!(names, entries(&dir.0.join("retired")));
    drop(first);
    assert_eq!(entries(&lock), names);
    drop(second);
    assert!(!lock.exists());
}

#[test]
fn unwinding_and_callback_errors_release_the_lock() {
    let dir = Fixture::new();
    let lock = dir.0.join("state.lock");
    let panic = std::panic::catch_unwind(|| {
        let _guard = acquire_lock(&lock, short()).unwrap();
        panic!("interrupted change");
    });
    assert!(panic.is_err());
    let err = with_lock(&lock, short(), || {
        Err::<(), _>(std::io::Error::other("aborted"))
    })
    .unwrap_err();
    assert_eq!(err.to_string(), "aborted");
    assert!(entries(&dir.0).is_empty());
}

#[test]
fn atomic_replacement_publishes_whole_files_and_cleans_failed_temps() {
    let dir = Fixture::new();
    let target = dir.0.join("state.json");
    write_atomic(&target, b"old content").unwrap();
    write_atomic(&target, b"new").unwrap();
    assert_eq!(fs::read(&target).unwrap(), b"new");
    // A regular file cannot be renamed over a directory, even as root.
    let blocked = dir.0.join("blocked");
    fs::create_dir(&blocked).unwrap();
    fs::rename(&target, blocked.join("state.json")).unwrap();
    write_atomic(&blocked, b"bad").unwrap_err();
    assert_eq!(fs::read(blocked.join("state.json")).unwrap(), b"new");
    assert_eq!(entries(&dir.0), ["blocked"]);
}

#[cfg(windows)]
fn exclusive(file: &Path) -> fs::File {
    use std::os::windows::fs::OpenOptionsExt;
    fs::OpenOptions::new()
        .read(true)
        .share_mode(0)
        .open(file)
        .unwrap()
}

#[cfg(windows)]
#[test]
fn ntfs_busy_and_access_denied_are_retried_but_bounded() {
    let dir = Fixture::new();
    let file = dir.0.join("state.json");
    fs::write(&file, b"original").unwrap();
    let held = exclusive(&file);
    let start = Instant::now();
    let err = write_atomic(&file, b"bad").unwrap_err();
    assert!(matches!(err.raw_os_error(), Some(5 | 32 | 33)));
    assert!(start.elapsed() >= Duration::from_millis(200));
    assert!(start.elapsed() < Duration::from_secs(5));
    drop(held);
    assert_eq!(fs::read(&file).unwrap(), b"original");
    assert_eq!(entries(&dir.0), ["state.json"]);

    // Inject a short sharing violation and then ERROR_ACCESS_DENIED (read-only target).
    thread::scope(|s| {
        let held = exclusive(&file);
        s.spawn(move || {
            thread::sleep(Duration::from_millis(60));
            drop(held);
        });
        write_atomic(&file, b"second").unwrap();
        let original = file.metadata().unwrap().permissions();
        let mut denied = original.clone();
        denied.set_readonly(true);
        fs::set_permissions(&file, denied).unwrap();
        let denied_write = write_atomic(&file, b"forbidden");
        assert_eq!(denied_write.unwrap_err().raw_os_error(), Some(5));
        assert_eq!(fs::read(&file).unwrap(), b"second");
        assert_eq!(entries(&dir.0), ["state.json"]);
        let path = &file;
        s.spawn(move || {
            thread::sleep(Duration::from_millis(60));
            fs::set_permissions(path, original).unwrap();
        });
        write_atomic(&file, b"third").unwrap();
    });
    assert_eq!(fs::read(&file).unwrap(), b"third");
    assert_eq!(entries(&dir.0), ["state.json"]);
}

#[test]
fn history_uses_its_own_lock_and_never_derives_workspace_from_cwd() {
    let dir = Fixture::new();
    let history = dir.0.join("legacy");
    fs::create_dir(&history).unwrap();
    let file = history.join("state.json");
    let cwd = std::env::current_dir().unwrap();
    assert_eq!(
        update_trajectory_state::<()>(Path::new(""), short(), |_| panic!("implicit cwd"))
            .unwrap_err()
            .kind(),
        ErrorKind::InvalidInput
    );
    let initial = json!({"jobs":[{"id":"old","extension":{"tags":[true,null]}}],"opaque":7});
    fs::write(&file, initial.to_string()).unwrap();
    let guard = acquire_lock(&history.join("state.lock"), short()).unwrap();
    assert_eq!(
        update_trajectory_state::<()>(&history, short(), |_| panic!("not locked"))
            .unwrap_err()
            .kind(),
        ErrorKind::TimedOut
    );
    drop(guard);
    let id = update_trajectory_state(&history, short(), |state| {
        assert!(history.join("state.lock").is_dir());
        assert_eq!(state["sessions"], json!({}));
        state["jobs"][0]["done"] = json!(true);
        Ok(Some(state["jobs"][0]["id"].clone()))
    })
    .unwrap();
    assert_eq!(id, Some(json!("old")));
    let mut expected = initial;
    expected["jobs"][0]["done"] = json!(true);
    expected["sessions"] = json!({});
    let bytes = fs::read(&file).unwrap();
    assert!(bytes.ends_with(b"\n"));
    assert_eq!(serde_json::from_slice::<Value>(&bytes).unwrap(), expected);
    assert_eq!(std::env::current_dir().unwrap(), cwd);
    assert_eq!(entries(&dir.0), ["legacy"]);
    assert_eq!(entries(&history), ["state.json"]);
}

#[test]
fn independent_named_locks_and_skipped_or_rejected_changes() {
    let dir = Fixture::new();
    let config = dir.0.join("config.json");
    let routing = dir.0.join("routing-state.json");
    assert_eq!(named_lock_path(&config), dir.0.join("config.json.lock"));
    assert_eq!(
        named_lock_path(&routing),
        dir.0.join("routing-state.json.lock")
    );
    assert_eq!(state_lock_path(&dir.0), dir.0.join("state.lock"));
    let _config = acquire_lock(&named_lock_path(&config), short()).unwrap();
    read_modify_write_json(&routing, &named_lock_path(&routing), short(), |obj| {
        assert_eq!(*obj, json!({}));
        assert!(dir.0.join("routing-state.json.lock").is_dir());
        obj["quota"] = json!(1);
        Ok(Some(()))
    })
    .unwrap();
    assert_eq!(
        fs::read_to_string(&routing).unwrap(),
        "{\n  \"quota\": 1\n}\n"
    );
    let file = dir.0.join("state.json");
    update_trajectory_state(&dir.0, short(), |obj| {
        assert_eq!(*obj, json!({"jobs":[],"sessions":{}}));
        Ok(None::<()>)
    })
    .unwrap();
    assert!(!file.exists());
    fs::write(&file, b"{ \"unchanged\": 1 }").unwrap();
    update_trajectory_state(&dir.0, short(), |obj| {
        obj["unchanged"] = json!(2);
        Ok(None::<()>)
    })
    .unwrap();
    update_trajectory_state::<()>(&dir.0, short(), |obj| {
        obj["unchanged"] = json!(3);
        Err(std::io::Error::other("stale"))
    })
    .unwrap_err();
    let invalid = update_trajectory_state(&dir.0, short(), |obj| {
        *obj = Value::Null;
        Ok(Some(()))
    });
    assert_eq!(invalid.unwrap_err().kind(), ErrorKind::InvalidData);
    assert_eq!(fs::read(&file).unwrap(), b"{ \"unchanged\": 1 }");
    assert!(!state_lock_path(&dir.0).exists());
}

#[test]
fn unreadable_or_corrupt_state_is_not_a_fresh_workspace() {
    let dir = Fixture::new();
    let file = dir.0.join("state.json");
    let attempt = || update_trajectory_state::<()>(&dir.0, short(), |_| panic!("must not mutate"));
    for invalid in ["", "{broken", "[]", "null", "42"] {
        fs::write(&file, invalid).unwrap();
        assert_eq!(attempt().unwrap_err().kind(), ErrorKind::InvalidData);
        assert_eq!(fs::read_to_string(&file).unwrap(), invalid);
    }
    #[cfg(windows)]
    {
        fs::write(&file, b"{\"jobs\":[{}]}").unwrap();
        let held = exclusive(&file);
        assert_eq!(attempt().unwrap_err().raw_os_error(), Some(32));
        drop(held);
        assert_eq!(fs::read(&file).unwrap(), b"{\"jobs\":[{}]}");
    }
    assert_eq!(entries(&dir.0), ["state.json"]);
}

#[test]
fn competing_transactions_read_after_acquisition() {
    let dir = Fixture::new();
    let barrier = std::sync::Barrier::new(4);
    thread::scope(|s| {
        for _ in 0..4 {
            s.spawn(|| {
                barrier.wait();
                for _ in 0..10 {
                    update_trajectory_state(&dir.0, LockOptions::default(), |obj| {
                        obj["count"] = json!(obj["count"].as_u64().unwrap_or_default() + 1);
                        Ok(Some(()))
                    })
                    .unwrap();
                }
            });
        }
    });
    let bytes = fs::read(dir.0.join("state.json")).unwrap();
    assert_eq!(
        serde_json::from_slice::<Value>(&bytes).unwrap()["count"],
        40
    );
    assert_eq!(entries(&dir.0), ["state.json"]);
}

fn until(ready: impl Fn() -> bool) {
    let start = Instant::now();
    while !ready() {
        assert!(start.elapsed() < Duration::from_secs(15), "barrier timeout");
        thread::sleep(Duration::from_millis(5));
    }
}

#[test]
#[ignore = "invoked by scripts/migration/p4-01-lock-parity.mjs"]
fn parity_worker() {
    let name = std::env::var("P4_LOCK_FIXTURE").unwrap();
    assert!(name.starts_with("p4-01-") && Path::new(&name).components().count() == 1);
    let dir = temp_base().join(name);
    let lock = state_lock_path(&dir);
    let file = dir.join("state.json");
    let opts = LockOptions::default();
    let action = std::env::var("P4_LOCK_ACTION").unwrap();
    match action.as_str() {
        "timeout" => assert_eq!(
            acquire_lock(&lock, short()).unwrap_err().kind(),
            ErrorKind::TimedOut
        ),
        "hold" => {
            let _guard = acquire_lock(&lock, opts).unwrap();
            fs::write(dir.join("held"), "").unwrap();
            until(|| {
                entries(&dir)
                    .iter()
                    .any(|n| n.starts_with("state.lock.owner-"))
            });
            thread::sleep(Duration::from_millis(300));
            fs::write(dir.join("leaving"), "").unwrap();
        }
        "wait" => {
            until(|| dir.join("held").exists());
            let start = Instant::now();
            let _guard = acquire_lock(&lock, opts).unwrap();
            assert!(dir.join("leaving").exists(), "Rust stole a live JS lock");
            fs::write(dir.join("waited"), start.elapsed().as_millis().to_string()).unwrap();
        }
        "crash" => {
            let _guard = acquire_lock(&lock, opts).unwrap();
            process::exit(0); // deliberately bypass Drop
        }
        "reap" => {
            let _guard = acquire_lock(&lock, opts).unwrap();
            fs::write(dir.join("reaped"), "").unwrap();
        }
        "rust0" | "rust1" => {
            for i in 0..25 {
                fs::write(dir.join(format!("{action}-{i}")), "").unwrap();
                until(|| {
                    ["js0", "js1", "rust0", "rust1"]
                        .iter()
                        .all(|n| dir.join(format!("{n}-{i}")).exists())
                });
                update_trajectory_state(&dir, opts, |state| {
                    state["count"] = json!(state["count"].as_u64().unwrap() + 1);
                    state["trace"].as_array_mut().unwrap().push(json!(action));
                    Ok(Some(()))
                })
                .unwrap();
            }
        }
        "failure" => {
            #[cfg(windows)]
            {
                let _held = exclusive(&file);
                let err = write_atomic(&file, b"bad").unwrap_err();
                assert!(matches!(err.raw_os_error(), Some(5 | 32 | 33)));
            }
            #[cfg(not(windows))]
            {
                let blocked = dir.join("blocked");
                fs::create_dir(&blocked).unwrap();
                fs::rename(&file, blocked.join("state.json")).unwrap();
                write_atomic(&blocked, b"bad").unwrap_err();
                fs::rename(blocked.join("state.json"), &file).unwrap();
                fs::remove_dir(blocked).unwrap();
            }
            assert_eq!(entries(&dir), ["state.json"]);
        }
        _ => panic!("unexpected action"),
    }
}

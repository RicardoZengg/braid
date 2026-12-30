//! Headless driver for scripts/migration/p2-events-parity.mjs. No production CLI.
use braid_core::events::read_job_event_timeline as read;
use serde::Deserialize;
use std::env;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::path::PathBuf;
use std::time::{Duration, Instant, SystemTime};

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "lowercase")]
enum Action {
    Replace,
    Rotate,
    Append,
    Read {
        cap: Option<usize>,
        offset: Option<u64>,
    },
}

#[test]
#[ignore = "invoked by the parity script with an isolated fixture directory"]
fn replay() {
    let dir = PathBuf::from(env::var_os("P2_EVENTS_DIR").unwrap());
    let actions: Vec<Action> =
        serde_json::from_reader(File::open(dir.join("plan.json")).unwrap()).unwrap();
    let root = dir.join("rust");
    fs::create_dir(&root).unwrap();
    let path = root.join("events.jsonl");
    for (i, action) in actions.into_iter().enumerate() {
        match action {
            Action::Read { cap, offset } => {
                let result = read(path.to_str(), cap, offset);
                println!("P2 {}", result.to_json().unwrap());
            }
            _ => {
                if matches!(action, Action::Rotate) {
                    fs::rename(&path, root.join(format!("old-{i}"))).unwrap();
                }
                let mut out = if matches!(action, Action::Append) {
                    OpenOptions::new().append(true).open(&path).unwrap()
                } else {
                    File::create(&path).unwrap()
                };
                let mut chunk = File::open(dir.join(i.to_string())).unwrap();
                io::copy(&mut chunk, &mut out).unwrap();
                out.flush().unwrap();
                if matches!(action, Action::Replace) {
                    out.set_modified(
                        SystemTime::UNIX_EPOCH + Duration::from_secs(1_700_000_000 + i as u64),
                    )
                    .unwrap();
                }
            }
        }
    }
}

// Query the test process, not the shell's own working set. The probe runs
// outside the timed call and before serializing any timeline.
#[cfg(windows)]
fn peak_mib() -> f64 {
    let query = format!("(Get-Process -Id {}).PeakWorkingSet64", std::process::id());
    let out = std::process::Command::new("pwsh")
        .args(["-NoProfile", "-NonInteractive", "-Command", &query])
        .output()
        .unwrap();
    assert!(out.status.success());
    String::from_utf8(out.stdout)
        .unwrap()
        .trim()
        .parse::<f64>()
        .unwrap()
        / 1048576.
}

#[cfg(target_os = "linux")]
fn peak_mib() -> f64 {
    fs::read_to_string("/proc/self/status")
        .unwrap()
        .lines()
        .find_map(|s| s.strip_prefix("VmHWM:"))
        .unwrap()
        .split_whitespace()
        .next()
        .unwrap()
        .parse::<f64>()
        .unwrap()
        / 1024.
}

#[cfg(not(any(windows, target_os = "linux")))]
fn peak_mib() -> f64 {
    f64::NAN
}

fn hot(path: &str, first: &braid_core::events::TimelineOutput, lines: &str) {
    let mut hit = Vec::new();
    let mut delta = Vec::new();
    let mut refresh = Vec::new();
    for _ in lines.lines() {
        let start = Instant::now();
        let out = read(Some(path), None, None);
        hit.push(start.elapsed().as_secs_f64() * 1000.);
        assert_eq!(&out, first);
    }
    let mut offset = first.byte_offset;
    for (i, line) in lines.lines().enumerate() {
        writeln!(
            OpenOptions::new().append(true).open(path).unwrap(),
            "{line}"
        )
        .unwrap();
        let next = offset + line.len() as u64 + 1;
        for partial in [i % 2 == 1, i % 2 == 0] {
            let start = Instant::now();
            let out = read(Some(path), None, partial.then_some(offset));
            let ms = start.elapsed().as_secs_f64() * 1000.;
            assert_eq!(out.byte_offset, next);
            if partial {
                delta.push(ms);
                assert_eq!(out.total_thinking, 1);
                assert!(out.telemetry.partial);
            } else {
                refresh.push(ms);
                assert_eq!(out.total_thinking, first.total_thinking + i as u64 + 1);
                assert_eq!(out.timing_ms, first.timing_ms);
            }
        }
        offset = next;
    }
    let stats = serde_json::json!({"hitMs":hit,"offsetMs":delta,"refreshMs":refresh});
    println!("P2 {stats}");
}

#[test]
#[ignore = "independent release first-read process for the parity script"]
fn benchmark() {
    let path = env::var("P2_EVENTS_FILE").unwrap();
    let rss = env::var_os("P2_RSS").is_some();
    let before = rss.then(peak_mib);
    let start = Instant::now();
    let result = read(Some(&path), None, None);
    let first = start.elapsed().as_secs_f64() * 1000.;
    let peak = rss.then(peak_mib);
    let metrics = serde_json::json!({"firstMs":first,"peakMiB":peak,"deltaMiB":peak.zip(before).map(|(p,b)|p-b)});
    println!("P2 {metrics}");
    println!("P2 {}", result.to_json().unwrap());
    if let Ok(lines) = env::var("P2_HOT") {
        hot(&path, &result, &lines);
    }
}

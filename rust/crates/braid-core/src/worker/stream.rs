use super::{
    CLEANUP, Execution, MAX_EXECUTION, Stop, ask_timeout, now,
    pipes::{self, Pulse},
    protocol::Session,
    redaction::redact,
    stamp, tail,
};
use crate::{
    CoreError, EffectState, ErrorCategory,
    events::{self, TimelineItem, TimelineOutput, TimelineState},
    lock, observation,
    process::{ManagedProcess, ProcessIdentity, SpawnSpec},
    reader::state,
    store::{StoreResult, jobs},
};
use serde_json::{Value, json};
use std::fs::{self, File};
use std::io::{self, BufRead, BufReader, Write};
use std::path::Path;
use std::time::{Duration, Instant};

/// `job` is the current, already registered worker, not a dispatch request.
pub struct Stream<'a> {
    pub dir: &'a Path,
    pub job: &'a Value,
    pub spec: SpawnSpec,
    pub input: Option<Vec<u8>>,
    pub hard_timeout: Option<Duration>,
    pub grace: Duration,
    pub cleanup: Duration,
    pub tool_stall: Duration,
}

impl<'a> Stream<'a> {
    pub fn new(dir: &'a Path, job: &'a Value, spec: SpawnSpec) -> Self {
        Self {
            dir,
            job,
            spec,
            input: None,
            hard_timeout: None,
            grace: Duration::from_secs(15),
            cleanup: CLEANUP,
            tool_stall: Duration::from_secs(600),
        }
    }
}

#[derive(Debug)]
pub struct Run {
    pub job: Value,
    pub execution: Option<Execution>,
    pub timeline: TimelineOutput,
    pub progress: Value,
    /// Diagnostic partial output on failure. Only `done` authorizes delivery as a reply.
    pub response: String,
    pub native: Value,
    pub usage: Value,
    pub status: &'static str,
    pub reason: Option<&'static str>,
    pub warnings: Vec<String>,
}

pub(super) const INVALID: CoreError = CoreError {
    category: ErrorCategory::InvalidInput,
    effect: EffectState::NotApplied,
};
const STALE: CoreError = CoreError {
    category: ErrorCategory::StaleEvidence,
    effect: EffectState::NotApplied,
};
fn running(state: &Value, expected: &Value) -> StoreResult<usize> {
    let mut jobs = state["jobs"]
        .as_array()
        .ok_or(STALE)?
        .iter()
        .enumerate()
        .filter(|(_, j)| j["id"] == expected["id"]);
    let (i, j) = jobs.next().ok_or(STALE)?;
    if jobs.next().is_some()
        || j["status"] != "running"
        || !jobs::same_target_execution(j, expected)
        || j["workflow"]["resume_claim_token"] != expected["workflow"]["resume_claim_token"]
        || ["target", "result_file", "events_file", "progress_file"]
            .iter()
            .any(|k| j[k] != expected[k])
    {
        return Err(STALE);
    }
    Ok(i)
}

pub(super) fn current(dir: &Path, job: &Value) -> StoreResult<Value> {
    let mut state = state::load_state(dir)?;
    let i = running(&state, job)?;
    Ok(state["jobs"][i].take())
}

// P4's Report covers terminal fields only. Bind session/summary on the raw running
// record under the same JS lock, never by writing a normalized read projection.
pub(super) fn annotate(dir: &Path, expected: &Value, fields: Value) -> StoreResult<Value> {
    let mut result = Err(STALE);
    lock::update_trajectory_state(dir,Default::default(),|s| {
        result=(|| {
            let validate=|s:&Value| state::decode_state(&serde_json::to_vec(s).map_err(|_|INVALID)?).map(|_|());
            validate(s)?;
            let i=running(s,expected)?;
            if let Some(id)=fields["conversation_id"].as_str() {
                let key=expected["id"].as_str().ok_or(INVALID)?;
                s["sessions"][key]=json!({"target":expected["target"],"conversation_id":id,"updated_at":stamp(now())});
            }
            s["jobs"][i].as_object_mut().ok_or(INVALID)?.extend(fields.as_object().ok_or(INVALID)?.clone());
            validate(s)?;
            Ok(s["jobs"][i].clone())
        })();
        Ok(result.is_ok().then_some(()))
    }).map_err(|_| CoreError{category:ErrorCategory::ExecutionFailed,effect:EffectState::Unknown})?;
    result
}

struct Live<'a> {
    session: Session<'a>,
    timeline: TimelineState,
    offset: u64,
    log: File,
    pending: Vec<u8>,
    err_line: Vec<u8>,
    stderr: Vec<u8>,
    terminal: Option<Instant>,
    last_event: Option<String>,
    last_progress: Option<String>,
    effective: Instant,
    activity: Instant,
    intervals: Vec<u64>,
    touched: Vec<String>,
    snapshot: Value,
    published: Option<Instant>,
}

fn push_touched(out: &mut Vec<String>, raw: Option<&str>) {
    let Some(path) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return;
    };
    if out.len() < 100 && !out.iter().any(|existing| existing == path) {
        out.push(path.to_owned());
    }
}

fn collect_touched_files(driver: &str, e: &Value, out: &mut Vec<String>) {
    match driver {
        "agy" => {
            if e["event"] == "step_update" {
                let su = &e["step_update"];
                if su["step_type"] == "tool" {
                    let name = su["tool_name"]
                        .as_str()
                        .or_else(|| su["tool_info"]["name"].as_str())
                        .unwrap_or_default()
                        .to_ascii_lowercase();
                    if name.contains("write_file") || name.contains("edit_file") {
                        push_touched(out, su["tool_info"]["parameters"]["Path"].as_str());
                    }
                }
            }
        }
        "codex" => {
            let item = &e["item"];
            if item["type"] == "file_change"
                && let Some(changes) = item["changes"].as_array()
            {
                for change in changes {
                    push_touched(out, change["path"].as_str());
                }
            }
        }
        "claude" => {
            if e["type"] == "assistant"
                && let Some(blocks) = e["message"]["content"].as_array()
            {
                for block in blocks {
                    if block["type"] == "tool_use" {
                        let name = block["name"]
                            .as_str()
                            .unwrap_or_default()
                            .to_ascii_lowercase();
                        if matches!(
                            name.as_str(),
                            "edit" | "write" | "multiedit" | "notebookedit"
                        ) {
                            let input = &block["input"];
                            push_touched(
                                out,
                                input["file_path"]
                                    .as_str()
                                    .or_else(|| input["notebook_path"].as_str())
                                    .or_else(|| input["path"].as_str()),
                            );
                        }
                    }
                }
            }
        }
        "dsh" => {
            if matches!(e["type"].as_str(), Some("tool_call" | "tool/call")) {
                let name = e["name"]
                    .as_str()
                    .or_else(|| e["tool"].as_str())
                    .or_else(|| e["toolName"].as_str())
                    .unwrap_or_default()
                    .to_ascii_lowercase();
                if name.contains("write") || name.contains("edit") || name.contains("patch") {
                    let input = ["input", "args", "arguments"]
                        .into_iter()
                        .map(|k| &e[k])
                        .find(|v| v.is_object());
                    if let Some(input) = input {
                        push_touched(
                            out,
                            input["path"]
                                .as_str()
                                .or_else(|| input["file_path"].as_str())
                                .or_else(|| input["filePath"].as_str()),
                        );
                    }
                }
            }
        }
        "grok" => {
            if matches!(e["type"].as_str(), Some("tool_call" | "tool_call_update")) {
                if let Some(locations) = e["locations"].as_array() {
                    for loc in locations {
                        push_touched(out, loc["path"].as_str());
                    }
                }
                let kind = e["kind"].as_str().unwrap_or_default().to_ascii_lowercase();
                let name = e["name"]
                    .as_str()
                    .or_else(|| e["tool"].as_str())
                    .or_else(|| e["toolName"].as_str())
                    .or_else(|| e["title"].as_str())
                    .unwrap_or_default()
                    .to_ascii_lowercase();
                let mutating = matches!(kind.as_str(), "edit" | "delete" | "move")
                    || matches!(
                        name.as_str(),
                        "write"
                            | "write_file"
                            | "edit"
                            | "edit_file"
                            | "search_replace"
                            | "hashline_edit"
                            | "strreplace"
                            | "multiedit"
                            | "notebookedit"
                            | "editnotebook"
                            | "patch"
                            | "delete"
                    );
                if mutating {
                    let input = ["rawInput", "input", "args", "arguments"]
                        .into_iter()
                        .map(|k| &e[k])
                        .find(|v| v.is_object());
                    if let Some(input) = input {
                        push_touched(
                            out,
                            input["path"]
                                .as_str()
                                .or_else(|| input["file_path"].as_str())
                                .or_else(|| input["filePath"].as_str())
                                .or_else(|| input["target_file"].as_str()),
                        );
                    }
                }
            }
        }
        _ => {}
    }
}

impl<'a> Live<'a> {
    fn open(job: &'a Value, start: Instant) -> io::Result<Self> {
        let path = job["events_file"]
            .as_str()
            .ok_or(io::ErrorKind::InvalidInput)?;
        let mut options = File::options();
        options.create(true).append(true).read(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
        let mut log = options.open(path)?;
        let mut timeline = TimelineState::default();
        // A resumed log contributes to P2, never to this turn's answer or grace timer.
        if log.metadata()?.len() > 0 {
            let mut reader = BufReader::new(&log);
            let mut buf = vec![];
            while reader.read_until(b'\n', &mut buf)? > 0 {
                events::consume_line(&buf, &mut timeline);
                if !buf.ends_with(b"\n") {
                    drop(reader);
                    log.write_all(b"\n")?;
                    break;
                }
                buf.clear();
            }
        }
        Ok(Self {
            session: Session::new(job["target"].as_str().unwrap()),
            timeline,
            offset: log.metadata()?.len(),
            log,
            pending: vec![],
            err_line: vec![],
            stderr: vec![],
            terminal: None,
            last_event: None,
            last_progress: None,
            effective: start,
            activity: start,
            intervals: vec![],
            touched: vec![],
            snapshot: Value::Null,
            published: None,
        })
    }

    fn line(&mut self, dir: &Path, job: &mut Value) -> io::Result<()> {
        let mut raw = std::mem::take(&mut self.pending);
        if raw.last() == Some(&b'\r') {
            raw.pop();
        }
        let time = stamp(now());
        let parsed = serde_json::from_slice::<Value>(&raw)
            .ok()
            .filter(Value::is_object);
        if let Some(e) = &parsed
            && ["ts", "timestamp", "time", "braid_ts"]
                .iter()
                .all(|k| e[k].is_null())
        {
            // Keep original key order, number spellings and tool previews.
            raw.truncate(raw.iter().rposition(|b| *b == b'}').unwrap());
            if !e.as_object().unwrap().is_empty() {
                raw.push(b',');
            }
            write!(raw, "\"braid_ts\":\"{time}\"}}")?;
        }
        raw.push(b'\n');
        self.log.write_all(&raw)?;
        self.offset += raw.len() as u64;
        events::consume_line(&raw, &mut self.timeline);
        if let Some(e) = parsed {
            collect_touched_files(self.session.driver, &e, &mut self.touched);
            self.last_event = Some(time.clone());
            if self.session.accept(&e) {
                let ms = self.effective.elapsed().as_millis() as u64;
                if self.last_progress.is_some() && ms > 0 {
                    self.intervals.push(ms);
                    if self.intervals.len() > 8 {
                        self.intervals.remove(0);
                    }
                }
                self.effective = Instant::now();
                self.last_progress = Some(time);
            }
            if self.session.terminal() {
                self.terminal.get_or_insert_with(Instant::now);
            }
            if let Some(id) = &self.session.conversation
                && job["conversation_id"] != *id
            {
                *job = annotate(dir, job, json!({"conversation_id":id}))
                    .map_err(|_| io::Error::other("session write failed"))?;
            }
        } else if !raw.iter().all(u8::is_ascii_whitespace) {
            self.session.warn("Invalid event retained in raw output.");
        }
        Ok(())
    }

    fn bytes(&mut self, dir: &Path, job: &mut Value, stderr: bool, data: &[u8]) -> io::Result<()> {
        self.activity = Instant::now();
        if stderr {
            self.stderr.extend_from_slice(data);
            self.stderr.drain(..self.stderr.len().saturating_sub(8192));
            if self.session.driver != "agy" {
                return Ok(());
            }
            for part in data.split_inclusive(|&b| b == b'\n') {
                if self.err_line.len() <= 65536 {
                    self.err_line.extend_from_slice(part);
                }
                if part.ends_with(b"\n") {
                    if self.err_line.len() <= 65536 {
                        self.session.stderr(&self.err_line);
                    }
                    self.err_line.clear();
                }
            }
        } else {
            for part in data.split_inclusive(|&b| b == b'\n') {
                if self.pending.len() + part.len() > 64 * 1024 * 1024 {
                    return Err(io::Error::other("event too large"));
                }
                if let Some(s) = part.strip_suffix(b"\n") {
                    self.pending.extend_from_slice(s);
                    self.line(dir, job)?;
                } else {
                    self.pending.extend_from_slice(part);
                }
            }
        }
        Ok(())
    }

    fn snapshot(&self) -> TimelineOutput {
        let mut out = self.timeline.snapshot();
        out.byte_offset = self.offset;
        out
    }

    fn publish(&mut self, job: &Value, tool_stall: Duration) -> io::Result<()> {
        let t = self.snapshot();
        let mut live = t.live_state.as_str();
        if self.session.agy_attempt > 0 {
            live = "reconnecting";
        }
        let mut snapshot = json!({"job_id":job["id"],"target":job["target"],"live_state":live,"phase":live,
            "active_tool":t.active_tool,"total_tool_calls":t.total_tool_calls,"total_thinking":t.total_thinking,
            "reconnect_attempt":t.reconnect_attempt.max(self.session.agy_attempt),"last_event_at":self.last_event,
            "last_progress_at":self.last_progress,"step_intervals_ms":self.intervals,"byte_offset":self.offset,
            "touched_files":self.touched,"usage":t.telemetry.context_usage,"stall_signal":null});
        if let Some(tool) = &t.active_tool {
            snapshot["active_tool"]["summary"] = redact(&tool.summary, true).into();
        }
        let recent=t.items.iter().filter_map(|item| if let TimelineItem::Tool(tool)=item {Some(json!({"tool":tool.tool,"status":tool.status,"input":redact(&tool.input_preview,true),"output":redact(&tool.output_preview,true)}))} else {None}).collect::<Vec<_>>();
        snapshot["recent_activities"] = Value::Array(recent);
        let text = if self.session.response.is_empty() {
            &t.streaming_text
        } else {
            &self.session.response
        };
        if !text.is_empty() {
            let short = tail(text, 1700);
            snapshot["latest_text"] =
                json!({"text":redact(short,true),"truncated":short.len()!=text.len()});
            snapshot["pending_decision"] =
                observation::parse_decision_block(tail(text, 12000), false);
        }
        let base = observation::stall_threshold_ms(job, &snapshot, &Value::Null);
        let threshold = if live == "tool_running" {
            tool_stall
        } else {
            Duration::from_millis(base.max(0) as u64)
        };
        let anchor = if matches!(live, "thinking" | "reconnecting") {
            self.effective
        } else {
            self.activity
        };
        let stalled = self.terminal.is_none()
            && base > 0
            && !threshold.is_zero()
            && anchor.elapsed() >= threshold;
        if stalled || live == "reconnecting" {
            let facts = json!({"observed_at":stamp(now()),"stall_ms":base,"tool_stall_ms":tool_stall.as_millis() as u64});
            snapshot["stall_signal"] = observation::classify_stall_signal(job, &snapshot, &facts);
        }
        if stalled {
            snapshot["live_state"] = "stalled".into();
            self.session
                .warn("No effective progress (advisory stall notice).");
        }
        snapshot["warnings"] = json!(self.session.warnings);
        let snapshot = observation::bound_snapshot(snapshot);
        if self.snapshot != snapshot {
            let path = job["progress_file"]
                .as_str()
                .ok_or(io::ErrorKind::InvalidInput)?;
            lock::write_atomic(Path::new(path), &serde_json::to_vec(&snapshot)?)?;
            self.snapshot = snapshot;
        }
        self.published = Some(Instant::now());
        Ok(())
    }
}

fn validate(opts: &Stream<'_>) -> StoreResult<()> {
    let job = opts.job;
    let id = job["id"].as_str().ok_or(INVALID)?;
    let jobs = opts.dir.join("jobs");
    if !opts.dir.is_absolute()
        || !matches!(
            job["target"].as_str(),
            Some("agy" | "codex" | "claude" | "dsh" | "grok")
        )
        || !job["pid"].is_u64()
        || !job["worker_started_at"].is_string()
        || !job["target_pid"].is_null()
        || id.is_empty()
        || !id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
        || !fs::symlink_metadata(&jobs).is_ok_and(|m| m.is_dir())
    {
        return Err(INVALID);
    }
    for (field, suffix) in [
        ("events_file", "events.jsonl"),
        ("progress_file", "progress.json"),
        ("result_file", "result.md"),
    ] {
        let file = jobs.join(format!("{id}.{suffix}"));
        if file != Path::new(job[field].as_str().ok_or(INVALID)?)
            || fs::symlink_metadata(&file).is_ok_and(|m| !m.is_file())
        {
            return Err(INVALID);
        }
    }
    Ok(())
}

/// Register while suspended. The caller's veto, persisted cancellation and stale evidence
/// all fail closed. No second spawn is attempted, even on a post-registration error.
pub fn run_streaming(
    mut opts: Stream<'_>,
    register: impl FnOnce(&ProcessIdentity) -> io::Result<bool>,
    mut canceled: impl FnMut() -> bool,
) -> StoreResult<Run> {
    validate(&opts)?;
    let dir = opts.dir;
    let mut job = current(dir, opts.job)?;
    let mut timeout = opts.hard_timeout;
    if timeout.is_none()
        && let Some(raw) = job["timeout"].as_str()
        && !raw.trim().eq_ignore_ascii_case("none")
    {
        timeout = Some(ask_timeout(Some(raw)).map_err(|_| INVALID)?);
    }
    if timeout.is_some_and(|t| t.is_zero() || t > MAX_EXECUTION) {
        return Err(INVALID);
    }
    let start = Instant::now();
    let wall = now();
    let at = stamp(wall);
    let deadline = timeout.map(|t| stamp(wall + t));
    let mut live = Live::open(opts.job, start).map_err(|_| CoreError {
        category: ErrorCategory::ExecutionFailed,
        effect: EffectState::NotApplied,
    })?;
    let mut canceled_seen = !job["cancel_requested_at"].is_null();
    let mut registration_error = None;
    pipes::configure(&mut opts.spec, &opts.input);
    let child = ManagedProcess::spawn_gated(opts.spec, |id| {
        canceled_seen |= canceled();
        if canceled_seen || !register(id)? {
            return Ok(false);
        }
        canceled_seen = canceled();
        if canceled_seen {
            return Ok(false);
        }
        let launch = jobs::Target {
            pid: id.pid.into(),
            identity: json!(id),
            started_at: &at,
            hard_deadline_at: deadline.as_deref(),
            cleanup: None,
        };
        match jobs::record_target(dir, &job, &launch) {
            Ok(j) => job = j,
            Err(e) => {
                registration_error = Some(e);
                return Ok(false);
            }
        }
        canceled_seen=canceled() || !current(dir,&job).map_err(|_|io::Error::other("registration changed"))?["cancel_requested_at"].is_null();
        Ok(!canceled_seen)
    });
    let mut execution = None;
    let mut reason = match child {
        Err(e) => {
            let latest = current(dir, &job)?;
            canceled_seen |= !latest["cancel_requested_at"].is_null();
            if let Some(error) = registration_error
                && !canceled_seen
            {
                return Err(error);
            }
            job = latest;
            live.session.native["launch_error"] = format!("{:?}", e.kind()).into();
            Some("launch_error")
        }
        Ok(child) => {
            let id = child.identity().clone();
            let mut checked = Instant::now();
            let mut stream_failed = false;
            let run = pipes::supervise(child, opts.input, opts.cleanup, |pulse| {
                if stream_failed {
                    return Some(Stop::StreamError);
                }
                let result = match pulse {
                    Pulse::Tick => {
                        if canceled() {
                            return Some(Stop::Canceled);
                        }
                        if timeout.is_some_and(|t| start.elapsed() >= t) {
                            return Some(Stop::HardTimeout);
                        }
                        if live.terminal.is_some_and(|t| t.elapsed() >= opts.grace) {
                            return Some(Stop::PostCompletionGrace);
                        }
                        if checked.elapsed() >= Duration::from_millis(100) {
                            checked = Instant::now();
                            match current(dir, &job) {
                                Ok(j) if !j["cancel_requested_at"].is_null() => {
                                    return Some(Stop::Canceled);
                                }
                                Err(_) => return Some(Stop::StreamError),
                                _ => (),
                            }
                        }
                        if live
                            .published
                            .is_none_or(|t| t.elapsed() >= Duration::from_millis(100))
                        {
                            live.publish(&job, opts.tool_stall)
                        } else {
                            Ok(())
                        }
                    }
                    Pulse::Bytes { stderr, data } => live.bytes(dir, &mut job, stderr, &data),
                    Pulse::Eof { stderr: false } if !live.pending.is_empty() => {
                        live.line(dir, &mut job)
                    }
                    Pulse::Eof { stderr: true } if live.err_line.len() <= 65536 => {
                        live.session.stderr(&live.err_line);
                        Ok(())
                    }
                    _ => Ok(()),
                };
                stream_failed = result.is_err();
                stream_failed.then_some(Stop::StreamError)
            });
            let receipt = jobs::Target {
                pid: id.pid.into(),
                identity: json!(id),
                started_at: &at,
                hard_deadline_at: deadline.as_deref(),
                cleanup: Some(json!(run.cleanup)),
            };
            job = jobs::record_target(dir, &job, &receipt)?;
            if !run.cleanup.confirmed {
                live.session.warn("Process-tree cleanup unconfirmed.");
            }
            let stderr = String::from_utf8_lossy(&live.stderr);
            let reason = live.session.conclude(run.exit_code, run.stop, &stderr);
            canceled_seen |= run.stop == Some(Stop::Canceled);
            execution = Some(run);
            reason
        }
    };
    if canceled_seen || canceled() || !job["cancel_requested_at"].is_null() {
        reason = Some(if job["tree_cleanup"]["confirmed"] == false {
            "incomplete_teardown"
        } else {
            "canceled"
        });
    }
    if live.publish(&job, opts.tool_stall).is_err() {
        reason.get_or_insert("stream_error");
    }
    let status = match reason {
        None => "done",
        Some("canceled") => "canceled",
        Some("hard_timeout")
            if job["conversation_id"]
                .as_str()
                .is_some_and(|s| !s.is_empty()) =>
        {
            "attention"
        }
        _ => "error",
    };
    let timeline = live.snapshot();
    let session = live.session;
    Ok(Run {
        job,
        execution,
        timeline,
        progress: live.snapshot,
        response: session.response,
        native: session.native,
        usage: session.usage,
        reason,
        status,
        warnings: session.warnings,
    })
}

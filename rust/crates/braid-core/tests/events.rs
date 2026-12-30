use braid_core::events::{
    TimelineCache, TimelineItem, TimelineOutput, TimelineState, ToolTiming, consume_line,
    normalize_event, read_job_event_timeline as read, read_job_event_timeline_in_cache as cached,
};
use serde_json::{Value, json};
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::SystemTime;

struct Fixture(PathBuf);
impl Fixture {
    fn new() -> Self {
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        let base = option_env!("CARGO_TARGET_TMPDIR")
            .map(PathBuf::from)
            .unwrap_or_else(std::env::temp_dir);
        fs::create_dir_all(&base).unwrap();
        let dir = base.join(format!(
            "braid-events-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir(&dir).unwrap();
        Self(dir.join("events.jsonl"))
    }
    fn path(&self) -> Option<&str> {
        self.0.to_str()
    }
    fn full(&self) -> TimelineOutput {
        read(self.path(), None, None)
    }
    fn append(&self, bytes: impl AsRef<[u8]>) {
        OpenOptions::new()
            .create(true)
            .append(true)
            .open(&self.0)
            .unwrap()
            .write_all(bytes.as_ref())
            .unwrap();
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        fs::remove_dir_all(self.0.parent().unwrap()).unwrap();
    }
}

fn timeline(events: &str) -> TimelineOutput {
    let mut state = TimelineState::default();
    for line in events.lines() {
        consume_line(line, &mut state);
    }
    state.snapshot()
}

fn wire(output: &TimelineOutput) -> Value {
    serde_json::from_str(&output.to_json().unwrap()).unwrap()
}

#[test]
fn absence_empty_and_bad_records() {
    let file = Fixture::new();
    let empty = read(None, None, None);
    assert_eq!(empty, file.full());
    assert_eq!(empty, read(file.path(), None, Some(5)));
    file.append("");
    assert_eq!(empty, file.full());
    assert_eq!(
        wire(&empty),
        json!({"items":[],"total_tool_calls":0,"total_thinking":0,"streaming_text":"","byte_offset":0,"truncated":false,
        "live_state":"initializing","active_tool":null,"reconnect_attempt":0,"last_event_ts":null,
        "timing_ms":{"tool_ms":0,"tool_samples":0},"telemetry":{"usage":null,"context_usage":null,"step_metrics":[],
        "speed":{"avg_tps":null,"peak_tps":null,"latest_tps":null},"timing_ms":{"tool_ms":0,"tool_samples":0,"model_ms":0,"ttft_ms":null,"has_timing":false}}})
    );
    file.append(b"\xff\nnull\r\n[]\n{broken\n{\"type\":\"text\",\"text\":\"a\xffb\"}\n{");
    let out = file.full();
    assert_eq!(out.streaming_text, "a�b");
    assert_eq!(out.byte_offset + 1, file.0.metadata().unwrap().len());
    let beyond = read(file.path(), None, Some(999));
    assert_eq!(beyond.byte_offset, 999);
    assert!(beyond.telemetry.partial);
}

#[test]
fn split_every_utf8_byte_crlf_and_multi_chunk_tail() {
    let file = Fixture::new();
    const SIZE: usize = 65536;
    let prefix = "{\"type\":\"text\",\"text\":\"";
    let mut data = String::new();
    for c in ['中', '🥝'] {
        for cut in 1..c.len_utf8() {
            let pad = SIZE - data.len() % SIZE - prefix.len() - cut;
            data.push_str(&" ".repeat(pad));
            data.push_str(&format!("{prefix}{c}\"}}\n"));
        }
    }
    let last = format!("{prefix}跨块\"}}\r");
    data.push_str(&" ".repeat(8 * SIZE - data.len() - last.len()));
    file.append(data + &last + "\n");
    let out = file.full();
    assert_eq!(out.byte_offset, 8 * SIZE as u64 + 1);
    let value = wire(&out);
    let texts = value["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|i| i["text"].as_str().unwrap())
        .collect::<Vec<_>>();
    assert_eq!(texts, ["中", "中", "🥝", "🥝", "🥝", "跨块"]);
    let tail = format!(
        "{}{{\"type\":\"thinking\",\"text\":\"🌱\"}}\r",
        " ".repeat(150000)
    );
    let cut = tail.find('🌱').unwrap() + 2;
    file.append(&tail.as_bytes()[..cut]);
    assert_eq!(file.full(), out);
    file.append(&tail.as_bytes()[cut..]);
    assert_eq!(file.full(), out);
    file.append("\n");
    let done = file.full();
    assert_eq!(done.byte_offset, out.byte_offset + tail.len() as u64 + 1);
    assert_eq!(done.total_thinking, 1);
    assert_eq!(wire(&done)["items"][6]["text"], "🌱");
    assert_eq!(file.full(), done);
}

#[test]
fn rewrite_rotation_shrink_and_missing_invalidate_cache() {
    let file = Fixture::new();
    let replace = |s: &str| {
        fs::write(
            &file.0,
            format!("{{\"type\":\"text\",\"text\":\"{s}\"}}\n{{"),
        )
        .unwrap()
    };
    replace("a");
    assert_eq!(file.full().streaming_text, "a");
    replace("b");
    File::options()
        .write(true)
        .open(&file.0)
        .unwrap()
        .set_modified(SystemTime::UNIX_EPOCH)
        .unwrap();
    assert_eq!(file.full().streaming_text, "b");
    fs::rename(&file.0, file.0.with_extension("old")).unwrap();
    replace("rotated");
    assert_eq!(file.full().streaming_text, "rotated");
    replace("z");
    assert_eq!(file.full().streaming_text, "z");
    fs::write(&file.0, []).unwrap();
    assert_eq!(file.full(), TimelineOutput::default());
    replace("abc");
    assert_eq!(file.full().items.len(), 1);
    fs::remove_file(&file.0).unwrap();
    assert_eq!(file.full(), TimelineOutput::default());
}

#[test]
fn append_delta_and_windows_are_independent() {
    let file = Fixture::new();
    file.append("{\"type\":\"text\",\"text\":\"start\"}\n");
    let mut cache = TimelineCache::new();
    let mut full = cached(&mut cache, file.path(), None, None);
    for i in 0..130 {
        for e in [
            json!({"type":"thinking","text":format!("t{i}")}),
            json!({"type":"tool_call","id":format!("t{i}"),"ts":i*10}),
            json!({"type":"tool_result","id":format!("t{i}"),"ts":i*10+5}),
            json!({"type":"usage","output_tokens":1,"ts":i*10+7}),
        ] {
            file.append(format!("{e}\n"));
        }
        let delta = cached(&mut cache, file.path(), None, Some(full.byte_offset));
        assert_eq!(delta.items.len(), 2);
        assert!(delta.telemetry.partial);
        assert_eq!(delta.timing_ms, ToolTiming::default());
        assert_eq!(delta.telemetry.timing_ms.tools, ToolTiming::default());
        let small = cached(&mut cache, file.path(), Some(1), None);
        assert_eq!(small.items, delta.items[1..]);
        full = cached(&mut cache, file.path(), Some(0), None);
        assert_eq!(full.total_thinking, i + 1);
        assert_eq!(full.total_tool_calls, i + 1);
        assert_eq!(
            full.timing_ms,
            ToolTiming {
                tool_ms: 5 * (i + 1),
                tool_samples: i + 1
            }
        );
        assert_eq!(full.byte_offset, delta.byte_offset);
        assert_eq!(full.telemetry.usage.as_ref().unwrap().steps, i + 1);
    }
    assert_eq!(full.items.len(), 250);
    assert!(full.truncated);
    assert_eq!(wire(&full)["items"][0]["text"], "t5");
    assert_eq!(full.streaming_text, "start");
    assert_eq!(full.telemetry.step_metrics.len(), 60);
    assert_eq!(full.telemetry.step_metrics.back().unwrap().step, 61);
    assert_eq!(full.telemetry.timing_ms.model_ms, 600);
    full.items.clear();
    full.timing_ms.tool_ms = 0;
    let again = cached(&mut cache, file.path(), None, None);
    assert_eq!(again.items.len(), 250);
    assert_eq!(again.timing_ms.tool_ms, 650);
}

#[test]
fn late_closes_reconnect_replay_and_overlap_union() {
    let mut s = TimelineState::new(1);
    let thought = json!({"type":"item.completed","item":{"type":"reasoning","id":"r"}});
    let close = json!({"type":"tool_result","id":"a","ts":30});
    for e in [
        &thought,
        &json!({"type":"tool_call","id":"a","tool":"read","input":"file","ts":10}),
        &json!({"type":"tool_call","id":"b","tool":"write","ts":20}),
        &close,
    ] {
        normalize_event(e, &mut s);
    }
    assert_eq!(s.snapshot().active_tool.unwrap().name, "write");
    normalize_event(&json!({"type":"tool_result","id":"b","ts":40}), &mut s);
    normalize_event(
        &json!({"type":"error","message":"Reconnecting 2/5"}),
        &mut s,
    );
    let retry = s.snapshot();
    assert_eq!(retry.reconnect_attempt, 2);
    assert_eq!(retry.live_state, "reconnecting");
    normalize_event(&thought, &mut s);
    normalize_event(
        &json!({"type":"tool_call_update","id":"a","status":"in_progress"}),
        &mut s,
    );
    let resumed = s.snapshot();
    assert_eq!(resumed.active_tool.unwrap().summary, "file");
    assert_eq!(resumed.reconnect_attempt, 0);
    for _ in 0..2 {
        normalize_event(&close, &mut s);
    }
    let end = s.snapshot();
    assert_eq!(end.items, retry.items);
    assert_eq!(end.total_tool_calls, 2);
    assert_eq!(end.total_thinking, 1);
    assert_eq!(
        end.timing_ms,
        ToolTiming {
            tool_ms: 30,
            tool_samples: 2
        }
    );
    assert!(end.active_tool.is_none());
    normalize_event(&json!({"type":"tool_call","id":"a","ts":5}), &mut s);
    assert_eq!(
        s.snapshot().timing_ms,
        ToolTiming {
            tool_ms: 35,
            tool_samples: 2
        }
    );
}

#[test]
fn index_retains_only_visible_and_running_tools() {
    let mut s = TimelineState::new(8);
    let long = "中🥝".repeat(1000);
    normalize_event(
        &json!({"type":"tool_call","id":"pending","tool":long,"input":long}),
        &mut s,
    );
    let active = s.snapshot().active_tool;
    for i in 0..5000 {
        normalize_event(&json!({"type":"tool_call","id":i+1}), &mut s);
        normalize_event(
            &json!({"type":"tool_result","id":i+1,"isError":i%2==0}),
            &mut s,
        );
        assert!(s.tool_index_len() <= 9);
    }
    for _ in 0..2 {
        normalize_event(
            &json!({"type":"tool_result","id":"pending","result":long}),
            &mut s,
        );
        assert_eq!(s.tool_index_len(), 8);
        normalize_event(&json!({"type":"tool_call_update","id":"pending"}), &mut s);
        assert_eq!(s.snapshot().active_tool, active);
    }
    normalize_event(&json!({"type":"tool_result","id":"pending"}), &mut s);
    assert_eq!(s.snapshot().total_tool_calls, 5001);
    assert_eq!(s.tool_index_len(), 8);
}

#[test]
fn five_dialects_merge_labels_status_and_text() {
    let result = timeline(
        r#"
        {"event":"step_update","step_update":{"step_type":"tool","step_index":0,"tool_name":"read"}}
        {"event":"step_update","step_update":{"step_type":"tool","step_index":0,"state":"DONE","tool_info":{"output":"ok"}}}
        {"type":"item.started","item":{"type":"command_execution","id":"c","command":"check"}}
        {"type":"item.completed","item":{"type":"command_execution","id":"c","exit_code":3,"result":"bad"}}
        {"type":"assistant","message":{"content":[{"type":"thinking","thinking":"plan"},{"type":"tool_use","id":"a","name":"Read","input":{"z":1,"a":2}}]}}
        {"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"a","content":"body"}]}}
        {"type":"tool/call","callId":"d","tool":"search","parameters":"--password demo"}
        {"type":"tool/result","callId":"d","isError":true}
        {"type":"tool_call","toolCallId":"g","toolName":"test"}
        {"type":"tool_call_update","toolCallId":"g","status":"in_progress","rawOutput":"part"}
        {"type":"tool_call_update","toolCallId":"g","status":"completed"}
        {"type":"text","data":"hello"}
        {"type":"text","data":" world"}
        {"type":"end","stopReason":"end_turn"}"#,
    );
    assert_eq!(result.total_tool_calls, 5);
    assert_eq!(result.total_thinking, 1);
    let items = &wire(&result)["items"];
    assert_eq!(items[0]["tool"], "read");
    assert_eq!(items[0]["status"], "done");
    assert_eq!(items[1]["output_preview"], "bad\n[exit 3]");
    assert_eq!(items[1]["status"], "error");
    assert_eq!(items[3]["input_preview"], r#"{"z":1,"a":2}"#);
    assert_eq!(items[4]["input_preview"], "--password [REDACTED]");
    assert_eq!(items[5]["output_preview"], "part");
    assert_eq!(result.streaming_text, "hello world");
    assert_eq!(result.live_state, "done");
}

#[test]
fn telemetry_aliases_cache_and_iso_arithmetic_keep_raw_timestamps() {
    let out = timeline(
        r#"
        {"type":"status","phase":"step_end","usage":{"inputTokens":10,"cache_read_input_tokens":5,"cache_creation_input_tokens":4},"ts":"1970-01-01T00:00:00Z"}
        {"type":"assistant","message":{"usage":{"prompt_tokens":20,"cached_input_tokens":10,"completion_tokens":8}},"timestamp":"1970-01-01T08:00:01.500+08:00"}
        {"type":"usage","output_tokens":6,"braid_ts":2500}
        {"type":"usage","input_tokens":0,"time":"1970-01-01T00:20:00Z"}"#,
    );
    assert_eq!(out.last_event_ts, Some(1200000));
    assert_eq!(wire(&out)["last_event_ts"], "1970-01-01T00:20:00Z");
    let data = out.telemetry;
    assert_eq!(data.usage.unwrap().total_tokens, 53.);
    assert_eq!(data.step_metrics[0].cache_hit_pct, Some(33.3));
    assert_eq!(data.step_metrics[1].cache_hit_pct, Some(50.));
    assert_eq!(data.step_metrics[1].duration_ms, Some(1500));
    assert_eq!(data.step_metrics[3].duration_ms, None);
    assert_eq!(data.speed.avg_tps, Some(5.7));
    assert_eq!(data.timing_ms.model_ms, 2500);
}

#[test]
fn utf16_caps_preserve_split_pairs_and_text_tail() {
    let out = timeline(&format!(
        "{}\n{}",
        json!({"type":"thinking","text":"x".repeat(5000)}),
        json!({"type":"text","text":format!("a🥝{}","b".repeat(1998))})
    ));
    let TimelineItem::Thinking { text, .. } = &out.items[0] else {
        panic!()
    };
    assert_eq!(text.encode_utf16().count(), 1200);
    assert!(text.ends_with('…'));
    assert!(out.to_json().unwrap().contains("…\\udd5d"));
    let lone = timeline(r#"{"type":"thinking","text":"\ud83e\ue000"}"#);
    assert!(lone.to_json().unwrap().contains("\\ud83e\u{e000}"));
}

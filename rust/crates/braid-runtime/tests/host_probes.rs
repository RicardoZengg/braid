use braid_runtime::host_probes::*;
use serde_json::json;
use std::{
    fs,
    io::{BufRead, BufReader, Read, Write},
    net::TcpListener,
    path::PathBuf,
    sync::atomic::{AtomicU64, Ordering},
    time::Duration,
};

struct Temp(PathBuf);

impl Temp {
    fn new() -> Self {
        static ID: AtomicU64 = AtomicU64::new(0);
        let base = option_env!("CARGO_TARGET_TMPDIR")
            .map(PathBuf::from)
            .unwrap_or_else(std::env::temp_dir);
        let dir = base.join(format!(
            "host-probes-{}-{}",
            std::process::id(),
            ID.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(base).unwrap();
        fs::create_dir(&dir).unwrap();
        Self(dir)
    }

    fn write(&self, name: &str, data: impl AsRef<[u8]>) -> PathBuf {
        let file = self.0.join(name);
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        fs::write(&file, data).unwrap();
        file
    }
}

impl Drop for Temp {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.0).unwrap();
    }
}

const PAGE: usize = 512;

fn varint(n: usize) -> Vec<u8> {
    assert!(n < 16384);
    if n < 128 {
        vec![n as u8]
    } else {
        vec![0x80 | (n >> 7) as u8, (n & 127) as u8]
    }
}

fn record(fields: &[(usize, &[u8])]) -> Vec<u8> {
    let mut bytes = vec![0];
    for (serial, _) in fields {
        bytes.extend(varint(*serial));
    }
    bytes[0] = bytes.len() as u8;
    for (_, data) in fields {
        bytes.extend_from_slice(data);
    }
    bytes
}

fn text(s: &str) -> (usize, &[u8]) {
    (13 + 2 * s.len(), s.as_bytes())
}

fn leaf(offset: usize, rows: &[Vec<u8>]) -> Vec<u8> {
    sized_leaf(PAGE, offset, rows)
}

fn sized_leaf(size: usize, offset: usize, rows: &[Vec<u8>]) -> Vec<u8> {
    let mut page = vec![0; size];
    page[offset] = 13;
    page[offset + 3..offset + 5].copy_from_slice(&(rows.len() as u16).to_be_bytes());
    let mut start = size;
    for (i, row) in rows.iter().enumerate() {
        let cell = [varint(row.len()), varint(i + 1), row.clone()].concat();
        start -= cell.len();
        page[start..start + cell.len()].copy_from_slice(&cell);
        let ptr = offset + 8 + i * 2;
        page[ptr..ptr + 2].copy_from_slice(&(start as u16).to_be_bytes());
    }
    page[offset + 5..offset + 7].copy_from_slice(&(start as u16).to_be_bytes());
    page
}

fn database(name: &str, columns: &str, rows: &[Vec<u8>]) -> Vec<u8> {
    sized_database(PAGE, name, columns, rows)
}

fn sized_database(size: usize, name: &str, columns: &str, rows: &[Vec<u8>]) -> Vec<u8> {
    let sql = format!("CREATE TABLE {name} ({columns})");
    let schema = record(&[text("table"), text(name), text(name), (1, &[2]), text(&sql)]);
    let mut db = sized_leaf(size, 100, &[schema]);
    db[..16].copy_from_slice(b"SQLite format 3\0");
    db[16..18].copy_from_slice(&u16::try_from(size).unwrap_or(1).to_be_bytes());
    db[18..24].copy_from_slice(&[2, 2, 0, 64, 32, 32]);
    db[27] = 1;
    db[31] = 2;
    db[43] = 1;
    db[47] = 4;
    db[59] = 1;
    db[95] = 1;
    db[96..100].copy_from_slice(&3_046_000u32.to_be_bytes());
    db.extend(sized_leaf(size, 0, rows));
    db
}

fn generation(idx: u8, bytes: &[u8]) -> Vec<u8> {
    record(&[(1, &[idx]), (12 + 2 * bytes.len(), bytes)])
}

#[test]
fn agy_decodes_ordered_generations_skipping_bad_wire_records() {
    let tmp = Temp::new();
    // chat: usage, context (with a category), ttft = 1s, streaming = 2s.
    let first = [
        10, 39, 34, 8, 16, 10, 24, 5, 40, 12, 72, 3, 74, 19, 82, 17, 8, 80, 26, 11, 10, 9, 10, 5,
        b'T', b'o', b'o', b'l', b's', 32, 7, 32, 100, 90, 2, 8, 1, 98, 2, 8, 2,
    ];
    let second = [10, 8, 34, 6, 16, 20, 24, 8, 40, 5];
    let mut rows = vec![generation(2, &second), generation(1, &first)];
    for bad in [0, 11, 12, 14, 15, 10, 0x80] {
        rows.push(generation(3, &[bad]));
    }
    tmp.write(
        "conversations/c1.db",
        database("gen_metadata", "idx INT, metadata BLOB", &rows),
    );
    let t = read_agy_session_telemetry("c1", Some(&tmp.0)).unwrap();
    assert_eq!(
        t["usage"],
        json!({"input_tokens":30,"cached_tokens":17,"output_tokens":13,
        "thinking_tokens":3,"total_tokens":60,"input_includes_cache":false})
    );
    assert_eq!(
        t["context_window"],
        json!({"used_tokens":80,"cached_tokens":12,"uncached_tokens":68,
        "limit_tokens":100,"percent":80,"suggest_handoff":true,"source":"agy_db",
        "categories":[{"label":"Tools","tokens":7}]})
    );
    assert_eq!(t["step_metrics"].as_array().unwrap().len(), 2);
    assert_eq!(t["step_metrics"][0]["cache_hit_pct"], 100);
    assert_eq!(t["step_metrics"][1]["cache_hit_pct"], 25);
    assert_eq!(
        t["speed"],
        json!({"avg_tps":2.5,"peak_tps":2.5,"latest_tps":2.5})
    );
    assert_eq!(
        t["timing_ms"],
        json!({"model_ms":3000,"ttft_ms":1000,"has_timing":true})
    );
    assert_eq!(read_agy_session_telemetry("c1", Some(&tmp.0)), Some(t));
    assert!(read_agy_session_telemetry("../c1", Some(&tmp.0)).is_none());
}

#[test]
fn agy_limits_and_renumbers_steps_but_sums_all_timing_and_usage() {
    let tmp = Temp::new();
    let rows: Vec<_> = (1..=62)
        .map(|n| {
            let data = [10, 10, 34, 4, 16, 1, 24, n, 98, 2, 8, 1];
            record(&[(0, &[]), (36, &data)])
        })
        .collect();
    tmp.write(
        "conversations/steps.db",
        sized_database(
            4096,
            "gen_metadata",
            "idx INTEGER PRIMARY KEY, data BLOB",
            &rows,
        ),
    );
    let t = read_agy_session_telemetry("steps", Some(&tmp.0)).unwrap();
    assert_eq!(t["usage"]["total_tokens"], 2015);
    assert_eq!(t["step_metrics"].as_array().unwrap().len(), 60);
    assert_eq!(t["step_metrics"][0]["step"], 1);
    assert_eq!(t["step_metrics"][0]["output_tokens"], 3);
    assert_eq!(
        t["timing_ms"],
        json!({"model_ms":62000,"ttft_ms":null,"has_timing":true})
    );
    assert_eq!(
        t["speed"],
        json!({"avg_tps":32.5,"peak_tps":62,"latest_tps":62})
    );
    assert!(t["context_window"].is_null());
}

// A WAL writer for fixtures. Checksum words use the magic's order, fields are always BE.
fn wal(big: bool, frames: &[(u32, u32, Vec<u8>)]) -> Vec<u8> {
    let mut a = 0u32;
    let mut b = 0u32;
    let mut update = |bytes: &[u8]| {
        for (i, &raw) in bytes.as_chunks::<4>().0.iter().enumerate() {
            let n = if big {
                u32::from_be_bytes(raw)
            } else {
                u32::from_le_bytes(raw)
            };
            if i % 2 == 0 {
                a = a.wrapping_add(b).wrapping_add(n);
            } else {
                b = b.wrapping_add(a).wrapping_add(n);
            }
        }
        [a.to_be_bytes(), b.to_be_bytes()].concat()
    };
    let magic = 0x377f0682u32 + u32::from(big);
    let mut bytes: Vec<_> = [magic, 3_007_000, PAGE as u32, 0, 123, 987]
        .into_iter()
        .flat_map(u32::to_be_bytes)
        .collect();
    bytes.extend(update(&bytes));
    for (page, size, payload) in frames {
        assert_eq!(payload.len(), PAGE);
        let prefix = [page.to_be_bytes(), size.to_be_bytes()].concat();
        update(&prefix);
        bytes.extend(prefix);
        bytes.extend_from_within(16..24);
        bytes.extend(update(payload));
        bytes.extend(payload);
    }
    bytes
}

#[test]
fn wal_only_publishes_valid_commits_and_invalidates_cached_telemetry() {
    let tmp = Temp::new();
    let row = |n| generation(1, &[10, 4, 34, 2, 16, n]);
    let db = database("gen_metadata", "idx INT, data BLOB", &[row(1)]);
    tmp.write("conversations/w.db", &db);
    let input =
        || read_agy_session_telemetry("w", Some(&tmp.0)).unwrap()["usage"]["input_tokens"].clone();
    assert_eq!(input(), 1);
    let frames = [
        (2, 0, leaf(0, &[row(2)])),
        (1, 2, db[..PAGE].to_vec()),
        (2, 0, leaf(0, &[row(3)])),
    ];
    let path = tmp.write("conversations/w.db-wal", wal(false, &frames));
    assert_eq!(input(), 2);
    let mut more = frames.to_vec();
    more.push((2, 2, leaf(0, &[row(4)])));
    let valid = wal(true, &more);
    fs::write(&path, &valid).unwrap();
    assert_eq!(input(), 4);
    for (n, offset) in [8, 16, 24 + 100].into_iter().enumerate() {
        let mut corrupt = valid.clone();
        corrupt[32 + (PAGE + 24) * 3 + offset] ^= 1;
        corrupt.resize(corrupt.len() + n + 1, 0);
        fs::write(&path, &corrupt).unwrap();
        assert_eq!(input(), 2);
        assert_eq!(fs::read(&path).unwrap(), corrupt);
    }
    assert!(!tmp.0.join("conversations/w.db-shm").exists());
}

#[test]
fn wal_can_supply_schema_and_new_pages_before_the_first_checkpoint() {
    let tmp = Temp::new();
    let mut empty = database("unused", "n", &[]);
    empty.truncate(PAGE);
    empty[31] = 1;
    empty[59] = 0;
    empty[100..].copy_from_slice(&leaf(100, &[])[100..]);
    let path = tmp.write("state.sqlite", empty);
    assert!(sqlite::read_table(&path, "threads").is_none());
    let full = threads(&["active"]);
    tmp.write(
        "state.sqlite-wal",
        wal(
            false,
            &[(1, 0, full[..PAGE].to_vec()), (2, 2, full[PAGE..].to_vec())],
        ),
    );
    assert!(!probe_codex_deleted("active", Some(&tmp.0)));
    assert!(probe_codex_deleted("other", Some(&tmp.0)));
}

#[test]
fn sqlite_64k_page_size_and_escaped_rowid_varint() {
    let tmp = Temp::new();
    let mut db = sized_database(65536, "sample", "id INTEGER PRIMARY KEY", &[]);
    let path = tmp.write("large.db", &db);
    assert!(sqlite::read_table(&path, "sample").unwrap().rows.is_empty());
    let leaf = &mut db[65536..];
    leaf[4..10].copy_from_slice(&[1, 255, 244, 0, 255, 244]);
    leaf[65524..].copy_from_slice(&[2, 255, 255, 255, 255, 255, 255, 255, 255, 255, 2, 0]);
    fs::write(&path, db).unwrap();
    assert_eq!(
        sqlite::read_table(&path, "sample").unwrap().rows[0][0],
        sqlite::Value::Int(-1)
    );
}

#[test]
fn sqlite_leaf_serial_types_quoted_columns_and_rowid_alias() {
    use sqlite::Value::*;
    let tmp = Temp::new();
    let row = record(&[
        (0, &[]),
        (0, &[]),
        (1, &[255]),
        (2, &[255, 254]),
        (3, &[128, 0, 0]),
        (4, &[0, 0, 0, 3]),
        (5, &[255; 6]),
        (6, &i64::MIN.to_be_bytes()),
        (7, &1.25f64.to_be_bytes()),
        (8, &[]),
        (9, &[]),
        (16, &[4, 2]),
        text("中"),
    ]);
    let db = database(
        "samples",
        "idx INTEGER PRIMARY KEY, [missing], `a,b`, \"a\"\"b\", c, d, e, f, g DECIMAL(10,2), h, i, j, k TEXT DEFAULT 'a,b', CHECK (d IN (1,3))",
        &[row],
    );
    let path = tmp.write("samples.db", db);
    let table = sqlite::read_table(&path, "samples").unwrap();
    assert_eq!(&table.columns[2..4], ["a,b", "a\"b"]);
    assert_eq!(table.columns.len(), 13);
    assert_eq!(
        table.rows[0],
        vec![
            Int(1),
            Null,
            Int(-1),
            Int(-2),
            Int(-8388608),
            Int(3),
            Int(-1),
            Int(i64::MIN),
            Real(1.25),
            Int(0),
            Int(1),
            Blob(vec![4, 2]),
            Text("中".into())
        ]
    );
}

#[test]
fn sqlite_reads_overflow_chain_and_rejects_cycles_or_truncation() {
    let tmp = Temp::new();
    let mut blob = vec![10, 4, 34, 2, 16, 7, 17];
    blob.extend([0; 8]); // ignored fixed64
    blob.extend([29, 0, 0, 0, 0, 34]); // ignored fixed32, then bytes
    blob.extend([0x89, 8]); // 1033 bytes, protobuf little-endian varint
    blob.resize(1056, 0);
    let body = record(&[(0, &[]), (12 + 2 * blob.len(), &blob)]);
    assert_eq!(body.len(), 1060);
    // 44 local bytes + two full overflow pages of 508 bytes each.
    let mut db = database("gen_metadata", "idx INTEGER PRIMARY KEY, data BLOB", &[]);
    db[31] = 4;
    let page = &mut db[PAGE..];
    page[3..10].copy_from_slice(&[0, 1, 1, 205, 0, 1, 205]);
    page[461..464].copy_from_slice(&[0x88, 0x24, 1]);
    page[464..508].copy_from_slice(&body[..44]);
    page[511] = 3;
    db.extend(4u32.to_be_bytes());
    db.extend(&body[44..552]);
    db.extend(0u32.to_be_bytes());
    db.extend(&body[552..]);
    let path = tmp.write("conversations/overflow.db", &db);
    let telemetry = read_agy_session_telemetry("overflow", Some(&tmp.0)).unwrap();
    assert_eq!(telemetry["usage"]["input_tokens"], 7);
    db[PAGE * 2 + 3] = 3;
    fs::write(&path, &db).unwrap();
    assert!(sqlite::read_table(&path, "gen_metadata").is_none());
    for n in [0, 16, 100, PAGE, PAGE * 2, db.len() - 1] {
        fs::write(&path, &db[..n]).unwrap();
        assert!(sqlite::read_table(&path, "gen_metadata").is_none());
    }
}

#[test]
fn sqlite_interior_pages_visit_both_children_and_stop_at_cycles() {
    let tmp = Temp::new();
    let mut db = database("threads", "id TEXT", &[]);
    db[31] = 4;
    let root = &mut db[PAGE..];
    root[..14].copy_from_slice(&[5, 0, 0, 0, 1, 1, 251, 0, 0, 0, 0, 4, 1, 251]);
    root[507..].copy_from_slice(&[0, 0, 0, 3, 1]);
    db.extend(leaf(0, &[record(&[text("left")])]));
    let mut right = leaf(0, &[record(&[text("right")])]);
    right[PAGE - 8] = 2;
    db.extend(right);
    let path = tmp.write("state.sqlite", &db);
    let table = sqlite::read_table(&path, "threads").unwrap();
    assert_eq!(table.rows[1][0], sqlite::Value::Text("right".into()));
    db[PAGE + 11] = 2;
    fs::write(&path, db).unwrap();
    assert!(sqlite::read_table(&path, "threads").is_none());
}

#[test]
fn rollout_separates_context_totals_and_step_timing() {
    let tmp = Temp::new();
    let data = r#"{"type":"event_msg","payload":{"type":"token_count","timestamp":"2026-12-11T07:24:04.977Z","info":{"last_token_usage":{"input_tokens":100,"output_tokens":10}}}}
bad line
{"type":"token_count","timestamp":"2026-12-11T07:24:34.977Z","info":{"model_context_window":570000,"last_token_usage":{"input_tokens":40861,"cached_input_tokens":34432,"output_tokens":3773}}}
{"type":"token_count","timestamp":"2026-12-11T07:24:35.477Z","info":{"last_token_usage":{"input_tokens":0},"total_token_usage":{"input_tokens":100000,"cached_input_tokens":50000,"output_tokens":4000,"reasoning_output_tokens":12,"total_tokens":104000}}}
{"type":"token_count","timestamp":"2026-12-11T07:24:36.477Z","info":{"last_token_usage":{"output_tokens":3}}}
{"type":"token_count","timestamp":"2026-12-11T07:40:36.477Z","info":{"last_token_usage":{"output_tokens":8}}}
{"type":"token_count""#;
    let file = tmp.write("sessions/2026/12/11/rollout-x-abc.jsonl", data);
    let read = || read_codex_rollout_telemetry("abc", Some(&tmp.0)).unwrap();
    let t = read();
    assert_eq!(
        t["context_window"],
        json!({"used_tokens":40861,"cached_tokens":34432,
        "uncached_tokens":6429,"limit_tokens":570000,"percent":7.2,"suggest_handoff":false,"source":"codex_rollout"})
    );
    assert_eq!(
        t["usage"],
        json!({"input_tokens":100000,"cached_tokens":50000,"output_tokens":4000,
        "reasoning_tokens":12,"total_tokens":104000,"input_includes_cache":true})
    );
    assert_eq!(t["step_metrics"].as_array().unwrap().len(), 4);
    assert_eq!(t["step_metrics"][1]["cache_hit_pct"], 84.3);
    assert_eq!(t["step_metrics"][1]["tok_per_s"], 125.8);
    assert!(t["step_metrics"][3]["duration_ms"].is_null());
    assert_eq!(
        t["speed"],
        json!({"avg_tps":64.4,"peak_tps":125.8,"latest_tps":3})
    );
    assert_eq!(
        t["timing_ms"],
        json!({"model_ms":31000,"ttft_ms":null,"has_timing":true})
    );
    assert_eq!(read(), t);
    let lines: Vec<_> = (1..=63).map(|ts| json!({"type":"token_count","timestamp":ts*1000,
        "info":{"last_token_usage":{"input_tokens":160000,"cached_input_tokens":190000,"output_tokens":ts}}}).to_string()).collect();
    fs::write(file, lines.join("\n")).unwrap();
    let t = read();
    assert_eq!(t["step_metrics"].as_array().unwrap().len(), 60);
    assert_eq!(t["step_metrics"][0]["step"], 4);
    assert_eq!(t["context_window"]["limit_tokens"], 200000);
    assert_eq!(t["context_window"]["suggest_handoff"], true);
    assert_eq!(t["context_window"]["cached_tokens"], 160000);
    assert_eq!(t["timing_ms"]["model_ms"], 60000);
    assert!(t["usage"].is_null());
    for id in ["", "../abc", "a\\abc", "a\0bc", &"x".repeat(129)] {
        assert!(read_codex_rollout_telemetry(id, Some(&tmp.0)).is_none());
    }
}

fn session(host: &str, id: &str, snapshot: &str) -> SessionRef {
    SessionRef {
        host: (!host.is_empty()).then(|| host.to_owned()),
        session_id: id.to_owned(),
        title_snapshot: Some(snapshot.to_owned()),
    }
}

#[test]
fn titles_prefer_live_then_host_then_snapshot_and_cache_by_revision() {
    let tmp = Temp::new();
    tmp.write(
        "storages/session_projcache/sessions/s.json",
        r#"{"record":{"rows":{"title":{"val":" Single  title "}}}}"#,
    );
    tmp.write("storages/session_projcache.json", r#"{"tables":{"sessions":{"s":{"rows":{"title":{"val":"ignored"}}},"a":{"rows":{"title":{"val":"Aggregate"}}}}}}"#);
    tmp.write("annotations/s.pbtxt", "title:'wrong host'");
    let ann = tmp.write("annotations/x.pbtxt", "title:'first'");
    tmp.write(
        "session_index.jsonl",
        "{\"id\":\"c\",\"thread_name\":\"old\"}\n{\"id\":\"c\",\"thread_name\":\"new\"}\n{\"id\":",
    );
    let refs = [
        session("", " s ", "snapshot"),
        session("dsh", "a", ""),
        session("agy", "x", ""),
        session("codex", "c", "snapshot"),
        session("", "c", "  fall\n back"),
        session("codex", "x", ""),
        session("agy", "s", ""),
        session("", "y", ""),
    ];
    let mut opts = ResolveSessionsOpts {
        dsh_home: Some(tmp.0.clone()),
        agy_dir: Some(tmp.0.clone()),
        codex_home: Some(tmp.0.clone()),
        current_host: Some("codex".into()),
        live_titles: [
            ("agy:s".into(), " Live ".into()),
            ("codex:y".into(), "Scoped".into()),
            ("y".into(), "raw".into()),
        ]
        .into(),
        ..Default::default()
    };
    let t = resolve_host_sessions(&refs, &opts);
    assert_eq!(t.flat["unknown:s"], "Single title");
    assert_eq!(t.flat["dsh:s"], t.flat["s"]);
    assert_eq!(t.by_key["dsh:a"].source, "dsh_projcache_agg");
    assert_eq!(t.flat["a"], "Aggregate");
    assert_eq!(t.flat["agy:s"], "Live");
    assert_eq!(t.by_key["agy:s"].source, "live");
    assert_eq!(t.flat["unknown:y"], "Scoped");
    assert_eq!(t.flat["codex:c"], "new");
    assert_eq!(t.by_key["codex:c"].source, "codex_index");
    assert_eq!(t.flat["unknown:c"], "fall back");
    assert_eq!(t.by_key["codex:x"].source, "none");
    assert!(!t.by_key["codex:x"].has_title);
    assert_eq!(t.flat["agy:x"], "first");
    let stamp = fs::metadata(&ann).unwrap().modified().unwrap();
    fs::write(&ann, "title:'other'").unwrap();
    fs::File::options()
        .write(true)
        .open(&ann)
        .unwrap()
        .set_modified(stamp)
        .unwrap();
    assert_eq!(resolve_host_sessions(&refs, &opts), t);
    opts.fresh = true;
    assert_eq!(resolve_host_sessions(&refs, &opts).flat["agy:x"], "other");
    opts.fresh = false;
    fs::write(&ann, "title:'longer'").unwrap();
    assert_eq!(resolve_host_sessions(&refs, &opts).flat["agy:x"], "longer");
}

#[test]
fn pbtxt_literals_join_bytes_before_utf8_and_whitespace_normalization() {
    assert_eq!(
        decode_pbtxt_title(r#"{title : "  \344\270" '\255\t' "\xe6\X96\x87\n\"A\"  "}"#).as_deref(),
        Some("中 文 \"A\"")
    );
    assert_eq!(
        decode_pbtxt_title("title:'委派' \"任务\"").as_deref(),
        Some("委派任务")
    );
    for invalid in [
        "subtitle:'x'",
        "title: 123",
        "title:' '",
        "title:\"a\" 'unclosed",
    ] {
        assert_eq!(decode_pbtxt_title(invalid), None);
    }
    assert_eq!(
        decode_pbtxt_title(&format!("title:'{}'", "a".repeat(170)))
            .unwrap()
            .len(),
        160
    );
}

#[test]
fn session_keys_visibility_and_safe_ids_use_host_rules() {
    let nested = json!({"root_caller":{"host":"codex-cli","session_id":"top","title_snapshot":"root"},
        "caller_host":"agy","caller_session_id":"child","caller_session_title":"nested"});
    assert_eq!(
        extract_session_refs_from_jobs(&[nested]),
        [
            session("codex-cli", "top", "root"),
            session("agy", "child", "nested")
        ]
    );
    assert_eq!(
        make_parent_session_key(Some("codex-cli"), "top"),
        "codex:top"
    );
    for bad in [".", "..", "s..x", "a/b", "\\", " ", "a\0", &"a".repeat(161)] {
        assert!(!is_safe_session_id(bad));
    }
    assert!(is_safe_session_id(" s._:@-1 "));
    assert_eq!(make_parent_session_key(None, ""), "__legacy__");
    assert_eq!(make_parent_session_key(Some("cli"), ""), "__cli__");
    assert_eq!(
        make_parent_session_key(Some("DSH"), " "),
        "__unidentified:dsh__"
    );
    assert_eq!(make_parent_session_key(Some("AGY"), " s "), "agy:s");
    let job = json!({"root_caller":{"host":"agy"},"caller_host":"codex"});
    assert!(is_job_visible_to_host(&job, None));
    assert!(!is_job_visible_to_host(&job, Some("codex")));
    assert!(is_job_visible_to_host(
        &json!({"caller_host":"cli"}),
        Some("agy")
    ));
}

fn threads(ids: &[&str]) -> Vec<u8> {
    let rows: Vec<_> = ids.iter().map(|id| record(&[text(id), (9, &[])])).collect();
    database("threads", "id TEXT, archived INTEGER", &rows)
}

#[test]
fn codex_requires_all_state_dbs_and_neither_live_nor_archived_rollout() {
    let tmp = Temp::new();
    let deleted = || probe_codex_deleted("s", Some(&tmp.0));
    assert!(!deleted());
    let older = tmp.write("state.sqlite", threads(&[]));
    assert!(!deleted());
    let newer = tmp.write("state_12.sqlite", threads(&["another"]));
    let middle = tmp.write("state_2.sqlite", threads(&[]));
    tmp.write("state_foo.sqlite", "not a DB");
    assert_eq!(list_codex_state_dbs(&tmp.0), [newer, middle, older.clone()]);
    assert!(deleted());
    assert!(!probe_codex_deleted("..", Some(&tmp.0)));
    assert!(!probe_codex_deleted("another", Some(&tmp.0)));
    for contents in [
        threads(&["s"]),
        database("threads", "thread_id TEXT", &[]),
        database("other", "id TEXT", &[]),
        vec![0; 128],
    ] {
        fs::write(&older, contents).unwrap();
        assert!(!deleted());
    }
    fs::write(older, threads(&[])).unwrap();
    assert!(deleted());
    for root in ["sessions", "archived_sessions"] {
        let path = tmp.write(&format!("{root}/2026/12/rollout-example-s.jsonl"), "");
        assert!(!deleted());
        fs::remove_file(path).unwrap();
    }
    let broken = Temp::new();
    broken.write("state.sqlite", threads(&["other"]));
    broken.write("sessions", "not a directory");
    assert!(has_codex_rollout_file("s", &broken.0).error);
    assert!(!probe_codex_deleted("s", Some(&broken.0)));
}

#[test]
fn codex_deletion_uses_wal_and_rejects_uncertain_evidence() {
    let tmp = Temp::new();
    tmp.write("state_5.sqlite", threads(&["other"]));
    let deleted = || probe_codex_deleted("s", Some(&tmp.0));
    let live = threads(&["s"])[PAGE..].to_vec();
    tmp.write("state_5.sqlite-wal", wal(false, &[(2, 0, live.clone())]));
    assert!(deleted());
    let valid = wal(false, &[(2, 2, live)]);
    tmp.write("state_5.sqlite-wal", &valid);
    assert!(!deleted());
    for offset in [0, 24, 40, 48, 128] {
        let mut bad = valid.clone();
        bad[offset] ^= 1;
        tmp.write("state_5.sqlite-wal", bad);
        assert!(!deleted());
    }
    tmp.write("state_5.sqlite-wal", &valid[..100]);
    assert!(!deleted());
}

#[test]
fn corrupt_cell_counts_cannot_hide_a_live_thread_in_an_older_database() {
    let tmp = Temp::new();
    tmp.write("state_3.sqlite", threads(&["other"]));
    let mut old = threads(&["live"]);
    old[PAGE + 4] = 0;
    tmp.write("state.sqlite", old);
    assert!(!probe_codex_deleted("live", Some(&tmp.0)));
}

#[test]
fn agy_requires_a_completed_404_not_found_and_sends_the_connect_contract() {
    for (status, body, delay, expected) in [
        (200, "not_found", false, false),
        (404, r#"{"code":"not_found"}"#, false, true),
        (404, "conversation not_found", false, true),
        (404, r#"{"code":"internal"}"#, false, false),
        (500, "not_found", false, false),
        (404, "not_found", true, false),
    ] {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap().to_string();
        let worker = std::thread::spawn(move || {
            listener.set_nonblocking(true).unwrap();
            let start = std::time::Instant::now();
            let mut socket = loop {
                match listener.accept() {
                    Ok((socket, _)) => break socket,
                    Err(e)
                        if e.kind() == std::io::ErrorKind::WouldBlock
                            && start.elapsed() < Duration::from_secs(3) =>
                    {
                        std::thread::yield_now()
                    }
                    Err(e) => panic!("mock accept failed: {e}"),
                }
            };
            socket.set_nonblocking(false).unwrap();
            socket
                .set_read_timeout(Some(Duration::from_secs(2)))
                .unwrap();
            let mut reader = BufReader::new(&socket);
            let mut headers = String::new();
            while !headers.ends_with("\r\n\r\n") {
                assert!(reader.read_line(&mut headers).unwrap() > 0);
            }
            assert!(
                headers.starts_with("POST /product.v1.ConversationService/GetConversation HTTP/")
            );
            let lower = headers.to_ascii_lowercase();
            assert!(lower.contains("content-type: application/json"));
            assert!(lower.contains("connect-protocol-version: 1"));
            assert!(lower.contains("x-antigravity-csrf-token: fixture"));
            let expected = br#"{"conversationId":"conv-1"}"#;
            let mut data = vec![0; expected.len()];
            reader.read_exact(&mut data).unwrap();
            assert_eq!(data, expected);
            if delay {
                std::thread::sleep(Duration::from_millis(350));
            }
            let _ = write!(
                socket,
                "HTTP/1.1 {status} Test\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
        });
        let timeout = if delay {
            Duration::from_millis(150)
        } else {
            Duration::from_secs(2)
        };
        let result = probe_agy_deleted("conv-1", Some(&addr), Some(" fixture "), timeout);
        worker.join().unwrap();
        assert_eq!(result, expected);
    }
    assert!(!probe_agy_deleted(
        "conv-1",
        Some(""),
        Some(""),
        Duration::from_secs(1)
    ));
}

fn no_artifacts(_: &[PathBuf]) -> std::io::Result<Vec<String>> {
    panic!("fixtures have no artifact references")
}

#[test]
fn sync_honors_config_layers_running_owners_and_live_ids_before_cleanup() {
    let tmp = Temp::new();
    let workspace = tmp.0.join("project");
    fs::create_dir_all(workspace.join(".braid")).unwrap();
    let dir = braid_core::reader::workspace::workspace_trajectory_dir(&tmp.0, &workspace).unwrap();
    fs::create_dir_all(&dir).unwrap();
    let state = json!({"workspace_root":workspace,"jobs":[
        {"id":"archived","target":"agy","status":"done","archived_at":"2025-02-03T12:00:00Z",
         "root_caller":{"host":"codex","session_id":"gone"},"caller_host":"dsh","caller_session_id":"different"},
        {"id":"running","target":"agy","status":"running","caller_host":"codex","caller_session_id":"busy"},
        {"id":"protected","target":"agy","status":"done","caller_host":"codex","caller_session_id":"busy"},
        {"id":"live","target":"agy","status":"done","caller_host":"codex","caller_session_id":"online"},
        {"id":"other","target":"agy","status":"done","caller_host":"dsh","caller_session_id":"gone"}
    ]});
    let file = dir.join("state.json");
    fs::write(&file, state.to_string()).unwrap();
    tmp.write("codex/state.sqlite", threads(&["another"]));
    let scan = |dry_run| {
        sync_deleted_host_sessions(
            &tmp.0,
            no_artifacts,
            SyncScope::All,
            HostProbe::Codex(Some(&tmp.0.join("codex"))),
            &SyncOptions {
                live_session_ids: &["online"],
                min_interval: Duration::ZERO,
                dry_run,
            },
        )
    };
    for config in [
        tmp.0.join("config.json"),
        dir.join("config.json"),
        workspace.join(".braid/config.json"),
    ] {
        for raw in [
            "[",
            "[]",
            r#"{"pruneDeletedHostSessions":false}"#,
            r#"{"pruneDeletedHostSessions":"false"}"#,
        ] {
            fs::write(&config, raw).unwrap();
            assert!(scan(false).deleted.is_empty());
            assert_eq!(fs::read_to_string(&file).unwrap(), state.to_string());
        }
        fs::write(config, "{}").unwrap();
    }
    assert_eq!(scan(true).matched, ["archived"]);
    assert_eq!(fs::read_to_string(&file).unwrap(), state.to_string());
    let report = scan(false);
    assert_eq!(report.deleted, ["archived"]);
    let updated: serde_json::Value = serde_json::from_slice(&fs::read(&file).unwrap()).unwrap();
    assert_eq!(
        updated["jobs"].as_array().unwrap(),
        &state["jobs"].as_array().unwrap()[1..]
    );
    assert!(scan(false).deleted.is_empty());
}

#[test]
fn sync_rotates_the_probe_budget_and_shares_live_evidence_across_scopes() {
    let tmp = Temp::new();
    let workspace = tmp.0.join("project");
    fs::create_dir(&workspace).unwrap();
    let dir = braid_core::reader::workspace::workspace_trajectory_dir(&tmp.0, &workspace).unwrap();
    fs::create_dir_all(&dir).unwrap();
    let jobs: Vec<_> = (0..10)
        .map(|i| {
            json!({"id":format!("job{i}"), "target":"agy", "status":"done",
        "caller_host":"dsh", "caller_session_id": format!("s{i}")})
        })
        .collect();
    let before = json!({"workspace_root":workspace,"jobs":jobs}).to_string();
    let file = dir.join("state.json");
    fs::write(&file, &before).unwrap();
    let gone = || json!({"live":false,"list":true,"stat":"ENOENT"});
    let probe = |id: &str| (id == "s9").then(gone);
    let scan = |opts: &SyncOptions<'_>| {
        sync_deleted_host_sessions(
            &tmp.0,
            no_artifacts,
            SyncScope::Trajectory(&dir),
            HostProbe::Dsh(&probe),
            opts,
        )
    };
    assert!(scan(&SyncOptions::default()).deleted.is_empty());
    assert!(scan(&SyncOptions::default()).throttled);
    let opts = SyncOptions {
        min_interval: Duration::ZERO,
        ..Default::default()
    };
    assert_eq!(scan(&opts).deleted, ["job9"]);
    let previous = fs::read(&file).unwrap();
    let rescan = sync_deleted_host_sessions(
        &tmp.0,
        no_artifacts,
        SyncScope::All,
        HostProbe::Dsh(&|_| Some(gone())),
        &opts,
    );
    assert!(
        rescan.sessions.is_empty(),
        "recent live evidence applies across scopes"
    );
    assert_eq!(fs::read(&file).unwrap(), previous);
}

#[test]
fn sync_rechecks_config_after_a_positive_host_probe() {
    let tmp = Temp::new();
    let workspace = tmp.0.join("project");
    fs::create_dir(&workspace).unwrap();
    let dir = braid_core::reader::workspace::workspace_trajectory_dir(&tmp.0, &workspace).unwrap();
    fs::create_dir_all(&dir).unwrap();
    let file = dir.join("state.json");
    let previous =
        json!({"workspace_root":workspace,"jobs":[{"id":"d1","target":"agy","status":"done",
        "caller_host":"dsh","caller_session_id":"s"}]})
        .to_string();
    fs::write(&file, &previous).unwrap();
    let change_config = |_: &str| {
        tmp.write("config.json", r#"{"pruneDeletedHostSessions":false}"#);
        Some(json!({"live":false,"list":true,"stat":"ENOENT"}))
    };
    let report = sync_deleted_host_sessions(
        &tmp.0,
        no_artifacts,
        SyncScope::Workspace(&workspace),
        HostProbe::Dsh(&change_config),
        &SyncOptions::default(),
    );
    assert_eq!(report.sessions, ["s"]);
    assert!(report.deleted.is_empty());
    assert_eq!(fs::read_to_string(file).unwrap(), previous);
}

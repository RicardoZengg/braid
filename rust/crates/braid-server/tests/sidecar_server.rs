//! Exercise the public entrypoint in a child so each server has its own home and environment.
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use serde_json::{Value, json};

#[test]
fn sidecar_process() {
    if let Ok(port) = std::env::var("BRAID_TEST_SIDECAR_PORT") {
        println!();
        braid_server::sidecar::run_sidecar(&["--port".into(), port]).unwrap();
    }
}

struct Server {
    root: PathBuf,
    child: Child,
    port: u16,
}

impl Drop for Server {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        fs::remove_dir_all(&self.root).unwrap();
    }
}

struct Response {
    status: u16,
    headers: String,
    body: Vec<u8>,
}

impl Response {
    fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .lines()
            .filter_map(|line| line.split_once(": "))
            .find_map(|(k, v)| k.eq_ignore_ascii_case(name).then_some(v))
    }

    fn json(&self) -> Value {
        serde_json::from_slice(&self.body).unwrap()
    }
}

impl Server {
    fn dsh() -> Self {
        Self::start("0", |cmd, _| {
            cmd.env("BRAID_SIDECAR_HOST", "dsh")
                .env("ANTIGRAVITY_CONVERSATION_ID", "unrelated")
                .env("ANTIGRAVITY_SIDECAR_UI_TOKEN", "test-only");
        })
    }

    fn dsh_post(&self, route: &str, payload: Value) -> Response {
        self.request(
            "POST",
            route,
            "X-Sidecar-Token: test-only\r\n",
            &payload.to_string(),
        )
    }

    fn post(&self, route: &str, payload: Value) -> Response {
        self.request(
            "POST",
            route,
            "Content-Type: application/json\r\n",
            &payload.to_string(),
        )
    }

    fn seed(&self) -> String {
        let dir = self.trajectory();
        let repo = self.root.join("repo");
        fs::create_dir_all(dir.join("jobs")).unwrap();
        let state = json!({"workspace_root":repo,"jobs":[
            {"id":"agy-one","target":"agy","cwd":repo,"status":"done","caller_host":"agy","caller_session_id":"parent",
             "started_at":"2026-01-02T00:00:00.000Z","finished_at":"2026-01-02T00:01:00.000Z", "conversation_id":"child",
             "events_file":dir.join("jobs/agy-one.events.jsonl"),"result_file":dir.join("jobs/agy-one.result.md")},
            {"id":"codex-two","target":"codex","cwd":repo,"status":"done","started_at":"2026-01-01T00:00:00.000Z","finished_at":"2026-01-01T00:01:00.000Z"}
        ],"sessions":{}});
        fs::write(dir.join("jobs/agy-one.result.md"), "Completed the task").unwrap();
        fs::write(dir.join("jobs/agy-one.events.jsonl"), "{}\n").unwrap();
        fs::write(dir.join("state.json"), state.to_string()).unwrap();
        dir.file_name().unwrap().to_str().unwrap().to_owned()
    }

    fn trajectory(&self) -> PathBuf {
        braid_core::reader::workspace::workspace_trajectory_dir(
            &self.root.join("home"),
            &self.root.join("repo"),
        )
        .unwrap()
    }

    fn start(port: &str, setup: impl FnOnce(&mut Command, &std::path::Path)) -> Self {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let root = PathBuf::from(option_env!("CARGO_TARGET_TMPDIR").unwrap_or("target/tmp")).join(
            format!(
                "sidecar-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ),
        );
        let root = std::path::absolute(root).unwrap();
        fs::create_dir_all(root.parent().unwrap()).unwrap();
        fs::create_dir(&root).unwrap();
        fs::create_dir_all(root.join("repo/.git")).unwrap();
        fs::create_dir(root.join("home")).unwrap();
        let mut cmd = Command::new(std::env::current_exe().unwrap());
        cmd.args([
            "--exact",
            "sidecar_process",
            "--nocapture",
            "--test-threads=1",
        ])
        .current_dir(root.join("repo"))
        .env("BRAID_TEST_SIDECAR_PORT", port)
        .env("BRAID_HOME", root.join("home"))
        .env("BRAID_CONFIG_DIR", root.join("home"))
        .env("BRAID_NO_UPDATE_CHECK", "1")
        .env("BRAID_UI_DIR", root.join("no-assets"))
        .env("HOME", &root)
        .env("USERPROFILE", &root)
        .stdin(Stdio::null())
        .stdout(Stdio::piped());
        for key in [
            "BRAID_CONFIG",
            "BRAID_SIDECAR_HOST",
            "BRAID_UI_STRICT_READ_AUTH",
            "BRAID_UI_ALLOWED_HOSTS",
            "ANTIGRAVITY_LS_ADDRESS",
            "ANTIGRAVITY_CSRF_TOKEN",
            "ANTIGRAVITY_SIDECAR_UI_TOKEN",
            "ANTIGRAVITY_CONVERSATION_ID",
        ] {
            cmd.env_remove(key);
        }
        for driver in ["AGY", "CODEX", "CLAUDE", "DSH", "GROK"] {
            cmd.env(format!("{driver}_BIN"), root.join("missing-driver"));
        }
        setup(&mut cmd, &root);
        let mut server = Self {
            root,
            child: cmd.spawn().unwrap(),
            port: 0,
        };
        let out = server.child.stdout.take().unwrap();
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            for line in BufReader::new(out).lines().map_while(Result::ok) {
                if let Some(port) = line.strip_prefix("[sidecar] listening on 127.0.0.1:") {
                    let _ = tx.send(port.parse::<u16>().unwrap());
                }
            }
        });
        server.port = rx
            .recv_timeout(Duration::from_secs(10))
            .expect("flushed startup handshake");
        server
    }

    fn connect(&self, method: &str, route: &str, headers: &str, body: &str) -> TcpStream {
        let mut socket = TcpStream::connect(("127.0.0.1", self.port)).unwrap();
        socket
            .set_read_timeout(Some(Duration::from_secs(8)))
            .unwrap();
        let host = if headers.starts_with("Host:") {
            String::new()
        } else {
            format!("Host: 127.0.0.1:{}\r\n", self.port)
        };
        write!(
            socket,
            "{method} {route} HTTP/1.1\r\n{host}{headers}Content-Length: {}\r\n\r\n{body}",
            body.len()
        )
        .unwrap();
        socket
    }

    fn request(&self, method: &str, route: &str, headers: &str, body: &str) -> Response {
        let mut socket = self.connect(
            method,
            route,
            &format!("{headers}Connection: close\r\n"),
            body,
        );
        let mut bytes = vec![];
        socket.read_to_end(&mut bytes).unwrap();
        let end = bytes.windows(4).position(|w| w == b"\r\n\r\n").unwrap();
        let headers = String::from_utf8(bytes[..end].to_vec()).unwrap();
        let status = headers
            .split_ascii_whitespace()
            .nth(1)
            .unwrap()
            .parse()
            .unwrap();
        Response {
            status,
            headers,
            body: bytes.split_off(end + 4),
        }
    }
}

#[test]
fn binds_loopback_and_avoids_occupied_or_browser_blocked_ports() {
    let busy = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let used = busy.local_addr().unwrap().port();
    for port in [&used.to_string(), "6000", "99999", "invalid"] {
        let server = Server::start(port, |_, _| {});
        assert!(server.port >= 1024 && ![used, 6000].contains(&server.port));
        let health = server.request("GET", "/api/health", "", "");
        assert_eq!(health.status, 200);
        assert_eq!(health.json(), json!({"ok":true}));
        assert!(health.headers.contains("cache-control: no-store"));
    }
}

#[test]
fn rejects_rebinding_cross_origin_and_unauthenticated_requests_before_routing() {
    let key = format!("fixture-{}", std::process::id());
    let server = Server::start("0", |cmd, _| {
        cmd.env("ANTIGRAVITY_SIDECAR_UI_TOKEN", &key)
            .env("BRAID_UI_STRICT_READ_AUTH", "1");
    });
    for headers in [
        "Host: attacker.invalid\r\n".to_owned(),
        "Host: localhost:1\r\n".into(),
        "Origin: null\r\n".into(),
        "Origin: https://attacker.invalid\r\n".into(),
        "Origin: http://localhost:1\r\n".into(),
        "Sec-Fetch-Site: cross-site\r\n".into(),
    ] {
        let denied = server.request(
            "POST",
            "/api/ctl",
            &format!("{headers}X-Sidecar-Token: {key}\r\n"),
            "{}",
        );
        assert_eq!(denied.status, 403);
        assert_eq!(denied.json()["ok"], false);
        assert!(!denied.json().to_string().contains(&key));
    }
    for header in ["", "X-Sidecar-Token: invalid\r\n"] {
        let denied = server.request("GET", "/api/health", header, "");
        assert_eq!(denied.status, 401);
        assert_eq!(denied.json(), json!({"ok":false,"error":"unauthorized"}));
        assert_eq!(
            server.request("POST", "/api/settings", header, "{").status,
            401
        );
    }
    for name in ["X-Sidecar-Token", "X-Braid-Token"] {
        let headers = format!(
            "Host: localhost:{}\r\nOrigin: http://127.0.0.1:{}\r\n{name}: {key}\r\n",
            server.port, server.port
        );
        assert_eq!(
            server.request("GET", "/api/health", &headers, "").status,
            200
        );
    }
}

#[test]
fn embedded_assets_support_head_gzip_and_weak_revalidation_only_on_ui_paths() {
    let s = Server::start("0", |_, _| {});
    for (path, mime, marker) in [
        ("/", "text/html", "<title>Braid</title>"),
        ("/sidebar", "text/html", "/sidecar-bridge.js"),
        ("/board.css", "text/css", "{"),
        ("/board.js", "application/javascript", "BraidBoard"),
        ("/sidecar-bridge.js", "application/javascript", "window"),
    ] {
        let raw = s.request("GET", path, "Accept-Encoding: gzip;q=0\r\n", "");
        assert_eq!(raw.status, 200, "{path}");
        assert_eq!(
            raw.header("content-type").unwrap(),
            format!("{mime}; charset=utf-8")
        );
        assert_eq!(raw.header("vary"), Some("Accept-Encoding"));
        assert_eq!(raw.header("cache-control"), Some("no-cache"));
        assert!(String::from_utf8_lossy(&raw.body).contains(marker));
        let tag = raw.header("etag").unwrap();
        assert_eq!(tag.len(), 18);
        let head = s.request("HEAD", path, "", "");
        assert_eq!(
            head.header("content-length").unwrap(),
            raw.body.len().to_string()
        );
        assert!(head.body.is_empty());
        let gz = s.request("GET", path, "Accept-Encoding: br, GZip;q=0.5\r\n", "");
        assert_eq!(gz.header("content-encoding"), Some("gzip"));
        assert_eq!(gz.header("etag"), Some(tag));
        let mut unpacked = vec![];
        flate2::read::GzDecoder::new(&gz.body[..])
            .read_to_end(&mut unpacked)
            .unwrap();
        assert_eq!(unpacked, raw.body);
        for candidate in [tag.to_owned(), format!("\"other\", W/{tag}"), "*".into()] {
            let cached = s.request("GET", path, &format!("If-None-Match: {candidate}\r\n"), "");
            assert_eq!(cached.status, 304);
            assert_eq!(cached.header("etag"), Some(tag));
            assert!(cached.body.is_empty());
        }
    }
    for path in [
        "/../board.js",
        "/%2E%2e/board.js",
        "/board.js%00",
        "/sync-dsh-client.mjs",
        "/sidecar/server.mjs",
        "/Cargo.toml",
    ] {
        assert_eq!(s.request("GET", path, "", "").status, 404);
    }
}

#[test]
fn development_assets_refresh_and_fall_back_without_restart() {
    let s = Server::start("0", |cmd, root| {
        fs::create_dir_all(root.join("src/ui")).unwrap();
        fs::create_dir(root.join("src/sidecar")).unwrap();
        fs::write(root.join("src/ui/braid-board.js"), b"v1").unwrap();
        fs::write(root.join("src/sidecar/sidecar-bridge.js"), b"bridge").unwrap();
        cmd.env("BRAID_UI_DIR", root.join("src/ui"));
    });
    assert_eq!(
        s.request("GET", "/sidecar-bridge.js", "", "").body,
        b"bridge"
    );
    let first = s.request("GET", "/board.js", "", "");
    assert_eq!(first.body, b"v1");
    let js = s.root.join("src/ui/braid-board.js");
    fs::write(&js, b"version 2").unwrap();
    let next = s.request("GET", "/board.js", "", "");
    assert_eq!(next.body, b"version 2");
    assert_ne!(first.header("etag"), next.header("etag"));
    fs::remove_file(js).unwrap();
    assert!(s.request("GET", "/board.js", "", "").body.len() > 1024);
}

struct Sse {
    socket: BufReader<TcpStream>,
    pending: String,
}

impl Sse {
    fn open(server: &Server, query: &str) -> Self {
        let socket = server.connect("GET", &format!("/api/events?{query}"), "", "");
        socket
            .set_read_timeout(Some(Duration::from_secs(19)))
            .unwrap();
        let mut socket = BufReader::new(socket);
        let mut headers = String::new();
        while !headers.ends_with("\r\n\r\n") {
            assert_ne!(socket.read_line(&mut headers).unwrap(), 0);
        }
        assert!(headers.starts_with("HTTP/1.1 200"), "{headers}");
        assert!(headers.contains("text/event-stream; charset=utf-8"));
        let mut stream = Self {
            socket,
            pending: String::new(),
        };
        assert_eq!(stream.event("ready")["ok"], true);
        stream
    }

    fn frame(&mut self) -> Option<String> {
        while !self.pending.contains("\n\n") {
            let mut line = String::new();
            self.socket.read_line(&mut line).unwrap();
            let size = usize::from_str_radix(line.trim(), 16).unwrap();
            if size == 0 {
                return None;
            }
            let mut chunk = vec![0; size + 2];
            self.socket.read_exact(&mut chunk).unwrap();
            self.pending
                .push_str(std::str::from_utf8(&chunk[..size]).unwrap());
        }
        let end = self.pending.find("\n\n").unwrap() + 2;
        Some(self.pending.drain(..end).collect())
    }

    fn event(&mut self, expected: &str) -> Value {
        for _ in 0..10 {
            let frame = self.frame().expect("event before end of stream");
            if let Some(data) = frame.strip_prefix(&format!("event: {expected}\ndata: ")) {
                return serde_json::from_str(data).unwrap();
            }
            assert_ne!(
                frame, ": heartbeat\n\n",
                "no {expected} event before heartbeat"
            );
        }
        panic!("missing {expected}")
    }
}

#[test]
fn sse_picks_up_first_trajectory_and_coalesces_job_events_then_evicts_oldest() {
    let s = Server::start("0", |_, _| {});
    assert_eq!(
        s.request("GET", "/api/events?trajectoryId=missing", "", "")
            .status,
        404
    );
    let mut first = Sse::open(&s, "clientId=first");
    let jobs = s.trajectory().join("jobs");
    fs::create_dir_all(&jobs).unwrap();
    assert_eq!(first.event("board_changed")["reason"], "watch");
    for id in ["agy-1", "agy-2", "agy-1"] {
        fs::write(jobs.join(format!("{id}.events.jsonl")), b"{}\n").unwrap();
    }
    let batch = first.event("board_changed");
    assert_eq!(batch["timelineOnly"], true);
    let ids = batch["jobIds"].as_array().unwrap();
    assert_eq!(ids.len(), 2);
    assert!(ids.contains(&json!("agy-1")) && ids.contains(&json!("agy-2")));
    let mut second = Sse::open(&s, "clientId=second");
    let _third = Sse::open(&s, "clientId=third");
    assert_eq!(first.event("evicted")["reason"], "max_clients");
    assert!(first.frame().is_none());
    let _replacement = Sse::open(&s, "clientId=second");
    assert!(second.frame().is_none());
}

#[test]
fn sse_refreshes_repo_family_from_index_and_tracks_sibling_jobs() {
    use braid_core::reader::workspace::{repo_index_file_path, workspace_trajectory_dir};
    let s = Server::start("0", |_, _| {});
    let primary = s.seed();
    let home = s.root.join("home");
    let common = s.root.join("repo/.git");
    fs::write(common.join("HEAD"), "ref: refs/heads/main\n").unwrap();
    let sibling = s.root.join("linked");
    let admin = common.join("worktrees/linked");
    fs::create_dir(&sibling).unwrap();
    fs::create_dir_all(&admin).unwrap();
    fs::write(admin.join("commondir"), "../..\n").unwrap();
    fs::write(
        sibling.join(".git"),
        "gitdir: ../repo/.git/worktrees/linked\n",
    )
    .unwrap();
    let dir = workspace_trajectory_dir(&home, &sibling).unwrap();
    fs::create_dir_all(dir.join("jobs")).unwrap();
    let state = json!({"workspace_root":sibling,"jobs":[{"id":"agy-linked","target":"agy","status":"done","cwd":sibling}],"sessions":{}});
    fs::write(dir.join("state.json"), state.to_string()).unwrap();
    let mut stream = Sse::open(&s, "clientId=family");
    let index = repo_index_file_path(&home, &common).unwrap();
    let entry = json!({"common_git_dir":common, "trajectories":[{"workspace_root":sibling,"trajectory_dir":dir}]});
    fs::write(index, entry.to_string()).unwrap();
    let refresh = stream.event("board_changed");
    assert_eq!(refresh["reason"], "watch", "file: {}", refresh["file"]);
    fs::write(dir.join("jobs/agy-linked.events.jsonl"), "{}\n").unwrap();
    let changed = stream.event("board_changed");
    assert_eq!(changed["jobId"], "agy-linked");
    assert_eq!(changed["timelineOnly"], true);
    assert_eq!(
        s.request("GET", "/api/job?id=agy-linked", "", "").status,
        200
    );
    let pinned = s.post(
        "/api/ctl",
        json!({"action":"trajectory:jobs","trajectoryId":primary}),
    );
    assert_eq!(pinned.json()["jobs"].as_array().unwrap().len(), 2);
}

#[test]
fn idle_stream_accepts_eventsource_query_auth_and_sends_heartbeat() {
    let key = format!("stream-{}", std::process::id());
    let s = Server::start("0", |cmd, _| {
        cmd.env("ANTIGRAVITY_SIDECAR_UI_TOKEN", &key)
            .env("BRAID_UI_STRICT_READ_AUTH", "1");
    });
    assert_eq!(s.request("GET", "/api/events", "", "").status, 401);
    let mut stream = Sse::open(&s, &format!("token={key}"));
    assert_eq!(stream.frame().as_deref(), Some(": heartbeat\n\n"));
}

#[test]
fn settings_patch_persists_notifies_and_rejects_stale_or_non_global_writes() {
    let s = Server::start("0", |_, _| {});
    let mut stream = Sse::open(&s, "clientId=settings");
    let routing = s
        .post("/api/ctl", json!({"action":"routing:status"}))
        .json();
    assert!(routing["routing_revision"].is_string());
    let patch = json!({"agents":{"codex":{"enabled":false}},"ui":{"showSecondaryAgents":true}});
    let result = s.post(
        "/api/settings",
        json!({
            "scope":"global", "routing_revision":routing["routing_revision"], "patch":patch
        }),
    );
    assert_eq!(result.status, 200);
    assert_eq!(result.json()["enabled_agents"]["codex"], false);
    assert_eq!(stream.event("board_changed")["reason"], "settings:patch");

    let edit = json!({"agents":{"codex":{"enabled":true}}});
    let stale = s.post(
        "/api/ctl",
        json!({"action":"settings:patch","routing_revision":"outdated","patch":edit}),
    );
    assert_eq!(stale.status, 409);
    assert_eq!(stale.json()["code"], "ROUTING_CONFLICT");
    for scope in [json!("workspace"), json!(false)] {
        assert_eq!(
            s.post("/api/settings", json!({"scope":scope,"patch":edit}))
                .status,
            400
        );
    }
    let settings = s.request("GET", "/api/settings", "", "").json();
    assert_eq!(settings["enabled_agents"]["codex"], false);
    assert_eq!(settings["config"]["ui"]["showSecondaryAgents"], true);
    assert_eq!(
        PathBuf::from(settings["config_path"].as_str().unwrap()),
        s.root.join("home/config.json")
    );
}

#[test]
fn settings_targets_describe_installation_separately_from_the_model_picker() {
    let s = Server::start("0", |_, _| {});
    let settings = s.request("GET", "/api/settings?targets=1", "", "").json();
    let codex = &settings["targets"]["codex"];
    assert_eq!(codex["installed"], false);
    assert!(codex["binary"].is_null());
    assert_eq!(codex["driverReady"], true);
    let doctor = s.request("GET", "/api/doctor", "", "").json();
    assert_eq!(doctor["targets"]["codex"], *codex);
    let picker = s
        .request("GET", "/api/models?target=codex&fast=1", "", "")
        .json();
    assert!(picker["targets"]["codex"]["models"].is_array());
    assert_eq!(picker["defaults"], settings["config"]["defaults"]);
    assert_eq!(picker["mappings"], settings["config"]["mappings"]);
    let update = s.post("/api/ctl", json!({"action":"update:check"})).json();
    assert_eq!(update["update"]["reason"], "disabled");
    assert_eq!(
        update["update"]["install_mode"],
        settings["update"]["install_mode"]
    );
}

#[test]
fn dsh_reports_claim_once_and_settle_only_the_matching_attempt() {
    let s = Server::dsh();
    let tid = s.seed();
    let dir = s.trajectory();
    let path = dir.join("state.json");
    let mut state: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    for id in ["one", "two"] {
        state["jobs"].as_array_mut().unwrap().push(
            json!({"id":id,"target":"codex","status":"done",
            "caller_host":"dsh","caller_session_id":"chat","cwd":s.root.join("repo"),
            "started_at":"2026-01-01T00:00:00.000Z","finished_at":"2026-01-01T00:01:00.000Z"}),
        );
    }
    fs::write(&path, state.to_string()).unwrap();
    for job in &state["jobs"].as_array().unwrap()[2..] {
        braid_core::store::claims::queue_reinject(&dir, job, "result", "2026-01-01T00:02:00.000Z")
            .unwrap();
    }
    let claim = "/api/dsh/reports/claim";
    let ack = "/api/dsh/reports/ack";
    let scope = json!({"trajectoryId":tid,"sessions":{"chat":true}});
    assert_eq!(s.post(claim, scope.clone()).status, 401);
    let missing = s
        .dsh_post(claim, json!({"trajectoryId":tid,"sessions":{}}))
        .json();
    assert_eq!(missing["pending"], 2);
    let first = s.dsh_post(claim, scope.clone()).json();
    assert_eq!(first["send"]["sessionId"], "chat");
    assert_eq!(first["send"]["text"], "result");
    let second = s.dsh_post(claim, scope.clone()).json();
    assert_eq!(second["send"]["jobId"], "two");
    assert!(s.dsh_post(claim, scope.clone()).json()["send"].is_null());
    let ack_one = json!({"attemptId":first["attemptId"],"delivered":true});
    assert_eq!(s.post(ack, ack_one.clone()).status, 401);
    assert_eq!(s.dsh_post(ack, ack_one.clone()).status, 200);
    assert_eq!(s.dsh_post(ack, ack_one).status, 409);
    assert_eq!(
        s.dsh_post(
            ack,
            json!({"attemptId":second["attemptId"],"delivered":false})
        )
        .status,
        200
    );
    assert!(s.dsh_post(claim, scope).json()["send"].is_null());
    let saved: Value = serde_json::from_slice(&fs::read(path).unwrap()).unwrap();
    assert_eq!(saved["jobs"][2]["report_reinject"]["status"], "delivered");
    assert_eq!(saved["jobs"][3]["report_reinject"]["status"], "unknown");
    assert!(saved["jobs"][3]["report_reinject"]["settled_at"].is_string());
}

#[test]
fn dsh_sync_requires_a_trusted_missing_session_and_never_accepts_deletion_ids() {
    let route = "/api/dsh/sync_deleted";
    let agy = Server::start("0", |_, _| {});
    assert_eq!(agy.post(route, json!({})).status, 404);
    let s = Server::dsh();
    let tid = s.seed();
    let path = s.trajectory().join("state.json");
    let mut state: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    for id in ["live", "unknown", "deleted"] {
        state["jobs"]
            .as_array_mut()
            .unwrap()
            .push(json!({"id":id,"target":"codex","status":"done",
            "caller_host":"dsh","caller_session_id":id,"archived_at":"2026-01-03T00:00:00.000Z"}));
    }
    fs::write(&path, state.to_string()).unwrap();
    let scope = json!({"trajectoryId":tid,"liveSessionIds":["live"],"ids":["agy-one"]});
    assert_eq!(s.post(route, scope.clone()).status, 401);
    let first = s.dsh_post(route, scope).json();
    assert_eq!(first["probe"], "unknown");
    let second = s
        .dsh_post(
            route,
            json!({"attemptId":first["attemptId"],"fact":{"stat":"empty","live":false}}),
        )
        .json();
    assert_eq!(second["probe"], "deleted");
    let ack =
        json!({"attemptId":second["attemptId"],"fact":{"stat":"ENOENT","live":false,"list":true}});
    assert_eq!(
        s.dsh_post(route, ack.clone()).json()["deleted"],
        json!(["deleted"])
    );
    assert_eq!(s.dsh_post(route, ack).status, 409);
    let saved: Value = serde_json::from_slice(&fs::read(path).unwrap()).unwrap();
    assert_eq!(
        saved["jobs"].as_array().unwrap(),
        &state["jobs"].as_array().unwrap()[..4]
    );
}

#[test]
fn trusted_dsh_board_uses_host_titles_and_never_inherits_agy_identity() {
    let s = Server::dsh();
    let tid = s.seed();
    let path = s.trajectory().join("state.json");
    let mut state: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    state["jobs"][1]["caller_host"] = "dsh".into();
    state["jobs"][1]["caller_session_id"] = "chat".into();
    fs::write(path, state.to_string()).unwrap();
    let mut body = json!({"action":"list","trajectoryId":tid,"host":"agy","callerHost":"agy",
        "sessionId":"chat","conversationId":"unrelated","liveTitles":{"dsh:chat":"实时标题"}});
    let board = s.dsh_post("/api/ctl", body.clone()).json();
    assert_eq!(board["jobs"].as_array().unwrap().len(), 1);
    assert_eq!(board["jobs"][0]["id"], "codex-two");
    assert_eq!(board["jobs"][0]["caller_match"], true);
    assert_eq!(board["session_titles"]["chat"], "实时标题");
    body["action"] = "trajectories:list".into();
    assert_eq!(
        s.dsh_post("/api/ctl", body).json()["trajectories"][0]["total"],
        1
    );
    assert_eq!(s.request("GET", "/api/board", "", "").status, 401);
    assert_eq!(
        s.dsh_post(
            "/api/ctl",
            json!({"action":"detail","id":"agy-one","trajectoryId":tid})
        )
        .status,
        404
    );
}

#[test]
fn read_routes_and_control_actions_share_their_public_response_shapes() {
    let s = Server::start("0", |_, _| {});
    s.seed();
    for (route, action, field) in [
        ("/api/board", "list", "jobs"),
        ("/api/job?id=agy-one", "detail", "job_id"),
        (
            "/api/export-markdown?id=agy-one",
            "export-markdown",
            "markdown",
        ),
        ("/api/trajectories", "trajectories:list", "session_titles"),
        ("/api/settings", "settings:get", "enabled_agents"),
        ("/api/models?target=codex", "models", "effective"),
        ("/api/doctor", "doctor", "targets"),
        ("/api/usage", "usage", "window_days"),
    ] {
        let get = s.request("GET", route, "", "");
        let post = s.post(
            "/api/ctl",
            json!({"action":action,"id":"agy-one","target":"codex"}),
        );
        assert_eq!((get.status, post.status), (200, 200), "{action}");
        assert!(!get.json()[field].is_null(), "{route}: {field}");
        assert_eq!(get.json()[field], post.json()[field], "{action}");
    }
    let diff = s.request("GET", "/api/diff?id=missing", "", "");
    assert_eq!(diff.status, 404);
    assert_eq!(diff.json()["job_id"], "missing");
    assert_eq!(
        s.post("/api/ctl", json!({"action":"diff","id":"missing"}))
            .json(),
        diff.json()
    );
    let summary = s.post(
        "/api/ctl",
        json!({"action":"handoff-summary","id":"agy-one"}),
    );
    assert_eq!(summary.json()["job_id"], "agy-one");
    let worktrees = s.post("/api/ctl", json!({"action":"worktree:list"}));
    assert_eq!(worktrees.json()["worktrees"], json!([]));
}

#[test]
fn board_revalidates_and_detail_returns_snapshot_and_incremental_timeline() {
    let s = Server::start("0", |cmd, _| {
        cmd.env("ANTIGRAVITY_CONVERSATION_ID", "parent");
    });
    let id = s.seed();
    let route = format!("/api/board?trajectoryId={id}&conversationId=wrong");
    let first = s.request("GET", &route, "", "");
    assert_eq!(first.status, 200);
    let board = first.json();
    assert_eq!(board["jobs"].as_array().unwrap().len(), 2);
    assert_eq!(board["jobs"][0]["caller_match"], true);
    let tag = first.header("etag").unwrap();
    let headers = format!("If-None-Match: W/{tag}\r\n");
    let cached = s.request("GET", &route, &headers, "");
    assert_eq!(cached.status, 304);
    assert!(cached.body.is_empty());
    let posted = s.post(
        "/api/ctl",
        json!({"action":"trajectory:jobs","trajectoryId":id,"etag":tag}),
    );
    assert_eq!(posted.json()["not_modified"], true);
    let job = s.request("GET", "/api/job?id=agy-one", "", "").json();
    assert_eq!(job["job"]["id"], "agy-one");
    assert!(job["job"]["recovery"]["revision"].is_string());
    let offset = job["timeline"]["byte_offset"].as_u64().unwrap();
    assert_eq!(offset, 3);
    let events = s.trajectory().join("jobs/agy-one.events.jsonl");
    let next = "{\"type\":\"thinking\",\"text\":\"下一步\"}\n";
    fs::OpenOptions::new()
        .append(true)
        .open(&events)
        .unwrap()
        .write_all(next.as_bytes())
        .unwrap();
    let delta = s
        .request(
            "GET",
            &format!("/api/job?id=agy-one&sinceOffset={offset}"),
            "",
            "",
        )
        .json();
    assert_eq!(delta["incremental"], true);
    assert_eq!(delta["timeline"]["byte_offset"], offset + next.len() as u64);
    assert_eq!(delta["timeline"]["items"][0]["text"], "下一步");
    let empty = s.post(
        "/api/ctl",
        json!({"action":"detail","id":"agy-one",
        "timelineOnly":true,"sinceOffset":delta["timeline"]["byte_offset"]}),
    );
    assert_eq!(empty.json()["timeline"]["items"], json!([]));
    let inc = s
        .request(
            "GET",
            "/api/detail?id=agy-one&sinceOffset=99&timelineOnly=1",
            "",
            "",
        )
        .json();
    assert_eq!(inc["incremental"], true);
    assert_eq!(inc["full_refresh_required"], true);
    fs::write(
        s.trajectory().join("jobs/agy-one.result.md"),
        "Changed task result",
    )
    .unwrap();
    let changed = s.request("GET", &route, &headers, "");
    assert_eq!(changed.status, 200);
    assert_ne!(changed.header("etag"), Some(tag));
}

#[test]
fn batch_archive_reports_partial_results_and_can_be_undone() {
    let s = Server::start("0", |_, _| {});
    let tid = s.seed();
    let mut stream = Sse::open(&s, &format!("trajectoryId={tid}"));
    let batch = json!({"trajectoryId":tid,"ids":["agy-one","missing","codex-two"]});
    let archived = s.post("/api/archive", batch.clone());
    assert_eq!(archived.status, 200);
    let body = archived.json();
    assert_eq!(body["not_found"], json!(["missing"]));
    assert_eq!(body["updated"], json!(["agy-one", "codex-two"]));
    for item in body["results"].as_array().unwrap() {
        assert_eq!(item["requested"], true);
        if item["id"] == "missing" {
            assert_eq!(item["status"], "skipped");
            assert_eq!(item["reason"], "not_found");
        } else {
            assert_eq!(item["status"], "success");
        }
    }
    assert_eq!(stream.event("board_changed")["reason"], "archive");
    let repeat = s.post("/api/archive", batch).json();
    assert_eq!(repeat["updated"], json!([]));
    assert_eq!(repeat["skipped"].as_array().unwrap().len(), 2);
    let restored = s.post(
        "/api/ctl",
        json!({"action":"archive", "trajectoryId":tid,
        "id":"agy-one", "archived":false, "includeThread":false}),
    );
    assert_eq!(restored.json()["updated"], json!(["agy-one"]));
    let job = s.request("GET", "/api/job?id=agy-one", "", "").json();
    assert_eq!(job["job"]["id"], "agy-one");
    assert!(job["job"]["archived_at"].is_null());
    assert!(
        s.request("GET", "/api/job?id=codex-two", "", "").json()["job"]["archived_at"].is_string()
    );
}

#[test]
fn batch_delete_preflights_every_board_selection_before_removing_any_job() {
    let s = Server::start("0", |_, _| {});
    let tid = s.seed();
    let selection = || {
        let board = s.request("GET", "/api/board", "", "").json();
        let ids = ["agy-one", "codex-two"];
        let selections = ids.map(|id| {
            let job = board["jobs"].as_array().unwrap().iter().find(|j| j["id"] == id).unwrap();
            json!({"id":id, "executionId":job["execution_id"], "recoveryRevision":job["recovery"]["revision"]})
        });
        json!({"action":"delete", "trajectoryId":tid, "ids":ids, "selections":selections})
    };
    let stale = selection();
    let archived = s.post("/api/archive", json!({"trajectoryId":tid,"id":"codex-two"}));
    assert_eq!(archived.json()["updated"], json!(["codex-two"]));
    let rejected = s.post("/api/ctl", stale);
    assert_eq!(rejected.status, 409);
    assert_eq!(rejected.json()["reason"], "stale_snapshot");
    let fresh = selection();
    let mut expanded = fresh.clone();
    expanded["includeThread"] = true.into();
    assert_eq!(s.post("/api/delete", expanded).status, 409);
    let artifact = s.trajectory().join("jobs/agy-one.result.md");
    assert!(artifact.is_file());

    let deleted = s.post("/api/delete", fresh);
    assert_eq!(deleted.status, 200);
    let body = deleted.json();
    assert_eq!(body["deleted"], json!(["agy-one", "codex-two"]));
    assert_eq!(body["results"].as_array().unwrap().len(), 2);
    assert!(
        body["results"]
            .as_array()
            .unwrap()
            .iter()
            .all(|row| row["status"] == "success")
    );
    assert!(!artifact.exists());
    assert_eq!(
        s.request("GET", "/api/board", "", "").json()["jobs"],
        json!([])
    );
    assert_eq!(
        s.post("/api/delete?id=agy-one", json!({"trajectoryId":tid}))
            .status,
        404
    );
}

#[test]
fn rejects_invalid_requests_large_prompts_and_stale_recovery_before_side_effects() {
    let s = Server::start("0", |_, _| {});
    let id = s.seed();
    for bad in ["[1]", "null", "{", "{}", r#"{"action":"constructor"}"#] {
        assert_eq!(s.request("POST", "/api/ctl", "", bad).status, 400);
    }
    assert_eq!(s.request("GET", "/api/ctl", "", "").status, 405);
    assert_eq!(
        s.request("POST", "/api/ctl", "", &" ".repeat(65537)).status,
        400
    );
    let over = s.post(
        "/api/continue",
        json!({"id":"agy-one","prompt":"字".repeat(10923)}),
    );
    assert_eq!(over.status, 400);
    assert!(over.json()["error"].as_str().unwrap().contains("32 KiB"));
    // Exactly 32 KiB reaches the evidence check; one more UTF-8 byte must not.
    let at_limit = s.post(
        "/api/continue",
        json!({"id":"agy-one", "trajectoryId":id,
        "prompt":format!("{}ab", "字".repeat(10922))}),
    );
    assert_eq!(at_limit.status, 409);
    assert_eq!(at_limit.json()["reason"], "stale_snapshot");
    let path = s.trajectory().join("state.json");
    let before = fs::read(&path).unwrap();
    for action in [
        "continue",
        "restart",
        "cancel",
        "handoff",
        "fork",
        "callback:retry",
        "flow:approve",
        "flow:rerun",
        "flow:cancel",
    ] {
        let denied = s.post("/api/action",json!({"action":action,"trajectoryId":id,"id":"agy-one","executionId":"stale","recoveryRevision":"stale","prompt":"go"}));
        assert_eq!(denied.status, 409, "{action}");
        assert_eq!(denied.json()["reason"], "stale_snapshot");
    }
    assert_eq!(fs::read(path).unwrap(), before);
}

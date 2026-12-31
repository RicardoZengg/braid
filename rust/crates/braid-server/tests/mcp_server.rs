use braid_server::mcp::run_stdio_mcp;
use serde_json::{Value, json};
use std::fs;
use std::io::Write;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};

// Run the public entrypoint in a child so no test mutates the process environment.
#[test]
#[ignore = "stdio fixture, launched by the protocol tests"]
fn stdio_fixture() {
    assert!(std::env::var_os("BRAID_MCP_FIXTURE").is_some());
    println!("---stdio---");
    std::process::exit(run_stdio_mcp(&[]).unwrap());
}

struct Repo {
    dir: PathBuf,
    cwd: PathBuf,
    home: PathBuf,
}

impl Repo {
    fn new() -> Self {
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        let dir = option_env!("CARGO_TARGET_TMPDIR")
            .map(PathBuf::from)
            .unwrap_or_else(std::env::temp_dir)
            .join(format!(
                "mcp-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
        let cwd = dir.join("repo");
        let home = dir.join("home");
        fs::create_dir_all(cwd.join(".git")).unwrap();
        fs::create_dir_all(&home).unwrap();
        Self { dir, cwd, home }
    }

    fn exchange(&self, input: &[u8]) -> Vec<u8> {
        let mut child = Command::new(std::env::current_exe().unwrap())
            .args(["--ignored", "--exact", "stdio_fixture", "--nocapture"])
            .env("BRAID_MCP_FIXTURE", "1")
            .env("BRAID_NO_UPDATE_CHECK", "true")
            .env("BRAID_HOME", &self.home)
            .env("BRAID_CONFIG_DIR", &self.home)
            .env("BRAID_UI_DIR", self.dir.join("ui"))
            .env("CODEX_HOME", self.dir.join("codex"))
            .env("DSH_HOME", self.dir.join("dsh"))
            .env("GROK_HOME", self.dir.join("grok"))
            .env("CLAUDE_CONFIG_DIR", self.dir.join("claude"))
            .envs(
                ["AGY_BIN", "CODEX_BIN", "GROK_BIN", "DSH_BIN", "CLAUDE_BIN"]
                    .map(|name| (name, self.dir.join("missing"))),
            )
            .env_remove("BRAID_CALLER_HOST")
            .env_remove("BRAID_CALLER_SESSION_ID")
            .env_remove("BRAID_CONFIG")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        child.stdin.take().unwrap().write_all(input).unwrap();
        let output = child.wait_with_output().unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        let stdout = String::from_utf8(output.stdout).unwrap();
        stdout
            .split_once("---stdio---\n")
            .unwrap()
            .1
            .as_bytes()
            .to_vec()
    }

    fn rpc(&self, lsp: bool, calls: &[(&str, Value)]) -> Vec<Value> {
        let mut input = Vec::new();
        for (id, (method, params)) in calls.iter().enumerate() {
            input.extend(frame(
                &json!({"jsonrpc":"2.0","id":id,"method":method,"params":params}),
                lsp,
            ));
        }
        let output = self.exchange(&input);
        let mut rest = std::str::from_utf8(&output).unwrap();
        let mut replies = vec![Value::Null; calls.len()];
        while !rest.is_empty() {
            let (body, tail) = if lsp {
                let (header, payload) = rest.split_once("\r\n\r\n").unwrap();
                let size = header.strip_prefix("Content-Length: ").unwrap();
                payload.split_at(size.parse().unwrap())
            } else {
                rest.split_once('\n').unwrap()
            };
            let reply: Value = serde_json::from_str(body).unwrap();
            assert_eq!(reply["jsonrpc"], "2.0");
            let id = reply["id"].as_u64().unwrap() as usize;
            assert!(replies[id].is_null());
            replies[id] = reply;
            rest = tail;
        }
        assert!(replies.iter().all(Value::is_object));
        replies
    }
}

impl Drop for Repo {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.dir).unwrap();
    }
}

fn frame(request: &Value, lsp: bool) -> Vec<u8> {
    let body = request.to_string();
    if lsp {
        format!("Content-Length: {}\r\n\r\n{body}", body.len()).into_bytes()
    } else {
        format!("{body}\n").into_bytes()
    }
}

#[test]
fn mixed_frames_preserve_utf8_lengths_and_ignore_notifications_and_invalid_input() {
    let repo = Repo::new();
    let mut input = b"not json\n{\"method\":\"notifications/initialized\"}\n".to_vec();
    let mut expected = Vec::new();
    for (id, lsp) in [
        (json!("你好"), true),
        (json!(2), false),
        (Value::Null, true),
    ] {
        input.extend(frame(&json!({"id":id,"method":"ping"}), lsp));
        expected.extend(frame(&json!({"jsonrpc":"2.0","id":id,"result":{}}), lsp));
    }
    input.extend(b"Content-Length: 99\r\n\r\n{\"id\":0}");
    assert_eq!(repo.exchange(&input), expected);
}

fn initialize() -> (&'static str, Value) {
    (
        "initialize",
        json!({"clientInfo":{"name":"Codex Desktop"},"protocolVersion":"2025-11-25"}),
    )
}

fn tool(name: &str, args: Value) -> (&'static str, Value) {
    ("tools/call", json!({"name":name,"arguments":args}))
}

fn body(reply: &Value) -> &str {
    reply["result"]["content"][0]["text"].as_str().unwrap()
}

#[test]
fn app_pages_use_the_embedded_board_and_refresh_the_content_revision_on_disk_changes() {
    let repo = Repo::new();
    let mut rev = String::new();
    for (lsp, surface) in [(false, "global"), (true, "thread")] {
        let uri = format!("ui://braid/{surface}");
        let r = repo.rpc(
            lsp,
            &[
                initialize(),
                ("resources/list", json!({})),
                ("resources/read", json!({"uri":uri})),
                ("resources/read", json!({"uri":format!("{uri}?v=old")})),
                ("resources/read", json!({"uri":"ui://braid/../unknown"})),
                tool(&format!("braid_{surface}"), json!({})),
            ],
        );
        let page = &r[2]["result"]["contents"][0];
        assert_eq!(page["uri"], uri);
        assert_eq!(page["mimeType"], "text/html;profile=mcp-app");
        let html = page["text"].as_str().unwrap();
        assert!(html.starts_with("<!doctype html>"));
        assert!(html.contains(&format!("data-surface=\"{surface}\"")));
        assert!(html.contains("BraidBoard.mountWorkbench"));
        assert!(html.contains("ui/initialize"));
        assert!(html.contains("委派任务"));
        assert!(html.ends_with("</script></body></html>"));
        assert!(page["text"] == r[3]["result"]["contents"][0]["text"]);
        assert_eq!(r[4]["error"]["code"], -32002);
        assert_eq!(
            r[5]["result"],
            json!({"content":[],"structuredContent":{"surface":surface}})
        );
        rev = r[1]["result"]["resources"][0]["uri"]
            .as_str()
            .unwrap()
            .to_owned();
    }
    let ui = repo.dir.join("ui");
    fs::create_dir(&ui).unwrap();
    fs::write(ui.join("braid-board.js"), "const custom = '</ScRiPt>'; ").unwrap();
    fs::write(ui.join("braid-board.css"), "/*override*/").unwrap();
    let r = repo.rpc(
        true,
        &[
            initialize(),
            ("resources/list", json!({})),
            ("resources/read", json!({"uri":rev})),
        ],
    );
    assert_ne!(r[1]["result"]["resources"][0]["uri"], rev);
    let html = r[2]["result"]["contents"][0]["text"].as_str().unwrap();
    assert!(html.contains("/*override*/"));
    assert!(html.contains(r"const custom = '<\/script>'"));
    assert_eq!(html.to_lowercase().matches("</script>").count(), 1);
}

#[test]
fn rpc_errors_are_distinct_from_tool_validation_failures() {
    let repo = Repo::new();
    let r = repo.rpc(
        false,
        &[
            tool("braid_board", json!({})),
            tool("toString", json!({})),
            tool("braid_send", json!({})),
            tool("braid_wait", json!({"cwd":repo.cwd,"ids":[]})),
            tool("braid_wait", json!({"cwd":repo.cwd,"ids":"a"})),
            tool("braid_worktree", json!({"cwd":repo.cwd,"action":"cleanup"})),
            tool(
                "braid_flow",
                json!({"cwd":repo.cwd,"action":"rerun","id":"a"}),
            ),
            tool("braid_restart", json!({"cwd":repo.cwd,"id":" "})),
            tool("braid_flow", json!({"cwd":repo.cwd,"action":"other"})),
            tool("braid_status", json!({"cwd":repo.cwd.join("missing")})),
        ],
    );
    for reply in &r[..2] {
        assert_eq!(reply["error"]["code"], -32601);
    }
    for reply in &r[2..] {
        assert_eq!(reply["result"]["isError"], true);
    }
    assert_eq!(
        body(&r[2]),
        "Missing required `cwd`: pass an existing workspace/repository directory."
    );
    assert_eq!(
        body(&r[3]),
        "braid_wait: `ids` must contain at least one job ID"
    );
    assert_eq!(body(&r[4]), "braid_wait: `ids` must be an array of job IDs");
    assert_eq!(body(&r[5]), "braid_worktree cleanup: `name` is required.");
    assert_eq!(body(&r[6]), "braid_flow rerun: `stage` is required.");
    assert_eq!(body(&r[7]), "braid_restart: `id` is required.");
    assert_eq!(body(&r[8]), "braid_flow: invalid `action`.");
    assert!(body(&r[9]).starts_with("Invalid `cwd`: directory does not exist"));
}

#[test]
fn negotiated_catalogs_match_the_host_contract_and_byte_budget() {
    let repo = Repo::new();
    let standard = [
        "braid_send",
        "braid_wait",
        "braid_observe",
        "braid_continue",
        "braid_result",
        "braid_cancel",
        "braid_status",
        "braid_ask",
        "braid_handoff",
        "braid_models",
        "braid_worktree",
        "braid_restart",
        "braid_route",
        "braid_flow",
    ];
    for lsp in [false, true] {
        let r = repo.rpc(lsp, &[
            ("initialize", json!({"protocolVersion":"future"})),
            ("tools/list", json!({})),
            ("resources/list", json!({})),
            ("resources/read", json!({"uri":"ui://braid/thread"})),
            initialize(),
            ("tools/list", json!({})),
            ("resources/list", json!({})),
            ("resources/templates/list", json!({})),
            ("initialize", json!({"capabilities":{"experimental":{"io.modelcontextprotocol/ui":{}}},"protocolVersion":"2025-03-26"})),
            ("initialize", json!({"protocolVersion":"2025-06-18"})),
            ("no/such/method", json!({})),
        ]);
        assert_eq!(r[0]["result"]["protocolVersion"], "2024-11-05");
        assert_eq!(r[0]["result"]["capabilities"], json!({"tools":{}}));
        assert_eq!(
            r[0]["result"]["serverInfo"],
            json!({"name":"braid","version":env!("CARGO_PKG_VERSION")})
        );
        assert_eq!(r[2]["result"]["resources"], json!([]));
        assert_eq!(r[3]["error"]["code"], -32002);
        assert_eq!(r[4]["result"]["protocolVersion"], "2025-11-25");
        assert_eq!(r[4]["result"]["capabilities"]["resources"], json!({}));
        assert_eq!(r[7]["result"]["resourceTemplates"], json!([]));
        assert_eq!(r[8]["result"]["capabilities"]["resources"], json!({}));
        assert_eq!(r[8]["result"]["protocolVersion"], "2025-03-26");
        assert_eq!(r[9]["result"]["protocolVersion"], "2025-06-18");
        assert!(r[9]["result"]["capabilities"]["resources"].is_null());
        assert_eq!(r[10]["error"]["code"], -32601);
        for (index, count) in [(1, 14), (5, 17)] {
            let tools = &r[index]["result"]["tools"];
            assert_eq!(tools.as_array().unwrap().len(), count);
            assert!(tools.to_string().len() <= 7800);
            for (i, name) in standard.iter().enumerate() {
                assert_eq!(tools[i]["name"], *name);
                assert_eq!(tools[i]["inputSchema"]["type"], "object");
                assert!(tools[i]["description"].as_str().unwrap().len() <= 160);
            }
            let props = &tools[0]["inputSchema"]["properties"];
            assert_eq!(props["to"]["description"].is_null(), count == 17);
            assert!(
                props["model"]["description"]
                    .as_str()
                    .unwrap()
                    .contains("Never guess version numbers.")
            );
        }
        let apps = &r[5]["result"]["tools"];
        let resources = r[6]["result"]["resources"].as_array().unwrap();
        assert_eq!(resources.len(), 2);
        for (i, surface) in ["global", "thread"].iter().enumerate() {
            let tool = &apps[i + 14];
            assert_eq!(tool["name"], format!("braid_{surface}"));
            assert_eq!(tool["_meta"]["ui"]["resourceUri"], resources[i]["uri"]);
            let uri = resources[i]["uri"].as_str().unwrap();
            let rev = uri
                .strip_prefix(&format!("ui://braid/{surface}?v="))
                .unwrap();
            assert_eq!(rev.len(), 8);
            assert!(rev.bytes().all(|b| b.is_ascii_hexdigit()));
        }
        assert_eq!(apps[16]["name"], "braid_board");
    }
}

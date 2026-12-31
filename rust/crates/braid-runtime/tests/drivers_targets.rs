use braid_runtime::drivers::{
    AskOutput,
    InvocationKind::{Ask, Send},
    InvocationRequest, TARGET_IDS, build_invocation, is_valid_target, parse_ask_output,
    resolve_dsh_session_isolation, resolve_model_and_effort,
};
use braid_runtime::targets::{
    build_spawn_command, build_spawn_spec, is_executable_file, load_pinned_targets, quote_cmd_arg,
    resolve_git_binary, resolve_target_binary, which_binary,
};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

// Rust 2024 process environment mutation is unsafe in a multithreaded test runner.
// Run just this case in a child with private homes, PATH and fake binaries.
fn isolated(name: &str, vars: &[(&str, &str)], check: impl FnOnce(&Path)) {
    if let Some(root) = std::env::var_os("BRAID_TEST_DRIVERS_ROOT") {
        check(Path::new(&root));
        return;
    }
    let base = option_env!("CARGO_TARGET_TMPDIR")
        .map(PathBuf::from)
        .unwrap_or_else(std::env::temp_dir);
    fs::create_dir_all(&base).unwrap();
    let root = base.join(format!("braid drivers {} {name}", std::process::id()));
    fs::create_dir(&root).unwrap();
    let mut cmd = Command::new(std::env::current_exe().unwrap());
    cmd.args(["--exact", name, "--nocapture"])
        .env("BRAID_TEST_DRIVERS_ROOT", &root)
        .env("BRAID_HOME", root.join("braid"))
        .env("BRAID_CONFIG_DIR", root.join("config"))
        .env("DSH_HOME", root.join("dsh"))
        .env("HOME", &root)
        .env("USERPROFILE", &root)
        .env("APPDATA", root.join("roaming"))
        .env("LOCALAPPDATA", root.join("local"))
        .env("PATH", root.join("bin"))
        .env_remove("BRAID_CONFIG")
        .env_remove("BRAID_DSH_ISOLATE_SESSIONS");
    for key in ["AGY_BIN", "CODEX_BIN", "CLAUDE_BIN", "DSH_BIN", "GROK_BIN"] {
        cmd.env_remove(key);
    }
    let output = cmd.envs(vars.iter().copied()).output().unwrap();
    fs::remove_dir_all(&root).unwrap();
    assert!(
        output.status.success() && String::from_utf8_lossy(&output.stdout).contains("1 passed"),
        "{}{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
}

fn executable(path: PathBuf, contents: &str) -> PathBuf {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(&path, contents).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
    }
    path
}

#[test]
fn target_discovery() {
    isolated("target_discovery", &[("AGY_BIN", "explicit")], |root| {
        let bin = root.join("bin");
        executable(bin.join("agy"), "");
        assert_eq!(resolve_target_binary("agy").as_deref(), Some("explicit"));
        assert_eq!(resolve_target_binary("unknown"), None);
        let pinned = root.join("pinned.CjS");
        fs::write(&pinned, "").unwrap();
        assert!(is_executable_file(&pinned, true));
        assert!(!is_executable_file(&bin, true));
        #[cfg(unix)]
        assert!(!is_executable_file(&pinned, false));
        fs::create_dir(root.join("braid")).unwrap();
        fs::write(
            root.join("braid/targets.json"),
            json!({"targets":{"codex":{"binary":pinned}}}).to_string(),
        )
        .unwrap();
        let codex = executable(
            bin.join(if cfg!(windows) { "codex.cmd" } else { "codex" }),
            "",
        );
        assert_eq!(resolve_target_binary("codex").as_deref(), codex.to_str());
        fs::remove_file(codex).unwrap();
        assert_eq!(resolve_target_binary("codex").as_deref(), pinned.to_str());
        for invalid in ["{", "false", r#"{"targets":null}"#] {
            fs::write(root.join("braid/targets.json"), invalid).unwrap();
            assert_eq!(load_pinned_targets(), json!({}));
        }
        let grok = executable(root.join(".grok").join("bin").join("grok"), "");
        assert_eq!(resolve_target_binary("grok").as_deref(), grok.to_str());
        let git = executable(bin.join(if cfg!(windows) { "git.exe" } else { "git" }), "");
        assert_eq!(resolve_git_binary(), Some(git));
    });
}

#[test]
fn windows_extension_order_and_quoted_path() {
    isolated("windows_extension_order_and_quoted_path", &[], |root| {
        let path = format!(";\"{}\";;", root.display());
        for name in ["tool", "tool.bat", "tool.cmd", "tool.exe"] {
            let chosen = executable(root.join(name), "");
            assert_eq!(which_binary("tool", &path, "win32"), Some(chosen));
        }
        let node = executable(
            root.join("bin")
                .join(if cfg!(windows) { "node.exe" } else { "node" }),
            "",
        );
        let spec =
            build_spawn_spec("cli.js", &["--help".into()], &BTreeMap::new(), Some(root)).unwrap();
        assert_eq!(spec.program, node);
        assert_eq!(spec.args, ["cli.js", "--help"]);
        assert_eq!(spec.cwd.as_deref(), Some(root));
    });
}

#[test]
fn cmd_quotes_only_special_arguments_and_doubles_delimiter_slashes() {
    assert_eq!(quote_cmd_arg(""), "\"\"");
    assert_eq!(quote_cmd_arg("a\\"), "a\\");
    assert_eq!(quote_cmd_arg("a\\\"&b"), "\"a\\\\\"\"&b\"");
    for delimiter in " \t\n&|<>()^!;,=".chars() {
        let value = format!("a{delimiter}b");
        assert_eq!(quote_cmd_arg(&value), format!("\"{value}\""));
    }
}

#[test]
fn scripts_and_native_batch_keep_arguments_in_order() {
    let env = BTreeMap::new();
    let args = [
        "a b",
        "",
        "a\"b",
        "end dir\\",
        "&",
        "|",
        "%OS%",
        "dir\\%OS%",
    ]
    .map(String::from);
    for script in ["script.js", "script.MJS", "script.cjs"] {
        let command = build_spawn_command(script, &args, "win32", &env, None);
        assert_eq!(command.cmd, "node");
        assert_eq!(command.args[0], script);
        assert_eq!(command.args[1..], args);
        assert!(!command.windows_verbatim_arguments);
    }
    let native = build_spawn_command("cli.exe", &args, "win32", &env, None);
    assert_eq!(native.args, args);
    assert_eq!(native.cmd, "cli.exe");
    let cmd = build_spawn_command("some tool.bat", &args, "win32", &env, None);
    assert!(cmd.windows_verbatim_arguments);
    assert_eq!(cmd.args[..3], ["/d", "/s", "/c"]);
    assert_eq!(
        cmd.args[3],
        r#"""some tool.bat" "a b" "" "a""b" "end dir\\" "&" "|" ""^%"OS"^%"" "dir\\"^%"OS"^%""""#
    );
}

const NPM_SHIM: &str = r#"@ECHO off
GOTO start
:find_dp0
SET dp0=%~dp0
EXIT /b
:start
SETLOCAL
CALL :find_dp0
IF EXIST "%dp0%\node.exe" (
  SET "_prog=%dp0%\node.exe"
) ELSE (
  SET "_prog=node"
  SET PATHEXT=%PATHEXT:;.JS;=;%
)
endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\scripts\entry.mjs" %*
"#;

#[test]
fn equivalent_shim_only() {
    isolated("equivalent_shim_only", &[], |root| {
        let shim = root.join("cli.cmd");
        let cwd = root.join("work");
        let bin = root.join("bin");
        executable(bin.join("node.exe"), "");
        let script = executable(root.join("scripts").join("entry.mjs"), "");
        let mut env = BTreeMap::from([
            ("Path".into(), format!("\"{}\"", bin.display())),
            ("PATHEXT".into(), ".COM;.EXE;.CMD;.BAT".into()),
        ]);
        let args = ["prompt & %OS%".to_owned()];
        let launch = |env: &BTreeMap<String, String>| {
            build_spawn_command(shim.to_str().unwrap(), &args, "win32", env, Some(&cwd))
        };
        fs::write(&shim, NPM_SHIM.replace('\n', "\r\n")).unwrap();
        let direct = launch(&env);
        assert_eq!(direct.cmd, "node");
        assert_eq!(direct.args, [script.to_str().unwrap(), &args[0]]);
        assert!(!direct.windows_verbatim_arguments);
        executable(cwd.join("node.cmd"), "");
        assert!(launch(&env).windows_verbatim_arguments);
        env.insert("NoDefaultCurrentDirectoryInExePath".into(), "1".into());
        assert_eq!(launch(&env), direct);
        for bad in [".COM;.BAT", ".EXE;*.JS", ""] {
            env.insert("PATHEXT".into(), bad.into());
            assert!(launch(&env).windows_verbatim_arguments);
        }
        env.insert("PATHEXT".into(), ".EXE".into());
        env.insert("Path".into(), format!("relative;{}", bin.display()));
        assert!(launch(&env).windows_verbatim_arguments);
        let alternate = root.join("other");
        executable(alternate.join("node.exe"), "");
        env.insert(
            "Path".into(),
            format!("{};{}", alternate.display(), bin.display()),
        );
        assert!(launch(&env).windows_verbatim_arguments);
        env.insert("Path".into(), bin.display().to_string());
        assert_eq!(launch(&env), direct);
        for custom in [
            format!("{NPM_SHIM}echo extra"),
            format!("@echo off\n{NPM_SHIM}"),
            "x".repeat(4097),
            NPM_SHIM.replace("entry", "missing"),
        ] {
            fs::write(&shim, custom).unwrap();
            assert!(launch(&env).windows_verbatim_arguments);
        }
        fs::write(&shim, NPM_SHIM).unwrap();
        executable(root.join("node.exe"), "");
        assert!(launch(&env).windows_verbatim_arguments);
        assert_eq!(
            build_spawn_command(shim.to_str().unwrap(), &args, "linux", &env, None),
            direct
        );
    });
}

#[test]
fn env_node_shebang() {
    isolated("env_node_shebang", &[], |root| {
        let file = root.join("cli");
        let path = file.to_str().unwrap();
        let env = BTreeMap::new();
        for line in ["#!/usr/bin/env node", "#! /usr/bin/env -S node\r\n"] {
            executable(file.clone(), line);
            assert_eq!(
                build_spawn_command(path, &[], "linux", &env, None).cmd,
                "node"
            );
            assert_eq!(
                build_spawn_command(path, &[], "win32", &env, None).cmd,
                path
            );
        }
        for line in [
            "#!/usr/bin/env node --flag".to_owned(),
            format!("{:<256}--flag", "#!/usr/bin/env node"),
            "#!/bin/bash".into(),
        ] {
            executable(file.clone(), &line);
            assert_eq!(
                build_spawn_command(path, &[], "linux", &env, None).cmd,
                path
            );
        }
        #[cfg(unix)]
        {
            executable(file.clone(), "#!/usr/bin/env node\n");
            executable(root.join("node"), "");
            let env = BTreeMap::from([("PATH".into(), root.display().to_string())]);
            assert_eq!(
                build_spawn_command(path, &[], "linux", &env, None).cmd,
                path
            );
        }
    });
}

#[test]
fn registry_defaults_aliases_and_effort() {
    assert_eq!(TARGET_IDS, ["agy", "codex", "claude", "dsh", "grok"]);
    assert!(!is_valid_target("unknown"));
    assert!(resolve_model_and_effort("unknown", Send, None, None, &json!({})).is_err());
    for (id, model, send, ask) in [
        (
            "agy",
            Some("gemini-4-hydrogen-medium"),
            Some("medium"),
            Some("medium"),
        ),
        ("codex", Some("gpt-6.2-sol"), Some("high"), Some("low")),
        ("claude", Some("sonnet"), Some("high"), Some("low")),
        ("dsh", None, None, None),
        ("grok", None, Some("high"), Some("low")),
    ] {
        assert!(is_valid_target(id));
        for (kind, effort) in [(Send, send), (Ask, ask)] {
            let got = resolve_model_and_effort(id, kind, None, None, &json!({})).unwrap();
            assert_eq!((got.0.as_deref(), got.1.as_deref()), (model, effort));
        }
        assert_eq!(
            resolve_model_and_effort(id, Send, Some("inherit"), Some("inherit"), &json!({}))
                .unwrap(),
            (None, None)
        );
        assert!(
            resolve_model_and_effort(id, Ask, None, Some("bogus"), &json!({}))
                .unwrap_err()
                .contains("invalid --effort")
        );
    }
    for (id, model, effort, expected, tier) in [
        ("agy", "neon", "max", "gemini-4-neon-xhigh", Some("xhigh")),
        (
            "agy",
            "carbon",
            "xhigh",
            "gemini-4-carbon-high",
            Some("high"),
        ),
        (
            "agy",
            "gemini-5-pro-low",
            "high",
            "gemini-5-pro-high",
            Some("high"),
        ),
        (
            "agy",
            "claude-haiku-5-6",
            "xhigh",
            "claude-haiku-5-6-high",
            Some("high"),
        ),
        (
            "agy",
            "vendor/custom-medium",
            "low",
            "vendor/custom-medium",
            None,
        ),
        ("codex", "astra", "max", "gpt-6.2-astra", Some("xhigh")),
        ("claude", "opus5.5[1m]", "max", "opus[1m]", Some("max")),
        ("dsh", "pro", "xhigh", "deepseek-v4-pro", Some("max")),
        (
            "dsh",
            "v4.1-flash",
            "medium",
            "deepseek-flash",
            Some("high"),
        ),
        ("dsh", "flash", "none", "deepseek-flash", Some("off")),
        ("dsh", "org/model", "minimal", "org/model", Some("off")),
        ("grok", "fast", " MAX ", "grok-4.7-build-fast", Some("max")),
    ] {
        let got =
            resolve_model_and_effort(id, Send, Some(model), Some(effort), &json!({})).unwrap();
        assert_eq!((got.0.as_deref(), got.1.as_deref()), (Some(expected), tier));
    }
}

#[test]
fn overrides_are_single_hop_and_preserve_explicit_agy_suffixes() {
    let cfg = json!({
        "defaults":{"agy":{"effort":"high"},"dsh":{"provider":"custom"},"grok":{"askEffort":" MAX "}},
        "mappings":{"agy":{"mine":"gemini-4-neon-low"},"codex":{"hop1":"hop2","hop2":"sol"}}
    });
    for (id, raw, expected) in [
        ("agy", "neon", "gemini-4-neon-high"),
        ("agy", "mine", "gemini-4-neon-low"),
        ("agy", "gemini-4-neon-low", "gemini-4-neon-low"),
        ("codex", "hop1", "hop2"),
        ("dsh", "pro", "custom/deepseek-v4-pro"),
        ("dsh", "p/id", "p/id"),
    ] {
        assert_eq!(
            resolve_model_and_effort(id, Send, Some(raw), None, &cfg)
                .unwrap()
                .0
                .as_deref(),
            Some(expected)
        );
    }
    assert_eq!(
        resolve_model_and_effort("grok", Ask, None, None, &cfg)
            .unwrap()
            .1
            .as_deref(),
        Some("max")
    );
}

fn request() -> InvocationRequest {
    InvocationRequest {
        prompt: "first line\n用户输入 & %OS%".into(),
        workspace: "/repo".into(),
        permissions: "unrestricted".into(),
        ..Default::default()
    }
}

fn args(id: &str, req: &InvocationRequest) -> Vec<String> {
    let inv = build_invocation(id, req).unwrap();
    assert_eq!(inv.stdin_text.as_ref(), Some(&req.prompt));
    assert_eq!(inv.cwd.as_ref(), Some(&req.workspace));
    assert!(inv.cleanup_files.is_empty());
    inv.args
}

#[test]
fn agy_plan_conversation_and_print_timeout() {
    let mut req = request();
    assert!(build_invocation("unknown", &req).is_err());
    req.timeout = Some(" NONE ".into());
    assert_eq!(
        args("agy", &req),
        [
            "--output-format",
            "stream-json",
            "--add-dir",
            "/repo",
            "--dangerously-skip-permissions"
        ]
    );
    req.readonly = true;
    req.conversation_id = Some("c1".into());
    req.model = Some("gemini-4-neon-high".into());
    req.effort = Some("high".into());
    req.timeout = Some("60m".into());
    assert_eq!(
        args("agy", &req),
        [
            "--model",
            "gemini-4-neon-high",
            "--output-format",
            "stream-json",
            "--print-timeout",
            "60m",
            "--add-dir",
            "/repo",
            "--conversation",
            "c1",
            "--mode",
            "plan",
            "--dangerously-skip-permissions"
        ]
    );
    req.kind = Ask;
    req.readonly = false;
    req.permissions = "restricted".into();
    req.timeout = None;
    assert_eq!(
        args("agy", &req),
        [
            "--model",
            "gemini-4-neon-high",
            "--output-format",
            "json",
            "--add-dir",
            "/repo",
            "--conversation",
            "c1",
            "--mode",
            "plan",
            "--sandbox"
        ]
    );
}

#[test]
fn codex_resume_never_uses_c_or_s() {
    let mut req = request();
    for readonly in [true, false] {
        req.readonly = readonly;
        assert_eq!(
            args("codex", &req),
            [
                "exec",
                "--json",
                "-C",
                "/repo",
                "--skip-git-repo-check",
                "--dangerously-bypass-approvals-and-sandbox",
                "-"
            ]
        );
    }
    req.permissions = "restricted".into();
    assert_eq!(
        args("codex", &req),
        [
            "exec",
            "--json",
            "-C",
            "/repo",
            "--skip-git-repo-check",
            "-s",
            "workspace-write",
            "-c",
            "approval_policy=\"never\"",
            "-"
        ]
    );
    req.readonly = true;
    req.conversation_id = Some("thr".into());
    req.model = Some("gpt-6.2-sol".into());
    req.effort = Some("xhigh".into());
    assert_eq!(
        args("codex", &req),
        [
            "exec",
            "resume",
            "--json",
            "--skip-git-repo-check",
            "-c",
            "sandbox_mode=\"read-only\"",
            "-c",
            "approval_policy=\"never\"",
            "-m",
            "gpt-6.2-sol",
            "-c",
            "model_reasoning_effort=\"xhigh\"",
            "thr",
            "-"
        ]
    );
    req.kind = Ask;
    req.readonly = false;
    assert_eq!(
        args("codex", &req),
        [
            "exec",
            "--json",
            "--ephemeral",
            "-C",
            "/repo",
            "--skip-git-repo-check",
            "-s",
            "read-only",
            "-c",
            "approval_policy=\"never\"",
            "-m",
            "gpt-6.2-sol",
            "-c",
            "model_reasoning_effort=\"xhigh\"",
            "-"
        ]
    );
}

#[test]
fn claude_permission_quadrants_and_context() {
    let mut req = request();
    assert_eq!(
        args("claude", &req),
        [
            "-p",
            "--output-format",
            "stream-json",
            "--verbose",
            "--add-dir",
            "/repo",
            "--dangerously-skip-permissions"
        ]
    );
    req.conversation_id = Some("c1".into());
    req.readonly = true;
    assert_eq!(
        args("claude", &req)[6..],
        [
            "--resume",
            "c1",
            "--dangerously-skip-permissions",
            "--disallowed-tools",
            "Edit,Write,NotebookEdit"
        ]
    );
    req.permissions = "restricted".into();
    req.readonly = false;
    assert_eq!(
        args("claude", &req)[8..],
        [
            "--permission-mode",
            "acceptEdits",
            "--permission-prompts",
            "none"
        ]
    );
    req.kind = Ask;
    req.model = Some("sonnet[1m]".into());
    req.effort = Some("low".into());
    assert_eq!(
        args("claude", &req),
        [
            "-p",
            "--output-format",
            "json",
            "--no-session-persistence",
            "--add-dir",
            "/repo",
            "--restricted",
            "--permission-mode",
            "plan",
            "--permission-prompts",
            "none",
            "--model",
            "sonnet[1m]",
            "--effort",
            "low"
        ]
    );
}

#[test]
fn grok_permission_quadrants_and_trailing_print() {
    let mut req = request();
    req.model = Some("grok-4.7".into());
    req.effort = Some("max".into());
    assert_eq!(
        args("grok", &req),
        [
            "--output-format",
            "streaming-json",
            "--cwd",
            "/repo",
            "--always-approve",
            "-m",
            "grok-4.7",
            "--reasoning-effort",
            "max",
            "-p"
        ]
    );
    req.model = None;
    req.effort = None;
    req.conversation_id = Some("g1".into());
    req.readonly = true;
    assert_eq!(
        args("grok", &req)[4..],
        [
            "--resume",
            "g1",
            "--permission-mode",
            "dontAsk",
            "--disallowed-tools",
            "search_replace,task",
            "--deny",
            "Bash(mkdir*)",
            "--deny",
            "Bash(touch*)",
            "-p"
        ]
    );
    req.permissions = "restricted".into();
    req.readonly = false;
    assert_eq!(
        args("grok", &req)[6..],
        [
            "--permission-mode",
            "acceptEdits",
            "--sandbox",
            "workspace",
            "-p"
        ]
    );
    req.kind = Ask;
    assert_eq!(
        args("grok", &req),
        [
            "--output-format",
            "json",
            "--cwd",
            "/repo",
            "--permission-mode",
            "dontAsk",
            "--sandbox",
            "read-only",
            "--disallowed-tools",
            "search_replace,task",
            "--deny",
            "Bash(mkdir*)",
            "--deny",
            "Bash(touch*)",
            "-p"
        ]
    );
}

#[test]
fn dsh_session_and_permissions_without_patch() {
    let mut req = request();
    req.isolate_sessions = Some(false);
    req.conversation_id = Some("d1".into());
    assert_eq!(
        args("dsh", &req),
        [
            "--profile",
            "headless",
            "--json",
            "--session-id",
            "d1",
            "--permission-mode",
            "danger-full-access",
            "--approval-policy",
            "never",
            "-"
        ]
    );
    req.permissions = "restricted".into();
    assert_eq!(args("dsh", &req)[6], "workspace-write");
    req.readonly = true;
    assert_eq!(args("dsh", &req)[6], "read-only");
    req.kind = Ask;
    req.readonly = false;
    assert_eq!(
        args("dsh", &req),
        [
            "--profile",
            "headless",
            "--json",
            "--permission-mode",
            "read-only",
            "--approval-policy",
            "never",
            "-"
        ]
    );
}

fn patch(req: &InvocationRequest) -> (PathBuf, Value) {
    let inv = build_invocation("dsh", req).unwrap();
    assert_eq!(inv.args[..3], ["--profile", "headless", "--patch"]);
    assert_eq!(inv.args[4], "--json");
    let file = PathBuf::from(&inv.args[3]);
    assert_eq!(inv.cleanup_files, std::slice::from_ref(&file));
    let data = fs::read_to_string(&file).unwrap();
    assert!(data.ends_with('\n'));
    (file, serde_json::from_str(&data).unwrap())
}

#[test]
fn dsh_isolation_patch_and_retention() {
    isolated("dsh_isolation_patch_and_retention", &[], |root| {
        let mut req = request();
        req.workspace = root.join("repo");
        fs::create_dir(&req.workspace).unwrap();
        let (first, data) = patch(&req);
        let base = root.join("braid/dsh-sessions");
        assert!(first.starts_with(root.join("braid/trajectories")));
        assert_eq!(
            data,
            json!([
                {"id":"session-persistence-jsonl", "config":{"root":base.join("sessions").components().collect::<PathBuf>()}},
                {"id":"storage-json", "config":{"root":base.join("storages").components().collect::<PathBuf>()}}
            ])
        );
        assert!(base.join("sessions").is_dir() && base.join("storages").is_dir());
        let dir = first.parent().unwrap();
        for n in 0..24 {
            fs::write(dir.join(format!("dsh-patch-000{n:02}.json")), "old").unwrap();
        }
        fs::write(dir.join("unrelated.json"), "keep").unwrap();
        req.model = Some("vendor/org/name".into());
        req.effort = Some("max".into());
        let (second, data) = patch(&req);
        assert_ne!(first, second);
        assert_eq!(
            data[2],
            json!({"id":"agent-default-model", "config":{"provider":"vendor","model":"org/name","reasoningEffort":"max"}})
        );
        assert_eq!(fs::read_dir(dir).unwrap().count(), 21);
        assert!(dir.join("unrelated.json").exists());
        assert!(!dir.join("dsh-patch-00000.json").exists());
        fs::write(
            req.workspace.join("braid.config.json"),
            r#"{"defaults":{"dsh":{"provider":"workspace-provider","isolateSessions":false}}}"#,
        )
        .unwrap();
        req.model = Some("resolved".into());
        req.effort = None;
        assert_eq!(
            patch(&req).1,
            json!([{"id":"agent-default-model","config":{"provider":"workspace-provider","model":"resolved"}}])
        );
    });
}

#[test]
fn dsh_store_conflicts_are_not_guessed() {
    isolated(
        "dsh_store_conflicts_are_not_guessed",
        &[("BRAID_DSH_ISOLATE_SESSIONS", "0")],
        |root| {
            let mut req = request();
            req.workspace = root.into();
            req.conversation_id = Some("old".into());
            let isolated = |id, pinned| resolve_dsh_session_isolation(root, id, pinned);
            assert!(!isolated(None, None));
            assert!(isolated(None, Some(true)));
            assert_eq!(args("dsh", &req)[2], "--json");
            fs::create_dir_all(root.join("dsh/sessions")).unwrap();
            fs::create_dir_all(root.join("braid/dsh-sessions/sessions")).unwrap();
            fs::write(root.join("dsh/sessions/old.jsonl"), "").unwrap();
            assert!(!isolated(Some("old"), None));
            fs::write(root.join("braid/dsh-sessions/sessions/new.jsonl"), "").unwrap();
            assert!(isolated(Some("new"), None));
            fs::write(root.join("braid/dsh-sessions/sessions/old.jsonl"), "").unwrap();
            assert!(
                build_invocation("dsh", &req)
                    .unwrap_err()
                    .contains("ambiguous legacy DSH session")
            );
            req.isolate_sessions = Some(false);
            assert_eq!(args("dsh", &req)[2], "--json");
            req.isolate_sessions = Some(true);
            assert_eq!(patch(&req).1.as_array().unwrap().len(), 2);
        },
    );
}

#[test]
fn dsh_inherited_effort_reads_profile_then_prefers_home() {
    isolated(
        "dsh_inherited_effort_reads_profile_then_prefers_home",
        &[("DSH_BIN", "fake.mjs")],
        |root| {
            let mut req = request();
            req.workspace = root.into();
            req.isolate_sessions = Some(false);
            req.effort = Some("high".into());
            let profile = root.join("dsh/profiles/headless");
            fs::create_dir_all(&profile).unwrap();
            assert!(
                build_invocation("dsh", &req)
                    .unwrap_err()
                    .contains("cannot apply --effort \"high\" for dsh when model is \"inherit\"")
            );
            fs::write(profile.join("cordis.patch.yml"), "- id: other\n  config:\n    provider: wrong\n- id: 'agent-default-model' # comment\n  config:\n    provider: \"p1\"\r\n    model: 'm1' # comment\n- id: agent-default-model\n  config:\n    provider: ignored\n    model: !!js/function\n").unwrap();
            assert_eq!(
                patch(&req).1[0]["config"],
                json!({"provider":"p1","model":"m1","reasoningEffort":"high"})
            );
            fs::write(
                root.join("dsh/cordis.patch.yml"),
                json!([
                    {"id":"agent-default-model","config":{"provider":"old","model":"old"}},
                    {"id":"agent-default-model","config":{"provider":"root","model":"main"}}
                ])
                .to_string(),
            )
            .unwrap();
            assert_eq!(
                patch(&req).1[0]["config"],
                json!({"provider":"root","model":"main","reasoningEffort":"high"})
            );
        },
    );
}

fn parse(id: &str, stdout: &str, stderr: &str, code: i32) -> AskOutput {
    parse_ask_output(id, stdout, stderr, Some(code)).unwrap()
}

#[test]
fn dsh_headless_profile_probe_uses_managed_process() {
    isolated(
        "dsh_headless_profile_probe_uses_managed_process",
        &[],
        |root| {
            fs::create_dir_all(root.join("dsh/profiles/headless")).unwrap();
            let body = r#"[{"id":"agent-default-model","config":{"provider":"from-probe","model":"configured"}}]"#;
            if cfg!(windows) {
                executable(
                    root.join("bin/dsh.cmd"),
                    &format!(
                        "@echo off\r\nif not \"%~1 %~2 %~3\"==\"--profile headless --dump-config\" exit /b 1\r\necho {body}\r\n"
                    ),
                );
            } else {
                executable(
                    root.join("bin/dsh"),
                    &format!(
                        "#!/bin/sh\n[ \"$*\" = '--profile headless --dump-config' ] || exit 1\necho '{body}'\n"
                    ),
                );
            }
            let mut req = request();
            req.workspace = root.into();
            req.isolate_sessions = Some(false);
            req.effort = Some("off".into());
            assert_eq!(
                patch(&req).1[0]["config"],
                json!({"provider":"from-probe","model":"configured","reasoningEffort":"off"})
            );
        },
    );
}

fn failure(id: &str, stdout: &str, stderr: &str, code: i32) -> String {
    let output = parse(id, stdout, stderr, code);
    assert!(
        output.response.is_empty(),
        "partial output must not be delivered"
    );
    output.error.expect("expected target failure")
}

#[test]
fn malformed_output_is_not_a_successful_ask() {
    assert!(parse_ask_output("unknown", "{}", "", None).is_err());
    for id in TARGET_IDS {
        let result = parse_ask_output(id, "not json", "detail", None).unwrap();
        let err = result.error.unwrap();
        assert!(err.starts_with(&format!("{id} ask did not return")));
        assert!(err.contains("(exit null): detail"));
    }
}

#[test]
fn agy_json_last_line_and_bounded_diagnostics() {
    let result = parse("agy", r#"{"response":"ok","conversation_id":"c"}"#, "", 1);
    assert_eq!(result.response, "ok");
    assert_eq!(result.conversation_id.as_deref(), Some("c"));
    let stderr = "notice\r\nAGY_ERROR: {\"status\":\"expired\"}\nAGY_ERROR: {\"error_code\":429,\"extra\":\"drop\"}\nAGY_ERROR: {\"retryable\":true}\nAGY_ERROR: bad\nAGY_ERROR: {\"status\":\"busy\"}";
    let result = parse(
        "agy",
        "banner\n{\"result\":{\"response\":\"delivered\"}}\ntrailer",
        stderr,
        0,
    );
    assert_eq!(result.response, "delivered");
    assert_eq!(result.error, None);
    assert!(!result.stderr_cleaned.contains("expired"));
    assert!(!result.stderr_cleaned.contains("extra"));
    for text in [
        "notice",
        "429",
        "busy",
        "Malformed AGY_ERROR",
        "Older AGY_ERROR",
    ] {
        assert!(result.stderr_cleaned.contains(text));
    }
    assert_eq!(
        failure("agy", r#"{"status":"ERROR"}"#, "", 0),
        "agy returned status ERROR"
    );
    assert_eq!(
        failure("agy", r#"{"response":"partial","error":"quota"}"#, "", 0),
        "quota"
    );
}

#[test]
fn claude_array_result_last_line_and_error_precedence() {
    let result = parse(
        "claude",
        r#"[{"type":"result","result":"old"},{"type":"result","result":"done","session_id":"c1"},{"type":"tail"}]"#,
        "",
        0,
    );
    assert_eq!(result.response, "done");
    assert_eq!(result.conversation_id.as_deref(), Some("c1"));
    assert_eq!(
        parse("claude", "hello\n{\"result\":\"ok\"}\n!", "", 0).response,
        "ok"
    );
    assert_eq!(
        failure(
            "claude",
            r#"{"is_error":true,"result":" failed ","error":"other"}"#,
            "",
            0
        ),
        "failed"
    );
    assert_eq!(
        failure(
            "claude",
            r#"{"subtype":"error_max_turns","errors":["one",{"message":"two"}]}"#,
            "",
            0
        ),
        "one; two"
    );
    assert_eq!(
        failure("claude", r#"{"error":{"message":"blocked"}}"#, "", 0),
        "blocked"
    );
}

#[test]
fn grok_requires_end_turn_and_clean_exit() {
    let result = parse(
        "grok",
        "log\n{\"text\":\"done\",\"stopReason\":\"end_turn\",\"sessionId\":\"g1\"}\n",
        "",
        0,
    );
    assert_eq!(result.response, "done");
    assert_eq!(result.conversation_id.as_deref(), Some("g1"));
    for (json, err, code, expected) in [
        (
            r#"{"type":"error","data":"auth failed"}"#,
            "",
            0,
            "auth failed",
        ),
        (
            r#"{"text":"short","stopReason":"max_tokens"}"#,
            "",
            0,
            "stopReason=max_tokens",
        ),
        (
            r#"{"stopReason":"hook_blocked","error":"blocked"}"#,
            "",
            1,
            "blocked",
        ),
        (
            r#"{"stopReason":"end_turn","error":{"detail":"hook"}}"#,
            "",
            0,
            "hook",
        ),
        (r#"{"error":true,"message":"failure"}"#, "", 0, "failure"),
        (
            r#"{"text":"partial"}"#,
            "",
            0,
            "without end_turn stopReason",
        ),
        (
            r#"{"text":"partial","stopReason":"end_turn"}"#,
            "boom",
            1,
            "boom",
        ),
        (
            r#"{"type":"thought","data":"checking"}"#,
            "401 Unauthorized",
            1,
            "401 Unauthorized",
        ),
        ("[]", "", 0, "parseable JSON"),
    ] {
        assert!(failure("grok", json, err, code).contains(expected));
    }
}

#[test]
fn codex_keeps_last_message_and_only_recovers_on_completion() {
    let stdout = r#"{"type":"thread.started","thread_id":"thr"}
bad line
{"type":"item.started","item":{"type":"agent_message","text":"progress"}}
{"type":"error","message":"Reconnecting... 5/5"}
{"type":"item.completed","item":{"type":"agent_message","text":"done"}}
{"type":"turn.completed"}"#;
    let result = parse(
        "codex",
        stdout,
        "WARNING: proceeding, even though we could not update PATH: error\r\n\n  warning  \n",
        0,
    );
    assert_eq!(result.response, "done");
    assert_eq!(result.stderr_cleaned, "  warning");
    assert_eq!(result.conversation_id.as_deref(), Some("thr"));
    assert_eq!(failure("codex", stdout, "", 1), "Reconnecting... 5/5");
    assert_eq!(
        failure(
            "codex",
            r#"{"type":"turn.failed","error":{"message":"aborted"}}"#,
            "",
            0
        ),
        "aborted"
    );
    assert_eq!(
        failure("codex", r#"{"type":"error","message":"transport"}"#, "", 0),
        "transport"
    );
    let partial = r#"{"type":"item.updated","item":{"type":"agent_message","text":"partial"}}"#;
    assert_eq!(parse("codex", partial, "", 0).response, "partial");
    assert!(failure("codex", partial, "crash", 1).ends_with(": crash"));
}

#[test]
fn dsh_text_delta_terminal_and_reconnect() {
    let stdout = r#"{"type":"session","session":{"id":"d1"}}
{"type":"status","status":"reconnecting","message":"retrying"}
{"type":"message","content":"part"}
{"type":"text","delta":" two"}
{"type":"turn/end","error":{}}"#;
    let result = parse("dsh", stdout, "dsh: reasoning: hidden\r\nnotice  \r\n", 0);
    assert_eq!(result.response, "part two");
    assert_eq!(result.conversation_id.as_deref(), Some("d1"));
    assert_eq!(result.stderr_cleaned, "notice");
    assert_eq!(failure("dsh", stdout, "", 1), "retrying");
    assert_eq!(
        parse(
            "dsh",
            &format!("{stdout}\n{{\"type\":\"done\",\"answer\":\"last\"}}"),
            "",
            0
        )
        .response,
        "last"
    );
    assert!(
        failure(
            "dsh",
            r#"{"type":"text","delta":"partial"}"#,
            "dsh: reasoning: omit\ncrash",
            1
        )
        .ends_with(": crash")
    );
}

#[test]
fn dsh_terminal_errors_are_not_empty_successes() {
    for (payload, message) in [
        (
            json!({"reason":{"kind":"error","error":{"message":"quota"}}}),
            "quota",
        ),
        (
            json!({"reason":{"kind":"error","message":"timeout"}}),
            "timeout",
        ),
        (
            json!({"reason":{"kind":"error"},"text":"fallback"}),
            "fallback",
        ),
        (json!({"isError":true,"message":"flag"}), "flag"),
        (json!({"is_error":true,"text":"snake"}), "snake"),
        (json!({"error":{"message":"object"}}), "object"),
        (json!({"error":"top"}), "top"),
    ] {
        let mut event = payload;
        event["type"] = "final".into();
        assert_eq!(failure("dsh", &event.to_string(), "", 0), message);
    }
    assert_eq!(
        failure(
            "dsh",
            "{\"type\":\"error\",\"message\":\"fatal\"}\n{\"type\":\"result\",\"reason\":{\"kind\":\"error\"}}",
            "",
            0
        ),
        "fatal"
    );
}

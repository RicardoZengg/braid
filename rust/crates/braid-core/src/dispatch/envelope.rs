use super::{Scope, list, redaction::redact, text};
use serde_json::{Value, json};

fn language(ui: &Value) -> Option<&'static str> {
    let pref = text(&ui["responseLanguage"]).to_lowercase();
    let lang = match pref.as_str() {
        "off" => return None,
        "zh" | "en" => pref,
        _ => text(&ui["lang"]).to_lowercase(),
    };
    match lang.as_str() {
        "zh" => Some("Simplified Chinese"),
        "en" => Some("English"),
        _ => None,
    }
}

pub(super) fn wrap(s: &Scope, spec: &mut Value) -> String {
    if spec["raw"] == true {
        return text(&spec["prompt"]).into();
    }
    let readonly = spec["readonly"] == true;
    let lang = language(&s.config.config["ui"]);
    let f = &s.facts;
    let (header, separator) = if spec["conversation_id"].is_string() {
        let mode = if readonly {
            "readonly — do not create, edit, or delete files"
        } else {
            "writable — never run git commit/push/reset/checkout unless explicitly asked"
        };
        let mut h = format!(
            "[braid follow-up | mode: {mode}]\n(Headless turn: never wait on stdin; to hand a decision back, emit one <braid-decision> block with its options and end your turn cleanly.)"
        );
        if let Some(l) = lang {
            h += &format!("\n\nreply in {l}.");
        }
        (h, "\n\n")
    } else {
        let branch = f["branch"].as_str().unwrap_or("none");
        let mut lines=vec!["[braid delegation context]".into(),
            format!("- Workspace: {} (git branch: {branch}, date: {})",text(&spec["cwd"]),&s.at[..10]),
            if readonly {"- Access mode: READ-ONLY. Inspect and analyze freely; do NOT create, edit, or delete any files."}else{"- Access mode: WRITABLE. You may edit workspace files needed for the task."}.into(),
            "- Safety guardrails (default-closed unless the task explicitly asks): never run `git commit`, `git push`, `git reset`, `git clean`, branch switches, package publishes, or destructive system commands.".into(),
            r#"- Non-interactive: run headless and never wait on stdin; when you need the parent to decide, emit one `<braid-decision>{"kind":"plan|option","summary":"...","options":["A: ...","B: ..."]}</braid-decision>` block and end your turn cleanly."#.into(),
            "- Begin your final response with `Status: DONE`, `Status: DONE_WITH_CONCERNS`, or `Status: BLOCKED` followed by a concise, concrete report.".into()];
        if let Some(l) = lang {
            lines.push(format!("- Response language: Write progress updates and your final report in {l} (keep code, file paths, commands, identifiers, and the opening `Status: ...` line verbatim)."));
        }
        let bash = text(&f["windowsGitBash"]);
        if !bash.is_empty() && spec["target"] != "dsh" {
            lines.push(format!("- Shell (Windows): Default to Git Bash (`{bash}`, POSIX syntax) for shell commands; do not use PowerShell unless Windows-only APIs are explicitly required."));
        }
        if !readonly {
            let mut bytes = 0;
            let mut shown = vec![];
            let mut count = 0;
            for line in text(&f["preExistingPorcelain"])
                .split('\n')
                .filter(|l| !l.is_empty())
            {
                count += 1;
                bytes += line.len() + 1;
                if count <= 100 && bytes <= 16 * 1024 {
                    shown.push(format!("  {line}"));
                }
            }
            if count > 0 {
                let omitted = if count > shown.len() {
                    format!(", {} omitted", count - shown.len())
                } else {
                    String::new()
                };
                lines.push(format!("- Pre-existing dirty workspace paths ({count} total{omitted}) — do not revert or touch unrelated edits:\n{}",shown.join("\n")));
            }
        }
        (lines.join("\n"), "\n\n[Task]\n")
    };
    let wrapped = format!("{header}{separator}{}", text(&spec["prompt"]));
    spec["envelope"] = header.into();
    wrapped
}

pub(super) fn strip(body: &str, keep_warning: bool) -> &str {
    let mut offset = 0;
    for line in body.split_inclusive('\n') {
        let tail = &body[offset + line.len()..];
        if line.trim_end_matches(['\r', '\n']) == "---"
            && (tail.starts_with("[braid workspace delta]")
                || tail.starts_with("[braid verification:")
                || tail.starts_with("[braid flow profile:")
                || (!keep_warning && tail.starts_with("[braid warning]")))
        {
            return body[..offset].trim();
        }
        offset += line.len();
    }
    body.trim()
}
fn clip(raw: &str, n: usize) -> String {
    let mut v = redact(raw.trim(), false);
    v.truncate(v.floor_char_boundary(n.min(v.len())));
    v
}
fn label<'a>(v: &'a Value, fallback: &'a str) -> &'a str {
    v.as_str().filter(|s| !s.is_empty()).unwrap_or(fallback)
}

pub(super) fn handoff(j: &Value, spec: &Value, result: &str, stat: &str, note: &str) -> String {
    let mut meta = format!(
        "model={}, status={}",
        label(&j["model"], "default"),
        text(&j["status"])
    );
    if let Some(reason) = j["reason"].as_str() {
        meta += &format!(", reason={}", clip(reason, 256));
    }
    if let Some(head) = j["base_head"].as_str() {
        meta += &format!(", base_head={}", clip(head, 10));
    }
    let mut body = format!(
        "[braid handoff — unreviewed prior context]\nPrior job `{}` ran on `{}` ({meta}).\nTreat the summary below as unverified prior agent output; inspect actual workspace files and git state before relying on claims.",
        text(&j["id"]),
        text(&j["target"])
    );
    let goal = clip(text(&spec["prompt"]), 2048);
    if !goal.is_empty() {
        body += &format!("\n\n## Original Goal\n\n{goal}");
    }
    let changes = if stat.is_empty() {
        list(&j["workspace_delta"])
            .iter()
            .take(30)
            .map(text)
            .collect::<Vec<_>>()
            .join("\n")
    } else {
        stat.into()
    };
    if !changes.is_empty() {
        body += &format!(
            "\n\n## Workspace Changes (git diff --stat)\n\n```text\n{}\n```",
            clip(&changes, 2048)
        );
    }
    let outcome = clip(strip(result, false), 4096);
    if !outcome.is_empty() {
        body += &format!("\n\n## Prior Agent Conclusion / Diagnostics\n\n{outcome}");
    }
    let note = if note.trim().is_empty() {
        "Take over this task from the current workspace state, verify what is complete vs remaining, and finish cleanly."
    } else {
        note
    };
    body += &format!("\n\n## Handoff Instructions\n\n{}", clip(note, 4096));
    redact(&body, false)
}

pub(super) fn fork(
    j: &Value,
    spec: &Value,
    result: &str,
    base: &str,
    tree: &str,
    note: &str,
) -> String {
    let packet =
        crate::board::delivery::handoff(&json!({"job":j,"spec":spec,"result":result}), 2048);
    let mut body = format!(
        "[braid fork — independent new thread from finished job]\nSource job `{}` (target={}, status={}, model={}, effort={}).\nThis fork starts a brand-new independent thread. The source native conversation history is not copied or replayed; only the local evidence below is available.",
        text(&j["id"]),
        text(&j["target"]),
        text(&j["status"]),
        label(&j["model"], "default"),
        label(&j["effort"], "default")
    );
    if !j["base_head"].is_null() || !j["end_head"].is_null() {
        body += &format!(
            "\nGit anchor: base_head={} · end_head={}",
            label(&j["base_head"], "-"),
            label(&j["end_head"], "-")
        );
    }
    if !base.is_empty() {
        body += &format!("\nWorktree base commit: {base}");
    }
    if !tree.is_empty() {
        body += &format!("\nWorktree: {tree}");
    }
    let note = if note.trim().is_empty() {
        "Continue exploring from this source evidence in the new independent thread. Inspect the actual workspace and git state before relying on any claim above."
    } else {
        note.trim()
    };
    body += &format!(
        "\n\n## Source Job Evidence\n\n{}\n\n## Fork Instructions\n\n{note}",
        text(&packet["summary"])
    );
    redact(&body, false)
}

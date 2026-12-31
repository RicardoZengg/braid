//! Wire schemas from src/mcp/tools.mjs. Codex omits repeated descriptions, not constraints.
use serde_json::{Value, json};
use std::sync::LazyLock;

static TOOLS: LazyLock<Vec<Value>> = LazyLock::new(|| {
    let string = json!({"type":"string"});
    let id = json!({"type":"string","description":"Job ID."});
    let targets = ["agy", "codex", "claude", "dsh", "grok"];
    let to = json!({"type":"string","enum":targets,"description":"Target harness."});
    let effort = json!({"type":"string","description":"Effort override.",
        "enum":["off","none","minimal","low","medium","high","xhigh","max"]});
    let model = json!({"type":"string","description":"Model shortcut or full ID."});
    let timeout = json!({"type":"string","description":"Worker limit, e.g. 60m."});
    let restricted = json!({"type":"boolean","description":"true = OS sandbox."});
    let session = json!({"type":"string","description":"Caller session ID."});
    let title = json!({"type":"string","description":"Caller session title."});
    let tool = |name: &str, description: &str, mut props: Value, required: &[&str]| {
        props["cwd"] = string.clone();
        json!({"name":name,"description":description,
            "inputSchema":{"type":"object","properties":props,"required":required}})
    };
    vec![
        tool(
            "braid_send",
            "Launch a detached job on an external harness; collect with `braid_wait`.",
            json!({
                "to":to,"prompt":{"type":"string","description":"Task instructions."},
                "readonly":{"type":"boolean","description":"true = read-only."},
                "restricted":restricted,"raw":{"type":"boolean","description":"true = no envelope."},
                "model":{"type":"string","description":concat!(
                    "Model shortcut (verbatim): neon/carbon/hydrogen/opus/sonnet, sol/terra/astra/luna, ",
                    "haiku/fable, flash/pro/v4.1-flash/v4-pro, build/fast; full ID or <provider>/<model>. ",
                    "Never guess version numbers.")},
                "effort":effort,"timeout":timeout,
                "worktree":{"type":"string","description":"Worktree name/auto."},
                "mirror_env":{"type":"boolean","description":"Mirror root .env files."},
                "verify":{"type":"string","description":"Post-run check command."},
                "caller_session":session,"caller_title":title
            }),
            &["cwd", "to", "prompt"],
        ),
        tool(
            "braid_wait",
            "Block until job(s) finish or `timeout`; exit 2 = running.",
            json!({"id":id,"ids":{"type":"array","items":string,"minItems":1,
                    "description":"Job IDs to wait for together."},
                "timeout":{"type":"string","description":"Max wait, default 20m."},
                "fail_fast":{"type":"boolean","description":"Return on first error/blocking state."}}),
            &["cwd"],
        ),
        tool(
            "braid_observe",
            "Return a bounded (<= 8 KiB) JSON progress snapshot.",
            json!({"id":id}),
            &["cwd", "id"],
        ),
        tool(
            "braid_continue",
            "Continue a previous job in its native thread; pass `id` or `last: true`.",
            json!({"id":id,"last":{"type":"boolean","description":"true = latest finished job."},
                "to":{"type":"string","enum":targets,"description":"Target filter."},
                "prompt":{"type":"string","description":"Follow-up prompt."},
                "restricted":{"type":"boolean","description":"OS sandbox override."},
                "model":model,"effort":effort,"timeout":timeout,"caller_session":session,"caller_title":title}),
            &["cwd", "prompt"],
        ),
        tool(
            "braid_result",
            "Read the stored deliverable output of a completed `braid` job.",
            json!({"id":id,"markdown":{"type":"boolean","description":"true = redacted Markdown."},
                "redact":{"type":"boolean","description":"true = redact secrets."}}),
            &["cwd", "id"],
        ),
        tool(
            "braid_cancel",
            "Cancel a running job and its descendant process group.",
            json!({"id":id}),
            &["cwd", "id"],
        ),
        tool(
            "braid_status",
            "List jobs or inspect one record; `verbose: true` for detail.",
            json!({"id":{"type":"string","description":"Job ID; omit to list."},
                "verbose":{"type":"boolean","description":"true = full record."}}),
            &["cwd"],
        ),
        tool(
            "braid_ask",
            "Run a fast synchronous read-only question on one harness.",
            json!({"to":to,"prompt":{"type":"string","description":"Short question."},
                "restricted":restricted,"model":model,"effort":effort,
                "timeout":{"type":"string","description":"Timeout, default 2m."}}),
            &["cwd", "to", "prompt"],
        ),
        tool(
            "braid_handoff",
            "Hand off a finished or failed job with a context packet.",
            json!({"id":id,"to":{"type":"string","enum":targets,"description":"New target harness."},
                "prompt":{"type":"string","description":"Handoff instructions."},
                "readonly":{"type":"boolean","description":"Read-only override."},
                "model":model,"effort":effort,"timeout":timeout}),
            &["cwd", "id", "to"],
        ),
        tool(
            "braid_models",
            "List models, defaults, and shortcuts per harness.",
            json!({"target":{"type":"string","description":"Harness ID to inspect."},
                "refresh":{"type":"boolean","description":"true = re-probe."},
                "fast":{"type":"boolean","description":"true = cache first."}}),
            &["cwd"],
        ),
        tool(
            "braid_worktree",
            "List, preflight or clean up managed Braid worktrees.",
            json!({"action":{"type":"string","enum":["list","cleanup","preflight"],
                    "description":"list, cleanup or preflight."},
                "name":{"type":"string","description":"Worktree name."},
                "force":{"type":"boolean","description":"true = force when idle."},"target_ref":string}),
            &["cwd", "action"],
        ),
        tool(
            "braid_restart",
            "Restart a finished or failed `braid` job as a new job.",
            json!({"id":id,"timeout":{"type":"string","description":"Worker limit override."}}),
            &["cwd", "id"],
        ),
        tool(
            "braid_route",
            "Suggest a harness for a task (read-only; never dispatches).",
            json!({"scenario":string,"session":string,"prompt":string,"caller_host":string,
                "readonly":{"type":"boolean"},"worktree":{"type":"boolean"},"effort":string,
                "files":{"type":"array","items":string}}),
            &["cwd"],
        ),
        tool(
            "braid_flow",
            "Inspect or control a staged Braid flow.",
            json!({"action":{"type":"string","enum":["status","approve","cancel","rerun"],
                    "description":"Flow action."},
                "id":{"type":"string","description":"Flow job ID."},
                "stage":{"type":"string","description":"Stage key."}}),
            &["cwd", "action", "id"],
        ),
    ]
});

pub(super) fn list(resources: &[Value]) -> Value {
    let mut tools = TOOLS.clone();
    if !resources.is_empty() {
        for tool in &mut tools {
            let props = &mut tool["inputSchema"]["properties"];
            for key in [
                "cwd",
                "id",
                "to",
                "prompt",
                "effort",
                "caller_session",
                "caller_title",
                "stage",
            ] {
                if let Some(prop) = props.get_mut(key).and_then(Value::as_object_mut) {
                    prop.remove("description");
                }
            }
        }
        for (surface, resource) in ["global", "thread"].into_iter().zip(resources) {
            tools.push(json!({"name":format!("braid_{surface}"),"title":"Braid",
                "inputSchema":{"type":"object","properties":{}},"annotations":{"readOnlyHint":true},
                "_meta":{"ui":{"resourceUri":resource["uri"],"visibility":["app"]},
                    "openai/ui":{"entrypoints":[{"type":surface}]}}}));
        }
        tools.push(json!({"name":"braid_board","inputSchema":{"type":"object","properties":{
            "surface":{"enum":["global","thread"]},"action":{"type":"string"},"payload":{"type":"object"}},
            "required":["surface","action"]},"_meta":{"ui":{"visibility":["app"]}}}));
    }
    json!({"tools":tools})
}

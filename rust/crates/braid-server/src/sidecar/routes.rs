//! Legacy HTTP paths and /api/ctl share one dispatch and one authorization boundary.
use super::{
    App, by_id, error_response, fail, family, json_response, resolve, root, same_family, text,
};
use super::{admin, board, dispatch, inspect, manage, recovery, sse, workflow};
use axum::{
    body::to_bytes,
    extract::Request,
    http::{Method, header},
    response::Response,
};
use serde_json::{Value, json};
use std::{env, path::PathBuf, sync::Arc};
use tokio::task::spawn_blocking;

pub(super) type Reply = Result<Value, (u16, Value)>;

#[derive(Clone)]
pub(super) struct Control {
    pub host: &'static str,
    pub action: String,
    pub workspace: PathBuf,
    pub pinned: Option<PathBuf>,
    pub session: Option<String>,
    pub payload: Value,
    pub titles: Value,
    pub expected: Option<Value>,
}

fn first<'a>(values: impl IntoIterator<Item = &'a str>) -> &'a str {
    values
        .into_iter()
        .find(|s| !s.is_empty())
        .unwrap_or_default()
}

impl Control {
    pub fn caller(&self) -> Value {
        json!({"host":self.host,"sessionId":self.session,"global":self.session.is_none()})
    }

    // AGY historically allows opening a foreign job read-only; DSH does not.
    pub fn accessible(&self, job: &Value) -> bool {
        self.host == "agy"
            || braid_runtime::host_probes::is_job_visible_to_host(job, Some(self.host))
    }

    pub fn id(&self) -> &str {
        let p = &self.payload;
        if self.action.starts_with("flow:") {
            first([text(&p["flowId"]), text(&p["flow_id"]), text(&p["id"])]).trim()
        } else {
            first([text(&p["id"]), text(&p["jobId"])]).trim()
        }
    }

    fn execute(mut self, hub: &sse::Hub) -> Reply {
        if self.action == "continue"
            && text(&self.payload["prompt"]).trim().len() > dispatch::MAX_CONTROL_PROMPT_BYTES
        {
            return Err(fail(400, "Continue prompt exceeds 32 KiB limit."));
        }
        if recovery::required(&self.action) {
            recovery::authorize(&mut self)?;
        }
        let action = self.action.as_str();
        let result = match action {
            "list" | "trajectory:jobs" | "detail" | "trajectories:list" => board::execute(&self),
            "diff" | "export-markdown" | "handoff-summary" => inspect::execute(&self),
            "steer:preview" | "steer:receipt" | "steer" | "send" | "continue" | "restart"
            | "handoff" | "fork" => dispatch::execute(&self),
            "session:note" | "cancel" | "delete" | "archive" | "callback:retry" => {
                manage::execute(&self)
            }
            "trajectory:delete" => return self.delete_trajectory(hub),
            "worktree:list" | "worktree:cleanup" | "worktree:preflight" | "flow:approve"
            | "flow:cancel" | "flow:rerun" => workflow::execute(&self),
            "models" | "config" | "settings:get" | "settings:patch" | "routing:status"
            | "routing:preview" | "routing:reset" | "update:check" | "update:apply" | "doctor"
            | "usage" | "open-config" => admin::execute(&self),
            _ => return Err(fail(400, format!("Unknown control action \"{action}\""))),
        }?;
        if result["ok"] != false {
            match action {
                "config" | "settings:patch" | "routing:reset" => hub.changed(action, None),
                "steer" if result["claimed"] != true => (),
                "session:note" | "cancel" | "delete" | "archive" | "callback:retry" | "send"
                | "continue" | "restart" | "handoff" | "fork" | "steer" | "worktree:cleanup"
                | "flow:approve" | "flow:cancel" | "flow:rerun" | "open-config" => {
                    if !self.workspace.as_os_str().is_empty() {
                        hub.workspace(&self.workspace, action);
                    } else if let Some(dir) = self.pinned {
                        hub.changed(action, Some(&[dir]));
                    }
                }
                _ => (),
            }
        }
        Ok(result)
    }

    fn delete_trajectory(&self, hub: &sse::Hub) -> Reply {
        let id = first([text(&self.payload["trajectoryId"]), self.id()]).trim();
        let Some((ws, dir)) = by_id(id) else {
            return manage::execute(self);
        };
        let mut keys = family(&ws);
        if !keys.contains(&dir) {
            keys.push(dir.clone());
        }
        // Windows directory handles prevent the quarantine rename. Restore on refusal.
        let dry = self.payload["dryRun"] == true;
        if !dry {
            hub.release(&dir);
        }
        let out = manage::execute(self);
        if !dry && out.is_err() {
            hub.restore(&dir);
        }
        if out.is_ok() {
            hub.changed("trajectory:delete", Some(&keys));
        }
        out
    }
}

struct Input {
    action: String,
    payload: Value,
    query_ws: String,
    conversation: String,
    fallback: String,
    simple: bool,
}

impl Input {
    fn prepare(self, host: &'static str) -> Result<Control, (u16, Value)> {
        let Self {
            mut action,
            mut payload,
            query_ws,
            conversation,
            fallback,
            simple,
        } = self;
        let tid = text(&payload["trajectoryId"]).trim().to_owned();
        if matches!(action.as_str(), "list" | "trajectory:jobs") {
            action = if tid.is_empty() {
                "list"
            } else {
                "trajectory:jobs"
            }
            .into();
        }
        let act = action.as_str();
        let steer = matches!(act, "steer" | "steer:preview" | "steer:receipt");
        // Cordis resolves the session workspace separately from the UI payload.
        let fallback = if host == "dsh" && !query_ws.is_empty() {
            query_ws.clone()
        } else {
            fallback
        };
        let bound = recovery::required(act)
            || matches!(act, "worktree:cleanup" | "worktree:preflight")
            || (act == "delete"
                && (payload.get("selections").is_some()
                    || payload.get("recoveryRevision").is_some()
                    || payload.get("executionId").is_some()));
        if bound && text(&payload["workspace"]).is_empty() && !query_ws.is_empty() {
            payload["workspace"] = query_ws.clone().into();
        }
        let requested = if host == "dsh" && act != "send" && !fallback.is_empty() {
            &fallback
        } else {
            first([text(&payload["workspace"]), &query_ws, &fallback])
        };
        let mismatch = || (409, json!({"ok":false,"reason":"workspace_mismatch"}));
        let (workspace, pinned) = if act == "trajectory:delete" {
            // Deletion compares against the active workspace, not the target's workspace.
            (
                if requested.is_empty() {
                    PathBuf::new()
                } else {
                    root(requested).ok_or_else(|| fail(400, "Invalid workspace."))?
                },
                None,
            )
        } else if simple && !bound {
            let ws = by_id(&tid)
                .map(|(ws, _)| ws)
                .filter(|ws| !ws.as_os_str().is_empty())
                .or_else(|| root(requested));
            (ws.ok_or_else(|| fail(400, "Invalid workspace."))?, None)
        } else if steer {
            let (ws, dir) = resolve("", &tid, act).map_err(|_| mismatch())?;
            if tid.is_empty()
                || ws.as_os_str().is_empty()
                || (dir.is_some() && act != "steer:receipt")
            {
                return Err(mismatch());
            }
            if host == "dsh"
                && !fallback.is_empty()
                && !root(&fallback).is_some_and(|base| same_family(&base, &ws))
            {
                return Err(fail(
                    400,
                    "trajectoryId does not belong to the workspace repo family.",
                ));
            }
            let ws = if fallback.is_empty() {
                ws
            } else {
                root(&fallback).ok_or_else(mismatch)?
            };
            (ws, dir)
        } else {
            let ws = if bound && !fallback.is_empty() {
                &fallback
            } else {
                requested
            };
            resolve(ws, &tid, act).map_err(|msg| fail(404, msg))?
        };
        if bound {
            if workspace.as_os_str().is_empty() {
                return Err(fail(400, "Job has no recorded workspace."));
            }
            if !fallback.is_empty()
                && !root(&fallback).is_some_and(|base| same_family(&base, &workspace))
            {
                return Err(fail(
                    400,
                    "trajectoryId does not belong to the workspace repo family.",
                ));
            }
            for key in ["workspace", "repoRoot", "repo_root"] {
                let raw = text(&payload[key]).trim();
                if raw.is_empty() {
                    continue;
                }
                let candidate =
                    root(raw).ok_or_else(|| fail(400, format!("Invalid payload.{key}.")))?;
                if !same_family(&workspace, &candidate) {
                    return Err(fail(
                        400,
                        format!(
                            "payload.{key} does not belong to the bound workspace repo family."
                        ),
                    ));
                }
            }
        }
        let agy_id;
        let session = if host == "dsh" {
            text(&payload["sessionId"]).trim()
        } else {
            agy_id = env::var("ANTIGRAVITY_CONVERSATION_ID").unwrap_or_default();
            first([
                &agy_id,
                text(&payload["conversationId"]),
                text(&payload["sessionId"]),
                &conversation,
            ])
        };
        let session = (!session.is_empty()).then(|| session.to_owned());
        Ok(Control {
            host,
            action,
            workspace,
            pinned,
            session,
            payload,
            titles: json!({}),
            expected: None,
        })
    }
}

fn post_action(path: &str) -> Option<&'static str> {
    Some(match path {
        "/api/ctl" | "/api/action" => "",
        "/api/cancel" => "cancel",
        "/api/delete" => "delete",
        "/api/trajectory/delete" => "trajectory:delete",
        "/api/archive" => "archive",
        "/api/continue" => "continue",
        "/api/restart" => "restart",
        "/api/handoff" => "handoff",
        "/api/worktree/cleanup" => "worktree:cleanup",
        "/api/config" => "config",
        "/api/settings" => "settings:patch",
        "/api/open-config" => "open-config",
        _ => return None,
    })
}

fn global(action: &str) -> bool {
    matches!(
        action,
        "settings:get"
            | "settings:patch"
            | "models"
            | "config"
            | "trajectories:list"
            | "trajectory:delete"
            | "doctor"
            | "usage"
            | "open-config"
            | "worktree:list"
            | "worktree:preflight"
            | "routing:status"
            | "routing:preview"
            | "routing:reset"
            | "update:check"
            | "update:apply"
    )
}

pub(super) async fn json_body(req: Request) -> Reply {
    let bytes = to_bytes(req.into_body(), 64 * 1024)
        .await
        .map_err(|_| fail(400, "Request body too large"))?;
    let body: Value = if bytes.trim_ascii().is_empty() {
        json!({})
    } else {
        serde_json::from_slice(&bytes).map_err(|_| fail(400, "Invalid JSON body"))?
    };
    if !body.is_object() {
        return Err(fail(400, "Request body must be a JSON object."));
    }
    Ok(body)
}

async fn input(
    req: Request,
    query: Vec<(String, String)>,
    fallback: String,
) -> Result<Input, (u16, Value)> {
    let param = |key: &str| {
        query
            .iter()
            .find(|(k, _)| k == key)
            .map_or("", |(_, s)| s.as_str())
    };
    let boolean = |key| {
        let s = param(key).trim();
        s == "1" || s.eq_ignore_ascii_case("true")
    };
    let path = req.uri().path();
    let mut input = Input {
        action: String::new(),
        payload: json!({}),
        query_ws: param("workspace").into(),
        conversation: param("conversationId").into(),
        fallback,
        simple: false,
    };
    if req.method() == Method::GET {
        let (action, mut payload) = match path {
            "/api/board" => (
                "list",
                json!({"etag":req.headers().get(header::IF_NONE_MATCH).and_then(|h|h.to_str().ok())}),
            ),
            "/api/job" | "/api/detail" | "/api/diff" | "/api/export-markdown" => {
                let action = match path {
                    "/api/diff" => "diff",
                    "/api/export-markdown" => "export-markdown",
                    _ => "detail",
                };
                (
                    action,
                    json!({"id":param("id"),"executionId":param("executionId"),"mode":param("mode"),"full":boolean("full"),"includeThread":param("includeThread")!="0","sinceOffset":param("sinceOffset").parse::<u64>().unwrap_or_default(),"timelineOnly":boolean("timelineOnly")}),
                )
            }
            "/api/trajectories" => ("trajectories:list", json!({})),
            "/api/doctor" => ("doctor", json!({})),
            "/api/usage" => (
                "usage",
                json!({"allWorkspaces":boolean("all"),"days":param("days").parse::<f64>().unwrap_or(30.)}),
            ),
            "/api/models" => (
                "models",
                json!({"target":param("target"),"refresh":boolean("refresh"),"fast":boolean("fast")}),
            ),
            "/api/settings" => ("settings:get", json!({"includeTargets":boolean("targets")})),
            _ if post_action(path).is_some() => return Err(fail(405, "Method Not Allowed")),
            _ => return Err(fail(404, "Not Found")),
        };
        payload["trajectoryId"] = param("trajectoryId").trim().into();
        input.payload = payload;
        input.action = action.into();
        input.simple = global(action);
    } else {
        let action = post_action(path).ok_or_else(|| fail(404, "Not Found"))?;
        if req.method() != Method::POST {
            return Err(fail(405, "Method Not Allowed"));
        }
        let mut body = json_body(req).await?;
        input.action = if action.is_empty() {
            text(&body["action"]).trim().into()
        } else {
            action.into()
        };
        if input.action.is_empty() {
            return Err(fail(400, "Missing control action."));
        }
        input.simple = action.is_empty() && global(&input.action);
        if !input.simple
            && text(&body["id"]).is_empty()
            && text(&body["jobId"]).is_empty()
            && !param("id").is_empty()
        {
            body["id"] = param("id").into();
        }
        input.payload = body;
    }
    Ok(input)
}

async fn run(app: Arc<App>, input: Input) -> Reply {
    let failed = |_| fail(500, "Internal server error");
    let host = app.host;
    let mut ctx = spawn_blocking(move || input.prepare(host))
        .await
        .map_err(failed)??;
    if matches!(
        ctx.action.as_str(),
        "list" | "trajectory:jobs" | "trajectories:list"
    ) {
        ctx.titles = app.sessions.load(&ctx, &app.hub).await;
    }
    spawn_blocking(move || ctx.execute(&app.hub))
        .await
        .map_err(failed)?
}

pub(super) async fn route(app: Arc<App>, req: Request, query: Vec<(String, String)>) -> Response {
    // Host callbacks are not control actions: a browser payload cannot select these routes.
    if app.host == "dsh" && req.uri().path().starts_with("/api/dsh/") {
        return match super::dsh::route(app, req).await {
            Ok(body) => json_response(200, body),
            Err((code, body)) => json_response(code, body),
        };
    }
    let board = req.method() == Method::GET && req.uri().path() == "/api/board";
    let input = match input(req, query, app.fallback.clone()).await {
        Ok(i) => i,
        Err((code, body)) => return json_response(code, body),
    };
    let body = match run(app, input).await {
        Ok(b) => b,
        Err((code, body)) => return json_response(code, body),
    };
    if board && let Some(tag) = body["etag"].as_str() {
        let Ok(tag) = format!("\"{tag}\"").parse() else {
            return error_response(500, "Invalid board version");
        };
        let mut response = if body["not_modified"] == true {
            Response::builder()
                .status(304)
                .header(header::CACHE_CONTROL, "no-store")
                .body(axum::body::Body::empty())
                .unwrap()
        } else {
            json_response(200, body)
        };
        response.headers_mut().insert(header::ETAG, tag);
        return response;
    }
    json_response(200, body)
}

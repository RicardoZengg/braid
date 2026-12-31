//! Private Cordis callbacks. Keep the synchronous core operation alive across HTTP replies;
//! no state lock is held while the host is probing a session or appending a message.
use super::{
    App, Reply, admin, by_id, fail, family, home, manage::safe_dir, root, routes, text, timestamp,
};
use axum::{extract::Request, http::Method};
use braid_core::{
    dispatch, lock,
    reader::{state, workspace},
    store::jobs,
};
use braid_runtime::{
    delivery::file_ids::identities,
    host_probes::{HostProbe, SyncOptions, SyncScope, sync_deleted_host_sessions},
};
use serde_json::{Value, json};
use std::{
    cell::Cell,
    collections::HashMap,
    hash::{BuildHasher, RandomState},
    path::Path,
    sync::{Arc, Mutex, mpsc},
    time::Duration,
};
use tokio::sync::oneshot;

type Response = oneshot::Sender<Reply>;

#[derive(Default)]
pub(super) struct Callbacks(Mutex<HashMap<String, mpsc::Sender<(Value, Response)>>>);

struct Exchange<'a> {
    app: &'a App,
    response: Cell<Option<Response>>,
}

impl Exchange<'_> {
    fn ask(&self, id: &str, mut request: Value) -> Option<Value> {
        let response = self.response.take()?;
        let (tx, rx) = mpsc::channel();
        let pending = &self.app.callbacks.0;
        pending.lock().unwrap().insert(id.into(), tx);
        request["attemptId"] = id.into();
        let reply = response
            .send(Ok(request))
            .ok()
            .and_then(|()| rx.recv_timeout(Duration::from_secs(60)).ok());
        pending.lock().unwrap().remove(id);
        let (fact, next) = reply?;
        self.response.set(Some(next));
        Some(fact)
    }

    fn sync_deleted(&self, scope: SyncScope<'_>, body: &Value) -> Reply {
        let live = body["liveSessionIds"]
            .as_array()
            .and_then(|ids| ids.iter().map(Value::as_str).collect::<Option<Vec<_>>>())
            .ok_or_else(|| fail(400, "Missing live session facts."))?;
        let report = sync_deleted_host_sessions(
            &home(),
            identities,
            scope,
            HostProbe::Dsh(&|session| self.ask(&attempt("probe"), json!({"probe":session}))),
            &SyncOptions {
                live_session_ids: &live,
                ..Default::default()
            },
        );
        if !report.deleted.is_empty() {
            self.app.hub.changed("host_session_pruned", None);
        }
        Ok(
            json!({"ok":report.failed_trajectories.is_empty(),"deleted":report.deleted,"throttled":report.throttled}),
        )
    }

    fn reports(&mut self, scope: SyncScope<'_>, body: &Value) -> Reply {
        let sessions = body["sessions"]
            .as_object()
            .filter(|map| map.values().all(Value::is_boolean))
            .ok_or_else(|| fail(400, "Missing connected session facts."))?;
        let dirs = match scope {
            SyncScope::All => admin::all_trajectories(),
            SyncScope::Workspace(root) => family(root),
            SyncScope::Trajectory(dir) => vec![dir.to_owned()],
        };
        let mut pending = 0;
        let mut delivered = 0;
        for dir in dirs {
            if !safe_dir(&dir) || !dir.join("state.json").is_file() {
                continue;
            }
            let Ok(state) = state::load_state(&dir) else {
                continue;
            };
            for job in state["jobs"].as_array().into_iter().flatten() {
                let row = &job["report_reinject"];
                let session = text(&job["caller_session_id"]).trim();
                if job["caller_host"] != "dsh"
                    || row["status"] != "pending"
                    || session.is_empty()
                    || row["target_session"] != session
                    || row["job_id"] != job["id"]
                {
                    continue;
                }
                let root = Path::new(
                    state["workspace_root"]
                        .as_str()
                        .unwrap_or_else(|| text(&job["cwd"])),
                );
                if !root.is_absolute()
                    || !workspace::workspace_trajectory_dir(&home(), root)
                        .is_ok_and(|path| path == dir)
                {
                    continue;
                }
                if sessions.get(session) != Some(&Value::Bool(true)) {
                    let reason = if sessions.contains_key(session) {
                        "host_api_unavailable"
                    } else {
                        "session_unavailable"
                    };
                    mark_pending(&dir, job, reason);
                    pending += 1;
                    continue;
                }
                let Ok(mut scope) = dispatch::Scope::new(
                    &home(),
                    root,
                    &timestamp(),
                    json!({"host":"dsh","global":true}),
                ) else {
                    continue;
                };
                scope.entry = dispatch::Entry::Control;
                let id = attempt("report");
                let receipt = dispatch::reinject_dsh(&scope, job, session, &id, |message| {
                    self.ask(&id, json!({"send":message}))
                        .is_some_and(|ack| ack == true)
                });
                // Losing the HTTP exchange must not claim the remaining reports.
                if self.response.get_mut().is_none() {
                    return Err(fail(409, "Host disconnected."));
                }
                if receipt.is_ok_and(|r| r["status"] == "delivered") {
                    delivered += 1;
                }
            }
        }
        Ok(json!({"ok":true,"pending":pending,"delivered":delivered}))
    }

    fn run(&mut self, body: &Value, reports: bool) -> Reply {
        let path;
        let scope = if body["allWorkspaces"] == true {
            SyncScope::All
        } else if let Some(id) = body["trajectoryId"].as_str() {
            path = by_id(id)
                .ok_or_else(|| fail(404, "Unknown trajectoryId."))?
                .1;
            SyncScope::Trajectory(&path)
        } else {
            let raw = text(&body["workspace"]);
            path = root(raw)
                .filter(|_| Path::new(raw).is_absolute())
                .ok_or_else(|| fail(400, "Missing workspace."))?;
            SyncScope::Workspace(&path)
        };
        if reports {
            self.reports(scope, body)
        } else {
            self.sync_deleted(scope, body)
        }
    }
}

fn mark_pending(dir: &Path, prior: &Value, reason: &str) {
    if prior["report_reinject"]["reason"] == reason {
        return;
    }
    let _ = lock::update_trajectory_state(dir, Default::default(), |state| {
        if !safe_dir(dir) {
            return Ok(None);
        }
        for job in state["jobs"].as_array_mut().into_iter().flatten() {
            if jobs::same_execution(job, prior)
                && job["caller_host"] == "dsh"
                && job["caller_session_id"] == prior["caller_session_id"]
                && job["report_reinject"] == prior["report_reinject"]
            {
                job["report_reinject"]["reason"] = reason.into();
                job["report_reinject"]["updated_at"] = timestamp().into();
                return Ok(Some(()));
            }
        }
        Ok(None)
    });
}

fn attempt(kind: &str) -> String {
    format!(
        "{kind}-{:016x}",
        RandomState::new().hash_one(std::process::id())
    )
}

pub(super) async fn route(app: Arc<App>, req: Request) -> Reply {
    if req.method() != Method::POST {
        return Err(fail(404, "Not Found"));
    }
    let (reports, ack) = match req.uri().path() {
        "/api/dsh/sync_deleted" => (false, false),
        "/api/dsh/reports/claim" => (true, false),
        "/api/dsh/reports/ack" => (true, true),
        _ => return Err(fail(404, "Not Found")),
    };
    let body = routes::json_body(req).await?;
    let (tx, rx) = oneshot::channel();
    if ack || body.get("attemptId").is_some() {
        let id = text(&body["attemptId"]);
        let fact = if ack && id.starts_with("report-") && body["delivered"].is_boolean() {
            &body["delivered"]
        } else if !reports && id.starts_with("probe-") && body["fact"].is_object() {
            &body["fact"]
        } else {
            return Err(fail(400, "Invalid host reply."));
        };
        let stale = || fail(409, "Unknown or expired host callback.");
        let reply = app
            .callbacks
            .0
            .lock()
            .unwrap()
            .remove(id)
            .ok_or_else(stale)?;
        reply.send((fact.clone(), tx)).map_err(|_| stale())?;
    } else {
        tokio::task::spawn_blocking(move || {
            let mut exchange = Exchange {
                app: &app,
                response: Cell::new(Some(tx)),
            };
            let result = exchange.run(&body, reports);
            if let Some(response) = exchange.response.take() {
                let _ = response.send(result);
            }
        });
    }
    rx.await.map_err(|_| fail(500, "Host callback failed."))?
}

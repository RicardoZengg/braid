//! Stale-while-revalidate AGY titles and positive-evidence-only session pruning.

use super::{Control, home, sse::Hub, text};
use braid_runtime::{
    delivery::{file_ids::identities, http_agent},
    host_probes::{HostProbe, SyncOptions, SyncScope, sync_deleted_host_sessions},
};
use serde_json::{Map, Value, json};
use std::{
    env,
    net::SocketAddr,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tokio::{sync::Notify, task::spawn_blocking, time::timeout};

#[derive(Clone)]
struct LanguageServer {
    address: String,
    csrf: String,
}

impl LanguageServer {
    fn from_env() -> Option<Self> {
        let address = env::var("ANTIGRAVITY_LS_ADDRESS").ok()?.trim().to_owned();
        let csrf = env::var("ANTIGRAVITY_CSRF_TOKEN").ok()?.trim().to_owned();
        let local = address
            .parse::<SocketAddr>()
            .is_ok_and(|addr| addr.ip().is_loopback())
            || address
                .strip_prefix("localhost:")
                .is_some_and(|port| port.parse::<u16>().is_ok());
        (local && !csrf.is_empty() && !csrf.bytes().any(|b| b.is_ascii_control()))
            .then_some(Self { address, csrf })
    }

    fn list(&self) -> Option<Snapshot> {
        // The runtime agent disables proxies. Never forward the LS credential on redirect.
        let mut response = http_agent(Duration::from_millis(800))
            .post(format!(
                "http://{}/product.v1.ConversationService/ListConversations",
                self.address
            ))
            .config()
            .max_redirects(0)
            .build()
            .header("Content-Type", "application/json")
            .header("Connect-Protocol-Version", "1")
            .header("x-antigravity-csrf-token", self.csrf.as_str())
            .send(br#"{"pageSize":100,"includeArchived":true}"#.as_slice())
            .ok()?;
        if !response.status().is_success() {
            return None;
        }
        let body = response
            .body_mut()
            .with_config()
            .limit(8 * 1024 * 1024)
            .read_to_string()
            .ok()?;
        let data: Value = serde_json::from_str(&body).ok()?;
        let mut snapshot = Snapshot::default();
        for row in data["conversations"].as_array().into_iter().flatten() {
            let id = text(&row["id"]);
            if id.is_empty() {
                continue;
            }
            snapshot.live.push(id.to_owned());
            let mut title = text(&row["annotations"]["title"]);
            if title.is_empty() {
                title = text(&row["state"]["summary"]);
            }
            if !title.trim().is_empty() {
                snapshot.titles.insert(id.to_owned(), title.trim().into());
            }
        }
        Some(snapshot)
    }
}

#[derive(Default, Clone)]
struct Snapshot {
    titles: Map<String, Value>,
    live: Vec<String>,
}

#[derive(Default)]
struct Cache {
    snapshot: Snapshot,
    refresh_after: Option<Instant>,
    refreshing: bool,
}

#[derive(Default, Clone)]
pub(super) struct Sessions {
    cache: Arc<Mutex<Cache>>,
    ready: Arc<Notify>,
}

impl Sessions {
    fn refresh(&self, server: LanguageServer, hub: Hub) {
        let started = Instant::now();
        let result = server.list();
        let mut cache = self.cache.lock().unwrap();
        cache.refreshing = false;
        let mut changed = false;
        if let Some(snapshot) = result {
            changed = snapshot.titles != cache.snapshot.titles;
            cache.snapshot = snapshot;
            cache.refresh_after = Some(Instant::now() + Duration::from_secs(30));
        } else {
            cache.refresh_after = Some(started + Duration::from_secs(20));
        }
        drop(cache);
        self.ready.notify_waiters();
        if changed {
            hub.changed("session_titles", None);
        }
    }

    pub(super) async fn load(&self, ctx: &Control, hub: &Hub) -> Value {
        if ctx.host == "dsh" {
            let mut titles = ctx.payload["liveTitles"]
                .as_object()
                .cloned()
                .unwrap_or_default();
            titles.retain(|key, value| key.starts_with("dsh:") && value.is_string());
            return Value::Object(titles);
        }
        let Some(server) = LanguageServer::from_env() else {
            return json!({});
        };
        // Register before checking the cache so even an immediate response wakes cold readers.
        let ready = self.ready.notified();
        let cold = {
            let mut cache = self.cache.lock().unwrap();
            if !cache.refreshing && cache.refresh_after.is_none_or(|at| Instant::now() >= at) {
                cache.refreshing = true;
                let (sessions, server, hub) = (self.clone(), server.clone(), hub.clone());
                spawn_blocking(move || sessions.refresh(server, hub));
            }
            cache.refresh_after.is_none()
        };
        if cold {
            let _ = timeout(Duration::from_millis(150), ready).await;
        }
        let Snapshot { titles, live } = self.cache.lock().unwrap().snapshot.clone();
        let workspace = ctx.workspace.clone();
        let pinned = ctx.pinned.clone();
        let all = ctx.action == "trajectories:list";
        let hub = hub.clone();
        spawn_blocking(move || {
            let scope = if all {
                SyncScope::All
            } else if let Some(dir) = pinned.as_deref() {
                SyncScope::Trajectory(dir)
            } else {
                SyncScope::Workspace(&workspace)
            };
            let report = sync_deleted_host_sessions(
                &home(),
                identities,
                scope,
                HostProbe::Agy {
                    ls_addr: Some(&server.address),
                    csrf: Some(&server.csrf),
                    timeout: Duration::from_millis(600),
                },
                &SyncOptions {
                    live_session_ids: &live.iter().map(String::as_str).collect::<Vec<_>>(),
                    ..Default::default()
                },
            );
            if !report.deleted.is_empty() {
                hub.changed("host_session_pruned", None);
            }
        });
        Value::Object(titles)
    }
}

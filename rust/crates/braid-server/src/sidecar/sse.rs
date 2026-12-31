//! One file watcher shared by the two long-lived UI connections.

mod body;
mod watch;

use super::{family, home};
use axum::{
    Json,
    body::Bytes,
    http::StatusCode,
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};
use std::{
    collections::VecDeque,
    path::{Path, PathBuf},
    sync::{Arc, Weak, mpsc},
    time::{Instant, SystemTime, UNIX_EPOCH},
};
use tokio::sync::{broadcast, oneshot};
use watch::Registry;

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn frame(event: &str, data: Value) -> Bytes {
    format!("event: {event}\ndata: {data}\n\n").into()
}

fn board_changed(reason: &str) -> Bytes {
    frame(
        "board_changed",
        json!({"type":"board_changed", "reason":reason, "ts":now()}),
    )
}

// Keep the same key across symlinked BRAID_HOME paths, even before the first mkdir.
fn dir_key(path: &Path) -> PathBuf {
    let key = path
        .ancestors()
        .find_map(|base| {
            let mut real = base.canonicalize().ok()?;
            if base != path {
                real.push(path.strip_prefix(base).ok()?);
            }
            Some(real)
        })
        .unwrap_or_else(|| path.into());
    if cfg!(windows) {
        PathBuf::from(key.to_string_lossy().to_lowercase())
    } else {
        key
    }
}

#[derive(Clone)]
struct Notice {
    slots: Vec<u64>,
    frame: Bytes,
}

struct Client {
    slot: u64,
    id: String,
    workspace: Option<PathBuf>,
    dirs: Vec<PathBuf>,
    evict: oneshot::Sender<()>,
}

impl Client {
    fn refresh(&mut self) {
        if let Some(ws) = &self.workspace {
            self.dirs = family(ws).iter().map(|dir| dir_key(dir)).collect();
        }
    }
}

enum Command {
    Connect(Client, oneshot::Sender<(u64, broadcast::Receiver<Notice>)>),
    Disconnect(u64),
    Notify(Bytes, Vec<PathBuf>),
    Release(PathBuf, mpsc::Sender<()>),
    Restore(PathBuf),
    File(notify::Result<notify::Event>),
    Close(mpsc::Sender<()>),
}

type Sender = mpsc::SyncSender<Command>;

#[derive(Clone)]
pub(super) struct Hub(Arc<Sender>);

impl Default for Hub {
    fn default() -> Self {
        // Serialize watch/unwatch on a dedicated thread: notify can synchronously wait for
        // OS callbacks, and trajectory deletion must wait until Windows handles are gone.
        let (tx, rx) = mpsc::sync_channel(512);
        let hub = Self(Arc::new(tx));
        let weak = Arc::downgrade(&hub.0);
        std::thread::spawn(move || serve(weak, rx));
        hub
    }
}

impl Hub {
    pub(super) async fn connect(
        &self,
        workspace: &Path,
        pinned: Option<&Path>,
        client_id: &str,
    ) -> Response {
        let (evict, stop) = oneshot::channel();
        let client = Client {
            slot: 0,
            id: client_id.trim().into(),
            workspace: pinned.is_none().then(|| workspace.to_owned()),
            dirs: pinned.into_iter().map(dir_key).collect(),
            evict,
        };
        let (tx, rx) = oneshot::channel();
        let _ = self.0.try_send(Command::Connect(client, tx));
        if let Ok((slot, events)) = rx.await
            && let Some(body) = body::stream(self.clone(), slot, events, stop).await
        {
            return (
                [
                    ("Content-Type", "text/event-stream; charset=utf-8"),
                    ("Cache-Control", "no-cache, no-store, no-transform"),
                    ("X-Accel-Buffering", "no"),
                    ("Connection", "keep-alive"),
                ],
                body,
            )
                .into_response();
        }
        (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({"ok":false,"error":"Sidecar SSE hub is closed."})),
        )
            .into_response()
    }

    pub(super) fn workspace(&self, workspace: &Path, reason: &str) {
        self.changed(reason, Some(&family(workspace)));
    }

    pub(super) fn changed(&self, reason: &str, dirs: Option<&[PathBuf]>) {
        let _ = self.0.send(Command::Notify(
            board_changed(reason),
            dirs.unwrap_or_default()
                .iter()
                .map(|p| dir_key(p))
                .collect(),
        ));
    }

    pub(super) fn release(&self, dir: &Path) {
        let (tx, rx) = mpsc::channel();
        if self.0.send(Command::Release(dir_key(dir), tx)).is_ok() {
            let _ = rx.recv();
        }
    }

    pub(super) fn restore(&self, dir: &Path) {
        let _ = self.0.send(Command::Restore(dir_key(dir)));
    }

    pub(super) fn close(&self) {
        let (tx, rx) = mpsc::channel();
        if self.0.send(Command::Close(tx)).is_ok() {
            let _ = rx.recv();
        }
    }
}

struct Pool {
    clients: VecDeque<Client>,
    events: broadcast::Sender<Notice>,
    registry: Registry,
}

impl Pool {
    fn notify(&self, frame: Bytes, dirs: &[PathBuf]) {
        let slots: Vec<_> = self
            .clients
            .iter()
            .filter(|c| dirs.is_empty() || dirs.iter().any(|d| c.dirs.contains(d)))
            .map(|c| c.slot)
            .collect();
        if !slots.is_empty() {
            let _ = self.events.send(Notice { slots, frame });
        }
    }

    fn sync(&mut self, initial: bool) {
        let added = self
            .registry
            .sync(self.clients.iter().flat_map(|c| &c.dirs));
        if !initial && !added.is_empty() {
            self.notify(board_changed("watch"), &added);
        }
    }

    fn tick(&mut self) {
        let now = Instant::now();
        let refresh = self.registry.refresh_due(now);
        if refresh {
            for client in &mut self.clients {
                client.refresh();
            }
        }
        if refresh || self.registry.retry_due(now) {
            self.sync(false);
        }
        for (dir, frame) in self.registry.flush(now) {
            self.notify(frame, &[dir]);
        }
    }
}

fn serve(tx: Weak<Sender>, rx: mpsc::Receiver<Command>) {
    let mut pool = Pool {
        clients: VecDeque::new(),
        events: broadcast::channel(64).0,
        registry: Registry::new(tx),
    };
    let mut slot = 0;
    loop {
        pool.tick();
        let command = match pool.registry.deadline() {
            Some(deadline) => {
                match rx.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
                    Ok(cmd) => cmd,
                    Err(mpsc::RecvTimeoutError::Disconnected) => break,
                    Err(mpsc::RecvTimeoutError::Timeout) => continue,
                }
            }
            None => match rx.recv() {
                Ok(cmd) => cmd,
                Err(_) => break,
            },
        };
        match command {
            Command::Close(ack) => {
                drop(pool);
                let _ = ack.send(());
                break;
            }
            Command::Connect(mut client, ready) => {
                client.refresh();
                pool.clients.retain(|c| {
                    !c.evict.is_closed() && (client.id.is_empty() || client.id != c.id)
                });
                if pool.clients.len() >= 2
                    && let Some(oldest) = pool.clients.pop_front()
                {
                    let _ = oldest.evict.send(());
                }
                slot += 1;
                client.slot = slot;
                pool.clients.push_back(client);
                pool.sync(true);
                if ready.send((slot, pool.events.subscribe())).is_err() {
                    pool.clients.pop_back();
                    pool.sync(true);
                }
            }
            Command::Disconnect(slot) => {
                pool.clients.retain(|c| c.slot != slot);
                pool.sync(true);
            }
            Command::Notify(frame, dirs) => pool.notify(frame, &dirs),
            Command::Release(dir, ack) => {
                pool.registry.release(dir);
                let _ = ack.send(());
            }
            Command::Restore(dir) => {
                pool.registry.restore(&dir);
                pool.sync(true);
            }
            Command::File(event) => {
                if pool.registry.handle(event) {
                    pool.notify(board_changed("watch"), &[]);
                }
            }
        }
    }
}

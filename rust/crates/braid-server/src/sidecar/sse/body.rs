use super::{Command, Hub, Notice, board_changed, frame, now};
use axum::{Router, body::Body, serve::Listener};
use serde_json::json;
use std::{future::pending, io, time::Duration};
use tokio::{
    io::{AsyncWrite, AsyncWriteExt, DuplexStream},
    sync::{broadcast, mpsc, oneshot},
    time::{Instant, interval_at, timeout},
};

const HEARTBEAT: Duration = Duration::from_secs(15);

// Axum exposes neither Stream nor http_body::Frame. Its request extractor can supply
// a streaming Body from a bounded in-memory pipe, with no extra listening socket.
struct Pipe(Option<DuplexStream>);

impl Listener for Pipe {
    type Io = DuplexStream;
    type Addr = ();

    async fn accept(&mut self) -> (Self::Io, ()) {
        match self.0.take() {
            Some(io) => (io, ()),
            None => pending().await,
        }
    }

    fn local_addr(&self) -> io::Result<()> {
        Ok(())
    }
}

pub(super) async fn stream(
    hub: Hub,
    slot: u64,
    events: broadcast::Receiver<Notice>,
    stop: oneshot::Receiver<()>,
) -> Option<Body> {
    let (tx, mut rx) = mpsc::channel(1);
    let app = Router::new().fallback(move |body: Body| async move {
        let _ = tx.send(body).await;
    });
    let (client, server) = tokio::io::duplex(16 * 1024);
    tokio::spawn(async move {
        let _ = axum::serve(Pipe(Some(server)), app)
            .with_graceful_shutdown(async move {
                let (mut reader, mut writer) = tokio::io::split(client);
                let mut sink = tokio::io::sink();
                tokio::select! {
                    _ = tokio::io::copy(&mut reader, &mut sink) => {},
                    _ = pump(&mut writer, slot, events, stop) => {},
                }
                let _ = hub.0.send(Command::Disconnect(slot));
            })
            .await;
    });
    timeout(Duration::from_secs(5), rx.recv())
        .await
        .ok()
        .flatten()
}

async fn chunk(writer: &mut (impl AsyncWrite + Unpin), bytes: &[u8]) -> io::Result<()> {
    let mut buf = format!("{:x}\r\n", bytes.len()).into_bytes();
    buf.extend_from_slice(bytes);
    buf.extend_from_slice(b"\r\n");
    timeout(HEARTBEAT, writer.write_all(&buf)).await?
}

async fn pump(
    writer: &mut (impl AsyncWrite + Unpin),
    slot: u64,
    mut events: broadcast::Receiver<Notice>,
    mut stop: oneshot::Receiver<()>,
) -> io::Result<()> {
    writer
        .write_all(b"POST / HTTP/1.1\r\nHost: localhost\r\nTransfer-Encoding: chunked\r\n\r\n")
        .await?;
    chunk(writer, &frame("ready", json!({"ok": true, "ts": now()}))).await?;
    let mut beat = interval_at(Instant::now() + HEARTBEAT, HEARTBEAT);
    loop {
        let bytes = tokio::select! {
            biased;
            evicted = &mut stop => {
                if evicted.is_ok() {
                    chunk(writer, &frame("evicted", json!({"reason":"max_clients", "ts":now()}))).await?;
                }
                break;
            }
            _ = beat.tick() => ": heartbeat\n\n".into(),
            event = events.recv() => match event {
                Ok(e) if e.slots.contains(&slot) => e.frame,
                Ok(_) => continue,
                Err(broadcast::error::RecvError::Lagged(_)) => board_changed("watch"),
                Err(broadcast::error::RecvError::Closed) => break,
            },
        };
        chunk(writer, &bytes).await?;
    }
    chunk(writer, &[]).await
}

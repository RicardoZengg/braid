//! Native loopback HTTP/SSE sidecar. Only the launcher selects the host.

mod admin;
mod assets;
mod board;
mod context;
mod dispatch;
mod dsh;
mod inspect;
mod manage;
mod order;
mod recovery;
mod routes;
mod security;
mod sessions;
mod sse;
mod workflow;

use crate::{digest, redaction, time};

use context::*;
use routes::{Control, Reply};

use std::env;
use std::io::{self, Write};
use std::net::Ipv4Addr;
use std::sync::Arc;

use axum::Router;
use axum::extract::{Query, Request, State};
use axum::http::{Method, StatusCode, header};
use axum::response::{IntoResponse, Response};
use serde_json::{Value, json};
use tokio::net::TcpListener;

fn option(args: &[String], name: &str) -> Option<String> {
    args.windows(2)
        .find(|p| p[0] == name)
        .map(|p| p[1].clone())
        .or_else(|| {
            args.iter()
                .find_map(|s| s.strip_prefix(&format!("{name}=")).map(String::from))
        })
}

fn requested_port(args: &[String]) -> u16 {
    option(args, "--port")
        .or_else(|| {
            env::var("ANTIGRAVITY_SIDECAR_WEB_PORT")
                .ok()
                .filter(|s| !s.is_empty())
        })
        .or_else(|| env::var("BRAID_UI_PORT").ok())
        .and_then(|s| s.trim().parse().ok())
        .unwrap_or(0)
}

fn allowed_port(port: u16) -> bool {
    !matches!(port, 0..=1023 | 1719 | 1720 | 1723 | 2049 | 3659 | 4045 | 4190 | 5060 | 5061 | 6000 | 6566 | 6665..=6669 | 6679 | 6697 | 10080)
}

async fn bind(port: u16) -> io::Result<TcpListener> {
    if allowed_port(port) {
        match TcpListener::bind((Ipv4Addr::LOCALHOST, port)).await {
            Ok(listener) => return Ok(listener),
            Err(e)
                if matches!(
                    e.kind(),
                    io::ErrorKind::AddrInUse | io::ErrorKind::PermissionDenied
                ) => {}
            Err(e) => return Err(e),
        }
    }
    // Keep rejected sockets bound while retrying; never close/rebind a good ephemeral port.
    let mut held = Vec::new();
    for _ in 0..24 {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await?;
        if allowed_port(listener.local_addr()?.port()) {
            return Ok(listener);
        }
        held.push(listener);
    }
    Err(io::Error::new(
        io::ErrorKind::AddrNotAvailable,
        "No browser-safe loopback port available",
    ))
}

fn json_response(status: u16, body: Value) -> Response {
    (
        StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
        [
            (header::CONTENT_TYPE, "application/json; charset=utf-8"),
            (header::CACHE_CONTROL, "no-store"),
        ],
        body.to_string(),
    )
        .into_response()
}

fn error_response(status: u16, message: &str) -> Response {
    json_response(status, json!({"ok":false,"error":message}))
}

fn fail(code: u16, msg: impl Into<String>) -> (u16, Value) {
    (code, json!({"ok":false,"error":msg.into()}))
}

struct App {
    host: &'static str,
    security: security::Guard,
    assets: assets::Cache,
    hub: sse::Hub,
    sessions: sessions::Sessions,
    callbacks: dsh::Callbacks,
    fallback: String,
}

async fn handle(State(app): State<Arc<App>>, req: Request) -> Response {
    let Ok(Query(query)) = Query::<Vec<(String, String)>>::try_from_uri(req.uri()) else {
        return error_response(400, "Invalid query string");
    };
    let param = |key: &str| {
        query
            .iter()
            .find(|(k, _)| k == key)
            .map_or("", |(_, v)| v.as_str())
    };
    if let Err((code, reason)) = app.security.check(&req, param("token")) {
        return error_response(code, reason);
    }
    if matches!(*req.method(), Method::GET | Method::HEAD)
        && let Some(name) = assets::asset_name(req.uri().path())
    {
        return tokio::task::spawn_blocking(move || app.assets.serve(name, req))
            .await
            .unwrap_or_else(|_| error_response(500, "Internal server error"));
    }
    if req.method() == Method::GET && req.uri().path() == "/api/health" {
        return json_response(200, json!({"ok":true}));
    }
    if req.method() == Method::GET && req.uri().path() == "/api/events" {
        let mut ws = param("workspace").to_owned();
        if ws.is_empty() {
            ws.clone_from(&app.fallback);
        }
        let id = param("trajectoryId").trim().to_owned();
        return match tokio::task::spawn_blocking(move || resolve(&ws, &id, "events")).await {
            Ok(Ok((ws, pinned))) => {
                app.hub
                    .connect(&ws, pinned.as_deref(), param("clientId"))
                    .await
            }
            Ok(Err(msg)) => error_response(404, msg),
            Err(_) => error_response(500, "Internal server error"),
        };
    }
    routes::route(app, req, query).await
}

async fn shutdown() {
    #[cfg(unix)]
    if let Ok(mut term) = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
    {
        tokio::select! {
            _ = term.recv() => (),
            _ = tokio::signal::ctrl_c() => (),
        }
        return;
    }
    let _ = tokio::signal::ctrl_c().await;
}

async fn serve(args: &[String]) -> io::Result<()> {
    let host = match option(args, "--host")
        .or_else(|| env::var("BRAID_SIDECAR_HOST").ok())
        .as_deref()
    {
        None if !args.iter().any(|arg| arg == "--host") => "agy",
        Some("agy") => "agy",
        Some("dsh") => "dsh",
        _ => {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "Expected --host agy|dsh",
            ));
        }
    };
    let listener = bind(requested_port(args)).await?;
    let port = listener.local_addr()?.port();
    let hub = sse::Hub::default();
    let app = Arc::new(App {
        host,
        security: security::Guard::new(port, host)?,
        assets: assets::Cache::default(),
        hub: hub.clone(),
        sessions: sessions::Sessions::default(),
        callbacks: dsh::Callbacks::default(),
        fallback: option(args, "--workspace").unwrap_or_default(),
    });
    let router = Router::new().fallback(handle).with_state(app);
    {
        let mut out = io::stdout().lock();
        writeln!(out, "[sidecar] listening on 127.0.0.1:{port}")?;
        out.flush()?;
    }
    axum::serve(listener, router)
        .with_graceful_shutdown(async move {
            shutdown().await;
            hub.close();
        })
        .await
}

/// Run the local loopback HTTP/SSE sidecar server.
pub fn run_sidecar(args: &[String]) -> Result<i32, String> {
    tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .and_then(|rt| rt.block_on(serve(args)))
        .map(|()| 0)
        .map_err(|e| e.to_string())
}

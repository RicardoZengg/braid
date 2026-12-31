//! DNS rebinding, cross-origin and credential checks run before even reading POST bodies.
use std::env;
use std::hint::black_box;

use axum::extract::Request;
use axum::http::{HeaderMap, Method, Uri, uri::Authority};

use super::digest::hash;

pub(super) struct Guard {
    port: u16,
    extra: Vec<String>,
    expected: Option<String>,
    strict: bool,
}

fn loopback(name: &str) -> bool {
    matches!(name, "localhost" | "127.0.0.1" | "[::1]")
}

fn authority(raw: &str) -> Option<Authority> {
    let a = raw.parse::<Authority>().ok()?;
    if raw.contains('@') || (raw != a.host() && a.port_u16().is_none()) {
        return None;
    }
    Some(a)
}

fn single<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    let mut values = headers.get_all(name).iter();
    let first = values.next()?.to_str().ok()?.trim();
    values.next().is_none().then_some(first)
}

fn token<'a>(headers: &'a HeaderMap, query: &'a str) -> &'a str {
    for name in ["x-sidecar-token", "x-braid-token"] {
        if headers.contains_key(name) {
            return single(headers, name).unwrap_or_default();
        }
    }
    if let Some((scheme, value)) = single(headers, "authorization").and_then(|s| s.split_once(' '))
        && scheme.eq_ignore_ascii_case("bearer")
    {
        return value.trim();
    }
    if !query.is_empty() {
        return query;
    }
    single(headers, "cookie")
        .unwrap_or_default()
        .split(';')
        .find_map(|pair| {
            let (k, v) = pair.trim().split_once('=')?;
            matches!(k, "braid_token" | "sidecar_token").then_some(v)
        })
        .unwrap_or_default()
}

fn matches_digest(provided: &str, expected: &str) -> bool {
    // Both operands have the same fixed SHA-256 hex length. Do not short circuit on a mismatch.
    let mut diff = 0u8;
    for (a, b) in hash(provided.as_bytes()).bytes().zip(expected.bytes()) {
        diff |= black_box(a ^ b);
    }
    black_box(diff) == 0
}

impl Guard {
    pub(super) fn new(port: u16, host: &str) -> std::io::Result<Self> {
        let extra = env::var("BRAID_UI_ALLOWED_HOSTS")
            .unwrap_or_default()
            .split(',')
            .map(|name| name.trim().trim_matches(['[', ']']).to_ascii_lowercase())
            .filter(|s| !s.is_empty())
            .collect();
        let expected = env::var("ANTIGRAVITY_SIDECAR_UI_TOKEN")
            .ok()
            .filter(|s| !s.is_empty())
            .map(|s| hash(s.as_bytes()));
        if host == "dsh" && expected.is_none() {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "DSH requires a sidecar token",
            ));
        }
        Ok(Self {
            port,
            extra,
            expected,
            strict: host == "dsh" || env::var("BRAID_UI_STRICT_READ_AUTH").as_deref() == Ok("1"),
        })
    }

    fn extra(&self, name: &str) -> bool {
        self.extra
            .iter()
            .any(|s| s == name.trim_matches(['[', ']']))
    }

    fn allowed_origin(&self, headers: &HeaderMap, host: &Authority) -> bool {
        if headers.contains_key("sec-fetch-site")
            && !single(headers, "sec-fetch-site").is_some_and(|s| {
                s.eq_ignore_ascii_case("same-origin") || s.eq_ignore_ascii_case("none")
            })
        {
            return false;
        }
        if !headers.contains_key("origin") {
            return true;
        }
        let Some(origin) =
            single(headers, "origin").and_then(|s| s.to_ascii_lowercase().parse::<Uri>().ok())
        else {
            return false;
        };
        let default_port = match origin.scheme_str() {
            Some("http") => 80,
            Some("https") => 443,
            _ => return false,
        };
        let Some(a) = origin.authority().and_then(|a| authority(a.as_str())) else {
            return false;
        };
        if origin.path() != "/" || origin.query().is_some() {
            return false;
        }
        a == *host
            || self.extra(a.host())
            || (loopback(a.host())
                && loopback(host.host())
                && a.port_u16().unwrap_or(default_port) == self.port)
    }

    pub(super) fn check(&self, req: &Request, query: &str) -> Result<(), (u16, &'static str)> {
        let h = req.headers();
        let host = single(h,"host").and_then(|s| authority(&s.to_ascii_lowercase())).filter(|a| {
            self.extra(a.host()) || ((loopback(a.host()) || a.host().ends_with(".localhost")) && a.port_u16() == Some(self.port))
        }).ok_or((403, "Forbidden Host header (DNS rebinding guard). Set BRAID_UI_ALLOWED_HOSTS if needed."))?;
        let read = matches!(*req.method(), Method::GET | Method::HEAD);
        let api = req.uri().path().starts_with("/api/");
        if (api || !read) && req.method() != Method::OPTIONS && !self.allowed_origin(h, &host) {
            return Err((403, "Forbidden cross-origin request."));
        }
        if (!read || (api && self.strict))
            && let Some(expected) = &self.expected
            && !matches_digest(token(h, query), expected)
        {
            return Err((401, "unauthorized"));
        }
        Ok(())
    }
}

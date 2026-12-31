use serde_json::{Value, json};
use std::io::{self, BufRead, Read, Write};

pub(super) type Reply = Result<Value, (i32, String)>;

pub(super) enum Frame {
    Jsonl,
    ContentLength,
}

pub(super) fn receive(input: &mut impl BufRead) -> io::Result<Option<(Frame, Value)>> {
    let mut buf = Vec::new();
    loop {
        buf.clear();
        input.read_until(b'\n', &mut buf)?;
        if !buf.ends_with(b"\n") {
            return Ok(None);
        }
        let frame = if buf
            .get(..15)
            .is_some_and(|key| key.eq_ignore_ascii_case(b"Content-Length:"))
        {
            let len = std::str::from_utf8(&buf[15..])
                .ok()
                .and_then(|s| s.trim().parse::<u64>().ok());
            loop {
                buf.clear();
                if input.read_until(b'\n', &mut buf)? == 0 {
                    return Ok(None);
                }
                if buf == b"\r\n" || buf == b"\n" {
                    break;
                }
            }
            let Some(len) = len else { continue };
            buf.clear();
            // Do not reserve memory based on an untrusted Content-Length.
            if input.take(len).read_to_end(&mut buf)? as u64 != len {
                return Ok(None);
            }
            Frame::ContentLength
        } else {
            Frame::Jsonl
        };
        if let Ok(request) = serde_json::from_slice::<Value>(&buf)
            && request.get("id").is_some()
        {
            return Ok(Some((frame, request)));
        }
    }
}

impl Frame {
    pub(super) fn respond(&self, id: &Value, reply: Reply) -> io::Result<()> {
        let mut response = json!({"jsonrpc":"2.0","id":id});
        match reply {
            Ok(result) => response["result"] = result,
            Err((code, message)) => response["error"] = json!({"code":code,"message":message}),
        }
        let body = serde_json::to_vec(&response)?;
        // One lock covers the entire reply, even if a wait and a ping finish together.
        let mut out = io::stdout().lock();
        match self {
            Self::ContentLength => {
                write!(out, "Content-Length: {}\r\n\r\n", body.len())?;
                out.write_all(&body)?;
            }
            Self::Jsonl => {
                out.write_all(&body)?;
                out.write_all(b"\n")?;
            }
        }
        out.flush()
    }
}

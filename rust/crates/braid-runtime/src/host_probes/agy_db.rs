use super::{Cache, STEP_LIMIT, Stamp, default_dir, number, speed, sqlite, step_metrics};
use braid_core::observation::context_window;
use serde_json::{Value, json};
use std::path::{Path, PathBuf};

type Key = (PathBuf, (Stamp, Option<Stamp>));
static CACHE: Cache<Key, Option<Value>> = Cache::new();

fn varint(bytes: &mut &[u8]) -> Option<u64> {
    let mut value = 0;
    for shift in (0..70).step_by(7) {
        let (&b, rest) = bytes.split_first()?;
        *bytes = rest;
        if shift == 63 && b > 1 {
            return None;
        }
        value |= ((b & 127) as u64) << shift;
        if b < 128 {
            return Some(value);
        }
    }
    None
}

#[derive(Clone, Copy)]
enum Wire<'a> {
    Int(i64),
    Bytes(&'a [u8]),
}

struct Fields<'a>(Vec<(u32, Wire<'a>)>);

impl<'a> Fields<'a> {
    fn parse(mut bytes: &'a [u8]) -> Option<Self> {
        let mut result = Vec::new();
        while !bytes.is_empty() {
            let key = u32::try_from(varint(&mut bytes)?).ok()?;
            let id = key >> 3;
            if id == 0 {
                return None;
            }
            let value = match key & 7 {
                0 => Wire::Int(varint(&mut bytes)? as i64),
                wire @ (1 | 2 | 5) => {
                    let len = match wire {
                        1 => 8,
                        2 => varint(&mut bytes)?.try_into().ok()?,
                        _ => 4,
                    };
                    let (data, rest) = bytes.split_at_checked(len)?;
                    bytes = rest;
                    Wire::Bytes(data)
                }
                _ => return None,
            };
            result.push((id, value));
        }
        Some(Self(result))
    }

    fn first(&self, id: u32) -> Option<Wire<'a>> {
        self.0.iter().find(|(n, _)| *n == id).map(|&(_, v)| v)
    }

    fn int(&self, id: u32) -> i64 {
        match self.first(id) {
            Some(Wire::Int(n)) => n,
            _ => 0,
        }
    }

    fn bytes(&self, id: u32) -> &'a [u8] {
        match self.first(id) {
            Some(Wire::Bytes(b)) => b,
            _ => &[],
        }
    }

    fn nested(&self, id: u32) -> Option<Self> {
        Self::parse(self.bytes(id))
    }

    fn millis(&self, id: u32) -> Option<Option<f64>> {
        let raw = self.bytes(id);
        if raw.is_empty() {
            return Some(None);
        }
        let time = Self::parse(raw)?;
        Some(Some(time.int(1) as f64 * 1000. + time.int(2) as f64 / 1e6))
    }
}

struct Generation {
    input: i64,
    cached: i64,
    output: i64,
    thinking: i64,
    ttft: Option<f64>,
    streaming: Option<f64>,
    context: Value,
}

fn decode(raw: &[u8]) -> Option<Generation> {
    let chat = Fields::parse(raw)?.nested(1)?;
    let usage = chat.nested(4)?;
    let context = chat.nested(9)?.nested(10)?;
    let breakdown = context.nested(3)?;
    let used = context.int(1);
    let limit = context.int(4);
    let cached = usage.int(5);
    let mut categories = Vec::new();
    if used > 0 {
        for field in breakdown.0 {
            if let (1, Wire::Bytes(bytes)) = field {
                let group = Fields::parse(bytes)?;
                if group.int(4) > 0 {
                    categories.push(json!({"label":String::from_utf8_lossy(group.bytes(1)),"tokens":group.int(4)}));
                }
            }
        }
    }
    let official = json!({"used_tokens":used,"limit_tokens":limit,"cached_tokens":cached,
        "source":"agy_db","categories":categories});
    Some(Generation {
        input: usage.int(2),
        cached,
        output: usage.int(3),
        thinking: usage.int(9),
        ttft: chat.millis(11)?,
        streaming: chat.millis(12)?,
        context: context_window("agy", "", &Value::Null, &official),
    })
}

fn summarize(path: &Path) -> Option<Value> {
    let table = sqlite::read_table(path, "gen_metadata")?;
    let idx = table
        .columns
        .iter()
        .position(|s| s.eq_ignore_ascii_case("idx"))?;
    let blob = table
        .columns
        .iter()
        .position(|s| matches!(s.as_str(), "data" | "metadata"))?;
    let mut rows: Vec<_> = table
        .rows
        .iter()
        .filter_map(|row| {
            let index = match row.get(idx)? {
                sqlite::Value::Int(n) => *n,
                sqlite::Value::Real(n) => *n as i64,
                sqlite::Value::Text(s) => s.parse().unwrap_or(0),
                _ => 0,
            };
            let bytes = match row.get(blob)? {
                sqlite::Value::Blob(bytes) => bytes.as_slice(),
                sqlite::Value::Text(s) => s.as_bytes(),
                sqlite::Value::Null => &[],
                _ => return None,
            };
            Some((index, decode(bytes)?))
        })
        .collect();
    if rows.is_empty() {
        return None;
    }
    rows.sort_by_key(|(idx, _)| *idx);
    let (mut input, mut cached, mut output, mut thinking) = (0i64, 0i64, 0i64, 0i64);
    let (mut model, mut ttft_sum, mut samples) = (0., 0., 0usize);
    let mut context = &Value::Null;
    for (_, g) in &rows {
        input = input.saturating_add(g.input);
        cached = cached.saturating_add(g.cached);
        output = output.saturating_add(g.output);
        thinking = thinking.saturating_add(g.thinking);
        if !g.context.is_null() {
            context = &g.context;
        }
        if let Some(ms) = g.ttft {
            model += ms;
            ttft_sum += ms;
            samples += 1;
        }
        model += g.streaming.unwrap_or(0.);
    }
    let steps: Vec<_> = rows[rows.len().saturating_sub(STEP_LIMIT)..]
        .iter()
        .enumerate()
        .map(|(i, (_, g))| {
            let mut step = step_metrics(g.input, g.cached, g.output, g.streaming);
            step["step"] = json!(i + 1);
            step["ttft_ms"] = json!(g.ttft.map(number));
            step
        })
        .collect();
    let total = input.saturating_add(cached).saturating_add(output);
    let ttft = (samples > 0).then(|| number((ttft_sum / samples as f64).round()));
    Some(
        json!({"context_window":context,"usage":{"input_tokens":input,"cached_tokens":cached,
        "output_tokens":output,"thinking_tokens":thinking,"total_tokens":total,"input_includes_cache":false},
        "step_metrics":steps,"speed":speed(&steps),"timing_ms":{"model_ms":number(model.round()),
        "ttft_ms":ttft,"has_timing":samples > 0 || model > 0.}}),
    )
}

/// Read AGY's official session telemetry from its local SQLite conversation DB.
#[must_use]
pub fn read_agy_session_telemetry(
    conversation_id: &str,
    app_data_dir: Option<&Path>,
) -> Option<Value> {
    let id = conversation_id.as_bytes();
    if id.len() > 128
        || !id.first()?.is_ascii_alphanumeric()
        || !id
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(b))
    {
        return None;
    }
    let explicit = app_data_dir.map(|p| match p.to_str() {
        Some(s) => PathBuf::from(s.trim()),
        None => p.to_owned(),
    });
    let path = [
        explicit,
        std::env::home_dir().map(|p| p.join(".gemini/antigravity-cli")),
        default_dir("ANTIGRAVITY_APP_DATA_DIR", ".gemini/antigravity"),
    ]
    .into_iter()
    .flatten()
    .filter(|p| !p.as_os_str().is_empty())
    .map(|dir| {
        dir.join("conversations")
            .join(format!("{conversation_id}.db"))
    })
    .find(|p| p.is_file())?;
    let key = (path.clone(), sqlite::db_stamp(&path)?);
    if let Some(hit) = CACHE.get(&key) {
        return hit;
    }
    let value = summarize(&path);
    CACHE.put(key, value.clone());
    value
}

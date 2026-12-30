//! JS routing revisions include object key order even inside opaque arrays. serde_json's
//! default Value sorts keys; the reader's provenance-only Order skips arrays entirely.
use serde::{
    Serialize, Serializer,
    de::{DeserializeSeed, Deserializer, IgnoredAny, MapAccess, SeqAccess, Visitor},
    ser::{SerializeMap, SerializeSeq},
};
use serde_json::Value;
use std::{collections::HashMap, fmt};

#[derive(Default)]
pub(super) struct Order(HashMap<String, Vec<String>>);

fn path(parent: &str, key: &str) -> String {
    let segment = key.replace('%', "%25").replace('.', "%2E");
    if parent.is_empty() {
        segment
    } else {
        format!("{parent}.{segment}")
    }
}
fn js_index(key: &str) -> u32 {
    key.parse::<u32>()
        .ok()
        .filter(|n| n.to_string() == key)
        .unwrap_or(u32::MAX)
}

impl Order {
    pub fn parse(bytes: &[u8]) -> serde_json::Result<(Value, Self)> {
        let value = serde_json::from_slice(bytes)?;
        let mut order = Self::default();
        Scan(&value, &mut order, String::new())
            .deserialize(&mut serde_json::Deserializer::from_slice(bytes))?;
        Ok((value, order))
    }
    pub fn keys(&self, path: &str) -> &[String] {
        self.0.get(path).map(Vec::as_slice).unwrap_or_default()
    }
    pub fn push(&mut self, path: &str, key: &str) {
        let keys = self.0.entry(path.into()).or_default();
        if !keys.iter().any(|k| k == key) {
            keys.push(key.into());
        }
    }
}

struct Scan<'a>(&'a Value, &'a mut Order, String);
impl<'de> DeserializeSeed<'de> for Scan<'_> {
    type Value = ();
    fn deserialize<D: Deserializer<'de>>(self, d: D) -> Result<(), D::Error> {
        match self.0 {
            Value::Object(_) => d.deserialize_map(self),
            Value::Array(_) => d.deserialize_seq(self),
            _ => d.deserialize_ignored_any(IgnoredAny).map(|_| ()),
        }
    }
}
impl<'de> Visitor<'de> for Scan<'_> {
    type Value = ();
    fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
        f.write_str("JSON object or array")
    }
    fn visit_map<M: MapAccess<'de>>(self, mut map: M) -> Result<(), M::Error> {
        let mut keys = vec![];
        while let Some(k) = map.next_key::<String>()? {
            map.next_value_seed(Scan(&self.0[&k], self.1, path(&self.2, &k)))?;
            if !keys.contains(&k) {
                keys.push(k);
            }
        }
        keys.sort_by_key(|k| js_index(k));
        self.1.0.insert(self.2, keys);
        Ok(())
    }
    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<(), A::Error> {
        let mut i = 0usize;
        while seq
            .next_element_seed(Scan(&self.0[i], self.1, path(&self.2, &i.to_string())))?
            .is_some()
        {
            i += 1;
        }
        Ok(())
    }
}

pub(super) struct Wire<'a>(pub &'a Value, pub &'a Order, pub &'a str);
impl Serialize for Wire<'_> {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        match self.0 {
            Value::Object(map) => {
                let mut out = s.serialize_map(Some(map.len()))?;
                let keys = self.1.keys(self.2);
                for k in keys.iter().chain(map.keys().filter(|k| !keys.contains(k))) {
                    if let Some(v) = map.get(k) {
                        out.serialize_entry(k, &Wire(v, self.1, &path(self.2, k)))?;
                    }
                }
                out.end()
            }
            Value::Array(items) => {
                let mut out = s.serialize_seq(Some(items.len()))?;
                for (i, v) in items.iter().enumerate() {
                    out.serialize_element(&Wire(v, self.1, &path(self.2, &i.to_string())))?;
                }
                out.end()
            }
            Value::Number(n) if n.is_f64() => {
                let f = n.as_f64().unwrap();
                if f.fract() == 0.0 && f.abs() <= crate::MAX_JS_SAFE_INTEGER as f64 {
                    s.serialize_i64(f as i64)
                } else {
                    s.serialize_f64(f)
                }
            }
            _ => self.0.serialize(s),
        }
    }
}

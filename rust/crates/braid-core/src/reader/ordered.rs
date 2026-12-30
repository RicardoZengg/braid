//! serde_json::Map sorts keys. Preserve JS Object.keys order for provenance and model lists
//! without enabling preserve_order (which would add a dependency to the whole workspace).
use serde::de::{DeserializeSeed, Deserializer, IgnoredAny, MapAccess, Visitor};
use serde_json::Value;
use std::collections::HashMap;
use std::fmt;

#[derive(Debug, Default)]
pub(super) struct Order(HashMap<String, Vec<String>>);

// A literal dotted key must not replace the order of an unrelated group.
pub(super) fn segment(s: &str) -> String {
    s.replace('%', "%25").replace('.', "%2E")
}

impl Order {
    pub fn parse(bytes: &[u8]) -> serde_json::Result<(Value, Self)> {
        let value = serde_json::from_slice(bytes)?;
        let mut order = Self::default();
        Seed {
            path: String::new(),
            value: &value,
            order: &mut order,
        }
        .deserialize(&mut serde_json::Deserializer::from_slice(bytes))?;
        Ok((value, order))
    }

    pub fn keys(&self, path: &str) -> &[String] {
        self.0.get(path).map(Vec::as_slice).unwrap_or_default()
    }

    pub fn update(&mut self, path: &str, key: &str, removed: bool) {
        let keys = self.0.entry(path.into()).or_default();
        if removed {
            keys.retain(|k| k != key);
        } else if !keys.iter().any(|k| k == key) {
            keys.push(key.into());
        }
    }
}

struct Seed<'a> {
    path: String,
    value: &'a Value,
    order: &'a mut Order,
}

impl<'de> DeserializeSeed<'de> for Seed<'_> {
    type Value = ();
    fn deserialize<D: Deserializer<'de>>(self, d: D) -> Result<(), D::Error> {
        if self.value.is_object() {
            d.deserialize_map(self)
        } else {
            d.deserialize_ignored_any(IgnoredAny).map(|_| ())
        }
    }
}

impl<'de> Visitor<'de> for Seed<'_> {
    type Value = ();
    fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
        f.write_str("a JSON object")
    }

    fn visit_map<M: MapAccess<'de>>(self, mut map: M) -> Result<(), M::Error> {
        let mut keys = Vec::new();
        while let Some(key) = map.next_key::<String>()? {
            let path = if self.path.is_empty() {
                segment(&key)
            } else {
                format!("{}.{}", self.path, segment(&key))
            };
            map.next_value_seed(Seed {
                path,
                value: &self.value[&key],
                order: self.order,
            })?;
            if !keys.contains(&key) {
                keys.push(key);
            }
        }
        keys.sort_by_key(|s| {
            s.parse::<u32>()
                .ok()
                .filter(|n| n.to_string() == *s)
                .unwrap_or(u32::MAX)
        });
        self.order.0.insert(self.path, keys);
        Ok(())
    }
}

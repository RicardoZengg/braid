//! Borrow strings directly from each line. Unlike serde_json::Value, keep insertion
//! order for JSON.stringify previews, including JS's integer-key ordering.
use serde::de::{MapAccess, SeqAccess, Visitor};
use serde::ser::SerializeMap;
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use serde_json::Value;
use std::borrow::Cow;
use std::fmt;
use std::io::{self, Write};

#[derive(Debug)]
pub(super) enum Json<'a> {
    Null,
    Bool(bool),
    Num(f64),
    Str(Cow<'a, str>),
    Array(Vec<Self>),
    Object(Vec<(Cow<'a, str>, Self)>),
}

fn array_index(s: &str) -> u32 {
    if s.starts_with('0') && s.len() > 1 || !s.as_bytes().first().is_some_and(u8::is_ascii_digit) {
        return u32::MAX;
    }
    s.parse().unwrap_or(u32::MAX)
}

struct JsonVisitor;

impl<'de> Visitor<'de> for JsonVisitor {
    type Value = Json<'de>;
    fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("a JSON value")
    }
    fn visit_unit<E>(self) -> Result<Self::Value, E> {
        Ok(Json::Null)
    }
    fn visit_bool<E>(self, v: bool) -> Result<Self::Value, E> {
        Ok(Json::Bool(v))
    }
    fn visit_i64<E>(self, v: i64) -> Result<Self::Value, E> {
        Ok(Json::Num(v as f64))
    }
    fn visit_u64<E>(self, v: u64) -> Result<Self::Value, E> {
        Ok(Json::Num(v as f64))
    }
    fn visit_f64<E>(self, v: f64) -> Result<Self::Value, E> {
        Ok(Json::Num(v))
    }
    fn visit_borrowed_str<E>(self, s: &'de str) -> Result<Self::Value, E> {
        Ok(Json::Str(Cow::Borrowed(s)))
    }
    fn visit_str<E>(self, s: &str) -> Result<Self::Value, E> {
        Ok(Json::Str(Cow::Owned(s.into())))
    }
    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
        let mut values = Vec::new();
        while let Some(v) = seq.next_element()? {
            values.push(v);
        }
        Ok(Json::Array(values))
    }
    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
        let mut fields = Vec::with_capacity(6);
        let mut indexed = false;
        while let Some((Json::Str(key), value)) = map.next_entry::<Json, Json>()? {
            indexed |= key.as_bytes().first().is_some_and(u8::is_ascii_digit);
            fields.push((key, value));
        }
        if indexed {
            fields.sort_by_key(|(k, _)| array_index(k));
        }
        Ok(Json::Object(fields))
    }
}

impl<'de> Deserialize<'de> for Json<'de> {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        d.deserialize_any(JsonVisitor)
    }
}

impl Serialize for Json<'_> {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        match self {
            Self::Null => s.serialize_none(),
            Self::Bool(v) => s.serialize_bool(*v),
            Self::Num(n) if n.fract() == 0. && n.abs() <= crate::MAX_JS_SAFE_INTEGER as f64 => {
                s.serialize_i64(*n as i64)
            }
            Self::Num(n) => s.serialize_f64(*n),
            Self::Str(v) => s.serialize_str(v),
            Self::Array(a) => a.serialize(s),
            Self::Object(fields) => {
                let mut map = s.serialize_map(None)?;
                if let [(key, value)] = fields.as_slice() {
                    map.serialize_entry(key, value)?;
                } else {
                    // JSON.parse keeps the first position but the last value.
                    let mut latest: std::collections::HashMap<_, _> =
                        fields.iter().map(|(k, v)| (k, v)).collect();
                    for (key, _) in fields {
                        if let Some(value) = latest.remove(key) {
                            map.serialize_entry(key, value)?;
                        }
                    }
                }
                map.end()
            }
        }
    }
}

impl Json<'_> {
    pub fn has(&self, key: &str) -> bool {
        matches!(self, Self::Object(fields) if fields.iter().any(|(k, _)| k == key))
    }
    pub fn get(&self, key: &str) -> &Self {
        if let Self::Object(fields) = self {
            for (k, v) in fields.iter().rev() {
                if k == key {
                    return v;
                }
            }
        }
        &Self::Null
    }
    pub fn first(&self, keys: &[&str]) -> &Self {
        keys.iter()
            .map(|k| self.get(k))
            .find(|v| !v.null())
            .unwrap_or(&Self::Null)
    }
    pub fn or(&self, keys: &[&str]) -> &Self {
        keys.iter()
            .map(|k| self.get(k))
            .find(|v| v.truthy())
            .unwrap_or(&Self::Null)
    }
    pub fn string(&self, keys: &[&str]) -> &str {
        keys.iter()
            .find_map(|k| self.get(k).as_str().filter(|s| !s.is_empty()))
            .unwrap_or("")
    }
    pub fn as_str(&self) -> Option<&str> {
        if let Self::Str(s) = self {
            Some(s)
        } else {
            None
        }
    }
    pub fn text(&self) -> &str {
        self.as_str().unwrap_or("")
    }
    pub fn array(&self) -> &[Self] {
        if let Self::Array(a) = self { a } else { &[] }
    }
    pub fn num(&self) -> Option<f64> {
        if let Self::Num(n) = self {
            Some(*n)
        } else {
            None
        }
    }
    pub fn null(&self) -> bool {
        matches!(self, Self::Null)
    }
    pub fn truthy(&self) -> bool {
        !matches!(self, Self::Null | Self::Bool(false) | Self::Num(0.0))
            && self.as_str() != Some("")
    }
    pub fn js(&self) -> Cow<'_, str> {
        match self {
            Self::Str(v) => Cow::Borrowed(v),
            Self::Object(_) => Cow::Borrowed("[object Object]"),
            Self::Array(a) => Cow::Owned(
                a.iter()
                    .map(|v| if v.null() { Cow::Borrowed("") } else { v.js() })
                    .collect::<Vec<_>>()
                    .join(","),
            ),
            _ => Cow::Owned(self.stringify()),
        }
    }
    pub fn stringify(&self) -> String {
        encode(self, Wire { nested: true }).expect("valid JSON")
    }
    pub fn value(&self) -> Value {
        serde_json::to_value(self).expect("valid JSON")
    }
    pub fn timestamp(&self) -> &Self {
        match self.first(&["ts", "timestamp", "time", "braid_ts"]) {
            v @ (Self::Str(_) | Self::Num(_)) => v,
            _ => &Self::Null,
        }
    }
}

// JS slice can expose half of an astral character. Rust strings cannot contain
// lone surrogates, so reserve a doubled literal marker and escape the unit at
// the last JSON boundary. Ordinary strings stay UTF-8 throughout.
const MARK: char = '\u{e000}';

pub(super) fn whitespace(c: char) -> bool {
    c == '\u{feff}' || c.is_whitespace() && c != '\u{85}'
}

pub(super) fn prepare(line: &str) -> Cow<'_, str> {
    if !line.contains(MARK) && (!line.contains('\\') || !line.contains("\\u")) {
        return Cow::Borrowed(line);
    }
    let mut out = String::with_capacity(line.len());
    let mut rest = line;
    while let Some(i) = rest.find(['\\', MARK]) {
        out.push_str(&rest[..i]);
        rest = &rest[i..];
        if let Some(tail) = rest.strip_prefix(MARK) {
            out.extend([MARK, MARK]);
            rest = tail;
            continue;
        }
        let unit = |s: &str| {
            s.strip_prefix("\\u")
                .and_then(|v| v.get(..4))
                .and_then(|v| u16::from_str_radix(v, 16).ok())
        };
        match unit(rest) {
            Some(n @ 0xd800..=0xdfff) => {
                if n <= 0xdbff && matches!(unit(&rest[6..]), Some(0xdc00..=0xdfff)) {
                    out.push_str(&rest[..12]);
                    rest = &rest[12..];
                } else {
                    encode_unit(&mut out, n);
                    rest = &rest[6..];
                }
            }
            Some(0xe000) => {
                out.extend([MARK, MARK]);
                rest = &rest[6..];
            }
            _ => {
                let end = 1 + rest[1..].chars().next().map_or(0, char::len_utf8);
                out.push_str(&rest[..end]);
                rest = &rest[end..];
            }
        }
    }
    out.push_str(rest);
    Cow::Owned(out)
}

fn encode_unit(out: &mut String, n: u16) {
    out.extend([MARK, char::from_u32(n as u32 + 0x801).unwrap()]);
}

pub(super) fn cap(text: &str, limit: usize, tail: bool) -> String {
    if text.len() <= limit {
        return text.to_owned();
    }
    let keep = limit - 1;
    if text.is_ascii() {
        return if tail {
            format!("…{}", &text[text.len() - keep..])
        } else {
            format!("{}…", &text[..keep])
        };
    }
    // A long response need not allocate a second copy just to keep its tail.
    // Start far enough back to cover the cap even for encoded lone units.
    let text = if tail && text.len() > limit * 6 {
        let start = text.floor_char_boundary(text.len() - limit * 6);
        &text[start..]
    } else {
        text
    };
    let mut units = text.encode_utf16();
    let mut decoded = Vec::new();
    while let Some(u) = units.next() {
        decoded.push(if u == MARK as u16 {
            match units.next() {
                Some(v) if v > u => v - 0x801,
                _ => u,
            }
        } else {
            u
        });
        if !tail && decoded.len() > limit {
            break;
        }
    }
    if decoded.len() <= limit {
        return text.to_owned();
    }
    let slice = if tail {
        &decoded[decoded.len() - keep..]
    } else {
        &decoded[..keep]
    };
    let mut out = String::with_capacity(limit);
    if tail {
        out.push('…');
    }
    for ch in char::decode_utf16(slice.iter().copied()) {
        match ch {
            Ok(MARK) => out.extend([MARK, MARK]),
            Ok(c) => out.push(c),
            Err(e) => encode_unit(&mut out, e.unpaired_surrogate()),
        }
    }
    if !tail {
        out.push('…');
    }
    out
}

struct Wire {
    nested: bool,
}
impl serde_json::ser::Formatter for Wire {
    fn write_f64<W: ?Sized + Write>(&mut self, writer: &mut W, n: f64) -> io::Result<()> {
        if n == 0. {
            writer.write_all(b"0")
        } else if n.abs() >= 1e21 {
            let s = format!("{n:e}");
            writer.write_all(s.replace('e', "e+").as_bytes())
        } else if n.abs() < 1e-6 {
            write!(writer, "{n:e}")
        } else {
            write!(writer, "{n}")
        }
    }

    fn write_string_fragment<W: ?Sized + Write>(
        &mut self,
        writer: &mut W,
        mut s: &str,
    ) -> io::Result<()> {
        while let Some((part, rest)) = s.split_once(MARK) {
            writer.write_all(part.as_bytes())?;
            let mut chars = rest.chars();
            match chars.next() {
                Some(c @ '\u{e001}'..='\u{e800}') => write!(writer, "\\u{:04x}", c as u32 - 0x801)?,
                _ if self.nested => writer.write_all("\u{e000}\u{e000}".as_bytes())?,
                _ => writer.write_all("\u{e000}".as_bytes())?,
            }
            s = chars.as_str();
        }
        writer.write_all(s.as_bytes())
    }
}

pub(super) fn wire(value: &impl Serialize) -> Result<String, serde_json::Error> {
    encode(value, Wire { nested: false })
}

fn encode(value: &impl Serialize, formatter: Wire) -> Result<String, serde_json::Error> {
    let mut bytes = Vec::new();
    value.serialize(&mut serde_json::Serializer::with_formatter(
        &mut bytes, formatter,
    ))?;
    Ok(String::from_utf8(bytes).expect("JSON is UTF-8"))
}

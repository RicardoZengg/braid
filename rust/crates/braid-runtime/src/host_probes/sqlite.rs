//! Snapshot reader for SQLite 3 rowid tables. No SQL execution, locks, recovery or SHM access.
use super::{Stamp, stamp};
use std::{
    collections::{HashMap, HashSet},
    fs, io,
    path::{Path, PathBuf},
};

#[derive(Debug, PartialEq)]
pub enum Value {
    Null,
    Int(i64),
    Real(f64),
    Text(String),
    Blob(Vec<u8>),
}

#[derive(Debug)]
pub struct Table {
    pub columns: Vec<String>,
    pub rows: Vec<Vec<Value>>,
}

fn sidecar(path: &Path, suffix: &str) -> PathBuf {
    let mut name = path.as_os_str().to_owned();
    name.push(suffix);
    name.into()
}

pub(super) fn db_stamp(path: &Path) -> Option<(Stamp, Option<Stamp>)> {
    let wal = match stamp(&sidecar(path, "-wal")) {
        Ok(s) => Some(s),
        Err(e) if e.kind() == io::ErrorKind::NotFound => None,
        Err(_) => return None,
    };
    Some((stamp(path).ok()?, wal))
}

fn u16_at(b: &[u8], i: usize) -> Option<usize> {
    Some(u16::from_be_bytes(b.get(i..i + 2)?.try_into().ok()?) as usize)
}

fn u32_at(b: &[u8], i: usize) -> Option<u32> {
    Some(u32::from_be_bytes(b.get(i..i + 4)?.try_into().ok()?))
}

fn page_size(header: &[u8]) -> Option<usize> {
    if header.get(..16)? != b"SQLite format 3\0" || header.get(21..24)? != [64, 32, 32] {
        return None;
    }
    match u16_at(header, 16)? {
        1 => Some(65536),
        n if n >= 512 && n.is_power_of_two() => Some(n),
        _ => None,
    }
}

fn checksum(bytes: &[u8], big: bool, (mut a, mut b): (u32, u32)) -> (u32, u32) {
    let word = if big {
        u32::from_be_bytes
    } else {
        u32::from_le_bytes
    };
    for &[p, q, r, s, t, u, v, w] in bytes.as_chunks::<8>().0 {
        a = a.wrapping_add(word([p, q, r, s])).wrapping_add(b);
        b = b.wrapping_add(word([t, u, v, w])).wrapping_add(a);
    }
    (a, b)
}

struct Database<'a> {
    main: &'a [u8],
    overlay: HashMap<u32, &'a [u8]>,
    size: usize,
    usable: usize,
    pages: u32,
    encoding: u32,
}

impl<'a> Database<'a> {
    fn open(main: &'a [u8], wal: &'a [u8], strict: bool) -> Option<Self> {
        let size = page_size(main)?;
        if !main.len().is_multiple_of(size) {
            return None;
        }
        let mut db = Self {
            main,
            size,
            usable: size,
            encoding: 1,
            overlay: HashMap::new(),
            pages: (main.len() / size).try_into().ok()?,
        };
        if !wal.is_empty() {
            db.apply_wal(wal, strict)?;
        }
        let header = db.page(1)?;
        if page_size(header)? != size
            || !matches!(header[18], 1 | 2)
            || !matches!(header[19], 1 | 2)
        {
            return None;
        }
        let count = u32_at(header, 28)?;
        if count != 0 && u32_at(header, 24)? == u32_at(header, 92)? && count != db.pages {
            return None;
        }
        db.usable = size - header[20] as usize;
        db.encoding = u32_at(header, 56)?;
        (db.usable >= 480 && (1..=3).contains(&db.encoding)).then_some(db)
    }

    fn apply_wal(&mut self, wal: &'a [u8], strict: bool) -> Option<()> {
        let header = wal.get(..32)?;
        let big = match u32_at(header, 0)? {
            0x377f0682 => false,
            0x377f0683 => true,
            _ => return None,
        };
        let mut sum = checksum(&header[..24], big, (0, 0));
        if u32_at(header, 4)? != 3_007_000
            || u32_at(header, 8)? as usize != self.size
            || sum != (u32_at(header, 24)?, u32_at(header, 28)?)
        {
            return None;
        }
        let stride = self.size + 24;
        let mut frames = wal[32..].chunks_exact(stride);
        let mut committed = 0;
        for (index, frame) in frames.by_ref().enumerate() {
            sum = checksum(&frame[24..], big, checksum(&frame[..8], big, sum));
            if frame[8..16] != header[16..24]
                || u32_at(frame, 0)? == 0
                || sum != (u32_at(frame, 16)?, u32_at(frame, 20)?)
            {
                // A partial write is an end mark for telemetry, not evidence of deletion.
                if strict {
                    return None;
                }
                break;
            }
            let pages = u32_at(frame, 4)?;
            if pages != 0 {
                self.pages = pages;
                committed = index + 1;
            }
        }
        if strict && !frames.remainder().is_empty() {
            return None;
        }
        for frame in wal[32..].chunks_exact(stride).take(committed) {
            let page = u32_at(frame, 0)?;
            if page <= self.pages {
                self.overlay.insert(page, &frame[24..]);
            }
        }
        let base = self.main.len() / self.size;
        let added = self.overlay.keys().filter(|&&p| p as usize > base).count();
        (self.pages as usize <= base + added).then_some(())
    }

    fn page(&self, num: u32) -> Option<&'a [u8]> {
        if num == 0 || num > self.pages {
            return None;
        }
        let page = match self.overlay.get(&num) {
            Some(page) => page,
            None => self
                .main
                .get((num as usize - 1).checked_mul(self.size)?..)?,
        };
        page.get(..self.usable)
    }

    fn payload(&self, cell: &mut &[u8], len: usize, seen: &mut HashSet<u32>) -> Option<Vec<u8>> {
        // Table leaf payload split (SQLite file format §1.6).
        let max = self.usable - 35;
        let min = (self.usable - 12) * 32 / 255 - 23;
        let mut local = len;
        if len > max {
            local = min + (len - min) % (self.usable - 4);
            if local > max {
                local = min;
            }
        }
        let mut data = take(cell, local)?.to_vec();
        if local < len {
            let mut next = u32_at(take(cell, 4)?, 0)?;
            while data.len() < len {
                if !seen.insert(next) {
                    return None;
                }
                let page = self.page(next)?;
                next = u32_at(page, 0)?;
                let n = (len - data.len()).min(self.usable - 4);
                data.extend_from_slice(&page[4..4 + n]);
            }
            if next != 0 {
                return None;
            }
        }
        Some(data)
    }

    fn scan(&self, root: u32, seen: &mut HashSet<u32>) -> Option<Vec<(i64, Vec<Value>)>> {
        let mut rows = Vec::new();
        let mut pending = vec![root];
        while let Some(num) = pending.pop() {
            if !seen.insert(num) {
                return None;
            }
            let page = self.page(num)?;
            let start = if num == 1 { 100 } else { 0 };
            let interior = match page[start] {
                5 => true,
                13 => false,
                _ => return None,
            };
            let count = u16_at(page, start + 3)?;
            let base = start + if interior { 12 } else { 8 };
            let content = match u16_at(page, start + 5)? {
                0 => 65536,
                n => n,
            };
            if content < base + count * 2
                || content > self.usable
                || (count == 0 && num != root)
                || (count == 0 && interior && num != 1)
            {
                return None;
            }
            let mut occupied = vec![false; self.usable];
            let mut free = u16_at(page, start + 1)?;
            while free != 0 {
                let next = u16_at(page, free)?;
                let len = u16_at(page, free + 2)?;
                if free < content || len < 4 || (next != 0 && next < free + len) {
                    return None;
                }
                occupied.get_mut(free..free + len)?.fill(true);
                free = next;
            }
            if interior {
                pending.push(u32_at(page, start + 8)?);
            }
            // Interior children go on the stack right-to-left; leaf cells are in rowid order.
            for i in 0..count {
                let slot = if interior { count - i - 1 } else { i };
                let offset = u16_at(page, base + slot * 2)?;
                if offset < content {
                    return None;
                }
                let mut cell = page.get(offset..)?;
                if interior {
                    pending.push(u32_at(take(&mut cell, 4)?, 0)?);
                    varint(&mut cell)?;
                } else {
                    let len = usize::try_from(varint(&mut cell)?).ok()?;
                    let rowid = varint(&mut cell)? as i64;
                    if rows.last().is_some_and(|(prev, _)| *prev >= rowid) {
                        return None;
                    }
                    let bytes = self.payload(&mut cell, len, seen)?;
                    rows.push((rowid, record(&bytes, self.encoding)?));
                }
                let region = occupied.get_mut(offset..self.usable - cell.len())?;
                if region.contains(&true) {
                    return None;
                }
                region.fill(true);
            }
            // A damaged cell count must not turn unaccounted records into evidence of absence.
            let fragments = page[start + 7] as usize;
            if fragments > 60 || occupied[content..].iter().filter(|&&b| !b).count() != fragments {
                return None;
            }
        }
        Some(rows)
    }

    fn table(&self, name: &str) -> Option<Table> {
        let mut seen = HashSet::new();
        let schema = self.scan(1, &mut seen)?;
        let (root, sql) = schema.iter().find_map(|(_, row)| match row.as_slice() {
            [
                Value::Text(kind),
                Value::Text(table),
                Value::Text(owner),
                Value::Int(root),
                Value::Text(sql),
            ] if kind == "table" && owner == table && table.eq_ignore_ascii_case(name) => {
                Some((*root, sql))
            }
            _ => None,
        })?;
        let (columns, alias) = columns(sql)?;
        let mut rows = Vec::new();
        for (id, mut fields) in self.scan(root.try_into().ok()?, &mut seen)? {
            if let Some(i) = alias
                && fields.get(i) == Some(&Value::Null)
            {
                fields[i] = Value::Int(id);
            }
            rows.push(fields);
        }
        Some(Table { columns, rows })
    }
}

fn take<'a>(bytes: &mut &'a [u8], n: usize) -> Option<&'a [u8]> {
    let (data, rest) = bytes.split_at_checked(n)?;
    *bytes = rest;
    Some(data)
}

fn varint(bytes: &mut &[u8]) -> Option<u64> {
    let mut n = 0;
    for _ in 0..8 {
        let byte = take(bytes, 1)?[0];
        n = n << 7 | (byte & 127) as u64;
        if byte < 128 {
            return Some(n);
        }
    }
    Some(n << 8 | take(bytes, 1)?[0] as u64)
}

fn record(bytes: &[u8], encoding: u32) -> Option<Vec<Value>> {
    let mut header = bytes;
    let len = usize::try_from(varint(&mut header)?).ok()?;
    let mut body = bytes.get(len..)?;
    header = header.get(..header.len().checked_sub(body.len())?)?;
    let mut values = Vec::new();
    while !header.is_empty() {
        // SQLite's hard column limit bounds allocations from malformed record headers.
        if values.len() == 32767 {
            return None;
        }
        let serial = usize::try_from(varint(&mut header)?).ok()?;
        values.push(match serial {
            0 => Value::Null,
            1..=6 => {
                let raw = take(&mut body, [0, 1, 2, 3, 4, 6, 8][serial])?;
                let mut int = if raw[0] & 128 != 0 { [255; 8] } else { [0; 8] };
                int[8 - raw.len()..].copy_from_slice(raw);
                Value::Int(i64::from_be_bytes(int))
            }
            7 => Value::Real(f64::from_be_bytes(take(&mut body, 8)?.try_into().ok()?)),
            8 | 9 => Value::Int((serial - 8) as i64),
            10 | 11 => return None,
            _ => {
                let raw = take(&mut body, (serial - 12) / 2)?;
                if serial % 2 == 0 {
                    Value::Blob(raw.to_vec())
                } else if encoding == 1 {
                    Value::Text(std::str::from_utf8(raw).ok()?.to_owned())
                } else {
                    let (units, tail) = raw.as_chunks::<2>();
                    if !tail.is_empty() {
                        return None;
                    }
                    let word = if encoding == 2 {
                        u16::from_le_bytes
                    } else {
                        u16::from_be_bytes
                    };
                    Value::Text(
                        char::decode_utf16(units.iter().copied().map(word))
                            .collect::<Result<_, _>>()
                            .ok()?,
                    )
                }
            }
        });
    }
    body.is_empty().then_some(values)
}

// Split only at top-level commas, not inside quoted identifiers, defaults or CHECK clauses.
fn columns(sql: &str) -> Option<(Vec<String>, Option<usize>)> {
    let mut words = sql.split_whitespace();
    if !words.next()?.eq_ignore_ascii_case("CREATE") || !words.next()?.eq_ignore_ascii_case("TABLE")
    {
        return None;
    }
    let mut chars = sql.chars().peekable();
    let mut names = Vec::new();
    let mut alias = None;
    let mut depth = 0usize;
    let mut parts = Vec::<String>::new();
    let mut quoted = false;
    while let Some(c) = chars.next() {
        match c {
            '-' if chars.next_if_eq(&'-').is_some() => {
                chars.find(|&c| c == '\n');
            }
            '/' if chars.next_if_eq(&'*').is_some() => loop {
                if chars.next()? == '*' && chars.next_if_eq(&'/').is_some() {
                    break;
                }
            },
            '(' => depth += 1,
            ')' | ',' if depth == 1 => {
                let name = parts.first()?;
                if quoted
                    || !matches!(
                        name.to_ascii_uppercase().as_str(),
                        "CONSTRAINT" | "PRIMARY" | "UNIQUE" | "CHECK" | "FOREIGN"
                    )
                {
                    if parts
                        .get(1)
                        .is_some_and(|s| s.eq_ignore_ascii_case("INTEGER"))
                        && parts.windows(2).any(|w| {
                            w[0].eq_ignore_ascii_case("PRIMARY") && w[1].eq_ignore_ascii_case("KEY")
                        })
                        && !parts.iter().any(|s| s.eq_ignore_ascii_case("DESC"))
                    {
                        alias = Some(names.len());
                    }
                    names.push(name.clone());
                }
                if c == ')' {
                    return (!names.is_empty()).then_some((names, alias));
                }
                parts.clear();
                quoted = false;
            }
            ')' => depth = depth.checked_sub(1)?,
            '"' | '\'' | '[' | '`' => {
                let end = if c == '[' { ']' } else { c };
                let mut token = String::new();
                loop {
                    let ch = chars.next()?;
                    if ch == end && chars.next_if_eq(&end).is_none() {
                        break;
                    }
                    token.push(ch);
                }
                if depth == 1 {
                    quoted |= parts.is_empty();
                    parts.push(token);
                }
            }
            c if depth == 1 && !c.is_whitespace() => {
                let mut token = c.to_string();
                while let Some(ch) =
                    chars.next_if(|&ch| !ch.is_whitespace() && !"(),/'\"`[-".contains(ch))
                {
                    token.push(ch);
                }
                parts.push(token);
            }
            _ => {}
        }
    }
    None
}

/// Read a UTF-8 or UTF-16 SQLite rowid table through the last valid WAL commit.
pub fn read_table(path: &Path, name: &str) -> Option<Table> {
    snapshot(path, name, false)
}

pub(super) fn snapshot(path: &Path, name: &str, strict: bool) -> Option<Table> {
    let before = db_stamp(path)?;
    let main = fs::read(path).ok()?;
    let wal = if before.1.is_some() {
        fs::read(sidecar(path, "-wal")).ok()?
    } else {
        Vec::new()
    };
    if db_stamp(path)? != before || sidecar(path, "-journal").try_exists().ok()? {
        return None;
    }
    Database::open(&main, &wal, strict)?.table(name)
}

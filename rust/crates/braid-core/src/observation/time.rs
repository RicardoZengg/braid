use super::text;
use serde_json::Value;

/// P1-03 disk dates are UTC ISO, with either zero or three fractional digits.
pub(super) fn epoch(v: &Value) -> Option<i64> {
    let s = text(v).trim().strip_suffix('Z')?;
    if !s.is_ascii() || !matches!(s.len(), 19 | 23) {
        return None;
    }
    let number = |i: usize, n: usize| {
        let digits = &s[i..i + n];
        digits
            .bytes()
            .all(|c| c.is_ascii_digit())
            .then(|| digits.parse::<i64>().ok())
            .flatten()
    };
    if &s[4..5] != "-"
        || &s[7..8] != "-"
        || &s[10..11] != "T"
        || &s[13..14] != ":"
        || &s[16..17] != ":"
        || (s.len() == 23 && &s[19..20] != ".")
    {
        return None;
    }
    let (year, month, day) = (number(0, 4)?, number(5, 2)?, number(8, 2)?);
    let (h, m, sec) = (number(11, 2)?, number(14, 2)?, number(17, 2)?);
    let millis = if s.len() == 23 { number(20, 3)? } else { 0 };
    let leap = year % 4 == 0 && (year % 100 != 0 || year % 400 == 0);
    let days_in_month = [
        31,
        28 + i64::from(leap),
        31,
        30,
        31,
        30,
        31,
        31,
        30,
        31,
        30,
        31,
    ];
    if !(1..=12).contains(&month)
        || day == 0
        || day > days_in_month[month as usize - 1]
        || h >= 24
        || m >= 60
        || sec >= 60
    {
        return None;
    }
    let y = year - 1;
    let days = 365 * y + y.div_euclid(4) - y.div_euclid(100) + y.div_euclid(400) - 719162
        + days_in_month[..month as usize - 1].iter().sum::<i64>()
        + day
        - 1;
    Some((((days * 24 + h) * 60 + m) * 60 + sec) * 1000 + millis)
}

pub(super) fn duration(v: &Value) -> Option<i64> {
    if let Some(n) = v.as_i64() {
        return Some(n);
    }
    let raw = text(v).trim().to_ascii_lowercase();
    let n = raw
        .find(|c: char| !c.is_ascii_digit() && c != '.')
        .unwrap_or(raw.len());
    let (digits, unit) = raw.split_at(n);
    if digits.starts_with('.') || digits.ends_with('.') {
        return None;
    }
    let scale = match unit.trim() {
        "ms" => 1.,
        "s" | "" => 1000.,
        "m" => 60_000.,
        "h" => 3_600_000.,
        _ => return None,
    };
    Some((digits.parse::<f64>().ok()? * scale).round() as i64)
}

pub(super) fn seconds(ms: i64) -> i64 {
    (ms.max(0) + 500) / 1000
}

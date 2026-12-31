use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct ProcessIdentity {
    pub pid: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub born: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub linux_start: Option<String>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum IdentityCheckResult {
    Matched,
    Reused,
    Dead,
    Unknown,
}

impl ProcessIdentity {
    /// `Ok(None)` is positive absence. Probe failures never establish death.
    pub fn probe(pid: u32) -> std::io::Result<Option<Self>> {
        if pid <= 1 {
            return Err(std::io::ErrorKind::InvalidInput.into());
        }
        super::platform::probe(pid)
    }

    pub fn check(&self) -> IdentityCheckResult {
        match Self::probe(self.pid) {
            Ok(Some(actual)) => self.compare(&actual),
            Ok(None) => IdentityCheckResult::Dead,
            Err(_) => IdentityCheckResult::Unknown,
        }
    }

    /// Compare two observations, never authorizing a signal on PID equality alone.
    pub fn compare(&self, actual: &Self) -> IdentityCheckResult {
        use IdentityCheckResult::{Matched, Reused, Unknown};
        if self.pid <= 1 || self.pid != actual.pid {
            return Unknown;
        }
        let linux_missing = match (&self.linux_start, &actual.linux_start) {
            (None, None) => false,
            (Some(a), Some(b)) if valid_start(a) && valid_start(b) => {
                return if a == b { Matched } else { Reused };
            }
            _ => true,
        };
        let stamp = |id: &Self| id.born.as_deref().and_then(filetime);
        match (stamp(self), stamp(actual)) {
            (Some(a), Some(b)) if !linux_missing && a == b => Matched,
            // Overlapping intervals with different precision are not proof of reuse.
            (Some((a, da)), Some((b, db))) if a + da <= b || b + db <= a => Reused,
            _ => Unknown,
        }
    }
}

fn valid_start(value: &str) -> bool {
    let Some((boot, ticks)) = value.split_once(':') else {
        return false;
    };
    boot.len() == 36
        && boot.bytes().enumerate().all(|(i, c)| match i {
            8 | 13 | 18 | 23 => c == b'-',
            _ => c.is_ascii_hexdigit(),
        })
        && digits(ticks).is_some()
}

fn digits(s: &str) -> Option<i64> {
    s.bytes()
        .all(|b| b.is_ascii_digit())
        .then(|| s.parse().ok())?
}

// Integer 100 ns ticks since 1601 and the resolution of the source. Never round through JS f64.
fn filetime(s: &str) -> Option<(i64, i64)> {
    if let Some(ticks) = digits(s) {
        return (1..i64::MAX).contains(&ticks).then_some((ticks, 1));
    }
    // POSIX `ps -o lstart` under LC_ALL=C and TZ=UTC (the JS worker stamp).
    if s.starts_with(|c: char| c.is_ascii_alphabetic()) {
        let mut fields = s.split_ascii_whitespace();
        if !matches!(
            fields.next()?,
            "Mon" | "Tue" | "Wed" | "Thu" | "Fri" | "Sat" | "Sun"
        ) {
            return None;
        }
        let (month, day, time, year) = (
            fields.next()?,
            digits(fields.next()?)?,
            fields.next()?,
            fields.next()?,
        );
        let month = [
            "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
        ]
        .iter()
        .position(|&m| m == month)?
            + 1;
        if fields.next().is_some() || year.len() != 4 || time.len() != 8 {
            return None;
        }
        let year = digits(year)?;
        return filetime(&format!("{year:04}-{month:02}-{day:02}T{time}Z"));
    }
    if !s.is_ascii()
        || s.len() < 20
        || &s[4..5] != "-"
        || &s[7..8] != "-"
        || &s[10..11] != "T"
        || &s[13..14] != ":"
        || &s[16..17] != ":"
    {
        return None;
    }
    let (year, month, day) = (digits(&s[..4])?, digits(&s[5..7])?, digits(&s[8..10])?);
    let (h, m, sec) = (
        digits(&s[11..13])?,
        digits(&s[14..16])?,
        digits(&s[17..19])?,
    );
    let leap = year % 4 == 0 && (year % 100 != 0 || year % 400 == 0);
    let months = [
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
    if year < 1601
        || !(1..=12).contains(&month)
        || !(1..=months[month as usize - 1]).contains(&day)
        || h > 23
        || m > 59
        || sec > 59
    {
        return None;
    }
    let (fraction, offset) = if let Some(utc) = s[19..].strip_suffix('Z') {
        (utc, 0)
    } else {
        let (frac, zone) = s[19..].split_at_checked(s.len().checked_sub(25)?)?;
        let sign = match &zone[..1] {
            "+" => 1,
            "-" => -1,
            _ => return None,
        };
        let (zh, zm) = (digits(&zone[1..3])?, digits(&zone[4..])?);
        if &zone[3..4] != ":" || zh > 23 || zm > 59 {
            return None;
        }
        (frac, sign * (zh * 60 + zm))
    };
    let (ticks, resolution) = if fraction.is_empty() {
        (0, 10_000_000)
    } else {
        let frac = fraction.strip_prefix('.')?;
        let resolution = 10_i64.pow(7_usize.checked_sub(frac.len())? as u32);
        (digits(frac)? * resolution, resolution)
    };
    let years = |y: i64| y * 365 + y / 4 - y / 100 + y / 400;
    let days =
        years(year - 1) - years(1600) + months[..month as usize - 1].iter().sum::<i64>() + day - 1;
    let total = (((days * 24 + h) * 60 + m - offset) * 60 + sec) * 10_000_000 + ticks;
    (total > 0).then_some((total, resolution))
}

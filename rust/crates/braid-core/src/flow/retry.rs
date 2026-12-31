use super::*;

pub(super) fn normalize(task: &Value) -> FlowResult<Value> {
    let r = &task["retry"];
    let max = r["maxRounds"]
        .as_u64()
        .filter(|n| (1..=5).contains(n))
        .ok_or("invalid_stage:retry")?;
    if max > 1 {
        crate::lifecycle::parse_finite_timeout(
            &task["timeout"],
            "",
            crate::lifecycle::MAX_BACKGROUND_MS,
        )
        .map_err(|_| "invalid_stage:retry_timeout")?;
    }
    let mode = r.get("onFail").map_or("continue", text);
    let pct = &r["handoffContextPercent"];
    check(
        matches!(mode, "continue" | "handoff")
            && (pct.is_null() || pct.as_f64().is_some_and(|n| (50.0..=99.0).contains(&n))),
        "invalid_stage:retry",
    )?;
    let to = if r["handoffTo"].is_null() {
        None
    } else {
        Some(target(text(&r["handoffTo"]))?)
    };
    Ok(json!({"maxRounds":max,"onFail":mode,"handoffContextPercent":pct,"handoffTo":to}))
}

fn normalize_text(s: &str) -> String {
    let s = s
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase();
    let mut rest = s.as_str();
    let mut out = String::new();
    while !rest.is_empty() && out.len() < 960 {
        let ts = b"0000-00-00t00:00:00";
        if rest.len() >= ts.len()
            && rest.bytes().zip(ts).all(|(c, &t)| match t {
                b'0' => c.is_ascii_digit(),
                b't' => matches!(c, b't' | b' '),
                _ => c == t,
            })
        {
            rest = &rest[ts.len()..];
            if let Some(r) = rest.strip_prefix('.') {
                rest = r.trim_start_matches(|c: char| c.is_ascii_digit());
            }
            if rest.starts_with(['+', '-']) {
                rest = rest[1..].trim_start_matches(|c: char| c.is_ascii_digit() || c == ':');
            }
            rest = rest.strip_prefix('z').unwrap_or(rest);
            out.push_str("<ts>");
            continue;
        }
        let n = rest
            .bytes()
            .take_while(|b| b.is_ascii_alphanumeric() || *b == b'_')
            .count();
        if n == 0 {
            let c = rest.chars().next().unwrap();
            out.push(c);
            rest = &rest[c.len_utf8()..];
            continue;
        }
        let word = &rest[..n];
        out.push_str(
            if (10..=13).contains(&n) && word.bytes().all(|c| c.is_ascii_digit()) {
                "<ts>"
            } else if word.starts_with("0x")
                && n > 2
                && word[2..].bytes().all(|c| c.is_ascii_hexdigit())
            {
                "<hex>"
            } else if (7..=40).contains(&n) && word.bytes().all(|c| c.is_ascii_hexdigit()) {
                "<hash>"
            } else {
                word
            },
        );
        rest = &rest[n..];
    }
    out.chars().take(240).collect()
}
pub fn signature(obs: &Value) -> String {
    let v = &obs["verification"];
    if v["ok"] == false {
        let detail = first(&[&v["stdout_tail"], &v["output"], &v["error"], &v["stderr"]]);
        return format!(
            "verify:{}:exit={}:{}",
            normalize_text(text(&v["command"])),
            v.get("exit_code")
                .map_or_else(String::new, |x| x.to_string().trim_matches('"').to_owned()),
            normalize_text(text(detail))
        );
    }
    let notice = &obs["stuck_notice"];
    if present(notice) {
        return format!(
            "stuck:{}",
            normalize_text(text(first(&[
                &notice["summary"],
                &notice["reason"],
                &notice["pattern"]
            ])))
        );
    }
    format!(
        "error:{}:{}",
        normalize_text(text(&obs["status"])),
        normalize_text(text(first(&[&obs["error"], &obs["reason"]])))
    )
}

pub fn trusted_percent(context: &Value) -> Option<f64> {
    let pct = context["percent"].as_f64()?;
    let used = context["used_tokens"].as_f64()?;
    let limit = context["limit_tokens"].as_f64()?;
    ((0.0..=100.0).contains(&pct) && used > 0. && limit > 0.).then_some(pct)
}

/// `obs` comes from the registered job, never from a prompt or estimated usage.
pub fn decide(task: &Value, state: &Value, obs: &Value) -> Option<Value> {
    let r = &task["retry"];
    let max = r["maxRounds"].as_u64()?;
    let v = &obs["verification"];
    let failed = matches!(
        text(&obs["status"]),
        "error" | "crashed" | "attention" | "canceled" | "failed"
    ) || (obs["status"] == "done" && present(&task["verify"]) && v["ok"] == false);
    if max <= 1 || !failed {
        return None;
    }
    let attempts = list(&state["attempts"]);
    let round = state["round"]
        .as_u64()
        .unwrap_or(attempts.len() as u64 + 1)
        .max(1);
    let sig = signature(obs);
    let pct = trusted_percent(first(&[
        &obs["progress"]["context_window"],
        &obs["context_window"],
    ]));
    let detail = text(first(&[
        &v["stdout_tail"],
        &v["error"],
        &obs["error"],
        &obs["reason"],
    ]));
    let mut attempt = json!({"round":round,"job_id":first(&[&obs["job_id"],&state["job_id"]]),"target":first(&[&obs["target"],&state["active_target"],&task["target"]]),
        "mode":state["retry_mode"].as_str().unwrap_or("initial"),"status":obs["status"],"verify_ok":v["ok"],"error_sig":sig,
        "error":redaction::redact(detail,false).chars().take(300).collect::<String>(),"finished_at":obs["finished_at"]});
    if let Some(p) = pct {
        attempt["context_percent"] = p.into();
    }
    let stop = if obs["status"] == "canceled" {
        Some("canceled")
    } else if present(&obs["stuck_notice"]) {
        Some("stuck_detector")
    } else if attempts.iter().any(|a| a["error_sig"] == sig) {
        Some("duplicate_error")
    } else if round >= max {
        Some("max_rounds_reached")
    } else {
        None
    };
    if let Some(reason) = stop {
        return Some(json!({"action":"stop","stop_reason":reason,"attempt":attempt}));
    }
    let to = first(&[&r["handoffTo"], &task["target"]]);
    let (mode, target, reason) = if r["onFail"] == "handoff" {
        ("handoff", to, "on_fail_handoff")
    } else if pct
        .zip(r["handoffContextPercent"].as_f64())
        .is_some_and(|(p, min)| p >= min)
    {
        ("handoff", to, "context_watermark")
    } else if present(&obs["conversation_id"]) {
        ("continue", &task["target"], "continue_fix")
    } else {
        ("handoff", to, "no_conversation_handoff")
    };
    Some(
        json!({"action":"retry","next_round":round+1,"mode":mode,"target":target,"reason":reason,"attempt":attempt}),
    )
}

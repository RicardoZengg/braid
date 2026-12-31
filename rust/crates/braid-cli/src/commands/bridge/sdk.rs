use super::{Args, FlowResult, absolute, required};
use braid_core::reader::policy::{agent_ids, efforts_for_target, is_agent_enabled, registry};
use braid_runtime::targets::resolve_target_binary;
use serde_json::{Value, json};

fn catalog() -> Value {
    let agents = &registry()["agents"];
    let encoded: Vec<_> = agent_ids()
        .iter()
        .filter(|id| agents[id.as_str()]["capabilities"]["effortEncodedInModel"] == true)
        .collect();
    let agy_base = |shortcut: &'static str| {
        let model = agents["agy"]["mappings"][shortcut]
            .as_str()
            .unwrap_or(shortcut);
        model
            .rsplit_once('-')
            .filter(|(_, suffix)| {
                efforts_for_target("agy", model)
                    .as_array()
                    .is_some_and(|efforts| efforts.iter().any(|e| e == *suffix))
            })
            .map_or(model, |(base, _)| base)
    };
    let sol = agents["codex"]["mappings"]["sol"]
        .as_str()
        .or_else(|| agents["codex"]["defaults"]["model"].as_str());
    json!({
        "targets": agent_ids(),
        "effortEncodedInModel": encoded,
        "models": {
            "neon": agy_base("neon"),
            "sonnet": agy_base("sonnet"),
            "sol": sol,
            "build": agents["grok"]["mappings"]["build"],
        }
    })
}

pub(super) fn run(op: &str, p: &Value) -> FlowResult<Value> {
    if op == "sdk_catalog" {
        return Ok(catalog());
    }
    let root = absolute(&p["root"])?;
    let targets = p["targets"].as_array().ok_or("invalid_input")?;
    let mut args = Args::parse(vec!["flow".into()]).map_err(|_| "invalid_input")?;
    args.opts["config"] = p["configPath"].clone();
    let config = crate::config(&args, root);
    let mut facts = json!({});
    for target in targets {
        let id = required(target)?;
        if !agent_ids().iter().any(|known| known == id) {
            return Err("invalid_input");
        }
        let enabled = config
            .as_ref()
            .ok()
            .is_none_or(|cfg| is_agent_enabled(&cfg.config, id));
        facts[id] =
            json!({"enabled": enabled, "binary_found": resolve_target_binary(id).is_some()});
    }
    Ok(json!({"facts": facts, "configError": config.err().map(|e| e.message)}))
}

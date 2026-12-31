use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

#[derive(Deserialize)]
struct Trace {
    id: String,
    options: Options,
    seed: Option<Entry>,
    steps: Vec<Step>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Options {
    ttl_ms: u64,
    stale_ttl_ms: u64,
    beta: f64,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Entry {
    value: String,
    expiry: u64,
    stale_expiry: u64,
    delta_ms: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Step {
    now_ms: u64,
    expected_write: Value,
    #[serde(flatten)]
    action: Action,
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", rename_all_fields = "camelCase")]
enum Action {
    Get {
        random_value: f64,
        load: String,
        result: Value,
    },
    SoftPurge,
}

fn lookup(entry: Option<&Entry>, now: u64, beta: f64, draw: f64, load: &str) -> (Value, bool) {
    let Some(hit) = entry.filter(|e| now < e.stale_expiry) else {
        return (
            json!({"status":"miss", "value":load, "revalidated":false}),
            true,
        );
    };
    let fresh = now < hit.expiry;
    let lead = hit.delta_ms.max(1) as f64 * beta * -draw.max(f64::EPSILON).ln();
    let refresh = !fresh || (beta > 0.0 && now as f64 + lead >= hit.expiry as f64);
    let status = if fresh { "fresh" } else { "stale" };
    (
        json!({"status":status, "value":hit.value, "revalidated":refresh}),
        refresh,
    )
}

#[test]
fn replay_shield_traces() {
    let traces: Vec<Trace> = serde_json::from_str(include_str!(
        "../../../../spec/conformance/stampede-shield.json"
    ))
    .unwrap();
    assert!(!traces.is_empty());
    for Trace {
        id,
        options,
        seed,
        steps,
    } in traces
    {
        assert!(!steps.is_empty(), "{id}");
        let mut entry = seed;
        for (index, step) in steps.into_iter().enumerate() {
            let now = step.now_ms;
            let wrote = match step.action {
                Action::SoftPurge => {
                    let current = entry.as_mut().expect("soft purge requires a cached value");
                    current.expiry = 0;
                    true
                }
                Action::Get {
                    random_value,
                    load,
                    result,
                } => {
                    let (actual, reload) =
                        lookup(entry.as_ref(), now, options.beta, random_value, &load);
                    assert_eq!(actual, result, "{id} step {index} result");
                    if reload {
                        // Drain the immediate loader before advancing the simulated clock.
                        let expiry = now + options.ttl_ms;
                        entry = Some(Entry {
                            value: load,
                            expiry,
                            stale_expiry: expiry + options.stale_ttl_ms,
                            delta_ms: 1,
                        });
                    }
                    reload
                }
            };
            let mut write = Value::Null;
            if wrote {
                let current = entry.as_ref().unwrap();
                write = json!(current);
                write["pxMs"] = json!(current.stale_expiry - now);
            }
            assert_eq!(write, step.expected_write, "{id} step {index} write");
        }
    }
}

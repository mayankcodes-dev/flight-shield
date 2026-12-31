#[path = "../benches/support/mod.rs"]
mod support;

use serde_json::Value;
use support::{trace, CAPACITY, POLICIES};

#[test]
fn hits_match_node_recording() {
    let recording: Value = serde_json::from_str(include_str!(
        "../../../real-world/results/03-head-to-head.json"
    ))
    .unwrap();
    let rows = recording["evictionZipfScan"].as_array().unwrap();
    let keys = trace();
    assert_eq!(keys.len(), 60_000);
    assert_eq!(
        keys.iter().filter(|k| k.starts_with("bot:")).count(),
        15_000
    );
    for (policy, replay) in POLICIES {
        let row = rows.iter().find(|r| r["policy"] == policy).unwrap();
        assert_eq!(row["capacity"], CAPACITY, "{policy}");
        assert_eq!(row["requests"], keys.len(), "{policy}");
        assert_eq!(row["hits"], replay(&keys, CAPACITY), "{policy}");
    }
}

#[test]
fn cold_start_and_single_slot() {
    let keys = ["a", "a", "b", "b", "b"].map(String::from);
    for (policy, replay) in POLICIES {
        assert_eq!(replay(&[], 1), 0, "{policy}");
        assert_eq!(replay(&keys, 2), 3, "{policy}");
    }
    // With a single slot, SIEVE can retain the visited key on the first miss.
    assert_eq!(support::lru(&keys, 1), 3);
    assert_eq!(support::sieve(&keys, 1), 2);
    // S3-FIFO promotes a, then admits b from the ghost queue on its next miss.
    assert_eq!(support::s3_fifo(&keys, 1), 2);
}

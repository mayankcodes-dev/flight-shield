mod support;

use std::{hint::black_box, time::Instant};
use support::{trace, CAPACITY, POLICIES};

fn main() {
    let keys = trace();
    println!("policy hits requests hit_pct median_ms requests_per_s");
    for (name, replay) in POLICIES {
        let expected = replay(&keys, CAPACITY);
        let mut times = Vec::new();
        for _ in 0..11 {
            let start = Instant::now();
            let hits = black_box(replay(black_box(&keys), CAPACITY));
            times.push(start.elapsed());
            assert_eq!(hits, expected);
        }
        times.sort_unstable();
        let seconds = times[times.len() / 2].as_secs_f64();
        let count = keys.len();
        println!(
            "{name} {expected} {count} {:.2} {:.3} {:.0}",
            100.0 * expected as f64 / count as f64,
            seconds * 1000.0,
            count as f64 / seconds,
        );
    }
}

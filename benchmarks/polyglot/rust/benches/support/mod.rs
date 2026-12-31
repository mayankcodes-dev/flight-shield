use hashlink::LinkedHashMap;
use std::collections::{HashMap, VecDeque};

pub const CAPACITY: usize = 500;
pub type Replay = fn(&[String], usize) -> usize;
pub const POLICIES: [(&str, Replay); 3] = [("lru", lru), ("sieve", sieve), ("s3-fifo", s3_fifo)];

// Match the eviction section of benchmarks/real-world/03-head-to-head.bench.mjs.
// Scan keys consume no random draws. JS >>> 0 wraps the LCG to 32 bits.
pub fn trace() -> Vec<String> {
    let mut sum = 0.0;
    let mut weights = Vec::with_capacity(5_000);
    for rank in 1..=5_000 {
        sum += 1.0 / f64::from(rank);
        weights.push(sum);
    }
    let mut seed = 123_456_789u32;
    (0..60_000)
        .map(|i| {
            if i % 4 == 0 {
                return format!("bot:{i}");
            }
            seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            let draw = f64::from(seed) / 4_294_967_296.0 * sum;
            let item = weights.partition_point(|&weight| weight < draw);
            format!("item:{item}")
        })
        .collect()
}

pub fn lru(trace: &[String], cap: usize) -> usize {
    let mut order = LinkedHashMap::new();
    let mut hits = 0;
    for key in trace {
        // Replacing a key also moves it to the back.
        if order.insert(key.as_str(), ()).is_some() {
            hits += 1;
        } else if order.len() > cap {
            order.pop_front();
        }
    }
    hits
}

pub fn sieve(trace: &[String], cap: usize) -> usize {
    let mut visited = HashMap::new();
    // Split insertion order at the clock hand. New keys follow the unscanned
    // suffix, even when older entries have already earned a second chance.
    let mut pending = VecDeque::new();
    let mut passed = VecDeque::new();
    let mut hits = 0;
    for key in trace.iter().map(String::as_str) {
        if let Some(bit) = visited.get_mut(key) {
            *bit = true;
            hits += 1;
            continue;
        }
        visited.insert(key, false);
        pending.push_back(key);
        if visited.len() > cap {
            while let Some(candidate) = pending.pop_front() {
                if !visited[candidate] {
                    visited.remove(candidate);
                    break;
                }
                visited.insert(candidate, false);
                passed.push_back(candidate);
            }
            if pending.is_empty() {
                std::mem::swap(&mut pending, &mut passed);
            }
        }
    }
    hits
}

pub fn s3_fifo(trace: &[String], cap: usize) -> usize {
    let small_cap = (cap / 10).max(1);
    let main_cap = cap.saturating_sub(small_cap).max(1);
    let mut small = LinkedHashMap::<&str, u8>::new();
    let mut main = LinkedHashMap::<&str, u8>::new();
    let mut ghost = LinkedHashMap::new();
    let mut hits = 0;
    'request: for key in trace.iter().map(String::as_str) {
        if let Some(freq) = small.get_mut(key).or_else(|| main.get_mut(key)) {
            *freq = (*freq + 1).min(3);
            hits += 1;
            continue;
        }
        if ghost.remove(key).is_some() {
            main.insert(key, 0);
        } else {
            small.insert(key, 0);
        }
        if small.len() + main.len() <= cap {
            continue;
        }
        if small.len() > small_cap || main.is_empty() {
            while let Some((victim, freq)) = small.pop_front() {
                if freq == 0 {
                    ghost.insert(victim, ());
                    if ghost.len() > cap {
                        ghost.pop_front();
                    }
                    continue 'request;
                }
                // Promotion moves an entry but does not free a slot.
                main.insert(victim, 0);
                if main.len() > main_cap {
                    break;
                }
            }
        }
        while let Some((victim, freq)) = main.pop_front() {
            if freq == 0 {
                break;
            }
            main.insert(victim, freq - 1);
        }
    }
    hits
}

//! How long an `IdMap` takes to build of a million ids and to answer three million lookups,
//! and the bytes it holds, for batches of 1, 400 and 100,000 ids; `idmap_bench.mjs` measures
//! a JavaScript `Set` of hex strings the same way. Run both with `scripts/bench-idmap.sh`.

// A benchmark times and prints: what the crate's code may not do, this does.
#![allow(
    clippy::disallowed_macros,
    clippy::disallowed_methods,
    clippy::arithmetic_side_effects,
    clippy::cast_possible_truncation,
    clippy::indexing_slicing,
    clippy::unwrap_used
)]

use grove_format::object::{ObjectId, ObjectType, hash};
use grove_format::walk::{IdMap, Limits};
use std::hint::black_box;
use std::time::Instant;

const IDS: usize = 1_000_000;
const LOOKUPS: usize = 3_000_000;

/// The `n`th id: SHA-1s, so spread as real ids are.
fn id(n: usize) -> ObjectId {
    hash(ObjectType::Blob, &(n as u64).to_le_bytes())
}

/// The `n`th id with its first 4 bytes zero, as a pusher who ground ids to share their first
/// 32 bits would make them: every one in the same place of every fan-out table.
fn ground(n: usize) -> ObjectId {
    let mut id = id(n);

    id.0[..4].fill(0);
    id
}

fn main() {
    println!("batch\tbuild_ms\tlookups_ms\tns_per_lookup\tbytes\tbytes_per_id\thits");

    for batch in [1, 400, 100_000] {
        run(&batch.to_string(), batch, id);
    }

    run("400, ground", 400, ground);
}

/// Builds a map of `IDS` ids made by `make`, `batch` at a time, and looks up `LOOKUPS`.
fn run(name: &str, batch: usize, make: fn(usize) -> ObjectId) {
    let ids: Vec<ObjectId> = (0..IDS).map(make).collect();
    // Every other lookup a hit, spread over the whole map; the rest ids never inserted.
    let lookups: Vec<ObjectId> = (0..LOOKUPS)
        .map(|i| {
            if i % 2 == 0 {
                ids[(i / 2).wrapping_mul(7919) % IDS]
            } else {
                make(IDS + i)
            }
        })
        .collect();

    {
        let mut map = IdMap::new(Limits {
            max_bytes: usize::MAX,
        });
        let start = Instant::now();

        for chunk in ids.chunks(batch) {
            black_box(map.insert(chunk).unwrap());
        }

        let built = start.elapsed();
        let start = Instant::now();
        let hits = lookups
            .iter()
            .filter(|l| map.contains(black_box(l)))
            .count();
        let looked = start.elapsed();

        println!(
            "{name}\t{:.0}\t{:.0}\t{:.0}\t{}\t{:.1}\t{hits}",
            built.as_secs_f64() * 1e3,
            looked.as_secs_f64() * 1e3,
            looked.as_secs_f64() * 1e9 / LOOKUPS as f64,
            map.bytes(),
            map.bytes() as f64 / IDS as f64,
        );
    }
}

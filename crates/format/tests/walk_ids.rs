//! The walk's set of ids against a model, a `BTreeMap` of each id and the order it was first
//! met in: batches that repeat ids, sorted and reversed batches, ids that share their first
//! bits, and a limit that refuses growth without losing what was held. No git: these run on
//! 32 bits too.

// Tests may unwrap, panic, index, add, cast, assert, print and copy: a failure is the test failing. clippy.toml
// allows the first three in test functions only, not in the helpers beside them.
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    clippy::arithmetic_side_effects,
    clippy::cast_possible_truncation,
    clippy::disallowed_macros,
    clippy::disallowed_methods
)]

use grove_format::object::{ObjectId, ObjectType, hash};
use grove_format::walk::{IdMap, Limits, WalkError};
use std::collections::BTreeMap;

const NO_LIMIT: Limits = Limits {
    max_bytes: usize::MAX,
};

/// The `n`th of a list of ids spread as SHA-1s are.
fn id(n: u64) -> ObjectId {
    hash(ObjectType::Blob, &n.to_le_bytes())
}

/// The `n`th id with its first 4 bytes zero: all in one place of every fan-out table.
fn ground(n: u64) -> ObjectId {
    let mut id = id(n);

    id.0[..4].fill(0);
    id
}

/// The model: each id with the order it was first inserted in.
#[derive(Default)]
struct Model(BTreeMap<ObjectId, u32>);

impl Model {
    /// The ids of `batch` the model did not hold, in the order they first come, and holds them.
    fn insert(&mut self, batch: &[ObjectId]) -> Vec<ObjectId> {
        let mut fresh = Vec::new();

        for &id in batch {
            if !self.0.contains_key(&id) {
                let n = self.0.len() as u32;

                self.0.insert(id, n);
                fresh.push(id);
            }
        }

        fresh
    }
}

/// Everything `map` says against `model`: the length, every id's number, ids never inserted,
/// and the ids in order.
fn same(map: &IdMap, model: &Model, absent: &[ObjectId], at: &str) {
    assert_eq!(map.len(), model.0.len(), "{at}");

    for (id, &n) in &model.0 {
        assert_eq!(map.get(id), Some(n), "{at}: {id}");
    }

    for id in absent {
        assert_eq!(map.get(id), None, "{at}: {id}");
    }

    let listed: Vec<(ObjectId, u32)> = map.iter().collect();
    let modelled: Vec<(ObjectId, u32)> = model.0.iter().map(|(&id, &n)| (id, n)).collect();

    assert_eq!(listed, modelled, "{at}");
}

/// Inserts each batch into a map and the model, and compares everything after each: what was
/// added, and all [`same`] compares.
fn against_model(batches: &[Vec<ObjectId>], absent: &[ObjectId]) {
    let mut map = IdMap::new(NO_LIMIT);
    let mut model = Model::default();

    for (i, batch) in batches.iter().enumerate() {
        let want = model.insert(batch);

        assert_eq!(map.insert(batch).unwrap(), &want[..], "batch {i}");
        same(&map, &model, absent, &format!("batch {i}"));
    }
}

#[test]
fn holds_what_a_model_holds_for_batches_of_every_size_that_repeat_ids() {
    // Batches of 1 to 300 ids, each with some of the ids before it and some of its own twice.
    let mut batches = Vec::new();
    let mut next = 0u64;

    for size in (1..300).step_by(7).chain([1, 1, 1, 2, 2, 5000, 1, 1]) {
        let mut batch: Vec<ObjectId> = (next..next + size).map(id).collect();

        batch.extend((next..next + size).step_by(3).map(id));
        batch.extend((0..next).step_by(11).map(id));
        next += size;
        batches.push(batch);
    }

    against_model(
        &batches,
        &(1_000_000..1_001_000).map(id).collect::<Vec<_>>(),
    );
}

#[test]
fn holds_what_a_model_holds_for_batches_given_sorted_and_reversed() {
    let mut sorted: Vec<ObjectId> = (0..20_000).map(id).collect();

    sorted.sort();

    let reversed: Vec<ObjectId> = sorted.iter().rev().copied().collect();
    let batches: Vec<Vec<ObjectId>> = sorted
        .chunks(400)
        .zip(reversed.chunks(300))
        .flat_map(|(a, b)| [a.to_vec(), b.to_vec()])
        .collect();

    against_model(&batches, &(50_000..51_000).map(id).collect::<Vec<_>>());
}

#[test]
fn holds_what_a_model_holds_of_ids_that_share_their_first_32_bits() {
    // With ids at the ends of every table too: all zeros and all ones.
    let mut batches: Vec<Vec<ObjectId>> = (0..30_000)
        .collect::<Vec<u64>>()
        .chunks(1000)
        .map(|c| c.iter().map(|&n| ground(n)).collect())
        .collect();

    batches.push(vec![ObjectId::ZERO, ObjectId([0xff; 20]), ground(5)]);

    let absent: Vec<ObjectId> = (40_000..41_000)
        .map(ground)
        .chain([ObjectId([0xfe; 20]), ObjectId([1; 20])])
        .collect();

    against_model(&batches, &absent);
}

#[test]
fn an_empty_batch_or_one_of_held_ids_adds_nothing() {
    let mut map = IdMap::new(NO_LIMIT);
    let ids: Vec<ObjectId> = (0..100).map(id).collect();

    assert_eq!(map.insert(&[]).unwrap(), &[] as &[ObjectId]);
    assert_eq!(map.insert(&ids).unwrap(), &ids[..]);
    assert_eq!(map.insert(&ids[10..20]).unwrap(), &[] as &[ObjectId]);
    assert_eq!(map.insert(&[]).unwrap(), &[] as &[ObjectId]);
    assert_eq!((map.len(), map.is_empty()), (100, false));
    assert!(IdMap::new(NO_LIMIT).is_empty());
}

#[test]
fn a_limit_refuses_growth_and_the_map_keeps_what_it_held() {
    // Room for some thousands of ids, given 300 at a time until it is refused.
    let max_bytes = 200_000;
    let mut map = IdMap::new(Limits { max_bytes });
    let mut model = Model::default();
    let mut refused = None;

    for n in 0..100 {
        let batch: Vec<ObjectId> = (n * 300..(n + 1) * 300).map(id).collect();

        match map.insert(&batch) {
            Ok(fresh) => assert_eq!(fresh, &model.insert(&batch)[..]),
            Err(e) => {
                refused = Some(e);
                break;
            }
        }

        assert!(map.bytes() <= max_bytes, "{} bytes", map.bytes());
    }

    assert_eq!(refused, Some(WalkError::TooLarge { max: max_bytes }));
    assert!(model.0.len() > 3000, "{} held", model.0.len());
    assert_eq!(map.len(), model.0.len());

    let listed: Vec<(ObjectId, u32)> = map.iter().collect();

    assert_eq!(listed, model.0.into_iter().collect::<Vec<_>>());
    // What it held can still be asked for, and inserting it again is no growth.
    assert_eq!(map.insert(&[id(0), id(1)]).unwrap(), &[] as &[ObjectId]);
}

#[test]
fn holds_24_bytes_an_id_and_its_tables() {
    let mut map = IdMap::new(NO_LIMIT);
    let ids: Vec<ObjectId> = (0..100_000).map(id).collect();

    for batch in ids.chunks(400) {
        map.insert(batch).unwrap();
    }

    // 24 bytes a slot, half a byte an id of tables, the scratch space of one batch.
    let bytes = map.bytes();

    assert!((2_400_000..2_500_000).contains(&bytes), "{bytes} bytes");
}

#[test]
fn a_refused_insert_leaves_the_bytes_as_they_were_and_room_for_what_fits() {
    // The reviewer's case: 20,000 ids refused left their batch's 480,000 bytes counted, and
    // 5,000 that fit an empty map were then refused.
    let max_bytes = 500_000;
    let mut map = IdMap::new(Limits { max_bytes });
    let few: Vec<ObjectId> = (0..100).map(id).collect();
    let many: Vec<ObjectId> = (1000..21_000).map(id).collect();
    let fits: Vec<ObjectId> = (30_000..35_000).map(id).collect();

    map.insert(&few).unwrap();

    let before = map.bytes();

    assert_eq!(
        map.insert(&many),
        Err(WalkError::TooLarge { max: max_bytes })
    );
    assert_eq!(map.bytes(), before);
    assert_eq!(map.insert(&fits).unwrap(), &fits[..]);
}

#[test]
fn a_limit_met_at_any_point_of_an_insert_leaves_the_map_as_the_model_and_its_bytes_as_they_were() {
    // Batches that make fan-out tables and set off merges of several runs; limits a little
    // apart, so the refusal falls at every reservation in turn: the batch, the fan-out
    // tables, the room for the merges, the new run and the list of fresh ids.
    let batches: Vec<Vec<ObjectId>> = [100u64, 30, 300, 70, 1000, 5, 2500, 40, 600]
        .iter()
        .scan(0u64, |next, &size| {
            let batch = (*next..*next + size)
                .map(id)
                .chain((0..*next).step_by(9).map(id));

            *next += size;
            Some(batch.collect())
        })
        .collect();
    let absent: Vec<ObjectId> = (900_000..900_050).map(id).collect();
    let mut refused = std::collections::BTreeSet::new();
    let mut refusals = 0;

    for max_bytes in (0..400_000).step_by(1499) {
        let mut map = IdMap::new(Limits { max_bytes });
        let mut model = Model::default();

        for (i, batch) in batches.iter().enumerate() {
            let before = map.bytes();

            match map.insert(batch) {
                Ok(fresh) => assert_eq!(fresh, &model.insert(batch)[..]),
                Err(e) => {
                    let at = format!("{max_bytes} bytes, batch {i}");

                    assert_eq!(e, WalkError::TooLarge { max: max_bytes }, "{at}");
                    assert_eq!(map.bytes(), before, "{at}");
                    same(&map, &model, &absent, &at);
                    refused.insert(i);
                    refusals += 1;
                    break;
                }
            }
        }
    }

    // The batches need about 250 KB at their peak: the limits under it refuse, in each batch
    // that grows the map past what it held, and a small batch after a large one fits in the
    // room the large one left.
    assert!(refusals > 150, "{refusals} refusals");
    assert_eq!(refused, [0, 1, 2, 4, 6].into());
}

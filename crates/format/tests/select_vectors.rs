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

mod common;

use common::select::{Asked, Expected, vector_cases as cases};
use grove_format::object::ObjectId;
use std::collections::BTreeSet;

#[test]
fn the_fixture_holds_42_recordings_and_32_cases_from_git() {
    let all = cases();
    let git = all
        .iter()
        .filter(|c| matches!(c.expected, Expected::Git { .. }))
        .count();
    assert_eq!((all.len(), git), (74, 32));
}

#[test]
fn the_sparse_walk_and_its_plan_send_gits_selection_and_only_the_recorded_extras() {
    for c in cases() {
        let Expected::Git { mut sparse, haves } = c.expected else {
            continue;
        };
        let extra: &[&[u8]] = match c.what.as_str() {
            "seeded 34" => &[
                b"0b235c797b0407320ab75c396436550864c3eed6",
                b"9e5c4206aa22a527bffb371cd11b9d7dc30d0879",
            ],
            "seeded 49" => &[b"876e5830909d0b2ff4f3d7a903a581844f09768f"],
            _ => &[],
        };
        sparse.extend(extra.iter().map(|id| ObjectId::from_hex(id).unwrap()));
        let s = c.store.select(&c.wants, &c.common, c.include_tag).unwrap();
        assert!(s.known.is_subset(&haves), "{}", c.what);
        assert_eq!(s.selected.len(), sparse.len(), "{}", c.what);
        assert_eq!(
            s.selected.into_iter().collect::<BTreeSet<_>>(),
            sparse,
            "{}",
            c.what
        );

        let plan = c.store.plan(s.select, c.thin).unwrap();
        assert_eq!(
            (plan.objects, plan.entries.len()),
            (sparse.len(), sparse.len()),
            "{}",
            c.what
        );
        assert_eq!(
            plan.entries.iter().map(|e| e.id).collect::<BTreeSet<_>>(),
            sparse,
            "{}",
            c.what
        );
    }
}

#[test]
fn unchanged_selections_and_plans_match_the_earlier_typescript_walk_in_order() {
    for c in cases() {
        let Expected::Recorded {
            selected,
            known,
            plan,
            deltas,
            ..
        } = c.expected
        else {
            continue;
        };
        let s = c.store.select(&c.wants, &c.common, c.include_tag).unwrap();
        assert_eq!(s.selected, selected, "{}", c.what);
        assert_eq!(s.known, known.into_iter().collect(), "{}", c.what);
        let got = c.store.plan(s.select, c.thin).unwrap();
        assert_eq!(got.entries, plan, "{}", c.what);
        assert_eq!(
            (got.objects, got.deltas),
            (plan.len(), deltas),
            "{}",
            c.what
        );
    }
}

#[test]
fn the_recorded_selections_ask_for_the_same_lookups_except_for_repeated_tags() {
    let mut differ = Vec::new();
    for c in cases() {
        let Expected::Recorded {
            lookups: recorded, ..
        } = c.expected
        else {
            continue;
        };
        let s = c.store.select(&c.wants, &c.common, c.include_tag).unwrap();
        let mut lookups: Vec<(u8, Vec<ObjectId>)> = s
            .asked
            .iter()
            .map(|a| match a {
                Asked::Look(ids) | Asked::Trees(ids) => (0, ids.clone()),
                Asked::Commits(ids) => (1, ids.clone()),
                Asked::Tags(ids) => (2, ids.clone()),
                Asked::Expand(ids) => (3, ids.clone()),
                Asked::TagRefs => (4, vec![]),
            })
            .collect();
        let plan = c.store.plan(s.select, c.thin).unwrap();

        lookups.push((5, plan.asked.concat()));
        let once = once_a_tag_level(&recorded);
        assert_eq!(lookups, once, "{}", c.what);
        if once != recorded {
            differ.push(c.what);
        }
    }

    assert_eq!(differ, ["seeded 22", "seeded 23"]);
}

fn once_a_tag_level(lookups: &[(u8, Vec<ObjectId>)]) -> Vec<(u8, Vec<ObjectId>)> {
    lookups
        .iter()
        .map(|(kind, ids)| {
            let mut seen = BTreeSet::new();
            let ids = match kind {
                2 => ids.iter().copied().filter(|id| seen.insert(*id)).collect(),
                _ => ids.clone(),
            };

            (*kind, ids)
        })
        .collect()
}

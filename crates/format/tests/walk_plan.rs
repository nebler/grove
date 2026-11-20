//! `walk::Plan` over selections built by hand, its bases answered as `d.deltaBases` answers
//! them: which objects go as deltas, where chains and loops are cut, the order, the counts and
//! every refusal. A plan written out as a pack that `git index-pack --strict` takes is in
//! `walk_select_git.rs`.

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

mod common;

use common::select::{Planned, Store};
use grove_format::object::ObjectId;
use grove_format::walk::{Entry, Limits, PlanStep, WalkError};
use std::collections::BTreeMap;

/// A commit of one tree that holds `n` blobs, `f000` and on, in that order: what a clone of it
/// sends is the commit, the tree, then the blobs.
fn blobs(n: usize) -> (Store, ObjectId, ObjectId, Vec<ObjectId>) {
    let mut store = Store::default();
    let ids: Vec<ObjectId> = (0..n).map(|i| store.blob(&format!("blob {i}"))).collect();
    let names: Vec<String> = (0..n).map(|i| format!("f{i:03}")).collect();
    let entries: Vec<(&str, &str, ObjectId)> = names
        .iter()
        .zip(&ids)
        .map(|(name, id)| ("100644", name.as_str(), *id))
        .collect();
    let tree = store.tree(&entries);
    let commit = store.commit(tree, &[], 1);

    (store, commit, tree, ids)
}

/// The plan of a clone of `commit`.
fn clone_plan(store: &Store, commit: ObjectId, thin: bool) -> Planned {
    let selected = store.select(&[commit], &[], false).unwrap();

    store.plan(selected.select, thin).unwrap()
}

/// How deep each entry is in its chain: 0 for one sent whole, one more than its base in the
/// pack, and 1 on a base the client has. Each base in the pack must come before its delta.
fn depths(entries: &[Entry]) -> BTreeMap<ObjectId, usize> {
    let mut depth = BTreeMap::new();

    for e in entries {
        let d = match e.base {
            None => 0,
            Some(b) => depth.get(&b).map_or(1, |d| d + 1),
        };

        assert!(
            e.base
                .is_none_or(|b| depth.contains_key(&b) || !entries.iter().any(|x| x.id == b)),
            "{} before its base",
            e.id
        );
        depth.insert(e.id, d);
    }

    depth
}

#[test]
fn a_chain_of_50_deltas_is_sent_as_it_is_and_every_51st_link_of_a_longer_one_goes_whole() {
    for (deltas, whole) in [
        (49, vec![0]),
        (50, vec![0]),
        (51, vec![0, 51]),
        (120, vec![0, 51, 102]),
    ] {
        let (mut store, commit, _, ids) = blobs(deltas + 1);

        for i in 1..=deltas {
            store.bases.insert(ids[i], ids[i - 1]);
        }

        let plan = clone_plan(&store, commit, false);
        let depth = depths(&plan.entries);
        let sent_whole: Vec<usize> = (0..=deltas).filter(|&i| depth[&ids[i]] == 0).collect();

        assert_eq!(sent_whole, whole, "{deltas}");
        assert_eq!(depth.values().max(), Some(&50.min(deltas)), "{deltas}");
        assert_eq!(
            (plan.objects, plan.deltas),
            (deltas + 3, deltas + 1 - whole.len()),
            "{deltas}"
        );
    }
}

#[test]
fn a_loop_of_deltas_goes_with_one_link_whole_and_a_delta_on_itself_goes_whole() {
    let (mut store, commit, tree, ids) = blobs(3);

    store.bases.insert(ids[0], ids[1]);
    store.bases.insert(ids[1], ids[0]);
    store.bases.insert(ids[2], ids[2]);

    let plan = clone_plan(&store, commit, false);

    assert_eq!(
        plan.entries,
        [
            Entry {
                id: commit,
                base: None
            },
            Entry {
                id: tree,
                base: None
            },
            Entry {
                id: ids[1],
                base: None
            },
            Entry {
                id: ids[0],
                base: Some(ids[1])
            },
            Entry {
                id: ids[2],
                base: None
            },
        ]
    );
    assert_eq!(plan.deltas, 1);
}

#[test]
fn each_object_comes_after_the_bases_below_it_deepest_first() {
    let (mut store, commit, tree, ids) = blobs(3);

    // f000 on f002, f002 on f001.
    store.bases.insert(ids[0], ids[2]);
    store.bases.insert(ids[2], ids[1]);

    let plan = clone_plan(&store, commit, false);
    let order: Vec<ObjectId> = plan.entries.iter().map(|e| e.id).collect();

    assert_eq!(order, [commit, tree, ids[1], ids[2], ids[0]]);
}

/// `main` is C2 on C1; the client has C1. Each commit's tree holds one blob, B2 and B1; B2 is
/// stored as a delta of B1 and the commit C2 as one of `elsewhere`, stored nowhere.
fn on_the_client(elsewhere: ObjectId) -> (Store, [ObjectId; 2], [ObjectId; 2], [ObjectId; 2]) {
    let mut store = Store::default();
    let b = ["1", "2"].map(|d| store.blob(d));
    let t = b.map(|b| store.tree(&[("100644", "f", b)]));
    let c1 = store.commit(t[0], &[], 1);
    let c2 = store.commit(t[1], &[c1], 2);

    store.bases.insert(b[1], b[0]);
    store.bases.insert(c2, elsewhere);

    (store, [c1, c2], t, b)
}

#[test]
fn a_base_the_client_has_is_kept_in_a_thin_pack_alone_and_any_other_not_sent_never() {
    let elsewhere = ObjectId([0x42; 20]);
    let (store, c, t, b) = on_the_client(elsewhere);

    for thin in [false, true] {
        let selected = store.select(&[c[1]], &[c[0]], false).unwrap();

        assert!(selected.known.contains(&b[0]));

        let plan = store.plan(selected.select, thin).unwrap();
        let base = thin.then_some(b[0]);

        assert_eq!(
            plan.entries,
            [
                Entry {
                    id: c[1],
                    base: None
                },
                Entry {
                    id: t[1],
                    base: None
                },
                Entry { id: b[1], base },
            ],
            "{thin}"
        );
        assert_eq!(plan.deltas, usize::from(thin), "{thin}");
    }
}

#[test]
fn a_delta_on_a_base_the_client_has_is_the_first_link_of_its_chain() {
    // The known base, then 51 deltas each on the one before: the 51st is cut.
    let mut store = Store::default();
    let known = store.blob("known");
    let t1 = store.tree(&[("100644", "k", known)]);
    let c1 = store.commit(t1, &[], 1);
    let ids: Vec<ObjectId> = (0..51).map(|i| store.blob(&format!("d{i}"))).collect();
    let names: Vec<String> = (0..51).map(|i| format!("d{i:02}")).collect();
    let entries: Vec<(&str, &str, ObjectId)> = names
        .iter()
        .zip(&ids)
        .map(|(n, id)| ("100644", n.as_str(), *id))
        .collect();
    let t2 = store.tree(&entries);
    let c2 = store.commit(t2, &[c1], 2);

    store.bases.insert(ids[0], known);

    for i in 1..51 {
        store.bases.insert(ids[i], ids[i - 1]);
    }

    let selected = store.select(&[c2], &[c1], false).unwrap();
    let plan = store.plan(selected.select, true).unwrap();
    let depth = depths(&plan.entries);

    assert_eq!(depth[&ids[0]], 1);
    assert_eq!(depth[&ids[49]], 50);
    assert_eq!(depth[&ids[50]], 0);
    assert_eq!(plan.deltas, 50);
}

#[test]
fn bases_are_asked_in_the_selections_order_and_the_counts_wait_for_the_last_answer() {
    let (mut store, commit, tree, ids) = blobs(3);

    store.bases.insert(ids[2], ids[0]);

    let selected = store.select(&[commit], &[], false).unwrap();
    let mut plan = selected.select.plan(false).unwrap();

    assert_eq!(plan.step(2).unwrap(), PlanStep::Bases(&[commit, tree]));
    assert_eq!(plan.step(2).unwrap(), PlanStep::Bases(&[ids[0], ids[1]]));
    assert_eq!(plan.step(2).unwrap(), PlanStep::Bases(&[ids[2]]));
    assert_eq!(plan.step(2).unwrap(), PlanStep::Wait);
    assert_eq!(plan.objects(), Err(WalkError::Unfinished));

    for id in [commit, tree, ids[0], ids[1]] {
        plan.answer(id, None).unwrap();
    }

    assert_eq!(plan.deltas(), Err(WalkError::Unfinished));
    plan.answer(ids[2], Some(ids[0])).unwrap();
    assert_eq!((plan.objects(), plan.deltas()), (Ok(5), Ok(1)));
    assert_eq!(
        plan.step(3).unwrap(),
        PlanStep::Send(&[
            Entry {
                id: commit,
                base: None
            },
            Entry {
                id: tree,
                base: None
            },
            Entry {
                id: ids[0],
                base: None
            },
        ])
    );
    assert_eq!(
        plan.step(3).unwrap(),
        PlanStep::Send(&[
            Entry {
                id: ids[1],
                base: None
            },
            Entry {
                id: ids[2],
                base: Some(ids[0])
            },
        ])
    );
    assert_eq!(plan.step(3).unwrap(), PlanStep::Done);
    assert_eq!(plan.step(3).unwrap(), PlanStep::Done);
}

#[test]
fn an_answer_not_asked_for_or_given_twice_is_unasked_and_breaks_the_plan() {
    let (store, commit, tree, _) = blobs(1);
    let mut plan = store
        .select(&[commit], &[], false)
        .unwrap()
        .select
        .plan(false)
        .unwrap();

    assert_eq!(
        plan.answer(commit, None),
        Err(WalkError::Unasked { id: commit })
    );
    assert_eq!(plan.step(1), Err(WalkError::Broken));
    assert_eq!(plan.check_unbroken(), Err(WalkError::Broken));

    let mut plan = store
        .select(&[commit], &[], false)
        .unwrap()
        .select
        .plan(false)
        .unwrap();

    assert_eq!(plan.step(1).unwrap(), PlanStep::Bases(&[commit]));
    plan.answer(commit, None).unwrap();
    assert_eq!(
        plan.answer(commit, None),
        Err(WalkError::Unasked { id: commit })
    );
    assert_eq!(plan.answer(tree, None), Err(WalkError::Broken));
    assert_eq!(plan.objects(), Err(WalkError::Broken));
}

#[test]
fn a_plan_of_nothing_is_made_at_once() {
    let (store, commit, _, _) = blobs(0);
    let mut plan = store
        .select(&[commit], &[commit], false)
        .unwrap()
        .select
        .plan(true)
        .unwrap();

    assert_eq!((plan.objects(), plan.deltas()), (Ok(0), Ok(0)));
    assert_eq!(plan.step(400).unwrap(), PlanStep::Done);
}

#[test]
fn chains_of_any_length_cost_work_linear_in_the_objects() {
    let work = |n: usize| {
        let (mut store, commit, _, ids) = blobs(n);

        for i in 1..n {
            store.bases.insert(ids[i], ids[i - 1]);
        }

        let selected = store.select(&[commit], &[], false).unwrap();
        let before = selected.select.work();
        let mut plan = selected.select.plan(false).unwrap();

        store.plan_bases(&mut plan, 4096).unwrap();

        while plan.step(400).unwrap() != PlanStep::Done {}

        plan.work() - before
    };
    let [a, b, c] = [100, 200, 300].map(work);

    assert_eq!(c - b, b - a);
}

// A plan holds what it keeps of the selection (the ids, their places, what is sent) and a
// few bytes an object beside: less than the selection held as it walked its trees. So under
// a limit the selection fits, the plan fits too, at each of its stages (its records, the
// thin bases, the chains and the order, the entries handed out), and a limit too small is
// refused by the selection. Each of the plan's own allocations refused is out of memory:
// `crates/format-alloc-tests`.
#[test]
fn a_plan_made_from_a_selection_within_its_limit_stays_within_it_to_its_last_entry() {
    // The client has C1 and its blob K; C2 sends 60 blobs, a chain of deltas on K.
    let mut store = Store::default();
    let known = store.blob("known");
    let t1 = store.tree(&[("100644", "k", known)]);
    let c1 = store.commit(t1, &[], 1);
    let ids: Vec<ObjectId> = (0..60).map(|i| store.blob(&format!("d{i}"))).collect();
    let names: Vec<String> = (0..60).map(|i| format!("d{i:02}")).collect();
    let entries: Vec<(&str, &str, ObjectId)> = names
        .iter()
        .zip(&ids)
        .map(|(n, id)| ("100644", n.as_str(), *id))
        .collect();
    let t2 = store.tree(&entries);
    let c2 = store.commit(t2, &[c1], 2);

    store.bases.insert(ids[0], known);

    for i in 1..60 {
        store.bases.insert(ids[i], ids[i - 1]);
    }

    let whole = {
        let s = store.select(&[c2], &[c1], false).unwrap();

        store.plan(s.select, true).unwrap()
    };
    let mut stages = BTreeMap::new();

    for max_bytes in (0..40_000).step_by(16) {
        let limits = Limits { max_bytes };
        let stage = match store.select_with(&[c2], &[c1], false, 400, limits) {
            Err(e) => Err(("selection", e)),
            Ok(s) => match s.select.plan(true) {
                Err(e) => Err(("the plan's records", e)),
                Ok(mut plan) => match store.plan_bases(&mut plan, 4096) {
                    Err(e) => Err(("the bases, the chains and the order", e)),
                    Ok(_) => {
                        assert!(plan.bytes() <= max_bytes, "{max_bytes}");

                        let mut entries = Vec::new();
                        let sent = loop {
                            assert!(plan.bytes() <= max_bytes, "{max_bytes}");

                            match plan.step(400) {
                                Ok(PlanStep::Send(e)) => entries.extend_from_slice(e),
                                Ok(PlanStep::Done) => break Ok(entries),
                                Ok(step) => panic!("{step:?}"),
                                Err(e) => break Err(("the entries handed out", e)),
                            }
                        };

                        sent.map(|entries| assert_eq!(entries, whole.entries, "{max_bytes}"))
                    }
                },
            },
        };

        if let Err((at, e)) = stage {
            assert_eq!(e, WalkError::TooLarge { max: max_bytes }, "{at}");
            *stages.entry(at).or_insert(0) += 1;
        }
    }

    assert_eq!(stages.keys().copied().collect::<Vec<_>>(), ["selection"]);
}

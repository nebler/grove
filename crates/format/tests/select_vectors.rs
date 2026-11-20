//! The TypeScript's selections and plans, which `walk::Select` and `walk::Plan` must make
//! too, so the store can call the crate instead without a client seeing a change.
//!
//! `select-vectors.bin` is written by `packages/store/scripts/select-vectors.ts`: stores made
//! for each shape a selection must get right (an incremental fetch, a clone, include-tag with
//! tags of tags and of what is not sent, wanted tags of a tree, a blob and a tag, a gitlink, a
//! shared subtree, a criss-cross merge, commit times honest and lying, chains of 49, 50, 51 and
//! 120 deltas, a loop of deltas) and 60 seeded random ones (merges, shared subtrees, tags of
//! everything, times that lie, deltas on anything), each fetched as send.ts fetches:
//! `selectObjects`, `followTags` where include-tag is asked, then `planPack`. The script's head
//! says how each case is written. It needs no git, so it runs on 32 bits too.
//!
//! Each case is driven here as the store's driver will drive it, each ask answered with the
//! lookup it names, and a step's ids in the order of the ids, as SQLite returns the rows of an
//! `IN` over the objects' key, which is the order `d.objects` yields them. What is sent and what
//! the client has must be the TypeScript's as sets; and, so answered, what is sent is in the
//! TypeScript's order too, and so is the plan, entry for entry, with its count of deltas. And
//! the lookups the asks name are the TypeScript's, in its order, each of the same ids: `lookUp`
//! for a look or a level of trees, `lookUpOfType` for the border's commits and a level of tags,
//! `ancestors`, `refPages` and `deltaBases` (one call there, which it makes 4096 ids a query, as
//! the plan hands them out). The one difference: a level of include-tag's tags holds each id
//! once, where two tags naming one object put it in the TypeScript's twice.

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

use common::select::{Asked, Store};
use grove_format::object::{ObjectId, ObjectType};
use grove_format::walk::Entry;
use std::collections::BTreeSet;

const CASES: &[u8] = include_bytes!("select-vectors.bin");

/// The file, a field at a time.
struct Reader<'a>(&'a [u8]);

impl<'a> Reader<'a> {
    fn byte(&mut self) -> u8 {
        let (&b, rest) = self.0.split_first().unwrap();

        self.0 = rest;
        b
    }

    fn count(&mut self) -> usize {
        let (n, rest) = self.0.split_at(4);

        self.0 = rest;
        u32::from_le_bytes(n.try_into().unwrap()) as usize
    }

    fn bytes(&mut self) -> &'a [u8] {
        let n = self.count();
        let (b, rest) = self.0.split_at(n);

        self.0 = rest;
        b
    }

    fn id(&mut self) -> ObjectId {
        ObjectId::from_hex(self.bytes()).unwrap()
    }

    fn maybe_id(&mut self) -> Option<ObjectId> {
        let hex = self.bytes();

        (!hex.is_empty()).then(|| ObjectId::from_hex(hex).unwrap())
    }

    fn ids(&mut self) -> Vec<ObjectId> {
        (0..self.count()).map(|_| self.id()).collect()
    }
}

/// One case: its store, the fetch, and what the TypeScript made of it.
struct Case {
    what: String,
    store: Store,
    wants: Vec<ObjectId>,
    common: Vec<ObjectId>,
    include_tag: bool,
    thin: bool,
    selected: Vec<ObjectId>,
    known: Vec<ObjectId>,
    plan: Vec<Entry>,
    deltas: usize,
    lookups: Vec<(u8, Vec<ObjectId>)>,
}

fn cases() -> Vec<Case> {
    let mut r = Reader(CASES);
    let mut cases = Vec::new();

    while !r.0.is_empty() {
        let what = String::from_utf8(r.bytes().to_vec()).unwrap();
        let mut store = Store {
            by_id: true,
            ..Store::default()
        };

        for _ in 0..r.count() {
            let kind = [
                ObjectType::Commit,
                ObjectType::Tree,
                ObjectType::Blob,
                ObjectType::Tag,
            ][r.byte() as usize];

            store.put(kind, r.bytes().to_vec());
        }

        store.tag_refs = r.ids();

        for _ in 0..r.count() {
            let (id, base) = (r.id(), r.id());

            store.bases.insert(id, base);
        }

        let wants = r.ids();
        let common = r.ids();
        let (include_tag, thin) = (r.byte() == 1, r.byte() == 1);
        let selected = r.ids();
        let known = r.ids();
        let plan = (0..r.count())
            .map(|_| Entry {
                id: r.id(),
                base: r.maybe_id(),
            })
            .collect();
        let deltas = r.count();
        let lookups = (0..r.count()).map(|_| (r.byte(), r.ids())).collect();

        cases.push(Case {
            what,
            store,
            wants,
            common,
            include_tag,
            thin,
            selected,
            known,
            plan,
            deltas,
            lookups,
        });
    }

    cases
}

#[test]
fn the_file_holds_every_case_the_script_writes() {
    assert_eq!(cases().len(), 74);
}

#[test]
fn each_selection_sends_what_the_typescript_sends_and_finds_what_it_finds_the_client_has() {
    for c in cases() {
        let s = c
            .store
            .select(&c.wants, &c.common, c.include_tag)
            .unwrap_or_else(|e| panic!("{}: {e}", c.what));
        let sent: BTreeSet<ObjectId> = s.selected.iter().copied().collect();

        assert_eq!(
            sent,
            c.selected.iter().copied().collect::<BTreeSet<_>>(),
            "{}",
            c.what
        );
        assert_eq!(
            s.known,
            c.known.iter().copied().collect::<BTreeSet<_>>(),
            "{}",
            c.what
        );
        assert_eq!(s.selected, c.selected, "{}: the order", c.what);
    }
}

#[test]
fn each_plan_is_the_typescripts_entry_for_entry() {
    for c in cases() {
        let s = c.store.select(&c.wants, &c.common, c.include_tag).unwrap();
        let plan = c.store.plan(s.select, c.thin).unwrap();

        assert_eq!(plan.entries, c.plan, "{}", c.what);
        assert_eq!(
            (plan.objects, plan.deltas),
            (c.plan.len(), c.deltas),
            "{}",
            c.what
        );
    }
}

#[test]
fn each_selection_and_plan_ask_for_the_lookups_the_typescript_makes_in_its_order() {
    for c in cases() {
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
        assert_eq!(lookups, once_a_tag_level(&c.lookups), "{}", c.what);
    }
}

#[test]
fn the_one_difference_in_the_lookups_is_a_level_of_tags_that_names_an_id_twice() {
    let differ: Vec<String> = cases()
        .into_iter()
        .filter(|c| once_a_tag_level(&c.lookups) != c.lookups)
        .map(|c| c.what)
        .collect();

    assert_eq!(differ, ["seeded 22", "seeded 23"]);
}

/// The TypeScript's lookups with each level of include-tag's tags holding each id once, the
/// first time it comes: where two tags name one object, `followTags` puts it in the next level
/// twice, and the crate once. The same rows are read, each charged once.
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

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
        let mut plan: Vec<_> = (0..r.count())
            .map(|_| Entry {
                id: r.id(),
                base: r.maybe_id(),
                is_base: false,
            })
            .collect();
        let bases: BTreeSet<_> = plan.iter().filter_map(|entry| entry.base).collect();

        for entry in &mut plan {
            entry.is_base = bases.contains(&entry.id);
        }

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
fn the_fixture_holds_all_74_cases() {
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
fn each_plan_has_the_entries_and_counts_the_typescript_plan_had() {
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

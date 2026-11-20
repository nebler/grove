//! Drives `walk::Select` and its `walk::Plan` over a store the fuzzer's bytes choose: a pool
//! of eight ids, each missing or an object naming ids of the pool (a commit with a tree,
//! parents and a committer time that may be anything, a tree of entries of any mode, a tag of
//! any type, a blob), tag refs, stored deltas on anything, wants, common commits, include-tag and
//! thin. Answered as `db.ts` answers select.ts, a selection that finishes must hold what a
//! traversal kept here says, which follows what git follows:
//!
//! - it sends each object once, everything the wants reach and the common commits do not (an
//!   id reached as a file and named as a tree too is gone into), and
//!   nothing the wants (or, with include-tag, the tag refs) do not reach; with no common commit
//!   and no include-tag, exactly what the wants reach;
//! - what it finds the client has, the common commits reach;
//! - its plan sends each object selected once, each delta after its base in the pack or on a
//!   base the client has in a thin pack, no chain past 50, and as many deltas as it says.
//!
//! Or, as the first byte chooses, answers the bytes choose for what was handed out and for what
//! was not (bodies of any type and raw bytes, every kind of answer, pages at any time): none may
//! panic, a step hands out no more than it may and nothing still out, an answer for an id not
//! out is refused, and after any error every call is refused.
//!
//! This file may panic: a panic here is the fuzzer's finding.
#![no_main]

use grove_format::object::{Entry as TreeEntry, ObjectId, ObjectType, encode_tree};
use grove_format::walk::{
    Found, Limits, Page, PlanStep, Read, Select, SelectStep, WalkError,
};
use libfuzzer_sys::fuzz_target;
use std::collections::{BTreeMap, BTreeSet};

const POOL: usize = 8;
const NO_LIMIT: Limits = Limits {
    max_bytes: usize::MAX,
};

fn pool(n: u8) -> ObjectId {
    ObjectId([(n % POOL as u8) + 1; 20])
}

/// The ids of the pool whose bits are set in `mask`.
fn picked(mask: u8) -> Vec<ObjectId> {
    (0..POOL as u8)
        .filter(|i| mask & (1 << i) != 0)
        .map(pool)
        .collect()
}

/// The fuzzer's bytes, one at a time; zero once they run out.
struct Bytes<'a>(&'a [u8]);

impl<'a> Bytes<'a> {
    fn next(&mut self) -> u8 {
        let Some((&b, rest)) = self.0.split_first() else {
            return 0;
        };

        self.0 = rest;
        b
    }

    fn take(&mut self, n: usize) -> &'a [u8] {
        let (taken, rest) = self.0.split_at(n.min(self.0.len()));

        self.0 = rest;
        taken
    }
}

const MODES: [&[u8]; 8] = [
    b"40000", b"100644", b"160000", b"120000", b"040000", b"160644", b"100755", b"40000",
];
const TIMES: [&str; 6] = ["1700000000", "5", "", "-5", "99999999999999999999999", "x"];

/// An object of the pool the bytes choose, naming ids of the pool; none for a missing one.
fn object(bytes: &mut Bytes<'_>) -> Option<(ObjectType, Vec<u8>)> {
    let kind = bytes.next();
    let a = bytes.next();
    let b = bytes.next();

    match kind % 5 {
        0 => None,
        1 => {
            let mut text = format!("tree {}\n", pool(a));

            for p in picked(b) {
                text += &format!("parent {p}\n");
            }

            let time = TIMES[usize::from(a >> 3) % TIMES.len()];

            Some((
                ObjectType::Commit,
                format!("{text}author a <a> 1 +0000\ncommitter c <c> {time} +0000\n\nm\n")
                    .into_bytes(),
            ))
        }
        2 => {
            let ids = picked(a);
            let names: Vec<String> = (0..ids.len()).map(|i| format!("n{i}")).collect();
            let entries: Vec<TreeEntry<'_>> = ids
                .iter()
                .zip(&names)
                .enumerate()
                .map(|(i, (&id, name))| TreeEntry {
                    mode: MODES[(usize::from(b) + i) % MODES.len()],
                    name: name.as_bytes(),
                    id,
                })
                .collect();

            Some((ObjectType::Tree, encode_tree(&entries).unwrap()))
        }
        3 => {
            let kind = ["commit", "tree", "blob", "tag"][usize::from(b % 4)];

            Some((
                ObjectType::Tag,
                format!("object {}\ntype {kind}\n\n", pool(a)).into_bytes(),
            ))
        }
        _ => Some((ObjectType::Blob, vec![a])),
    }
}

/// A store the bytes choose.
struct Store {
    objects: BTreeMap<ObjectId, (ObjectType, Vec<u8>)>,
    tag_refs: Vec<ObjectId>,
    bases: BTreeMap<ObjectId, ObjectId>,
}

impl Store {
    fn new(bytes: &mut Bytes<'_>) -> Self {
        let mut objects = BTreeMap::new();

        for i in 0..POOL as u8 {
            if let Some(o) = object(bytes) {
                objects.insert(pool(i), o);
            }
        }

        let tag_refs = picked(bytes.next());
        let mut bases = BTreeMap::new();

        for i in 0..POOL as u8 {
            let b = bytes.next();

            if b & 1 != 0 {
                bases.insert(pool(i), pool(b >> 1));
            }
        }

        Self {
            objects,
            tag_refs,
            bases,
        }
    }

    /// What the lookup a step names finds of `id`.
    fn found(&self, step: Ask, id: &ObjectId) -> Found<'_> {
        let Some((kind, body)) = self.objects.get(id) else {
            return Found::Missing;
        };

        match (step, kind) {
            (Ask::Look, ObjectType::Commit) | (Ask::Commits, ObjectType::Commit) => {
                Found::Body(Read::Commit, body)
            }
            (Ask::Look, ObjectType::Tag) | (Ask::Tags, ObjectType::Tag) => {
                Found::Body(Read::Tag, body)
            }
            (Ask::Look, ObjectType::Tree | ObjectType::Blob) => Found::Unread(*kind),
            (Ask::Trees, ObjectType::Tree) => Found::Body(Read::Tree, body),
            (Ask::Trees, ObjectType::Commit) => Found::Body(Read::Commit, body),
            (Ask::Trees, ObjectType::Tag) => Found::Body(Read::Tag, body),
            (Ask::Trees, ObjectType::Blob) => Found::Unread(ObjectType::Blob),
            (Ask::Commits | Ask::Tags, _) => Found::Missing,
        }
    }

    /// The parents the commit `id` names, as the parents index has them.
    fn parents(&self, id: &ObjectId) -> Vec<ObjectId> {
        match self.objects.get(id) {
            Some((ObjectType::Commit, body)) => std::str::from_utf8(body)
                .unwrap()
                .lines()
                .skip(1)
                .map_while(|l| l.strip_prefix("parent "))
                .filter_map(|h| ObjectId::from_hex(h.as_bytes()))
                .collect(),
            _ => Vec::new(),
        }
    }

    /// `d.ancestors`: `ids`, then the parents of each, breadth first, each once.
    fn ancestors(&self, ids: &[ObjectId]) -> Vec<ObjectId> {
        let mut seen = BTreeSet::new();
        let mut out = Vec::new();
        let mut queue: std::collections::VecDeque<ObjectId> = ids.iter().copied().collect();

        while let Some(id) = queue.pop_front() {
            if seen.insert(id) {
                out.push(id);
                queue.extend(self.parents(&id));
            }
        }

        out
    }

    /// What git's walk reaches from `ids`: a commit's tree and parents, a tag's object, a
    /// tree's entries by their modes (a directory gone into, a gitlink passed over, any other
    /// reached and not gone into), each object as it is stored; and the ids trees name both as
    /// files and as trees (a commit's tree and a tag's tree count as trees), which git refuses.
    /// Reached and gone into are kept apart: an id reached first as a file is still gone into
    /// when something names it as a tree.
    fn reach(&self, ids: &[ObjectId]) -> (BTreeSet<ObjectId>, bool) {
        let mut reached = BTreeSet::new();
        let mut expanded = BTreeSet::new();
        let mut as_file = BTreeSet::new();
        let mut as_tree = BTreeSet::new();
        let mut stack: Vec<ObjectId> = ids.to_vec();

        while let Some(id) = stack.pop() {
            reached.insert(id);

            if !expanded.insert(id) {
                continue;
            }

            match self.objects.get(&id) {
                None | Some((ObjectType::Blob, _)) => {}
                Some((ObjectType::Commit, body)) => {
                    let tree = ObjectId::from_hex(&body[5..45]);

                    as_tree.extend(tree);
                    stack.extend(tree);
                    stack.extend(self.parents(&id));
                }
                Some((ObjectType::Tag, body)) => {
                    let target = ObjectId::from_hex(&body[7..47]);

                    if let Some(t) = target.filter(|t| {
                        matches!(self.objects.get(t), Some((ObjectType::Tree, _)))
                    }) {
                        as_tree.insert(t);
                    }

                    stack.extend(target);
                }
                Some((ObjectType::Tree, body)) => {
                    // A tree that cannot be read is refused by the selection, which then says
                    // nothing to judge.
                    for e in grove_format::object::entries(body).map_while(Result::ok) {
                        match e.mode {
                            b"160000" => {}
                            b"40000" | b"040000" => {
                                as_tree.insert(e.id);
                                stack.push(e.id);
                            }
                            _ => {
                                as_file.insert(e.id);
                                reached.insert(e.id);
                            }
                        }
                    }
                }
            }
        }

        let mixed = as_file.intersection(&as_tree).next().is_some();

        (reached, mixed)
    }
}

/// A lookup a step names.
#[derive(Clone, Copy)]
enum Ask {
    Look,
    Commits,
    Trees,
    Tags,
}

fuzz_target!(|data: &[u8]| {
    let mut bytes = Bytes(data);
    let head = bytes.next();

    if head & 1 != 0 {
        return hostile(&mut bytes);
    }

    let store = Store::new(&mut bytes);
    let wants = picked(bytes.next());
    let common: Vec<ObjectId> = picked(bytes.next())
        .into_iter()
        .filter(|c| matches!(store.objects.get(c), Some((ObjectType::Commit, _))))
        .collect();
    let include_tag = head & 2 != 0;
    let thin = head & 4 != 0;
    let max_ids = usize::from(bytes.next() % 4);
    let Ok(mut select) = Select::new(&wants, &common, include_tag, NO_LIMIT) else {
        panic!("no limit, and refused");
    };

    for _ in 0..4096 {
        let (ask, ids) = match select.step(max_ids) {
            Err(_) => return,
            Ok(SelectStep::Done) => break,
            Ok(SelectStep::Wait) => panic!("a wait with every id answered"),
            Ok(SelectStep::Expand(ids)) => {
                let ids = store.ancestors(ids);

                select.page(Page::Last(&ids)).unwrap();
                continue;
            }
            Ok(SelectStep::TagRefs) => {
                for page in store.tag_refs.chunks(3) {
                    select.page(Page::More(page)).unwrap();
                }

                select.page(Page::Last(&[])).unwrap();
                continue;
            }
            Ok(SelectStep::Look(ids)) => (Ask::Look, ids.to_vec()),
            Ok(SelectStep::Commits(ids)) => (Ask::Commits, ids.to_vec()),
            Ok(SelectStep::Trees(ids)) => (Ask::Trees, ids.to_vec()),
            Ok(SelectStep::Tags(ids)) => (Ask::Tags, ids.to_vec()),
        };

        assert!(!ids.is_empty() && ids.len() <= max_ids.max(1));

        for id in ids {
            if select.answer(id, store.found(ask, &id)).is_err() {
                return;
            }
        }
    }

    let selected = select.selected().expect("a selection that ran out of steps").to_vec();
    let known: BTreeSet<ObjectId> = select.known().unwrap().collect();
    let sent: BTreeSet<ObjectId> = selected.iter().copied().collect();
    let (all, mixed) = store.reach(&wants);
    let (had, _) = store.reach(&common);
    let needed: BTreeSet<ObjectId> = all.difference(&had).copied().collect();
    let (tagged, _) = store.reach(&store.tag_refs);

    assert_eq!(sent.len(), selected.len(), "an object sent twice");
    assert!(needed.is_subset(&sent), "left out {:?}", needed.difference(&sent));
    assert!(
        sent.iter().all(|id| all.contains(id) || (include_tag && tagged.contains(id))),
        "sent what nothing wanted reaches"
    );
    assert!(known.is_subset(&had), "known what the client lacks");

    // A clone reads every tree the wants reach, so one named both ways is refused.
    if common.is_empty() && !include_tag {
        assert!(!mixed, "an id named as a file and as a tree, and not refused");
        assert_eq!(sent, all);
    }

    let mut plan = select.plan(thin).unwrap();

    while plan.objects().is_err() {
        let ids = match plan.step(usize::from(bytes.next() % 5)).unwrap() {
            PlanStep::Bases(ids) => ids.to_vec(),
            PlanStep::Wait => panic!("a plan waiting with every base answered"),
            PlanStep::Send(_) | PlanStep::Done => panic!("a plan sending before its bases"),
        };

        for id in ids {
            plan.answer(id, store.bases.get(&id).copied()).unwrap();
        }
    }

    let (objects, deltas) = (plan.objects().unwrap(), plan.deltas().unwrap());
    let mut placed: BTreeMap<ObjectId, usize> = BTreeMap::new();
    let mut entries = 0;

    while let PlanStep::Send(slice) = plan.step(3).unwrap() {
        for e in slice {
            let depth = match e.base {
                None => 0,
                Some(b) if placed.contains_key(&b) => placed[&b] + 1,
                Some(b) => {
                    assert!(thin && known.contains(&b) && !sent.contains(&b), "base {b}");
                    1
                }
            };

            assert!(depth <= 50);
            assert_eq!(store.bases.get(&e.id).filter(|_| e.base.is_some()), e.base.as_ref());
            assert!(placed.insert(e.id, depth).is_none(), "{} twice", e.id);
            entries += usize::from(e.base.is_some());
        }
    }

    assert_eq!(placed.keys().copied().collect::<BTreeSet<_>>(), sent);
    assert_eq!((objects, deltas), (sent.len(), entries));
});

/// Answers, pages and steps as the bytes choose, for ids out and not.
fn hostile(bytes: &mut Bytes<'_>) {
    let head = bytes.next();
    let max_bytes = if head & 1 == 0 {
        usize::MAX
    } else {
        usize::from(bytes.next()) * 64
    };
    let Ok(mut select) = Select::new(
        &picked(bytes.next()),
        &picked(bytes.next()),
        head & 2 != 0,
        Limits { max_bytes },
    ) else {
        return;
    };
    let mut out: BTreeSet<ObjectId> = BTreeSet::new();
    let mut broken = false;

    for _ in 0..256 {
        let action = bytes.next();
        let result = match action % 4 {
            0 | 1 => {
                let max_ids = usize::from(bytes.next() % 4);

                match select.step(max_ids) {
                    Ok(
                        SelectStep::Look(ids)
                        | SelectStep::Commits(ids)
                        | SelectStep::Trees(ids)
                        | SelectStep::Tags(ids),
                    ) => {
                        assert!(!ids.is_empty() && ids.len() <= max_ids.max(1));

                        for id in ids {
                            assert!(out.insert(*id), "{id} handed out while out");
                        }

                        Ok(())
                    }
                    // A wait may also be for an expansion's or the tag refs' last page.
                    Ok(
                        SelectStep::Wait
                        | SelectStep::Expand(_)
                        | SelectStep::TagRefs
                        | SelectStep::Done,
                    ) => Ok(()),
                    Err(e) => Err(e),
                }
            }
            2 => {
                let choice = bytes.next();
                let id = if choice & 0x80 == 0 && !out.is_empty() {
                    *out.iter().nth(usize::from(choice) % out.len()).unwrap()
                } else {
                    pool(choice)
                };
                let kind = bytes.next();
                let made = object(bytes);
                let raw = bytes.take(usize::from(kind) % 32);
                let body = match &made {
                    Some((_, body)) if kind & 0x40 == 0 => body.as_slice(),
                    _ => raw,
                };
                let read = [Read::Commit, Read::Tree, Read::Tag][usize::from(kind >> 3) % 3];
                let found = match kind % 6 {
                    0 => Found::Missing,
                    1 => Found::Spent,
                    2 => Found::Whole(ObjectType::Commit),
                    3 => Found::Unread([ObjectType::Tree, ObjectType::Blob, ObjectType::Commit][usize::from(kind >> 4) % 3]),
                    _ => Found::Body(read, body),
                };
                let was_out = out.remove(&id);
                let answered = select.answer(id, found);

                if !was_out && !broken {
                    assert_eq!(answered, Err(WalkError::Unasked { id }));
                }

                answered
            }
            _ => {
                let ids = picked(bytes.next());
                let page = if action & 0x10 == 0 {
                    Page::More(&ids)
                } else {
                    Page::Last(&ids)
                };

                select.page(page)
            }
        };

        if broken {
            assert!(result.is_err(), "a call on a broken selection");
            assert_eq!(select.check_unbroken(), Err(WalkError::Broken));
        }

        // A page asked for none, or an answer, may fail; any failure breaks the selection.
        if result.is_err() {
            broken = true;
            assert_eq!(select.step(1), Err(WalkError::Broken));
            assert_eq!(select.selected(), Err(WalkError::Broken));
        }
    }
}

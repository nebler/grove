//! Drives `walk::Reach` with answers the fuzzer's bytes choose: over a pool of eight ids, which
//! ids are targets and refs, how many a step may take, which id handed out is answered next
//! and with what (missing, whole, unread, spent, a commit, tag or tree naming ids of the pool,
//! or raw bytes as a body), and answers for ids it may not have handed out. None may panic,
//! and what it does must hold, checked against a record kept here:
//!
//! - an id is handed out once at most, and never more at a time than the step allowed;
//! - an answer for an id not out is refused as unasked, and one for an id out is not;
//! - after any error the walk is broken: a step, an answer and `reached` are refused;
//! - once done, every id handed out is reached; before, `reached` and `ids` are refused;
//! - once done, `ids` lists the ids reached in id order, those handed out as asked for and
//!   the rest as only met;
//! - over everything, once done, every id a body read names to be followed (a commit's tree
//!   and parents, a tag's object, a tree's directory) was handed out, even one met before as
//!   a file;
//! - the walk ends within the steps the input allows: a step that waits has ids out.
//!
//! This file may panic: a panic here is the fuzzer's finding.
#![no_main]

use grove_format::object::{Entry, ObjectId, ObjectType, encode_tree};
use grove_format::walk::{Ask, Found, Limits, Reach, Read, Scope, Seen, WalkError};
use libfuzzer_sys::fuzz_target;
use std::collections::BTreeSet;

const POOL: usize = 8;

fn pool(n: u8) -> ObjectId {
    ObjectId([(n % POOL as u8) + 1; 20])
}

/// The ids of the pool whose bits are set in `mask`.
fn picked(mask: u8) -> Vec<ObjectId> {
    (0..POOL as u8).filter(|i| mask & (1 << i) != 0).map(pool).collect()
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

/// The ids `body` makes of `kind` and `mask` names to be followed; none for raw bytes, whose
/// names are not known here.
fn followed(kind: u8, mask: u8) -> Vec<ObjectId> {
    match kind % 4 {
        0 => [pool(mask)].into_iter().chain(picked(mask)).collect(),
        1 => vec![pool(mask >> 2)],
        2 => picked(mask).into_iter().step_by(4).collect(),
        _ => Vec::new(),
    }
}

/// A body that names ids of the pool, as `kind` and `mask` say; the read type to answer it as.
fn body(kind: u8, mask: u8, raw: &[u8]) -> (Read, Vec<u8>) {
    let ids = picked(mask);

    match kind % 4 {
        0 => {
            let mut text = format!("tree {}\n", pool(mask));

            for p in &ids {
                text += &format!("parent {p}\n");
            }

            (Read::Commit, text.into_bytes())
        }
        1 => {
            let kind = ["commit", "tree", "blob", "tag"][usize::from(mask % 4)];

            (Read::Tag, format!("object {}\ntype {kind}\n\n", pool(mask >> 2)).into_bytes())
        }
        2 => {
            let names: Vec<String> = (0..ids.len()).map(|i| format!("n{i}")).collect();
            let entries: Vec<Entry<'_>> = ids
                .iter()
                .zip(&names)
                .enumerate()
                .map(|(i, (&id, name))| Entry {
                    // Every fourth a directory (`followed`); among the rest, modes git does
                    // not write, which are met as files.
                    mode: [
                        &b"40000"[..],
                        b"100644",
                        b"160000",
                        b"120000",
                        b"040000",
                        b"160644",
                        b"140000",
                        b"100755",
                    ][i % 8],
                    name: name.as_bytes(),
                    id,
                })
                .collect();

            (Read::Tree, encode_tree(&entries).unwrap())
        }
        _ => ([Read::Commit, Read::Tree, Read::Tag][usize::from(mask % 3)], raw.to_vec()),
    }
}

fuzz_target!(|data: &[u8]| {
    let mut bytes = Bytes(data);
    let head = bytes.next();
    let scope = if head & 1 == 0 { Scope::History } else { Scope::Everything };
    let targets = picked(bytes.next());
    let max_bytes = if head & 2 == 0 { usize::MAX } else { usize::from(bytes.next()) * 64 };
    let Ok(mut reach) = Reach::new(&targets, scope, Limits { max_bytes }) else {
        return;
    };
    let tips = picked(bytes.next());

    if reach.tips(&tips).is_err() {
        return broken(&mut reach);
    }

    let mut handed: BTreeSet<ObjectId> = BTreeSet::new();
    let mut out: Vec<ObjectId> = Vec::new();
    let mut follow: BTreeSet<ObjectId> = BTreeSet::new();
    let mut done = false;

    'walk: for _ in 0..256 {
        let max_ids = usize::from(bytes.next() % 4);

        match reach.step(max_ids) {
            Ok(Ask::Look(ids)) => {
                assert!(!ids.is_empty() && ids.len() <= max_ids.max(1));

                for id in ids {
                    assert!(handed.insert(*id), "{id} handed out twice");
                    out.push(*id);
                }
            }
            Ok(Ask::Wait) => assert!(!out.is_empty(), "a wait with nothing out"),
            Ok(Ask::Done) => {
                done = true;
                break;
            }
            Err(_) => return broken(&mut reach),
        }

        // Answer some of what is out, and now and then an id that may not be.
        for _ in 0..bytes.next() % 4 {
            let choice = bytes.next();
            let (id, asked) = if choice & 0x80 != 0 || out.is_empty() {
                let id = pool(choice);

                (id, out.contains(&id))
            } else {
                (out[usize::from(choice) % out.len()], true)
            };
            let kind = bytes.next();
            let mask = bytes.next();
            let raw = bytes.take(usize::from(mask) % 64);
            let (read, made) = body(kind, mask, raw);
            let found = match kind % 8 {
                0 => Found::Missing,
                1 => Found::Whole(ObjectType::Commit),
                2 => Found::Unread(ObjectType::Blob),
                3 => Found::Spent,
                _ => Found::Body(read, &made),
            };

            match reach.answer(id, found) {
                Ok(()) => {
                    assert!(asked, "{id} answered though not out");

                    if matches!(found, Found::Body(..)) {
                        follow.extend(followed(kind, mask));
                    }
                }
                Err(WalkError::Unasked { id: e }) => {
                    assert!(!asked && e == id, "{id} refused though out");
                    return broken(&mut reach);
                }
                Err(_) => return broken(&mut reach),
            }

            out.retain(|o| *o != id);
        }

        // Unanswered, the walk would wait for ever: the input has run out.
        if bytes.0.is_empty() {
            break 'walk;
        }
    }

    for id in &handed {
        match reach.reached(id) {
            Ok(reached) => assert!(done && reached, "{id} handed out and not reached"),
            Err(e) => assert!(!done && e == WalkError::Unfinished, "{id}: {e:?}"),
        }
    }

    let ids: Vec<(ObjectId, Seen)> = match reach.ids() {
        Ok(ids) => ids.collect(),
        Err(e) => {
            assert!(!done && e == WalkError::Unfinished, "ids: {e:?}");
            return;
        }
    };

    assert!(done, "ids before the walk was done");
    assert!(ids.windows(2).all(|w| w[0].0 < w[1].0), "ids out of order");

    for &(id, seen) in &ids {
        assert_eq!(reach.reached(&id), Ok(true), "{id} listed and not reached");
        assert_eq!(seen == Seen::Asked, handed.contains(&id), "{id}: {seen:?}");
        assert_eq!(reach.seen(&id), Ok(Some(seen)), "{id}: listed {seen:?}");
    }

    for id in (0..POOL as u8).map(pool) {
        assert_eq!(
            reach.reached(&id),
            Ok(ids.iter().any(|(i, _)| *i == id)),
            "{id} reached and not listed"
        );
    }

    if scope == Scope::Everything {
        for id in &follow {
            assert!(handed.contains(id), "{id} named to be followed and never handed out");
        }
    }
});

/// Checks that a walk that returned an error is broken for good.
fn broken(reach: &mut Reach) {
    let id = pool(0);

    assert_eq!(reach.step(1).err(), Some(WalkError::Broken));
    assert_eq!(reach.answer(id, Found::Missing), Err(WalkError::Broken));
    assert_eq!(reach.tips(&[id]), Err(WalkError::Broken));
    assert_eq!(reach.reached(&id), Err(WalkError::Broken));
    assert_eq!(reach.ids().err(), Some(WalkError::Broken));
    assert_eq!(reach.seen(&id), Err(WalkError::Broken));
}

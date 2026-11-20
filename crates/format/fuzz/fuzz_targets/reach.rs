//! Drives `walk::Reach` with answers the fuzzer's bytes choose: over a pool of eight ids, which
//! ids are targets and refs, how many a step may take, which id handed out is answered next
//! and with what (missing, whole, unread, spent, a commit, tag or tree naming ids of the pool,
//! or raw bytes as a body), and answers for ids it may not have handed out. None may panic,
//! and what it does must hold, checked against a record kept here:
//!
//! - an id is handed out once at most, and never more at a time than the step allowed;
//! - an answer for an id not out is refused as unasked, and one for an id out is not;
//! - every id handed out is reached;
//! - the walk ends within the steps the input allows: a step that waits has ids out.
//!
//! This file may panic: a panic here is the fuzzer's finding.
#![no_main]

use grove_format::object::{Entry, ObjectId, ObjectType, encode_tree};
use grove_format::walk::{Ask, Found, Limits, Reach, Read, Scope, WalkError};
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
                    mode: [&b"40000"[..], b"100644", b"160000", b"120000"][i % 4],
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
        return;
    }

    let mut handed: BTreeSet<ObjectId> = BTreeSet::new();
    let mut out: Vec<ObjectId> = Vec::new();

    for _ in 0..256 {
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
            Ok(Ask::Done) => break,
            Err(_) => return,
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
                Ok(()) => assert!(asked, "{id} answered though not out"),
                Err(WalkError::Unasked { id: e }) => {
                    assert!(!asked && e == id, "{id} refused though out");
                    continue;
                }
                Err(_) => return,
            }

            out.retain(|o| *o != id);
        }

        // Unanswered, the walk would wait for ever: the input has run out.
        if bytes.0.is_empty() {
            break;
        }
    }

    for id in &handed {
        assert!(reach.reached(id), "{id} handed out and not reached");
    }
});

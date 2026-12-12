#![no_main]

use grove_format::object::{Entry, ObjectId, ObjectType, encode_tree};
use grove_format::walk::{Ask, Found, Limits, Reach, Read, Scope, Seen, Verdict, WalkError};
use libfuzzer_sys::fuzz_target;
use std::collections::BTreeSet;

const POOL: usize = 8;

fn pool(n: u8) -> ObjectId {
    ObjectId([(n % POOL as u8) + 1; 20])
}

fn picked(mask: u8) -> Vec<ObjectId> {
    (0..POOL as u8)
        .filter(|i| mask & (1 << i) != 0)
        .map(pool)
        .collect()
}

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

fn followed(kind: u8, mask: u8) -> Vec<ObjectId> {
    match kind % 4 {
        0 => [pool(mask)].into_iter().chain(picked(mask)).collect(),
        1 => vec![pool(mask >> 2)],
        2 => picked(mask).into_iter().step_by(4).collect(),
        _ => Vec::new(),
    }
}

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

            (
                Read::Tag,
                format!("object {}\ntype {kind}\n\n", pool(mask >> 2)).into_bytes(),
            )
        }
        2 => {
            let names: Vec<String> = (0..ids.len()).map(|i| format!("n{i}")).collect();
            let entries: Vec<Entry<'_>> = ids
                .iter()
                .zip(&names)
                .enumerate()
                .map(|(i, (&id, name))| Entry {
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
        _ => (
            [Read::Commit, Read::Tree, Read::Tag][usize::from(mask % 3)],
            raw.to_vec(),
        ),
    }
}

fuzz_target!(|data: &[u8]| {
    let mut bytes = Bytes(data);
    let head = bytes.next();

    if head & 4 != 0 {
        return marked(&mut bytes);
    }
    let scope = if head & 1 == 0 {
        Scope::History
    } else {
        Scope::Everything
    };
    let targets = picked(bytes.next());
    let max_bytes = if head & 2 == 0 {
        usize::MAX
    } else {
        usize::from(bytes.next()) * 64
    };
    let limits = Limits { max_bytes };
    let mut reach = match scope {
        Scope::History => match Reach::history(&targets, limits) {
            Ok(reach) => reach,
            Err(_) => return,
        },
        Scope::Everything => Reach::everything(limits),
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
            assert!(
                handed.contains(id),
                "{id} named to be followed and never handed out"
            );
        }
    }
});

fn broken(reach: &mut Reach) {
    let id = pool(0);

    assert_eq!(reach.step(1).err(), Some(WalkError::Broken));
    assert_eq!(reach.answer(id, Found::Missing), Err(WalkError::Broken));
    assert_eq!(reach.tips(&[id]), Err(WalkError::Broken));
    assert_eq!(reach.reached(&id), Err(WalkError::Broken));
    assert_eq!(reach.ids().err(), Some(WalkError::Broken));
    assert_eq!(reach.seen(&id), Err(WalkError::Broken));
}

fn stored(kind: u8) -> Option<ObjectType> {
    match kind % 5 {
        0 => None,
        1 => Some(ObjectType::Blob),
        2 => Some(ObjectType::Commit),
        3 => Some(ObjectType::Tree),
        _ => Some(ObjectType::Tag),
    }
}

fn names_of(kind: ObjectType, mask: u8) -> (Vec<ObjectId>, Vec<ObjectId>) {
    match kind {
        ObjectType::Blob => (Vec::new(), Vec::new()),
        ObjectType::Commit => (followed(0, mask), Vec::new()),
        ObjectType::Tag => (followed(1, mask), Vec::new()),
        ObjectType::Tree => {
            let ids = picked(mask);
            let follow = ids.iter().step_by(4).copied().collect();
            let meet = ids
                .iter()
                .enumerate()
                .filter(|(i, _)| ![0, 2, 4].contains(&(i % 8)))
                .map(|(_, id)| *id)
                .collect();

            (follow, meet)
        }
    }
}

fn marked(bytes: &mut Bytes<'_>) {
    let mut store: Vec<Option<(ObjectType, u8, Read, Vec<u8>)>> = Vec::new();

    for _ in 0..POOL {
        let kind = bytes.next();
        let mask = bytes.next();

        store.push(stored(kind).map(|t| {
            let made = match t {
                ObjectType::Commit => body(0, mask, &[]),
                ObjectType::Tag => body(1, mask, &[]),
                ObjectType::Tree | ObjectType::Blob => body(2, mask, &[]),
            };

            (t, mask, made.0, made.1)
        }));
    }

    let at = |id: &ObjectId| usize::from(id.0[0] - 1);
    let refs = picked(bytes.next());
    let mut reach = Reach::everything(Limits {
        max_bytes: usize::MAX,
    });

    reach.tips(&refs).unwrap();

    loop {
        let max_ids = usize::from(bytes.next() % 4);
        let ids = match reach.step(max_ids).unwrap() {
            Ask::Look(ids) => ids.to_vec(),
            Ask::Wait => panic!("a wait with every id answered"),
            Ask::Done => break,
        };

        for id in ids {
            let found = match &store[at(&id)] {
                None => Found::Missing,
                Some((ObjectType::Blob, ..)) => Found::Unread(ObjectType::Blob),
                Some((_, _, read, made)) => Found::Body(*read, made),
            };

            reach.answer(id, found).unwrap();
        }
    }

    let mut follow: BTreeSet<ObjectId> = refs.iter().copied().collect();
    let mut met: BTreeSet<ObjectId> = BTreeSet::new();
    let mut queue = refs.clone();

    while let Some(id) = queue.pop() {
        let Some((kind, mask, ..)) = &store[at(&id)] else {
            continue;
        };
        let (next, files) = names_of(*kind, *mask);

        met.extend(files);

        for n in next {
            if follow.insert(n) {
                queue.push(n);
            }
        }
    }

    for (i, object) in store.iter().enumerate() {
        let Some((kind, ..)) = object else { continue };
        let id = pool(i as u8);
        let verdict = reach.mark(&id, *kind);

        if follow.contains(&id) || (met.contains(&id) && *kind == ObjectType::Blob) {
            assert_eq!(verdict, Ok(Verdict::Live), "{id}, a {kind:?}");
        } else if met.contains(&id) {
            assert_eq!(
                verdict,
                Err(WalkError::Unfollowed { id, kind: *kind }),
                "{id}"
            );
        } else {
            assert_eq!(verdict, Ok(Verdict::Dead), "{id}, a {kind:?}");
        }
    }
}

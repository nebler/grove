#![no_main]

use grove_format::fsck::{self, Special};
use grove_format::object::{Entry, ObjectId, ObjectType, encode_tree};
use grove_format::walk::{Check, CheckStep, Found, Keep, Limits, Read, SpecialFound, WalkError};
use libfuzzer_sys::fuzz_target;
use std::collections::{BTreeMap, BTreeSet};

const POOL: u8 = 8;

fn pool(n: u8) -> ObjectId {
    ObjectId([(n % POOL) + 1; 20])
}

const ABSENT: ObjectId = ObjectId([0xee; 20]);

struct Bytes<'a>(&'a [u8]);

impl Bytes<'_> {
    fn next(&mut self) -> u8 {
        let Some((&b, rest)) = self.0.split_first() else {
            return 0;
        };

        self.0 = rest;
        b
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum At {
    Pushed,
    Quarantined,
    Out,
}

struct Object {
    kind: ObjectType,
    body: Vec<u8>,
    at: At,
    names: Vec<(ObjectId, ObjectType)>,
    specials: Vec<(ObjectId, Special)>,
}

const TYPES: [ObjectType; 4] = [
    ObjectType::Commit,
    ObjectType::Tree,
    ObjectType::Blob,
    ObjectType::Tag,
];

const BLOBS: [&[u8]; 5] = [
    b"x\n",
    b"[submodule \"lib\"]\n\tpath = lib\n\turl = https://h/lib\n",
    b"[submodule \"lib\"]\n\tpath = lib\n\turl = -x\n",
    b"[submodule \"..\"]\n\tpath = lib\n",
    b"*.c text\n",
];

fn named(own: u8, mask: u8, any: bool) -> Vec<ObjectId> {
    (0..POOL)
        .filter(|&i| mask & (1 << i) != 0 && (any || i > own))
        .map(pool)
        .collect()
}

fn object(n: u8, b: &mut Bytes<'_>, any: bool) -> Option<Object> {
    let kind = b.next();
    let at = [At::Pushed, At::Pushed, At::Quarantined, At::Out][usize::from(b.next() % 4)];
    let mask = b.next();
    let ids = named(n, mask, any);
    let made = |kind, body, names, specials| Object {
        kind,
        body,
        at,
        names,
        specials,
    };

    Some(match kind % 8 {
        0 | 1 => return None,
        2 => made(
            ObjectType::Blob,
            BLOBS[usize::from(mask % 5)].to_vec(),
            Vec::new(),
            Vec::new(),
        ),
        3 | 4 => {
            let mut entries = Vec::new();
            let mut names = Vec::new();
            let mut specials = Vec::new();
            let mut taken = BTreeSet::new();

            for (i, &id) in ids.iter().enumerate() {
                let how = b.next();
                let mode: &[u8] =
                    [&b"100644"[..], b"40000", b"120000", b"160000"][usize::from(how % 4)];
                let name: Vec<u8> = match how >> 2 & 3 {
                    0 if taken.insert(".gitmodules") => b".gitmodules".to_vec(),
                    1 if taken.insert(".gitattributes") => b".gitattributes".to_vec(),
                    _ => format!("n{i}").into_bytes(),
                };

                entries.push((mode, name, id));
            }

            let tree: Vec<Entry<'_>> = entries
                .iter()
                .map(|(mode, name, id)| Entry {
                    mode,
                    name,
                    id: *id,
                })
                .collect();
            let body = encode_tree(&tree).unwrap();

            for e in grove_format::object::entries(&body) {
                let e = e.unwrap();
                let file = e.mode == b"100644";

                match e.mode {
                    b"40000" => names.push((e.id, ObjectType::Tree)),
                    b"160000" => {}
                    _ => names.push((e.id, ObjectType::Blob)),
                }

                match e.name {
                    b".gitmodules" if file => specials.push((e.id, Special::Gitmodules)),
                    b".gitattributes" if file => specials.push((e.id, Special::Gitattributes)),
                    _ => {}
                }
            }

            made(ObjectType::Tree, body, names, specials)
        }
        5 => {
            let tree = ids.first().copied().unwrap_or(ABSENT);
            let mut text = format!("tree {tree}\n");
            let mut names = vec![(tree, ObjectType::Tree)];

            for &p in ids.iter().skip(1) {
                text += &format!("parent {p}\n");
                names.push((p, ObjectType::Commit));
            }

            text += "author a <a> 1 +0000\ncommitter a <a> 1 +0000\n\nm\n";
            made(ObjectType::Commit, text.into_bytes(), names, Vec::new())
        }
        6 => {
            let object = ids.first().copied().unwrap_or(ABSENT);
            let says = TYPES[usize::from(b.next() % 4)];
            let text = format!(
                "object {object}\ntype {}\ntag v\ntagger a <a> 1 +0000\n\nm\n",
                says.name()
            );

            made(
                ObjectType::Tag,
                text.into_bytes(),
                vec![(object, says)],
                Vec::new(),
            )
        }
        _ => {
            let id = ids.first().copied().unwrap_or(ABSENT);

            if mask & 1 == 0 {
                let text = format!("tree {id}\ncommitter a <a> 1 +0000\n\nm\n");

                made(
                    ObjectType::Commit,
                    text.into_bytes(),
                    Vec::new(),
                    Vec::new(),
                )
            } else {
                let mut body = Vec::new();

                for name in ["b", "a"] {
                    body.extend_from_slice(format!("100644 {name}\0").as_bytes());
                    body.extend_from_slice(&id.0);
                }

                made(ObjectType::Tree, body, Vec::new(), Vec::new())
            }
        }
    })
}

type Pool = BTreeMap<ObjectId, Object>;
type Kept = BTreeMap<(ObjectId, bool), Option<String>>;

fn key(id: ObjectId, kind: Special) -> (ObjectId, bool) {
    (id, matches!(kind, Special::Gitmodules))
}

fn plain(
    pool: &Pool,
    kept: &Kept,
    memo: &mut BTreeMap<ObjectId, Option<String>>,
    id: ObjectId,
    named_as: Option<ObjectType>,
) -> Option<String> {
    let Some(o) = pool.get(&id) else {
        return Some(format!(
            "missing {} {id}",
            named_as.map_or("object", ObjectType::name)
        ));
    };

    if let Some(t) = named_as.filter(|&t| t != o.kind) {
        return Some(format!("{id} is a {}, not a {}", o.kind.name(), t.name()));
    }

    if let Some(v) = memo.get(&id) {
        return v.clone();
    }

    let v = match (o.at, o.kind) {
        (At::Out, _) | (_, ObjectType::Blob) => None,
        _ => match fsck::check(o.kind, &o.body) {
            Err(e) => Some(format!("{} {id}: {e}", o.kind.name())),
            Ok(()) => o
                .specials
                .iter()
                .find_map(|&(blob, kind)| {
                    let bytes = &pool.get(&blob).filter(|b| b.kind == ObjectType::Blob)?.body;
                    let problem = match kept.get(&key(blob, kind)) {
                        Some(k) => k.clone(),
                        None => fsck::check_special(kind, bytes)
                            .err()
                            .map(|e| e.to_string()),
                    };

                    problem.map(|p| format!("blob {blob}: {p}"))
                })
                .or_else(|| {
                    o.names
                        .iter()
                        .find_map(|&(child, t)| plain(pool, kept, memo, child, Some(t)))
                }),
        },
    };

    memo.insert(id, v.clone());
    v
}

fn reach(pool: &Pool, out: &BTreeSet<ObjectId>, root: ObjectId, into: &mut BTreeSet<ObjectId>) {
    if !into.insert(root) || out.contains(&root) {
        return;
    }

    if let Some(o) = pool.get(&root) {
        for &(child, _) in &o.names {
            reach(pool, out, child, into);
        }
    }
}

fn found(pool: &Pool, id: ObjectId) -> Found<'_> {
    match pool.get(&id) {
        None => Found::Missing,
        Some(o) => match (o.at, o.kind) {
            (At::Out, kind) => Found::Whole(kind),
            (_, ObjectType::Blob) => Found::Unread(ObjectType::Blob),
            (_, ObjectType::Commit) => Found::Body(Read::Commit, &o.body),
            (_, ObjectType::Tree) => Found::Body(Read::Tree, &o.body),
            (_, ObjectType::Tag) => Found::Body(Read::Tag, &o.body),
        },
    }
}

fn drive(
    check: &mut Check,
    pool: &Pool,
    kept: &mut Kept,
    handed: &mut BTreeSet<ObjectId>,
    max_ids: usize,
    at_once: bool,
) -> Result<Option<String>, WalkError> {
    let mut held = Vec::new();

    for _ in 0..1000 {
        let ids = match check.step(max_ids)? {
            CheckStep::Look(ids) => ids.to_vec(),
            CheckStep::Wait => {
                assert!(!held.is_empty(), "a wait with nothing out");

                while let Some(id) = held.pop() {
                    check.answer(id, found(pool, id))?;
                }

                continue;
            }
            CheckStep::Special(files) => {
                let files = files.to_vec();

                assert!(!files.is_empty());

                for f in files {
                    let k = key(f.id, f.kind);
                    let answer = match kept.get(&k) {
                        Some(problem) => SpecialFound::Kept(problem.as_deref()),
                        None => SpecialFound::Body(&pool[&f.id].body),
                    };
                    match check.special(f.id, f.kind, answer)? {
                        Keep::Nothing => {
                            assert!(kept.contains_key(&k), "nothing to keep for bytes")
                        }
                        Keep::NoProblem => drop(kept.insert(k, None)),
                        Keep::Problem(e) => drop(kept.insert(k, Some(e.to_string()))),
                    }
                }

                continue;
            }
            CheckStep::Settled(v) => return Ok(v.err().map(|r| r.to_string())),
        };

        assert!(!ids.is_empty() && ids.len() <= max_ids.max(1));

        for id in ids {
            assert!(handed.insert(id), "{id} handed out twice");

            if at_once && pool.get(&id).is_some_and(|o| o.at == At::Pushed) {
                check.answer(id, found(pool, id))?;
            } else {
                held.push(id);
            }
        }
    }

    panic!("no verdict in 1000 steps");
}

fuzz_target!(|data: &[u8]| {
    let mut b = Bytes(data);
    let head = b.next();
    let any = head & 1 != 0;
    let at_once = head & 2 != 0;
    let max_ids = usize::from(b.next() % 5);
    let max_bytes = if head & 4 == 0 {
        usize::MAX
    } else {
        usize::from(b.next()) * 32
    };
    let objects: Pool = (0..POOL)
        .filter_map(|n| object(n, &mut b, any).map(|o| (pool(n), o)))
        .collect();
    let mut kept: Kept = BTreeMap::new();
    let kept_mask = b.next();

    for n in 0..POOL {
        if kept_mask & (1 << n) != 0 {
            let kind = if n % 2 == 0 {
                Special::Gitmodules
            } else {
                Special::Gitattributes
            };

            kept.insert(
                key(pool(n), kind),
                (n % 3 == 0).then(|| "kept problem".to_owned()),
            );
        }
    }

    let roots: Vec<(ObjectId, Option<ObjectType>)> = (0..1 + b.next() % 4)
        .map(|_| {
            let r = b.next();

            (pool(r), (r & 0x80 != 0).then_some(ObjectType::Commit))
        })
        .collect();
    let plain_kept = kept.clone();
    let mut check = Check::new(Limits { max_bytes });
    let mut handed = BTreeSet::new();

    if head & 8 != 0 {
        for (&id, o) in &objects {
            let read = match (o.at, o.kind) {
                (At::Pushed, ObjectType::Commit) => Read::Commit,
                (At::Pushed, ObjectType::Tree) => Read::Tree,
                (At::Pushed, ObjectType::Tag) => Read::Tag,
                (At::Pushed, ObjectType::Blob) | (At::Quarantined | At::Out, _) => continue,
            };

            if let Err(e) = check.offer(id, read, &o.body) {
                assert_eq!(e, WalkError::TooLarge { max: max_bytes }, "{e}");
                assert!(check.bytes() <= max_bytes);
                assert_eq!(check.offer(id, read, &o.body), Err(WalkError::Broken));
                return;
            }

            handed.insert(id);
        }
    }
    let mut memo = BTreeMap::new();
    let mut out: BTreeSet<ObjectId> = objects
        .iter()
        .filter(|(_, o)| o.at == At::Out)
        .map(|(&id, _)| id)
        .collect();

    for (root, must_be) in roots {
        let walked = check.root(root, must_be).and_then(|()| {
            drive(
                &mut check,
                &objects,
                &mut kept,
                &mut handed,
                max_ids,
                at_once,
            )
        });
        let said = match walked {
            Ok(said) => said,
            Err(WalkError::Cycle { .. }) if any => {
                assert_eq!(check.step(1), Err(WalkError::Broken));
                return;
            }
            Err(e) => {
                assert_eq!(e, WalkError::TooLarge { max: max_bytes }, "{e}");
                assert!(check.bytes() <= max_bytes);
                assert_eq!(check.step(1), Err(WalkError::Broken));
                assert_eq!(check.root(root, None), Err(WalkError::Broken));
                return;
            }
        };

        assert!(check.bytes() <= max_bytes);

        if any {
            continue;
        }

        assert_eq!(
            said,
            plain(&objects, &plain_kept, &mut memo, root, must_be),
            "{root}"
        );

        match said {
            Some(_) => assert_eq!(check.checked(), Err(WalkError::Unsettled)),
            None => {
                let mut reached = BTreeSet::new();

                reach(&objects, &out, root, &mut reached);
                assert!(
                    reached.iter().all(|id| objects.contains_key(id)),
                    "missing below {root}"
                );

                let checked: BTreeSet<ObjectId> =
                    check.checked().unwrap().iter().copied().collect();
                let fresh: BTreeSet<ObjectId> = reached.difference(&out).copied().collect();

                assert_eq!(
                    checked.len(),
                    check.checked().unwrap().len(),
                    "checked twice"
                );
                assert_eq!(checked, fresh);

                for n in 0..=POOL {
                    let id = if n == POOL { ABSENT } else { pool(n) };

                    assert_eq!(check.reached(&id), Ok(reached.contains(&id)), "{id}");
                }

                out.extend(fresh);
            }
        }
    }
});

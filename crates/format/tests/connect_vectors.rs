//! The TypeScript's verdicts on pushes' graphs, which `walk::Check` must give too, in the same
//! words, so the store can call the crate instead without a pusher seeing a change.
//!
//! `connect-vectors.bin` is written by `packages/store/scripts/connect-vectors.ts`: graphs made
//! for each kind of problem (a missing commit, tree, blob and tag target; each wrong type; an
//! object git's fsck refuses at each depth; shared subtrees; several roots, good and bad, in each
//! order; objects out of quarantine at each depth; special files good and bad, with and without
//! a kept verdict; a root missing or of the wrong type) and seeded random ones, each checked by
//! `checkConnected` as `moveRefs` checks a call's moves, one root after another on one graph.
//! The script's head says how each graph is written. It needs no git, so it runs on 32 bits too.
//!
//! Each graph is driven here as the store's driver will drive it: the push's own objects
//! answered at once, the stored ones when the walk waits, 400 at a time, and the special files
//! from the verdicts kept, or their bytes; at one id a step and at 400. Each root must get the
//! TypeScript's verdict, `checked` and `reached`, and the verdicts kept after the call must be
//! the TypeScript's, but where the crate follows git:
//!
//! - A problem git's check finds is told in the crate's words, which stop before the input at
//!   fault (`bad mode`, where the TypeScript says `bad mode 100645`; `fsck::FsckError`'s
//!   `Display`): the two agree on the text before it, as `sameProblem` in
//!   `packages/store/src/format/switch.ts` compares them.
//! - The TypeScript keeps a verdict of no problem on a `.gitmodules` or `.gitattributes` whose
//!   blob is missing, having checked empty bytes in its place. A later push of that blob with
//!   any bytes would then pass unchecked. The crate hands out no such blob, and no verdict on it
//!   is kept: git reads the blob, and fsck fails without it (`gitmodulesMissing`). The verdict on
//!   the root is the same: the blob is missing.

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

use grove_format::fsck::{Special, SpecialFile};
use grove_format::object::{ObjectId, ObjectType};
use grove_format::walk::{Check, CheckStep, Found, Limits, Read, SpecialFound};
use std::collections::{BTreeMap, BTreeSet};

const GRAPHS: &[u8] = include_bytes!("connect-vectors.bin");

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

    fn text(&mut self) -> String {
        String::from_utf8(self.bytes().to_vec()).unwrap()
    }

    fn id(&mut self) -> ObjectId {
        ObjectId::from_hex(self.bytes()).unwrap()
    }

    fn kind(&mut self) -> Special {
        match self.byte() {
            0 => Special::Gitmodules,
            1 => Special::Gitattributes,
            k => panic!("no kind {k}"),
        }
    }

    fn verdicts(&mut self) -> Kept {
        (0..self.count())
            .map(|_| {
                let id = self.id();
                let kind = self.kind();
                let problem = self.byte() == 1;
                let text = self.text();

                ((id, kind_key(kind)), problem.then_some(text))
            })
            .collect()
    }
}

/// The verdicts kept on blobs as special files, by id and kind (`false` for `.gitmodules`).
type Kept = BTreeMap<(ObjectId, bool), Option<String>>;

fn kind_key(kind: Special) -> bool {
    match kind {
        Special::Gitmodules => false,
        Special::Gitattributes => true,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum At {
    Pushed,
    Quarantined,
    Out,
}

struct Object {
    at: At,
    kind: ObjectType,
    body: Vec<u8>,
}

/// What the TypeScript said of a root.
#[derive(Debug, Clone, PartialEq, Eq)]
enum Said {
    Whole {
        checked: Vec<ObjectId>,
        reached: BTreeSet<ObjectId>,
    },
    Refused(String),
}

struct Graph {
    what: String,
    objects: BTreeMap<ObjectId, Object>,
    before: Kept,
    roots: Vec<(ObjectId, Option<ObjectType>, Said)>,
    after: Kept,
}

fn graphs() -> Vec<Graph> {
    let mut r = Reader(GRAPHS);
    let mut out = Vec::new();

    while !r.0.is_empty() {
        let what = r.text();
        let objects = (0..r.count())
            .map(|_| {
                let at = [At::Pushed, At::Quarantined, At::Out][usize::from(r.byte())];
                let kind = [
                    ObjectType::Commit,
                    ObjectType::Tree,
                    ObjectType::Blob,
                    ObjectType::Tag,
                ][usize::from(r.byte())];
                let body = r.bytes().to_vec();

                (
                    grove_format::object::hash(kind, &body),
                    Object { at, kind, body },
                )
            })
            .collect();
        let before = r.verdicts();
        let roots = (0..r.count())
            .map(|_| {
                let id = r.id();
                let must_be = match r.byte() {
                    0 => Some(ObjectType::Commit),
                    255 => None,
                    t => panic!("no root type {t}"),
                };
                let said = match r.byte() {
                    0 => Said::Whole {
                        checked: (0..r.count()).map(|_| r.id()).collect(),
                        reached: (0..r.count()).map(|_| r.id()).collect(),
                    },
                    _ => Said::Refused(r.text()),
                };

                (id, must_be, said)
            })
            .collect();
        let after = r.verdicts();

        out.push(Graph {
            what,
            objects,
            before,
            roots,
            after,
        });
    }

    out
}

/// What the store's driver answers for `id`.
fn found(g: &Graph, id: ObjectId) -> Found<'_> {
    match g.objects.get(&id) {
        None => Found::Missing,
        Some(o) => match (o.at, o.kind) {
            (At::Out, kind) => Found::Whole(kind),
            (At::Pushed | At::Quarantined, ObjectType::Blob) => Found::Unread(ObjectType::Blob),
            (At::Pushed | At::Quarantined, ObjectType::Commit) => {
                Found::Body(Read::Commit, &o.body)
            }
            (At::Pushed | At::Quarantined, ObjectType::Tree) => Found::Body(Read::Tree, &o.body),
            (At::Pushed | At::Quarantined, ObjectType::Tag) => Found::Body(Read::Tag, &o.body),
        },
    }
}

/// Answers the special files as `checkSpecial` does: a kept verdict, or the object's bytes,
/// keeping the new verdict in `kept`.
fn specials(check: &mut Check, g: &Graph, files: &[SpecialFile], kept: &mut Kept) {
    for f in files {
        let key = (f.id, kind_key(f.kind));
        let held = kept.get(&key).cloned();
        let answer = match &held {
            Some(problem) => SpecialFound::Kept(problem.as_deref()),
            // The crate hands out no blob it found missing.
            None => SpecialFound::Body(&g.objects[&f.id].body),
        };
        let new = check.special(f.id, f.kind, answer).unwrap();

        if held.is_none() {
            kept.insert(key, new.map(|e| e.to_string()));
        }
    }
}

/// What the crate says of each root of `g`, driven `max_ids` at a time, and the verdicts kept.
fn checked(g: &Graph, max_ids: usize) -> (Vec<Said>, Kept) {
    let mut check = Check::new(Limits {
        max_bytes: usize::MAX,
    });
    let mut kept = g.before.clone();
    let mut said = Vec::new();

    for &(root, must_be, ref ts) in &g.roots {
        let mut held = Vec::new();

        check.root(root, must_be).unwrap();

        let verdict = loop {
            let ids = match check.step(max_ids).unwrap() {
                CheckStep::Look(ids) => ids.to_vec(),
                CheckStep::Wait => {
                    for part in std::mem::take(&mut held).chunks(400) {
                        for &id in part {
                            check.answer(id, found(g, id)).unwrap();
                        }
                    }

                    continue;
                }
                CheckStep::Special(files) => {
                    let files = files.to_vec();

                    specials(&mut check, g, &files, &mut kept);
                    continue;
                }
                CheckStep::Settled(verdict) => break verdict.map_err(|r| r.to_string()),
            };

            for id in ids {
                if g.objects.get(&id).is_some_and(|o| o.at == At::Pushed) {
                    check.answer(id, found(g, id)).unwrap();
                } else {
                    held.push(id);
                }
            }
        };

        said.push(match verdict {
            Ok(()) => {
                // What the TypeScript reached, and every other id of the graph, asked of the
                // crate: so it reaches no more, and no less.
                let ids: BTreeSet<ObjectId> = g
                    .objects
                    .keys()
                    .copied()
                    .chain(g.roots.iter().map(|r| r.0))
                    .chain(match ts {
                        Said::Whole { reached, .. } => reached.clone(),
                        Said::Refused(_) => BTreeSet::new(),
                    })
                    .collect();

                Said::Whole {
                    checked: check.checked().unwrap().to_vec(),
                    reached: ids
                        .into_iter()
                        .filter(|id| check.reached(id).unwrap())
                        .collect(),
                }
            }
            Err(text) => Said::Refused(text),
        });
    }

    (said, kept)
}

/// Whether the crate's problem is the TypeScript's: the same text, or the text before the input
/// the TypeScript adds (`sameProblem` in switch.ts).
fn same_problem(ts: &str, rust: &str) -> bool {
    ts == rust || ts.starts_with(&format!("{rust} ")) || ts.starts_with(&format!("{rust}: "))
}

#[test]
fn every_root_of_every_graph_gets_the_typescripts_verdict_in_its_words() {
    let graphs = graphs();
    let mut roots = 0;
    let mut refused = 0;
    let mut shorter = 0;

    for g in &graphs {
        for max_ids in [1, 400] {
            let (said, _) = checked(g, max_ids);

            for ((root, _, ts), rust) in g.roots.iter().zip(&said) {
                match (ts, rust) {
                    (Said::Refused(ts), Said::Refused(rust)) => {
                        assert!(
                            same_problem(ts, rust),
                            "{}: {root}: the TypeScript says {ts:?}, the crate {rust:?}",
                            g.what
                        );
                        shorter += usize::from(ts != rust);
                    }
                    (ts, rust) => assert_eq!(rust, ts, "{}: {root}", g.what),
                }

                roots += 1;
                refused += usize::from(matches!(ts, Said::Refused(_)));
            }
        }
    }

    // Each graph twice, at one id a step and at 400.
    assert_eq!((graphs.len(), roots / 2, refused / 2), (554, 1209, 726));
    // Where the TypeScript names the input at fault after the problem: a bad mode, a name, a
    // submodule's url, path or update setting, found now or kept by an earlier root.
    assert_eq!(shorter / 2, 54, "verdicts in shorter words");
}

#[test]
fn the_verdicts_kept_are_the_typescripts_but_none_on_a_blob_that_is_not_there() {
    let mut missing = 0;

    for g in &graphs() {
        let (_, kept) = checked(g, 400);
        let mut ts = g.after.clone();

        // The TypeScript's verdicts on empty bytes, for a blob it does not have.
        ts.retain(|(id, _), problem| {
            let there = g.objects.contains_key(id);

            if !there {
                assert_eq!(*problem, None, "{}: {id}", g.what);
                missing += 1;
            }

            there
        });

        assert_eq!(
            kept.keys().collect::<Vec<_>>(),
            ts.keys().collect::<Vec<_>>(),
            "{}",
            g.what
        );

        for (key, problem) in &kept {
            match (&ts[key], problem) {
                (Some(ts), Some(rust)) => {
                    assert!(same_problem(ts, rust), "{}: {ts} {rust}", g.what)
                }
                (ts, rust) => assert_eq!(rust, ts, "{}: {key:?}", g.what),
            }
        }
    }

    assert_eq!(missing, 17, "verdicts kept on blobs that are not there");
}

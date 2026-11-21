//! Frozen regression vectors for `walk::Check` on pushes' graphs.
//!
//! `connect-vectors.bin` is a frozen fixture originally recorded from the former TypeScript push
//! check: graphs made for each kind of problem (a missing commit, tree, blob and tag target; each
//! wrong type; an object git's fsck refuses at each depth; shared subtrees; tags of tags; several
//! roots, good and bad, in each order, and the same root twice; objects out of quarantine at each
//! depth; special files good and bad, with and without a kept verdict; a root missing or of the
//! wrong type; histories deeper, and a tree wider, than one step of 400) and seeded random ones,
//! each checked one root after another on one graph. It needs no git, so it runs on 32 bits too.
//!
//! The driver answers cached objects immediately and batches lookups for stored objects.
//! Both step sizes must match the fixture's verdict, checked objects, and reachability.
//! The fixture records two historical behaviors. It includes attacker-supplied bytes in
//! some refusal messages, which [`added_input`] restores for comparison. It also judges
//! non-blobs as special files. The check now refuses their type and caches no verdict.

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

use grove_format::fsck::{FsckError, Special, SpecialFile};
use grove_format::object::{ObjectId, ObjectType};
use grove_format::walk::{
    Check, CheckStep, Found, Keep, Limits, Problem, Read, Refusal, SpecialFound,
};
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

/// The input the TypeScript adds after the words of a problem the crate tells without it, for
/// the problems whose TypeScript words name the input at fault, read from the object `body`
/// at the problem's offset; `None` for every other problem, whose words are the same. The
/// table of the allowed difference, code by code:
///
/// | code | the crate | the TypeScript |
/// | --- | --- | --- |
/// | `fsck.bad_mode` | `bad mode` | `bad mode <mode>` |
/// | `fsck.bad_entry_name` | `bad name` | `bad name "<name>"` |
/// | `fsck.duplicate_entry` | `duplicate entry` | `duplicate entry "<name>"` |
/// | `fsck.submodule_name` | `disallowed submodule name` | `…: <name>` |
/// | `fsck.submodule_url` | `disallowed submodule url` | `…: <url>` |
/// | `fsck.submodule_path` | `disallowed submodule path` | `…: <path>` |
/// | `fsck.submodule_update` | `disallowed submodule update setting` | `…: <setting>` |
fn added_input(error: FsckError, body: &[u8]) -> Option<String> {
    let text = |b: &[u8]| String::from_utf8(b.to_vec()).unwrap();
    let from = |offset: usize| &body[offset..];
    // A tree entry's mode, and its name, at the entry's offset.
    let mode = |offset: usize| text(from(offset).split(|&c| c == b' ').next().unwrap());
    let name = |offset: usize| {
        let after = from(offset).splitn(2, |&c| c == b' ').nth(1).unwrap();

        format!("\"{}\"", text(after.split(|&c| c == 0).next().unwrap()))
    };
    // A .gitmodules value: what follows the line's `=`, to its end, trimmed.
    let value = |offset: usize| {
        let line = from(offset).split(|&c| c == b'\n').next().unwrap();
        let after = line.splitn(2, |&c| c == b'=').nth(1).unwrap();

        format!(": {}", text(after).trim())
    };

    match error {
        FsckError::BadMode { offset } => Some(format!(" {}", mode(offset))),
        FsckError::BadEntryName { offset } | FsckError::DuplicateEntry { offset } => {
            Some(format!(" {}", name(offset)))
        }
        FsckError::SubmoduleName { offset } => {
            let header = text(from(offset).split(|&c| c == b'\n').next().unwrap());
            let quoted = header.split('"').nth(1).unwrap().to_owned();

            Some(format!(": {quoted}"))
        }
        FsckError::SubmoduleUrl { offset }
        | FsckError::SubmodulePath { offset }
        | FsckError::SubmoduleUpdate { offset } => Some(value(offset)),
        FsckError::NulInHeader { .. }
        | FsckError::UnterminatedHeader
        | FsckError::MissingTree
        | FsckError::BadTree { .. }
        | FsckError::BadParent { .. }
        | FsckError::MissingAuthor { .. }
        | FsckError::MultipleAuthors { .. }
        | FsckError::MissingCommitter { .. }
        | FsckError::MissingName { .. }
        | FsckError::BadName { .. }
        | FsckError::MissingSpaceBeforeEmail { .. }
        | FsckError::BadEmail { .. }
        | FsckError::BadDate { .. }
        | FsckError::ZeroPaddedDate { .. }
        | FsckError::DateOutOfRange { .. }
        | FsckError::NulInCommit { .. }
        | FsckError::BadObject
        | FsckError::BadType { .. }
        | FsckError::MissingTag { .. }
        | FsckError::TruncatedTree { .. }
        | FsckError::MalformedMode { .. }
        | FsckError::ZeroPaddedMode { .. }
        | FsckError::NameTooLong { .. }
        | FsckError::DotGit { .. }
        | FsckError::NullId { .. }
        | FsckError::GitmodulesSymlink { .. }
        | FsckError::GitattributesSymlink { .. }
        | FsckError::GitmodulesNotFile { .. }
        | FsckError::GitattributesNotFile { .. }
        | FsckError::NotSorted { .. }
        | FsckError::GitmodulesTooLarge
        | FsckError::GitmodulesNul { .. }
        | FsckError::GitmodulesBom
        | FsckError::GitattributesTooLarge
        | FsckError::GitattributesLongLine { .. }
        | FsckError::OutOfMemory
        | FsckError::ScratchTooLarge { .. }
        | FsckError::Invariant(_) => None,
    }
}

/// The verdicts the crate kept in this call, with the problem each was for: a later root that
/// is answered with one of them is told its text, which the TypeScript tells with the input.
type Written = BTreeMap<(ObjectId, bool), FsckError>;

/// Answers the special files as `checkSpecial` does: a kept verdict, or the object's bytes,
/// writing into `kept` what the check says to keep.
fn specials(
    check: &mut Check,
    g: &Graph,
    files: &[SpecialFile],
    kept: &mut Kept,
    written: &mut Written,
) {
    for f in files {
        let key = (f.id, kind_key(f.kind));
        let held = kept.get(&key).cloned();
        let answer = match &held {
            Some(problem) => SpecialFound::Kept(problem.as_deref()),
            // The crate hands out no blob it found missing.
            None => SpecialFound::Body(&g.objects[&f.id].body),
        };

        match check.special(f.id, f.kind, answer).unwrap() {
            Keep::Nothing => assert!(held.is_some(), "nothing to keep for bytes checked"),
            Keep::NoProblem => drop(kept.insert(key, None)),
            Keep::Problem(e) => {
                kept.insert(key, Some(e.to_string()));
                written.insert(key, e);
            }
        }
    }
}

/// The TypeScript's words for `refusal`, by the table of [`added_input`]: the crate's, and the
/// input the TypeScript adds after them.
fn in_typescripts_words(g: &Graph, refusal: &Refusal<'_>, written: &Written) -> String {
    let rust = refusal.to_string();
    let added = match *refusal {
        Refusal::Missing { .. } | Refusal::WrongType { .. } => None,
        Refusal::Malformed { id, error, .. } => added_input(error, &g.objects[&id].body),
        Refusal::Special {
            blob,
            problem: Problem::Found(error),
            ..
        } => added_input(error, &g.objects[&blob].body),
        // A verdict the store kept is told as it was kept, unless the crate kept it in this
        // call, without the input.
        Refusal::Special {
            blob,
            kind,
            problem: Problem::Kept(_),
        } => written
            .get(&(blob, kind_key(kind)))
            .and_then(|&error| added_input(error, &g.objects[&blob].body)),
    };

    rust + added.as_deref().unwrap_or_default()
}

/// A root's verdict: the TypeScript's words for a refusal, and whether the crate's differ.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Words {
    said: Said,
    shorter: bool,
}

/// What the crate says of each root of `g`, driven `max_ids` at a time, and the verdicts kept,
/// with the problem each one the crate kept was for.
fn checked(g: &Graph, max_ids: usize) -> (Vec<Words>, Kept, Written) {
    let mut check = Check::new(Limits {
        max_bytes: usize::MAX,
    });
    let mut kept = g.before.clone();
    let mut written = Written::new();
    let mut said = Vec::new();
    // Every id handed out for any root of the call.
    let mut handed = BTreeSet::new();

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

                    specials(&mut check, g, &files, &mut kept, &mut written);
                    continue;
                }
                CheckStep::Settled(verdict) => {
                    break verdict
                        .map_err(|r| (in_typescripts_words(g, &r, &written), r.to_string()));
                }
            };

            handed.extend(ids.iter().copied());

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
                // What the TypeScript reached, every other id of the graph and every id handed
                // out for any root, asked of the crate: so it reaches no more, and no less.
                let ids: BTreeSet<ObjectId> = g
                    .objects
                    .keys()
                    .copied()
                    .chain(g.roots.iter().map(|r| r.0))
                    .chain(handed.iter().copied())
                    .chain(match ts {
                        Said::Whole { reached, .. } => reached.clone(),
                        Said::Refused(_) => BTreeSet::new(),
                    })
                    .collect();

                Words {
                    said: Said::Whole {
                        checked: check.checked().unwrap().to_vec(),
                        reached: ids
                            .into_iter()
                            .filter(|id| check.reached(id).unwrap())
                            .collect(),
                    },
                    shorter: false,
                }
            }
            Err((words, rust)) => Words {
                shorter: words != rust,
                said: Said::Refused(words),
            },
        });
    }

    (said, kept, written)
}

/// A fixture's old special-file refusal gives way to a type error for a non-blob.
fn wrong_special_type(g: &Graph, text: &str) -> Option<Said> {
    let (id, _) = text.strip_prefix("blob ")?.split_once(':')?;
    let kind = g.objects.get(&ObjectId::from_hex(id.as_bytes())?)?.kind;

    (kind != ObjectType::Blob)
        .then(|| Said::Refused(format!("{id} is a {}, not a blob", kind.name())))
}

#[test]
fn each_root_matches_the_recorded_verdict_or_refuses_the_special_file_type() {
    let graphs = graphs();
    let mut roots = 0;
    let mut refused = 0;
    let mut shorter = 0;

    for g in &graphs {
        for max_ids in [1, 400] {
            let (said, _, _) = checked(g, max_ids);

            for ((root, _, ts), rust) in g.roots.iter().zip(&said) {
                let replacement = match ts {
                    Said::Refused(text) => wrong_special_type(g, text),
                    Said::Whole { .. } => None,
                };

                assert_eq!(
                    &rust.said,
                    replacement.as_ref().unwrap_or(ts),
                    "{}: {root}",
                    g.what
                );
                roots += 1;
                refused += usize::from(matches!(ts, Said::Refused(_)));
                shorter += usize::from(rust.shorter);
            }
        }
    }

    // Each graph twice, at one id a step and at 400.
    assert_eq!((graphs.len(), roots / 2, refused / 2), (562, 1341, 802));
    // Where the TypeScript names the input at fault after the problem: a bad mode, a name, a
    // submodule's url, path or update setting, found now or kept by an earlier root.
    assert_eq!(shorter / 2, 62, "verdicts in shorter words");
}

#[test]
fn the_cached_verdicts_match_the_fixture_for_blobs() {
    for g in &graphs() {
        let (_, kept, written) = checked(g, 400);

        // The old check cached verdicts on any object the tree named as a special file.
        let after: Kept = g
            .after
            .iter()
            .filter(|(key, _)| {
                g.before.contains_key(key) || g.objects[&key.0].kind == ObjectType::Blob
            })
            .map(|(key, problem)| (*key, problem.clone()))
            .collect();

        assert_eq!(
            kept.keys().collect::<Vec<_>>(),
            after.keys().collect::<Vec<_>>(),
            "{}",
            g.what
        );

        for (key, problem) in &kept {
            // A problem the crate kept is the TypeScript's words but for the input they add.
            let words = problem.as_ref().map(|p| match written.get(key) {
                Some(&error) => {
                    p.clone()
                        + added_input(error, &g.objects[&key.0].body)
                            .as_deref()
                            .unwrap_or_default()
                }
                None => p.clone(),
            });

            assert_eq!(words, after[key], "{}: {key:?}", g.what);
        }
    }
}

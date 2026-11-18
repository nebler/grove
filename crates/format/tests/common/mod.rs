//! Real git, for tests: builds repositories and packs and reads objects back, so the crate is
//! checked against git's own formats rather than against our idea of them. As
//! `packages/store/test/oracle.ts`.

// Each test file uses its own share of these. The rest as at the top of every test file:
// a failure here is a test failing.
#![allow(
    dead_code,
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    clippy::arithmetic_side_effects,
    clippy::cast_possible_truncation,
    clippy::disallowed_macros,
    clippy::disallowed_methods
)]

use grove_format::object::{ObjectId, ObjectType, hash};
use grove_format::pack::{Encoding, Entry, Limits, ReadError, Reader, Step, Writer};
use grove_format::zlib::deflate;
use sha1::{Digest, Sha1};
use std::collections::BTreeMap;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU32, Ordering};

/// No limit worth the name, for packs git made.
pub(crate) const NO_LIMITS: Limits = Limits {
    max_object_bytes: usize::MAX,
    max_objects: u32::MAX,
    max_total_bytes: u64::MAX,
    max_base_bytes: usize::MAX,
};

/// A repository in a directory of its own, removed when it is dropped.
pub(crate) struct Git {
    pub(crate) dir: PathBuf,
}

impl Git {
    pub(crate) fn new() -> Self {
        static NEXT: AtomicU32 = AtomicU32::new(0);
        let dir = std::env::temp_dir().join(format!(
            "grove-format-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));

        std::fs::create_dir_all(&dir).unwrap();

        let git = Self { dir };

        git.run(&["init", "-q", "-b", "main"]);

        git
    }

    /// Runs git with `input` on stdin; its stdout, or `Err` with its stderr if it fails.
    pub(crate) fn try_bytes(&self, input: &[u8], args: &[&str]) -> Result<Vec<u8>, String> {
        let mut child = Command::new("git")
            .args(args)
            .current_dir(&self.dir)
            .env_clear()
            .env("PATH", std::env::var_os("PATH").unwrap_or_default())
            .envs([
                ("GIT_AUTHOR_NAME", "t"),
                ("GIT_AUTHOR_EMAIL", "t@t"),
                ("GIT_COMMITTER_NAME", "t"),
                ("GIT_COMMITTER_EMAIL", "t@t"),
                ("GIT_AUTHOR_DATE", "1700000000 +0000"),
                ("GIT_COMMITTER_DATE", "1700000000 +0000"),
                ("GIT_CONFIG_NOSYSTEM", "1"),
                ("GIT_CONFIG_GLOBAL", "/dev/null"),
            ])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let mut stdin = child.stdin.take().unwrap();
        let input = input.to_vec();
        // A thread writes stdin while this one reads stdout, so that neither pipe fills and
        // stops git.
        #[expect(
            clippy::disallowed_methods,
            reason = "a test running git, not the crate"
        )]
        let writer = std::thread::spawn(move || stdin.write_all(&input));
        let out = child.wait_with_output().unwrap();

        // git may stop reading stdin before the end (refusing what it read): the write then
        // fails with a broken pipe, and the exit status is the answer.
        if let Err(e) = writer.join().unwrap() {
            assert_eq!(e.kind(), std::io::ErrorKind::BrokenPipe, "{e}");
        }

        if out.status.success() {
            Ok(out.stdout)
        } else {
            Err(String::from_utf8_lossy(&out.stderr).into_owned())
        }
    }

    pub(crate) fn bytes(&self, input: &[u8], args: &[&str]) -> Vec<u8> {
        self.try_bytes(input, args)
            .unwrap_or_else(|stderr| panic!("git {args:?}: {stderr}"))
    }

    pub(crate) fn run(&self, args: &[&str]) -> String {
        self.run_with(b"", args)
    }

    /// Runs git with `input` on stdin; its stdout, trimmed.
    pub(crate) fn run_with(&self, input: &[u8], args: &[&str]) -> String {
        String::from_utf8(self.bytes(input, args))
            .unwrap()
            .trim()
            .to_owned()
    }

    pub(crate) fn write(&self, path: &str, content: &[u8]) {
        let path = self.dir.join(path);

        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, content).unwrap();
    }

    pub(crate) fn commit(&self, message: &str) -> ObjectId {
        self.run(&["add", "-A"]);
        self.run(&["commit", "-q", "--allow-empty", "-m", message]);
        self.id("HEAD")
    }

    pub(crate) fn id(&self, rev: &str) -> ObjectId {
        ObjectId::from_hex(self.run(&["rev-parse", rev]).as_bytes()).unwrap()
    }

    /// Every object in the repository, as `git cat-file --batch-all-objects --batch` prints it.
    pub(crate) fn objects(&self) -> BTreeMap<ObjectId, (ObjectType, Vec<u8>)> {
        let out = self.bytes(b"", &["cat-file", "--batch-all-objects", "--batch"]);
        let mut rest = &out[..];
        let mut objects = BTreeMap::new();

        while !rest.is_empty() {
            let nl = rest.iter().position(|&b| b == b'\n').unwrap();
            let line = std::str::from_utf8(&rest[..nl]).unwrap();
            let [id, kind, size] = line.split(' ').collect::<Vec<_>>()[..] else {
                panic!("cat-file printed {line}");
            };
            let size: usize = size.parse().unwrap();
            let data = rest[nl + 1..nl + 1 + size].to_vec();
            let kind = ObjectType::from_name(kind.as_bytes()).unwrap();

            objects.insert(ObjectId::from_hex(id.as_bytes()).unwrap(), (kind, data));
            rest = &rest[nl + 1 + size + 1..];
        }

        objects
    }

    /// A pack of what `revs` reach, made by `git pack-objects`.
    pub(crate) fn pack(&self, revs: &[&str], flags: &[&str]) -> Vec<u8> {
        let input = revs.join("\n") + "\n";
        let args = [&["pack-objects", "--stdout", "--revs", "-q"][..], flags].concat();

        self.bytes(input.as_bytes(), &args)
    }

    /// Checks a pack with `git index-pack --strict` in a fresh repository, then
    /// `git fsck --strict` of everything `tip` reaches.
    pub(crate) fn verify_pack(pack: &[u8], tip: ObjectId) {
        let other = Git::new();

        other.bytes(pack, &["index-pack", "--strict", "--stdin"]);
        other.run(&["update-ref", "refs/heads/main", &tip.to_hex()]);
        other.run(&["fsck", "--full", "--strict", "--no-dangling"]);
    }

    /// What `git verify-pack -v` prints of `pack`.
    fn verify_pack_v(pack: &[u8]) -> String {
        let other = Git::new();
        let file = other.dir.join("test.pack");

        std::fs::write(&file, pack).unwrap();
        other.run(&["index-pack", path(&file)]);
        other.run(&["verify-pack", "-v", path(&file.with_extension("idx"))])
    }

    /// Where each object's entry starts in `pack`, from `git verify-pack -v`: its lines are
    /// "id type size size-in-pack offset", and a delta's go on with its depth and base.
    pub(crate) fn offsets_in(pack: &[u8]) -> BTreeMap<ObjectId, usize> {
        Self::verify_pack_v(pack)
            .lines()
            .filter_map(|l| {
                let fields: Vec<&str> = l.split_whitespace().collect();
                let id = ObjectId::from_hex(fields.first()?.as_bytes())?;

                Some((id, fields.get(4)?.parse().ok()?))
            })
            .collect()
    }

    /// How many objects of `pack` are deltas, from `git verify-pack -v`'s chain lengths.
    pub(crate) fn deltas_in(pack: &[u8]) -> usize {
        Self::verify_pack_v(pack)
            .lines()
            .filter_map(|l| l.strip_prefix("chain length = "))
            .filter_map(|l| l.split(' ').nth(1)?.parse::<usize>().ok())
            .sum()
    }
}

fn path(p: &Path) -> &str {
    p.to_str().unwrap()
}

impl Drop for Git {
    fn drop(&mut self) {
        if let Err(e) = std::fs::remove_dir_all(&self.dir) {
            eprintln!("could not remove {}: {e}", self.dir.display());
        }
    }
}

/// A repository whose packs have deltas: one large file edited in place, commit after commit,
/// and an annotated tag.
pub(crate) fn history_with_deltas() -> Git {
    let git = Git::new();
    let mut lines: Vec<String> = (0..4000).map(|i| format!("line {i}")).collect();

    for i in 0..6 {
        lines[i * 500] = format!("edited in commit {i}");
        git.write("big.txt", format!("{}\n", lines.join("\n")).as_bytes());
        git.write(&format!("f{i}.txt"), format!("file {i}\n").as_bytes());
        git.commit(&format!("commit {i}"));
    }

    git.run(&["tag", "-a", "v1", "-m", "tag"]);

    git
}

/// An object read from a pack, owned, with how it arrived.
pub(crate) struct Read {
    pub(crate) kind: ObjectType,
    pub(crate) data: Vec<u8>,
    pub(crate) arrived: Option<Arrived>,
}

/// An [`Encoding`], owned.
pub(crate) enum Arrived {
    /// The pack's zlib stream of a whole object.
    Whole(Vec<u8>),
    /// The base, size and zlib stream of the delta it came as.
    Delta(ObjectId, usize, Vec<u8>),
}

impl Read {
    /// The base, size and zlib stream of the delta it came as, if it came as one.
    pub(crate) fn delta(&self) -> Option<(ObjectId, usize, &[u8])> {
        match &self.arrived {
            Some(Arrived::Delta(base, size, z)) => Some((*base, *size, z)),
            Some(Arrived::Whole(_)) | None => None,
        }
    }
}

/// What reading a pack handed on.
pub(crate) struct ReadAll {
    pub(crate) objects: BTreeMap<ObjectId, Read>,
    /// Ids in the order they were handed on.
    pub(crate) order: Vec<ObjectId>,
    /// The bases asked for, in order.
    pub(crate) asked: Vec<ObjectId>,
}

/// Reads `pack` to the end, answering each base asked for from `outside`.
pub(crate) fn read_all(
    pack: &[u8],
    outside: &BTreeMap<ObjectId, (ObjectType, Vec<u8>)>,
    limits: Limits,
) -> Result<ReadAll, ReadError> {
    // The reader owns its pack; the tests keep theirs to read again.
    let mut reader = Reader::new(pack.to_vec(), limits)?;
    let mut all = ReadAll {
        objects: BTreeMap::new(),
        order: Vec::new(),
        asked: Vec::new(),
    };

    loop {
        match reader.next()? {
            Step::Object(o) => {
                all.order.push(o.id);
                all.objects.insert(
                    o.id,
                    Read {
                        kind: o.kind,
                        data: o.data,
                        arrived: o.encoding.map(|e| match e {
                            Encoding::Whole(z) => Arrived::Whole(reader.pack()[z].to_vec()),
                            Encoding::Delta(d) => {
                                Arrived::Delta(d.base, d.size, reader.pack()[d.z].to_vec())
                            }
                        }),
                    },
                );
            }
            Step::NeedBase(id) => {
                all.asked.push(id);

                match outside.get(&id) {
                    Some((kind, data)) => reader.give_base(*kind, data.clone()),
                    None => reader.no_base(),
                }
            }
            Step::Done(_) => return Ok(all),
        }
    }
}

/// A whole pack from `entries`, written with [`Writer`].
pub(crate) fn write_pack(entries: &[Entry<'_>], ofs: bool) -> Vec<u8> {
    let (mut writer, header) = Writer::new(entries.len() as u32, ofs);
    let mut pack = header.to_vec();

    for e in entries {
        for part in writer.entry(e).unwrap().parts() {
            pack.extend_from_slice(part);
        }
    }

    pack.extend(writer.finish().unwrap());

    pack
}

/// Objects by id, as git has them or a caller holds them.
pub(crate) type Objects = BTreeMap<ObjectId, (ObjectType, Vec<u8>)>;

/// A pack read with no base outside it and no limits.
pub(crate) fn read(pack: &[u8]) -> Result<ReadAll, ReadError> {
    read_all(pack, &BTreeMap::new(), NO_LIMITS)
}

/// A pack whose one blob entry says `size` and holds `content`.
pub(crate) fn lying_pack(size: usize, content: &[u8]) -> Vec<u8> {
    let z = deflate(content).unwrap();
    let blob = Entry::Whole {
        id: ObjectId::ZERO,
        kind: ObjectType::Blob,
        size,
        z: &z,
    };

    write_pack(&[blob], true)
}

/// A git varint, 7 bits a byte, lowest first. A `u64`, as a pack's sizes are: what one claims
/// need not fit a 32-bit `usize`.
pub(crate) fn varint(mut n: u64) -> Vec<u8> {
    let mut out = Vec::new();

    while n >= 0x80 {
        out.push((n & 0x7f) as u8 | 0x80);
        n >>= 7;
    }

    out.push(n as u8);
    out
}

/// A delta that copies all of a base of `base` bytes (at most 64 KiB) and adds `extra`.
pub(crate) fn append_delta(base: usize, extra: &[u8]) -> Vec<u8> {
    let copy: &[u8] = &[0x80 | 0x10 | 0x20, base as u8, (base >> 8) as u8];
    let copy = if base > 0 { copy } else { &[] };

    [
        &varint(base as u64)[..],
        &varint((base + extra.len()) as u64),
        copy,
        &[extra.len() as u8],
        extra,
    ]
    .concat()
}

/// `body` with the SHA-1 of it after it, as a pack ends.
pub(crate) fn signed(body: &[u8]) -> Vec<u8> {
    [body, &Sha1::digest(body)].concat()
}

/// Blobs "x", "xy", "xyy" and so on: each the one before it and a "y".
pub(crate) fn blob_chain(n: usize) -> Vec<(ObjectId, Vec<u8>)> {
    (1..=n)
        .map(|len| {
            let data = [&b"x"[..], &b"y".repeat(len - 1)].concat();

            (hash(ObjectType::Blob, &data), data)
        })
        .collect()
}

/// A thin pack of ref-deltas, entry `i` making `blobs[made[i]]` from the blob before it.
pub(crate) fn thin_pack(blobs: &[(ObjectId, Vec<u8>)], made: &[usize]) -> Vec<u8> {
    let deltas: Vec<Vec<u8>> = made
        .iter()
        .map(|&i| append_delta(blobs[i - 1].1.len(), b"y"))
        .collect();
    let zs: Vec<Vec<u8>> = deltas.iter().map(|d| deflate(d).unwrap()).collect();
    let entries: Vec<Entry<'_>> = made
        .iter()
        .zip(deltas.iter().zip(&zs))
        .map(|(&i, (delta, z))| Entry::Delta {
            id: blobs[i].0,
            base: blobs[i - 1].0,
            size: delta.len(),
            z,
        })
        .collect();

    write_pack(&entries, false)
}

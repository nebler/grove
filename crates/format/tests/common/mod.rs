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

pub(crate) mod select;

use grove_format::object::{ObjectId, ObjectType, hash};
use grove_format::pack::{
    Batch, Encoding, Entry, Ingest, IngestError, Ingested, Limits, Next, ReadError, Reader, Step,
    Writer,
};
use grove_format::zlib::deflate;
use sha1::{Digest, Sha1};
use std::collections::BTreeMap;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU32, Ordering};

/// No limit worth the name, for packs git made.
pub(crate) const NO_LIMITS: Limits = Limits {
    max_pack_bytes: usize::MAX,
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
    /// A repository in a new directory no other test has: `create_dir` makes a directory only
    /// where none is, atomically, so a name another test (in this binary or another, or a
    /// directory a failed run kept) holds already is passed over for the next.
    pub(crate) fn new() -> Self {
        static NEXT: AtomicU32 = AtomicU32::new(0);
        let dir = loop {
            let dir = std::env::temp_dir().join(format!(
                "grove-format-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));

            match std::fs::create_dir(&dir) {
                Ok(()) => break dir,
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
                Err(e) => panic!("{}: {e}", dir.display()),
            }
        };

        let git = Self { dir };

        git.run(&["init", "-q", "-b", "main"]);

        git
    }

    /// Runs git with `input` on stdin and `env` beside the fixed environment, and waits for it.
    /// A git that could not start, or that a signal stopped, fails the test: it never counts as
    /// a refusal.
    pub(crate) fn output(
        &self,
        input: &[u8],
        args: &[&str],
        env: &[(&str, &str)],
    ) -> std::process::Output {
        // What git was given, kept beside the repository, so that a test that fails leaves it
        // there with the repository (see `Drop`): a pack git was asked to index, for one.
        if !input.is_empty() {
            std::fs::write(self.dir.join("last-input"), input).unwrap();
        }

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
                // One thread for the delta search: with more, which object becomes a delta of
                // which depends on how the threads run, and one repository packs differently
                // from one run to the next. A test that mutates a pack needs the same pack.
                ("GIT_CONFIG_COUNT", "1"),
                ("GIT_CONFIG_KEY_0", "pack.threads"),
                ("GIT_CONFIG_VALUE_0", "1"),
            ])
            .envs(env.iter().copied())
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

        // A BUG aborts git, which is a verdict of its own (serve.c's on a response end in a
        // request); any other signal is not.
        assert!(
            out.status.code().is_some() || out.stderr.starts_with(b"BUG: "),
            "git {args:?} was stopped by a signal: {}",
            String::from_utf8_lossy(&out.stderr)
        );

        out
    }

    /// Runs git with `input` on stdin; its stdout, or `Err` with its exit status, its stderr
    /// and where the repository is (kept if the test fails), if it fails.
    pub(crate) fn try_bytes(&self, input: &[u8], args: &[&str]) -> Result<Vec<u8>, String> {
        let out = self.output(input, args, &[]);

        if out.status.success() {
            Ok(out.stdout)
        } else {
            Err(format!(
                "git {args:?} in {}: {}: {}",
                self.dir.display(),
                out.status,
                String::from_utf8_lossy(&out.stderr)
            ))
        }
    }

    /// A repository of its own holding everything this one does: a copy of its `.git`.
    pub(crate) fn copy(&self) -> Self {
        let other = Self::new();

        copy_dir(&self.dir.join(".git"), &other.dir.join(".git"));

        other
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

/// Copies the directory `from` to `to`, everything in it.
fn copy_dir(from: &Path, to: &Path) {
    std::fs::create_dir_all(to).unwrap();

    for entry in std::fs::read_dir(from).unwrap() {
        let entry = entry.unwrap();
        let target = to.join(entry.file_name());

        if entry.file_type().unwrap().is_dir() {
            copy_dir(&entry.path(), &target);
        } else {
            std::fs::copy(entry.path(), target).unwrap();
        }
    }
}

/// The objects every case of the fsck tests may name, as `packages/store/test/fsck-oracle.ts`
/// makes them: a blob "x\n", a tree holding it as `a`, a commit of that tree.
pub(crate) struct Base {
    pub(crate) blob: ObjectId,
    pub(crate) tree: ObjectId,
    pub(crate) commit: ObjectId,
}

/// The blob every case may name.
pub(crate) const BASE_BLOB: &[u8] = b"x\n";

impl Base {
    /// Writes the base into `git`.
    pub(crate) fn write(git: &Git) -> Self {
        let id = |kind: &str, data: &[u8]| {
            ObjectId::from_hex(
                git.run_with(data, &["hash-object", "-w", "-t", kind, "--stdin"])
                    .as_bytes(),
            )
            .unwrap()
        };
        let blob = id("blob", BASE_BLOB);
        let tree = id("tree", &[&b"100644 a\0"[..], &blob.0].concat());
        let commit = id(
            "commit",
            format!("tree {tree}\nauthor t <t@t> 0 +0000\ncommitter t <t@t> 0 +0000\n\nc\n")
                .as_bytes(),
        );

        Self { blob, tree, commit }
    }
}

/// git's verdict on an object of type `kind`, as `fsck-oracle.ts` asks for it: in a copy of
/// `template`, which holds the base, with `blobs` written too, does a ref at the object pass
/// `update-ref` (which reads what it names) and `git fsck --strict`? `Err` holds the command
/// that refused it, its exit status and its stderr.
pub(crate) fn git_accepts(
    template: &Git,
    kind: ObjectType,
    data: &[u8],
    blobs: &[&[u8]],
) -> Result<(), String> {
    let git = template.copy();

    for blob in blobs {
        git.run_with(blob, &["hash-object", "-w", "--literally", "--stdin"]);
    }

    let id = git.run_with(
        data,
        &[
            "hash-object",
            "-w",
            "--literally",
            "-t",
            kind.name(),
            "--stdin",
        ],
    );

    git.try_bytes(b"", &["update-ref", "refs/tags/x", &id])
        .and_then(|_| git.try_bytes(b"", &["fsck", "--strict", "--no-dangling"]))
        .map(|_| ())
}

fn path(p: &Path) -> &str {
    p.to_str().unwrap()
}

// A repository is removed with its value, unless the test is failing: then it is kept, with
// the last input git was given, and its place printed, so what git did can be looked at.
impl Drop for Git {
    fn drop(&mut self) {
        if std::thread::panicking() {
            eprintln!("kept, as the test failed: {}", self.dir.display());
        } else if let Err(e) = std::fs::remove_dir_all(&self.dir) {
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
    let mut reader = Reader::new(pack, limits)?;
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
                    Some((kind, data)) => reader.give_base(*kind, data)?,
                    None => reader.no_base()?,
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

/// What a read handed on: each batch's ids and what came next, and every object.
pub(crate) struct IngestAll {
    pub(crate) batches: Vec<(Vec<ObjectId>, Next)>,
    pub(crate) objects: Vec<Ingested>,
}

/// Reads `pack` to the end in steps of `budget`, answering each base asked for from `outside`.
pub(crate) fn ingest_all(
    pack: &[u8],
    outside: &Objects,
    budget: usize,
) -> Result<IngestAll, IngestError> {
    let mut ingest = Ingest::new(pack, NO_LIMITS);
    let mut all = IngestAll {
        batches: Vec::new(),
        objects: Vec::new(),
    };

    loop {
        let Batch { objects, next } = ingest.step(budget)?;

        all.batches
            .push((objects.iter().map(|o| o.id).collect(), next));
        all.objects.extend(objects);

        match next {
            Next::More => {}
            Next::NeedBase(id) => match outside.get(&id) {
                Some((kind, data)) => ingest.give_base(*kind, data)?,
                None => ingest.no_base()?,
            },
            Next::Done(_) => return Ok(all),
        }
    }
}

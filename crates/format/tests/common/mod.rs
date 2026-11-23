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

mod pack;
pub(crate) mod select;

pub(crate) use pack::{Entry, write_pack};

use grove_format::delta;
use grove_format::object::{ObjectId, ObjectType, hash};
use grove_format::pack::{
    Batch, Counts, DeltaBase, IngestError, Ingested, Limits, Next, ReadError, Stream,
};
use grove_format::zlib::{deflate, inflate};
use sha1::{Digest, Sha1};
use std::collections::BTreeMap;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU32, Ordering};

pub(crate) const NO_LIMITS: Limits = Limits {
    max_pack_bytes: usize::MAX,
    max_object_bytes: usize::MAX,
    max_objects: u32::MAX,
    max_total_bytes: u64::MAX,
    max_base_bytes: usize::MAX,
};

pub(crate) struct Git {
    pub(crate) dir: PathBuf,
}

impl Git {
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

    pub(crate) fn output(
        &self,
        input: &[u8],
        args: &[&str],
        env: &[(&str, &str)],
    ) -> std::process::Output {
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
        #[expect(
            clippy::disallowed_methods,
            reason = "a test running git, not the crate"
        )]
        let writer = std::thread::spawn(move || stdin.write_all(&input));
        let out = child.wait_with_output().unwrap();

        if let Err(e) = writer.join().unwrap() {
            assert_eq!(e.kind(), std::io::ErrorKind::BrokenPipe, "{e}");
        }

        assert!(
            out.status.code().is_some() || out.stderr.starts_with(b"BUG: "),
            "git {args:?} was stopped by a signal: {}",
            String::from_utf8_lossy(&out.stderr)
        );

        out
    }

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

    pub(crate) fn index_pack_strict(&self, pack: &[u8]) -> Result<(), String> {
        let file = self.dir.join("strict.pack");

        std::fs::write(&file, pack).unwrap();
        self.try_bytes(b"", &["index-pack", "--strict", file.to_str().unwrap()])
            .map(drop)
    }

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

    pub(crate) fn pack(&self, revs: &[&str], flags: &[&str]) -> Vec<u8> {
        let input = revs.join("\n") + "\n";
        let args = [&["pack-objects", "--stdout", "--revs", "-q"][..], flags].concat();

        self.bytes(input.as_bytes(), &args)
    }

    pub(crate) fn verify_pack(pack: &[u8], tip: ObjectId) {
        let other = Git::new();

        other.bytes(pack, &["index-pack", "--strict", "--stdin"]);
        other.run(&["update-ref", "refs/heads/main", &tip.to_hex()]);
        other.run(&["fsck", "--full", "--strict", "--no-dangling"]);
    }

    fn verify_pack_v(pack: &[u8]) -> String {
        let other = Git::new();
        let file = other.dir.join("test.pack");

        std::fs::write(&file, pack).unwrap();
        other.run(&["index-pack", path(&file)]);
        other.run(&["verify-pack", "-v", path(&file.with_extension("idx"))])
    }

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

    pub(crate) fn deltas_in(pack: &[u8]) -> usize {
        Self::verify_pack_v(pack)
            .lines()
            .filter_map(|l| l.strip_prefix("chain length = "))
            .filter_map(|l| l.split(' ').nth(1)?.parse::<usize>().ok())
            .sum()
    }
}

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

pub(crate) struct Base {
    pub(crate) blob: ObjectId,
    pub(crate) tree: ObjectId,
    pub(crate) commit: ObjectId,
}

pub(crate) const BASE_BLOB: &[u8] = b"x\n";

impl Base {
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

impl Drop for Git {
    fn drop(&mut self) {
        if std::thread::panicking() {
            eprintln!("kept, as the test failed: {}", self.dir.display());
        } else if let Err(e) = std::fs::remove_dir_all(&self.dir) {
            eprintln!("could not remove {}: {e}", self.dir.display());
        }
    }
}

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

pub(crate) struct Read {
    pub(crate) kind: ObjectType,
    pub(crate) data: Vec<u8>,
    pub(crate) arrived: Option<Arrived>,
}

pub(crate) enum Arrived {
    Whole(Vec<u8>),
    Delta(ObjectId, usize, Vec<u8>),
}

impl Read {
    pub(crate) fn delta(&self) -> Option<(ObjectId, usize, &[u8])> {
        match &self.arrived {
            Some(Arrived::Delta(base, size, z)) => Some((*base, *size, z)),
            Some(Arrived::Whole(_)) | None => None,
        }
    }
}

pub(crate) struct ReadAll {
    pub(crate) objects: BTreeMap<ObjectId, Read>,
    pub(crate) order: Vec<ObjectId>,
    pub(crate) asked: Vec<ObjectId>,
}

pub(crate) fn read_all(
    pack: &[u8],
    outside: &BTreeMap<ObjectId, (ObjectType, Vec<u8>)>,
    limits: Limits,
) -> Result<ReadAll, ReadError> {
    read_all_in(pack, outside, limits, usize::MAX)
}

pub(crate) fn read_all_in(
    pack: &[u8],
    outside: &BTreeMap<ObjectId, (ObjectType, Vec<u8>)>,
    limits: Limits,
    piece: usize,
) -> Result<ReadAll, ReadError> {
    let streamed = match stream_all(pack, outside, limits, usize::MAX, piece) {
        Ok(streamed) => streamed,
        Err(IngestError::Read(error)) => return Err(error),
        Err(error) => panic!("read_all reads packs with each object once: {error}"),
    };
    let mut all = ReadAll {
        objects: BTreeMap::new(),
        order: Vec::new(),
        asked: streamed.asked,
    };
    let mut at_offset: BTreeMap<usize, ObjectId> = BTreeMap::new();

    for o in streamed.objects {
        let (stream, size, _) = entry_stream(pack, o.entry.start);
        let z = pack[stream..o.entry.end].to_vec();
        let (kind, data, arrived) = match o.base {
            None => {
                let kind = o.content.kind();
                let data = match o.content.data() {
                    Some(data) => data.to_vec(),
                    None => inflate(&z, size).unwrap().data,
                };

                (kind, data, Arrived::Whole(z))
            }
            Some(named) => {
                let base_id = match named {
                    DeltaBase::At(at) => at_offset[&at],
                    DeltaBase::Id(id) => id,
                };
                let (kind, base_data) = match all.objects.get(&base_id) {
                    Some(read) => (read.kind, &read.data),
                    None => (outside[&base_id].0, &outside[&base_id].1),
                };
                let data = match o.content.data() {
                    Some(data) => data.to_vec(),
                    None => delta::apply(base_data, &inflate(&z, size).unwrap().data, usize::MAX)
                        .unwrap(),
                };

                (kind, data, Arrived::Delta(base_id, size, z))
            }
        };

        assert_eq!(hash(kind, &data), o.id);
        at_offset.insert(o.entry.start, o.id);
        all.order.push(o.id);
        all.objects.insert(
            o.id,
            Read {
                kind,
                data,
                arrived: Some(arrived),
            },
        );
    }

    Ok(all)
}

pub(crate) fn entry_stream(pack: &[u8], at: usize) -> (usize, usize, bool) {
    let mut i = at;
    let mut c = pack[i];
    let code = (c >> 4) & 7;
    let mut size = (c & 15) as usize;
    let mut shift = 4;

    while c & 0x80 != 0 {
        i += 1;
        c = pack[i];
        size |= ((c & 0x7f) as usize) << shift;
        shift += 7;
    }

    i += 1;

    match code {
        6 => {
            while pack[i] & 0x80 != 0 {
                i += 1;
            }

            (i + 1, size, true)
        }
        7 => (i + 20, size, true),
        _ => (i, size, false),
    }
}

pub(crate) type Objects = BTreeMap<ObjectId, (ObjectType, Vec<u8>)>;

pub(crate) fn read(pack: &[u8]) -> Result<ReadAll, ReadError> {
    read_all(pack, &BTreeMap::new(), NO_LIMITS)
}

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

pub(crate) fn varint(mut n: u64) -> Vec<u8> {
    let mut out = Vec::new();

    while n >= 0x80 {
        out.push((n & 0x7f) as u8 | 0x80);
        n >>= 7;
    }

    out.push(n as u8);
    out
}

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

pub(crate) fn signed(body: &[u8]) -> Vec<u8> {
    [body, &Sha1::digest(body)].concat()
}

pub(crate) fn blob_chain(n: usize) -> Vec<(ObjectId, Vec<u8>)> {
    (1..=n)
        .map(|len| {
            let data = [&b"x"[..], &b"y".repeat(len - 1)].concat();

            (hash(ObjectType::Blob, &data), data)
        })
        .collect()
}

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

pub(crate) struct IngestAll {
    pub(crate) batches: Vec<(Vec<ObjectId>, Next)>,
    pub(crate) objects: Vec<Ingested>,
    pub(crate) asked: Vec<ObjectId>,
    pub(crate) counts: Counts,
}

pub(crate) fn ingest_all(
    pack: &[u8],
    outside: &Objects,
    budget: usize,
) -> Result<IngestAll, IngestError> {
    stream_all(pack, outside, NO_LIMITS, budget, usize::MAX)
}

pub(crate) fn stream_all(
    pack: &[u8],
    outside: &Objects,
    limits: Limits,
    budget: usize,
    piece: usize,
) -> Result<IngestAll, IngestError> {
    let mut stream = Stream::new(limits);
    let mut all = IngestAll {
        batches: Vec::new(),
        objects: Vec::new(),
        asked: Vec::new(),
        counts: Counts::default(),
    };
    let answer = |stream: &mut Stream, all: &mut IngestAll, next: Next| match next {
        Next::Read { at, len } => stream.read(&pack[at..at + len]),
        Next::NeedBase(id) => {
            all.asked.push(id);

            match outside.get(&id) {
                Some((kind, data)) => stream.give_base(*kind, data),
                None => stream.no_base(),
            }
        }
        Next::More | Next::Done(_) => Ok(()),
    };

    for part in pack.chunks(piece.max(1)) {
        let mut rest = part;

        loop {
            let Batch {
                objects,
                used,
                next,
            } = stream.feed(rest, budget)?;

            all.batches
                .push((objects.iter().map(|o| o.id).collect(), next));
            all.objects.extend(objects);
            rest = &rest[used..];
            answer(&mut stream, &mut all, next)?;

            if rest.is_empty() && next == Next::More {
                break;
            }
        }
    }

    loop {
        let Batch { objects, next, .. } = stream.finish(budget)?;

        all.batches
            .push((objects.iter().map(|o| o.id).collect(), next));
        all.objects.extend(objects);
        answer(&mut stream, &mut all, next)?;

        if let Next::Done(_) = next {
            all.counts = stream.counts();

            return Ok(all);
        }
    }
}

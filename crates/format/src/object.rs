use crate::zlib::{self, ZlibError};
use sha1::{Digest, Sha1};
use std::cmp::Ordering;
use std::fmt;

pub const TREE_MODE: &[u8] = b"40000";

pub const SUBMODULE_MODE: &[u8] = b"160000";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ObjectType {
    Commit,
    Tree,
    Blob,
    Tag,
}

impl ObjectType {
    pub fn name(self) -> &'static str {
        match self {
            Self::Commit => "commit",
            Self::Tree => "tree",
            Self::Blob => "blob",
            Self::Tag => "tag",
        }
    }

    pub fn from_name(name: &[u8]) -> Option<Self> {
        match name {
            b"commit" => Some(Self::Commit),
            b"tree" => Some(Self::Tree),
            b"blob" => Some(Self::Blob),
            b"tag" => Some(Self::Tag),
            _ => None,
        }
    }
}

impl TryFrom<&[u8]> for ObjectType {
    type Error = ObjectError;

    fn try_from(name: &[u8]) -> Result<Self, ObjectError> {
        Self::from_name(name).ok_or(ObjectError::BadType)
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct ObjectId(pub [u8; ObjectId::LEN]);

impl ObjectId {
    pub const ZERO: Self = Self([0; Self::LEN]);

    pub const LEN: usize = 20;

    pub const HEX_LEN: usize = 40;

    pub fn from_hex(hex: &[u8]) -> Option<Self> {
        if hex.iter().any(u8::is_ascii_uppercase) {
            return None;
        }

        Self::from_any_hex(hex)
    }

    pub(crate) fn from_any_hex(hex: &[u8]) -> Option<Self> {
        let mut id = [0u8; Self::LEN];
        let (pairs, []) = hex.as_chunks::<2>() else {
            return None;
        };

        if pairs.len() != Self::LEN {
            return None;
        }

        for (byte, &[high, low]) in id.iter_mut().zip(pairs) {
            *byte = (nibble(high)? << 4) | nibble(low)?;
        }

        Some(Self(id))
    }

    pub fn to_hex(self) -> String {
        self.to_string()
    }

    pub fn hex(self) -> [u8; Self::HEX_LEN] {
        let mut hex = [0u8; Self::HEX_LEN];
        let (pairs, _) = hex.as_chunks_mut::<2>();

        for (pair, byte) in pairs.iter_mut().zip(self.0) {
            *pair = [hex_digit(byte >> 4), hex_digit(byte & 15)];
        }

        hex
    }
}

pub(crate) fn hex_digit(value: u8) -> u8 {
    match value {
        0..=9 => b'0' | value,
        10 => b'a',
        11 => b'b',
        12 => b'c',
        13 => b'd',
        14 => b'e',
        _ => b'f',
    }
}

fn nibble(digit: u8) -> Option<u8> {
    let value = char::from(digit).to_digit(16)?;

    u8::try_from(value).ok()
}

impl fmt::Display for ObjectId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.0.iter().try_for_each(|b| write!(f, "{b:02x}"))
    }
}

impl fmt::Debug for ObjectId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        fmt::Display::fmt(self, f)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ObjectError {
    TruncatedTree { offset: usize },
    BadMode { offset: usize },
    EmptyName { offset: usize },
    BadCommit { offset: usize },
    OutOfMemory,
    BadType,
}

impl ObjectError {
    pub fn code(&self) -> &'static str {
        match *self {
            Self::TruncatedTree { .. } => "object.truncated_tree",
            Self::BadMode { .. } => "object.bad_mode",
            Self::EmptyName { .. } => "object.empty_name",
            Self::BadCommit { .. } => "object.bad_commit",
            Self::OutOfMemory => "object.out_of_memory",
            Self::BadType => "object.bad_type",
        }
    }
}

impl fmt::Display for ObjectError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::TruncatedTree { offset } => write!(f, "truncated tree entry at {offset}"),
            Self::BadMode { offset } => write!(f, "malformed mode in tree entry at {offset}"),
            Self::EmptyName { offset } => write!(f, "empty filename in tree entry at {offset}"),
            Self::BadCommit { offset } => {
                write!(f, "commit with a bad tree or parent line at {offset}")
            }
            Self::OutOfMemory => write!(f, "no memory for a tree's entries or a commit's parents"),
            Self::BadType => write!(f, "invalid object type"),
        }
    }
}

impl std::error::Error for ObjectError {}

impl crate::CodedError for ObjectError {
    fn code(&self) -> &'static str {
        ObjectError::code(self)
    }

    fn cause_code(&self) -> Option<&'static str> {
        None
    }

    fn blame(&self) -> crate::Blame {
        match self {
            Self::TruncatedTree { .. }
            | Self::BadMode { .. }
            | Self::EmptyName { .. }
            | Self::BadCommit { .. }
            | Self::BadType => crate::Blame::Input,
            Self::OutOfMemory => crate::Blame::Host,
        }
    }
}

pub fn hash(kind: ObjectType, data: &[u8]) -> ObjectId {
    let mut sha = object_digest(kind, data.len());

    sha.update(data);
    ObjectId(sha.finalize().into())
}

pub(crate) fn object_digest(kind: ObjectType, len: usize) -> Sha1 {
    let mut sha = Sha1::new();
    let size = decimal(len as u64);
    let mut digits = &size[..];

    while let [b'0', rest @ ..] = digits
        && !rest.is_empty()
    {
        digits = rest;
    }

    sha.update(kind.name());
    sha.update(b" ");
    sha.update(digits);
    sha.update(b"\0");

    sha
}

fn decimal(mut n: u64) -> [u8; 20] {
    let mut digits = [b'0'; 20];

    for digit in digits.iter_mut().rev() {
        *digit = b'0' | (n % 10) as u8;
        n /= 10;
    }

    digits
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Entry<'a> {
    pub mode: &'a [u8],
    pub name: &'a [u8],
    pub id: ObjectId,
}

pub struct Entries<'a> {
    tree: &'a [u8],
    rest: &'a [u8],
}

pub fn entries(data: &[u8]) -> Entries<'_> {
    Entries {
        tree: data,
        rest: data,
    }
}

impl<'a> Iterator for Entries<'a> {
    type Item = Result<Entry<'a>, ObjectError>;

    fn next(&mut self) -> Option<Self::Item> {
        if self.rest.is_empty() {
            return None;
        }

        let entry = split_entry(self.rest, offset_in(self.tree, self.rest));

        self.rest = match entry {
            Ok((_, rest)) => rest,
            Err(_) => &[],
        };

        Some(entry.map(|(entry, _)| entry))
    }
}

fn offset_in(whole: &[u8], rest: &[u8]) -> usize {
    #[expect(
        clippy::arithmetic_side_effects,
        reason = "rest is a suffix of whole, so never longer"
    )]
    let offset = whole.len() - rest.len();

    offset
}

fn split_entry(tree: &[u8], offset: usize) -> Result<(Entry<'_>, &[u8]), ObjectError> {
    let truncated = ObjectError::TruncatedTree { offset };
    let (mode, after) = split_at_byte(tree, b' ').ok_or(truncated)?;
    let (name, after) = split_at_byte(after, 0).ok_or(truncated)?;
    let (&id, rest) = after.split_first_chunk().ok_or(truncated)?;

    if mode.is_empty() || !mode.iter().all(|b| (b'0'..=b'7').contains(b)) {
        return Err(ObjectError::BadMode { offset });
    }

    if name.is_empty() {
        return Err(ObjectError::EmptyName { offset });
    }

    Ok((
        Entry {
            mode,
            name,
            id: ObjectId(id),
        },
        rest,
    ))
}

fn split_at_byte(bytes: &[u8], byte: u8) -> Option<(&[u8], &[u8])> {
    let mut parts = bytes.splitn(2, |&b| b == byte);

    match (parts.next(), parts.next()) {
        (Some(before), Some(after)) => Some((before, after)),
        _ => None,
    }
}

pub fn parse_tree(data: &[u8]) -> Result<Vec<Entry<'_>>, ObjectError> {
    let mut all = Vec::new();

    for entry in entries(data) {
        all.try_reserve(1).map_err(|_| ObjectError::OutOfMemory)?;
        all.push(entry?);
    }

    Ok(all)
}

fn tree_order(a: &Entry<'_>, b: &Entry<'_>) -> Ordering {
    let slash = |e: &Entry<'_>| if is_directory(e.mode) { &b"/"[..] } else { b"" };

    a.name
        .iter()
        .chain(slash(a))
        .cmp(b.name.iter().chain(slash(b)))
}

fn is_directory(mode: &[u8]) -> bool {
    type_bits(mode) == 0o040000
}

pub(crate) fn type_bits(mode: &[u8]) -> u32 {
    let value = mode
        .iter()
        .fold(0u32, |value, &digit| (value << 3) | u32::from(digit & 7));

    value & 0o170000
}

pub fn encode_tree(entries: &[Entry<'_>]) -> Result<Vec<u8>, ObjectError> {
    let mut sorted: Vec<&Entry<'_>> = Vec::new();
    let mut out = Vec::new();
    let size = entries.iter().try_fold(0usize, |size, e| {
        size.checked_add(e.mode.len())?
            .checked_add(e.name.len())?
            .checked_add(22)
    });

    sorted
        .try_reserve_exact(entries.len())
        .map_err(|_| ObjectError::OutOfMemory)?;
    sorted.extend(entries);
    out.try_reserve_exact(size.ok_or(ObjectError::OutOfMemory)?)
        .map_err(|_| ObjectError::OutOfMemory)?;

    sorted.sort_unstable_by(|a, b| tree_order(a, b));

    for e in sorted {
        out.extend_from_slice(e.mode);
        out.push(b' ');
        out.extend_from_slice(e.name);
        out.push(0);
        out.extend_from_slice(&e.id.0);
    }

    Ok(out)
}

#[derive(Debug, PartialEq, Eq)]
pub struct Commit<'a> {
    pub tree: ObjectId,
    pub parents: Vec<ObjectId>,
    pub author: &'a [u8],
    pub committer: &'a [u8],
    pub message: &'a [u8],
}

pub(crate) struct HeaderLines<'a> {
    rest: &'a [u8],
}

impl<'a> Iterator for HeaderLines<'a> {
    type Item = &'a [u8];

    fn next(&mut self) -> Option<&'a [u8]> {
        if self.rest.is_empty() {
            return None;
        }

        let mut parts = self.rest.splitn(2, |&b| b == b'\n');
        let line = parts.next()?;

        self.rest = parts.next().unwrap_or_default();

        (!line.is_empty()).then_some(line)
    }
}

fn header_lines(data: &[u8]) -> HeaderLines<'_> {
    HeaderLines { rest: data }
}

pub fn parse_commit(data: &[u8]) -> Result<Commit<'_>, ObjectError> {
    let mut commit = Commit {
        tree: ObjectId::ZERO,
        parents: Vec::new(),
        author: b"",
        committer: b"",
        message: b"",
    };
    let mut links = links(data);

    for link in &mut links {
        match link? {
            Link::Tree(tree) => commit.tree = tree,
            Link::Parent(parent) => {
                commit
                    .parents
                    .try_reserve(1)
                    .map_err(|_| ObjectError::OutOfMemory)?;
                commit.parents.push(parent);
            }
        }
    }

    let (mut line, mut lines) = links.rest();

    while let Some(l) = line {
        if commit.author.is_empty()
            && let Some(author) = l.strip_prefix(b"author ")
        {
            commit.author = author;
        }

        if commit.committer.is_empty()
            && let Some(committer) = l.strip_prefix(b"committer ")
        {
            commit.committer = committer;
        }

        line = lines.next();
    }

    commit.message = lines.rest;

    Ok(commit)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Link {
    Tree(ObjectId),
    Parent(ObjectId),
}

pub(crate) struct Links<'a> {
    data: &'a [u8],
    lines: HeaderLines<'a>,
    line: Option<&'a [u8]>,
    at: usize,
    first: bool,
    failed: bool,
}

impl<'a> Links<'a> {
    pub(crate) fn rest(self) -> (Option<&'a [u8]>, HeaderLines<'a>) {
        (self.line, self.lines)
    }
}

impl Iterator for Links<'_> {
    type Item = Result<Link, ObjectError>;

    fn next(&mut self) -> Option<Self::Item> {
        let line = self.line.filter(|_| !self.failed)?;
        let tree = line.strip_prefix(b"tree ").filter(|_| self.first);
        let (hex, link): (&[u8], fn(ObjectId) -> Link) = match tree {
            Some(hex) => (hex, Link::Tree),
            None => (line.strip_prefix(b"parent ")?, Link::Parent),
        };

        self.first = false;

        let Some(id) = ObjectId::from_any_hex(hex) else {
            self.failed = true;

            return Some(Err(ObjectError::BadCommit { offset: self.at }));
        };

        self.at = offset_in(self.data, self.lines.rest);
        self.line = self.lines.next();

        Some(Ok(link(id)))
    }
}

pub(crate) fn links(data: &[u8]) -> Links<'_> {
    let mut lines = header_lines(data);
    let line = lines.next();

    Links {
        data,
        lines,
        line,
        at: 0,
        first: true,
        failed: false,
    }
}

pub fn encode_commit(c: &Commit<'_>) -> Result<Vec<u8>, ObjectError> {
    const TREE: usize = b"tree \n".len() + ObjectId::HEX_LEN;
    const PARENT: usize = b"parent \n".len() + ObjectId::HEX_LEN;
    const KEYS_AND_BLANK: usize = b"author \n".len() + b"committer \n".len() + 1;

    let size = c
        .parents
        .len()
        .checked_mul(PARENT)
        .and_then(|parents| parents.checked_add(TREE))
        .and_then(|size| size.checked_add(KEYS_AND_BLANK))
        .and_then(|size| size.checked_add(c.author.len()))
        .and_then(|size| size.checked_add(c.committer.len()))
        .and_then(|size| size.checked_add(c.message.len()))
        .ok_or(ObjectError::OutOfMemory)?;
    let mut out = Vec::new();

    out.try_reserve_exact(size)
        .map_err(|_| ObjectError::OutOfMemory)?;

    for (key, id) in [(&b"tree "[..], &c.tree)]
        .into_iter()
        .chain(c.parents.iter().map(|parent| (&b"parent "[..], parent)))
    {
        out.extend_from_slice(key);
        out.extend_from_slice(&id.hex());
        out.push(b'\n');
    }

    for (key, value) in [(&b"author "[..], c.author), (b"committer ", c.committer)] {
        out.extend_from_slice(key);
        out.extend_from_slice(value);
        out.push(b'\n');
    }

    out.push(b'\n');
    out.extend_from_slice(c.message);

    Ok(out)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Tag {
    pub object: ObjectId,
    pub kind: ObjectType,
}

pub fn parse_tag(data: &[u8]) -> Option<Tag> {
    let mut lines = header_lines(data);
    let object = lines.next()?.strip_prefix(b"object ")?;
    let kind = lines.next()?.strip_prefix(b"type ")?;

    Some(Tag {
        object: ObjectId::from_any_hex(object)?,
        kind: ObjectType::from_name(kind)?,
    })
}

pub fn tag_target(data: &[u8]) -> Option<ObjectId> {
    parse_tag(data).map(|t| t.object)
}

pub const TAG_HEAD_BYTES: usize = 64;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TagHead {
    Target(ObjectId),
    NoTarget,
    More,
}

pub fn tag_head(z: &[u8], cut: bool) -> Result<TagHead, ZlibError> {
    let mut out = [0; TAG_HEAD_BYTES];
    let zlib::Start {
        made,
        input_ran_out: ran_out,
    } = zlib::inflate_start(z, &mut out)?;
    let head = out.get(..made).ok_or(ZlibError::Invariant)?;
    let second = head
        .iter()
        .enumerate()
        .filter(|&(_, &b)| b == b'\n')
        .nth(1)
        .map(|(at, _)| at);

    match (second, ran_out, cut) {
        (Some(at), _, _) => Ok(head
            .get(..at)
            .and_then(tag_target)
            .map_or(TagHead::NoTarget, TagHead::Target)),
        (None, false, _) => Ok(TagHead::NoTarget),
        (None, true, true) => Ok(TagHead::More),
        (None, true, false) => Err(ZlibError::Truncated),
    }
}

#[cfg(test)]
mod tests {
    #![allow(
        clippy::arithmetic_side_effects,
        clippy::cast_possible_truncation,
        clippy::disallowed_macros,
        clippy::disallowed_methods
    )]

    use super::*;

    const A: ObjectId = ObjectId([0xaa; 20]);
    const B: ObjectId = ObjectId([0xbb; 20]);

    fn entry<'a>(mode: &'a str, name: &'a str) -> Entry<'a> {
        Entry {
            mode: mode.as_bytes(),
            name: name.as_bytes(),
            id: A,
        }
    }

    #[test]
    fn hashes_an_empty_blob_as_git_does() {
        assert_eq!(
            hash(ObjectType::Blob, b"").to_hex(),
            "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391"
        );
    }

    #[test]
    fn reads_and_writes_ids_as_lowercase_hex() {
        let hex = "0123456789abcdef0123456789abcdef01234567";

        assert_eq!(ObjectId::from_hex(hex.as_bytes()).unwrap().to_hex(), hex);
        assert_eq!(ObjectId::from_hex(hex.to_uppercase().as_bytes()), None);
        assert_eq!(ObjectId::from_hex(&hex.as_bytes()[1..]), None);
        assert_eq!(
            ObjectId::from_hex(b"g123456789abcdef0123456789abcdef01234567"),
            None
        );
    }

    #[test]
    fn sorts_a_directory_as_if_its_name_ended_in_a_slash() {
        let tree = encode_tree(&[
            entry("40000", "a"),
            entry("100644", "a.txt"),
            entry("100644", "a-"),
        ])
        .unwrap();
        let names: Vec<&[u8]> = entries(&tree).map(|e| e.unwrap().name).collect();

        assert_eq!(names, [&b"a-"[..], b"a.txt", b"a"]);
    }

    #[test]
    fn refuses_a_tree_cut_inside_an_entry_once() {
        let tree = encode_tree(&[entry("100644", "a"), entry("100644", "b")]).unwrap();
        let cut = &tree[..tree.len() - 1];
        let read: Vec<_> = entries(cut).collect();

        assert_eq!(read.len(), 2);
        assert_eq!(read[1], Err(ObjectError::TruncatedTree { offset: 29 }));

        let between = tree.len() / 2;

        for end in (1..tree.len()).filter(|&end| end != between) {
            assert!(parse_tree(&tree[..end]).is_err(), "prefix of {end} bytes");
        }
    }

    #[test]
    fn reads_a_commit_and_writes_it_back() {
        let data = format!(
            "tree {A}\nparent {B}\nparent {A}\nauthor a <a> 1 +0000\ncommitter c <c> 2 +0000\n\nsubject\n\nbody\n"
        );
        let commit = parse_commit(data.as_bytes()).unwrap();

        assert_eq!(commit.tree, A);
        assert_eq!(commit.parents, [B, A]);
        assert_eq!(commit.author, b"a <a> 1 +0000");
        assert_eq!(commit.committer, b"c <c> 2 +0000");
        assert_eq!(commit.message, b"subject\n\nbody\n");
        assert_eq!(encode_commit(&commit).unwrap(), data.as_bytes());
    }

    #[test]
    fn takes_the_first_author_and_skips_other_headers() {
        let data = format!("tree {A}\nencoding x\nauthor first\nauthor second\ncommitter c\n");
        let commit = parse_commit(data.as_bytes()).unwrap();

        assert_eq!(commit.author, b"first");
        assert_eq!(commit.committer, b"c");
        assert_eq!(commit.message, b"");
    }

    #[test]
    fn refuses_a_commit_whose_tree_or_parent_is_not_an_id_saying_which_line() {
        assert_eq!(
            parse_commit(b"tree 123\n\n"),
            Err(ObjectError::BadCommit { offset: 0 })
        );
        assert_eq!(
            parse_commit(format!("tree {A}\nparent {B}\nparent x\n\n").as_bytes()),
            Err(ObjectError::BadCommit { offset: 94 })
        );
    }

    #[test]
    fn refuses_a_tree_entry_saying_where_it_starts() {
        let good = [&b"100644 a\0"[..], &[1; 20]].concat();

        assert_eq!(
            parse_tree(&[&good[..], b"1x0644 b\0", &[1; 20]].concat()),
            Err(ObjectError::BadMode { offset: 29 })
        );
        assert_eq!(
            parse_tree(&[&good[..], &good, b"100644 \0", &[1; 20]].concat()),
            Err(ObjectError::EmptyName { offset: 58 })
        );
    }

    #[test]
    fn reads_a_commit_and_a_tag_of_16_million_header_lines() {
        let lines = b"x\n".repeat(16 << 20);
        let tag = [format!("object {A}\ntype tag\n").as_bytes(), &lines].concat();
        let commit = [format!("tree {A}\n").as_bytes(), &lines, b"author a\n"].concat();

        assert_eq!(tag_target(&tag), Some(A));
        assert_eq!(parse_commit(&commit).unwrap().author, b"a");
    }

    #[test]
    fn reads_a_tags_object_and_type_from_its_first_two_lines() {
        let tag = format!("object {A}\ntype commit\ntag v1\n\nmessage\n");

        assert_eq!(
            parse_tag(tag.as_bytes()),
            Some(Tag {
                object: A,
                kind: ObjectType::Commit
            })
        );
        assert_eq!(
            tag_target(format!("type commit\nobject {A}\n").as_bytes()),
            None
        );
        assert_eq!(
            tag_target(format!("object {A}\ntype thing\n").as_bytes()),
            None
        );
    }
}

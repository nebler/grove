//! Git's objects: their ids, and the encodings of trees, commits and tags, read the way git
//! reads them.
//!
//! An object's id is the SHA-1 of a header and its content:
//!
//! ```text
//! <type> <size in decimal>\0<content>
//! ```
//!
//! A tree is entries one after another, each a mode in octal, a space, a name, a NUL and the
//! entry's id as 20 bytes:
//!
//! ```text
//! 100644 README\0<20 bytes>40000 src\0<20 bytes>
//! ```
//!
//! A commit and a tag are header lines, a blank line, then a message:
//!
//! ```text
//! tree <40 hex>              object <40 hex>
//! parent <40 hex>            type commit
//! author <ident>             tag v1
//! committer <ident>          tagger <ident>
//!
//! <message>                  <message>
//! ```
//!
//! These refuse what git's own readers refuse: a tree entry whose mode is not octal digits, or
//! whose name is empty, as git's tree walker does (`git ls-tree` says "malformed mode in tree
//! entry" and "empty filename in tree entry"). What else makes an object well formed (entries
//! in order, a name without a slash, a mode without a leading zero) is fsck's job, not this
//! module's: the walker reads such objects, and so does this.

use crate::zlib::{self, ZlibError};
use sha1::{Digest, Sha1};
use std::cmp::Ordering;
use std::fmt;

/// The mode of a tree entry that is a directory, as git writes it (no leading zero).
pub const TREE_MODE: &[u8] = b"40000";

/// The mode of a tree entry that is a submodule's commit.
pub const SUBMODULE_MODE: &[u8] = b"160000";

/// The four kinds of object.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ObjectType {
    Commit,
    Tree,
    Blob,
    Tag,
}

impl ObjectType {
    /// The name git writes in an object's header and prints in `git cat-file -t`.
    pub fn name(self) -> &'static str {
        match self {
            Self::Commit => "commit",
            Self::Tree => "tree",
            Self::Blob => "blob",
            Self::Tag => "tag",
        }
    }

    /// The type a name stands for, or `None` for any other bytes.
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

/// The type a name stands for, as [`ObjectType::from_name`] reads it; for any other bytes
/// [`ObjectError::BadType`], which a binding hands to JavaScript as it is.
impl TryFrom<&[u8]> for ObjectType {
    type Error = ObjectError;

    fn try_from(name: &[u8]) -> Result<Self, ObjectError> {
        Self::from_name(name).ok_or(ObjectError::BadType)
    }
}

/// An object's id: its SHA-1, as the 20 bytes themselves.
///
/// 20 bytes rather than 40 hex characters because that is what packs and trees hold, so reading
/// one copies 20 bytes and allocates nothing, and because a fixed-size array is `Copy` and works
/// as a map key as it is. Hex is only for people and for commit and tag headers.
#[derive(Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct ObjectId(pub [u8; ObjectId::LEN]);

impl ObjectId {
    /// The id git uses for "no object": a ref being created or deleted.
    pub const ZERO: Self = Self([0; Self::LEN]);

    /// The bytes of an id.
    pub const LEN: usize = 20;

    /// The hex digits of an id.
    pub const HEX_LEN: usize = 40;

    /// The id from 40 lowercase hex digits, as git writes ids in commits and tags; `None` for
    /// anything else.
    pub fn from_hex(hex: &[u8]) -> Option<Self> {
        if hex.iter().any(u8::is_ascii_uppercase) {
            return None;
        }

        Self::from_any_hex(hex)
    }

    /// The id from 40 hex digits of either case, as git's `get_oid_hex` reads the ids in a
    /// commit or a tag; `None` for anything else.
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

    /// The id as 40 lowercase hex digits.
    pub fn to_hex(self) -> String {
        self.to_string()
    }

    /// The id as 40 lowercase hex digits, in an array: nothing is allocated. A binding makes
    /// its host's string from it, on a push's path, where [`ObjectId::to_hex`] would allocate.
    pub fn hex(self) -> [u8; Self::HEX_LEN] {
        let mut hex = [0u8; Self::HEX_LEN];
        let (pairs, _) = hex.as_chunks_mut::<2>();

        for (pair, byte) in pairs.iter_mut().zip(self.0) {
            *pair = [hex_digit(byte >> 4), hex_digit(byte & 15)];
        }

        hex
    }
}

/// The lowercase hex digit of `value`, which is under 16.
pub(crate) fn hex_digit(value: u8) -> u8 {
    match value {
        // '0' is 0x30, so its low 4 bits are the digit's value.
        0..=9 => b'0' | value,
        10 => b'a',
        11 => b'b',
        12 => b'c',
        13 => b'd',
        14 => b'e',
        _ => b'f',
    }
}

/// The value of a hex digit of either case.
fn nibble(digit: u8) -> Option<u8> {
    let value = char::from(digit).to_digit(16)?;

    u8::try_from(value).ok()
}

impl fmt::Display for ObjectId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.0.iter().try_for_each(|b| write!(f, "{b:02x}"))
    }
}

// Debug prints the hex too: 20 numbers in a failed assertion are no help to anyone.
impl fmt::Debug for ObjectId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        fmt::Display::fmt(self, f)
    }
}

/// Why an object could not be read.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ObjectError {
    /// A tree ends inside the entry at `offset` of its bytes.
    TruncatedTree { offset: usize },
    /// The mode of the tree entry at `offset` is not one or more octal digits.
    BadMode { offset: usize },
    /// The name of the tree entry at `offset` is empty.
    EmptyName { offset: usize },
    /// The commit's `tree` or `parent` line at `offset` of its bytes does not hold an id.
    BadCommit { offset: usize },
    /// No memory could be had for a tree's entries or a commit's parents.
    OutOfMemory,
    /// A name that is not one of the four types.
    BadType,
}

impl ObjectError {
    /// A stable name for this error, the module first, which a binding hands to JavaScript
    /// unchanged. It never changes once given, whatever the message says.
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
            // git's words (`git hash-object -t`), without the name: those are the caller's bytes.
            Self::BadType => write!(f, "invalid object type"),
        }
    }
}

impl std::error::Error for ObjectError {}

// None of these wraps another error, and none is a limit the caller set.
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

/// The id of an object of type `kind` with content `data`.
///
/// ```
/// use grove_format::object::{ObjectType, hash};
///
/// // `git hash-object -t blob /dev/null`
/// let empty = hash(ObjectType::Blob, b"");
///
/// assert_eq!(empty.to_hex(), "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391");
/// ```
pub fn hash(kind: ObjectType, data: &[u8]) -> ObjectId {
    let mut sha = object_digest(kind, data.len());

    sha.update(data);
    ObjectId(sha.finalize().into())
}

/// The digest of an object's header, ready to take the body in pieces.
pub(crate) fn object_digest(kind: ObjectType, len: usize) -> Sha1 {
    let mut sha = Sha1::new();
    // `usize` is at most 64 bits on every target Rust has, so this cast loses nothing.
    let size = decimal(len as u64);
    // The size without its leading zeros, but for a size of 0 itself.
    let mut digits = &size[..];

    while let [b'0', rest @ ..] = digits
        && !rest.is_empty()
    {
        digits = rest;
    }

    // The header is written in pieces from the stack: its size is fixed, not the input's.
    sha.update(kind.name());
    sha.update(b" ");
    sha.update(digits);
    sha.update(b"\0");

    sha
}

/// `n` in decimal, as all the 20 digits a `u64` can take, with leading zeros, in an array:
/// nothing is allocated.
fn decimal(mut n: u64) -> [u8; 20] {
    let mut digits = [b'0'; 20];

    for digit in digits.iter_mut().rev() {
        // `n % 10` is under 10, so the cast loses nothing, and '0' is 0x30, so its low 4 bits
        // are the digit's value.
        *digit = b'0' | (n % 10) as u8;
        n /= 10;
    }

    digits
}

/// A tree entry as git stores it. The mode and the name borrow from the tree's bytes (`'a`);
/// the name is bytes because git does not require it to be UTF-8.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Entry<'a> {
    pub mode: &'a [u8],
    pub name: &'a [u8],
    pub id: ObjectId,
}

/// A tree's entries one at a time, so a walk holds one entry of a large tree, not all of them.
/// It borrows the tree's bytes (`'a`), and so does every entry it gives.
///
/// After an error it gives nothing more.
pub struct Entries<'a> {
    tree: &'a [u8],
    rest: &'a [u8],
}

/// The entries of the tree `data`, one at a time. The iterator and its entries borrow from
/// `data`.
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

        // A tree that is cut short gives its error once, then ends.
        self.rest = match entry {
            Ok((_, rest)) => rest,
            Err(_) => &[],
        };

        Some(entry.map(|(entry, _)| entry))
    }
}

/// Where `rest`, a suffix of `whole`, starts in it.
fn offset_in(whole: &[u8], rest: &[u8]) -> usize {
    #[expect(
        clippy::arithmetic_side_effects,
        reason = "rest is a suffix of whole, so never longer"
    )]
    let offset = whole.len() - rest.len();

    offset
}

/// The first entry of `tree`, which starts at `offset` of the whole tree, and the bytes after
/// it, checked as git's `decode_tree_entry` checks them. Both borrow from `tree`.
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

/// The bytes before the first `byte` and those after it, both borrowing from `bytes`, or `None`
/// if there is no `byte`.
fn split_at_byte(bytes: &[u8], byte: u8) -> Option<(&[u8], &[u8])> {
    let mut parts = bytes.splitn(2, |&b| b == byte);

    match (parts.next(), parts.next()) {
        (Some(before), Some(after)) => Some((before, after)),
        _ => None,
    }
}

/// Every entry of the tree `data`. The entries borrow from `data`; the vector of them is the
/// caller's.
///
/// # Errors
///
/// [`ObjectError::TruncatedTree`] if the tree ends inside an entry, [`ObjectError::BadMode`]
/// or [`ObjectError::EmptyName`] for an entry git's tree walker refuses, each with where the
/// entry starts, and
/// [`ObjectError::OutOfMemory`] if the entries cannot all be held.
pub fn parse_tree(data: &[u8]) -> Result<Vec<Entry<'_>>, ObjectError> {
    let mut all = Vec::new();

    for entry in entries(data) {
        all.try_reserve(1).map_err(|_| ObjectError::OutOfMemory)?;
        all.push(entry?);
    }

    Ok(all)
}

/// git's order of tree entries: by name, a directory's compared as if it ended in "/". So the
/// directory `a` sorts after the file `a.txt` ("a/" > "a."), as git requires.
fn tree_order(a: &Entry<'_>, b: &Entry<'_>) -> Ordering {
    let slash = |e: &Entry<'_>| if is_directory(e.mode) { &b"/"[..] } else { b"" };

    a.name
        .iter()
        .chain(slash(a))
        .cmp(b.name.iter().chain(slash(b)))
}

/// Whether git counts `mode` a directory. git's tree walker reads a mode's octal digits into a
/// 16-bit unsigned number (a `uint16_t` in v2.50.0's `tree-walk.c`), bits past the 16th
/// falling off, and a directory is one whose type bits are 040000: so "40000" as git writes it, but also "040000" or "40644", which fsck
/// warns of and git still sorts as directories.
fn is_directory(mode: &[u8]) -> bool {
    type_bits(mode) == 0o040000
}

/// The type bits of a tree entry's `mode` (`S_IFMT`), as git's tree walker reads them: 040000
/// a directory, 100000 a file, 120000 a link, 160000 a submodule's commit.
pub(crate) fn type_bits(mode: &[u8]) -> u32 {
    // An octal digit's value is its low 3 bits ('0' is 0x30); a mode the caller made with
    // other bytes is no directory git would see, and reads as some file's mode here.
    let value = mode
        .iter()
        .fold(0u32, |value, &digit| (value << 3) | u32::from(digit & 7));

    value & 0o170000
}

/// Encodes a tree with `entries` in git's order, whatever order they are given in.
///
/// # Errors
///
/// [`ObjectError::OutOfMemory`] if the tree, or the list of its entries in order, cannot be
/// held.
pub fn encode_tree(entries: &[Entry<'_>]) -> Result<Vec<u8>, ObjectError> {
    // The entries are the caller's: they are sorted by reference, not copied.
    let mut sorted: Vec<&Entry<'_>> = Vec::new();
    let mut out = Vec::new();
    // Each entry is its mode, a space, its name, a NUL and 20 bytes of id. A sum past the
    // address space is memory no host has.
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

    // Unstable, because a stable sort allocates its scratch space, infallibly. git's order is
    // total on entries with distinct names, so their order is the same either way. Two entries
    // of one name compare equal only if both are directories or both are not (a file "a" sorts
    // as "a", a directory as "a/"), and such a tree has two entries of one name, which fsck
    // refuses ("duplicateEntries"): those two come out in an order the sort picks, the same
    // for the same input.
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

/// A commit as git reads it. The author, committer and message borrow from the commit's bytes
/// (`'a`); the ids are parsed out, so they outlive them.
#[derive(Debug, PartialEq, Eq)]
pub struct Commit<'a> {
    pub tree: ObjectId,
    pub parents: Vec<ObjectId>,
    pub author: &'a [u8],
    pub committer: &'a [u8],
    pub message: &'a [u8],
}

/// A commit's or tag's header lines, one at a time, up to the first blank line. Once they are
/// read, `rest` is what follows the blank line: the message. Both borrow from the object (`'a`).
///
/// One at a time rather than collected, so an object of millions of short lines costs nothing
/// to read the first two of.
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

        // No newline: the last line, with nothing after it.
        self.rest = parts.next().unwrap_or_default();

        // A blank line ends the header; `rest` is now the message.
        (!line.is_empty()).then_some(line)
    }
}

/// The header lines of the commit or tag `data`, one at a time. The iterator and its lines
/// borrow from `data`.
fn header_lines(data: &[u8]) -> HeaderLines<'_> {
    HeaderLines { rest: data }
}

/// Reads a commit as git's `parse_commit_buffer` does: the tree on the first line, the parents on
/// the lines right after it, then the first author line and the first committer line wherever
/// they are. Other header lines (`encoding`, `gpgsig`) are skipped.
///
/// A commit with no tree line has [`ObjectId::ZERO`] as its tree, and one with no author or
/// committer has them empty: fsck refuses those, this only reads.
///
/// git reads an id's hex digits in either case, and so does this. The id is kept as 20 bytes, so
/// its case is not: a commit with uppercase digits does not re-encode to its own bytes. grove's
/// fsck ([`crate::fsck::check`]) refuses such a commit before it is stored.
///
/// # Errors
///
/// [`ObjectError::BadCommit`] if the tree or a parent line does not hold 40 hex digits, which
/// git refuses to read too, with where the line starts, and [`ObjectError::OutOfMemory`] if the parents cannot all be held.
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

/// A line at the head of a commit that names an object: its tree or a parent.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Link {
    Tree(ObjectId),
    Parent(ObjectId),
}

/// The tree line and the parent lines right after it at the head of a commit, one at a time,
/// read as [`parse_commit`] reads them: a walk follows a commit of any number of parents
/// without collecting them. After an error it yields nothing more. It borrows from the
/// commit's bytes (`'a`).
pub(crate) struct Links<'a> {
    data: &'a [u8],
    lines: HeaderLines<'a>,
    /// The line not read yet, and where it starts in `data`.
    line: Option<&'a [u8]>,
    at: usize,
    /// Whether no line has been read: only the first may be the tree's.
    first: bool,
    failed: bool,
}

impl<'a> Links<'a> {
    /// The first header line after the links, and the lines after that.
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

/// The links at the head of the commit `data`, which they borrow from.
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

/// Encodes a commit: tree, parents, author, committer, a blank line and the message.
///
/// # Errors
///
/// [`ObjectError::OutOfMemory`] if the commit cannot be held.
pub fn encode_commit(c: &Commit<'_>) -> Result<Vec<u8>, ObjectError> {
    // A "tree " or "parent " line is its key, 40 hex digits and a newline; the author and the
    // committer are their key, their value and a newline; then the blank line and the message.
    const TREE: usize = b"tree \n".len() + ObjectId::HEX_LEN;
    const PARENT: usize = b"parent \n".len() + ObjectId::HEX_LEN;
    const KEYS_AND_BLANK: usize = b"author \n".len() + b"committer \n".len() + 1;

    // A sum past the address space is memory no host has.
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

/// What an annotated tag points at, and the type it says that is.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Tag {
    pub object: ObjectId,
    pub kind: ObjectType,
}

/// An annotated tag's object and type, from its first two lines as git reads them; `None` if
/// they are not there. The object's hex digits may be of either case, as for a commit.
pub fn parse_tag(data: &[u8]) -> Option<Tag> {
    let mut lines = header_lines(data);
    let object = lines.next()?.strip_prefix(b"object ")?;
    let kind = lines.next()?.strip_prefix(b"type ")?;

    Some(Tag {
        object: ObjectId::from_any_hex(object)?,
        kind: ObjectType::from_name(kind)?,
    })
}

/// The object an annotated tag points at.
pub fn tag_target(data: &[u8]) -> Option<ObjectId> {
    parse_tag(data).map(|t| t.object)
}

/// The bytes of a stored tag [`tag_head`] inflates: its object and type lines fit in them.
pub const TAG_HEAD_BYTES: usize = 64;

/// What the start of a stored tag's zlib stream says of its target.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TagHead {
    /// Its first two lines name this object, of a type git has.
    Target(ObjectId),
    /// Its first two lines are not an object and a type, or it has no two lines.
    NoTarget,
    /// The bytes given end before its first two lines do: the caller reads the whole stream.
    More,
}

/// The target of the tag whose zlib stream is `z`, or starts with `z` if `cut`, from the first
/// [`TAG_HEAD_BYTES`] bytes it makes, as [`tag_target`] reads it. Its lines must each end in a
/// newline there.
///
/// # Errors
///
/// [`ZlibError::Corrupt`] for bytes that are not a zlib stream, and [`ZlibError::Truncated`] for
/// a whole stream (`cut` false) that ends before it makes its first two lines.
pub fn tag_head(z: &[u8], cut: bool) -> Result<TagHead, ZlibError> {
    let mut out = [0; TAG_HEAD_BYTES];
    let (made, ran_out) = zlib::inflate_start(z, &mut out)?;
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
    // Tests may add, cast, assert, print and copy; clippy.toml allows them the rest.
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
        // `git hash-object -t blob /dev/null`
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

        // Each entry is "100644 a", a NUL and 20 bytes: the second starts at 29.
        assert_eq!(read.len(), 2);
        assert_eq!(read[1], Err(ObjectError::TruncatedTree { offset: 29 }));

        // Every prefix but the one that ends between the two entries.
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
        // The parent line starts after "tree ", 40 digits and a newline.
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

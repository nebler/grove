//! Whether a commit, tree or tag is well formed, by the rules of `git fsck --strict` and of
//! `git index-pack --strict` (as `receive.fsckObjects` runs it): git's errors, and the warnings
//! `--strict` makes errors. A port of git v2.50.0's `fsck.c` (`fsck_commit`, `fsck_tag`,
//! `fsck_ident`, `fsck_tree`, `verify_headers`, `verify_ordered`) by way of grove's TypeScript
//! (`packages/store/src/format/fsck.ts`), whose verdicts this gives.
//!
//! A commit is `tree`, any `parent`s, one `author` and a `committer`, each an id or an ident
//! (`Name <email> <seconds> <+hhmm>`), with no NUL anywhere; a tag is `object`, `type`, `tag`
//! and, in all but the earliest tags, a `tagger`. The header of both ends in a newline and
//! holds no NUL. A tree's entries have the modes git writes, plain names that no filesystem
//! reads as `.git`, ids that are not all zeros, are sorted in git's order and name nothing
//! twice; a `.gitmodules` or `.gitattributes` in it is a file, not a link.
//!
//! What a `.gitmodules` or `.gitattributes` says is [`check_special`]'s, once the caller knows
//! which blobs a tree gives those names ([`special_files`]): git checks them as it meets them
//! in a walk, whatever else names the same blob.
//!
//! Where git and the TypeScript differ, this follows git: it takes a date of 2^63 - 1, which
//! git's `date_overflows` takes; it reads a vertical tab and a form feed in a `.gitmodules` as
//! any other byte, as git's `isspace` does; it leaves an escape before a relative url's first
//! colon undecoded, as git's `url_decode` does; it takes a `file://` url without a host behind
//! `http::`, as git's `url_normalize` does; and it takes an escaped newline in a url's path
//! segment that a later `..` removes, as git, which looks for a newline once it has
//! normalized the url, does.
//!
//! In a few corners this is stricter than git, as the TypeScript is:
//!
//! - an id in uppercase hex in a commit or a tag, which git reads;
//! - a date after more than one space, or a tab, which git skips;
//! - a mode git does not write: git only notes most (it reads 100645 as 100644), and some it
//!   does not even note, as `1100644`, which it reads as 100644 because it keeps a mode in 16
//!   bits; only 100664, which early git wrote, passes beside the five git writes;
//! - a `.gitattributes` that is a symbolic link, which git only notes;
//! - a `.gitmodules` with a NUL or a BOM, or over 1 MiB, and one with a 0xff byte that some git
//!   refuses, whether or not this platform's would (see [`check_special`]).
//!
//! Every problem is an error of its own ([`FsckError`]), which says where the problem is and,
//! for a person, what git's fsck would have said.

mod names;
mod special;
mod url;

pub use names::{is_dot_git, is_dot_gitattributes, is_dot_gitmodules};

use crate::object::{ObjectId, ObjectType, SUBMODULE_MODE, TREE_MODE};
use std::fmt;

/// The mode of a symbolic link.
const LINK_MODE: &[u8] = b"120000";

/// The modes a tree entry may have: the five git writes, and 100664, which early git wrote.
const MODES: [&[u8]; 6] = [
    b"100644",
    b"100755",
    b"100664",
    LINK_MODE,
    TREE_MODE,
    SUBMODULE_MODE,
];

/// fsck.c's `max_tree_entry_len`: a longer name is git's `largePathname`.
const MAX_NAME: usize = 4096;

/// The two files whose content git's fsck checks.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Special {
    Gitmodules,
    Gitattributes,
}

/// Why an object is not well formed, or a special file says what git refuses. Each says where
/// the problem is: `offset` is where, in the object's bytes, the line, the tree entry or the
/// config line with the problem starts.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FsckError {
    /// A commit's or tag's header has a NUL, at `offset`.
    NulInHeader { offset: usize },
    /// A commit's or tag's header does not end in a newline.
    UnterminatedHeader,
    /// A commit does not start with a `tree` line.
    MissingTree,
    /// A commit's `tree` line does not hold 40 lowercase hex digits.
    BadTree { offset: usize },
    /// A `parent` line does not hold 40 lowercase hex digits.
    BadParent { offset: usize },
    /// No `author` line follows the tree and the parents.
    MissingAuthor { offset: usize },
    /// A second `author` line follows the first.
    MultipleAuthors { offset: usize },
    /// No `committer` line follows the author.
    MissingCommitter { offset: usize },
    /// An ident starts with its email.
    MissingName { offset: usize },
    /// An ident's name has a `>`, or the ident has no `<`.
    BadName { offset: usize },
    /// An ident has no space before its `<`.
    MissingSpaceBeforeEmail { offset: usize },
    /// An ident's email has no `>`, or has another `<`.
    BadEmail { offset: usize },
    /// An ident's date and time zone are not ` <digits> <+ or -><4 digits>`.
    BadDate { offset: usize },
    /// An ident's date has a leading zero.
    ZeroPaddedDate { offset: usize },
    /// An ident's date is 2^63 or more, past what git's `time_t` holds.
    DateOutOfRange { offset: usize },
    /// A commit holds a NUL past its header, at `offset`.
    NulInCommit { offset: usize },
    /// A tag does not start with an `object` line holding 40 lowercase hex digits.
    BadObject,
    /// A tag's second line is not `type` and an object type.
    BadType { offset: usize },
    /// A tag's third line is not `tag`.
    MissingTag { offset: usize },
    /// A tree ends inside the entry at `offset`.
    TruncatedTree { offset: usize },
    /// The mode of the entry at `offset` is not octal digits.
    MalformedMode { offset: usize },
    /// The mode of the entry at `offset` starts with a zero.
    ZeroPaddedMode { offset: usize },
    /// The mode of the entry at `offset` is not one git writes.
    BadMode { offset: usize },
    /// The name of the entry at `offset` is empty, `.`, `..` or has a slash.
    BadEntryName { offset: usize },
    /// The name of the entry at `offset` is over 4,096 bytes.
    NameTooLong { offset: usize },
    /// The name of the entry at `offset` is one a filesystem reads as `.git`.
    DotGit { offset: usize },
    /// The id of the entry at `offset` is all zeros.
    NullId { offset: usize },
    /// The entry at `offset` is named `.gitmodules` and is a symbolic link.
    GitmodulesSymlink { offset: usize },
    /// The entry at `offset` is named `.gitattributes` and is a symbolic link.
    GitattributesSymlink { offset: usize },
    /// The entry at `offset` is named `.gitmodules` and is a directory or a submodule.
    GitmodulesNotFile { offset: usize },
    /// The entry at `offset` is named `.gitattributes` and is a directory or a submodule.
    GitattributesNotFile { offset: usize },
    /// The entry at `offset` has the name of an entry before it.
    DuplicateEntry { offset: usize },
    /// The entry at `offset` sorts before the one before it.
    NotSorted { offset: usize },
    /// A `.gitmodules` is over 1 MiB.
    GitmodulesTooLarge,
    /// A `.gitmodules` has a NUL at `offset`.
    GitmodulesNul { offset: usize },
    /// A `.gitmodules` starts with a byte order mark.
    GitmodulesBom,
    /// The submodule section whose header starts at `offset` names a submodule git refuses:
    /// an empty name, or one with a `..` part.
    SubmoduleName { offset: usize },
    /// The `url` at `offset` is one git refuses.
    SubmoduleUrl { offset: usize },
    /// The `path` at `offset` starts with `-`.
    SubmodulePath { offset: usize },
    /// The `update` at `offset` is a command (`!…`).
    SubmoduleUpdate { offset: usize },
    /// A `.gitattributes` is over 100 MiB.
    GitattributesTooLarge,
    /// The `.gitattributes` line at `offset` is 2,048 bytes or more.
    GitattributesLongLine { offset: usize },
    /// No memory could be had for a `.gitmodules` value, or for the names a tree's check holds.
    OutOfMemory,
    /// The names a tree's check must hold would take it past `max` bytes, the caller's room
    /// for them ([`check_within`]). Never from [`check`].
    ScratchTooLarge { max: usize },
    /// This module's own invariant broke: `what` says which. No input reaches it.
    Invariant(&'static str),
}

impl FsckError {
    /// A stable name for this error, the module first, which a binding hands to JavaScript
    /// unchanged. It never changes once given, whatever the message says.
    pub fn code(&self) -> &'static str {
        match *self {
            Self::NulInHeader { .. } => "fsck.nul_in_header",
            Self::UnterminatedHeader => "fsck.unterminated_header",
            Self::MissingTree => "fsck.missing_tree",
            Self::BadTree { .. } => "fsck.bad_tree",
            Self::BadParent { .. } => "fsck.bad_parent",
            Self::MissingAuthor { .. } => "fsck.missing_author",
            Self::MultipleAuthors { .. } => "fsck.multiple_authors",
            Self::MissingCommitter { .. } => "fsck.missing_committer",
            Self::MissingName { .. } => "fsck.missing_name",
            Self::BadName { .. } => "fsck.bad_name",
            Self::MissingSpaceBeforeEmail { .. } => "fsck.missing_space_before_email",
            Self::BadEmail { .. } => "fsck.bad_email",
            Self::BadDate { .. } => "fsck.bad_date",
            Self::ZeroPaddedDate { .. } => "fsck.zero_padded_date",
            Self::DateOutOfRange { .. } => "fsck.date_out_of_range",
            Self::NulInCommit { .. } => "fsck.nul_in_commit",
            Self::BadObject => "fsck.bad_object",
            Self::BadType { .. } => "fsck.bad_type",
            Self::MissingTag { .. } => "fsck.missing_tag",
            Self::TruncatedTree { .. } => "fsck.truncated_tree",
            Self::MalformedMode { .. } => "fsck.malformed_mode",
            Self::ZeroPaddedMode { .. } => "fsck.zero_padded_mode",
            Self::BadMode { .. } => "fsck.bad_mode",
            Self::BadEntryName { .. } => "fsck.bad_entry_name",
            Self::NameTooLong { .. } => "fsck.name_too_long",
            Self::DotGit { .. } => "fsck.dot_git",
            Self::NullId { .. } => "fsck.null_id",
            Self::GitmodulesSymlink { .. } => "fsck.gitmodules_symlink",
            Self::GitattributesSymlink { .. } => "fsck.gitattributes_symlink",
            Self::GitmodulesNotFile { .. } => "fsck.gitmodules_not_file",
            Self::GitattributesNotFile { .. } => "fsck.gitattributes_not_file",
            Self::DuplicateEntry { .. } => "fsck.duplicate_entry",
            Self::NotSorted { .. } => "fsck.not_sorted",
            Self::GitmodulesTooLarge => "fsck.gitmodules_too_large",
            Self::GitmodulesNul { .. } => "fsck.gitmodules_nul",
            Self::GitmodulesBom => "fsck.gitmodules_bom",
            Self::SubmoduleName { .. } => "fsck.submodule_name",
            Self::SubmoduleUrl { .. } => "fsck.submodule_url",
            Self::SubmodulePath { .. } => "fsck.submodule_path",
            Self::SubmoduleUpdate { .. } => "fsck.submodule_update",
            Self::GitattributesTooLarge => "fsck.gitattributes_too_large",
            Self::GitattributesLongLine { .. } => "fsck.gitattributes_long_line",
            Self::OutOfMemory => "fsck.out_of_memory",
            Self::ScratchTooLarge { .. } => "fsck.scratch_too_large",
            Self::Invariant(_) => "fsck.invariant",
        }
    }
}

// The text is the TypeScript's for the same problem, so that what a client is told does not
// change when the store calls this instead. Where the TypeScript adds the name, mode or value
// at fault (`bad mode 100645`, `disallowed submodule name: ..`), this stops before it: those
// are the pusher's bytes, of any size; the offset says where they are.
impl fmt::Display for FsckError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let text = match *self {
            Self::NulInHeader { .. } => "NUL in the header",
            Self::UnterminatedHeader => "unterminated header",
            Self::MissingTree => "missing tree line first",
            Self::BadTree { .. } => "bad tree line",
            Self::BadParent { .. } => "bad parent line",
            Self::MissingAuthor { .. } => "missing author line",
            Self::MultipleAuthors { .. } => "multiple author lines",
            Self::MissingCommitter { .. } => "missing committer line",
            Self::MissingName { .. } => "missing name before the email",
            Self::BadName { .. } => "bad name or missing email",
            Self::MissingSpaceBeforeEmail { .. } => "missing space before the email",
            Self::BadEmail { .. } => "bad email",
            Self::BadDate { .. } => "bad date or time zone",
            Self::ZeroPaddedDate { .. } => "zero-padded date",
            Self::DateOutOfRange { .. } => "date out of range",
            Self::NulInCommit { .. } => "NUL in the commit",
            Self::BadObject => "missing or bad object line",
            Self::BadType { .. } => "missing or bad type line",
            Self::MissingTag { .. } => "missing tag line",
            Self::TruncatedTree { .. } => "truncated tree",
            Self::MalformedMode { .. } => "malformed mode",
            Self::ZeroPaddedMode { .. } => "zero-padded mode",
            Self::BadMode { .. } => "bad mode",
            Self::BadEntryName { .. } => "bad name",
            Self::NameTooLong { .. } => "a name over 4096 bytes",
            Self::DotGit { .. } => "an entry named .git",
            Self::NullId { .. } => "a null oid",
            Self::GitmodulesSymlink { .. } => ".gitmodules is a symbolic link",
            Self::GitattributesSymlink { .. } => ".gitattributes is a symbolic link",
            Self::GitmodulesNotFile { .. } => ".gitmodules is not a file",
            Self::GitattributesNotFile { .. } => ".gitattributes is not a file",
            Self::DuplicateEntry { .. } => "duplicate entry",
            Self::NotSorted { .. } => "entries not sorted",
            Self::GitmodulesTooLarge => ".gitmodules over 1 MiB",
            Self::GitmodulesNul { .. } => "NUL in .gitmodules",
            Self::GitmodulesBom => ".gitmodules starts with a BOM",
            Self::SubmoduleName { .. } => "disallowed submodule name",
            Self::SubmoduleUrl { .. } => "disallowed submodule url",
            Self::SubmodulePath { .. } => "disallowed submodule path",
            Self::SubmoduleUpdate { .. } => "disallowed submodule update setting",
            Self::GitattributesTooLarge => ".gitattributes too large to parse",
            Self::GitattributesLongLine { .. } => ".gitattributes has too long lines to parse",
            Self::OutOfMemory => "no memory to check an object",
            Self::ScratchTooLarge { max } => {
                return write!(f, "the check of a tree would hold over {max} bytes");
            }
            Self::Invariant(what) => return write!(f, "the object check is broken: {what}"),
        };

        f.write_str(text)
    }
}

impl std::error::Error for FsckError {}

// None of these wraps another error, and only the room a caller gave a tree's check is a limit
// the caller set.
impl crate::CodedError for FsckError {
    fn code(&self) -> &'static str {
        FsckError::code(self)
    }

    fn cause_code(&self) -> Option<&'static str> {
        None
    }

    fn is_limit(&self) -> bool {
        matches!(self, Self::ScratchTooLarge { .. })
    }

    fn blame(&self) -> crate::Blame {
        match self {
            Self::NulInHeader { .. }
            | Self::UnterminatedHeader
            | Self::MissingTree
            | Self::BadTree { .. }
            | Self::BadParent { .. }
            | Self::MissingAuthor { .. }
            | Self::MultipleAuthors { .. }
            | Self::MissingCommitter { .. }
            | Self::MissingName { .. }
            | Self::BadName { .. }
            | Self::MissingSpaceBeforeEmail { .. }
            | Self::BadEmail { .. }
            | Self::BadDate { .. }
            | Self::ZeroPaddedDate { .. }
            | Self::DateOutOfRange { .. }
            | Self::NulInCommit { .. }
            | Self::BadObject
            | Self::BadType { .. }
            | Self::MissingTag { .. }
            | Self::TruncatedTree { .. }
            | Self::MalformedMode { .. }
            | Self::ZeroPaddedMode { .. }
            | Self::BadMode { .. }
            | Self::BadEntryName { .. }
            | Self::NameTooLong { .. }
            | Self::DotGit { .. }
            | Self::NullId { .. }
            | Self::GitmodulesSymlink { .. }
            | Self::GitattributesSymlink { .. }
            | Self::GitmodulesNotFile { .. }
            | Self::GitattributesNotFile { .. }
            | Self::DuplicateEntry { .. }
            | Self::NotSorted { .. }
            | Self::GitmodulesTooLarge
            | Self::GitmodulesNul { .. }
            | Self::GitmodulesBom
            | Self::SubmoduleName { .. }
            | Self::SubmoduleUrl { .. }
            | Self::SubmodulePath { .. }
            | Self::SubmoduleUpdate { .. }
            | Self::GitattributesTooLarge
            | Self::GitattributesLongLine { .. } => crate::Blame::Input,
            Self::ScratchTooLarge { .. } => crate::Blame::Limit,
            Self::OutOfMemory | Self::Invariant(_) => crate::Blame::Host,
        }
    }
}

/// Checks the object `data` of type `kind` as `git fsck --strict` does. A blob is any bytes.
///
/// Only a tree's check allocates, and only if a file's name in it may come back as a
/// directory's (the file `a`, then `a.b`, then perhaps the directory `a`): it keeps those
/// names, as git's name stack does. When it keeps the first, it reserves room, once, for one
/// for each entry from there to the end, the most it can keep from then on. So the check of a
/// tree of `e` entries holds at most `e - 1` references to names in the tree, 16 bytes each on
/// a 64-bit host (8 on 32 bits), and frees them before it returns.
///
/// # Errors
///
/// The [`FsckError`] for the first problem found, in the order the TypeScript looks for them,
/// [`FsckError::OutOfMemory`] if a tree's check cannot hold the names it keeps.
pub fn check(kind: ObjectType, data: &[u8]) -> Result<(), FsckError> {
    check_within(kind, data, usize::MAX)
}

/// [`check`], with the names a tree's check holds bounded: where they would take more than
/// `max_scratch` bytes, counted as [`check`] says before any is reserved, the check is refused
/// ([`FsckError::ScratchTooLarge`]) and holds nothing. For a caller with a memory limit of its
/// own, a walk, which gives the room it has left. Problems found before the names are kept
/// come first, as in [`check`].
///
/// # Errors
///
/// As [`check`], and [`FsckError::ScratchTooLarge`].
pub fn check_within(kind: ObjectType, data: &[u8], max_scratch: usize) -> Result<(), FsckError> {
    match kind {
        ObjectType::Blob => Ok(()),
        ObjectType::Tree => check_tree(data, max_scratch),
        ObjectType::Commit => {
            check_header(data)?;
            check_commit(data)
        }
        ObjectType::Tag => {
            check_header(data)?;
            check_tag(data)
        }
    }
}

/// fsck.c's `verify_headers`: no NUL before the blank line, and a header that ends in a newline.
fn check_header(data: &[u8]) -> Result<(), FsckError> {
    let end = data.windows(2).position(|pair| pair == b"\n\n");
    let header = end.and_then(|end| data.get(..end)).unwrap_or(data);

    if let Some(offset) = header.iter().position(|&c| c == 0) {
        return Err(FsckError::NulInHeader { offset });
    }

    if end.is_none() && data.last() != Some(&b'\n') {
        return Err(FsckError::UnterminatedHeader);
    }

    Ok(())
}

/// A commit's or tag's header lines in order: each [`HeaderLines::take`] reads the next line
/// only if it starts with the key asked for. It borrows the object (`'a`).
struct HeaderLines<'a> {
    data: &'a [u8],
    rest: &'a [u8],
}

impl<'a> HeaderLines<'a> {
    fn new(data: &'a [u8]) -> Self {
        Self { data, rest: data }
    }

    /// Where the next line starts.
    fn offset(&self) -> usize {
        offset_in(self.data, self.rest)
    }

    /// The rest of the next line if it starts with `key`, moving past it; otherwise `None`,
    /// staying where it is.
    fn take(&mut self, key: &[u8]) -> Option<&'a [u8]> {
        let after = self.rest.strip_prefix(key)?;
        let mut parts = after.splitn(2, |&c| c == b'\n');
        let line = parts.next()?;

        self.rest = parts.next().unwrap_or_default();

        Some(line)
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

/// Whether `hex` is an id as git writes one: 40 lowercase hex digits.
fn is_id(hex: &[u8]) -> bool {
    ObjectId::from_hex(hex).is_some()
}

/// fsck.c's `fsck_commit`, on a commit whose header is sound.
fn check_commit(data: &[u8]) -> Result<(), FsckError> {
    let mut lines = HeaderLines::new(data);
    let tree = lines.take(b"tree ").ok_or(FsckError::MissingTree)?;

    if !is_id(tree) {
        return Err(FsckError::BadTree { offset: 0 });
    }

    loop {
        let offset = lines.offset();

        match lines.take(b"parent ") {
            Some(parent) if !is_id(parent) => return Err(FsckError::BadParent { offset }),
            Some(_) => {}
            None => break,
        }
    }

    let author_at = lines.offset();
    let author = lines
        .take(b"author ")
        .ok_or(FsckError::MissingAuthor { offset: author_at })?;
    let second = lines.offset();

    if lines.take(b"author ").is_some() {
        return Err(FsckError::MultipleAuthors { offset: second });
    }

    let committer_at = lines.offset();
    let committer = lines
        .take(b"committer ")
        .ok_or(FsckError::MissingCommitter {
            offset: committer_at,
        })?;

    check_ident(author, author_at)?;
    check_ident(committer, committer_at)?;

    // git's nulInCommit is a warning, so an error under --strict.
    match data.iter().position(|&c| c == 0) {
        Some(offset) => Err(FsckError::NulInCommit { offset }),
        None => Ok(()),
    }
}

/// fsck.c's `fsck_tag`, on a tag whose header is sound. Early tags have no tagger: git only
/// notes that.
fn check_tag(data: &[u8]) -> Result<(), FsckError> {
    let mut lines = HeaderLines::new(data);

    if !lines.take(b"object ").is_some_and(is_id) {
        return Err(FsckError::BadObject);
    }

    let type_at = lines.offset();

    if lines
        .take(b"type ")
        .and_then(ObjectType::from_name)
        .is_none()
    {
        return Err(FsckError::BadType { offset: type_at });
    }

    let tag_at = lines.offset();

    if lines.take(b"tag ").is_none() {
        return Err(FsckError::MissingTag { offset: tag_at });
    }

    let tagger_at = lines.offset();

    match lines.take(b"tagger ") {
        Some(tagger) => check_ident(tagger, tagger_at),
        None => Ok(()),
    }
}

/// fsck.c's `fsck_ident` on `ident`, the rest of the line at `offset`:
/// `Name <email> <seconds> <+hhmm>`, with the seconds under 2^63, as git's `date_overflows`
/// wants them on a 64-bit `time_t`.
fn check_ident(ident: &[u8], offset: usize) -> Result<(), FsckError> {
    let angle = |c: &u8| *c == b'<' || *c == b'>';

    if ident.first() == Some(&b'<') {
        return Err(FsckError::MissingName { offset });
    }

    let lt = match ident.iter().position(angle) {
        Some(lt) if ident.get(lt) == Some(&b'<') => lt,
        Some(_) | None => return Err(FsckError::BadName { offset }),
    };

    if lt.checked_sub(1).and_then(|before| ident.get(before)) != Some(&b' ') {
        return Err(FsckError::MissingSpaceBeforeEmail { offset });
    }

    let email = ident.get(lt..).and_then(|e| e.get(1..)).unwrap_or_default();
    let when = match email.iter().position(angle) {
        Some(gt) if email.get(gt) == Some(&b'>') => email.get(gt..).and_then(|w| w.get(1..)),
        Some(_) | None => None,
    }
    .ok_or(FsckError::BadEmail { offset })?;

    check_date(when, offset)
}

/// The date and time zone that end an ident: ` <seconds> <+ or -><hhmm>`, the seconds in
/// decimal without a leading zero and under 2^63. Digits of any number are read in one pass,
/// and never parsed past the 19 a `u64` holds.
fn check_date(when: &[u8], offset: usize) -> Result<(), FsckError> {
    let digits_and_zone = when.strip_prefix(b" ").unwrap_or_default();
    let count = digits_and_zone
        .iter()
        .take_while(|c| c.is_ascii_digit())
        .count();
    let (digits, zone) = digits_and_zone.split_at(count);
    let zone_ok = matches!(zone, [b' ', b'+' | b'-', hhmm @ ..] if hhmm.len() == 4 && hhmm.iter().all(u8::is_ascii_digit));

    if !when.starts_with(b" ") || digits.is_empty() || !zone_ok {
        return Err(FsckError::BadDate { offset });
    }

    if digits.len() > 1 && digits.first() == Some(&b'0') {
        return Err(FsckError::ZeroPaddedDate { offset });
    }

    // Without a leading zero, 20 digits or more are at least 10^19, past 2^63.
    let seconds = (digits.len() <= 19)
        .then(|| {
            digits.iter().try_fold(0u64, |n, &d| {
                n.checked_mul(10)?
                    .checked_add(u64::from(char::from(d).to_digit(10)?))
            })
        })
        .flatten();

    match seconds {
        Some(seconds) if seconds < 1 << 63 => Ok(()),
        Some(_) | None => Err(FsckError::DateOutOfRange { offset }),
    }
}

/// A tree entry as fsck reads it, split but not checked: its mode may be any bytes but a space,
/// its name any but a NUL. The mode and name borrow from the tree (`'a`).
struct RawEntry<'a> {
    offset: usize,
    mode: &'a [u8],
    name: &'a [u8],
    id: ObjectId,
}

/// A tree's entries one at a time, as fsck reads them. It borrows the tree (`'a`). After a
/// truncated entry it gives nothing more.
struct RawEntries<'a> {
    tree: &'a [u8],
    rest: &'a [u8],
}

fn raw_entries(tree: &[u8]) -> RawEntries<'_> {
    RawEntries { tree, rest: tree }
}

impl<'a> Iterator for RawEntries<'a> {
    type Item = Result<RawEntry<'a>, FsckError>;

    fn next(&mut self) -> Option<Self::Item> {
        if self.rest.is_empty() {
            return None;
        }

        let offset = offset_in(self.tree, self.rest);
        let mut parts = self.rest.splitn(2, |&c| c == b' ');
        let mode = parts.next().unwrap_or_default();
        let after_mode = parts.next();
        let entry = after_mode.and_then(|after| {
            let mut parts = after.splitn(2, |&c| c == 0);
            let name = parts.next()?;
            let (&id, rest) = parts.next()?.split_first_chunk::<20>()?;

            Some((name, ObjectId(id), rest))
        });

        // A tree that is cut short gives its error once, then ends.
        let Some((name, id, rest)) = entry else {
            self.rest = &[];

            return Some(Err(FsckError::TruncatedTree { offset }));
        };

        self.rest = rest;

        Some(Ok(RawEntry {
            offset,
            mode,
            name,
            id,
        }))
    }
}

/// The special file a tree entry's name makes it, if any.
fn special_of(name: &[u8]) -> Option<Special> {
    if is_dot_gitmodules(name) {
        Some(Special::Gitmodules)
    } else if is_dot_gitattributes(name) {
        Some(Special::Gitattributes)
    } else {
        None
    }
}

/// What is wrong with one entry on its own, in the order the TypeScript looks.
fn check_entry(e: &RawEntry<'_>) -> Result<(), FsckError> {
    let offset = e.offset;

    if e.mode.is_empty() || !e.mode.iter().all(|c| (b'0'..=b'7').contains(c)) {
        return Err(FsckError::MalformedMode { offset });
    }

    if e.mode.first() == Some(&b'0') {
        return Err(FsckError::ZeroPaddedMode { offset });
    }

    if !MODES.contains(&e.mode) {
        return Err(FsckError::BadMode { offset });
    }

    if matches!(e.name, b"" | b"." | b"..") || e.name.contains(&b'/') {
        return Err(FsckError::BadEntryName { offset });
    }

    if e.name.len() > MAX_NAME {
        return Err(FsckError::NameTooLong { offset });
    }

    if is_dot_git(e.name) {
        return Err(FsckError::DotGit { offset });
    }

    if e.id == ObjectId::ZERO {
        return Err(FsckError::NullId { offset });
    }

    // git reads .gitmodules and .gitattributes, so each must be a file, and not a link.
    let link = e.mode == LINK_MODE;
    let not_file = e.mode == TREE_MODE || e.mode == SUBMODULE_MODE;

    match special_of(e.name) {
        Some(Special::Gitmodules) if link => Err(FsckError::GitmodulesSymlink { offset }),
        Some(Special::Gitattributes) if link => Err(FsckError::GitattributesSymlink { offset }),
        Some(Special::Gitmodules) if not_file => Err(FsckError::GitmodulesNotFile { offset }),
        Some(Special::Gitattributes) if not_file => Err(FsckError::GitattributesNotFile { offset }),
        Some(Special::Gitmodules | Special::Gitattributes) | None => Ok(()),
    }
}

/// How an entry stands to the one before it.
enum Order {
    Sorted,
    Unsorted,
    Duplicate,
}

/// Whether `c` sorts after a name's end and before the `/` a directory's name sorts as if it
/// ended in.
fn less_than_slash(c: u8) -> bool {
    0 < c && c < b'/'
}

/// fsck.c's `verify_ordered`: how `b` stands to `a`, the entry before it, in git's order (by
/// name, a directory's as if it ended in `/`).
///
/// A file and a directory of one name need not be next to each other: `a`, `a.b`, `a/` is in
/// order, and names `a` twice. So, as git does, a file whose name may come back as a
/// directory's is kept in `candidates` until an entry shows it cannot. `tree` is the tree
/// both entries are in, and the names borrow from it (`'a`).
fn order<'a>(
    tree: &[u8],
    a: &RawEntry<'a>,
    b: &RawEntry<'a>,
    candidates: &mut Vec<&'a [u8]>,
    max_scratch: usize,
) -> Result<Order, FsckError> {
    let common = a.name.len().min(b.name.len());
    let (Some(a_start), Some(b_start)) = (a.name.get(..common), b.name.get(..common)) else {
        return Err(FsckError::Invariant("a common length past a name"));
    };

    match a_start.cmp(b_start) {
        std::cmp::Ordering::Less => return Ok(Order::Sorted),
        std::cmp::Ordering::Greater => return Ok(Order::Unsorted),
        std::cmp::Ordering::Equal => {}
    }

    // The byte after the common part, or 0 at the end of a name, which a directory's reads
    // as `/`.
    let after = |e: &RawEntry<'_>| match e.name.get(common) {
        Some(&c) => c,
        None if e.mode == TREE_MODE => b'/',
        None => 0,
    };

    if a.name.len() == common && b.name.len() == common {
        return Ok(Order::Duplicate);
    }

    let (c1, c2) = (after(a), after(b));

    if c1 == 0 && less_than_slash(c2) {
        // A file is kept only as the first of two entries, so from `a` on at most one is kept
        // for each entry from `b` to the end: room for that many, once, and the list never
        // grows past it.
        if candidates.capacity() == 0 {
            let from_b = tree
                .get(b.offset..)
                .ok_or(FsckError::Invariant("an entry past its tree"))?;

            let room = raw_entries(from_b).count();
            let too_large = FsckError::ScratchTooLarge { max: max_scratch };

            if room
                .checked_mul(size_of::<&[u8]>())
                .is_none_or(|bytes| bytes > max_scratch)
            {
                return Err(too_large);
            }

            candidates
                .try_reserve_exact(room)
                .map_err(|_| FsckError::OutOfMemory)?;
        }

        push_candidate(candidates, a.name)?;
    } else if c2 == b'/' && less_than_slash(c1) {
        while let Some(file) = candidates.pop() {
            match b.name.strip_prefix(file) {
                Some([]) => return Ok(Order::Duplicate),
                Some([c, ..]) if less_than_slash(*c) => {
                    push_candidate(candidates, file)?;
                    break;
                }
                Some(_) | None => {}
            }
        }
    }

    Ok(if c1 < c2 {
        Order::Sorted
    } else {
        Order::Unsorted
    })
}

/// Adds `name`, which borrows from the tree (`'a`), to the files kept.
fn push_candidate<'a>(candidates: &mut Vec<&'a [u8]>, name: &'a [u8]) -> Result<(), FsckError> {
    candidates
        .try_reserve(1)
        .map_err(|_| FsckError::OutOfMemory)?;
    candidates.push(name);

    Ok(())
}

/// Whether an entry of the tree `data` before `entry` has its name. Only asked once, of the
/// first entry out of order: the TypeScript calls that entry a duplicate if its name came
/// before, whatever the order says.
fn named_before(data: &[u8], entry: &RawEntry<'_>) -> bool {
    raw_entries(data)
        .map_while(Result::ok)
        .take_while(|e| e.offset < entry.offset)
        .any(|e| e.name == entry.name)
}

/// fsck.c's `fsck_tree`: entries parse, have git's modes and plain names, are sorted, and no
/// name repeats.
fn check_tree(data: &[u8], max_scratch: usize) -> Result<(), FsckError> {
    let mut previous: Option<RawEntry<'_>> = None;
    // Files whose names may come back as a directory's: git's name stack. It grows with the
    // tree, so it is reserved fallibly, and only once one is kept (see `order`).
    let mut candidates = Vec::new();

    for entry in raw_entries(data) {
        let entry = entry?;
        let offset = entry.offset;

        check_entry(&entry)?;

        if let Some(before) = &previous {
            match order(data, before, &entry, &mut candidates, max_scratch)? {
                Order::Sorted => {}
                Order::Duplicate => return Err(FsckError::DuplicateEntry { offset }),
                Order::Unsorted if named_before(data, &entry) => {
                    return Err(FsckError::DuplicateEntry { offset });
                }
                Order::Unsorted => return Err(FsckError::NotSorted { offset }),
            }
        }

        previous = Some(entry);
    }

    Ok(())
}

/// A blob a tree names as a special file, which [`check_special`] then checks.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SpecialFile {
    pub id: ObjectId,
    pub kind: Special,
}

/// The special files of a tree, one at a time. It borrows the tree (`'a`); the ids are
/// copied out of it.
pub struct SpecialFiles<'a> {
    entries: RawEntries<'a>,
}

/// The blobs the tree `data` names `.gitmodules` or `.gitattributes` (in any spelling git
/// reads as those) and that are not symbolic links, whose content git checks too. The iterator
/// borrows `data`. Meant for a
/// tree [`check`] accepts: of any other it gives the special files before the first entry that
/// does not parse, then nothing.
pub fn special_files(data: &[u8]) -> SpecialFiles<'_> {
    SpecialFiles {
        entries: raw_entries(data),
    }
}

impl Iterator for SpecialFiles<'_> {
    type Item = SpecialFile;

    fn next(&mut self) -> Option<SpecialFile> {
        loop {
            let entry = self.entries.next()?.ok()?;

            if entry.mode != LINK_MODE
                && let Some(kind) = special_of(entry.name)
            {
                return Some(SpecialFile { id: entry.id, kind });
            }
        }
    }
}

/// What [`check_special`] says of a special file `kind` of `len` bytes from its length alone:
/// the error of one too large to read, which is the first `check_special` checks, or nothing. A
/// binding whose blob is not in this program's memory (a WebAssembly binding's lies in
/// JavaScript's) asks it before it copies the blob in, so that one too large is refused as the
/// core refuses it, however long, and never copied.
///
/// # Errors
///
/// [`FsckError::GitmodulesTooLarge`] or [`FsckError::GitattributesTooLarge`].
pub fn check_special_len(kind: Special, len: u64) -> Result<(), FsckError> {
    special::check_len(kind, len)
}

/// Checks `blob`, which a tree names as the special file `kind`, as git's fsck does: what a
/// `.gitmodules` says of each submodule, and that a `.gitattributes` fits git's parser.
///
/// # Errors
///
/// The [`FsckError`] for the first problem, with where it starts, and
/// [`FsckError::OutOfMemory`] if a `.gitmodules` value cannot be held.
pub fn check_special(kind: Special, blob: &[u8]) -> Result<(), FsckError> {
    match kind {
        Special::Gitmodules => special::check_gitmodules(blob),
        Special::Gitattributes => special::check_gitattributes(blob),
    }
}

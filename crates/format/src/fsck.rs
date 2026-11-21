mod names;
mod special;
mod url;

pub use names::{is_dot_git, is_dot_gitattributes, is_dot_gitmodules};

use crate::object::{ObjectId, ObjectType, SUBMODULE_MODE, TREE_MODE};
use std::fmt;

const MAX_DATE_DIGITS: usize = 19;
const LINK_MODE: &[u8] = b"120000";

const MODES: [&[u8]; 6] = [
    b"100644",
    b"100755",
    b"100664",
    LINK_MODE,
    TREE_MODE,
    SUBMODULE_MODE,
];

const MAX_NAME: usize = 4096;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Special {
    Gitmodules,
    Gitattributes,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FsckError {
    NulInHeader { offset: usize },
    UnterminatedHeader,
    MissingTree,
    BadTree { offset: usize },
    BadParent { offset: usize },
    MissingAuthor { offset: usize },
    MultipleAuthors { offset: usize },
    MissingCommitter { offset: usize },
    MissingName { offset: usize },
    BadName { offset: usize },
    MissingSpaceBeforeEmail { offset: usize },
    BadEmail { offset: usize },
    BadDate { offset: usize },
    ZeroPaddedDate { offset: usize },
    DateOutOfRange { offset: usize },
    NulInCommit { offset: usize },
    BadObject,
    BadType { offset: usize },
    MissingTag { offset: usize },
    TruncatedTree { offset: usize },
    MalformedMode { offset: usize },
    ZeroPaddedMode { offset: usize },
    BadMode { offset: usize },
    BadEntryName { offset: usize },
    NameTooLong { offset: usize },
    DotGit { offset: usize },
    NullId { offset: usize },
    GitmodulesSymlink { offset: usize },
    GitattributesSymlink { offset: usize },
    GitmodulesNotFile { offset: usize },
    GitattributesNotFile { offset: usize },
    DuplicateEntry { offset: usize },
    NotSorted { offset: usize },
    GitmodulesTooLarge,
    GitmodulesNul { offset: usize },
    GitmodulesBom,
    SubmoduleName { offset: usize },
    SubmoduleUrl { offset: usize },
    SubmodulePath { offset: usize },
    SubmoduleUpdate { offset: usize },
    GitattributesTooLarge,
    GitattributesLongLine { offset: usize },
    OutOfMemory,
    ScratchTooLarge { max: usize },
    Invariant(&'static str),
}

impl FsckError {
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

impl crate::CodedError for FsckError {
    fn code(&self) -> &'static str {
        FsckError::code(self)
    }

    fn cause_code(&self) -> Option<&'static str> {
        None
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

pub fn check(kind: ObjectType, data: &[u8]) -> Result<(), FsckError> {
    check_within(kind, data, usize::MAX)
}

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

struct HeaderLines<'a> {
    data: &'a [u8],
    rest: &'a [u8],
}

impl<'a> HeaderLines<'a> {
    fn new(data: &'a [u8]) -> Self {
        Self { data, rest: data }
    }

    fn offset(&self) -> usize {
        offset_in(self.data, self.rest)
    }

    fn take(&mut self, key: &[u8]) -> Option<&'a [u8]> {
        let after = self.rest.strip_prefix(key)?;
        let mut parts = after.splitn(2, |&c| c == b'\n');
        let line = parts.next()?;

        self.rest = parts.next().unwrap_or_default();

        Some(line)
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

fn is_id(hex: &[u8]) -> bool {
    ObjectId::from_hex(hex).is_some()
}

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

    match data.iter().position(|&c| c == 0) {
        Some(offset) => Err(FsckError::NulInCommit { offset }),
        None => Ok(()),
    }
}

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

    let seconds = (digits.len() <= MAX_DATE_DIGITS)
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

struct RawEntry<'a> {
    offset: usize,
    mode: &'a [u8],
    name: &'a [u8],
    id: ObjectId,
}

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
            let (&id, rest) = parts.next()?.split_first_chunk::<{ ObjectId::LEN }>()?;

            Some((name, ObjectId(id), rest))
        });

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

fn special_of(name: &[u8]) -> Option<Special> {
    if is_dot_gitmodules(name) {
        Some(Special::Gitmodules)
    } else if is_dot_gitattributes(name) {
        Some(Special::Gitattributes)
    } else {
        None
    }
}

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

enum Order {
    Sorted,
    Unsorted,
    Duplicate,
}

fn less_than_slash(c: u8) -> bool {
    0 < c && c < b'/'
}

fn order<'a>(
    tree: &[u8],
    a: &RawEntry<'a>,
    b: &RawEntry<'a>,
    files: &mut FilesThatMayComeBackAsDirectories<'a>,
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
        files.keep(tree, b, a.name, max_scratch)?;
    } else if c2 == b'/' && less_than_slash(c1) && files.one_is_named_as(b.name)? {
        return Ok(Order::Duplicate);
    }

    Ok(if c1 < c2 {
        Order::Sorted
    } else {
        Order::Unsorted
    })
}

struct FilesThatMayComeBackAsDirectories<'a> {
    names: Vec<&'a [u8]>,
}

impl<'a> FilesThatMayComeBackAsDirectories<'a> {
    fn new() -> Self {
        Self { names: Vec::new() }
    }

    fn keep(
        &mut self,
        tree: &[u8],
        next: &RawEntry<'_>,
        name: &'a [u8],
        max_scratch: usize,
    ) -> Result<(), FsckError> {
        if self.names.capacity() == 0 {
            self.reserve_one_for_each_entry_left(tree, next, max_scratch)?;
        }

        self.push(name)
    }

    fn reserve_one_for_each_entry_left(
        &mut self,
        tree: &[u8],
        next: &RawEntry<'_>,
        max_scratch: usize,
    ) -> Result<(), FsckError> {
        let left = tree
            .get(next.offset..)
            .ok_or(FsckError::Invariant("an entry past its tree"))?;
        let room = raw_entries(left).count();

        if room
            .checked_mul(size_of::<&[u8]>())
            .is_none_or(|bytes| bytes > max_scratch)
        {
            return Err(FsckError::ScratchTooLarge { max: max_scratch });
        }

        self.names
            .try_reserve_exact(room)
            .map_err(|_| FsckError::OutOfMemory)
    }

    fn one_is_named_as(&mut self, directory: &'a [u8]) -> Result<bool, FsckError> {
        while let Some(file) = self.names.pop() {
            match directory.strip_prefix(file) {
                Some([]) => return Ok(true),
                Some([c, ..]) if less_than_slash(*c) => {
                    self.push(file)?;
                    break;
                }
                Some(_) | None => {}
            }
        }

        Ok(false)
    }

    fn push(&mut self, name: &'a [u8]) -> Result<(), FsckError> {
        self.names
            .try_reserve(1)
            .map_err(|_| FsckError::OutOfMemory)?;
        self.names.push(name);

        Ok(())
    }
}

fn named_before(data: &[u8], entry: &RawEntry<'_>) -> bool {
    raw_entries(data)
        .map_while(Result::ok)
        .take_while(|e| e.offset < entry.offset)
        .any(|e| e.name == entry.name)
}

fn check_tree(data: &[u8], max_scratch: usize) -> Result<(), FsckError> {
    let mut previous: Option<RawEntry<'_>> = None;
    let mut files = FilesThatMayComeBackAsDirectories::new();

    for entry in raw_entries(data) {
        let entry = entry?;
        let offset = entry.offset;

        check_entry(&entry)?;

        if let Some(before) = &previous {
            match order(data, before, &entry, &mut files, max_scratch)? {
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

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SpecialFile {
    pub id: ObjectId,
    pub kind: Special,
}

pub struct SpecialFiles<'a> {
    entries: RawEntries<'a>,
}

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

pub fn check_special(kind: Special, blob: &[u8]) -> Result<(), FsckError> {
    match kind {
        Special::Gitmodules => special::check_gitmodules(blob),
        Special::Gitattributes => special::check_gitattributes(blob),
    }
}

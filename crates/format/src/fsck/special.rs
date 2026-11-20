//! What a `.gitmodules` or `.gitattributes` blob may say, by git's fsck (`fsck_blob` in git
//! v2.50.0's `fsck.c`).
//!
//! A `.gitmodules` is git config, read as git reads it (`config.c`'s `git_parse_source`): lines
//! of `[section]`, `[section "subsection"]` and `key = value`, with comments, quotes and
//! escapes in values. git stops at the first line it cannot parse, and fsck only notes that;
//! so does this. Each key of a `submodule` section is checked against the options injection
//! and path escapes git has had CVEs for: the submodule's name (`check_submodule_name` in
//! `submodule-config.c`), and its `url`, `path` and `update`.
//!
//! A `.gitattributes` is read up to its first NUL, a line at a time; git's parser reads lines
//! of under 2,048 bytes from a file of at most 100 MiB (`attr.h`).
//!
//! The parser keeps nothing that grows with the blob but the value it is reading, and only the
//! value of a key it checks (a `url`, `path` or `update` in a submodule's section whose name git
//! allows): any other value is read, not kept. A section's name is checked as it is read, once
//! however many keys follow it.
//!
//! git reads these bytes through a C `char`, which is signed on x86 and Apple's arm64 and
//! unsigned on Linux's arm64, and two bytes read differently. A BOM (EF BB BF) at the start
//! git skips only where `char` is unsigned; grove refuses it outright, as the TypeScript does,
//! because read both ways a BOM before a good config would pass where the TypeScript refuses it.
//! (Only one at the start is a BOM: the same three bytes inside a value are text.) The byte 0xff,
//! where `char` is signed, is -1, which is `EOF`: `config_buf_fgetc` returns it having stepped
//! past it, and `get_next_char` then sets the source's `eof`, which nothing clears, and returns a
//! newline (after a CR it returns the CR, and the 0xff is dropped with `eof` left unset). The
//! parser does not stop there: each of its loops goes on reading the bytes after the 0xff,
//! with `eof` set from then on, so a section header is a parse error, a key's name ends at its
//! second byte, the main loop ends at the next newline, and a value runs to its next newline;
//! after a backslash the 0xff is a line continuation, and the value goes on past it. Where
//! `char` is unsigned, 0xff is a byte like any other. A `.gitmodules` with a 0xff is read both
//! ways ([`Char`]), by the one parser, and refused exactly when either reading refuses it: that
//! refuses nothing every git accepts and accepts nothing some git refuses. The reading of 0xff
//! as a byte goes first, so where both refuse, the error is the one the TypeScript, which reads
//! 0xff as a byte, gives too; an error's offset means the same in both. A `.gitmodules` with a
//! NUL, which cuts git's strings short, is refused too, and so is one over 1 MiB: git refuses
//! only one too large to load, real ones are a few KiB, and this bounds what one costs to read
//! (two passes over at most 1 MiB where it holds a 0xff).

use super::url::good_url;
use super::{FsckError, Special};

/// The largest `.gitmodules` grove reads.
const GITMODULES_BYTES: usize = 1 << 20;

/// git's `ATTR_MAX_LINE_LENGTH`: an attribute line must be shorter.
const ATTR_LINE: usize = 2048;

/// git's `ATTR_MAX_FILE_SIZE`.
const ATTR_FILE: usize = 100 << 20;

/// The error of a special file `kind` of `len` bytes that is too large to read, the first check
/// of each: a `.gitmodules` over 1 MiB, a `.gitattributes` over 100 MiB. A length a `usize`
/// cannot hold is over both.
pub(super) fn check_len(kind: Special, len: u64) -> Result<(), FsckError> {
    let (max, error) = match kind {
        Special::Gitmodules => (GITMODULES_BYTES, FsckError::GitmodulesTooLarge),
        Special::Gitattributes => (ATTR_FILE, FsckError::GitattributesTooLarge),
    };

    if usize::try_from(len).map_or(true, |len| len > max) {
        Err(error)
    } else {
        Ok(())
    }
}

/// The UTF-8 byte order mark.
const BOM: &[u8] = b"\xef\xbb\xbf";

/// git's `isspace`, which is ASCII's but for the vertical tab and the form feed: git reads
/// those two as any other byte.
fn is_space(c: u8) -> bool {
    matches!(c, b' ' | b'\t' | b'\n' | b'\r')
}

/// git's `iskeychar`: a letter, a digit or `-`.
fn is_key_char(c: u8) -> bool {
    c.is_ascii_alphanumeric() || c == b'-'
}

/// How the `char` git reads a byte into takes 0xff: the two readings of a `.gitmodules`.
#[derive(Clone, Copy)]
enum Char {
    /// x86's and Apple's arm64's: 0xff is `EOF`.
    Signed,
    /// Linux's arm64's: 0xff is a byte.
    Unsigned,
}

/// git's `config_source` over a blob: its bytes one at a time, CRLF read as LF, and the end as
/// an endless LF; and where `char` is signed, a 0xff read as `get_next_char` reads `EOF`, with
/// the bytes after it still to come. It borrows the blob (`'a`).
struct Source<'a> {
    blob: &'a [u8],
    rest: &'a [u8],
    eof: bool,
    char: Char,
}

impl<'a> Source<'a> {
    fn new(blob: &'a [u8], char: Char) -> Self {
        Self {
            blob,
            rest: blob,
            eof: false,
            char,
        }
    }

    fn next(&mut self) -> u8 {
        let (c, rest) = match (self.rest, self.char) {
            ([b'\r', b'\n', rest @ ..], Char::Signed | Char::Unsigned) => (b'\n', rest),
            // git reads the byte after a CR to see if it is a LF, and puts it back unless it is
            // `EOF`: the 0xff is gone, and `eof` is not set.
            ([b'\r', 0xff, rest @ ..], Char::Signed) => (b'\r', rest),
            ([0xff, rest @ ..], Char::Signed) => {
                self.eof = true;
                self.rest = rest;

                return b'\n';
            }
            ([c, rest @ ..], Char::Signed | Char::Unsigned) => (*c, rest),
            ([], Char::Signed | Char::Unsigned) => {
                self.eof = true;

                return b'\n';
            }
        };

        self.rest = rest;

        c
    }

    /// Where the next byte is in the blob.
    fn offset(&self) -> usize {
        #[expect(
            clippy::arithmetic_side_effects,
            reason = "rest is a suffix of the blob, so never longer"
        )]
        let offset = self.blob.len() - self.rest.len();

        offset
    }
}

/// Why a blob a tree names `.gitmodules` says what git's fsck refuses.
pub(super) fn check_gitmodules(blob: &[u8]) -> Result<(), FsckError> {
    // `usize` is at most 64 bits on every target Rust has, so this cast loses nothing.
    check_len(Special::Gitmodules, blob.len() as u64)?;

    if let Some(offset) = blob.iter().position(|&c| c == 0) {
        return Err(FsckError::GitmodulesNul { offset });
    }

    if blob.starts_with(BOM) {
        return Err(FsckError::GitmodulesBom);
    }

    // The value being read: git's own strbuf, and the only thing here the blob sizes. The second
    // reading reuses it, so it holds no more than the first did.
    let mut value = Vec::new();

    read_config(blob, Char::Unsigned, &mut value)?;

    // Without a 0xff the two readings are one.
    if blob.contains(&0xff) {
        read_config(blob, Char::Signed, &mut value)?;
    }

    Ok(())
}

/// The section a key is in, as far as fsck cares.
#[derive(Clone, Copy)]
enum Section {
    /// Not a submodule's (`[core]`, `[submodule]` with no name, or none yet).
    Other,
    /// A submodule's, whose header starts at `offset`; `good` if git allows its name.
    Submodule { offset: usize, good: bool },
}

/// The keys of a submodule fsck checks.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Key {
    Url,
    Path,
    Update,
    Other,
}

/// Reads the config `blob` as git's `git_parse_source` does with a `char` like `char`, checking
/// each key of a submodule section as git's `fsck_gitmodules_fn` does, until the end or the
/// first line git cannot parse. Each value it keeps is read into `value`.
fn read_config(blob: &[u8], char: Char, value: &mut Vec<u8>) -> Result<(), FsckError> {
    let mut s = Source::new(blob, char);
    let mut comment = false;
    let mut section = Section::Other;

    loop {
        let start = s.offset();
        let c = s.next();

        if c == b'\n' {
            if s.eof {
                return Ok(());
            }

            comment = false;
        } else if comment || is_space(c) {
            continue;
        } else if c == b'#' || c == b';' {
            comment = true;
        } else if c == b'[' {
            match section_header(&mut s, start) {
                Some(header) => section = header,
                None => return Ok(()),
            }
        } else if c.is_ascii_alphabetic() {
            // Only in a submodule's section whose name git allows is a value looked at.
            let keep = matches!(section, Section::Submodule { good: true, .. });

            match key_value(&mut s, c, keep, value)? {
                KeyLine::Bare(key) => check_key(section, key, None, start)?,
                KeyLine::Valued(key) => check_key(section, key, Some(value), start)?,
                KeyLine::Broken => return Ok(()),
            }
        } else {
            return Ok(());
        }
    }
}

/// fsck's check of one key of `section`, starting at `offset`, with its value if it has one.
fn check_key(
    section: Section,
    key: Key,
    value: Option<&[u8]>,
    offset: usize,
) -> Result<(), FsckError> {
    let Section::Submodule {
        offset: header,
        good,
    } = section
    else {
        return Ok(());
    };

    if !good {
        return Err(FsckError::SubmoduleName { offset: header });
    }

    match (key, value) {
        (Key::Url, Some(url)) if !good_url(url) => Err(FsckError::SubmoduleUrl { offset }),
        // git's `looks_like_command_line_option`.
        (Key::Path, Some([b'-', ..])) => Err(FsckError::SubmodulePath { offset }),
        // `parse_submodule_update_type` reads a value starting with `!` as a command to run.
        (Key::Update, Some([b'!', ..])) => Err(FsckError::SubmoduleUpdate { offset }),
        (Key::Url | Key::Path | Key::Update | Key::Other, _) => Ok(()),
    }
}

/// What [`key_value`] read of a line that starts with a key.
enum KeyLine {
    /// The key alone on its line.
    Bare(Key),
    /// The key and a value, which is in the caller's buffer if it was kept.
    Valued(Key),
    /// A line git cannot parse: git stops reading there.
    Broken,
}

/// git's `get_value`: the rest of a key that starts with `first`, then `= value` or the end of
/// the line. The value is put in `value` if `keep` is true and the key is one fsck checks;
/// otherwise it is read and `value` left empty.
fn key_value(
    s: &mut Source<'_>,
    first: u8,
    keep: bool,
    value: &mut Vec<u8>,
) -> Result<KeyLine, FsckError> {
    // The longest key checked is 6 bytes: a longer one is some other key, and is not kept.
    let mut name = [0u8; 6];
    let mut len = 0usize;
    let mut longer = false;
    let mut c = first;

    loop {
        match name.get_mut(len) {
            Some(slot) => {
                *slot = c.to_ascii_lowercase();
                len = len
                    .checked_add(1)
                    .ok_or(FsckError::Invariant("a key of 6 bytes"))?;
            }
            None => longer = true,
        }

        c = s.next();

        if s.eof || !is_key_char(c) {
            break;
        }
    }

    let key = match (longer, name.get(..len)) {
        (false, Some(b"url")) => Key::Url,
        (false, Some(b"path")) => Key::Path,
        (false, Some(b"update")) => Key::Update,
        _ => Key::Other,
    };

    while c == b' ' || c == b'\t' {
        c = s.next();
    }

    if c == b'\n' {
        return Ok(KeyLine::Bare(key));
    }

    value.clear();

    let kept = (keep && key != Key::Other).then_some(value);

    if c != b'=' || !parse_value(s, kept)? {
        return Ok(KeyLine::Broken);
    }

    Ok(KeyLine::Valued(key))
}

/// Adds `c` to the value being read, which is `len` bytes long: counts it, and keeps it if the
/// value is kept.
fn push(value: &mut Option<&mut Vec<u8>>, len: &mut usize, c: u8) -> Result<(), FsckError> {
    *len = len
        .checked_add(1)
        .ok_or(FsckError::Invariant("a value longer than its blob"))?;

    if let Some(value) = value {
        value.try_reserve(1).map_err(|_| FsckError::OutOfMemory)?;
        value.push(c);
    }

    Ok(())
}

/// git's `parse_value`: quotes, escapes (`\t`, `\b`, `\n`, `\\`, `\"` and a line break),
/// comments, and spaces trimmed at both ends, into `value` if it is given (and empty); otherwise
/// the value is only read. False at git's parse error: a quote left open or an unknown escape.
fn parse_value(s: &mut Source<'_>, mut value: Option<&mut Vec<u8>>) -> Result<bool, FsckError> {
    let mut quote = false;
    let mut comment = false;
    // The value's length so far, whether it is kept or not.
    let mut len = 0;
    // Where the spaces at the end begin, as git's trim_len: 0 while there are none.
    let mut trim = 0;

    loop {
        let c = s.next();

        if c == b'\n' {
            if quote {
                return Ok(false);
            }

            if let Some(value) = value
                && trim != 0
            {
                value.truncate(trim);
            }

            return Ok(true);
        }

        if comment {
            continue;
        }

        if is_space(c) && !quote {
            if trim == 0 {
                trim = len;
            }

            // Spaces before the value are skipped.
            if len != 0 {
                push(&mut value, &mut len, c)?;
            }

            continue;
        }

        if !quote && (c == b';' || c == b'#') {
            comment = true;
            continue;
        }

        trim = 0;

        match c {
            b'\\' => {
                let escaped = match s.next() {
                    b'\n' => continue,
                    b't' => b'\t',
                    b'b' => 8,
                    b'n' => b'\n',
                    c @ (b'\\' | b'"') => c,
                    _ => return Ok(false),
                };

                push(&mut value, &mut len, escaped)?;
            }
            b'"' => quote = !quote,
            _ => push(&mut value, &mut len, c)?,
        }
    }
}

/// A section's name as git joins it (`section` or `section.subsection`), checked a byte at a
/// time as it is read rather than kept: whether it is a submodule's, and whether git allows the
/// submodule's name.
///
/// For the header `[submodule "a/.."]`, the name is `submodule.a/..`, and the state after each
/// part of it is:
///
/// ```text
/// read          prefix    empty  named  dots     climbs
/// (nothing)     Some(0)   true   false  Some(0)  false
/// submodule     Some(9)   false  false  Some(0)  false
/// .             Some(10)  false  false  Some(0)  false   all of `submodule.` matched
/// a             Some(10)  false  true   None     false   a part that is not dots
/// /             Some(10)  false  true   Some(0)  false   a new part; the last was no `..`
/// ..            Some(10)  false  true   Some(2)  false
/// ```
///
/// At the `]`, the last part is `..` (`dots` is `Some(2)`): a submodule's section, whose name
/// git refuses.
struct SectionName {
    /// How much of `submodule.` the name has matched so far, or `None` once it differs.
    prefix: Option<usize>,
    /// Whether the name has any byte at all.
    empty: bool,
    /// Whether the submodule's name (what follows `submodule.`) has any byte.
    named: bool,
    /// How many dots the current part of the submodule's name is so far, if it is only dots
    /// and at most three.
    dots: Option<u8>,
    /// Whether a part of the submodule's name is `..`.
    climbs: bool,
}

impl SectionName {
    const SUBMODULE: &'static [u8] = b"submodule.";

    fn new() -> Self {
        Self {
            prefix: Some(0),
            empty: true,
            named: false,
            dots: Some(0),
            climbs: false,
        }
    }

    fn push(&mut self, c: u8) {
        self.empty = false;

        match self.prefix {
            Some(matched) if matched < Self::SUBMODULE.len() => {
                self.prefix = if Self::SUBMODULE.get(matched) == Some(&c) {
                    matched.checked_add(1)
                } else {
                    None
                };
            }
            Some(_) => self.name_byte(c),
            None => {}
        }
    }

    /// git's `check_submodule_name`, a byte at a time: a part of `..` between slashes of either
    /// kind is refused.
    fn name_byte(&mut self, c: u8) {
        self.named = true;

        if c == b'/' || c == b'\\' {
            self.climbs |= self.dots == Some(2);
            self.dots = Some(0);
        } else if c == b'.' {
            self.dots = self.dots.and_then(|n| n.checked_add(1)).filter(|&n| n <= 3);
        } else {
            self.dots = None;
        }
    }

    /// The section the name makes, which started at `offset`; `None` for an empty name, which
    /// git cannot parse.
    fn section(&self, offset: usize) -> Option<Section> {
        if self.empty {
            return None;
        }

        Some(match self.prefix {
            Some(matched) if matched == Self::SUBMODULE.len() => Section::Submodule {
                offset,
                good: self.named && !self.climbs && self.dots != Some(2),
            },
            Some(_) | None => Section::Other,
        })
    }
}

/// git's `get_base_var` and `get_extended_base_var`: `[section]`, `[section.sub]` (lowercased)
/// or `[section "sub"]`, its `[` at `offset`. `None` at git's parse error.
fn section_header(s: &mut Source<'_>, offset: usize) -> Option<Section> {
    let mut name = SectionName::new();

    loop {
        let mut c = s.next();

        if s.eof {
            return None;
        }

        if c == b']' {
            return name.section(offset);
        }

        if !is_space(c) {
            if !is_key_char(c) && c != b'.' {
                return None;
            }

            name.push(c.to_ascii_lowercase());
            continue;
        }

        // `[section "sub"]`: spaces, then the subsection in quotes, where a backslash takes
        // the next byte as it is.
        while is_space(c) {
            if c == b'\n' {
                return None;
            }

            c = s.next();
        }

        if c != b'"' {
            return None;
        }

        name.push(b'.');

        loop {
            let mut c = s.next();

            if c == b'"' {
                break;
            }

            if c == b'\\' {
                c = s.next();
            }

            if c == b'\n' {
                return None;
            }

            name.push(c);
        }

        if s.next() != b']' {
            return None;
        }

        return name.section(offset);
    }
}

/// Why a blob a tree names `.gitattributes` is one git's fsck refuses: one over 100 MiB, or a
/// line before the first NUL of 2,048 bytes or more. One pass, holding nothing.
pub(super) fn check_gitattributes(blob: &[u8]) -> Result<(), FsckError> {
    // `usize` is at most 64 bits on every target Rust has, so this cast loses nothing.
    check_len(Special::Gitattributes, blob.len() as u64)?;

    let text = blob.split(|&c| c == 0).next().unwrap_or_default();
    let mut offset = 0usize;

    for line in text.split(|&c| c == b'\n') {
        if line.len() >= ATTR_LINE {
            return Err(FsckError::GitattributesLongLine { offset });
        }

        // The line and its newline are within the blob.
        offset = offset
            .checked_add(line.len())
            .and_then(|end| end.checked_add(1))
            .ok_or(FsckError::Invariant("a line past the blob"))?;
    }

    Ok(())
}

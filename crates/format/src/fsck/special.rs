use super::url::good_url;
use super::{FsckError, Special};

const GITMODULES_BYTES: usize = 1 << 20;

const LONGEST_KEY: usize = b"update".len();

const ATTR_LINE: usize = 2048;

const ATTR_FILE: usize = 100 << 20;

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

const EOF_AS_SIGNED_CHAR: u8 = 0xff;

const BACKSPACE: u8 = 0x08;

const BOM: &[u8] = b"\xef\xbb\xbf";

fn is_space(c: u8) -> bool {
    matches!(c, b' ' | b'\t' | b'\n' | b'\r')
}

fn is_key_char(c: u8) -> bool {
    c.is_ascii_alphanumeric() || c == b'-'
}

#[derive(Clone, Copy)]
enum Char {
    Signed,
    Unsigned,
}

struct Source<'a> {
    blob: &'a [u8],
    rest: &'a [u8],
    returned_eof: bool,
    char: Char,
}

impl<'a> Source<'a> {
    fn new(blob: &'a [u8], char: Char) -> Self {
        Self {
            blob,
            rest: blob,
            returned_eof: false,
            char,
        }
    }

    fn next(&mut self) -> u8 {
        let (c, rest) = match (self.rest, self.char) {
            ([b'\r', b'\n', rest @ ..], Char::Signed | Char::Unsigned) => (b'\n', rest),
            ([b'\r', EOF_AS_SIGNED_CHAR, rest @ ..], Char::Signed) => (b'\r', rest),
            ([EOF_AS_SIGNED_CHAR, rest @ ..], Char::Signed) => {
                self.returned_eof = true;
                self.rest = rest;

                return b'\n';
            }
            ([c, rest @ ..], Char::Signed | Char::Unsigned) => (*c, rest),
            ([], Char::Signed | Char::Unsigned) => {
                self.returned_eof = true;

                return b'\n';
            }
        };

        self.rest = rest;

        c
    }

    fn offset(&self) -> usize {
        #[expect(
            clippy::arithmetic_side_effects,
            reason = "rest is a suffix of the blob, so never longer"
        )]
        let offset = self.blob.len() - self.rest.len();

        offset
    }
}

pub(super) fn check_gitmodules(blob: &[u8]) -> Result<(), FsckError> {
    check_len(Special::Gitmodules, blob.len() as u64)?;

    if let Some(offset) = blob.iter().position(|&c| c == 0) {
        return Err(FsckError::GitmodulesNul { offset });
    }

    if blob.starts_with(BOM) {
        return Err(FsckError::GitmodulesBom);
    }

    let mut value = Vec::new();

    read_config(blob, Char::Unsigned, &mut value)?;

    if blob.contains(&EOF_AS_SIGNED_CHAR) {
        read_config(blob, Char::Signed, &mut value)?;
    }

    Ok(())
}

#[derive(Clone, Copy)]
enum Section {
    Other,
    Submodule { offset: usize, good: bool },
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Key {
    Url,
    Path,
    Update,
    Other,
}

fn read_config(blob: &[u8], char: Char, value: &mut Vec<u8>) -> Result<(), FsckError> {
    let mut s = Source::new(blob, char);
    let mut comment = false;
    let mut section = Section::Other;

    loop {
        let start = s.offset();
        let c = s.next();

        if c == b'\n' {
            if s.returned_eof {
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
        (Key::Path, Some([b'-', ..])) => Err(FsckError::SubmodulePath { offset }),
        (Key::Update, Some([b'!', ..])) => Err(FsckError::SubmoduleUpdate { offset }),
        (Key::Url | Key::Path | Key::Update | Key::Other, _) => Ok(()),
    }
}

enum KeyLine {
    Bare(Key),
    Valued(Key),
    Broken,
}

fn key_value(
    s: &mut Source<'_>,
    first: u8,
    keep: bool,
    value: &mut Vec<u8>,
) -> Result<KeyLine, FsckError> {
    let mut name = [0u8; LONGEST_KEY];
    let mut len = 0usize;
    let mut longer = false;
    let mut c = first;

    loop {
        match name.get_mut(len) {
            Some(slot) => {
                *slot = c.to_ascii_lowercase();
                len = len
                    .checked_add(1)
                    .ok_or(FsckError::Invariant("a key past the longest"))?;
            }
            None => longer = true,
        }

        c = s.next();

        if s.returned_eof || !is_key_char(c) {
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

fn parse_value(s: &mut Source<'_>, mut value: Option<&mut Vec<u8>>) -> Result<bool, FsckError> {
    let mut quote = false;
    let mut comment = false;
    let mut len = 0;
    let mut trailing_spaces_from: Option<usize> = None;

    loop {
        let c = s.next();

        if c == b'\n' {
            if quote {
                return Ok(false);
            }

            if let Some(value) = value
                && let Some(end) = trailing_spaces_from
            {
                value.truncate(end);
            }

            return Ok(true);
        }

        if comment {
            continue;
        }

        if is_space(c) && !quote {
            if trailing_spaces_from.is_none() && len != 0 {
                trailing_spaces_from = Some(len);
            }

            if len != 0 {
                push(&mut value, &mut len, c)?;
            }

            continue;
        }

        if !quote && (c == b';' || c == b'#') {
            comment = true;
            continue;
        }

        trailing_spaces_from = None;

        match c {
            b'\\' => {
                let escaped = match s.next() {
                    b'\n' => continue,
                    b't' => b'\t',
                    b'b' => BACKSPACE,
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

enum SectionName {
    ReadingPrefix(usize),
    NotASubmodule,
    Submodule(Option<SubmoduleName>),
}

#[derive(Clone, Copy)]
struct SubmoduleName {
    segment: Segment,
    climbs: bool,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Segment {
    Empty,
    Dot,
    DotDot,
    Other,
}

impl SectionName {
    const SUBMODULE: &'static [u8] = b"submodule.";

    fn new() -> Self {
        Self::ReadingPrefix(0)
    }

    fn push(&mut self, c: u8) {
        match self {
            Self::ReadingPrefix(matched) => {
                *self = match matched.checked_add(1) {
                    Some(next) if Self::SUBMODULE.get(*matched) == Some(&c) => {
                        if next == Self::SUBMODULE.len() {
                            Self::Submodule(None)
                        } else {
                            Self::ReadingPrefix(next)
                        }
                    }
                    Some(_) | None => Self::NotASubmodule,
                };
            }
            Self::NotASubmodule => {}
            Self::Submodule(name) => name
                .get_or_insert(SubmoduleName {
                    segment: Segment::Empty,
                    climbs: false,
                })
                .push(c),
        }
    }

    fn section(&self, offset: usize) -> Option<Section> {
        match self {
            Self::ReadingPrefix(0) => None,
            Self::ReadingPrefix(_) | Self::NotASubmodule => Some(Section::Other),
            Self::Submodule(name) => Some(Section::Submodule {
                offset,
                good: name.is_some_and(|n| !n.climbs && n.segment != Segment::DotDot),
            }),
        }
    }
}

impl SubmoduleName {
    fn push(&mut self, c: u8) {
        if c == b'/' || c == b'\\' {
            self.climbs |= self.segment == Segment::DotDot;
            self.segment = Segment::Empty;
            return;
        }

        self.segment = match (self.segment, c) {
            (Segment::Empty, b'.') => Segment::Dot,
            (Segment::Dot, b'.') => Segment::DotDot,
            (Segment::Empty | Segment::Dot | Segment::DotDot | Segment::Other, _) => Segment::Other,
        };
    }
}

fn section_header(s: &mut Source<'_>, offset: usize) -> Option<Section> {
    let mut name = SectionName::new();

    loop {
        let mut c = s.next();

        if s.returned_eof {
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

pub(super) fn check_gitattributes(blob: &[u8]) -> Result<(), FsckError> {
    check_len(Special::Gitattributes, blob.len() as u64)?;

    let text = blob.split(|&c| c == 0).next().unwrap_or_default();
    let mut offset = 0usize;

    for line in text.split(|&c| c == b'\n') {
        if line.len() >= ATTR_LINE {
            return Err(FsckError::GitattributesLongLine { offset });
        }

        offset = offset
            .checked_add(line.len())
            .and_then(|end| end.checked_add(1))
            .ok_or(FsckError::Invariant("a line past the blob"))?;
    }

    Ok(())
}

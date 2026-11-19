//! Names a filesystem reads as `.git`, `.gitmodules` or `.gitattributes`.
//!
//! HFS+ ignores case and some code points; NTFS ignores case, trailing dots and spaces and a
//! stream suffix (`:…`), reads a backslash as a separator, and has 8.3 short names (`git~1`,
//! `gi7eba~1`, `gi7e~123`). This ports git v2.50.0's checks byte for byte, so a name git
//! refuses is refused here too: `utf8.c` (`is_hfs_dot_generic`, `next_hfs_char`,
//! `pick_one_utf8_char`) and `path.c` (`is_ntfs_dotgit`, `is_ntfs_dot_generic`).
//!
//! git reads a name as a C string: past its end every byte is a NUL. [`at`] reads it the same
//! way, so no index here can fall outside the name.

/// The byte at `i` of `name`, or 0 past its end, as git reads a NUL-terminated name.
fn at(name: &[u8], i: usize) -> u8 {
    name.get(i).copied().unwrap_or(0)
}

/// Whether `c` is a UTF-8 continuation byte, `10xxxxxx`.
fn continuation(c: u8) -> bool {
    c & 0xc0 == 0x80
}

/// git's `pick_one_utf8_char`: the code point at `p` and where the next one starts, or `None`
/// for malformed UTF-8 (an overlong form, a surrogate, U+FFFE or U+FFFF, or past U+10FFFF).
fn utf8_at(name: &[u8], p: usize) -> Option<(u32, usize)> {
    // A name is far shorter than the address space; a position past it reads as the end.
    let byte = |k: usize| p.checked_add(k).map_or(0, |i| at(name, i));
    let (s0, s1, s2, s3) = (byte(0), byte(1), byte(2), byte(3));
    let low6 = |c: u8| u32::from(c & 0x3f);

    let (code, len) = if s0 < 0x80 {
        (u32::from(s0), 1)
    } else if s0 & 0xe0 == 0xc0 {
        if !continuation(s1) || s0 & 0xfe == 0xc0 {
            return None;
        }

        ((u32::from(s0 & 0x1f) << 6) | low6(s1), 2)
    } else if s0 & 0xf0 == 0xe0 {
        let overlong = s0 == 0xe0 && s1 & 0xe0 == 0x80;
        let surrogate = s0 == 0xed && s1 & 0xe0 == 0xa0;
        let non_character = s0 == 0xef && s1 == 0xbf && s2 & 0xfe == 0xbe;

        if !continuation(s1) || !continuation(s2) || overlong || surrogate || non_character {
            return None;
        }

        ((u32::from(s0 & 0x0f) << 12) | (low6(s1) << 6) | low6(s2), 3)
    } else if s0 & 0xf8 == 0xf0 {
        let overlong = s0 == 0xf0 && s1 & 0xf0 == 0x80;
        let too_large = (s0 == 0xf4 && s1 > 0x8f) || s0 > 0xf4;

        if !continuation(s1) || !continuation(s2) || !continuation(s3) || overlong || too_large {
            return None;
        }

        (
            (u32::from(s0 & 0x07) << 18) | (low6(s1) << 12) | (low6(s2) << 6) | low6(s3),
            4,
        )
    } else {
        return None;
    };

    Some((code, p.checked_add(len)?))
}

/// Code points HFS+ ignores in names: zero-width joiners, direction marks, the BOM.
const HFS_IGNORED: [u32; 16] = [
    0x200c, 0x200d, 0x200e, 0x200f, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x206a, 0x206b, 0x206c,
    0x206d, 0x206e, 0x206f, 0xfeff,
];

/// git's `is_hfs_dot_generic`: `.` and `needle`, ignoring case and the code points HFS+
/// ignores, then the end or a slash. Malformed UTF-8 reads as the end, as in git: so `.git`
/// and a broken byte is `.git`.
fn is_hfs_dot(name: &[u8], needle: &[u8]) -> bool {
    let mut p = 0;
    // The next code point HFS+ does not ignore, or 0 at the end or at malformed UTF-8.
    let mut next = || {
        while let Some((code, after)) = utf8_at(name, p) {
            p = after;

            if !HFS_IGNORED.contains(&code) {
                return code;
            }
        }

        0
    };

    if next() != u32::from(b'.') {
        return false;
    }

    for &want in needle {
        let c = next();

        // The needles are ASCII: a code point past it matches none of their letters.
        if c > 127 || ascii_lower(c) != u32::from(want) {
            return false;
        }
    }

    let c = next();

    c == 0 || c == u32::from(b'/')
}

/// `c` with an ASCII capital letter made small.
fn ascii_lower(c: u32) -> u32 {
    if (u32::from(b'A')..=u32::from(b'Z')).contains(&c) {
        c | 0x20
    } else {
        c
    }
}

/// Whether `rest` is only spaces and periods up to its end or one of `stops`.
fn only_spaces_and_periods(rest: &[u8], stops: &[u8]) -> bool {
    for &c in rest {
        if stops.contains(&c) {
            return true;
        }

        if c != b' ' && c != b'.' {
            return false;
        }
    }

    // The end of the name, where git reads a NUL.
    true
}

/// git's `is_ntfs_dotgit` on `name`: `.git` or `git~1`, ignoring case but for `~1`, then only
/// spaces and periods up to the end, a separator or a stream suffix.
fn is_ntfs_dot_git(name: &[u8]) -> bool {
    let rest = match name {
        [b'.', g, i, t, rest @ ..] if eq_folded(&[*g, *i, *t], b"git") => rest,
        [g, i, t, b'~', b'1', rest @ ..] if eq_folded(&[*g, *i, *t], b"git") => rest,
        _ => return false,
    };

    only_spaces_and_periods(rest, b"/\\:")
}

/// Whether `bytes` are `word`, ignoring the case of ASCII letters. `word` is lowercase.
fn eq_folded(bytes: &[u8], word: &[u8]) -> bool {
    bytes.len() == word.len()
        && bytes
            .iter()
            .zip(word)
            .all(|(b, w)| b.to_ascii_lowercase() == *w)
}

/// What follows `word` at the start of `name`, ignoring case, as git's strncasecmp reads it:
/// a name that ends early differs from `word`. It borrows from `name`.
fn strip_folded<'a>(name: &'a [u8], word: &[u8]) -> Option<&'a [u8]> {
    let (start, rest) = name.split_at_checked(word.len())?;

    eq_folded(start, word).then_some(rest)
}

/// git's `is_ntfs_dot_generic` on `name`: `.<word>`; the short name of `word`'s first six
/// letters, `~` and a digit from 1 to 4; or the fall-back short name, up to six letters of
/// `hash` (git's prefix for the name), `~`, a digit from 1 to 9 and more digits, eight bytes
/// in all. Each then only spaces and periods up to the end or a stream suffix.
fn is_ntfs_dot(name: &[u8], word: &[u8], hash: &[u8; 6]) -> bool {
    if let [b'.', rest @ ..] = name
        && let Some(after) = strip_folded(rest, word)
    {
        return only_spaces_and_periods(after, b":");
    }

    if let Some([b'~', b'1'..=b'4', after @ ..]) = strip_folded(name, word.get(..6).unwrap_or(word))
    {
        return only_spaces_and_periods(after, b":");
    }

    // The fall-back short name. `i` stays under 10: each turn adds at most 2 to an `i` under 8.
    let mut saw_tilde = false;
    let mut i: usize = 0;

    while i < 8 {
        let c = at(name, i);

        if c == 0 {
            return false;
        }

        if saw_tilde {
            if !c.is_ascii_digit() {
                return false;
            }
        } else if c == b'~' {
            #[expect(clippy::arithmetic_side_effects, reason = "i is under 8")]
            let digit = i + 1;

            if !(b'1'..=b'9').contains(&at(name, digit)) {
                return false;
            }

            i = digit;
            saw_tilde = true;
        } else if i >= 6 || c & 0x80 != 0 || hash.get(i) != Some(&c.to_ascii_lowercase()) {
            return false;
        }

        #[expect(clippy::arithmetic_side_effects, reason = "i is under 9")]
        let next = i + 1;

        i = next;
    }

    only_spaces_and_periods(name.get(i..).unwrap_or_default(), b":")
}

/// Each part of `name` after a backslash, borrowing from it: NTFS reads `a\b` as a path.
fn after_backslashes(name: &[u8]) -> impl Iterator<Item = &[u8]> {
    name.iter()
        .enumerate()
        .filter(|&(_, &c)| c == b'\\')
        .filter_map(|(i, _)| name.get(i.checked_add(1)?..))
}

/// Whether no spelling above can match, found without walking the name. HFS+'s begin with `.`
/// or a code point it ignores (a byte from 0x80 up); NTFS's begin with `.`, `g` or `~` (the
/// short names `git~1`, `gi7eba~1`, `~1234567`), or follow a backslash. Most names are none of
/// these. An empty name is not plain: it is left to the checks, which refuse it.
fn plain(name: &[u8]) -> bool {
    let c = name.first().copied().unwrap_or(b'.');

    c != b'.' && c != b'~' && c | 0x20 != b'g' && c < 0x80 && !name.contains(&b'\\')
}

/// Whether git reads `name` as `.git` (fsck's `hasDotgit`): as HFS+ or NTFS read it, the latter
/// also after any backslash.
pub fn is_dot_git(name: &[u8]) -> bool {
    !plain(name)
        && (is_hfs_dot(name, b"git")
            || is_ntfs_dot_git(name)
            || after_backslashes(name).any(is_ntfs_dot_git))
}

/// Whether git reads `name` as `.gitmodules`, which must be a file and whose content git checks.
pub fn is_dot_gitmodules(name: &[u8]) -> bool {
    let ntfs = |part: &[u8]| is_ntfs_dot(part, b"gitmodules", b"gi7eba");

    !plain(name)
        && (is_hfs_dot(name, b"gitmodules") || ntfs(name) || after_backslashes(name).any(ntfs))
}

/// Whether git reads `name` as `.gitattributes`. Unlike the other two, git does not look for it
/// after a backslash.
pub fn is_dot_gitattributes(name: &[u8]) -> bool {
    !plain(name)
        && (is_hfs_dot(name, b"gitattributes") || is_ntfs_dot(name, b"gitattributes", b"gi7d29"))
}

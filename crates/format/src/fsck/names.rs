fn at(name: &[u8], i: usize) -> u8 {
    name.get(i).copied().unwrap_or(0)
}

fn continuation(c: u8) -> bool {
    c & 0xc0 == 0x80
}

fn utf8_at(name: &[u8], p: usize) -> Option<(u32, usize)> {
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

const HFS_IGNORED: [u32; 16] = [
    0x200c, 0x200d, 0x200e, 0x200f, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x206a, 0x206b, 0x206c,
    0x206d, 0x206e, 0x206f, 0xfeff,
];

fn is_hfs_dot(name: &[u8], needle: &[u8]) -> bool {
    let mut p = 0;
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

        if c > 127 || ascii_lower(c) != u32::from(want) {
            return false;
        }
    }

    let c = next();

    c == 0 || c == u32::from(b'/')
}

fn ascii_lower(c: u32) -> u32 {
    if (u32::from(b'A')..=u32::from(b'Z')).contains(&c) {
        c | 0x20
    } else {
        c
    }
}

fn only_spaces_and_periods(rest: &[u8], stops: &[u8]) -> bool {
    for &c in rest {
        if stops.contains(&c) {
            return true;
        }

        if c != b' ' && c != b'.' {
            return false;
        }
    }

    true
}

fn is_ntfs_dot_git(name: &[u8]) -> bool {
    let rest = match name {
        [b'.', g, i, t, rest @ ..] if eq_folded(&[*g, *i, *t], b"git") => rest,
        [g, i, t, b'~', b'1', rest @ ..] if eq_folded(&[*g, *i, *t], b"git") => rest,
        _ => return false,
    };

    only_spaces_and_periods(rest, b"/\\:")
}

fn eq_folded(bytes: &[u8], word: &[u8]) -> bool {
    bytes.len() == word.len()
        && bytes
            .iter()
            .zip(word)
            .all(|(b, w)| b.to_ascii_lowercase() == *w)
}

fn strip_folded<'a>(name: &'a [u8], word: &[u8]) -> Option<&'a [u8]> {
    let (start, rest) = name.split_at_checked(word.len())?;

    eq_folded(start, word).then_some(rest)
}

const SHORT_NAME_LEN: usize = 8;
const SHORT_NAME_PREFIX_LEN: usize = 6;
const FIRST_SHORT_NAMES_OF_A_PREFIX: std::ops::RangeInclusive<u8> = b'1'..=b'4';
const FIRST_DIGIT_AFTER_THE_TILDE: std::ops::RangeInclusive<u8> = b'1'..=b'9';

fn is_ntfs_dot(name: &[u8], word: &[u8], hash: &[u8; SHORT_NAME_PREFIX_LEN]) -> bool {
    if let [b'.', rest @ ..] = name
        && let Some(after) = strip_folded(rest, word)
    {
        return only_spaces_and_periods(after, b":");
    }

    is_short_name_of_its_first_letters(name, word) || is_hashed_short_name(name, hash)
}

fn is_short_name_of_its_first_letters(name: &[u8], word: &[u8]) -> bool {
    let prefix = word.get(..SHORT_NAME_PREFIX_LEN).unwrap_or(word);

    match strip_folded(name, prefix) {
        Some([b'~', n, after @ ..]) if FIRST_SHORT_NAMES_OF_A_PREFIX.contains(n) => {
            only_spaces_and_periods(after, b":")
        }
        Some(_) | None => false,
    }
}

fn is_hashed_short_name(name: &[u8], hash: &[u8; SHORT_NAME_PREFIX_LEN]) -> bool {
    let mut saw_tilde = false;
    let mut i: usize = 0;

    while i < SHORT_NAME_LEN {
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

            if !FIRST_DIGIT_AFTER_THE_TILDE.contains(&at(name, digit)) {
                return false;
            }

            i = digit;
            saw_tilde = true;
        } else if i >= SHORT_NAME_PREFIX_LEN
            || !c.is_ascii()
            || hash.get(i) != Some(&c.to_ascii_lowercase())
        {
            return false;
        }

        #[expect(clippy::arithmetic_side_effects, reason = "i is under 9")]
        let next = i + 1;

        i = next;
    }

    only_spaces_and_periods(name.get(i..).unwrap_or_default(), b":")
}

fn after_backslashes(name: &[u8]) -> impl Iterator<Item = &[u8]> {
    name.iter()
        .enumerate()
        .filter(|&(_, &c)| c == b'\\')
        .filter_map(|(i, _)| name.get(i.checked_add(1)?..))
}

const GITMODULES_NTFS_SHORT_PREFIX: &[u8; SHORT_NAME_PREFIX_LEN] = b"gi7eba";
const GITATTRIBUTES_NTFS_SHORT_PREFIX: &[u8; SHORT_NAME_PREFIX_LEN] = b"gi7d29";

fn no_spelling_can_match(name: &[u8]) -> bool {
    let first = name.first().copied().unwrap_or(b'.');
    let may_begin_a_spelling =
        first == b'.' || first == b'~' || first.eq_ignore_ascii_case(&b'g') || !first.is_ascii();

    !may_begin_a_spelling && !name.contains(&b'\\')
}

pub fn is_dot_git(name: &[u8]) -> bool {
    !no_spelling_can_match(name)
        && (is_hfs_dot(name, b"git")
            || is_ntfs_dot_git(name)
            || after_backslashes(name).any(is_ntfs_dot_git))
}

pub fn is_dot_gitmodules(name: &[u8]) -> bool {
    let ntfs = |part: &[u8]| is_ntfs_dot(part, b"gitmodules", GITMODULES_NTFS_SHORT_PREFIX);

    !no_spelling_can_match(name)
        && (is_hfs_dot(name, b"gitmodules") || ntfs(name) || after_backslashes(name).any(ntfs))
}

pub fn is_dot_gitattributes(name: &[u8]) -> bool {
    !no_spelling_can_match(name)
        && (is_hfs_dot(name, b"gitattributes")
            || is_ntfs_dot(name, b"gitattributes", GITATTRIBUTES_NTFS_SHORT_PREFIX))
}

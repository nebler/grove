//! The TypeScript's verdicts on objects, special files, names and ref names, which the crate
//! must give too, so the store can call the crate instead without a client seeing a change.
//!
//! `check-vectors.bin` is written by `packages/store/scripts/check-vectors.ts`: every case of
//! `fsck.test.ts`, `names.test.ts` and `numbers.test.ts`, seeded mutations of them, the cases
//! where the crate follows git rather than the TypeScript ([`DIFFERS`]), and a `.gitmodules`
//! with 0xff where the crate's two readings give the TypeScript's verdict. Each case is a name,
//! a kind, the bytes and the TypeScript's answer, each string after its length as 4 bytes,
//! lowest first. It needs no git, so it runs on 32 bits too.

// Tests may unwrap, panic, index, add, cast, assert, print and copy: a failure is the test failing. clippy.toml
// allows the first three in test functions only, not in the helpers beside them.
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    clippy::arithmetic_side_effects,
    clippy::cast_possible_truncation,
    clippy::disallowed_macros,
    clippy::disallowed_methods
)]

use grove_format::fsck::{
    FsckError, Special, check, check_special, is_dot_git, is_dot_gitattributes, is_dot_gitmodules,
};
use grove_format::object::ObjectType;
use grove_format::request::valid_ref_name;

const CASES: &[u8] = include_bytes!("check-vectors.bin");

/// The cases where the crate follows git and the TypeScript does not, with the crate's answer
/// (empty for none). The TypeScript's must be another.
const DIFFERS: &[(&str, &str)] = &[
    // git's date_overflows allows up to 2^63 - 1; the TypeScript refuses 2^63 - 1 itself.
    ("a date of 9223372036854775807 (19 digits)", ""),
    // git's isspace is not ASCII's: a vertical tab or a form feed is any other byte.
    (
        "git differs: a vertical tab before a path that is an option",
        "",
    ),
    ("git differs: a form feed before a section header", ""),
    // git's url_decode leaves what is before the first colon as it is.
    (
        "git differs: an escaped newline before a relative url's colon",
        "",
    ),
    // git's url_normalize allows a file:// URL without a host.
    (
        "git differs: an http:: url of a file:// url without a host",
        "",
    ),
    ("git differs: an http:: url of file:// alone", ""),
    // git looks for a newline in the URL normalized, which drops a segment a .. removes.
    (
        "git differs: an escaped newline in a segment a .. removes",
        "",
    ),
    (
        "git differs: an escaped newline in the last segment but a .. that removes it",
        "",
    ),
    // git's receive-pack refuses to make a ref of one part under refs/ ("funny refname").
    ("the ref refs/x (6 bytes)", ""),
    // Where git reads through a signed char, 0xff is the end of the file but for the bytes
    // after it, which are read on: the crate refuses what that reading or the other refuses.
    (
        "git differs: 0xff after a url going above its root",
        "disallowed submodule url",
    ),
    (
        "git differs: 0xff after a backslash, then a path that is an option",
        "disallowed submodule path",
    ),
    (
        "git differs: 0xff after a CR, then a bad name",
        "disallowed submodule name",
    ),
    (
        "git differs: 0xff after a bare key, under a bad name",
        "disallowed submodule name",
    ),
    (
        "git differs: 0xff after the spaces after a key, under a bad name",
        "disallowed submodule name",
    ),
    (
        "git differs: 0xff after a backslash in a value, under a bad name",
        "disallowed submodule name",
    ),
];

/// The problems whose TypeScript text goes on with the bytes at fault, after a space or a
/// colon and a space, where the crate's stops.
const NAMES_THE_BYTES: &[&str] = &[
    "fsck.bad_mode",
    "fsck.bad_entry_name",
    "fsck.duplicate_entry",
    "fsck.submodule_name",
    "fsck.submodule_url",
    "fsck.submodule_path",
    "fsck.submodule_update",
];

/// Splits the next length-prefixed byte string off the front of `rest`.
fn sized<'a>(rest: &mut &'a [u8]) -> &'a [u8] {
    let (length, after) = rest.split_at(4);
    let length = u32::from_le_bytes(length.try_into().unwrap()) as usize;
    let (bytes, after) = after.split_at(length);

    *rest = after;

    bytes
}

/// One case of the file.
struct Case<'a> {
    what: &'a str,
    kind: u8,
    bytes: &'a [u8],
    answer: &'a [u8],
}

fn cases() -> Vec<Case<'static>> {
    let mut rest = CASES;
    let mut all = Vec::new();

    while !rest.is_empty() {
        let what = std::str::from_utf8(sized(&mut rest)).unwrap();
        let (&kind, after) = rest.split_first().unwrap();

        rest = after;

        let bytes = sized(&mut rest);
        let answer = sized(&mut rest);

        all.push(Case {
            what,
            kind,
            bytes,
            answer,
        });
    }

    all
}

/// The crate's verdict on a case: the problem, if any, and for names and ref names the answer
/// written as the script writes it.
fn verdict(c: &Case<'_>) -> Result<Option<FsckError>, String> {
    let object = |kind| check(kind, c.bytes).err();

    Ok(match c.kind {
        0 => object(ObjectType::Commit),
        1 => object(ObjectType::Tree),
        2 => object(ObjectType::Tag),
        3 => check_special(Special::Gitmodules, c.bytes).err(),
        4 => check_special(Special::Gitattributes, c.bytes).err(),
        5 => {
            let names = [
                (is_dot_git(c.bytes), ".git"),
                (is_dot_gitmodules(c.bytes), ".gitmodules"),
                (is_dot_gitattributes(c.bytes), ".gitattributes"),
            ];
            let read: Vec<&str> = names
                .iter()
                .filter(|(is, _)| *is)
                .map(|(_, n)| *n)
                .collect();

            return Err(read.join(" "));
        }
        // The TypeScript's names are of refs a push makes or moves.
        6 => {
            return Err(if valid_ref_name(c.bytes, false) {
                "valid"
            } else {
                ""
            }
            .to_owned());
        }
        kind => panic!("no kind {kind}"),
    })
}

/// Whether the crate's answer is the TypeScript's: the same text, or the same text up to
/// where the TypeScript's goes on with the bytes at fault.
fn agrees(ours: &Result<Option<FsckError>, String>, theirs: &[u8]) -> bool {
    match ours {
        Err(answer) => answer.as_bytes() == theirs,
        Ok(None) => theirs.is_empty(),
        Ok(Some(e)) => {
            let text = e.to_string();
            let goes_on = |sep: &str| theirs.starts_with(format!("{text}{sep}").as_bytes());

            theirs == text.as_bytes()
                || (NAMES_THE_BYTES.contains(&e.code()) && (goes_on(" ") || goes_on(": ")))
        }
    }
}

/// The crate's answer as the script would write it.
fn written(ours: &Result<Option<FsckError>, String>) -> String {
    match ours {
        Err(answer) => answer.clone(),
        Ok(None) => String::new(),
        Ok(Some(e)) => e.to_string(),
    }
}

#[test]
fn gives_the_typescripts_answer_on_every_case_but_where_it_follows_git() {
    let all = cases();
    let mut wrong = Vec::new();

    for c in &all {
        let ours = verdict(c);
        let theirs = String::from_utf8_lossy(c.answer);

        match DIFFERS.iter().find(|(what, _)| *what == c.what) {
            Some((_, answer)) => {
                if written(&ours) != *answer || agrees(&ours, c.answer) {
                    wrong.push(format!(
                        "{}: the crate {:?}, the TypeScript {theirs:?}",
                        c.what,
                        written(&ours)
                    ));
                }
            }
            None if !agrees(&ours, c.answer) => {
                wrong.push(format!(
                    "{}: the crate {:?}, the TypeScript {theirs:?}",
                    c.what,
                    written(&ours)
                ));
            }
            None => {}
        }
    }

    assert_eq!(wrong, Vec::<String>::new());
    assert_eq!(all.len(), 925);
}

#[test]
fn every_case_git_decides_differently_is_in_the_file() {
    let all = cases();

    for (what, _) in DIFFERS {
        assert_eq!(all.iter().filter(|c| c.what == *what).count(), 1, "{what}");
    }
}

#[test]
fn the_file_has_mutations_and_refusals_of_every_kind() {
    let all = cases();

    assert!(
        all.iter()
            .filter(|c| c.what.contains(", a byte flipped"))
            .count()
            > 200
    );
    assert!(
        all.iter()
            .filter(|c| c.what.contains(", a name respelled"))
            .count()
            > 50
    );

    for kind in 0..=4 {
        let refused = all
            .iter()
            .filter(|c| c.kind == kind && !c.answer.is_empty())
            .count();
        let accepted = all
            .iter()
            .filter(|c| c.kind == kind && c.answer.is_empty())
            .count();

        assert!(
            refused > 0 && accepted > 0,
            "kind {kind}: {refused} refused, {accepted} accepted"
        );
    }
}

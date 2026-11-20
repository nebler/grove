//! The object checks and the request parsers on crafted input: every prefix of a valid input,
//! the bounds the TypeScript's `bounds.test.ts` and `numbers.test.ts` state, where each error
//! says the problem is, and each claim of the two modules' docs; and the reading of a request's
//! whole body and the advertisement, its bytes written out. No git: these run on 32 bits too.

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
    FsckError, Special, SpecialFile, check, check_special, check_special_len, check_within,
    is_dot_git, is_dot_gitattributes, is_dot_gitmodules, special_files,
};
use grove_format::object::{ObjectId, ObjectType};
use grove_format::pktline::{self, Bound, FLUSH, Line, Lines, PktError, encode};
use grove_format::request::{
    AdvertisedRef, Body, BodyError, Command, Fetch, Framing, Head, LsRefs, MAX_REF_NAME,
    Negotiation, Refused, RequestError, Service, V1, V2, advertisement, push_commands, read_push,
    read_v1, read_v2, ref_name_str, v1, v2, valid_ref_name,
};

const A: ObjectId = ObjectId([0xaa; 20]);
const B: ObjectId = ObjectId([0xbb; 20]);
const ZERO_HEX: &str = "0000000000000000000000000000000000000000";

/// A tree of `entries` (mode, name, id) as given, in that order.
fn tree(entries: &[(&str, &[u8], ObjectId)]) -> Vec<u8> {
    entries
        .iter()
        .flat_map(|(mode, name, id)| [mode.as_bytes(), b" ", name, b"\0", &id.0].concat())
        .collect()
}

/// A commit with `date` as the author's seconds.
fn dated(date: &str) -> Vec<u8> {
    format!("tree {A}\nauthor a <a> {date} +0000\ncommitter a <a> 0 +0000\n\nx\n").into_bytes()
}

/// Lines as `pktline::read` reads them from `lines` encoded, each one a pkt-line, then a flush.
fn read(lines: &[&[u8]]) -> Vec<u8> {
    let mut buf = Vec::new();

    for l in lines {
        if *l == b"DELIM" {
            buf.extend_from_slice(pktline::DELIM);
        } else {
            buf.extend(encode(l).unwrap());
        }
    }

    buf.extend_from_slice(FLUSH);
    buf
}

const ANY: Bound = Bound {
    lines: usize::MAX,
    bytes: usize::MAX,
};

fn lines(buf: &[u8]) -> Lines<'_> {
    pktline::read(buf, 0, ANY).unwrap()
}

#[test]
fn every_prefix_of_a_valid_commit_tag_and_tree_is_a_verdict_and_the_whole_passes() {
    let commit = dated("1700000000");
    let tag = format!("object {A}\ntype commit\ntag v1\ntagger a <a> 0 +0000\n\nm\n").into_bytes();
    let tree = tree(&[
        ("100644", b".gitmodules", A),
        ("40000", b"d", B),
        ("120000", b"l", A),
    ]);

    for (kind, data) in [
        (ObjectType::Commit, &commit),
        (ObjectType::Tag, &tag),
        (ObjectType::Tree, &tree),
    ] {
        assert_eq!(check(kind, data), Ok(()));

        for end in 0..data.len() {
            let _verdict = check(kind, &data[..end]);
            let _named: Vec<SpecialFile> = special_files(&data[..end]).collect();
        }
    }
}

#[test]
fn every_prefix_of_a_gitmodules_and_a_gitattributes_is_a_verdict() {
    let modules = b"[submodule \"lib\"] ; c\n\tpath = lib\n\turl = \"https://u@example.com:8080/a/../lib.git\"\n\tupdate = rebase\n";
    let attributes = b"*.c text\n*.bin binary\n";

    assert_eq!(check_special(Special::Gitmodules, modules), Ok(()));
    assert_eq!(check_special(Special::Gitattributes, attributes), Ok(()));

    for end in 0..modules.len() {
        let _verdict = check_special(Special::Gitmodules, &modules[..end]);
    }

    for end in 0..attributes.len() {
        let _verdict = check_special(Special::Gitattributes, &attributes[..end]);
    }
}

#[test]
fn a_date_of_16_million_digits_is_out_of_range_and_2_to_the_63_less_1_is_not() {
    let offset = format!("tree {A}\n").len();

    assert_eq!(
        check(ObjectType::Commit, &dated(&"9".repeat(16_000_000))),
        Err(FsckError::DateOutOfRange { offset })
    );
    // git's date_overflows takes up to 2^63 - 1; the TypeScript refuses that one too.
    assert_eq!(
        check(ObjectType::Commit, &dated("9223372036854775807")),
        Ok(())
    );
    assert_eq!(
        check(ObjectType::Commit, &dated("9223372036854775808")),
        Err(FsckError::DateOutOfRange { offset })
    );
    assert_eq!(
        check(ObjectType::Commit, &dated("18446744073709551616")),
        Err(FsckError::DateOutOfRange { offset })
    );
}

#[test]
fn a_date_after_more_than_one_space_or_a_tab_is_refused_though_git_skips_them() {
    let offset = format!("tree {A}\n").len();

    for date in [" 5", "\t5", "+5"] {
        assert_eq!(
            check(ObjectType::Commit, &dated(date)),
            Err(FsckError::BadDate { offset }),
            "{date:?}"
        );
    }

    assert_eq!(
        check(ObjectType::Commit, &dated("05")),
        Err(FsckError::ZeroPaddedDate { offset })
    );
}

#[test]
fn an_uppercase_id_is_refused_in_a_commit_and_a_tag_though_git_reads_it() {
    let upper = A.to_hex().to_uppercase();
    let commit = format!("tree {upper}\nauthor a <a> 0 +0000\ncommitter a <a> 0 +0000\n");
    let parent =
        format!("tree {A}\nparent {upper}\nauthor a <a> 0 +0000\ncommitter a <a> 0 +0000\n");
    let tag = format!("object {upper}\ntype commit\ntag v1\n");

    assert_eq!(
        check(ObjectType::Commit, commit.as_bytes()),
        Err(FsckError::BadTree { offset: 0 })
    );
    assert_eq!(
        check(ObjectType::Commit, parent.as_bytes()),
        Err(FsckError::BadParent { offset: 46 })
    );
    assert_eq!(
        check(ObjectType::Tag, tag.as_bytes()),
        Err(FsckError::BadObject)
    );
}

#[test]
fn a_commits_problems_say_which_line() {
    let lines = |rest: &str| format!("tree {A}\n{rest}").into_bytes();

    assert_eq!(
        check(ObjectType::Commit, &lines("committer a <a> 0 +0000\n")),
        Err(FsckError::MissingAuthor { offset: 46 })
    );
    assert_eq!(
        check(
            ObjectType::Commit,
            &lines("author a <a> 0 +0000\nauthor a <a> 0 +0000\ncommitter a <a> 0 +0000\n")
        ),
        Err(FsckError::MultipleAuthors { offset: 67 })
    );
    assert_eq!(
        check(
            ObjectType::Commit,
            &lines("author a <a> 0 +0000\ncommitter a <a 0 +0000\n")
        ),
        Err(FsckError::BadEmail { offset: 67 })
    );
    assert_eq!(
        check(
            ObjectType::Commit,
            &lines("author a <a> 0 +0000\ncommitter a <a> 0 +0000\n\nm\0")
        ),
        Err(FsckError::NulInCommit { offset: 93 })
    );
    assert_eq!(
        check(ObjectType::Commit, &lines("author a\0 <a> 0 +0000\n")),
        Err(FsckError::NulInHeader { offset: 54 })
    );
    assert_eq!(
        check(ObjectType::Commit, &lines("author a <a> 0 +0000")),
        Err(FsckError::UnterminatedHeader)
    );
}

#[test]
fn a_tag_needs_its_object_type_and_name_and_its_tagger_only_if_it_has_one() {
    let tag = |rest: &str| format!("object {A}\n{rest}").into_bytes();

    assert_eq!(
        check(ObjectType::Tag, &tag("type commit\ntag v1\n")),
        Ok(())
    );
    assert_eq!(
        check(ObjectType::Tag, &tag("type thing\ntag v1\n")),
        Err(FsckError::BadType { offset: 48 })
    );
    assert_eq!(
        check(ObjectType::Tag, &tag("type commit\nname v1\n")),
        Err(FsckError::MissingTag { offset: 60 })
    );
    assert_eq!(
        check(
            ObjectType::Tag,
            &tag("type commit\ntag v1\ntagger <a> 0 +0000\n")
        ),
        Err(FsckError::MissingName { offset: 67 })
    );
    assert_eq!(check(ObjectType::Blob, b"\0anything"), Ok(()));
}

#[test]
fn a_tree_entry_name_of_4096_bytes_passes_and_one_of_4097_does_not() {
    assert_eq!(
        check(ObjectType::Tree, &tree(&[("100644", &[b'a'; 4096], A)])),
        Ok(())
    );
    assert_eq!(
        check(ObjectType::Tree, &tree(&[("100644", &[b'a'; 4097], A)])),
        Err(FsckError::NameTooLong { offset: 0 })
    );
}

#[test]
fn a_mode_other_than_the_six_is_refused_though_git_only_notes_most() {
    for mode in ["100645", "1100644", "140000", "10644", "1"] {
        assert_eq!(
            check(ObjectType::Tree, &tree(&[(mode, b"a", A)])),
            Err(FsckError::BadMode { offset: 0 }),
            "{mode}"
        );
    }

    for mode in ["100644", "100755", "100664", "120000", "40000", "160000"] {
        assert_eq!(
            check(ObjectType::Tree, &tree(&[(mode, b"a", A)])),
            Ok(()),
            "{mode}"
        );
    }

    assert_eq!(
        check(ObjectType::Tree, &tree(&[("040000", b"a", A)])),
        Err(FsckError::ZeroPaddedMode { offset: 0 })
    );
    assert_eq!(
        check(ObjectType::Tree, &tree(&[("10x644", b"a", A)])),
        Err(FsckError::MalformedMode { offset: 0 })
    );
}

#[test]
fn a_tree_names_each_duplicate_or_disorder_at_the_entry_that_shows_it() {
    // Each entry is "100644 ", its name, a NUL and 20 bytes: 29 bytes for a name of one byte.
    let file = |name: &'static [u8]| ("100644", name, A);
    let dir = |name: &'static [u8]| ("40000", name, B);

    assert_eq!(
        check(
            ObjectType::Tree,
            &tree(&[file(b"a"), file(b"a.b"), dir(b"a")])
        ),
        Err(FsckError::DuplicateEntry { offset: 60 })
    );
    assert_eq!(
        check(
            ObjectType::Tree,
            &tree(&[file(b"a"), file(b"b"), file(b"a")])
        ),
        Err(FsckError::DuplicateEntry { offset: 58 })
    );
    assert_eq!(
        check(
            ObjectType::Tree,
            &tree(&[file(b"a"), file(b"c"), file(b"b")])
        ),
        Err(FsckError::NotSorted { offset: 58 })
    );
    // A directory sorts as if its name ended in "/": after "a.b", before "a0".
    assert_eq!(
        check(
            ObjectType::Tree,
            &tree(&[file(b"a.b"), dir(b"a"), file(b"a0")])
        ),
        Ok(())
    );
}

#[test]
fn a_special_name_must_be_a_file_and_a_gitattributes_link_is_refused_though_git_only_notes_it() {
    assert_eq!(
        check(ObjectType::Tree, &tree(&[("120000", b".gitattributes", A)])),
        Err(FsckError::GitattributesSymlink { offset: 0 })
    );
    assert_eq!(
        check(ObjectType::Tree, &tree(&[("120000", b"GITMOD~1", A)])),
        Err(FsckError::GitmodulesSymlink { offset: 0 })
    );
    assert_eq!(
        check(ObjectType::Tree, &tree(&[("160000", b".gitmodules", A)])),
        Err(FsckError::GitmodulesNotFile { offset: 0 })
    );
    assert_eq!(
        check(ObjectType::Tree, &tree(&[("40000", b".gitattributes.", A)])),
        Err(FsckError::GitattributesNotFile { offset: 0 })
    );
}

#[test]
fn special_files_names_the_special_blobs_but_links_and_stops_at_a_broken_entry() {
    let named = tree(&[
        ("100644", b".gitattributes", A),
        ("100644", b".gitmodules", B),
        ("120000", b"a\\.gitmodules", A),
        ("100755", b"b\\gi7eba~1", B),
        ("100644", b"c", A),
    ]);
    let found: Vec<SpecialFile> = special_files(&named).collect();

    assert_eq!(
        found,
        [
            SpecialFile {
                id: A,
                kind: Special::Gitattributes
            },
            SpecialFile {
                id: B,
                kind: Special::Gitmodules
            },
            SpecialFile {
                id: B,
                kind: Special::Gitmodules
            },
        ]
    );
    assert_eq!(special_files(&named[..named.len() - 1]).count(), 3);
    assert_eq!(special_files(b"100644 .gitmodules").count(), 0);
}

#[test]
fn the_name_checks_read_hfs_and_ntfs_spellings_and_nothing_else() {
    for name in [
        &b".git"[..],
        b".GiT",
        b".git.",
        b"git~1",
        b"x\\.git",
        b".g\xe2\x80\x8cit",
        b".git\xff",
    ] {
        assert!(is_dot_git(name), "{}", String::from_utf8_lossy(name));
    }

    for name in [
        &b".gitmodules"[..],
        b"GITMOD~4",
        b"gi7eba~9",
        b"~1234567",
        b"a\\.gitmodules",
    ] {
        assert!(is_dot_gitmodules(name), "{}", String::from_utf8_lossy(name));
    }

    for name in [
        &b".gitattributes"[..],
        b"gitatt~2",
        b"gi7d29~1",
        b".GitAttributes::$DATA",
    ] {
        assert!(
            is_dot_gitattributes(name),
            "{}",
            String::from_utf8_lossy(name)
        );
    }

    // Git does not look for .gitattributes after a backslash, as it does for the other two.
    assert!(!is_dot_gitattributes(b"a\\.gitattributes"));

    for name in [
        &b""[..],
        b"a",
        b"gitmodules",
        b".gitx",
        b"git~2",
        b"gitmod~5",
        b"gi7e~0",
    ] {
        assert!(
            !is_dot_git(name) && !is_dot_gitmodules(name) && !is_dot_gitattributes(name),
            "{}",
            String::from_utf8_lossy(name)
        );
    }
}

#[test]
fn a_gitmodules_of_one_long_section_and_many_keys_is_read_in_one_pass() {
    let blob = [
        format!("[submodule \"{}\"]\n", "a".repeat(1 << 18)).as_bytes(),
        &b"path=x\n".repeat(1 << 14),
    ]
    .concat();

    assert_eq!(check_special(Special::Gitmodules, &blob), Ok(()));
}

#[test]
fn a_special_files_length_alone_says_what_its_check_says_first_of_one_too_large() {
    let (mib, modules, attributes) = (1u64 << 20, Special::Gitmodules, Special::Gitattributes);
    let lens = [0, mib, mib + 1, 100 * mib, 100 * mib + 1, 1 << 32, u64::MAX];
    let modules_too_large = Err(FsckError::GitmodulesTooLarge);
    let attributes_too_large = Err(FsckError::GitattributesTooLarge);

    assert_eq!(
        lens.map(|len| check_special_len(modules, len)),
        [
            Ok(()),
            Ok(()),
            modules_too_large,
            modules_too_large,
            modules_too_large,
            modules_too_large,
            modules_too_large
        ]
    );
    assert_eq!(
        lens.map(|len| check_special_len(attributes, len)),
        [
            Ok(()),
            Ok(()),
            Ok(()),
            Ok(()),
            attributes_too_large,
            attributes_too_large,
            attributes_too_large
        ]
    );
    // And the check of the bytes says the same, first.
    assert_eq!(
        check_special(attributes, &vec![b'\n'; (100 << 20) + 1]),
        attributes_too_large
    );
}

#[test]
fn a_gitmodules_over_1_mib_or_with_a_nul_or_a_bom_is_refused() {
    assert_eq!(
        check_special(Special::Gitmodules, &vec![b' '; 1 << 20]),
        Ok(())
    );
    assert_eq!(
        check_special(Special::Gitmodules, &vec![b' '; (1 << 20) + 1]),
        Err(FsckError::GitmodulesTooLarge)
    );
    assert_eq!(
        check_special(Special::Gitmodules, b"[core]\n\tx = a\0b\n"),
        Err(FsckError::GitmodulesNul { offset: 13 })
    );
    assert_eq!(
        check_special(Special::Gitmodules, b"\xef\xbb\xbf[core]\n"),
        Err(FsckError::GitmodulesBom)
    );
}

#[test]
fn a_gitmodules_with_0xff_is_refused_where_either_reading_of_it_is() {
    // Each case's verdict where git's `char` is signed (0xff is the end of the file, but the
    // bytes after it are read on), where it is unsigned (0xff is a byte), and the crate's: the
    // first refusal of the reading of 0xff as a byte, else of the other. fsck_git.rs has git
    // judge them.
    let cases: [(&[u8], Result<(), FsckError>); 12] = [
        // A comment, a value, a section's name and the first byte: neither reading refuses.
        (b"#\xff\n", Ok(())),
        (b"[submodule \"x\"]\n\tpath = x\xff\n", Ok(())),
        (b"[submodule \"..\xff\"]\n\tpath = x\n", Ok(())),
        (b"\xff[submodule \"..\"]\n\tpath = x\n", Ok(())),
        // Signed: `eof` stays set past the 0xff, so a key after it ends at its second byte and a
        // section header is a line git cannot parse. Unsigned: a value of all of it.
        (b"[submodule \"x\"]\n\tpath = x\xffpath = -x\n", Ok(())),
        (
            b"[submodule \"x\"]\n\tpath = x\xff[submodule \"..\"]\n\tpath = y\n",
            Ok(()),
        ),
        // Signed: the url ends at 0xff, above its root. Unsigned: a segment `..\xff`.
        (
            b"[submodule \"x\"]\n\turl = https://h/..\xff\n",
            Err(FsckError::SubmoduleUrl { offset: 17 }),
        ),
        // Signed: the 0xff after a backslash is a line continuation, and the path goes on to
        // `-x`. Unsigned: an escape git does not know, a line it cannot parse.
        (
            b"[submodule \"x\"]\n\tpath = \\\xff-x\n",
            Err(FsckError::SubmodulePath { offset: 17 }),
        ),
        // Signed: a CR drops the 0xff after it, and the bad name is read. Unsigned: 0xff
        // starts a line git cannot parse.
        (
            b"[submodule \"x\"]\n\r\xff\n[submodule \"..\"]\n\tpath = y\n",
            Err(FsckError::SubmoduleName { offset: 19 }),
        ),
        // Signed: the file ends at 0xff. Unsigned: the bad name is read.
        (
            b"[submodule \"a\"]\n\tpath = x\xff\n[submodule \"..\"]\n\tpath = x\n",
            Err(FsckError::SubmoduleName { offset: 27 }),
        ),
        // Signed: a quote left open, a line git cannot parse. Unsigned: a path `-x\xff`.
        (
            b"[submodule \"x\"]\n\tpath = \"-x\xff\"\n",
            Err(FsckError::SubmodulePath { offset: 17 }),
        ),
        // The last byte: both readings refuse.
        (
            b"[submodule \"x\"]\n\tupdate = !x\xff",
            Err(FsckError::SubmoduleUpdate { offset: 17 }),
        ),
    ];

    for (blob, verdict) in cases {
        assert_eq!(
            check_special(Special::Gitmodules, blob),
            verdict,
            "{}",
            blob.escape_ascii()
        );
    }
}

#[test]
fn a_submodules_name_url_path_and_update_are_checked_saying_where() {
    let refused = |blob: &[u8]| check_special(Special::Gitmodules, blob).unwrap_err();

    // The name is checked at its header, for any key.
    assert_eq!(
        refused(b"[core]\n[submodule \"a/../b\"]\n\tactive\n"),
        FsckError::SubmoduleName { offset: 7 }
    );
    assert_eq!(
        refused(b"[submodule \"x\"]\n\turl = ../:evil\n"),
        FsckError::SubmoduleUrl { offset: 17 }
    );
    assert_eq!(
        refused(b"[submodule \"x\"]\n  path = \"-x\"\n"),
        FsckError::SubmodulePath { offset: 18 }
    );
    assert_eq!(
        refused(b"[submodule \"x\"]\n\tUPDATE=!sh\n"),
        FsckError::SubmoduleUpdate { offset: 17 }
    );
    // A key of another section, or a name with dots but no `..` part, passes.
    assert_eq!(
        check_special(Special::Gitmodules, b"[core]\n\tpath = -x\n"),
        Ok(())
    );
    assert_eq!(
        check_special(
            Special::Gitmodules,
            b"[submodule \"a..b/...\"]\n\tpath = x\n"
        ),
        Ok(())
    );
}

#[test]
fn a_vertical_tab_and_a_form_feed_are_not_spaces_to_gits_config_parser() {
    // git reads the value "\x0b-x", which is no option, and stops at the form feed.
    assert_eq!(
        check_special(Special::Gitmodules, b"[submodule \"x\"]\n\tpath =\x0b-x\n"),
        Ok(())
    );
    assert_eq!(
        check_special(Special::Gitmodules, b"\x0c[submodule \"..\"]\n\tpath = x\n"),
        Ok(())
    );
    assert_eq!(
        check_special(Special::Gitmodules, b"[submodule \"x\"]\n\tpath = \t-x\n"),
        Err(FsckError::SubmodulePath { offset: 17 })
    );
}

#[test]
fn a_relative_url_keeps_an_escape_before_its_first_colon_as_gits_decoder_does() {
    assert_eq!(
        check_special(
            Special::Gitmodules,
            b"[submodule \"x\"]\n\turl = ../x%0a:y\n"
        ),
        Ok(())
    );
    assert_eq!(
        check_special(
            Special::Gitmodules,
            b"[submodule \"x\"]\n\turl = ../x:%0ay\n"
        ),
        Err(FsckError::SubmoduleUrl { offset: 17 })
    );
}

#[test]
fn a_gitattributes_line_of_2047_bytes_passes_and_one_of_2048_does_not_before_a_nul() {
    let line = |n: usize| [&b"*.c text\n"[..], &vec![b'a'; n], b"\n"].concat();

    assert_eq!(check_special(Special::Gitattributes, &line(2047)), Ok(()));
    assert_eq!(
        check_special(Special::Gitattributes, &line(2048)),
        Err(FsckError::GitattributesLongLine { offset: 9 })
    );
    assert_eq!(
        check_special(
            Special::Gitattributes,
            &[&b"x\0"[..], &[b'a'; 3000]].concat()
        ),
        Ok(())
    );
}

#[test]
fn a_push_is_read_as_git_reads_it() {
    let first = format!("{ZERO_HEX} {A} refs/heads/a b\0report-status object-format=sha1\n");
    let second = format!("{} {ZERO_HEX} refs/heads/c\n", B.to_hex().to_uppercase());
    let buf = read(&[first.as_bytes(), second.as_bytes()]);

    assert_eq!(
        push_commands(&lines(&buf)).unwrap(),
        [
            Command {
                old: None,
                new: Some(A),
                // git takes any name here, and refuses a bad one for its ref alone.
                name: b"refs/heads/a b",
                capabilities: b"report-status object-format=sha1",
            },
            Command {
                old: Some(B),
                new: None,
                name: b"refs/heads/c",
                capabilities: b"",
            },
        ]
    );
}

#[test]
fn a_push_line_that_is_not_a_command_is_a_protocol_error_naming_it() {
    let good = format!("{ZERO_HEX} {A} refs/heads/a\n");
    let refused =
        |second: &[u8]| push_commands(&lines(&read(&[good.as_bytes(), second]))).map(|c| c.len());

    for bad in [
        format!("{ZERO_HEX}  {A} refs/heads/a"),
        format!("{ZERO_HEX} {A}"),
        "shallow ".to_owned(),
        format!(
            "{ZERO_HEX} {}x refs/heads/a",
            A.to_hex().chars().skip(1).collect::<String>()
        ),
    ] {
        assert_eq!(
            refused(bad.as_bytes()),
            Err(RequestError::BadCommand { line: 1 }),
            "{bad}"
        );
    }

    let sha256 = format!("{ZERO_HEX} {A} refs/heads/a\0object-format=sha256");

    assert_eq!(
        refused(sha256.as_bytes()),
        Err(RequestError::ObjectFormat { line: 1 })
    );
    // A delim ends the commands, as git's read_head_info ends them at any packet that is not a
    // line: the line after it is not read.
    assert_eq!(refused(b"DELIM"), Ok(1));

    let unflushed = encode(good.as_bytes()).unwrap();

    assert_eq!(
        push_commands(&lines(&unflushed)),
        Err(RequestError::Unflushed)
    );
}

#[test]
fn a_pushs_shallow_lines_are_checked_and_are_not_commands() {
    let command = format!("{ZERO_HEX} {A} refs/heads/a\n");
    let shallow = format!("shallow {B}\n");
    let upper = format!("shallow {}junk\n", B.to_hex().to_uppercase());
    let buf = read(&[shallow.as_bytes(), command.as_bytes(), upper.as_bytes()]);

    assert_eq!(
        push_commands(&lines(&buf)),
        Ok(vec![Command {
            old: None,
            new: Some(A),
            name: b"refs/heads/a",
            capabilities: b"",
        }])
    );

    let short = read(&[command.as_bytes(), b"shallow 123\n"]);

    assert_eq!(
        push_commands(&lines(&short)),
        Err(RequestError::BadShallow { line: 1 })
    );
}

#[test]
fn a_v2_ls_refs_reads_its_arguments_exactly_as_git_does() {
    let buf = read(&[
        b"command=ls-refs\n",
        b"agent=git/2.50.1\n",
        b"object-format=sha1\n",
        b"DELIM",
        b"peel\n",
        b"symrefs\n",
        b"unborn\n",
        b"ref-prefix refs/heads/\n",
        b"ref-prefix refs/heads/m\n",
        b"ref-prefix refs/tags/\n",
    ]);
    let V2::LsRefs(ls) = v2(&lines(&buf)).unwrap() else {
        panic!("not ls-refs");
    };

    assert!(ls.peel && ls.symrefs && ls.unborn);
    assert!(ls.prefixes.matches(b"refs/heads/main"));
    assert!(ls.prefixes.matches(b"refs/tags/v1"));
    assert!(!ls.prefixes.matches(b"refs/notes/x"));
    assert!(!ls.prefixes.matches(b"HEAD"));

    // A space at the end makes another argument, which git refuses; JavaScript's trim does not.
    let spaced = read(&[b"command=ls-refs\n", b"DELIM", b"peel \n"]);

    assert_eq!(
        v2(&lines(&spaced)),
        Err(RequestError::UnexpectedLine { line: 2 })
    );
}

#[test]
fn a_pushs_capabilities_end_at_a_second_nul() {
    let command = format!("{ZERO_HEX} {A} refs/heads/a\0report-status\0junk\n");
    let buf = read(&[command.as_bytes()]);

    assert_eq!(
        push_commands(&lines(&buf)),
        Ok(vec![Command {
            old: None,
            new: Some(A),
            name: b"refs/heads/a",
            capabilities: b"report-status",
        }])
    );
}

#[test]
fn what_follows_a_nul_in_a_fetchs_line_is_not_read() {
    let buf = read(&[
        b"command=ls-refs\0junk\n",
        b"DELIM",
        b"peel\0junk\n",
        b"ref-prefix refs/heads/\0junk\n",
    ]);
    let V2::LsRefs(ls) = v2(&lines(&buf)).unwrap() else {
        panic!("not ls-refs");
    };

    assert!(ls.peel);
    assert!(ls.prefixes.matches(b"refs/heads/main"));
    assert!(!ls.prefixes.matches(b"refs/tags/v1"));
}

#[test]
fn ls_refs_matches_every_ref_with_no_prefix_or_65536_and_keeps_65535() {
    let ls = |count: usize| {
        let args: Vec<String> = (0..count)
            .map(|i| format!("ref-prefix refs/heads/p{i}\n"))
            .collect();
        let mut all: Vec<&[u8]> = vec![b"command=ls-refs\n", b"DELIM"];

        all.extend(args.iter().map(|a| a.as_bytes()));

        let buf = read(&all);
        let V2::LsRefs(ls) = v2(&lines(&buf)).unwrap() else {
            panic!("not ls-refs");
        };

        (
            ls.prefixes.matches(b"refs/heads/p65534"),
            ls.prefixes.matches(b"refs/tags/t"),
        )
    };

    assert_eq!(ls(0), (true, true));
    assert_eq!(ls(65_535), (true, false));
    assert_eq!(ls(65_536), (true, true));
}

#[test]
fn a_v2_fetch_reads_wants_haves_and_flags() {
    let want = format!("want {A}\n");
    let junk = format!("want {B}junk\n");
    let have = format!("have {}\n", B.to_hex().to_uppercase());
    let buf = read(&[
        b"command=fetch\n",
        b"DELIM",
        want.as_bytes(),
        junk.as_bytes(),
        have.as_bytes(),
        b"ofs-delta\n",
        b"thin-pack\n",
        b"include-tag\n",
        b"no-progress\n",
        b"done\n",
    ]);

    assert_eq!(
        v2(&lines(&buf)),
        Ok(V2::Fetch(Fetch {
            // git reads the 40 digits of a want and ignores what follows.
            wants: vec![A, B],
            haves: vec![B],
            done: true,
            ofs_delta: true,
            thin_pack: true,
            include_tag: true,
            no_progress: true,
        }))
    );
}

#[test]
fn a_v2_request_is_refused_where_git_refuses_it() {
    let refused = |all: &[&[u8]]| v2(&lines(&read(all))).unwrap_err();

    assert_eq!(
        refused(&[b"command=bogus\n"]),
        RequestError::UnknownCommand { line: 0 }
    );
    assert_eq!(
        refused(&[b"command=fetch \n"]),
        RequestError::UnknownCommand { line: 0 }
    );
    assert_eq!(
        refused(&[b"command=fetch\n", b"command=ls-refs\n"]),
        RequestError::TwoCommands { line: 1 }
    );
    assert_eq!(refused(&[b"agent=x\n"]), RequestError::NoCommand);
    assert_eq!(
        refused(&[b"server-option=x\n"]),
        RequestError::UnknownCapability { line: 0 }
    );
    assert_eq!(
        refused(&[b"object-formats\n"]),
        RequestError::UnknownCapability { line: 0 }
    );
    assert_eq!(
        refused(&[b"object-format\n"]),
        RequestError::ObjectFormat { line: 0 }
    );
    assert_eq!(
        refused(&[b"object-format=sha256\n", b"command=fetch\n"]),
        RequestError::ObjectFormat { line: 0 }
    );
    assert_eq!(
        refused(&[b"command=fetch\n", b"DELIM", b"want x\n"]),
        RequestError::BadWant { line: 2 }
    );
    assert_eq!(
        refused(&[b"command=fetch\n", b"DELIM", b"deepen 1\n"]),
        RequestError::UnexpectedLine { line: 2 }
    );
    assert_eq!(
        refused(&[b"command=ls-refs\n", b"DELIM", b"peel\n", b"DELIM"]),
        RequestError::UnexpectedDelim { line: 3 }
    );
    assert_eq!(v2(&lines(FLUSH)), Ok(V2::End));
    assert_eq!(
        v2(&lines(&encode(b"command=fetch\n").unwrap())),
        Err(RequestError::Unflushed)
    );
}

#[test]
fn a_v1_fetch_reads_wants_capabilities_framing_and_done() {
    let first = format!("want {A} ofs-delta side-band-64k agent=git/2\n");
    let second = format!("want {B}\n");
    let wants = read(&[first.as_bytes(), second.as_bytes()]);
    let have = format!("have {B}\n");
    let negotiation = read(&[have.as_bytes(), b"done\n"]);

    assert_eq!(
        v1(&lines(&wants), &lines(&negotiation)),
        Ok(V1 {
            wants: vec![A, B],
            capabilities: b" ofs-delta side-band-64k agent=git/2",
            ofs_delta: true,
            framing: Framing::SideBand { packet: 65520 },
            negotiation: Negotiation::Done,
        })
    );

    let side_band = format!("want {A} side-band\n");
    let wants = read(&[side_band.as_bytes()]);
    let still = v1(&lines(&wants), &lines(&read(&[have.as_bytes()])));

    assert_eq!(
        still.map(|f| (f.framing, f.negotiation)),
        Ok((Framing::SideBand { packet: 1000 }, Negotiation::Pending))
    );
}

#[test]
fn a_v1_fetch_is_refused_where_git_refuses_it() {
    let want = format!("want {A}\n");
    let wants = read(&[want.as_bytes()]);

    // The want is line 0; the negotiation's lines are counted on from it.
    assert_eq!(
        v1(&lines(&wants), &lines(&read(&[b"done \n"]))),
        Err(RequestError::ExpectedHaves { line: 1 })
    );
    assert_eq!(
        v1(&lines(&wants), &lines(&read(&[b"have 12\n"]))),
        Err(RequestError::BadHave { line: 1 })
    );
    assert_eq!(
        v1(&lines(&read(&[b"deepen 1\n"])), &lines(FLUSH)),
        Err(RequestError::BadWant { line: 0 })
    );
    // Haves that end before a flush or done: git's reader dies at the end of the input.
    assert_eq!(
        v1(&lines(&wants), &lines(&have_then_end())),
        Err(RequestError::Unflushed)
    );
    // With no wants git reads no further: whatever follows is not looked at.
    assert_eq!(
        v1(&lines(FLUSH), &lines(b"0009bogus")).map(|f| f.wants),
        Ok(vec![])
    );
}

/// A have's line, with no flush after it.
fn have_then_end() -> Vec<u8> {
    encode(format!("have {B}\n").as_bytes()).unwrap()
}

#[test]
fn a_v1_fetchs_negotiation_lines_are_counted_on_from_its_wants() {
    let want = format!("want {A}\n");
    let two_wants = read(&[want.as_bytes(), want.as_bytes()]);
    let bad_have = read(&[format!("have {B}\n").as_bytes(), b"have x\n"]);

    // The wants are lines 0 and 1, the negotiation's lines 2 and 3.
    assert_eq!(
        v1(&lines(&two_wants), &lines(&bad_have)),
        Err(RequestError::BadHave { line: 3 })
    );
}

#[test]
fn a_delim_or_a_response_end_ends_a_v1_fetchs_wants_and_its_negotiation_as_a_flush_does() {
    let want = format!("want {A}\n");
    let have = format!("have {B}\n");
    let fetch = |negotiation| V1 {
        wants: vec![A],
        capabilities: b"",
        ofs_delta: false,
        framing: Framing::Raw,
        negotiation,
    };

    for end in ["D", "0002"] {
        let packet = if end == "D" { "D" } else { "R" };
        // git answers a delim or 0002 where the wants' flush is, then done, with the pack.
        let wants_then_done = with(&[&want, packet, "done\n"]);
        // And a have, then one of them, with a NAK.
        let have_then_end = with(&[&want, "F", &have, packet]);

        assert_eq!(
            read_v1(&wants_then_done, ANY).map(|b| b.request),
            Ok(fetch(Negotiation::Done)),
            "{end}"
        );
        assert_eq!(
            read_v1(&have_then_end, ANY).map(|b| b.request),
            Ok(fetch(Negotiation::Pending)),
            "{end}"
        );
    }
}

/// `lines` as pkt-lines, written out: `F` a flush, `D` a delim, `R` a response end (`0002`).
fn with(lines: &[&str]) -> Vec<u8> {
    let mut out = Vec::new();

    for l in lines {
        match *l {
            "R" => out.extend_from_slice(b"0002"),
            l => out.extend(body(&[l])),
        }
    }

    out
}

#[test]
fn a_v1_fetch_with_no_negotiation_after_its_wants_is_answered_with_nothing_as_git_answers_it() {
    let want = format!("want {A}\n");
    let wants = body(&[&want, "F"]);
    // The first negotiation packet cut short, at 54: git's peek takes it for the input's end.
    let cut = [&wants[..], b"0009do"].concat();
    let absent = |end, lines, bytes| Body {
        request: V1 {
            wants: vec![A],
            capabilities: b"",
            ofs_delta: false,
            framing: Framing::Raw,
            negotiation: Negotiation::Absent,
        },
        end,
        spent: Bound { lines, bytes },
    };

    assert_eq!(read_v1(&wants, ANY), Ok(absent(54, 2, 54)));
    // The cut packet is counted, as its length said; the input ends at 60.
    assert_eq!(read_v1(&cut, ANY), Ok(absent(60, 3, 63)));
    // A length of 3 there git refuses ("bad line length 3"), as it refuses a cut packet after
    // a have.
    assert_eq!(
        read_v1(&[&wants[..], b"0003"].concat(), ANY).map(|b| b.request),
        Err(refused(
            BodyError::Pkt(PktError::Truncated { at: 54 }),
            3,
            58
        ))
    );
    assert_eq!(
        read_v1(&[&wants[..], &have_then_end(), b"0009do"].concat(), ANY).map(|b| b.request),
        Err(refused(
            BodyError::Pkt(PktError::Truncated { at: 104 }),
            4,
            113
        ))
    );
}

#[test]
fn a_v1_fetch_whose_wants_end_at_a_response_end_first_reads_nothing_after_it() {
    // Found by the fuzzer: 0002, then bytes that are no pkt-lines. git ends the wants at the
    // response end, finds none, and answers nothing (requests_git.rs).
    let buf = [&b"0002"[..], &[0xe3; 68], b"\\]="].concat();

    assert_eq!(
        read_v1(&buf, ANY),
        Ok(Body {
            request: V1 {
                wants: vec![],
                capabilities: b"",
                ofs_delta: false,
                framing: Framing::Raw,
                negotiation: Negotiation::Absent,
            },
            end: 4,
            spent: Bound { lines: 1, bytes: 4 },
        })
    );
}

#[test]
fn a_v1_fetch_reads_nothing_after_done() {
    let buf = [
        &body(&[&format!("want {A}\n"), "F", "done\n"])[..],
        b"0003zz",
    ]
    .concat();

    // The want's 50 bytes and the flush's 4, then done's 9: the 0003 after it is not read.
    assert_eq!(
        read_v1(&buf, ANY).map(|b| (b.request.negotiation, b.end, b.spent)),
        Ok((
            Negotiation::Done,
            63,
            Bound {
                lines: 3,
                bytes: 63
            }
        ))
    );
}

#[test]
fn a_delim_or_a_response_end_ends_a_pushs_commands_and_its_pack_begins_after_it() {
    let command = format!("{ZERO_HEX} {A} refs/heads/a\0report-status\n");

    for end in ["D", "R"] {
        let buf = [&with(&[&command, end])[..], b"PACK"].concat();

        // The command's 113 bytes, then the packet's 4: the pack begins at 117.
        assert_eq!(
            read_push(&buf, ANY),
            Ok(Body {
                request: vec![Command {
                    old: None,
                    new: Some(A),
                    name: b"refs/heads/a",
                    capabilities: b"report-status",
                }],
                end: 117,
                spent: Bound {
                    lines: 2,
                    bytes: 117,
                },
            }),
            "{end}"
        );
    }
}

#[test]
fn a_v2_request_with_a_response_end_is_refused_in_its_head_and_among_its_arguments() {
    let error = |lines: &[&str]| read_v2(&with(lines), ANY).err().map(|r| r.error);
    let at = |line| Some(BodyError::Request(RequestError::ResponseEnd { line }));
    let want = format!("want {A}\n");

    assert_eq!(error(&["command=ls-refs\n", "R", "F"]), at(1));
    assert_eq!(error(&["R", "command=ls-refs\n", "F"]), at(0));
    assert_eq!(error(&["command=ls-refs\n", "D", "R", "F"]), at(2));
    assert_eq!(error(&["command=fetch\n", "D", &want, "R", "F"]), at(3));
}

#[test]
fn a_v2_request_keeps_the_last_object_format_it_names_and_refuses_one_unknown_or_with_no_value_at_once()
 {
    let read = |lines: &[&str]| v2(&lines_of_text(lines)).map(|_| ());
    let ls = |formats: &[&str]| {
        let mut lines = vec!["command=ls-refs\n"];

        lines.extend(formats);
        read(&lines)
    };

    assert_eq!(
        ls(&["object-format=sha256\n", "object-format=sha1\n"]),
        Ok(())
    );
    // SHA-256 last: refused once the head is read, so after the line that names no command.
    assert_eq!(
        ls(&["object-format=sha1\n", "object-format=sha256\n"]),
        Err(RequestError::ObjectFormat { line: 2 })
    );
    assert_eq!(
        read(&["object-format=sha256\n", "agent\n"]),
        Err(RequestError::NoCommand)
    );
    // No value, or a name git does not know, is refused at its line, a later sha1 unread.
    assert_eq!(
        ls(&["object-format\n", "object-format=sha1\n"]),
        Err(RequestError::ObjectFormat { line: 1 })
    );
    assert_eq!(
        ls(&["object-format=sha256\n", "object-format=md5\n", "bogus\n"]),
        Err(RequestError::ObjectFormat { line: 2 })
    );
    assert_eq!(
        ls(&["object-format=sha256\n", "bogus\n"]),
        Err(RequestError::UnknownCapability { line: 2 })
    );
}

/// `lines` as `pktline::read` reads them from [`body`] of them, with a flush after them. The
/// bytes are leaked: a test's lines outlive the call that made them.
fn lines_of_text(lines: &[&str]) -> Lines<'static> {
    let mut all = lines.to_vec();

    all.push("F");
    pktline::read(body(&all).leak(), 0, ANY).unwrap()
}

#[test]
fn a_v2_request_of_no_packet_or_of_a_first_packet_cut_short_is_the_end_as_a_flush_alone_is() {
    let read = |buf: &[u8]| read_v2(buf, ANY).map(|b| (b.request == V2::End, b.spent));
    let counted = |lines, bytes| Ok((true, Bound { lines, bytes }));

    assert_eq!(read(b""), counted(0, 0));
    // Fewer bytes than a length: no packet, nothing counted.
    assert_eq!(read(b"00"), counted(0, 0));
    // A packet of 20 bytes, 13 of them there: counted as its length said.
    assert_eq!(read(b"0014command=ls"), counted(1, 20));
    // A length of 3, or one that is no length, git refuses.
    assert_eq!(
        read(b"0003"),
        Err(refused(BodyError::Pkt(PktError::Truncated { at: 0 }), 1, 4))
    );
    assert_eq!(
        read(b"zzzz"),
        Err(refused(BodyError::Pkt(PktError::BadLength { at: 0 }), 0, 0))
    );
    // A second packet cut short git refuses, as the end of the input in the middle of a request.
    assert_eq!(
        read(&[&body(&["command=ls-refs\n"])[..], b"0009do"].concat()),
        Err(refused(
            BodyError::Pkt(PktError::Truncated { at: 20 }),
            2,
            29
        ))
    );
}

#[test]
fn every_prefix_of_each_request_is_an_error_or_a_request() {
    let command = format!("{ZERO_HEX} {A} refs/heads/a\0report-status\n");
    let want = format!("want {A} ofs-delta\n");
    let requests = [
        read(&[command.as_bytes()]),
        read(&[
            b"command=ls-refs\n",
            b"DELIM",
            b"peel\n",
            b"ref-prefix refs/\n",
        ]),
        read(&[b"command=fetch\n", b"DELIM", want.as_bytes(), b"done\n"]),
    ];

    for buf in &requests {
        for end in 0..buf.len() {
            let Ok(read) = pktline::read(&buf[..end], 0, ANY) else {
                continue;
            };

            let _push = push_commands(&read);
            let _v2 = v2(&read);
            let _v1 = v1(&read, &read);
        }
    }

    // A line cut inside its id is refused.
    let cut = Lines {
        lines: vec![Line::Data(&command.as_bytes()[..50])],
        end: 0,
        flushed: true,
    };

    assert_eq!(
        push_commands(&cut),
        Err(RequestError::BadCommand { line: 0 })
    );
}

#[test]
fn a_ref_name_of_4096_bytes_is_valid_and_one_of_4097_is_not() {
    let name = |len: usize| [&b"refs/heads/"[..], &vec![b'a'; len - 11]].concat();

    for deleting in [false, true] {
        assert!(valid_ref_name(&name(MAX_REF_NAME), deleting));
        assert!(!valid_ref_name(&name(MAX_REF_NAME + 1), deleting));
    }
}

#[test]
fn a_ref_of_one_part_under_refs_may_be_deleted_and_not_made() {
    for name in [&b"refs/x"[..], b"refs/HEAD"] {
        assert_eq!(
            (valid_ref_name(name, false), valid_ref_name(name, true)),
            (false, true)
        );
    }

    assert_eq!(
        (
            valid_ref_name(b"refs/@", false),
            valid_ref_name(b"refs/@", true)
        ),
        (false, false)
    );
}

#[test]
fn an_ls_refs_with_no_arguments_lists_everything() {
    let buf = read(&[b"command=ls-refs\n"]);

    assert_eq!(
        v2(&lines(&buf)).map(|r| match r {
            V2::LsRefs(LsRefs {
                peel,
                symrefs,
                unborn,
                prefixes,
            }) => {
                (peel, symrefs, unborn, prefixes.matches(b"anything"))
            }
            V2::Fetch(_) | V2::End => panic!("not ls-refs"),
        }),
        Ok((false, false, false, true))
    );
}

/// `lines` as pkt-lines, written out: `F` a flush, `D` a delim.
fn body(lines: &[&str]) -> Vec<u8> {
    let mut out = Vec::new();

    for l in lines {
        match *l {
            "F" => out.extend_from_slice(FLUSH),
            "D" => out.extend_from_slice(pktline::DELIM),
            l => out.extend(encode(l.as_bytes()).unwrap()),
        }
    }

    out
}

#[test]
fn a_push_body_is_its_commands_where_its_pack_begins_and_what_reading_it_counted() {
    let mut buf = body(&[
        &format!("shallow {B}\n"),
        &format!("{ZERO_HEX} {A} refs/heads/a\0report-status\n"),
        "F",
    ]);

    buf.extend_from_slice(b"PACK");

    // Lines of 53 and 113 bytes, then the flush's 4: the pack begins at 170.
    assert_eq!(
        read_push(&buf, ANY),
        Ok(Body {
            request: vec![Command {
                old: None,
                new: Some(A),
                name: b"refs/heads/a",
                capabilities: b"report-status",
            }],
            end: 170,
            spent: Bound {
                lines: 3,
                bytes: 170,
            },
        })
    );
    assert_eq!(&buf[170..], b"PACK");
}

#[test]
fn a_body_read_only_as_far_as_its_bound_reaches_is_read_as_the_whole_body_is() {
    let cmd = format!("{ZERO_HEX} {A} refs/heads/a\0report-status\n");
    let want = format!("want {A}\n");
    let bodies: Vec<Vec<u8>> = vec![
        [body(&[&cmd, "F"]), b"PACK and more".to_vec()].concat(),
        body(&[&cmd]),
        [body(&[&cmd]), b"00".to_vec()].concat(),
        [body(&[&cmd]), b"0009ab".to_vec()].concat(),
        [body(&[&cmd]), b"00zz".to_vec()].concat(),
        body(&["command=fetch\n", "D", &want, "done\n", "F"]),
        [body(&["command=ls-refs\n"]), b"0009ab".to_vec()].concat(),
        b"0009ab".to_vec(),
        body(&[&want, "F", "done\n"]),
        [body(&[&want, "F"]), b"0009ab".to_vec()].concat(),
        body(&[&want, "F", &format!("have {A}\n"), "F"]),
        b"fff8".to_vec(),
        Vec::new(),
    ];

    for whole in &bodies {
        for bytes in 0..=whole.len() + 5 {
            for lines in [0, 1, 2, 3, 100] {
                let bound = Bound { lines, bytes };
                let part = whole.get(..bound.reach()).unwrap_or(whole);
                let what = format!("{:?}, {bound:?}", String::from_utf8_lossy(whole));

                assert_eq!(
                    read_push(part, bound).map(|b| (b.request, b.end, b.spent)),
                    read_push(whole, bound).map(|b| (b.request, b.end, b.spent)),
                    "{what}"
                );
                // Where the input ends at a packet cut short, the v2 request's and the v1 fetch's
                // `end` is the end of what was read: a binding hands neither on.
                assert_eq!(
                    read_v2(part, bound).map(|b| (b.request, b.spent)),
                    read_v2(whole, bound).map(|b| (b.request, b.spent)),
                    "{what}"
                );
                assert_eq!(
                    read_v1(part, bound).map(|b| (b.request, b.spent)),
                    read_v1(whole, bound).map(|b| (b.request, b.spent)),
                    "{what}"
                );
            }
        }
    }

    assert_eq!(
        Bound {
            lines: 0,
            bytes: usize::MAX
        }
        .reach(),
        usize::MAX
    );
}

/// A refusal of `error` after `lines` lines and `bytes` bytes were counted.
fn refused(error: BodyError, lines: usize, bytes: usize) -> Refused {
    Refused {
        error,
        spent: Bound { lines, bytes },
    }
}

#[test]
fn a_body_past_its_bound_says_whether_its_lines_or_its_bytes_crossed_it_and_counts_the_lines_before()
 {
    // Three lines of 9 bytes, then a flush at 27: 4 lines, 31 bytes.
    let buf = body(&["want\n", "want\n", "want\n", "F"]);
    let bound = |lines, bytes| Bound { lines, bytes };
    let before_the_flush = |error| refused(BodyError::Pkt(error), 3, 27);

    assert_eq!(
        read_push(&buf, bound(3, 31)).map(|b| b.spent),
        Err(before_the_flush(PktError::TooManyLines { at: 27 }))
    );
    assert_eq!(
        read_push(&buf, bound(4, 30)).map(|b| b.spent),
        Err(before_the_flush(PktError::TooMuch { at: 27 }))
    );
    // Both crossed at one line: its bytes are counted first.
    assert_eq!(
        read_push(&buf, bound(3, 30)).map(|b| b.spent),
        Err(before_the_flush(PktError::TooMuch { at: 27 }))
    );
    // Within both, the lines are read, every one counted, and refused for what they ask.
    assert_eq!(
        read_push(&buf, bound(4, 31)).map(|b| b.spent),
        Err(refused(
            BodyError::Request(RequestError::BadCommand { line: 0 }),
            4,
            31
        ))
    );
}

#[test]
fn a_refused_body_counts_the_lines_read_before_the_refusal_and_a_line_cut_short_but_not_a_bad_length()
 {
    let v2 = |lines: &[&str]| read_v2(&body(lines), ANY).map(|b| b.spent);
    let cut = [body(&["command=ls-refs\n"]), b"0009ab".to_vec()].concat();
    let bad = [body(&["command=ls-refs\n"]), b"00zz".to_vec()].concat();
    let long = [body(&["command=ls-refs\n"]), b"fff4".to_vec()].concat();

    // A v2 request refused for what it asks: its 20 bytes, the delim, 10 and the flush.
    assert_eq!(
        v2(&["command=ls-refs\n", "D", "bogus\n", "F"]),
        Err(refused(
            BodyError::Request(RequestError::UnexpectedLine { line: 2 }),
            4,
            38
        ))
    );
    // A line of 9 bytes with 2 of them there: counted, as its length said, then refused.
    assert_eq!(
        read_v2(&cut, ANY).map(|b| b.spent),
        Err(refused(
            BodyError::Pkt(PktError::Truncated { at: 20 }),
            2,
            29
        ))
    );
    // A length that is not one, or too long for git, is not counted.
    assert_eq!(
        read_v2(&bad, ANY).map(|b| b.spent),
        Err(refused(
            BodyError::Pkt(PktError::BadLength { at: 20 }),
            1,
            20
        ))
    );
    assert_eq!(
        read_v2(&long, ANY).map(|b| b.spent),
        Err(refused(
            BodyError::Pkt(PktError::LineTooLong { at: 20, len: 65524 }),
            1,
            20
        ))
    );
}

#[test]
fn a_v2_body_is_its_request_and_what_reading_it_counted() {
    let buf = body(&[
        "command=fetch\n",
        "D",
        &format!("want {A}\n"),
        "done\n",
        "F",
    ]);

    assert_eq!(
        read_v2(&buf, ANY),
        Ok(Body {
            request: V2::Fetch(Fetch {
                wants: vec![A],
                haves: vec![],
                done: true,
                ofs_delta: false,
                thin_pack: false,
                include_tag: false,
                no_progress: false,
            }),
            end: 85,
            // 18 bytes, the delim's 4, 50, 9 and the flush's 4.
            spent: Bound {
                lines: 5,
                bytes: 85,
            },
        })
    );
}

#[test]
fn a_v1_body_shares_one_bound_between_its_wants_and_its_negotiation() {
    // 60 bytes and a flush, then a have of 50 bytes at 64 and a flush at 114: 4 lines, 118
    // bytes. The negotiation is read to its flush.
    let want = format!("want {A} ofs-delta\n");
    let have = format!("have {B}\n");
    let buf = body(&[&want, "F", &have, "F"]);
    let read = |lines, bytes| read_v1(&buf, Bound { lines, bytes });

    assert_eq!(
        read(4, 118),
        Ok(Body {
            request: V1 {
                wants: vec![A],
                capabilities: b" ofs-delta",
                ofs_delta: true,
                framing: Framing::Raw,
                negotiation: Negotiation::Pending,
            },
            end: 118,
            spent: Bound {
                lines: 4,
                bytes: 118,
            },
        })
    );
    // Refused at the negotiation's flush, the wants' two lines and the have counted.
    assert_eq!(
        read(3, 118).map(|b| b.spent),
        Err(refused(
            BodyError::Pkt(PktError::TooManyLines { at: 114 }),
            3,
            114
        ))
    );
    assert_eq!(
        read(4, 117).map(|b| b.spent),
        Err(refused(
            BodyError::Pkt(PktError::TooMuch { at: 114 }),
            3,
            114
        ))
    );
}

#[test]
fn a_v1_body_reads_no_negotiation_after_no_wants_or_after_wants_without_their_flush() {
    // What follows is not pkt-lines at all: git does not read it, and neither does this.
    let none = [FLUSH, b"zzzz"].concat();
    let unflushed = [
        encode(format!("want {A}\n").as_bytes()).unwrap(),
        b"zzzz".to_vec(),
    ]
    .concat();

    assert_eq!(
        read_v1(&none, ANY),
        Ok(Body {
            request: V1 {
                wants: vec![],
                capabilities: b"",
                ofs_delta: false,
                framing: Framing::Raw,
                negotiation: Negotiation::Absent,
            },
            end: 4,
            spent: Bound { lines: 1, bytes: 4 },
        })
    );
    // The want's line is read, then "zzzz" as a length: a bad one, before any flush.
    assert_eq!(
        read_v1(&unflushed, ANY).map(|b| b.spent),
        Err(refused(
            BodyError::Pkt(PktError::BadLength { at: 50 }),
            1,
            50
        ))
    );
    assert_eq!(
        read_v1(&unflushed[..50], ANY).map(|b| b.spent),
        Err(refused(BodyError::Request(RequestError::Unflushed), 1, 50))
    );
    // After a want and its flush, at 54, the same bytes are read, and refused.
    assert_eq!(
        read_v1(
            &[&body(&[&format!("want {A}\n"), "F"]), &b"zzzz"[..]].concat(),
            ANY
        )
        .map(|b| b.spent),
        Err(refused(
            BodyError::Pkt(PktError::BadLength { at: 54 }),
            2,
            54
        ))
    );
}

#[test]
fn a_ref_name_that_is_not_utf8_has_no_text_and_one_that_is_is_itself() {
    assert_eq!(ref_name_str(b"refs/heads/\xc3\xa9"), Some("refs/heads/é"));
    assert_eq!(ref_name_str(b"refs/heads/\xff"), None);
    // A lone half of a UTF-16 surrogate pair, as a lossy encoder would write it.
    assert_eq!(ref_name_str(b"refs/heads/\xed\xa0\x80"), None);
    // valid_ref_name, git's check, takes what ref_name_str refuses: grove is stricter.
    assert!(valid_ref_name(b"refs/heads/\xff", false));
}

const AID: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const BID: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

const MAIN: Head<'static> = Head {
    target: b"refs/heads/main",
    id: Some(A),
};

/// main at A and an annotated tag v1, B, of A.
const REFS: [AdvertisedRef<'static>; 2] = [
    AdvertisedRef {
        name: b"refs/heads/main",
        id: A,
        peeled: None,
    },
    AdvertisedRef {
        name: b"refs/tags/v1",
        id: B,
        peeled: Some(A),
    },
];

fn advertised(service: Service, refs: &[AdvertisedRef<'_>], head: Head<'_>, v2: bool) -> String {
    String::from_utf8(advertisement(service, refs, head, v2).unwrap()).unwrap()
}

#[test]
fn a_fetchs_advertisement_lists_head_first_then_each_ref_and_a_tags_peeled_object_after_it() {
    assert_eq!(
        advertised(Service::UploadPack, &REFS, MAIN, false),
        [
            "001e# service=git-upload-pack\n0000",
            &format!(
                "0082{AID} HEAD\0side-band-64k ofs-delta no-progress symref=HEAD:refs/heads/main agent=grove/0.1\n"
            ),
            &format!("003d{AID} refs/heads/main\n"),
            &format!("003a{BID} refs/tags/v1\n"),
            &format!("003d{AID} refs/tags/v1^{{}}\n"),
            "0000",
        ]
        .concat()
    );
}

#[test]
fn a_pushs_advertisement_lists_neither_head_nor_a_peeled_object_and_v2_changes_nothing() {
    let push = [
        "001f# service=git-receive-pack\n0000",
        &format!(
            "0071{AID} refs/heads/main\0report-status delete-refs ofs-delta agent=grove/0.1\n"
        ),
        &format!("003a{BID} refs/tags/v1\n"),
        "0000",
    ]
    .concat();

    assert_eq!(advertised(Service::ReceivePack, &REFS, MAIN, false), push);
    assert_eq!(advertised(Service::ReceivePack, &REFS, MAIN, true), push);
}

#[test]
fn with_no_ref_the_capabilities_go_on_gits_placeholder_line() {
    let unborn = Head {
        target: b"refs/heads/main",
        id: None,
    };

    assert_eq!(
        advertised(Service::UploadPack, &[], unborn, false),
        [
            "001e# service=git-upload-pack\n0000",
            &format!(
                "008d{ZERO_HEX} capabilities^{{}}\0side-band-64k ofs-delta no-progress symref=HEAD:refs/heads/main agent=grove/0.1\n"
            ),
            "0000",
        ]
        .concat()
    );
    assert_eq!(
        advertised(Service::ReceivePack, &[], unborn, false),
        [
            "001f# service=git-receive-pack\n0000",
            &format!(
                "0071{ZERO_HEX} capabilities^{{}}\0report-status delete-refs ofs-delta agent=grove/0.1\n"
            ),
            "0000",
        ]
        .concat()
    );
}

#[test]
fn under_v2_a_fetch_is_advertised_its_capabilities_alone() {
    assert_eq!(
        advertised(Service::UploadPack, &REFS, MAIN, true),
        [
            "001e# service=git-upload-pack\n0000",
            "000eversion 2\n",
            "0014agent=grove/0.1\n",
            "0013ls-refs=unborn\n",
            "000afetch\n",
            "0017object-format=sha1\n",
            "0000",
        ]
        .concat()
    );
}

#[test]
fn a_ref_too_long_for_a_pkt_line_is_too_long_to_advertise() {
    // 65,516 bytes hold the id, a space, the name and a newline: a name of 65,474 fits.
    let fits = vec![b'a'; 65474];
    let over = vec![b'a'; 65475];
    let one = |name: &[u8]| {
        advertisement(
            Service::ReceivePack,
            &[
                REFS[0],
                AdvertisedRef {
                    name,
                    id: A,
                    peeled: None,
                },
            ],
            MAIN,
            false,
        )
        .map(|a| a.len())
    };

    assert!(one(&fits).is_ok());
    assert_eq!(one(&over), Err(PktError::TooLong { len: 65517 }));
}

#[test]
fn data_too_long_for_a_pkt_line_is_refused_by_its_length_alone_however_long() {
    assert_eq!(pktline::check_encode_len(65516), Ok(()));
    assert_eq!(encode(&[0; 65517]), Err(PktError::TooLong { len: 65517 }));

    for len in [65517, 1 << 31, 1 << 32, u64::MAX] {
        assert_eq!(
            pktline::check_encode_len(len),
            Err(PktError::TooLong { len })
        );
    }
}

/// The capabilities an advertisement names, each with its value if it has one: under v2 a line
/// each after `version 2`, otherwise those after the first line's NUL.
fn capabilities(advertisement: &str) -> Vec<(String, Option<String>)> {
    // After the service's line and its flush.
    let service = pktline::read(advertisement.as_bytes(), 0, ANY).unwrap();
    let lines = pktline::read(advertisement.as_bytes(), service.end, ANY).unwrap();
    let texts: Vec<&str> = lines
        .lines
        .iter()
        .map(|l| match l {
            Line::Data(d) => std::str::from_utf8(d).unwrap().trim_end_matches('\n'),
            Line::Delim | Line::ResponseEnd => panic!("a delim in an advertisement: {l:?}"),
        })
        .collect();
    let all: Vec<&str> = if texts[0] == "version 2" {
        texts[1..].to_vec()
    } else {
        texts[0].split_once('\0').unwrap().1.split(' ').collect()
    };

    all.iter()
        .map(|c| match c.split_once('=') {
            Some((name, value)) => (name.to_owned(), Some(value.to_owned())),
            None => ((*c).to_owned(), None),
        })
        .collect()
}

/// The names of what `capabilities` advertise: each capability's, and under v2 each feature its
/// value lists (`fetch=shallow filter` advertises `shallow` and `filter`).
fn advertised_names(capabilities: &[(String, Option<String>)], v2: bool) -> Vec<String> {
    let mut names = Vec::new();

    for (name, value) in capabilities {
        names.push(name.clone());

        if v2 && let Some(value) = value {
            names.extend(value.split(' ').map(str::to_owned));
        }
    }

    names
}

#[test]
fn every_capability_advertised_is_one_the_parsers_take_and_none_they_refuse_on_purpose_is() {
    let v2_reads = |lines: &[&str]| read_v2(&body(lines), ANY).map(|_| ());
    let v1_reads = |want: &str| {
        read_v1(&body(&[&format!("want {A} {want}\n"), "F", "done\n"]), ANY).map(|b| {
            (
                b.request.framing,
                b.request.ofs_delta,
                b.request.negotiation == Negotiation::Done,
            )
        })
    };
    // Whether each command deletes its ref.
    let push_reads = |command: &str| {
        read_push(&body(&[command, "F"]), ANY).map(|b| {
            b.request
                .iter()
                .map(|c| c.new.is_none())
                .collect::<Vec<_>>()
        })
    };
    let fetch_v2 = advertised(Service::UploadPack, &REFS, MAIN, true);
    let fetch_v1 = advertised(Service::UploadPack, &REFS, MAIN, false);
    let push = advertised(Service::ReceivePack, &REFS, MAIN, false);
    let want = format!("want {A}\n");
    let mut taken = Vec::new();

    // What a client sends for each capability it is advertised, and for each feature a v2
    // capability's value lists, read by the parser for it.
    for (c, value) in capabilities(&fetch_v2) {
        let features: Vec<&str> = value
            .as_deref()
            .map_or(Vec::new(), |v| v.split(' ').collect());
        let reads: Vec<(String, Result<(), _>)> = match c.as_str() {
            "agent" => vec![(
                c.clone(),
                v2_reads(&["command=ls-refs\n", "agent=git/2.50.1\n", "F"]),
            )],
            "object-format" => vec![(
                format!("{c}={}", value.as_deref().unwrap_or_default()),
                v2_reads(&[
                    "command=ls-refs\n",
                    &format!("object-format={}\n", value.as_deref().unwrap_or_default()),
                    "F",
                ]),
            )],
            "ls-refs" => std::iter::once((c.clone(), v2_reads(&["command=ls-refs\n", "F"])))
                .chain(features.iter().map(|f| {
                    let argument = match *f {
                        "unborn" => "unborn\n",
                        other => {
                            panic!("ls-refs advertises {other}, which this test sends nothing for")
                        }
                    };

                    (
                        format!("ls-refs={f}"),
                        v2_reads(&["command=ls-refs\n", "D", argument, "F"]),
                    )
                }))
                .collect(),
            "fetch" => std::iter::once((
                c.clone(),
                v2_reads(&["command=fetch\n", "D", &want, "done\n", "F"]),
            ))
            .chain(features.iter().map(|f| {
                let argument = match *f {
                    "shallow" => format!("shallow {A}\n"),
                    "filter" => "filter blob:none\n".to_owned(),
                    "wait-for-done" => "wait-for-done\n".to_owned(),
                    "sideband-all" => "sideband-all\n".to_owned(),
                    "packfile-uris" => "packfile-uris https\n".to_owned(),
                    other => panic!("fetch advertises {other}, which this test sends nothing for"),
                };

                (
                    format!("fetch={f}"),
                    v2_reads(&["command=fetch\n", "D", &want, &argument, "done\n", "F"]),
                )
            }))
            .collect(),
            other => panic!("v2 advertises {other}, which this test sends nothing for"),
        };

        taken.extend(
            reads
                .into_iter()
                .map(|(what, read)| (format!("v2 {what}"), read.is_ok())),
        );
    }

    for (c, value) in capabilities(&fetch_v1) {
        let read = match c.as_str() {
            "side-band-64k" => v1_reads(&c).map(|f| f.0 == Framing::SideBand { packet: 65520 }),
            "ofs-delta" => v1_reads(&c).map(|f| f.1),
            "no-progress" => v1_reads(&c).map(|f| f.2),
            "agent" => v1_reads("agent=git/2.50.1").map(|f| f.2),
            // What HEAD is, for the client to know: it sends nothing back.
            "symref" => Ok(value.is_some()),
            other => panic!("v0 advertises {other}, which this test sends nothing for"),
        };

        taken.push((format!("v0 {c}"), read == Ok(true)));
    }

    for (c, value) in capabilities(&push) {
        let create = |caps: &str| push_reads(&format!("{ZERO_HEX} {A} refs/heads/x\0{caps}\n"));
        let read = match (c.as_str(), &value) {
            ("report-status" | "ofs-delta", None) => create(&c).map(|_| true),
            ("agent", Some(_)) => create("agent=git/2.50.1").map(|_| true),
            ("delete-refs", None) => push_reads(&format!("{A} {ZERO_HEX} refs/heads/x\0{c}\n"))
                .map(|deletes| deletes == [true]),
            (other, _) => panic!(
                "receive-pack advertises {other} {value:?}, which this test sends nothing for"
            ),
        };

        taken.push((format!("push {c}"), read == Ok(true)));
    }

    assert!(taken.iter().all(|(_, read)| *read), "{taken:?}");
    assert_eq!(taken.len(), 14);

    // What the parsers refuse because grove does not advertise it, and what a client sends only
    // if it is advertised (`atomic`, and `push-options`, whose options would be read as the
    // pack), never advertised.
    let refused = [
        (
            "deepen",
            v2_reads(&[
                "command=fetch\n",
                "D",
                &format!("want {A}\n"),
                "deepen 1\n",
                "F",
            ]),
        ),
        (
            "wait-for-done",
            v2_reads(&[
                "command=fetch\n",
                "D",
                &format!("want {A}\n"),
                "wait-for-done\n",
                "F",
            ]),
        ),
        (
            "server-option",
            v2_reads(&["command=ls-refs\n", "server-option=x\n", "F"]),
        ),
        (
            "shallow",
            v2_reads(&[
                "command=fetch\n",
                "D",
                &format!("want {A}\n"),
                &format!("shallow {A}\n"),
                "F",
            ]),
        ),
        (
            "shallow",
            read_v1(
                &body(&[
                    &format!("want {A}\n"),
                    &format!("shallow {A}\n"),
                    "F",
                    "done\n",
                ]),
                ANY,
            )
            .map(|_| ()),
        ),
        (
            "push-cert",
            push_reads("push-cert\0report-status\n").map(|_| ()),
        ),
    ];

    for (name, read) in &refused {
        assert!(read.is_err(), "{name} is read");
    }

    for name in [
        "deepen",
        "wait-for-done",
        "server-option",
        "shallow",
        "push-cert",
        "atomic",
        "push-options",
    ] {
        for (what, a, v2) in [
            ("v2", &fetch_v2, true),
            ("v0", &fetch_v1, false),
            ("push", &push, false),
        ] {
            assert!(
                !advertised_names(&capabilities(a), v2)
                    .iter()
                    .any(|c| c == name),
                "{what} advertises {name}"
            );
        }
    }
}

#[test]
fn a_trees_check_within_a_room_refuses_names_past_it_before_it_holds_them() {
    // The file `a`, then `a.0`, `a.1` and `a.2`: from `a.0` on, a name for each entry may be
    // kept, three, 16 bytes each on 64 bits (8 on 32).
    let room = 3 * size_of::<&[u8]>();
    let names = tree(&[
        ("100644", b"a", A),
        ("100644", b"a.0", A),
        ("100644", b"a.1", A),
        ("100644", b"a.2", A),
    ]);
    // A problem before any name is kept comes first.
    let bad = tree(&[("100645", b"a", A), ("100644", b"a.0", A)]);

    assert_eq!(
        [
            check_within(ObjectType::Tree, &names, room),
            check_within(ObjectType::Tree, &names, room - 1),
            check(ObjectType::Tree, &names),
            check_within(ObjectType::Tree, &bad, 0),
            check_within(ObjectType::Tree, &tree(&[("100644", b"b", A)]), 0),
            check_within(ObjectType::Commit, &dated("1"), 0),
        ],
        [
            Ok(()),
            Err(FsckError::ScratchTooLarge { max: room - 1 }),
            Ok(()),
            Err(FsckError::BadMode { offset: 0 }),
            Ok(()),
            Ok(()),
        ]
    );
}

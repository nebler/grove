//! The object checks and the request parsers on crafted input: every prefix of a valid input,
//! the bounds the TypeScript's `bounds.test.ts` and `numbers.test.ts` state, where each error
//! says the problem is, and each claim of the two modules' docs. No git: these run on 32 bits
//! too.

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
    FsckError, Special, SpecialFile, check, check_special, check_special_len, is_dot_git,
    is_dot_gitattributes, is_dot_gitmodules, special_files,
};
use grove_format::object::{ObjectId, ObjectType};
use grove_format::pktline::{self, Bound, FLUSH, Line, Lines, encode};
use grove_format::request::{
    Command, Fetch, Framing, LsRefs, MAX_REF_NAME, RequestError, V1, V2, push_commands, v1, v2,
    valid_ref_name,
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
    assert_eq!(
        refused(b"DELIM"),
        Err(RequestError::UnexpectedDelim { line: 1 })
    );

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
            done: true,
        })
    );

    let side_band = format!("want {A} side-band\n");
    let wants = read(&[side_band.as_bytes()]);
    let still = v1(&lines(&wants), &lines(&read(&[have.as_bytes()])));

    assert_eq!(
        still.map(|f| (f.framing, f.done)),
        Ok((Framing::SideBand { packet: 1000 }, false))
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
    assert_eq!(
        v1(&lines(&wants), &lines(b"")),
        Err(RequestError::Unflushed)
    );
    // With no wants git reads no further: whatever follows is not looked at.
    assert_eq!(
        v1(&lines(FLUSH), &lines(b"0009bogus")).map(|f| f.wants),
        Ok(vec![])
    );
}

#[test]
fn a_v1_fetchs_negotiation_lines_are_counted_on_from_its_wants() {
    let want = format!("want {A}\n");
    let have = format!("have {B}\n");
    let two_wants = read(&[want.as_bytes(), want.as_bytes()]);
    let have_then_delim = read(&[have.as_bytes(), b"DELIM"]);

    // The wants are lines 0 and 1, the negotiation's lines 2 and 3.
    assert_eq!(
        v1(&lines(&two_wants), &lines(&have_then_delim)),
        Err(RequestError::UnexpectedDelim { line: 3 })
    );
    assert_eq!(
        v1(&lines(&read(&[want.as_bytes(), b"DELIM"])), &lines(FLUSH)),
        Err(RequestError::UnexpectedDelim { line: 1 })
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

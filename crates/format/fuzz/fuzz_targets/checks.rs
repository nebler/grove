//! Hands the fuzzer's bytes to every entry point of the object checks and the request parsers:
//! the bytes as a commit, a tree and a tag to `fsck::check`, as a tree to `special_files`, as a
//! `.gitmodules` and a `.gitattributes` to `check_special`, as a name to the three name checks
//! and to `valid_ref_name`, and as pkt-lines to `push_commands`, `v2` and `v1`. None may panic.
//!
//! And what they accept must hold:
//!
//! - a tree the check accepts is one `object`'s reader reads, whose entries are in git's
//!   order, each after the one before it (a directory's name compared as if it ended in `/`),
//!   and whose names are neither empty nor hold a slash nor read as `.git`;
//! - a ref name `valid_ref_name` accepts is under `refs/`, at most 4,096 bytes, and holds no
//!   byte git forbids and no `..`;
//! - the prefixes an `ls-refs` keeps match a name exactly when one of its `ref-prefix`
//!   arguments starts it, as a plain search of them says.
//!
//! This file may panic: a panic here is the fuzzer's finding.
#![no_main]

use grove_format::fsck::{
    Special, check, check_special, is_dot_git, is_dot_gitattributes, is_dot_gitmodules,
    special_files,
};
use grove_format::object::{ObjectType, TREE_MODE, parse_tree};
use grove_format::pktline::{self, Bound, Line};
use grove_format::request::{V2, push_commands, v1, v2, valid_ref_name};
use libfuzzer_sys::fuzz_target;

const BOUND: Bound = Bound {
    lines: 4096,
    bytes: 1 << 16,
};

fuzz_target!(|data: &[u8]| {
    for kind in [ObjectType::Commit, ObjectType::Tag, ObjectType::Blob] {
        let _ = check(kind, data);
    }

    if check(ObjectType::Tree, data).is_ok() {
        accepted_tree(data);
    }

    let _ = special_files(data).count();
    let _ = check_special(Special::Gitmodules, data);
    let _ = check_special(Special::Gitattributes, data);
    let _ = (is_dot_git(data), is_dot_gitmodules(data), is_dot_gitattributes(data));

    if valid_ref_name(data, false) {
        assert!(data.starts_with(b"refs/") && data.len() <= 4096);
        assert!(!data.windows(2).any(|w| w == b".."));
        assert!(!data.iter().any(|&c| c <= b' ' || c == 0x7f || b"~^:?*[\\".contains(&c)));
    }

    let Ok(first) = pktline::read(data, 0, BOUND) else {
        return;
    };

    let _ = push_commands(&first);

    if let Ok(V2::LsRefs(ls)) = v2(&first) {
        prefixes_match_as_a_search_does(&first.lines, |name| ls.prefixes.matches(name));
    }

    if let Ok(rest) = pktline::read(data, first.end, BOUND) {
        let _ = v1(&first, &rest);
    }
});

/// The properties of a tree the check accepts.
fn accepted_tree(data: &[u8]) {
    let entries = parse_tree(data).expect("a tree fsck accepts is one git reads");
    let key = |mode: &[u8], name: &[u8]| {
        let slash: &[u8] = if mode == TREE_MODE { b"/" } else { b"" };

        [name, slash].concat()
    };

    for pair in entries.windows(2) {
        assert!(key(pair[0].mode, pair[0].name) < key(pair[1].mode, pair[1].name));
        assert_ne!(pair[0].name, pair[1].name);
    }

    for e in &entries {
        assert!(!e.name.is_empty() && !e.name.contains(&b'/') && !is_dot_git(e.name));
    }
}

/// That `matches` says a name is listed exactly when one of the `ref-prefix` arguments among
/// `lines` starts it, for names made of the arguments themselves and their neighbours. With
/// none, or 65,536 or more, every name is listed.
fn prefixes_match_as_a_search_does(lines: &[Line<'_>], matches: impl Fn(&[u8]) -> bool) {
    let prefixes: Vec<&[u8]> = lines
        .iter()
        .filter_map(|l| match l {
            Line::Data(d) => d.strip_suffix(b"\n").unwrap_or(d).strip_prefix(b"ref-prefix "),
            Line::Delim => None,
        })
        .collect();
    let all = prefixes.is_empty() || prefixes.len() >= 65536;

    for p in &prefixes {
        let shorter = &p[..p.len().saturating_sub(1)];
        let longer = [p, &b"x"[..]].concat();

        for name in [*p, shorter, &longer, b"refs/heads/main"] {
            let searched = all || prefixes.iter().any(|q| name.starts_with(q));

            assert_eq!(matches(name), searched, "{name:?}");
        }
    }
}

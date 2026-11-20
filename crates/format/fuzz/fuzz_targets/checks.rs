//! Hands the fuzzer's bytes to every entry point of the object checks and the request parsers:
//! the bytes as a commit, a tree and a tag to `fsck::check`, as a tree to `special_files`, as a
//! `.gitmodules` and a `.gitattributes` to `check_special`, as a name to the three name checks
//! and to `valid_ref_name`, as pkt-lines to `push_commands`, `v2` and `v1`, and as a request's
//! body to `read_push`, `read_v2` and `read_v1`. None may panic.
//!
//! And what they accept must hold, each checked by other code than the code under test:
//!
//! - a tree the check accepts is one `object`'s reader reads, whose names are neither empty
//!   nor hold a slash, and which `object`'s writer, which sorts entries by its own reading of
//!   git's order, writes back byte for byte from those entries;
//! - a ref name `valid_ref_name` takes for a command that makes the ref, it takes for one that
//!   deletes it too;
//! - every command `push_commands` returns, written back as a line, is the line it was read
//!   from (its ids in either case);
//! - a body each of `read_push`, `read_v2` and `read_v1` reads gives what reading its lines
//!   and parsing them apart gives, and says it counted no more than its bound, and as many
//!   bytes as its lines take up to `end`;
//! - the prefixes an `ls-refs` keeps match a name exactly when one of its `ref-prefix`
//!   arguments starts it, as a plain search of them says, and match every name when there are
//!   none. The lines are bounded at 4,096 here, so git's 65,536 prefixes, from which every
//!   name matches, are the crafted tests' (`checks_crafted.rs`), not this target's.
//!
//! The name checks (`is_dot_git` and the two others) are only checked for panics.
//!
//! This file may panic: a panic here is the fuzzer's finding.
#![no_main]

use grove_format::fsck::{
    Special, check, check_special, is_dot_git, is_dot_gitattributes, is_dot_gitmodules,
    special_files,
};
use grove_format::object::{ObjectId, ObjectType, encode_tree, parse_tree};
use grove_format::pktline::{self, Bound, Line, PktError};
use grove_format::request::{
    Body, Command, V2, push_commands, read_push, read_v1, read_v2, v1, v2, valid_ref_name,
};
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
    let _ = (
        is_dot_git(data),
        is_dot_gitmodules(data),
        is_dot_gitattributes(data),
    );

    if valid_ref_name(data, false) {
        assert!(valid_ref_name(data, true));
    }

    bodies_read_as_their_parts_do(data);

    let Ok(first) = pktline::read(data, 0, BOUND) else {
        return;
    };

    // The commands end at a delim or a response end, as at a flush.
    let section = first.lines.iter().take_while(|l| matches!(l, Line::Data(_)));

    if let Ok(commands) = push_commands(&first) {
        commands_are_their_lines(&section.copied().collect::<Vec<_>>(), &commands);
    }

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

    for e in &entries {
        assert!(!e.name.is_empty() && !e.name.contains(&b'/'));
    }

    // In git's order and with no name twice, so the writer's sort leaves it as it is.
    assert_eq!(encode_tree(&entries).expect("a small tree"), data);
}

/// That each command, written back, is its line: the data lines that are not `shallow` ones,
/// in order, their newline taken off, and read as git reads them, up to a second NUL.
fn commands_are_their_lines(lines: &[Line<'_>], commands: &[Command<'_>]) {
    let read: Vec<&[u8]> = lines
        .iter()
        .filter_map(|l| match l {
            Line::Data(d) => Some(d.strip_suffix(b"\n").unwrap_or(d)),
            Line::Delim | Line::ResponseEnd => None,
        })
        .filter(|d| !(d.len() > 8 && d.starts_with(b"shallow ")))
        .collect();

    assert_eq!(read.len(), commands.len());

    for (line, c) in read.iter().zip(commands) {
        let hex = |id: Option<ObjectId>| id.unwrap_or(ObjectId::ZERO).to_hex();
        let mut written = format!("{} {} ", hex(c.old), hex(c.new)).into_bytes();

        written.extend_from_slice(c.name);

        if line.contains(&0) {
            written.push(0);
            written.extend_from_slice(c.capabilities);
        }

        let mut nuls = line.iter().enumerate().filter(|&(_, &c)| c == 0);
        let end = nuls.nth(1).map_or(line.len(), |(at, _)| at);

        // The ids are read in either case, and written in lowercase.
        assert!(written[..82].eq_ignore_ascii_case(&line[..82]));
        assert_eq!(&written[82..], &line[82..end]);
    }
}

/// That `matches` says a name is listed exactly when one of the `ref-prefix` arguments among
/// `lines` starts it, or there are none: for a fixed name, and for names made of the arguments
/// themselves and their neighbours. An argument ends at its newline or, as git holds it as a C
/// string, at a NUL before that. `BOUND` keeps the arguments far below git's 65,536.
fn prefixes_match_as_a_search_does(lines: &[Line<'_>], matches: impl Fn(&[u8]) -> bool) {
    let prefixes: Vec<&[u8]> = lines
        .iter()
        .filter_map(|l| match l {
            Line::Data(d) => {
                let line = d.strip_suffix(b"\n").unwrap_or(d);
                let end = line.iter().position(|&c| c == 0).unwrap_or(line.len());

                line[..end].strip_prefix(b"ref-prefix ")
            }
            Line::Delim | Line::ResponseEnd => None,
        })
        .collect();
    let searched =
        |name: &[u8]| prefixes.is_empty() || prefixes.iter().any(|q| name.starts_with(q));

    assert_eq!(matches(b"refs/heads/main"), searched(b"refs/heads/main"));

    for p in &prefixes {
        let shorter = &p[..p.len().saturating_sub(1)];
        let longer = [p, &b"x"[..]].concat();

        for name in [*p, shorter, &longer] {
            assert_eq!(matches(name), searched(name), "{name:?}");
        }
    }
}

/// That each body reader gives what its two steps give, apart, and counts within `BOUND`: as
/// many bytes as it read, to `end`, for it reads from the start (more only where the input ends
/// in a packet cut short, which a v2 request or a v0/v1 negotiation may begin with, and which is
/// counted as its length said); a refusal of what the lines ask counts all of them, and any
/// refusal counts within `BOUND`. A push and a v0/v1 fetch end a section at a delim or a response
/// end as at a flush, and read nothing after it: what they read is the lines up to `end`.
fn bodies_read_as_their_parts_do(data: &[u8]) {
    let within = |end: usize, spent: Bound| {
        assert!(spent.lines <= BOUND.lines && spent.bytes <= BOUND.bytes);
        assert!(spent.bytes == end || (end == data.len() && spent.bytes > end));
    };
    let all = |lines: &pktline::Lines<'_>| Bound {
        lines: lines.lines.len() + usize::from(lines.flushed),
        bytes: lines.end,
    };
    let refused_within =
        |spent: Bound| assert!(spent.lines <= BOUND.lines && spent.bytes <= BOUND.bytes);
    let data_only = |lines: &pktline::Lines<'_>| lines.lines.iter().all(|l| matches!(l, Line::Data(_)));
    let first = pktline::read(data, 0, BOUND);

    match read_push(data, BOUND) {
        Ok(Body { request, end, spent }) => {
            let lines = pktline::read(&data[..end], 0, BOUND).expect("the lines read again");

            assert_eq!(Ok(request), push_commands(&lines));
            assert_eq!(spent, all(&lines));
            within(end, spent);
        }
        Err(e) => {
            refused_within(e.spent);

            if let Ok(lines) = &first
                && data_only(lines)
            {
                assert_eq!(
                    Err(e.error),
                    push_commands(lines).map_err(Into::into).map(drop)
                );
                assert_eq!(e.spent, all(lines));
            }
        }
    }

    match (read_v2(data, BOUND), &first) {
        (Ok(Body { request, end, spent }), Ok(lines)) => {
            assert_eq!(Ok(request), v2(lines));
            within(end, spent);
        }
        (Err(e), Ok(lines)) => {
            assert_eq!(Err(e.error), v2(lines).map_err(Into::into).map(drop));
            assert_eq!(e.spent, all(lines));
        }
        (Err(e), Err(pkt)) => {
            assert_eq!(e.error, (*pkt).into());
            refused_within(e.spent);
        }
        // A first packet cut short is the end of the input, as git's server peeks at it.
        (Ok(Body { request, end, spent }), Err(PktError::Truncated { at: 0 })) => {
            assert_eq!(request, V2::End);
            within(end, spent);
        }
        (Ok(_), Err(_)) => panic!("a v2 request read from lines that are not read"),
    }

    // Its negotiation is read only after wants and their end, within what the wants left.
    let v1_read = read_v1(data, BOUND);

    if let Err(e) = &v1_read {
        refused_within(e.spent);
    }

    // The wants end at a delim or a response end, so what follows may be no pkt-lines at all:
    // then reading to a flush fails, and there is nothing to compare.
    if let Ok(Body { request, end, spent }) = v1_read {
        within(end, spent);

        if let Ok(wants) = first
            && wants.flushed
            && !wants.lines.is_empty()
            && data_only(&wants)
            && let Ok(rest) = pktline::read(data, wants.end, BOUND)
        {
            assert_eq!(Ok(request), v1(&wants, &rest));
        }
    }
}

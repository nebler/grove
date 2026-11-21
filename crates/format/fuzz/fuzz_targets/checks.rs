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

    let section = first
        .lines
        .iter()
        .take_while(|l| matches!(l, Line::Data(_)));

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

fn accepted_tree(data: &[u8]) {
    let entries = parse_tree(data).expect("a tree fsck accepts is one git reads");

    for e in &entries {
        assert!(!e.name.is_empty() && !e.name.contains(&b'/'));
    }

    assert_eq!(encode_tree(&entries).expect("a small tree"), data);
}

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

        assert!(written[..82].eq_ignore_ascii_case(&line[..82]));
        assert_eq!(&written[82..], &line[82..end]);
    }
}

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
    let data_only =
        |lines: &pktline::Lines<'_>| lines.lines.iter().all(|l| matches!(l, Line::Data(_)));
    let first = pktline::read(data, 0, BOUND);

    match read_push(data, BOUND) {
        Ok(Body {
            request,
            end,
            spent,
        }) => {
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
        (
            Ok(Body {
                request,
                end,
                spent,
            }),
            Ok(lines),
        ) => {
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
        (
            Ok(Body {
                request,
                end,
                spent,
            }),
            Err(PktError::Truncated { at: 0 }),
        ) => {
            assert_eq!(request, V2::End);
            within(end, spent);
        }
        (Ok(_), Err(_)) => panic!("a v2 request read from lines that are not read"),
    }

    let v1_read = read_v1(data, BOUND);

    if let Err(e) = &v1_read {
        refused_within(e.spent);
    }

    if let Ok(Body {
        request,
        end,
        spent,
    }) = v1_read
    {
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

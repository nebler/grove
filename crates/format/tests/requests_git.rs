//! git as the judge of what a client may ask: each request below is handed to
//! `git upload-pack --stateless-rpc` (under protocol v2 or v0) or `git receive-pack
//! --stateless-rpc` in a repository of one commit, and git's verdict is what it answered: that
//! it refused (it died, exit status 128, or hit a `BUG`, which aborts it), or for a fetch whether
//! it answered nothing, a NAK alone, or a pack. The crate's verdict is what its body reader
//! (`read_push`, `read_v2`, `read_v1`, as grove's store reads a request) makes of the same bytes.
//! The two must agree, but for [`GROVE_REFUSES`]. And each ref name below is
//! judged by `git receive-pack`, in a command that creates the ref and in one that deletes it;
//! a name that is not UTF-8, which git takes, grove refuses. And git's own client reads grove's
//! advertisement as it reads its own server's.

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

mod common;

use common::Git;
use grove_format::pktline::{self, Bound, DELIM, FLUSH, Line, encode};
use grove_format::request::{
    AdvertisedRef, Command, Head, Negotiation, Service as Advertised, V2, advertisement,
    push_commands, read_push, read_v1, read_v2, ref_name_str, valid_ref_name,
};

/// Requests git takes and grove refuses, because they ask for what grove does not advertise:
/// shallow clones, `wait-for-done`, server options. (A push from a shallow clone names its
/// shallow commits whatever is advertised, and is read.)
const GROVE_REFUSES: &[&str] = &[
    "v2: a fetch deepening a shallow clone",
    "v2: a fetch that waits for done",
    "v2: a server option",
    "v1: a shallow client's shallow line",
];

#[derive(Clone, Copy)]
enum Service {
    V2,
    V1,
    Push,
}

/// `lines` as pkt-lines: `F` a flush, `D` a delim, `R` a response end (`0002`), a line that
/// starts `RAW:` the bytes after it as they are, `$C` in a line the commit's id. A request ends
/// with its last flush or not at all.
fn body(lines: &[&str], commit: &str) -> Vec<u8> {
    let mut out = Vec::new();

    for l in lines {
        match *l {
            "F" => out.extend_from_slice(FLUSH),
            "D" => out.extend_from_slice(DELIM),
            "R" => out.extend_from_slice(b"0002"),
            l => match l.strip_prefix("RAW:") {
                Some(raw) => out.extend_from_slice(raw.as_bytes()),
                None => out.extend(encode(l.replace("$C", commit).as_bytes()).unwrap()),
            },
        }
    }

    out
}

const ANY: Bound = Bound {
    lines: usize::MAX,
    bytes: usize::MAX,
};

/// What a server makes of a request: it refuses it, reads it and answers nothing, a NAK alone
/// (a v0/v1 negotiation still under way) or a pack after a NAK (v0/v1), or reads it and answers
/// something else (a v2 request's answer, or a push's report).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Verdict {
    Refused,
    Nothing,
    Nak,
    Pack,
    Reads,
}

/// What the crate makes of `body` as a request of `service`, read as grove's store reads it.
fn crate_verdict(service: Service, body: &[u8]) -> Verdict {
    match service {
        Service::V2 => match read_v2(body, ANY) {
            Err(_) => Verdict::Refused,
            Ok(read) if read.request == V2::End => Verdict::Nothing,
            Ok(_) => Verdict::Reads,
        },
        // A push of no command git answers with nothing, as it sends no report.
        Service::Push => match read_push(body, ANY) {
            Err(_) => Verdict::Refused,
            Ok(read) if read.request.is_empty() => Verdict::Nothing,
            Ok(_) => Verdict::Reads,
        },
        Service::V1 => match read_v1(body, ANY).map(|read| read.request.negotiation) {
            Err(_) => Verdict::Refused,
            Ok(Negotiation::Absent) => Verdict::Nothing,
            Ok(Negotiation::Pending) => Verdict::Nak,
            Ok(Negotiation::Done) => Verdict::Pack,
        },
    }
}

/// What git's server makes of `body`: refused if it died (git's 128) or hit a `BUG` (it aborts),
/// which is `Err` with git's stderr; otherwise nothing, or for a v0/v1 fetch a NAK alone or a
/// pack, or something else.
fn git_verdict(git: &Git, service: Service, body: &[u8]) -> Result<Verdict, String> {
    let (args, env): (&[&str], &[(&str, &str)]) = match service {
        Service::V2 => (
            &["upload-pack", "--stateless-rpc", "."],
            &[("GIT_PROTOCOL", "version=2")],
        ),
        Service::V1 => (&["upload-pack", "--stateless-rpc", "."], &[]),
        Service::Push => (&["receive-pack", "--stateless-rpc", "."], &[]),
    };
    let out = git.output(body, args, env);
    let stderr = String::from_utf8_lossy(&out.stderr);

    // A BUG aborts git: no exit status, a signal.
    if out.status.code().is_none() && stderr.starts_with("BUG: ") {
        return Err(format!("git aborted: {stderr}"));
    }

    let status = out.status.code().unwrap();

    assert!(
        status == 0 || status == 128,
        "git exited {status}: {stderr}"
    );

    if status != 0 {
        return Err(format!("git exited {status}: {stderr}"));
    }

    let nak = b"0008NAK\n";

    Ok(match service {
        _ if out.stdout.is_empty() => Verdict::Nothing,
        Service::V1 if out.stdout == nak => Verdict::Nak,
        Service::V1 if out.stdout.starts_with(nak) => Verdict::Pack,
        Service::V1 | Service::V2 | Service::Push => Verdict::Reads,
    })
}

/// The requests, by name: which service, and the lines.
fn requests() -> Vec<(&'static str, Service, Vec<&'static str>)> {
    use Service::{Push, V1, V2};

    let zero = "0000000000000000000000000000000000000000";
    let push = |line: &'static str| line.replace("$Z", zero);

    vec![
        ("v2: ls-refs", V2, vec!["command=ls-refs\n", "F"]),
        (
            "v2: a command with a space after it",
            V2,
            vec!["command=ls-refs \n", "F"],
        ),
        (
            "v2: ls-refs with capabilities and every argument",
            V2,
            vec![
                "command=ls-refs\n",
                "agent=git/2.50.1\n",
                "object-format=sha1\n",
                "D",
                "peel\n",
                "symrefs\n",
                "unborn\n",
                "ref-prefix refs/\n",
                "F",
            ],
        ),
        (
            "v2: an unknown capability",
            V2,
            vec!["command=ls-refs\n", "bogus\n", "F"],
        ),
        (
            "v2: an argument with a space after it",
            V2,
            vec!["command=ls-refs\n", "D", "peel \n", "F"],
        ),
        (
            "v2: an argument without its newline",
            V2,
            vec!["command=ls-refs\n", "D", "peel", "F"],
        ),
        (
            "v2: an argument with two newlines",
            V2,
            vec!["command=ls-refs\n", "D", "peel\n\n", "F"],
        ),
        (
            "v2: an empty ref prefix",
            V2,
            vec!["command=ls-refs\n", "D", "ref-prefix \n", "F"],
        ),
        (
            "v2: a second delim",
            V2,
            vec!["command=ls-refs\n", "D", "peel\n", "D", "F"],
        ),
        ("v2: no flush", V2, vec!["command=ls-refs\n", "D", "peel\n"]),
        ("v2: an unknown command", V2, vec!["command=bogus\n", "F"]),
        (
            "v2: two commands",
            V2,
            vec!["command=fetch\n", "command=ls-refs\n", "F"],
        ),
        (
            "v2: another object format",
            V2,
            vec!["object-format=sha256\n", "command=ls-refs\n", "F"],
        ),
        ("v2: a flush alone", V2, vec!["F"]),
        (
            "v2: a capability and no command",
            V2,
            vec!["agent=x\n", "F"],
        ),
        (
            "v2: a fetch whose want goes on after its id",
            V2,
            vec!["command=fetch\n", "D", "want $Cjunk\n", "done\n", "F"],
        ),
        (
            "v2: a fetch with flags",
            V2,
            vec![
                "command=fetch\n",
                "D",
                "want $C\n",
                "ofs-delta\n",
                "thin-pack\n",
                "include-tag\n",
                "no-progress\n",
                "done\n",
                "F",
            ],
        ),
        (
            "v2: a fetch's done with a space after it",
            V2,
            vec!["command=fetch\n", "D", "want $C\n", "done \n", "F"],
        ),
        (
            "v2: a fetch whose want is not an id",
            V2,
            vec!["command=fetch\n", "D", "want x\n", "F"],
        ),
        (
            "v2: a fetch deepening a shallow clone",
            V2,
            vec![
                "command=fetch\n",
                "D",
                "want $C\n",
                "deepen 1\n",
                "done\n",
                "F",
            ],
        ),
        (
            "v2: a fetch that waits for done",
            V2,
            vec![
                "command=fetch\n",
                "D",
                "want $C\n",
                "wait-for-done\n",
                "done\n",
                "F",
            ],
        ),
        (
            "v2: a server option",
            V2,
            vec!["command=ls-refs\n", "server-option=x\n", "F"],
        ),
        (
            "v1: wants with capabilities, then done",
            V1,
            vec!["want $C ofs-delta side-band-64k\n", "F", "done\n"],
        ),
        (
            "v1: a have, then done",
            V1,
            vec![
                "want $C\n",
                "F",
                "have 1111111111111111111111111111111111111111\n",
                "done\n",
            ],
        ),
        (
            "v1: haves without done",
            V1,
            vec![
                "want $C\n",
                "F",
                "have 1111111111111111111111111111111111111111\n",
                "F",
            ],
        ),
        (
            "v1: negotiation that ends without a flush",
            V1,
            vec![
                "want $C\n",
                "F",
                "have 1111111111111111111111111111111111111111\n",
            ],
        ),
        (
            "v1: a negotiation line that is no have",
            V1,
            vec!["want $C\n", "F", "bogus\n"],
        ),
        (
            "v1: a want line that is no want",
            V1,
            vec!["want $C\n", "bogus\n", "F", "done\n"],
        ),
        (
            "v1: done with a space after it",
            V1,
            vec!["want $C side-band\n", "F", "done \n"],
        ),
        (
            "v1: a shallow client's shallow line",
            V1,
            vec!["want $C\n", "shallow $C\n", "F", "done\n"],
        ),
        (
            "push: a name with a space",
            Push,
            vec![push("$Z $C refs/heads/a b\0report-status\n").leak(), "F"],
        ),
        (
            "push: another object format",
            Push,
            vec![
                push("$Z $C refs/heads/x\0report-status object-format=sha256\n").leak(),
                "F",
            ],
        ),
        (
            "push: two commands",
            Push,
            vec![
                push("$Z $C refs/heads/x\0report-status\n").leak(),
                push("$Z $C refs/heads/y\n").leak(),
                "F",
            ],
        ),
        (
            "push: two spaces after the old id",
            Push,
            vec![push("$Z  $C refs/heads/x\0report-status\n").leak(), "F"],
        ),
        (
            "push: an empty name",
            Push,
            vec![push("$Z $C \0report-status\n").leak(), "F"],
        ),
        (
            "push: a shallow client's shallow line",
            Push,
            vec![
                "shallow $C\n",
                push("$Z $C refs/heads/x\0report-status\n").leak(),
                "F",
            ],
        ),
        (
            "push: a shallow line between commands",
            Push,
            vec![
                push("$Z $C refs/heads/x\0report-status\n").leak(),
                "shallow $C\n",
                push("$Z $C refs/heads/y\n").leak(),
                "F",
            ],
        ),
        (
            "push: a shallow line alone",
            Push,
            vec!["shallow $C\n", "F"],
        ),
        (
            "push: a shallow line with more after its id",
            Push,
            vec![
                "shallow $Cjunk\0object-format=sha256\n",
                push("$Z $C refs/heads/x\0report-status\n").leak(),
                "F",
            ],
        ),
        (
            "push: a shallow line with a short id",
            Push,
            vec![
                "shallow 123\n",
                push("$Z $C refs/heads/x\0report-status\n").leak(),
                "F",
            ],
        ),
        (
            "push: a shallow line of the word alone",
            Push,
            vec![
                "shallow \n",
                push("$Z $C refs/heads/x\0report-status\n").leak(),
                "F",
            ],
        ),
        (
            "push: commands without a flush",
            Push,
            vec![push("$Z $C refs/heads/x\0report-status\n").leak()],
        ),
        // git reads a line as a C string: what follows a NUL is not part of it.
        (
            "v2: a command with a NUL after it",
            V2,
            vec!["command=ls-refs\0x\n", "F"],
        ),
        (
            "v2: an argument with a NUL after it",
            V2,
            vec!["command=ls-refs\n", "D", "peel\0x\n", "F"],
        ),
        (
            "v2: a fetch's done with a NUL after it",
            V2,
            vec!["command=fetch\n", "D", "want $C\n", "done\0y\n", "F"],
        ),
        (
            "v1: done with a NUL after it",
            V1,
            vec!["want $C\n", "F", "done\0x\n"],
        ),
        (
            "v1: another object format after a NUL",
            V1,
            vec!["want $C ofs-delta\0object-format=sha256\n", "F", "done\n"],
        ),
        // git ends a push's commands and a v0/v1 fetch's sections at any packet that is not a
        // line, a delim or a response end as a flush.
        (
            "v1: a delim where the wants' flush is",
            V1,
            vec!["want $C\n", "D", "done\n"],
        ),
        (
            "v1: a delim in the negotiation",
            V1,
            vec!["want $C\n", "F", "D", "done\n"],
        ),
        (
            "v1: a have, then a delim",
            V1,
            vec![
                "want $C\n",
                "F",
                "have 1111111111111111111111111111111111111111\n",
                "D",
            ],
        ),
        (
            "v1: a response end where the wants' flush is",
            V1,
            vec!["want $C\n", "R", "done\n"],
        ),
        (
            "v1: a response end in the negotiation",
            V1,
            vec!["want $C\n", "F", "R", "done\n"],
        ),
        (
            "push: a delim where the commands' flush is",
            Push,
            vec![push("$Z $C refs/heads/x\0report-status\n").leak(), "D"],
        ),
        (
            "push: a response end where the commands' flush is",
            Push,
            vec![push("$Z $C refs/heads/x\0report-status\n").leak(), "R"],
        ),
        // A response end in a v2 request: in its head git hits a BUG, among its arguments it
        // wants the flush.
        (
            "v2: a response end in the head",
            V2,
            vec!["command=ls-refs\n", "R", "F"],
        ),
        (
            "v2: a response end first",
            V2,
            vec!["R", "command=ls-refs\n", "F"],
        ),
        ("v2: a response end alone", V2, vec!["R"]),
        (
            "v2: a response end among ls-refs' arguments",
            V2,
            vec!["command=ls-refs\n", "D", "R", "F"],
        ),
        (
            "v2: a response end among a fetch's arguments",
            V2,
            vec!["command=fetch\n", "D", "want $C\n", "R", "done\n", "F"],
        ),
        // git keeps the last object format named, and refuses one unknown or without a value
        // at once.
        (
            "v2: sha256, then sha1",
            V2,
            vec![
                "command=ls-refs\n",
                "object-format=sha256\n",
                "object-format=sha1\n",
                "F",
            ],
        ),
        (
            "v2: sha1, then sha256",
            V2,
            vec![
                "command=ls-refs\n",
                "object-format=sha1\n",
                "object-format=sha256\n",
                "F",
            ],
        ),
        (
            "v2: sha256, then a format git does not know",
            V2,
            vec![
                "command=ls-refs\n",
                "object-format=sha256\n",
                "object-format=md5\n",
                "F",
            ],
        ),
        (
            "v2: an object format with no value, then sha1",
            V2,
            vec![
                "command=ls-refs\n",
                "object-format\n",
                "object-format=sha1\n",
                "F",
            ],
        ),
        (
            "v2: sha256 and sha1, and no command",
            V2,
            vec!["object-format=sha256\n", "object-format=sha1\n", "F"],
        ),
        (
            "v2: sha256 before the delim",
            V2,
            vec!["command=ls-refs\n", "object-format=sha256\n", "D", "F"],
        ),
        // Where git peeks for a request, or for a negotiation, allowing the input to end.
        ("v2: an empty request", V2, vec![]),
        ("v2: three bytes", V2, vec!["RAW:000"]),
        (
            "v2: a first packet cut short",
            V2,
            vec!["RAW:0014command=ls"],
        ),
        ("v2: a length of 3", V2, vec!["RAW:0003"]),
        (
            "v2: a second packet cut short",
            V2,
            vec!["command=ls-refs\n", "RAW:0009pe"],
        ),
        (
            "v1: wants, their flush, and nothing",
            V1,
            vec!["want $C\n", "F"],
        ),
        (
            "v1: wants, their flush, and a packet cut short",
            V1,
            vec!["want $C\n", "F", "RAW:0009do"],
        ),
        (
            "v1: wants, their flush, and a length of 3",
            V1,
            vec!["want $C\n", "F", "RAW:0003"],
        ),
        (
            "v1: a have, then a packet cut short",
            V1,
            vec![
                "want $C\n",
                "F",
                "have 1111111111111111111111111111111111111111\n",
                "RAW:0009do",
            ],
        ),
        ("v1: no want", V1, vec!["F", "done\n"]),
        (
            "v1: a response end first, then bytes that are no pkt-line",
            V1,
            vec!["R", "RAW:zzzz"],
        ),
        ("v1: an empty request", V1, vec![]),
        // git reads nothing after done.
        (
            "v1: done, then a length of 3",
            V1,
            vec!["want $C\n", "F", "done\n", "RAW:0003"],
        ),
        (
            "v1: done, then bytes that are no pkt-line",
            V1,
            vec!["want $C\n", "F", "done\n", "RAW:zz"],
        ),
        (
            "push: another object format after a second NUL",
            Push,
            vec![
                push("$Z $C refs/heads/x\0report-status\0object-format=sha256\n").leak(),
                "F",
            ],
        ),
    ]
}

#[test]
fn reads_what_gits_server_reads_and_refuses_what_it_refuses() {
    let git = Git::new();
    let commit = git.commit("one");
    let upper = commit.to_hex().to_uppercase();
    let mut cases = requests();

    cases.push((
        "v2: a fetch whose want is in uppercase",
        Service::V2,
        vec!["command=fetch\n", "D", "want $U\n", "done\n", "F"],
    ));
    cases.push((
        "push: ids in uppercase",
        Service::Push,
        vec![
            "0000000000000000000000000000000000000000 $U refs/heads/u\0report-status\n",
            "F",
        ],
    ));

    let mut wrong = Vec::new();

    for (what, service, lines) in &cases {
        let lines: Vec<String> = lines.iter().map(|l| l.replace("$U", &upper)).collect();
        let lines: Vec<&str> = lines.iter().map(String::as_str).collect();
        let request = body(&lines, &commit.to_hex());
        let said = git_verdict(&git, *service, &request);
        let theirs = said.clone().unwrap_or(Verdict::Refused);
        let ours = crate_verdict(*service, &request);
        let expected = if GROVE_REFUSES.contains(what) {
            Verdict::Refused
        } else {
            theirs
        };

        if ours != expected {
            wrong.push(format!(
                "{what}: git {theirs:?} ({said:?}), the crate {ours:?}"
            ));
        }
    }

    assert_eq!(wrong, Vec::<String>::new());
    assert_eq!(cases.len(), 82);
}

#[test]
fn a_push_from_a_shallow_clone_is_read_as_the_command_git_sent() {
    let origin = Git::new();

    origin.commit("one");

    let tip = origin.commit("two");
    let clone = Git::new();
    let from = format!("file://{}", origin.dir.display());

    clone.run(&["fetch", "-q", "--depth", "1", &from, "main"]);
    clone.run(&["reset", "-q", "--hard", "FETCH_HEAD"]);

    let new = clone.commit("three");
    // git runs the receive-pack it is given through the shell: this one keeps a copy of what
    // the client sends it.
    let capture = clone.dir.join("request");
    let receive_pack = format!("tee '{}' | git receive-pack", capture.display());
    let pushed = clone.output(
        b"",
        &[
            "push",
            "--receive-pack",
            &receive_pack,
            &from,
            "HEAD:refs/heads/x",
        ],
        &[],
    );

    assert!(
        pushed.status.success(),
        "{}",
        String::from_utf8_lossy(&pushed.stderr)
    );

    let request = std::fs::read(&capture).unwrap();
    let lines = pktline::read(&request, 0, ANY).unwrap();
    // What git sent after the NUL of its command, whatever this git's agent is.
    let Line::Data(command) = lines.lines[1] else {
        panic!("a delim in {:?}", lines.lines);
    };
    let capabilities = &command[command.iter().position(|&c| c == 0).unwrap() + 1..];

    assert_eq!(lines.lines.len(), 2);
    assert_eq!(
        lines.lines[0],
        Line::Data(format!("shallow {tip}\n").as_bytes())
    );
    assert_eq!(
        push_commands(&lines),
        Ok(vec![Command {
            old: None,
            new: Some(new),
            name: b"refs/heads/x",
            capabilities,
        }])
    );
}

/// Ref names, for `git receive-pack` to judge in a command that creates the ref and in one
/// that deletes it.
const REF_NAMES: &[&str] = &[
    "refs/heads/main",
    "refs/x",
    "refs/HEAD",
    "refs/@",
    "refs/x/y",
    "refs/heads/a.b",
    "refs/heads/-a",
    "refs/heads/a@b",
    "refs/heads/@",
    "refs/heads/é",
    "refs/heads/a{",
    "refs/heads/a}",
    "refs/heads/a.lock",
    "refs/heads/a.lock/b",
    "refs/heads/.a",
    "refs/heads/a/.b",
    "refs/./a",
    "refs/.a",
    "refs/a.lock",
    "refs/a.",
    "refs/heads/a..b",
    "refs/heads/a@{b",
    "refs/heads/@{",
    "refs/heads/a b",
    "refs/heads/a\tb",
    "refs/heads/a\u{1}",
    "refs/heads/a\u{7f}",
    "refs/heads/a~",
    "refs/heads/a^",
    "refs/heads/a:",
    "refs/heads/a?",
    "refs/heads/a*",
    "refs/heads/a[",
    "refs/heads/a\\b",
    "refs/heads/a/",
    "refs/heads/a.",
    "refs//a",
    "refs/",
    "refs",
    "heads/main",
    "HEAD/x",
    "HEAD",
];

/// Whether `git receive-pack` takes `name` in a command that deletes the ref `deleting`, or
/// creates it at `commit`: that its report does not call the name "funny", as `update()` in
/// `builtin/receive-pack.c` does a name it refuses. `pack` is an empty pack, for a creation.
fn receive_pack_takes(git: &Git, commit: &str, pack: &[u8], name: &str, deleting: bool) -> bool {
    let zero = "0".repeat(40);
    let (old, new) = if deleting {
        (commit, zero.as_str())
    } else {
        (zero.as_str(), commit)
    };
    let mut request = encode(format!("{old} {new} {name}\0report-status\n").as_bytes()).unwrap();

    request.extend_from_slice(FLUSH);

    if !deleting {
        request.extend_from_slice(pack);
    }

    let out = git.output(&request, &["receive-pack", "--stateless-rpc", "."], &[]);
    let report = String::from_utf8_lossy(&out.stdout);

    // The command was read, and answered.
    assert!(
        out.status.success()
            && (report.contains(&format!("ok {name}\n"))
                || report.contains(&format!("ng {name} "))),
        "{name:?}: {}: {report}: {}",
        out.status,
        String::from_utf8_lossy(&out.stderr)
    );

    !report.contains(&format!("ng {name} funny refname\n"))
}

#[test]
fn takes_the_ref_names_git_receive_pack_takes_to_create_a_ref_and_to_delete_one() {
    let git = Git::new();
    let commit = git.commit("one").to_hex();
    let pack = git.bytes(b"", &["pack-objects", "--stdout", "-q"]);
    let mut wrong = Vec::new();

    for name in REF_NAMES {
        for deleting in [false, true] {
            let theirs = receive_pack_takes(&git, &commit, &pack, name, deleting);
            let ours = valid_ref_name(name.as_bytes(), deleting);

            if theirs != ours {
                wrong.push(format!(
                    "{name:?}, deleting {deleting}: git {theirs}, the crate {ours}"
                ));
            }
        }
    }

    assert_eq!(wrong, Vec::<String>::new());
}

#[test]
fn a_ref_name_that_is_not_utf8_git_takes_and_grove_refuses() {
    let git = Git::new();

    // Refs kept in a table, not as files: a Mac's filesystem refuses a file name that is not
    // UTF-8, so git's files backend there fails to store the ref its own check takes.
    git.run(&["refs", "migrate", "--ref-format=reftable"]);

    let commit = git.commit("one").to_hex();
    let pack = git.bytes(b"", &["pack-objects", "--stdout", "-q"]);
    let name = b"refs/heads/\xff";
    let zero = "0".repeat(40);
    let mut request = encode(
        &[
            format!("{zero} {commit} ").as_bytes(),
            name,
            b"\0report-status\n",
        ]
        .concat(),
    )
    .unwrap();

    request.extend_from_slice(FLUSH);
    request.extend_from_slice(&pack);

    let out = git.output(&request, &["receive-pack", "--stateless-rpc", "."], &[]);
    let ok = [b"ok ", &name[..], b"\n"].concat();

    // git made the ref, under the bytes it was named by.
    assert!(out.status.success());
    assert!(out.stdout.windows(ok.len()).any(|w| w == ok));
    assert_eq!(
        git.bytes(b"", &["for-each-ref", "--format=%(refname)", "refs/heads/"]),
        [&b"refs/heads/main\n"[..], b"refs/heads/\xff\n"].concat()
    );
    // git's check takes the name; grove's store, which keys refs by string, refuses it.
    assert!(valid_ref_name(name, false));
    assert_eq!(ref_name_str(name), None);
}

/// What git's client prints when the server it runs is `served`: grove's advertisement without
/// what only HTTP sends (the service's line and its flush), then whatever else `then` is, the
/// answer to a request the client sends after it. git runs a server for a path through the
/// shell, with the path after it, which `:` takes.
fn client_of(
    git: &Git,
    advertised: &[u8],
    then: &[u8],
    args: &[&str],
    env: &[(&str, &str)],
) -> std::process::Output {
    let service = pktline::read(advertised, 0, ANY).unwrap();
    let served = git.dir.join("served");

    std::fs::write(&served, [&advertised[service.end..], then].concat()).unwrap();

    let server = format!("cat '{}'; cat >/dev/null; :", served.display());
    let mut all: Vec<&str> = Vec::new();

    for a in args {
        all.push(if *a == "$SERVER" { &server } else { a });
    }

    git.output(b"", &all, env)
}

#[test]
fn git_ls_remote_reads_a_fetchs_advertisement_as_it_reads_gits_own_under_v0_and_v2() {
    let git = Git::new();
    let commit = git.commit("one");

    git.run(&["tag", "-a", "v1", "-m", "a tag"]);

    let tag = git.id("v1");
    let refs = [
        AdvertisedRef {
            name: b"refs/heads/main",
            id: commit,
            peeled: None,
        },
        AdvertisedRef {
            name: b"refs/tags/v1",
            id: tag,
            peeled: Some(commit),
        },
    ];
    let head = Head {
        target: b"refs/heads/main",
        id: Some(commit),
    };
    let dir = git.dir.display().to_string();
    let own = git.output(b"", &["ls-remote", "--symref", &dir], &[]);
    let v0 = advertisement(Advertised::UploadPack, &refs, head, false).unwrap();
    let grove = client_of(
        &git,
        &v0,
        b"",
        &[
            "-c",
            "protocol.version=0",
            "ls-remote",
            "--symref",
            "--upload-pack",
            "$SERVER",
            &dir,
        ],
        &[],
    );

    assert_eq!(
        String::from_utf8(own.stdout.clone()).unwrap(),
        format!(
            "ref: refs/heads/main\tHEAD\n{commit}\tHEAD\n{commit}\trefs/heads/main\n{tag}\trefs/tags/v1\n{commit}\trefs/tags/v1^{{}}\n"
        )
    );
    assert_eq!((grove.status.success(), grove.stdout), (true, own.stdout));

    // Under v2 the client asks for the refs with ls-refs; the answer here is one ref. What is
    // judged is that git takes the capabilities and the command it asks with.
    let v2 = advertisement(Advertised::UploadPack, &refs, head, true).unwrap();
    let answer = [
        encode(format!("{commit} refs/heads/main\n").as_bytes()).unwrap(),
        FLUSH.to_vec(),
    ]
    .concat();
    let grove = client_of(
        &git,
        &v2,
        &answer,
        &[
            "-c",
            "protocol.version=2",
            "ls-remote",
            "--upload-pack",
            "$SERVER",
            &dir,
        ],
        &[],
    );

    assert_eq!(
        (
            grove.status.success(),
            String::from_utf8(grove.stdout).unwrap()
        ),
        (true, format!("{commit}\trefs/heads/main\n")),
        "{}",
        String::from_utf8_lossy(&grove.stderr)
    );
}

#[test]
fn git_reads_an_advertisement_of_no_ref_and_a_pushs_as_it_reads_its_own_servers() {
    let empty = Git::new();
    let git = Git::new();

    git.commit("one");

    let unborn = Head {
        target: b"refs/heads/main",
        id: None,
    };
    let empty_dir = empty.dir.display().to_string();
    let own = git.output(b"", &["ls-remote", &empty_dir], &[]);
    let advertised = advertisement(Advertised::UploadPack, &[], unborn, false).unwrap();
    let grove = client_of(
        &git,
        &advertised,
        b"",
        &[
            "-c",
            "protocol.version=0",
            "ls-remote",
            "--upload-pack",
            "$SERVER",
            &empty_dir,
        ],
        &[],
    );

    assert_eq!((own.status.success(), own.stdout.len()), (true, 0));
    assert_eq!((grove.status.success(), grove.stdout), (true, own.stdout));

    // A dry run of a push reads the advertisement, says what it would do, and sends nothing.
    let remote = Git::new();

    remote.commit("remote");

    let remote_dir = remote.dir.display().to_string();
    let main = remote.id("main");
    let push = [
        "push",
        "--dry-run",
        "--porcelain",
        &remote_dir,
        "HEAD:refs/heads/new",
    ];
    let own = git.output(b"", &push, &[]);
    let refs = [AdvertisedRef {
        name: b"refs/heads/main",
        id: main,
        peeled: None,
    }];
    let head = Head {
        target: b"refs/heads/main",
        id: Some(main),
    };

    for (what, refs) in [("one ref", &refs[..]), ("no ref", &[][..])] {
        let advertised = advertisement(Advertised::ReceivePack, refs, head, false).unwrap();
        let mut args = vec!["push", "--receive-pack", "$SERVER"];

        args.extend(&push[1..]);

        let grove = client_of(&git, &advertised, b"", &args, &[]);

        assert_eq!(
            (
                grove.status.success(),
                String::from_utf8(grove.stdout).unwrap()
            ),
            (true, String::from_utf8(own.stdout.clone()).unwrap()),
            "{what}: {}",
            String::from_utf8_lossy(&grove.stderr)
        );
    }

    assert_eq!(
        String::from_utf8(own.stdout).unwrap(),
        format!("To {remote_dir}\n*\tHEAD:refs/heads/new\t[new branch]\nDone\n")
    );
}

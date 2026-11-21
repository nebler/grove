//! pkt-lines as git reads them: the longest line it takes, checked against git itself.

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
use grove_format::pktline::{Bound, FLUSH, PktError, read};

/// A pkt-line of `total` bytes, its length included, then a flush.
fn line(total: usize) -> Vec<u8> {
    [
        format!("{total:04x}").as_bytes(),
        &vec![b'a'; total - 4],
        FLUSH,
    ]
    .concat()
}

#[test]
fn refuses_the_first_line_length_git_refuses_and_reads_the_one_before() {
    let git = Git::new();
    let any = Bound {
        lines: usize::MAX,
        bytes: usize::MAX,
    };

    git.commit("one");

    for (total, git_refuses) in [
        (65520, false),
        (65521, false),
        (65523, false),
        (65524, true),
    ] {
        // Every one fails, as a want line of a's would: git says why.
        let stderr = git
            .try_bytes(&line(total), &["upload-pack", "--stateless-rpc", "."])
            .unwrap_err();

        assert_eq!(
            stderr.contains("protocol error: bad line length"),
            git_refuses,
            "{total}: {stderr:.100}"
        );
        assert_eq!(
            read(&line(total), 0, any).err(),
            git_refuses.then_some(PktError::LineTooLong { at: 0, len: total }),
            "{total}"
        );
    }
}

#[test]
fn a_request_is_its_lines_each_after_its_length_in_hex_and_then_a_flush() {
    let mut request = grove_format::pktline::encode(b"command=ls-refs\n").unwrap();

    request.extend_from_slice(FLUSH);

    assert_eq!(request, b"0014command=ls-refs\n0000");
}

//! Deltas real git made, each with its base and the object it must make.
//!
//! `git-deltas.bin` is a frozen fixture originally recorded by packing six versions of one file
//! with real git and taking the pack apart. Each case is three byte strings, base, delta and
//! result, each after its length as 4 bytes, lowest first.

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

use grove_format::delta::apply;

const CASES: &[u8] = include_bytes!("git-deltas.bin");

/// Splits the next length-prefixed byte string off the front of `rest`.
fn sized<'a>(rest: &mut &'a [u8]) -> &'a [u8] {
    let (length, after) = rest.split_at(4);
    let length = u32::from_le_bytes(length.try_into().unwrap()) as usize;
    let (bytes, after) = after.split_at(length);

    *rest = after;

    bytes
}

#[test]
fn applies_the_deltas_git_made() {
    let mut rest = CASES;
    let mut count = 0;

    while !rest.is_empty() {
        let (base, delta, result) = (sized(&mut rest), sized(&mut rest), sized(&mut rest));

        assert_eq!(
            apply(base, delta, result.len()).unwrap(),
            result,
            "case {count}"
        );
        count += 1;
    }

    assert_eq!(count, 5);
}

#[test]
fn refuses_each_of_them_cut_short_or_with_a_byte_changed_in_its_sizes() {
    let mut rest = CASES;

    while !rest.is_empty() {
        let (base, delta, result) = (sized(&mut rest), sized(&mut rest), sized(&mut rest));

        // Every proper prefix makes too few bytes, or ends inside an instruction.
        for end in 0..delta.len() {
            assert!(
                apply(base, &delta[..end], result.len()).is_err(),
                "prefix of {end} bytes"
            );
        }

        // The first byte is the lowest 7 bits of the base's size.
        let mut other = delta.to_vec();

        other[0] ^= 1;
        assert!(apply(base, &other, result.len()).is_err());
    }
}

#[test]
fn a_copy_of_the_base_then_an_insert_makes_the_result() {
    let delta = [5, 12, 0x90, 5, 7, b',', b' ', b'w', b'o', b'r', b'l', b'd'];

    assert_eq!(apply(b"hello", &delta, 1 << 20).unwrap(), b"hello, world");
}

//! Every error of the crate has a stable code of its own, which a binding hands to JavaScript
//! unchanged, and a wrapper returns the error it wraps from `source()`.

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

use grove_format::delta::DeltaError;
use grove_format::object::{ObjectError, ObjectId};
use grove_format::pack::{At, ReadError, WriteError};
use grove_format::pktline::PktError;
use grove_format::zlib::ZlibError;
use std::collections::BTreeSet;
use std::error::Error;

// Each function below constructs every variant of one enum and writes out its code. The match
// in each has no catch-all arm, so a new variant does not compile until it is listed here.

fn delta_errors() -> Vec<(DeltaError, &'static str)> {
    [
        DeltaError::TooShort { len: 1 },
        DeltaError::Truncated,
        DeltaError::SizeTooLong,
        DeltaError::WrongBase {
            declared: 1,
            actual: 2,
        },
        DeltaError::TooLarge {
            declared: 1,
            max: 2,
        },
        DeltaError::CopyOutOfRange,
        DeltaError::ReservedOp,
        DeltaError::WrongSize,
        DeltaError::OutOfMemory { size: 1 },
    ]
    .into_iter()
    .map(|e| {
        let code = match e {
            DeltaError::TooShort { .. } => "delta.too_short",
            DeltaError::Truncated => "delta.truncated",
            DeltaError::SizeTooLong => "delta.size_too_long",
            DeltaError::WrongBase { .. } => "delta.wrong_base",
            DeltaError::TooLarge { .. } => "delta.too_large",
            DeltaError::CopyOutOfRange => "delta.copy_out_of_range",
            DeltaError::ReservedOp => "delta.reserved_op",
            DeltaError::WrongSize => "delta.wrong_size",
            DeltaError::OutOfMemory { .. } => "delta.out_of_memory",
        };

        (e, code)
    })
    .collect()
}

fn pkt_errors() -> Vec<(PktError, &'static str)> {
    [
        PktError::TooLong { len: 1 },
        PktError::BadPacketSize { packet: 1 },
        PktError::BadLength { at: 1 },
        PktError::Truncated { at: 1 },
        PktError::LineTooLong { at: 1, len: 65524 },
        PktError::TooMuch { at: 1 },
        PktError::OutOfMemory,
        PktError::Invariant("what"),
    ]
    .into_iter()
    .map(|e| {
        let code = match e {
            PktError::TooLong { .. } => "pktline.too_long",
            PktError::BadPacketSize { .. } => "pktline.bad_packet_size",
            PktError::BadLength { .. } => "pktline.bad_length",
            PktError::Truncated { .. } => "pktline.truncated",
            PktError::LineTooLong { .. } => "pktline.line_too_long",
            PktError::TooMuch { .. } => "pktline.too_much",
            PktError::OutOfMemory => "pktline.out_of_memory",
            PktError::Invariant(_) => "pktline.invariant",
        };

        (e, code)
    })
    .collect()
}

fn object_errors() -> Vec<(ObjectError, &'static str)> {
    [
        ObjectError::TruncatedTree { offset: 1 },
        ObjectError::BadMode { offset: 1 },
        ObjectError::EmptyName { offset: 1 },
        ObjectError::BadCommit { offset: 1 },
        ObjectError::OutOfMemory,
    ]
    .into_iter()
    .map(|e| {
        let code = match e {
            ObjectError::TruncatedTree { .. } => "object.truncated_tree",
            ObjectError::BadMode { .. } => "object.bad_mode",
            ObjectError::EmptyName { .. } => "object.empty_name",
            ObjectError::BadCommit { .. } => "object.bad_commit",
            ObjectError::OutOfMemory => "object.out_of_memory",
        };

        (e, code)
    })
    .collect()
}

fn zlib_errors() -> Vec<(ZlibError, &'static str)> {
    [
        ZlibError::Corrupt,
        ZlibError::Truncated,
        ZlibError::TooLarge { size: 1 },
        ZlibError::WrongSize { made: 1, size: 2 },
        ZlibError::Deflate,
        ZlibError::OutOfMemory { size: 1 },
        ZlibError::Invariant,
    ]
    .into_iter()
    .map(|e| {
        let code = match e {
            ZlibError::Corrupt => "zlib.corrupt",
            ZlibError::Truncated => "zlib.truncated",
            ZlibError::TooLarge { .. } => "zlib.too_large",
            ZlibError::WrongSize { .. } => "zlib.wrong_size",
            ZlibError::Deflate => "zlib.deflate",
            ZlibError::OutOfMemory { .. } => "zlib.out_of_memory",
            ZlibError::Invariant => "zlib.invariant",
        };

        (e, code)
    })
    .collect()
}

fn read_errors() -> Vec<(ReadError, &'static str)> {
    let id = ObjectId::ZERO;

    [
        ReadError::PackTooLarge { len: 2, max: 1 },
        ReadError::NotAPack,
        ReadError::UnsupportedVersion(4),
        ReadError::TooManyObjects { count: 2, max: 1 },
        ReadError::BadChecksum,
        ReadError::Truncated { offset: 12 },
        ReadError::NumberTooLong { offset: 12 },
        ReadError::BadType {
            number: 5,
            offset: 12,
        },
        ReadError::BaseBeforePack { offset: 12 },
        ReadError::DeltaOnItself { offset: 12 },
        ReadError::ObjectTooLarge {
            offset: 12,
            size: 2,
            max: 1,
        },
        ReadError::TotalTooLarge {
            at: At::Entry(12),
            max: 1,
        },
        ReadError::Zlib {
            offset: 12,
            error: ZlibError::Corrupt,
        },
        ReadError::Delta {
            offset: 12,
            error: DeltaError::ReservedOp,
        },
        ReadError::Junk { offset: 12 },
        ReadError::BasesTooLarge {
            at: At::Base(id),
            max: 1,
        },
        ReadError::OutOfMemory { size: 1, at: None },
        ReadError::Invariant("what"),
        ReadError::MissingBase(id),
        ReadError::Unresolved {
            offset: 12,
            deltas: 1,
        },
        ReadError::UnaskedBase,
        ReadError::WrongBase {
            asked: id,
            given: id,
        },
    ]
    .into_iter()
    .map(|e| {
        let code = match e {
            ReadError::PackTooLarge { .. } => "pack.too_large",
            ReadError::NotAPack => "pack.not_a_pack",
            ReadError::UnsupportedVersion(_) => "pack.unsupported_version",
            ReadError::TooManyObjects { .. } => "pack.too_many_objects",
            ReadError::BadChecksum => "pack.bad_checksum",
            ReadError::Truncated { .. } => "pack.truncated",
            ReadError::NumberTooLong { .. } => "pack.number_too_long",
            ReadError::BadType { .. } => "pack.bad_type",
            ReadError::BaseBeforePack { .. } => "pack.base_before_pack",
            ReadError::DeltaOnItself { .. } => "pack.delta_on_itself",
            ReadError::ObjectTooLarge { .. } => "pack.object_too_large",
            ReadError::TotalTooLarge { .. } => "pack.total_too_large",
            ReadError::Zlib { .. } => "pack.zlib",
            ReadError::Delta { .. } => "pack.delta",
            ReadError::Junk { .. } => "pack.junk",
            ReadError::BasesTooLarge { .. } => "pack.bases_too_large",
            ReadError::OutOfMemory { .. } => "pack.out_of_memory",
            ReadError::Invariant(_) => "pack.invariant",
            ReadError::MissingBase(_) => "pack.missing_base",
            ReadError::Unresolved { .. } => "pack.unresolved",
            ReadError::UnaskedBase => "pack.unasked_base",
            ReadError::WrongBase { .. } => "pack.wrong_base",
        };

        (e, code)
    })
    .collect()
}

fn write_errors() -> Vec<(WriteError, &'static str)> {
    [
        WriteError::WrongCount {
            promised: 2,
            written: 1,
        },
        WriteError::TooManyEntries { promised: 0 },
        WriteError::Invariant("what"),
    ]
    .into_iter()
    .map(|e| {
        let code = match e {
            WriteError::WrongCount { .. } => "pack.wrong_count",
            WriteError::TooManyEntries { .. } => "pack.too_many_entries",
            WriteError::Invariant(_) => "pack.write_invariant",
        };

        (e, code)
    })
    .collect()
}

#[test]
fn every_error_has_the_code_written_here_and_no_two_share_one() {
    let codes: Vec<(&str, &str)> = [
        delta_errors()
            .into_iter()
            .map(|(e, want)| (e.code(), want))
            .collect::<Vec<_>>(),
        pkt_errors()
            .into_iter()
            .map(|(e, w)| (e.code(), w))
            .collect(),
        object_errors()
            .into_iter()
            .map(|(e, w)| (e.code(), w))
            .collect(),
        zlib_errors()
            .into_iter()
            .map(|(e, w)| (e.code(), w))
            .collect(),
        read_errors().iter().map(|(e, w)| (e.code(), *w)).collect(),
        write_errors()
            .into_iter()
            .map(|(e, w)| (e.code(), w))
            .collect(),
    ]
    .concat();
    let distinct: BTreeSet<&str> = codes.iter().map(|&(code, _)| code).collect();

    for (code, want) in &codes {
        assert_eq!(code, want);
    }

    assert_eq!(distinct.len(), codes.len(), "two variants share a code");
}

#[test]
fn a_wrapper_returns_the_error_it_wraps_as_its_source_and_no_other_error_has_one() {
    let zlib = ReadError::Zlib {
        offset: 12,
        error: ZlibError::Corrupt,
    };
    let delta = ReadError::Delta {
        offset: 12,
        error: DeltaError::ReservedOp,
    };

    assert_eq!(
        zlib.source().and_then(|s| s.downcast_ref::<ZlibError>()),
        Some(&ZlibError::Corrupt)
    );
    assert_eq!(
        delta.source().and_then(|s| s.downcast_ref::<DeltaError>()),
        Some(&DeltaError::ReservedOp)
    );

    let wrappers = ["pack.zlib", "pack.delta"];
    let reads = read_errors().into_iter();

    assert_no_source(delta_errors());
    assert_no_source(pkt_errors());
    assert_no_source(object_errors());
    assert_no_source(zlib_errors());
    assert_no_source(reads.filter(|(_, code)| !wrappers.contains(code)));
    assert_no_source(write_errors());
}

fn assert_no_source<E: Error>(errors: impl IntoIterator<Item = (E, &'static str)>) {
    for (e, code) in errors {
        assert!(e.source().is_none(), "{code}");
    }
}

#[test]
fn only_the_five_limits_are_limits() {
    let limits = [
        "pack.too_large",
        "pack.too_many_objects",
        "pack.object_too_large",
        "pack.total_too_large",
        "pack.bases_too_large",
    ];

    for (e, code) in read_errors() {
        assert_eq!(e.is_limit(), limits.contains(&code), "{code}");
    }
}

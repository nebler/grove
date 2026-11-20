//! Every error of the crate has a stable code of its own, which a binding hands to JavaScript
//! unchanged, and a wrapper returns the error it wraps from `source()`. Every error answers
//! [`CodedError`] too: its code, its cause's code and whether it is a limit.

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
use grove_format::fsck::FsckError;
use grove_format::object::{ObjectError, ObjectId, ObjectType};
use grove_format::pack::{At, IngestError, ReadError, WriteError};
use grove_format::pktline::PktError;
use grove_format::request::{BodyError, RequestError};
use grove_format::walk::WalkError;
use grove_format::zlib::ZlibError;
use grove_format::{Blame, CodedError};
use std::collections::BTreeSet;
use std::error::Error;

// Each function below constructs every variant of one enum and writes out its code. The match
// in each has no catch-all arm, so a new variant does not compile until it is listed here.

fn delta_errors() -> Vec<(DeltaError, &'static str)> {
    [
        DeltaError::TooShort { len: 1 },
        DeltaError::Truncated,
        DeltaError::SizeTooLong,
        DeltaError::PaddedSize,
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
            DeltaError::PaddedSize => "delta.padded_size",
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
        PktError::TooManyLines { at: 1 },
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
            PktError::TooManyLines { .. } => "pktline.too_many_lines",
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
        ObjectError::BadType,
    ]
    .into_iter()
    .map(|e| {
        let code = match e {
            ObjectError::TruncatedTree { .. } => "object.truncated_tree",
            ObjectError::BadMode { .. } => "object.bad_mode",
            ObjectError::EmptyName { .. } => "object.empty_name",
            ObjectError::BadCommit { .. } => "object.bad_commit",
            ObjectError::OutOfMemory => "object.out_of_memory",
            ObjectError::BadType => "object.bad_type",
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

/// The errors of `Ingest`'s own; its `Read` variant is the reader's error, as it is (below).
fn ingest_errors() -> Vec<(IngestError, &'static str)> {
    let id = ObjectId::ZERO;

    [
        IngestError::Read(ReadError::NotAPack),
        IngestError::Deflate {
            id,
            error: ZlibError::Deflate,
        },
        IngestError::OutOfMemory { size: 1, id },
    ]
    .into_iter()
    .filter_map(|e| {
        let code = match e {
            IngestError::Read(_) => return None,
            IngestError::Deflate { .. } => "ingest.deflate",
            IngestError::OutOfMemory { .. } => "ingest.out_of_memory",
        };

        Some((e, code))
    })
    .collect()
}

fn fsck_errors() -> Vec<(FsckError, &'static str)> {
    [
        FsckError::NulInHeader { offset: 1 },
        FsckError::UnterminatedHeader,
        FsckError::MissingTree,
        FsckError::BadTree { offset: 1 },
        FsckError::BadParent { offset: 1 },
        FsckError::MissingAuthor { offset: 1 },
        FsckError::MultipleAuthors { offset: 1 },
        FsckError::MissingCommitter { offset: 1 },
        FsckError::MissingName { offset: 1 },
        FsckError::BadName { offset: 1 },
        FsckError::MissingSpaceBeforeEmail { offset: 1 },
        FsckError::BadEmail { offset: 1 },
        FsckError::BadDate { offset: 1 },
        FsckError::ZeroPaddedDate { offset: 1 },
        FsckError::DateOutOfRange { offset: 1 },
        FsckError::NulInCommit { offset: 1 },
        FsckError::BadObject,
        FsckError::BadType { offset: 1 },
        FsckError::MissingTag { offset: 1 },
        FsckError::TruncatedTree { offset: 1 },
        FsckError::MalformedMode { offset: 1 },
        FsckError::ZeroPaddedMode { offset: 1 },
        FsckError::BadMode { offset: 1 },
        FsckError::BadEntryName { offset: 1 },
        FsckError::NameTooLong { offset: 1 },
        FsckError::DotGit { offset: 1 },
        FsckError::NullId { offset: 1 },
        FsckError::GitmodulesSymlink { offset: 1 },
        FsckError::GitattributesSymlink { offset: 1 },
        FsckError::GitmodulesNotFile { offset: 1 },
        FsckError::GitattributesNotFile { offset: 1 },
        FsckError::DuplicateEntry { offset: 1 },
        FsckError::NotSorted { offset: 1 },
        FsckError::GitmodulesTooLarge,
        FsckError::GitmodulesNul { offset: 1 },
        FsckError::GitmodulesBom,
        FsckError::SubmoduleName { offset: 1 },
        FsckError::SubmoduleUrl { offset: 1 },
        FsckError::SubmodulePath { offset: 1 },
        FsckError::SubmoduleUpdate { offset: 1 },
        FsckError::GitattributesTooLarge,
        FsckError::GitattributesLongLine { offset: 1 },
        FsckError::OutOfMemory,
        FsckError::ScratchTooLarge { max: 1 },
        FsckError::Invariant("what"),
    ]
    .into_iter()
    .map(|e| {
        let code = match e {
            FsckError::NulInHeader { .. } => "fsck.nul_in_header",
            FsckError::UnterminatedHeader => "fsck.unterminated_header",
            FsckError::MissingTree => "fsck.missing_tree",
            FsckError::BadTree { .. } => "fsck.bad_tree",
            FsckError::BadParent { .. } => "fsck.bad_parent",
            FsckError::MissingAuthor { .. } => "fsck.missing_author",
            FsckError::MultipleAuthors { .. } => "fsck.multiple_authors",
            FsckError::MissingCommitter { .. } => "fsck.missing_committer",
            FsckError::MissingName { .. } => "fsck.missing_name",
            FsckError::BadName { .. } => "fsck.bad_name",
            FsckError::MissingSpaceBeforeEmail { .. } => "fsck.missing_space_before_email",
            FsckError::BadEmail { .. } => "fsck.bad_email",
            FsckError::BadDate { .. } => "fsck.bad_date",
            FsckError::ZeroPaddedDate { .. } => "fsck.zero_padded_date",
            FsckError::DateOutOfRange { .. } => "fsck.date_out_of_range",
            FsckError::NulInCommit { .. } => "fsck.nul_in_commit",
            FsckError::BadObject => "fsck.bad_object",
            FsckError::BadType { .. } => "fsck.bad_type",
            FsckError::MissingTag { .. } => "fsck.missing_tag",
            FsckError::TruncatedTree { .. } => "fsck.truncated_tree",
            FsckError::MalformedMode { .. } => "fsck.malformed_mode",
            FsckError::ZeroPaddedMode { .. } => "fsck.zero_padded_mode",
            FsckError::BadMode { .. } => "fsck.bad_mode",
            FsckError::BadEntryName { .. } => "fsck.bad_entry_name",
            FsckError::NameTooLong { .. } => "fsck.name_too_long",
            FsckError::DotGit { .. } => "fsck.dot_git",
            FsckError::NullId { .. } => "fsck.null_id",
            FsckError::GitmodulesSymlink { .. } => "fsck.gitmodules_symlink",
            FsckError::GitattributesSymlink { .. } => "fsck.gitattributes_symlink",
            FsckError::GitmodulesNotFile { .. } => "fsck.gitmodules_not_file",
            FsckError::GitattributesNotFile { .. } => "fsck.gitattributes_not_file",
            FsckError::DuplicateEntry { .. } => "fsck.duplicate_entry",
            FsckError::NotSorted { .. } => "fsck.not_sorted",
            FsckError::GitmodulesTooLarge => "fsck.gitmodules_too_large",
            FsckError::GitmodulesNul { .. } => "fsck.gitmodules_nul",
            FsckError::GitmodulesBom => "fsck.gitmodules_bom",
            FsckError::SubmoduleName { .. } => "fsck.submodule_name",
            FsckError::SubmoduleUrl { .. } => "fsck.submodule_url",
            FsckError::SubmodulePath { .. } => "fsck.submodule_path",
            FsckError::SubmoduleUpdate { .. } => "fsck.submodule_update",
            FsckError::GitattributesTooLarge => "fsck.gitattributes_too_large",
            FsckError::GitattributesLongLine { .. } => "fsck.gitattributes_long_line",
            FsckError::OutOfMemory => "fsck.out_of_memory",
            FsckError::ScratchTooLarge { .. } => "fsck.scratch_too_large",
            FsckError::Invariant(_) => "fsck.invariant",
        };

        (e, code)
    })
    .collect()
}

fn request_errors() -> Vec<(RequestError, &'static str)> {
    [
        RequestError::Unflushed,
        RequestError::UnexpectedDelim { line: 1 },
        RequestError::ResponseEnd { line: 1 },
        RequestError::BadCommand { line: 1 },
        RequestError::BadShallow { line: 1 },
        RequestError::ObjectFormat { line: 1 },
        RequestError::UnknownCapability { line: 1 },
        RequestError::UnknownCommand { line: 1 },
        RequestError::TwoCommands { line: 1 },
        RequestError::NoCommand,
        RequestError::UnexpectedLine { line: 1 },
        RequestError::BadWant { line: 1 },
        RequestError::BadHave { line: 1 },
        RequestError::ExpectedHaves { line: 1 },
        RequestError::OutOfMemory,
    ]
    .into_iter()
    .map(|e| {
        let code = match e {
            RequestError::Unflushed => "request.unflushed",
            RequestError::UnexpectedDelim { .. } => "request.unexpected_delim",
            RequestError::ResponseEnd { .. } => "request.response_end",
            RequestError::BadCommand { .. } => "request.bad_command",
            RequestError::BadShallow { .. } => "request.bad_shallow",
            RequestError::ObjectFormat { .. } => "request.object_format",
            RequestError::UnknownCapability { .. } => "request.unknown_capability",
            RequestError::UnknownCommand { .. } => "request.unknown_command",
            RequestError::TwoCommands { .. } => "request.two_commands",
            RequestError::NoCommand => "request.no_command",
            RequestError::UnexpectedLine { .. } => "request.unexpected_line",
            RequestError::BadWant { .. } => "request.bad_want",
            RequestError::BadHave { .. } => "request.bad_have",
            RequestError::ExpectedHaves { .. } => "request.expected_haves",
            RequestError::OutOfMemory => "request.out_of_memory",
        };

        (e, code)
    })
    .collect()
}

fn walk_errors() -> Vec<(WalkError, &'static str)> {
    [
        WalkError::TooLarge { max: 1 },
        WalkError::OutOfMemory { size: 1 },
        WalkError::BadCommit {
            id: ObjectId::ZERO,
            error: ObjectError::BadCommit { offset: 0 },
        },
        WalkError::BadTree {
            id: ObjectId::ZERO,
            error: ObjectError::TruncatedTree { offset: 0 },
        },
        WalkError::BadTag { id: ObjectId::ZERO },
        WalkError::Unasked { id: ObjectId::ZERO },
        WalkError::LateTips,
        WalkError::Partial { id: ObjectId::ZERO },
        WalkError::Broken,
        WalkError::Unfinished,
        WalkError::NotEverything,
        WalkError::Unfollowed {
            id: ObjectId::ZERO,
            kind: ObjectType::Tree,
        },
        WalkError::RootOpen,
        WalkError::NoRoot,
        WalkError::Unsettled,
        WalkError::Unchecked {
            id: ObjectId::ZERO,
            error: FsckError::OutOfMemory,
        },
        WalkError::Cycle { id: ObjectId::ZERO },
        WalkError::Absent { id: ObjectId::ZERO },
        WalkError::UnaskedPage,
        WalkError::FileAndTree { id: ObjectId::ZERO },
        WalkError::Invariant("x"),
    ]
    .into_iter()
    .map(|e| {
        let code = match e {
            WalkError::TooLarge { .. } => "walk.too_large",
            WalkError::OutOfMemory { .. } => "walk.out_of_memory",
            WalkError::BadCommit { .. } => "walk.bad_commit",
            WalkError::BadTree { .. } => "walk.bad_tree",
            WalkError::BadTag { .. } => "walk.bad_tag",
            WalkError::Unasked { .. } => "walk.unasked",
            WalkError::LateTips => "walk.late_tips",
            WalkError::Partial { .. } => "walk.partial",
            WalkError::Broken => "walk.broken",
            WalkError::Unfinished => "walk.unfinished",
            WalkError::NotEverything => "walk.not_everything",
            WalkError::Unfollowed { .. } => "walk.unfollowed",
            WalkError::RootOpen => "walk.root_open",
            WalkError::NoRoot => "walk.no_root",
            WalkError::Unsettled => "walk.unsettled",
            WalkError::Unchecked { .. } => "walk.unchecked",
            WalkError::Cycle { .. } => "walk.cycle",
            WalkError::Absent { .. } => "walk.absent",
            WalkError::UnaskedPage => "walk.unasked_page",
            WalkError::FileAndTree { .. } => "walk.file_and_tree",
            WalkError::Invariant(_) => "walk.invariant",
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
        ingest_errors()
            .into_iter()
            .map(|(e, w)| (e.code(), w))
            .collect(),
        fsck_errors()
            .into_iter()
            .map(|(e, w)| (e.code(), w))
            .collect(),
        request_errors()
            .into_iter()
            .map(|(e, w)| (e.code(), w))
            .collect(),
        walk_errors()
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

    let deflate = IngestError::Deflate {
        id: ObjectId::ZERO,
        error: ZlibError::Deflate,
    };

    assert_eq!(
        deflate.source().and_then(|s| s.downcast_ref::<ZlibError>()),
        Some(&ZlibError::Deflate)
    );

    let wrappers = ["pack.zlib", "pack.delta"];
    let reads = read_errors().into_iter();

    assert_no_source(delta_errors());
    assert_no_source(pkt_errors());
    assert_no_source(object_errors());
    assert_no_source(zlib_errors());
    assert_no_source(reads.filter(|(_, code)| !wrappers.contains(code)));
    assert_no_source(write_errors());
    assert_no_source(
        ingest_errors()
            .into_iter()
            .filter(|(_, code)| *code != "ingest.deflate"),
    );
    assert_no_source(fsck_errors());
    assert_no_source(request_errors());
    assert_no_source(walk_errors().into_iter().filter(|(_, code)| {
        !["walk.bad_commit", "walk.bad_tree", "walk.unchecked"].contains(code)
    }));

    let commit = WalkError::BadCommit {
        id: ObjectId::ZERO,
        error: ObjectError::BadCommit { offset: 3 },
    };
    let tree = WalkError::BadTree {
        id: ObjectId::ZERO,
        error: ObjectError::EmptyName { offset: 3 },
    };

    assert_eq!(
        commit
            .source()
            .and_then(|s| s.downcast_ref::<ObjectError>()),
        Some(&ObjectError::BadCommit { offset: 3 })
    );
    assert_eq!(
        tree.source().and_then(|s| s.downcast_ref::<ObjectError>()),
        Some(&ObjectError::EmptyName { offset: 3 })
    );

    let unchecked = WalkError::Unchecked {
        id: ObjectId::ZERO,
        error: FsckError::OutOfMemory,
    };

    assert_eq!(
        unchecked
            .source()
            .and_then(|s| s.downcast_ref::<FsckError>()),
        Some(&FsckError::OutOfMemory)
    );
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

// The messages of the object checks and the request parsers, written out: a client sees them,
// so a changed one fails here. The matches have no catch-all arm, as above.
#[test]
fn every_check_and_request_error_says_what_is_written_here() {
    for (e, _) in fsck_errors() {
        let text = match e {
            FsckError::NulInHeader { .. } => "NUL in the header",
            FsckError::UnterminatedHeader => "unterminated header",
            FsckError::MissingTree => "missing tree line first",
            FsckError::BadTree { .. } => "bad tree line",
            FsckError::BadParent { .. } => "bad parent line",
            FsckError::MissingAuthor { .. } => "missing author line",
            FsckError::MultipleAuthors { .. } => "multiple author lines",
            FsckError::MissingCommitter { .. } => "missing committer line",
            FsckError::MissingName { .. } => "missing name before the email",
            FsckError::BadName { .. } => "bad name or missing email",
            FsckError::MissingSpaceBeforeEmail { .. } => "missing space before the email",
            FsckError::BadEmail { .. } => "bad email",
            FsckError::BadDate { .. } => "bad date or time zone",
            FsckError::ZeroPaddedDate { .. } => "zero-padded date",
            FsckError::DateOutOfRange { .. } => "date out of range",
            FsckError::NulInCommit { .. } => "NUL in the commit",
            FsckError::BadObject => "missing or bad object line",
            FsckError::BadType { .. } => "missing or bad type line",
            FsckError::MissingTag { .. } => "missing tag line",
            FsckError::TruncatedTree { .. } => "truncated tree",
            FsckError::MalformedMode { .. } => "malformed mode",
            FsckError::ZeroPaddedMode { .. } => "zero-padded mode",
            FsckError::BadMode { .. } => "bad mode",
            FsckError::BadEntryName { .. } => "bad name",
            FsckError::NameTooLong { .. } => "a name over 4096 bytes",
            FsckError::DotGit { .. } => "an entry named .git",
            FsckError::NullId { .. } => "a null oid",
            FsckError::GitmodulesSymlink { .. } => ".gitmodules is a symbolic link",
            FsckError::GitattributesSymlink { .. } => ".gitattributes is a symbolic link",
            FsckError::GitmodulesNotFile { .. } => ".gitmodules is not a file",
            FsckError::GitattributesNotFile { .. } => ".gitattributes is not a file",
            FsckError::DuplicateEntry { .. } => "duplicate entry",
            FsckError::NotSorted { .. } => "entries not sorted",
            FsckError::GitmodulesTooLarge => ".gitmodules over 1 MiB",
            FsckError::GitmodulesNul { .. } => "NUL in .gitmodules",
            FsckError::GitmodulesBom => ".gitmodules starts with a BOM",
            FsckError::SubmoduleName { .. } => "disallowed submodule name",
            FsckError::SubmoduleUrl { .. } => "disallowed submodule url",
            FsckError::SubmodulePath { .. } => "disallowed submodule path",
            FsckError::SubmoduleUpdate { .. } => "disallowed submodule update setting",
            FsckError::GitattributesTooLarge => ".gitattributes too large to parse",
            FsckError::GitattributesLongLine { .. } => ".gitattributes has too long lines to parse",
            FsckError::OutOfMemory => "no memory to check an object",
            FsckError::ScratchTooLarge { .. } => "the check of a tree would hold over 1 bytes",
            FsckError::Invariant(_) => "the object check is broken: what",
        };

        assert_eq!(e.to_string(), text);
    }

    for (e, _) in request_errors() {
        let text = match e {
            RequestError::Unflushed => "the request ends before its flush",
            RequestError::UnexpectedDelim { .. } => "expected flush at line 1",
            RequestError::ResponseEnd { .. } => "unexpected response end packet at line 1",
            RequestError::BadCommand { .. } => "protocol error: expected old/new/ref",
            RequestError::BadShallow { .. } => "protocol error: expected shallow sha",
            RequestError::ObjectFormat { .. } => "unsupported object format",
            RequestError::UnknownCapability { .. } => "unknown capability",
            RequestError::UnknownCommand { .. } => "unknown command",
            RequestError::TwoCommands { .. } => "a command requested after another",
            RequestError::NoCommand => "no command requested",
            RequestError::UnexpectedLine { .. } => "unexpected line",
            RequestError::BadWant { .. } => "protocol error, expected to get object ID",
            RequestError::BadHave { .. } => "expected SHA1 object",
            RequestError::ExpectedHaves { .. } => "expected SHA1 list",
            RequestError::OutOfMemory => "no memory for the request",
        };

        assert_eq!(e.to_string(), text);
    }
}

/// What a binding reads of an error, through the trait alone: its code, its cause's code and
/// whether it is a limit.
fn coded<E: CodedError>(
    errors: impl IntoIterator<Item = (E, &'static str)>,
) -> Vec<(&'static str, &'static str, Option<&'static str>, bool)> {
    errors
        .into_iter()
        .map(|(e, want)| (want, e.code(), e.cause_code(), e.is_limit()))
        .collect()
}

#[test]
fn every_error_answers_a_binding_with_its_code_its_cause_and_whether_it_is_a_limit() {
    let limits = [
        "delta.too_large",
        "pktline.too_much",
        "pktline.too_many_lines",
        "pack.too_large",
        "pack.too_many_objects",
        "pack.object_too_large",
        "pack.total_too_large",
        "pack.bases_too_large",
        "fsck.scratch_too_large",
        "walk.too_large",
    ];
    let causes = [
        ("pack.zlib", "zlib.corrupt"),
        ("pack.delta", "delta.reserved_op"),
        ("ingest.deflate", "zlib.deflate"),
        ("walk.bad_commit", "object.bad_commit"),
        ("walk.bad_tree", "object.truncated_tree"),
        ("walk.unchecked", "fsck.out_of_memory"),
    ];
    let all = [
        coded(delta_errors()),
        coded(pkt_errors()),
        coded(object_errors()),
        coded(zlib_errors()),
        coded(read_errors()),
        coded(write_errors()),
        coded(ingest_errors()),
        coded(fsck_errors()),
        coded(request_errors()),
        coded(walk_errors()),
    ]
    .concat();

    for (want, code, cause, limit) in all {
        let want_cause = causes
            .iter()
            .find(|(c, _)| *c == want)
            .map(|&(_, cause)| cause);

        assert_eq!(
            (code, cause, limit),
            (want, want_cause, limits.contains(&want)),
            "{want}"
        );
    }
}

#[test]
fn an_unknown_object_type_name_is_object_bad_type() {
    let named = ObjectType::try_from(&b"blob"[..]);
    let unknown = ObjectType::try_from(&b"foo"[..]);

    assert_eq!(named, Ok(ObjectType::Blob));
    assert_eq!(unknown, Err(ObjectError::BadType));
    assert_eq!(
        unknown.map_err(|e| e.to_string()),
        Err("invalid object type".into())
    );
}

#[test]
fn an_ingest_error_from_the_reader_is_the_reader_error_as_it_is() {
    let seen = |e: &dyn CodedError| {
        (
            e.code(),
            e.cause_code(),
            e.is_limit(),
            e.to_string(),
            e.source().map(ToString::to_string),
        )
    };

    for (e, code) in read_errors() {
        assert_eq!(seen(&IngestError::Read(e)), seen(&e), "{code}");
    }
}

#[test]
fn a_body_error_is_the_pkt_line_or_request_error_it_wraps_as_it_is() {
    let seen = |e: &dyn CodedError| {
        (
            e.code(),
            e.cause_code(),
            e.is_limit(),
            e.blame(),
            e.to_string(),
            e.source().map(ToString::to_string),
        )
    };

    for (e, code) in pkt_errors() {
        assert_eq!(seen(&BodyError::Pkt(e)), seen(&e), "{code}");
    }

    for (e, code) in request_errors() {
        assert_eq!(seen(&BodyError::Request(e)), seen(&e), "{code}");
    }
}

#[test]
fn every_error_says_whose_fault_it_is_as_written_here_and_a_limit_exactly_when_it_is_one() {
    let host = [
        "delta.out_of_memory",
        "pktline.too_long",
        "pktline.bad_packet_size",
        "pktline.out_of_memory",
        "pktline.invariant",
        "object.out_of_memory",
        "zlib.deflate",
        "zlib.out_of_memory",
        "zlib.invariant",
        "pack.out_of_memory",
        "pack.invariant",
        "pack.unasked_base",
        "pack.wrong_base",
        "pack.wrong_count",
        "pack.too_many_entries",
        "pack.write_invariant",
        "ingest.deflate",
        "ingest.out_of_memory",
        "fsck.out_of_memory",
        "fsck.invariant",
        "request.out_of_memory",
        "walk.out_of_memory",
        "walk.unasked",
        "walk.late_tips",
        "walk.partial",
        "walk.broken",
        "walk.unfinished",
        "walk.not_everything",
        "walk.root_open",
        "walk.no_root",
        "walk.unsettled",
        "walk.unchecked",
        "walk.unasked_page",
        "walk.invariant",
    ];
    let limit = [
        "delta.too_large",
        "pktline.too_much",
        "pktline.too_many_lines",
        "pack.too_large",
        "pack.too_many_objects",
        "pack.object_too_large",
        "pack.total_too_large",
        "pack.bases_too_large",
        "fsck.scratch_too_large",
        "walk.too_large",
    ];
    let blamed = |e: &dyn CodedError| (e.blame(), e.is_limit());
    let all: Vec<(&'static str, (Blame, bool))> = [
        delta_errors()
            .into_iter()
            .map(|(e, c)| (c, blamed(&e)))
            .collect::<Vec<_>>(),
        pkt_errors()
            .into_iter()
            .map(|(e, c)| (c, blamed(&e)))
            .collect(),
        object_errors()
            .into_iter()
            .map(|(e, c)| (c, blamed(&e)))
            .collect(),
        zlib_errors()
            .into_iter()
            .map(|(e, c)| (c, blamed(&e)))
            .collect(),
        read_errors()
            .into_iter()
            .map(|(e, c)| (c, blamed(&e)))
            .collect(),
        write_errors()
            .into_iter()
            .map(|(e, c)| (c, blamed(&e)))
            .collect(),
        ingest_errors()
            .into_iter()
            .map(|(e, c)| (c, blamed(&e)))
            .collect(),
        fsck_errors()
            .into_iter()
            .map(|(e, c)| (c, blamed(&e)))
            .collect(),
        request_errors()
            .into_iter()
            .map(|(e, c)| (c, blamed(&e)))
            .collect(),
        walk_errors()
            .into_iter()
            .map(|(e, c)| (c, blamed(&e)))
            .collect(),
    ]
    .concat();

    for (code, seen) in all {
        let want = if host.contains(&code) {
            (Blame::Host, false)
        } else if limit.contains(&code) {
            (Blame::Limit, true)
        } else {
            (Blame::Input, false)
        };

        assert_eq!(seen, want, "{code}");
    }
}

#[test]
fn a_wrapper_whose_cause_is_the_hosts_is_the_hosts_and_otherwise_the_inputs() {
    let zlib = |error| ReadError::Zlib { offset: 12, error };
    let delta = |error| ReadError::Delta { offset: 12, error };
    let seen = [
        zlib(ZlibError::Invariant).blame(),
        zlib(ZlibError::Deflate).blame(),
        zlib(ZlibError::Corrupt).blame(),
        delta(DeltaError::TooLarge {
            declared: 2,
            max: 1,
        })
        .blame(),
        IngestError::Read(zlib(ZlibError::Invariant)).blame(),
        IngestError::Read(zlib(ZlibError::Corrupt)).blame(),
        WalkError::BadCommit {
            id: ObjectId::ZERO,
            error: ObjectError::OutOfMemory,
        }
        .blame(),
        WalkError::BadCommit {
            id: ObjectId::ZERO,
            error: ObjectError::BadCommit { offset: 0 },
        }
        .blame(),
    ];

    assert_eq!(
        seen,
        [
            Blame::Host,
            Blame::Host,
            Blame::Input,
            Blame::Input,
            Blame::Host,
            Blame::Input,
            Blame::Host,
            Blame::Input
        ]
    );
    assert_eq!(
        [Blame::Input, Blame::Limit, Blame::Host].map(Blame::name),
        ["input", "limit", "host"]
    );
}

//! Node bindings for grove-format. The core owns format checks and limits.
//!
//! Core errors cross with their code, cause code, blame and message. Exports catch panics
//! after argument conversion. A panic during a live walk discards it, as does an answer
//! the binding could not hand back. Napi-rs 2's argument conversion runs before this catch.
//! If a setter for `Object.prototype.code` throws while the glue makes its own error, the
//! glue's debug assertion aborts a debug build.
//!
//! A JavaScript setter can reenter a method while an answer or error is being made. Methods
//! borrow a RefCell for the full call so reentry receives napi.busy. The binding reads borrowed
//! JavaScript bytes only before it calls anything that can run JavaScript and detach the buffer.
//! The loader rejects shared buffers, since another thread could write through the borrow.
//! PackIngest reads its limits before borrowing the pack because a limit getter can detach it.
//!
//! Kept walks and the pack reader own their bytes and report retained memory to V8. PackIngest
//! keeps the last reported charge when it drops the reader, so the store can still bill it.
//! Returned vectors have capacity equal to length so the binding can transfer them to V8
//! without copying or leaving spare bytes unaccounted for.
//!
//! Allocations in the addon, apart from the core:
//! - Napi-rs copies kind names and limit property names when it converts arguments. Each
//!   retained handle needs a box, a finalizer reference and a thread-local map entry. The
//!   latter two live until V8 collects the handle.
//! - A pack step allocates only a 16-byte box for every non-empty byte vector handed back.
//!   Taking the selection's packed IDs also needs just the box. Copying them allocates
//!   their bytes as well.
//! - The request readers allocate C strings for the bound's two names. Push also reserves
//!   the command list and copies ref names and capabilities, with a box per byte vector.
//!   Fetch v0 and v2 move the core's IDs. Matching ref names allocates one flag per name
//!   and its box.
//! - An advertisement copies the service name, grows its ref list fallibly, and boxes the
//!   output. Flush and delimiter each allocate their four bytes. Error paths allocate
//!   their messages. IDs and static type names need no Rust heap string.
//!
//! The counting tests in `test/allocations.test.ts` check the pack step, transferred IDs,
//! request readers and advertisement. Rust tests check failed reservations and cleanup.

pub mod bytes;
pub mod check;
pub mod errors;
mod kept;
pub mod objects;
pub mod pack;
pub mod plan;
pub mod requests;
pub mod select;
pub mod values;
pub mod walk;

/// The standard library's `Result`. `Result` in this file is napi's, `Result<T, napi::Error>`,
/// which every export returns; this is for the helpers whose errors are the addon's own.
type StdResult<T, E> = std::result::Result<T, E>;

#[cfg(test)]
mod tests {
    #![allow(clippy::disallowed_macros, clippy::disallowed_methods)]

    use super::*;
    use crate::errors::Fault;
    use crate::kept::{Called, Failed, Refusal, State};
    use crate::pack::{ObjectMetadata, guarded, object_metadata};
    use crate::requests::{Failure, advertised, pushed, wanted};
    use crate::values::{MAX_SAFE, js_number, whole};
    use grove_format::object::{ObjectId, ObjectType};
    use grove_format::pack::{Ingest, Limits};
    use grove_format::pktline;
    use grove_format::request::{AdvertisedRef, Service};
    use grove_format::{Blame, CodedError};

    fn open() -> State<Ingest> {
        State::Open(Ingest::new(
            b"",
            Limits {
                max_pack_bytes: 0,
                max_object_bytes: 0,
                max_objects: 0,
                max_total_bytes: 0,
                max_base_bytes: 0,
            },
        ))
    }

    #[test]
    fn a_reader_whose_call_panicked_is_thrown_away_and_every_later_call_is_poisoned() {
        let mut state = open();
        let mut charged = 0;
        let returned: Called<u64, ()> =
            guarded(&mut state, &mut charged, |ingest| Ok(ingest.charged()));
        let panicked: Called<(), ()> = guarded(&mut state, &mut charged, |_| panic!("on purpose"));
        let after: Called<u64, ()> =
            guarded(&mut state, &mut charged, |ingest| Ok(ingest.charged()));

        assert_eq!(returned, Called::Returned(Ok(0)));
        assert_eq!(panicked, Called::Panicked(String::from("on purpose")));
        assert_eq!(after, Called::Poisoned);
        assert!(matches!(state, State::Poisoned));
    }

    #[test]
    fn a_reader_whose_answer_could_not_be_handed_on_is_thrown_away_and_a_refusal_keeps_it() {
        let mut state = open();
        let mut charged = 0;
        let refused: Called<(), &str> = guarded(&mut state, &mut charged, |ingest| {
            ingest
                .no_base()
                .map_err(Refusal::Pack)
                .map_err(Failed::Refused)
        });
        let kept: Called<u64, &str> =
            guarded(&mut state, &mut charged, |ingest| Ok(ingest.charged()));
        let lost: Called<(), &str> =
            guarded(&mut state, &mut charged, |_| Err(Failed::Lost("no room")));
        let after: Called<u64, &str> =
            guarded(&mut state, &mut charged, |ingest| Ok(ingest.charged()));

        assert!(matches!(
            refused,
            Called::Returned(Err(Failed::Refused(Refusal::Pack(_))))
        ));
        assert_eq!(kept, Called::Returned(Ok(0)));
        assert_eq!(lost, Called::Returned(Err(Failed::Lost("no room"))));
        assert_eq!(after, Called::Poisoned);
    }

    #[test]
    fn what_a_reader_charged_is_kept_when_its_batch_is_lost_and_up_to_a_call_that_panicked() {
        // git pack-objects --stdout, given the id of the blob "x\n".
        let pack = b"PACK\x00\x00\x00\x02\x00\x00\x00\x01\x32\x78\x9c\xab\xe0\x02\
                     \x00\x00\xfc\x00\x83\xa8\xf3\xdc\xb1\xb2\xe0\x2a\x06\x2d\x2d\
                     \x2c\x13\xb4\x28\xae\x78\x9e\x23\x79\x5c";
        let wide = Limits {
            max_pack_bytes: usize::MAX,
            max_object_bytes: usize::MAX,
            max_objects: u32::MAX,
            max_total_bytes: u64::MAX,
            max_base_bytes: usize::MAX,
        };
        let mut seen = Vec::new();

        for lose in [
            |_: &mut Ingest| -> StdResult<(), Failed<&str>> { Err(Failed::Lost("no room")) },
            |_: &mut Ingest| -> StdResult<(), Failed<&str>> { panic!("on purpose") },
        ] {
            let mut state = State::Open(Ingest::new(pack, wide));
            let mut charged = 0;
            let first: Called<(), &str> = guarded(&mut state, &mut charged, lose);

            seen.push((charged, matches!(state, State::Poisoned)));

            // Reopened, the first call reads the blob and the second loses or panics.
            state = State::Open(Ingest::new(pack, wide));
            charged = 0;

            let read: Called<(), &str> = guarded(&mut state, &mut charged, |ingest| {
                ingest
                    .step(pack, 1 << 20)
                    .map(drop)
                    .map_err(Refusal::Pack)
                    .map_err(Failed::Refused)
            });
            let second: Called<(), &str> = guarded(&mut state, &mut charged, lose);

            seen.push((charged, matches!(state, State::Poisoned)));
            assert_eq!(read, Called::Returned(Ok(())));

            for lost in [first, second] {
                assert!(matches!(
                    lost,
                    Called::Returned(Err(Failed::Lost("no room"))) | Called::Panicked(_)
                ));
            }
        }

        // The first pass charged the blob's 2 bytes, and the step nothing more. A call that lost
        // its batch says what the reader had charged when it returned, so even as the first call
        // it keeps the 2; a call that panicked cannot, so what the call before it left is kept,
        // nothing if it was the first.
        assert_eq!(seen, [(2, true), (2, true), (0, true), (2, true)]);
    }

    #[test]
    fn what_javascript_is_told_of_a_batchs_objects_is_made_without_an_allocation() {
        use grove_format::object::hash;
        use grove_format::pack::{Arrival, Content, Ingested, StoredDelta};
        use grove_format_alloc_tests::counting;

        // Only the object metadata reaches told. Packed bytes are moved separately.
        let commit = b"tree 4b825dc642cb6eb9a060e54bf8d69288fbee4904\n\nm\n";
        let mut objects = vec![Ingested {
            id: hash(ObjectType::Commit, commit),
            size: commit.len(),
            z: Vec::new(),
            arrival: Arrival::Whole,
            content: Content::Commit(commit.to_vec()),
        }];

        for body in (0..200)
            .map(|i| format!("{i}\n"))
            .chain([String::from("hello")])
        {
            objects.push(Ingested {
                id: hash(ObjectType::Blob, body.as_bytes()),
                size: body.len(),
                z: Vec::new(),
                arrival: Arrival::Whole,
                content: Content::Blob,
            });
        }

        objects.push(Ingested {
            id: hash(ObjectType::Blob, b"hello, world"),
            size: 12,
            z: Vec::new(),
            arrival: Arrival::Delta(StoredDelta {
                base: hash(ObjectType::Blob, b"hello"),
                size: 12,
                z: Vec::new(),
            }),
            content: Content::Blob,
        });

        let (seen, count) = counting(|| {
            let mut seen = (0, 0, 0);

            for o in &objects {
                let t = object_metadata(o).unwrap();

                seen.0 += 1;
                seen.1 += usize::from(t.kind == "commit");
                seen.2 += usize::from(t.delta.is_some());
            }

            seen
        });

        // Every object told, the commit and the delta among them, and not a byte allocated.
        assert_eq!((seen, count.allocated), ((203, 1, 1), 0));
        assert_eq!(
            object_metadata(&objects[202]).unwrap(),
            ObjectMetadata {
                id: *b"8c01d89ae06311834ee4b1fab2f0414d35f01102",
                kind: "blob",
                size: 12.0,
                whole: false,
                delta: Some((*b"b6fc4c620b67d95f953a5c1c1230aaab5db5a1b0", 12.0)),
            }
        );
    }

    #[test]
    fn what_the_addon_copies_or_lists_of_a_request_is_out_of_memory_when_it_cannot_be_had_and_nothing_leaks()
     {
        use grove_format_alloc_tests::{counting, refusing};

        let any = pktline::Bound {
            lines: usize::MAX,
            bytes: usize::MAX,
        };
        let (zero, a) = (ObjectId::ZERO.hex(), ObjectId([0xaa; 20]).hex());
        let (zero, a) = (
            std::str::from_utf8(&zero).unwrap(),
            std::str::from_utf8(&a).unwrap(),
        );
        let pkts = |lines: &[String]| {
            let mut out: Vec<u8> = lines
                .iter()
                .flat_map(|l| pktline::encode(l.as_bytes()).unwrap())
                .collect();

            out.extend_from_slice(pktline::FLUSH);
            out
        };
        // 100 commands: the core's list of them (80 bytes each) is had first, then the addon's
        // (72 each); a name of 3,000 bytes; capabilities of 3,000 bytes.
        let commands = pkts(
            &(0..100)
                .map(|i| format!("{zero} {a} refs/heads/b{i:04}\n"))
                .collect::<Vec<_>>(),
        );
        let long_name = pkts(&[format!("{zero} {a} refs/heads/{}\n", "n".repeat(3000))]);
        let long_caps = pkts(&[format!("{zero} {a} refs/heads/x\0{}\n", "c".repeat(3000))]);
        // An ls-refs, and 5,000 names to match: a flag each.
        let ls = pkts(&[String::from("command=ls-refs\n")]);
        let names: Vec<u8> = (0..5000)
            .flat_map(|i| format!("refs/heads/b{i}\0").into_bytes())
            .collect();
        // 200 refs to advertise: the list grows to 128 of 64 bytes, refused, before the core runs.
        let refs: Vec<u8> = (0..200)
            .flat_map(|i| format!("{a}{zero}refs/heads/b{i:04}\0").into_bytes())
            .collect();
        let head = format!("{a}refs/heads/main");
        let list = 128 * std::mem::size_of::<AdvertisedRef<'_>>();
        let spent = |body: &[u8], lines| pktline::Bound {
            lines,
            bytes: body.len(),
        };
        let push = |at_least, pass, body: &[u8]| {
            counting(|| {
                refusing(at_least, pass, || {
                    pushed(body, any).err().map(|u| (u.failure, u.spent))
                })
            })
        };
        let flags = counting(|| refusing(5000, 0, || wanted(&ls, &names, any).err()));
        let advertised_refs = counting(|| {
            refusing(list, 0, || {
                advertised(Service::UploadPack, false, head.as_bytes(), &refs).err()
            })
        });
        let no_room = Failure::Addon(Fault::OutOfMemory);
        let seen = [
            push(7200, 1, &commands),
            push(3000, 0, &long_name),
            push(3000, 0, &long_caps),
        ];

        assert_eq!(std::mem::size_of::<AdvertisedRef<'_>>(), 64);
        assert_eq!(
            seen.iter().map(|(failed, _)| *failed).collect::<Vec<_>>(),
            [
                Some((no_room, spent(&commands, 101))),
                Some((no_room, spent(&long_name, 2))),
                Some((no_room, spent(&long_caps, 2))),
            ]
        );
        assert_eq!((flags.0, advertised_refs.0), (Some(no_room), Some(no_room)));
        assert_eq!(Fault::OutOfMemory.code(), "napi.out_of_memory");

        for count in seen
            .iter()
            .map(|(_, c)| c)
            .chain([&flags.1, &advertised_refs.1])
        {
            assert_eq!(count.allocated, count.freed, "{count:?}");
        }
    }

    #[test]
    fn a_closed_reader_stays_closed() {
        let mut state = State::Closed;
        let mut charged = 0;
        let after: Called<u64, ()> =
            guarded(&mut state, &mut charged, |ingest| Ok(ingest.charged()));

        assert_eq!(after, Called::Closed);
        assert!(matches!(state, State::Closed));
    }

    #[test]
    fn every_fault_of_the_addon_is_the_hosts_and_none_a_limit() {
        let faults = [
            Fault::BadNumber { name: "n" },
            Fault::BadKind,
            Fault::BadSpecial,
            Fault::Poisoned("this PackIngest panicked or lost a batch before, and was thrown away"),
            Fault::Closed("PackIngest"),
            Fault::Busy("PackIngest"),
            Fault::OutOfMemory,
            Fault::BadService,
            Fault::BadRefs,
            Fault::BadNames,
            Fault::NotLsRefs,
            Fault::Poisoned(
                "this ReachWalk panicked or lost the ids it handed out before, and was thrown away",
            ),
            Fault::Closed("ReachWalk"),
            Fault::Busy("ReachWalk"),
            Fault::BadIds,
            Fault::BadAnswers,
            Fault::BadScope,
            Fault::BadStored,
            Fault::Poisoned("this CheckWalk panicked before, and was thrown away"),
            Fault::Closed("CheckWalk"),
            Fault::Busy("CheckWalk"),
            Fault::BadText,
            Fault::SelectionTaken,
        ];

        for f in faults {
            assert_eq!((f.blame(), f.is_limit()), (Blame::Host, false), "{f}");
        }
    }

    #[test]
    fn a_number_is_taken_only_if_it_is_a_whole_number_from_0_to_2_to_the_53_minus_1() {
        let bad = Err(Fault::BadNumber { name: "n" });

        for n in [f64::NAN, f64::INFINITY, -1.0, 0.5, 9_007_199_254_740_992.0] {
            assert_eq!(whole(n, "n"), bad, "{n}");
        }

        assert_eq!(whole(0.0, "n"), Ok(0));
        assert_eq!(whole(9_007_199_254_740_991.0, "n"), Ok(MAX_SAFE));
        assert_eq!(
            js_number(MAX_SAFE + 1, "n"),
            Err(Fault::BadNumber { name: "n" })
        );
    }
}

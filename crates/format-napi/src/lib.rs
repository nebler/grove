//! `grove-format` as a Node addon. Each export translates JavaScript's values into the core's,
//! calls the core, and translates the answer back: no check, no limit and no decision lives
//! here, so the WebAssembly binding to come behaves the same.
//!
//! An error reaches JavaScript as an `Error` with the core's `code`, `causeCode` when it wraps
//! another error, `blame` (`input`, `limit` or `host`), `isLimit`, and the core's message (its
//! `Display`), all made by `thrown`. A panic does not reach Node: everything an export does
//! once napi's glue has converted its arguments (translating them, calling the core, and making
//! the value JavaScript gets back) runs inside `unwound`, and a panic becomes an `Error` whose
//! code is `PANIC`.
//!
//! [`PackIngest`](pack::PackIngest) is one of the five values JavaScript keeps between calls, beside
//! [`walk::ReachWalk`], a fetch's walk and gc's, [`check::CheckWalk`], a push's check, and
//! [`select::SelectWalk`] and [`plan::PlanWalk`], a fetch's selection and its pack's plan, kept by
//! the same rules (`walk.rs`, `check.rs` and `select.rs` say how, and what each allocates). A `PackIngest` owns
//! its reader, which
//! owns a copy of the pack. [`PackIngest::close`](pack::PackIngest::close) frees the reader at once, and the core drops
//! it when the read ends; V8 is told of the copy while it is held, so that a caller who forgets
//! to close one is collected under the right pressure. A method of it that panics, or whose
//! batch cannot be made a JavaScript value, leaves it poisoned: every later call but `charged`
//! throws `Fault::Poisoned`'s code. After `close`, every call but `charged` throws
//! `Fault::Closed`'s. `charged` says what the reader had charged when a call into it last
//! returned, which is kept beside the reader, so that throwing the reader away loses only what a
//! call that panicked charged.
//!
//! The addon stays sound and alive whatever bytes a push holds and whatever the store calls, in
//! whatever order. Against code already running in the server's process that redefines a
//! prototype it keeps its memory sound (the two rules below) but not the shape of what it
//! throws, and in one case not the process: a setter on `Object.prototype` for `code` that
//! throws makes a call throw the setter's error, in a debug build and a release build alike
//! (`unwound` says how), but makes a debug build abort when the `Error` is one napi's glue
//! makes before the addon runs (for an argument of the wrong type), whose `debug_assert` panics
//! outside any catch.
//!
//! JavaScript can run during a method (a setter on `Object.prototype` for a name the batch's
//! objects get, or for an `Error`'s `code`, runs as the addon sets it, and making an `Error`
//! calls `Error.prototype.toString`) and call the same reader
//! again, and napi-rs 2 checks nothing when it makes `self` of a call. So every method takes
//! `&self`, and the reader's state is in a `RefCell` each method borrows for its whole length: a
//! call made while one runs on the same reader throws `Fault::Busy`'s code and changes nothing.
//!
//! What a client asks is read in one call a request: [`read_push`](requests::read_push), [`read_fetch_v2`](requests::read_fetch_v2) and
//! [`read_fetch_v1`](requests::read_fetch_v1) each take the body and a [`Bound`](requests::Bound) and hand back what the core read and what
//! reading it counted, which the store charges to the request's meter; an ls-refs' prefixes are
//! matched against every ref name in one more call, [`refs_wanted`](requests::refs_wanted), which reads the request
//! again rather than keep a value that borrows from it. [`advertisement`](requests::advertisement) is the core's, and so
//! is every pkt-line the server writes ([`pkt`](requests::pkt), [`sideband`](requests::sideband), [`flush`](requests::flush), [`delim`](requests::delim)).
//!
//! Bytes JavaScript hands in are read where they lie, during the call, and copied by the core
//! where it keeps them (the pack, a base given); the loader refuses bytes over a
//! `SharedArrayBuffer` before they get here (`read` says why there).
//! Nothing that can run JavaScript happens while a slice of JavaScript's bytes is alive, since
//! JavaScript could detach the buffer under it: inside `read`'s borrow only the core runs and
//! only Rust values are made (an answer, a core error kept as a value, a list of special files),
//! and JavaScript values are made after it ends. So the constructor takes its limits, whose
//! getters a caller may write, before the pack. Bytes going out are moved, not copied here:
//! each `Vec` the core returns becomes the memory of a JavaScript `ArrayBuffer`, which frees it
//! when collected. The core hands on every vector with a capacity of its length, having copied
//! it, fallibly, where it had allocated more (a deflated body, an inflated object's spare byte),
//! so JavaScript holds no room it cannot see.
//!
//! What the addon allocates in Rust beside the core (whose allocations AGENTS.md states): napi's
//! glue makes a `String` of a type's or a special file's name (which the store passes, at most
//! 13 bytes), a C string of each of the five names it reads of a [`PackLimits`](pack::PackLimits), and a box for a
//! [`PackIngest`](pack::PackIngest), once a read; when it makes a [`PackIngest`](pack::PackIngest) (`CallbackInfo::_construct` in
//! napi-rs 2.16.17's `bindgen_runtime/callback_info.rs`), a reference-counted cell for the
//! instance's finalizer (an `Rc`, 32 bytes on 64 bits), freed when V8 collects the instance
//! (`raw_finalize_unchecked`), and an entry in a thread-local `HashMap` of every instance
//! (`REFERENCE_MAP`, `Reference::add_ref` in `js_values/value_ref.rs`), removed then too, whose
//! table may grow, and never shrinks, to hold the most instances alive at once on the thread
//! (one per reader not yet collected, closed or not): both are bounded by readers, not by a
//! pack's objects; for each non-empty byte vector it hands out, a box of 16 bytes
//! (`Env::create_arraybuffer_with_data`; up to three an object, so a batch's are bounded by its
//! objects, which its budget bounds), freed with the vector when V8 collects its `ArrayBuffer`;
//! for `specialFiles`, the list of a tree's special files, grown fallibly one entry a special
//! file (so bounded by the tree's entries) and freed before the call returns; for each reading
//! of a request, a C string of each of the two names it reads of a [`Bound`](requests::Bound); for `readPush`, the
//! list of its commands (reserved at once, fallibly: the core's list bounds it), each name and the
//! capabilities copied into a vector of their own length, fallibly, and moved out; for
//! `refsWanted`, a byte a name, reserved at once, fallibly, and moved out; for `advertisement`, a
//! `String` napi's glue makes of its `service` (the store passes one of two names, at most 16
//! bytes, and the `String` holds a NUL after it), and the list of the refs it is given, grown
//! fallibly a ref at a time (the buffer the store packs them in bounds it); for `flush` and
//! `delim`, their 4 bytes;
//! and an error or a panic, its message. No id or type name is written to the heap: each is made
//! a JavaScript string from the stack or a static name.
//!
//! Tests hold a step and the readings of requests to that: `test/allocations.test.ts` counts, in
//! the counting build (feature `counting`, `scripts/build-addon.sh --counting`, whose global
//! allocator is `crates/format-alloc-tests`'), every Rust allocation from JavaScript's call of
//! `step` to its return but the core's own, napi's glue for the method included, and requires a
//! box of 16 bytes for each byte vector handed out and nothing else; and of `readPush`,
//! `readFetchV2`, `refsWanted`, `readFetchV1` and `advertisement`, and requires what is listed
//! above for each and nothing else. The unit tests refuse each reservation of what the addon
//! copies or lists of a request (the commands, a name, the capabilities, the flags, the refs) and
//! require `napi.out_of_memory` and every byte allocated freed.
//! The rest of the list rests on reading napi-rs 2.16.17's source, at the functions named.

pub mod bytes;
pub mod check;
pub mod errors;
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
    use crate::objects::special_list;
    use crate::pack::{Called, Failed, State, Told, guarded, told};
    use crate::requests::{Failure, advertised, pushed, wanted};
    use crate::values::{MAX_SAFE, js_number, whole};
    use grove_format::fsck::{Special, SpecialFile};
    use grove_format::object::{ObjectId, ObjectType};
    use grove_format::pack::{Ingest, Limits};
    use grove_format::pktline;
    use grove_format::request::{AdvertisedRef, Service};
    use grove_format::{Blame, CodedError};

    fn open() -> State {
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
            ingest.no_base().map_err(Failed::Core)
        });
        let kept: Called<u64, &str> =
            guarded(&mut state, &mut charged, |ingest| Ok(ingest.charged()));
        let lost: Called<(), &str> = guarded(&mut state, &mut charged, |_| {
            Err(Failed::Handing("no room"))
        });
        let after: Called<u64, &str> =
            guarded(&mut state, &mut charged, |ingest| Ok(ingest.charged()));

        assert!(matches!(refused, Called::Returned(Err(Failed::Core(_)))));
        assert_eq!(kept, Called::Returned(Ok(0)));
        assert_eq!(lost, Called::Returned(Err(Failed::Handing("no room"))));
        assert_eq!(after, Called::Poisoned);
    }

    #[test]
    fn what_a_reader_charged_is_kept_when_its_batch_is_lost_and_up_to_a_call_that_panicked() {
        use grove_format::object::hash;
        use grove_format::pack::{Entry, Writer};

        // A pack of one blob, "x\n".
        let z = grove_format::zlib::deflate(b"x\n").unwrap();
        let (mut writer, header) = Writer::new(1, false);
        let entry = Entry::Whole {
            id: hash(ObjectType::Blob, b"x\n"),
            kind: ObjectType::Blob,
            size: 2,
            z: &z,
        };
        let pack = [
            &header[..],
            &writer.entry(&entry).unwrap().parts().concat(),
            &writer.finish().unwrap(),
        ]
        .concat();
        let wide = Limits {
            max_pack_bytes: usize::MAX,
            max_object_bytes: usize::MAX,
            max_objects: u32::MAX,
            max_total_bytes: u64::MAX,
            max_base_bytes: usize::MAX,
        };
        let mut seen = Vec::new();

        for lose in [
            |_: &mut Ingest| -> StdResult<(), Failed<&str>> { Err(Failed::Handing("no room")) },
            |_: &mut Ingest| -> StdResult<(), Failed<&str>> { panic!("on purpose") },
        ] {
            let mut state = State::Open(Ingest::new(&pack, wide));
            let mut charged = 0;
            let first: Called<(), &str> = guarded(&mut state, &mut charged, lose);

            seen.push((charged, matches!(state, State::Poisoned)));

            // Reopened, the first call reads the blob and the second loses or panics.
            state = State::Open(Ingest::new(&pack, wide));
            charged = 0;

            let read: Called<(), &str> = guarded(&mut state, &mut charged, |ingest| {
                ingest.step(1 << 20).map(drop).map_err(Failed::Core)
            });
            let second: Called<(), &str> = guarded(&mut state, &mut charged, lose);

            seen.push((charged, matches!(state, State::Poisoned)));
            assert_eq!(read, Called::Returned(Ok(())));

            for lost in [first, second] {
                assert!(matches!(
                    lost,
                    Called::Returned(Err(Failed::Handing("no room"))) | Called::Panicked(_)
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
        use grove_format::pack::{Entry, Writer};
        use grove_format::zlib::deflate;
        use grove_format_alloc_tests::counting;

        // 200 blobs, a commit, and a delta that makes "hello, world" of the blob "hello".
        let blobs: Vec<Vec<u8>> = (0..200).map(|i| format!("{i}\n").into_bytes()).collect();
        let commit = b"tree 4b825dc642cb6eb9a060e54bf8d69288fbee4904\n\nm\n".to_vec();
        let delta = [5, 12, 0x90, 5, 7, b',', b' ', b'w', b'o', b'r', b'l', b'd'];
        let mut wholes: Vec<(ObjectType, &[u8])> = vec![(ObjectType::Commit, &commit)];

        wholes.extend(blobs.iter().map(|b| (ObjectType::Blob, b.as_slice())));
        wholes.push((ObjectType::Blob, b"hello"));

        let zs: Vec<Vec<u8>> = wholes.iter().map(|(_, d)| deflate(d).unwrap()).collect();
        let delta_z = deflate(&delta).unwrap();
        let mut entries: Vec<Entry<'_>> = wholes
            .iter()
            .zip(&zs)
            .map(|((kind, d), z)| Entry::Whole {
                id: hash(*kind, d),
                kind: *kind,
                size: d.len(),
                z,
            })
            .collect();

        entries.push(Entry::Delta {
            id: hash(ObjectType::Blob, b"hello, world"),
            base: hash(ObjectType::Blob, b"hello"),
            size: delta.len(),
            z: &delta_z,
        });

        let (mut writer, header) = Writer::new(203, false);
        let mut pack = header.to_vec();

        for e in &entries {
            pack.extend(writer.entry(e).unwrap().parts().concat());
        }

        pack.extend(writer.finish().unwrap());

        let wide = Limits {
            max_pack_bytes: usize::MAX,
            max_object_bytes: usize::MAX,
            max_objects: u32::MAX,
            max_total_bytes: u64::MAX,
            max_base_bytes: usize::MAX,
        };
        let batch = Ingest::new(&pack, wide).step(usize::MAX).unwrap();
        let (seen, count) = counting(|| {
            let mut seen = (0, 0, 0);

            for o in &batch.objects {
                let t = told(o).unwrap();

                seen.0 += 1;
                seen.1 += usize::from(t.kind == "commit");
                seen.2 += usize::from(t.delta.is_some());
            }

            seen
        });

        // Every object told, the commit and the delta among them, and not a byte allocated.
        assert_eq!((seen, count.allocated), ((203, 1, 1), 0));
        assert_eq!(
            told(&batch.objects[202]).unwrap(),
            Told {
                id: *b"8c01d89ae06311834ee4b1fab2f0414d35f01102",
                kind: "blob",
                size: 12.0,
                whole: false,
                delta: Some((*b"b6fc4c620b67d95f953a5c1c1230aaab5db5a1b0", 12.0)),
            }
        );
    }

    #[test]
    fn a_trees_special_files_are_all_listed_before_one_is_handed_on_and_no_room_is_out_of_memory() {
        use grove_format::object::ObjectId;
        use grove_format_alloc_tests::refusing;

        // Three special files among other entries, written as a tree's bytes.
        let entries: [(&str, &[u8], u8); 5] = [
            ("100644", b".gitattributes", 1),
            ("100644", b"a", 2),
            ("100644", b".GITMODULES", 3),
            ("40000", b"b", 4),
            ("100644", b"gitmod~1", 5),
        ];
        let mut tree = Vec::new();

        for (mode, name, id) in entries {
            tree.extend([mode.as_bytes(), b" ", name, b"\0", &[id; 20]].concat());
        }

        let file = |id, kind| SpecialFile {
            id: ObjectId([id; 20]),
            kind,
        };

        // The whole list is a value of its own: the borrow of the tree has ended when it returns.
        assert_eq!(
            special_list(&tree),
            Ok(vec![
                file(1, Special::Gitattributes),
                file(3, Special::Gitmodules),
                file(5, Special::Gitmodules),
            ])
        );
        assert_eq!(
            refusing(1, 0, || special_list(&tree)),
            Err(Fault::OutOfMemory)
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
            Fault::Poisoned,
            Fault::Closed,
            Fault::Busy,
            Fault::OutOfMemory,
            Fault::BadService,
            Fault::BadRefs,
            Fault::BadNames,
            Fault::NotLsRefs,
            Fault::WalkPoisoned,
            Fault::WalkClosed,
            Fault::WalkBusy,
            Fault::BadIds,
            Fault::BadAnswers,
            Fault::BadScope,
            Fault::BadStored,
            Fault::CheckPoisoned,
            Fault::CheckClosed,
            Fault::CheckBusy,
            Fault::BadText,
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

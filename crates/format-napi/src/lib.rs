pub mod bytes;
pub mod check;
pub mod errors;
mod handle;
pub mod objects;
pub mod pack;
pub mod plan;
pub mod requests;
pub mod select;
pub mod values;
pub mod walk;

type StdResult<T, E> = std::result::Result<T, E>;

#[cfg(test)]
mod tests {
    #![allow(clippy::disallowed_macros, clippy::disallowed_methods)]

    use super::*;
    use crate::errors::Fault;
    use crate::handle::{CallError, CallOutcome, HandleState, Refusal};
    use crate::pack::{MetadataBase, ObjectMetadata, object_metadata, run_and_record_charge};
    use crate::requests::{Failure, advertised, pushed, wanted};
    use crate::values::{MAX_SAFE, js_number, whole};
    use grove_format::object::{ObjectId, ObjectType};
    use grove_format::pack::{Limits, Stream};
    use grove_format::pktline;
    use grove_format::request::{AdvertisedRef, Service};
    use grove_format::{Blame, CodedError};

    fn open() -> HandleState<Stream> {
        HandleState::Open(Stream::new(Limits {
            max_pack_bytes: 0,
            max_object_bytes: 0,
            max_objects: 0,
            max_total_bytes: 0,
            max_base_bytes: 0,
        }))
    }

    #[test]
    fn a_reader_whose_call_panicked_is_thrown_away_and_every_later_call_is_poisoned() {
        let mut state = open();
        let mut charged = 0;
        let returned: CallOutcome<u64, ()> =
            run_and_record_charge(&mut state, &mut charged, |stream| {
                Ok(stream.counts().charged)
            });
        let panicked: CallOutcome<(), ()> =
            run_and_record_charge(&mut state, &mut charged, |_| panic!("on purpose"));
        let after: CallOutcome<u64, ()> =
            run_and_record_charge(&mut state, &mut charged, |stream| {
                Ok(stream.counts().charged)
            });

        assert_eq!(returned, CallOutcome::Returned(Ok(0)));
        assert_eq!(panicked, CallOutcome::Panicked(String::from("on purpose")));
        assert_eq!(after, CallOutcome::Poisoned);
        assert!(matches!(state, HandleState::Poisoned));
    }

    #[test]
    fn a_reader_whose_answer_could_not_be_handed_on_is_thrown_away_and_a_refusal_keeps_it() {
        let mut state = open();
        let mut charged = 0;
        let refused: CallOutcome<(), &str> =
            run_and_record_charge(&mut state, &mut charged, |stream| {
                stream
                    .no_base()
                    .map_err(Refusal::Pack)
                    .map_err(CallError::Refused)
            });
        let kept: CallOutcome<u64, &str> =
            run_and_record_charge(&mut state, &mut charged, |stream| {
                Ok(stream.counts().charged)
            });
        let lost: CallOutcome<(), &str> = run_and_record_charge(&mut state, &mut charged, |_| {
            Err(CallError::OutputLost("no room"))
        });
        let after: CallOutcome<u64, &str> =
            run_and_record_charge(&mut state, &mut charged, |stream| {
                Ok(stream.counts().charged)
            });

        assert!(matches!(
            refused,
            CallOutcome::Returned(Err(CallError::Refused(Refusal::Pack(_))))
        ));
        assert_eq!(kept, CallOutcome::Returned(Ok(0)));
        assert_eq!(
            lost,
            CallOutcome::Returned(Err(CallError::OutputLost("no room")))
        );
        assert_eq!(after, CallOutcome::Poisoned);
    }

    #[test]
    fn what_a_reader_charged_is_kept_when_its_batch_is_lost_and_up_to_a_call_that_panicked() {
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
            |_: &mut Stream| -> StdResult<(), CallError<&str>> {
                Err(CallError::OutputLost("no room"))
            },
            |_: &mut Stream| -> StdResult<(), CallError<&str>> { panic!("on purpose") },
        ] {
            let mut state = HandleState::Open(Stream::new(wide));
            let mut charged = 0;
            let first: CallOutcome<(), &str> =
                run_and_record_charge(&mut state, &mut charged, lose);

            seen.push((charged, matches!(state, HandleState::Poisoned)));

            state = HandleState::Open(Stream::new(wide));
            charged = 0;

            let read: CallOutcome<(), &str> =
                run_and_record_charge(&mut state, &mut charged, |stream| {
                    stream
                        .feed(pack, 1 << 20)
                        .map(drop)
                        .map_err(Refusal::Pack)
                        .map_err(CallError::Refused)
                });
            let second: CallOutcome<(), &str> =
                run_and_record_charge(&mut state, &mut charged, lose);

            seen.push((charged, matches!(state, HandleState::Poisoned)));
            assert_eq!(read, CallOutcome::Returned(Ok(())));

            for lost in [first, second] {
                assert!(matches!(
                    lost,
                    CallOutcome::Returned(Err(CallError::OutputLost("no room")))
                        | CallOutcome::Panicked(_)
                ));
            }
        }

        assert_eq!(seen, [(0, true), (2, true), (0, true), (2, true)]);
    }

    #[test]
    fn what_javascript_is_told_of_a_batchs_objects_is_made_without_an_allocation() {
        use grove_format::object::hash;
        use grove_format::pack::{Content, DeltaBase, Ingested};
        use grove_format_alloc_tests::counting;

        let commit = b"tree 4b825dc642cb6eb9a060e54bf8d69288fbee4904\n\nm\n";
        let mut objects = vec![Ingested {
            id: hash(ObjectType::Commit, commit),
            size: commit.len(),
            entry: 12..40,
            base: None,
            content: Content::Commit(commit.to_vec()),
        }];

        for body in (0..200)
            .map(|i| format!("{i}\n"))
            .chain([String::from("hello")])
        {
            objects.push(Ingested {
                id: hash(ObjectType::Blob, body.as_bytes()),
                size: body.len(),
                entry: 40..50,
                base: Some(DeltaBase::At(12)),
                content: Content::Blob,
            });
        }

        objects.push(Ingested {
            id: hash(ObjectType::Blob, b"hello, world"),
            size: 12,
            entry: 50..71,
            base: Some(DeltaBase::Id(hash(ObjectType::Blob, b"hello"))),
            content: Content::Blob,
        });

        let (seen, count) = counting(|| {
            let mut seen = (0, 0, 0);

            for o in &objects {
                let t = object_metadata(o).unwrap();

                seen.0 += 1;
                seen.1 += usize::from(t.kind == "commit");
                seen.2 += usize::from(matches!(t.base, Some(MetadataBase::Id(_))));
            }

            seen
        });

        assert_eq!((seen, count.allocated), ((203, 1, 1), 0));
        assert_eq!(
            object_metadata(&objects[202]).unwrap(),
            ObjectMetadata {
                id: *b"8c01d89ae06311834ee4b1fab2f0414d35f01102",
                kind: "blob",
                size: 12.0,
                at: 50.0,
                len: 21.0,
                base: Some(MetadataBase::Id(
                    *b"b6fc4c620b67d95f953a5c1c1230aaab5db5a1b0"
                )),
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
        let commands = pkts(
            &(0..100)
                .map(|i| format!("{zero} {a} refs/heads/b{i:04}\n"))
                .collect::<Vec<_>>(),
        );
        let long_name = pkts(&[format!("{zero} {a} refs/heads/{}\n", "n".repeat(3000))]);
        let long_caps = pkts(&[format!("{zero} {a} refs/heads/x\0{}\n", "c".repeat(3000))]);
        let ls = pkts(&[String::from("command=ls-refs\n")]);
        let names: Vec<u8> = (0..5000)
            .flat_map(|i| format!("refs/heads/b{i}\0").into_bytes())
            .collect();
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
        let mut state = HandleState::Closed;
        let mut charged = 0;
        let after: CallOutcome<u64, ()> =
            run_and_record_charge(&mut state, &mut charged, |stream| {
                Ok(stream.counts().charged)
            });

        assert_eq!(after, CallOutcome::Closed);
        assert!(matches!(state, HandleState::Closed));
    }

    #[test]
    fn every_fault_of_the_addon_is_the_hosts_and_none_a_limit() {
        let faults = [
            Fault::BadNumber { name: "n" },
            Fault::BadKind,
            Fault::BadSpecial,
            Fault::Poisoned("this PackStream panicked or lost a batch before, and was thrown away"),
            Fault::Closed("PackStream"),
            Fault::Busy("PackStream"),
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

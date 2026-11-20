//! The translation of a push check's root, answers, special files and checked ids, as the addon's
//! `check.rs` makes it, with no JavaScript (`index.d.ts` says how each is packed), each read whole
//! before any is used. The export, `CheckWalk`, is in [`crate::exports`]; it reads these from its
//! own copy of the bytes JavaScript handed in.

use crate::Fault;
use crate::walk::{ID_HEX, Refusal};
use grove_format::fsck::{Special, SpecialFile};
use grove_format::object::{ObjectId, ObjectType};
use grove_format::walk::{Check, Found, Keep, Read, SpecialFound, WalkError};

/// A special file handed out as it crosses: its id's digits and its kind's byte.
const SPECIAL: usize = 41;

/// The one id packed in `packed`: [`Fault::BadIds`] for anything else.
pub(crate) fn one_id(packed: &[u8]) -> Result<ObjectId, Fault> {
    let hex: &[u8; ID_HEX] = packed.try_into().map_err(|_| Fault::BadIds)?;

    ObjectId::from_hex(hex).ok_or(Fault::BadIds)
}

/// `files` packed: an id's digits and a kind's byte each.
pub(crate) fn packed_specials(files: &[SpecialFile]) -> Result<Vec<u8>, Fault> {
    let no_room = Fault::NoRoom {
        what: "the special files handed out",
    };
    let len = files.len().checked_mul(SPECIAL).ok_or(no_room)?;
    let mut out = Vec::new();

    out.try_reserve_exact(len).map_err(|_| no_room)?;

    for f in files {
        out.extend_from_slice(&f.id.hex());
        out.push(match f.kind {
            Special::Gitmodules => b'm',
            Special::Gitattributes => b'a',
        });
    }

    Ok(out)
}

/// Answers the special file packed in `id` as `kind` with a kept verdict, `problem`'s text.
pub(crate) fn kept(
    check: &mut Check,
    id: &[u8],
    kind: Special,
    problem: Option<&[u8]>,
) -> Result<(), Refusal> {
    check.check_unbroken().map_err(Refusal::Walk)?;

    let id = one_id(id).map_err(Refusal::Binding)?;
    let text = problem
        .map(|p| std::str::from_utf8(p).map_err(|_| Refusal::Binding(Fault::BadText)))
        .transpose()?;

    match check
        .special(id, kind, SpecialFound::Kept(text))
        .map_err(Refusal::Walk)?
    {
        Keep::Nothing => Ok(()),
        Keep::NoProblem | Keep::Problem(_) => Err(Refusal::Walk(WalkError::Invariant(
            "a kept verdict with something new to keep",
        ))),
    }
}

/// Gives the check every answer packed in `packed`, once the whole buffer has been read and found
/// packed so: one that is not is [`Fault::BadAnswers`], and gives none. A broken check refuses any
/// buffer, an empty one too.
pub(crate) fn answer_all(check: &mut Check, packed: &[u8]) -> Result<(), Refusal> {
    check.check_unbroken().map_err(Refusal::Walk)?;

    for answer in Answers(packed) {
        answer.map_err(Refusal::Binding)?;
    }

    for answer in Answers(packed) {
        let (id, found) = answer.map_err(Refusal::Binding)?;

        check.answer(id, found).map_err(Refusal::Walk)?;
    }

    Ok(())
}

/// A byte for each of `ids`, packed: 1 where the settled root reached it. A broken check refuses
/// any ids, none too; then ids not packed so are [`Fault::BadIds`]; then a check not settled whole
/// refuses them, none too.
pub(crate) fn flags(check: &Check, packed: &[u8]) -> Result<Vec<u8>, Refusal> {
    check.check_unbroken().map_err(Refusal::Walk)?;

    let (ids, []) = packed.as_chunks::<ID_HEX>() else {
        return Err(Refusal::Binding(Fault::BadIds));
    };

    if !ids.iter().all(|hex| ObjectId::from_hex(hex).is_some()) {
        return Err(Refusal::Binding(Fault::BadIds));
    }

    check.checked().map_err(Refusal::Walk)?;

    let mut out = Vec::new();

    out.try_reserve_exact(ids.len()).map_err(|_| {
        Refusal::Binding(Fault::NoRoom {
            what: "a flag for each id",
        })
    })?;

    for hex in ids {
        let id = ObjectId::from_hex(hex).ok_or(Refusal::Binding(Fault::BadIds))?;

        out.push(u8::from(check.reached(&id).map_err(Refusal::Walk)?));
    }

    Ok(out)
}

/// The answers packed in a buffer, in order, each borrowing its body from it (`'a`). A record not
/// packed so is [`Fault::BadAnswers`], and ends them.
struct Answers<'a>(&'a [u8]);

impl<'a> Iterator for Answers<'a> {
    type Item = Result<(ObjectId, Found<'a>), Fault>;

    fn next(&mut self) -> Option<Self::Item> {
        if self.0.is_empty() {
            return None;
        }

        let next = record(self.0);

        self.0 = match next {
            Ok((_, rest)) => rest,
            Err(_) => &[],
        };

        Some(next.map(|(answer, _)| answer))
    }
}

/// The type a whole object's byte names.
fn whole_kind(byte: u8) -> Result<ObjectType, Fault> {
    match byte {
        b'c' => Ok(ObjectType::Commit),
        b'r' => Ok(ObjectType::Tree),
        b't' => Ok(ObjectType::Tag),
        b'b' => Ok(ObjectType::Blob),
        _ => Err(Fault::BadAnswers),
    }
}

/// The first record of `packed`, and what follows it.
fn record(packed: &[u8]) -> Result<((ObjectId, Found<'_>), &[u8]), Fault> {
    let (hex, rest) = packed.split_at_checked(ID_HEX).ok_or(Fault::BadAnswers)?;
    let id = ObjectId::from_hex(hex).ok_or(Fault::BadAnswers)?;
    let (&what, rest) = rest.split_first().ok_or(Fault::BadAnswers)?;
    let read = match what {
        b'm' => return Ok(((id, Found::Missing), rest)),
        b'b' => return Ok(((id, Found::Unread(ObjectType::Blob)), rest)),
        b'w' => {
            let (&kind, rest) = rest.split_first().ok_or(Fault::BadAnswers)?;

            return Ok(((id, Found::Whole(whole_kind(kind)?)), rest));
        }
        b'c' => Read::Commit,
        b'r' => Read::Tree,
        b't' => Read::Tag,
        _ => return Err(Fault::BadAnswers),
    };
    let (len, rest) = rest.split_first_chunk::<8>().ok_or(Fault::BadAnswers)?;
    let len = usize::try_from(u64::from_le_bytes(*len)).map_err(|_| Fault::BadAnswers)?;
    let (body, rest) = rest.split_at_checked(len).ok_or(Fault::BadAnswers)?;

    Ok(((id, Found::Body(read, body)), rest))
}

#[cfg(test)]
mod tests {
    #![allow(clippy::disallowed_macros, clippy::disallowed_methods)]

    use super::*;
    use grove_format::walk::{CheckStep, Limits};

    const A: ObjectId = ObjectId([0xa0; 20]);
    const B: ObjectId = ObjectId([0xb0; 20]);

    fn hex(id: ObjectId) -> Vec<u8> {
        id.hex().to_vec()
    }

    fn body(id: ObjectId, what: u8, data: &[u8]) -> Vec<u8> {
        let mut out = hex(id);

        out.push(what);
        out.extend_from_slice(&(data.len() as u64).to_le_bytes());
        out.extend_from_slice(data);
        out
    }

    #[test]
    fn answers_are_read_record_by_record_with_their_bodies_borrowed() {
        let packed = [
            hex(A),
            vec![b'm'],
            hex(B),
            vec![b'w', b'r'],
            body(A, b'c', b"tree x\n"),
            body(B, b't', b""),
            hex(A),
            vec![b'b'],
            body(B, b'r', b"100644 x"),
            hex(A),
            vec![b'w', b'b'],
        ]
        .concat();
        let read: Vec<_> = Answers(&packed).collect();

        assert_eq!(
            read,
            [
                Ok((A, Found::Missing)),
                Ok((B, Found::Whole(ObjectType::Tree))),
                Ok((A, Found::Body(Read::Commit, b"tree x\n"))),
                Ok((B, Found::Body(Read::Tag, b""))),
                Ok((A, Found::Unread(ObjectType::Blob))),
                Ok((B, Found::Body(Read::Tree, b"100644 x"))),
                Ok((A, Found::Whole(ObjectType::Blob))),
            ]
        );
    }

    #[test]
    fn a_batch_not_packed_so_gives_no_answer() {
        let good = [hex(A), vec![b'm']].concat();
        let cases = [
            [good.clone(), hex(B)].concat(),
            [good.clone(), hex(B), vec![b's']].concat(),
            [good.clone(), hex(B), vec![b'w']].concat(),
            [good.clone(), hex(B), vec![b'w', b'x']].concat(),
            [good.clone(), body(B, b'c', b"abc")[..50].to_vec()].concat(),
            [good.clone(), hex(B).to_ascii_uppercase(), vec![b'm']].concat(),
        ];

        for packed in cases {
            let mut check = Check::new(Limits { max_bytes: 1 << 20 });

            check.root(A, None).unwrap();
            assert!(matches!(check.step(400), Ok(CheckStep::Look(_))));
            assert_eq!(
                answer_all(&mut check, &packed),
                Err(Refusal::Binding(Fault::BadAnswers)),
                "{packed:?}"
            );
            // A was not answered: it is still out, and answers now.
            assert_eq!(answer_all(&mut check, &good), Ok(()));
        }
    }

    #[test]
    fn a_root_is_one_id_of_40_lowercase_hex_digits() {
        assert_eq!(one_id(&hex(A)), Ok(A));

        for bad in [
            &hex(A)[..39],
            &[hex(A), hex(B)].concat()[..],
            &hex(A).to_ascii_uppercase()[..],
            b"",
        ] {
            assert_eq!(one_id(bad), Err(Fault::BadIds), "{bad:?}");
        }
    }

    #[test]
    fn special_files_cross_as_an_id_and_a_kinds_byte() {
        let files = [
            SpecialFile {
                id: A,
                kind: Special::Gitmodules,
            },
            SpecialFile {
                id: B,
                kind: Special::Gitattributes,
            },
        ];

        assert_eq!(
            packed_specials(&files),
            Ok([hex(A), vec![b'm'], hex(B), vec![b'a']].concat())
        );
        assert_eq!(packed_specials(&[]), Ok(vec![]));
    }

    #[test]
    fn what_was_reached_is_a_byte_an_id_once_the_root_is_settled_whole() {
        let mut check = Check::new(Limits { max_bytes: 1 << 20 });
        let both = [hex(A), hex(B)].concat();

        check.root(A, None).unwrap();
        assert_eq!(
            flags(&check, &both),
            Err(Refusal::Walk(WalkError::Unsettled))
        );
        check.step(400).unwrap();
        answer_all(&mut check, &[hex(A), vec![b'b']].concat()).unwrap();
        assert!(matches!(check.step(400), Ok(CheckStep::Settled(Ok(())))));
        assert_eq!(flags(&check, &both), Ok(vec![1, 0]));
        assert_eq!(
            flags(&check, &both[..41]),
            Err(Refusal::Binding(Fault::BadIds))
        );
    }

    #[test]
    fn a_kept_verdict_is_utf_8_and_keeps_nothing_new() {
        let tree = grove_format::object::encode_tree(&[grove_format::object::Entry {
            mode: b"100644",
            name: b".gitmodules",
            id: B,
        }])
        .unwrap();
        let at_special = || {
            let mut check = Check::new(Limits { max_bytes: 1 << 20 });

            check.root(A, None).unwrap();
            check.step(400).unwrap();
            check.answer(A, Found::Body(Read::Tree, &tree)).unwrap();
            check.step(400).unwrap();
            check.answer(B, Found::Unread(ObjectType::Blob)).unwrap();
            assert!(matches!(check.step(400), Ok(CheckStep::Special(_))));
            check
        };

        assert_eq!(
            kept(&mut at_special(), &hex(B), Special::Gitmodules, None),
            Ok(())
        );
        assert_eq!(
            kept(
                &mut at_special(),
                &hex(B),
                Special::Gitmodules,
                Some(b"a problem")
            ),
            Ok(())
        );
        assert_eq!(
            kept(
                &mut at_special(),
                &hex(B),
                Special::Gitmodules,
                Some(b"\xff")
            ),
            Err(Refusal::Binding(Fault::BadText))
        );
    }
}

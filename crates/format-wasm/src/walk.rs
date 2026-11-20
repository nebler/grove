//! The translation of a walk's ids, answers and stored objects, as the addon's `walk.rs` makes
//! it, with no JavaScript: ids packed as 40 lowercase hex digits each, one after another, a
//! batch of answers as one buffer of records, and stored objects to mark as one buffer of an id
//! and a type's byte each (`index.d.ts` says how), each read whole before any is used. The export, `ReachWalk`, is in [`crate::exports`]; it reads these from its own copy of
//! the bytes JavaScript handed in.

use crate::Fault;
use grove_format::object::{ObjectId, ObjectType};
use grove_format::walk::{Found, Limits, Reach, Read, Scope, Verdict, WalkError};

/// The digits of one id as it crosses.
pub(crate) const ID_HEX: usize = 40;

/// A stored object to mark as it crosses: its id's digits and its type's byte.
const STORED: usize = 41;

/// [`ID_HEX`], to divide a length JavaScript gave.
const ID_HEX_LONG: u64 = 40;

/// What the core or the binding refused.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Refusal {
    Walk(WalkError),
    Binding(Fault),
}

/// Refuses `len` bytes of targets by their length alone, before they are copied in, as the core
/// and the addon would refuse them once read: [`Fault::BadIds`] for a length that is not a whole
/// number of ids, [`WalkError::TooLarge`] for more than the walk can hold
/// ([`Reach::check_targets`]).
pub(crate) fn check_targets_len(len: u64, limits: Limits) -> Result<(), Refusal> {
    let count = len
        .checked_rem(ID_HEX_LONG)
        .filter(|&rest| rest == 0)
        .and_then(|_| len.checked_div(ID_HEX_LONG))
        .ok_or(Refusal::Binding(Fault::BadIds))?;
    // A count past a `usize` cannot be held whatever the limit.
    let count = usize::try_from(count).unwrap_or(usize::MAX);

    Reach::check_targets(count, limits).map_err(Refusal::Walk)
}

/// The walk in `scope` for `targets`, packed.
pub(crate) fn made(targets: &[u8], limits: Limits, scope: Scope) -> Result<Reach, Refusal> {
    let ids = ids_of(targets).map_err(Refusal::Binding)?;

    Reach::new(&ids, scope, limits).map_err(Refusal::Walk)
}

/// The scope a walk's name says: `history`, or none, for a fetch's; `everything` for gc's.
pub(crate) fn scope_of(name: Option<&str>) -> Result<Scope, Fault> {
    match name {
        None | Some("history") => Ok(Scope::History),
        Some("everything") => Ok(Scope::Everything),
        Some(_) => Err(Fault::BadScope),
    }
}

/// The ids packed in `packed`: [`Fault::BadIds`] for anything else, [`Fault::NoRoom`] if they
/// cannot be held.
pub(crate) fn ids_of(packed: &[u8]) -> Result<Vec<ObjectId>, Fault> {
    let (ids, []) = packed.as_chunks::<ID_HEX>() else {
        return Err(Fault::BadIds);
    };
    let mut out = Vec::new();

    out.try_reserve_exact(ids.len())
        .map_err(|_| Fault::NoRoom { what: "the ids" })?;

    for hex in ids {
        out.push(ObjectId::from_hex(hex).ok_or(Fault::BadIds)?);
    }

    Ok(out)
}

/// `ids` packed.
pub(crate) fn hex_of(ids: &[ObjectId]) -> Result<Vec<u8>, Fault> {
    let no_room = Fault::NoRoom {
        what: "the ids handed out",
    };
    let len = ids.len().checked_mul(ID_HEX).ok_or(no_room)?;
    let mut out = Vec::new();

    out.try_reserve_exact(len).map_err(|_| no_room)?;

    for id in ids {
        out.extend_from_slice(&id.hex());
    }

    Ok(out)
}

/// Gives the walk every answer packed in `packed`, once the whole buffer has been read and found
/// packed so: one that is not is [`Fault::BadAnswers`], and gives none. A broken walk refuses any
/// buffer, an empty one too.
pub(crate) fn answer_all(reach: &mut Reach, packed: &[u8]) -> Result<(), Refusal> {
    reach.check_unbroken().map_err(Refusal::Walk)?;

    for answer in Answers(packed) {
        answer.map_err(Refusal::Binding)?;
    }

    for answer in Answers(packed) {
        let (id, found) = answer.map_err(Refusal::Binding)?;

        reach.answer(id, found).map_err(Refusal::Walk)?;
    }

    Ok(())
}

/// A byte for each of `ids`, packed: 1 where the walk reached it. A broken walk refuses any ids,
/// none too; then ids not packed so are [`Fault::BadIds`]; then a walk not done refuses them,
/// none too.
pub(crate) fn flags(reach: &Reach, packed: &[u8]) -> Result<Vec<u8>, Refusal> {
    reach.check_unbroken().map_err(Refusal::Walk)?;

    let (ids, []) = packed.as_chunks::<ID_HEX>() else {
        return Err(Refusal::Binding(Fault::BadIds));
    };

    if !ids.iter().all(|hex| ObjectId::from_hex(hex).is_some()) {
        return Err(Refusal::Binding(Fault::BadIds));
    }

    reach.check_finished().map_err(Refusal::Walk)?;

    let mut out = Vec::new();

    out.try_reserve_exact(ids.len()).map_err(|_| {
        Refusal::Binding(Fault::NoRoom {
            what: "a flag for each id",
        })
    })?;

    for hex in ids {
        let id = ObjectId::from_hex(hex).ok_or(Refusal::Binding(Fault::BadIds))?;

        out.push(u8::from(reach.reached(&id).map_err(Refusal::Walk)?));
    }

    Ok(out)
}

/// A byte for each stored object packed in `packed`: 1 where gc keeps it, 0 where it deletes it
/// ([`Reach::mark`]). A broken walk refuses any objects, none too; then objects not packed so
/// are [`Fault::BadStored`]; then a walk that cannot mark refuses them, none too
/// ([`Reach::check_marking`]); then the first object the core refuses ends the call.
pub(crate) fn verdicts(reach: &mut Reach, packed: &[u8]) -> Result<Vec<u8>, Refusal> {
    reach.check_unbroken().map_err(Refusal::Walk)?;

    let (records, []) = packed.as_chunks::<STORED>() else {
        return Err(Refusal::Binding(Fault::BadStored));
    };

    if !records.iter().all(|r| stored(r).is_some()) {
        return Err(Refusal::Binding(Fault::BadStored));
    }

    reach.check_marking().map_err(Refusal::Walk)?;

    let mut out = Vec::new();

    out.try_reserve_exact(records.len()).map_err(|_| {
        Refusal::Binding(Fault::NoRoom {
            what: "a verdict for each object",
        })
    })?;

    for r in records {
        let (id, kind) = stored(r).ok_or(Refusal::Binding(Fault::BadStored))?;
        let verdict = reach.mark(&id, kind).map_err(Refusal::Walk)?;

        out.push(match verdict {
            Verdict::Live => 1,
            Verdict::Dead => 0,
        });
    }

    Ok(out)
}

/// A stored object's id and type, from its record.
fn stored(record: &[u8; STORED]) -> Option<(ObjectId, ObjectType)> {
    let (hex, [kind]) = record.split_first_chunk::<ID_HEX>()? else {
        return None;
    };
    let kind = match kind {
        b'c' => ObjectType::Commit,
        b'r' => ObjectType::Tree,
        b't' => ObjectType::Tag,
        b'b' => ObjectType::Blob,
        _ => return None,
    };

    Some((ObjectId::from_hex(hex)?, kind))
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

/// The first record of `packed`, and what follows it.
fn record(packed: &[u8]) -> Result<((ObjectId, Found<'_>), &[u8]), Fault> {
    let (hex, rest) = packed.split_at_checked(ID_HEX).ok_or(Fault::BadAnswers)?;
    let id = ObjectId::from_hex(hex).ok_or(Fault::BadAnswers)?;
    let (&what, rest) = rest.split_first().ok_or(Fault::BadAnswers)?;
    let read = match what {
        b'm' => return Ok(((id, Found::Missing), rest)),
        b's' => return Ok(((id, Found::Spent), rest)),
        b'b' => return Ok(((id, Found::Unread(ObjectType::Blob)), rest)),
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
    use grove_format::walk::Ask;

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
    fn ids_cross_as_40_lowercase_hex_digits_each_and_nothing_else() {
        let both = [hex(A), hex(B)].concat();

        assert_eq!(ids_of(&both), Ok(vec![A, B]));
        assert_eq!(ids_of(b""), Ok(vec![]));
        assert_eq!(hex_of(&[A, B]), Ok(both.clone()));

        let upper = both.to_ascii_uppercase();

        for bad in [&both[..39], &both[..41], &upper[..], &[b'x'; 40][..]] {
            assert_eq!(ids_of(bad), Err(Fault::BadIds), "{bad:?}");
        }
    }

    #[test]
    fn targets_are_refused_by_their_length_as_they_would_be_once_read() {
        let limits = Limits { max_bytes: 1000 };
        let too_large = Err(Refusal::Walk(WalkError::TooLarge { max: 1000 }));

        assert_eq!(check_targets_len(0, limits), Ok(()));
        assert_eq!(check_targets_len(50 * 40, limits), Ok(()));
        assert_eq!(check_targets_len(51 * 40, limits), too_large);
        assert_eq!(check_targets_len(40 << 40, limits), too_large);
        assert_eq!(check_targets_len(u64::MAX - 15, limits), too_large);
        assert_eq!(
            check_targets_len(41, limits),
            Err(Refusal::Binding(Fault::BadIds))
        );

        let targets: Vec<u8> = (0..51u8).flat_map(|n| hex(ObjectId([n; 20]))).collect();

        assert_eq!(
            made(&targets, limits, Scope::History).err(),
            too_large.err()
        );
    }

    #[test]
    fn answers_are_read_record_by_record_with_their_bodies_borrowed() {
        let packed = [
            hex(A),
            vec![b'm'],
            hex(B),
            vec![b's'],
            body(A, b'c', b"tree x\n"),
            body(B, b't', b""),
            hex(A),
            vec![b'b'],
            body(B, b'r', b"100644 x"),
        ]
        .concat();
        let read: Vec<_> = Answers(&packed).collect();

        assert_eq!(
            read,
            [
                Ok((A, Found::Missing)),
                Ok((B, Found::Spent)),
                Ok((A, Found::Body(Read::Commit, b"tree x\n"))),
                Ok((B, Found::Body(Read::Tag, b""))),
                Ok((A, Found::Unread(ObjectType::Blob))),
                Ok((B, Found::Body(Read::Tree, b"100644 x"))),
            ]
        );
    }

    #[test]
    fn what_was_reached_is_a_byte_an_id_once_the_walk_is_done() {
        let mut reach = made(&hex(B), Limits { max_bytes: 1 << 20 }, Scope::History).unwrap();
        let both = [hex(A), hex(B)].concat();

        reach.tips(&[A]).unwrap();
        assert_eq!(
            flags(&reach, &both),
            Err(Refusal::Walk(WalkError::Unfinished))
        );
        assert!(matches!(reach.step(400), Ok(Ask::Look(_))));
        answer_all(&mut reach, &[hex(A), vec![b'm']].concat()).unwrap();
        assert!(matches!(reach.step(400), Ok(Ask::Done)));
        assert_eq!(flags(&reach, &both), Ok(vec![1, 0]));
        assert_eq!(
            flags(&reach, &both[..41]),
            Err(Refusal::Binding(Fault::BadIds))
        );
    }

    #[test]
    fn a_scope_is_history_by_default_or_by_name_or_everything_and_nothing_else() {
        assert_eq!(scope_of(None), Ok(Scope::History));
        assert_eq!(scope_of(Some("history")), Ok(Scope::History));
        assert_eq!(scope_of(Some("everything")), Ok(Scope::Everything));

        for bad in ["", "History", "everything ", "all"] {
            assert_eq!(scope_of(Some(bad)), Err(Fault::BadScope), "{bad}");
        }
    }

    #[test]
    fn stored_objects_cross_as_an_id_and_a_type_byte_and_are_marked_a_byte_each() {
        let limits = Limits { max_bytes: 1 << 20 };
        let mut reach = made(&[], limits, Scope::Everything).unwrap();
        let stored = |id: ObjectId, kind: u8| [hex(id), vec![kind]].concat();
        let page = [stored(A, b'c'), stored(B, b'b')].concat();

        reach.tips(&[A]).unwrap();
        assert_eq!(
            verdicts(&mut reach, &page),
            Err(Refusal::Walk(WalkError::Unfinished))
        );
        assert!(matches!(reach.step(400), Ok(Ask::Look(_))));
        answer_all(&mut reach, &[hex(A), vec![b'm']].concat()).unwrap();
        assert!(matches!(reach.step(400), Ok(Ask::Done)));
        assert_eq!(verdicts(&mut reach, &page), Ok(vec![1, 0]));
        assert_eq!(verdicts(&mut reach, b""), Ok(vec![]));

        for bad in [
            page[..40].to_vec(),
            [page.clone(), vec![b'c']].concat(),
            stored(A, b'x'),
            stored(A, b'c').to_ascii_uppercase(),
        ] {
            assert_eq!(
                verdicts(&mut reach, &bad),
                Err(Refusal::Binding(Fault::BadStored)),
                "{bad:?}"
            );
        }

        let mut history = made(&[], limits, Scope::History).unwrap();

        assert!(matches!(history.step(400), Ok(Ask::Done)));
        assert_eq!(
            verdicts(&mut history, b""),
            Err(Refusal::Walk(WalkError::NotEverything))
        );
    }

    #[test]
    fn a_batch_not_packed_so_gives_no_answer() {
        let good = [hex(A), vec![b'm']].concat();
        let cases = [
            [good.clone(), hex(B)].concat(),
            [good.clone(), hex(B), vec![b'x']].concat(),
            [good.clone(), body(B, b'c', b"abc")[..50].to_vec()].concat(),
            [
                good.clone(),
                hex(B),
                vec![b'c'],
                u64::MAX.to_le_bytes().to_vec(),
            ]
            .concat(),
            [good.clone(), hex(B).to_ascii_uppercase(), vec![b'm']].concat(),
        ];

        for packed in cases {
            let mut reach = made(&hex(B), Limits { max_bytes: 1 << 20 }, Scope::History).unwrap();

            reach.tips(&[A]).unwrap();
            assert!(matches!(reach.step(400), Ok(Ask::Look(_))));
            assert_eq!(
                answer_all(&mut reach, &packed),
                Err(Refusal::Binding(Fault::BadAnswers))
            );
            // A was not answered: it is still out, and answers now.
            assert_eq!(answer_all(&mut reach, &good), Ok(()));
        }
    }
}

//! The translation of a fetch's selection and plan, as the addon's `select.rs` and `plan.rs` make
//! it, with no JavaScript: ids packed as a walk's are, a selection's answers as one buffer of
//! records (`m`, `u` and a type's byte, or a body), and a plan's bases and entries as records of
//! an id and its base's id, or 40 zeros for none (`index.d.ts` says how), each buffer read whole
//! before any of it is used. The exports, `SelectWalk` and `PlanWalk`, are in [`crate::exports`];
//! they read these from their own copy of the bytes JavaScript handed in.

use crate::Fault;
use crate::walk::{ID_HEX, Refusal, hex_of, ids_of};
use grove_format::object::{ObjectId, ObjectType};
use grove_format::walk::{
    Entry, Found, Limits, Plan, PlanStep, Reach, Read, Select, SelectStep, WalkError,
};

/// A plan's base or entry as it crosses: an id, then its base's id or zeros.
const PAIR: usize = 2 * ID_HEX;

/// The id that stands for no base.
const NO_BASE: [u8; ID_HEX] = [b'0'; ID_HEX];

/// [`ID_HEX`], to divide a length JavaScript gave.
const ID_HEX_LONG: u64 = 40;

/// Refuses the wants and the common commits by their lengths alone, before they are copied in,
/// as the addon refuses them once read: [`Fault::BadIds`] for a length that is not a whole
/// number of ids, then [`WalkError::TooLarge`] for more ids than the limit holds at 20 bytes each.
pub(crate) fn check_ids_len(wants: u64, common: u64, limits: Limits) -> Result<(), Refusal> {
    let count = |len: u64| {
        len.checked_rem(ID_HEX_LONG)
            .filter(|&rest| rest == 0)
            .and_then(|_| len.checked_div(ID_HEX_LONG))
            .ok_or(Refusal::Binding(Fault::BadIds))
    };
    let (w, c) = (count(wants)?, count(common)?);
    let too_large = Refusal::Walk(WalkError::TooLarge {
        max: limits.max_bytes,
    });
    // A count past a `usize` cannot be held whatever the limit.
    let all = w
        .checked_add(c)
        .and_then(|n| usize::try_from(n).ok())
        .ok_or(too_large)?;

    Reach::check_targets(all, limits).map_err(Refusal::Walk)
}

/// The selection of `wants` and `common`, packed.
pub(crate) fn selection(
    wants: &[u8],
    common: &[u8],
    include_tag: bool,
    limits: Limits,
) -> Result<Select, Refusal> {
    let wants = ids_of(wants).map_err(Refusal::Binding)?;
    let common = ids_of(common).map_err(Refusal::Binding)?;

    Select::new(&wants, &common, include_tag, limits).map_err(Refusal::Walk)
}

/// A selection's next step: its name, and the ids it handed out, packed (none for a step that
/// hands out none).
pub(crate) fn select_step(
    select: &mut Select,
    max_ids: usize,
) -> Result<(&'static str, Vec<u8>), Refusal> {
    let (name, ids) = match select.step(max_ids).map_err(Refusal::Walk)? {
        SelectStep::Look(ids) => ("look", ids),
        SelectStep::Expand(ids) => ("expand", ids),
        SelectStep::Commits(ids) => ("commits", ids),
        SelectStep::Trees(ids) => ("trees", ids),
        SelectStep::Tags(ids) => ("tags", ids),
        SelectStep::TagRefs => return Ok(("tagRefs", Vec::new())),
        SelectStep::Wait => return Ok(("wait", Vec::new())),
        SelectStep::Done => return Ok(("done", Vec::new())),
    };

    Ok((name, hex_of(ids).map_err(Refusal::Binding)?))
}

/// What a plan's step handed out, packed: the ids whose bases to look up, or the entries.
pub(crate) enum Handed {
    Nothing,
    Ids(Vec<u8>),
    Entries(Vec<u8>),
}

/// A plan's next step: its name, and what it handed out, packed.
pub(crate) fn plan_step(
    plan: &mut Plan,
    max_ids: usize,
) -> Result<(&'static str, Handed), Refusal> {
    match plan.step(max_ids).map_err(Refusal::Walk)? {
        PlanStep::Bases(ids) => Ok(("bases", Handed::Ids(hex_of(ids).map_err(Refusal::Binding)?))),
        PlanStep::Send(entries) => Ok((
            "send",
            Handed::Entries(entries_of(entries).map_err(Refusal::Binding)?),
        )),
        PlanStep::Wait => Ok(("wait", Handed::Nothing)),
        PlanStep::Done => Ok(("done", Handed::Nothing)),
    }
}

fn entries_of(entries: &[Entry]) -> Result<Vec<u8>, Fault> {
    let no_room = Fault::NoRoom {
        what: "the entries handed out",
    };
    let len = entries.len().checked_mul(PAIR).ok_or(no_room)?;
    let mut out = Vec::new();

    out.try_reserve_exact(len).map_err(|_| no_room)?;

    for e in entries {
        out.extend_from_slice(&e.id.hex());
        out.extend_from_slice(&e.base.map_or(NO_BASE, |b| b.hex()));
    }

    Ok(out)
}

/// The known ids, packed: counted first, so that the room is reserved at once.
pub(crate) fn known_of(select: &Select) -> Result<Vec<u8>, Refusal> {
    let no_room = Refusal::Binding(Fault::NoRoom {
        what: "the ids known",
    });
    let len = select
        .known()
        .map_err(Refusal::Walk)?
        .count()
        .checked_mul(ID_HEX)
        .ok_or(no_room)?;
    let mut out = Vec::new();

    out.try_reserve_exact(len).map_err(|_| no_room)?;

    for id in select.known().map_err(Refusal::Walk)? {
        out.extend_from_slice(&id.hex());
    }

    Ok(out)
}

/// Gives the selection every answer packed in `packed`, once the whole buffer has been read and
/// found packed so: one that is not is [`Fault::BadAnswers`], and gives none. A broken selection
/// refuses any buffer, an empty one too.
pub(crate) fn answer_all(select: &mut Select, packed: &[u8]) -> Result<(), Refusal> {
    select.check_unbroken().map_err(Refusal::Walk)?;

    for answer in Answers(packed) {
        answer.map_err(Refusal::Binding)?;
    }

    for answer in Answers(packed) {
        let (id, found) = answer.map_err(Refusal::Binding)?;

        select.answer(id, found).map_err(Refusal::Walk)?;
    }

    Ok(())
}

/// Gives the plan every base packed in `packed`, once the whole buffer has been read: records of
/// 80 bytes, else [`Fault::BadAnswers`], and none is given. A broken plan refuses any.
pub(crate) fn bases_all(plan: &mut Plan, packed: &[u8]) -> Result<(), Refusal> {
    plan.check_unbroken().map_err(Refusal::Walk)?;

    let (records, []) = packed.as_chunks::<PAIR>() else {
        return Err(Refusal::Binding(Fault::BadAnswers));
    };

    if !records.iter().all(|r| pair(r).is_some()) {
        return Err(Refusal::Binding(Fault::BadAnswers));
    }

    for r in records {
        let (id, base) = pair(r).ok_or(Refusal::Binding(Fault::BadAnswers))?;

        plan.answer(id, base).map_err(Refusal::Walk)?;
    }

    Ok(())
}

fn pair(record: &[u8; PAIR]) -> Option<(ObjectId, Option<ObjectId>)> {
    let (id, base) = record.split_at(ID_HEX);
    let id = ObjectId::from_hex(id)?;

    if base == NO_BASE {
        return Some((id, None));
    }

    Some((id, Some(ObjectId::from_hex(base)?)))
}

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

fn record(packed: &[u8]) -> Result<((ObjectId, Found<'_>), &[u8]), Fault> {
    let (hex, rest) = packed.split_at_checked(ID_HEX).ok_or(Fault::BadAnswers)?;
    let id = ObjectId::from_hex(hex).ok_or(Fault::BadAnswers)?;
    let (&what, rest) = rest.split_first().ok_or(Fault::BadAnswers)?;
    let read = match what {
        b'm' => return Ok(((id, Found::Missing), rest)),
        b'u' => {
            let (&kind, rest) = rest.split_first().ok_or(Fault::BadAnswers)?;

            return Ok(((id, Found::Unread(kind_byte(kind)?)), rest));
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

fn kind_byte(byte: u8) -> Result<ObjectType, Fault> {
    match byte {
        b'c' => Ok(ObjectType::Commit),
        b'r' => Ok(ObjectType::Tree),
        b't' => Ok(ObjectType::Tag),
        b'b' => Ok(ObjectType::Blob),
        _ => Err(Fault::BadAnswers),
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::disallowed_macros, clippy::disallowed_methods)]

    use super::*;

    const A: ObjectId = ObjectId([0xa0; 20]);
    const B: ObjectId = ObjectId([0xb0; 20]);

    fn hex(id: ObjectId) -> Vec<u8> {
        id.hex().to_vec()
    }

    #[test]
    fn answers_are_missing_unread_of_a_type_or_a_body_and_nothing_else() {
        let mut body = hex(B);

        body.push(b'r');
        body.extend_from_slice(&3u64.to_le_bytes());
        body.extend_from_slice(b"abc");

        let packed = [hex(A), vec![b'm'], hex(B), vec![b'u', b'b'], body].concat();
        let read: Vec<_> = Answers(&packed).collect();

        assert_eq!(
            read,
            [
                Ok((A, Found::Missing)),
                Ok((B, Found::Unread(ObjectType::Blob))),
                Ok((B, Found::Body(Read::Tree, b"abc"))),
            ]
        );

        for bad in [
            [hex(A), vec![b's']].concat(),
            [hex(A), vec![b'u', b'x']].concat(),
        ] {
            assert_eq!(
                Answers(&bad).last(),
                Some(Err(Fault::BadAnswers)),
                "{bad:?}"
            );
        }
    }

    #[test]
    fn ids_are_refused_by_their_lengths_as_they_would_be_once_read() {
        let limits = Limits { max_bytes: 40 };

        assert_eq!(check_ids_len(40, 40, limits), Ok(()));
        assert_eq!(
            check_ids_len(41, 0, limits),
            Err(Refusal::Binding(Fault::BadIds))
        );
        assert_eq!(
            check_ids_len(80, 40, limits),
            Err(Refusal::Walk(WalkError::TooLarge { max: 40 }))
        );
        assert_eq!(
            check_ids_len(u64::MAX - 15, u64::MAX - 15, limits),
            Err(Refusal::Walk(WalkError::TooLarge { max: 40 }))
        );
    }

    #[test]
    fn a_selection_and_its_plan_are_driven_through_the_translation() {
        let limits = Limits { max_bytes: 1 << 20 };
        let mut select = selection(&hex(A), b"", false, limits).unwrap();

        assert_eq!(select_step(&mut select, 400), Ok(("expand", hex(A))));
        select.page(grove_format::walk::Page::Last(&[A])).unwrap();
        assert_eq!(select_step(&mut select, 400), Ok(("look", hex(A))));
        assert_eq!(
            answer_all(&mut select, &[hex(A), vec![b'u', b'b']].concat()),
            Ok(())
        );
        assert_eq!(select_step(&mut select, 400), Ok(("done", vec![])));
        assert_eq!(known_of(&select), Ok(vec![]));

        let mut plan = select.plan(false).unwrap();
        let Ok(("bases", Handed::Ids(ids))) = plan_step(&mut plan, 4096) else {
            panic!("a plan of one blob asks its base");
        };

        assert_eq!(ids, hex(A));
        assert_eq!(bases_all(&mut plan, &[A.hex(), NO_BASE].concat()), Ok(()));

        let Ok(("send", Handed::Entries(entries))) = plan_step(&mut plan, 400) else {
            panic!("a made plan sends");
        };

        assert_eq!(entries, [A.hex(), NO_BASE].concat());
    }

    #[test]
    fn a_base_crosses_as_an_id_and_its_base_or_forty_zeros() {
        let whole: [u8; PAIR] = [A.hex(), NO_BASE].concat().try_into().unwrap();
        let delta: [u8; PAIR] = [A.hex(), B.hex()].concat().try_into().unwrap();

        assert_eq!(pair(&whole), Some((A, None)));
        assert_eq!(pair(&delta), Some((A, Some(B))));
        assert_eq!(
            entries_of(&[
                Entry { id: A, base: None },
                Entry {
                    id: B,
                    base: Some(A)
                }
            ]),
            Ok([whole, [B.hex(), A.hex()].concat().try_into().unwrap()].concat())
        );
    }
}

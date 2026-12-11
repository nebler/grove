use super::bytes::{into_js_uint8_array, with_borrowed_bytes};
use super::errors::{Fault, catching_panics, thrown};
use super::handle::{
    ByteCountOverflow, CallError, HandleCell, ManagedHandle, Refusal, run_or_poison,
};
use super::values::{js_number, key, size};
use grove_format::object::{ObjectId, ObjectType};
use grove_format::walk::{Ask, Found, Limits, Reach, Read, Scope, Verdict, WalkError};
use napi::bindgen_prelude::ObjectFinalize;
use napi::{Env, JsBoolean, JsNumber, JsTypedArray, JsUnknown, Result};
use napi_derive::napi;
use std::convert::Infallible;

type StdResult<T, E> = std::result::Result<T, E>;

pub(super) const ID_HEX_LEN: usize = 40;

const STORED_RECORD_LEN: usize = ID_HEX_LEN + 1;

pub(super) const BODY_LEN_BYTES: usize = 8;

const TYPE_COMMIT: u8 = b'c';
const TYPE_TREE: u8 = b'r';
const TYPE_TAG: u8 = b't';
const TYPE_BLOB: u8 = b'b';

const TAG_MISSING: u8 = b'm';
const TAG_SPENT: u8 = b's';
const TAG_UNREAD_TYPED: u8 = b'u';
const TAG_WHOLE_TYPED: u8 = b'w';

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum AnswerTag {
    Missing,
    Spent,
    UnreadBlob,
    UnreadTyped,
    WholeTyped,
    CommitBody,
    TreeBody,
    TagBody,
}

impl AnswerTag {
    fn from_byte(byte: u8) -> Option<Self> {
        match byte {
            TAG_MISSING => Some(Self::Missing),
            TAG_SPENT => Some(Self::Spent),
            TYPE_BLOB => Some(Self::UnreadBlob),
            TAG_UNREAD_TYPED => Some(Self::UnreadTyped),
            TAG_WHOLE_TYPED => Some(Self::WholeTyped),
            TYPE_COMMIT => Some(Self::CommitBody),
            TYPE_TREE => Some(Self::TreeBody),
            TYPE_TAG => Some(Self::TagBody),
            _ => None,
        }
    }
}

#[napi(object)]
pub struct WalkLimits {
    pub max_bytes: f64,
}

#[napi(custom_finalize)]
pub struct ReachWalk {
    handle: HandleCell<Reach>,
}

impl ManagedHandle for Reach {
    const CLASS: &'static str = "ReachWalk";
    const POISONED: Fault = Fault::Poisoned(
        "this ReachWalk panicked or lost the ids it handed out before, and was thrown away",
    );

    fn held_bytes(&self) -> StdResult<usize, ByteCountOverflow> {
        Ok(Reach::bytes(self))
    }
}

enum Asked {
    Look(Vec<u8>),
    Wait,
    Done,
}

#[napi]
impl ReachWalk {
    #[napi(constructor)]
    pub fn new(
        env: Env,
        limits: WalkLimits,
        targets: JsTypedArray,
        scope: Option<String>,
    ) -> Result<Self> {
        catching_panics(env, || {
            let limits = Limits {
                max_bytes: size(limits.max_bytes, "maxBytes").map_err(|e| thrown(env, &e))?,
            };
            let scope = scope_of(scope.as_deref()).map_err(|e| thrown(env, &e))?;
            let reach =
                with_borrowed_bytes(targets, |targets| build_reach(targets, limits, scope))?;
            Ok(Self {
                handle: HandleCell::new(env, reach.map_err(|e| e.thrown(env))?)?,
            })
        })
    }

    #[napi]
    pub fn tips(&self, env: Env, page: JsTypedArray) -> Result<JsBoolean> {
        catching_panics(env, || {
            let mut state = self.handle.borrow_mut_or_busy(env)?;
            let outcome = with_borrowed_bytes(page, |page| {
                run_or_poison(&mut state, |reach| {
                    reach
                        .check_unbroken()
                        .map_err(|e| CallError::Refused(Refusal::Walk(e)))?;

                    let ids = ids_of(page).map_err(|e| CallError::Refused(Refusal::Addon(e)))?;

                    reach
                        .tips(&ids)
                        .map_err(|e| CallError::<Infallible>::Refused(Refusal::Walk(e)))
                })
            })?;
            let all_met = self.handle.finish_call(env, &mut state, outcome)?;

            env.get_boolean(all_met)
        })
    }

    #[napi]
    pub fn step(&self, env: Env, max_ids: f64) -> Result<JsUnknown> {
        catching_panics(env, || {
            let max_ids = size(max_ids, "maxIds").map_err(|e| thrown(env, &e))?;
            let mut state = self.handle.borrow_mut_or_busy(env)?;
            let outcome = run_or_poison(&mut state, |reach| {
                let asked = match reach.step(max_ids) {
                    Ok(Ask::Look(ids)) => Asked::Look(
                        hex_of(ids).map_err(|e| CallError::OutputLost(thrown(env, &e)))?,
                    ),
                    Ok(Ask::Wait) => Asked::Wait,
                    Ok(Ask::Done) => Asked::Done,
                    Err(e) => return Err(CallError::Refused(Refusal::Walk(e))),
                };

                js_asked(env, asked).map_err(CallError::OutputLost)
            });

            self.handle.finish_call(env, &mut state, outcome)
        })
    }

    #[napi]
    pub fn answer(&self, env: Env, answers: JsTypedArray) -> Result<()> {
        catching_panics(env, || {
            let mut state = self.handle.borrow_mut_or_busy(env)?;
            let outcome = with_borrowed_bytes(answers, |answers| {
                run_or_poison(&mut state, |reach| {
                    answer_all(reach, answers).map_err(CallError::<Infallible>::Refused)
                })
            })?;

            self.handle.finish_call(env, &mut state, outcome)
        })
    }

    #[napi]
    pub fn reached(&self, env: Env, ids: JsTypedArray) -> Result<JsTypedArray> {
        catching_panics(env, || {
            let mut state = self.handle.borrow_mut_or_busy(env)?;
            let outcome = with_borrowed_bytes(ids, |ids| {
                run_or_poison(&mut state, |reach| {
                    reached_flags(reach, ids).map_err(CallError::<Infallible>::Refused)
                })
            })?;
            let flags = self.handle.finish_call(env, &mut state, outcome)?;

            into_js_uint8_array(env, flags)
        })
    }

    #[napi]
    pub fn mark(&self, env: Env, stored: JsTypedArray) -> Result<JsTypedArray> {
        catching_panics(env, || {
            let mut state = self.handle.borrow_mut_or_busy(env)?;
            let outcome = with_borrowed_bytes(stored, |stored| {
                run_or_poison(&mut state, |reach| {
                    mark_verdicts(reach, stored).map_err(CallError::<Infallible>::Refused)
                })
            })?;
            let verdicts = self.handle.finish_call(env, &mut state, outcome)?;

            into_js_uint8_array(env, verdicts)
        })
    }

    #[napi]
    pub fn work(&self, env: Env) -> Result<JsNumber> {
        catching_panics(env, || {
            let mut state = self.handle.borrow_mut_or_busy(env)?;
            let outcome = run_or_poison(&mut state, |reach| {
                Ok::<_, CallError<Infallible>>(reach.work())
            });
            let work = self.handle.finish_call(env, &mut state, outcome)?;

            env.create_double(js_number(work, "work").map_err(|e| thrown(env, &e))?)
        })
    }

    #[napi]
    pub fn close(&self, env: Env) -> Result<()> {
        catching_panics(env, || self.handle.close(env))
    }
}

impl ObjectFinalize for ReachWalk {
    fn finalize(self, env: Env) -> Result<()> {
        self.handle.finalize(env)
    }
}

fn build_reach(targets: &[u8], limits: Limits, scope: Scope) -> StdResult<Reach, Refusal> {
    let (count, []) = targets.as_chunks::<ID_HEX_LEN>() else {
        return Err(Refusal::Addon(Fault::BadIds));
    };

    Reach::check_targets(count.len(), limits).map_err(Refusal::Walk)?;

    let ids = ids_of(targets).map_err(Refusal::Addon)?;

    match scope {
        Scope::History => Reach::history(&ids, limits).map_err(Refusal::Walk),
        Scope::Everything => Ok(Reach::everything(limits)),
    }
}

fn scope_of(name: Option<&str>) -> StdResult<Scope, Fault> {
    match name {
        None | Some("history") => Ok(Scope::History),
        Some("everything") => Ok(Scope::Everything),
        Some(_) => Err(Fault::BadScope),
    }
}

pub(super) fn ids_of(packed: &[u8]) -> StdResult<Vec<ObjectId>, Fault> {
    let (ids, []) = packed.as_chunks::<ID_HEX_LEN>() else {
        return Err(Fault::BadIds);
    };
    let mut out = Vec::new();

    out.try_reserve_exact(ids.len())
        .map_err(|_| Fault::OutOfMemory)?;

    for hex in ids {
        out.push(ObjectId::from_hex(hex).ok_or(Fault::BadIds)?);
    }

    Ok(out)
}

pub(super) fn hex_of(ids: &[ObjectId]) -> StdResult<Vec<u8>, Fault> {
    let len = ids
        .len()
        .checked_mul(ID_HEX_LEN)
        .ok_or(Fault::OutOfMemory)?;
    let mut out = Vec::new();

    out.try_reserve_exact(len).map_err(|_| Fault::OutOfMemory)?;

    for id in ids {
        out.extend_from_slice(&id.hex());
    }

    Ok(out)
}

fn js_asked(env: Env, asked: Asked) -> Result<JsUnknown> {
    match asked {
        Asked::Look(ids) => Ok(into_js_uint8_array(env, ids)?.into_unknown()),
        Asked::Wait => Ok(key(env, "wait")?.into_unknown()),
        Asked::Done => Ok(key(env, "done")?.into_unknown()),
    }
}

fn answer_all(reach: &mut Reach, packed: &[u8]) -> StdResult<(), Refusal> {
    reach.check_unbroken().map_err(Refusal::Walk)?;

    read_answers(packed, answer_accepts, |id, found| reach.answer(id, found))
}

fn reached_flags(reach: &Reach, packed: &[u8]) -> StdResult<Vec<u8>, Refusal> {
    reach.check_unbroken().map_err(Refusal::Walk)?;

    let (ids, []) = packed.as_chunks::<ID_HEX_LEN>() else {
        return Err(Refusal::Addon(Fault::BadIds));
    };

    if !ids.iter().all(|hex| valid_hex(hex)) {
        return Err(Refusal::Addon(Fault::BadIds));
    }

    reach.check_finished().map_err(Refusal::Walk)?;

    let mut out = Vec::new();

    out.try_reserve_exact(ids.len())
        .map_err(|_| Refusal::Addon(Fault::OutOfMemory))?;

    for hex in ids {
        let id = ObjectId::from_hex(hex).ok_or(Refusal::Addon(Fault::BadIds))?;

        out.push(u8::from(reach.reached(&id).map_err(Refusal::Walk)?));
    }

    Ok(out)
}

fn mark_verdicts(reach: &mut Reach, packed: &[u8]) -> StdResult<Vec<u8>, Refusal> {
    reach.check_unbroken().map_err(Refusal::Walk)?;

    let (records, []) = packed.as_chunks::<STORED_RECORD_LEN>() else {
        return Err(Refusal::Addon(Fault::BadStored));
    };

    if !records.iter().all(|r| parse_stored_record(r).is_some()) {
        return Err(Refusal::Addon(Fault::BadStored));
    }

    reach.check_marking().map_err(Refusal::Walk)?;

    let mut out = Vec::new();

    out.try_reserve_exact(records.len())
        .map_err(|_| Refusal::Addon(Fault::OutOfMemory))?;

    for r in records {
        let (id, kind) = parse_stored_record(r).ok_or(Refusal::Addon(Fault::BadStored))?;
        let verdict = reach.mark(&id, kind).map_err(Refusal::Walk)?;

        out.push(match verdict {
            Verdict::Live => 1,
            Verdict::Dead => 0,
        });
    }

    Ok(out)
}

fn object_type_from_byte(byte: u8) -> Option<ObjectType> {
    match byte {
        TYPE_COMMIT => Some(ObjectType::Commit),
        TYPE_TREE => Some(ObjectType::Tree),
        TYPE_TAG => Some(ObjectType::Tag),
        TYPE_BLOB => Some(ObjectType::Blob),
        _ => None,
    }
}

fn read_object_type(rest: &[u8]) -> StdResult<(ObjectType, &[u8]), Fault> {
    let (&kind, remaining) = rest.split_first().ok_or(Fault::BadAnswers)?;
    let kind = object_type_from_byte(kind).ok_or(Fault::BadAnswers)?;

    Ok((kind, remaining))
}

fn read_body_answer(read: Read, rest: &[u8]) -> StdResult<(Found<'_>, &[u8]), Fault> {
    let (len, rest) = rest
        .split_first_chunk::<BODY_LEN_BYTES>()
        .ok_or(Fault::BadAnswers)?;
    let len = usize::try_from(u64::from_le_bytes(*len)).map_err(|_| Fault::BadAnswers)?;
    let (body, remaining) = rest.split_at_checked(len).ok_or(Fault::BadAnswers)?;

    Ok((Found::Body(read, body), remaining))
}

fn parse_stored_record(record: &[u8; STORED_RECORD_LEN]) -> Option<(ObjectId, ObjectType)> {
    let (hex, [kind]) = record.split_first_chunk::<ID_HEX_LEN>()? else {
        return None;
    };
    let kind = object_type_from_byte(*kind)?;

    Some((ObjectId::from_hex(hex)?, kind))
}

#[derive(Debug, PartialEq, Eq)]
pub(super) struct Answer<'a> {
    pub(super) id_hex: &'a [u8; ID_HEX_LEN],
    pub(super) found: Found<'a>,
}

struct ParsedAnswer<'a> {
    answer: Answer<'a>,
    remaining: &'a [u8],
}

pub(super) type Accepts = fn(AnswerTag) -> bool;

pub(super) struct Answers<'a> {
    packed: &'a [u8],
    accepts: Accepts,
}

impl<'a> Answers<'a> {
    pub(super) fn new(packed: &'a [u8], accepts: Accepts) -> Self {
        Self { packed, accepts }
    }
}

impl<'a> Iterator for Answers<'a> {
    type Item = StdResult<Answer<'a>, Fault>;

    fn next(&mut self) -> Option<Self::Item> {
        if self.packed.is_empty() {
            return None;
        }

        match parse_answer(self.packed, self.accepts) {
            Ok(ParsedAnswer { answer, remaining }) => {
                self.packed = remaining;
                Some(Ok(answer))
            }
            Err(error) => {
                self.packed = &[];
                Some(Err(error))
            }
        }
    }
}

pub(super) fn read_answers(
    packed: &[u8],
    accepts: Accepts,
    mut give: impl FnMut(ObjectId, Found<'_>) -> StdResult<(), WalkError>,
) -> StdResult<(), Refusal> {
    for answer in Answers::new(packed, accepts) {
        if !valid_hex(answer?.id_hex) {
            return Err(Fault::BadAnswers.into());
        }
    }

    for answer in Answers::new(packed, accepts) {
        let Answer { id_hex, found } = answer?;

        give(ObjectId::from_hex(id_hex).ok_or(Fault::BadAnswers)?, found)?;
    }

    Ok(())
}

pub(super) fn valid_hex(hex: &[u8]) -> bool {
    hex.iter().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn answer_accepts(tag: AnswerTag) -> bool {
    match tag {
        AnswerTag::Missing
        | AnswerTag::Spent
        | AnswerTag::UnreadBlob
        | AnswerTag::CommitBody
        | AnswerTag::TreeBody
        | AnswerTag::TagBody => true,
        AnswerTag::UnreadTyped | AnswerTag::WholeTyped => false,
    }
}

fn parse_answer(packed: &[u8], accepts: Accepts) -> StdResult<ParsedAnswer<'_>, Fault> {
    let (id_hex, rest) = packed
        .split_first_chunk::<ID_HEX_LEN>()
        .ok_or(Fault::BadAnswers)?;
    let (&tag, rest) = rest.split_first().ok_or(Fault::BadAnswers)?;
    let tag = AnswerTag::from_byte(tag).ok_or(Fault::BadAnswers)?;

    if !accepts(tag) {
        return Err(Fault::BadAnswers);
    }

    let (found, remaining) = match tag {
        AnswerTag::Missing => (Found::Missing, rest),
        AnswerTag::Spent => (Found::Spent, rest),
        AnswerTag::UnreadBlob => (Found::Unread(ObjectType::Blob), rest),
        AnswerTag::UnreadTyped => {
            let (kind, remaining) = read_object_type(rest)?;

            (Found::Unread(kind), remaining)
        }
        AnswerTag::WholeTyped => {
            let (kind, remaining) = read_object_type(rest)?;

            (Found::Whole(kind), remaining)
        }
        AnswerTag::CommitBody => read_body_answer(Read::Commit, rest)?,
        AnswerTag::TreeBody => read_body_answer(Read::Tree, rest)?,
        AnswerTag::TagBody => read_body_answer(Read::Tag, rest)?,
    };

    Ok(ParsedAnswer {
        answer: Answer { id_hex, found },
        remaining,
    })
}

#[cfg(test)]
mod tests {
    #![allow(clippy::disallowed_macros, clippy::disallowed_methods)]

    use super::*;
    use crate::bytes::try_copy_bytes;
    use crate::handle::{CallOutcome, HandleState};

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

    fn open() -> HandleState<Reach> {
        HandleState::Open(Reach::history(&[B], Limits { max_bytes: 1 << 20 }).unwrap())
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
    fn packed_output_vectors_have_exact_capacity_equal_to_length() {
        let packed_ids = hex_of(&[A, B, A]).unwrap();
        let copied = try_copy_bytes(b"exact-length-payload").unwrap();

        assert_eq!(packed_ids.capacity(), packed_ids.len());
        assert_eq!(copied.capacity(), copied.len());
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
        let read: Vec<_> = Answers::new(&packed, answer_accepts)
            .map(|answer| {
                answer.map(|Answer { id_hex, found }| (ObjectId::from_hex(id_hex).unwrap(), found))
            })
            .collect();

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
    fn a_malformed_answer_batch_gives_no_answer() {
        let good = [hex(A), vec![b'm']].concat();
        let cases = [
            [good.clone(), hex(B)].concat(),
            [good.clone(), hex(B), vec![b'x']].concat(),
            [good.clone(), hex(B), vec![b'u', b'b']].concat(),
            [good.clone(), hex(B), vec![b'w', b'c']].concat(),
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
            let mut reach = Reach::history(&[B], Limits { max_bytes: 1 << 20 }).unwrap();
            let reach = &mut reach;

            reach.tips(&[A]).unwrap();
            assert!(matches!(reach.step(400), Ok(Ask::Look(_))));
            assert_eq!(
                answer_all(reach, &packed),
                Err(Refusal::Addon(Fault::BadAnswers))
            );
            assert_eq!(answer_all(reach, &good), Ok(()));
        }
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
        let mut reach = build_reach(&[], limits, Scope::Everything).unwrap();
        let stored = |id: ObjectId, kind: u8| [hex(id), vec![kind]].concat();
        let page = [stored(A, b'c'), stored(B, b'b')].concat();

        reach.tips(&[A]).unwrap();
        assert_eq!(
            mark_verdicts(&mut reach, &page),
            Err(Refusal::Walk(WalkError::Unfinished))
        );
        assert!(matches!(reach.step(400), Ok(Ask::Look(_))));
        answer_all(&mut reach, &[hex(A), vec![b'm']].concat()).unwrap();
        assert!(matches!(reach.step(400), Ok(Ask::Done)));
        assert_eq!(mark_verdicts(&mut reach, &page), Ok(vec![1, 0]));
        assert_eq!(mark_verdicts(&mut reach, b""), Ok(vec![]));

        for bad in [
            page[..40].to_vec(),
            [page.clone(), vec![b'c']].concat(),
            stored(A, b'x'),
            stored(A, b'c').to_ascii_uppercase(),
        ] {
            assert_eq!(
                mark_verdicts(&mut reach, &bad),
                Err(Refusal::Addon(Fault::BadStored)),
                "{bad:?}"
            );
        }

        let mut history = build_reach(&[], limits, Scope::History).unwrap();

        assert!(matches!(history.step(400), Ok(Ask::Done)));
        assert_eq!(
            mark_verdicts(&mut history, b""),
            Err(Refusal::Walk(WalkError::NotEverything))
        );
    }

    #[test]
    fn a_walk_whose_call_panicked_or_lost_its_ids_is_thrown_away_and_a_refusal_keeps_it() {
        let mut state = open();
        let refused: CallOutcome<(), ()> = run_or_poison(&mut state, |reach| {
            reach
                .answer(A, Found::Missing)
                .map_err(|e| CallError::Refused(Refusal::Walk(e)))
        });
        let kept: CallOutcome<u64, ()> = run_or_poison(&mut state, |reach| Ok(reach.work()));

        assert_eq!(
            refused,
            CallOutcome::Returned(Err(CallError::Refused(Refusal::Walk(WalkError::Unasked {
                id: A
            }))))
        );
        assert_eq!(kept, CallOutcome::Returned(Ok(0)));

        let lost: CallOutcome<(), &str> =
            run_or_poison(&mut state, |_| Err(CallError::OutputLost("no room")));
        let after: CallOutcome<u64, &str> = run_or_poison(&mut state, |reach| Ok(reach.work()));

        assert_eq!(
            lost,
            CallOutcome::Returned(Err(CallError::OutputLost("no room")))
        );
        assert_eq!(after, CallOutcome::Poisoned);

        let mut state = open();
        let panicked: CallOutcome<(), ()> = run_or_poison(&mut state, |_| panic!("on purpose"));
        let after: CallOutcome<u64, ()> = run_or_poison(&mut state, |reach| Ok(reach.work()));

        assert_eq!(panicked, CallOutcome::Panicked(String::from("on purpose")));
        assert_eq!(after, CallOutcome::Poisoned);

        let mut state: HandleState<Reach> = HandleState::Closed;
        let after: CallOutcome<u64, ()> = run_or_poison(&mut state, |reach| Ok(reach.work()));

        assert_eq!(after, CallOutcome::Closed);
    }
}

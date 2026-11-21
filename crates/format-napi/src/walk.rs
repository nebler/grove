//! The addon's [`ReachWalk`]: the core's [`Reach`] over commits and tags ([`Scope::History`]),
//! which a fetch's driver asks which of its wants and haves the refs reach, or over everything
//! ([`Scope::Everything`]), which gc's driver asks what it keeps of each stored object
//! ([`Reach::mark`]). It is kept between
//! calls as [`super::pack::PackIngest`] is, by the same rules: every method takes `&self` and borrows the
//! walk's state for its whole length (a call made while one runs throws `napi.busy`), runs inside
//! `unwound`, and runs its call into the core inside a second catch, `guarded`, that throws the
//! walk away after a panic; V8 is told what the walk holds ([`Reach::bytes`]) after every call;
//! and [`ReachWalk::close`] frees it at once.
//!
//! Ids cross packed, in one buffer, never as an array of strings: 40 lowercase hex digits each,
//! one after another, with nothing between. A batch of answers is one buffer too, read where it
//! lies, its bodies borrowed from it for the call: for each answer, the id in 40 lowercase hex
//! digits, then one byte, `m` (the object is missing), `s` (the budget ran out at it), `b` (a
//! blob, there and not read), or `c`, `r` or `t` (its body follows, a commit's, a tree's or a
//! tag's), and for a body its length in 8 bytes, a little-endian number, then the body. The
//! whole buffer is read before any answer is given, so a buffer not packed so changes nothing.
//! Stored objects to mark cross as one buffer too: for each, its id in 40 lowercase hex digits
//! and its type in one byte, `c`, `r`, `t` or `b`, every record read before any is marked.
//! `index.d.ts` says the same, for JavaScript.
//!
//! What it allocates in Rust beside the core: the targets' ids (once their count is within the
//! walk's limit), a page's ids, and the ids asked whether they were reached, decoded into a
//! vector reserved at once, fallibly, and freed as the call returns; the ids a step hands out, 40 bytes an id, reserved at once, fallibly, and moved
//! out; a byte an id for what `reached` answers, and a byte an object for what `mark` answers,
//! each reserved at once, fallibly, and moved out; and,
//! once a walk, napi's box of it, the cell of its finalizer and its entry in napi's map of
//! instances, as for a `PackIngest` (lib.rs says which).

use super::bytes::{into_js_uint8_array, with_borrowed_bytes};
use super::errors::{Fault, thrown, unwound};
use super::kept::{Failed, Held, Kept, Refusal, guarded};
use super::values::{js_number, key, size};
use grove_format::object::{ObjectId, ObjectType};
use grove_format::walk::{Ask, Found, Limits, Reach, Read, Scope, Verdict, WalkError};
use napi::bindgen_prelude::ObjectFinalize;
use napi::{Env, JsBoolean, JsNumber, JsTypedArray, JsUnknown, Result};
use napi_derive::napi;
use std::convert::Infallible;

type StdResult<T, E> = std::result::Result<T, E>;

/// The digits of one id as it crosses.
pub(super) const ID_HEX_LEN: usize = 40;

/// A stored object to mark as it crosses: its id's digits and its type's byte.
const STORED_RECORD_LEN: usize = ID_HEX_LEN + 1;

pub(super) const BODY_LEN_BYTES: usize = 8;
pub(super) const ANSWER_MISSING: u8 = b'm';
pub(super) const ANSWER_SPENT: u8 = b's';
pub(super) const ANSWER_UNREAD_BLOB: u8 = b'b';
pub(super) const ANSWER_UNREAD_TYPED: u8 = b'u';
pub(super) const ANSWER_WHOLE_TYPED: u8 = b'w';
pub(super) const KIND_COMMIT: u8 = b'c';
pub(super) const KIND_TREE: u8 = b'r';
pub(super) const KIND_TAG: u8 = b't';
pub(super) const KIND_BLOB: u8 = b'b';

/// The limits of a walk: [`Limits`], a whole number from 0 to `MAX_SIZE`.
#[napi(object)]
pub struct WalkLimits {
    pub max_bytes: f64,
}

/// Which of some targets the refs reach, through commits and tags, or everything they reach:
/// the core's [`Reach`] in [`Scope::History`] or [`Scope::Everything`], kept between calls.
#[napi(custom_finalize)]
pub struct ReachWalk {
    kept: Kept<Reach>,
}

impl Held for Reach {
    const CLASS: &'static str = "ReachWalk";
    const POISONED: Fault = Fault::Poisoned(
        "this ReachWalk panicked or lost the ids it handed out before, and was thrown away",
    );

    fn bytes(&self) -> Option<usize> {
        Some(Reach::bytes(self))
    }
}

/// What a step asks, made a Rust value before any JavaScript value is made.
enum Asked {
    Look(Vec<u8>),
    Wait,
    Done,
}

#[napi]
impl ReachWalk {
    /// A walk in `scope` (`history`, or none, or `everything`) that looks for `targets` (packed
    /// ids), holding at most `limits.max_bytes` of its own. The limits come first, as a
    /// `PackIngest`'s do: reading them may run a getter, which must not find the targets
    /// borrowed. Then the scope, then the targets.
    #[napi(constructor)]
    pub fn new(
        env: Env,
        limits: WalkLimits,
        targets: JsTypedArray,
        scope: Option<String>,
    ) -> Result<Self> {
        unwound(env, || {
            let limits = Limits {
                max_bytes: size(limits.max_bytes, "maxBytes").map_err(|e| thrown(env, &e))?,
            };
            let scope = scope_of(scope.as_deref()).map_err(|e| thrown(env, &e))?;
            let made = with_borrowed_bytes(targets, |targets| made(targets, limits, scope))?;
            Ok(Self {
                kept: Kept::new(env, made.map_err(|e| e.thrown(env))?)?,
            })
        })
    }

    /// Takes a page of the refs' ids, packed; true where the driver may stop reading refs.
    #[napi]
    pub fn tips(&self, env: Env, page: JsTypedArray) -> Result<JsBoolean> {
        unwound(env, || {
            // Taken before the bytes are, so that a busy walk's error is made with no borrow of
            // them, as `PackIngest::give_base` does.
            let mut state = self.kept.borrow_mut_or_busy(env)?;
            let called = with_borrowed_bytes(page, |page| {
                guarded(&mut state, |reach| {
                    reach
                        .check_unbroken()
                        .map_err(|e| Failed::Refused(Refusal::Walk(e)))?;

                    let ids = ids_of(page).map_err(|e| Failed::Refused(Refusal::Addon(e)))?;

                    reach
                        .tips(&ids)
                        .map_err(|e| Failed::<Infallible>::Refused(Refusal::Walk(e)))
                })
            })?;
            let all_met = self.kept.finish_call(env, &mut state, called)?;

            env.get_boolean(all_met)
        })
    }

    /// What the walk needs next: at most `max_ids` ids to look up (packed), `"wait"`, or
    /// `"done"`.
    #[napi]
    pub fn step(&self, env: Env, max_ids: f64) -> Result<JsUnknown> {
        unwound(env, || {
            let max_ids = size(max_ids, "maxIds").map_err(|e| thrown(env, &e))?;
            let mut state = self.kept.borrow_mut_or_busy(env)?;
            let called = guarded(&mut state, |reach| {
                let asked = match reach.step(max_ids) {
                    Ok(Ask::Look(ids)) => {
                        Asked::Look(hex_of(ids).map_err(|e| Failed::Lost(thrown(env, &e)))?)
                    }
                    Ok(Ask::Wait) => Asked::Wait,
                    Ok(Ask::Done) => Asked::Done,
                    Err(e) => return Err(Failed::Refused(Refusal::Walk(e))),
                };

                js_asked(env, asked).map_err(Failed::Lost)
            });

            self.kept.finish_call(env, &mut state, called)
        })
    }

    /// Answers a batch of ids the walk handed out, packed as the module says, in one call; the
    /// bodies are read where they lie.
    #[napi]
    pub fn answer(&self, env: Env, answers: JsTypedArray) -> Result<()> {
        unwound(env, || {
            let mut state = self.kept.borrow_mut_or_busy(env)?;
            let called = with_borrowed_bytes(answers, |answers| {
                guarded(&mut state, |reach| {
                    answer_all(reach, answers).map_err(Failed::<Infallible>::Refused)
                })
            })?;

            self.kept.finish_call(env, &mut state, called)
        })
    }

    /// For each of `ids` (packed), whether the walk reached it: a byte each, 1 or 0. Only once a
    /// step has said `"done"`.
    #[napi]
    pub fn reached(&self, env: Env, ids: JsTypedArray) -> Result<JsTypedArray> {
        unwound(env, || {
            let mut state = self.kept.borrow_mut_or_busy(env)?;
            let called = with_borrowed_bytes(ids, |ids| {
                guarded(&mut state, |reach| {
                    flags(reach, ids).map_err(Failed::<Infallible>::Refused)
                })
            })?;
            let flags = self.kept.finish_call(env, &mut state, called)?;

            into_js_uint8_array(env, flags)
        })
    }

    /// gc's verdict on each of `stored` (packed as the module says): a byte each, 1 to keep it
    /// and 0 to delete it. Only once a step has said `"done"`, of a walk over everything.
    #[napi]
    pub fn mark(&self, env: Env, stored: JsTypedArray) -> Result<JsTypedArray> {
        unwound(env, || {
            let mut state = self.kept.borrow_mut_or_busy(env)?;
            let called = with_borrowed_bytes(stored, |stored| {
                guarded(&mut state, |reach| {
                    verdicts(reach, stored).map_err(Failed::<Infallible>::Refused)
                })
            })?;
            let verdicts = self.kept.finish_call(env, &mut state, called)?;

            into_js_uint8_array(env, verdicts)
        })
    }

    /// The work the walk has done ([`Reach::work`]).
    #[napi]
    pub fn work(&self, env: Env) -> Result<JsNumber> {
        unwound(env, || {
            let mut state = self.kept.borrow_mut_or_busy(env)?;
            let called = guarded(&mut state, |reach| {
                Ok::<_, Failed<Infallible>>(reach.work())
            });
            let work = self.kept.finish_call(env, &mut state, called)?;

            env.create_double(js_number(work, "work").map_err(|e| thrown(env, &e))?)
        })
    }

    /// Frees the walk now. Every later call, `close` too, throws `napi.closed`; closing one
    /// thrown away does not.
    #[napi]
    pub fn close(&self, env: Env) -> Result<()> {
        unwound(env, || self.kept.close(env))
    }
}

impl ObjectFinalize for ReachWalk {
    fn finalize(self, env: Env) -> Result<()> {
        self.kept.finalize(env)
    }
}

/// The walk for `targets`, packed. Their count is checked against the limit before they are
/// decoded, so that nothing is allocated for more than the walk could hold: a length that is no
/// whole number of ids, then too many ids, then ids that are not hex.
fn made(targets: &[u8], limits: Limits, scope: Scope) -> StdResult<Reach, Refusal> {
    let (count, []) = targets.as_chunks::<ID_HEX_LEN>() else {
        return Err(Refusal::Addon(Fault::BadIds));
    };

    Reach::check_targets(count.len(), limits).map_err(Refusal::Walk)?;

    let ids = ids_of(targets).map_err(Refusal::Addon)?;

    Reach::new(&ids, scope, limits).map_err(Refusal::Walk)
}

/// The scope a walk's name says: `history`, or none, for a fetch's; `everything` for gc's.
fn scope_of(name: Option<&str>) -> StdResult<Scope, Fault> {
    match name {
        None | Some("history") => Ok(Scope::History),
        Some("everything") => Ok(Scope::Everything),
        Some(_) => Err(Fault::BadScope),
    }
}

/// The ids packed in `packed`, 40 lowercase hex digits each: [`Fault::BadIds`] for anything
/// else, [`Fault::OutOfMemory`] if they cannot be held.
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

/// `ids` packed, 40 lowercase hex digits each.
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

/// What a step asks, as JavaScript sees it: the ids moved into a `Uint8Array`, or a static name.
fn js_asked(env: Env, asked: Asked) -> Result<JsUnknown> {
    match asked {
        Asked::Look(ids) => Ok(into_js_uint8_array(env, ids)?.into_unknown()),
        Asked::Wait => Ok(key(env, "wait")?.into_unknown()),
        Asked::Done => Ok(key(env, "done")?.into_unknown()),
    }
}

/// Gives the walk every answer packed in `packed`, once the whole buffer has been read and
/// found packed as the module says: a buffer that is not is [`Fault::BadAnswers`], and gives
/// none. A broken walk refuses any buffer, an empty one too.
fn answer_all(reach: &mut Reach, packed: &[u8]) -> StdResult<(), Refusal> {
    reach.check_unbroken().map_err(Refusal::Walk)?;

    read_answers(packed, record, |id, found| reach.answer(id, found))
}

/// A byte for each of `ids`, packed: 1 where the walk reached it. A broken walk refuses any
/// ids, none too; then ids not packed so are [`Fault::BadIds`]; then a walk not done refuses
/// them, none too.
fn flags(reach: &Reach, packed: &[u8]) -> StdResult<Vec<u8>, Refusal> {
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

/// A byte for each stored object packed in `packed`: 1 where gc keeps it, 0 where it deletes it
/// ([`Reach::mark`]). A broken walk refuses any objects, none too; then objects not packed so
/// are [`Fault::BadStored`]; then a walk that cannot mark refuses them, none too
/// ([`Reach::check_marking`]); then the first object the core refuses ends the call.
fn verdicts(reach: &mut Reach, packed: &[u8]) -> StdResult<Vec<u8>, Refusal> {
    reach.check_unbroken().map_err(Refusal::Walk)?;

    let (records, []) = packed.as_chunks::<STORED_RECORD_LEN>() else {
        return Err(Refusal::Addon(Fault::BadStored));
    };

    if !records.iter().all(|r| stored(r).is_some()) {
        return Err(Refusal::Addon(Fault::BadStored));
    }

    reach.check_marking().map_err(Refusal::Walk)?;

    let mut out = Vec::new();

    out.try_reserve_exact(records.len())
        .map_err(|_| Refusal::Addon(Fault::OutOfMemory))?;

    for r in records {
        let (id, kind) = stored(r).ok_or(Refusal::Addon(Fault::BadStored))?;
        let verdict = reach.mark(&id, kind).map_err(Refusal::Walk)?;

        out.push(match verdict {
            Verdict::Live => 1,
            Verdict::Dead => 0,
        });
    }

    Ok(out)
}

pub(super) fn object_type_from_byte(byte: u8) -> Option<ObjectType> {
    match byte {
        KIND_COMMIT => Some(ObjectType::Commit),
        KIND_TREE => Some(ObjectType::Tree),
        KIND_TAG => Some(ObjectType::Tag),
        KIND_BLOB => Some(ObjectType::Blob),
        _ => None,
    }
}

pub(super) fn read_body_slice(rest: &[u8]) -> StdResult<(&[u8], &[u8]), Fault> {
    let (len, rest) = rest
        .split_first_chunk::<BODY_LEN_BYTES>()
        .ok_or(Fault::BadAnswers)?;
    let len = usize::try_from(u64::from_le_bytes(*len)).map_err(|_| Fault::BadAnswers)?;
    rest.split_at_checked(len).ok_or(Fault::BadAnswers)
}

/// A stored object's id and type, from its record.
fn stored(record: &[u8; STORED_RECORD_LEN]) -> Option<(ObjectId, ObjectType)> {
    let (hex, [kind]) = record.split_first_chunk::<ID_HEX_LEN>()? else {
        return None;
    };
    let kind = object_type_from_byte(*kind)?;

    Some((ObjectId::from_hex(hex)?, kind))
}

/// An answer's ID and body borrow from the packed batch, as does its remaining input.
pub(super) type Record<'a> = ((&'a [u8; ID_HEX_LEN], Found<'a>), &'a [u8]);
type ReadRecord = fn(&[u8]) -> StdResult<Record<'_>, Fault>;

pub(super) struct Answers<'a> {
    packed: &'a [u8],
    record: ReadRecord,
}

impl<'a> Answers<'a> {
    pub(super) fn new(packed: &'a [u8], record: ReadRecord) -> Self {
        Self { packed, record }
    }
}

impl<'a> Iterator for Answers<'a> {
    type Item = StdResult<(&'a [u8; ID_HEX_LEN], Found<'a>), Fault>;

    fn next(&mut self) -> Option<Self::Item> {
        if self.packed.is_empty() {
            return None;
        }

        match (self.record)(self.packed) {
            Ok((answer, rest)) => {
                self.packed = rest;
                Some(Ok(answer))
            }
            Err(error) => {
                self.packed = &[];
                Some(Err(error))
            }
        }
    }
}

/// Validates the entire borrowed batch before giving the core any answer.
pub(super) fn read_answers(
    packed: &[u8],
    record: ReadRecord,
    mut give: impl FnMut(ObjectId, Found<'_>) -> StdResult<(), WalkError>,
) -> StdResult<(), Refusal> {
    for answer in Answers::new(packed, record) {
        if !valid_hex(answer?.0) {
            return Err(Fault::BadAnswers.into());
        }
    }

    for answer in Answers::new(packed, record) {
        let (hex, found) = answer?;

        give(ObjectId::from_hex(hex).ok_or(Fault::BadAnswers)?, found)?;
    }

    Ok(())
}

/// Checks lowercase hex syntax before the pass that decodes each ID.
pub(super) fn valid_hex(hex: &[u8]) -> bool {
    hex.iter().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// The first record of `packed`, and what follows it.
fn record(packed: &[u8]) -> StdResult<Record<'_>, Fault> {
    let (id, rest) = packed
        .split_first_chunk::<ID_HEX_LEN>()
        .ok_or(Fault::BadAnswers)?;
    let (&what, rest) = rest.split_first().ok_or(Fault::BadAnswers)?;
    let read = match what {
        ANSWER_MISSING => return Ok(((id, Found::Missing), rest)),
        ANSWER_SPENT => return Ok(((id, Found::Spent), rest)),
        ANSWER_UNREAD_BLOB => return Ok(((id, Found::Unread(ObjectType::Blob)), rest)),
        KIND_COMMIT => Read::Commit,
        KIND_TREE => Read::Tree,
        KIND_TAG => Read::Tag,
        _ => return Err(Fault::BadAnswers),
    };
    let (body, rest) = read_body_slice(rest)?;

    Ok(((id, Found::Body(read, body)), rest))
}

#[cfg(test)]
mod tests {
    #![allow(clippy::disallowed_macros, clippy::disallowed_methods)]

    use super::*;
    use crate::kept::{Called, State};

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

    fn open() -> State<Reach> {
        State::Open(Reach::new(&[B], Scope::History, Limits { max_bytes: 1 << 20 }).unwrap())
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
        let read: Vec<_> = Answers::new(&packed, record)
            .map(|answer| answer.map(|(id, found)| (ObjectId::from_hex(id).unwrap(), found)))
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
    fn a_batch_not_packed_as_the_module_says_gives_no_answer() {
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
            let mut reach =
                Reach::new(&[B], Scope::History, Limits { max_bytes: 1 << 20 }).unwrap();
            let reach = &mut reach;

            reach.tips(&[A]).unwrap();
            assert!(matches!(reach.step(400), Ok(Ask::Look(_))));
            assert_eq!(
                answer_all(reach, &packed),
                Err(Refusal::Addon(Fault::BadAnswers))
            );
            // A was not answered: it is still out, and answers now.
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
                Err(Refusal::Addon(Fault::BadStored)),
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
    fn a_walk_whose_call_panicked_or_lost_its_ids_is_thrown_away_and_a_refusal_keeps_it() {
        let mut state = open();
        let refused: Called<(), ()> = guarded(&mut state, |reach| {
            reach
                .answer(A, Found::Missing)
                .map_err(|e| Failed::Refused(Refusal::Walk(e)))
        });
        let kept: Called<u64, ()> = guarded(&mut state, |reach| Ok(reach.work()));

        assert_eq!(
            refused,
            Called::Returned(Err(Failed::Refused(Refusal::Walk(WalkError::Unasked {
                id: A
            }))))
        );
        assert_eq!(kept, Called::Returned(Ok(0)));

        let lost: Called<(), &str> = guarded(&mut state, |_| Err(Failed::Lost("no room")));
        let after: Called<u64, &str> = guarded(&mut state, |reach| Ok(reach.work()));

        assert_eq!(lost, Called::Returned(Err(Failed::Lost("no room"))));
        assert_eq!(after, Called::Poisoned);

        let mut state = open();
        let panicked: Called<(), ()> = guarded(&mut state, |_| panic!("on purpose"));
        let after: Called<u64, ()> = guarded(&mut state, |reach| Ok(reach.work()));

        assert_eq!(panicked, Called::Panicked(String::from("on purpose")));
        assert_eq!(after, Called::Poisoned);

        let mut state: State<Reach> = State::Closed;
        let after: Called<u64, ()> = guarded(&mut state, |reach| Ok(reach.work()));

        assert_eq!(after, Called::Closed);
    }
}

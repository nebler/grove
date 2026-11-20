//! The addon's [`ReachWalk`]: the core's [`Reach`] over commits and tags ([`Scope::History`]),
//! which a fetch's driver asks which of its wants and haves the refs reach, or over everything
//! ([`Scope::Everything`]), which gc's driver asks what it keeps of each stored object
//! ([`Reach::mark`]). It is kept between
//! calls as [`super::pack::PackIngest`] is, by the same rules: every method takes `&self` and borrows the
//! walk's state for its whole length (a call made while one runs throws `napi.busy`), runs inside
//! [`unwound`], and runs its call into the core inside a second catch, [`guarded`], that throws the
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

use super::bytes::{bytes, read};
use super::errors::{Fault, thrown, unwound};
use super::values::{js_number, key, size};
use grove_format::object::{ObjectId, ObjectType};
use grove_format::walk::{Ask, Found, Limits, Reach, Read, Scope, Verdict, WalkError};
use napi::bindgen_prelude::ObjectFinalize;
use napi::{Env, Error, JsBoolean, JsNumber, JsTypedArray, JsUnknown, Result};
use napi_derive::napi;
use std::cell::{Cell, RefCell, RefMut};
use std::convert::Infallible;
use std::panic::{AssertUnwindSafe, catch_unwind};

type StdResult<T, E> = std::result::Result<T, E>;

/// The digits of one id as it crosses.
pub(super) const ID_HEX: usize = 40;

/// A stored object to mark as it crosses: its id's digits and its type's byte.
const STORED: usize = 41;

/// The limits of a walk: [`Limits`], a whole number from 0 to `MAX_SIZE`.
#[napi(object)]
pub struct WalkLimits {
    pub max_bytes: f64,
}

/// Which of some targets the refs reach, through commits and tags, or everything they reach:
/// the core's [`Reach`] in [`Scope::History`] or [`Scope::Everything`], kept between calls.
#[napi(custom_finalize)]
pub struct ReachWalk {
    /// Borrowed mutably by each method for its whole length, so that a call JavaScript makes on
    /// this walk while one runs finds it taken and throws `napi.busy`, as a `PackIngest` does.
    state: RefCell<State>,
    /// The bytes V8 has been told this object holds: what the walk holds. Set only while
    /// `state` is borrowed mutably.
    told: Cell<i64>,
}

/// Whether a [`ReachWalk`] has a walk to call.
#[expect(
    clippy::large_enum_variant,
    reason = "one per walk, which napi boxes whole; boxing the walk too would add an allocation that aborts when it fails"
)]
enum State {
    Open(Reach),
    /// A call panicked, or lost the ids a step handed out: the walk is thrown away.
    Poisoned,
    /// [`ReachWalk::close`] freed the walk.
    Closed,
}

/// What a call into the core refused, kept as a Rust value until no bytes of JavaScript's are
/// borrowed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Refusal {
    Walk(WalkError),
    Addon(Fault),
}

impl Refusal {
    fn thrown(self, env: Env) -> Error {
        match self {
            Self::Walk(e) => thrown(env, &e),
            Self::Addon(e) => thrown(env, &e),
        }
    }
}

/// How a call on a kept walk failed. Generic over the error only so that the unit tests can
/// compare it: the addon's is napi's `Error`, which has no `PartialEq`.
#[derive(Debug, PartialEq, Eq)]
enum Failed<E> {
    /// The core or the addon refused; the walk is kept (the core's error breaks it for good).
    Refused(Refusal),
    /// The ids a step handed out could not be made a JavaScript value: they are lost, and the
    /// walk, which waits for their answers, is thrown away.
    Lost(E),
}

/// What a call on a kept walk came to, before it is a JavaScript value.
#[derive(Debug, PartialEq, Eq)]
enum Called<T, E> {
    Returned(StdResult<T, Failed<E>>),
    /// The call panicked, with this message; the walk is thrown away.
    Panicked(String),
    /// A call before this one panicked or lost its ids.
    Poisoned,
    Closed,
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
            let made = read(targets, |targets| made(targets, limits, scope))?;
            let this = Self {
                state: RefCell::new(State::Open(made.map_err(|e| e.thrown(env))?)),
                told: Cell::new(0),
            };

            this.tell(env, &*this.entered(env)?)?;

            Ok(this)
        })
    }

    /// Takes a page of the refs' ids, packed; true where the driver may stop reading refs.
    #[napi]
    pub fn tips(&self, env: Env, page: JsTypedArray) -> Result<JsBoolean> {
        unwound(env, || {
            // Taken before the bytes are, so that a busy walk's error is made with no borrow of
            // them, as `PackIngest::give_base` does.
            let mut state = self.entered(env)?;
            let called = read(page, |page| {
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
            let all_met = self.answer_of(env, &mut state, called)?;

            env.get_boolean(all_met)
        })
    }

    /// What the walk needs next: at most `max_ids` ids to look up (packed), `"wait"`, or
    /// `"done"`.
    #[napi]
    pub fn step(&self, env: Env, max_ids: f64) -> Result<JsUnknown> {
        unwound(env, || {
            let max_ids = size(max_ids, "maxIds").map_err(|e| thrown(env, &e))?;
            let mut state = self.entered(env)?;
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

            self.answer_of(env, &mut state, called)
        })
    }

    /// Answers a batch of ids the walk handed out, packed as the module says, in one call; the
    /// bodies are read where they lie.
    #[napi]
    pub fn answer(&self, env: Env, answers: JsTypedArray) -> Result<()> {
        unwound(env, || {
            let mut state = self.entered(env)?;
            let called = read(answers, |answers| {
                guarded(&mut state, |reach| {
                    answer_all(reach, answers).map_err(Failed::<Infallible>::Refused)
                })
            })?;

            self.answer_of(env, &mut state, called)
        })
    }

    /// For each of `ids` (packed), whether the walk reached it: a byte each, 1 or 0. Only once a
    /// step has said `"done"`.
    #[napi]
    pub fn reached(&self, env: Env, ids: JsTypedArray) -> Result<JsTypedArray> {
        unwound(env, || {
            let mut state = self.entered(env)?;
            let called = read(ids, |ids| {
                guarded(&mut state, |reach| {
                    flags(reach, ids).map_err(Failed::<Infallible>::Refused)
                })
            })?;
            let flags = self.answer_of(env, &mut state, called)?;

            bytes(env, flags)
        })
    }

    /// gc's verdict on each of `stored` (packed as the module says): a byte each, 1 to keep it
    /// and 0 to delete it. Only once a step has said `"done"`, of a walk over everything.
    #[napi]
    pub fn mark(&self, env: Env, stored: JsTypedArray) -> Result<JsTypedArray> {
        unwound(env, || {
            let mut state = self.entered(env)?;
            let called = read(stored, |stored| {
                guarded(&mut state, |reach| {
                    verdicts(reach, stored).map_err(Failed::<Infallible>::Refused)
                })
            })?;
            let verdicts = self.answer_of(env, &mut state, called)?;

            bytes(env, verdicts)
        })
    }

    /// The work the walk has done ([`Reach::work`]).
    #[napi]
    pub fn work(&self, env: Env) -> Result<JsNumber> {
        unwound(env, || {
            let mut state = self.entered(env)?;
            let called = guarded(&mut state, |reach| {
                Ok::<_, Failed<Infallible>>(reach.work())
            });
            let work = self.answer_of(env, &mut state, called)?;

            env.create_double(js_number(work, "work").map_err(|e| thrown(env, &e))?)
        })
    }

    /// Frees the walk now. Every later call, `close` too, throws `napi.closed`; closing one
    /// thrown away does not.
    #[napi]
    pub fn close(&self, env: Env) -> Result<()> {
        unwound(env, || {
            let mut state = self.entered(env)?;

            match std::mem::replace(&mut *state, State::Closed) {
                State::Open(_) | State::Poisoned => self.tell(env, &state),
                State::Closed => Err(thrown(env, &Fault::WalkClosed)),
            }
        })
    }

    fn entered(&self, env: Env) -> Result<RefMut<'_, State>> {
        self.state
            .try_borrow_mut()
            .map_err(|_| thrown(env, &Fault::WalkBusy))
    }

    /// What a call came to, made a JavaScript value or `Error`, once V8 is told what the walk
    /// holds now (before the `Error` is made, which can run JavaScript, as a `PackIngest` does).
    fn answer_of<T, E: Into<Error>>(
        &self,
        env: Env,
        state: &mut State,
        called: Called<T, E>,
    ) -> Result<T> {
        if let Err(e) = self.tell(env, state) {
            *state = State::Poisoned;
            return Err(e);
        }

        match called {
            Called::Returned(Ok(value)) => Ok(value),
            Called::Returned(Err(Failed::Refused(e))) => Err(e.thrown(env)),
            Called::Returned(Err(Failed::Lost(e))) => Err(e.into()),
            Called::Panicked(message) => Err(super::errors::error(
                env,
                super::errors::PANIC,
                None,
                grove_format::Blame::Host,
                false,
                &message,
                None,
            )),
            Called::Poisoned => Err(thrown(env, &Fault::WalkPoisoned)),
            Called::Closed => Err(thrown(env, &Fault::WalkClosed)),
        }
    }

    /// Tells V8 how much this object holds now, by `state`, beside what it was told before.
    fn tell(&self, env: Env, state: &State) -> Result<()> {
        let held = match state {
            State::Open(reach) => reach.bytes(),
            State::Poisoned | State::Closed => 0,
        };
        let bad = || {
            thrown(
                env,
                &Fault::BadNumber {
                    name: "the walk's bytes",
                },
            )
        };
        let held = i64::try_from(held).map_err(|_| bad())?;
        let change = held.checked_sub(self.told.get()).ok_or_else(bad)?;

        if change != 0 {
            let mut env = env;

            env.adjust_external_memory(change)?;
            self.told.set(held);
        }

        Ok(())
    }
}

impl ObjectFinalize for ReachWalk {
    /// Tells V8 the memory it was told of is gone, when it collects a walk that was not closed.
    fn finalize(self, mut env: Env) -> Result<()> {
        let told = self.told.get();

        if told != 0 {
            let gone = told
                .checked_neg()
                .ok_or_else(|| Error::from_reason("the bytes told cannot be negated"))?;

            env.adjust_external_memory(gone)?;
        }

        Ok(())
    }
}

/// The walk for `targets`, packed. Their count is checked against the limit before they are
/// decoded, so that nothing is allocated for more than the walk could hold, and so that the
/// addon refuses what the WebAssembly binding refuses by the length alone, in the same order:
/// a length that is no whole number of ids, then too many ids, then ids that are not hex.
fn made(targets: &[u8], limits: Limits, scope: Scope) -> StdResult<Reach, Refusal> {
    let (count, []) = targets.as_chunks::<ID_HEX>() else {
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

/// The second catch, inside [`unwound`]'s: the one that throws the walk away. Makes no
/// JavaScript value of its own unless `call` does, so it can run while bytes JavaScript handed in
/// are borrowed. The walk is moved
/// into the call and back out only if the call returns without losing what it handed out: one
/// whose call panicked may be half way through a change, and one whose ids were lost waits for
/// answers nobody will give. Either is dropped, and `state` stays poisoned for good.
fn guarded<T, E>(
    state: &mut State,
    call: impl FnOnce(&mut Reach) -> StdResult<T, Failed<E>>,
) -> Called<T, E> {
    let mut reach = match std::mem::replace(state, State::Poisoned) {
        State::Open(reach) => reach,
        State::Poisoned => return Called::Poisoned,
        State::Closed => {
            *state = State::Closed;
            return Called::Closed;
        }
    };
    // Unwind safety: after a panic nothing sees the walk again, as `super::pack::guarded` says.
    let ran = catch_unwind(AssertUnwindSafe(move || {
        let result = call(&mut reach);

        (reach, result)
    }));

    match ran {
        Ok((reach, result)) => {
            if !matches!(result, Err(Failed::Lost(_))) {
                *state = State::Open(reach);
            }

            Called::Returned(result)
        }
        Err(payload) => Called::Panicked(super::errors::panic_message(payload.as_ref())),
    }
}

/// The ids packed in `packed`, 40 lowercase hex digits each: [`Fault::BadIds`] for anything
/// else, [`Fault::OutOfMemory`] if they cannot be held.
pub(super) fn ids_of(packed: &[u8]) -> StdResult<Vec<ObjectId>, Fault> {
    let (ids, []) = packed.as_chunks::<ID_HEX>() else {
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
    let len = ids.len().checked_mul(ID_HEX).ok_or(Fault::OutOfMemory)?;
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
        Asked::Look(ids) => Ok(bytes(env, ids)?.into_unknown()),
        Asked::Wait => Ok(key(env, "wait")?.into_unknown()),
        Asked::Done => Ok(key(env, "done")?.into_unknown()),
    }
}

/// Gives the walk every answer packed in `packed`, once the whole buffer has been read and
/// found packed as the module says: a buffer that is not is [`Fault::BadAnswers`], and gives
/// none. A broken walk refuses any buffer, an empty one too.
fn answer_all(reach: &mut Reach, packed: &[u8]) -> StdResult<(), Refusal> {
    reach.check_unbroken().map_err(Refusal::Walk)?;

    for answer in Answers(packed) {
        answer.map_err(Refusal::Addon)?;
    }

    for answer in Answers(packed) {
        let (id, found) = answer.map_err(Refusal::Addon)?;

        reach.answer(id, found).map_err(Refusal::Walk)?;
    }

    Ok(())
}

/// A byte for each of `ids`, packed: 1 where the walk reached it. A broken walk refuses any
/// ids, none too; then ids not packed so are [`Fault::BadIds`]; then a walk not done refuses
/// them, none too.
fn flags(reach: &Reach, packed: &[u8]) -> StdResult<Vec<u8>, Refusal> {
    reach.check_unbroken().map_err(Refusal::Walk)?;

    let (ids, []) = packed.as_chunks::<ID_HEX>() else {
        return Err(Refusal::Addon(Fault::BadIds));
    };

    if !ids.iter().all(|hex| ObjectId::from_hex(hex).is_some()) {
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

    let (records, []) = packed.as_chunks::<STORED>() else {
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

/// The answers packed in a buffer, in order, each borrowing its body from it (`'a`). A record
/// not packed as the module says is [`Fault::BadAnswers`], and ends them.
struct Answers<'a>(&'a [u8]);

impl<'a> Iterator for Answers<'a> {
    type Item = StdResult<(ObjectId, Found<'a>), Fault>;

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
fn record(packed: &[u8]) -> StdResult<((ObjectId, Found<'_>), &[u8]), Fault> {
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

    fn open() -> State {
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

        let mut state = State::Closed;
        let after: Called<u64, ()> = guarded(&mut state, |reach| Ok(reach.work()));

        assert_eq!(after, Called::Closed);
    }
}

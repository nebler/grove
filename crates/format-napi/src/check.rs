//! The addon's [`CheckWalk`]: the core's [`Check`], the walk that decides whether a pushed ref may
//! move, kept between calls by the rules [`super::walk::ReachWalk`] keeps: every method takes
//! `&self` and borrows the check's state for its whole length (a call made while one runs throws
//! `napi.busy`), runs inside `unwound`, and runs its call into the core inside a second catch,
//! `guarded`, that throws the check away after a panic; V8 is told what the check holds
//! ([`Check::bytes`]) after every call; and [`CheckWalk::close`] frees it at once.
//!
//! Ids cross packed, as a `ReachWalk`'s do: 40 lowercase hex digits each, one after another. A
//! root is one such id. A batch of answers is one buffer, read where it lies, its bodies borrowed
//! from it for the call: for each answer the id, then one byte, `m` (missing), `b` (a blob in
//! quarantine, not read), `w` and the type's byte, `c`, `r`, `t` or `b` (an object out of
//! quarantine, known whole), or `c`, `r` or `t` (its body follows, a commit's, a tree's or a
//! tag's, inflated), and for a body its length in 8 bytes, a little-endian number, then the
//! body. The whole buffer is read before any answer is given. The special files a step hands out
//! cross as one buffer of an id and a byte each, `m` (`.gitmodules`) or `a` (`.gitattributes`).
//! A special file's answer is one call: [`CheckWalk::kept`], the verdict the store keeps (nothing
//! new to keep, so it returns nothing), or [`CheckWalk::judge`], the blob's bytes, which returns
//! what the store is to keep (`null` for no problem, or the problem's text): two calls, so that
//! the three answers of [`grove_format::walk::Keep`] cannot be told apart wrongly. `index.d.ts`
//! says the same, for JavaScript.
//!
//! What it allocates in Rust beside the core: the ids asked whether they were reached, checked
//! and read where they lie; the ids a step hands out, the checked ids and the special files, 40 or
//! 41 bytes an entry, each reserved at once, fallibly, and moved out; a byte an id for what
//! `reached` answers, reserved at once, fallibly, and moved out; a refusal's or a problem's text,
//! the core's `Display`, for a person to read; and, once a check, napi's box of it, the cell of its
//! finalizer and its entry in napi's map of instances, as for a `PackIngest` (lib.rs says which).

use super::bytes::{bytes, read, read_two};
use super::errors::{Fault, thrown, unwound};
use super::values::{js_number, key, kind_of, size, special_of};
use super::walk::{ID_HEX, hex_of};
use grove_format::fsck::{Special, SpecialFile};
use grove_format::object::{ObjectId, ObjectType};
use grove_format::walk::{Check, CheckStep, Found, Keep, Limits, Read, WalkError};
use napi::bindgen_prelude::ObjectFinalize;
use napi::{Env, Error, JsNumber, JsTypedArray, JsUnknown, Result};
use napi_derive::napi;
use std::cell::{Cell, RefCell, RefMut};
use std::convert::Infallible;
use std::panic::{AssertUnwindSafe, catch_unwind};

use super::walk::WalkLimits;

type StdResult<T, E> = std::result::Result<T, E>;

/// A special file handed out as it crosses: its id's digits and its kind's byte.
const SPECIAL: usize = 41;

/// The check of a push's ref moves, one root after another on one graph: the core's [`Check`],
/// kept between calls.
#[napi(custom_finalize)]
pub struct CheckWalk {
    /// Borrowed mutably by each method for its whole length, so that a call JavaScript makes on
    /// this check while one runs finds it taken and throws `napi.busy`.
    state: RefCell<State>,
    /// The bytes V8 has been told this object holds. Set only while `state` is borrowed mutably.
    told: Cell<i64>,
}

/// Whether a [`CheckWalk`] has a check to call.
#[expect(
    clippy::large_enum_variant,
    reason = "one per check, which napi boxes whole; boxing the check too would add an allocation that aborts when it fails"
)]
enum State {
    Open(Check),
    /// A call panicked: the check is thrown away.
    Poisoned,
    /// [`CheckWalk::close`] freed the check.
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

/// How a call on a kept check failed. Generic over the error only so that the unit tests can
/// compare it: the addon's is napi's `Error`, which has no `PartialEq`.
#[derive(Debug, PartialEq, Eq)]
enum Failed<E> {
    /// The core or the addon refused; the check is kept (the core's error breaks it for good).
    Refused(Refusal),
    /// The ids a step handed out could not be made a JavaScript value: they are lost, and the
    /// check, which waits for their answers, is thrown away.
    Lost(E),
}

impl<E> From<Refusal> for Failed<E> {
    fn from(r: Refusal) -> Self {
        Self::Refused(r)
    }
}

/// What a call on a kept check came to, before it is a JavaScript value.
#[derive(Debug, PartialEq, Eq)]
enum Called<T, E> {
    Returned(StdResult<T, Failed<E>>),
    /// The call panicked, with this message; the check is thrown away.
    Panicked(String),
    /// A call before this one panicked or lost its ids.
    Poisoned,
    Closed,
}

/// What a step asks, made a Rust value before any JavaScript value is made.
#[derive(Debug, PartialEq, Eq)]
enum Asked {
    Look(Vec<u8>),
    Wait,
    Special,
    Settled,
}

#[napi]
impl CheckWalk {
    /// A check that holds at most `limits.max_bytes` of its own.
    #[napi(constructor)]
    pub fn new(env: Env, limits: WalkLimits) -> Result<Self> {
        unwound(env, || {
            let limits = Limits {
                max_bytes: size(limits.max_bytes, "maxBytes").map_err(|e| thrown(env, &e))?,
            };
            let this = Self {
                state: RefCell::new(State::Open(Check::new(limits))),
                told: Cell::new(0),
            };

            this.tell(env, &*this.entered(env)?)?;

            Ok(this)
        })
    }

    /// Hands in the next root, `id` (packed), which must be a `must_be` where that is given.
    #[napi]
    pub fn root(&self, env: Env, id: JsTypedArray, must_be: Option<String>) -> Result<()> {
        unwound(env, || {
            let must_be = must_be
                .as_deref()
                .map(kind_of)
                .transpose()
                .map_err(|e| thrown(env, &e))?;
            let mut state = self.entered(env)?;
            let called = read(id, |id| {
                refusing(&mut state, |check| {
                    check.check_unbroken().map_err(Refusal::Walk)?;

                    let id = one_id(id).map_err(Refusal::Addon)?;

                    check.root(id, must_be).map_err(Refusal::Walk)
                })
            })?;

            self.answer_of(env, &mut state, called)
        })
    }

    /// What the walk needs next: at most `max_ids` ids to look up (packed), `"wait"`,
    /// `"special"` (its special files are handed out: `specials`), or `"settled"` (`refusal`).
    #[napi]
    pub fn step(&self, env: Env, max_ids: f64) -> Result<JsUnknown> {
        unwound(env, || {
            let max_ids = size(max_ids, "maxIds").map_err(|e| thrown(env, &e))?;
            let mut state = self.entered(env)?;
            // The value JavaScript gets is made inside the catch: ids handed out that cannot be
            // made one are lost, and the check thrown away, as a `ReachWalk` is.
            let called = guarded(&mut state, |check| {
                let asked = stepped(check, max_ids, |e| thrown(env, &e))?;

                js_asked(env, asked).map_err(Failed::Lost)
            });

            self.answer_of(env, &mut state, called)
        })
    }

    /// Answers a batch of ids the walk handed out, packed as the module says, in one call.
    #[napi]
    pub fn answer(&self, env: Env, answers: JsTypedArray) -> Result<()> {
        unwound(env, || {
            let mut state = self.entered(env)?;
            let called = read(answers, |answers| {
                refusing(&mut state, |check| answer_all(check, answers))
            })?;

            self.answer_of(env, &mut state, called)
        })
    }

    /// The special files the last step handed out, packed as the module says.
    #[napi]
    pub fn specials(&self, env: Env) -> Result<JsTypedArray> {
        unwound(env, || {
            let mut state = self.entered(env)?;
            let called = refusing(&mut state, |check| {
                packed_specials(check.special_files().map_err(Refusal::Walk)?)
            });
            let packed = self.answer_of(env, &mut state, called)?;

            bytes(env, packed)
        })
    }

    /// Answers the special file `id` as `kind` with the verdict the store keeps: `problem`'s
    /// text (UTF-8), or no problem where it is not given. Nothing new is to be kept.
    #[napi]
    pub fn kept(
        &self,
        env: Env,
        id: JsTypedArray,
        kind: String,
        problem: Option<JsTypedArray>,
    ) -> Result<()> {
        unwound(env, || {
            let kind = special_of(&kind).map_err(|e| thrown(env, &e))?;
            let mut state = self.entered(env)?;
            let called = match problem {
                None => read(id, |id| {
                    refusing(&mut state, |check| kept(check, id, kind, None))
                })?,
                Some(problem) => read_two(id, problem, |id, problem| {
                    refusing(&mut state, |check| kept(check, id, kind, Some(problem)))
                })?,
            };

            self.answer_of(env, &mut state, called)
        })
    }

    /// Answers the special file `id` as `kind` with the blob's bytes, which the core checks:
    /// what the store is to keep, `null` for no problem or the problem's text.
    #[napi]
    pub fn judge(
        &self,
        env: Env,
        id: JsTypedArray,
        kind: String,
        blob: JsTypedArray,
    ) -> Result<JsUnknown> {
        unwound(env, || {
            let kind = special_of(&kind).map_err(|e| thrown(env, &e))?;
            let mut state = self.entered(env)?;
            let called = read_two(id, blob, |id, blob| {
                refusing(&mut state, |check| {
                    check.check_unbroken().map_err(Refusal::Walk)?;

                    let id = one_id(id).map_err(Refusal::Addon)?;

                    check
                        .special(id, kind, grove_format::walk::SpecialFound::Body(blob))
                        .map_err(Refusal::Walk)
                })
            })?;
            let keep = self.answer_of(env, &mut state, called)?;

            match keep {
                Keep::NoProblem => Ok(env.get_null()?.into_unknown()),
                Keep::Problem(e) => Ok(env.create_string(&e.to_string())?.into_unknown()),
                // Bytes checked always say what to keep.
                Keep::Nothing => Err(thrown(
                    env,
                    &WalkError::Invariant("bytes checked with nothing to keep"),
                )),
            }
        })
    }

    /// The settled root's refusal, its text as a pusher is told it, or `null` where it is whole.
    #[napi]
    pub fn refusal(&self, env: Env) -> Result<JsUnknown> {
        unwound(env, || {
            let mut state = self.entered(env)?;
            let called = refusing(&mut state, |check| {
                check
                    .verdict()
                    .map(|v| v.err().map(|r| r.to_string()))
                    .map_err(Refusal::Walk)
            });
            let text = self.answer_of(env, &mut state, called)?;

            match text {
                None => Ok(env.get_null()?.into_unknown()),
                Some(text) => Ok(env.create_string(&text)?.into_unknown()),
            }
        })
    }

    /// What the settled root takes out of quarantine, packed, in the order found.
    #[napi]
    pub fn checked(&self, env: Env) -> Result<JsTypedArray> {
        unwound(env, || {
            let mut state = self.entered(env)?;
            let called = refusing(&mut state, |check| {
                hex_of(check.checked().map_err(Refusal::Walk)?).map_err(Refusal::Addon)
            });
            let packed = self.answer_of(env, &mut state, called)?;

            bytes(env, packed)
        })
    }

    /// The number of parent rows the store must budget before publishing a whole root.
    #[napi]
    pub fn parent_count(&self, env: Env) -> Result<JsNumber> {
        unwound(env, || {
            let mut state = self.entered(env)?;
            let called = refusing(&mut state, |check| {
                let len = check.parents().map_err(Refusal::Walk)?.len();

                u32::try_from(len).map_err(|_| Refusal::Addon(Fault::OutOfMemory))
            });

            env.create_uint32(self.answer_of(env, &mut state, called)?)
        })
    }

    /// A page of parent rows, two packed ids each.
    #[napi]
    pub fn parents(&self, env: Env, start: f64, limit: f64) -> Result<JsTypedArray> {
        unwound(env, || {
            let start = size(start, "start").map_err(|e| thrown(env, &e))?;
            let limit = size(limit, "limit").map_err(|e| thrown(env, &e))?;
            let mut state = self.entered(env)?;
            let called = refusing(&mut state, |check| {
                let parents = check.parents().map_err(Refusal::Walk)?;
                let len = parents.len().saturating_sub(start).min(limit);
                let bytes = len
                    .checked_mul(2 * ID_HEX)
                    .ok_or(Refusal::Addon(Fault::OutOfMemory))?;
                let mut packed = Vec::new();

                packed
                    .try_reserve_exact(bytes)
                    .map_err(|_| Refusal::Addon(Fault::OutOfMemory))?;
                for pair in parents.skip(start).take(len) {
                    let (commit, parent) = pair.map_err(Refusal::Walk)?;

                    packed.extend_from_slice(&commit.hex());
                    packed.extend_from_slice(&parent.hex());
                }

                Ok(packed)
            });
            let packed = self.answer_of(env, &mut state, called)?;

            bytes(env, packed)
        })
    }

    /// For each of `ids` (packed), whether the settled root reached it: a byte each, 1 or 0.
    #[napi]
    pub fn reached(&self, env: Env, ids: JsTypedArray) -> Result<JsTypedArray> {
        unwound(env, || {
            let mut state = self.entered(env)?;
            let called = read(ids, |ids| refusing(&mut state, |check| flags(check, ids)))?;
            let flags = self.answer_of(env, &mut state, called)?;

            bytes(env, flags)
        })
    }

    /// Forgets everything the check met, as a spent meter makes the store forget its graph.
    #[napi]
    pub fn forget(&self, env: Env) -> Result<()> {
        unwound(env, || {
            let mut state = self.entered(env)?;
            let called = refusing(&mut state, |check| check.forget().map_err(Refusal::Walk));

            self.answer_of(env, &mut state, called)
        })
    }

    /// The work the check has done ([`Check::work`]).
    #[napi]
    pub fn work(&self, env: Env) -> Result<JsNumber> {
        unwound(env, || {
            let mut state = self.entered(env)?;
            let called = refusing(&mut state, |check| Ok(check.work()));
            let work = self.answer_of(env, &mut state, called)?;

            env.create_double(js_number(work, "work").map_err(|e| thrown(env, &e))?)
        })
    }

    /// Frees the check now. Every later call, `close` too, throws `napi.closed`; closing one
    /// thrown away does not.
    #[napi]
    pub fn close(&self, env: Env) -> Result<()> {
        unwound(env, || {
            let mut state = self.entered(env)?;

            match std::mem::replace(&mut *state, State::Closed) {
                State::Open(_) | State::Poisoned => self.tell(env, &state),
                State::Closed => Err(thrown(env, &Fault::CheckClosed)),
            }
        })
    }

    fn entered(&self, env: Env) -> Result<RefMut<'_, State>> {
        self.state
            .try_borrow_mut()
            .map_err(|_| thrown(env, &Fault::CheckBusy))
    }

    /// What a call came to, made a JavaScript value or `Error`, once V8 is told what the check
    /// holds now (before the `Error` is made, which can run JavaScript).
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
            Called::Poisoned => Err(thrown(env, &Fault::CheckPoisoned)),
            Called::Closed => Err(thrown(env, &Fault::CheckClosed)),
        }
    }

    /// Tells V8 how much this object holds now, by `state`, beside what it was told before.
    fn tell(&self, env: Env, state: &State) -> Result<()> {
        let held = match state {
            State::Open(check) => check.bytes(),
            State::Poisoned | State::Closed => 0,
        };
        let bad = || {
            thrown(
                env,
                &Fault::BadNumber {
                    name: "the check's bytes",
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

impl ObjectFinalize for CheckWalk {
    /// Tells V8 the memory it was told of is gone, when it collects a check that was not closed.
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

/// The second catch, inside [`unwound`]'s: the one that throws the check away. It makes no
/// JavaScript value unless `call` does, so it can run while bytes JavaScript handed in are
/// borrowed. The check is moved into the call and back out only if the call returns without
/// losing what it handed out: one whose call panicked may be half way through a change, and one
/// whose ids were lost waits for answers nobody will give. Either is dropped, and `state` stays
/// poisoned for good.
fn guarded<T, E>(
    state: &mut State,
    call: impl FnOnce(&mut Check) -> StdResult<T, Failed<E>>,
) -> Called<T, E> {
    let mut check = match std::mem::replace(state, State::Poisoned) {
        State::Open(check) => check,
        State::Poisoned => return Called::Poisoned,
        State::Closed => {
            *state = State::Closed;
            return Called::Closed;
        }
    };
    // Unwind safety: after a panic nothing sees the check again.
    let ran = catch_unwind(AssertUnwindSafe(move || {
        let result = call(&mut check);

        (check, result)
    }));

    match ran {
        Ok((check, result)) => {
            if !matches!(result, Err(Failed::Lost(_))) {
                *state = State::Open(check);
            }

            Called::Returned(result)
        }
        Err(payload) => Called::Panicked(super::errors::panic_message(payload.as_ref())),
    }
}

/// [`guarded`], for a call that loses nothing: what it refuses is the core's or the addon's.
fn refusing<T>(
    state: &mut State,
    call: impl FnOnce(&mut Check) -> StdResult<T, Refusal>,
) -> Called<T, Infallible> {
    guarded(state, |check| call(check).map_err(Failed::Refused))
}

/// The one id packed in `packed`: [`Fault::BadIds`] for anything else.
fn one_id(packed: &[u8]) -> StdResult<ObjectId, Fault> {
    let hex: &[u8; ID_HEX] = packed.try_into().map_err(|_| Fault::BadIds)?;

    ObjectId::from_hex(hex).ok_or(Fault::BadIds)
}

/// What a step asks, as JavaScript sees it: the ids moved into a `Uint8Array`, or a static name.
fn js_asked(env: Env, asked: Asked) -> Result<JsUnknown> {
    match asked {
        Asked::Look(ids) => Ok(bytes(env, ids)?.into_unknown()),
        Asked::Wait => Ok(key(env, "wait")?.into_unknown()),
        Asked::Special => Ok(key(env, "special")?.into_unknown()),
        Asked::Settled => Ok(key(env, "settled")?.into_unknown()),
    }
}

/// What a step of `check` asks, the ids packed. Ids that cannot be packed are lost, `lose`
/// saying why: the check handed them out, and waits for their answers.
fn stepped<E>(
    check: &mut Check,
    max_ids: usize,
    lose: impl FnOnce(Fault) -> E,
) -> StdResult<Asked, Failed<E>> {
    match check.step(max_ids).map_err(Refusal::Walk)? {
        CheckStep::Look(ids) => hex_of(ids)
            .map(Asked::Look)
            .map_err(|e| Failed::Lost(lose(e))),
        CheckStep::Wait => Ok(Asked::Wait),
        CheckStep::Special(_) => Ok(Asked::Special),
        CheckStep::Settled(_) => Ok(Asked::Settled),
    }
}

/// `files` packed: an id's digits and a kind's byte each.
fn packed_specials(files: &[SpecialFile]) -> StdResult<Vec<u8>, Refusal> {
    let len = files
        .len()
        .checked_mul(SPECIAL)
        .ok_or(Refusal::Addon(Fault::OutOfMemory))?;
    let mut out = Vec::new();

    out.try_reserve_exact(len)
        .map_err(|_| Refusal::Addon(Fault::OutOfMemory))?;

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
fn kept(
    check: &mut Check,
    id: &[u8],
    kind: Special,
    problem: Option<&[u8]>,
) -> StdResult<(), Refusal> {
    check.check_unbroken().map_err(Refusal::Walk)?;

    let id = one_id(id).map_err(Refusal::Addon)?;
    let text = problem
        .map(|p| std::str::from_utf8(p).map_err(|_| Refusal::Addon(Fault::BadText)))
        .transpose()?;

    match check
        .special(id, kind, grove_format::walk::SpecialFound::Kept(text))
        .map_err(Refusal::Walk)?
    {
        Keep::Nothing => Ok(()),
        Keep::NoProblem | Keep::Problem(_) => Err(Refusal::Walk(WalkError::Invariant(
            "a kept verdict with something new to keep",
        ))),
    }
}

/// Gives the check every answer packed in `packed`, once the whole buffer has been read and
/// found packed as the module says: a buffer that is not is [`Fault::BadAnswers`], and gives
/// none. A broken check refuses any buffer, an empty one too.
fn answer_all(check: &mut Check, packed: &[u8]) -> StdResult<(), Refusal> {
    check.check_unbroken().map_err(Refusal::Walk)?;

    for answer in Answers(packed) {
        answer.map_err(Refusal::Addon)?;
    }

    for answer in Answers(packed) {
        let (id, found) = answer.map_err(Refusal::Addon)?;

        check.answer(id, found).map_err(Refusal::Walk)?;
    }

    Ok(())
}

/// A byte for each of `ids`, packed: 1 where the settled root reached it. A broken check refuses
/// any ids, none too; then ids not packed so are [`Fault::BadIds`]; then a check not settled
/// whole refuses them, none too.
fn flags(check: &Check, packed: &[u8]) -> StdResult<Vec<u8>, Refusal> {
    check.check_unbroken().map_err(Refusal::Walk)?;

    let (ids, []) = packed.as_chunks::<ID_HEX>() else {
        return Err(Refusal::Addon(Fault::BadIds));
    };

    if !ids.iter().all(|hex| ObjectId::from_hex(hex).is_some()) {
        return Err(Refusal::Addon(Fault::BadIds));
    }

    check.checked().map_err(Refusal::Walk)?;

    let mut out = Vec::new();

    out.try_reserve_exact(ids.len())
        .map_err(|_| Refusal::Addon(Fault::OutOfMemory))?;

    for hex in ids {
        let id = ObjectId::from_hex(hex).ok_or(Refusal::Addon(Fault::BadIds))?;

        out.push(u8::from(check.reached(&id).map_err(Refusal::Walk)?));
    }

    Ok(out)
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

/// The type a whole object's byte names.
fn whole_kind(byte: u8) -> StdResult<ObjectType, Fault> {
    match byte {
        b'c' => Ok(ObjectType::Commit),
        b'r' => Ok(ObjectType::Tree),
        b't' => Ok(ObjectType::Tag),
        b'b' => Ok(ObjectType::Blob),
        _ => Err(Fault::BadAnswers),
    }
}

/// The first record of `packed`, and what follows it.
fn record(packed: &[u8]) -> StdResult<((ObjectId, Found<'_>), &[u8]), Fault> {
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
        State::Open(Check::new(Limits { max_bytes: 1 << 20 }))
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
    fn a_batch_not_packed_as_the_module_says_gives_no_answer() {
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
                Err(Refusal::Addon(Fault::BadAnswers)),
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
    fn a_step_whose_ids_cannot_be_packed_loses_them_and_the_check_is_thrown_away() {
        use grove_format_alloc_tests::refusing;

        let mut state = open();

        if let State::Open(check) = &mut state {
            check.root(A, None).unwrap();
        }

        // One id's 40 digits is the first allocation of 40 bytes or more the step makes.
        let lost: Called<Asked, Fault> = refusing(ID_HEX, 0, || {
            guarded(&mut state, |check| stepped(check, 400, |e| e))
        });
        let after: Called<u64, Fault> = guarded(&mut state, |check| Ok(check.work()));

        assert_eq!(
            lost,
            Called::Returned(Err(Failed::Lost(Fault::OutOfMemory)))
        );
        assert_eq!(after, Called::Poisoned);
    }

    #[test]
    fn a_check_whose_call_panicked_or_lost_its_ids_is_thrown_away_and_a_refusal_keeps_it() {
        let mut state = open();
        let refused: Called<(), ()> = guarded(&mut state, |check| {
            check
                .answer(A, Found::Missing)
                .map_err(|e| Failed::Refused(Refusal::Walk(e)))
        });
        let kept: Called<u64, ()> = guarded(&mut state, |check| Ok(check.work()));

        assert_eq!(
            refused,
            Called::Returned(Err(Failed::Refused(Refusal::Walk(WalkError::Unasked {
                id: A
            }))))
        );
        assert_eq!(kept, Called::Returned(Ok(0)));

        let lost: Called<(), &str> = guarded(&mut state, |_| Err(Failed::Lost("no room")));
        let after: Called<u64, &str> = guarded(&mut state, |check| Ok(check.work()));

        assert_eq!(lost, Called::Returned(Err(Failed::Lost("no room"))));
        assert_eq!(after, Called::Poisoned);

        let mut state = open();
        let panicked: Called<(), ()> = guarded(&mut state, |_| panic!("on purpose"));
        let after: Called<u64, ()> = guarded(&mut state, |check| Ok(check.work()));

        assert_eq!(panicked, Called::Panicked(String::from("on purpose")));
        assert_eq!(after, Called::Poisoned);

        let mut state = State::Closed;
        let after: Called<u64, ()> = guarded(&mut state, |check| Ok(check.work()));

        assert_eq!(after, Called::Closed);
    }
}

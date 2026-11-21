//! The addon's [`SelectWalk`], the core's [`Select`], kept between calls by `ReachWalk`'s rules
//! (`walk.rs`): `&self` and a `RefCell` (`napi.busy`), two catches (`napi.panic`, then
//! `napi.poisoned`), V8 told what it holds after every call, `close`. Its `plan` makes the
//! [`PlanWalk`](super::plan::PlanWalk) that takes it. A step's ids are kept beside the walk
//! until the next step, so `ids()` can be called again and nothing is lost. How ids, answers,
//! bases and entries cross is in `index.d.ts`. Beside the core it allocates, fallibly, the ids
//! decoded for a call, the ids a step hands out, and what it copies out.

use super::bytes::{bytes, copied, read, read_two};
use super::errors::{Fault, thrown, unwound};
use super::kept::{Held, Kept, Refusal, refusing};
use super::plan::PlanWalk;
use super::values::{js_number, js_size, key, size};
use super::walk::{ID_HEX, WalkLimits, hex_of, ids_of};
use grove_format::object::{ObjectId, ObjectType};
use grove_format::walk::{Found, Limits, Page, Reach, Read, Select, SelectStep, WalkError};
use napi::bindgen_prelude::{Float64Array, ObjectFinalize};
use napi::{Env, JsNumber, JsString, JsTypedArray, Result};
use napi_derive::napi;

type StdResult<T, E> = std::result::Result<T, E>;

/// Which objects a fetch sends: the core's [`Select`], kept between calls.
#[napi(custom_finalize)]
pub struct SelectWalk {
    pub(super) kept: Kept<Selecting>,
}

/// A selection, and the ids its last step handed out, packed.
pub(super) struct Selecting {
    pub(super) select: Select,
    handed: Vec<u8>,
}

impl Held for Selecting {
    const CLASS: &'static str = "SelectWalk";
    const POISONED: Fault = Fault::Poisoned("this SelectWalk panicked before, and was thrown away");
    const CLOSED: Fault = Fault::SelectionTaken;

    fn bytes(&self) -> Option<usize> {
        self.select.bytes().checked_add(self.handed.capacity())
    }
}

#[napi]
impl SelectWalk {
    /// A selection of what `wants` reach beyond the `common` commits (each packed), with
    /// include-tag's tags where `include_tag`, holding at most `limits.max_bytes` of its own.
    /// The limits are read first, then the ids, as a `ReachWalk`'s are.
    #[napi(constructor)]
    pub fn new(
        env: Env,
        limits: WalkLimits,
        wants: JsTypedArray,
        common: JsTypedArray,
        include_tag: bool,
    ) -> Result<Self> {
        unwound(env, || {
            let limits = Limits {
                max_bytes: size(limits.max_bytes, "maxBytes").map_err(|e| thrown(env, &e))?,
            };
            let made = read_two(wants, common, |wants, common| {
                selection(wants, common, include_tag, limits)
            })?;
            let select = made.map_err(|e| e.thrown(env))?;
            let walk = Selecting {
                select,
                handed: Vec::new(),
            };

            Ok(Self {
                kept: Kept::new(env, walk)?,
            })
        })
    }

    /// What the selection needs next, by name: `look`, `expand`, `commits`, `trees` or `tags`
    /// (at most `max_ids` ids, which `ids` gives), `tagRefs`, `wait` or `done`.
    #[napi]
    pub fn step(&self, env: Env, max_ids: f64) -> Result<JsString> {
        unwound(env, || {
            let max_ids = size(max_ids, "maxIds").map_err(|e| thrown(env, &e))?;
            let mut state = self.kept.entered(env)?;
            let name = self
                .kept
                .call(env, &mut state, |w| select_step(w, max_ids))?;

            key(env, name)
        })
    }

    /// The ids the last step handed out, packed; none after `tagRefs`, `wait` or `done`.
    #[napi]
    pub fn ids(&self, env: Env) -> Result<JsTypedArray> {
        unwound(env, || {
            let mut state = self.kept.entered(env)?;
            let ids = self
                .kept
                .call(env, &mut state, |w| Ok(copied(&w.handed)?))?;

            bytes(env, ids)
        })
    }

    /// Answers a batch of ids the selection handed out, packed as the module says.
    #[napi]
    pub fn answer(&self, env: Env, answers: JsTypedArray) -> Result<()> {
        unwound(env, || {
            let mut state = self.kept.entered(env)?;
            let called = read(answers, |answers| {
                refusing(&mut state, |w| answer_all(&mut w.select, answers))
            })?;

            self.kept.answer_of(env, &mut state, called)
        })
    }

    /// A page of the rows of an `expand` or of the tag refs (packed ids), `last` for the last.
    #[napi]
    pub fn page(&self, env: Env, ids: JsTypedArray, last: bool) -> Result<()> {
        unwound(env, || {
            let mut state = self.kept.entered(env)?;
            let called = read(ids, |ids| {
                refusing(&mut state, |w| {
                    w.select.check_unbroken()?;

                    let ids = ids_of(ids)?;
                    let page = if last {
                        Page::Last(&ids)
                    } else {
                        Page::More(&ids)
                    };

                    Ok(w.select.page(page)?)
                })
            })?;

            self.kept.answer_of(env, &mut state, called)
        })
    }

    /// What the fetch sends, packed, in order; once a step has said `done`.
    #[napi]
    pub fn selected(&self, env: Env) -> Result<JsTypedArray> {
        unwound(env, || {
            let mut state = self.kept.entered(env)?;
            let ids = self
                .kept
                .call(env, &mut state, |w| Ok(hex_of(w.select.selected()?)?))?;

            bytes(env, ids)
        })
    }

    /// The trees and blobs the client has, packed, in the order of the ids; once done.
    #[napi]
    pub fn known(&self, env: Env) -> Result<JsTypedArray> {
        unwound(env, || {
            let mut state = self.kept.entered(env)?;
            let ids = self.kept.call(env, &mut state, |w| known_of(&w.select))?;

            bytes(env, ids)
        })
    }

    /// The plan of the pack of what was selected, a thin pack's where `thin`, which takes the
    /// selection once a step has said `done`: from then on it is closed, and V8 is told so.
    #[napi]
    pub fn plan(&self, env: Env, thin: bool) -> Result<PlanWalk> {
        unwound(env, || PlanWalk::of(env, self, thin))
    }

    /// How many ids `selected` and `known` would copy out, as two numbers, without copying
    /// them; once done.
    #[napi]
    pub fn counts(&self, env: Env) -> Result<Float64Array> {
        unwound(env, || {
            let mut state = self.kept.entered(env)?;
            let (selected, known) = self.kept.call(env, &mut state, |w| {
                Ok((w.select.selected()?.len(), w.select.known()?.count()))
            })?;
            let number = |n: usize| js_size(n, "a count").map_err(|e| thrown(env, &e));

            Ok(Float64Array::new(vec![number(selected)?, number(known)?]))
        })
    }

    /// The work the selection has done ([`Select::work`]).
    #[napi]
    pub fn work(&self, env: Env) -> Result<JsNumber> {
        unwound(env, || {
            let mut state = self.kept.entered(env)?;
            let work = self.kept.call(env, &mut state, |w| Ok(w.select.work()))?;

            env.create_double(js_number(work, "work").map_err(|e| thrown(env, &e))?)
        })
    }

    /// Frees the selection now. Every later call, `close` too, throws `napi.closed`.
    #[napi]
    pub fn close(&self, env: Env) -> Result<()> {
        unwound(env, || self.kept.close(env))
    }
}

impl ObjectFinalize for SelectWalk {
    fn finalize(self, env: Env) -> Result<()> {
        self.kept.finalize(env)
    }
}

/// The selection of `wants` and `common`, packed. Their count is checked against the limit
/// before they are decoded (each is 20 bytes, which the selection holds at least), so that
/// nothing is allocated for more than it could hold: a length that is no whole number of ids,
/// then too many ids, then ids that are not hex.
fn selection(
    wants: &[u8],
    common: &[u8],
    include_tag: bool,
    limits: Limits,
) -> StdResult<Select, Refusal> {
    let (Ok(w), Ok(c)) = (whole_ids(wants), whole_ids(common)) else {
        return Err(Fault::BadIds.into());
    };

    let count = w.checked_add(c).ok_or(WalkError::TooLarge {
        max: limits.max_bytes,
    })?;

    Reach::check_targets(count, limits)?;

    Ok(Select::new(
        &ids_of(wants)?,
        &ids_of(common)?,
        include_tag,
        limits,
    )?)
}

/// How many ids `packed` holds, if it is a whole number of them.
fn whole_ids(packed: &[u8]) -> StdResult<usize, Fault> {
    match packed.as_chunks::<ID_HEX>() {
        (ids, []) => Ok(ids.len()),
        _ => Err(Fault::BadIds),
    }
}

/// A selection's next step, its ids kept packed beside it, and the step's name.
fn select_step(w: &mut Selecting, max_ids: usize) -> StdResult<&'static str, Refusal> {
    w.handed.clear();

    let (name, ids) = match w.select.step(max_ids)? {
        SelectStep::Look(ids) => ("look", ids),
        SelectStep::Expand(ids) => ("expand", ids),
        SelectStep::Commits(ids) => ("commits", ids),
        SelectStep::Trees(ids) => ("trees", ids),
        SelectStep::Tags(ids) => ("tags", ids),
        SelectStep::TagRefs => return Ok("tagRefs"),
        SelectStep::Wait => return Ok("wait"),
        SelectStep::Done => return Ok("done"),
    };

    w.handed = hex_of(ids)?;

    Ok(name)
}

/// The known ids, packed: counted first, so that the room is reserved at once.
fn known_of(select: &Select) -> StdResult<Vec<u8>, Refusal> {
    let len = select
        .known()?
        .count()
        .checked_mul(ID_HEX)
        .ok_or(Fault::OutOfMemory)?;
    let mut out = Vec::new();

    out.try_reserve_exact(len).map_err(|_| Fault::OutOfMemory)?;

    for id in select.known()? {
        out.extend_from_slice(&id.hex());
    }

    Ok(out)
}

/// Gives the selection every answer packed in `packed`, once the whole buffer has been read and
/// found packed as the module says: one that is not is [`Fault::BadAnswers`], and gives none.
/// A broken selection refuses any buffer, an empty one too.
fn answer_all(select: &mut Select, packed: &[u8]) -> StdResult<(), Refusal> {
    select.check_unbroken()?;

    for answer in Answers(packed) {
        answer?;
    }

    for answer in Answers(packed) {
        let (id, found) = answer?;

        select.answer(id, found)?;
    }

    Ok(())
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

fn kind_byte(byte: u8) -> StdResult<ObjectType, Fault> {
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
    use crate::kept::{Called, Failed, State};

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

        let packed = [
            hex(A),
            vec![b'm'],
            hex(B),
            vec![b'u', b'b'],
            hex(A),
            vec![b'u', b'r'],
            body,
        ]
        .concat();
        let read: Vec<_> = Answers(&packed).collect();

        assert_eq!(
            read,
            [
                Ok((A, Found::Missing)),
                Ok((B, Found::Unread(ObjectType::Blob))),
                Ok((A, Found::Unread(ObjectType::Tree))),
                Ok((B, Found::Body(Read::Tree, b"abc"))),
            ]
        );

        for bad in [
            [hex(A), vec![b's']].concat(),
            [hex(A), vec![b'b']].concat(),
            [hex(A), vec![b'u', b'x']].concat(),
            [hex(A), vec![b'u']].concat(),
        ] {
            assert_eq!(
                Answers(&bad).last(),
                Some(Err(Fault::BadAnswers)),
                "{bad:?}"
            );
        }
    }

    #[test]
    fn a_selection_is_refused_by_its_ids_length_then_their_count_then_their_digits() {
        let limits = Limits { max_bytes: 40 };
        let three = [hex(A), hex(B), hex(A)].concat();

        assert!(matches!(
            selection(&three[..39], b"", false, limits),
            Err(Refusal::Addon(Fault::BadIds))
        ));
        assert!(matches!(
            selection(&three, b"", false, limits),
            Err(Refusal::Walk(WalkError::TooLarge { max: 40 }))
        ));
        assert!(matches!(
            selection(&three[..40].to_ascii_uppercase(), b"", false, limits),
            Err(Refusal::Addon(Fault::BadIds))
        ));
    }

    #[test]
    fn what_v8_is_told_a_selection_holds_counts_the_ids_kept_beside_it() {
        let mut w = Selecting {
            select: selection(&hex(A), b"", false, Limits { max_bytes: 1 << 20 }).unwrap(),
            handed: Vec::new(),
        };
        let core = w.select.bytes();

        w.handed = Vec::with_capacity(400 * ID_HEX);
        assert_eq!(w.bytes(), Some(core + 400 * ID_HEX));
    }

    #[test]
    fn a_walk_whose_call_panicked_is_thrown_away_and_a_refusal_keeps_it() {
        let mut state = State::Open(0u8);
        let refused: Called<()> = refusing(&mut state, |_| Err(Fault::BadIds.into()));
        let kept: Called<u8> = refusing(&mut state, |w| Ok(*w));

        assert_eq!(
            refused,
            Called::Returned(Err(Failed::Refused(Refusal::Addon(Fault::BadIds))))
        );
        assert_eq!(kept, Called::Returned(Ok(0)));

        let panicked: Called<()> = refusing(&mut state, |_| panic!("on purpose"));
        let after: Called<u8> = refusing(&mut state, |w| Ok(*w));

        assert_eq!(panicked, Called::Panicked(String::from("on purpose")));
        assert_eq!(after, Called::Poisoned);
    }
}

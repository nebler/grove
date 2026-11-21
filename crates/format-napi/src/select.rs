use super::bytes::{with_borrowed_bytes, with_two_borrowed_bytes};
use super::errors::{Fault, thrown, unwound};
use super::kept::{Held, Kept, Refusal, refusing};
use super::plan::PlanWalk;
use super::values::{js_number, key, size};
use super::walk::{
    ANSWER_MISSING, ANSWER_UNREAD_TYPED, ID_HEX_LEN, KIND_COMMIT, KIND_TAG, KIND_TREE, Record,
    WalkLimits, hex_of, ids_of, object_type_from_byte, read_answers, read_body_slice,
};
use grove_format::walk::{Found, Limits, Page, Reach, Read, Select, SelectStep, WalkError};
use napi::bindgen_prelude::ObjectFinalize;
use napi::{Env, JsNumber, JsString, JsTypedArray, Result};
use napi_derive::napi;

type StdResult<T, E> = std::result::Result<T, E>;

#[napi(custom_finalize)]
pub struct SelectWalk {
    pub(super) kept: Kept<Selecting>,
}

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
            let made = with_two_borrowed_bytes(wants, common, |wants, common| {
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

    #[napi]
    pub fn step(&self, env: Env, max_ids: f64) -> Result<JsString> {
        unwound(env, || {
            let max_ids = size(max_ids, "maxIds").map_err(|e| thrown(env, &e))?;
            let mut state = self.kept.borrow_mut_or_busy(env)?;
            let name = self
                .kept
                .call(env, &mut state, |w| select_step(w, max_ids))?;

            key(env, name)
        })
    }

    #[napi]
    pub fn ids(&self, env: Env, take: Option<bool>) -> Result<JsTypedArray> {
        unwound(env, || {
            self.kept
                .packed(env, take.unwrap_or(false), |w| Some(&mut w.handed))
        })
    }

    #[napi]
    pub fn answer(&self, env: Env, answers: JsTypedArray) -> Result<()> {
        unwound(env, || {
            let mut state = self.kept.borrow_mut_or_busy(env)?;
            let called = with_borrowed_bytes(answers, |answers| {
                refusing(&mut state, |w| answer_all(&mut w.select, answers))
            })?;

            self.kept.finish_call(env, &mut state, called)
        })
    }

    #[napi]
    pub fn page(&self, env: Env, ids: JsTypedArray, last: bool) -> Result<()> {
        unwound(env, || {
            let mut state = self.kept.borrow_mut_or_busy(env)?;
            let called = with_borrowed_bytes(ids, |ids| {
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

            self.kept.finish_call(env, &mut state, called)
        })
    }

    #[napi]
    pub fn plan(&self, env: Env, thin: bool) -> Result<PlanWalk> {
        unwound(env, || PlanWalk::of(env, self, thin))
    }

    #[napi]
    pub fn work(&self, env: Env) -> Result<JsNumber> {
        unwound(env, || {
            let mut state = self.kept.borrow_mut_or_busy(env)?;
            let work = self.kept.call(env, &mut state, |w| Ok(w.select.work()))?;

            env.create_double(js_number(work, "work").map_err(|e| thrown(env, &e))?)
        })
    }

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

fn whole_ids(packed: &[u8]) -> StdResult<usize, Fault> {
    match packed.as_chunks::<ID_HEX_LEN>() {
        (ids, []) => Ok(ids.len()),
        _ => Err(Fault::BadIds),
    }
}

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

fn answer_all(select: &mut Select, packed: &[u8]) -> StdResult<(), Refusal> {
    select.check_unbroken()?;

    read_answers(packed, record, |id, found| select.answer(id, found))
}

fn record(packed: &[u8]) -> StdResult<Record<'_>, Fault> {
    let (id, rest) = packed
        .split_first_chunk::<ID_HEX_LEN>()
        .ok_or(Fault::BadAnswers)?;
    let (&what, rest) = rest.split_first().ok_or(Fault::BadAnswers)?;
    let read = match what {
        ANSWER_MISSING => return Ok(((id, Found::Missing), rest)),
        ANSWER_UNREAD_TYPED => {
            let (&kind, rest) = rest.split_first().ok_or(Fault::BadAnswers)?;
            let kind = object_type_from_byte(kind).ok_or(Fault::BadAnswers)?;

            return Ok(((id, Found::Unread(kind)), rest));
        }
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
    use crate::kept::{Called, Failed, State};
    use crate::walk::Answers;
    use grove_format::object::{ObjectId, ObjectType};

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
        let read: Vec<_> = Answers::new(&packed, record)
            .map(|answer| answer.map(|(id, found)| (ObjectId::from_hex(id).unwrap(), found)))
            .collect();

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
                Answers::new(&bad, record).last(),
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

        w.handed = Vec::with_capacity(400 * ID_HEX_LEN);
        assert_eq!(w.bytes(), Some(core + 400 * ID_HEX_LEN));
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

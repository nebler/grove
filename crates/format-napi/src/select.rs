use super::bytes::{with_borrowed_bytes, with_two_borrowed_bytes};
use super::errors::{Fault, catching_panics, thrown};
use super::handle::{
    ByteCountOverflow, CallError, HandleCell, ManagedHandle, Refusal, run_refusable,
};
use super::plan::PlanWalk;
use super::values::{js_number, size};
use super::walk::{
    Answer, AnswerTag, ID_HEX_LEN, ParsedAnswer, WalkLimits, hex_of, ids_of, read_answers,
    read_body_answer, read_object_type,
};
use grove_format::walk::{Found, Limits, Page, Reach, Read, Select, SelectStep, WalkError};
use napi::bindgen_prelude::ObjectFinalize;
use napi::{Env, JsNumber, JsString, JsTypedArray, Result};
use napi_derive::napi;

type StdResult<T, E> = std::result::Result<T, E>;

#[napi(custom_finalize)]
pub struct SelectWalk {
    pub(super) handle: HandleCell<Selecting>,
}

pub(super) struct Selecting {
    pub(super) select: Select,
    handed: Vec<u8>,
}

impl ManagedHandle for Selecting {
    const CLASS: &'static str = "SelectWalk";
    const POISONED: Fault =
        Fault::Poisoned("this SelectWalk panicked or lost a batch before, and was thrown away");
    const CLOSED: Fault = Fault::SelectionTaken;

    fn held_bytes(&self) -> StdResult<usize, ByteCountOverflow> {
        self.select
            .bytes()
            .checked_add(self.handed.capacity())
            .ok_or(ByteCountOverflow)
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
        catching_panics(env, || {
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
                handle: HandleCell::new(env, walk)?,
            })
        })
    }

    #[napi]
    pub fn step(&self, env: Env, max_ids: f64) -> Result<JsString> {
        catching_panics(env, || {
            let max_ids = size(max_ids, "maxIds").map_err(|e| thrown(env, &e))?;
            self.handle.step(env, |w| select_step(w, max_ids))
        })
    }

    #[napi]
    pub fn ids(&self, env: Env, take: Option<bool>) -> Result<JsTypedArray> {
        catching_panics(env, || {
            self.handle
                .packed(env, take.unwrap_or(false), |w| Some(&mut w.handed))
        })
    }

    #[napi]
    pub fn answer(&self, env: Env, answers: JsTypedArray) -> Result<()> {
        catching_panics(env, || {
            let mut state = self.handle.borrow_mut_or_busy(env)?;
            let outcome = with_borrowed_bytes(answers, |answers| {
                run_refusable(&mut state, |w| answer_all(&mut w.select, answers))
            })?;

            self.handle.finish_call(env, &mut state, outcome)
        })
    }

    #[napi]
    pub fn page(&self, env: Env, ids: JsTypedArray, last: bool) -> Result<()> {
        catching_panics(env, || {
            let mut state = self.handle.borrow_mut_or_busy(env)?;
            let outcome = with_borrowed_bytes(ids, |ids| {
                run_refusable(&mut state, |w| {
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

            self.handle.finish_call(env, &mut state, outcome)
        })
    }

    #[napi]
    pub fn plan(&self, env: Env, thin: bool) -> Result<PlanWalk> {
        catching_panics(env, || PlanWalk::of(env, self, thin))
    }

    #[napi]
    pub fn work(&self, env: Env) -> Result<JsNumber> {
        catching_panics(env, || {
            let mut state = self.handle.borrow_mut_or_busy(env)?;
            let work = self.handle.call(env, &mut state, |w| Ok(w.select.work()))?;

            env.create_double(js_number(work, "work").map_err(|e| thrown(env, &e))?)
        })
    }

    #[napi]
    pub fn close(&self, env: Env) -> Result<()> {
        catching_panics(env, || self.handle.close(env))
    }
}

impl ObjectFinalize for SelectWalk {
    fn finalize(self, env: Env) -> Result<()> {
        self.handle.finalize(env)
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

fn select_step(w: &mut Selecting, max_ids: usize) -> StdResult<&'static str, CallError<Fault>> {
    w.handed = Vec::new();

    let (name, ids) = match w.select.step(max_ids).map_err(Refusal::Walk)? {
        SelectStep::Look(ids) => ("look", ids),
        SelectStep::Expand(ids) => ("expand", ids),
        SelectStep::Commits(ids) => ("commits", ids),
        SelectStep::Trees(ids) => ("trees", ids),
        SelectStep::Tags(ids) => ("tags", ids),
        SelectStep::TagRefs => return Ok("tagRefs"),
        SelectStep::Wait => return Ok("wait"),
        SelectStep::Done => return Ok("done"),
    };

    w.handed = hex_of(ids).map_err(CallError::OutputLost)?;

    Ok(name)
}

fn answer_all(select: &mut Select, packed: &[u8]) -> StdResult<(), Refusal> {
    select.check_unbroken()?;

    read_answers(packed, parse_answer, |id, found| select.answer(id, found))
}

fn parse_answer(packed: &[u8]) -> StdResult<ParsedAnswer<'_>, Fault> {
    let (id_hex, rest) = packed
        .split_first_chunk::<ID_HEX_LEN>()
        .ok_or(Fault::BadAnswers)?;
    let (&tag, rest) = rest.split_first().ok_or(Fault::BadAnswers)?;
    let (found, remaining) = match AnswerTag::from_byte(tag).ok_or(Fault::BadAnswers)? {
        AnswerTag::Missing => (Found::Missing, rest),
        AnswerTag::UnreadTyped => {
            let (kind, remaining) = read_object_type(rest)?;

            (Found::Unread(kind), remaining)
        }
        AnswerTag::Spent | AnswerTag::UnreadBlob | AnswerTag::WholeTyped => {
            return Err(Fault::BadAnswers);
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
    use crate::handle::{CallOutcome, HandleState, run_or_poison};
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
        let read: Vec<_> = Answers::new(&packed, parse_answer)
            .map(|answer| {
                answer.map(|Answer { id_hex, found }| (ObjectId::from_hex(id_hex).unwrap(), found))
            })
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
                Answers::new(&bad, parse_answer).last(),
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
        assert_eq!(w.held_bytes(), Ok(core + 400 * ID_HEX_LEN));
    }

    #[test]
    fn a_non_id_step_replaces_the_handed_vector_so_no_spare_capacity_remains() {
        let mut w = Selecting {
            select: selection(&hex(A), b"", false, Limits { max_bytes: 1 << 20 }).unwrap(),
            handed: Vec::new(),
        };

        assert_eq!(select_step(&mut w, 400), Ok("expand"));
        assert_eq!(
            (w.handed.len(), w.handed.capacity()),
            (ID_HEX_LEN, ID_HEX_LEN)
        );
        assert_eq!(select_step(&mut w, 400), Ok("wait"));
        assert_eq!((w.handed.len(), w.handed.capacity()), (0, 0));
        assert_eq!(w.held_bytes(), Ok(w.select.bytes()));
    }

    #[test]
    fn a_selection_that_cannot_pack_its_step_is_thrown_away() {
        use grove_format_alloc_tests::refusing;

        let walk = Selecting {
            select: selection(&hex(A), b"", false, Limits { max_bytes: 1 << 20 }).unwrap(),
            handed: Vec::new(),
        };
        let mut state = HandleState::Open(walk);
        let refused = refusing(ID_HEX_LEN, 0, || {
            run_or_poison(&mut state, |w| select_step(w, 1))
        });

        assert_eq!(
            refused,
            CallOutcome::Returned(Err(CallError::OutputLost(Fault::OutOfMemory)))
        );
        assert_eq!(
            run_or_poison(&mut state, |w| select_step(w, 1)),
            CallOutcome::Poisoned
        );
    }

    #[test]
    fn a_walk_whose_call_panicked_is_thrown_away_and_a_refusal_keeps_it() {
        let mut state = HandleState::Open(0u8);
        let refused: CallOutcome<()> = run_refusable(&mut state, |_| Err(Fault::BadIds.into()));
        let kept: CallOutcome<u8> = run_refusable(&mut state, |w| Ok(*w));

        assert_eq!(
            refused,
            CallOutcome::Returned(Err(CallError::Refused(Refusal::Addon(Fault::BadIds))))
        );
        assert_eq!(kept, CallOutcome::Returned(Ok(0)));

        let panicked: CallOutcome<()> = run_refusable(&mut state, |_| panic!("on purpose"));
        let after: CallOutcome<u8> = run_refusable(&mut state, |w| Ok(*w));

        assert_eq!(panicked, CallOutcome::Panicked(String::from("on purpose")));
        assert_eq!(after, CallOutcome::Poisoned);
    }
}

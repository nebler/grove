use super::bytes::{into_js_uint8_array, with_borrowed_bytes, with_two_borrowed_bytes};
use super::errors::{Fault, thrown, unwound};
use super::kept::{Failed, Held, Kept, Refusal, guarded, refusing};
use super::values::{js_number, key, kind_of, size, special_of};
use super::walk::{
    ANSWER_MISSING, ANSWER_UNREAD_BLOB, ANSWER_WHOLE_TYPED, ID_HEX_LEN, KIND_COMMIT, KIND_TAG,
    KIND_TREE, Record, WalkLimits, hex_of, object_type_from_byte, read_answers, read_body_slice,
    valid_hex,
};
use grove_format::fsck::{Special, SpecialFile};
use grove_format::object::{ObjectId, ObjectType};
use grove_format::walk::{Check, CheckStep, Found, Keep, Limits, Read, WalkError};
use napi::bindgen_prelude::ObjectFinalize;
use napi::{Env, JsNumber, JsTypedArray, JsUnknown, Result};
use napi_derive::napi;

type StdResult<T, E> = std::result::Result<T, E>;

const SPECIAL_RECORD_LEN: usize = ID_HEX_LEN + 1;
const PARENT_PAIR_LEN: usize = 2 * ID_HEX_LEN;
const SPECIAL_GITMODULES: u8 = b'm';
const SPECIAL_GITATTRIBUTES: u8 = b'a';

#[napi(custom_finalize)]
pub struct CheckWalk {
    kept: Kept<Check>,
}

impl Held for Check {
    const CLASS: &'static str = "CheckWalk";
    const BYTES_NAME: &'static str = "the check's bytes";
    const POISONED: Fault = Fault::Poisoned("this CheckWalk panicked before, and was thrown away");

    fn bytes(&self) -> Option<usize> {
        Some(Check::bytes(self))
    }
}

#[derive(Debug, PartialEq, Eq)]
enum Asked {
    Look(Vec<u8>),
    Wait,
    Special,
    Settled,
}

#[napi]
impl CheckWalk {
    #[napi(constructor)]
    pub fn new(env: Env, limits: WalkLimits) -> Result<Self> {
        unwound(env, || {
            let limits = Limits {
                max_bytes: size(limits.max_bytes, "maxBytes").map_err(|e| thrown(env, &e))?,
            };
            Ok(Self {
                kept: Kept::new(env, Check::new(limits))?,
            })
        })
    }

    #[napi]
    pub fn root(&self, env: Env, id: JsTypedArray, must_be: Option<String>) -> Result<()> {
        unwound(env, || {
            let must_be = must_be
                .as_deref()
                .map(kind_of)
                .transpose()
                .map_err(|e| thrown(env, &e))?;
            let mut state = self.kept.borrow_mut_or_busy(env)?;
            let called = with_borrowed_bytes(id, |id| {
                refusing(&mut state, |check| {
                    check.check_unbroken().map_err(Refusal::Walk)?;

                    let id = one_id(id).map_err(Refusal::Addon)?;

                    check.root(id, must_be).map_err(Refusal::Walk)
                })
            })?;

            self.kept.finish_call(env, &mut state, called)
        })
    }

    #[napi]
    pub fn step(&self, env: Env, max_ids: f64) -> Result<JsUnknown> {
        unwound(env, || {
            let max_ids = size(max_ids, "maxIds").map_err(|e| thrown(env, &e))?;
            let mut state = self.kept.borrow_mut_or_busy(env)?;
            let called = guarded(&mut state, |check| {
                let asked = stepped(check, max_ids, |e| thrown(env, &e))?;

                js_asked(env, asked).map_err(Failed::Lost)
            });

            self.kept.finish_call(env, &mut state, called)
        })
    }

    #[napi]
    pub fn answer(&self, env: Env, answers: JsTypedArray) -> Result<()> {
        unwound(env, || {
            let mut state = self.kept.borrow_mut_or_busy(env)?;
            let called = with_borrowed_bytes(answers, |answers| {
                refusing(&mut state, |check| answer_all(check, answers))
            })?;

            self.kept.finish_call(env, &mut state, called)
        })
    }

    #[napi]
    pub fn specials(&self, env: Env) -> Result<JsTypedArray> {
        unwound(env, || {
            let mut state = self.kept.borrow_mut_or_busy(env)?;
            let called = refusing(&mut state, |check| {
                packed_specials(check.special_files().map_err(Refusal::Walk)?)
            });
            let packed = self.kept.finish_call(env, &mut state, called)?;

            into_js_uint8_array(env, packed)
        })
    }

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
            let mut state = self.kept.borrow_mut_or_busy(env)?;
            let called = match problem {
                None => with_borrowed_bytes(id, |id| {
                    refusing(&mut state, |check| kept(check, id, kind, None))
                })?,
                Some(problem) => with_two_borrowed_bytes(id, problem, |id, problem| {
                    refusing(&mut state, |check| kept(check, id, kind, Some(problem)))
                })?,
            };

            self.kept.finish_call(env, &mut state, called)
        })
    }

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
            let mut state = self.kept.borrow_mut_or_busy(env)?;
            let called = with_two_borrowed_bytes(id, blob, |id, blob| {
                refusing(&mut state, |check| {
                    check.check_unbroken().map_err(Refusal::Walk)?;

                    let id = one_id(id).map_err(Refusal::Addon)?;

                    check
                        .special(id, kind, grove_format::walk::SpecialFound::Body(blob))
                        .map_err(Refusal::Walk)
                })
            })?;
            let keep = self.kept.finish_call(env, &mut state, called)?;

            match keep {
                Keep::NoProblem => Ok(env.get_null()?.into_unknown()),
                Keep::Problem(e) => Ok(env.create_string(&e.to_string())?.into_unknown()),
                Keep::Nothing => Err(thrown(
                    env,
                    &WalkError::Invariant("bytes checked with nothing to keep"),
                )),
            }
        })
    }

    #[napi]
    pub fn refusal(&self, env: Env) -> Result<JsUnknown> {
        unwound(env, || {
            let mut state = self.kept.borrow_mut_or_busy(env)?;
            let called = refusing(&mut state, |check| {
                check
                    .verdict()
                    .map(|v| v.err().map(|r| r.to_string()))
                    .map_err(Refusal::Walk)
            });
            let text = self.kept.finish_call(env, &mut state, called)?;

            match text {
                None => Ok(env.get_null()?.into_unknown()),
                Some(text) => Ok(env.create_string(&text)?.into_unknown()),
            }
        })
    }

    #[napi]
    pub fn checked(&self, env: Env) -> Result<JsTypedArray> {
        unwound(env, || {
            let mut state = self.kept.borrow_mut_or_busy(env)?;
            let called = refusing(&mut state, |check| {
                hex_of(check.checked().map_err(Refusal::Walk)?).map_err(Refusal::Addon)
            });
            let packed = self.kept.finish_call(env, &mut state, called)?;

            into_js_uint8_array(env, packed)
        })
    }

    #[napi]
    pub fn parent_count(&self, env: Env) -> Result<JsNumber> {
        unwound(env, || {
            let mut state = self.kept.borrow_mut_or_busy(env)?;
            let called = refusing(&mut state, |check| {
                let len = check.parent_count().map_err(Refusal::Walk)?;

                u32::try_from(len).map_err(|_| Refusal::Addon(Fault::OutOfMemory))
            });

            env.create_uint32(self.kept.finish_call(env, &mut state, called)?)
        })
    }

    #[napi]
    pub fn parents(&self, env: Env, start: f64, limit: f64) -> Result<JsTypedArray> {
        unwound(env, || {
            let start = size(start, "start").map_err(|e| thrown(env, &e))?;
            let limit = size(limit, "limit").map_err(|e| thrown(env, &e))?;
            let mut state = self.kept.borrow_mut_or_busy(env)?;
            let called = refusing(&mut state, |check| {
                let parents = check.parents(start, limit).map_err(Refusal::Walk)?;
                let bytes = parents
                    .len()
                    .checked_mul(PARENT_PAIR_LEN)
                    .ok_or(Refusal::Addon(Fault::OutOfMemory))?;
                let mut packed = Vec::new();

                packed
                    .try_reserve_exact(bytes)
                    .map_err(|_| Refusal::Addon(Fault::OutOfMemory))?;
                for pair in parents {
                    let (commit, parent) = pair.map_err(Refusal::Walk)?;

                    packed.extend_from_slice(&commit.hex());
                    packed.extend_from_slice(&parent.hex());
                }

                Ok(packed)
            });
            let packed = self.kept.finish_call(env, &mut state, called)?;

            into_js_uint8_array(env, packed)
        })
    }

    #[napi]
    pub fn reached(&self, env: Env, ids: JsTypedArray) -> Result<JsTypedArray> {
        unwound(env, || {
            let mut state = self.kept.borrow_mut_or_busy(env)?;
            let called =
                with_borrowed_bytes(ids, |ids| refusing(&mut state, |check| flags(check, ids)))?;
            let flags = self.kept.finish_call(env, &mut state, called)?;

            into_js_uint8_array(env, flags)
        })
    }

    #[napi]
    pub fn forget(&self, env: Env) -> Result<()> {
        unwound(env, || {
            let mut state = self.kept.borrow_mut_or_busy(env)?;
            let called = refusing(&mut state, |check| check.forget().map_err(Refusal::Walk));

            self.kept.finish_call(env, &mut state, called)
        })
    }

    #[napi]
    pub fn work(&self, env: Env) -> Result<JsNumber> {
        unwound(env, || {
            let mut state = self.kept.borrow_mut_or_busy(env)?;
            let called = refusing(&mut state, |check| Ok(check.work()));
            let work = self.kept.finish_call(env, &mut state, called)?;

            env.create_double(js_number(work, "work").map_err(|e| thrown(env, &e))?)
        })
    }

    #[napi]
    pub fn close(&self, env: Env) -> Result<()> {
        unwound(env, || self.kept.close(env))
    }
}

impl ObjectFinalize for CheckWalk {
    fn finalize(self, env: Env) -> Result<()> {
        self.kept.finalize(env)
    }
}

fn one_id(packed: &[u8]) -> StdResult<ObjectId, Fault> {
    let hex: &[u8; ID_HEX_LEN] = packed.try_into().map_err(|_| Fault::BadIds)?;

    ObjectId::from_hex(hex).ok_or(Fault::BadIds)
}

fn js_asked(env: Env, asked: Asked) -> Result<JsUnknown> {
    match asked {
        Asked::Look(ids) => Ok(into_js_uint8_array(env, ids)?.into_unknown()),
        Asked::Wait => Ok(key(env, "wait")?.into_unknown()),
        Asked::Special => Ok(key(env, "special")?.into_unknown()),
        Asked::Settled => Ok(key(env, "settled")?.into_unknown()),
    }
}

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

fn packed_specials(files: &[SpecialFile]) -> StdResult<Vec<u8>, Refusal> {
    let len = files
        .len()
        .checked_mul(SPECIAL_RECORD_LEN)
        .ok_or(Refusal::Addon(Fault::OutOfMemory))?;
    let mut out = Vec::new();

    out.try_reserve_exact(len)
        .map_err(|_| Refusal::Addon(Fault::OutOfMemory))?;

    for f in files {
        out.extend_from_slice(&f.id.hex());
        out.push(match f.kind {
            Special::Gitmodules => SPECIAL_GITMODULES,
            Special::Gitattributes => SPECIAL_GITATTRIBUTES,
        });
    }

    Ok(out)
}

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

fn answer_all(check: &mut Check, packed: &[u8]) -> StdResult<(), Refusal> {
    check.check_unbroken().map_err(Refusal::Walk)?;

    read_answers(packed, record, |id, found| check.answer(id, found))
}

fn flags(check: &Check, packed: &[u8]) -> StdResult<Vec<u8>, Refusal> {
    check.check_unbroken().map_err(Refusal::Walk)?;

    let (ids, []) = packed.as_chunks::<ID_HEX_LEN>() else {
        return Err(Refusal::Addon(Fault::BadIds));
    };

    if !ids.iter().all(|hex| valid_hex(hex)) {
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

fn record(packed: &[u8]) -> StdResult<Record<'_>, Fault> {
    let (id, rest) = packed
        .split_first_chunk::<ID_HEX_LEN>()
        .ok_or(Fault::BadAnswers)?;
    let (&what, rest) = rest.split_first().ok_or(Fault::BadAnswers)?;
    let read = match what {
        ANSWER_MISSING => return Ok(((id, Found::Missing), rest)),
        ANSWER_UNREAD_BLOB => return Ok(((id, Found::Unread(ObjectType::Blob)), rest)),
        ANSWER_WHOLE_TYPED => {
            let (&kind, rest) = rest.split_first().ok_or(Fault::BadAnswers)?;
            let kind = object_type_from_byte(kind).ok_or(Fault::BadAnswers)?;

            return Ok(((id, Found::Whole(kind)), rest));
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
    use crate::kept::{Called, State};
    use crate::walk::Answers;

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

    fn open() -> State<Check> {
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
        let read: Vec<_> = Answers::new(&packed, record)
            .map(|answer| answer.map(|(id, found)| (ObjectId::from_hex(id).unwrap(), found)))
            .collect();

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

        let lost: Called<Asked, Fault> = refusing(ID_HEX_LEN, 0, || {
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

        let mut state: State<Check> = State::Closed;
        let after: Called<u64, ()> = guarded(&mut state, |check| Ok(check.work()));

        assert_eq!(after, Called::Closed);
    }
}

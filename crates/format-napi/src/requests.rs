use super::StdResult;
use super::bytes::{
    into_js_uint8_array, invalid_arg, try_copy_bytes, with_borrowed_bytes, with_two_borrowed_bytes,
};
use super::errors::{Fault, catching_panics, thrown, thrown_with_spent};
use super::values::{index, js_size, key, size, whole};
use super::walk::ID_HEX_LEN;
use grove_format::object::ObjectId;
use grove_format::pktline::{self, PktError};
use grove_format::request::{
    self, AdvertisedRef, BodyError, Fetch, Framing, Head, Negotiation, Refused, Service, V2,
};
use napi::{
    Env, Error, JsBoolean, JsObject, JsTypedArray, JsTypedArrayValue, JsUnknown, Result,
    TypedArrayType,
};
use napi_derive::napi;

const COUNTED_SLOTS: usize = 2;
const COUNTED_SLOT_BYTES: usize = 8;
const COUNTED_BUFFER_BYTES: usize = COUNTED_SLOTS * COUNTED_SLOT_BYTES;

#[napi(object)]
pub struct Bound {
    pub lines: f64,
    pub bytes: f64,
}

fn core_bound(bound: &Bound) -> StdResult<pktline::Bound, Fault> {
    Ok(pktline::Bound {
        lines: size(bound.lines, "lines")?,
        bytes: size(bound.bytes, "bytes")?,
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Failure {
    Body(BodyError),
    Pkt(PktError),
    Addon(Fault),
}

impl From<Fault> for Failure {
    fn from(fault: Fault) -> Self {
        Self::Addon(fault)
    }
}

impl Failure {
    fn thrown(self, env: Env, spent: Option<pktline::Bound>) -> Error {
        match self {
            Self::Body(e) => thrown_with_spent(env, &e, spent),
            Self::Pkt(e) => thrown_with_spent(env, &e, spent),
            Self::Addon(e) => thrown_with_spent(env, &e, spent),
        }
    }
}

pub(crate) struct Unread {
    pub(crate) failure: Failure,
    pub(crate) spent: pktline::Bound,
}

impl From<Refused> for Unread {
    fn from(refused: Refused) -> Self {
        Self {
            failure: Failure::Body(refused.error),
            spent: refused.spent,
        }
    }
}

impl Unread {
    fn thrown(self, env: Env) -> Error {
        self.failure.thrown(env, Some(self.spent))
    }
}

fn write_counted_to_array(
    env: Env,
    counted: Option<JsTypedArray>,
    spent: pktline::Bound,
) -> Result<()> {
    let Some(counted) = counted else {
        return Ok(());
    };
    let JsTypedArrayValue {
        arraybuffer,
        byte_offset,
        length,
        typedarray_type,
        ..
    } = counted.into_value()?;

    if typedarray_type != TypedArrayType::Float64 || length != COUNTED_SLOTS {
        return Err(invalid_arg("expected a Float64Array of two"));
    }

    let lines = js_size(spent.lines, "lines").map_err(|e| thrown(env, &e))?;
    let bytes = js_size(spent.bytes, "bytes").map_err(|e| thrown(env, &e))?;
    let mut buffer = arraybuffer.into_value()?;
    let slots = byte_offset
        .checked_add(COUNTED_BUFFER_BYTES)
        .and_then(|end| buffer.get_mut(byte_offset..end))
        .ok_or_else(|| invalid_arg("a Float64Array that ends past its buffer"))?;
    let (first, second) = slots.split_at_mut(COUNTED_SLOT_BYTES);

    first.copy_from_slice(&lines.to_ne_bytes());
    second.copy_from_slice(&bytes.to_ne_bytes());

    Ok(())
}

#[cfg(feature = "counting")]
fn core<T>(call: impl FnOnce() -> T) -> T {
    grove_format_alloc_tests::uncounted(call)
}

#[cfg(not(feature = "counting"))]
fn core<T>(call: impl FnOnce() -> T) -> T {
    call()
}

struct OwnedCommand {
    old: Option<ObjectId>,
    new: Option<ObjectId>,
    name: Vec<u8>,
}

pub(crate) struct Pushed {
    commands: Vec<OwnedCommand>,
    capabilities: Vec<u8>,
    end: usize,
    spent: pktline::Bound,
}

pub(crate) fn pushed(body: &[u8], bound: pktline::Bound) -> StdResult<Pushed, Unread> {
    let read = core(|| request::read_push(body, bound))?;
    let no_room = || Unread {
        failure: Failure::Addon(Fault::OutOfMemory),
        spent: read.spent,
    };
    let mut commands = Vec::new();

    commands
        .try_reserve_exact(read.request.len())
        .map_err(|_| no_room())?;

    for c in &read.request {
        commands.push(OwnedCommand {
            old: c.old,
            new: c.new,
            name: try_copy_bytes(c.name).map_err(|_| no_room())?,
        });
    }

    Ok(Pushed {
        commands,
        capabilities: try_copy_bytes(read.request.first().map_or(&[][..], |c| c.capabilities))
            .map_err(|_| no_room())?,
        end: read.end,
        spent: read.spent,
    })
}

#[napi]
pub fn read_push(
    env: Env,
    bound: Bound,
    body: JsTypedArray,
    counted: Option<JsTypedArray>,
) -> Result<JsObject> {
    catching_panics(env, || {
        let bound = core_bound(&bound).map_err(|e| thrown(env, &e))?;
        let read = with_borrowed_bytes(body, |body| pushed(body, bound))?;

        let spent = match &read {
            Ok(pushed) => pushed.spent,
            Err(unread) => unread.spent,
        };

        write_counted_to_array(env, counted, spent)?;

        let pushed = read.map_err(|u| u.thrown(env))?;
        let [old_key, new_key, text_key, name_key] = [
            key(env, "old")?,
            key(env, "new")?,
            key(env, "text")?,
            key(env, "name")?,
        ];
        let mut commands = env.create_empty_array()?;

        for (at, c) in pushed.commands.into_iter().enumerate() {
            let mut command = env.create_object()?;
            let text = match request::ref_name_str(&c.name) {
                Some(text) => env.create_string(text)?.into_unknown(),
                None => env.get_null()?.into_unknown(),
            };

            command.set_property(old_key, id_or_null(env, c.old)?)?;
            command.set_property(new_key, id_or_null(env, c.new)?)?;
            command.set_property(text_key, text)?;
            command.set_property(name_key, into_js_uint8_array(env, c.name)?)?;
            commands.set_element(index(env, at)?, command)?;
        }

        let mut out = env.create_object()?;
        let end = js_size(pushed.end, "end").map_err(|e| thrown(env, &e))?;

        out.set_property(key(env, "commands")?, commands)?;
        out.set_property(
            key(env, "capabilities")?,
            into_js_uint8_array(env, pushed.capabilities)?,
        )?;
        out.set_property(key(env, "end")?, env.create_double(end)?)?;
        out.set_property(key(env, "spent")?, js_spent(env, pushed.spent)?)?;

        Ok(out)
    })
}

enum OwnedV2 {
    LsRefs {
        peel: bool,
        symrefs: bool,
        unborn: bool,
    },
    Fetch(Fetch),
    End,
}

fn read_v2(body: &[u8], bound: pktline::Bound) -> StdResult<(OwnedV2, pktline::Bound), Unread> {
    let read = core(|| request::read_v2(body, bound))?;
    let request = match read.request {
        V2::LsRefs(ls) => OwnedV2::LsRefs {
            peel: ls.peel,
            symrefs: ls.symrefs,
            unborn: ls.unborn,
        },
        V2::Fetch(fetch) => OwnedV2::Fetch(fetch),
        V2::End => OwnedV2::End,
    };

    Ok((request, read.spent))
}

#[napi]
pub fn read_fetch_v2(
    env: Env,
    bound: Bound,
    body: JsTypedArray,
    counted: Option<JsTypedArray>,
) -> Result<JsObject> {
    catching_panics(env, || {
        let bound = core_bound(&bound).map_err(|e| thrown(env, &e))?;
        let read = with_borrowed_bytes(body, |body| read_v2(body, bound))?;

        let spent = match &read {
            Ok((_, spent)) => *spent,
            Err(unread) => unread.spent,
        };

        write_counted_to_array(env, counted, spent)?;

        let (request, spent) = read.map_err(|u| u.thrown(env))?;
        let mut out = env.create_object()?;
        let flag = |out: &mut JsObject, name, value| -> Result<()> {
            out.set_property(key(env, name)?, env.get_boolean(value)?)
        };

        match request {
            OwnedV2::LsRefs {
                peel,
                symrefs,
                unborn,
            } => {
                out.set_property(key(env, "command")?, key(env, "ls-refs")?)?;
                flag(&mut out, "peel", peel)?;
                flag(&mut out, "symrefs", symrefs)?;
                flag(&mut out, "unborn", unborn)?;
            }
            OwnedV2::Fetch(fetch) => {
                out.set_property(key(env, "command")?, key(env, "fetch")?)?;
                out.set_property(key(env, "wants")?, ids(env, &fetch.wants)?)?;
                out.set_property(key(env, "haves")?, ids(env, &fetch.haves)?)?;
                flag(&mut out, "done", fetch.done)?;
                flag(&mut out, "ofsDelta", fetch.ofs_delta)?;
                flag(&mut out, "thinPack", fetch.thin_pack)?;
                flag(&mut out, "includeTag", fetch.include_tag)?;
            }
            OwnedV2::End => out.set_property(key(env, "command")?, key(env, "end")?)?,
        }

        out.set_property(key(env, "spent")?, js_spent(env, spent)?)?;

        Ok(out)
    })
}

pub(crate) fn wanted(
    body: &[u8],
    names: &[u8],
    bound: pktline::Bound,
) -> StdResult<Vec<u8>, Failure> {
    let read = core(|| request::read_v2(body, bound)).map_err(|r| Failure::Body(r.error))?;
    let V2::LsRefs(ls) = read.request else {
        return Err(Fault::NotLsRefs.into());
    };
    let Some(all) = names.strip_suffix(b"\0") else {
        return if names.is_empty() {
            Ok(Vec::new())
        } else {
            Err(Fault::BadNames.into())
        };
    };
    let mut flags = Vec::new();

    flags
        .try_reserve_exact(names.iter().filter(|&&c| c == 0).count())
        .map_err(|_| Fault::OutOfMemory)?;

    for name in all.split(|&c| c == 0) {
        flags.push(u8::from(core(|| ls.prefixes.matches(name))));
    }

    Ok(flags)
}

#[napi]
pub fn refs_wanted(
    env: Env,
    bound: Bound,
    body: JsTypedArray,
    names: JsTypedArray,
) -> Result<JsTypedArray> {
    catching_panics(env, || {
        let bound = core_bound(&bound).map_err(|e| thrown(env, &e))?;
        let flags = with_two_borrowed_bytes(body, names, |body, names| wanted(body, names, bound))?
            .map_err(|f| f.thrown(env, None))?;

        into_js_uint8_array(env, flags)
    })
}

struct OwnedV1 {
    wants: Vec<ObjectId>,
    negotiation: Negotiation,
    ofs_delta: bool,
    framing: Framing,
    spent: pktline::Bound,
}

fn read_v1(body: &[u8], bound: pktline::Bound) -> StdResult<OwnedV1, Unread> {
    let read = core(|| request::read_v1(body, bound))?;

    Ok(OwnedV1 {
        wants: read.request.wants,
        negotiation: read.request.negotiation,
        ofs_delta: read.request.ofs_delta,
        framing: read.request.framing,
        spent: read.spent,
    })
}

#[napi]
pub fn read_fetch_v1(
    env: Env,
    bound: Bound,
    body: JsTypedArray,
    counted: Option<JsTypedArray>,
) -> Result<JsObject> {
    catching_panics(env, || {
        let bound = core_bound(&bound).map_err(|e| thrown(env, &e))?;
        let read = with_borrowed_bytes(body, |body| read_v1(body, bound))?;

        let spent = match &read {
            Ok(fetch) => fetch.spent,
            Err(unread) => unread.spent,
        };

        write_counted_to_array(env, counted, spent)?;

        let fetch = read.map_err(|u| u.thrown(env))?;
        let mut out = env.create_object()?;
        let framing = match fetch.framing {
            Framing::Raw => key(env, "raw")?.into_unknown(),
            Framing::SideBand { packet } => {
                let mut framing = env.create_object()?;
                let packet = js_size(packet, "packet").map_err(|e| thrown(env, &e))?;

                framing.set_property(key(env, "packet")?, env.create_double(packet)?)?;
                framing.into_unknown()
            }
        };

        out.set_property(key(env, "wants")?, ids(env, &fetch.wants)?)?;
        let negotiation = match fetch.negotiation {
            Negotiation::Done => "done",
            Negotiation::Pending => "pending",
            Negotiation::Absent => "absent",
        };

        out.set_property(key(env, "negotiation")?, key(env, negotiation)?)?;
        out.set_property(key(env, "ofsDelta")?, env.get_boolean(fetch.ofs_delta)?)?;
        out.set_property(key(env, "framing")?, framing)?;
        out.set_property(key(env, "spent")?, js_spent(env, fetch.spent)?)?;

        Ok(out)
    })
}

#[napi]
pub fn valid_ref_name(env: Env, name: JsTypedArray, deleting: bool) -> Result<JsBoolean> {
    catching_panics(env, || {
        let valid = with_borrowed_bytes(name, |name| request::valid_ref_name(name, deleting))?;

        env.get_boolean(valid)
    })
}

fn ids(env: Env, ids: &[ObjectId]) -> Result<JsObject> {
    let mut out = env.create_empty_array()?;

    for (at, id) in ids.iter().enumerate() {
        out.set_element(index(env, at)?, env.create_string_latin1(&id.hex())?)?;
    }

    Ok(out)
}

fn id_or_null(env: Env, id: Option<ObjectId>) -> Result<JsUnknown> {
    match id {
        Some(id) => Ok(env.create_string_latin1(&id.hex())?.into_unknown()),
        None => Ok(env.get_null()?.into_unknown()),
    }
}

pub(crate) fn js_spent(env: Env, spent: pktline::Bound) -> Result<JsObject> {
    let mut out = env.create_object()?;
    let lines = js_size(spent.lines, "lines").map_err(|e| thrown(env, &e))?;
    let counted = js_size(spent.bytes, "bytes").map_err(|e| thrown(env, &e))?;

    out.set_property(key(env, "lines")?, env.create_double(lines)?)?;
    out.set_property(key(env, "bytes")?, env.create_double(counted)?)?;

    Ok(out)
}

fn split_optional_hex_id(packed: &[u8]) -> StdResult<(Option<ObjectId>, &[u8]), Fault> {
    let (hex, rest) = packed.split_at_checked(ID_HEX_LEN).ok_or(Fault::BadRefs)?;
    let id = ObjectId::from_hex(hex).ok_or(Fault::BadRefs)?;

    Ok(((id != ObjectId::ZERO).then_some(id), rest))
}

pub(crate) fn advertised(
    service: Service,
    v2: bool,
    head: &[u8],
    refs: &[u8],
) -> StdResult<Vec<u8>, Failure> {
    let (id, target) = split_optional_hex_id(head)?;
    let mut list = Vec::new();
    let mut rest = refs;

    while !rest.is_empty() {
        let (id, after) = split_optional_hex_id(rest)?;
        let (peeled, after) = split_optional_hex_id(after)?;
        let nul = after.iter().position(|&c| c == 0).ok_or(Fault::BadRefs)?;
        let (name, tail) = after.split_at_checked(nul).ok_or(Fault::BadRefs)?;

        list.try_reserve(1).map_err(|_| Fault::OutOfMemory)?;
        list.push(AdvertisedRef {
            name,
            id: id.ok_or(Fault::BadRefs)?,
            peeled,
        });
        rest = tail.get(1..).ok_or(Fault::BadRefs)?;
    }

    core(|| request::advertisement(service, &list, Head { target, id }, v2)).map_err(Failure::Pkt)
}

#[napi]
pub fn advertisement(
    env: Env,
    service: String,
    v2: bool,
    head: JsTypedArray,
    refs: JsTypedArray,
) -> Result<JsTypedArray> {
    catching_panics(env, || {
        let service = match service.as_str() {
            "git-upload-pack" => Service::UploadPack,
            "git-receive-pack" => Service::ReceivePack,
            _ => return Err(thrown(env, &Fault::BadService)),
        };
        let written =
            with_two_borrowed_bytes(head, refs, |head, refs| advertised(service, v2, head, refs))?
                .map_err(|f| f.thrown(env, None))?;

        into_js_uint8_array(env, written)
    })
}

#[napi]
pub fn pkt(env: Env, data: JsTypedArray) -> Result<JsTypedArray> {
    catching_panics(env, || {
        let line = with_borrowed_bytes(data, |data| core(|| pktline::encode(data)))?
            .map_err(|e| thrown(env, &e))?;

        into_js_uint8_array(env, line)
    })
}

#[napi]
pub fn sideband(env: Env, band: f64, data: JsTypedArray, packet: f64) -> Result<JsTypedArray> {
    catching_panics(env, || {
        let band = whole(band, "band")
            .and_then(|n| u8::try_from(n).map_err(|_| Fault::BadNumber { name: "band" }))
            .map_err(|e| thrown(env, &e))?;
        let packet = size(packet, "packet").map_err(|e| thrown(env, &e))?;
        let packets = with_borrowed_bytes(data, |data| {
            core(|| pktline::sideband_packets(band, data, packet))
        })?
        .map_err(|e| thrown(env, &e))?;

        into_js_uint8_array(env, packets)
    })
}

#[napi]
pub fn flush(env: Env) -> Result<JsTypedArray> {
    catching_panics(env, || {
        let flush = try_copy_bytes(pktline::FLUSH).map_err(|e| thrown(env, &e))?;

        into_js_uint8_array(env, flush)
    })
}

#[napi]
pub fn delim(env: Env) -> Result<JsTypedArray> {
    catching_panics(env, || {
        let delim = try_copy_bytes(pktline::DELIM).map_err(|e| thrown(env, &e))?;

        into_js_uint8_array(env, delim)
    })
}

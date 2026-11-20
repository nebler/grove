//! What a client asks, read in one call a request ([`read_push`], [`read_fetch_v2`],
//! [`refs_wanted`], [`read_fetch_v1`], [`valid_ref_name`]), and what the server writes: its
//! advertisement and every pkt-line.

use super::Call;
use super::bytes::{bytes, copied, length, uint8_array};
use super::errors::{INVALID_ARG, STRING_EXPECTED, bad_argument, coded, thrown};
use super::values::{boolean, field, hex, index, number, set};
use crate::{Failure, advertised, band_of, bound_of, js_size, service_of, size, wanted};
use grove_format::object::ObjectId;
use grove_format::pktline::{self, Bound};
use grove_format::request::{self, Framing, Negotiation, Refused, V2};
use js_sys::{Array, Float64Array, Object, Uint8Array};
use wasm_bindgen::JsCast;
use wasm_bindgen::prelude::{JsValue, wasm_bindgen};

/// The most of a request's body, from its start, that a reading within `bound` looks at
/// ([`Bound::reach`]), as a number, or `bound`'s error. The loader asks it first, and hands the
/// reading no more of the body than this: so a push's pack, which follows its commands, is not
/// copied to read them. The addon reads the body where it lies, and copies none of it.
#[wasm_bindgen(js_name = bodyReach)]
pub fn body_reach(bound: &JsValue) -> Result<f64, JsValue> {
    let _call = Call::enter()?;

    let reach = core_bound(bound)?.reach();

    js_size(reach, "a body's reach").map_err(|e| thrown(&e))
}

/// A push's body, read by the core within `bound`: `{ commands, capabilities, end, spent }`, each
/// command `{ old, new, text, name }`, as the addon makes it, each value made from the core's
/// reading of this call's copy of the body, with nothing kept between. What the reading counted
/// is written into `counted` as soon as the core returns, before any JavaScript value is made
/// ([`tell`]).
#[wasm_bindgen(js_name = readPush)]
pub fn read_push(
    bound: &JsValue,
    body: &JsValue,
    len: f64,
    counted: &JsValue,
) -> Result<JsValue, JsValue> {
    let _call = Call::enter()?;

    let bound = core_bound(bound)?;
    let counter = Counter::of(counted);
    let body = bytes(body, len)?;
    let read = request::read_push(&body, bound);

    tell(
        &counter,
        read.as_ref().map_or_else(|r| r.spent, |b| b.spent),
    )?;

    let read = read.map_err(refusal)?;
    let keys = [
        JsValue::from_str("old"),
        JsValue::from_str("new"),
        JsValue::from_str("text"),
        JsValue::from_str("name"),
    ];
    let commands = Array::new();

    for (at, c) in read.request.iter().enumerate() {
        let command = Object::new();
        let text = request::ref_name_str(c.name).map_or(JsValue::NULL, JsValue::from_str);

        set(&command, &keys[0], &id_or_null(c.old)?)?;
        set(&command, &keys[1], &id_or_null(c.new)?)?;
        set(&command, &keys[2], &text)?;
        set(&command, &keys[3], &Uint8Array::from(c.name))?;
        set(&commands, &index(at)?, &command)?;
    }

    let capabilities = read.request.first().map_or(&[][..], |c| c.capabilities);
    let end = js_size(read.end, "end").map_err(|e| thrown(&e))?;
    let out = Object::new();

    set(&out, &JsValue::from_str("commands"), &commands)?;
    set(
        &out,
        &JsValue::from_str("capabilities"),
        &Uint8Array::from(capabilities),
    )?;
    set(&out, &JsValue::from_str("end"), &JsValue::from_f64(end))?;
    set(&out, &JsValue::from_str("spent"), &js_spent(read.spent)?)?;

    Ok(out.into())
}

/// A protocol v2 request's body, read by the core within `bound`: `{ command: "ls-refs", peel,
/// symrefs, unborn }`, `{ command: "fetch", wants, haves, done, ofsDelta, thinPack, includeTag }`
/// or `{ command: "end" }`, each with `spent`, as the addon makes them; `counted` as
/// [`read_push`]'s.
#[wasm_bindgen(js_name = readFetchV2)]
pub fn read_fetch_v2(
    bound: &JsValue,
    body: &JsValue,
    len: f64,
    counted: &JsValue,
) -> Result<JsValue, JsValue> {
    let _call = Call::enter()?;

    let bound = core_bound(bound)?;
    let counter = Counter::of(counted);
    let body = bytes(body, len)?;
    let read = request::read_v2(&body, bound);

    tell(
        &counter,
        read.as_ref().map_or_else(|r| r.spent, |b| b.spent),
    )?;

    let read = read.map_err(refusal)?;
    let out = Object::new();
    let flag = |name, value| set(&out, &JsValue::from_str(name), &JsValue::from_bool(value));
    let command = |name| {
        set(
            &out,
            &JsValue::from_str("command"),
            &JsValue::from_str(name),
        )
    };

    match read.request {
        V2::LsRefs(ls) => {
            command("ls-refs")?;
            flag("peel", ls.peel)?;
            flag("symrefs", ls.symrefs)?;
            flag("unborn", ls.unborn)?;
        }
        V2::Fetch(fetch) => {
            command("fetch")?;
            set(&out, &JsValue::from_str("wants"), &ids(&fetch.wants)?)?;
            set(&out, &JsValue::from_str("haves"), &ids(&fetch.haves)?)?;
            flag("done", fetch.done)?;
            flag("ofsDelta", fetch.ofs_delta)?;
            flag("thinPack", fetch.thin_pack)?;
            flag("includeTag", fetch.include_tag)?;
        }
        V2::End => command("end")?,
    }

    set(&out, &JsValue::from_str("spent"), &js_spent(read.spent)?)?;

    Ok(out.into())
}

/// Which of `names`, each followed by a NUL, the ls-refs `body` (read again, within `bound`) asks
/// for: a byte each, 1 or 0, as the addon answers. The loader hands on only as much of the body as
/// the bound reaches, as for a reading.
#[wasm_bindgen(js_name = refsWanted)]
pub fn refs_wanted(
    bound: &JsValue,
    body: &JsValue,
    body_len: f64,
    names: &JsValue,
    names_len: f64,
) -> Result<JsValue, JsValue> {
    let _call = Call::enter()?;

    let bound = core_bound(bound)?;
    let body = bytes(body, body_len)?;
    let names = bytes(names, names_len)?;
    let flags = wanted(&body, &names, bound).map_err(|f| failed(f, None))?;

    Ok(Uint8Array::from(flags.as_slice()).into())
}

/// A v0/v1 fetch's body, read by the core within `bound`: `{ wants, negotiation, ofsDelta,
/// framing, spent }`, as the addon makes it; `counted` as [`read_push`]'s.
#[wasm_bindgen(js_name = readFetchV1)]
pub fn read_fetch_v1(
    bound: &JsValue,
    body: &JsValue,
    len: f64,
    counted: &JsValue,
) -> Result<JsValue, JsValue> {
    let _call = Call::enter()?;

    let bound = core_bound(bound)?;
    let counter = Counter::of(counted);
    let body = bytes(body, len)?;
    let read = request::read_v1(&body, bound);

    tell(
        &counter,
        read.as_ref().map_or_else(|r| r.spent, |b| b.spent),
    )?;

    let read = read.map_err(refusal)?;
    let fetch = &read.request;
    // Made first, as the addon makes it.
    let framing = match fetch.framing {
        Framing::Raw => JsValue::from_str("raw"),
        Framing::SideBand { packet } => {
            let framing = Object::new();
            let packet = js_size(packet, "packet").map_err(|e| thrown(&e))?;

            set(
                &framing,
                &JsValue::from_str("packet"),
                &JsValue::from_f64(packet),
            )?;
            framing.into()
        }
    };
    let negotiation = match fetch.negotiation {
        Negotiation::Done => "done",
        Negotiation::Pending => "pending",
        Negotiation::Absent => "absent",
    };
    let out = Object::new();

    set(&out, &JsValue::from_str("wants"), &ids(&fetch.wants)?)?;
    set(
        &out,
        &JsValue::from_str("negotiation"),
        &JsValue::from_str(negotiation),
    )?;
    set(
        &out,
        &JsValue::from_str("ofsDelta"),
        &JsValue::from_bool(fetch.ofs_delta),
    )?;
    set(&out, &JsValue::from_str("framing"), &framing)?;
    set(&out, &JsValue::from_str("spent"), &js_spent(read.spent)?)?;

    Ok(out.into())
}

/// Whether a push may name the ref `name` in a command that deletes it (`deleting`) or in any
/// other: the core's `valid_ref_name`, git's check.
#[wasm_bindgen(js_name = validRefName)]
pub fn valid_ref_name(name: &JsValue, len: f64, deleting: &JsValue) -> Result<bool, JsValue> {
    let _call = Call::enter()?;

    // Read before the name, as napi's glue converts it before the addon reads the name.
    let deleting = boolean(deleting)?;
    let name = bytes(name, len)?;

    Ok(request::valid_ref_name(&name, deleting))
}

/// What grove's server answers `GET info/refs?service=<service>`, written by the core: `head` and
/// `refs` packed as the loaders say, as the addon takes them.
#[wasm_bindgen]
pub fn advertisement(
    service: &JsValue,
    v2: &JsValue,
    head: &JsValue,
    head_len: f64,
    refs: &JsValue,
    refs_len: f64,
) -> Result<JsValue, JsValue> {
    let _call = Call::enter()?;

    // In the addon's order: napi's glue converts the service and `v2`, then the addon reads the
    // service's name, then the bytes.
    let service = service
        .as_string()
        .ok_or_else(|| bad_argument(STRING_EXPECTED, "expected a string"))?;
    let v2 = boolean(v2)?;
    let service = service_of(&service).map_err(|e| thrown(&e))?;
    let head = bytes(head, head_len)?;
    let refs = bytes(refs, refs_len)?;
    let written = advertised(service, v2, &head, &refs).map_err(|f| failed(f, None))?;

    Ok(Uint8Array::from(written.as_slice()).into())
}

/// `data` as one pkt-line, written by the core. Data too long for one is refused by its length,
/// as the core refuses it, before it is copied in.
#[wasm_bindgen]
pub fn pkt(data: &JsValue, len: f64) -> Result<JsValue, JsValue> {
    let _call = Call::enter()?;

    let array = uint8_array(data)?;
    let len = length(len)?;

    pktline::check_encode_len(len).map_err(|e| thrown(&e))?;

    let data = copied(&array, len)?;
    let line = pktline::encode(&data).map_err(|e| thrown(&e))?;

    Ok(Uint8Array::from(line.as_slice()).into())
}

/// `data` in side-band packets of at most `packet` bytes on `band`, one after another in one
/// buffer, written by the core. A packet size that leaves no room is refused, as the core refuses
/// it (its `sideband` of no data), before the data is copied in, and after data that is no
/// `Uint8Array` is refused, as the addon's glue refuses that before the core sees the size.
#[wasm_bindgen]
pub fn sideband(
    band: &JsValue,
    data: &JsValue,
    len: f64,
    packet: &JsValue,
) -> Result<JsValue, JsValue> {
    let _call = Call::enter()?;

    // In the addon's order: napi's glue converts both numbers, then the addon checks them.
    let (band, packet) = (number(band)?, number(packet)?);
    let band = band_of(band).map_err(|e| thrown(&e))?;
    let packet = size(packet, "packet").map_err(|e| thrown(&e))?;

    let array = uint8_array(data)?;

    // The iterator over no data makes no packet: it is the core's check of the size alone.
    pktline::sideband(band, &[], packet)
        .map(drop)
        .map_err(|e| thrown(&e))?;

    let data = copied(&array, length(len)?)?;
    let packets = pktline::sideband_packets(band, &data, packet).map_err(|e| thrown(&e))?;

    Ok(Uint8Array::from(packets.as_slice()).into())
}

/// The flush-pkt, `0000`, a new copy each call: the loader makes one and exports it.
#[wasm_bindgen]
pub fn flush() -> Result<JsValue, JsValue> {
    let _call = Call::enter()?;

    Ok(Uint8Array::from(pktline::FLUSH).into())
}

/// The delim-pkt, `0001`, a new copy each call: the loader makes one and exports it.
#[wasm_bindgen]
pub fn delim() -> Result<JsValue, JsValue> {
    let _call = Call::enter()?;

    Ok(Uint8Array::from(pktline::DELIM).into())
}

/// The core's bound from JavaScript's, `{ lines, bytes }`: both read first, each a number, then
/// each a size, as the addon converts its `Bound` and then checks it. `bound` is the loader's
/// object of the values it read, so reading it runs nothing of a caller's.
fn core_bound(bound: &JsValue) -> Result<Bound, JsValue> {
    if !bound.is_object() {
        return Err(bad_argument(INVALID_ARG, "the bound must be an object"));
    }

    let lines = field(bound, "lines")?;
    let bytes = field(bound, "bytes")?;

    bound_of(lines, bytes).map_err(|e| thrown(&e))
}

/// Where a reading of a request writes what it counted: the loader's `Float64Array` of two over
/// the caller's, nothing (`undefined`), or anything else (`null`), refused as the addon refuses
/// it, once the core has run.
enum Counter {
    Into(Float64Array),
    Nowhere,
    Wrong,
}

impl Counter {
    fn of(value: &JsValue) -> Self {
        if value.is_undefined() {
            Self::Nowhere
        } else {
            value
                .dyn_ref::<Float64Array>()
                .map_or(Self::Wrong, |a| Self::Into(a.clone()))
        }
    }
}

/// Writes what a reading counted, `[lines, bytes]`, into `counter`, as soon as the core has
/// returned and before any JavaScript value of the reading is made, as the addon does: a setter on
/// `Object.prototype` may throw as the result is made, and the caller reads the count whatever
/// the call throws. The loader made the array over the caller's, of two, after the last of the
/// caller's code it ran; it is written by index, which on a typed array runs nothing and cannot
/// throw. A counter of the wrong kind is refused here, after the core has run, as in the addon.
fn tell(counter: &Counter, spent: Bound) -> Result<(), JsValue> {
    match counter {
        Counter::Nowhere => Ok(()),
        Counter::Wrong => Err(bad_argument(INVALID_ARG, "expected a Float64Array of two")),
        Counter::Into(array) => {
            let lines = js_size(spent.lines, "lines").map_err(|e| thrown(&e))?;
            let bytes = js_size(spent.bytes, "bytes").map_err(|e| thrown(&e))?;

            array.set_index(0, lines);
            array.set_index(1, bytes);

            Ok(())
        }
    }
}

/// The `Error` of a reading the core refused, with what it counted as `spent`.
fn refusal(refused: Refused) -> JsValue {
    coded(&refused.error, Some(refused.spent))
}

/// The `Error` of a [`Failure`], with `spent` if it is a reading's.
fn failed(failure: Failure, spent: Option<Bound>) -> JsValue {
    match failure {
        Failure::Body(e) => coded(&e, spent),
        Failure::Pkt(e) => coded(&e, spent),
        Failure::Binding(e) => coded(&e, spent),
    }
}

/// What a reading counted, `{ lines, bytes }`.
pub(crate) fn js_spent(spent: Bound) -> Result<JsValue, JsValue> {
    let lines = js_size(spent.lines, "lines").map_err(|e| thrown(&e))?;
    let bytes = js_size(spent.bytes, "bytes").map_err(|e| thrown(&e))?;
    let out = Object::new();

    set(&out, &JsValue::from_str("lines"), &JsValue::from_f64(lines))?;
    set(&out, &JsValue::from_str("bytes"), &JsValue::from_f64(bytes))?;

    Ok(out.into())
}

/// The ids, as an array of 40 lowercase hex digits each.
fn ids(ids: &[ObjectId]) -> Result<JsValue, JsValue> {
    let out = Array::new();

    for (at, id) in ids.iter().enumerate() {
        set(&out, &index(at)?, &hex(*id)?)?;
    }

    Ok(out.into())
}

/// `id` in hex, or `null` for none.
fn id_or_null(id: Option<ObjectId>) -> Result<JsValue, JsValue> {
    id.map_or(Ok(JsValue::NULL), hex)
}

//! The module's exports, as `#[wasm_bindgen]` makes them: for each `pub(crate)` function and
//! method marked here, wasm-bindgen generates an exported function of the module that takes and
//! returns numbers (an index into its table of JavaScript values, a pointer into linear memory),
//! and the JavaScript glue that `wasm-bindgen` the command writes around it (`pkg/`), which the
//! loader (`instance.js`) wraps. Every argument is a `&JsValue`, a JavaScript value the glue
//! lends for the call, read here with `js_sys`, but for the length of each byte array, which the
//! loader read with the engine's own getter and passes beside it as an `f64`; every answer is a
//! `JsValue` built here, or a `Result` whose error the glue throws.

use crate::check;
use crate::walk::{self, Refusal};
use crate::{
    Failure, Fault, advertised, band_of, bound_of, js_number, js_size, kind_of, max_size,
    service_of, size, special_name, special_of, wanted, whole,
};
use grove_format::object::{ObjectId, hash};
use grove_format::pack::{Arrival, Batch, Content, Ingest, IngestError, Ingested, Next};
use grove_format::pktline::{self, Bound};
use grove_format::request::{self, Framing, Negotiation, Refused, V2};
use grove_format::walk::{Ask, Check, CheckStep, Keep, Limits, Reach, SpecialFound, WalkError};
use grove_format::{Blame, CodedError, fsck};
use js_sys::{Array, Error, Float64Array, Object, Reflect, Uint8Array};
use std::cell::{Cell, RefCell, RefMut};
use std::sync::atomic::{AtomicU32, Ordering};
use wasm_bindgen::JsCast;
use wasm_bindgen::prelude::{JsValue, wasm_bindgen};

/// How many calls into this instance's exports are running: one more as each is entered, one less
/// as it returns. A call that traps, or that a JavaScript exception crosses, never returns, and
/// leaves it higher.
static OPEN: AtomicU32 = AtomicU32::new(0);

/// [`OPEN`] as it was when the call returning an error took that error from a caller's code (a
/// setter or a getter, through `Reflect.set` or `Reflect.get`), or 0: every export sets it to 0 as
/// it is entered. The loader reads it in the module's memory, without calling into the instance,
/// when a call throws a `WebAssembly.RuntimeError`: one thrown while it is the loader's own count
/// of the calls running is a caller's, returned as any error is, and any other a trap. Between
/// taking a caller's error and returning it, a call allocates nothing, so cannot trap.
static CALLER_ERROR_AT: AtomicU32 = AtomicU32::new(0);

/// A call into an export, from [`Call::enter`] until it is dropped, as the export returns.
struct Call;

impl Call {
    /// Counts a call in [`OPEN`], and clears [`CALLER_ERROR_AT`]. Every export makes one first.
    fn enter() -> Result<Self, JsValue> {
        let open = OPEN
            .load(Ordering::Relaxed)
            .checked_add(1)
            .ok_or_else(|| thrown(&Fault::Invariant("2^32 calls running at once")))?;

        OPEN.store(open, Ordering::Relaxed);
        CALLER_ERROR_AT.store(0, Ordering::Relaxed);

        Ok(Self)
    }
}

impl Drop for Call {
    fn drop(&mut self) {
        // `enter` counted this call, so there is one to take back. Were there none, the count would
        // be left as it is, higher than the calls running, and the loader would take a caller's
        // error for a trap: an instance thrown away, never a trap kept.
        if let Some(open) = OPEN.load(Ordering::Relaxed).checked_sub(1) {
            OPEN.store(open, Ordering::Relaxed);
        }
    }
}

/// `e`, an exception a caller's code threw, marked as the caller's for the loader
/// ([`CALLER_ERROR_AT`]): it is what the call returns.
fn callers(e: JsValue) -> JsValue {
    CALLER_ERROR_AT.store(OPEN.load(Ordering::Relaxed), Ordering::Relaxed);

    e
}

/// The address of [`CALLER_ERROR_AT`] in the module's memory, where the loader reads it as a
/// little-endian `u32`: the same in every instance of the module.
#[wasm_bindgen(js_name = callerErrorMark)]
pub fn caller_error_mark() -> Result<u32, JsValue> {
    let _call = Call::enter()?;

    u32::try_from(CALLER_ERROR_AT.as_ptr().addr())
        .map_err(|_| thrown(&Fault::Invariant("an address past 4 GiB")))
}

/// The largest size the binding takes ([`crate::max_size`]), which the loader exports as
/// `MAX_SIZE`: 2^32 - 1.
#[wasm_bindgen(js_name = maxSize)]
pub fn max_size_js() -> Result<f64, JsValue> {
    let _call = Call::enter()?;

    js_number(max_size(), "MAX_SIZE").map_err(|e| thrown(&e))
}

/// The id of an object of type `kind` (`blob`, `tree`, `commit` or `tag`) with content `data`,
/// as 40 lowercase hex digits. `data` is copied in for the call and freed when it returns.
#[wasm_bindgen(js_name = hashObject)]
pub fn hash_object(kind: &JsValue, data: &JsValue, len: f64) -> Result<JsValue, JsValue> {
    let _call = Call::enter()?;

    let kind = kind_named(kind)?;
    let data = bytes(data, len)?;

    hex(hash(kind, &data))
}

/// Checks the object `data` of type `kind` as `git fsck --strict` does; throws the first
/// problem. A blob is any bytes.
#[wasm_bindgen(js_name = checkObject)]
pub fn check_object(kind: &JsValue, data: &JsValue, len: f64) -> Result<(), JsValue> {
    let _call = Call::enter()?;

    let kind = kind_named(kind)?;
    let data = bytes(data, len)?;

    fsck::check(kind, &data).map_err(|e| thrown(&e))
}

/// The blobs the tree `tree` names `.gitmodules` or `.gitattributes`, in the tree's order: an
/// array of `{ id, kind }`. Made one entry at a time as the core finds them: the tree is this
/// call's own copy, which JavaScript that runs as an entry is set cannot touch, so no list is
/// made first, as the addon must.
#[wasm_bindgen(js_name = specialFiles)]
pub fn special_files(tree: &JsValue, len: f64) -> Result<JsValue, JsValue> {
    let _call = Call::enter()?;

    let tree = bytes(tree, len)?;
    let (id, kind) = (JsValue::from_str("id"), JsValue::from_str("kind"));
    let files = Array::new();

    for (at, f) in fsck::special_files(&tree).enumerate() {
        let file = Object::new();

        set(&file, &id, &hex(f.id)?)?;
        set(&file, &kind, &JsValue::from_str(special_name(f.kind)))?;
        set(&files, &index(at)?, &file)?;
    }

    Ok(files.into())
}

/// Checks `blob` as the special file `kind` (`gitmodules` or `gitattributes`); throws the first
/// problem. One too large to read is refused by its length, as the core refuses it, before it is
/// copied in.
#[wasm_bindgen(js_name = checkSpecial)]
pub fn check_special(kind: &JsValue, blob: &JsValue, len: f64) -> Result<(), JsValue> {
    let _call = Call::enter()?;

    let kind = kind
        .as_string()
        .ok_or_else(|| bad_argument(STRING_EXPECTED, "expected a string"))
        .and_then(|name| special_of(&name).map_err(|e| thrown(&e)))?;
    let array = uint8_array(blob)?;
    let len = length(len)?;

    fsck::check_special_len(kind, len).map_err(|e| thrown(&e))?;

    let blob = copied(&array, len)?;

    fsck::check_special(kind, &blob).map_err(|e| thrown(&e))
}

/// Whether a filesystem reads `name` as `.git`.
#[wasm_bindgen(js_name = isDotGit)]
pub fn is_dot_git(name: &JsValue, len: f64) -> Result<bool, JsValue> {
    let _call = Call::enter()?;

    Ok(fsck::is_dot_git(&bytes(name, len)?))
}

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

/// In the test build only: a panic, which on this target is a trap.
#[cfg(feature = "trapping")]
#[wasm_bindgen]
#[expect(
    clippy::panic,
    reason = "the one export of the test build, which panics on purpose so that a test sees the loader throw the instance away"
)]
pub fn trap() -> Result<(), JsValue> {
    let _call = Call::enter()?;

    panic!("a panic on purpose, in the trapping build");
}

/// A push's pack, read for a store a batch at a time: the core's [`Ingest`], kept between
/// calls. wasm-bindgen keeps it in the module's memory, behind an `Rc` and a `WasmRefCell` of
/// its own, and gives JavaScript an object holding its address; the generated class's `free`
/// drops it, and so does a `FinalizationRegistry` when V8 collects that object.
#[wasm_bindgen]
pub struct PackIngest {
    /// Borrowed by each method for its whole length (mutably by all but `charged`), so that a
    /// call JavaScript makes on this reader while one runs finds it taken and throws
    /// [`Fault::Busy`].
    state: RefCell<State>,
    /// What the reader had charged when a call into it last returned, kept so that a reader
    /// thrown away for a lost batch, or closed, still says what its read cost.
    charged: Cell<u64>,
}

/// Whether a [`PackIngest`] has a reader to call.
#[expect(
    clippy::large_enum_variant,
    reason = "one per read, which wasm-bindgen boxes whole; boxing the reader too would add an allocation that traps when it fails"
)]
enum State {
    Open(Ingest),
    /// A batch could not be made JavaScript values: the reader is thrown away.
    Poisoned,
    /// [`PackIngest::close`] freed the reader.
    Closed,
}

/// How a call on a kept reader failed.
enum Failed {
    /// The core refused. The read ends with that error, which it returns again: the reader is
    /// kept.
    Core(IngestError),
    /// The core answered, but its answer could not be made JavaScript values, for this error:
    /// what the reader handed on is lost, so the reader is thrown away.
    Handing(JsValue),
}

#[wasm_bindgen]
impl PackIngest {
    /// Checks `pack` against `limits` and finds its entries: the pack is copied once, into the
    /// reader's own copy. The loader has read the limits' fields before the pack, as the addon
    /// does, so that a getter that transfers the pack's buffer leaves an empty pack. A pack the
    /// core refuses is not thrown here, one over its limit by its length included, however long:
    /// the first step throws its error.
    #[wasm_bindgen(constructor)]
    pub fn new(limits: &JsValue, pack: &JsValue, len: f64) -> Result<PackIngest, JsValue> {
        let _call = Call::enter()?;

        let limits = core_limits(limits)?;
        let pack = uint8_array(pack)?;
        let len = length(len)?;
        let ingest = Ingest::new_filled(len, limits, |copy| copy_from(&pack, copy));

        Ok(Self {
            charged: Cell::new(ingest.charged()),
            state: RefCell::new(State::Open(ingest)),
        })
    }

    /// The next batch: its objects cost at most `budget` bytes, unless it is one object.
    pub fn step(&self, budget: &JsValue) -> Result<JsValue, JsValue> {
        let _call = Call::enter()?;

        let budget = number(budget).and_then(|n| size(n, "budget").map_err(|e| thrown(&e)))?;

        self.call(|ingest| {
            let batch = ingest.step(budget).map_err(Failed::Core)?;

            js_batch(batch).map_err(Failed::Handing)
        })
    }

    /// Answers a need: the base is the object of type `kind` with content `data`. The core checks
    /// what it can of the base by its length (that one was asked for, the total and the room)
    /// before it reserves the vector it keeps, which the base is then copied into, once: a base
    /// refused for its length is never copied, however long, as in the addon, which reads it in
    /// place. Returns what the reader has charged ([`PackIngest::charged`]), which the loader
    /// keeps, so that it can say it once the instance is gone; the interface returns nothing.
    #[wasm_bindgen(js_name = giveBase)]
    pub fn give_base(&self, kind: &JsValue, data: &JsValue, len: f64) -> Result<f64, JsValue> {
        let _call = Call::enter()?;

        let kind = kind_named(kind)?;
        // Taken before the bytes are, as in the addon.
        let mut state = self.entered()?;
        let data = uint8_array(data)?;
        let len = length(len)?;

        self.run(&mut state, |ingest| {
            ingest
                .give_base_filled(kind, len, |copy| copy_from(&data, copy))
                .map_err(Failed::Core)
        })?;

        self.charged_now()
    }

    /// Answers a need: there is no such object. Returns what the reader has charged, as
    /// `give_base` does.
    #[wasm_bindgen(js_name = noBase)]
    pub fn no_base(&self) -> Result<f64, JsValue> {
        let _call = Call::enter()?;

        self.call(|ingest| ingest.no_base().map_err(Failed::Core))?;

        self.charged_now()
    }

    /// The bytes the read has cost so far, as the core's `Limits::max_total_bytes` counts them,
    /// when a call into the reader last returned. A reader thrown away or closed says it too.
    pub fn charged(&self) -> Result<f64, JsValue> {
        let _call = Call::enter()?;

        let _entered = self.state.try_borrow().map_err(|_| thrown(&Fault::Busy))?;

        self.charged_now()
    }

    /// Frees the reader and its copy of the pack now. Every later call but `charged`, `close`
    /// too, throws [`Fault::Closed`]'s code. A reader thrown away is closed without complaint.
    pub fn close(&self) -> Result<(), JsValue> {
        let _call = Call::enter()?;

        let mut state = self.entered()?;

        match std::mem::replace(&mut *state, State::Closed) {
            State::Open(_) | State::Poisoned => Ok(()),
            State::Closed => Err(thrown(&Fault::Closed)),
        }
    }
}

impl PackIngest {
    /// What the reader had charged when a call into it last returned, as a JavaScript number.
    fn charged_now(&self) -> Result<f64, JsValue> {
        js_number(self.charged.get(), "charged").map_err(|e| thrown(&e))
    }

    /// The reader's state, borrowed mutably until what is returned is dropped; [`Fault::Busy`]
    /// thrown if a call on this reader is running.
    fn entered(&self) -> Result<RefMut<'_, State>, JsValue> {
        self.state
            .try_borrow_mut()
            .map_err(|_| thrown(&Fault::Busy))
    }

    /// Runs `call` on the kept reader with its state borrowed for the whole call, JavaScript
    /// values made included.
    fn call<T>(&self, call: impl FnOnce(&mut Ingest) -> Result<T, Failed>) -> Result<T, JsValue> {
        let mut state = self.entered()?;

        self.run(&mut state, call)
    }

    /// Runs `call` on the reader in `state`, this object's, which the caller has borrowed; keeps
    /// what the reader has charged; throws the reader away if its answer was lost; and makes an
    /// `Error` of a refusal.
    fn run<T>(
        &self,
        state: &mut State,
        call: impl FnOnce(&mut Ingest) -> Result<T, Failed>,
    ) -> Result<T, JsValue> {
        let ingest = match state {
            State::Open(ingest) => ingest,
            State::Poisoned => return Err(thrown(&Fault::Poisoned)),
            State::Closed => return Err(thrown(&Fault::Closed)),
        };
        let result = call(ingest);

        self.charged.set(ingest.charged());

        match result {
            Ok(value) => Ok(value),
            Err(Failed::Core(e)) => Err(thrown(&e)),
            Err(Failed::Handing(e)) => {
                *state = State::Poisoned;
                Err(e)
            }
        }
    }
}

/// Which of some targets the refs reach, through commits and tags, or everything they reach: the
/// core's [`Reach`] in `Scope::History` or `Scope::Everything`, kept between calls as a
/// [`PackIngest`] is, by the same rules: `&self` and a
/// `RefCell` (`wasm.busy`), and a state thrown away when the ids a step handed out could not be
/// made JavaScript values. Every byte array is copied in once; the answers' bodies are read from
/// that copy.
#[wasm_bindgen]
pub struct ReachWalk {
    state: RefCell<WalkState>,
}

/// Whether a [`ReachWalk`] has a walk to call.
enum WalkState {
    Open(Reach),
    /// The ids a step handed out could not be made JavaScript values: the walk is thrown away.
    Poisoned,
    /// [`ReachWalk::close`] freed the walk.
    Closed,
}

/// How a call on a kept walk failed.
enum WalkFailed {
    /// The core or the binding refused; the walk is kept (the core's error breaks it for good).
    Refused(Refusal),
    /// The ids a step handed out could not be made JavaScript values, for this error.
    Lost(JsValue),
}

#[wasm_bindgen]
impl ReachWalk {
    /// A walk in `scope` (`history`, or none, or `everything`, a name the loader bounded as
    /// `named` says) that looks for `targets` (packed ids), within `limits`, the loader's object
    /// of the one value it read, `maxBytes`, before it read the targets. As in the addon, whose
    /// glue converts the arguments first: a scope that is not a string, then the limits, then the
    /// scope's name. Targets the core would refuse by their count, or that are no whole number of
    /// ids, are refused by their length before they are copied in, as the addon refuses them once
    /// read.
    #[wasm_bindgen(constructor)]
    pub fn new(
        limits: &JsValue,
        targets: &JsValue,
        len: f64,
        scope: &JsValue,
    ) -> Result<ReachWalk, JsValue> {
        let _call = Call::enter()?;

        if !limits.is_object() {
            return Err(bad_argument(INVALID_ARG, "the limits must be an object"));
        }

        let max_bytes = field(limits, "maxBytes")?;
        let scope = if scope.is_undefined() || scope.is_null() {
            None
        } else {
            Some(
                scope
                    .as_string()
                    .ok_or_else(|| bad_argument(STRING_EXPECTED, "expected a string"))?,
            )
        };
        let limits = Limits {
            max_bytes: size(max_bytes, "maxBytes").map_err(|e| thrown(&e))?,
        };
        let scope = walk::scope_of(scope.as_deref()).map_err(|e| thrown(&e))?;
        let array = uint8_array(targets)?;
        let len = length(len)?;

        walk::check_targets_len(len, limits).map_err(refused)?;

        let targets = copied(&array, len)?;
        let reach = walk::made(&targets, limits, scope).map_err(refused)?;

        Ok(Self {
            state: RefCell::new(WalkState::Open(reach)),
        })
    }

    /// Takes a page of the refs' ids, packed; true where the driver may stop reading refs.
    pub fn tips(&self, page: &JsValue, len: f64) -> Result<bool, JsValue> {
        let _call = Call::enter()?;

        // Taken before the bytes are, as in the addon.
        let mut state = self.entered()?;
        let page = bytes(page, len)?;

        walk_run(&mut state, |reach| {
            reach
                .check_unbroken()
                .map_err(|e| WalkFailed::Refused(Refusal::Walk(e)))?;

            let ids = walk::ids_of(&page).map_err(|e| WalkFailed::Refused(Refusal::Binding(e)))?;

            reach
                .tips(&ids)
                .map_err(|e| WalkFailed::Refused(Refusal::Walk(e)))
        })
    }

    /// What the walk needs next: at most `max_ids` ids to look up (packed), `"wait"`, or
    /// `"done"`.
    pub fn step(&self, max_ids: &JsValue) -> Result<JsValue, JsValue> {
        let _call = Call::enter()?;

        let max_ids = number(max_ids).and_then(|n| size(n, "maxIds").map_err(|e| thrown(&e)))?;
        let mut state = self.entered()?;

        walk_run(&mut state, |reach| match reach.step(max_ids) {
            Ok(Ask::Look(ids)) => {
                let hex = walk::hex_of(ids).map_err(|e| WalkFailed::Lost(thrown(&e)))?;

                Ok(Uint8Array::from(hex.as_slice()).into())
            }
            Ok(Ask::Wait) => Ok(JsValue::from_str("wait")),
            Ok(Ask::Done) => Ok(JsValue::from_str("done")),
            Err(e) => Err(WalkFailed::Refused(Refusal::Walk(e))),
        })
    }

    /// Answers a batch of ids the walk handed out, packed, in one call: the buffer is copied in
    /// once, and the bodies read from the copy.
    pub fn answer(&self, answers: &JsValue, len: f64) -> Result<(), JsValue> {
        let _call = Call::enter()?;

        let mut state = self.entered()?;
        let answers = bytes(answers, len)?;

        walk_run(&mut state, |reach| {
            walk::answer_all(reach, &answers).map_err(WalkFailed::Refused)
        })
    }

    /// For each of `ids` (packed), whether the walk reached it: a byte each, 1 or 0.
    pub fn reached(&self, ids: &JsValue, len: f64) -> Result<JsValue, JsValue> {
        let _call = Call::enter()?;

        let mut state = self.entered()?;
        let ids = bytes(ids, len)?;
        let flags = walk_run(&mut state, |reach| {
            walk::flags(reach, &ids).map_err(WalkFailed::Refused)
        })?;

        Ok(Uint8Array::from(flags.as_slice()).into())
    }

    /// gc's verdict on each of `stored` (packed): a byte each, 1 to keep it, 0 to delete it.
    pub fn mark(&self, stored: &JsValue, len: f64) -> Result<JsValue, JsValue> {
        let _call = Call::enter()?;

        let mut state = self.entered()?;
        let stored = bytes(stored, len)?;
        let verdicts = walk_run(&mut state, |reach| {
            walk::verdicts(reach, &stored).map_err(WalkFailed::Refused)
        })?;

        Ok(Uint8Array::from(verdicts.as_slice()).into())
    }

    /// The work the walk has done.
    pub fn work(&self) -> Result<f64, JsValue> {
        let _call = Call::enter()?;

        let mut state = self.entered()?;
        let work = walk_run(&mut state, |reach| Ok(reach.work()))?;

        js_number(work, "work").map_err(|e| thrown(&e))
    }

    /// Frees the walk now. Every later call, `close` too, throws `wasm.closed`; closing one
    /// thrown away does not.
    pub fn close(&self) -> Result<(), JsValue> {
        let _call = Call::enter()?;

        let mut state = self.entered()?;

        match std::mem::replace(&mut *state, WalkState::Closed) {
            WalkState::Open(_) | WalkState::Poisoned => Ok(()),
            WalkState::Closed => Err(thrown(&Fault::WalkClosed)),
        }
    }
}

impl ReachWalk {
    fn entered(&self) -> Result<RefMut<'_, WalkState>, JsValue> {
        self.state
            .try_borrow_mut()
            .map_err(|_| thrown(&Fault::WalkBusy))
    }
}

/// Runs `call` on the walk in `state`, which the caller has borrowed; throws the walk away if
/// the ids it handed out were lost; and makes an `Error` of a refusal.
fn walk_run<T>(
    state: &mut WalkState,
    call: impl FnOnce(&mut Reach) -> Result<T, WalkFailed>,
) -> Result<T, JsValue> {
    let reach = match state {
        WalkState::Open(reach) => reach,
        WalkState::Poisoned => return Err(thrown(&Fault::WalkPoisoned)),
        WalkState::Closed => return Err(thrown(&Fault::WalkClosed)),
    };

    match call(reach) {
        Ok(value) => Ok(value),
        Err(WalkFailed::Refused(e)) => Err(refused(e)),
        Err(WalkFailed::Lost(e)) => {
            *state = WalkState::Poisoned;
            Err(e)
        }
    }
}

/// The `Error` of what the core or the binding refused of a walk.
fn refused(refusal: Refusal) -> JsValue {
    match refusal {
        Refusal::Walk(e) => thrown(&e),
        Refusal::Binding(e) => thrown(&e),
    }
}

/// The check of a push's ref moves, one root after another on one graph: the core's [`Check`],
/// kept between calls as a [`ReachWalk`] is, by the same rules: `&self` and a `RefCell`
/// (`wasm.busy`), and a state thrown away when the ids a step handed out could not be made
/// JavaScript values. Every byte array is copied in once, but a special file's blob that the core
/// refuses by its length alone, which is never copied ([`Check::special_by_len`]).
#[wasm_bindgen]
pub struct CheckWalk {
    state: RefCell<CheckState>,
}

/// Whether a [`CheckWalk`] has a check to call.
#[expect(
    clippy::large_enum_variant,
    reason = "one per check, which wasm-bindgen boxes whole; boxing the check too would add an allocation that aborts when it fails"
)]
enum CheckState {
    Open(Check),
    /// The ids a step handed out could not be made JavaScript values: the check is thrown away.
    Poisoned,
    /// [`CheckWalk::close`] freed the check.
    Closed,
}

#[wasm_bindgen]
impl CheckWalk {
    /// A check within `limits`, the loader's object of the one value it read, `maxBytes`.
    #[wasm_bindgen(constructor)]
    pub fn new(limits: &JsValue) -> Result<CheckWalk, JsValue> {
        let _call = Call::enter()?;

        if !limits.is_object() {
            return Err(bad_argument(INVALID_ARG, "the limits must be an object"));
        }

        let max_bytes = field(limits, "maxBytes")?;
        let limits = Limits {
            max_bytes: size(max_bytes, "maxBytes").map_err(|e| thrown(&e))?,
        };

        Ok(Self {
            state: RefCell::new(CheckState::Open(Check::new(limits))),
        })
    }

    /// Hands in the next root, `id` (packed), which must be a `must_be` (a name the loader
    /// bounded) where that is given. As in the addon, whose glue converts the arguments first: a
    /// type's name that is not a string, then the name, then the id.
    pub fn root(&self, id: &JsValue, len: f64, must_be: &JsValue) -> Result<(), JsValue> {
        let _call = Call::enter()?;

        let must_be = if must_be.is_undefined() || must_be.is_null() {
            None
        } else {
            let name = must_be
                .as_string()
                .ok_or_else(|| bad_argument(STRING_EXPECTED, "expected a string"))?;

            Some(kind_of(&name).map_err(|e| thrown(&e))?)
        };
        let mut state = self.entered()?;
        let id = bytes(id, len)?;

        check_run(&mut state, |check| {
            check
                .check_unbroken()
                .map_err(|e| CheckFailed::Refused(Refusal::Walk(e)))?;

            let id = check::one_id(&id).map_err(|e| CheckFailed::Refused(Refusal::Binding(e)))?;

            check
                .root(id, must_be)
                .map_err(|e| CheckFailed::Refused(Refusal::Walk(e)))
        })
    }

    /// What the walk needs next: at most `max_ids` ids to look up (packed), `"wait"`,
    /// `"special"` or `"settled"`.
    pub fn step(&self, max_ids: &JsValue) -> Result<JsValue, JsValue> {
        let _call = Call::enter()?;

        let max_ids = number(max_ids).and_then(|n| size(n, "maxIds").map_err(|e| thrown(&e)))?;
        let mut state = self.entered()?;

        check_run(&mut state, |check| match check.step(max_ids) {
            Ok(CheckStep::Look(ids)) => {
                let hex = walk::hex_of(ids).map_err(|e| CheckFailed::Lost(thrown(&e)))?;

                Ok(Uint8Array::from(hex.as_slice()).into())
            }
            Ok(CheckStep::Wait) => Ok(JsValue::from_str("wait")),
            Ok(CheckStep::Special(_)) => Ok(JsValue::from_str("special")),
            Ok(CheckStep::Settled(_)) => Ok(JsValue::from_str("settled")),
            Err(e) => Err(CheckFailed::Refused(Refusal::Walk(e))),
        })
    }

    /// Answers a batch of ids the walk handed out, packed, in one call: the buffer is copied in
    /// once, and the bodies read from the copy.
    pub fn answer(&self, answers: &JsValue, len: f64) -> Result<(), JsValue> {
        let _call = Call::enter()?;

        let mut state = self.entered()?;
        let answers = bytes(answers, len)?;

        check_run(&mut state, |check| {
            check::answer_all(check, &answers).map_err(CheckFailed::Refused)
        })
    }

    /// The special files the last step handed out, packed.
    pub fn specials(&self) -> Result<JsValue, JsValue> {
        let _call = Call::enter()?;

        let mut state = self.entered()?;
        let packed = check_run(&mut state, |check| {
            let files = check
                .special_files()
                .map_err(|e| CheckFailed::Refused(Refusal::Walk(e)))?;

            check::packed_specials(files).map_err(|e| CheckFailed::Refused(Refusal::Binding(e)))
        })?;

        Ok(Uint8Array::from(packed.as_slice()).into())
    }

    /// Answers the special file `id` as `kind` with the verdict the store keeps: `problem`'s
    /// text (UTF-8) where one was `given`, or no problem where the caller passed null or
    /// undefined. The loader tells the two apart, since it hands on what is not a `Uint8Array` as
    /// null: a problem given that is not one is refused as an argument of the wrong type, as the
    /// addon refuses it, never taken for no problem.
    pub fn kept(
        &self,
        id: &JsValue,
        len: f64,
        kind: &JsValue,
        given: bool,
        problem: &JsValue,
        problem_len: f64,
    ) -> Result<(), JsValue> {
        let _call = Call::enter()?;

        let kind = special_named(kind)?;
        let mut state = self.entered()?;
        let id = bytes(id, len)?;
        let problem = if given {
            Some(bytes(problem, problem_len)?)
        } else {
            None
        };

        check_run(&mut state, |check| {
            check::kept(check, &id, kind, problem.as_deref()).map_err(CheckFailed::Refused)
        })
    }

    /// Answers the special file `id` as `kind` with the blob's bytes: what the store is to keep,
    /// null for no problem or the problem's text. A blob the core refuses by its length alone is
    /// not copied in.
    pub fn judge(
        &self,
        id: &JsValue,
        len: f64,
        kind: &JsValue,
        blob: &JsValue,
        blob_len: f64,
    ) -> Result<JsValue, JsValue> {
        let _call = Call::enter()?;

        let kind = special_named(kind)?;
        let mut state = self.entered()?;
        let id = bytes(id, len)?;
        let array = uint8_array(blob)?;
        let blob_len = length(blob_len)?;
        let keep = check_run(&mut state, |check| {
            let refused = |e| CheckFailed::Refused(Refusal::Walk(e));

            check.check_unbroken().map_err(refused)?;

            let id = check::one_id(&id).map_err(|e| CheckFailed::Refused(Refusal::Binding(e)))?;

            if let Some(keep) = check.special_by_len(id, kind, blob_len).map_err(refused)? {
                return Ok(keep);
            }

            let blob = copied(&array, blob_len).map_err(CheckFailed::Copy)?;

            check
                .special(id, kind, SpecialFound::Body(&blob))
                .map_err(refused)
        })?;

        match keep {
            Keep::NoProblem => Ok(JsValue::NULL),
            Keep::Problem(e) => Ok(JsValue::from_str(&e.to_string())),
            // Bytes checked always say what to keep.
            Keep::Nothing => Err(thrown(&WalkError::Invariant(
                "bytes checked with nothing to keep",
            ))),
        }
    }

    /// The settled root's refusal, as a pusher is told it, or null where it is whole.
    pub fn refusal(&self) -> Result<JsValue, JsValue> {
        let _call = Call::enter()?;

        let mut state = self.entered()?;
        let text = check_run(&mut state, |check| {
            check
                .verdict()
                .map(|v| v.err().map(|r| r.to_string()))
                .map_err(|e| CheckFailed::Refused(Refusal::Walk(e)))
        })?;

        Ok(text.map_or(JsValue::NULL, |t| JsValue::from_str(&t)))
    }

    /// What the settled root takes out of quarantine, packed, in the order found.
    pub fn checked(&self) -> Result<JsValue, JsValue> {
        let _call = Call::enter()?;

        let mut state = self.entered()?;
        let packed = check_run(&mut state, |check| {
            let ids = check
                .checked()
                .map_err(|e| CheckFailed::Refused(Refusal::Walk(e)))?;

            walk::hex_of(ids).map_err(|e| CheckFailed::Refused(Refusal::Binding(e)))
        })?;

        Ok(Uint8Array::from(packed.as_slice()).into())
    }

    /// For each of `ids` (packed), whether the settled root reached it: a byte each, 1 or 0.
    pub fn reached(&self, ids: &JsValue, len: f64) -> Result<JsValue, JsValue> {
        let _call = Call::enter()?;

        let mut state = self.entered()?;
        let ids = bytes(ids, len)?;
        let flags = check_run(&mut state, |check| {
            check::flags(check, &ids).map_err(CheckFailed::Refused)
        })?;

        Ok(Uint8Array::from(flags.as_slice()).into())
    }

    /// Forgets everything the check met.
    pub fn forget(&self) -> Result<(), JsValue> {
        let _call = Call::enter()?;

        let mut state = self.entered()?;

        check_run(&mut state, |check| {
            check
                .forget()
                .map_err(|e| CheckFailed::Refused(Refusal::Walk(e)))
        })
    }

    /// The work the check has done.
    pub fn work(&self) -> Result<f64, JsValue> {
        let _call = Call::enter()?;

        let mut state = self.entered()?;
        let work = check_run(&mut state, |check| Ok(check.work()))?;

        js_number(work, "work").map_err(|e| thrown(&e))
    }

    /// Frees the check now. Every later call, `close` too, throws `wasm.closed`; closing one
    /// thrown away does not.
    pub fn close(&self) -> Result<(), JsValue> {
        let _call = Call::enter()?;

        let mut state = self.entered()?;

        match std::mem::replace(&mut *state, CheckState::Closed) {
            CheckState::Open(_) | CheckState::Poisoned => Ok(()),
            CheckState::Closed => Err(thrown(&Fault::CheckClosed)),
        }
    }
}

impl CheckWalk {
    fn entered(&self) -> Result<RefMut<'_, CheckState>, JsValue> {
        self.state
            .try_borrow_mut()
            .map_err(|_| thrown(&Fault::CheckBusy))
    }
}

/// How a call on a kept check failed.
enum CheckFailed {
    /// The core or the binding refused; the check is kept (the core's error breaks it for good).
    Refused(Refusal),
    /// A blob could not be copied in, for this error; the check is kept, the special file still
    /// to be answered.
    Copy(JsValue),
    /// The ids a step handed out could not be made JavaScript values, for this error.
    Lost(JsValue),
}

/// Runs `call` on the check in `state`, which the caller has borrowed; throws the check away if
/// the ids it handed out were lost; and makes an `Error` of a refusal.
fn check_run<T>(
    state: &mut CheckState,
    call: impl FnOnce(&mut Check) -> Result<T, CheckFailed>,
) -> Result<T, JsValue> {
    let check = match state {
        CheckState::Open(check) => check,
        CheckState::Poisoned => return Err(thrown(&Fault::CheckPoisoned)),
        CheckState::Closed => return Err(thrown(&Fault::CheckClosed)),
    };

    match call(check) {
        Ok(value) => Ok(value),
        Err(CheckFailed::Refused(e)) => Err(refused(e)),
        Err(CheckFailed::Copy(e)) => Err(e),
        Err(CheckFailed::Lost(e)) => {
            *state = CheckState::Poisoned;
            Err(e)
        }
    }
}

/// The special file a name the loader bounded names, or an `Error` as `checkSpecial`'s.
fn special_named(kind: &JsValue) -> Result<grove_format::fsck::Special, JsValue> {
    kind.as_string()
        .ok_or_else(|| bad_argument(STRING_EXPECTED, "expected a string"))
        .and_then(|name| special_of(&name).map_err(|e| thrown(&e)))
}

/// The core's limits from JavaScript's: all five read first, each a number, then each a whole
/// number from 0 to 2^53 - 1 that fits its field (a `u32` for the count, a `usize`, 32 bits, for
/// the byte limits), as the addon converts its `PackLimits` and then checks them. `limits` is the
/// loader's object of the values it read, so reading it runs nothing of a caller's.
fn core_limits(limits: &JsValue) -> Result<grove_format::pack::Limits, JsValue> {
    if !limits.is_object() {
        return Err(bad_argument(INVALID_ARG, "the limits must be an object"));
    }

    let read = |name| {
        Reflect::get(limits, &JsValue::from_str(name))
            .map_err(callers)
            .and_then(|value| {
                value.as_f64().ok_or_else(|| {
                    // napi's glue calls a field that is not there missing, and one of another type
                    // not a number.
                    if value.is_undefined() {
                        bad_argument(INVALID_ARG, &format!("{name} is missing"))
                    } else {
                        bad_argument(NUMBER_EXPECTED, &format!("{name} must be a number"))
                    }
                })
            })
    };
    let pack = read("maxPackBytes")?;
    let object = read("maxObjectBytes")?;
    let objects = read("maxObjects")?;
    let total = read("maxTotalBytes")?;
    let base = read("maxBaseBytes")?;
    let checked = || {
        Ok(grove_format::pack::Limits {
            max_pack_bytes: size(pack, "maxPackBytes")?,
            max_object_bytes: size(object, "maxObjectBytes")?,
            max_objects: whole(objects, "maxObjects").and_then(|n| {
                u32::try_from(n).map_err(|_| Fault::BadNumber { name: "maxObjects" })
            })?,
            max_total_bytes: whole(total, "maxTotalBytes")?,
            max_base_bytes: size(base, "maxBaseBytes")?,
        })
    };

    checked().map_err(|e: Fault| thrown(&e))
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

/// The field `name` of `object`, the loader's object of the values it read, as a number: missing,
/// or of another type, as napi's glue refuses one.
fn field(object: &JsValue, name: &str) -> Result<f64, JsValue> {
    let value = Reflect::get(object, &JsValue::from_str(name)).map_err(callers)?;

    value.as_f64().ok_or_else(|| {
        if value.is_undefined() {
            bad_argument(INVALID_ARG, &format!("{name} is missing"))
        } else {
            bad_argument(NUMBER_EXPECTED, &format!("{name} must be a number"))
        }
    })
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
fn js_spent(spent: Bound) -> Result<JsValue, JsValue> {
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

/// `value` as a boolean, or the error of an argument of the wrong type.
fn boolean(value: &JsValue) -> Result<bool, JsValue> {
    value
        .as_bool()
        .ok_or_else(|| bad_argument(BOOLEAN_EXPECTED, "expected a boolean"))
}

/// `value` as a number, or the error of an argument of the wrong type.
fn number(value: &JsValue) -> Result<f64, JsValue> {
    value
        .as_f64()
        .ok_or_else(|| bad_argument(NUMBER_EXPECTED, "expected a number"))
}

/// The object type named by `value`, a string.
fn kind_named(value: &JsValue) -> Result<grove_format::object::ObjectType, JsValue> {
    let name = value
        .as_string()
        .ok_or_else(|| bad_argument(STRING_EXPECTED, "expected a string"))?;

    kind_of(&name).map_err(|e| thrown(&e))
}

/// `value` as a `Uint8Array`, or the error of an argument of the wrong type. The loader hands the
/// Rust a `Uint8Array` it made over the bytes of one JavaScript passed (a Node `Buffer` too, or one
/// of another realm), `null` for anything else, a typed array of another kind included, as the
/// addon refuses one, and `undefined` for a `Uint8Array` that a resize of its buffer left out of
/// bounds, which the addon refuses in these words.
fn uint8_array(value: &JsValue) -> Result<Uint8Array, JsValue> {
    value.dyn_ref::<Uint8Array>().cloned().ok_or_else(|| {
        let message = if value.is_undefined() {
            "a Uint8Array that ends past its buffer"
        } else {
            "expected a Uint8Array"
        };

        bad_argument(INVALID_ARG, message)
    })
}

/// The length of a byte array, `len`, which the loader read with the engine's own getter, captured
/// when it was imported, and passes as a number. Not read here through the array's `length`, which
/// goes through `%TypedArray%.prototype`'s getter, which code in the process can redefine after the
/// loader was imported: a getter that lied would size the copy wrongly, and the answer with it.
/// js-sys's `copy_to` still reads `length` once, and panics if it is not this, a trap.
fn length(len: f64) -> Result<u64, JsValue> {
    whole(len, "a Uint8Array's length").map_err(|e| thrown(&e))
}

/// `len` as a `usize`, the length of a copy in this module's memory. Bytes of 4 GiB or more have
/// no room there, 4 GiB at most in all, so they are [`Fault::OutOfMemory`] before anything of
/// them is copied, as a copy the allocator cannot give is.
fn within_memory(len: u64) -> Result<usize, JsValue> {
    usize::try_from(len).map_err(|_| thrown(&Fault::OutOfMemory { size: len }))
}

/// The bytes of `value`, a `Uint8Array` of `len` bytes, copied into this module's memory
/// ([`copied`]).
fn bytes(value: &JsValue, len: f64) -> Result<Vec<u8>, JsValue> {
    let array = uint8_array(value)?;
    let len = length(len)?;

    copied(&array, len)
}

/// The bytes of `array`, `len` of them ([`length`]), copied into this module's memory, where alone
/// Rust can read them: a vector of their length, reserved fallibly, so that no room for it is
/// [`Fault::OutOfMemory`] and not a trap.
fn copied(array: &Uint8Array, len: u64) -> Result<Vec<u8>, JsValue> {
    let len = within_memory(len)?;
    let mut out = Vec::new();

    out.try_reserve_exact(len)
        // `usize` is at most 64 bits on every target Rust has, so this cast loses nothing.
        .map_err(|_| thrown(&Fault::OutOfMemory { size: len as u64 }))?;
    // Within the room just reserved: nothing more is allocated.
    out.resize(len, 0);
    copy_from(array, &mut out);

    Ok(out)
}

/// Copies `array` into `out`, a slice of its length, which the loader read and no JavaScript has
/// run since, so the two agree, unless code in the process redefined `%TypedArray%.prototype`'s
/// `length` getter: `copy_to` reads it and panics if it differs, a trap, so that such a getter
/// gives no wrong answer, and the instance is thrown away. Nothing is copied when there
/// is nothing to copy: `copy_to` calls `Uint8Array.prototype.set`, which throws for a buffer
/// JavaScript detached (whose length is 0), and an exception thrown there would cross this
/// module's frames, which wasm-bindgen does not catch for it, without running their drops.
fn copy_from(array: &Uint8Array, out: &mut [u8]) {
    if !out.is_empty() {
        array.copy_to(out);
    }
}

/// `id` in hex as a JavaScript string, made from the stack.
fn hex(id: ObjectId) -> Result<JsValue, JsValue> {
    let hex = id.hex();

    std::str::from_utf8(&hex)
        .map(JsValue::from_str)
        .map_err(|_| thrown(&Fault::Invariant("an id's hex is not ASCII")))
}

/// `at` as an index of a JavaScript array, which counts its elements in 32 bits.
fn index(at: usize) -> Result<JsValue, JsValue> {
    u32::try_from(at)
        .map(JsValue::from)
        .map_err(|_| thrown(&Fault::BadNumber { name: "an index" }))
}

/// Sets `key` of `target` to `value` as an assignment does (`Reflect.set`, which runs a setter
/// on the prototype for `key`, as the addon's `napi_set_property` does). A setter that throws
/// makes this its error; a property that cannot be set (a read-only one on the prototype) an
/// `Error` of its own.
fn set(target: &JsValue, key: &JsValue, value: &JsValue) -> Result<(), JsValue> {
    if Reflect::set(target, key, value).map_err(callers)? {
        Ok(())
    } else {
        Err(Error::new("a property of the answer could not be set").into())
    }
}

/// A batch as JavaScript sees it, `{ objects, next }`, built property by property in the addon's
/// order. Each object is made and its vectors freed before the next.
fn js_batch(batch: Batch) -> Result<JsValue, JsValue> {
    let keys = Keys::new();
    let next = Object::new();

    match batch.next {
        Next::More => set(&next, &JsValue::from_str("more"), &JsValue::TRUE)?,
        Next::NeedBase(id) => set(&next, &JsValue::from_str("need"), &hex(id)?)?,
        Next::Done(count) => set(&next, &JsValue::from_str("done"), &JsValue::from(count))?,
    }

    let objects = Array::new();

    for (at, o) in batch.objects.into_iter().enumerate() {
        set(&objects, &index(at)?, &js_ingested(&keys, o)?)?;
    }

    let out = Object::new();

    set(&out, &JsValue::from_str("objects"), &objects)?;
    set(&out, &JsValue::from_str("next"), &next)?;

    Ok(out.into())
}

/// The keys of an object's properties, made once a batch.
struct Keys {
    id: JsValue,
    kind: JsValue,
    size: JsValue,
    body: JsValue,
    whole: JsValue,
    delta: JsValue,
    data: JsValue,
    base: JsValue,
}

impl Keys {
    fn new() -> Self {
        Self {
            id: JsValue::from_str("id"),
            kind: JsValue::from_str("kind"),
            size: JsValue::from_str("size"),
            body: JsValue::from_str("body"),
            whole: JsValue::from_str("whole"),
            delta: JsValue::from_str("delta"),
            data: JsValue::from_str("data"),
            base: JsValue::from_str("base"),
        }
    }
}

/// One object as a store keeps it, `{ id, kind, size, body, whole, delta?, data? }`: [`Ingested`],
/// translated, each byte vector copied into a new `Uint8Array` and then freed.
fn js_ingested(keys: &Keys, o: Ingested) -> Result<JsValue, JsValue> {
    let size = js_size(o.size, "size").map_err(|e| thrown(&e))?;
    let out = Object::new();

    set(&out, &keys.id, &hex(o.id)?)?;
    set(
        &out,
        &keys.kind,
        &JsValue::from_str(o.content.kind().name()),
    )?;
    set(&out, &keys.size, &JsValue::from_f64(size))?;
    set(&out, &keys.body, &Uint8Array::from(o.z.as_slice()))?;
    set(
        &out,
        &keys.whole,
        &JsValue::from_bool(matches!(o.arrival, Arrival::Whole)),
    )?;

    if let Arrival::Delta(d) = o.arrival {
        let delta = Object::new();
        let size = js_size(d.size, "size").map_err(|e| thrown(&e))?;

        set(&delta, &keys.base, &hex(d.base)?)?;
        set(&delta, &keys.size, &JsValue::from_f64(size))?;
        set(&delta, &keys.body, &Uint8Array::from(d.z.as_slice()))?;
        set(&out, &keys.delta, &delta)?;
    }

    match o.content {
        Content::Blob => {}
        Content::Commit(data) | Content::Tree(data) | Content::Tag(data) => {
            set(&out, &keys.data, &Uint8Array::from(data.as_slice()))?;
        }
    }

    Ok(out.into())
}

/// The JavaScript `Error` a core error, or a fault of the binding's, becomes. Every export sends
/// its errors through here, or through [`coded`].
fn thrown<E: CodedError>(e: &E) -> JsValue {
    coded(e, None)
}

/// The JavaScript `Error` a core error becomes, with `spent` (`{ lines, bytes }`) where a reading
/// of a request failed after counting it.
fn coded<E: CodedError>(e: &E, spent: Option<Bound>) -> JsValue {
    error(
        e.code(),
        e.cause_code(),
        Some((e.blame(), e.is_limit())),
        &e.to_string(),
        spent,
    )
}

/// The code of an argument of the wrong type where napi's glue would find it invalid: bytes that
/// are not a `Uint8Array`, a limit that is missing. The three codes are napi's statuses, as napi's
/// glue gives them in the addon, so that both bindings give the same code for each argument.
const INVALID_ARG: &str = "InvalidArg";
/// The code of an argument that is not a string where one is taken: a kind, a special file.
const STRING_EXPECTED: &str = "StringExpected";
/// The code of an argument that is not a number where one is taken: a budget, a limit.
const NUMBER_EXPECTED: &str = "NumberExpected";
/// The code of an argument that is not a boolean where one is taken: `deleting`, `v2`.
const BOOLEAN_EXPECTED: &str = "BooleanExpected";

/// The `Error` of an argument of the wrong type, as napi's glue makes one: `code`, one of the
/// three above, and no `blame` or `isLimit`, so that it is never taken for the pusher's input.
/// The message is this binding's own.
fn bad_argument(code: &str, message: &str) -> JsValue {
    error(code, None, None, message, None)
}

/// An `Error` with `message`, then `code`, `causeCode` (when there is one), `blame` and
/// `isLimit` (when given), and `spent` (when there is one) set in that order, as the addon sets
/// them. A setter on `Object.prototype` that throws as one is set makes its error what is thrown
/// instead.
fn error(
    code: &str,
    cause: Option<&str>,
    blamed: Option<(Blame, bool)>,
    message: &str,
    spent: Option<Bound>,
) -> JsValue {
    let e: JsValue = Error::new(message).into();
    let made = (|| {
        set(&e, &JsValue::from_str("code"), &JsValue::from_str(code))?;

        if let Some(cause) = cause {
            set(
                &e,
                &JsValue::from_str("causeCode"),
                &JsValue::from_str(cause),
            )?;
        }

        if let Some((blame, limit)) = blamed {
            set(
                &e,
                &JsValue::from_str("blame"),
                &JsValue::from_str(blame.name()),
            )?;
            set(
                &e,
                &JsValue::from_str("isLimit"),
                &JsValue::from_bool(limit),
            )?;
        }

        if let Some(spent) = spent {
            set(&e, &JsValue::from_str("spent"), &js_spent(spent)?)?;
        }

        Ok::<(), JsValue>(())
    })();

    match made {
        Ok(()) => e,
        Err(thrown) => thrown,
    }
}

//! Which stored deltas a fetch can reuse and the order of its pack. A delta is kept when its
//! base is sent too or, in a thin pack, the client has it; a chain past 50 links (git's
//! `pack.depth`) is cut by sending its 51st link whole, counted from the bottom, a base the
//! client has the first link; a loop of deltas by sending one link whole. Each object then
//! follows all its bases in the pack so the reader can resolve it at once. The plan is made
//! once the last base is answered, so its counts are
//! ready before the first entry ([`PlanStep`] says what each ask is).
//!
//! The plan borrows nothing. Once made it keeps 28 bytes an object (its id, its base's place,
//! its place in the order) and 24 more a delta on a base the client has; while it asks for
//! bases it also holds the selection's map of ids (24 bytes an id met), each id's place (4) and
//! a byte an object, which it frees once the last base is in. Any error breaks the plan: every
//! later call is [`WalkError::Broken`].

use super::{Budget, IdMap, WalkError};
use crate::object::ObjectId;

/// The longest chain of deltas sent, as `MAX_DEPTH` in send.ts and git's `pack.depth`.
const MAX_DEPTH: u8 = 50;

/// Where an id of the selection is in what is sent, as [`super::Select::plan`] hands it over by
/// rank, each packed in a `u32` ([`SendPlace::packed`]).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum SendPlace {
    Sent(u32),
    NotSent,
    ClientHas,
}

impl SendPlace {
    const NOT_SENT: u32 = u32::MAX;
    const CLIENT_HAS: u32 = u32::MAX - 1;

    /// The place `at` in what is sent; one a `u32` cannot hold beside the two others is past
    /// the walk's limit (`max`).
    pub(super) fn sent(at: usize, max: usize) -> Result<Self, WalkError> {
        u32::try_from(at)
            .ok()
            .filter(|&at| at < Self::CLIENT_HAS)
            .map(Self::Sent)
            .ok_or(WalkError::TooLarge { max })
    }

    pub(super) fn packed(self) -> u32 {
        match self {
            Self::Sent(at) => at,
            Self::NotSent => Self::NOT_SENT,
            Self::ClientHas => Self::CLIENT_HAS,
        }
    }

    fn unpacked(packed: u32) -> Self {
        match packed {
            Self::NOT_SENT => Self::NotSent,
            Self::CLIENT_HAS => Self::ClientHas,
            at => Self::Sent(at),
        }
    }
}

/// How a place goes in the pack, in four bytes: whole, as a delta on a base the client has
/// (whose id is in `thin`), or as a delta on the object at another place.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct PackedBase(u32);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum BaseOf {
    Whole,
    Thin,
    Place(u32),
}

impl PackedBase {
    const WHOLE: Self = Self(u32::MAX);
    const THIN: Self = Self(u32::MAX - 1);

    /// A delta on the place `base`, which is a place in what is sent, and so below both.
    fn on_place(base: u32) -> Self {
        Self(base)
    }

    fn get(self) -> BaseOf {
        match self {
            Self::WHOLE => BaseOf::Whole,
            Self::THIN => BaseOf::Thin,
            Self(place) => BaseOf::Place(place),
        }
    }
}

/// A delta on a base the client has: the delta's place, and the base's id.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct ThinBase {
    place: u32,
    base: ObjectId,
}

/// A place's mark while bases are asked for.
const UNASKED: u8 = 0;
const ASKED: u8 = 1;
const ANSWERED: u8 = 2;

/// A place's depth while chains are cut: a number of links, or one of these two.
const DEPTH_UNKNOWN: u8 = u8::MAX;
const ON_CHAIN: u8 = u8::MAX - 1;

/// A place's mark while the order is made.
const NOT_PLACED: u8 = 0;
const PLACED: u8 = 1;

/// The plan of a fetch's pack. It owns everything it holds.
pub struct Plan {
    state: State,
    work: u64,
}

enum State {
    Asking(Asking),
    Made(Made),
    Broken,
}

/// Asking for the bases.
struct Asking {
    thin_pack: bool,
    /// The selection's ids, and each one's [`SendPlace`] in `list`, packed, by rank.
    ids: IdMap,
    places: Vec<u32>,
    list: Vec<ObjectId>,
    /// Each place's base, and the bases the client has, as `(place, id)`.
    bases: Vec<PackedBase>,
    thin: Vec<ThinBase>,
    marks: Vec<u8>,
    handed: usize,
    unanswered: usize,
    answered: usize,
}

/// Made: handing out the entries.
struct Made {
    budget: Budget,
    list: Vec<ObjectId>,
    bases: Vec<PackedBase>,
    /// Sorted by place.
    thin: Vec<ThinBase>,
    /// The places, in the pack's order.
    order: Vec<u32>,
    handed: usize,
    deltas: usize,
    entries: Vec<Entry>,
}

/// One entry of the pack: the object, and the base it goes as a delta of (in the pack before
/// it, or, in a thin pack, one the client has), or none to go whole.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Entry {
    pub id: ObjectId,
    pub base: Option<ObjectId>,
}

/// What a plan needs next, or hands out. It borrows from the plan until it is next called.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PlanStep<'a> {
    /// Ids whose stored delta's base to look up, in the selection's order: `d.deltaBases(ids)`,
    /// with `max_ids` = 4096 (`BASES_BATCH`), each id answered once with [`Plan::answer`].
    Bases(&'a [ObjectId]),
    /// Every id is handed out and some are not answered.
    Wait,
    /// The pack's next entries, in order: what `entriesOf` writes, with `max_ids` = 400
    /// (`READ_BATCH`).
    Send(&'a [Entry]),
    /// Every entry has been handed out.
    Done,
}

impl Plan {
    /// The plan of `list`, whose ids `ids` holds with each one's place by rank (`places`), as
    /// [`super::Select::plan`] hands them over with the work done so far.
    pub(super) fn new(
        ids: IdMap,
        places: Vec<u32>,
        list: Vec<ObjectId>,
        thin: bool,
        work: u64,
    ) -> Result<Self, WalkError> {
        let mut ids = ids;
        let mut marks = Vec::new();

        ids.budget().reserve_exact(&mut marks, list.len())?;
        marks.resize(list.len(), UNASKED);

        let mut plan = Self {
            state: State::Asking(Asking {
                thin_pack: thin,
                ids,
                places,
                list,
                bases: Vec::new(),
                thin: Vec::new(),
                marks,
                handed: 0,
                unanswered: 0,
                answered: 0,
            }),
            work,
        };

        let State::Asking(asking) = &mut plan.state else {
            return Err(WalkError::Invariant("a plan begun made"));
        };
        let len = asking.list.len();

        asking.ids.budget().reserve_exact(&mut asking.bases, len)?;
        asking.bases.resize(len, PackedBase::WHOLE);

        if len == 0 {
            plan.make()?;
        }

        Ok(plan)
    }

    /// What the plan needs next: at most `max_ids` ids (at least one) whose bases to look up,
    /// to wait for answers, the next `max_ids` entries of the pack, or nothing more.
    ///
    /// # Errors
    ///
    /// [`WalkError::Broken`] after an error; [`WalkError::TooLarge`] or
    /// [`WalkError::OutOfMemory`] if the entries cannot be held, which breaks the plan.
    pub fn step(&mut self, max_ids: usize) -> Result<PlanStep<'_>, WalkError> {
        let taken = self.advance(max_ids);

        if taken.is_err() {
            self.state = State::Broken;
        }

        match (taken?, &self.state) {
            (Next::Wait, _) => Ok(PlanStep::Wait),
            (Next::Done, _) => Ok(PlanStep::Done),
            (Next::Bases { start, end }, State::Asking(a)) => a
                .list
                .get(start..end)
                .map(PlanStep::Bases)
                .ok_or(WalkError::Invariant("bases handed out past the end")),
            (Next::Send, State::Made(m)) => Ok(PlanStep::Send(&m.entries)),
            (Next::Bases { .. } | Next::Send, _) => {
                Err(WalkError::Invariant("a step of another state"))
            }
        }
    }

    /// Takes the caller's answer for `id`, one the plan handed out to look up: the base of its
    /// stored delta, or `None` where it is stored whole. Once every id is answered, the plan
    /// is made.
    ///
    /// # Errors
    ///
    /// [`WalkError::Unasked`] for an id not handed out, or answered already;
    /// [`WalkError::TooLarge`] or [`WalkError::OutOfMemory`] if the plan cannot be held. Any of
    /// them breaks the plan, and after one every answer is [`WalkError::Broken`].
    pub fn answer(&mut self, id: ObjectId, base: Option<ObjectId>) -> Result<(), WalkError> {
        let taken = self.take(id, base);

        if taken.is_err() {
            self.state = State::Broken;
        }

        taken
    }

    /// How many objects the pack holds: every one selected.
    ///
    /// # Errors
    ///
    /// [`WalkError::Unfinished`] before every base is answered, [`WalkError::Broken`] after
    /// an error.
    pub fn objects(&self) -> Result<usize, WalkError> {
        match &self.state {
            State::Made(m) => Ok(m.list.len()),
            State::Asking(_) => Err(WalkError::Unfinished),
            State::Broken => Err(WalkError::Broken),
        }
    }

    /// How many of the pack's objects go as deltas.
    ///
    /// # Errors
    ///
    /// As [`Plan::objects`].
    pub fn deltas(&self) -> Result<usize, WalkError> {
        match &self.state {
            State::Made(m) => Ok(m.deltas),
            State::Asking(_) => Err(WalkError::Unfinished),
            State::Broken => Err(WalkError::Broken),
        }
    }

    /// The work done, the selection's included: answers taken, links of chains followed and
    /// entries handed out. It grows with the objects, not with the chains' lengths.
    pub fn work(&self) -> u64 {
        self.work
    }

    /// The bytes the plan holds, as counted against its limit. For a binding to tell its
    /// host's collector.
    pub fn bytes(&self) -> usize {
        match &self.state {
            State::Asking(a) => a.ids.bytes(),
            State::Made(m) => m.budget.held(),
            State::Broken => 0,
        }
    }

    /// That the plan never broke: for a binding, which refuses a call on a broken plan before
    /// it reads what it was handed.
    ///
    /// # Errors
    ///
    /// [`WalkError::Broken`] after an error.
    pub fn check_unbroken(&self) -> Result<(), WalkError> {
        match self.state {
            State::Broken => Err(WalkError::Broken),
            State::Asking(_) | State::Made(_) => Ok(()),
        }
    }

    fn advance(&mut self, max_ids: usize) -> Result<Next, WalkError> {
        let broken = WalkError::Invariant("a plan handed out past its end");
        let most = max_ids.max(1);

        match &mut self.state {
            State::Broken => Err(WalkError::Broken),
            State::Asking(a) => {
                if a.handed >= a.list.len() {
                    return Ok(Next::Wait);
                }

                let count = a.list.len().checked_sub(a.handed).ok_or(broken)?.min(most);
                let start = a.handed;
                let end = start.checked_add(count).ok_or(broken)?;

                for mark in a.marks.get_mut(start..end).ok_or(broken)? {
                    *mark = ASKED;
                }

                a.handed = end;
                a.unanswered = a.unanswered.checked_add(count).ok_or(broken)?;
                count_work(&mut self.work, count)?;

                Ok(Next::Bases { start, end })
            }
            State::Made(m) => {
                let count = m.order.len().checked_sub(m.handed).ok_or(broken)?.min(most);

                if count == 0 {
                    return Ok(Next::Done);
                }

                let start = m.handed;
                let end = start.checked_add(count).ok_or(broken)?;

                m.entries.clear();
                m.budget.reserve(&mut m.entries, count)?;

                for &place in m.order.get(start..end).ok_or(broken)? {
                    let entry = m.entry(place)?;

                    m.entries.push(entry);
                }

                m.handed = end;
                count_work(&mut self.work, count)?;

                Ok(Next::Send)
            }
        }
    }

    fn take(&mut self, id: ObjectId, base: Option<ObjectId>) -> Result<(), WalkError> {
        let unasked = WalkError::Unasked { id };
        let a = match &mut self.state {
            State::Asking(a) => a,
            State::Made(_) => return Err(unasked),
            State::Broken => return Err(WalkError::Broken),
        };
        let place = place_of(&a.ids, &a.places, &id).ok_or(unasked)?;
        let mark = a.marks.get_mut(index(place)?).ok_or(unasked)?;

        if *mark != ASKED {
            return Err(unasked);
        }

        *mark = ANSWERED;
        a.unanswered = a
            .unanswered
            .checked_sub(1)
            .ok_or(WalkError::Invariant("more answers than ids out"))?;
        a.answered = a
            .answered
            .checked_add(1)
            .ok_or(WalkError::Invariant("more answers than ids"))?;
        count_work(&mut self.work, 1)?;

        // Reuse a delta only when its base is in the pack or already on the thin-pack client.
        if let Some(b) = base {
            let held = a.ids.get(&b).and_then(|rank| {
                usize::try_from(rank)
                    .ok()
                    .and_then(|r| a.places.get(r).copied())
            });
            let kept = match held.map(SendPlace::unpacked) {
                Some(SendPlace::ClientHas) if a.thin_pack => {
                    a.ids.budget().reserve(&mut a.thin, 1)?;
                    a.thin.push(ThinBase { place, base: b });
                    PackedBase::THIN
                }
                Some(SendPlace::Sent(base_place)) => PackedBase::on_place(base_place),
                Some(SendPlace::ClientHas | SendPlace::NotSent) | None => PackedBase::WHOLE,
            };

            *a.bases
                .get_mut(index(place)?)
                .ok_or(WalkError::Invariant("a place with no base"))? = kept;
        }

        if a.answered == a.list.len() {
            self.make()?;
        }

        Ok(())
    }

    /// Every base is in: cuts the chains, places each object after its bases, and frees what
    /// only the asking needed.
    fn make(&mut self) -> Result<(), WalkError> {
        let State::Asking(asking) = std::mem::replace(&mut self.state, State::Broken) else {
            return Err(WalkError::Invariant("a plan made twice"));
        };
        let Asking {
            ids,
            places,
            list,
            mut bases,
            mut thin,
            marks,
            ..
        } = asking;
        let mut budget = ids.into_budget()?;

        budget.free(places)?;

        let mut depths = marks;

        depths.fill(DEPTH_UNKNOWN);

        let mut chain = Vec::new();

        cut_chains(
            &mut budget,
            &mut bases,
            &mut depths,
            &mut chain,
            &mut self.work,
        )?;

        let mut order = Vec::new();

        budget.reserve_exact(&mut order, list.len())?;
        place_all(
            &mut budget,
            &bases,
            &mut depths,
            &mut chain,
            &mut order,
            &mut self.work,
        )?;
        budget.free(chain)?;
        budget.free(depths)?;
        thin.sort_unstable_by_key(|thin| thin.place);

        let deltas = bases.iter().filter(|&&b| b != PackedBase::WHOLE).count();

        self.state = State::Made(Made {
            budget,
            list,
            bases,
            thin,
            order,
            handed: 0,
            deltas,
            entries: Vec::new(),
        });

        Ok(())
    }
}

/// What a step hands out, before it is borrowed from the plan.
enum Next {
    Bases { start: usize, end: usize },
    Wait,
    Send,
    Done,
}

impl Made {
    fn entry(&self, place: u32) -> Result<Entry, WalkError> {
        let at = index(place)?;
        let id = *self
            .list
            .get(at)
            .ok_or(WalkError::Invariant("a place past the list"))?;
        let base = match self
            .bases
            .get(at)
            .ok_or(WalkError::Invariant("a place with no base"))?
            .get()
        {
            BaseOf::Whole => None,
            BaseOf::Thin => {
                let found = self
                    .thin
                    .binary_search_by_key(&place, |thin| thin.place)
                    .map_err(|_| WalkError::Invariant("a thin delta with no base"))?;

                self.thin.get(found).map(|thin| thin.base)
            }
            BaseOf::Place(base) => Some(
                *self
                    .list
                    .get(index(base)?)
                    .ok_or(WalkError::Invariant("a base past the list"))?,
            ),
        };

        Ok(Entry { id, base })
    }
}

/// Cuts long chains and cycles by sending a link whole. A known depth ends the walk so
/// each place is visited at most once, even if several deltas share a base.
fn cut_chains(
    budget: &mut Budget,
    bases: &mut [PackedBase],
    depths: &mut [u8],
    chain: &mut Vec<u32>,
    work: &mut u64,
) -> Result<(), WalkError> {
    let broken = WalkError::Invariant("a place past the plan");

    for start in 0..bases.len() {
        let mut cur = u32::try_from(start).map_err(|_| broken)?;

        chain.clear();

        loop {
            let at = index(cur)?;

            if *depths.get(at).ok_or(broken)? != DEPTH_UNKNOWN {
                break;
            }

            count_work(work, 1)?;

            let depth = depths.get_mut(at).ok_or(broken)?;
            let base = match bases.get(at).ok_or(broken)?.get() {
                BaseOf::Whole => {
                    *depth = 0;
                    break;
                }
                BaseOf::Thin => {
                    *depth = 1;
                    break;
                }
                BaseOf::Place(base) => base,
            };

            if base == cur || *depths.get(index(base)?).ok_or(broken)? == ON_CHAIN {
                *bases.get_mut(at).ok_or(broken)? = PackedBase::WHOLE;
                *depths.get_mut(at).ok_or(broken)? = 0;
                break;
            }

            budget.reserve(chain, 1)?;
            chain.push(cur);
            *depths.get_mut(at).ok_or(broken)? = ON_CHAIN;
            cur = base;
        }

        for &link in chain.iter().rev() {
            let at = index(link)?;
            let BaseOf::Place(base) = bases.get(at).ok_or(broken)?.get() else {
                return Err(broken);
            };
            let below = *depths.get(index(base)?).ok_or(broken)?;
            let depth = below
                .checked_add(1)
                .filter(|_| below <= MAX_DEPTH)
                .ok_or(WalkError::Invariant("a depth past the most"))?;

            if depth > MAX_DEPTH {
                *bases.get_mut(at).ok_or(broken)? = PackedBase::WHOLE;
                *depths.get_mut(at).ok_or(broken)? = 0;
            } else {
                *depths.get_mut(at).ok_or(broken)? = depth;
            }
        }
    }

    Ok(())
}

/// Puts each entry after its bases so the pack can be resolved in order. The depth buffer
/// doubles as the placed flags. A chain left over after cutting must end within the entry count.
fn place_all(
    budget: &mut Budget,
    bases: &[PackedBase],
    placed: &mut [u8],
    chain: &mut Vec<u32>,
    order: &mut Vec<u32>,
    work: &mut u64,
) -> Result<(), WalkError> {
    let broken = WalkError::Invariant("a place past the plan");

    placed.fill(NOT_PLACED);

    for start in 0..bases.len() {
        let mut cur = Some(u32::try_from(start).map_err(|_| broken)?);

        chain.clear();

        while let Some(place) = cur {
            let at = index(place)?;

            if *placed.get(at).ok_or(broken)? == PLACED {
                break;
            }

            if chain.len() >= bases.len() {
                return Err(WalkError::Invariant("a loop of deltas left uncut"));
            }

            count_work(work, 1)?;
            budget.reserve(chain, 1)?;
            chain.push(place);

            cur = match bases.get(at).ok_or(broken)?.get() {
                BaseOf::Whole | BaseOf::Thin => None,
                BaseOf::Place(base) => Some(base),
            };
        }

        for &place in chain.iter().rev() {
            *placed.get_mut(index(place)?).ok_or(broken)? = PLACED;

            // Room for every place was had: each is placed once.
            if order.len() >= order.capacity() {
                return Err(WalkError::Invariant("a place placed twice"));
            }

            order.push(place);
        }
    }

    Ok(())
}

/// The place of `id` in what is sent; none where it is not sent.
fn place_of(ids: &IdMap, places: &[u32], id: &ObjectId) -> Option<u32> {
    let rank = usize::try_from(ids.get(id)?).ok()?;

    match SendPlace::unpacked(*places.get(rank)?) {
        SendPlace::Sent(at) => Some(at),
        SendPlace::NotSent | SendPlace::ClientHas => None,
    }
}

fn index(n: u32) -> Result<usize, WalkError> {
    usize::try_from(n).map_err(|_| WalkError::Invariant("a number past a usize"))
}

fn count_work(work: &mut u64, n: usize) -> Result<(), WalkError> {
    // One for each answer, link or entry: no plan handles 2^64.
    *work = u64::try_from(n)
        .ok()
        .and_then(|n| work.checked_add(n))
        .ok_or(WalkError::Invariant("work past a u64"))?;

    Ok(())
}

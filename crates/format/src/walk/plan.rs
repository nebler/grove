use super::{Budget, IdMap, WalkError};
use crate::object::ObjectId;

const MAX_DEPTH: u8 = 50;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum SendPlace {
    Sent(u32),
    NotSent,
    ClientHas,
}

impl SendPlace {
    const NOT_SENT: u32 = u32::MAX;
    const CLIENT_HAS: u32 = u32::MAX - 1;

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

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct ThinBase {
    place: u32,
    base: ObjectId,
}

const UNASKED: u8 = 0;
const ASKED: u8 = 1;
const ANSWERED: u8 = 2;

const DEPTH_UNKNOWN: u8 = u8::MAX;
const ON_CHAIN: u8 = u8::MAX - 1;

const DEPTH_OF_A_DELTA_ON_A_BASE_THE_CLIENT_HAS: u8 = 1;

const NOT_PLACED: u8 = 0;
const PLACED: u8 = 1;
const USED_AS_BASE: u8 = 2;

pub struct Plan {
    state: State,
    work: u64,
}

enum State {
    Asking(Asking),
    Made(Made),
    Broken,
}

struct Asking {
    thin_pack: bool,
    ids: IdMap,
    places: Vec<u32>,
    list: Vec<ObjectId>,
    bases: Vec<PackedBase>,
    thin: Vec<ThinBase>,
    marks: Vec<u8>,
    handed: usize,
    unanswered: usize,
    answered: usize,
}

struct Made {
    budget: Budget,
    list: Vec<ObjectId>,
    bases: Vec<PackedBase>,
    thin: Vec<ThinBase>,
    order: Vec<u32>,
    placed: Vec<u8>,
    handed: usize,
    deltas: usize,
    entries: Vec<Entry>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Entry {
    pub id: ObjectId,
    pub base: Option<ObjectId>,
    pub is_base: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PlanStep<'a> {
    Bases(&'a [ObjectId]),
    Wait,
    Send(&'a [Entry]),
    Done,
}

impl Plan {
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

    pub fn answer(&mut self, id: ObjectId, base: Option<ObjectId>) -> Result<(), WalkError> {
        let taken = self.take(id, base);

        if taken.is_err() {
            self.state = State::Broken;
        }

        taken
    }

    pub fn objects(&self) -> Result<usize, WalkError> {
        match &self.state {
            State::Made(m) => Ok(m.list.len()),
            State::Asking(_) => Err(WalkError::Unfinished),
            State::Broken => Err(WalkError::Broken),
        }
    }

    pub fn deltas(&self) -> Result<usize, WalkError> {
        match &self.state {
            State::Made(m) => Ok(m.deltas),
            State::Asking(_) => Err(WalkError::Unfinished),
            State::Broken => Err(WalkError::Broken),
        }
    }

    pub fn work(&self) -> u64 {
        self.work
    }

    pub fn bytes(&self) -> usize {
        match &self.state {
            State::Asking(a) => a.ids.bytes(),
            State::Made(m) => m.budget.held(),
            State::Broken => 0,
        }
    }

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
        let mut placed = depths;

        budget.reserve_exact(&mut order, list.len())?;
        order_each_base_before_its_deltas(
            &mut budget,
            &bases,
            &mut placed,
            &mut chain,
            &mut order,
            &mut self.work,
        )?;
        budget.free(chain)?;
        thin.sort_unstable_by_key(|thin| thin.place);

        let deltas = bases.iter().filter(|&&b| b != PackedBase::WHOLE).count();
        if deltas == 0 {
            budget.free(std::mem::take(&mut placed))?;
        }

        self.state = State::Made(Made {
            budget,
            list,
            bases,
            thin,
            order,
            placed,
            handed: 0,
            deltas,
            entries: Vec::new(),
        });

        Ok(())
    }
}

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

        let is_base = self
            .placed
            .get(at)
            .is_some_and(|mark| mark & USED_AS_BASE != 0);

        Ok(Entry { id, base, is_base })
    }
}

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
                    *depth = DEPTH_OF_A_DELTA_ON_A_BASE_THE_CLIENT_HAS;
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

fn order_each_base_before_its_deltas(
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

            if *placed.get(at).ok_or(broken)? & PLACED != 0 {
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
                BaseOf::Place(base) => {
                    *placed.get_mut(index(base)?).ok_or(broken)? |= USED_AS_BASE;
                    Some(base)
                }
            };
        }

        for &place in chain.iter().rev() {
            *placed.get_mut(index(place)?).ok_or(broken)? |= PLACED;

            if order.len() >= order.capacity() {
                return Err(WalkError::Invariant("a place placed twice"));
            }

            order.push(place);
        }
    }

    Ok(())
}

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
    *work = u64::try_from(n)
        .ok()
        .and_then(|n| work.checked_add(n))
        .ok_or(WalkError::Invariant("work past a u64"))?;

    Ok(())
}

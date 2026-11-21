//! Which objects a fetch sends: what the wants reach that the client's common commits do not,
//! Each [`SelectStep`] tells the driver which store lookup to make next.
//!
//! Two histories are walked at once, a round of each at a time: down from the wants (`met`)
//! and down from the common commits (`had`), each commit read once; a clone's rounds are first
//! expanded through the parents index. Once the wants' walk ends, the client's goes on only
//! while one of its round's commits is as new as the oldest commit to be sent. Then the trees
//! of the border (the had parents of what is sent) are walked as `known`, and the trees of what
//! is sent are walked for what the client lacks. Last, with include-tag, the tags ([`tags`]).
//!
//! The rule: a selection sends more or fails, never less than the wants reach and the common
//! commits do not. Its early stops cannot break it. The wants' walk stops at a commit had, and
//! a commit is had only where a common commit reaches it. The cutoff, and a committer time
//! however it reads, only leave fewer commits had. A known tree is under a had commit, and a
//! tree sent is gone into once. A gitlink names another repository's commit. A tag include-tag
//! leaves out is none of what the wants reach. Anything else in doubt is an error: a commit or
//! tag that cannot be read, on either side or at the border; an object the wants reach that is
//! missing and the client's walk does not reach ([`WalkError::Absent`]); an id trees name both
//! as a file and as a directory ([`WalkError::FileAndTree`]); an answer it cannot go on from
//! ([`WalkError::Partial`]). What stays unseen: an id trees name only as files that is stored
//! as a tree. A file's body is never read; the push check refuses such a tree.
//!
//! See "A fetch's selection and plan" in `docs/development.md` for the driver. Any error
//! breaks the selection, so every later call returns [`WalkError::Broken`].

mod table;
mod tags;

pub use table::Known;

use super::names::{self, How, Name};
use super::plan::{self, Plan};
use super::{Budget, Found, Limits, Read, Scope, WalkError};
use crate::object::{self, Link, ObjectError, ObjectId, ObjectType};
use table::{
    BORDER, COMMIT_READ, Graph, HAD, HANDED_OUT, KNOWN, LISTED, MET_BY_WANTS, NamedAs, Rank, SENT,
    TAG_READ, index,
};

/// A selection of what a fetch sends. It owns everything it holds; bodies handed in are read
/// during the call and not kept.
pub struct Select {
    phase: Phase,
    include_tag: bool,
    graph: Graph,
    history: History,
    /// What is handed out (a round's unread commits, a level of trees or tags), how many of
    /// it are, and how many of those are not answered yet; and the next level, or an
    /// expansion's pages.
    level: Vec<ObjectId>,
    handed: usize,
    unanswered: usize,
    next: Vec<ObjectId>,
    /// The trees to send from: each sent commit's, and each tree the wants' walk met.
    roots: Vec<ObjectId>,
    /// What is sent, in order.
    send_order: Vec<ObjectId>,
    /// include-tag's tags read, in order, and its levels read.
    tagged: Vec<ObjectId>,
    tag_levels: usize,
    /// What the last tree read names, and its ids alone.
    names: Vec<Name>,
    named: Vec<ObjectId>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Phase {
    /// A round of the two histories: its unread commits handed out.
    Round,
    /// A clone's round: its unread ids to expand, handed out once `asked`, the pages taken
    /// into `next`.
    Expand {
        asked: bool,
    },
    /// The border's unread commits, for their trees.
    Border,
    Known,
    Sent,
    TagRefs {
        asked: bool,
    },
    Tags,
    Done,
    Broken,
}

/// The two histories' walk, which holds ranks, and the commits it read. Freed when it ends.
struct History {
    commits: Vec<CommitRecord>,
    /// The parents of each commit read, a run for each.
    parents: Vec<Rank>,
    want_next: Vec<Rank>,
    have_next: Vec<Rank>,
    want_round: Vec<Rank>,
    have_round: Vec<Rank>,
    met: Vec<Rank>,
    /// Marking commits had, depth first; at the end, the border.
    stack: Vec<Rank>,
    /// What the wants' walk found missing: an error at the end, unless the client has it.
    absent: Vec<Rank>,
    /// A commit's parents' ids as it is read.
    parent_ids: Vec<ObjectId>,
    any_had: bool,
    wants: WantsWalk,
}

/// Whether the wants' walk has ended, and the committer time of the oldest commit to be sent
/// then: none where nothing is.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum WantsWalk {
    Going,
    Ended { oldest: Option<u64> },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct CommitRecord {
    tree: ObjectId,
    time: u64,
    parents_at: u32,
    parent_count: u32,
}

/// Which of the two walks of trees a tree is read in.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TreeWalk {
    ClientHas,
    ToSend,
}

enum Next {
    Hand { start: usize, end: usize },
    Expand,
    TagRefs,
    Wait,
    Done,
}

/// What a selection needs next, each ask one lookup of `packages/store/src/db.ts`. It borrows
/// from the selection until it is next called.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SelectStep<'a> {
    /// `d.lookUp(ids)`, then `d.objects` of the commits and tags found: each id answered with
    /// its body, [`Found::Unread`] of its type for a tree or a blob, or [`Found::Missing`].
    Look(&'a [ObjectId]),
    /// A clone asks `d.ancestors(ids)` for an entire history and feeds it back in pages
    /// with [`Select::page`].
    Expand(&'a [ObjectId]),
    /// The border's unread commits. The driver calls `lookUpOfType(ids, "commit")` then
    /// `objects` and answers each id with its body or [`Found::Missing`].
    Commits(&'a [ObjectId]),
    /// The driver calls `lookUp` then reads non-blob bodies with `objects`. A blob is
    /// [`Found::Unread`], and an absent object is [`Found::Missing`].
    Trees(&'a [ObjectId]),
    /// include-tag: `d.refPages("refs/tags/")`, each page's ids handed in with
    /// [`Select::page`].
    TagRefs,
    /// For include-tag, the driver calls `lookUpOfType(ids, "tag")` then `objects` and
    /// answers each id with its body or [`Found::Missing`].
    Tags(&'a [ObjectId]),
    /// Every id the selection can hand out is out (or, after an expansion or the tag refs, it
    /// waits for the last page).
    Wait,
    Done,
}

/// A page answering [`SelectStep::Expand`] (the rows of `d.ancestors`, in order) or
/// [`SelectStep::TagRefs`] (the tag refs' ids, in the refs' order): more to come, or the last,
/// which may be empty. It borrows the ids for the call alone.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Page<'a> {
    More(&'a [ObjectId]),
    Last(&'a [ObjectId]),
}

impl Select {
    /// A selection of what `wants` reach that the `common` commits do not (either any number
    /// of times each), with include-tag's tags where `include_tag`, holding between calls at
    /// most `limits.max_bytes` bytes of its own (see [`Limits`]).
    ///
    /// # Errors
    ///
    /// [`WalkError::TooLarge`] or [`WalkError::OutOfMemory`] if the ids cannot be held.
    pub fn new(
        wants: &[ObjectId],
        common: &[ObjectId],
        include_tag: bool,
        limits: Limits,
    ) -> Result<Self, WalkError> {
        let mut select = Self {
            phase: Phase::Round,
            include_tag,
            graph: Graph::new(limits),
            history: History::new(),
            level: Vec::new(),
            handed: 0,
            unanswered: 0,
            next: Vec::new(),
            roots: Vec::new(),
            send_order: Vec::new(),
            tagged: Vec::new(),
            tag_levels: 0,
            names: Vec::new(),
            named: Vec::new(),
        };
        let (g, h) = (&mut select.graph, &mut select.history);

        g.meet(wants)?;
        g.meet(common)?;
        g.budget().reserve(&mut h.want_next, wants.len())?;

        for w in wants {
            h.want_next.push(g.rank(w)?);
        }

        // As `markHad` of each common commit in turn: the first on top.
        g.budget().reserve(&mut h.stack, common.len())?;

        for c in common.iter().rev() {
            h.stack.push(g.rank(c)?);
        }

        h.mark_had(g)?;
        select.begin_round()?;

        Ok(select)
    }

    /// What the selection needs next: at most `max_ids` ids (at least one) to look up as the
    /// step says, a clone's round to expand, the tag refs, to wait, or nothing more.
    ///
    /// # Errors
    ///
    /// [`WalkError::Broken`] after an error; [`WalkError::Absent`], found as the history walk
    /// ends; [`WalkError::FileAndTree`] for a tree to send from that trees name as a file;
    /// [`WalkError::TooLarge`] or [`WalkError::OutOfMemory`]. Any of them breaks the walk.
    pub fn step(&mut self, max_ids: usize) -> Result<SelectStep<'_>, WalkError> {
        if self.phase == Phase::Broken {
            return Err(WalkError::Broken);
        }

        let next = self.advance(max_ids);

        match self.broken_by(next)? {
            Next::Wait => Ok(SelectStep::Wait),
            Next::Done => Ok(SelectStep::Done),
            Next::TagRefs => Ok(SelectStep::TagRefs),
            Next::Expand => Ok(SelectStep::Expand(&self.level)),
            Next::Hand { start, end } => {
                let ids = self.level.get(start..end);

                match (self.phase, ids) {
                    (Phase::Round, Some(ids)) => Ok(SelectStep::Look(ids)),
                    (Phase::Border, Some(ids)) => Ok(SelectStep::Commits(ids)),
                    (Phase::Known | Phase::Sent, Some(ids)) => Ok(SelectStep::Trees(ids)),
                    (Phase::Tags, Some(ids)) => Ok(SelectStep::Tags(ids)),
                    (
                        Phase::Round
                        | Phase::Border
                        | Phase::Known
                        | Phase::Sent
                        | Phase::Tags
                        | Phase::Expand { .. }
                        | Phase::TagRefs { .. }
                        | Phase::Done
                        | Phase::Broken,
                        _,
                    ) => {
                        self.phase = Phase::Broken;
                        Err(WalkError::Invariant("ids handed out where none are"))
                    }
                }
            }
        }
    }

    /// Takes the caller's answer for `id`, which the selection handed out and has not had an
    /// answer for. A body is read now.
    ///
    /// # Errors
    ///
    /// [`WalkError::Unasked`] for an id not out; [`WalkError::Partial`] for an answer the
    /// selection cannot go on from (a budget spent, an object known whole, a commit or tag not
    /// read, a tree to send that is something else, a body of another type than an earlier
    /// answer gave); [`WalkError::Absent`] for a tree to send that is missing;
    /// [`WalkError::FileAndTree`]; [`WalkError::BadCommit`], [`WalkError::BadTree`] or
    /// [`WalkError::BadTag`] for a body that cannot be read; [`WalkError::TooLarge`] or
    /// [`WalkError::OutOfMemory`]. Any of them breaks the walk.
    pub fn answer(&mut self, id: ObjectId, found: Found<'_>) -> Result<(), WalkError> {
        if self.phase == Phase::Broken {
            return Err(WalkError::Broken);
        }

        let taken = self.take(id, found);

        self.broken_by(taken)
    }

    /// Takes a page of the answer to [`SelectStep::Expand`] or [`SelectStep::TagRefs`].
    ///
    /// # Errors
    ///
    /// [`WalkError::UnaskedPage`] where neither is asked for and not yet answered with its last
    /// page; [`WalkError::TooLarge`] or [`WalkError::OutOfMemory`]. Any error breaks the walk.
    pub fn page(&mut self, page: Page<'_>) -> Result<(), WalkError> {
        if self.phase == Phase::Broken {
            return Err(WalkError::Broken);
        }

        let taken = self.take_page(page);

        self.broken_by(taken)
    }

    /// What the fetch sends, each object once: the commits, tags and blobs the wants' walk
    /// met, then the trees and blobs below them, then include-tag's tags.
    ///
    /// # Errors
    ///
    /// [`WalkError::Unfinished`] before a step has said [`SelectStep::Done`], and
    /// [`WalkError::Broken`] after an error.
    pub fn selected(&self) -> Result<&[ObjectId], WalkError> {
        self.check_finished()?;

        Ok(&self.send_order)
    }

    /// The trees and blobs found in the border's trees, which the client has, in the order of
    /// the ids: what a thin pack's deltas may use as bases.
    ///
    /// # Errors
    ///
    /// As [`Select::selected`].
    pub fn known(&self) -> Result<Known<'_>, WalkError> {
        self.check_finished()?;

        Ok(self.graph.known())
    }

    /// The plan of the pack of what was selected, a thin pack's where `thin`. It keeps the ids
    /// and what is sent, and counts only them: the rest is dropped.
    ///
    /// # Errors
    ///
    /// As [`Select::selected`] (the selection is lost with it); [`WalkError::TooLarge`] if the
    /// plan cannot number what is sent or hold its own records.
    pub fn plan(self, thin: bool) -> Result<Plan, WalkError> {
        self.check_finished()?;

        let Self {
            graph,
            send_order: list,
            ..
        } = self;
        let (mut ids, flags, mut places, work) = graph.into_parts();

        // Each rank's slot becomes its place in what is sent, or whether the client has it.
        for (place, &f) in places.iter_mut().zip(&flags) {
            *place = if !f.has(KNOWN) {
                plan::NOT_SENT
            } else {
                plan::KNOWN_ONLY
            };
        }

        for (at, id) in list.iter().enumerate() {
            let at = u32::try_from(at)
                .ok()
                .filter(|&p| p < plan::KNOWN_ONLY)
                .ok_or(WalkError::TooLarge {
                    max: ids.budget().max(),
                })?;
            let rank = ids
                .get(id)
                .ok_or(WalkError::Invariant("an id sent and not held"))?;

            *places
                .get_mut(index(rank)?)
                .ok_or(WalkError::Invariant("a rank with no place"))? = at;
        }

        ids.recount()?;
        ids.budget().count(&places)?;
        ids.budget().count(&list)?;

        Plan::new(ids, places, list, thin, work)
    }

    /// The work done: ids taken, answers taken and names read, commits marked had and tags
    /// peeled. It grows with the objects and the names in the graph, not the paths through it.
    pub fn work(&self) -> u64 {
        self.graph.work()
    }

    /// The bytes held, as counted against the limit. For a binding to tell its host's
    /// collector.
    pub fn bytes(&self) -> usize {
        self.graph.bytes()
    }

    /// That the selection never broke: for a binding, which refuses a call on a broken walk
    /// before it reads what it was handed.
    ///
    /// # Errors
    ///
    /// [`WalkError::Broken`] after an error.
    pub fn check_unbroken(&self) -> Result<(), WalkError> {
        match self.phase {
            Phase::Broken => Err(WalkError::Broken),
            Phase::Round
            | Phase::Expand { .. }
            | Phase::Border
            | Phase::Known
            | Phase::Sent
            | Phase::TagRefs { .. }
            | Phase::Tags
            | Phase::Done => Ok(()),
        }
    }

    fn check_finished(&self) -> Result<(), WalkError> {
        match self.phase {
            Phase::Done => Ok(()),
            Phase::Broken => Err(WalkError::Broken),
            Phase::Round
            | Phase::Expand { .. }
            | Phase::Border
            | Phase::Known
            | Phase::Sent
            | Phase::TagRefs { .. }
            | Phase::Tags => Err(WalkError::Unfinished),
        }
    }

    fn broken_by<T>(&mut self, r: Result<T, WalkError>) -> Result<T, WalkError> {
        if r.is_err() {
            self.phase = Phase::Broken;
        }

        r
    }

    /// The step's work. Each turn of the loop hands something out or ends a round or a level,
    /// and there are as many of those as the graph is deep.
    fn advance(&mut self, max_ids: usize) -> Result<Next, WalkError> {
        loop {
            match self.phase {
                Phase::Broken => return Err(WalkError::Broken),
                Phase::Done => return Ok(Next::Done),
                Phase::Expand { asked: false } => {
                    self.phase = Phase::Expand { asked: true };
                    self.graph.count(self.level.len())?;
                    return Ok(Next::Expand);
                }
                Phase::TagRefs { asked: false } => {
                    self.phase = Phase::TagRefs { asked: true };
                    return Ok(Next::TagRefs);
                }
                Phase::Expand { asked: true } | Phase::TagRefs { asked: true } => {
                    return Ok(Next::Wait);
                }
                Phase::Round | Phase::Border | Phase::Known | Phase::Sent | Phase::Tags => {
                    if self.handed < self.level.len() {
                        return self.hand_out(max_ids);
                    }

                    if self.unanswered > 0 {
                        return Ok(Next::Wait);
                    }

                    self.level_done()?;
                }
            }
        }
    }

    /// Hands out the next `max_ids` (at least one) of the level, each marked out.
    fn hand_out(&mut self, max_ids: usize) -> Result<Next, WalkError> {
        let broken = WalkError::Invariant("a level handed out past its end");
        let rest = self.level.len().checked_sub(self.handed).ok_or(broken)?;
        let count = rest.min(max_ids.max(1));
        let start = self.handed;
        let end = start.checked_add(count).ok_or(broken)?;

        for id in self.level.get(start..end).ok_or(broken)? {
            self.graph.set(self.graph.rank(id)?, HANDED_OUT)?;
        }

        self.handed = end;
        self.unanswered = self.unanswered.checked_add(count).ok_or(broken)?;
        self.graph.count(count)?;

        Ok(Next::Hand { start, end })
    }

    /// Every id of the level is answered: the next round or level, or the next phase.
    fn level_done(&mut self) -> Result<(), WalkError> {
        self.handed = 0;

        match self.phase {
            Phase::Round => {
                if self.history.finish_round(&mut self.graph)? {
                    self.end_history()
                } else {
                    self.begin_round()
                }
            }
            Phase::Border => self.begin_known(),
            Phase::Known if self.next.is_empty() => self.begin_sent(),
            Phase::Sent if self.next.is_empty() => {
                self.level.clear();

                if self.include_tag {
                    self.phase = Phase::TagRefs { asked: false };
                    Ok(())
                } else {
                    self.finish()
                }
            }
            Phase::Known | Phase::Sent => {
                std::mem::swap(&mut self.level, &mut self.next);
                self.next.clear();
                Ok(())
            }
            Phase::Tags => self.next_tags(),
            Phase::Expand { .. } | Phase::TagRefs { .. } | Phase::Done | Phase::Broken => {
                Err(WalkError::Invariant("a level ended where there is none"))
            }
        }
    }

    /// Starts a round for each remaining history. A clone expands commit IDs first so it
    /// can read heads and ancestors in batches.
    fn begin_round(&mut self) -> Result<(), WalkError> {
        let (g, h) = (&mut self.graph, &mut self.history);

        h.want_round.clear();
        g.once(&h.want_next, HAD | MET_BY_WANTS, &mut h.want_round)?;
        h.want_next.clear();

        if h.want_round.is_empty() && h.wants == WantsWalk::Going {
            h.wants = WantsWalk::Ended {
                oldest: h.oldest_sent(g)?,
            };
        }

        h.have_round.clear();

        if h.wants != (WantsWalk::Ended { oldest: None }) {
            std::mem::swap(&mut h.have_round, &mut h.have_next);
        }

        h.have_next.clear();

        if h.want_round.is_empty() && h.have_round.is_empty() {
            return self.end_history();
        }

        self.level.clear();

        for &r in h.have_round.iter().chain(&h.want_round) {
            if !g.flags(r)?.has_any(COMMIT_READ | LISTED) {
                g.set(r, LISTED)?;
                g.budget().reserve(&mut self.level, 1)?;
                self.level.push(g.id(r)?);
            }
        }

        for &r in h.have_round.iter().chain(&h.want_round) {
            g.unset(r, LISTED)?;
        }

        self.next.clear();
        self.phase = if !h.any_had && !self.level.is_empty() {
            Phase::Expand { asked: false }
        } else {
            Phase::Round
        };

        Ok(())
    }

    /// The history walk is over. A missing object the wants met that no common commit reaches
    /// is [`WalkError::Absent`]. Walk the trees of commits the client lacks. Read any remaining
    /// border commits to learn which trees the client already has.
    fn end_history(&mut self) -> Result<(), WalkError> {
        let (g, h) = (&mut self.graph, &mut self.history);

        for &a in &h.absent {
            if !g.flags(a)?.has(HAD) {
                return Err(WalkError::Absent { id: g.id(a)? });
            }
        }

        h.stack.clear();
        self.roots.clear();

        for &o in &h.met {
            let flags = g.flags(o)?;

            if flags.has(HAD) {
                continue;
            }

            if !flags.has(COMMIT_READ) && flags.kind() == Some(ObjectType::Tree) {
                g.budget().reserve(&mut self.roots, 1)?;
                self.roots.push(g.id(o)?);
                continue;
            }

            let id = g.id(o)?;

            send(g, &mut self.send_order, id, o)?;

            if !flags.has(COMMIT_READ) {
                continue;
            }

            let record = record(&h.commits, g, o)?;

            g.budget().reserve(&mut self.roots, 1)?;
            self.roots.push(record.tree);

            for &p in parents(&h.parents, record)? {
                let flags = g.flags(p)?;

                if flags.has(HAD) && !flags.has(BORDER) {
                    g.set(p, BORDER)?;
                    g.budget().reserve(&mut h.stack, 1)?;
                    h.stack.push(p);
                }
            }
        }

        // The border's trees in its order, those of the commits read first.
        self.level.clear();
        self.next.clear();

        for &c in &h.stack {
            if !g.flags(c)?.has(COMMIT_READ) {
                g.budget().reserve(&mut self.level, 1)?;
                self.level.push(g.id(c)?);
            } else {
                let tree = record(&h.commits, g, c)?.tree;

                g.budget().reserve(&mut self.next, 1)?;
                self.next.push(tree);
            }
        }

        g.count(h.met.len())?;
        std::mem::replace(h, History::new()).free(g.budget())?;
        g.forget_ids()?;
        self.phase = Phase::Border;

        Ok(())
    }

    /// The border's trees are found: the walk of what the client has begins with each once.
    fn begin_known(&mut self) -> Result<(), WalkError> {
        let g = &mut self.graph;

        g.meet(&self.next)?;
        self.level.clear();

        for t in &self.next {
            let rank = g.rank(t)?;

            g.named(*t, rank, NamedAs::Tree)?;

            if !g.flags(rank)?.has(KNOWN) {
                g.set(rank, KNOWN)?;
                g.budget().reserve(&mut self.level, 1)?;
                self.level.push(*t);
            }
        }

        self.next.clear();
        self.phase = Phase::Known;

        Ok(())
    }

    /// What the client has is found: the walk of what is sent begins with each tree to send
    /// from that the client lacks, once.
    fn begin_sent(&mut self) -> Result<(), WalkError> {
        let g = &mut self.graph;

        g.meet(&self.roots)?;
        self.level.clear();

        for t in &self.roots {
            let rank = g.rank(t)?;

            g.named(*t, rank, NamedAs::Tree)?;

            if !g.flags(rank)?.has_any(KNOWN | SENT) {
                send(g, &mut self.send_order, *t, rank)?;
                g.budget().reserve(&mut self.level, 1)?;
                self.level.push(*t);
            }
        }

        g.budget().free(std::mem::take(&mut self.roots))?;
        self.next.clear();
        self.phase = Phase::Sent;

        Ok(())
    }

    /// The selection is made: what only the walks needed is freed.
    fn finish(&mut self) -> Result<(), WalkError> {
        let budget = self.graph.budget();

        for v in [
            &mut self.level,
            &mut self.next,
            &mut self.tagged,
            &mut self.named,
        ] {
            budget.free(std::mem::take(v))?;
        }

        budget.free(std::mem::take(&mut self.names))?;
        self.phase = Phase::Done;

        Ok(())
    }

    fn take(&mut self, id: ObjectId, found: Found<'_>) -> Result<(), WalkError> {
        let g = &mut self.graph;
        let rank = g.get(&id).ok_or(WalkError::Unasked { id })?;

        if !g.flags(rank)?.has(HANDED_OUT) {
            return Err(WalkError::Unasked { id });
        }

        g.unset(rank, HANDED_OUT)?;
        g.count(1)?;
        self.unanswered = self
            .unanswered
            .checked_sub(1)
            .ok_or(WalkError::Invariant("more answers than ids out"))?;

        // No walk here has a soft stop, nor stops at an object known whole.
        let (body, kind) = match found {
            Found::Spent | Found::Whole(_) => return Err(WalkError::Partial { id }),
            Found::Missing => (None, None),
            Found::Unread(kind) => (None, Some(kind)),
            Found::Body(Read::Commit, body) => (Some(body), Some(ObjectType::Commit)),
            Found::Body(Read::Tree, body) => (Some(body), Some(ObjectType::Tree)),
            Found::Body(Read::Tag, body) => (Some(body), Some(ObjectType::Tag)),
        };

        match (self.phase, body, kind) {
            (Phase::Round, _, None) => Ok(()),
            (Phase::Round, _, Some(kind @ (ObjectType::Tree | ObjectType::Blob))) => {
                g.set_kind(rank, kind)
            }
            (Phase::Round, Some(body), Some(ObjectType::Commit)) => {
                self.history.read_commit(g, id, rank, body)
            }
            (Phase::Round, Some(body), Some(ObjectType::Tag)) => {
                let tag = object::parse_tag(body).ok_or(WalkError::BadTag { id })?;

                g.record_target(id, rank, tag.object)
            }
            (Phase::Round, None, Some(ObjectType::Commit | ObjectType::Tag)) => {
                Err(WalkError::Partial { id })
            }
            (Phase::Border, Some(body), Some(ObjectType::Commit)) => {
                let tree = tree_of(id, body)?;

                g.budget().reserve(&mut self.next, 1)?;
                self.next.push(tree);
                Ok(())
            }
            // Not a commit, or not read: nothing is known of it, which sends more.
            (Phase::Border, _, _) => Ok(()),
            (Phase::Known, Some(body), Some(ObjectType::Tree)) => {
                self.read_tree(id, body, TreeWalk::ClientHas)
            }
            // Not a tree, or missing: nothing is known below it, which sends more.
            (Phase::Known, _, _) => Ok(()),
            (Phase::Sent, Some(body), Some(ObjectType::Tree)) => {
                self.read_tree(id, body, TreeWalk::ToSend)
            }
            (Phase::Sent, _, None) => Err(WalkError::Absent { id }),
            (Phase::Sent, _, Some(_)) => Err(WalkError::Partial { id }),
            (Phase::Tags, Some(body), Some(ObjectType::Tag)) => self.read_followed(id, rank, body),
            // Only a tag's body is asked for: anything else ends no chain here.
            (Phase::Tags, _, _) => Ok(()),
            (Phase::Expand { .. } | Phase::TagRefs { .. } | Phase::Done | Phase::Broken, _, _) => {
                Err(WalkError::Invariant("an id out where none is handed out"))
            }
        }
    }

    /// Reads the tree `id`: each entry is met as a file or a tree. In the walk of what is sent
    /// ([`TreeWalk::ToSend`]), each the client lacks and that is not sent yet is sent; in the
    /// walk of what the client has, each is known. A directory newly sent or known is read next.
    fn read_tree(&mut self, id: ObjectId, body: &[u8], walk: TreeWalk) -> Result<(), WalkError> {
        let g = &mut self.graph;

        names::names(
            id,
            Read::Tree,
            body,
            Scope::Everything,
            &mut self.names,
            g.budget(),
        )?;
        g.count(self.names.len())?;
        self.named.clear();
        g.budget().reserve(&mut self.named, self.names.len())?;
        self.named.extend(self.names.iter().map(|n| n.id));
        g.meet(&self.named)?;

        for name in &self.names {
            let rank = g.rank(&name.id)?;
            let named_as = match name.how {
                How::Ask => NamedAs::Tree,
                How::Meet => NamedAs::File,
            };

            g.named(name.id, rank, named_as)?;

            let flags = g.flags(rank)?;
            let fresh = match walk {
                TreeWalk::ToSend => !flags.has_any(KNOWN | SENT),
                TreeWalk::ClientHas => !flags.has(KNOWN),
            };

            if !fresh {
                continue;
            }

            match walk {
                TreeWalk::ToSend => send(g, &mut self.send_order, name.id, rank)?,
                TreeWalk::ClientHas => g.set(rank, KNOWN)?,
            }

            if named_as == NamedAs::Tree {
                g.budget().reserve(&mut self.next, 1)?;
                self.next.push(name.id);
            }
        }

        Ok(())
    }

    fn take_page(&mut self, page: Page<'_>) -> Result<(), WalkError> {
        let (ids, last) = match page {
            Page::More(ids) => (ids, false),
            Page::Last(ids) => (ids, true),
        };

        match self.phase {
            Phase::Expand { asked: true } => {
                let g = &mut self.graph;

                g.meet(ids)?;
                g.count(ids.len())?;
                g.budget().reserve(&mut self.next, ids.len())?;
                self.next.extend_from_slice(ids);

                if last {
                    // The round reads what the expansion names that is not read yet, each
                    // once, in its order. The pages may be a whole history: their room goes.
                    self.level.clear();
                    g.once_ids(&self.next, COMMIT_READ, &mut self.level)?;
                    g.budget().free(std::mem::take(&mut self.next))?;
                    self.handed = 0;
                    self.phase = Phase::Round;
                }

                Ok(())
            }
            Phase::TagRefs { asked: true } => self.take_tips(ids, last),
            Phase::Expand { asked: false }
            | Phase::TagRefs { asked: false }
            | Phase::Round
            | Phase::Border
            | Phase::Known
            | Phase::Sent
            | Phase::Tags
            | Phase::Done
            | Phase::Broken => Err(WalkError::UnaskedPage),
        }
    }

    fn send(&mut self, id: ObjectId, rank: Rank) -> Result<(), WalkError> {
        send(&mut self.graph, &mut self.send_order, id, rank)
    }
}

impl History {
    fn new() -> Self {
        Self {
            commits: Vec::new(),
            parents: Vec::new(),
            want_next: Vec::new(),
            have_next: Vec::new(),
            want_round: Vec::new(),
            have_round: Vec::new(),
            met: Vec::new(),
            stack: Vec::new(),
            absent: Vec::new(),
            parent_ids: Vec::new(),
            any_had: false,
            wants: WantsWalk::Going,
        }
    }

    fn free(self, budget: &mut Budget) -> Result<(), WalkError> {
        budget.free(self.commits)?;
        budget.free(self.parent_ids)?;

        for v in [
            self.parents,
            self.want_next,
            self.have_next,
            self.want_round,
            self.have_round,
            self.met,
            self.stack,
            self.absent,
        ] {
            budget.free(v)?;
        }

        Ok(())
    }

    /// Applies the time cutoff. If the walk continues, it marks the client's parents before
    /// the wants so shared history stays out of the pack.
    fn finish_round(&mut self, g: &mut Graph) -> Result<bool, WalkError> {
        // Only the client's walk is left, and it is older than anything to be sent: an older
        // commit cannot reach a newer one unless the times lie, and stopping only leaves fewer
        // commits had.
        if let WantsWalk::Ended {
            oldest: Some(bound),
        } = self.wants
        {
            let mut older = true;

            for &c in &self.have_round {
                if time(&self.commits, g, c)? >= bound {
                    older = false;
                    break;
                }
            }

            if older {
                return Ok(true);
            }
        }

        // As `markHad` of each parent of each of the round's commits in turn: the first on top.
        self.stack.clear();

        for &c in self.have_round.iter().rev() {
            if g.flags(c)?.has(COMMIT_READ) {
                let ps = parents(&self.parents, record(&self.commits, g, c)?)?;

                g.budget().reserve(&mut self.stack, ps.len())?;
                self.stack.extend(ps.iter().rev());
            }
        }

        self.mark_had(g)?;
        self.want_next.clear();

        for &o in &self.want_round {
            let flags = g.flags(o)?;

            if flags.has(HAD) {
                continue;
            }

            let kind = if flags.has(COMMIT_READ) {
                Some(ObjectType::Commit)
            } else {
                flags.kind()
            };
            let Some(kind) = kind else {
                // Looked up and found nowhere: an error at the end, unless the client has it.
                g.budget().reserve(&mut self.absent, 1)?;
                self.absent.push(o);
                continue;
            };

            g.set(o, MET_BY_WANTS)?;
            g.budget().reserve(&mut self.met, 1)?;
            self.met.push(o);
            g.count(1)?;

            match kind {
                ObjectType::Commit => {
                    let ps = parents(&self.parents, record(&self.commits, g, o)?)?;

                    g.budget().reserve(&mut self.want_next, ps.len())?;
                    self.want_next.extend_from_slice(ps);
                }
                ObjectType::Tag => {
                    let target = g.rank(&g.target(o)?)?;

                    g.budget().reserve(&mut self.want_next, 1)?;
                    self.want_next.push(target);
                }
                ObjectType::Tree | ObjectType::Blob => {}
            }
        }

        Ok(false)
    }

    /// Marks had each rank on the stack and what it reaches through the commits read, depth
    /// first, the top first and a commit's last parent first, as `markHad`'s stack pops them.
    /// A commit not read yet goes to the client's next round. Each is marked once.
    fn mark_had(&mut self, g: &mut Graph) -> Result<(), WalkError> {
        while let Some(c) = self.stack.pop() {
            g.count(1)?;

            let flags = g.flags(c)?;

            if flags.has(HAD) {
                continue;
            }

            g.set(c, HAD)?;
            self.any_had = true;

            if !flags.has(COMMIT_READ) {
                g.budget().reserve(&mut self.have_next, 1)?;
                self.have_next.push(c);
                continue;
            }

            let ps = parents(&self.parents, record(&self.commits, g, c)?)?;

            g.budget().reserve(&mut self.stack, ps.len())?;
            self.stack.extend_from_slice(ps);
        }

        Ok(())
    }

    /// The committer time of the oldest commit the wants met that is not had; none for none.
    fn oldest_sent(&self, g: &mut Graph) -> Result<Option<u64>, WalkError> {
        let mut oldest: Option<u64> = None;

        for &o in &self.met {
            let flags = g.flags(o)?;

            if flags.has(COMMIT_READ) && !flags.has(HAD) {
                let t = time(&self.commits, g, o)?;

                oldest = Some(oldest.map_or(t, |old| old.min(t)));
            }
        }

        g.count(self.met.len())?;

        Ok(oldest)
    }

    /// Reads the commit `id`, of rank `rank`: its tree, its parents and its committer time.
    fn read_commit(
        &mut self,
        g: &mut Graph,
        id: ObjectId,
        rank: Rank,
        body: &[u8],
    ) -> Result<(), WalkError> {
        let flags = g.flags(rank)?;

        if flags.has(TAG_READ) {
            return Err(WalkError::Partial { id });
        }

        if flags.has(COMMIT_READ) {
            return Ok(());
        }

        let (tree, time) = parse_commit(id, body, &mut self.parent_ids, g.budget())?;

        g.meet(&self.parent_ids)?;

        let at = self.parents.len();

        g.budget()
            .reserve(&mut self.parents, self.parent_ids.len())?;

        for p in &self.parent_ids {
            self.parents.push(g.rank(p)?);
        }

        let too_large = WalkError::TooLarge { max: g.max() };
        let record = CommitRecord {
            tree,
            time,
            parents_at: u32::try_from(at).map_err(|_| too_large)?,
            parent_count: u32::try_from(self.parent_ids.len()).map_err(|_| too_large)?,
        };

        g.set_slot(rank, self.commits.len())?;
        g.budget().reserve(&mut self.commits, 1)?;
        self.commits.push(record);
        g.set(rank, COMMIT_READ)?;
        g.set_kind(rank, ObjectType::Commit)?;
        g.count(self.parent_ids.len())
    }
}

fn send(
    g: &mut Graph,
    list: &mut Vec<ObjectId>,
    id: ObjectId,
    rank: Rank,
) -> Result<(), WalkError> {
    g.set(rank, SENT)?;
    g.budget().reserve(list, 1)?;
    list.push(id);

    Ok(())
}

fn record(commits: &[CommitRecord], g: &Graph, rank: Rank) -> Result<CommitRecord, WalkError> {
    commits
        .get(g.slot(rank)?)
        .copied()
        .ok_or(WalkError::Invariant("a commit read with no record"))
}

fn parents(parents: &[Rank], record: CommitRecord) -> Result<&[Rank], WalkError> {
    let at = index(record.parents_at)?;
    let end = at
        .checked_add(index(record.parent_count)?)
        .ok_or(WalkError::Invariant("parents past the address space"))?;

    parents
        .get(at..end)
        .ok_or(WalkError::Invariant("parents past the list"))
}

/// The committer time of the commit of rank `rank`; 0 where it is not read, as `timeOf` gives
/// a commit with none.
fn time(commits: &[CommitRecord], g: &Graph, rank: Rank) -> Result<u64, WalkError> {
    if !g.flags(rank)?.has(COMMIT_READ) {
        return Ok(0);
    }

    Ok(record(commits, g, rank)?.time)
}

/// The tree, the parents (into `parents`) and the committer time of the commit `id`. A commit
/// with no tree line, which git refuses, cannot be sent with its files.
fn parse_commit(
    id: ObjectId,
    body: &[u8],
    parents: &mut Vec<ObjectId>,
    budget: &mut Budget,
) -> Result<(ObjectId, u64), WalkError> {
    let mut links = object::links(body);
    let tree = tree_link(id, links.next())?;

    parents.clear();

    for link in &mut links {
        match link.map_err(|error| WalkError::BadCommit { id, error })? {
            Link::Parent(p) => {
                budget.reserve(parents, 1)?;
                parents.push(p);
            }
            Link::Tree(_) => return Err(WalkError::Invariant("a second tree line")),
        }
    }

    let (line, rest) = links.rest();

    Ok((tree, committer(line, rest).map_or(0, time_of)))
}

/// The tree of the commit `id`: its first line's.
fn tree_of(id: ObjectId, body: &[u8]) -> Result<ObjectId, WalkError> {
    tree_link(id, object::links(body).next())
}

fn tree_link(
    id: ObjectId,
    first: Option<Result<Link, ObjectError>>,
) -> Result<ObjectId, WalkError> {
    match first {
        Some(Ok(Link::Tree(tree))) => Ok(tree),
        Some(Err(error)) => Err(WalkError::BadCommit { id, error }),
        Some(Ok(Link::Parent(_))) | None => Err(WalkError::BadCommit {
            id,
            error: ObjectError::BadCommit { offset: 0 },
        }),
    }
}

/// The value of a commit's first `committer` line with one, among its header lines after the
/// parents (`line`, then `rest`), as `parseCommit` finds it.
fn committer<'a>(line: Option<&'a [u8]>, rest: object::HeaderLines<'a>) -> Option<&'a [u8]> {
    line.into_iter()
        .chain(rest)
        .filter_map(|l| l.strip_prefix(b"committer "))
        .find(|value| !value.is_empty())
}

/// The seconds of a committer line's value (`name <email> 1700000000 +0100`), as
/// `Number(committer.split(" ").at(-2)) || 0` reads them where fsck lets a commit be stored:
/// the field before the last, in the digits 0 to 9. 0 for none, an empty field or any other
/// byte (where `Number` gives 0 or `NaN`, which `||` makes 0); the largest `u64` for more
/// digits than one holds (`Number` reads a large number). Only data fsck refuses reads
/// otherwise there (`-5`, `1e3`, `0x10`, `Infinity`), and no time can leave an object out.
fn time_of(committer: &[u8]) -> u64 {
    let mut fields = committer.rsplit(|&b| b == b' ');
    let (Some(_zone), Some(seconds)) = (fields.next(), fields.next()) else {
        return 0;
    };

    if seconds.is_empty() || !seconds.iter().all(u8::is_ascii_digit) {
        return 0;
    }

    seconds
        .iter()
        .try_fold(0u64, |n, &d| {
            let digit = d.checked_sub(b'0')?;

            n.checked_mul(10)?.checked_add(u64::from(digit))
        })
        .unwrap_or(u64::MAX)
}

#[cfg(test)]
mod tests {
    // Tests may add, cast, assert, print and copy; clippy.toml allows them the rest.
    #![allow(
        clippy::arithmetic_side_effects,
        clippy::cast_possible_truncation,
        clippy::disallowed_macros,
        clippy::disallowed_methods
    )]

    use super::*;

    #[test]
    fn a_committer_time_is_the_field_before_the_last_in_digits_and_0_for_anything_else() {
        let cases: &[(&[u8], u64)] = &[
            (b"A U Thor <a@b> 1700000000 +0100", 1_700_000_000),
            (b"<a@b> 0 +0000", 0),
            (b"a <a@b> 007 +0000", 7),
            (b"a <a@b> 18446744073709551615 +0000", u64::MAX),
            (b"a <a@b> 18446744073709551616 +0000", u64::MAX),
            (b"a <a@b> 99999999999999999999999 +0000", u64::MAX),
            (b"a <a@b> -5 +0000", 0),
            (b"a <a@b> +5 +0000", 0),
            (b"a <a@b> 1e3 +0000", 0),
            (b"a <a@b> 0x10 +0000", 0),
            (b"a <a@b> Infinity +0000", 0),
            (b"a <a@b>  +0000", 0),
            (b"a <a@b> 1700000000", 0),
            (b"1700000000", 0),
            (b"", 0),
        ];

        for &(line, want) in cases {
            assert_eq!(time_of(line), want, "{}", String::from_utf8_lossy(line));
        }
    }

    #[test]
    fn the_committer_is_the_first_committer_line_with_a_value() {
        let body = b"tree 4b825dc642cb6eb9a060e54bf8d69288fbee4904\nauthor a <a> 1 +0000\ncommitter \ncommitter c <c> 5 +0000\ncommitter d <d> 9 +0000\n\nm";
        let mut links = object::links(body);

        assert!(links.next().is_some());
        assert!(links.next().is_none());

        let (line, rest) = links.rest();

        assert_eq!(committer(line, rest), Some(&b"c <c> 5 +0000"[..]));
    }
}

mod table;
mod tags;

pub use table::Known;

use super::names::{self, How, Name, Path};
use super::plan::{Plan, SendPlace};
use super::{Budget, Found, Limits, Read, WalkError};
use crate::object::{self, Link, ObjectError, ObjectId, ObjectType};
use table::{
    BORDER, COMMIT_READ, Graph, HAD, HANDED_OUT, KNOWN, LISTED, MET_BY_WANTS, NamedAs, PlanParts,
    Rank, SENT, TAG_READ, index,
};

pub struct Select {
    phase: Phase,
    include_tag: bool,
    graph: Graph,
    history: History,
    level: Vec<ObjectId>,
    handed: usize,
    unanswered: usize,
    next: Vec<ObjectId>,
    trees_to_send_from: Vec<ObjectId>,
    send_order: Vec<ObjectId>,
    tagged: Vec<ObjectId>,
    tag_levels: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct TreeAt {
    id: ObjectId,
    at: Path,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct NamedAt {
    tree: TreeAt,
    named_as: NamedAs,
    by: ObjectId,
}

enum Phase {
    Round,
    Expand { asked: bool },
    Border,
    Trees(TreeWalk),
    TagRefs { asked: bool },
    Tags,
    Done,
    Broken,
}

struct History {
    commits: Vec<CommitRecord>,
    parents: Vec<Rank>,
    want_next: Vec<Rank>,
    have_next: Vec<Rank>,
    want_round: Vec<Rank>,
    have_round: Vec<Rank>,
    met: Vec<Rank>,
    stack: Vec<Rank>,
    absent: Vec<Rank>,
    parent_ids: Vec<ObjectId>,
    any_had: bool,
    wants: WantsWalk,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum WantsWalk {
    Going,
    EndedSending { oldest_sent: u64 },
    EndedSendingNoCommit,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct CommitRecord {
    tree: ObjectId,
    time: u64,
    parents_at: u32,
    parent_count: u32,
}

enum RoundEnd {
    HistoryDone,
    AnotherRound,
}

struct TreeWalk {
    names: Vec<Name>,
    named: Vec<ObjectId>,
    mode: TreeMode,
}

enum TreeMode {
    ToSend,
    BesideTheClients(TreePaths),
}

#[derive(Default)]
struct TreePaths {
    sent_before_the_trees: usize,
    level_paths: Vec<TreeAt>,
    name_paths: Vec<Path>,
    named_to_send: Vec<NamedAt>,
    client_trees_below: Vec<TreeAt>,
    paths_to_send: Vec<Path>,
}

enum Next {
    Hand { start: usize, end: usize },
    Expand,
    TagRefs,
    Wait,
    Done,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SelectStep<'a> {
    Look(&'a [ObjectId]),
    Expand(&'a [ObjectId]),
    Commits(&'a [ObjectId]),
    Trees(&'a [ObjectId]),
    TagRefs,
    Tags(&'a [ObjectId]),
    Wait,
    Done,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Page<'a> {
    More(&'a [ObjectId]),
    Last(&'a [ObjectId]),
}

impl Select {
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
            trees_to_send_from: Vec::new(),
            send_order: Vec::new(),
            tagged: Vec::new(),
            tag_levels: 0,
        };
        let (g, h) = (&mut select.graph, &mut select.history);

        g.meet(wants)?;
        g.meet(common)?;
        g.budget().reserve(&mut h.want_next, wants.len())?;

        for w in wants {
            h.want_next.push(g.rank(w)?);
        }

        g.budget().reserve(&mut h.stack, common.len())?;

        for c in common.iter().rev() {
            h.stack.push(g.rank(c)?);
        }

        h.mark_had(g)?;
        select.begin_round()?;

        Ok(select)
    }

    pub fn step(&mut self, max_ids: usize) -> Result<SelectStep<'_>, WalkError> {
        self.check_unbroken()?;

        let next = self.advance(max_ids);

        match self.broken_by(next)? {
            Next::Wait => Ok(SelectStep::Wait),
            Next::Done => Ok(SelectStep::Done),
            Next::TagRefs => Ok(SelectStep::TagRefs),
            Next::Expand => Ok(SelectStep::Expand(&self.level)),
            Next::Hand { start, end } => {
                let ids = self.level.get(start..end);

                match (&self.phase, ids) {
                    (Phase::Round, Some(ids)) => Ok(SelectStep::Look(ids)),
                    (Phase::Border, Some(ids)) => Ok(SelectStep::Commits(ids)),
                    (Phase::Trees(_), Some(ids)) => Ok(SelectStep::Trees(ids)),
                    (Phase::Tags, Some(ids)) => Ok(SelectStep::Tags(ids)),
                    (
                        Phase::Round
                        | Phase::Border
                        | Phase::Trees(_)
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

    pub fn answer(&mut self, id: ObjectId, found: Found<'_>) -> Result<(), WalkError> {
        self.check_unbroken()?;

        let taken = self.take(id, found);

        self.broken_by(taken)
    }

    pub fn page(&mut self, page: Page<'_>) -> Result<(), WalkError> {
        self.check_unbroken()?;

        let taken = self.take_page(page);

        self.broken_by(taken)
    }

    pub fn selected(&self) -> Result<&[ObjectId], WalkError> {
        self.check_finished()?;

        Ok(&self.send_order)
    }

    pub fn known(&self) -> Result<Known<'_>, WalkError> {
        self.check_finished()?;

        Ok(self.graph.known())
    }

    pub fn plan(self, thin: bool) -> Result<Plan, WalkError> {
        self.check_finished()?;

        let Self {
            graph,
            send_order: list,
            ..
        } = self;
        let PlanParts {
            mut ids,
            flags,
            slots_to_reuse_as_places: mut places,
            work,
        } = graph.into_plan_parts();

        for (place, &f) in places.iter_mut().zip(&flags) {
            *place = if f.has(KNOWN) {
                SendPlace::ClientHas
            } else {
                SendPlace::NotSent
            }
            .packed();
        }

        for (at, id) in list.iter().enumerate() {
            let at = SendPlace::sent(at, ids.budget().max())?.packed();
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

    pub fn work(&self) -> u64 {
        self.graph.work()
    }

    pub fn bytes(&self) -> usize {
        self.graph.bytes()
    }

    pub fn check_unbroken(&self) -> Result<(), WalkError> {
        match self.phase {
            Phase::Broken => Err(WalkError::Broken),
            Phase::Round
            | Phase::Expand { .. }
            | Phase::Border
            | Phase::Trees(_)
            | Phase::TagRefs { .. }
            | Phase::Tags
            | Phase::Done => Ok(()),
        }
    }

    pub fn check_finished(&self) -> Result<(), WalkError> {
        match self.phase {
            Phase::Done => Ok(()),
            Phase::Broken => Err(WalkError::Broken),
            Phase::Round
            | Phase::Expand { .. }
            | Phase::Border
            | Phase::Trees(_)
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
                Phase::Round | Phase::Border | Phase::Trees(_) | Phase::Tags => {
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

    fn level_done(&mut self) -> Result<(), WalkError> {
        self.handed = 0;

        match self.phase {
            Phase::Round => match self.history.finish_round(&mut self.graph)? {
                RoundEnd::HistoryDone => self.end_history(),
                RoundEnd::AnotherRound => self.begin_round(),
            },
            Phase::Border => self.begin_trees(),
            Phase::Trees(ref mut trees) => {
                match &mut trees.mode {
                    TreeMode::BesideTheClients(paths) => {
                        paths.next_level(&mut self.graph, &mut self.send_order, &mut self.level)?;
                        if !self.level.is_empty() {
                            return Ok(());
                        }
                        paths.remove_known(&mut self.graph, &mut self.send_order)?;
                    }
                    TreeMode::ToSend if !self.next.is_empty() => {
                        std::mem::swap(&mut self.level, &mut self.next);
                        self.next.clear();
                        return Ok(());
                    }
                    TreeMode::ToSend => {}
                }
                trees.free(self.graph.budget())?;
                self.end_trees()
            }
            Phase::Tags => self.next_tags(),
            Phase::Expand { .. } | Phase::TagRefs { .. } | Phase::Done | Phase::Broken => {
                Err(WalkError::Invariant("a level ended where there is none"))
            }
        }
    }

    fn begin_round(&mut self) -> Result<(), WalkError> {
        let (g, h) = (&mut self.graph, &mut self.history);

        h.want_round.clear();
        g.once(&h.want_next, HAD | MET_BY_WANTS, &mut h.want_round)?;
        h.want_next.clear();

        if h.want_round.is_empty() && h.wants == WantsWalk::Going {
            h.wants = match h.oldest_sent(g)? {
                Some(oldest_sent) => WantsWalk::EndedSending { oldest_sent },
                None => WantsWalk::EndedSendingNoCommit,
            };
        }

        h.have_round.clear();

        match h.wants {
            WantsWalk::Going | WantsWalk::EndedSending { .. } => {
                std::mem::swap(&mut h.have_round, &mut h.have_next);
            }
            WantsWalk::EndedSendingNoCommit => {}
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

        let no_common_commit_yet = !h.any_had;

        self.next.clear();
        self.phase = if no_common_commit_yet && !self.level.is_empty() {
            Phase::Expand { asked: false }
        } else {
            Phase::Round
        };

        Ok(())
    }

    fn end_history(&mut self) -> Result<(), WalkError> {
        self.refuse_an_absent_want_the_client_lacks()?;
        self.send_what_the_wants_met_and_gather_the_border()?;
        self.queue_the_border_commits_and_their_trees()?;

        let (g, h) = (&mut self.graph, &mut self.history);

        g.count(h.met.len())?;
        std::mem::replace(h, History::new()).free(g.budget())?;
        g.forget_ids()?;
        self.phase = Phase::Border;

        Ok(())
    }

    fn refuse_an_absent_want_the_client_lacks(&self) -> Result<(), WalkError> {
        let (g, h) = (&self.graph, &self.history);

        for &a in &h.absent {
            if !g.flags(a)?.has(HAD) {
                return Err(WalkError::Absent { id: g.id(a)? });
            }
        }

        Ok(())
    }

    fn send_what_the_wants_met_and_gather_the_border(&mut self) -> Result<(), WalkError> {
        let (g, h) = (&mut self.graph, &mut self.history);
        let border = &mut h.stack;

        border.clear();
        self.trees_to_send_from.clear();

        for &o in &h.met {
            let flags = g.flags(o)?;

            if flags.has(HAD) {
                continue;
            }

            let a_tree_a_want_names =
                !flags.has(COMMIT_READ) && flags.kind() == Some(ObjectType::Tree);

            if a_tree_a_want_names {
                g.budget().reserve(&mut self.trees_to_send_from, 1)?;
                self.trees_to_send_from.push(g.id(o)?);
                continue;
            }

            let id = g.id(o)?;

            send(g, &mut self.send_order, id, o)?;

            if !flags.has(COMMIT_READ) {
                continue;
            }

            let record = record(&h.commits, g, o)?;

            g.budget().reserve(&mut self.trees_to_send_from, 1)?;
            self.trees_to_send_from.push(record.tree);

            for &p in parents(&h.parents, record)? {
                let flags = g.flags(p)?;

                if flags.has(HAD) && !flags.has(BORDER) {
                    g.set(p, BORDER)?;
                    g.budget().reserve(border, 1)?;
                    border.push(p);
                }
            }
        }

        Ok(())
    }

    fn queue_the_border_commits_and_their_trees(&mut self) -> Result<(), WalkError> {
        let (g, h) = (&mut self.graph, &self.history);
        let border = &h.stack;

        self.level.clear();
        self.next.clear();

        for &c in border {
            if g.flags(c)?.has(COMMIT_READ) {
                let tree = record(&h.commits, g, c)?.tree;

                g.budget().reserve(&mut self.next, 1)?;
                self.next.push(tree);
            } else {
                g.budget().reserve(&mut self.level, 1)?;
                self.level.push(g.id(c)?);
            }
        }

        Ok(())
    }

    fn begin_trees(&mut self) -> Result<(), WalkError> {
        let g = &mut self.graph;

        g.meet(&self.next)?;
        let mut paths = TreePaths::default();

        for t in &self.next {
            let rank = g.rank(t)?;

            g.named(*t, rank, NamedAs::Tree)?;

            if !g.flags(rank)?.has(KNOWN) {
                g.set(rank, KNOWN)?;
                g.budget().reserve(&mut paths.level_paths, 1)?;
                paths.level_paths.push(TreeAt {
                    id: *t,
                    at: Path::ROOT,
                });
            }
        }

        let client_trees = paths.level_paths.len();

        paths.sent_before_the_trees = self.send_order.len();
        g.meet(&self.trees_to_send_from)?;

        for t in &self.trees_to_send_from {
            let rank = g.rank(t)?;

            g.named(*t, rank, NamedAs::Tree)?;

            if !g.flags(rank)?.has_any(KNOWN | SENT) {
                send(g, &mut self.send_order, *t, rank)?;
                g.budget().reserve(&mut paths.level_paths, 1)?;
                paths.level_paths.push(TreeAt {
                    id: *t,
                    at: Path::ROOT,
                });
            }
        }

        g.budget()
            .free(std::mem::take(&mut self.trees_to_send_from))?;

        let nothing_to_send = paths.level_paths.len() == client_trees;

        if nothing_to_send {
            paths.level_paths.clear();
        }

        paths.prepare_level(g, &mut self.level)?;
        self.next.clear();
        let mode = if client_trees == 0 {
            paths.free(g.budget())?;
            TreeMode::ToSend
        } else {
            TreeMode::BesideTheClients(paths)
        };
        self.phase = Phase::Trees(TreeWalk {
            names: Vec::new(),
            named: Vec::new(),
            mode,
        });
        Ok(())
    }

    fn end_trees(&mut self) -> Result<(), WalkError> {
        self.level.clear();

        if self.include_tag {
            self.phase = Phase::TagRefs { asked: false };
            Ok(())
        } else {
            self.finish()
        }
    }

    fn finish(&mut self) -> Result<(), WalkError> {
        let budget = self.graph.budget();

        for v in [&mut self.level, &mut self.next, &mut self.tagged] {
            budget.free(std::mem::take(v))?;
        }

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

        let (body, kind) = match found {
            Found::Spent | Found::Whole(_) => return Err(WalkError::Partial { id }),
            Found::Missing => (None, None),
            Found::Unread(kind) => (None, Some(kind)),
            Found::Body(Read::Commit, body) => (Some(body), Some(ObjectType::Commit)),
            Found::Body(Read::Tree, body) => (Some(body), Some(ObjectType::Tree)),
            Found::Body(Read::Tag, body) => (Some(body), Some(ObjectType::Tag)),
        };

        match (&mut self.phase, body, kind) {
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
            (Phase::Border, _, _) => Ok(()),
            (Phase::Trees(trees), Some(body), Some(ObjectType::Tree)) => {
                trees.read(g, id, rank, body, &mut self.send_order, &mut self.next)
            }
            (
                Phase::Trees(TreeWalk {
                    mode: TreeMode::BesideTheClients(_),
                    ..
                }),
                _,
                _,
            ) if !g.flags(rank)?.has(SENT) => Ok(()),
            (Phase::Trees(_), _, None) => Err(WalkError::Absent { id }),
            (Phase::Trees(_), _, Some(_)) => Err(WalkError::Partial { id }),
            (Phase::Tags, Some(body), Some(ObjectType::Tag)) => self.read_followed(id, rank, body),
            (Phase::Tags, _, _) => Ok(()),
            (Phase::Expand { .. } | Phase::TagRefs { .. } | Phase::Done | Phase::Broken, _, _) => {
                Err(WalkError::Invariant("an id out where none is handed out"))
            }
        }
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
            | Phase::Trees(_)
            | Phase::Tags
            | Phase::Done
            | Phase::Broken => Err(WalkError::UnaskedPage),
        }
    }

    fn send(&mut self, id: ObjectId, rank: Rank) -> Result<(), WalkError> {
        send(&mut self.graph, &mut self.send_order, id, rank)
    }
}

impl TreeWalk {
    fn read(
        &mut self,
        g: &mut Graph,
        id: ObjectId,
        rank: Rank,
        body: &[u8],
        send_order: &mut Vec<ObjectId>,
        next: &mut Vec<ObjectId>,
    ) -> Result<(), WalkError> {
        match &mut self.mode {
            TreeMode::ToSend => names::fetch_tree(id, body, &mut self.names, g.budget())?,
            TreeMode::BesideTheClients(paths) => {
                let at = paths
                    .level_paths
                    .binary_search_by_key(&id, |t| t.id)
                    .ok()
                    .and_then(|k| paths.level_paths.get(k))
                    .ok_or(WalkError::Invariant("a tree read that is at no path"))?
                    .at;

                names::fetch_tree_at(
                    id,
                    body,
                    at,
                    &mut self.names,
                    &mut paths.name_paths,
                    g.budget(),
                )?;
            }
        }
        g.count(self.names.len())?;
        self.named.clear();
        g.budget().reserve(&mut self.named, self.names.len())?;
        self.named.extend(self.names.iter().map(|n| n.id));
        g.meet(&self.named)?;

        if let TreeMode::BesideTheClients(paths) = &mut self.mode {
            return paths.record(g, id, rank, &self.names);
        }

        for name in &self.names {
            let rank = g.rank(&name.id)?;
            let named_as = match name.how {
                How::Ask => NamedAs::Tree,
                How::Meet => NamedAs::File,
            };

            g.named(name.id, rank, named_as)?;

            if g.flags(rank)?.has_any(KNOWN | SENT) {
                continue;
            }

            send(g, send_order, name.id, rank)?;

            if named_as == NamedAs::Tree {
                g.budget().reserve(next, 1)?;
                next.push(name.id);
            }
        }

        Ok(())
    }

    fn free(&mut self, budget: &mut Budget) -> Result<(), WalkError> {
        budget.free(std::mem::take(&mut self.names))?;
        budget.free(std::mem::take(&mut self.named))?;
        match &mut self.mode {
            TreeMode::ToSend => Ok(()),
            TreeMode::BesideTheClients(paths) => paths.free(budget),
        }
    }
}

impl TreePaths {
    fn record(
        &mut self,
        g: &mut Graph,
        id: ObjectId,
        rank: Rank,
        names: &[Name],
    ) -> Result<(), WalkError> {
        let the_client_has_it = g.flags(rank)?.has(KNOWN);

        for (name, &below) in names.iter().zip(&self.name_paths) {
            let named = g.rank(&name.id)?;
            let named_as = match name.how {
                How::Ask => NamedAs::Tree,
                How::Meet => NamedAs::File,
            };
            let tree = TreeAt {
                id: name.id,
                at: below,
            };

            g.named(name.id, named, named_as)?;

            if !the_client_has_it {
                if !g.flags(named)?.has_any(KNOWN | SENT) {
                    g.budget().reserve(&mut self.named_to_send, 1)?;
                    self.named_to_send.push(NamedAt {
                        tree,
                        named_as,
                        by: id,
                    });
                }

                continue;
            }

            g.set(named, KNOWN)?;

            if named_as == NamedAs::Tree {
                g.budget().reserve(&mut self.client_trees_below, 1)?;
                self.client_trees_below.push(tree);
            }
        }

        Ok(())
    }

    fn next_level(
        &mut self,
        g: &mut Graph,
        send_order: &mut Vec<ObjectId>,
        level: &mut Vec<ObjectId>,
    ) -> Result<(), WalkError> {
        g.count(self.named_to_send.len())?;
        g.count(self.client_trees_below.len())?;
        self.level_paths.clear();

        for named in &self.named_to_send {
            if !g.flags(g.rank(&named.by)?)?.has(KNOWN) {
                continue;
            }

            g.set(g.rank(&named.tree.id)?, KNOWN)?;

            if named.named_as == NamedAs::Tree {
                g.budget().reserve(&mut self.client_trees_below, 1)?;
                self.client_trees_below.push(named.tree);
            }
        }

        for named in &self.named_to_send {
            let rank = g.rank(&named.tree.id)?;

            if g.flags(rank)?.has_any(KNOWN | SENT) {
                continue;
            }

            send(g, send_order, named.tree.id, rank)?;

            if named.named_as == NamedAs::Tree {
                g.set(rank, LISTED)?;
                g.budget().reserve(&mut self.level_paths, 1)?;
                self.level_paths.push(named.tree);
            }
        }

        self.named_to_send.clear();
        self.pair_client_trees(g)?;
        self.prepare_level(g, level)
    }

    fn pair_client_trees(&mut self, g: &mut Graph) -> Result<(), WalkError> {
        self.paths_to_send.clear();
        g.budget()
            .reserve(&mut self.paths_to_send, self.level_paths.len())?;
        self.paths_to_send
            .extend(self.level_paths.iter().map(|t| t.at));
        self.paths_to_send.sort_unstable();

        for tree in &self.client_trees_below {
            if self.paths_to_send.binary_search(&tree.at).is_err() {
                continue;
            }

            let rank = g.rank(&tree.id)?;

            if !g.flags(rank)?.has(LISTED) {
                g.set(rank, LISTED)?;
                g.budget().reserve(&mut self.level_paths, 1)?;
                self.level_paths.push(*tree);
            }
        }

        self.client_trees_below.clear();

        for tree in &self.level_paths {
            g.unset(g.rank(&tree.id)?, LISTED)?;
        }

        Ok(())
    }

    fn prepare_level(&mut self, g: &mut Graph, level: &mut Vec<ObjectId>) -> Result<(), WalkError> {
        level.clear();
        g.budget().reserve(level, self.level_paths.len())?;
        level.extend(self.level_paths.iter().map(|t| t.id));
        self.level_paths.sort_unstable_by_key(|t| t.id);

        Ok(())
    }

    fn remove_known(&self, g: &mut Graph, send_order: &mut Vec<ObjectId>) -> Result<(), WalkError> {
        let broken = WalkError::Invariant("the objects sent are fewer than they were");
        let mut kept = self.sent_before_the_trees;

        g.count(send_order.len())?;

        for at in self.sent_before_the_trees..send_order.len() {
            let id = *send_order.get(at).ok_or(broken)?;
            let rank = g.rank(&id)?;

            if g.flags(rank)?.has(KNOWN) {
                g.unset(rank, SENT)?;
                continue;
            }

            *send_order.get_mut(kept).ok_or(broken)? = id;
            kept = kept.checked_add(1).ok_or(broken)?;
        }

        send_order.truncate(kept);

        Ok(())
    }

    fn free(&mut self, budget: &mut Budget) -> Result<(), WalkError> {
        budget.free(std::mem::take(&mut self.level_paths))?;
        budget.free(std::mem::take(&mut self.client_trees_below))?;
        budget.free(std::mem::take(&mut self.name_paths))?;
        budget.free(std::mem::take(&mut self.paths_to_send))?;
        budget.free(std::mem::take(&mut self.named_to_send))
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

    fn finish_round(&mut self, g: &mut Graph) -> Result<RoundEnd, WalkError> {
        if self.haves_all_older_than_what_is_sent(g)? {
            return Ok(RoundEnd::HistoryDone);
        }

        self.mark_had_below_the_have_round(g)?;
        self.want_next.clear();

        for at in 0..self.want_round.len() {
            let o = *self
                .want_round
                .get(at)
                .ok_or(WalkError::Invariant("a round shorter than it was"))?;

            self.advance_wants_past(g, o)?;
        }

        Ok(RoundEnd::AnotherRound)
    }

    fn haves_all_older_than_what_is_sent(&self, g: &Graph) -> Result<bool, WalkError> {
        let WantsWalk::EndedSending { oldest_sent } = self.wants else {
            return Ok(false);
        };

        for &c in &self.have_round {
            if time(&self.commits, g, c)? >= oldest_sent {
                return Ok(false);
            }
        }

        Ok(true)
    }

    fn mark_had_below_the_have_round(&mut self, g: &mut Graph) -> Result<(), WalkError> {
        self.stack.clear();

        for &c in self.have_round.iter().rev() {
            if g.flags(c)?.has(COMMIT_READ) {
                let ps = parents(&self.parents, record(&self.commits, g, c)?)?;

                g.budget().reserve(&mut self.stack, ps.len())?;
                self.stack.extend(ps.iter().rev());
            }
        }

        self.mark_had(g)
    }

    fn advance_wants_past(&mut self, g: &mut Graph, o: Rank) -> Result<(), WalkError> {
        let flags = g.flags(o)?;

        if flags.has(HAD) {
            return Ok(());
        }

        let kind = if flags.has(COMMIT_READ) {
            Some(ObjectType::Commit)
        } else {
            flags.kind()
        };
        let Some(kind) = kind else {
            g.budget().reserve(&mut self.absent, 1)?;
            self.absent.push(o);
            return Ok(());
        };

        g.set(o, MET_BY_WANTS)?;
        g.budget().reserve(&mut self.met, 1)?;
        self.met.push(o);
        g.count(1)?;
        self.queue_what_a_want_names(g, o, kind)
    }

    fn queue_what_a_want_names(
        &mut self,
        g: &mut Graph,
        o: Rank,
        kind: ObjectType,
    ) -> Result<(), WalkError> {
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

        Ok(())
    }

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

        g.set_commit_record_index(rank, self.commits.len())?;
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
        .get(g.commit_record_index(rank)?)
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

fn time(commits: &[CommitRecord], g: &Graph, rank: Rank) -> Result<u64, WalkError> {
    if !g.flags(rank)?.has(COMMIT_READ) {
        return Ok(0);
    }

    Ok(record(commits, g, rank)?.time)
}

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

fn committer<'a>(line: Option<&'a [u8]>, rest: object::HeaderLines<'a>) -> Option<&'a [u8]> {
    line.into_iter()
        .chain(rest)
        .filter_map(|l| l.strip_prefix(b"committer "))
        .find(|value| !value.is_empty())
}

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

//! Which objects a fetch sends: what the wants reach that the client's common commits do not.
//! It replaces `selectObjects`, `walkCommits`, `timeOf`, `walkTrees` and `followTags` in
//! `packages/store/src/select.ts`, and asks for what they ask for, in the same order, if the
//! driver does as the TypeScript does.
//!
//! First two histories are walked at once, a round of each at a time, each commit read once:
//! down from the wants (what may be sent, `met`) and down from the common commits (what the
//! client has, `had`). A commit is marked had only where a common commit reaches it, through
//! the commits read so far, and the first unread ones are read the next round; the wants' walk
//! stops where it meets the client's history. Once the wants' walk has ended, the client's goes
//! on only while one of its commits of the round is as new as the oldest commit about to be
//! sent. With no common commit (a clone) there is nothing to meet: each round's unread ids are
//! first expanded through the parents index ([`SelectStep::Expand`]), which names the whole
//! history at once.
//!
//! Then the trees. The commits the client has whose children are sent (the border) have trees
//! the client has: those trees and everything in them are `known`. Each sent commit's tree, and
//! any tree a wanted tag names, is walked breadth first, and what is in it is sent unless it is
//! known; a known tree is not gone into. A submodule's entry (a gitlink) names a commit of
//! another repository and is never followed. With include-tag, last, the annotated tags the tag
//! refs reach, through tags of tags (the inner ones too), whose chain ends at an object sent,
//! are sent too.
//!
//! The rule a fetch relies on: a selection sends more or fails. It never finishes having left
//! out an object the wants reach and the common commits do not. Each early stop, and why it
//! cannot leave one out:
//!
//! - The wants' walk stops at a commit marked had. A commit is marked had only when a common
//!   commit reaches it through commits read, so the client has it, and (as git assumes of a
//!   client) everything below it.
//! - The client's walk stops at the commit-time cutoff, at a commit it could not read, and at
//!   one missing. Each only leaves fewer commits marked had: what had holds is still reached
//!   from a common commit, so the cutoff, and every committer time however it reads, changes
//!   how much more is sent, never what is left out.
//! - A tree in `known` is not sent nor gone into: it is in the tree of a border commit, which is
//!   had. A border commit that is missing, or whose tree cannot be found, makes nothing known,
//!   which sends more.
//! - A tree or blob already sent is not gone into again: what is below it was met the first
//!   time.
//! - A gitlink is not followed: its commit is another repository's, and `git rev-list
//!   --objects` does not list it either.
//! - include-tag stops after 100 levels of tags (`MAX_PEEL` in `files.ts`) and leaves out a tag
//!   whose `object` line cannot be read. Its tags are none of what the wants reach: a client
//!   that does not get one is only told of fewer tags, as git's include-tag is best effort.
//!
//! Any other doubt is an error: a commit or tag of the wants' walk that cannot be read
//! ([`WalkError::BadCommit`], [`WalkError::BadTag`]), an object the wants reach that is not
//! stored ([`WalkError::Absent`]), and an answer from which the walk cannot go on
//! ([`WalkError::Partial`]: a budget spent, an object known whole, a commit or tag not read, a
//! tree to send answered as something else).
//!
//! A driver, as `send` in `packages/store/src/send.ts` drives the TypeScript, once `unreachable`
//! has passed every want:
//!
//! 1. Makes a [`Select`] of the wants, the common commits and whether include-tag was asked.
//! 2. Calls [`Select::step`] with `max_ids` = 400 (`READ_BATCH`) until it says
//!    [`SelectStep::Done`], and answers what each step asks before the next step that would
//!    wait on it. Each ask is one lookup of `packages/store/src/db.ts`, as select.ts makes it:
//!    - [`SelectStep::Look`]: `d.lookUp(ids)`, then `d.objects` of the commits and tags found;
//!      each id answered with its body, [`Found::Unread`] of its type for a tree or a blob,
//!      [`Found::Missing`] for one not found.
//!    - [`SelectStep::Expand`]: `d.ancestors(ids)`, the whole list in one query, whose rows
//!      are handed in with [`Select::page`].
//!    - [`SelectStep::Commits`]: `d.eachOfType(ids, "commit")`, each id answered with the
//!      body yielded or [`Found::Missing`].
//!    - [`SelectStep::Trees`]: `d.eachObject(ids)`, each id answered with the body of a tree
//!      yielded, [`Found::Unread`] of a blob found, or [`Found::Missing`].
//!    - [`SelectStep::TagRefs`]: `d.refPages("refs/tags/")`, each page's ids handed in with
//!      [`Select::page`], the last as [`Page::Last`].
//!    - [`SelectStep::Tags`]: `d.eachOfType(ids, "tag")`, each id answered with the body
//!      yielded or [`Found::Missing`].
//! 3. Takes [`Select::selected`] (and [`Select::known`], to compare), then [`Select::plan`].
//!
//! Where an ask's answers come in the order `d.objects` yields them, [`Select::selected`] is
//! select.ts's `oids` in its order: a level of trees is made in the order its trees are
//! answered, as `walkTrees` makes it in the order they are yielded. A round of commits is
//! processed in the round's order whatever the order of its answers, as `walkCommits` does.
//!
//! Where it differs from select.ts, it refuses or sends more, and only on stored data a push
//! would have refused, but for the first:
//!
//! - include-tag's levels are handed out each id once, where `followTags` puts an id in a
//!   level once for each tag that names it: the same rows are read, charged once each but where
//!   the TypeScript's copies fall in two batches of 400.
//! - A commit with no tree line, or a parent line that is not an id in hex, is
//!   [`WalkError::BadCommit`], where `parseCommit` takes the text for an id no object has (and
//!   sends the commit without its tree). A tag of the wants' walk whose `object` line cannot be
//!   read is [`WalkError::BadTag`], where the TypeScript sends the tag and nothing below it.
//! - An object the wants reach that is not stored is [`WalkError::Absent`], where the
//!   TypeScript leaves out a commit or tag (and what is below it), and lists a tree whose pack
//!   then fails to be written.
//! - A tree to be known answered as a commit or a tag is passed over, where the TypeScript reads
//!   its body as a tree's and, for all but the oddest bodies, fails. A tree to be sent answered
//!   so is [`WalkError::Partial`].
//! - A directory is told by its mode's type bits (`040000` too), where `walkTrees` follows
//!   `40000` alone and sends the others as blobs, as `walk::names` reads trees for every walk.
//! - Ids are read in hex of either case, as git reads them.
//! - Committer times are compared as `u64`s, where the TypeScript compares doubles: two times
//!   past 2^53 seconds that differ may be equal there. Below, as `timeOf` reads it but for
//!   what fsck refuses (see [`time_of`]).
//!
//! Any error of [`Select::step`], [`Select::answer`] or [`Select::page`] breaks the walk for
//! good: every later call is [`WalkError::Broken`], and nothing is said of what was selected.

use super::names::{self, How, Name};
use super::plan::Plan;
use super::{Budget, Found, IdMap, Limits, Read, Scope, WalkError, idmap};
use crate::object::{self, Link, ObjectError, ObjectId, ObjectType};

/// The most levels of tags of tags include-tag reads, as `MAX_PEEL` in
/// `packages/store/src/files.ts`.
const MAX_PEEL: usize = 100;

/// The slot of an id with no record.
const NO_SLOT: u32 = u32::MAX;

/// A selection of what a fetch sends. It owns everything it holds; bodies handed in are read
/// during the call and not kept.
pub struct Select {
    phase: Phase,
    include_tag: bool,
    /// Every id met, numbered in the order met: its rank, by which `table` keeps what is known
    /// of it.
    ids: IdMap,
    table: Table,
    /// The commits read, each at the slot `table` gives its rank, and their parents, in a run
    /// for each commit.
    commits: Vec<CommitRecord>,
    parents: Vec<ObjectId>,
    /// The object each tag read names, at the slot `table` gives its rank.
    targets: Vec<ObjectId>,
    /// The commit walk: what each history's next round starts from, the rounds, and the ids
    /// the wants' walk met, in the order met.
    want_next: Vec<ObjectId>,
    have_next: Vec<ObjectId>,
    want_round: Vec<ObjectId>,
    have_round: Vec<ObjectId>,
    met: Vec<ObjectId>,
    /// Whether any commit is had: never, in a clone.
    any_had: bool,
    wants: WantsWalk,
    /// Marking commits had, depth first.
    stack: Vec<ObjectId>,
    /// What is handed out: a round's unread commits, or a level of trees or tags, in order;
    /// how many of it are handed out, and how many of those are not answered yet.
    level: Vec<ObjectId>,
    handed: usize,
    out: usize,
    /// The next level, as the answers make it; or the pages of an expansion.
    next: Vec<ObjectId>,
    /// The trees to send from: each sent commit's and each tree the wants' walk met.
    roots: Vec<ObjectId>,
    /// What is sent, in order.
    list: Vec<ObjectId>,
    /// include-tag: the tags read from the tag refs, in the order read, and how many levels of
    /// them.
    tagged: Vec<ObjectId>,
    tag_levels: usize,
    /// What the last tree read names, and its ids alone.
    names: Vec<Name>,
    named: Vec<ObjectId>,
    work: u64,
}

/// Where a selection is.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Phase {
    /// A round of the two histories: its unread commits handed out to be looked up.
    Round,
    /// A clone's round: its unread ids to be expanded through the parents index, handed out
    /// once `asked`, and the pages of the answer taken into `next`.
    Expand { asked: bool },
    /// The border's unread commits handed out, for their trees.
    Border,
    /// The trees the client has, a level at a time.
    Known,
    /// The trees to send, a level at a time.
    Sent,
    /// include-tag: the tag refs' tips, asked for once `asked`, and taken a page at a time.
    TagRefs { asked: bool },
    /// include-tag: a level of tags.
    Tags,
    /// The selection is made.
    Done,
    /// A call failed: nothing more is done, and nothing is said of what was selected.
    Broken,
}

/// Whether the wants' walk has ended, and the committer time of the oldest commit to be sent
/// then: none where nothing is.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum WantsWalk {
    Going,
    Ended { oldest: Option<u64> },
}

/// A commit read: its tree, its committer time and where its parents are in `parents`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct CommitRecord {
    tree: ObjectId,
    time: u64,
    parents_at: u32,
    parent_count: u32,
}

/// What a step hands out, before it is borrowed from the level.
enum Next {
    Range(usize, usize),
    Expand,
    TagRefs,
    Wait,
    Done,
}

/// What a selection needs next. It borrows from the selection until it is next called. Each
/// kind of ask is one kind of lookup of select.ts, so that a driver can make the TypeScript's
/// queries in the TypeScript's order (the module's doc says which).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SelectStep<'a> {
    /// Commits and tags to read, and the types of the rest: `d.lookUp`, then `d.objects` of
    /// the commits and tags found. Each id is answered once ([`Select::answer`]).
    Look(&'a [ObjectId]),
    /// A clone's ids to expand through the parents index, `d.ancestors`: the whole list, as
    /// the TypeScript sends it in one query. The rows are handed in with [`Select::page`].
    Expand(&'a [ObjectId]),
    /// Commits the client has whose trees are wanted: `d.eachOfType(ids, "commit")`. Each id
    /// is answered once.
    Commits(&'a [ObjectId]),
    /// Trees to read: `d.eachObject`. Each id is answered once.
    Trees(&'a [ObjectId]),
    /// include-tag: the tag refs, `d.refPages("refs/tags/")`, their ids handed in with
    /// [`Select::page`], a page at a time.
    TagRefs,
    /// include-tag: tags to read, `d.eachOfType(ids, "tag")`. Each id is answered once.
    Tags(&'a [ObjectId]),
    /// Every id the selection can hand out now is out: it can go no further until more are
    /// answered (or, after [`SelectStep::Expand`] and [`SelectStep::TagRefs`], until the last
    /// page).
    Wait,
    /// The selection is made.
    Done,
}

/// A page of the ids answering [`SelectStep::Expand`] (the rows of `d.ancestors`, in their
/// order) or [`SelectStep::TagRefs`] (the tag refs' ids, in the refs' order): more to come, or
/// the last, which may be empty. It borrows the ids for the call alone.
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
            ids: IdMap::new(limits),
            table: Table {
                flags: Vec::new(),
                slots: Vec::new(),
            },
            commits: Vec::new(),
            parents: Vec::new(),
            targets: Vec::new(),
            want_next: Vec::new(),
            have_next: Vec::new(),
            want_round: Vec::new(),
            have_round: Vec::new(),
            met: Vec::new(),
            any_had: false,
            wants: WantsWalk::Going,
            stack: Vec::new(),
            level: Vec::new(),
            handed: 0,
            out: 0,
            next: Vec::new(),
            roots: Vec::new(),
            list: Vec::new(),
            tagged: Vec::new(),
            tag_levels: 0,
            names: Vec::new(),
            named: Vec::new(),
            work: 0,
        };

        select.meet(wants)?;
        select.meet(common)?;
        select.count(wants.len())?;
        select.count(common.len())?;
        select
            .ids
            .budget()
            .reserve(&mut select.want_next, wants.len())?;
        select.want_next.extend_from_slice(wants);

        for &c in common {
            select.mark_had(c)?;
        }

        select.begin_round()?;

        Ok(select)
    }

    /// What the selection needs next: at most `max_ids` ids (at least one) to look up of the
    /// kind the step says, the whole of a clone's round to expand, the tag refs, to wait for
    /// answers, or nothing more.
    ///
    /// # Errors
    ///
    /// [`WalkError::Broken`] after an error; [`WalkError::Absent`] for an object the wants
    /// reach that the answers found missing, which it finds as it ends a round;
    /// [`WalkError::TooLarge`] or [`WalkError::OutOfMemory`] if what it goes on to cannot be
    /// held. Any of them breaks the walk.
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
            Next::Range(start, end) => {
                let Some(ids) = self.level.get(start..end) else {
                    self.phase = Phase::Broken;
                    return Err(WalkError::Invariant("a level handed out past its end"));
                };

                match self.phase {
                    Phase::Round => Ok(SelectStep::Look(ids)),
                    Phase::Border => Ok(SelectStep::Commits(ids)),
                    Phase::Known | Phase::Sent => Ok(SelectStep::Trees(ids)),
                    Phase::Tags => Ok(SelectStep::Tags(ids)),
                    Phase::Expand { .. } | Phase::TagRefs { .. } | Phase::Done | Phase::Broken => {
                        self.phase = Phase::Broken;
                        Err(WalkError::Invariant("ids handed out where none are"))
                    }
                }
            }
        }
    }

    /// Takes the caller's answer for `id`, one the selection handed out and has not had an
    /// answer for. A body is read now.
    ///
    /// # Errors
    ///
    /// [`WalkError::Unasked`] for an id not handed out, or answered already;
    /// [`WalkError::Partial`] for an answer the selection cannot go on from (a budget spent, an
    /// object known whole, a commit or tag not read, a tree to send that is something else, or
    /// a body of another type than an earlier answer gave the id); [`WalkError::Absent`] for a
    /// tree to send that is missing; [`WalkError::BadCommit`], [`WalkError::BadTree`] or
    /// [`WalkError::BadTag`] for a body that cannot be read; [`WalkError::TooLarge`] or
    /// [`WalkError::OutOfMemory`] if what it names cannot be held. Any of them breaks the walk,
    /// and after one every answer is [`WalkError::Broken`].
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
    /// [`WalkError::UnaskedPage`] where neither was asked for and not yet answered with its
    /// last page; [`WalkError::TooLarge`] or [`WalkError::OutOfMemory`] if the ids cannot be
    /// held. Any error breaks the walk.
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

        Ok(&self.list)
    }

    /// The trees and blobs the client has, as far as the selection looked (those in the trees
    /// of the border's commits), in the order of the ids: what a thin pack's deltas may use as
    /// bases.
    ///
    /// # Errors
    ///
    /// As [`Select::selected`].
    pub fn known(&self) -> Result<Known<'_>, WalkError> {
        self.check_finished()?;

        Ok(Known {
            ids: self.ids.iter(),
            flags: &self.table.flags,
        })
    }

    /// The plan of the pack of what was selected: a thin pack's where `thin`, whose deltas
    /// may have bases in [`Select::known`]. It takes over the ids, and frees everything else
    /// the selection held.
    ///
    /// # Errors
    ///
    /// As [`Select::selected`] (the selection is lost with it); [`WalkError::TooLarge`] if the
    /// plan cannot number what is sent.
    pub fn plan(self, thin: bool) -> Result<Plan, WalkError> {
        self.check_finished()?;

        let work = self.work;
        let Self {
            mut ids,
            table: Table { flags, mut slots },
            commits,
            parents,
            targets,
            want_next,
            have_next,
            want_round,
            have_round,
            met,
            stack,
            level,
            next,
            roots,
            list,
            tagged,
            names,
            named,
            ..
        } = self;
        let budget = ids.budget();

        budget.free(commits)?;
        budget.free(parents)?;
        budget.free(targets)?;

        for v in [
            want_next, have_next, want_round, have_round, met, stack, level, next, roots, tagged,
            named,
        ] {
            budget.free(v)?;
        }

        budget.free(names)?;

        // The slots become each id's place in what is sent, or whether the client has it.
        for (slot, &f) in slots.iter_mut().zip(&flags) {
            *slot = if f & KNOWN == 0 {
                super::plan::NOT_SENT
            } else {
                super::plan::KNOWN_ONLY
            };
        }

        budget.free(flags)?;

        for (at, id) in list.iter().enumerate() {
            let place = u32::try_from(at)
                .ok()
                .filter(|&p| p < super::plan::KNOWN_ONLY)
                .ok_or(WalkError::TooLarge {
                    max: ids.budget().max(),
                })?;
            let rank = rank_of(&ids, id)?;

            *slots
                .get_mut(index(rank)?)
                .ok_or(WalkError::Invariant("a rank with no slot"))? = place;
        }

        Plan::new(ids, slots, list, thin, work)
    }

    /// The work done: ids taken, answers taken and names read, commits marked had and tags
    /// peeled. It grows with the objects and the names in the graph, not with the paths
    /// through it.
    pub fn work(&self) -> u64 {
        self.work
    }

    /// The bytes the selection holds, as counted against its limit. For a binding to tell its
    /// host's collector.
    pub fn bytes(&self) -> usize {
        self.ids.bytes()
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

    /// Breaks the walk if `r` is an error, and returns it.
    fn broken_by<T>(&mut self, r: Result<T, WalkError>) -> Result<T, WalkError> {
        if r.is_err() {
            self.phase = Phase::Broken;
        }

        r
    }

    /// The step's work. Each turn of the loop hands something out or ends a round or a level,
    /// and a selection has as many rounds and levels as its graph is deep.
    fn advance(&mut self, max_ids: usize) -> Result<Next, WalkError> {
        loop {
            match self.phase {
                Phase::Broken => return Err(WalkError::Broken),
                Phase::Done => return Ok(Next::Done),
                Phase::Expand { asked: false } => {
                    self.phase = Phase::Expand { asked: true };
                    self.count(self.level.len())?;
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

                    if self.out > 0 {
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
            let rank = rank_of(&self.ids, id)?;

            self.table.set(rank, OUT)?;
        }

        self.handed = end;
        self.out = self.out.checked_add(count).ok_or(broken)?;
        self.count(count)?;

        Ok(Next::Range(start, end))
    }

    /// Every id of the level is answered: the next round or level, or the next phase.
    fn level_done(&mut self) -> Result<(), WalkError> {
        match self.phase {
            Phase::Round => self.finish_round(),
            Phase::Border => self.begin_known(),
            Phase::Known if self.next.is_empty() => self.begin_sent(),
            Phase::Sent if self.next.is_empty() => {
                self.level.clear();
                self.handed = 0;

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
                self.handed = 0;
                Ok(())
            }
            Phase::Tags => self.next_tags(),
            Phase::Expand { .. } | Phase::TagRefs { .. } | Phase::Done | Phase::Broken => {
                Err(WalkError::Invariant("a level ended where there is none"))
            }
        }
    }

    /// The start of a round, as `walkCommits`'s loop starts one: the wants' ids not had nor
    /// met yet, each once; the client's, unless the wants' walk has ended with nothing to send;
    /// and of both, the ids not read yet, which the round reads (expanded first, in a clone).
    fn begin_round(&mut self) -> Result<(), WalkError> {
        let want_next = std::mem::take(&mut self.want_next);
        let mut want_round = std::mem::take(&mut self.want_round);

        want_round.clear();
        self.ids
            .budget()
            .reserve(&mut want_round, want_next.len())?;
        self.once(&want_next, HAD | MET, &mut want_round)?;
        self.want_next = want_next;
        self.want_next.clear();
        self.want_round = want_round;

        if self.want_round.is_empty() && self.wants == WantsWalk::Going {
            self.wants = WantsWalk::Ended {
                oldest: self.oldest_sent()?,
            };
        }

        self.have_round.clear();

        match self.wants {
            WantsWalk::Ended { oldest: None } => {}
            WantsWalk::Going | WantsWalk::Ended { oldest: Some(_) } => {
                std::mem::swap(&mut self.have_round, &mut self.have_next);
            }
        }

        self.have_next.clear();

        if self.want_round.is_empty() && self.have_round.is_empty() {
            return self.end_walk();
        }

        let both = self
            .have_round
            .len()
            .checked_add(self.want_round.len())
            .ok_or(WalkError::Invariant("a round past the address space"))?;
        let have_round = std::mem::take(&mut self.have_round);
        let want_round = std::mem::take(&mut self.want_round);
        let mut level = std::mem::take(&mut self.level);

        level.clear();
        self.ids.budget().reserve(&mut level, both)?;

        let unread = self
            .once(&have_round, COMMIT_READ, &mut level)
            .and_then(|()| self.once(&want_round, COMMIT_READ, &mut level));

        self.have_round = have_round;
        self.want_round = want_round;
        self.level = level;
        unread?;
        self.handed = 0;
        self.next.clear();
        self.phase = if !self.any_had && !self.level.is_empty() {
            Phase::Expand { asked: false }
        } else {
            Phase::Round
        };

        Ok(())
    }

    /// The end of a round, as `walkCommits` ends one: the cutoff, then the client's commits'
    /// parents marked had, then the wants' ids met, and the next round.
    fn finish_round(&mut self) -> Result<(), WalkError> {
        // Only the client's walk is left, and it is now older than anything to be sent: an
        // older commit cannot reach a newer one unless the times lie, and stopping only leaves
        // fewer commits had, which sends more.
        if let WantsWalk::Ended {
            oldest: Some(bound),
        } = self.wants
        {
            let mut older = true;

            for c in &self.have_round {
                if self.time(c)? >= bound {
                    older = false;
                    break;
                }
            }

            if older {
                return self.end_walk();
            }
        }

        // The client's side first, so a commit both walks reached this round counts as had.
        for at in 0..self.have_round.len() {
            let c = *self
                .have_round
                .get(at)
                .ok_or(WalkError::Invariant("a round shorter than it was"))?;

            for p in 0..self.parent_count(&c)? {
                let parent = self.parent(&c, p)?;

                self.mark_had(parent)?;
            }
        }

        self.want_next.clear();

        for at in 0..self.want_round.len() {
            let o = *self
                .want_round
                .get(at)
                .ok_or(WalkError::Invariant("a round shorter than it was"))?;
            let rank = rank_of(&self.ids, &o)?;
            let flags = self.table.flags(rank)?;

            if flags & HAD != 0 {
                continue;
            }

            let kind = if flags & COMMIT_READ != 0 {
                ObjectType::Commit
            } else {
                // Looked up this round or an earlier one and found nowhere: what is below it
                // cannot be sent.
                kind_of(flags).ok_or(WalkError::Absent { id: o })?
            };

            self.table.set(rank, MET)?;
            self.ids.budget().reserve(&mut self.met, 1)?;
            self.met.push(o);
            self.count(1)?;

            match kind {
                ObjectType::Commit => {
                    let count = self.parent_count(&o)?;

                    self.ids.budget().reserve(&mut self.want_next, count)?;

                    for p in 0..count {
                        let parent = self.parent(&o, p)?;

                        self.want_next.push(parent);
                    }
                }
                ObjectType::Tag => {
                    let target = self.target(rank)?;

                    self.ids.budget().reserve(&mut self.want_next, 1)?;
                    self.want_next.push(target);
                }
                ObjectType::Tree | ObjectType::Blob => {}
            }
        }

        self.begin_round()
    }

    /// Marks `oid` had, and what it reaches through the commits read: depth first, the last
    /// parent first, as `markHad`'s stack pops them. A commit not read yet goes to the
    /// client's next round. Each commit is marked once, so the work is the commits and their
    /// parent lines.
    fn mark_had(&mut self, oid: ObjectId) -> Result<(), WalkError> {
        self.stack.clear();
        self.ids.budget().reserve(&mut self.stack, 1)?;
        self.stack.push(oid);

        while let Some(c) = self.stack.pop() {
            self.count(1)?;

            let rank = rank_of(&self.ids, &c)?;
            let flags = self.table.flags(rank)?;

            if flags & HAD != 0 {
                continue;
            }

            self.table.set(rank, HAD)?;
            self.any_had = true;

            if flags & COMMIT_READ == 0 {
                self.ids.budget().reserve(&mut self.have_next, 1)?;
                self.have_next.push(c);
                continue;
            }

            let count = self.parent_count(&c)?;

            self.ids.budget().reserve(&mut self.stack, count)?;

            for p in 0..count {
                let parent = self.parent(&c, p)?;

                self.stack.push(parent);
            }
        }

        Ok(())
    }

    /// The committer time of the oldest commit the wants reached that is not had; none for
    /// none.
    fn oldest_sent(&mut self) -> Result<Option<u64>, WalkError> {
        let mut oldest: Option<u64> = None;

        for o in &self.met {
            let rank = rank_of(&self.ids, o)?;

            if self.table.flags(rank)? & (COMMIT_READ | HAD) == COMMIT_READ {
                let time = self.time(o)?;

                oldest = Some(oldest.map_or(time, |t| t.min(time)));
            }
        }

        let met = self.met.len();

        self.count(met)?;

        Ok(oldest)
    }

    /// The commit walk is over: what the wants' walk met and the client lacks is sent, and the
    /// trees to send from and the border are found, as `selectObjects` finds them.
    fn end_walk(&mut self) -> Result<(), WalkError> {
        let met = std::mem::take(&mut self.met);
        let found = self.take_met(&met);

        self.met = met;
        found?;

        // The border's trees: those of the commits read, then of the rest as they are read.
        let border = std::mem::take(&mut self.have_round);
        let split = self.split_border(&border);

        self.have_round = border;
        split?;

        let budget = self.ids.budget();

        for v in [
            &mut self.want_next,
            &mut self.have_next,
            &mut self.want_round,
            &mut self.have_round,
            &mut self.met,
            &mut self.stack,
        ] {
            budget.free(std::mem::take(v))?;
        }

        budget.free(std::mem::take(&mut self.commits))?;
        budget.free(std::mem::take(&mut self.parents))?;
        self.count(self.level.len())?;
        self.handed = 0;
        self.phase = Phase::Border;

        Ok(())
    }

    /// Sends each id met that is not had, and finds the trees to send from (a sent commit's,
    /// a tree met), and the border: the had parents of the commits sent, into `have_round`,
    /// each once.
    fn take_met(&mut self, met: &[ObjectId]) -> Result<(), WalkError> {
        self.have_round.clear();
        self.roots.clear();

        for o in met {
            let rank = rank_of(&self.ids, o)?;
            let flags = self.table.flags(rank)?;

            if flags & HAD != 0 {
                continue;
            }

            if flags & COMMIT_READ == 0 && kind_of(flags) == Some(ObjectType::Tree) {
                self.ids.budget().reserve(&mut self.roots, 1)?;
                self.roots.push(*o);
                continue;
            }

            self.send(*o, rank)?;

            if flags & COMMIT_READ == 0 {
                continue;
            }

            let tree = self.record(rank)?.tree;

            self.ids.budget().reserve(&mut self.roots, 1)?;
            self.roots.push(tree);

            for p in 0..self.parent_count(o)? {
                let parent = self.parent(o, p)?;
                let rank = rank_of(&self.ids, &parent)?;
                let flags = self.table.flags(rank)?;

                if flags & (HAD | BORDER) == HAD {
                    self.table.set(rank, BORDER)?;
                    self.ids.budget().reserve(&mut self.have_round, 1)?;
                    self.have_round.push(parent);
                }
            }
        }

        let met = met.len();

        self.count(met)
    }

    /// The trees of the border's commits read into `next`, in the border's order, and the
    /// rest of the border into `level`, to be read.
    fn split_border(&mut self, border: &[ObjectId]) -> Result<(), WalkError> {
        self.level.clear();
        self.next.clear();

        for c in border {
            let rank = rank_of(&self.ids, c)?;

            if self.table.flags(rank)? & COMMIT_READ == 0 {
                self.ids.budget().reserve(&mut self.level, 1)?;
                self.level.push(*c);
            } else {
                let tree = self.record(rank)?.tree;

                self.ids.budget().reserve(&mut self.next, 1)?;
                self.next.push(tree);
            }
        }

        Ok(())
    }

    /// The border's trees are all found: the walk of what the client has begins with each
    /// once.
    fn begin_known(&mut self) -> Result<(), WalkError> {
        let trees = std::mem::take(&mut self.next);
        let begun = self.meet(&trees).and_then(|()| {
            self.level.clear();
            self.ids.budget().reserve(&mut self.level, trees.len())?;

            for t in &trees {
                let rank = rank_of(&self.ids, t)?;

                if self.table.flags(rank)? & KNOWN == 0 {
                    self.table.set(rank, KNOWN)?;
                    self.level.push(*t);
                }
            }

            Ok(())
        });

        self.next = trees;
        self.next.clear();
        begun?;
        self.handed = 0;
        self.phase = Phase::Known;

        Ok(())
    }

    /// What the client has is found: the walk of what is sent begins with each tree to send
    /// from that the client lacks, once.
    fn begin_sent(&mut self) -> Result<(), WalkError> {
        let roots = std::mem::take(&mut self.roots);
        let begun = self.meet(&roots).and_then(|()| {
            self.level.clear();
            self.ids.budget().reserve(&mut self.level, roots.len())?;

            for t in &roots {
                let rank = rank_of(&self.ids, t)?;

                if self.table.flags(rank)? & (KNOWN | SENT) == 0 {
                    self.send(*t, rank)?;
                    self.level.push(*t);
                }
            }

            Ok(())
        });

        self.ids.budget().free(roots)?;
        begun?;
        self.next.clear();
        self.handed = 0;
        self.phase = Phase::Sent;

        Ok(())
    }

    /// A level of tags is read: the next is what they name that is not a tag read, each once,
    /// unless 100 levels are read. Then the tags whose chains end at an object sent are sent.
    fn next_tags(&mut self) -> Result<(), WalkError> {
        self.tag_levels = self
            .tag_levels
            .checked_add(1)
            .ok_or(WalkError::Invariant("levels past a usize"))?;

        let next = std::mem::take(&mut self.next);
        let mut level = std::mem::take(&mut self.level);

        level.clear();

        let made = self
            .ids
            .budget()
            .reserve(&mut level, next.len())
            .and_then(|()| self.once(&next, TAGGED, &mut level));

        self.next = next;
        self.next.clear();
        self.level = level;
        made?;
        self.handed = 0;

        if self.level.is_empty() || self.tag_levels >= MAX_PEEL {
            self.level.clear();
            return self.finish_tags();
        }

        Ok(())
    }

    /// include-tag's choice, as `followTags` makes it: each tag read, in the order read, whose
    /// chain ends within `MAX_PEEL` links at an object sent, and that is not sent itself.
    /// Only a tag is added, and only one whose chain ends at what is not a tag read, so what
    /// is added changes no later tag's choice.
    fn finish_tags(&mut self) -> Result<(), WalkError> {
        for at in 0..self.tagged.len() {
            let tag = *self
                .tagged
                .get(at)
                .ok_or(WalkError::Invariant("tags fewer than they were"))?;
            let Some(end) = self.peeled(tag)? else {
                continue;
            };
            let sent = |s: &Self, id: &ObjectId| -> Result<bool, WalkError> {
                Ok(s.table.flags(rank_of(&s.ids, id)?)? & SENT != 0)
            };

            if sent(self, &end)? && !sent(self, &tag)? {
                let rank = rank_of(&self.ids, &tag)?;

                self.send(tag, rank)?;
            }
        }

        self.finish()
    }

    /// The selection is made: what only the walks needed is freed, and what is kept is the ids,
    /// the table and what is sent.
    fn finish(&mut self) -> Result<(), WalkError> {
        let budget = self.ids.budget();

        for v in [
            &mut self.level,
            &mut self.next,
            &mut self.tagged,
            &mut self.named,
        ] {
            budget.free(std::mem::take(v))?;
        }

        budget.free(std::mem::take(&mut self.targets))?;
        budget.free(std::mem::take(&mut self.names))?;
        self.phase = Phase::Done;

        Ok(())
    }

    /// Where the chain of `tag` ends: the first object that is not a tag read; none past
    /// `MAX_PEEL` links.
    fn peeled(&mut self, tag: ObjectId) -> Result<Option<ObjectId>, WalkError> {
        let mut at = tag;

        for _ in 0..MAX_PEEL {
            self.count(1)?;

            let rank = rank_of(&self.ids, &at)?;

            if self.table.flags(rank)? & TAGGED == 0 {
                return Ok(Some(at));
            }

            at = self.target(rank)?;
        }

        let rank = rank_of(&self.ids, &at)?;

        Ok((self.table.flags(rank)? & TAGGED == 0).then_some(at))
    }

    /// The answer's work.
    fn take(&mut self, id: ObjectId, found: Found<'_>) -> Result<(), WalkError> {
        let unasked = WalkError::Unasked { id };
        let rank = self.ids.get(&id).ok_or(unasked)?;

        if self.table.flags(rank)? & OUT == 0 {
            return Err(unasked);
        }

        self.table.unset(rank, OUT)?;
        self.out = self
            .out
            .checked_sub(1)
            .ok_or(WalkError::Invariant("more answers than ids out"))?;
        self.count(1)?;

        // No walk here has a soft stop, nor stops at an object known whole.
        let body = match found {
            Found::Spent | Found::Whole(_) => return Err(WalkError::Partial { id }),
            Found::Missing => None,
            Found::Unread(kind) => Some((None, kind)),
            Found::Body(read, body) => Some((Some(body), read_kind(read))),
        };

        match (self.phase, body) {
            (Phase::Round, None) => Ok(()),
            (Phase::Round, Some((_, kind @ (ObjectType::Tree | ObjectType::Blob)))) => {
                self.table.set_kind(rank, kind)
            }
            (Phase::Round, Some((Some(body), ObjectType::Commit))) => {
                self.read_commit(id, rank, body)
            }
            (Phase::Round, Some((Some(body), ObjectType::Tag))) => self.read_tag(id, rank, body),
            (Phase::Round, Some((None, ObjectType::Commit | ObjectType::Tag))) => {
                Err(WalkError::Partial { id })
            }
            (Phase::Border, Some((Some(body), ObjectType::Commit))) => {
                let tree = tree_of(id, body)?;

                self.ids.budget().reserve(&mut self.next, 1)?;
                self.next.push(tree);

                Ok(())
            }
            // Not a commit, or not read: nothing is known of it, which sends more.
            (Phase::Border, None | Some(_)) => Ok(()),
            (Phase::Known, Some((Some(body), ObjectType::Tree))) => self.read_tree(id, body, false),
            // Not a tree, or missing: nothing is known below it, which sends more.
            (Phase::Known, None | Some(_)) => Ok(()),
            (Phase::Sent, Some((Some(body), ObjectType::Tree))) => self.read_tree(id, body, true),
            (Phase::Sent, None) => Err(WalkError::Absent { id }),
            (Phase::Sent, Some(_)) => Err(WalkError::Partial { id }),
            (Phase::Tags, Some((Some(body), ObjectType::Tag))) => {
                self.read_followed(id, rank, body)
            }
            // Only a tag's body is asked for: anything else ends no chain here.
            (Phase::Tags, None | Some(_)) => Ok(()),
            (
                Phase::Expand { .. } | Phase::TagRefs { .. } | Phase::Done | Phase::Broken,
                None | Some(_),
            ) => Err(WalkError::Invariant("an id out where none is handed out")),
        }
    }

    /// Reads the commit `id` of the commit walk: its tree, its parents and its committer time.
    fn read_commit(&mut self, id: ObjectId, rank: u32, body: &[u8]) -> Result<(), WalkError> {
        let flags = self.table.flags(rank)?;

        if flags & TAG_READ != 0 {
            return Err(WalkError::Partial { id });
        }

        if flags & COMMIT_READ != 0 {
            return Ok(());
        }

        let at = self.parents.len();
        let mut links = object::links(body);
        let tree = match links.next() {
            Some(Ok(Link::Tree(tree))) => tree,
            Some(Err(error)) => return Err(WalkError::BadCommit { id, error }),
            // No tree line, which git refuses ("bogus commit object"): the commit cannot be
            // sent with its files.
            Some(Ok(Link::Parent(_))) | None => {
                return Err(WalkError::BadCommit {
                    id,
                    error: ObjectError::BadCommit { offset: 0 },
                });
            }
        };

        for link in &mut links {
            match link.map_err(|error| WalkError::BadCommit { id, error })? {
                Link::Parent(p) => {
                    self.ids.budget().reserve(&mut self.parents, 1)?;
                    self.parents.push(p);
                }
                Link::Tree(_) => return Err(WalkError::Invariant("a second tree line")),
            }
        }

        let (line, rest) = links.rest();
        let time = committer(line, rest).map_or(0, time_of);
        let parents = self
            .parents
            .get(at..)
            .ok_or(WalkError::Invariant("parents shorter than they were"))?;
        let parent_count = parents.len();

        self.ids.insert(parents)?;
        self.table.grow(self.ids.budget_and_len())?;

        let record = CommitRecord {
            tree,
            time,
            parents_at: u32::try_from(at).map_err(|_| self.too_large())?,
            parent_count: u32::try_from(parent_count).map_err(|_| self.too_large())?,
        };
        let slot = u32::try_from(self.commits.len())
            .ok()
            .filter(|&s| s != NO_SLOT)
            .ok_or(self.too_large())?;

        self.ids.budget().reserve(&mut self.commits, 1)?;
        self.commits.push(record);
        self.table.set_slot(rank, slot)?;
        self.table.set(rank, COMMIT_READ)?;
        self.table.set_kind(rank, ObjectType::Commit)?;
        self.count(parent_count)
    }

    /// Reads the tag `id` of the commit walk: the object it names, which the wants' walk goes
    /// to. A tag whose `object` line cannot be read is refused: what is below it would go
    /// unsent.
    fn read_tag(&mut self, id: ObjectId, rank: u32, body: &[u8]) -> Result<(), WalkError> {
        let tag = object::parse_tag(body).ok_or(WalkError::BadTag { id })?;

        self.record_target(id, rank, tag.object)
    }

    /// Reads a tag include-tag reached: the first time, it is a link of a chain, and what it
    /// names goes into the next level. One whose `object` line cannot be read ends no chain,
    /// as `followTags` passes over it.
    fn read_followed(&mut self, id: ObjectId, rank: u32, body: &[u8]) -> Result<(), WalkError> {
        let Some(tag) = object::parse_tag(body) else {
            return Ok(());
        };

        if self.table.flags(rank)? & TAGGED != 0 {
            return Ok(());
        }

        self.record_target(id, rank, tag.object)?;
        self.table.set(rank, TAGGED)?;
        self.ids.budget().reserve(&mut self.tagged, 1)?;
        self.tagged.push(id);
        self.ids.budget().reserve(&mut self.next, 1)?;
        self.next.push(tag.object);

        self.count(1)
    }

    /// Keeps what the tag `id` names.
    fn record_target(
        &mut self,
        id: ObjectId,
        rank: u32,
        target: ObjectId,
    ) -> Result<(), WalkError> {
        let flags = self.table.flags(rank)?;

        if flags & COMMIT_READ != 0 {
            return Err(WalkError::Partial { id });
        }

        self.meet(&[target])?;

        if flags & TAG_READ != 0 {
            let slot = self.table.slot(rank)?;

            *self
                .targets
                .get_mut(index(slot)?)
                .ok_or(WalkError::Invariant("a tag with no target"))? = target;

            return Ok(());
        }

        let slot = u32::try_from(self.targets.len())
            .ok()
            .filter(|&s| s != NO_SLOT)
            .ok_or(self.too_large())?;

        self.ids.budget().reserve(&mut self.targets, 1)?;
        self.targets.push(target);
        self.table.set_slot(rank, slot)?;
        self.table.set(rank, TAG_READ)?;
        self.table.set_kind(rank, ObjectType::Tag)?;
        self.count(1)
    }

    /// Reads the tree `id`: in the walk of what is sent (`send`), each entry the client lacks
    /// and that is not sent yet is sent; in the walk of what the client has, each is known. A
    /// directory newly sent or known is read in the next level. A gitlink names nothing.
    fn read_tree(&mut self, id: ObjectId, body: &[u8], send: bool) -> Result<(), WalkError> {
        names::names(
            id,
            Read::Tree,
            body,
            Scope::Everything,
            &mut self.names,
            self.ids.budget(),
        )?;
        self.count(self.names.len())?;
        self.named.clear();
        self.ids
            .budget()
            .reserve(&mut self.named, self.names.len())?;
        self.named.extend(self.names.iter().map(|n| n.id));

        let named = std::mem::take(&mut self.named);
        let met = self.meet(&named);

        self.named = named;
        met?;

        for at in 0..self.names.len() {
            let name = *self
                .names
                .get(at)
                .ok_or(WalkError::Invariant("names fewer than they were"))?;
            let rank = rank_of(&self.ids, &name.id)?;
            let flags = self.table.flags(rank)?;
            let fresh = if send {
                if flags & (KNOWN | SENT) == 0 {
                    self.send(name.id, rank)?;
                    true
                } else {
                    false
                }
            } else if flags & KNOWN == 0 {
                self.table.set(rank, KNOWN)?;
                true
            } else {
                false
            };

            match name.how {
                How::Ask if fresh => {
                    self.ids.budget().reserve(&mut self.next, 1)?;
                    self.next.push(name.id);
                }
                How::Ask | How::Meet => {}
            }
        }

        Ok(())
    }

    /// Takes a page of an expansion or of the tag refs.
    fn take_page(&mut self, page: Page<'_>) -> Result<(), WalkError> {
        let (ids, last) = match page {
            Page::More(ids) => (ids, false),
            Page::Last(ids) => (ids, true),
        };

        match self.phase {
            Phase::Expand { asked: true } => {
                self.meet(ids)?;
                self.count(ids.len())?;
                self.ids.budget().reserve(&mut self.next, ids.len())?;
                self.next.extend_from_slice(ids);

                if last {
                    // The round reads what the expansion names that is not read yet, each
                    // once, in the expansion's order.
                    let named = std::mem::take(&mut self.next);
                    let mut level = std::mem::take(&mut self.level);

                    level.clear();

                    let made = self
                        .ids
                        .budget()
                        .reserve(&mut level, named.len())
                        .and_then(|()| self.once(&named, COMMIT_READ, &mut level));

                    self.level = level;
                    made?;
                    // The pages may be a whole history: their room is not kept.
                    self.ids.budget().free(named)?;
                    self.handed = 0;
                    self.phase = Phase::Round;
                }

                Ok(())
            }
            Phase::TagRefs { asked: true } => {
                self.meet(ids)?;
                self.count(ids.len())?;
                self.ids.budget().reserve(&mut self.level, ids.len())?;

                for id in ids {
                    let rank = rank_of(&self.ids, id)?;

                    if self.table.flags(rank)? & TIP == 0 {
                        self.table.set(rank, TIP)?;
                        self.level.push(*id);
                    }
                }

                if last {
                    self.handed = 0;
                    self.next.clear();
                    self.phase = Phase::Tags;
                }

                Ok(())
            }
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

    /// Puts into `out` each id of `ids` that has none of `skip`'s flags, each once, in the
    /// order of `ids`. `out` has room for them all.
    fn once(
        &mut self,
        ids: &[ObjectId],
        skip: u16,
        out: &mut Vec<ObjectId>,
    ) -> Result<(), WalkError> {
        let start = out.len();

        for id in ids {
            let rank = rank_of(&self.ids, id)?;

            if self.table.flags(rank)? & (skip | MARK) == 0 {
                self.table.set(rank, MARK)?;
                out.push(*id);
            }
        }

        for id in out.get(start..).unwrap_or_default() {
            self.table.unset(rank_of(&self.ids, id)?, MARK)?;
        }

        self.count(ids.len())
    }

    /// Adds `id` (of rank `rank`) to what is sent.
    fn send(&mut self, id: ObjectId, rank: u32) -> Result<(), WalkError> {
        self.table.set(rank, SENT)?;
        self.ids.budget().reserve(&mut self.list, 1)?;
        self.list.push(id);

        Ok(())
    }

    /// Meets `ids`: each gets a rank and a place in the table.
    fn meet(&mut self, ids: &[ObjectId]) -> Result<(), WalkError> {
        self.ids.insert(ids)?;
        self.table.grow(self.ids.budget_and_len())
    }

    /// The record of the commit of rank `rank`.
    fn record(&self, rank: u32) -> Result<CommitRecord, WalkError> {
        let slot = self.table.slot(rank)?;

        self.commits
            .get(index(slot)?)
            .copied()
            .ok_or(WalkError::Invariant("a commit read with no record"))
    }

    /// How many parents the commit `c` has: none where it is not read.
    fn parent_count(&self, c: &ObjectId) -> Result<usize, WalkError> {
        let rank = rank_of(&self.ids, c)?;

        if self.table.flags(rank)? & COMMIT_READ == 0 {
            return Ok(0);
        }

        index(self.record(rank)?.parent_count)
    }

    /// The `p`th parent of the commit `c`, which is read.
    fn parent(&self, c: &ObjectId, p: usize) -> Result<ObjectId, WalkError> {
        let record = self.record(rank_of(&self.ids, c)?)?;
        let at = index(record.parents_at)?
            .checked_add(p)
            .ok_or(WalkError::Invariant("a parent past the address space"))?;

        self.parents
            .get(at)
            .copied()
            .ok_or(WalkError::Invariant("a parent past its commit's"))
    }

    /// The committer time of the commit `c`; 0 where it is not read, as `timeOf` gives a
    /// commit with none.
    fn time(&self, c: &ObjectId) -> Result<u64, WalkError> {
        let rank = rank_of(&self.ids, c)?;

        if self.table.flags(rank)? & COMMIT_READ == 0 {
            return Ok(0);
        }

        Ok(self.record(rank)?.time)
    }

    /// What the tag of rank `rank` names.
    fn target(&self, rank: u32) -> Result<ObjectId, WalkError> {
        let slot = self.table.slot(rank)?;

        self.targets
            .get(index(slot)?)
            .copied()
            .ok_or(WalkError::Invariant("a tag read with no target"))
    }

    fn too_large(&mut self) -> WalkError {
        WalkError::TooLarge {
            max: self.ids.budget().max(),
        }
    }

    fn count(&mut self, n: usize) -> Result<(), WalkError> {
        // One for each id or name handled: no walk handles 2^64.
        self.work = u64::try_from(n)
            .ok()
            .and_then(|n| self.work.checked_add(n))
            .ok_or(WalkError::Invariant("work past a u64"))?;

        Ok(())
    }
}

/// The trees and blobs a finished selection found the client has, in the order of the ids. It
/// borrows the selection (`'a`) and allocates nothing.
pub struct Known<'a> {
    ids: idmap::Iter<'a>,
    flags: &'a [u16],
}

impl Iterator for Known<'_> {
    type Item = ObjectId;

    fn next(&mut self) -> Option<ObjectId> {
        loop {
            let (id, rank) = self.ids.next()?;
            let known = usize::try_from(rank)
                .ok()
                .and_then(|r| self.flags.get(r))
                .is_some_and(|f| f & KNOWN != 0);

            if known {
                return Some(id);
            }
        }
    }
}

// What the table keeps of each id, in its flags. The low three bits are its type, as an
// answer gave it (0 for none yet).
const KIND: u16 = 0b111;
/// A commit read: its slot is its record's.
const COMMIT_READ: u16 = 1 << 3;
/// A tag read: its slot is its target's.
const TAG_READ: u16 = 1 << 4;
/// A common commit reaches it.
const HAD: u16 = 1 << 5;
/// The wants' walk met it.
const MET: u16 = 1 << 6;
/// It is sent.
const SENT: u16 = 1 << 7;
/// It is in the tree of a border commit: the client has it.
const KNOWN: u16 = 1 << 8;
/// It is a border commit.
const BORDER: u16 = 1 << 9;
/// Handed out and not answered.
const OUT: u16 = 1 << 10;
/// Put in a list being made: a list is made of each id once.
const MARK: u16 = 1 << 11;
/// A tag ref's id.
const TIP: u16 = 1 << 12;
/// A tag include-tag read, a link of a chain.
const TAGGED: u16 = 1 << 13;

/// What a selection keeps of each id, by rank: its flags, and a slot, the place of its record
/// where it has one. Six bytes an id.
struct Table {
    flags: Vec<u16>,
    slots: Vec<u32>,
}

impl Table {
    /// Room, no flags and no slot for every rank below `len`.
    fn grow(&mut self, (budget, len): (&mut Budget, usize)) -> Result<(), WalkError> {
        if let Some(more) = len.checked_sub(self.flags.len()).filter(|&m| m > 0) {
            budget.reserve(&mut self.flags, more)?;
            self.flags.resize(len, 0);
        }

        if let Some(more) = len.checked_sub(self.slots.len()).filter(|&m| m > 0) {
            budget.reserve(&mut self.slots, more)?;
            self.slots.resize(len, NO_SLOT);
        }

        Ok(())
    }

    fn flags(&self, rank: u32) -> Result<u16, WalkError> {
        self.flags
            .get(index(rank)?)
            .copied()
            .ok_or(WalkError::Invariant("a rank with no flags"))
    }

    fn flags_mut(&mut self, rank: u32) -> Result<&mut u16, WalkError> {
        self.flags
            .get_mut(index(rank)?)
            .ok_or(WalkError::Invariant("a rank with no flags"))
    }

    fn set(&mut self, rank: u32, flag: u16) -> Result<(), WalkError> {
        *self.flags_mut(rank)? |= flag;

        Ok(())
    }

    fn unset(&mut self, rank: u32, flag: u16) -> Result<(), WalkError> {
        *self.flags_mut(rank)? &= !flag;

        Ok(())
    }

    fn set_kind(&mut self, rank: u32, kind: ObjectType) -> Result<(), WalkError> {
        let flags = self.flags_mut(rank)?;

        *flags = (*flags & !KIND) | kind_bits(kind);

        Ok(())
    }

    fn slot(&self, rank: u32) -> Result<u32, WalkError> {
        self.slots
            .get(index(rank)?)
            .copied()
            .ok_or(WalkError::Invariant("a rank with no slot"))
    }

    fn set_slot(&mut self, rank: u32, slot: u32) -> Result<(), WalkError> {
        *self
            .slots
            .get_mut(index(rank)?)
            .ok_or(WalkError::Invariant("a rank with no slot"))? = slot;

        Ok(())
    }
}

impl IdMap {
    /// The budget and how many ids are held, together: what the table grows by.
    fn budget_and_len(&mut self) -> (&mut Budget, usize) {
        let len = self.len();

        (self.budget(), len)
    }
}

fn kind_bits(kind: ObjectType) -> u16 {
    match kind {
        ObjectType::Commit => 1,
        ObjectType::Tree => 2,
        ObjectType::Blob => 3,
        ObjectType::Tag => 4,
    }
}

/// The type an answer gave an id; none for none.
fn kind_of(flags: u16) -> Option<ObjectType> {
    match flags & KIND {
        1 => Some(ObjectType::Commit),
        2 => Some(ObjectType::Tree),
        3 => Some(ObjectType::Blob),
        4 => Some(ObjectType::Tag),
        _ => None,
    }
}

fn read_kind(read: Read) -> ObjectType {
    match read {
        Read::Commit => ObjectType::Commit,
        Read::Tree => ObjectType::Tree,
        Read::Tag => ObjectType::Tag,
    }
}

/// The rank of `id`, which the selection met.
fn rank_of(ids: &IdMap, id: &ObjectId) -> Result<u32, WalkError> {
    ids.get(id)
        .ok_or(WalkError::Invariant("an id met and not held"))
}

fn index(n: u32) -> Result<usize, WalkError> {
    usize::try_from(n).map_err(|_| WalkError::Invariant("a number past a usize"))
}

/// The tree of the commit `id`: its first line's.
fn tree_of(id: ObjectId, body: &[u8]) -> Result<ObjectId, WalkError> {
    match object::links(body).next() {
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
/// `Number(committer.split(" ").at(-2)) || 0` reads them where fsck lets a commit be stored
/// (digits; `badDate`, `zeroPaddedDate` and `badDateOverflow` refuse the rest): the field before
/// the last space-separated one. 0 where there is none (no committer line, one field), and where
/// it is empty or holds anything but the digits 0 to 9, as `Number` gives 0 or `NaN` for the
/// first and `||` makes `NaN` 0. A field of more digits than a `u64` holds is the largest `u64`,
/// later than any other, as `Number` reads it as a large number. Where the TypeScript reads
/// what fsck refuses differently (`-5`, `+5`, `1e3`, `0x10`, `Infinity` are numbers there, 0
/// here), only how far the client's walk goes changes: no committer time leaves out an object
/// (see the module's doc).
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

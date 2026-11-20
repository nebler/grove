//! Whether everything a ref's new target reaches is there and well formed, before the ref moves:
//! grove's first invariant (`docs/design.md`). It replaces the decision of `checkConnected` in
//! `packages/store/src/connected.ts` (`walkGraph`, `visit`, `settle` and `nameProblem`), and
//! gives each root the verdict that gives, in the same words.
//!
//! Each object a root reaches is checked as a push checks it ([`crate::fsck::check`]), and each
//! name in it is followed with the type the name says ([`names`](super::names)): a commit's tree
//! is a tree and its parents commits, a tag's object what its `type` line says, a tree's
//! directory a tree and its other entries blobs; a submodule's entry names nothing. An object
//! that is missing, or of another type than its name says, refuses what names it. The walk stops
//! at an object out of quarantine ([`Found::Whole`]): an earlier push found it whole, and
//! nothing below it is read.
//!
//! The roots of one call share one graph, as the TypeScript's `Graph` does: each object is
//! walked and checked once, however many roots reach it, and its verdict is kept, so a thousand
//! roots over one tree cost one walk of it. Roots come one at a time, each settled before the
//! next ([`Check::root`]), as `moveRefs` checks one move after another.
//!
//! A root's verdict is the first problem in name order: an object's own (it fails its check),
//! then each name's in the order the object holds them (the object named is missing, of another
//! type, or has a problem of its own, found the same way). The root's own name comes first of
//! all: a root missing, or other than a commit where a branch must name one. Its text
//! ([`Refusal`]'s `Display`) is the TypeScript's: `missing commit <id>` (`missing object <id>`
//! for a root that may be any type), `<id> is a tree, not a commit`, `tree <id>: <problem>`.
//!
//! A driver, for one call's ref moves:
//!
//! 1. Makes one [`Check`] for the call, with the limit on its memory ([`Limits`]).
//! 2. For each move, in the order `moveRefs` takes them, hands in its target as a root
//!    ([`Check::root`]), with the type a branch must name (`Some(ObjectType::Commit)` under
//!    `refs/heads/`, otherwise `None`).
//! 3. Calls [`Check::step`] until it says [`CheckStep::Settled`]. A step hands out ids to look
//!    up ([`CheckStep::Look`]), or says that every id it can hand out is out
//!    ([`CheckStep::Wait`]). The driver answers each id handed out once ([`Check::answer`]),
//!    whenever it likes before the next step that would wait on it: a push's own objects,
//!    which it holds in memory (`PushedObjects`), at once; the others it holds back, and when a
//!    step says `Wait` it looks them up 400 at a time (`lookUpForCheck`) and answers each
//!    before it steps again. That is walkGraph's order: the push's own objects as deep as they
//!    go, then a query for each 400 of what they name beyond them.
//! 4. Answers each id with what it found ([`Found`]): [`Found::Missing`] where it has no such
//!    object; [`Found::Whole`] for one out of quarantine; [`Found::Unread`] for a blob in
//!    quarantine; and [`Found::Body`], the body inflated, for a commit, a tree or a tag in
//!    quarantine. Any other answer would stop the walk below an object that may be broken, and
//!    is refused ([`WalkError::Partial`]). It charges each body to its meter before it hands
//!    it in, as the TypeScript does; where the meter runs out it calls [`Check::forget`] and
//!    refuses the move with the meter's text, as the TypeScript clears its graph.
//! 5. Once settled, refuses the move with the [`Refusal`]'s text, or moves the ref, takes
//!    [`Check::checked`] out of quarantine and asks [`Check::reached`] whether the ref's old
//!    target is still reached, to mark the repository as needing gc where it is not.
//!
//! With `max_ids` of 1 and a driver that answers its own objects at once, the ids are handed
//! out in walkGraph's order exactly: depth first through the push's own objects, the last name
//! first, as its stack pops them. With more, one step hands out the top of that stack at once,
//! so the order differs, and the verdicts do not.
//!
//! What [`Check::checked`] lists, and what [`Check::reached`] says, are the TypeScript's: the
//! objects in quarantine the root reaches without passing through one out of it, depth first
//! from the root, the last name first, each once. Each leaves quarantine with the move, so a
//! later root of the same call lists none of them again, and does not go below them either:
//! [`Check::reached`] of a later root that passes through an object an earlier root took out
//! does not say what is below it.
//!
//! Work is linear in the objects and the names, never in the paths through them
//! ([`Check::work`]): each object is handed out and read once, each name read and settled once,
//! and each object listed as checked or reached once for each root.
//!
//! Memory: every id, object, name, verdict and queue the walk holds is counted against
//! [`Limits::max_bytes`], and past it the walk is refused ([`WalkError::TooLarge`]). Not
//! counted: the bodies handed in, and what [`crate::fsck::check`] holds while it checks one, which
//! it frees before it returns.
//!
//! A root's verdict holds for a graph whose ids are the hashes of their bodies, which a driver
//! that hashed what it stored gives: so no object reaches itself. Of ids that are not, no loop
//! makes the walk go on for ever, and an object found again below itself counts as whole there,
//! as in the TypeScript.
//!
//! Any error breaks the walk for good: every later call is refused with
//! [`WalkError::Broken`], and nothing is said of what a root reached. A driver makes a new one
//! for the moves left.

use super::names::{self, Name};
use super::{Found, IdMap, Limits, Read, Scope, WalkError};
use crate::fsck::{self, FsckError};
use crate::object::{ObjectId, ObjectType};
use crate::{Blame, CodedError};
use std::fmt;

/// The check of the roots of one call: the graph they reach and the verdicts on it. It owns
/// everything it holds; a body handed in is read during the call and not kept.
pub struct Check {
    limits: Limits,
    phase: Phase,
    /// Every id met, numbered in the order met: the number is the place of its node.
    ids: IdMap,
    nodes: Vec<Node>,
    /// Every name read, each object's in one stretch, in the order the object holds them.
    edges: Vec<Edge>,
    /// Each problem found where it starts; a verdict is a place here.
    refusals: Vec<Stored>,
    /// The nodes to hand out, the last pushed first; a node pushed again is handed out from
    /// its later place, and its earlier is passed over, as walkGraph's stack pops it.
    stack: Vec<u32>,
    /// What the last step handed out.
    handed: Vec<ObjectId>,
    /// Handed out and not answered.
    out: usize,
    /// The root being walked, or the last settled.
    root: Root,
    /// The first node met by this root's walk: it and those after it are settled when the walk
    /// is over, as walkGraph settles the nodes it made.
    from: usize,
    /// What the last body named, and their ids.
    names: Vec<Name>,
    named: Vec<ObjectId>,
    frames: Vec<Frame>,
    /// What the last root settled whole takes out of quarantine, in the order found.
    checked: Vec<ObjectId>,
    /// How many roots were settled whole: each marks what it reached with its number.
    wholes: u32,
    work: u64,
}

/// Where a check is.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Phase {
    /// No root yet, or forgotten.
    Idle,
    /// A root's walk: ids handed out and answers taken.
    Walking,
    /// The root is settled.
    Settled(Outcome),
    /// A call failed: nothing more is done.
    Broken,
}

/// A root's verdict.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Outcome {
    Whole,
    Refused(u32),
}

/// The root being walked: its node, and the type its ref must name.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Root {
    node: u32,
    must_be: Option<ObjectType>,
}

/// An object met.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Node {
    id: ObjectId,
    state: State,
    judged: Judged,
    /// Its names: `count` of them in `edges` from `first`.
    first: u32,
    count: u32,
    /// The number of the last root settled whole that reached it; 0 for none.
    reached: u32,
}

/// What the walk knows of an object.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum State {
    /// Met, not handed out yet.
    Queued,
    /// Handed out, not answered.
    Out,
    /// The caller has no such object.
    Missing,
    /// There, of `kind`; in quarantine until a root settled whole takes it out.
    Found { kind: ObjectType, quarantined: bool },
}

/// Whether an object and what is below it are whole.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Judged {
    /// Not known yet.
    Unsettled,
    /// Being settled: what is below it is being looked at.
    Open,
    Whole,
    /// The problem at that place of `refusals`.
    Refused(u32),
}

/// A name: the object named, and the type the name says it is.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Edge {
    node: u32,
    named_as: ObjectType,
}

/// An object being settled, and how far through its names.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Frame {
    node: u32,
    next: u32,
}

/// A problem where it starts, as the walk keeps it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Stored {
    Missing {
        id: ObjectId,
        named_as: Option<ObjectType>,
    },
    WrongType {
        id: ObjectId,
        is: ObjectType,
        named_as: ObjectType,
    },
    Malformed {
        id: ObjectId,
        kind: ObjectType,
        error: FsckError,
    },
}

/// What a step needs next. It borrows from the check until it is next called.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CheckStep<'a> {
    /// Ids to look up, each to be answered once with [`Check::answer`].
    Look(&'a [ObjectId]),
    /// Every id the walk can hand out now is out: it can go no further until more are
    /// answered.
    Wait,
    /// The root is settled: whole, or refused for the first problem below it. Every step
    /// says the same until the next root.
    Settled(Result<(), Refusal>),
}

/// Why a root is refused: the first problem in name order below it, which a pusher is told in
/// the TypeScript's words ([`fmt::Display`]).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Refusal {
    /// The object `id`, named as `named_as` (as anything, for a root that may be any type), is
    /// not there: `missing commit <id>`, `missing object <id>`.
    Missing {
        id: ObjectId,
        named_as: Option<ObjectType>,
    },
    /// The object `id` is a `is`, and is named as a `named_as`: `<id> is a tree, not a commit`.
    WrongType {
        id: ObjectId,
        is: ObjectType,
        named_as: ObjectType,
    },
    /// The object `id`, a `kind`, fails git's check: `tree <id>: <error>`.
    Malformed {
        id: ObjectId,
        kind: ObjectType,
        error: FsckError,
    },
}

impl fmt::Display for Refusal {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match *self {
            Self::Missing { id, named_as } => write!(
                f,
                "missing {} {id}",
                named_as.map_or("object", ObjectType::name)
            ),
            Self::WrongType { id, is, named_as } => {
                write!(f, "{id} is a {}, not a {}", is.name(), named_as.name())
            }
            Self::Malformed { id, kind, error } => write!(f, "{} {id}: {error}", kind.name()),
        }
    }
}

/// What a step does next, before it borrows from the check.
enum Next {
    Look,
    Wait,
    Settled,
}

/// The type a body is read as.
fn type_of(read: Read) -> ObjectType {
    match read {
        Read::Commit => ObjectType::Commit,
        Read::Tree => ObjectType::Tree,
        Read::Tag => ObjectType::Tag,
    }
}

/// A place in a vector, as the walk keeps it.
fn place(n: usize, max: usize) -> Result<u32, WalkError> {
    u32::try_from(n).map_err(|_| WalkError::TooLarge { max })
}

fn index(n: u32) -> Result<usize, WalkError> {
    usize::try_from(n).map_err(|_| WalkError::Invariant("a place past a usize"))
}

fn node(nodes: &[Node], i: u32) -> Result<&Node, WalkError> {
    nodes
        .get(index(i)?)
        .ok_or(WalkError::Invariant("a node that is not there"))
}

fn node_mut(nodes: &mut [Node], i: u32) -> Result<&mut Node, WalkError> {
    nodes
        .get_mut(index(i)?)
        .ok_or(WalkError::Invariant("a node that is not there"))
}

/// What is wrong with naming `named` as `named_as` (as anything, where `None`): it is missing,
/// or of another type.
fn name_problem(named: &Node, named_as: Option<ObjectType>) -> Result<Option<Stored>, WalkError> {
    match (named.state, named_as) {
        (State::Missing, _) => Ok(Some(Stored::Missing {
            id: named.id,
            named_as,
        })),
        (State::Found { kind, .. }, Some(t)) if kind != t => Ok(Some(Stored::WrongType {
            id: named.id,
            is: kind,
            named_as: t,
        })),
        (State::Found { .. }, _) => Ok(None),
        (State::Queued | State::Out, _) => Err(WalkError::Invariant(
            "a name settled before it was answered",
        )),
    }
}

impl Check {
    /// A check that holds, between calls, at most `limits.max_bytes` bytes of its own (see
    /// [`Limits`]).
    pub fn new(limits: Limits) -> Self {
        Self {
            limits,
            phase: Phase::Idle,
            ids: IdMap::new(limits),
            nodes: Vec::new(),
            edges: Vec::new(),
            refusals: Vec::new(),
            stack: Vec::new(),
            handed: Vec::new(),
            out: 0,
            root: Root {
                node: 0,
                must_be: None,
            },
            from: 0,
            names: Vec::new(),
            named: Vec::new(),
            frames: Vec::new(),
            checked: Vec::new(),
            wholes: 0,
            work: 0,
        }
    }

    /// Hands in the next root: a ref's new target `id`, which must be a `must_be` where that is
    /// given. What earlier roots met is kept, and not walked again.
    ///
    /// # Errors
    ///
    /// [`WalkError::RootOpen`] while the last root is not settled; [`WalkError::TooLarge`] or
    /// [`WalkError::OutOfMemory`] if the root cannot be held. Any error breaks the check.
    pub fn root(&mut self, id: ObjectId, must_be: Option<ObjectType>) -> Result<(), WalkError> {
        let taken = match self.phase {
            Phase::Broken => return Err(WalkError::Broken),
            Phase::Walking => Err(WalkError::RootOpen),
            Phase::Idle | Phase::Settled(_) => self.take_root(id, must_be),
        };

        self.broken_by(taken)
    }

    /// What the walk needs next: at most `max_ids` ids to look up (at least one), to wait for
    /// answers, or the root's verdict.
    ///
    /// # Errors
    ///
    /// [`WalkError::NoRoot`] before the first root, or after [`Check::forget`];
    /// [`WalkError::TooLarge`] or [`WalkError::OutOfMemory`] if what it must hold to hand out
    /// ids or to settle cannot be held. Any error breaks the check.
    pub fn step(&mut self, max_ids: usize) -> Result<CheckStep<'_>, WalkError> {
        let next = match self.phase {
            Phase::Broken => return Err(WalkError::Broken),
            Phase::Idle | Phase::Walking | Phase::Settled(_) => self.advance(max_ids),
        };

        match self.broken_by(next)? {
            Next::Look => Ok(CheckStep::Look(&self.handed)),
            Next::Wait => Ok(CheckStep::Wait),
            Next::Settled => {
                let verdict = self.verdict();

                self.broken_by(verdict).map(CheckStep::Settled)
            }
        }
    }

    /// Takes the caller's answer for `id`, one the walk handed out. A body is checked and read
    /// now: the objects it names are met, and those not met before are handed out later.
    ///
    /// # Errors
    ///
    /// [`WalkError::Unasked`] for an id not handed out, or answered already;
    /// [`WalkError::Partial`] for [`Found::Spent`] or an unread commit, tree or tag;
    /// [`WalkError::Unchecked`] where the object's check could not be made (no memory for it);
    /// [`WalkError::TooLarge`] or [`WalkError::OutOfMemory`] if what it names cannot be held.
    /// A body git's check refuses is no error: it refuses what reaches it. Any error breaks
    /// the check.
    pub fn answer(&mut self, id: ObjectId, found: Found<'_>) -> Result<(), WalkError> {
        let taken = match self.phase {
            Phase::Broken => return Err(WalkError::Broken),
            Phase::Idle | Phase::Walking | Phase::Settled(_) => self.take(id, found),
        };

        self.broken_by(taken)
    }

    /// What the last root takes out of quarantine with its move: the objects in quarantine it
    /// reaches without passing through one out of it, and that no earlier root of the call
    /// took out, in the order found. The check counts them as out of quarantine from now on.
    ///
    /// # Errors
    ///
    /// [`WalkError::Unsettled`] unless the last root was settled whole, and
    /// [`WalkError::Broken`] after an error. Neither breaks the check.
    pub fn checked(&self) -> Result<&[ObjectId], WalkError> {
        self.check_whole()?;

        Ok(&self.checked)
    }

    /// Whether the last root reached `id`, in the TypeScript's sense: `id` is the root or among
    /// [`Check::checked`], or one of those names it.
    ///
    /// # Errors
    ///
    /// As [`Check::checked`].
    pub fn reached(&self, id: &ObjectId) -> Result<bool, WalkError> {
        self.check_whole()?;

        let Some(i) = self.ids.get(id) else {
            return Ok(false);
        };

        Ok(node(&self.nodes, i)?.reached == self.wholes)
    }

    /// Forgets everything the check met, as the TypeScript's `Graph.clear` does once a meter
    /// runs out: the next root starts from nothing. The ids out need no answer, and an answer
    /// for one is refused as unasked. What it held is freed; its work is kept.
    ///
    /// # Errors
    ///
    /// [`WalkError::Broken`] after an error: a broken check stays broken.
    pub fn forget(&mut self) -> Result<(), WalkError> {
        self.check_unbroken()?;

        let work = self.work;

        *self = Self::new(self.limits);
        self.work = work;

        Ok(())
    }

    /// That the check never broke: for a binding, which refuses a call on a broken check before
    /// it reads what it was handed.
    ///
    /// # Errors
    ///
    /// [`WalkError::Broken`] after an error.
    pub fn check_unbroken(&self) -> Result<(), WalkError> {
        match self.phase {
            Phase::Broken => Err(WalkError::Broken),
            Phase::Idle | Phase::Walking | Phase::Settled(_) => Ok(()),
        }
    }

    /// The work done: one for each root taken, each object taken from the queue of those to
    /// hand out (handed out, or passed over as handed out already), each answer, each name
    /// read, each object and each name settled, and each object listed or passed over while
    /// [`Check::checked`] is found. It grows with the objects and names, not the paths.
    pub fn work(&self) -> u64 {
        self.work
    }

    /// The bytes the check holds, as counted against its limit. For a binding to tell its
    /// host's collector.
    pub fn bytes(&self) -> usize {
        self.ids.bytes()
    }

    /// That the last root was settled whole, and the check never broke.
    fn check_whole(&self) -> Result<(), WalkError> {
        match self.phase {
            Phase::Settled(Outcome::Whole) => Ok(()),
            Phase::Broken => Err(WalkError::Broken),
            Phase::Idle | Phase::Walking | Phase::Settled(Outcome::Refused(_)) => {
                Err(WalkError::Unsettled)
            }
        }
    }

    /// Breaks the check if `r` is an error, and returns it.
    fn broken_by<T>(&mut self, r: Result<T, WalkError>) -> Result<T, WalkError> {
        if r.is_err() {
            self.phase = Phase::Broken;
        }

        r
    }

    fn count(&mut self, n: usize) -> Result<(), WalkError> {
        // One for each id or name handled: no check handles 2^64.
        self.work = u64::try_from(n)
            .ok()
            .and_then(|n| self.work.checked_add(n))
            .ok_or(WalkError::Invariant("work past a u64"))?;

        Ok(())
    }

    fn take_root(&mut self, id: ObjectId, must_be: Option<ObjectType>) -> Result<(), WalkError> {
        self.count(1)?;
        self.from = self.nodes.len();
        self.checked.clear();
        self.named.clear();
        self.ids.budget().reserve(&mut self.named, 1)?;
        self.named.push(id);
        self.meet_named()?;

        let at = self
            .ids
            .get(&id)
            .ok_or(WalkError::Invariant("a root met and not held"))?;

        self.ids.budget().reserve(&mut self.stack, 1)?;
        self.queue(at)?;
        self.root = Root { node: at, must_be };
        self.phase = Phase::Walking;

        Ok(())
    }

    /// Adds a node for each of `named` not met before, in the order first named.
    fn meet_named(&mut self) -> Result<(), WalkError> {
        let budget = self.ids.budget();

        budget.reserve(&mut self.nodes, self.named.len())?;

        // Room for each was had above, so the pushes do not allocate.
        for &id in self.ids.insert(&self.named)? {
            self.nodes.push(Node {
                id,
                state: State::Queued,
                judged: Judged::Unsettled,
                first: 0,
                count: 0,
                reached: 0,
            });
        }

        if self.nodes.len() == self.ids.len() {
            Ok(())
        } else {
            Err(WalkError::Invariant("a node for an id not met"))
        }
    }

    /// Puts the node `at` on the stack if it is still to be handed out, in the room the caller
    /// reserved.
    fn queue(&mut self, at: u32) -> Result<(), WalkError> {
        match node(&self.nodes, at)?.state {
            State::Queued => self.stack.push(at),
            State::Out | State::Missing | State::Found { .. } => {}
        }

        Ok(())
    }

    /// The step's work.
    fn advance(&mut self, max_ids: usize) -> Result<Next, WalkError> {
        match self.phase {
            Phase::Idle => return Err(WalkError::NoRoot),
            Phase::Settled(_) => return Ok(Next::Settled),
            Phase::Broken => return Err(WalkError::Broken),
            Phase::Walking => {}
        }

        let most = max_ids.max(1);

        self.handed.clear();
        self.ids
            .budget()
            .reserve(&mut self.handed, most.min(self.stack.len()))?;

        while self.handed.len() < most {
            let Some(at) = self.stack.pop() else {
                break;
            };

            self.count(1)?;

            let n = node_mut(&mut self.nodes, at)?;

            match n.state {
                State::Queued => {
                    n.state = State::Out;
                    self.handed.push(n.id);
                }
                State::Out | State::Missing | State::Found { .. } => {}
            }
        }

        if !self.handed.is_empty() {
            self.out = self
                .out
                .checked_add(self.handed.len())
                .ok_or(WalkError::Invariant("more out than ids"))?;

            return Ok(Next::Look);
        }

        if self.out > 0 {
            return Ok(Next::Wait);
        }

        self.finish()?;

        Ok(Next::Settled)
    }

    /// The answer's work.
    fn take(&mut self, id: ObjectId, found: Found<'_>) -> Result<(), WalkError> {
        let unasked = WalkError::Unasked { id };
        let at = self.ids.get(&id).ok_or(unasked)?;
        let n = node_mut(&mut self.nodes, at)?;

        match n.state {
            State::Out => {}
            State::Queued | State::Missing | State::Found { .. } => return Err(unasked),
        }

        let (state, judged) = match found {
            Found::Missing => (State::Missing, Judged::Unsettled),
            Found::Whole(kind) => (
                State::Found {
                    kind,
                    quarantined: false,
                },
                Judged::Whole,
            ),
            // A blob is whole by itself.
            Found::Unread(ObjectType::Blob) => (
                State::Found {
                    kind: ObjectType::Blob,
                    quarantined: true,
                },
                Judged::Whole,
            ),
            Found::Unread(ObjectType::Commit | ObjectType::Tree | ObjectType::Tag)
            | Found::Spent => return Err(WalkError::Partial { id }),
            Found::Body(read, _) => (
                State::Found {
                    kind: type_of(read),
                    quarantined: true,
                },
                Judged::Unsettled,
            ),
        };

        n.state = state;
        n.judged = judged;
        self.out = self
            .out
            .checked_sub(1)
            .ok_or(WalkError::Invariant("more answers than ids out"))?;
        self.count(1)?;

        match found {
            Found::Body(read, body) => self.visit(at, id, read, body),
            Found::Missing | Found::Whole(_) | Found::Unread(_) | Found::Spent => Ok(()),
        }
    }

    /// Checks the body of the object `id` at `at`, and meets what it names.
    fn visit(&mut self, at: u32, id: ObjectId, read: Read, body: &[u8]) -> Result<(), WalkError> {
        let kind = type_of(read);

        if let Err(error) = fsck::check(kind, body) {
            return match CodedError::blame(&error) {
                Blame::Input => {
                    let r = self.refuse(Stored::Malformed { id, kind, error })?;

                    node_mut(&mut self.nodes, at)?.judged = Judged::Refused(r);

                    Ok(())
                }
                // No memory to check it, or the check broken: no verdict on the object.
                Blame::Host | Blame::Limit => Err(WalkError::Unchecked { id, error }),
            };
        }

        names::names(
            id,
            read,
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
        self.meet_named()?;

        let max = self.limits.max_bytes;
        let first = place(self.edges.len(), max)?;
        let count = place(self.names.len(), max)?;

        self.ids
            .budget()
            .reserve(&mut self.edges, self.names.len())?;
        self.ids
            .budget()
            .reserve(&mut self.stack, self.names.len())?;

        for i in 0..self.names.len() {
            let name = *self
                .names
                .get(i)
                .ok_or(WalkError::Invariant("a name past the names"))?;
            let named = self
                .ids
                .get(&name.id)
                .ok_or(WalkError::Invariant("a name met and not held"))?;

            self.edges.push(Edge {
                node: named,
                named_as: name.named_as,
            });
            self.queue(named)?;
        }

        let n = node_mut(&mut self.nodes, at)?;

        n.first = first;
        n.count = count;

        Ok(())
    }

    /// Keeps a problem found, and gives its place.
    fn refuse(&mut self, problem: Stored) -> Result<u32, WalkError> {
        let at = place(self.refusals.len(), self.limits.max_bytes)?;

        self.ids.budget().reserve(&mut self.refusals, 1)?;
        self.refusals.push(problem);

        Ok(at)
    }

    /// The walk is over: settles what it met, then the root, and lists what a root found whole
    /// takes out of quarantine.
    fn finish(&mut self) -> Result<(), WalkError> {
        let from = place(self.from, self.limits.max_bytes)?;
        let to = place(self.nodes.len(), self.limits.max_bytes)?;

        for i in from..to {
            self.settle(i)?;
        }

        let root = *node(&self.nodes, self.root.node)?;
        let outcome = match name_problem(&root, self.root.must_be)? {
            Some(problem) => Outcome::Refused(self.refuse(problem)?),
            None => match root.judged {
                Judged::Whole => Outcome::Whole,
                Judged::Refused(r) => Outcome::Refused(r),
                Judged::Unsettled | Judged::Open => {
                    return Err(WalkError::Invariant("a root not settled"));
                }
            },
        };

        if outcome == Outcome::Whole {
            self.list_checked()?;
        }

        self.phase = Phase::Settled(outcome);

        Ok(())
    }

    /// Settles whether the node `start` and what is below it are whole, as walkGraph's `settle`
    /// does: depth first without recursion (a history can be deep), each node's names in
    /// order, stopping at the first with a problem, which is the node's verdict.
    fn settle(&mut self, start: u32) -> Result<(), WalkError> {
        let broken = WalkError::Invariant("a name past the names");

        self.frames.clear();
        self.ids.budget().reserve(&mut self.frames, 1)?;
        self.frames.push(Frame {
            node: start,
            next: 0,
        });

        while let Some(&frame) = self.frames.last() {
            let n = *node(&self.nodes, frame.node)?;
            let done = match (n.state, n.judged) {
                (State::Found { .. }, Judged::Unsettled | Judged::Open) => false,
                (State::Found { .. }, Judged::Whole | Judged::Refused(_))
                | (State::Queued | State::Out | State::Missing, _) => true,
            };

            if done {
                self.frames.pop();
                self.count(1)?;
                continue;
            }

            if frame.next == n.count {
                node_mut(&mut self.nodes, frame.node)?.judged = Judged::Whole;
                continue;
            }

            node_mut(&mut self.nodes, frame.node)?.judged = Judged::Open;

            let at = n.first.checked_add(frame.next).ok_or(broken)?;
            let edge = *self.edges.get(index(at)?).ok_or(broken)?;
            let child = *node(&self.nodes, edge.node)?;
            let problem = name_problem(&child, Some(edge.named_as))?;
            let below = match (problem, child.state, child.judged) {
                (None, State::Found { .. }, Judged::Unsettled) => true,
                (Some(_), _, _)
                | (None, State::Queued | State::Out | State::Missing, _)
                | (None, State::Found { .. }, Judged::Open | Judged::Whole | Judged::Refused(_)) => {
                    false
                }
            };

            if below {
                self.ids.budget().reserve(&mut self.frames, 1)?;
                self.frames.push(Frame {
                    node: edge.node,
                    next: 0,
                });
                continue;
            }

            self.count(1)?;

            if let Some(top) = self.frames.last_mut() {
                top.next = top.next.checked_add(1).ok_or(broken)?;
            }

            // A child still open is below itself, which hashing rules out: whole here, as in
            // the TypeScript.
            let verdict = match (problem, child.judged) {
                (Some(problem), _) => Some(self.refuse(problem)?),
                (None, Judged::Refused(r)) => Some(r),
                (None, Judged::Unsettled | Judged::Open | Judged::Whole) => None,
            };

            if let Some(r) = verdict {
                node_mut(&mut self.nodes, frame.node)?.judged = Judged::Refused(r);
            }
        }

        Ok(())
    }

    /// Lists what the root takes out of quarantine and marks what it reaches, as
    /// `checkConnected` does: depth first, the last name first, through the objects in
    /// quarantine, each once.
    fn list_checked(&mut self) -> Result<(), WalkError> {
        let number = self
            .wholes
            .checked_add(1)
            .ok_or(WalkError::Invariant("over 2^32 roots"))?;

        self.wholes = number;
        self.checked.clear();
        self.stack.clear();
        self.ids.budget().reserve(&mut self.stack, 1)?;
        self.stack.push(self.root.node);

        while let Some(at) = self.stack.pop() {
            self.count(1)?;

            let n = node_mut(&mut self.nodes, at)?;

            if n.reached == number {
                continue;
            }

            n.reached = number;

            let State::Found {
                kind,
                quarantined: true,
            } = n.state
            else {
                continue;
            };

            n.state = State::Found {
                kind,
                quarantined: false,
            };

            let (id, first, count) = (n.id, index(n.first)?, index(n.count)?);
            let end = first
                .checked_add(count)
                .ok_or(WalkError::Invariant("names past the address space"))?;
            let names = self
                .edges
                .get(first..end)
                .ok_or(WalkError::Invariant("names past the names"))?;

            self.ids.budget().reserve(&mut self.checked, 1)?;
            self.checked.push(id);
            self.ids.budget().reserve(&mut self.stack, names.len())?;
            self.stack.extend(names.iter().map(|e| e.node));
        }

        Ok(())
    }

    /// The settled root's verdict, as the caller is told it.
    fn verdict(&self) -> Result<Result<(), Refusal>, WalkError> {
        match self.phase {
            Phase::Settled(Outcome::Whole) => Ok(Ok(())),
            Phase::Settled(Outcome::Refused(r)) => {
                let stored = self
                    .refusals
                    .get(index(r)?)
                    .ok_or(WalkError::Invariant("a verdict with no problem"))?;

                Ok(Err(match *stored {
                    Stored::Missing { id, named_as } => Refusal::Missing { id, named_as },
                    Stored::WrongType { id, is, named_as } => {
                        Refusal::WrongType { id, is, named_as }
                    }
                    Stored::Malformed { id, kind, error } => Refusal::Malformed { id, kind, error },
                }))
            }
            Phase::Idle | Phase::Walking | Phase::Broken => Err(WalkError::Invariant(
                "a verdict asked of a root not settled",
            )),
        }
    }
}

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
//! A tree's entry named as git reads `.gitmodules` or `.gitattributes` ([`fsck::special_files`])
//! makes its blob one to check as that file, whether or not it is new, as git's `fsck_finish`
//! does: once the walk is over, before it settles, it hands out each such blob of the trees it
//! read, with each name it has ([`CheckStep::Special`]); the driver answers each with the
//! verdict the store keeps for it, or with its bytes, and keeps what [`Check::special`] says to
//! keep ([`Keep`]: nothing for a verdict kept, no problem, or the problem found). A tree's
//! special file with a problem is the tree's own problem, ahead of any problem below it in name
//! order, as walkGraph sets it before it settles. Its text is `blob <id>: <problem>`, the
//! problem as the store kept it or as [`fsck::check_special`] finds it.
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
//! 5. When a step says [`CheckStep::Special`], answers each blob and name it lists with
//!    [`Check::special`], as `checkSpecial` does: the verdict the store keeps for that blob and
//!    name (`d.verdicts`), [`SpecialFound::Kept`]; or, where it keeps none, the blob's bytes
//!    (`d.object`, charged), [`SpecialFound::Body`], whatever the object's type, and writes
//!    what it returns to keep ([`Keep::NoProblem`] or [`Keep::Problem`]; never a row for
//!    [`Keep::Nothing`]). Steps wait until every one is answered. A blob the walk found
//!    missing is not listed: no verdict on its bytes is kept, as there are none.
//! 6. Once settled, refuses the move with the [`Refusal`]'s text, or moves the ref, takes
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
//! [`Limits::max_bytes`], and past it the walk is refused ([`WalkError::TooLarge`]). So is the
//! scratch the object check of a tree holds ([`crate::fsck::check_within`]), given what the walk
//! has left and freed before it returns, so the walk's peak inside a call (at most twice the
//! limit) holds for a body's check too. Not counted: the bodies handed in, and the value a
//! `.gitmodules` check reads ([`crate::fsck::check_special`]), at most 1 MiB, the most git
//! reads of that file, which it frees before it returns. An object met costs its node (44
//! bytes) and its place in the map of ids; a name read, four bytes (the object named and the
//! type the name says, packed); a name pushed to hand out, four more while it waits. A push of
//! 100,001 objects and 1,001,000 names (a tree of 1,000 trees, each naming 1,000 of 99,000
//! blobs) settles under a limit of 15.6 MiB and not 15.5 (16,321,792 bytes measured; 19.96 MiB
//! before names and verdicts were packed). What it holds grows over the call's roots (every object met, each
//! problem found, the text of each kept verdict handed in) until it forgets ([`Check::bytes`]
//! says how much, for a binding to tell its host's collector).
//!
//! A root's verdict holds for a graph whose ids are the hashes of their bodies, which a driver
//! that hashed what it stored gives: so no object reaches itself. Of ids that are not, no loop
//! makes the walk go on for ever, and an object found below itself as the walk settles fails it
//! ([`WalkError::Cycle`], the input's fault), where the TypeScript counts it whole there: a
//! graph with a cycle cannot be judged, and counting it whole could settle ok a root that
//! reaches a missing object. An object met again through a second parent is no cycle: only an
//! object below itself is.
//!
//! Any error breaks the walk for good: every later call is refused with
//! [`WalkError::Broken`], and nothing is said of what a root reached. A driver makes a new one
//! for the moves left.

use super::names::{self, Name};
use super::{Found, IdMap, Limits, Read, Scope, WalkError};
use crate::fsck::{self, FsckError, Special, SpecialFile};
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
    /// The blobs this root's walk found named as special files, each once with the names it
    /// has, in the order first found: a node's `special` is its place here.
    specials: Vec<SpecialBlob>,
    /// Each special file of each tree this walk read, in the order read and named.
    in_trees: Vec<InTree>,
    /// The special files handed out, and how many of them are not answered.
    asked: Vec<SpecialFile>,
    asked_left: usize,
    /// The text of each verdict the store kept and handed in.
    texts: Vec<u8>,
    /// What the last root settled whole takes out of quarantine, in the order found.
    checked: Vec<ObjectId>,
    /// Commit and parent node pairs for the last whole root. A root commit pairs with itself.
    parents: Vec<(u32, u32)>,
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
    /// The walk is over, and its special files are handed out.
    Specials,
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

/// An object met: 44 bytes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Node {
    id: ObjectId,
    state: State,
    judged: PackedJudged,
    /// Its names: `count` of them in `edges` from `first`.
    first: u32,
    count: u32,
    /// The number of the last root settled whole that reached it; 0 for none.
    reached: u32,
    /// Its place among the walk's special files, where that place holds it.
    special: u32,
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

/// [`Judged`] in four bytes, where the enum takes eight: 0 to 2 for the verdicts with no place,
/// and a refusal's place plus 3.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct PackedJudged(u32);

impl PackedJudged {
    const UNSETTLED: Self = Self(0);

    fn get(self) -> Judged {
        match self.0 {
            0 => Judged::Unsettled,
            1 => Judged::Open,
            2 => Judged::Whole,
            #[expect(
                clippy::arithmetic_side_effects,
                reason = "every value under 3 is matched above"
            )]
            r => Judged::Refused(r - 3),
        }
    }

    /// Packs `judged`; a refusal's place too large to pack is past the walk's limit (`max`).
    fn new(judged: Judged, max: usize) -> Result<Self, WalkError> {
        match judged {
            Judged::Unsettled => Ok(Self(0)),
            Judged::Open => Ok(Self(1)),
            Judged::Whole => Ok(Self(2)),
            Judged::Refused(r) => r
                .checked_add(3)
                .map(Self)
                .ok_or(WalkError::TooLarge { max }),
        }
    }
}

/// A name: the object named, and the type the name says it is, in four bytes: the node's place
/// in the low 30 bits, the type in the top two. A push names an object once for each name, so
/// this is most of what a check holds.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Edge(u32);

/// The most nodes an edge can name: 2^30, at 44 bytes a node 44 GiB, past any limit a host sets.
const EDGE_NODES: u32 = 1 << 30;

impl Edge {
    /// The name of the node `node` as `named_as`; a node past [`EDGE_NODES`] is past the walk's
    /// limit (`max`).
    fn new(node: u32, named_as: ObjectType, max: usize) -> Result<Self, WalkError> {
        if node >= EDGE_NODES {
            return Err(WalkError::TooLarge { max });
        }

        let kind: u32 = match named_as {
            ObjectType::Commit => 0,
            ObjectType::Tree => 1,
            ObjectType::Blob => 2,
            ObjectType::Tag => 3,
        };

        Ok(Self(node | kind << 30))
    }

    fn node(self) -> u32 {
        self.0 & (EDGE_NODES - 1)
    }

    fn named_as(self) -> ObjectType {
        match self.0 >> 30 {
            0 => ObjectType::Commit,
            1 => ObjectType::Tree,
            2 => ObjectType::Blob,
            // Two bits: 3.
            _ => ObjectType::Tag,
        }
    }
}

/// An object being settled, and how far through its names.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Frame {
    node: u32,
    next: u32,
}

/// A blob named as a special file, and each name it has, in the order first found.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct SpecialBlob {
    node: u32,
    names: [Option<SpecialName>; 2],
}

/// A blob's special name, and what is known of it as that file.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct SpecialName {
    kind: Special,
    said: Said,
}

/// What is known of a blob as a special file.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Said {
    /// Found, not handed out.
    Met,
    /// Handed out, not answered.
    Out,
    Whole,
    Refused(u32),
}

/// A special file a tree names: the tree, the blob's place among the special files, and the
/// name.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct InTree {
    tree: u32,
    blob: u32,
    kind: Special,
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
    Special {
        blob: ObjectId,
        kind: Special,
        problem: StoredProblem,
    },
}

/// A special file's problem: found here, or kept by the store, whose text is `len` bytes of
/// `texts` from `start`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum StoredProblem {
    Found(FsckError),
    Kept { start: usize, len: usize },
}

/// What a step needs next. It borrows from the check until it is next called.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CheckStep<'a> {
    /// Ids to look up, each to be answered once with [`Check::answer`].
    Look(&'a [ObjectId]),
    /// Every id the walk can hand out now is out: it can go no further until more are
    /// answered.
    Wait,
    /// The blobs the walk's trees name as special files, each with a name it has (a blob may
    /// come twice, once for each), to be answered once each with [`Check::special`].
    Special(&'a [SpecialFile]),
    /// The root is settled: whole, or refused for the first problem below it. Every step
    /// says the same until the next root.
    Settled(Result<(), Refusal<'a>>),
}

/// The caller's answer for a special file handed out. It borrows the verdict or the bytes for
/// the call alone.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SpecialFound<'a> {
    /// The verdict the store keeps for this blob as this file: `None` for no problem, or the
    /// problem's text as it was kept.
    Kept(Option<&'a str>),
    /// The blob's bytes, to be checked as this file: the store keeps no verdict on it.
    Body(&'a [u8]),
}

/// A special answer as the walk takes it: a verdict kept, or what git's check of the bytes
/// found. It borrows a kept verdict's text for the call alone.
enum Answer<'a> {
    Kept(Option<&'a str>),
    Checked(Result<(), FsckError>),
}

/// What the store is to keep after a special file's answer ([`Check::special`]). Three cases
/// with three shapes, so that a driver that writes a row for every answer cannot write "no
/// problem" over a problem it kept: the class of bug that let a bad `.gitmodules` pushed in two
/// steps land unread.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Keep {
    /// The answer was the verdict the store keeps ([`SpecialFound::Kept`]): nothing new, and
    /// the row is left as it is.
    Nothing,
    /// The bytes were checked and git's check finds no problem: keep "no problem".
    NoProblem,
    /// The bytes were checked and have this problem: keep it, as its text (`Display`).
    Problem(FsckError),
}

/// Why a root is refused: the first problem in name order below it, which a pusher is told in
/// the TypeScript's words ([`fmt::Display`]). A verdict the store kept is borrowed from the
/// check (`'a`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Refusal<'a> {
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
    /// The blob `blob`, which a tree names as the special file `kind`, says what git refuses:
    /// `blob <id>: <problem>`.
    Special {
        blob: ObjectId,
        kind: Special,
        problem: Problem<'a>,
    },
}

/// What is wrong with a special file.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Problem<'a> {
    /// Found now, by [`fsck::check_special`].
    Found(FsckError),
    /// Kept by the store from an earlier check, as its text.
    Kept(&'a str),
}

impl fmt::Display for Problem<'_> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match *self {
            Self::Found(error) => error.fmt(f),
            Self::Kept(text) => f.write_str(text),
        }
    }
}

impl fmt::Display for Refusal<'_> {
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
            Self::Special { blob, problem, .. } => write!(f, "blob {blob}: {problem}"),
        }
    }
}

/// What a step does next, before it borrows from the check.
enum Next {
    Look,
    Wait,
    Special,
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
            specials: Vec::new(),
            in_trees: Vec::new(),
            asked: Vec::new(),
            asked_left: 0,
            texts: Vec::new(),
            checked: Vec::new(),
            parents: Vec::new(),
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
            Phase::Walking | Phase::Specials => Err(WalkError::RootOpen),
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
            Phase::Idle | Phase::Walking | Phase::Specials | Phase::Settled(_) => {
                self.advance(max_ids)
            }
        };

        match self.broken_by(next)? {
            Next::Look => Ok(CheckStep::Look(&self.handed)),
            Next::Wait => Ok(CheckStep::Wait),
            Next::Special => Ok(CheckStep::Special(&self.asked)),
            Next::Settled => {
                // Tried once to break the check on an error, then again to borrow the verdict
                // for the caller: it gives the same both times.
                let tried = self.verdict().map(|_| ());

                self.broken_by(tried)?;
                self.verdict().map(CheckStep::Settled)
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
            Phase::Idle | Phase::Walking | Phase::Specials | Phase::Settled(_) => {
                self.take(id, found)
            }
        };

        self.broken_by(taken)
    }

    /// Takes the caller's answer for the blob `id` as the special file `kind`, one the step
    /// handed out: the verdict the store keeps, or the bytes to check. Returns what the store is
    /// to keep ([`Keep`]): nothing for a verdict kept; for bytes checked now, no problem or the
    /// problem found.
    ///
    /// # Errors
    ///
    /// [`WalkError::Unasked`] for a blob and name not handed out, or answered already;
    /// [`WalkError::Unchecked`] where the blob's check could not be made (no memory for it);
    /// [`WalkError::TooLarge`] or [`WalkError::OutOfMemory`] if a kept verdict cannot be held.
    /// A blob git's check refuses is no error. Any error breaks the check.
    pub fn special(
        &mut self,
        id: ObjectId,
        kind: Special,
        found: SpecialFound<'_>,
    ) -> Result<Keep, WalkError> {
        let taken = match self.phase {
            Phase::Broken => return Err(WalkError::Broken),
            Phase::Specials => self.take_special(id, kind, found),
            Phase::Idle | Phase::Walking | Phase::Settled(_) => Err(WalkError::Unasked { id }),
        };

        self.broken_by(taken)
    }

    /// The special files the last step that said [`CheckStep::Special`] handed out, for a
    /// binding to hand on, while the walk waits for their answers; none at any other time.
    ///
    /// # Errors
    ///
    /// [`WalkError::Broken`] after an error. It does not break the check.
    pub fn special_files(&self) -> Result<&[SpecialFile], WalkError> {
        match self.phase {
            Phase::Specials => Ok(&self.asked),
            Phase::Idle | Phase::Walking | Phase::Settled(_) => Ok(&[]),
            Phase::Broken => Err(WalkError::Broken),
        }
    }

    /// The last root's verdict, once settled, as [`CheckStep::Settled`] says it: for a binding,
    /// which hands on that a step settled and is then asked the verdict. Asking does no work.
    ///
    /// # Errors
    ///
    /// [`WalkError::Unsettled`] before the root is settled, [`WalkError::Broken`] after an error.
    /// Neither breaks the check.
    pub fn verdict(&self) -> Result<Result<(), Refusal<'_>>, WalkError> {
        match self.phase {
            Phase::Settled(outcome) => self.verdict_of(outcome),
            Phase::Broken => Err(WalkError::Broken),
            Phase::Idle | Phase::Walking | Phase::Specials => Err(WalkError::Unsettled),
        }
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

    /// The parent rows for commits the last root takes out of quarantine. A root commit pairs
    /// with itself so it still gets an index row. The iterator borrows the check.
    ///
    /// # Errors
    ///
    /// As [`Check::checked`].
    pub fn parents(
        &self,
    ) -> Result<
        impl ExactSizeIterator<Item = Result<(ObjectId, ObjectId), WalkError>> + '_,
        WalkError,
    > {
        self.check_whole()?;

        Ok(self.parents.iter().map(|&(commit, parent)| {
            Ok((node(&self.nodes, commit)?.id, node(&self.nodes, parent)?.id))
        }))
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
            Phase::Idle | Phase::Walking | Phase::Specials | Phase::Settled(_) => Ok(()),
        }
    }

    /// The work done: one for each root taken, each object taken from the queue of those to
    /// hand out (handed out, or passed over as handed out already), each answer, each name
    /// read, each special file a tree names, each special answer, each object and each name
    /// settled, and each object listed or passed over while [`Check::checked`] is found. It
    /// grows with the objects and names, not the paths.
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
            Phase::Idle
            | Phase::Walking
            | Phase::Specials
            | Phase::Settled(Outcome::Refused(_)) => Err(WalkError::Unsettled),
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
                judged: PackedJudged::UNSETTLED,
                first: 0,
                count: 0,
                reached: 0,
                special: 0,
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
            Phase::Specials if self.asked_left > 0 => return Ok(Next::Wait),
            Phase::Specials => {
                self.finish()?;
                return Ok(Next::Settled);
            }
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

        if self.ask_specials()? {
            return Ok(Next::Special);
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
        n.judged = PackedJudged::new(judged, self.limits.max_bytes)?;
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
        // The object check's scratch is charged to the walk: it may hold what the walk has
        // left, and frees it before it returns, so the walk's peak holds for it too.
        let budget = self.ids.budget();
        let room = budget
            .max()
            .checked_sub(budget.held())
            .ok_or(WalkError::Invariant("a walk holding past its limit"))?;

        if let Err(error) = fsck::check_within(kind, body, room) {
            return match CodedError::blame(&error) {
                Blame::Input => {
                    let r = self.refuse(Stored::Malformed { id, kind, error })?;

                    node_mut(&mut self.nodes, at)?.judged =
                        PackedJudged::new(Judged::Refused(r), self.limits.max_bytes)?;

                    Ok(())
                }
                // Its scratch past what the walk has left.
                Blame::Limit => Err(WalkError::TooLarge {
                    max: self.limits.max_bytes,
                }),
                // No memory to check it, or the check broken: no verdict on the object.
                Blame::Host => Err(WalkError::Unchecked { id, error }),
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

            self.edges.push(Edge::new(named, name.named_as, max)?);
            self.queue(named)?;
        }

        let n = node_mut(&mut self.nodes, at)?;

        n.first = first;
        n.count = count;

        match read {
            Read::Tree => self.meet_specials(at, body),
            Read::Commit | Read::Tag => Ok(()),
        }
    }

    /// Notes the special files the tree at `at`, whose body is `body` and whose names are met,
    /// names: each blob once among the walk's special files with each name it has, and each
    /// file in the tree's list.
    fn meet_specials(&mut self, at: u32, body: &[u8]) -> Result<(), WalkError> {
        let max = self.limits.max_bytes;

        for file in fsck::special_files(body) {
            self.count(1)?;

            let blob = self.ids.get(&file.id).ok_or(WalkError::Invariant(
                "a special file not among the tree's names",
            ))?;
            let held = node(&self.nodes, blob)?.special;
            let place_of = match self.specials.get(index(held)?) {
                Some(s) if s.node == blob => held,
                Some(_) | None => {
                    let fresh = place(self.specials.len(), max)?;

                    self.ids.budget().reserve(&mut self.specials, 1)?;
                    self.specials.push(SpecialBlob {
                        node: blob,
                        names: [None, None],
                    });
                    node_mut(&mut self.nodes, blob)?.special = fresh;
                    fresh
                }
            };
            let names = &mut self
                .specials
                .get_mut(index(place_of)?)
                .ok_or(WalkError::Invariant("a special file that is not there"))?
                .names;

            if !names.iter().flatten().any(|n| n.kind == file.kind) {
                *names
                    .iter_mut()
                    .find(|n| n.is_none())
                    .ok_or(WalkError::Invariant(
                        "a blob of more than two special names",
                    ))? = Some(SpecialName {
                    kind: file.kind,
                    said: Said::Met,
                });
            }

            self.ids.budget().reserve(&mut self.in_trees, 1)?;
            self.in_trees.push(InTree {
                tree: at,
                blob: place_of,
                kind: file.kind,
            });
        }

        Ok(())
    }

    /// Hands out only blobs. The graph check handles missing objects and wrong types.
    fn ask_specials(&mut self) -> Result<bool, WalkError> {
        let slots = self
            .specials
            .len()
            .checked_mul(2)
            .ok_or(WalkError::Invariant("special files past the address space"))?;

        self.asked.clear();
        self.ids.budget().reserve(&mut self.asked, slots)?;

        for blob in &mut self.specials {
            let n = node(&self.nodes, blob.node)?;

            match n.state {
                State::Found {
                    kind: ObjectType::Blob,
                    ..
                } => {}
                State::Missing | State::Found { .. } => continue,
                State::Queued | State::Out => {
                    return Err(WalkError::Invariant("a special file not answered"));
                }
            }

            for name in blob.names.iter_mut().flatten() {
                name.said = Said::Out;
                self.asked.push(SpecialFile {
                    id: n.id,
                    kind: name.kind,
                });
            }
        }

        self.asked_left = self.asked.len();

        if self.asked.is_empty() {
            return Ok(false);
        }

        self.phase = Phase::Specials;

        Ok(true)
    }

    /// The special answer's work, the bytes checked only once the answer is known to be asked
    /// for.
    fn take_special(
        &mut self,
        id: ObjectId,
        kind: Special,
        found: SpecialFound<'_>,
    ) -> Result<Keep, WalkError> {
        let (blob, slot) = self.asked_slot(id, kind)?;
        let answer = match found {
            SpecialFound::Kept(text) => Answer::Kept(text),
            SpecialFound::Body(bytes) => Answer::Checked(fsck::check_special(kind, bytes)),
        };

        self.settle_special(id, kind, blob, slot, answer)
    }

    /// Where the blob `id` handed out as `kind` waits for its answer: its place among the walk's
    /// special files, and the name's.
    fn asked_slot(&self, id: ObjectId, kind: Special) -> Result<(u32, usize), WalkError> {
        let unasked = WalkError::Unasked { id };
        let at = self.ids.get(&id).ok_or(unasked)?;
        let blob = node(&self.nodes, at)?.special;
        let names = self
            .specials
            .get(index(blob)?)
            .filter(|s| s.node == at)
            .ok_or(unasked)?
            .names;
        let slot = names
            .iter()
            .position(|n| n.is_some_and(|n| n.kind == kind && n.said == Said::Out))
            .ok_or(unasked)?;

        Ok((blob, slot))
    }

    /// Takes `answer` for the blob `id` as `kind`, at `blob` and `slot` ([`Check::asked_slot`]).
    fn settle_special(
        &mut self,
        id: ObjectId,
        kind: Special,
        blob: u32,
        slot: usize,
        answer: Answer<'_>,
    ) -> Result<Keep, WalkError> {
        let (said, keep) = match answer {
            Answer::Kept(None) => (Said::Whole, Keep::Nothing),
            Answer::Kept(Some(text)) => {
                let start = self.texts.len();

                self.ids.budget().reserve(&mut self.texts, text.len())?;
                self.texts.extend_from_slice(text.as_bytes());

                let problem = StoredProblem::Kept {
                    start,
                    len: text.len(),
                };

                (
                    Said::Refused(self.refuse(Stored::Special {
                        blob: id,
                        kind,
                        problem,
                    })?),
                    Keep::Nothing,
                )
            }
            Answer::Checked(checked) => match checked {
                Ok(()) => (Said::Whole, Keep::NoProblem),
                Err(error) => match CodedError::blame(&error) {
                    Blame::Input => (
                        Said::Refused(self.refuse(Stored::Special {
                            blob: id,
                            kind,
                            problem: StoredProblem::Found(error),
                        })?),
                        Keep::Problem(error),
                    ),
                    Blame::Host | Blame::Limit => {
                        return Err(WalkError::Unchecked { id, error });
                    }
                },
            },
        };

        if let Some(Some(name)) = self
            .specials
            .get_mut(index(blob)?)
            .and_then(|s| s.names.get_mut(slot))
        {
            name.said = said;
        }

        self.asked_left = self
            .asked_left
            .checked_sub(1)
            .ok_or(WalkError::Invariant("more special answers than asked"))?;
        self.count(1)?;

        Ok(keep)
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
        // A tree's special file with a problem is the tree's own, ahead of what is below it.
        for named in &self.in_trees {
            let said = self
                .specials
                .get(index(named.blob)?)
                .and_then(|s| s.names.iter().flatten().find(|n| n.kind == named.kind))
                .ok_or(WalkError::Invariant("a tree's special file not kept"))?
                .said;
            let tree = node_mut(&mut self.nodes, named.tree)?;

            match (said, tree.judged.get()) {
                (Said::Refused(r), Judged::Unsettled) => {
                    tree.judged = PackedJudged::new(Judged::Refused(r), self.limits.max_bytes)?;
                }
                (Said::Refused(_), Judged::Open | Judged::Whole | Judged::Refused(_))
                | (Said::Met | Said::Out | Said::Whole, _) => {}
            }
        }

        self.in_trees.clear();
        self.specials.clear();
        self.asked.clear();

        let from = place(self.from, self.limits.max_bytes)?;
        let to = place(self.nodes.len(), self.limits.max_bytes)?;

        for i in from..to {
            self.settle(i)?;
        }

        let root = *node(&self.nodes, self.root.node)?;
        let outcome = match name_problem(&root, self.root.must_be)? {
            Some(problem) => Outcome::Refused(self.refuse(problem)?),
            None => match root.judged.get() {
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
        let max = self.limits.max_bytes;

        self.frames.clear();
        self.ids.budget().reserve(&mut self.frames, 1)?;
        self.frames.push(Frame {
            node: start,
            next: 0,
        });

        while let Some(&frame) = self.frames.last() {
            let n = *node(&self.nodes, frame.node)?;
            let done = match (n.state, n.judged.get()) {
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
                node_mut(&mut self.nodes, frame.node)?.judged =
                    PackedJudged::new(Judged::Whole, max)?;
                continue;
            }

            node_mut(&mut self.nodes, frame.node)?.judged = PackedJudged::new(Judged::Open, max)?;

            let at = n.first.checked_add(frame.next).ok_or(broken)?;
            let edge = *self.edges.get(index(at)?).ok_or(broken)?;
            let child = *node(&self.nodes, edge.node())?;
            let problem = name_problem(&child, Some(edge.named_as()))?;
            let below = match (problem, child.state, child.judged.get()) {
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
                    node: edge.node(),
                    next: 0,
                });
                continue;
            }

            self.count(1)?;

            if let Some(top) = self.frames.last_mut() {
                top.next = top.next.checked_add(1).ok_or(broken)?;
            }

            // A node is open only while it is on the frames above, so a child still open is
            // below itself, which ids that are hashes rule out. The TypeScript counts it whole
            // there, which can settle a root ok that reaches a problem; by the rule (in doubt,
            // no ok) the walk fails.
            let verdict = match (problem, child.judged.get()) {
                (Some(problem), _) => Some(self.refuse(problem)?),
                (None, Judged::Refused(r)) => Some(r),
                (None, Judged::Open) => return Err(WalkError::Cycle { id: child.id }),
                (None, Judged::Unsettled | Judged::Whole) => None,
            };

            if let Some(r) = verdict {
                node_mut(&mut self.nodes, frame.node)?.judged =
                    PackedJudged::new(Judged::Refused(r), max)?;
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
        self.parents.clear();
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
            self.stack.extend(names.iter().map(|e| e.node()));

            if kind == ObjectType::Commit {
                // The first edge names the tree. The rest are parents validated by fsck.
                let parents = names
                    .get(1..)
                    .ok_or(WalkError::Invariant("commit without tree"))?;

                self.ids
                    .budget()
                    .reserve(&mut self.parents, parents.len().max(1))?;
                if parents.is_empty() {
                    self.parents.push((at, at));
                } else {
                    self.parents
                        .extend(parents.iter().map(|parent| (at, parent.node())));
                }
            }
        }

        self.parents.sort_unstable();
        self.parents.dedup();

        Ok(())
    }

    /// A settled root's verdict, as the caller is told it.
    fn verdict_of(&self, outcome: Outcome) -> Result<Result<(), Refusal<'_>>, WalkError> {
        match outcome {
            Outcome::Whole => Ok(Ok(())),
            Outcome::Refused(r) => {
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
                    Stored::Special {
                        blob,
                        kind,
                        problem,
                    } => Refusal::Special {
                        blob,
                        kind,
                        problem: self.problem(problem)?,
                    },
                }))
            }
        }
    }

    /// A special file's problem as the caller is told it: a kept one's text borrowed.
    fn problem(&self, problem: StoredProblem) -> Result<Problem<'_>, WalkError> {
        match problem {
            StoredProblem::Found(error) => Ok(Problem::Found(error)),
            StoredProblem::Kept { start, len } => {
                let broken = WalkError::Invariant("a kept verdict's text out of its place");
                let end = start.checked_add(len).ok_or(broken)?;
                let bytes = self.texts.get(start..end).ok_or(broken)?;

                // Written from a `str`, whole.
                std::str::from_utf8(bytes)
                    .map(Problem::Kept)
                    .map_err(|_| broken)
            }
        }
    }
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
    fn a_name_packs_a_node_below_2_30_with_its_type_and_one_at_2_30_or_past_is_past_the_limit() {
        let max = 1 << 20;
        let last = Edge::new((1 << 30) - 1, ObjectType::Tag, max).unwrap();

        assert_eq!(
            (last.node(), last.named_as()),
            ((1 << 30) - 1, ObjectType::Tag)
        );

        for (node, named_as) in [(0, ObjectType::Commit), ((1 << 30) - 1, ObjectType::Blob)] {
            let edge = Edge::new(node, named_as, max).unwrap();

            assert_eq!((edge.node(), edge.named_as()), (node, named_as));
        }

        for node in [1 << 30, (1 << 30) + 1, u32::MAX] {
            assert_eq!(
                Edge::new(node, ObjectType::Commit, max),
                Err(WalkError::TooLarge { max }),
                "{node}"
            );
        }
    }
}

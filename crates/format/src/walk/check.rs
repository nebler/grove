use super::names::{self, Name};
use super::{Found, IdMap, Limits, Read, Scope, WalkError};
use crate::fsck::{self, FsckError, Special, SpecialFile};
use crate::object::{ObjectId, ObjectType};
use crate::{Blame, CodedError};
use std::fmt;

pub struct Check {
    limits: Limits,
    phase: Phase,
    ids: IdMap,
    nodes: Vec<Node>,
    edges: Vec<Edge>,
    refusals: Vec<Stored>,
    stack: Vec<NodeIndex>,
    handed: Vec<ObjectId>,
    unanswered: usize,
    root: Root,
    first_node_of_root: usize,
    names: Vec<Name>,
    named_ids: Vec<ObjectId>,
    frames: Vec<Frame>,
    specials: Vec<SpecialBlob>,
    in_trees: Vec<InTree>,
    specials_asked: Vec<SpecialFile>,
    specials_unanswered: usize,
    kept_texts: Vec<u8>,
    checked: Vec<ObjectId>,
    parents: Vec<ParentRow>,
    whole_roots: u32,
    work: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Phase {
    Idle,
    Walking,
    Specials,
    Settled(Outcome),
    Broken,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Outcome {
    Whole,
    Refused(RefusalIndex),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Root {
    node: NodeIndex,
    must_be: Option<ObjectType>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Node {
    id: ObjectId,
    state: State,
    judged: PackedJudged,
    first_edge: u32,
    edge_count: u32,
    reached_by: u32,
    special: SpecialIndex,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
struct NodeIndex(u32);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct RefusalIndex(u32);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct SpecialIndex(u32);

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
struct ParentRow {
    commit: NodeIndex,
    parent: NodeIndex,
}

impl ParentRow {
    fn root(commit: NodeIndex) -> Self {
        Self {
            commit,
            parent: commit,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum State {
    Queued,
    Out,
    Missing,
    Found { kind: ObjectType, quarantined: bool },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Judged {
    Unsettled,
    OnPath,
    Whole,
    Refused(RefusalIndex),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct PackedJudged(u32);

impl PackedJudged {
    const UNSETTLED: Self = Self(0);
    const ON_PATH: Self = Self(1);
    const WHOLE: Self = Self(2);
    const FIRST_REFUSAL: u32 = 3;

    fn get(self) -> Judged {
        match self {
            Self::UNSETTLED => Judged::Unsettled,
            Self::ON_PATH => Judged::OnPath,
            Self::WHOLE => Judged::Whole,
            #[expect(
                clippy::arithmetic_side_effects,
                reason = "every value under FIRST_REFUSAL is matched above"
            )]
            Self(r) => Judged::Refused(RefusalIndex(r - Self::FIRST_REFUSAL)),
        }
    }

    fn new(judged: Judged, max: usize) -> Result<Self, WalkError> {
        match judged {
            Judged::Unsettled => Ok(Self::UNSETTLED),
            Judged::OnPath => Ok(Self::ON_PATH),
            Judged::Whole => Ok(Self::WHOLE),
            Judged::Refused(RefusalIndex(r)) => r
                .checked_add(Self::FIRST_REFUSAL)
                .map(Self)
                .ok_or(WalkError::TooLarge { max }),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Edge(u32);

const EDGE_KIND_SHIFT: u32 = 30;

const EDGE_NODES: u32 = 1 << EDGE_KIND_SHIFT;

impl Edge {
    fn new(
        NodeIndex(node): NodeIndex,
        named_as: ObjectType,
        max: usize,
    ) -> Result<Self, WalkError> {
        if node >= EDGE_NODES {
            return Err(WalkError::TooLarge { max });
        }

        let kind: u32 = match named_as {
            ObjectType::Commit => 0,
            ObjectType::Tree => 1,
            ObjectType::Blob => 2,
            ObjectType::Tag => 3,
        };

        Ok(Self(node | kind << EDGE_KIND_SHIFT))
    }

    fn node(self) -> NodeIndex {
        NodeIndex(self.0 & (EDGE_NODES - 1))
    }

    fn named_as(self) -> ObjectType {
        match self.0 >> EDGE_KIND_SHIFT {
            0 => ObjectType::Commit,
            1 => ObjectType::Tree,
            2 => ObjectType::Blob,
            _ => ObjectType::Tag,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Frame {
    node: NodeIndex,
    current_name: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct SpecialBlob {
    node: NodeIndex,
    names: [Option<SpecialName>; 2],
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct SpecialName {
    kind: Special,
    said: Said,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Said {
    Met,
    Out,
    Whole,
    Refused(RefusalIndex),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct InTree {
    tree: NodeIndex,
    blob: SpecialIndex,
    kind: Special,
}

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

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum StoredProblem {
    Found(FsckError),
    Kept { start: usize, len: usize },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CheckStep<'a> {
    Look(&'a [ObjectId]),
    Wait,
    Special(&'a [SpecialFile]),
    Settled(Result<(), Refusal<'a>>),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SpecialFound<'a> {
    Kept(Option<&'a str>),
    Body(&'a [u8]),
}

enum Answer<'a> {
    Kept(Option<&'a str>),
    Checked(Result<(), FsckError>),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Keep {
    Nothing,
    NoProblem,
    Problem(FsckError),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Refusal<'a> {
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
        problem: Problem<'a>,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Problem<'a> {
    Found(FsckError),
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

enum Next {
    Look,
    Wait,
    Special,
    Settled,
}

fn type_of(read: Read) -> ObjectType {
    match read {
        Read::Commit => ObjectType::Commit,
        Read::Tree => ObjectType::Tree,
        Read::Tag => ObjectType::Tag,
    }
}

fn place(n: usize, max: usize) -> Result<u32, WalkError> {
    u32::try_from(n).map_err(|_| WalkError::TooLarge { max })
}

fn index(n: u32) -> Result<usize, WalkError> {
    usize::try_from(n).map_err(|_| WalkError::Invariant("a place past a usize"))
}

fn node(nodes: &[Node], NodeIndex(i): NodeIndex) -> Result<&Node, WalkError> {
    nodes
        .get(index(i)?)
        .ok_or(WalkError::Invariant("a node that is not there"))
}

fn node_mut(nodes: &mut [Node], NodeIndex(i): NodeIndex) -> Result<&mut Node, WalkError> {
    nodes
        .get_mut(index(i)?)
        .ok_or(WalkError::Invariant("a node that is not there"))
}

fn commit_parents(names: &[Edge]) -> Result<&[Edge], WalkError> {
    let (_tree, parents) = names
        .split_first()
        .ok_or(WalkError::Invariant("commit without tree"))?;

    Ok(parents)
}

fn special(specials: &[SpecialBlob], SpecialIndex(i): SpecialIndex) -> Option<&SpecialBlob> {
    specials.get(usize::try_from(i).ok()?)
}

fn special_mut(
    specials: &mut [SpecialBlob],
    SpecialIndex(i): SpecialIndex,
) -> Option<&mut SpecialBlob> {
    specials.get_mut(usize::try_from(i).ok()?)
}

fn is_settled_or_not_there(n: &Node) -> bool {
    match (n.state, n.judged.get()) {
        (State::Found { .. }, Judged::Unsettled | Judged::OnPath) => false,
        (State::Found { .. }, Judged::Whole | Judged::Refused(_))
        | (State::Queued | State::Out | State::Missing, _) => true,
    }
}

fn must_be_settled_first(child: &Node) -> bool {
    match (child.state, child.judged.get()) {
        (State::Found { .. }, Judged::Unsettled) => true,
        (State::Queued | State::Out | State::Missing, _)
        | (State::Found { .. }, Judged::OnPath | Judged::Whole | Judged::Refused(_)) => false,
    }
}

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
            unanswered: 0,
            root: Root {
                node: NodeIndex(0),
                must_be: None,
            },
            first_node_of_root: 0,
            names: Vec::new(),
            named_ids: Vec::new(),
            frames: Vec::new(),
            specials: Vec::new(),
            in_trees: Vec::new(),
            specials_asked: Vec::new(),
            specials_unanswered: 0,
            kept_texts: Vec::new(),
            checked: Vec::new(),
            parents: Vec::new(),
            whole_roots: 0,
            work: 0,
        }
    }

    pub fn root(&mut self, id: ObjectId, must_be: Option<ObjectType>) -> Result<(), WalkError> {
        let taken = match self.phase {
            Phase::Broken => return Err(WalkError::Broken),
            Phase::Walking | Phase::Specials => Err(WalkError::RootOpen),
            Phase::Idle | Phase::Settled(_) => self.take_root(id, must_be),
        };

        self.broken_by(taken)
    }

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
            Next::Special => Ok(CheckStep::Special(&self.specials_asked)),
            Next::Settled => {
                let readable = self.verdict().map(|_| ());

                self.broken_by(readable)?;
                self.verdict().map(CheckStep::Settled)
            }
        }
    }

    pub fn answer(&mut self, id: ObjectId, found: Found<'_>) -> Result<(), WalkError> {
        let taken = match self.phase {
            Phase::Broken => return Err(WalkError::Broken),
            Phase::Idle | Phase::Walking | Phase::Specials | Phase::Settled(_) => {
                self.take(id, found)
            }
        };

        self.broken_by(taken)
    }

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

    pub fn special_files(&self) -> Result<&[SpecialFile], WalkError> {
        match self.phase {
            Phase::Specials => Ok(&self.specials_asked),
            Phase::Idle | Phase::Walking | Phase::Settled(_) => Ok(&[]),
            Phase::Broken => Err(WalkError::Broken),
        }
    }

    pub fn verdict(&self) -> Result<Result<(), Refusal<'_>>, WalkError> {
        match self.phase {
            Phase::Settled(outcome) => self.verdict_of(outcome),
            Phase::Broken => Err(WalkError::Broken),
            Phase::Idle | Phase::Walking | Phase::Specials => Err(WalkError::Unsettled),
        }
    }

    pub fn checked(&self) -> Result<&[ObjectId], WalkError> {
        self.check_whole()?;

        Ok(&self.checked)
    }

    pub fn parent_count(&self) -> Result<usize, WalkError> {
        self.check_whole()?;

        Ok(self.parents.len())
    }

    pub fn parents(
        &mut self,
        start: usize,
        limit: usize,
    ) -> Result<
        impl ExactSizeIterator<Item = Result<(ObjectId, ObjectId), WalkError>> + '_,
        WalkError,
    > {
        let total = self.parent_count()?;
        let start = start.min(total);
        let end = start.saturating_add(limit).min(total);
        let rows = self
            .parents
            .get(start..end)
            .ok_or(WalkError::Invariant("parent page past the end"))?;
        let (nodes, work) = (&self.nodes, &mut self.work);

        Ok(rows.iter().map(move |&ParentRow { commit, parent }| {
            *work = work
                .checked_add(1)
                .ok_or(WalkError::Invariant("work past a u64"))?;

            Ok((node(nodes, commit)?.id, node(nodes, parent)?.id))
        }))
    }

    pub fn reached(&self, id: &ObjectId) -> Result<bool, WalkError> {
        self.check_whole()?;

        let Some(i) = self.node_of(id) else {
            return Ok(false);
        };

        Ok(node(&self.nodes, i)?.reached_by == self.whole_roots)
    }

    pub fn forget(&mut self) -> Result<(), WalkError> {
        self.check_unbroken()?;

        let work = self.work;

        *self = Self::new(self.limits);
        self.work = work;

        Ok(())
    }

    pub fn check_unbroken(&self) -> Result<(), WalkError> {
        match self.phase {
            Phase::Broken => Err(WalkError::Broken),
            Phase::Idle | Phase::Walking | Phase::Specials | Phase::Settled(_) => Ok(()),
        }
    }

    pub fn work(&self) -> u64 {
        self.work
    }

    pub fn bytes(&self) -> usize {
        self.ids.bytes()
    }

    fn special_place_this_root_gave(
        &self,
        blob: NodeIndex,
    ) -> Result<Option<SpecialIndex>, WalkError> {
        let held = node(&self.nodes, blob)?.special;

        Ok(special(&self.specials, held)
            .filter(|s| s.node == blob)
            .map(|_| held))
    }

    fn node_of(&self, id: &ObjectId) -> Option<NodeIndex> {
        self.ids.get(id).map(NodeIndex)
    }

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

    fn broken_by<T>(&mut self, r: Result<T, WalkError>) -> Result<T, WalkError> {
        if r.is_err() {
            self.phase = Phase::Broken;
        }

        r
    }

    fn count(&mut self, n: usize) -> Result<(), WalkError> {
        self.work = u64::try_from(n)
            .ok()
            .and_then(|n| self.work.checked_add(n))
            .ok_or(WalkError::Invariant("work past a u64"))?;

        Ok(())
    }

    fn take_root(&mut self, id: ObjectId, must_be: Option<ObjectType>) -> Result<(), WalkError> {
        self.count(1)?;
        self.first_node_of_root = self.nodes.len();
        self.checked.clear();
        self.named_ids.clear();
        self.ids.budget().reserve(&mut self.named_ids, 1)?;
        self.named_ids.push(id);
        self.meet_named()?;

        let at = self
            .node_of(&id)
            .ok_or(WalkError::Invariant("a root met and not held"))?;

        self.ids.budget().reserve(&mut self.stack, 1)?;
        self.queue(at)?;
        self.root = Root { node: at, must_be };
        self.phase = Phase::Walking;

        Ok(())
    }

    fn meet_named(&mut self) -> Result<(), WalkError> {
        let budget = self.ids.budget();

        budget.reserve(&mut self.nodes, self.named_ids.len())?;

        for &id in self.ids.insert(&self.named_ids)? {
            self.nodes.push(Node {
                id,
                state: State::Queued,
                judged: PackedJudged::UNSETTLED,
                first_edge: 0,
                edge_count: 0,
                reached_by: 0,
                special: SpecialIndex(0),
            });
        }

        if self.nodes.len() == self.ids.len() {
            Ok(())
        } else {
            Err(WalkError::Invariant("a node for an id not met"))
        }
    }

    fn queue(&mut self, at: NodeIndex) -> Result<(), WalkError> {
        match node(&self.nodes, at)?.state {
            State::Queued => self.stack.push(at),
            State::Out | State::Missing | State::Found { .. } => {}
        }

        Ok(())
    }

    fn advance(&mut self, max_ids: usize) -> Result<Next, WalkError> {
        match self.phase {
            Phase::Idle => return Err(WalkError::NoRoot),
            Phase::Settled(_) => return Ok(Next::Settled),
            Phase::Broken => return Err(WalkError::Broken),
            Phase::Specials if self.specials_unanswered > 0 => return Ok(Next::Wait),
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
            self.unanswered = self
                .unanswered
                .checked_add(self.handed.len())
                .ok_or(WalkError::Invariant("more out than ids"))?;

            return Ok(Next::Look);
        }

        if self.unanswered > 0 {
            return Ok(Next::Wait);
        }

        if self.ask_specials()? {
            return Ok(Next::Special);
        }

        self.finish()?;

        Ok(Next::Settled)
    }

    fn take(&mut self, id: ObjectId, found: Found<'_>) -> Result<(), WalkError> {
        let unasked = WalkError::Unasked { id };
        let at = self.node_of(&id).ok_or(unasked)?;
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
        self.unanswered = self
            .unanswered
            .checked_sub(1)
            .ok_or(WalkError::Invariant("more answers than ids out"))?;
        self.count(1)?;

        match found {
            Found::Body(read, body) => self.visit(at, id, read, body),
            Found::Missing | Found::Whole(_) | Found::Unread(_) | Found::Spent => Ok(()),
        }
    }

    fn visit(
        &mut self,
        at: NodeIndex,
        id: ObjectId,
        read: Read,
        body: &[u8],
    ) -> Result<(), WalkError> {
        if self.refused_by_gits_check(at, id, read, body)? {
            return Ok(());
        }

        self.meet_what_it_names(id, read, body)?;
        self.record_its_names_as_edges(at)?;

        match read {
            Read::Tree => self.meet_specials(at, body),
            Read::Commit | Read::Tag => Ok(()),
        }
    }

    fn refused_by_gits_check(
        &mut self,
        at: NodeIndex,
        id: ObjectId,
        read: Read,
        body: &[u8],
    ) -> Result<bool, WalkError> {
        let kind = type_of(read);
        let budget = self.ids.budget();
        let room_left = budget
            .max()
            .checked_sub(budget.held())
            .ok_or(WalkError::Invariant("a walk holding past its limit"))?;
        let Err(error) = fsck::check_within(kind, body, room_left) else {
            return Ok(false);
        };

        match CodedError::blame(&error) {
            Blame::Input => {
                let r = self.refuse(Stored::Malformed { id, kind, error })?;

                node_mut(&mut self.nodes, at)?.judged =
                    PackedJudged::new(Judged::Refused(r), self.limits.max_bytes)?;

                Ok(true)
            }
            Blame::Limit => Err(WalkError::TooLarge {
                max: self.limits.max_bytes,
            }),
            Blame::Host => Err(WalkError::Unchecked { id, error }),
        }
    }

    fn meet_what_it_names(
        &mut self,
        id: ObjectId,
        read: Read,
        body: &[u8],
    ) -> Result<(), WalkError> {
        names::names(
            id,
            read,
            body,
            Scope::Everything,
            &mut self.names,
            self.ids.budget(),
        )?;
        self.count(self.names.len())?;
        self.named_ids.clear();
        self.ids
            .budget()
            .reserve(&mut self.named_ids, self.names.len())?;
        self.named_ids.extend(self.names.iter().map(|n| n.id));
        self.meet_named()
    }

    fn record_its_names_as_edges(&mut self, at: NodeIndex) -> Result<(), WalkError> {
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
                .node_of(&name.id)
                .ok_or(WalkError::Invariant("a name met and not held"))?;

            self.edges.push(Edge::new(named, name.named_as, max)?);
            self.queue(named)?;
        }

        let n = node_mut(&mut self.nodes, at)?;

        n.first_edge = first;
        n.edge_count = count;

        Ok(())
    }

    fn meet_specials(&mut self, at: NodeIndex, body: &[u8]) -> Result<(), WalkError> {
        let max = self.limits.max_bytes;

        for file in fsck::special_files(body) {
            self.count(1)?;

            let blob = self.node_of(&file.id).ok_or(WalkError::Invariant(
                "a special file not among the tree's names",
            ))?;
            let place_of = match self.special_place_this_root_gave(blob)? {
                Some(held) => held,
                None => {
                    let fresh = SpecialIndex(place(self.specials.len(), max)?);

                    self.ids.budget().reserve(&mut self.specials, 1)?;
                    self.specials.push(SpecialBlob {
                        node: blob,
                        names: [None, None],
                    });
                    node_mut(&mut self.nodes, blob)?.special = fresh;
                    fresh
                }
            };
            let names = &mut special_mut(&mut self.specials, place_of)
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

    fn ask_specials(&mut self) -> Result<bool, WalkError> {
        let slots = self
            .specials
            .len()
            .checked_mul(2)
            .ok_or(WalkError::Invariant("special files past the address space"))?;

        self.specials_asked.clear();
        self.ids.budget().reserve(&mut self.specials_asked, slots)?;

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
                self.specials_asked.push(SpecialFile {
                    id: n.id,
                    kind: name.kind,
                });
            }
        }

        self.specials_unanswered = self.specials_asked.len();

        if self.specials_asked.is_empty() {
            return Ok(false);
        }

        self.phase = Phase::Specials;

        Ok(true)
    }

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

    fn asked_slot(&self, id: ObjectId, kind: Special) -> Result<(SpecialIndex, usize), WalkError> {
        let unasked = WalkError::Unasked { id };
        let at = self.node_of(&id).ok_or(unasked)?;
        let blob = node(&self.nodes, at)?.special;
        let names = special(&self.specials, blob)
            .filter(|s| s.node == at)
            .ok_or(unasked)?
            .names;
        let slot = names
            .iter()
            .position(|n| n.is_some_and(|n| n.kind == kind && n.said == Said::Out))
            .ok_or(unasked)?;

        Ok((blob, slot))
    }

    fn settle_special(
        &mut self,
        id: ObjectId,
        kind: Special,
        blob: SpecialIndex,
        slot: usize,
        answer: Answer<'_>,
    ) -> Result<Keep, WalkError> {
        let (said, keep) = match answer {
            Answer::Kept(None) => (Said::Whole, Keep::Nothing),
            Answer::Kept(Some(text)) => {
                let start = self.kept_texts.len();

                self.ids
                    .budget()
                    .reserve(&mut self.kept_texts, text.len())?;
                self.kept_texts.extend_from_slice(text.as_bytes());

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

        if let Some(Some(name)) =
            special_mut(&mut self.specials, blob).and_then(|s| s.names.get_mut(slot))
        {
            name.said = said;
        }

        self.specials_unanswered = self
            .specials_unanswered
            .checked_sub(1)
            .ok_or(WalkError::Invariant("more special answers than asked"))?;
        self.count(1)?;

        Ok(keep)
    }

    fn refuse(&mut self, problem: Stored) -> Result<RefusalIndex, WalkError> {
        let at = RefusalIndex(place(self.refusals.len(), self.limits.max_bytes)?);

        self.ids.budget().reserve(&mut self.refusals, 1)?;
        self.refusals.push(problem);

        Ok(at)
    }

    fn finish(&mut self) -> Result<(), WalkError> {
        for named in &self.in_trees {
            let said = special(&self.specials, named.blob)
                .and_then(|s| s.names.iter().flatten().find(|n| n.kind == named.kind))
                .ok_or(WalkError::Invariant("a tree's special file not kept"))?
                .said;
            let tree = node_mut(&mut self.nodes, named.tree)?;

            match (said, tree.judged.get()) {
                (Said::Refused(r), Judged::Unsettled) => {
                    tree.judged = PackedJudged::new(Judged::Refused(r), self.limits.max_bytes)?;
                }
                (Said::Refused(_), Judged::OnPath | Judged::Whole | Judged::Refused(_))
                | (Said::Met | Said::Out | Said::Whole, _) => {}
            }
        }

        self.in_trees.clear();
        self.specials.clear();
        self.specials_asked.clear();

        let from = place(self.first_node_of_root, self.limits.max_bytes)?;
        let to = place(self.nodes.len(), self.limits.max_bytes)?;

        for i in from..to {
            self.settle(NodeIndex(i))?;
        }

        let root = *node(&self.nodes, self.root.node)?;
        let outcome = match name_problem(&root, self.root.must_be)? {
            Some(problem) => Outcome::Refused(self.refuse(problem)?),
            None => match root.judged.get() {
                Judged::Whole => Outcome::Whole,
                Judged::Refused(r) => Outcome::Refused(r),
                Judged::Unsettled | Judged::OnPath => {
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

    fn settle(&mut self, start: NodeIndex) -> Result<(), WalkError> {
        let max = self.limits.max_bytes;

        self.frames.clear();
        self.ids.budget().reserve(&mut self.frames, 1)?;
        self.frames.push(Frame {
            node: start,
            current_name: 0,
        });

        while let Some(&frame) = self.frames.last() {
            let n = *node(&self.nodes, frame.node)?;

            if is_settled_or_not_there(&n) {
                self.frames.pop();
                self.count(1)?;
                continue;
            }

            if frame.current_name == n.edge_count {
                node_mut(&mut self.nodes, frame.node)?.judged =
                    PackedJudged::new(Judged::Whole, max)?;
                continue;
            }

            node_mut(&mut self.nodes, frame.node)?.judged = PackedJudged::new(Judged::OnPath, max)?;

            let (child_at, child, problem) = self.name_of(&n, frame.current_name)?;

            if problem.is_none() && must_be_settled_first(&child) {
                self.ids.budget().reserve(&mut self.frames, 1)?;
                self.frames.push(Frame {
                    node: child_at,
                    current_name: 0,
                });
                continue;
            }

            self.count(1)?;
            self.move_to_next_name()?;
            self.carry_up_the_verdict_of(frame.node, &child, problem)?;
        }

        Ok(())
    }

    fn name_of(&self, n: &Node, name: u32) -> Result<(NodeIndex, Node, Option<Stored>), WalkError> {
        let broken = WalkError::Invariant("a name past the names");
        let at = n.first_edge.checked_add(name).ok_or(broken)?;
        let edge = *self.edges.get(index(at)?).ok_or(broken)?;
        let child = *node(&self.nodes, edge.node())?;
        let problem = name_problem(&child, Some(edge.named_as()))?;

        Ok((edge.node(), child, problem))
    }

    fn move_to_next_name(&mut self) -> Result<(), WalkError> {
        let top = self
            .frames
            .last_mut()
            .ok_or(WalkError::Invariant("a name settled with no frame"))?;

        top.current_name = top
            .current_name
            .checked_add(1)
            .ok_or(WalkError::Invariant("a name past the names"))?;

        Ok(())
    }

    fn carry_up_the_verdict_of(
        &mut self,
        parent: NodeIndex,
        child: &Node,
        problem: Option<Stored>,
    ) -> Result<(), WalkError> {
        let verdict = match (problem, child.judged.get()) {
            (Some(problem), _) => Some(self.refuse(problem)?),
            (None, Judged::Refused(r)) => Some(r),
            (None, Judged::OnPath) => return Err(WalkError::Cycle { id: child.id }),
            (None, Judged::Unsettled | Judged::Whole) => None,
        };

        if let Some(r) = verdict {
            node_mut(&mut self.nodes, parent)?.judged =
                PackedJudged::new(Judged::Refused(r), self.limits.max_bytes)?;
        }

        Ok(())
    }

    fn list_checked(&mut self) -> Result<(), WalkError> {
        let number = self
            .whole_roots
            .checked_add(1)
            .ok_or(WalkError::Invariant("over 2^32 roots"))?;

        self.whole_roots = number;
        self.checked.clear();
        self.parents.clear();
        self.stack.clear();
        self.ids.budget().reserve(&mut self.stack, 1)?;
        self.stack.push(self.root.node);

        while let Some(at) = self.stack.pop() {
            self.count(1)?;

            let n = node_mut(&mut self.nodes, at)?;

            if n.reached_by == number {
                continue;
            }

            n.reached_by = number;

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

            let (id, first, count) = (n.id, index(n.first_edge)?, index(n.edge_count)?);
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
                let parents = commit_parents(names)?;

                self.ids
                    .budget()
                    .reserve(&mut self.parents, parents.len().max(1))?;
                if parents.is_empty() {
                    self.parents.push(ParentRow::root(at));
                } else {
                    self.parents.extend(parents.iter().map(|parent| ParentRow {
                        commit: at,
                        parent: parent.node(),
                    }));
                }
            }
        }

        self.parents.sort_unstable();
        self.parents.dedup();

        Ok(())
    }

    fn verdict_of(&self, outcome: Outcome) -> Result<Result<(), Refusal<'_>>, WalkError> {
        match outcome {
            Outcome::Whole => Ok(Ok(())),
            Outcome::Refused(r) => {
                let stored = self
                    .refusals
                    .get(index(r.0)?)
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

    fn problem(&self, problem: StoredProblem) -> Result<Problem<'_>, WalkError> {
        match problem {
            StoredProblem::Found(error) => Ok(Problem::Found(error)),
            StoredProblem::Kept { start, len } => {
                let broken = WalkError::Invariant("a kept verdict's text out of its place");
                let end = start.checked_add(len).ok_or(broken)?;
                let bytes = self.kept_texts.get(start..end).ok_or(broken)?;

                std::str::from_utf8(bytes)
                    .map(Problem::Kept)
                    .map_err(|_| broken)
            }
        }
    }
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
    fn a_name_packs_a_node_below_2_30_with_its_type_and_one_at_2_30_or_past_is_past_the_limit() {
        let max = 1 << 20;
        let last = Edge::new(NodeIndex((1 << 30) - 1), ObjectType::Tag, max).unwrap();

        assert_eq!(
            (last.node(), last.named_as()),
            (NodeIndex((1 << 30) - 1), ObjectType::Tag)
        );

        for (node, named_as) in [(0, ObjectType::Commit), ((1 << 30) - 1, ObjectType::Blob)] {
            let edge = Edge::new(NodeIndex(node), named_as, max).unwrap();

            assert_eq!((edge.node(), edge.named_as()), (NodeIndex(node), named_as));
        }

        for node in [1 << 30, (1 << 30) + 1, u32::MAX] {
            assert_eq!(
                Edge::new(NodeIndex(node), ObjectType::Commit, max),
                Err(WalkError::TooLarge { max }),
                "{node}"
            );
        }
    }
}

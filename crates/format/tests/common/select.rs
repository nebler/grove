//! A store that answers `walk::Select` and `walk::Plan` as `packages/store/src/db.ts` answers
//! select.ts and send.ts: each ask with the lookup it names, from a map of objects. Its own
//! objects are built by hand here, or are what real git made.

use super::Objects;
use grove_format::object::{Entry as TreeEntry, ObjectId, ObjectType, encode_tree, hash};
use grove_format::walk::{
    Entry, Found, Limits, Page, Plan, PlanStep, Read, Select, SelectStep, WalkError,
};
use std::cell::Cell;
use std::collections::{BTreeMap, BTreeSet, VecDeque};

pub(crate) const NO_LIMIT: Limits = Limits {
    max_bytes: usize::MAX,
};

/// What a selection asked for, step by step.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Asked {
    Look(Vec<ObjectId>),
    Expand(Vec<ObjectId>),
    Commits(Vec<ObjectId>),
    Trees(Vec<ObjectId>),
    TagRefs,
    Tags(Vec<ObjectId>),
}

impl Asked {
    /// The ids asked about, each to be answered; none for a page's ask.
    pub(crate) fn ids(&self) -> &[ObjectId] {
        match self {
            Self::Look(ids)
            | Self::Expand(ids)
            | Self::Commits(ids)
            | Self::Trees(ids)
            | Self::Tags(ids) => ids,
            Self::TagRefs => &[],
        }
    }
}

/// A finished selection: what it asked, what it sends and what it found the client has.
pub(crate) struct Selected {
    pub(crate) asked: Vec<Asked>,
    pub(crate) selected: Vec<ObjectId>,
    pub(crate) known: BTreeSet<ObjectId>,
    pub(crate) select: Select,
}

/// A made plan: the ids whose bases it asked for, ask by ask, its entries in order, and its
/// counts.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Planned {
    pub(crate) asked: Vec<Vec<ObjectId>>,
    pub(crate) entries: Vec<Entry>,
    pub(crate) objects: usize,
    pub(crate) deltas: usize,
}

#[derive(Default)]
pub(crate) struct Store {
    pub(crate) objects: Objects,
    /// The tag refs' ids, in the refs' order.
    pub(crate) tag_refs: Vec<ObjectId>,
    /// The base each object stored as a delta was stored against.
    pub(crate) bases: BTreeMap<ObjectId, ObjectId>,
    /// Whether a step's ids are answered in the order of the ids, as SQLite returns the rows
    /// of an `IN` over its key, rather than in the order handed out.
    pub(crate) by_id: bool,
    /// How many ids an expansion's pages hold, the last with the rest; 0 for one page.
    pub(crate) page: usize,
    /// The most bytes a selection driven here held after any call, error or not.
    pub(crate) peak: Cell<usize>,
}

impl Store {
    pub(crate) fn put(&mut self, kind: ObjectType, data: Vec<u8>) -> ObjectId {
        let id = hash(kind, &data);

        self.objects.insert(id, (kind, data));
        id
    }

    pub(crate) fn blob(&mut self, data: &str) -> ObjectId {
        self.put(ObjectType::Blob, data.as_bytes().to_vec())
    }

    /// A tree of `entries`, sorted as git sorts them.
    pub(crate) fn tree(&mut self, entries: &[(&str, &str, ObjectId)]) -> ObjectId {
        let entries: Vec<TreeEntry<'_>> = entries
            .iter()
            .map(|(mode, name, id)| TreeEntry {
                mode: mode.as_bytes(),
                name: name.as_bytes(),
                id: *id,
            })
            .collect();

        self.put(ObjectType::Tree, encode_tree(&entries).unwrap())
    }

    /// A commit of `tree` and `parents`, made at `time`.
    pub(crate) fn commit(&mut self, tree: ObjectId, parents: &[ObjectId], time: u64) -> ObjectId {
        let parents: String = parents.iter().map(|p| format!("parent {p}\n")).collect();
        let body = format!(
            "tree {tree}\n{parents}author a <a> {time} +0000\ncommitter c <c> {time} +0000\n\nm\n"
        );

        self.put(ObjectType::Commit, body.into_bytes())
    }

    /// An annotated tag of `object`, which it says is a `kind`.
    pub(crate) fn tag(&mut self, object: ObjectId, kind: ObjectType, name: &str) -> ObjectId {
        let body = format!(
            "object {object}\ntype {}\ntag {name}\ntagger t <t> 1 +0000\n\nm\n",
            kind.name()
        );

        self.put(ObjectType::Tag, body.into_bytes())
    }

    /// The selection of what `wants` reach beyond `common`, answered at once, a step's ids in
    /// the order handed out.
    pub(crate) fn select(
        &self,
        wants: &[ObjectId],
        common: &[ObjectId],
        include_tag: bool,
    ) -> Result<Selected, WalkError> {
        self.select_with(wants, common, include_tag, 400, NO_LIMIT)
    }

    pub(crate) fn select_with(
        &self,
        wants: &[ObjectId],
        common: &[ObjectId],
        include_tag: bool,
        max_ids: usize,
        limits: Limits,
    ) -> Result<Selected, WalkError> {
        let mut select = Select::new(wants, common, include_tag, limits)?;
        let mut asked = Vec::new();

        self.peak.set(self.peak.get().max(select.bytes()));

        loop {
            let step = select.step(max_ids).map(|step| match step {
                SelectStep::Done => None,
                SelectStep::Wait => panic!("a wait with every id answered"),
                SelectStep::TagRefs => Some(Asked::TagRefs),
                SelectStep::Expand(ids) => Some(Asked::Expand(ids.to_vec())),
                SelectStep::Look(ids) => Some(Asked::Look(ids.to_vec())),
                SelectStep::Commits(ids) => Some(Asked::Commits(ids.to_vec())),
                SelectStep::Trees(ids) => Some(Asked::Trees(ids.to_vec())),
                SelectStep::Tags(ids) => Some(Asked::Tags(ids.to_vec())),
            });
            let answered = match self.noted(&select, step)? {
                None => break,
                Some(ask) => {
                    let answered = self.answer(&mut select, &ask);

                    asked.push(ask);
                    answered
                }
            };

            self.noted(&select, answered)?;
        }

        Ok(Selected {
            asked,
            selected: select.selected()?.to_vec(),
            known: select.known()?.collect(),
            select,
        })
    }

    /// Notes what `select` holds, and hands on `r`.
    fn noted<T>(&self, select: &Select, r: Result<T, WalkError>) -> Result<T, WalkError> {
        self.peak.set(self.peak.get().max(select.bytes()));

        r
    }

    /// Answers `ask`: each id with what its lookup finds, a step's ids in the order handed out
    /// or of the ids; an expansion and the tag refs with their pages.
    fn answer(&self, select: &mut Select, ask: &Asked) -> Result<(), WalkError> {
        match ask {
            Asked::TagRefs => {
                for page in self.tag_refs.chunks(2) {
                    let r = select.page(Page::More(page));

                    self.noted(select, r)?;
                }

                select.page(Page::Last(&[]))
            }
            Asked::Expand(ids) => {
                let expanded = self.ancestors(ids);
                let (more, last) = match self.page {
                    0 => (&[][..], &expanded[..]),
                    n => expanded.split_at(expanded.len() / n * n),
                };

                for page in more.chunks(self.page.max(1)) {
                    let r = select.page(Page::More(page));

                    self.noted(select, r)?;
                }

                select.page(Page::Last(last))
            }
            Asked::Look(_) | Asked::Commits(_) | Asked::Trees(_) | Asked::Tags(_) => {
                let mut answering = ask.ids().to_vec();

                if self.by_id {
                    answering.sort_unstable();
                }

                for id in &answering {
                    let r = select.answer(*id, self.found(ask, id));

                    self.noted(select, r)?;
                }

                Ok(())
            }
        }
    }

    /// What the lookup of `ask` finds of `id`.
    pub(crate) fn found(&self, ask: &Asked, id: &ObjectId) -> Found<'_> {
        let Some((kind, body)) = self.objects.get(id) else {
            return Found::Missing;
        };

        match (ask, kind) {
            // lookUp, then objects of the commits and tags.
            (Asked::Look(_), ObjectType::Commit) => Found::Body(Read::Commit, body),
            (Asked::Look(_), ObjectType::Tag) => Found::Body(Read::Tag, body),
            (Asked::Look(_), ObjectType::Tree | ObjectType::Blob) => Found::Unread(*kind),
            // lookUpOfType(.., "commit"), then objects.
            (Asked::Commits(_), ObjectType::Commit) => Found::Body(Read::Commit, body),
            // lookUp, then objects for every type except blobs.
            (Asked::Trees(_), ObjectType::Tree) => Found::Body(Read::Tree, body),
            (Asked::Trees(_), ObjectType::Commit) => Found::Body(Read::Commit, body),
            (Asked::Trees(_), ObjectType::Tag) => Found::Body(Read::Tag, body),
            (Asked::Trees(_), ObjectType::Blob) => Found::Unread(ObjectType::Blob),
            // lookUpOfType(.., "tag"), then objects.
            (Asked::Tags(_), ObjectType::Tag) => Found::Body(Read::Tag, body),
            (Asked::Commits(_), _) | (Asked::Tags(_), _) => Found::Missing,
            (Asked::Expand(_) | Asked::TagRefs, _) => panic!("no ids to answer for {ask:?}"),
        }
    }

    /// What `d.ancestors` gives: `ids` as they are, then the parents of each commit, breadth
    /// first, each once, whether stored or not (the parents index names them). As SQLite
    /// walks its recursive query: a queue, each row's parents in the index's order, which is
    /// the parents' ids'.
    pub(crate) fn ancestors(&self, ids: &[ObjectId]) -> Vec<ObjectId> {
        let mut seen = BTreeSet::new();
        let mut out = Vec::new();
        let mut queue: VecDeque<ObjectId> = ids.iter().copied().collect();

        while let Some(id) = queue.pop_front() {
            if !seen.insert(id) {
                continue;
            }

            let mut parents = self.parents(&id);

            parents.sort_unstable();
            out.push(id);
            queue.extend(parents);
        }

        out
    }

    /// The parents the commit `id` names; none for any other object.
    pub(crate) fn parents(&self, id: &ObjectId) -> Vec<ObjectId> {
        match self.objects.get(id) {
            Some((ObjectType::Commit, body)) => std::str::from_utf8(body)
                .unwrap()
                .lines()
                .skip(1)
                .map_while(|l| l.strip_prefix("parent "))
                .filter_map(|hex| ObjectId::from_hex(hex.as_bytes()))
                .collect(),
            _ => Vec::new(),
        }
    }

    /// The plan of `select`'s pack, its bases answered from `bases`, a step's ids at once.
    pub(crate) fn plan(&self, select: Select, thin: bool) -> Result<Planned, WalkError> {
        let mut plan = select.plan(thin)?;

        let asked = self.plan_bases(&mut plan, 4096)?;

        let objects = plan.objects()?;
        let deltas = plan.deltas()?;
        let mut entries = Vec::new();

        loop {
            match plan.step(400)? {
                PlanStep::Send(e) => entries.extend_from_slice(e),
                PlanStep::Done => break,
                PlanStep::Bases(_) | PlanStep::Wait => panic!("a plan asking once made"),
            }
        }

        Ok(Planned {
            asked,
            entries,
            objects,
            deltas,
        })
    }

    /// Answers every base `plan` asks for, `max_ids` at a time; what it asked, ask by ask.
    pub(crate) fn plan_bases(
        &self,
        plan: &mut Plan,
        max_ids: usize,
    ) -> Result<Vec<Vec<ObjectId>>, WalkError> {
        let mut asked = Vec::new();

        while plan.objects().is_err() {
            let ids = match plan.step(max_ids)? {
                PlanStep::Bases(ids) => ids.to_vec(),
                step @ (PlanStep::Wait | PlanStep::Send(_) | PlanStep::Done) => {
                    panic!("{step:?} before the plan is made")
                }
            };

            for id in &ids {
                plan.answer(*id, self.bases.get(id).copied())?;
            }

            asked.push(ids);
        }

        Ok(asked)
    }
}

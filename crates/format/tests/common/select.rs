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

pub(crate) struct Selected {
    pub(crate) asked: Vec<Asked>,
    pub(crate) selected: Vec<ObjectId>,
    pub(crate) known: BTreeSet<ObjectId>,
    pub(crate) select: Select,
}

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
    pub(crate) tag_refs: Vec<ObjectId>,
    pub(crate) bases: BTreeMap<ObjectId, ObjectId>,
    pub(crate) by_id: bool,
    pub(crate) page: usize,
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

    pub(crate) fn commit(&mut self, tree: ObjectId, parents: &[ObjectId], time: u64) -> ObjectId {
        let parents: String = parents.iter().map(|p| format!("parent {p}\n")).collect();
        let body = format!(
            "tree {tree}\n{parents}author a <a> {time} +0000\ncommitter c <c> {time} +0000\n\nm\n"
        );

        self.put(ObjectType::Commit, body.into_bytes())
    }

    pub(crate) fn tag(&mut self, object: ObjectId, kind: ObjectType, name: &str) -> ObjectId {
        let body = format!(
            "object {object}\ntype {}\ntag {name}\ntagger t <t> 1 +0000\n\nm\n",
            kind.name()
        );

        self.put(ObjectType::Tag, body.into_bytes())
    }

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

    fn noted<T>(&self, select: &Select, r: Result<T, WalkError>) -> Result<T, WalkError> {
        self.peak.set(self.peak.get().max(select.bytes()));

        r
    }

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

    pub(crate) fn found(&self, ask: &Asked, id: &ObjectId) -> Found<'_> {
        let Some((kind, body)) = self.objects.get(id) else {
            return Found::Missing;
        };

        match (ask, kind) {
            (Asked::Look(_), ObjectType::Commit) => Found::Body(Read::Commit, body),
            (Asked::Look(_), ObjectType::Tag) => Found::Body(Read::Tag, body),
            (Asked::Look(_), ObjectType::Tree | ObjectType::Blob) => Found::Unread(*kind),
            (Asked::Commits(_), ObjectType::Commit) => Found::Body(Read::Commit, body),
            (Asked::Trees(_), ObjectType::Tree) => Found::Body(Read::Tree, body),
            (Asked::Trees(_), ObjectType::Commit) => Found::Body(Read::Commit, body),
            (Asked::Trees(_), ObjectType::Tag) => Found::Body(Read::Tag, body),
            (Asked::Trees(_), ObjectType::Blob) => Found::Unread(ObjectType::Blob),
            (Asked::Tags(_), ObjectType::Tag) => Found::Body(Read::Tag, body),
            (Asked::Commits(_), _) | (Asked::Tags(_), _) => Found::Missing,
            (Asked::Expand(_) | Asked::TagRefs, _) => panic!("no ids to answer for {ask:?}"),
        }
    }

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

const CASES: &[u8] = include_bytes!("../select-vectors.bin");

struct Reader<'a>(&'a [u8]);

impl<'a> Reader<'a> {
    fn byte(&mut self) -> u8 {
        let (&b, rest) = self.0.split_first().unwrap();

        self.0 = rest;
        b
    }

    fn count(&mut self) -> usize {
        let (n, rest) = self.0.split_at(4);

        self.0 = rest;
        u32::from_le_bytes(n.try_into().unwrap()) as usize
    }

    fn bytes(&mut self) -> &'a [u8] {
        let n = self.count();
        let (b, rest) = self.0.split_at(n);

        self.0 = rest;
        b
    }

    fn id(&mut self) -> ObjectId {
        ObjectId::from_hex(self.bytes()).unwrap()
    }

    fn maybe_id(&mut self) -> Option<ObjectId> {
        let hex = self.bytes();

        (!hex.is_empty()).then(|| ObjectId::from_hex(hex).unwrap())
    }

    fn ids(&mut self) -> Vec<ObjectId> {
        (0..self.count()).map(|_| self.id()).collect()
    }
}

pub(crate) struct Case {
    pub(crate) what: String,
    pub(crate) store: Store,
    pub(crate) wants: Vec<ObjectId>,
    pub(crate) common: Vec<ObjectId>,
    pub(crate) include_tag: bool,
    pub(crate) thin: bool,
    pub(crate) expected: Expected,
}

pub(crate) enum Expected {
    Git {
        sparse: BTreeSet<ObjectId>,
        haves: BTreeSet<ObjectId>,
    },
    Recorded {
        selected: Vec<ObjectId>,
        known: Vec<ObjectId>,
        plan: Vec<Entry>,
        deltas: usize,
        lookups: Vec<(u8, Vec<ObjectId>)>,
    },
}

pub(crate) fn vector_cases() -> Vec<Case> {
    let mut r = Reader(CASES);
    let mut cases = Vec::new();

    while !r.0.is_empty() {
        let what = String::from_utf8(r.bytes().to_vec()).unwrap();
        let mut store = Store {
            by_id: true,
            ..Store::default()
        };

        for _ in 0..r.count() {
            let kind = [
                ObjectType::Commit,
                ObjectType::Tree,
                ObjectType::Blob,
                ObjectType::Tag,
            ][r.byte() as usize];

            store.put(kind, r.bytes().to_vec());
        }

        store.tag_refs = r.ids();

        for _ in 0..r.count() {
            let (id, base) = (r.id(), r.id());

            store.bases.insert(id, base);
        }

        let wants = r.ids();
        let common = r.ids();
        let (include_tag, thin) = (r.byte() == 1, r.byte() == 1);
        let expected = match r.byte() {
            0 => {
                let selected = r.ids();
                let known = r.ids();
                let mut plan: Vec<_> = (0..r.count())
                    .map(|_| Entry {
                        id: r.id(),
                        base: r.maybe_id(),
                        is_base: false,
                    })
                    .collect();
                let bases: BTreeSet<_> = plan.iter().filter_map(|entry| entry.base).collect();

                for entry in &mut plan {
                    entry.is_base = bases.contains(&entry.id);
                }

                let deltas = r.count();
                let lookups = (0..r.count()).map(|_| (r.byte(), r.ids())).collect();

                Expected::Recorded {
                    selected,
                    known,
                    plan,
                    deltas,
                    lookups,
                }
            }
            1 => Expected::Git {
                sparse: r.ids().into_iter().collect(),
                haves: r.ids().into_iter().collect(),
            },
            other => panic!("unknown vector format {other}"),
        };

        cases.push(Case {
            what,
            store,
            wants,
            common,
            include_tag,
            thin,
            expected,
        });
    }

    cases
}

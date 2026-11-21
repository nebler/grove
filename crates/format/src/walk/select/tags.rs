use super::table::{CHAIN_LINK, Rank, SENT, TAG_REF};
use super::{Phase, Select};
use crate::object::{self, ObjectId};
use crate::walk::WalkError;

const MAX_PEEL: usize = 100;

impl Select {
    pub(super) fn take_tips(&mut self, ids: &[ObjectId], last: bool) -> Result<(), WalkError> {
        self.graph.meet(ids)?;
        self.graph.count(ids.len())?;
        self.graph.budget().reserve(&mut self.level, ids.len())?;

        for id in ids {
            let rank = self.graph.rank(id)?;

            if !self.graph.flags(rank)?.has(TAG_REF) {
                self.graph.set(rank, TAG_REF)?;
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

    pub(super) fn read_followed(
        &mut self,
        id: ObjectId,
        rank: Rank,
        body: &[u8],
    ) -> Result<(), WalkError> {
        let Some(tag) = object::parse_tag(body) else {
            return Ok(());
        };

        if self.graph.flags(rank)?.has(CHAIN_LINK) {
            return Ok(());
        }

        self.graph.record_target(id, rank, tag.object)?;
        self.graph.set(rank, CHAIN_LINK)?;
        self.graph.budget().reserve(&mut self.tagged, 1)?;
        self.tagged.push(id);
        self.graph.budget().reserve(&mut self.next, 1)?;
        self.next.push(tag.object);
        self.graph.count(1)
    }

    pub(super) fn next_tags(&mut self) -> Result<(), WalkError> {
        self.tag_levels = self
            .tag_levels
            .checked_add(1)
            .ok_or(WalkError::Invariant("levels past a usize"))?;
        self.level.clear();
        self.graph
            .once_ids(&self.next, CHAIN_LINK, &mut self.level)?;
        self.next.clear();
        self.handed = 0;

        if self.level.is_empty() || self.tag_levels >= MAX_PEEL {
            self.level.clear();
            return self.finish_tags();
        }

        Ok(())
    }

    fn finish_tags(&mut self) -> Result<(), WalkError> {
        for at in 0..self.tagged.len() {
            let tag = *self
                .tagged
                .get(at)
                .ok_or(WalkError::Invariant("tags fewer than they were"))?;
            let Some(end) = self.peeled(tag)? else {
                continue;
            };
            let rank = self.graph.rank(&tag)?;
            let end_sent = self.graph.flags(self.graph.rank(&end)?)?.has(SENT);

            if end_sent && !self.graph.flags(rank)?.has(SENT) {
                self.send(tag, rank)?;
            }
        }

        self.finish()
    }

    fn peeled(&mut self, tag: ObjectId) -> Result<Option<ObjectId>, WalkError> {
        let mut at = tag;

        for _ in 0..MAX_PEEL {
            self.graph.count(1)?;

            let rank = self.graph.rank(&at)?;

            if !self.graph.flags(rank)?.has(CHAIN_LINK) {
                return Ok(Some(at));
            }

            at = self.graph.target(rank)?;
        }

        let rank = self.graph.rank(&at)?;

        Ok((!self.graph.flags(rank)?.has(CHAIN_LINK)).then_some(at))
    }
}

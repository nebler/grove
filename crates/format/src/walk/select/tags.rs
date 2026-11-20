//! include-tag, as `followTags` chooses: the annotated tags the tag refs reach through tags of
//! tags, a level at a time and at most `MAX_PEEL` levels, whose chains end at an object sent.
//! A tag whose `object` line cannot be read ends no chain, as `followTags` passes over it.
//! Its levels and its tags are ids, not ranks: what they name is handed out next, and the ids
//! of a rank are not kept once history is walked.

use super::table::{SENT, TAGGED, TIP};
use super::{Phase, Select};
use crate::object::{self, ObjectId};
use crate::walk::WalkError;

/// The most levels of tags of tags read, as `MAX_PEEL` in `packages/store/src/files.ts`.
const MAX_PEEL: usize = 100;

impl Select {
    /// Takes a page of the tag refs' ids: the first level, each once.
    pub(super) fn take_tips(&mut self, ids: &[ObjectId], last: bool) -> Result<(), WalkError> {
        self.graph.meet(ids)?;
        self.graph.count(ids.len())?;
        self.graph.budget().reserve(&mut self.level, ids.len())?;

        for id in ids {
            let rank = self.graph.rank(id)?;

            if self.graph.flags(rank)? & TIP == 0 {
                self.graph.set(rank, TIP)?;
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

    /// Reads a tag of a level: the first time, it is a link of a chain, and what it names goes
    /// into the next level.
    pub(super) fn read_followed(
        &mut self,
        id: ObjectId,
        rank: u32,
        body: &[u8],
    ) -> Result<(), WalkError> {
        let Some(tag) = object::parse_tag(body) else {
            return Ok(());
        };

        if self.graph.flags(rank)? & TAGGED != 0 {
            return Ok(());
        }

        self.graph.record_target(id, rank, tag.object)?;
        self.graph.set(rank, TAGGED)?;
        self.graph.budget().reserve(&mut self.tagged, 1)?;
        self.tagged.push(id);
        self.graph.budget().reserve(&mut self.next, 1)?;
        self.next.push(tag.object);
        self.graph.count(1)
    }

    /// A level is read: the next is what it names that is not a tag read, each once, unless
    /// `MAX_PEEL` levels are read. Then the choice is made.
    pub(super) fn next_tags(&mut self) -> Result<(), WalkError> {
        self.tag_levels = self
            .tag_levels
            .checked_add(1)
            .ok_or(WalkError::Invariant("levels past a usize"))?;
        self.level.clear();
        self.graph.once_ids(&self.next, TAGGED, &mut self.level)?;
        self.next.clear();
        self.handed = 0;

        if self.level.is_empty() || self.tag_levels >= MAX_PEEL {
            self.level.clear();
            return self.finish_tags();
        }

        Ok(())
    }

    /// Sends each tag read, in the order read, whose chain ends at an object sent, and that is
    /// not sent itself. Only a tag is sent here, and a chain ends only at what is not a tag
    /// read, so a tag sent here changes no later tag's choice.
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
            let end_sent = self.graph.flags(self.graph.rank(&end)?)? & SENT != 0;

            if end_sent && self.graph.flags(rank)? & SENT == 0 {
                self.send(tag, rank)?;
            }
        }

        self.finish()
    }

    /// Where the chain of `tag` ends: the first object that is not a tag read; none past
    /// `MAX_PEEL` links.
    fn peeled(&mut self, tag: ObjectId) -> Result<Option<ObjectId>, WalkError> {
        let mut at = tag;

        for _ in 0..MAX_PEEL {
            self.graph.count(1)?;

            let rank = self.graph.rank(&at)?;

            if self.graph.flags(rank)? & TAGGED == 0 {
                return Ok(Some(at));
            }

            at = self.graph.target(rank)?;
        }

        let rank = self.graph.rank(&at)?;

        Ok((self.graph.flags(rank)? & TAGGED == 0).then_some(at))
    }
}

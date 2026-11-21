use super::{Reach, Scope, Seen, WalkError};
use crate::object::{ObjectId, ObjectType};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Verdict {
    Live,
    Dead,
}

impl Reach {
    pub fn mark(&mut self, id: &ObjectId, stored: ObjectType) -> Result<Verdict, WalkError> {
        self.check_marking()?;
        self.count(1)?;

        match (self.seen(id)?, stored) {
            (None, _) => Ok(Verdict::Dead),
            (Some(Seen::Asked), _) | (Some(Seen::Met), ObjectType::Blob) => Ok(Verdict::Live),
            (Some(Seen::Met), kind @ (ObjectType::Commit | ObjectType::Tree | ObjectType::Tag)) => {
                Err(WalkError::Unfollowed { id: *id, kind })
            }
        }
    }

    pub fn check_marking(&self) -> Result<(), WalkError> {
        match self.scope() {
            Scope::Everything => self.check_finished(),
            Scope::History => Err(WalkError::NotEverything),
        }
    }
}

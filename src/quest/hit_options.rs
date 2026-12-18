use std::collections::BTreeSet;

pub(crate) const BYPASS_DAMAGE_LOCK: u32 = 1 << 3;
pub(crate) const CAMERA_SHAKE: u32 = 1 << 6;

#[derive(Default)]
pub(crate) struct NormalHitReactions(BTreeSet<u32>);

impl NormalHitReactions {
    pub(crate) fn contains(&self, target: u32) -> bool {
        self.0.contains(&target)
    }

    pub(crate) fn record(&mut self, target: u32) -> u32 {
        // An absent entry represents the initial reaction value of zero for this Action.
        if self.0.insert(target) {
            0
        } else {
            BYPASS_DAMAGE_LOCK
        }
    }
}

use super::Outcome;
use serde::Deserialize;
use serde_json::{Value, json};

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Conditions {
    hp: f32,
    max_hp: f32,
    statuses: Vec<u8>,
    incapacitated: bool,
    // Only a resolved display condition; never inferred from SELF_BUFF_NEXT_DAMAGE.
    defense_wait: bool,
}
impl Conditions {
    fn dead(&self) -> bool {
        self.hp <= 0.0 || self.incapacitated
    }
    fn idle(&self, ride: bool) -> &'static str {
        let coma = game_logic::model::StatusAbnormalityID::Coma as u8;
        if self.defense_wait || (ride && !self.dead() && !self.statuses.contains(&coma)) {
            return "def_wait";
        }
        if !self.statuses.is_empty() || super::quest_hud::critical_hp(self.hp, self.max_hp) {
            "flatline"
        } else {
            "wait"
        }
    }
}

#[derive(Clone, Copy)]
enum Completion {
    LifeCheck,
    Dead,
}

#[derive(Clone)]
pub struct Motion {
    conditions: Option<Conditions>,
    name: &'static str,
    serial: u64,
    locked: bool,
    looping: bool,
    idle: bool,
    ride: bool,
    visible: bool,
    occupied: bool,
    pending_reactions: u32,
    cover_knockout: bool,
    completion: Option<Completion>,
    missing_movement: bool,
}
impl Default for Motion {
    fn default() -> Self {
        Self {
            conditions: None,
            name: "wait",
            serial: 0,
            locked: false,
            looping: true,
            idle: true,
            ride: false,
            visible: true,
            occupied: true,
            pending_reactions: 0,
            cover_knockout: false,
            completion: None,
            missing_movement: false,
        }
    }
}
impl Motion {
    pub(super) fn initialize_wave(&mut self, conditions: &Value) -> Result<(), &'static str> {
        self.apply("conditions", conditions)?;
        if self.dead()? {
            self.visible = false;
            self.occupied = false;
        }
        Ok(())
    }
    pub(super) fn apply_battle_damage(
        &mut self,
        hit: &Value,
        options: &Value,
        status: Option<u8>,
        apply_hp: bool,
    ) -> Outcome {
        let remaining = hit["remaining_hp"]
            .as_f64()
            .ok_or("Missing confirmed target HP")? as f32;
        let knockout = hit["knocked_out"]
            .as_bool()
            .ok_or("Missing confirmed KO state")?;
        let mut next = self.clone();
        let state = next
            .conditions
            .as_mut()
            .ok_or("Battle display conditions required")?;
        if !remaining.is_finite()
            || !(0.0..=state.max_hp).contains(&remaining)
            || knockout && remaining > 0.0
        {
            return Err("Invalid confirmed target HP");
        }
        // A delayed HIT can arrive after the Battle confirms the coverer's knockout.
        // Keep that confirmation until revival, even if the earlier HIT recorded positive HP.
        if apply_hp && !next.cover_knockout && (remaining > 0.0 || knockout) {
            state.hp = remaining;
            state.incapacitated = knockout;
        }
        if let Some(status) = status.filter(|status| !state.statuses.contains(status)) {
            state.statuses.push(status);
        }
        let serial = next.serial;
        if next.visible && next.name != "dead" {
            next.apply("damage", options)?;
        }
        let movement = (serial != next.serial).then(|| {
            json!({
                "name":next.name,"serial":next.serial,"complete":next.completion.is_some()
            })
        });
        *self = next;
        Ok(json!(movement))
    }

    pub(super) fn confirm_knockout(&mut self) -> Outcome {
        let mut next = self.clone();
        let state = next
            .conditions
            .as_mut()
            .ok_or("Battle display conditions required")?;
        state.hp = 0.0;
        state.incapacitated = true;
        next.cover_knockout = true;
        let serial = next.serial;
        if !matches!(next.completion, Some(Completion::LifeCheck)) {
            next.life_check()?;
        }
        let movement = (serial != next.serial).then(|| {
            json!({
                "name":next.name,"serial":next.serial,"complete":next.completion.is_some()
            })
        });
        *self = next;
        Ok(json!(movement))
    }

    pub(super) fn confirm_status_release(&mut self, released: &[u8]) -> Outcome {
        let mut next = self.clone();
        next.conditions
            .as_mut()
            .ok_or("Battle display conditions required")?
            .statuses
            .retain(|status| !released.contains(status));
        let serial = next.serial;
        if next.idle && next.visible {
            next.select_idle()?;
        }
        let movement = (serial != next.serial)
            .then(|| json!({"name":next.name,"serial":next.serial,"complete":false}));
        *self = next;
        Ok(json!(movement))
    }

    pub(super) fn confirm_heal(&mut self, hp: f32) -> Outcome {
        self.confirm_support(hp, None, None)
    }

    pub(super) fn confirm_support(
        &mut self,
        hp: f32,
        maximum: Option<f32>,
        statuses: Option<Vec<u8>>,
    ) -> Outcome {
        self.confirm_recovery(hp, maximum, statuses, false)
    }

    pub(super) fn confirm_revival(&mut self, hp: f32, statuses: Vec<u8>) -> Outcome {
        self.confirm_recovery(hp, None, Some(statuses), true)
    }

    fn confirm_recovery(
        &mut self,
        hp: f32,
        maximum: Option<f32>,
        statuses: Option<Vec<u8>>,
        revived: bool,
    ) -> Outcome {
        let mut next = self.clone();
        let conditions = next
            .conditions
            .as_mut()
            .ok_or("Battle display conditions required")?;
        let maximum = maximum.unwrap_or(conditions.max_hp);
        if !maximum.is_finite()
            || !hp.is_finite()
            || hp <= 0.0
            || hp > maximum
            || (conditions.incapacitated && !revived)
        {
            return Err("Invalid confirmed support HP");
        }
        conditions.hp = hp;
        conditions.max_hp = maximum;
        conditions.incapacitated = false;
        if let Some(statuses) = statuses {
            conditions.statuses = statuses;
        }
        let serial = next.serial;
        if revived {
            next.apply("revive", &Value::Null)?;
        } else if next.idle && next.visible {
            next.select_idle()?;
        }
        let movement = (serial != next.serial)
            .then(|| json!({"name":next.name,"serial":next.serial,"complete":false}));
        *self = next;
        Ok(json!(movement))
    }

    pub fn start_run(&mut self, exiting: bool) -> Result<bool, &'static str> {
        if self.dead()? {
            if !exiting {
                self.visible = false;
                self.occupied = false;
            }
            return Ok(false);
        }
        self.play("run", false, None)?;
        self.occupied = false;
        Ok(true)
    }
    pub fn finish_run(&mut self) -> Result<(), &'static str> {
        self.occupied = true;
        self.select_idle()
    }
    pub fn locked(&self) -> bool {
        self.locked
    }
    pub(super) fn settled(&self) -> bool {
        !self.visible || (self.idle && !self.locked)
    }
    pub(super) fn visible(&self) -> bool {
        self.visible
    }
    pub fn revived_hp(&self) -> Result<f32, &'static str> {
        if self.dead()? {
            return Err("Battle has not revived this character");
        }
        Ok(self
            .conditions
            .as_ref()
            .ok_or("Battle display conditions required")?
            .hp)
    }
    pub fn lock_attack(&mut self) {
        self.cancel();
        self.locked = true;
    }
    pub fn snapshot(&self) -> Value {
        json!({"name":self.name,"serial":self.serial,"locked":self.locked,"loop":self.looping,
            "ride":self.ride,"visible":self.visible,"occupied":self.occupied,"pendingReactions":self.pending_reactions})
    }
    pub fn visual_snapshot(&self) -> Value {
        json!({"name":self.name,"serial":self.serial,"locked":self.locked,"visible":self.visible})
    }
    pub fn cancel(&mut self) {
        self.locked = false;
        self.completion = None;
        self.missing_movement = false;
    }
    pub fn call(&mut self, operation: &str, input: &Value) -> Outcome {
        let mut next = self.clone();
        next.apply(operation, input)?;
        let result = next.snapshot();
        *self = next;
        Ok(result)
    }
    fn play(
        &mut self,
        name: &'static str,
        looping: bool,
        completion: Option<Completion>,
    ) -> Result<(), &'static str> {
        self.serial = self
            .serial
            .checked_add(1)
            .filter(|s| *s <= 9_007_199_254_740_991)
            .ok_or("Motion request ID exhausted")?;
        self.name = name;
        self.looping = looping;
        self.locked = completion.is_some();
        self.completion = completion;
        self.missing_movement = false;
        self.idle = looping;
        Ok(())
    }
    fn select_idle(&mut self) -> Result<(), &'static str> {
        if self.locked {
            return Ok(());
        }
        let name = self
            .conditions
            .as_ref()
            .ok_or("Battle display conditions required")?
            .idle(self.ride);
        if !self.idle || self.name != name {
            self.play(name, true, None)?;
        }
        Ok(())
    }
    fn dead(&self) -> Result<bool, &'static str> {
        Ok(self
            .conditions
            .as_ref()
            .ok_or("Battle display conditions required")?
            .dead())
    }
    fn life_check(&mut self) -> Result<(), &'static str> {
        if self.dead()? && self.pending_reactions == 0 {
            if self.name == "dead" || !self.visible {
                Ok(())
            } else {
                self.play("dead", false, Some(Completion::Dead))
            }
        } else {
            self.select_idle()
        }
    }
    fn complete(&mut self, input: &Value) -> Result<(), &'static str> {
        self.check_completion(input)?;
        match input["event"].as_u64() {
            Some(0) => return Ok(()),
            Some(1 | 2) => {}
            _ => return Err("Invalid MovementEvent"),
        }
        self.finish()
    }
    fn check_completion(&self, input: &Value) -> Result<(), &'static str> {
        if self.completion.is_none()
            || input["serial"].as_u64() != Some(self.serial)
            || input["name"] != self.name
        {
            return Err("Stale motion completion");
        }
        Ok(())
    }
    pub fn finish_missing_movement(&mut self) -> Result<bool, &'static str> {
        if !self.missing_movement {
            return Ok(false);
        }
        let mut next = self.clone();
        next.finish()?;
        *self = next;
        Ok(!self.visible)
    }
    fn finish(&mut self) -> Result<(), &'static str> {
        let completion = self.completion.ok_or("Stale motion completion")?;
        self.cancel();
        match completion {
            Completion::LifeCheck => self.life_check(),
            Completion::Dead if self.dead()? => {
                self.visible = false;
                self.occupied = false;
                Ok(())
            }
            Completion::Dead => self.select_idle(),
        }
    }
    fn apply(&mut self, operation: &str, input: &Value) -> Result<(), &'static str> {
        match operation {
            "conditions" => {
                let state: Conditions = serde_json::from_value(input.clone())
                    .map_err(|_| "Invalid Battle display conditions")?;
                if !state.hp.is_finite()
                    || !state.max_hp.is_finite()
                    || state.hp < 0.0
                    || state.max_hp < state.hp
                    || state.statuses.iter().any(|id| *id > 4)
                {
                    return Err("Invalid Battle display conditions");
                }
                self.conditions = Some(state);
                if self.idle {
                    self.select_idle()?;
                }
            }
            "ride" => {
                self.ride = input.as_bool().ok_or("Invalid panel ride state")?;
                if self.idle && self.conditions.is_some() {
                    self.select_idle()?;
                }
            }
            "wait" => self.select_idle()?,
            "damage" => {
                let flags = input
                    .as_u64()
                    .and_then(|v| u32::try_from(v).ok())
                    .ok_or("Invalid damage display flags")?;
                if !self.locked && (flags & 256 != 0 || flags & 128 == 0) {
                    self.play(
                        if flags & 256 != 0 { "escape" } else { "damage" },
                        false,
                        (flags & 16 == 0).then_some(Completion::LifeCheck),
                    )?;
                }
            }
            "endSkill" => {
                let active = input.as_bool().ok_or("Skill motion state required")?;
                if !self.dead()? && !active {
                    self.play("skill_out", false, Some(Completion::LifeCheck))?;
                }
            }
            "useSkill" => {
                self.play("skill_in", false, None)?;
                self.locked = true;
            }
            "victory" => {
                if !self.dead()? {
                    self.play("win", false, None)?;
                }
            }
            "reactionWin" => self.play("win", false, Some(Completion::LifeCheck))?,
            "checkLife" => self.life_check()?,
            "complete" => self.complete(input)?,
            "missingMovement" => {
                self.check_completion(input)?;
                self.missing_movement = true;
            }
            "pendingReaction" => match input.as_i64() {
                Some(1) => {
                    self.pending_reactions = self
                        .pending_reactions
                        .checked_add(1)
                        .ok_or("Reaction count overflow")?
                }
                Some(-1) => self.pending_reactions = self.pending_reactions.saturating_sub(1),
                Some(0) => self.pending_reactions = 0,
                _ => return Err("Invalid reaction count change"),
            },
            "revive" => {
                if self.dead()? {
                    return Err("Battle has not revived this character");
                }
                self.cancel();
                self.pending_reactions = 0;
                self.cover_knockout = false;
                self.ride = false;
                self.visible = true;
                self.occupied = true;
                self.idle = false;
                self.select_idle()?;
            }
            _ => return Err("Unknown character motion operation"),
        }
        Ok(())
    }
}

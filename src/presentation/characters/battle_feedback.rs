use super::{Characters, Damage};
use crate::presentation::{Outcome, character_motion::Motion, geometry, revival::Revival};
use crate::serialization::value::{number, safe_integer};
use serde_json::{Value, json};

impl Characters {
    pub fn take_damage_record(
        &mut self,
        id: &Value,
        request: &Value,
        motion_locked: &Value,
    ) -> Outcome {
        self.take_ready_damage(id, request, motion_locked)
            .map(|damage| {
                damage.map_or(
                    Value::Null,
                    |damage| json!({"options":damage.options,"hit":damage.hit}),
                )
            })
    }

    pub fn take_battle_damage(&mut self) -> Vec<(u64, u32, f64, Value)> {
        let mut ready = Vec::new();
        for actor in self.values.values_mut() {
            let locked = actor.display.locked();
            actor.damage.retain_mut(|damage| {
                if damage.ready
                    && (!locked || damage.options & geometry::BYPASS_DAMAGE_LOCK != 0)
                    && let Some(hit) = damage.hit.take()
                {
                    ready.push((damage.order, damage.options, actor.request, hit));
                    false
                } else {
                    true
                }
            });
        }
        ready.sort_by_key(|(order, _, _, _)| *order);
        ready
    }

    pub fn present_battle_damage(&mut self, record: &Value) -> Outcome {
        let hit = &record["hit"];
        let id = hit["target_instance"]
            .as_u64()
            .ok_or("Invalid damage target")?;
        let request = safe_integer(&record["request"]).ok_or("Invalid damage request")?;
        let target = self
            .values
            .get_mut(&id.to_string())
            .ok_or("Unknown damage target")?;
        if target.request != request {
            return Ok(Value::Null);
        }
        let order = record["order"]
            .as_str()
            .and_then(|order| order.parse::<u64>().ok());
        let apply_hp =
            target.heal_order == 0 || order.is_some_and(|order| order >= target.heal_order);
        let status = if let Some(status) = hit["status_applied"].as_u64() {
            let release_order = target
                .status_release_order
                .get(usize::try_from(status).map_err(|_| "Invalid confirmed target status")?)
                .ok_or("Invalid confirmed target status")?;
            let order = order.ok_or("Invalid damage order")?;
            (order >= *release_order).then_some(status as u8)
        } else {
            None
        };
        let mut motion =
            target
                .display
                .apply_battle_damage(hit, &record["options"], status, apply_hp)?;
        if let Some(fields) = motion.as_object_mut() {
            fields.insert("id".into(), json!(id));
            fields.insert("request".into(), json!(request));
        }
        Ok(motion)
    }

    pub fn confirm_knockout(&mut self, id: &Value) -> Outcome {
        self.present_confirmed_motion(id, Motion::confirm_knockout)
    }

    pub fn confirm_heal(&mut self, heal: &Value) -> Outcome {
        let id = &heal["target_instance_id"];
        let hp = heal["hp"].as_f64().ok_or("Missing confirmed heal HP")? as f32;
        let movement = self.present_confirmed_motion(id, |motion| motion.confirm_heal(hp))?;
        let target = self
            .values
            .get_mut(&id.to_string())
            .ok_or("Unknown heal target")?;
        target.heal_order = self.next_damage;
        Ok(movement)
    }

    fn support_inputs(update: &Value) -> Result<(f32, Vec<u8>), &'static str> {
        let hp = update["hp"]
            .as_f64()
            .ok_or("Missing confirmed support HP")? as f32;
        let statuses = update["statuses"]
            .as_array()
            .ok_or("Invalid support statuses")?
            .iter()
            .map(|status| status.as_u64().filter(|id| *id <= 4).map(|id| id as u8))
            .collect::<Option<Vec<_>>>()
            .ok_or("Invalid support status ID")?;
        Ok((hp, statuses))
    }

    pub fn confirm_support(&mut self, update: &Value) -> Outcome {
        let id = &update["instance_id"];
        let (hp, statuses) = Self::support_inputs(update)?;
        let maximum = update
            .get("max_hp")
            .map(|value| {
                value
                    .as_f64()
                    .map(|value| value as f32)
                    .ok_or("Invalid confirmed maximum HP")
            })
            .transpose()?;
        let movement = self.present_confirmed_motion(id, |motion| {
            motion.confirm_support(hp, maximum, Some(statuses))
        })?;
        let target = self
            .values
            .get_mut(&id.to_string())
            .ok_or("Unknown support target")?;
        // The support result supersedes earlier HIT records for both HP and status.
        target.heal_order = self.next_damage;
        target.status_release_order.fill(self.next_damage);
        Ok(movement)
    }

    pub fn confirm_revival(&mut self, update: &Value, display: &Value) -> Outcome {
        let id = &update["instance_id"];
        if update["previous_hp"].as_f64() != Some(0.0) {
            return Err("Missing confirmed Quest revival");
        }
        let (hp, statuses) = Self::support_inputs(update)?;
        let mut motion = self
            .values
            .get(&id.to_string())
            .ok_or("Unknown revival target")?
            .display
            .clone();
        let mut movement = motion.confirm_revival(hp, statuses)?;
        let revival = Revival::new(display, hp)?;
        let request = self.next_request()?;
        self.begin_request(id, &request)?;
        let target = self
            .values
            .get_mut(&id.to_string())
            .ok_or("Unknown revival target")?;
        target.display = motion;
        target.current = target.home;
        target.destination = target.home;
        target.revival = Some(revival);
        if let Some(fields) = movement.as_object_mut() {
            fields.insert("id".into(), id.clone());
            fields.insert("request".into(), request);
        }
        Ok(movement)
    }

    pub fn take_revival_events(&mut self) -> Value {
        let events: Vec<_> = self
            .values
            .iter_mut()
            .filter_map(|(id, actor)| {
                let events = actor.revival.as_mut()?.take();
                let id = id.parse::<u32>().ok()?;
                (!events.as_array()?.is_empty()).then(|| json!({"instance_id":id,"events":events}))
            })
            .collect();
        json!(events)
    }

    pub fn confirm_status_release(&mut self, id: &Value, released: &Value) -> Outcome {
        let released = released.as_array().ok_or("Invalid released statuses")?;
        let statuses = released
            .iter()
            .map(|value| value.as_u64().filter(|id| *id <= 4).map(|id| id as u8))
            .collect::<Option<Vec<_>>>()
            .ok_or("Invalid released status ID")?;
        let movement =
            self.present_confirmed_motion(id, |motion| motion.confirm_status_release(&statuses))?;
        let target = self
            .values
            .get_mut(&id.to_string())
            .ok_or("Unknown reaction target")?;
        // The next enqueue order separates pre-release records from later status applications.
        for status in statuses {
            target.status_release_order[usize::from(status)] = self.next_damage;
        }
        Ok(movement)
    }

    fn present_confirmed_motion(
        &mut self,
        id: &Value,
        apply: impl FnOnce(&mut Motion) -> Outcome,
    ) -> Outcome {
        let request = self.damage_request(id)?;
        let target = self
            .values
            .get_mut(&id.to_string())
            .ok_or("Unknown reaction target")?;
        let mut motion = apply(&mut target.display)?;
        if let Some(fields) = motion.as_object_mut() {
            fields.insert("id".into(), id.clone());
            fields.insert("request".into(), request);
        }
        Ok(motion)
    }

    fn take_ready_damage(
        &mut self,
        id: &Value,
        request: &Value,
        motion_locked: &Value,
    ) -> Result<Option<Damage>, &'static str> {
        let error = "stale damage request";
        let c = self.values.get_mut(&id.to_string()).ok_or(error)?;
        if Some(c.request) != number(request) {
            return Err(error);
        }
        let locked = motion_locked.as_bool().ok_or(error)? || c.display.locked();
        Ok(c.damage
            .iter()
            .position(|damage| {
                damage.ready && (!locked || damage.options & geometry::BYPASS_DAMAGE_LOCK != 0)
            })
            .map(|index| c.damage.remove(index)))
    }
}

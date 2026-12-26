use super::{Characters, Damage};
use crate::presentation::{Outcome, geometry};
use crate::serialization::value::number;
use serde_json::{Value, json};

fn normal_target_timing(target: &Value, timing: &Value) -> Value {
    let mut timing = timing.as_object().cloned().unwrap_or_default();
    for (key, field) in [("gx", "gx"), ("gy", "gy"), ("sideFlag", "side_flag")] {
        if let Some(value) = target.get(field) {
            timing.insert(key.into(), value.clone());
        } else {
            timing.remove(key);
        }
    }
    Value::Object(timing)
}

impl Characters {
    pub fn schedule_damage(&mut self, id: &Value, request: &Value, timing: &Value) -> Outcome {
        self.enqueue_damage(id, request, timing, None)
    }

    pub fn schedule_turn_poison(&mut self, hit: &Value) -> Outcome {
        let target = &hit["target_instance"];
        if target.as_u64().is_none()
            || !hit["attacker_instance"].is_null()
            || hit["options"] != 2
            || hit["remaining_hp"].as_f64().is_none()
            || !hit["knocked_out"].is_boolean()
        {
            return Err("invalid Quest poison display record");
        }
        let request = self.damage_request(target)?;
        self.enqueue_timed_damage(target, &request, 0.0, 2, Some(hit.clone()))
    }

    pub fn schedule_normal_hit(
        &mut self,
        id: &Value,
        request: &Value,
        timing: &Value,
        hit: &Value,
    ) -> Outcome {
        if hit["target_instance"].as_u64() != id.as_u64() || id.as_u64().is_none() {
            return Err("normal hit target does not match damage request");
        }
        let mut timing = timing.as_object().ok_or("damage timing required")?.clone();
        timing.insert("options".into(), hit["options"].clone());
        self.enqueue_damage(id, request, &Value::Object(timing), Some(hit.clone()))
    }

    pub fn validate_normal_hit_display(
        &self,
        id: &Value,
        request: &Value,
        timing: &Value,
    ) -> Outcome {
        if !self.request_current(id, request) {
            return Err("stale damage request");
        }
        let mut timing = timing.as_object().ok_or("damage timing required")?.clone();
        timing.insert("options".into(), json!(0));
        geometry::damage_timing(&Value::Object(timing))?;
        Ok(Value::Null)
    }

    pub fn prepare_normal_hit_displays(&mut self, targets: &Value, timing: &Value) -> Outcome {
        let targets = targets.as_array().ok_or("normal hit targets required")?;
        let mut requests = Vec::with_capacity(targets.len());
        for target in targets {
            let id = &target["target_instance"];
            let request = self.damage_request(id)?;
            self.validate_normal_hit_display(id, &request, &normal_target_timing(target, timing))?;
            requests.push(request);
        }
        Ok(Value::Array(requests))
    }

    pub fn schedule_prepared_normal_hit(
        &mut self,
        target: &Value,
        request: &Value,
        timing: &Value,
        hit: &Value,
    ) -> Outcome {
        self.schedule_normal_hit(
            &target["target_instance"],
            request,
            &normal_target_timing(target, timing),
            hit,
        )?;
        let id = &target["target_instance"];
        if hit["knocked_out"] == true && hit["counter"]["attacker_instance"] == *id {
            self.values
                .get_mut(&id.to_string())
                .ok_or("unknown counter actor")?
                .display
                .call("pendingReaction", &json!(1))?;
        }
        Ok(Value::Null)
    }

    pub fn release_knockout_counter(&mut self, id: &Value) -> Outcome {
        let actor = self
            .values
            .get_mut(&id.to_string())
            .ok_or("unknown counter actor")?;
        actor.display.call("pendingReaction", &json!(-1))?;
        actor.display.call("checkLife", &Value::Null)
    }

    pub fn schedule_reaction_hit(
        &mut self,
        id: &Value,
        request: &Value,
        timing: &Value,
        hit: &Value,
    ) -> Outcome {
        let key = id.to_string();
        if hit["attacker_instance"] != *id
            || hit["target_instance"] == *id
            || !self.movement_current(id, request, &json!("attack"), &Value::Null)
            || !self.values[&key]
                .attack
                .as_ref()
                .is_some_and(|attack| attack.reaction_hit_pending)
        {
            return Err("stale reaction attack");
        }
        let target = &hit["target_instance"];
        let mut timing = timing.as_object().ok_or("damage timing required")?.clone();
        for (input, field) in [("gx", "gx"), ("gy", "gy"), ("sideFlag", "side_flag")] {
            timing.insert(input.into(), hit[field].clone());
        }
        timing.insert("options".into(), hit["options"].clone());
        let (delay, options) = geometry::damage_timing(&Value::Object(timing))?;
        let target_request = self.damage_request(target)?;
        self.enqueue_timed_damage(target, &target_request, delay, options, Some(hit.clone()))?;
        if let Some(attack) = self
            .values
            .get_mut(&key)
            .and_then(|actor| actor.attack.as_mut())
        {
            attack.reaction_hit_pending = false;
        }
        Ok(Value::Null)
    }

    pub fn schedule_skill_hit(
        &mut self,
        request: &Value,
        movements: &Value,
        hit: &Value,
    ) -> Outcome {
        let target = &hit["target_instance"];
        let timing = Self::skill_damage_timing(movements, hit)?;
        self.enqueue_damage(target, request, &timing, Some(hit.clone()))
    }

    pub fn schedule_skill_hits(&mut self, hits: &Value, movements: &Value) -> Outcome {
        let hits = hits.as_array().ok_or("confirmed Skill HITs required")?;
        if !movements.is_array() {
            return Err("invalid attack Skill display input");
        }
        let mut planned = Vec::new();
        let mut new_requests = std::collections::BTreeSet::new();
        for hit in hits {
            let id = &hit["target_instance"];
            let actor = self
                .values
                .get(&id.to_string())
                .ok_or("unknown damage target")?;
            let (remaining, options) =
                geometry::damage_timing(&Self::skill_damage_timing(movements, hit)?)?;
            if actor.request == 0.0 {
                new_requests.insert(id.as_u64().ok_or("invalid Skill target")?);
            }
            planned.push((id, hit, remaining, options));
        }
        self.check_request_capacity(new_requests.len())?;
        self.next_damage
            .checked_add(planned.len() as u64)
            .ok_or("Damage record limit exceeded")?;
        let scheduled = planned.len();
        for (id, hit, remaining, options) in planned {
            self.damage_request(id)?;
            let actor = self
                .values
                .get_mut(&id.to_string())
                .ok_or("unknown damage target")?;
            actor.damage.push(Damage {
                order: self.next_damage,
                remaining,
                options,
                ready: false,
                hit: Some(hit.clone()),
            });
            self.next_damage += 1;
        }
        Ok(json!({"scheduled":scheduled}))
    }

    fn skill_damage_timing(movements: &Value, hit: &Value) -> Outcome {
        if hit["target_instance"].as_u64().is_none() || !movements.is_array() {
            return Err("invalid attack Skill display input");
        }
        let mut skill = hit["timing"]
            .as_object()
            .ok_or("missing confirmed Skill timing")?
            .clone();
        skill.insert("movements".into(), movements.clone());
        Ok(json!({"options": hit["options"], "damage": hit["damage"], "skillTiming": skill}))
    }

    fn enqueue_damage(
        &mut self,
        id: &Value,
        request: &Value,
        timing: &Value,
        hit: Option<Value>,
    ) -> Outcome {
        let (remaining, options) = geometry::damage_timing(timing)?;
        self.enqueue_timed_damage(id, request, remaining, options, hit)
    }

    fn enqueue_timed_damage(
        &mut self,
        id: &Value,
        request: &Value,
        remaining: f64,
        options: u32,
        hit: Option<Value>,
    ) -> Outcome {
        let error = "stale damage request";
        let c = self.values.get_mut(&id.to_string()).ok_or(error)?;
        if Some(c.request) != number(request) || c.request == 0.0 {
            return Err(error);
        }
        let order = self.next_damage;
        self.next_damage = order.checked_add(1).ok_or("Damage record limit exceeded")?;
        c.damage.push(Damage {
            order,
            remaining,
            options,
            ready: false,
            hit,
        });
        Ok(Value::Null)
    }
}

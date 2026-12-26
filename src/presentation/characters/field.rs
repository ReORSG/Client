use super::{Characters, RETIREMENT_DRAW_STATE, RETIREMENT_SECONDS};
use crate::presentation::{Outcome, animation, geometry};
use crate::serialization::value::number;
use serde_json::{Value, json};

#[derive(serde::Deserialize)]
struct FormationActor {
    instance_id: u32,
    formation_slot: u8,
    ally: bool,
    conditions: Value,
}

#[derive(serde::Deserialize)]
struct InitialFieldActor {
    instance_id: u32,
    ally: bool,
    boss_type: Option<u8>,
}

#[derive(serde::Deserialize)]
struct FieldActor {
    instance_id: u32,
    ally: bool,
    boss_type: Option<u8>,
    state: u8,
}

#[derive(serde::Deserialize)]
struct FieldLayout {
    parent_matrix: animation::Matrix,
    origin: Value,
    size: Value,
}

pub(crate) struct PreparedField {
    units: Vec<FieldActor>,
    layout: FieldLayout,
}

impl PreparedField {
    pub(crate) fn new(roster: &Value, layout: &Value) -> Result<Self, &'static str> {
        let error = "Invalid Quest field layout";
        Ok(Self {
            units: serde::Deserialize::deserialize(roster).map_err(|_| error)?,
            layout: serde::Deserialize::deserialize(layout).map_err(|_| error)?,
        })
    }

    pub(crate) fn initial(roster: &Value, layout: &Value) -> Result<Self, &'static str> {
        let error = "Invalid Quest field layout";
        let roster: Vec<InitialFieldActor> =
            serde::Deserialize::deserialize(roster).map_err(|_| error)?;
        Ok(Self {
            units: roster
                .into_iter()
                .map(|actor| FieldActor {
                    instance_id: actor.instance_id,
                    ally: actor.ally,
                    boss_type: actor.boss_type,
                    state: 0,
                })
                .collect(),
            layout: serde::Deserialize::deserialize(layout).map_err(|_| error)?,
        })
    }
}

impl Characters {
    pub fn field_models(&self, roster: &Value, layout: &Value, camera: &Value) -> Outcome {
        self.draw_field(&PreparedField::new(roster, layout)?, camera)
    }

    pub(crate) fn draw_field(&self, field: &PreparedField, camera: &Value) -> Outcome {
        let error = "Invalid Quest field layout";
        let layout = &field.layout;
        let scale = number(&camera["scale"]).ok_or(error)?;
        let transform = geometry::FieldTransform::new(&layout.origin, &layout.size, camera);
        let mut models = Vec::new();
        for unit in &field.units {
            let actor = self
                .values
                .get(&unit.instance_id.to_string())
                .ok_or(error)?;
            if !actor.display.visible() || actor.retirement_remaining == Some(0.0) {
                continue;
            }
            let world = actor.current;
            if !world.x.is_finite() || !world.y.is_finite() {
                return Err("draw ordering inputs required");
            }
            let state = actor
                .retirement_remaining
                .map_or(unit.state, |_| RETIREMENT_DRAW_STATE);
            let Some(z) = geometry::draw_priority(
                world,
                unit.ally,
                f64::from(state),
                f64::from(unit.boss_type.unwrap_or(0)),
            ) else {
                continue;
            };
            let p = transform
                .as_ref()
                .ok_or("invalid field transform")?
                .project(world);
            if !p.x.is_finite() || !p.y.is_finite() {
                return Err(error);
            }
            // Model root = parent × translate(projected) × scale(field scale × character scale).
            let s = scale * actor.scale;
            let matrix = animation::multiply(layout.parent_matrix, [s, 0.0, 0.0, s, p.x, p.y]);
            // Linear root alpha = remaining retirement time / total retirement time.
            let alpha = actor
                .retirement_remaining
                .map_or(1.0, |remaining| remaining / RETIREMENT_SECONDS);
            models.push((
                z,
                json!({"instance_id":unit.instance_id,"matrix":matrix,"alpha":alpha}),
            ));
        }
        models.sort_by(|(a, _), (b, _)| a.total_cmp(b));
        Ok(json!(
            models.into_iter().map(|(_, item)| item).collect::<Vec<_>>()
        ))
    }

    pub fn initialize_wave(&mut self, roster: &Value) -> Outcome {
        let units: Vec<FormationActor> = serde::Deserialize::deserialize(roster)
            .map_err(|_| "Invalid Quest presentation roster")?;
        let mut next = Self {
            last_request: self.last_request,
            ..Self::default()
        };
        for unit in units {
            let id = json!(unit.instance_id);
            let position = geometry::dispatch(
                "formationPosition",
                &json!([
                    unit.formation_slot,
                    if unit.ally { "RIGHT" } else { "LEFT" },
                ]),
            )?;
            next.add(&id, &position, &Value::Null)?;
            let character = next
                .values
                .get_mut(&id.to_string())
                .ok_or("Invalid Quest presentation roster")?;
            character.display.initialize_wave(&unit.conditions)?;
        }
        *self = next;
        Ok(Value::Null)
    }
}

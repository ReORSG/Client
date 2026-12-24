use super::{Outcome, camera::Camera, characters::Characters, clock::ForegroundClock, geometry};
use crate::serialization::value::number;
use serde_json::{Value, json};

pub struct QuestPresentation {
    camera: Camera,
    clock: ForegroundClock,
    elapsed_seconds: f64,
    characters: Characters,
    field: Option<super::characters::PreparedField>,
    visible: bool,
    voice: super::quest_voice::QuestVoice,
}
impl Default for QuestPresentation {
    fn default() -> Self {
        Self {
            camera: Camera::default(),
            clock: ForegroundClock::default(),
            elapsed_seconds: 0.0,
            characters: Characters::default(),
            field: None,
            visible: true,
            voice: super::quest_voice::QuestVoice::default(),
        }
    }
}
impl QuestPresentation {
    fn observe_drawn_movement(&mut self, args: &Value) -> Outcome {
        let (id, request, name, serial, event) = (&args[0], &args[1], &args[2], &args[3], &args[4]);
        let current = self.characters.movement_current(id, request, name, serial);
        let next = match (current, event.is_null()) {
            (true, false) if serial.is_null() => {
                self.characters.movement_event(id, request, name, event)?
            }
            (true, false) => self.characters.motion_command(
                id,
                request,
                "complete",
                &json!({"serial":serial,"name":name,"event":event}),
            )?,
            (false, true) => self.characters.visual_snapshot(id)?,
            _ => return Ok(Value::Null),
        };
        let next = (!serial.is_null() && next["visible"] == true && next["serial"] != *serial)
            .then_some(next);
        Ok(json!({"next":next}))
    }

    pub fn camera(&self) -> Value {
        json!(self.camera.transform)
    }
    fn advance(&mut self, seconds: f64) -> Result<(), &'static str> {
        if !self.visible {
            return Ok(());
        }
        self.camera.advance(seconds);
        self.characters.advance(seconds)?;
        self.voice.advance(seconds, &mut self.characters);
        // Shared presentation time = the sum of foreground intervals at their respective speeds.
        self.elapsed_seconds += seconds;
        Ok(())
    }

    fn advance_frame(&mut self, timestamp: &Value) -> Result<(), &'static str> {
        let now = number(timestamp).ok_or("invalid animation timestamp")?;
        let seconds = self.clock.sample(now)?;
        self.advance(seconds)?;
        if self.visible {
            self.characters.finish_missing_movements()?;
        }
        Ok(())
    }

    pub fn call(&mut self, method: &str, a: &Value) -> Outcome {
        match method {
            "elapsedSeconds" => Ok(json!(self.elapsed_seconds)),
            "project" | "unproject" => geometry::dispatch(
                if method == "project" {
                    "fieldPosition"
                } else {
                    "fieldPointer"
                },
                &json!([a[0], a[1], a[2], self.camera()]),
            ),
            "setForeground" => {
                let visible = a[0].as_bool().ok_or("invalid foreground state")?;
                if visible != self.visible {
                    self.visible = visible;
                    self.clock.set_foreground(visible);
                }
                Ok(Value::Null)
            }
            "advance" => {
                self.advance_frame(&a[0])?;
                Ok(self.camera())
            }
            "tickVoice" => {
                self.voice.set_playing(matches!(a[1].as_u64(), Some(1 | 2)));
                // Voice still drains queued events when presentation advancement fails.
                let _ = self.advance_frame(&a[0]);
                if a[2] == true {
                    self.voice.discard_events();
                    Ok(Value::Null)
                } else {
                    Ok(self.voice.take_events())
                }
            }
            "changeSpeed" => {
                let now = number(&a[0]).ok_or("invalid animation timestamp")?;
                let speed = number(&a[1]).ok_or("invalid quest speed")?;
                let seconds = self.clock.change_speed(now, speed)?;
                self.advance(seconds)?;
                Ok(Value::Null)
            }
            "zoom" => self.camera.zoom(&a[0], &a[1]),
            "attackZoom" => self.camera.attack_zoom(&a[0]),
            "damageShake" => self.camera.damage_shake(&a[0], &a[1]),
            "returnCamera" => self.camera.return_camera(),
            "resetCamera" => {
                self.camera.reset();
                Ok(Value::Null)
            }
            "shake" => self
                .camera
                .shake(number(&a[0]).ok_or("invalid shake amplitude")?),
            "addCharacter" => self.characters.add(&a[0], &a[1], &a[2]),
            "initializeWave" => {
                self.characters.initialize_wave(&a[0])?;
                self.field = None;
                self.camera.reset();
                Ok(Value::Null)
            }
            "beginRequest" => self.characters.begin_request(&a[0], &a[1]),
            "jump" => self.characters.jump(&a[0], &a[1], &a[2]),
            "run" => self.characters.run(&a[0], &a[1], &a[2]),
            "character" => self.characters.snapshot(&a[0]),
            "characterVisual" => self.characters.visual_snapshot(&a[0]),
            "characterMotionPhase" => self.characters.motion_phase(&a[0]),
            "motionCommand" => {
                let operation = a[2].as_str().ok_or("Character motion operation required")?;
                let result = self
                    .characters
                    .motion_command(&a[0], &a[1], operation, &a[3])?;
                if operation == "endSkill" {
                    self.camera.return_camera()?;
                }
                Ok(result)
            }
            "hitCharacter" => self.characters.hit(&a[0], &a[1]),
            "drawOrder" => self.characters.draw_order(&a[0], &a[1]),
            "fieldModels" => self.characters.field_models(&a[0], &a[1], &self.camera()),
            "prepareField" => {
                self.field = Some(super::characters::PreparedField::new(&a[0], &a[1])?);
                Ok(Value::Null)
            }
            "prepareInitialField" => {
                self.field = Some(super::characters::PreparedField::initial(&a[0], &a[1])?);
                Ok(Value::Null)
            }
            "preparedFieldModels" => self.characters.draw_field(
                self.field.as_ref().ok_or("Quest field is not prepared")?,
                &self.camera(),
            ),
            "beginRetirement" => self.characters.begin_retirement(&a[0]),
            "retirementPending" => Ok(json!(self.characters.retirement_pending())),
            "setHome" => self.characters.set_home(&a[0], &a[1]),
            "beginAttack" => self.characters.begin_attack(&a[0], &a[1], &a[2]),
            "startNormalAttack" => self.characters.start_normal_attack(&a[0], &a[1]),
            "startReactionAttack" => self.characters.start_reaction_attack(&a[0], &a[1], &a[2]),
            "releaseKnockoutCounter" => self.characters.release_knockout_counter(&a[0]),
            "scheduleReactionHit" => self
                .characters
                .schedule_reaction_hit(&a[0], &a[1], &a[2], &a[3]),
            "damageRequest" => self.characters.damage_request(&a[0]),
            "normalAttackVoice" => self.characters.normal_attack_voice(&a[0], &a[1], &a[2]),
            "cancel" => self.characters.cancel(&a[0], &a[1]),
            "movementEvent" => self.characters.movement_event(&a[0], &a[1], &a[2], &a[3]),
            "missingAttackMovement" => self.characters.missing_attack_movement(&a[0], &a[1], &a[2]),
            "movementCurrent" => Ok(json!(
                self.characters.movement_current(&a[0], &a[1], &a[2], &a[3])
            )),
            "observeDrawnMovement" => self.observe_drawn_movement(a),
            "requestCurrent" => Ok(json!(self.characters.request_current(&a[0], &a[1]))),
            "continueAttack" => self.characters.continue_attack(&a[0], &a[1]),
            "scheduleDamage" => self.characters.schedule_damage(&a[0], &a[1], &a[2]),
            "scheduleTurnPoison" => self.characters.schedule_turn_poison(&a[0]),
            "scheduleNormalHit" => self
                .characters
                .schedule_normal_hit(&a[0], &a[1], &a[2], &a[3]),
            "prepareNormalHitDisplays" => self.characters.prepare_normal_hit_displays(&a[0], &a[1]),
            "schedulePreparedNormalHit" => self
                .characters
                .schedule_prepared_normal_hit(&a[0], &a[1], &a[2], &a[3]),
            "scheduleSkillHit" => self.characters.schedule_skill_hit(&a[0], &a[1], &a[2]),
            "scheduleSkillHits" => self.characters.schedule_skill_hits(&a[0], &a[1]),
            "validateNormalHitDisplay" => self
                .characters
                .validate_normal_hit_display(&a[0], &a[1], &a[2]),
            "takeDamageRecord" | "takeDamage" => {
                let record = self.characters.take_damage_record(&a[0], &a[1], &a[2])?;
                if !record["hit"].is_null() {
                    let options = record["options"]
                        .as_u64()
                        .and_then(|value| u32::try_from(value).ok())
                        .ok_or("invalid normal hit options")?;
                    self.camera.normal_hit_shake(options)?;
                }
                if method == "takeDamage" {
                    Ok(json!(!record.is_null()))
                } else {
                    Ok(record)
                }
            }
            "takeBattleDamage" => {
                let damage = self.characters.take_battle_damage();
                for (_, options, _, _) in &damage {
                    self.camera.normal_hit_shake(*options)?;
                }
                Ok(json!(
                    damage
                        .into_iter()
                        .map(|(order, options, request, hit)| json!({"order":order.to_string(),"options":options,"request":request,"hit":hit}))
                        .collect::<Vec<_>>()
                ))
            }
            "presentBattleDamage" => self.characters.present_battle_damage(&a[0]),
            "confirmKnockout" => self.characters.confirm_knockout(&a[0]),
            "confirmHeal" => self.characters.confirm_heal(&a[0]),
            "confirmSupport" => self.characters.confirm_support(&a[0]),
            "confirmRevival" => self.characters.confirm_revival(&a[0], &a[1]),
            "takeRevivalEvents" => Ok(self.characters.take_revival_events()),
            "confirmStatusRelease" => self.characters.confirm_status_release(&a[0], &a[1]),
            "waveEndReadiness" => Ok(self.characters.wave_end_readiness()),
            "clear" => {
                self.camera.reset();
                self.characters.clear();
                self.field = None;
                self.voice = super::quest_voice::QuestVoice::default();
                self.clock = ForegroundClock::default();
                self.clock.set_foreground(self.visible);
                self.elapsed_seconds = 0.0;
                Ok(Value::Null)
            }
            _ => self.voice.call(method, a, &mut self.characters),
        }
    }
}
#[cfg(target_arch = "wasm32")]
pub(crate) fn field_opacities(pairs: &[[f64; 2]]) -> Vec<f64> {
    // Effective opacity = local part opacity multiplied by actor opacity.
    pairs.iter().map(|[local, actor]| local * actor).collect()
}

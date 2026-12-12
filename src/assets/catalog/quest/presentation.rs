use super::Catalog;
use serde_json::{Value, json};
use std::collections::BTreeSet;

impl Catalog {
    fn quest_attack_effect_id(
        &self,
        quest_id: u32,
        actor_id: u32,
        ally: bool,
    ) -> Result<Option<i32>, String> {
        let sources = self.verified_quest_sources()?;
        let animationeffect = if ally {
            if !sources.characters.contains_key(&actor_id) {
                return Err("Unknown Quest CharacterID".into());
            }
            sources
                .character_attack_effects
                .get(&actor_id)
                .copied()
                .flatten()
        } else {
            sources
                .quest_enemies
                .get(&quest_id)
                .and_then(|enemies| enemies.get(&actor_id.to_string()))
                .ok_or("Verified Quest enemy metadata is unavailable")?
                .animationeffect
        };
        Ok(animationeffect)
    }

    pub fn quest_attack_effect(
        &self,
        quest_id: u32,
        actor_id: u32,
        ally: bool,
        mut display: Value,
        available: Option<&Value>,
    ) -> Result<Value, String> {
        let animationeffect = self.quest_attack_effect_id(quest_id, actor_id, ally)?;
        let input = display
            .as_object_mut()
            .ok_or("Invalid attack display input")?;
        input.insert("animationEffect".into(), json!(animationeffect));
        crate::presentation::attack_effect::select(&display, available).map_err(str::to_owned)
    }

    #[cfg(target_arch = "wasm32")]
    pub fn quest_normal_effects(
        &self,
        wave: &crate::quest::checkpoint::RestoredWave,
    ) -> Result<Value, String> {
        let allies = wave.roster.allies.iter().map(|unit| unit.battle.actor.id);
        let enemies = wave
            .plans
            .iter()
            .flat_map(|plan| &plan.enemies)
            .map(|enemy| {
                (
                    enemy.identity.enemy_id,
                    enemy.bosstype.is_some_and(|boss| boss > 1),
                )
            });
        self.normal_effects_for(wave.quest_id(), allies, enemies)
    }

    fn normal_effects_for(
        &self,
        quest_id: u32,
        allies: impl IntoIterator<Item = u32>,
        enemies: impl IntoIterator<Item = (u32, bool)>,
    ) -> Result<Value, String> {
        use crate::presentation::attack_effect::{FALLBACK, candidate_name};

        let mut names = BTreeSet::new();
        for id in allies {
            let effect = self.quest_attack_effect_id(quest_id, id, true)?;
            names.insert(candidate_name(effect, false, "r"));
        }
        for (id, has_boss_variant) in enemies {
            let effect = self.quest_attack_effect_id(quest_id, id, false)?;
            names.insert(candidate_name(effect, false, "l"));
            if has_boss_variant {
                names.insert(candidate_name(effect, true, "l"));
            }
        }
        Ok(json!({"primary":names,"fallback":FALLBACK}))
    }
    pub fn quest_skill_voice(&self, skill_id: u32) -> Result<Option<i32>, String> {
        let candidate = self.verified_quest_sources()?;
        if !candidate.skill_battle_values.contains_key(&skill_id) {
            return Err("Unknown Quest SkillID".into());
        }
        Ok(candidate
            .skill_voices
            .get(&skill_id)
            .copied()
            .flatten()
            .filter(|voice| *voice > 0))
    }

    #[cfg(target_arch = "wasm32")]
    pub fn quest_voice_references(
        &self,
        wave: &crate::quest::checkpoint::RestoredWave,
    ) -> Result<Value, String> {
        self.voices_for(wave.roster.allies.iter().map(|unit| unit.battle.actor.id))
    }

    fn voices_for(&self, allies: impl IntoIterator<Item = u32>) -> Result<Value, String> {
        use crate::presentation::characters::voice::{QUEST_VOICE_NUMBERS, reference};

        let sources = self.verified_quest_sources()?;
        let mut references = BTreeSet::new();
        for id in allies {
            let character = sources
                .characters
                .get(&id)
                .ok_or("Unknown Quest CharacterID")?;
            let skill_voices = character
                .loadout
                .skill_ids()
                .into_iter()
                .filter_map(|skill| {
                    sources
                        .skill_voices
                        .get(&skill)
                        .copied()
                        .flatten()
                        .filter(|number| *number > 0)
                        .map(i64::from)
                });
            references.extend(
                QUEST_VOICE_NUMBERS
                    .into_iter()
                    .chain(skill_voices)
                    .map(|number| reference(id, number, false)),
            );
        }
        Ok(json!(references))
    }

    pub fn quest_admission_resources(&self, quest_id: u32, party: &str) -> Result<Value, String> {
        use crate::quest::{party::Snapshot, placement::Placement};

        if self.quest_ready(&json!(quest_id))["ok"] != true {
            return Err("Quest data has unresolved references".into());
        }
        let sources = self.verified_quest_sources()?;
        let party: Snapshot = crate::serialization::json::parse(party)?;
        sources.validate_party_skill_logic(&party)?;
        let characters: BTreeSet<_> = party
            .members
            .iter()
            .map(|member| member.character_id)
            .collect();
        let waves = sources
            .quest_waves
            .get(&quest_id)
            .ok_or("Missing Quest waves")?;
        let mut enemy_variants = BTreeSet::new();
        let variant = |enemy: &crate::quest::placement::Enemy| {
            (enemy.id, enemy.bosstype.is_some_and(|boss| boss > 1))
        };
        for wave in waves {
            match wave {
                Placement::Fixed(enemies) => {
                    enemy_variants.extend(enemies.iter().map(|entry| variant(&entry.enemy)));
                }
                Placement::Auto { candidates, .. } => {
                    enemy_variants.extend(candidates.iter().map(variant));
                }
            }
        }
        let enemies: BTreeSet<_> = enemy_variants.iter().map(|&(id, _)| id).collect();
        let effects =
            self.normal_effects_for(quest_id, characters.iter().copied(), enemy_variants)?;
        let voices = self.voices_for(characters.iter().copied())?;
        Ok(
            json!({"questId":quest_id,"characters":characters,"enemies":enemies,"effects":effects,"voices":voices}),
        )
    }

    pub fn quest_skill_timing(&self, skill_id: u32) -> Result<Value, String> {
        use crate::assets::skill_code::{AttackRange, MainEffect};
        let candidate = self.verified_quest_sources()?;
        let source = candidate
            .skill_battle_values
            .get(&skill_id)
            .ok_or("Unknown Quest SkillID")?;
        let MainEffect::Attack(attack) = source.main else {
            return Err("Quest Skill has no attack timing".into());
        };
        let (gate, range) = match attack.range {
            AttackRange::Random { .. } => (1, "other"),
            AttackRange::Horizontal => (0, "horizontal_row"),
            AttackRange::Vertical | AttackRange::VerticalTriple => (0, "vertical_column"),
            AttackRange::Cross => (0, "cross_shape"),
            AttackRange::DiagonalCross => (0, "x_shape"),
            AttackRange::AllEnemies | AttackRange::OneEnemy => (0, "other"),
        };
        Ok(json!({"timingGate":gate,"range":range}))
    }
}

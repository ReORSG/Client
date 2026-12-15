use super::scene::Scene;
use scene_logic::{
    edit::{AssetRef, Kind},
    index::SceneIndex,
    transition::{Controller, Identity, LoadError, SceneName},
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};

const MAX_SAFE: u64 = 9_007_199_254_740_991;

fn transition_identity(value: &Value) -> Result<Identity<'_>, &'static str> {
    let build = value["version"]
        .as_str()
        .filter(|build| !build.is_empty())
        .ok_or("invalid Scene build")?;
    let dictionary_generation = value["generation"]
        .as_u64()
        .filter(|v| *v <= MAX_SAFE)
        .ok_or("invalid Scene generation")?;
    Ok(Identity {
        build,
        dictionary_generation,
    })
}

#[derive(Default)]
pub struct Runtime {
    index: BTreeMap<String, u64>,
    serial: u64,
    pending: Option<Value>,
    activating: bool,
    last_activation: u64,
    json_owns_transition: bool,
    action: Option<ActionTransition>,
    activation_transition_issued: bool,
    activation_quest_loading_committed: bool,
    activation_quest_battle_attempted: bool,
}

struct ActionTransition {
    has_transition: bool,
    delegated: bool,
}
fn index_names(value: &Value) -> Result<Vec<SceneName<'_>>, &'static str> {
    let scenes = value["scenes"].as_array().ok_or("invalid Scene index")?;
    let mut names = BTreeSet::new();
    let mut ordered = Vec::new();
    for entry in scenes {
        let name = entry["scene_name"]
            .as_str()
            .and_then(SceneName::new)
            .ok_or("invalid Scene name")?;
        if !names.insert(name) {
            return Err("invalid Scene name");
        }
        ordered.push(name);
    }
    Ok(ordered)
}
impl Runtime {
    pub fn call(&mut self, method: &str, a: &Value) -> Result<Value, &'static str> {
        match method {
            "loading" => Ok(json!(self.pending.is_some())),
            "activating" => Ok(json!(self.activating)),
            "jsonOwnsTransition" => Ok(json!(self.json_owns_transition)),
            "setJsonOwnsTransition" => {
                self.json_owns_transition = a[0] == true;
                Ok(Value::Null)
            }
            "beginAction" => {
                if !self.activating || self.action.is_some() {
                    return Err("Sceneの操作が失効しました");
                }
                let has_transition = a[0] == true;
                self.action = Some(ActionTransition {
                    has_transition,
                    delegated: false,
                });
                self.json_owns_transition = has_transition;
                Ok(Value::Null)
            }
            "delegateAction" => {
                let action = self
                    .action
                    .as_mut()
                    .filter(|action| action.has_transition && !action.delegated)
                    .ok_or("Sceneの遷移要求が更新されました")?;
                action.delegated = true;
                Ok(Value::Null)
            }
            "completeAction" => {
                let action = self.action.take().ok_or("Sceneの操作が失効しました")?;
                self.json_owns_transition = false;
                let succeeded = a[0].as_bool().ok_or("Controllerの処理結果が不正です")?;
                if !succeeded || action.delegated || !action.has_transition {
                    return Ok(json!(false));
                }
                if a[1] != true {
                    return Err("Controllerが画面遷移を許可していません");
                }
                Ok(json!(true))
            }
            "index" => Ok(json!(self.index.iter().collect::<Vec<_>>())),
            "setIndex" => self.set_index(&a[0]),
            "transitionIssue" => {
                let scene = serde_json::from_value(a[0].clone())
                    .map_err(|_| "Invalid Scene routes input")?;
                let conditions: BTreeSet<_> = a[1]
                    .as_array()
                    .ok_or("Invalid Scene condition registry")?
                    .iter()
                    .filter_map(Value::as_str)
                    .collect();
                self.transition_issue(&scene, Some(&conditions))
                    .map_err(|_| "Invalid Scene routes")
            }
            "beginTransition" => self.begin_transition(a),
            "isPending" => Ok(json!(self.pending.as_ref() == Some(&a[0]))),
            "verifyPrepared" => self.verify_prepared(a),
            "finishTransition" => {
                if self.pending.as_ref() != Some(&a[0]) {
                    return Err("stale Scene completion");
                }
                // Quest admission can still fail before the battle clock starts.
                if self.activating
                    && a[1] == true
                    && !(a[0]["name"] == "quest_battle" && self.activation_quest_battle_attempted)
                {
                    self.activation_quest_loading_committed = a[0]["name"] == "loading";
                }
                self.pending = None;
                Ok(Value::Null)
            }
            "beginActivation" => {
                let id = a[0]
                    .as_u64()
                    .filter(|id| *id <= MAX_SAFE)
                    .ok_or("重複したScene操作です")?;
                if self.activating || id <= self.last_activation {
                    return Err("重複したScene操作です");
                }
                self.last_activation = id;
                self.activating = true;
                self.activation_transition_issued = false;
                self.activation_quest_loading_committed = false;
                self.activation_quest_battle_attempted = false;
                Ok(Value::Null)
            }
            "finishActivation" => {
                self.activating = false;
                self.action = None;
                self.json_owns_transition = false;
                Ok(Value::Null)
            }
            "condition" => {
                if !a[0].as_str().is_some_and(|s| {
                    !s.is_empty()
                        && s.len() <= 128
                        && s.bytes().all(|b| b.is_ascii_alphabetic() || b == b'_')
                }) || a[1] != true
                {
                    return Err("invalid condition binding");
                }
                Ok(Value::Null)
            }
            "bindingKey" => {
                let scene = &a[0];
                let reference = a[1]
                    .as_str()
                    .and_then(AssetRef::parse)
                    .ok_or("実Sceneに存在するButtonだけを登録できます")?;
                let (kind, name) = reference.parts();
                if a[2] != true
                    || kind != Kind::Button
                    || scene["assets"]["ui"]["button"].get(name).is_none()
                {
                    return Err("実Sceneに存在するButtonだけを登録できます");
                }
                let id = self
                    .index
                    .get(scene["scene"].as_str().unwrap_or_default())
                    .ok_or("SceneIDが未登録です")?;
                Ok(json!(format!("{id}/{}", reference.as_str())))
            }
            "activationControl" => {
                let reference = a[0]
                    .as_str()
                    .and_then(AssetRef::parse)
                    .ok_or("unknown Scene button")?;
                let (kind, name) = reference.parts();
                let kind = match kind {
                    Kind::Button => "button",
                    Kind::Toggle => "toggle button",
                    _ => return Err("unknown Scene button"),
                };
                Ok(json!({"kind":kind,"name":name}))
            }
            _ => Err("Unknown Scene runtime operation"),
        }
    }
    fn verify_prepared(&self, a: &Value) -> Result<Value, &'static str> {
        if self.pending.as_ref() != Some(&a[0]) {
            return Err("stale Scene completion");
        }
        let name = a[0]["name"]
            .as_str()
            .and_then(SceneName::new)
            .ok_or("invalid Scene destination")?;
        let prepared = a[1]
            .as_str()
            .and_then(SceneName::new)
            .ok_or("invalid prepared Scene")?;
        let ready: BTreeSet<_> = a[4]
            .as_array()
            .ok_or("invalid Scene readiness")?
            .iter()
            .filter_map(Value::as_str)
            .collect();
        let critical = a[3].as_array().ok_or("invalid critical Scene references")?;
        let critical_ready = critical
            .iter()
            .all(|reference| reference.as_str().is_some_and(|name| ready.contains(name)));
        // The installed SceneLogic borrows its ticket strings, so the runtime
        // retains the asynchronous request and uses the shared commit check here.
        let mut controller = Controller::default();
        let request = controller
            .begin(name, transition_identity(&a[0])?)
            .map_err(|_| "invalid Scene request")?;
        match controller.commit(
            &request,
            transition_identity(&a[2])?,
            prepared,
            critical_ready,
        ) {
            Ok(()) => Ok(json!(true)),
            Err(LoadError::NotReady) => Ok(json!(false)),
            Err(_) => Err("stale Scene completion"),
        }
    }
    pub fn transition_issue(
        &self,
        scene: &Scene,
        conditions: Option<&BTreeSet<&str>>,
    ) -> Result<Value, String> {
        for (reference, transition) in scene.button_transitions()? {
            if let Some(issue) = transition.reference_issue(
                &reference,
                |scene| self.index.contains_key(scene.as_str()),
                |condition| conditions.is_none_or(|names| names.contains(condition)),
            ) {
                return Ok(issue);
            }
        }
        Ok(Value::Null)
    }
    fn set_index(&mut self, index: &Value) -> Result<Value, &'static str> {
        if self.pending.is_some() {
            return Err("Scene transition pending");
        }
        self.index = Self::parse_index(index, |value, id| value.as_u64() == Some(id))?;
        Ok(Value::Null)
    }
    pub(crate) fn parse_index(
        index: &Value,
        matches_id: impl Fn(&Value, u64) -> bool,
    ) -> Result<BTreeMap<String, u64>, &'static str> {
        let names = index_names(index)?;
        let shared = SceneIndex::build(names.iter().copied(), |input| Sha256::digest(input).into())
            .map_err(|_| "invalid SceneID")?;
        let mut staged = BTreeMap::new();
        for (i, name) in names.into_iter().enumerate() {
            let id = shared.id(name).ok_or("invalid SceneID")?.value();
            if !matches_id(&index["scenes"][i]["scene_id"], id) {
                return Err("invalid SceneID");
            }
            staged.insert(name.as_str().to_owned(), id);
        }
        Ok(staged)
    }
    fn begin_transition(&mut self, a: &Value) -> Result<Value, &'static str> {
        if self.json_owns_transition {
            return Err("この入力の遷移先はScene JSONで指定されています");
        }
        let quest_continuation = self.activation_quest_loading_committed
            && ((a[0] == "quest_battle"
                && a[3] == true
                && !self.activation_quest_battle_attempted)
                || a[3] == "return");
        if self.activating && self.activation_transition_issued && !quest_continuation {
            return Err("同じ入力から複数の画面遷移はできません");
        }
        if self.pending.is_some() {
            return Err("画面の読み込み中です");
        }
        let name = a[0]
            .as_str()
            .filter(|name| self.index.contains_key(*name))
            .ok_or("遷移先のSceneが登録されていません")?;
        let generation = a[2]
            .as_u64()
            .filter(|v| *v <= MAX_SAFE)
            .ok_or("invalid Scene generation")?;
        self.serial = self
            .serial
            .checked_add(1)
            .filter(|v| *v <= MAX_SAFE)
            .ok_or("invalid Scene generation")?;
        if self.activating {
            self.activation_transition_issued = true;
            if quest_continuation && a[3] == true {
                self.activation_quest_battle_attempted = true;
            } else if a[3] == "return" {
                self.activation_quest_loading_committed = false;
            }
        }
        let ticket =
            json!({"request":self.serial,"version":a[1],"generation":generation,"name":name});
        self.pending = Some(ticket.clone());
        Ok(ticket)
    }
}

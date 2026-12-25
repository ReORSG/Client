use super::scene::Scene;
use scene_logic::{
    document::{ActionOutcome, ActionTransition},
    edit::{AssetRef, Kind},
    index::{IndexError, SceneIndex},
    transition::{
        Controller, Identity, LoadError, SceneHistory, SceneName, Ticket, valid_condition_name,
    },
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
    transition: Controller,
    history: SceneHistory,
    pending_history: Option<HistoryChange>,
    verified_transition: Option<Ticket>,
    discard_history_on_finish: bool,
    activating: bool,
    last_activation: u64,
    json_owns_transition: bool,
    action: Option<ActionTransition>,
    activation_transition_issued: bool,
    activation_quest_loading_committed: bool,
    activation_quest_battle_attempted: bool,
}

enum HistoryChange {
    Enter,
    Back,
    Replace,
    ReturnTo(SceneHistory),
}

// A cancelled sortie can return past several selection Scenes in one commit.
fn history_returning_to(
    history: &SceneHistory,
    destination: SceneName<'_>,
) -> Option<SceneHistory> {
    let mut restored = history.clone();
    while let Some(previous) = restored
        .back_destination()
        .map(|name| name.as_str().to_owned())
    {
        let previous = SceneName::new(&previous)?;
        if !restored.commit_back(previous) {
            return None;
        }
        if previous == destination {
            return Some(restored);
        }
    }
    None
}

fn ticket_value(ticket: &Ticket) -> Value {
    let identity = ticket.identity();
    json!({"request":ticket.request(), "version":identity.build,
        "generation":identity.dictionary_generation, "name":ticket.scene().as_str()})
}
impl Runtime {
    pub fn call(&mut self, method: &str, a: &Value) -> Result<Value, &'static str> {
        match method {
            "loading" => Ok(json!(self.transition.pending().is_some())),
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
                self.action = Some(ActionTransition::new(has_transition));
                self.json_owns_transition = has_transition;
                Ok(Value::Null)
            }
            "delegateAction" => {
                self.action
                    .as_mut()
                    .ok_or("Sceneの遷移要求が更新されました")?
                    .delegate()
                    .map_err(|_| "Sceneの遷移要求が更新されました")?;
                Ok(Value::Null)
            }
            "completeAction" => {
                let action = self.action.take().ok_or("Sceneの操作が失効しました")?;
                self.json_owns_transition = false;
                let succeeded = a[0].as_bool().ok_or("Controllerの処理結果が不正です")?;
                let outcome = action
                    .complete(succeeded, a[1] == true)
                    .map_err(|_| "Controllerが画面遷移を許可していません")?;
                Ok(json!(outcome == ActionOutcome::AllowTransition))
            }
            "index" => Ok(json!(self.index.iter().collect::<Vec<_>>())),
            "setIndex" => self.set_index(&a[0]),
            "transitionIssue" => {
                let scene = Scene::decode_value(a[0].clone(), None)
                    .map_err(|_| "Invalid Scene routes input")?;
                self.registered_transition_issue(&scene, &a[1])
            }
            "questSelectionIssues" => {
                let scene = Scene::decode_value(a[0].clone(), Some("quest/quest_select"))
                    .map_err(|_| "Invalid Quest selection Scene")?;
                let route = super::bindings::quest_route_issue(&scene, &a[1])?;
                if !route.is_null() {
                    return Ok(json!({"quest":route}));
                }
                Ok(match self.registered_transition_issue(&scene, &a[2]) {
                    Ok(issue) => json!({"transition":issue}),
                    Err(error) => json!({"transition_error":error}),
                })
            }
            "beginTransition" => self.begin_transition(a),
            "backDestination" => {
                let value = json!({"version":a[0],"generation":a[1]});
                let identity = transition_identity(&value)?;
                if self.transition.pending().is_some() {
                    return Err("画面の読み込み中です");
                }
                if self
                    .transition
                    .active()
                    .is_some_and(|active| active.identity() != identity)
                {
                    self.history.clear();
                    return Err("配布世代が変わったため復帰先を利用できません。");
                }
                if !a[2].is_null() {
                    let destination = a[2]
                        .as_str()
                        .filter(|name| self.index.contains_key(*name))
                        .and_then(SceneName::new)
                        .ok_or("遷移先のSceneが登録されていません")?;
                    return Ok(json!(
                        history_returning_to(&self.history, destination)
                            .map(|_| destination.as_str())
                    ));
                }
                Ok(json!(
                    self.history.back_destination().map(|name| name.as_str())
                ))
            }
            "clearSceneHistory" => {
                if self.transition.pending().is_some() {
                    self.discard_history_on_finish = true;
                } else {
                    self.transition.clear_history();
                    self.history.clear();
                    self.verified_transition = None;
                }
                Ok(Value::Null)
            }
            "isPending" => Ok(json!(self.pending_ticket(&a[0]).is_ok())),
            "verifyPrepared" => self.verify_prepared(a),
            "finishTransition" => {
                let ticket = self.pending_ticket(&a[0])?.clone();
                if a[1] == true {
                    if self.verified_transition.as_ref() != Some(&ticket) {
                        return Err("Scene preparation is not verified");
                    }
                    self.transition
                        .commit(&ticket, ticket.identity(), ticket.scene(), true)
                        .map_err(|_| "stale Scene completion")?;
                    match self
                        .pending_history
                        .take()
                        .ok_or("Scene history change is missing")?
                    {
                        HistoryChange::Enter => self.history.enter(ticket.scene()),
                        HistoryChange::Back => {
                            if !self.history.commit_back(ticket.scene()) {
                                return Err("stale Scene history");
                            }
                        }
                        HistoryChange::Replace => {
                            self.history.clear();
                            self.history.enter(ticket.scene());
                        }
                        HistoryChange::ReturnTo(restored) => self.history = restored,
                    }
                } else {
                    self.transition.fail(&ticket);
                    self.pending_history = None;
                }
                self.verified_transition = None;
                if std::mem::take(&mut self.discard_history_on_finish) {
                    self.transition.clear_history();
                    self.history.clear();
                }
                // Quest admission can still fail before the battle clock starts.
                if self.activating
                    && a[1] == true
                    && !(a[0]["name"] == "quest/quest_battle"
                        && self.activation_quest_battle_attempted)
                {
                    self.activation_quest_loading_committed = a[0]["name"] == "loading";
                }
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
                if !a[0].as_str().is_some_and(valid_condition_name) || a[1] != true {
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
                let (layer, reference) = a[0]
                    .as_str()
                    .and_then(super::scene::layer_reference)
                    .ok_or("unknown Scene button")?;
                let (kind, name) = reference.parts();
                let kind = match kind {
                    Kind::Button => "button",
                    Kind::Toggle => "toggle button",
                    Kind::Background if name == "main" => "background",
                    _ => return Err("unknown Scene button"),
                };
                Ok(json!({"kind":kind,"name":name,"layer":layer}))
            }
            "overlayCommands" => {
                use scene_logic::document::{OverlayCommand, button_overlay_commands};
                let commands = button_overlay_commands(&a[0])?;
                Ok(json!(
                    commands
                        .into_iter()
                        .map(|command| match command {
                            OverlayCommand::Open(name) =>
                                json!({"type":"open_overlay","scene":name.as_str()}),
                            OverlayCommand::Close => json!({"type":"close_overlay"}),
                        })
                        .collect::<Vec<_>>()
                ))
            }
            "resolveOverlayOrder" => {
                let root =
                    scene_logic::document::SceneDocument::from_resolved_value(a[0].clone(), None)
                        .map_err(|_| "Invalid overlay root Scene")?;
                let children = a[1].as_object().ok_or("Invalid overlay catalogue")?;
                let resolved = scene_logic::document::resolve_overlays(&root, |name| {
                    if !self.index.contains_key(name.as_str()) {
                        return Err("Scene not registered".into());
                    }
                    let child = children
                        .get(name.as_str())
                        .ok_or("Overlay Scene unavailable")?;
                    scene_logic::document::SceneDocument::from_resolved_value(
                        child.clone(),
                        Some(name.as_str()),
                    )
                });
                Ok(match resolved {
                    Ok(scenes) => {
                        json!({"order":scenes.into_iter().map(|scene| scene.scene).collect::<Vec<_>>() })
                    }
                    Err(error) => json!({"error":error.to_string(),"path":error.path}),
                })
            }
            _ => Err("Unknown Scene runtime operation"),
        }
    }
    pub(crate) fn pending_ticket(&self, value: &Value) -> Result<&Ticket, &'static str> {
        self.transition
            .pending()
            .filter(|ticket| ticket_value(ticket) == *value)
            .ok_or("stale Scene completion")
    }

    fn verify_prepared(&mut self, a: &Value) -> Result<Value, &'static str> {
        let ticket = self.pending_ticket(&a[0])?.clone();
        self.verified_transition = None;
        if self.discard_history_on_finish {
            return Err("stale Scene completion");
        }
        let identity = transition_identity(&a[2])?;
        self.transition
            .verify_pending_identity(&ticket, identity)
            .map_err(|_| "stale Scene completion")?;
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
        match self
            .transition
            .verify_prepared(&ticket, identity, prepared, critical_ready)
        {
            Ok(()) => {
                self.verified_transition = Some(ticket);
                Ok(json!(true))
            }
            Err(LoadError::NotReady) => Ok(json!(false)),
            Err(_) => Err("stale Scene completion"),
        }
    }
    fn registered_transition_issue(
        &self,
        scene: &Scene,
        registry: &Value,
    ) -> Result<Value, &'static str> {
        let conditions = registry
            .as_array()
            .ok_or("Invalid Scene condition registry")?
            .iter()
            .map(|condition| {
                condition
                    .as_str()
                    .filter(|name| valid_condition_name(name))
                    .ok_or("Invalid Scene condition registry")
            })
            .collect::<Result<_, _>>()?;
        self.transition_issue(scene, Some(&conditions))
            .map_err(|_| "Invalid Scene routes")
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
        if self.transition.pending().is_some() {
            return Err("Scene transition pending");
        }
        let parsed = Self::parse_index(index, Value::as_u64)?;
        if self.index != parsed {
            self.transition.clear_history();
            self.history.clear();
        }
        self.index = parsed;
        Ok(Value::Null)
    }
    pub(crate) fn parse_index(
        index: &Value,
        read_id: impl Fn(&Value) -> Option<u64>,
    ) -> Result<BTreeMap<String, u64>, &'static str> {
        let scenes = index["scenes"].as_array().ok_or("invalid Scene index")?;
        let entries = scenes
            .iter()
            .map(|entry| {
                let name = entry["scene_name"]
                    .as_str()
                    .and_then(SceneName::new)
                    .ok_or("invalid Scene name")?;
                if entry.as_object().is_none_or(|fields| fields.len() != 3)
                    || entry["path"]
                        .as_str()
                        .and_then(scene_logic::index::scene_path_name)
                        != Some(name)
                {
                    return Err("invalid Scene path");
                }
                let id = read_id(&entry["scene_id"]).ok_or("invalid SceneID")?;
                Ok((name, id))
            })
            .collect::<Result<Vec<_>, _>>()?;
        let shared =
            SceneIndex::verify(entries, |input| Sha256::digest(input).into()).map_err(|error| {
                match error {
                    IndexError::DuplicateName(_) => "invalid Scene name",
                    _ => "invalid SceneID",
                }
            })?;
        Ok(shared
            .entries()
            .map(|(name, id)| (name.as_str().to_owned(), id.value()))
            .collect())
    }
    fn begin_transition(&mut self, a: &Value) -> Result<Value, &'static str> {
        if self.json_owns_transition {
            return Err("この入力の遷移先はScene JSONで指定されています");
        }
        let quest_continuation = self.activation_quest_loading_committed
            && ((a[0] == "quest/quest_battle"
                && a[3] == true
                && !self.activation_quest_battle_attempted)
                || a[3] == "return");
        if self.activating && self.activation_transition_issued && !quest_continuation {
            return Err("同じ入力から複数の画面遷移はできません");
        }
        if self.transition.pending().is_some() {
            return Err("画面の読み込み中です");
        }
        let name = a[0]
            .as_str()
            .filter(|name| self.index.contains_key(*name))
            .and_then(SceneName::new)
            .ok_or("遷移先のSceneが登録されていません")?;
        let generation = a[2]
            .as_u64()
            .filter(|v| *v <= MAX_SAFE)
            .ok_or("invalid Scene generation")?;
        let build = a[1].as_str().ok_or("invalid Scene build")?;
        let identity = Identity {
            build,
            dictionary_generation: generation,
        };
        if !a[4].is_null() && !matches!(a[4].as_str(), Some("back" | "return")) {
            return Err("invalid Scene history operation");
        }
        let identity_changed = self
            .transition
            .active()
            .is_some_and(|active| active.identity() != identity);
        let history_change = if a[4] == "back" {
            if identity_changed || self.history.back_destination() != Some(name) {
                return Err("復帰先の画面が変更されました。");
            }
            HistoryChange::Back
        } else if a[4] == "return" {
            if identity_changed {
                return Err("配布世代が変わったため復帰先を利用できません。");
            }
            HistoryChange::ReturnTo(
                history_returning_to(&self.history, name).ok_or("復帰先の画面がありません。")?,
            )
        } else if identity_changed || name.as_str() == "quest/quest_battle" {
            HistoryChange::Replace
        } else {
            HistoryChange::Enter
        };
        // The shared ticket controller retains only the active Scene; the shared
        // SceneHistory above also supports returning past a whole sortie selection.
        let ticket = self
            .transition
            .begin_replacing_history(name, identity)
            .map_err(|_| "invalid Scene request")?;
        if ticket.request() > MAX_SAFE {
            self.transition.fail(&ticket);
            return Err("invalid Scene generation");
        }
        self.pending_history = Some(if name.as_str() == "user/home" {
            HistoryChange::Replace
        } else {
            history_change
        });
        if self.activating {
            self.activation_transition_issued = true;
            if quest_continuation && a[3] == true {
                self.activation_quest_battle_attempted = true;
            } else if a[3] == "return" {
                self.activation_quest_loading_committed = false;
            }
        }
        Ok(ticket_value(&ticket))
    }
}

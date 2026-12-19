use super::{SceneScrollGroup, View};
use crate::presentation::scene_geometry;
use crate::serialization::value::Outcome;
use crate::ui::scene::Scene;
use scene_logic::{
    asset::{AssetPath, PathUse},
    document::{AudioBindings, DocumentLayoutError, SceneDocument, ScrollGroupError},
    edit::{AssetRef, Kind},
    layout::{LayoutError, Node, SceneLayout},
    loading::{Binding, Dependency, Plan, Priority, Role, Stage},
    scroll::membership_index,
    transition::{Controller, Identity, SceneName, Ticket},
};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

#[derive(serde::Serialize)]
pub(super) struct ScheduledFile {
    path: String,
    required: bool,
    bindings: BTreeSet<String>,
}

fn required_references<'a>(
    critical: impl Iterator<Item = &'a str>,
    visibility: Option<&'a Value>,
    bgm: Option<&'a str>,
) -> Vec<&'a str> {
    let visible = visibility
        .and_then(|value| value["visible"].as_array())
        .into_iter()
        .flatten()
        .filter(|entry| entry[1] == true)
        .filter_map(|entry| entry[0].as_str());
    let mut seen = BTreeSet::new();
    critical
        .chain(visible)
        .chain(bgm)
        .filter(|reference| seen.insert(*reference))
        .collect()
}

pub(super) fn report_readiness<'a>(
    mut plan: Plan<'a>,
    ticket: Ticket,
    required: &[&'a str],
    ready: &'a Value,
) -> Outcome {
    let entries = ready.as_array().ok_or("Invalid Scene readiness report")?;
    let mut ready = BTreeMap::new();
    for entry in entries {
        let pair = entry
            .as_array()
            .filter(|fields| matches!(fields.len(), 2 | 4))
            .ok_or("Invalid Scene readiness binding")?;
        let reference = pair[0].as_str().ok_or("Invalid Scene readiness binding")?;
        let files = pair[1].as_array().ok_or("Invalid Scene readiness files")?;
        let (completed, prepared) = if let [_, _, completed, prepared] = pair.as_slice() {
            (
                completed
                    .as_array()
                    .ok_or("Invalid Scene readiness files")?,
                prepared
                    .as_bool()
                    .ok_or("Invalid Scene readiness binding")?,
            )
        } else {
            (files, true)
        };
        if ready
            .insert(reference, (files, completed, prepared))
            .is_some()
        {
            return Err("Duplicate Scene readiness binding");
        }
    }
    let mut completed_files = BTreeSet::new();
    let mut prepared_bindings = Vec::new();
    for &reference in required {
        let Some(&(files, completed, prepared)) = ready.get(reference) else {
            continue;
        };
        let files = files
            .iter()
            .map(|entry| physical_dependency(entry, reference))
            .collect::<Result<Vec<_>, _>>()?;
        plan.discover(&ticket, reference, &files)
            .map_err(|_| "Invalid Scene readiness binding")?;
        let paths: BTreeSet<_> = files.iter().map(|file| file.path).collect();
        let completed = completed
            .iter()
            .map(|file| physical_dependency(file, reference).map(|file| file.path))
            .collect::<Result<BTreeSet<_>, _>>()?;
        if !completed.is_subset(&paths) {
            return Err("Invalid Scene readiness file");
        }
        if prepared {
            prepared_bindings.push(reference);
        }
        completed_files.extend(completed);
    }
    for file in completed_files {
        plan.finish(&ticket, file, Ok(()))
            .map_err(|_| "Invalid Scene readiness file")?;
    }
    for reference in prepared_bindings {
        plan.finish(&ticket, reference, Ok(()))
            .map_err(|_| "Invalid Scene readiness binding")?;
    }
    let pending: BTreeSet<_> = plan.pending_required_references().collect();
    let missing = required
        .iter()
        .copied()
        .find(|reference| pending.contains(reference));
    let mut result = json!({"ready": plan.critical_ready(), "missing": missing});
    if let Some(reference) = missing
        && let Some((path, _)) = plan
            .pending_required_files()
            .find(|&(path, binding)| path != reference && binding == reference)
    {
        result["missingPath"] = json!(path);
    }
    Ok(result)
}

fn physical_dependency<'a>(
    entry: &'a Value,
    reference: &str,
) -> Result<Dependency<'a>, &'static str> {
    let raw = entry.as_str().ok_or("Invalid Scene readiness file")?;
    let path = AssetPath::new(raw, PathUse::Runtime)
        .ok()
        .filter(|path| path.runtime_dictionary())
        .ok_or("Invalid Scene readiness file")?;
    let role = match reference.split_once('.') {
        Some(("bgm", _)) => Role::Bgm,
        Some(("se", _)) => Role::Se,
        _ if path.is_one_of(&["plist"]) => Role::Plist,
        _ if path.is_one_of(&["exportjson"]) => Role::Animation,
        _ => Role::Texture,
    };
    Ok(Dependency { path: raw, role })
}

impl View {
    pub(super) fn load_plan(
        &self,
        scene: &Value,
        bgm: &Value,
        critical_only: bool,
        require_visible: bool,
        ready: Option<&Value>,
    ) -> Outcome {
        let critical = scene["critical"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|reference| reference.as_str().ok_or("Invalid Scene critical reference"))
            .collect::<Result<Vec<_>, _>>()?;
        let visibility = require_visible.then(|| self.visibility()).transpose()?;
        let visible = visible_references(visibility.as_ref());
        let required_bgm = bgm.as_str().filter(|_| require_visible);
        let selected_bgm = bgm.as_str().filter(|_| !critical_only);
        // The first-download preview prioritizes the dependencies it needs to display.
        let prefetch = !critical_only && !require_visible;
        let prefetched: Vec<_> = scene["prefetch"]
            .as_array()
            .filter(|_| prefetch)
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .collect();
        let mut priorities = BTreeMap::new();
        priorities.extend(self.models.iter().map(|(reference, model)| {
            let priority = if model["prefetch"] == true {
                Priority::Prefetch
            } else {
                Priority::OnDemand
            };
            (reference.as_str(), priority)
        }));
        priorities.extend(
            prefetched
                .iter()
                .map(|&reference| (reference, Priority::Prefetch)),
        );
        for reference in critical.iter().copied().chain(required_bgm) {
            priorities.entry(reference).or_insert(Priority::OnDemand);
        }
        let stage = if prefetch {
            Stage::Entry
        } else {
            Stage::Visible
        };
        let (plan, ticket) = self.binding_plan(
            stage,
            &critical.iter().copied().collect(),
            &visible,
            &BTreeSet::new(),
            required_bgm,
            priorities,
        )?;
        let required: Vec<_> =
            required_references(critical.into_iter(), visibility.as_ref(), required_bgm)
                .into_iter()
                .filter(|reference| plan.resources()[reference].priority() == Priority::Required)
                .collect();
        let mut seen_required: BTreeSet<_> = required.iter().copied().collect();
        let required: Vec<_> = required
            .into_iter()
            .chain(
                plan.resources()
                    .iter()
                    .filter_map(|(&reference, resource)| {
                        (resource.priority() == Priority::Required
                            && seen_required.insert(reference))
                        .then_some(reference)
                    }),
            )
            .collect();
        if let Some(ready) = ready {
            return report_readiness(plan, ticket, &required, ready);
        }
        let models: Vec<_> = self
            .models
            .keys()
            .filter(|reference| {
                plan.resources()[reference.as_str()].priority() != Priority::OnDemand
            })
            .collect();
        let mut seen_audio = BTreeSet::new();
        let audio: Vec<_> = required
            .iter()
            .copied()
            .chain(prefetched)
            .chain(selected_bgm)
            .chain(
                plan.resources()
                    .iter()
                    .filter_map(|(&reference, resource)| {
                        (resource.priority() != Priority::OnDemand).then_some(reference)
                    }),
            )
            .filter(|reference| {
                matches!(reference.split_once('.'), Some(("bgm" | "se", _)))
                    && (selected_bgm == Some(*reference)
                        || plan
                            .resources()
                            .get(reference)
                            .is_some_and(|resource| resource.priority() != Priority::OnDemand))
                    && seen_audio.insert(*reference)
            })
            .collect();
        let resources: BTreeSet<_> = models
            .iter()
            .map(|name| name.as_str())
            .chain(audio.iter().copied())
            .collect();
        let files = scene
            .get("assets")
            .map(|_| {
                scheduled_files(
                    scene,
                    &ticket,
                    stage,
                    &visible,
                    &BTreeSet::new(),
                    required_bgm,
                )
            })
            .transpose()?;
        let file_bindings = files
            .iter()
            .flatten()
            .flat_map(|file| file.bindings.iter().map(String::as_str))
            .filter(|reference| resources.contains(reference));
        let mut scheduled = BTreeSet::new();
        let load_order: Vec<_> = required
            .iter()
            .copied()
            .filter(|name| resources.contains(name))
            .chain(selected_bgm)
            .chain(file_bindings)
            .chain(models.iter().map(|name| name.as_str()))
            .chain(audio.iter().copied())
            .filter(|name| scheduled.insert(*name))
            .collect();
        let mut result = json!({"required":required,"models":models,"audio":audio,"loadOrder":load_order,
            "groupVisibility":visibility.as_ref().map(|value| &value["groupVisibility"])});
        if let Some(files) = files {
            result["declaredFiles"] = json!(files);
        }
        Ok(result)
    }

    pub(super) fn binding_plan<'a>(
        &'a self,
        stage: Stage,
        root_critical: &BTreeSet<&'a str>,
        visible: &BTreeSet<&'a str>,
        previously_visible: &BTreeSet<&'a str>,
        bgm: Option<&'a str>,
        priorities: BTreeMap<&'a str, Priority>,
    ) -> Result<(Plan<'a>, Ticket), &'static str> {
        // The browser prepares a model or an audio recording as a unit. Its
        // adapter resolves that binding's physical files and decoded handles.
        let scene = SceneName::new(&self.scene_name).ok_or("Invalid Scene name")?;
        let ticket = if let Some(ticket) = &self.preparation_ticket {
            ticket.clone()
        } else {
            // Standalone startup probes and contract tests have no runtime transition.
            Controller::default()
                .begin(
                    scene,
                    Identity {
                        build: "Client preparation",
                        dictionary_generation: 0,
                    },
                )
                .map_err(|_| "Invalid Scene preparation")?
        };
        let entries: Vec<_> = priorities
            .into_iter()
            .map(|(reference, priority)| {
                let asset = AssetRef::parse(reference).ok_or("Invalid Scene binding reference")?;
                let role = match asset.parts().0 {
                    Kind::Bgm => Role::Bgm,
                    Kind::Se => Role::Se,
                    Kind::Animation => Role::Animation,
                    Kind::Background => Role::Background,
                    _ => Role::Image,
                };
                let mut dependencies = vec![Dependency {
                    path: reference,
                    role,
                }];
                if let Some(effect) = self.effects.get(reference) {
                    dependencies.push(Dependency {
                        path: effect,
                        role: Role::Se,
                    });
                }
                Ok((reference, priority, dependencies))
            })
            .collect::<Result<_, &'static str>>()?;
        let bindings = entries
            .iter()
            .map(|(reference, priority, dependencies)| {
                (
                    *reference,
                    Binding {
                        priority: *priority,
                        dependencies,
                    },
                )
            })
            .collect();
        let closure = Plan::prepare(
            &ticket,
            stage,
            root_critical,
            visible,
            previously_visible,
            bgm,
            &bindings,
        )
        .map_err(|_| "Invalid Scene preparation binding")?;
        if self.effects.is_empty() {
            return Ok((closure, ticket));
        }
        // A shared effect inherits the strongest owner's priority. Give every
        // scheduled binding its own readiness so an audio failure is diagnosed by SE reference.
        let entries = closure
            .resources()
            .iter()
            .map(|(&reference, resource)| {
                let role = resource
                    .uses
                    .iter()
                    .next()
                    .ok_or("Invalid Scene preparation binding")?
                    .role;
                Ok((
                    reference,
                    resource.priority(),
                    [Dependency {
                        path: reference,
                        role,
                    }],
                ))
            })
            .collect::<Result<Vec<_>, &'static str>>()?;
        let required = entries
            .iter()
            .filter_map(|(reference, priority, _)| {
                (*priority == Priority::Required).then_some(*reference)
            })
            .collect();
        let bindings = entries
            .iter()
            .map(|(reference, priority, dependencies)| {
                (
                    *reference,
                    Binding {
                        priority: *priority,
                        dependencies,
                    },
                )
            })
            .collect();
        Plan::prepare(
            &ticket,
            Stage::Initial,
            &required,
            &BTreeSet::new(),
            &BTreeSet::new(),
            None,
            &bindings,
        )
        .map(|plan| (plan, ticket))
        .map_err(|_| "Invalid Scene preparation binding")
    }

    fn register(
        &mut self,
        reference: &AssetRef,
        node: &Node<'_, Value>,
        layer: Option<usize>,
    ) -> Result<(), &'static str> {
        let kind = match reference.parts().0 {
            Kind::Image => "image",
            Kind::Button => "button",
            Kind::Toggle => "toggle button",
            Kind::Window => "window",
            Kind::Animation => "animation",
            Kind::Background => "background",
            Kind::Bgm | Kind::Se => return Ok(()),
        };
        let reference = reference.as_str();
        let data = node.data;
        let parent = node.owner.as_ref().map(AssetRef::as_str);
        let mut model = json!({"ref":reference,"kind":kind,"data":data,"parent":parent});
        if parent.is_some() {
            model["layer"] = json!(layer);
            model["critical"] = json!(node.loading.critical);
            model["prefetch"] = json!(node.loading.prefetch);
        }
        if kind == "toggle button" {
            if !matches!(data["default"].as_str(), Some("on" | "off")) {
                return Err("Invalid toggle default");
            }
            model["on"] = json!(data["default"] == "on");
        }
        model["matrix"] = if kind == "background" {
            json!([1, 0, 0, 1, 0, 0])
        } else if kind == "window" {
            // Window geometry consumes axis scale before rotation and reflection.
            scene_geometry::scene_window_matrix(data)?
        } else {
            scene_geometry::transform(data, false)?
        };
        self.models.insert(reference.to_owned(), model);
        Ok(())
    }
    fn groups(&mut self, document: &SceneDocument) -> Result<(), &'static str> {
        let bindings = document
            .scroll_group_bindings()
            .map_err(|error| match error {
                ScrollGroupError::InvalidMembers(_) => "Invalid scroll group members",
                _ => "Invalid scroll group",
            })?;
        let membership = membership_index(
            &self.models.keys().map(String::as_str).collect(),
            bindings
                .iter()
                .map(|(&name, group)| (name, group.members.as_slice())),
        )
        .map_err(|_| "Invalid scroll membership")?;
        // Membership is fully validated before adding group references.
        for (reference, model) in &mut self.models {
            if let Some(group) = membership.get(reference.as_str()) {
                model["group"] = json!(group);
            }
        }
        for (name, binding) in bindings {
            let mut data = document.scroll_groups[name].clone();
            data["x"] = json!(0);
            data["y"] = json!(0);
            self.groups.insert(
                name.to_owned(),
                SceneScrollGroup {
                    data,
                    viewport: binding.viewport,
                },
            );
        }
        Ok(())
    }
    pub(super) fn prepare(scene: &Value) -> Result<Self, &'static str> {
        let document =
            Scene::decode_value(scene.clone(), None).map_err(|_| "Invalid Scene document")?;
        let layout = document.layout().map_err(layout_error)?;
        Self::prepare_document(&document, &layout)
    }

    fn prepare_document(
        document: &SceneDocument,
        layout: &SceneLayout<'_, Value>,
    ) -> Result<Self, &'static str> {
        let layers: BTreeMap<_, _> = layout
            .layers
            .iter()
            .enumerate()
            .map(|(layer, reference)| (reference, layer))
            .collect();
        let mut state = Self {
            scene_name: document.scene.clone(),
            document: Some(document.clone()),
            order: layout
                .draw_order()
                .map(|reference| reference.as_str().to_owned())
                .collect(),
            ..Self::default()
        };
        for (reference, node) in &layout.nodes {
            if reference.parts().0 == Kind::Background {
                continue;
            }
            state.register(reference, node, layers.get(reference).copied())?;
        }
        state.groups(document)?;
        let audio =
            AudioBindings::from_layout(layout).map_err(|_| "Invalid Scene audio registration")?;
        if let Some((reference, node)) = layout
            .nodes
            .iter()
            .find(|(reference, _)| reference.as_str() == "background.main")
        {
            state.register(reference, node, None)?;
        }
        state.effects = state.validate_events(&audio)?;
        state.visible = state.with_visibility_graph(|graph, on, overrides| {
            Ok(state.visibility_value(&graph.visibility(on, overrides)))
        })?;
        Ok(state)
    }

    pub fn scene_critical_bindings(scene: &super::super::scene::Scene) -> Result<Value, String> {
        Self::document_critical_bindings(scene).map_err(str::to_owned)
    }

    pub fn critical_bindings(scene: &Value) -> Outcome {
        let document =
            Scene::decode_value(scene.clone(), None).map_err(|_| "Invalid Scene document")?;
        Self::document_critical_bindings(&document)
    }

    fn document_critical_bindings(document: &SceneDocument) -> Outcome {
        let layout = document.layout().map_err(layout_error)?;
        let state = Self::prepare_document(document, &layout)?;
        let mut seen = BTreeSet::new();
        let references = document
            .critical
            .iter()
            .chain(
                document
                    .critical
                    .iter()
                    .filter_map(|reference| state.effects.get(reference)),
            )
            .filter(|reference| seen.insert(reference.as_str()));
        let bindings = references
            .map(|reference| {
                let key = AssetRef::parse(reference).ok_or("Invalid Scene critical reference")?;
                let kind = key.parts().0;
                let node = layout
                    .nodes
                    .get(&key)
                    .ok_or("Invalid Scene critical reference")?;
                let sources = if kind == Kind::Window {
                    json!(scene_logic::document::window_render_sources(node.data).map_err(|_| "Invalid Scene window appearance")?)
                } else {
                    json!(critical_sources(kind, node.data)?)
                };
                Ok(json!({"ref": reference, "animation": kind == Kind::Animation, "sources": sources}))
            })
            .collect::<Result<_, _>>()?;
        Ok(Value::Array(bindings))
    }
}

pub(super) fn scheduled_files(
    scene: &Value,
    ticket: &Ticket,
    stage: Stage,
    visible: &BTreeSet<&str>,
    previously_visible: &BTreeSet<&str>,
    bgm: Option<&str>,
) -> Result<Vec<ScheduledFile>, &'static str> {
    let document = Scene::decode_value(scene.clone(), Some(ticket.scene().as_str()))
        .map_err(|_| "Invalid Scene document")?;
    let layout = document.layout().map_err(layout_error)?;
    // The schedule orders work. Per-binding preparation still reports format and load failures.
    let files = document
        .diagnostic_load_plan(&layout, ticket, stage, visible, previously_visible, bgm)
        .map_err(|_| "Invalid Scene file plan")?;
    Ok(files
        .scheduled_resources()
        .into_iter()
        .map(|(path, resource)| ScheduledFile {
            path: path.to_owned(),
            required: resource.priority() == Priority::Required,
            bindings: resource
                .uses
                .iter()
                .map(|usage| usage.reference.to_owned())
                .collect(),
        })
        .collect())
}

fn critical_sources(kind: Kind, data: &Value) -> Result<Vec<&Value>, &'static str> {
    let kind = match kind {
        Kind::Button => "button",
        Kind::Toggle => "toggle button",
        _ => return Ok(vec![data]),
    };
    Ok(scene_geometry::image_state_sources(kind, data)
        .map_err(|error| {
            if kind == "button" {
                "Invalid Scene button appearance"
            } else {
                error
            }
        })?
        .into_iter()
        .flat_map(|(_, parts)| parts)
        .collect())
}

pub(super) fn visible_references(visibility: Option<&Value>) -> BTreeSet<&str> {
    visibility
        .and_then(|value| value["visible"].as_array())
        .into_iter()
        .flatten()
        .filter(|entry| entry[1] == true)
        .filter_map(|entry| entry[0].as_str())
        .collect()
}

fn layout_error(error: DocumentLayoutError) -> &'static str {
    match error {
        DocumentLayoutError::Layout(LayoutError::InvalidLayer(_)) => "Invalid child layer",
        DocumentLayoutError::Layout(
            LayoutError::InvalidOrder(_) | LayoutError::MissingOrder(_),
        ) => "Invalid asset order",
        DocumentLayoutError::InvalidShow(_) => "Invalid show event",
        _ => "Invalid Scene asset layout",
    }
}

use crate::serialization::valid_sha256;
use crate::serialization::value::MAX_SAFE_INTEGER;
use serde_json::{Value, json};

mod catalog_staging;
mod dependency;
mod dictionary;
mod dictionary_digests;
mod dictionary_relocation;
mod dictionary_revision;
mod distribution;
mod import;
mod package_manifests;
mod paths;
mod release_manifests;
mod settings;
mod story;

pub use story::{
    STORY_ENTRY_FILENAME, STORY_INDEX, StoryAssetGroup, StoryAssetIndex, StoryAssetRevision,
    StoryLaunch, VerifiedStoryAsset, supported_story_extension,
};

#[cfg(target_arch = "wasm32")]
pub(crate) use dependency::DependencyResolver;
pub use dependency::resolve;
#[cfg(target_arch = "wasm32")]
pub(crate) use dictionary::runtime_path_overrides;
pub use dictionary::{
    AudioDictionary, AudioReferenceKind, SceneReferenceIndex, dictionary, voice_reference,
};
use dictionary::{audio_reference, export_json_dictionary};
use dictionary_digests::dictionary_digests;
#[cfg(target_arch = "wasm32")]
pub(crate) use dictionary_digests::startup_dictionary_digests;
use dictionary_relocation::{dictionary_relocation_evidence, dictionary_transition};
use dictionary_revision::{
    dictionary_generation, dictionary_matches_manifest, dictionary_publication_revision,
    dictionary_replacement,
};
#[cfg(target_arch = "wasm32")]
pub(crate) use distribution::managed_download_plan;
pub use distribution::manifest;
use distribution::{shared_distribution_assets, static_manifest_v2};

pub use import::DictionaryImportIndex;
pub(super) use import::import_candidate;
use import::{dictionary_import_plan, import_directory_entries, import_relative_order};

pub(super) use paths::import_extension;
use paths::{DICTIONARY_EXTENSIONS, asset_path_key, valid_asset_basename};
pub use paths::{local_path, runtime_dictionary_extension, safe_asset};

pub fn hash(value: &Value) -> bool {
    value.as_str().is_some_and(valid_sha256)
}

pub fn dispatch(method: &str, a: &Value) -> Result<Value, &'static str> {
    match method {
        "catalogFeatureKinds" => Ok(json!(catalog_staging::FEATURE_KINDS)),
        "validCatalogUnavailableEntries" => Ok(Value::Bool(
            catalog_staging::valid_unavailable_entries(&a[0], &a[1]),
        )),
        "catalogStagingFailure" => {
            catalog_staging::stage_failures(&a[0], &a[1], a[2] == true, a[3] == true)
        }
        "distributionDownloadPlan" => distribution::download_plan(&a[0], a[1] == true),
        "distributionSceneInventory" => distribution::scene_inventory(&a[0], a[1] == true),
        "clientBuildStagingPlan" => {
            distribution::build_staging_plan(&a[0], a[1] == true, a[2] == true)
        }
        "staticDistributionInventory" => distribution::static_inventory(
            a[0].as_str().ok_or("invalid_json")?,
            &a[1],
            a[2] == true,
            a[3] == true,
        ),
        "optionalDistributionScene" => Ok(Value::Bool(
            a[0].as_str().is_some_and(distribution::is_optional_scene),
        )),
        "createQuestCheckpointWrite" => {
            crate::quest::checkpoint::write_journal::create(&a[0], &a[1], &a[2])
        }
        "questCheckpointWriteRecovery" => crate::quest::checkpoint::write_journal::recover(
            a[0].as_str().ok_or("invalid_checkpoint_write_record")?,
            &a[1],
        ),
        "voiceReference" => voice_reference(a[0].as_str().ok_or("Invalid Voice reference")?, &a[1]),
        "relativeStoryReference" => {
            story::relative_story_reference(a[0].as_str().ok_or("invalid_story_reference")?)
        }
        "validInitialDictionaryReference" => Ok(json!(
            release_manifests::valid_initial_dictionary_reference(&a[0])
        )),
        "runtimeDictionaryDigests" => release_manifests::runtime_dictionary_digests(&a[0]),
        "stagedDictionaryMatchesManifest" => {
            dictionary_revision::staged_dictionary_matches_manifest(&a[0], &a[1])
        }
        "dictionaryTransferSize" => release_manifests::dictionary_transfer_size(&a[0]),
        "dictionary" => dictionary(&a[0], a[1].as_str().ok_or("Invalid asset extension")?),
        "exportJsonDictionaryText" => {
            let text = a[0].as_str().ok_or("Invalid AssetDictionary text")?;
            let data = crate::serialization::json::parse(text)
                .map_err(|_| "Invalid AssetDictionary JSON")?;
            export_json_dictionary(&data)
        }
        "assetPathKey" => {
            let path = a[0]
                .as_str()
                .filter(|path| safe_asset(path))
                .ok_or("Invalid asset path")?;
            Ok(json!(asset_path_key(path)))
        }
        "assetPathKeys" => {
            let paths = a[0].as_array().ok_or("Invalid asset paths")?;
            Ok(json!(
                paths
                    .iter()
                    .map(|path| path
                        .as_str()
                        .filter(|path| safe_asset(path))
                        .map(asset_path_key))
                    .collect::<Vec<_>>()
            ))
        }
        "dictionaryText"
        | "runtimeDictionaryText"
        | "voiceReferenceText"
        | "effectReferenceText" => {
            let text = a[0].as_str().ok_or("Invalid AssetDictionary text")?;
            let data = crate::serialization::json::parse(text)
                .map_err(|_| "Invalid AssetDictionary JSON")?;
            let argument = a[1]
                .as_str()
                .ok_or("Invalid AssetDictionary lookup argument")?;
            dictionary::validate_schema(&a[2])?;
            match method {
                "dictionaryText" => dictionary(&data, argument),
                "runtimeDictionaryText" => dictionary::runtime_paths(&data, argument),
                "effectReferenceText" => audio_reference(argument, &data, false),
                _ => voice_reference(argument, &data),
            }
        }
        "dictionaryDigests" => {
            dictionary_digests(a[0].as_str().ok_or("invalid_dictionary_digests")?)
        }
        "dictionaryDigestEntries" => dictionary_digests::dictionary_digest_entries(&a[0]),
        "dictionaryMatchesManifest" => dictionary_matches_manifest(&a[0], &a[1]),
        "initialSceneNames" => dictionary::initial_scene_names(
            a[0].as_str().ok_or("Invalid initial Scene index")?,
            &a[1],
        ),
        "sceneFileReferences" => {
            let text = a[0].as_str().ok_or("invalid_scene")?;
            let name = a[1].as_str().ok_or("invalid_scene_name")?;
            dictionary::scene_file_references(text, name)
        }
        "resolvedSceneResourceReferences" => {
            // Initial preparation covers the authored Scene, including controls hidden at runtime.
            let scene = crate::ui::scene::Scene::parse_resolved_authored(
                a[0].as_str().ok_or("invalid_scene")?,
                a[1].as_str().ok_or("invalid_scene_name")?,
            )
            .map_err(|_| "invalid_scene")?;
            scene.startup_resource_references()
        }
        "initialSceneOverlayGraph" => dictionary::initial_scene_overlay_graph(&a[0]),
        "resolvedSceneDictionaryPaths" | "resolvedSceneRuntimeDictionaryPaths" => {
            dictionary::scene_paths(
                method,
                a[0].as_str().ok_or("invalid_scene")?,
                a[1].as_str().ok_or("invalid_scene_name")?,
            )
        }
        "dictionaryTransition" => {
            let previous =
                crate::serialization::json::parse(a[0].as_str().ok_or("Invalid AssetDictionary")?)
                    .map_err(|_| "Invalid AssetDictionary")?;
            let next =
                crate::serialization::json::parse(a[1].as_str().ok_or("Invalid AssetDictionary")?)
                    .map_err(|_| "Invalid AssetDictionary")?;
            dictionary_transition(
                &previous,
                &next,
                a[2].as_str().ok_or("Invalid asset extension")?,
            )
        }
        "dictionaryGeneration" => {
            dictionary_generation(a[0].as_str().ok_or("Invalid dictionary generation text")?)
        }
        "dictionaryReplacement" => dictionary_replacement(
            a[0].as_str().ok_or("Invalid dictionary generation text")?,
            a[1].as_str().ok_or("Invalid dictionary generation text")?,
        ),
        "dictionaryPublicationRevision" => dictionary_publication_revision(&a[0], &a[1], &a[2]),
        "dictionaryPublicationRecord" => {
            dictionary_revision::dictionary_publication_record(&a[0], &a[1], &a[2], &a[3], &a[4])
        }
        "dictionaryImportPlan" => dictionary_import_plan(a),
        "validateImportedCollection" => import::validate_collection(&a[0], &a[1]),
        "assetImportCollectionDestination" => import::collection_destination(&a[0]),
        "characterCollectionRarity" => Ok(json!(
            a[0].as_str()
                .and_then(super::character_source::collection_rarity)
        )),
        "homeLeaderImage" => {
            const HOME_LEADER_X: f64 = 231.0;
            const HOME_LEADER_Y: f64 = -101.5;
            let id = a[0]
                .as_u64()
                .and_then(|id| u32::try_from(id).ok())
                .filter(|id| *id != 0 && *id != u32::MAX)
                .ok_or("Invalid Character ID")?;
            let number = super::character_source::base_character_id(id);
            Ok(json!({
                "filename": format!("card_n_{number:04}_m.png"),
                "placement": {"px": HOME_LEADER_X, "py": HOME_LEADER_Y, "sx": 1, "sy": 1, "rotate": 0}
            }))
        }
        "homeLeaderVoiceNumber" => {
            let collection: Value = crate::serialization::json::parse(
                a[0].as_str().ok_or("Missing leader collection")?,
            )
            .map_err(|_| "Invalid leader collection JSON")?;
            let number = collection["charaNo"]
                .as_u64()
                .and_then(|number| u32::try_from(number).ok())
                .ok_or("Invalid leader collection charaNo")?;
            Ok(json!(number))
        }
        "characterListIcon" => {
            let id = a[0]
                .as_u64()
                .and_then(|id| u32::try_from(id).ok())
                .filter(|id| *id != 0 && *id != u32::MAX)
                .ok_or("Invalid Character ID")?;
            let base = super::character_source::base_character_id(id);
            let awakenings = a[1]
                .as_u64()
                .filter(|count| *count <= crate::quest::character_growth::MAX_AWAKENINGS)
                .ok_or("Invalid owned character awakening count")?;
            // The card filename level equals the owned awakening count + 1.
            let card_level = awakenings + 1;
            Ok(json!(format!("card_n_{base}_{card_level}.png")))
        }
        "characterRarityPath" => {
            let id = a[0]
                .as_u64()
                .and_then(|id| u32::try_from(id).ok())
                .filter(|id| *id != 0 && *id != u32::MAX)
                .ok_or("Invalid Character ID")?;
            Ok(json!(format!(
                "memorial/json/collection/{}.json",
                super::character_source::base_character_id(id)
            )))
        }
        "dictionaryRelocationEvidence" => dictionary_relocation_evidence(a),
        "dictionaryRelocationSourceMatches" => Ok(Value::Bool(
            dictionary_relocation::relocation_source_matches(&a[0], &a[1], &a[2]),
        )),
        "dictionaryRelocationTargetSnapshots" => Ok(
            dictionary_relocation::valid_relocation_target_snapshots(&a[0], &a[1]),
        ),
        "assetImportDirectoryEntries" => import_directory_entries(&a[0], true),
        "assetImportWalkEntries" => import_directory_entries(&a[0], false),
        "assetImportCandidate" => import_candidate(&a[0], &a[1]),
        "inspectAssetImportCandidates" => import::inspect_candidates(&a[0]),
        "resumedAssetImportSources" => import::resume_source_index(&a[0]),
        "assetImportRelativeOrder" => import_relative_order(&a[0]),
        "localAssetPreferences" => settings::local_asset_preferences(&a[0]),
        "dictionaryUpdateSettings" => settings::dictionary_update_settings(&a[0]),
        "operatorDictionarySettings" => settings::operator_dictionary_settings(&a[0]),
        "addAssetAssignment" => super::import_assignments::add(
            a[0].as_str().ok_or("Invalid asset assignments JSON")?,
            a[1].as_u64().ok_or("Invalid asset import ID")?,
            &a[2],
        ),
        "assetAssignments" => super::import_assignments::validate(
            a[0].as_str().ok_or("Invalid asset assignments JSON")?,
        ),
        "removeAssetAssignment" => super::import_assignments::remove(
            a[0].as_str().ok_or("Invalid asset assignments JSON")?,
            a[1].as_u64().ok_or("Invalid asset import ID")?,
        ),
        "assetOperationJournal" => super::import_journal::validate(
            a[0].as_str().ok_or("Invalid asset operation JSON")?,
            a[1].as_u64().ok_or("Invalid asset operation ID")?,
        ),
        "assetOperationDestinations" => super::import_journal::destinations(&a[0]),
        "assetImportBatch" => super::import_batch::validate(&a[0]),
        "assetRepairOperation" => super::import_repair::validate(&a[0], &a[1]),
        "committedAssetRepairPlan" => super::import_repair::committed_plan(&a[0], &a[1]),
        "assetRepairRecoveryInventory" => super::import_repair::recovery_inventory(&a[0]),
        "assetWriterState" => super::writer_state::validate(&a[0]),
        "assetWriterStopped" => super::writer_state::stopped(&a[0], &a[1], &a[2]),
        "assetBatchWriterStopped" => super::writer_state::batch_stopped(&a[0], &a[1], &a[2]),
        "interruptedAssetWriterEpoch" => super::writer_state::interrupted_epoch(&a[0]),
        "recoverAssetWriter" => super::writer_state::begin_recovery(&a[0], &a[1], &a[2]),
        "issueAssetWriterTicket" => super::writer_state::issue(&a[0], a[1] == true, &a[2]),
        "finishAssetWriterTicket" => super::writer_state::finish(&a[0], &a[1]),
        "assetWriterPaths" => super::writer_state::destination_paths(&a[0]),
        "drainAssetWriterTicket" => super::writer_state::drain(&a[0], &a[1]),
        "jsonByteLimit" => Ok(json!(crate::serialization::json::MAX_JSON_BYTES)),
        "staticManifestV2" => static_manifest_v2(a[0].as_str().ok_or("invalid_manifest")?, &a[1]),
        "staticManifestV3" => {
            release_manifests::static_manifest(a[0].as_str().ok_or("invalid_manifest")?)
        }
        "staticManifestV4" => {
            package_manifests::validate(a[0].as_str().ok_or("invalid_manifest")?, false)
        }
        "dictionaryManifestV2" => {
            package_manifests::validate(a[0].as_str().ok_or("invalid_manifest")?, true)
        }
        "distributedBuildManifest" => {
            release_manifests::distributed_build_manifest(a[0].as_str().ok_or("invalid_manifest")?)
        }
        "distributedBuildTransportManifest" => release_manifests::distributed_transport_manifest(
            a[0].as_str().ok_or("invalid_manifest")?,
        ),
        "distributedDictionaryManifest" => release_manifests::distributed_dictionary_manifest(
            a[0].as_str().ok_or("invalid_manifest")?,
        ),
        "projectBuildMetadata" => release_manifests::project_build_metadata(&a[0]),
        "adoptedInitialBuildMatches" => Ok(json!(
            release_manifests::adopted_initial_build_matches(&a[0], &a[1])
        )),
        "dictionaryManifestV1" => {
            release_manifests::dictionary_manifest(a[0].as_str().ok_or("invalid_manifest")?)
        }
        "storedDictionaryManifest" => release_manifests::stored_dictionary_manifest(
            a[0].as_str().ok_or("invalid_manifest")?,
            &a[1],
        ),
        "dictionaryReleaseText"
        | "dictionaryReleasePathEntries"
        | "validateDictionaryReleaseText" => {
            let text = a[0].as_str().ok_or("Invalid AssetDictionary text")?;
            let data = crate::serialization::json::parse(text)
                .map_err(|_| "Invalid AssetDictionary JSON")?;
            dictionary::validate_schema(&a[2])?;
            let paths = dictionary::distribution_dictionary(
                &data,
                a[1].as_str().ok_or("Invalid extension")?,
            )?;
            Ok(match method {
                "validateDictionaryReleaseText" => Value::Null,
                "dictionaryReleasePathEntries" => json!(
                    paths
                        .into_iter()
                        .map(|path| (asset_path_key(&path).into_owned(), path))
                        .collect::<Vec<_>>()
                ),
                _ => json!(paths),
            })
        }
        "sceneAssetReferencePaths" => {
            let text = a[0].as_str().ok_or("Invalid AssetDictionary text")?;
            let data = crate::serialization::json::parse(text)
                .map_err(|_| "Invalid AssetDictionary JSON")?;
            dictionary::scene_asset_reference(
                &data,
                a[1].as_str().ok_or("Invalid extension")?,
                &a[2],
            )
        }
        "sharedDistributionAssets" => shared_distribution_assets(&a[0], &a[1]),
        "manifest" | "fixedBuildPlacement" => {
            let text = a[0].as_str().ok_or("invalid_manifest")?;
            let value = crate::serialization::json::parse(text).map_err(|_| "invalid_json")?;
            if method == "fixedBuildPlacement" {
                distribution::fixed_build_placement(&value)
            } else {
                manifest(&value)
            }
        }
        "resolve" => resolve(
            a[0].as_str().ok_or("Invalid dependency reference")?,
            a[1].as_str().ok_or("Invalid dependency base")?,
            a[2].as_array().ok_or("Invalid dependency paths")?,
        ),
        "source" => super::release_source::source(&a[0]),
        "sourceText" => {
            let text = a[0].as_str().ok_or("invalid_source")?;
            let source = crate::serialization::json::parse(text).map_err(|_| "invalid_json")?;
            super::release_source::source(&source)
        }
        "revision" => {
            if hash(&a[0]) {
                Ok(Value::Null)
            } else {
                Err("invalid_revision")
            }
        }
        _ => Err("Unknown asset policy"),
    }
}

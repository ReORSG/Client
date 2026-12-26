use reorsg_client::assets::{
    browser_policy::{SceneReferenceIndex, dispatch},
    zip_import,
};
use scene_logic::{asset::RUNTIME_DICTIONARY_EXTENSIONS, index::scene_relative_name};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    path::{Path, PathBuf},
};

type DictionaryKeys = BTreeMap<String, SceneReferenceIndex>;

fn read_text(path: &Path) -> String {
    fs::read_to_string(path).unwrap_or_else(|error| panic!("{}: {error}", path.display()))
}

fn dictionary_keys(text: &str, extension: &str) -> Vec<(String, String)> {
    let entries = dispatch("dictionaryReleasePathEntries", &json!([text, extension]))
        .unwrap_or_else(|error| panic!("{extension}/assets_dict.json: {error}"));
    serde_json::from_value(entries).expect("dictionary path entries")
}

fn check_scene(name: &str, path: &str, text: &str, keys: &DictionaryKeys) -> Vec<String> {
    if let Err(error) = reorsg_client::ui::scene::Scene::parse(text, name) {
        return vec![format!("{path}: {error}")];
    }
    let references = match dispatch("sceneFileReferences", &json!([text, name])) {
        Ok(value) => value,
        Err(error) => return vec![format!("{path}: {error}")],
    };
    let references: Vec<Value> =
        serde_json::from_value(references).expect("Scene dictionary references");
    let mut resolved = BTreeMap::new();
    let failures: Vec<_> = references
        .into_iter()
        .filter_map(|reference| {
            let name = reference["name"].as_str().expect("Scene reference name");
            let extension = name
                .rsplit_once('.')
                .expect("Scene reference extension")
                .1
                .to_ascii_lowercase();
            let found = keys
                .get(&extension)
                .and_then(|index| index.paths(&reference).ok());
            if let Some(paths) = found {
                let selected = paths[0].as_str().expect("Resolved asset path");
                resolved.insert(
                    (
                        name.to_owned(),
                        reference["sha256"].as_str().unwrap().to_owned(),
                    ),
                    selected.to_owned(),
                );
                None
            } else {
                Some(format!(
                    "{path}: dictionary_scene_path_unavailable: {reference}"
                ))
            }
        })
        .collect();
    if !failures.is_empty() {
        return failures;
    }
    let mut scene: Value = serde_json::from_str(text).expect("Validated Scene JSON");
    if let Err(error) =
        scene_logic::document::resolve_scene_asset_references(&mut scene, |reference| {
            resolved
                .get(&(reference.name.to_owned(), reference.sha256.to_owned()))
                .cloned()
                .map(Some)
                .ok_or_else(|| format!("Unresolved Scene asset: {}", reference.name))
        })
        .and_then(|_| {
            scene_logic::document::SceneDocument::from_resolved_value(scene, Some(name)).map(|_| ())
        })
    {
        return vec![format!("{path}: {error}")];
    }
    failures
}

fn scene_files(directory: &Path, root: &Path, paths: &mut Vec<String>) {
    for entry in
        fs::read_dir(directory).unwrap_or_else(|error| panic!("{}: {error}", directory.display()))
    {
        let entry = entry.expect("Scene directory entry");
        let file_type = entry.file_type().expect("Scene file type");
        let path = entry.path();
        if file_type.is_dir() {
            scene_files(&path, root, paths);
        } else if file_type.is_file() && path.extension().is_some_and(|ext| ext == "json") {
            let relative = path
                .strip_prefix(root)
                .expect("Scene path relative to root");
            let relative = relative
                .to_str()
                .expect("UTF-8 Scene path")
                .replace('\\', "/");
            if relative != "scene_index.json" {
                paths.push(relative);
            }
        }
    }
}

fn verify_bytes(bytes: &[u8], entry: &Value, path: &str) {
    assert_eq!(
        Some(bytes.len() as u64),
        entry["size_bytes"].as_u64(),
        "{path}"
    );
    assert_eq!(
        format!("{:x}", Sha256::digest(bytes)),
        entry["sha256"].as_str().expect("manifest hash"),
        "{path}"
    );
}

struct PublishedPackage {
    bytes: Vec<u8>,
    directory: zip_import::Directory,
    entries: BTreeMap<String, zip_import::Entry>,
}

impl PublishedPackage {
    fn read(root: &Path, descriptor: &Value) -> Self {
        let path = descriptor["path"].as_str().expect("package path");
        let bytes = fs::read(root.join(path)).unwrap_or_else(|error| panic!("{path}: {error}"));
        verify_bytes(&bytes, descriptor, path);
        let tail = &bytes[bytes.len().saturating_sub(zip_import::END_WINDOW)..];
        let zip_import::End::Standard(directory) =
            zip_import::archive_end(tail, bytes.len() as u64).expect("package end record")
        else {
            panic!("{path}: fixed packages must not use ZIP64");
        };
        let mut entries = BTreeMap::new();
        let mut offset = directory.offset as usize;
        for _ in 0..directory.count {
            let length =
                zip_import::central_record_size(&bytes[offset..]).expect("central record size");
            let entry = zip_import::package_central_entry(&bytes[offset..offset + length])
                .expect("central package record");
            offset += length;
            assert!(
                entries.insert(entry.path.clone(), entry).is_none(),
                "{path}: duplicate package entry"
            );
        }
        assert_eq!(
            offset as u64,
            directory.offset + directory.size,
            "{path}: central directory size mismatch"
        );
        Self {
            bytes,
            directory,
            entries,
        }
    }

    fn member(&self, path: &str, expected: &Value) -> Vec<u8> {
        let entry = self
            .entries
            .get(path)
            .unwrap_or_else(|| panic!("{path}: missing ZIP package entry"));
        assert_eq!(
            Some(entry.uncompressed),
            expected["size_bytes"].as_u64(),
            "{path}: package entry size mismatch"
        );
        let offset = entry.header as usize;
        let length =
            zip_import::local_record_size(&self.bytes[offset..]).expect("local record size");
        let local = zip_import::package_local_entry(
            entry,
            &self.bytes[offset..offset + length],
            self.directory.offset,
        )
        .expect("local package record");
        let compressed = &self.bytes[local.data as usize..local.end as usize];
        let mut decoder = zip_import::Inflate::new(
            entry.method,
            entry.compressed,
            entry.uncompressed,
            entry.crc,
        )
        .expect("package decoder");
        let mut bytes = Vec::new();
        while !decoder.ended() {
            let start = decoder.consumed() as usize;
            let end = (start + zip_import::CHUNK_SIZE).min(compressed.len());
            bytes.extend(
                decoder
                    .push(&compressed[start..end])
                    .expect("package member decompression"),
            );
        }
        bytes
    }
}

struct PublishedGeneration<'a> {
    root: &'a Path,
    manifest: &'a Value,
    package: Option<(String, PublishedPackage)>,
}

impl<'a> PublishedGeneration<'a> {
    fn new(root: &'a Path, manifest: &'a Value) -> Self {
        Self {
            root,
            manifest,
            package: None,
        }
    }

    fn verified_text(&mut self, entry: &Value) -> String {
        let relative = entry["path"].as_str().expect("manifest path");
        let path = relative.strip_prefix("./").unwrap_or(relative);
        let package = entry["package"].as_str().unwrap_or("");
        let bytes = if package.is_empty() {
            fs::read(self.root.join(path)).unwrap_or_else(|error| panic!("{path}: {error}"))
        } else {
            if self
                .package
                .as_ref()
                .is_none_or(|(name, _)| name != package)
            {
                let descriptor = self.manifest["packages"]
                    .as_array()
                    .expect("package descriptors")
                    .iter()
                    .find(|item| item["path"] == package)
                    .expect("package descriptor");
                self.package = Some((
                    package.to_owned(),
                    PublishedPackage::read(self.root, descriptor),
                ));
            }
            self.package
                .as_ref()
                .expect("loaded package")
                .1
                .member(path, entry)
        };
        verify_bytes(&bytes, entry, path);
        String::from_utf8(bytes).unwrap_or_else(|error| panic!("{path}: {error}"))
    }
}

fn check_published_build(root: &Path) -> (usize, Vec<String>) {
    let build_text = read_text(&root.join("static_manifest.json"));
    let build =
        dispatch("distributedBuildManifest", &json!([build_text])).expect("Client Build manifest");
    let dictionary_text = read_text(&root.join("asset_dictionary_manifest.json"));
    let dictionary = dispatch("distributedDictionaryManifest", &json!([dictionary_text]))
        .expect("dictionary manifest");
    assert!(
        build["supported_dictionary_schema_versions"]
            .as_array()
            .expect("supported dictionary schemas")
            .contains(&dictionary["dictionary_schema_version"])
    );
    let build_root = root.join("builds").join(
        build["client_build_id"]
            .as_u64()
            .expect("Build ID")
            .to_string(),
    );
    let dictionary_root = root.join("dictionaries").join(
        dictionary["dictionary_version"]
            .as_u64()
            .expect("dictionary version")
            .to_string(),
    );
    assert_eq!(
        read_text(&build_root.join("static_manifest.json")),
        build_text
    );
    assert_eq!(
        read_text(&dictionary_root.join("asset_dictionary_manifest.json")),
        dictionary_text
    );
    let mut build_files = PublishedGeneration::new(&build_root, &build);
    let mut dictionary_files = PublishedGeneration::new(&dictionary_root, &dictionary);

    let files = build["files"].as_array().expect("Build files");
    let index_entry = files
        .iter()
        .find(|entry| entry["kind"] == "scene_index")
        .expect("Scene Index in Build manifest");
    let manifest_paths: Vec<_> = files
        .iter()
        .map(|entry| {
            entry["path"]
                .as_str()
                .expect("Build manifest path")
                .trim_start_matches("./")
        })
        .collect();
    dispatch(
        "initialSceneNames",
        &json!([build_files.verified_text(index_entry), manifest_paths]),
    )
    .expect("Scene Index and Build manifest must identify the same Scenes");
    let paths: Vec<_> = files
        .iter()
        .filter_map(|entry| {
            entry["path"]
                .as_str()?
                .trim_start_matches("./")
                .strip_prefix("assets/")
        })
        .collect();
    let managed: BTreeSet<String> = serde_json::from_value::<Vec<Option<String>>>(
        dispatch("assetPathKeys", &json!([paths])).expect("managed path keys"),
    )
    .expect("managed keys")
    .into_iter()
    .flatten()
    .collect();
    let mut keys = DictionaryKeys::new();
    let mut failures = Vec::new();
    for entry in dictionary["files"].as_array().expect("dictionary files") {
        let relative = entry["path"]
            .as_str()
            .expect("dictionary path")
            .trim_start_matches("./");
        let extension = relative.split('/').next().expect("dictionary extension");
        let text = dictionary_files.verified_text(entry);
        for (key, path) in dictionary_keys(&text, extension) {
            if managed.contains(&key) {
                failures.push(format!("./assets/{path}: dictionary_managed_path_conflict"));
            }
        }
        if RUNTIME_DICTIONARY_EXTENSIONS.contains(&extension) {
            keys.insert(
                extension.to_owned(),
                SceneReferenceIndex::new(&text, extension, None).expect("Runtime dictionary"),
            );
        }
    }
    let mut count = 0;
    for entry in files.iter().filter(|entry| entry["kind"] == "scene_json") {
        let path = entry["path"]
            .as_str()
            .expect("Scene manifest path")
            .trim_start_matches("./");
        let relative = path.strip_prefix("assets/scene/").expect("Scene path");
        let name = scene_relative_name(relative).expect("Scene name");
        failures.extend(check_scene(
            name.as_str(),
            path,
            &build_files.verified_text(entry),
            &keys,
        ));
        count += 1;
    }
    (count, failures)
}

fn check_game_assets(root: &Path) -> (usize, Vec<String>) {
    let mut keys = DictionaryKeys::new();
    for extension in ["css", "html", "js", "json"] {
        let path = root.join("dict").join(extension).join("assets_dict.json");
        dictionary_keys(&read_text(&path), extension);
    }
    for extension in RUNTIME_DICTIONARY_EXTENSIONS {
        let path = root.join("dict").join(extension).join("assets_dict.json");
        keys.insert(
            extension.to_owned(),
            SceneReferenceIndex::new(&read_text(&path), extension, None)
                .unwrap_or_else(|error| panic!("{extension}/assets_dict.json: {error}")),
        );
    }
    let scene_root = root.join("scene");
    let mut paths = Vec::new();
    scene_files(&scene_root, &scene_root, &mut paths);
    paths.sort();
    let mut failures = Vec::new();
    for path in &paths {
        let name = scene_relative_name(path).expect("Scene name");
        failures.extend(check_scene(
            name.as_str(),
            path,
            &read_text(&scene_root.join(path)),
            &keys,
        ));
    }
    (paths.len(), failures)
}

#[test]
fn scene_dictionary_compatibility() {
    let (count, mut failures) = match std::env::var_os("REORSG_TEST_PUBLICATION_ROOT") {
        Some(root) => check_published_build(&PathBuf::from(root)),
        None => check_game_assets(&Path::new(env!("CARGO_MANIFEST_DIR")).join("assets")),
    };
    assert!(count > 0, "No Scenes tested");
    failures.sort();
    assert!(
        failures.is_empty(),
        "{} incompatible references across {count} Scenes:\n{}",
        failures.len(),
        failures.join("\n")
    );
    println!("Validated {count} Scenes against the asset dictionaries");
}

use reorsg_client::assets::{
    browser_policy, gacha_source, game_assets, master_diagnostics, release_source,
};
use reorsg_client::serialization;
use scene_logic::index::SceneIndexDocument;
use serde_json::json;
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    env, fs, io,
    path::Path,
    process::ExitCode,
};

fn permanent_gacha_blockers(catalog: &game_assets::Sources) -> BTreeMap<&str, &BTreeSet<String>> {
    catalog
        .gacha_blockers
        .iter()
        .filter(|(path, blockers)| {
            !blockers.is_empty() && gacha_source::identity(path).is_ok_and(|(_, id)| id == 0)
        })
        .map(|(path, blockers)| (path.as_str(), blockers))
        .collect()
}

fn check(root: &Path) -> Result<bool, Box<dyn std::error::Error>> {
    let source =
        serialization::json::parse(&fs::read_to_string(root.join("game_assets_source.json"))?)?;
    let source = release_source::source(&source)?;
    let manifest =
        game_assets::manifest(&fs::read_to_string(root.join("game_assets_manifest.json"))?)?;
    let mut files = BTreeMap::new();
    for entry in &manifest.files {
        if !game_assets::is_catalog_text(&entry.kind) {
            continue;
        }
        let bytes = fs::read(root.join(&entry.path[2..]))
            .map_err(|error| format!("{}: {error}", entry.path))?;
        if bytes.len() as u64 != entry.size_bytes
            || format!("{:x}", Sha256::digest(&bytes)) != entry.sha256
        {
            return Err(format!(
                "{}: 配布目録とサイズまたはSHA-256が一致しません。",
                entry.path
            )
            .into());
        }
        // Scene format validation belongs to the authoring tools and runtime loader.
        // Publication still verifies the exact bytes against the fixed manifest.
        if entry.kind == "scene_json" {
            continue;
        }
        let text = String::from_utf8(bytes).map_err(|error| format!("{}: {error}", entry.path))?;
        files.insert(entry.path.clone(), text);
    }
    let (duplicates, invalid_csv) = master_diagnostics::inspect(&manifest, &files);
    if duplicates.is_empty() && invalid_csv.is_empty() {
        let catalog = game_assets::sources(&manifest, &files)?;
        let quest: BTreeMap<_, _> = catalog
            .quest_blockers
            .iter()
            .filter(|(_, blockers)| {
                blockers
                    .iter()
                    .any(|reason| !reason.starts_with("blocked_spec:"))
            })
            .collect();
        let gacha = permanent_gacha_blockers(&catalog);
        if catalog.blockers.is_empty() && quest.is_empty() && gacha.is_empty() {
            return Ok(true);
        }
        eprintln!("ビルドに含めるオフライン機能の配布データを検証できませんでした。");
        eprintln!(
            "{}",
            json!({"code":"offline_sources_invalid","commit_sha":source["commit_sha"],
            "shared":catalog.blockers,"quests":quest,"gacha":gacha})
        );
        return Ok(false);
    }
    if duplicates.is_empty() {
        eprintln!("マスターデータのCSV構文が不正です。");
    } else {
        eprintln!("マスターデータに重複IDがあります。");
    }
    eprintln!(
        "{}",
        json!({"code":if duplicates.is_empty() {"invalid_csv"} else {"duplicate_id"},
            "commit_sha":source["commit_sha"], "groups":duplicates, "invalidCsv":invalid_csv})
    );
    Ok(false)
}

fn write_scene_index() -> Result<(), Box<dyn std::error::Error>> {
    let paths: Vec<String> = serde_json::from_reader(io::stdin().lock())?;
    let index = SceneIndexDocument::from_paths(paths.iter().map(String::as_str), |bytes| {
        Sha256::digest(bytes).into()
    })
    .map_err(|error| format!("Invalid Scene index: {error:?}"))?;
    serde_json::to_writer(io::stdout().lock(), &index)?;
    Ok(())
}

fn main() -> ExitCode {
    let mut args = env::args_os().skip(1).peekable();
    if args.next_if_eq("--scene-index").is_some() {
        if args.next().is_some() {
            return ExitCode::FAILURE;
        }
        return match write_scene_index() {
            Ok(()) => ExitCode::SUCCESS,
            Err(error) => {
                eprintln!("[BUILD_SCENE_INDEX_INVALID] {error}");
                ExitCode::FAILURE
            }
        };
    }
    if args.next_if_eq("--package-manifest").is_some() {
        let Some(kind) = args.next() else {
            return ExitCode::FAILURE;
        };
        let method = match kind.to_str() {
            Some("build") => "staticManifestV4",
            Some("dictionary") => "dictionaryManifestV2",
            _ => return ExitCode::FAILURE,
        };
        let Some(path) = args.next().filter(|_| args.next().is_none()) else {
            return ExitCode::FAILURE;
        };
        return match fs::read_to_string(path)
            .map_err(|error| error.to_string())
            .and_then(|text| {
                browser_policy::dispatch(method, &json!([text])).map_err(str::to_owned)
            }) {
            Ok(_) => ExitCode::SUCCESS,
            Err(error) => {
                eprintln!("圧縮配布目録を検証できませんでした。[PACKAGE_MANIFEST_INVALID] {error}");
                ExitCode::FAILURE
            }
        };
    }
    if args.next_if_eq("--operator-config").is_some() {
        let Some(path) = args.next().filter(|_| args.next().is_none()) else {
            eprintln!("公開用の運営設定ファイルを1つ指定してください。");
            return ExitCode::FAILURE;
        };
        return match fs::read_to_string(path)
            .map_err(|error| error.to_string())
            .and_then(|text| {
                browser_policy::dispatch("operatorDictionarySettings", &json!([text]))
                    .map_err(str::to_owned)
            }) {
            Ok(_) => ExitCode::SUCCESS,
            Err(error) => {
                eprintln!("運営設定を検証できませんでした。[OPERATOR_CONFIG_INVALID] {error}");
                ExitCode::FAILURE
            }
        };
    }
    if args.next_if_eq("--build-manifest").is_some() {
        let Some(path) = args.next() else {
            eprintln!("公開用の統合Manifestを1つ指定してください。");
            return ExitCode::FAILURE;
        };
        if args.next().is_some() {
            eprintln!("公開用の統合Manifestを1つ指定してください。");
            return ExitCode::FAILURE;
        }
        return match fs::read_to_string(&path)
            .map_err(|error| error.to_string())
            .and_then(|text| {
                browser_policy::dispatch("distributedBuildManifest", &json!([text]))
                    .map_err(str::to_owned)
            }) {
            Ok(_) => ExitCode::SUCCESS,
            Err(error) => {
                eprintln!(
                    "公開用の統合Manifestを検証できませんでした。[BUILD_MANIFEST_INVALID] {error}"
                );
                ExitCode::FAILURE
            }
        };
    }
    let Some(root) = args.next().filter(|_| args.next().is_none()) else {
        eprintln!("公開データの出力フォルダーを1つ指定してください。");
        return ExitCode::FAILURE;
    };
    match check(Path::new(&root)) {
        Ok(true) => ExitCode::SUCCESS,
        Ok(false) => ExitCode::FAILURE,
        Err(error) => {
            eprintln!(
                "公開するマスターデータを検証できませんでした。[PUBLISHED_MASTER_VALIDATION_FAILED] {error}"
            );
            ExitCode::FAILURE
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn publication_reports_permanent_gacha_tables_even_when_omitted_from_manifest() {
        let manifest = game_assets::Manifest {
            schema_version: 1,
            files: vec![],
        };
        let mut catalog = game_assets::sources(&manifest, &BTreeMap::new()).unwrap();
        catalog.gacha_blockers.insert(
            "./assets/gacha/gacha_rare_1.json".to_owned(),
            BTreeSet::from(["not_in_scope:gacha_nonpermanent_operation".to_owned()]),
        );
        let blockers = permanent_gacha_blockers(&catalog);
        let missing = BTreeSet::from(["missing_gacha_table".to_owned()]);
        assert_eq!(
            blockers,
            BTreeMap::from([
                ("./assets/gacha/gacha_normal_0.json", &missing),
                ("./assets/gacha/gacha_rare_0.json", &missing),
            ])
        );
    }
}

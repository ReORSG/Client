use super::local_path;
use scene_logic::{
    asset::{AssetPath, PathUse},
    export::{Catalog, ExportError},
};
use serde_json::{Value, json};
use std::collections::{BTreeSet, HashMap};

const CATALOG_ROOT: &str = "workspace/root/";

pub fn resolve(reference: &str, base: &str, paths: &[Value]) -> Result<Value, &'static str> {
    let reference = checked_reference(reference)?;
    let paths = paths
        .iter()
        .map(|p| p.as_str().ok_or("Invalid dependency path"))
        .collect::<Result<BTreeSet<_>, _>>()?;
    DependencyResolver::new(base, paths)?.resolve_checked(&reference)
}

fn checked_reference(reference: &str) -> Result<String, &'static str> {
    let reference = reference.replace('\\', "/");
    if !local_path(&reference) || reference.chars().any(char::is_control) {
        return Err("Unsafe dependency reference");
    }
    Ok(reference)
}

pub(crate) struct DependencyResolver {
    base: String,
    by_filename: HashMap<String, Vec<String>>,
}

impl DependencyResolver {
    pub(crate) fn new(base: &str, paths: BTreeSet<&str>) -> Result<Self, &'static str> {
        let base = scoped_path(asset_path(base, PathUse::Runtime)?);
        let mut seen = BTreeSet::new();
        let mut by_filename = HashMap::<String, Vec<String>>::new();
        for path in paths {
            let asset = asset_path(path, PathUse::Runtime)?;
            let key = asset.key().into_owned();
            let filename = key.rsplit('/').next().unwrap_or_default().to_owned();
            if !seen.insert(key) {
                return Err("Ambiguous animation dependency");
            }
            by_filename
                .entry(filename)
                .or_default()
                .push(scoped_path(asset));
        }
        Ok(Self { base, by_filename })
    }

    #[cfg(target_arch = "wasm32")]
    pub(crate) fn lookup(
        resolver: &Result<Self, &'static str>,
        reference: &str,
    ) -> Result<Value, &'static str> {
        let reference = checked_reference(reference)?;
        resolver
            .as_ref()
            .map_err(|error| *error)?
            .resolve_checked(&reference)
    }

    fn resolve_checked(&self, reference: &str) -> Result<Value, &'static str> {
        // Both exact and basename lookup end in the same filename. Keep its
        // candidates indexed between browser calls and let SceneLogic rank them.
        let filename = reference
            .rsplit('/')
            .next()
            .unwrap_or_default()
            .to_ascii_lowercase();
        let paths = self
            .by_filename
            .get(&filename)
            .into_iter()
            .flatten()
            .map(|path| asset_path(path, PathUse::Authoring))
            .collect::<Result<Vec<_>, _>>()?;
        let catalog = Catalog::new(asset_path(&self.base, PathUse::Authoring)?, paths)
            .map_err(dependency_error)?;
        match catalog.resolve(reference).map_err(dependency_error)? {
            Some(path) => {
                let relative = path
                    .relative()
                    .strip_prefix(CATALOG_ROOT)
                    .ok_or("Invalid dependency path")?;
                Ok(json!(format!("./assets/{relative}")))
            }
            None => Ok(Value::Null),
        }
    }
}

fn scoped_path(path: AssetPath<'_>) -> String {
    // The catalog enables peer search below a two-component parent directory.
    format!("./assets/{CATALOG_ROOT}{}", path.relative())
}

fn asset_path(path: &str, usage: PathUse) -> Result<AssetPath<'_>, &'static str> {
    AssetPath::new(path, usage).map_err(|_| "Invalid dependency path")
}

fn dependency_error(error: ExportError) -> &'static str {
    match error {
        ExportError::AmbiguousDependency => "Ambiguous animation dependency",
        _ => "Unsafe dependency reference",
    }
}

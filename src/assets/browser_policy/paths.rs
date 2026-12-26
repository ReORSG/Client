pub(super) use scene_logic::asset::{
    RUNTIME_DICTIONARY_EXTENSIONS as DICTIONARY_EXTENSIONS, dictionary_path_key as asset_path_key,
};

pub(super) const IMPORT_FONT_EXTENSIONS: [&str; 3] = ["otf", "ttc", "ttf"];

pub fn runtime_dictionary_extension(path: &str) -> Option<&'static str> {
    let extension = path.rsplit('.').next().unwrap_or_default();
    DICTIONARY_EXTENSIONS
        .into_iter()
        .find(|supported| extension.eq_ignore_ascii_case(supported))
}

pub fn local_path(path: &str) -> bool {
    !path.is_empty()
        && !path.chars().any(char::is_control)
        && !path.contains(['\\', '?', '#', ':', '%'])
        && path
            .split('/')
            .all(|p| !p.is_empty() && p != "." && p != "..")
}

pub fn safe_asset(path: &str) -> bool {
    let root = path.split('/').next().unwrap_or_default();
    local_path(path)
        && ![
            "assets",
            "scene",
            "dict",
            "asset_dictionary",
            "data",
            "formation",
            "gacha",
            "quest",
            "master_data",
            "fallback_assets",
            ".scene_generated",
            ".versions",
        ]
        .iter()
        .any(|reserved| root.eq_ignore_ascii_case(reserved))
}

pub(super) fn valid_asset_basename(name: &str) -> bool {
    name.rsplit_once('.').is_some_and(|(stem, _)| {
        !stem.is_empty()
            && stem.bytes().all(|byte| {
                byte.is_ascii_alphanumeric()
                    || matches!(byte, b'_' | b'-' | b'(' | b')' | b' ' | b'.')
            })
    })
}
pub(in crate::assets) fn import_extension(name: &str) -> Option<&'static str> {
    if name.eq_ignore_ascii_case(super::story::STORY_ENTRY_FILENAME) {
        return Some("html");
    }
    let (_, extension) = name.rsplit_once('.')?;
    if extension.eq_ignore_ascii_case("json") {
        return Some("json");
    }
    DICTIONARY_EXTENSIONS
        .into_iter()
        .chain(IMPORT_FONT_EXTENSIONS)
        .find(|allowed| extension.eq_ignore_ascii_case(allowed))
}

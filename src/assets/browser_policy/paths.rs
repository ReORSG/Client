use std::borrow::Cow;

pub(super) const DICTIONARY_EXTENSIONS: [&str; 6] =
    ["png", "jpg", "hca", "usm", "plist", "exportjson"];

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
pub(super) fn asset_path_key(path: &str) -> Cow<'_, str> {
    let filename_start = path.rfind('/').map_or(0, |index| index + 1);
    if path[filename_start..]
        .bytes()
        .any(|byte| byte.is_ascii_uppercase())
    {
        let mut normalized = path.to_owned();
        normalized[filename_start..].make_ascii_lowercase();
        Cow::Owned(normalized)
    } else {
        Cow::Borrowed(path)
    }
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
        .find(|allowed| extension.eq_ignore_ascii_case(allowed))
}

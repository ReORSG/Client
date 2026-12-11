"""Package only explicitly listed Client data after checking Release expectations."""
import hashlib
import json
import pathlib
import re
import subprocess

MAX_SAFE = 9007199254740991
# Matches the Rust Client's JSON parser ceiling.
DICTIONARY_JSON_MAX_BYTES = 8_000_000
DICTIONARY_PATHS = {f"{ext}/assets_dict.json" for ext in
                    ("png", "jpg", "hca", "usm", "plist", "exportjson")}
CHARACTER_FALLBACK = "./assets/fallback_assets/character.png"

def validate_dictionary_size(path, size):
    if type(size) is not int or not 1 <= size <= DICTIONARY_JSON_MAX_BYTES:
        raise ValueError(f"{path} の辞書サイズは 1〜{DICTIONARY_JSON_MAX_BYTES:,} バイトである必要があります。")

def local_collection_path(path):
    path = path.lower()
    return path == "memorial/json/collection" or path.startswith("memorial/json/collection/")


def inventory_entry(path, kind, raw):
    return {"path": "./" + path, "kind": kind,
            "size_bytes": len(raw), "sha256": hashlib.sha256(raw).hexdigest()}


def add_character_fallback(source, files, manifest):
    raw = source.read_bytes()
    if not raw.startswith(b"\x89PNG\r\n\x1a\n"):
        raise ValueError("キャラクター代替画像に PNG ファイルを指定してください。")
    path = CHARACTER_FALLBACK[2:]
    for existing, contents in files:
        if existing == path:
            if contents != raw:
                raise ValueError("指定した代替画像が GameAssets の固定パスにある画像と一致しません。")
            return
    files.append((path, raw))
    manifest["files"].append(inventory_entry(path, "fallback_asset", raw))
    manifest["files"].sort(key=lambda entry: entry["path"])


def repository_kind(path, classifications):
    for kind in ("character_csv", "skill_csv", "ability_csv", "tactics_csv", "formation_csv",
                 "quest_metadata_json", "character_quest_display_json", "skill_quest_display_json",
                 "scene_json", "fallback_asset", "quest_json", "gacha_json"):
        if allowed_path(kind, path):
            return kind
    if path.startswith("dict/") and path[5:] in DICTIONARY_PATHS:
        return "asset_dictionary"
    return classifications.get("./assets/" + path, "repository_data")


def publication_kind(path, classifications):
    if local_collection_path(path):
        raise ValueError("Character collection files must be imported locally: " + path)
    parts = path.lower().split("/")
    if (any(part in ("", ".", "..", ".git", ".env") or part.startswith(".env.") for part in parts)
            or parts[0] == ".versions"
            or any(ord(ch) < 32 or ord(ch) == 127 or ch in "\\:%?#" for ch in path)
            or path == "dict/active.json" or path.startswith("dict/generations/")):
        raise ValueError("GameAssets に配布できないパスがあります: " + path)
    kind = repository_kind(path, classifications)
    suffix = pathlib.PurePosixPath(path).suffix.lower()
    if suffix in {".hca", ".usm", ".plist", ".exportjson", ".pem", ".key"} or (
            suffix in {".png", ".jpg", ".jpeg"} and kind != "fallback_asset"):
        raise ValueError("GameAssets に配布できない素材または鍵があります: " + path)
    return kind


def classify_repository_data(path, raw, unique_object):
    if allowed_path("offline_item_csv", path):
        if raw.decode("utf-8-sig").splitlines()[:1] == ["ID,Name,Description"]:
            return "offline_item_csv"
    if allowed_path("quest_rewards_json", path):
        try:
            document = json.loads(raw.decode("utf-8-sig"), object_pairs_hook=unique_object)
        except (UnicodeError, ValueError):
            return "repository_data"
        if isinstance(document, dict) and "quest_rewards" in document:
            return "quest_rewards_json"
    return "repository_data"


def committed_files(tree):
    paths = {}
    for row in tree.split(b"\0"):
        if not row:
            continue
        metadata, encoded = row.split(b"\t", 1)
        mode, object_type, object_id = metadata.split(b" ")
        path = encoded.decode("utf-8")
        if object_type != b"blob" or mode not in (b"100644", b"100755"):
            raise ValueError("GameAssets に通常ファイル以外の項目があります: " + path)
        paths[path] = object_id.decode("ascii")
    if not paths:
        raise ValueError("GameAssets に配布ファイルがありません。")
    return paths


def read_classifications(source, unique_object):
    if source is None:
        return {}
    records = json.loads(source.read_text(encoding="utf-8"), object_pairs_hook=unique_object)
    classifications = {}
    for entry in records["files"]:
        path, kind = entry["path"], entry["kind"]
        if path in classifications or not path.startswith("./assets/") or not (
                kind == "repository_data" or allowed_path(kind, path[9:])):
            raise ValueError("Invalid GameAssets classification: " + path)
        classifications[path] = kind
    return classifications


def prepare_repository(client_root, root, classification_path, tag, unique_object):
    def git(directory, *args):
        return subprocess.check_output(["git", "-C", str(directory), *args])

    commit = git(client_root, "rev-parse", "HEAD:assets").decode("ascii").strip()
    if not re.fullmatch("[0-9a-f]{40}", commit):
        raise ValueError("GameAssets の固定コミットを取得できません。")
    git(root, "cat-file", "-e", commit + "^{commit}")
    classifications = read_classifications(classification_path, unique_object)
    files, manifest, dictionaries = [], [], []
    dictionary_destinations = set()
    paths = committed_files(git(root, "ls-tree", "-rz", commit))
    for path, object_id in sorted(paths.items()):
        kind = publication_kind(path, classifications)
        raw = git(root, "cat-file", "blob", object_id)
        if kind == "repository_data":
            kind = classify_repository_data(path, raw, unique_object)
        if not raw and kind != "repository_data":
            raise ValueError("GameAssets の必須形式ファイルが空です: " + path)
        output_path = "assets/" + path
        entry = inventory_entry(output_path, kind, raw)
        if kind == "asset_dictionary":
            entries = validate_dictionary_names(raw, path[5:], unique_object)
            dictionary_destinations.update(dictionary_paths(entries))
            dictionaries.append({"path": path[5:], "sha256": entry["sha256"]})
        files.append((output_path, raw))
        manifest.append(entry)
    if {row["path"] for row in dictionaries} != DICTIONARY_PATHS:
        raise ValueError("GameAssets に必須の素材辞書6種が揃っていません。")
    collision = dictionary_destinations.intersection(map(path_key, paths))
    if collision:
        raise ValueError("辞書の保存先が GameAssets の配布パスと重複しています: " +
                         "/".join(part for part in min(collision) if part))
    source = {"schema_version": 2, "commit_sha": commit, "release_tag": tag}
    return source, files, {"schema_version": 1, "files": manifest}, {"files": dictionaries}


def path_key(path):
    directory, _, filename = path.rpartition("/")
    ascii_lower = str.maketrans("ABCDEFGHIJKLMNOPQRSTUVWXYZ", "abcdefghijklmnopqrstuvwxyz")
    return directory, filename.translate(ascii_lower)


def dictionary_paths(entries):
    destinations = set()
    for name, entry in entries.items():
        if not isinstance(entry, dict) or not isinstance(entry.get("path"), str) or not isinstance(entry.get("paths"), dict):
            raise ValueError("Invalid dictionary entry: " + name)
        single = entry["path"]
        groups = entry["paths"]
        if bool(single) == bool(groups):
            raise ValueError("Invalid dictionary destination: " + name)
        if any(not re.fullmatch("[0-9a-f]{64}", key) or not isinstance(group, list) or not group
               for key, group in groups.items()):
            raise ValueError("Invalid dictionary group: " + name)
        paths = [single] if single else [path for group in groups.values() for path in group]
        for path in paths:
            if (not isinstance(path, str) or not path.lower().endswith("." + name.rsplit(".", 1)[1].lower())
                    or any(part in ("", ".", "..") for part in path.split("/"))
                    or any(ord(ch) < 32 or ord(ch) == 127 or ch in "\\:%?#" for ch in path)):
                raise ValueError(f"[ASSET_DICTIONARY_PATH_INVALID] 素材辞書の保存先が不正です。\n"
                                 f"ファイル名: {name}\n保存先: {path!r}")
            root = path_key(path.split("/", 1)[0])[1]
            if root in {"assets", "scene", "dict", "asset_dictionary", "data", "formation",
                        "gacha", "quest", "master_data", "fallback_assets", ".scene_generated", ".versions"}:
                raise ValueError(f"[ASSET_DICTIONARY_PATH_RESERVED] 素材辞書の保存先が予約領域にあります。\n"
                                 f"ファイル名: {name}\n保存先: {path}")
            key = path_key(path)
            if key in destinations:
                raise ValueError(f"[ASSET_DICTIONARY_PATH_DUPLICATE] 複数の割り当てが同じ保存先を指しています。\n"
                                 f"ファイル名: {name}\n保存先: {path}")
            destinations.add(key)
    return destinations


def dictionary_digests(expected_path, unique_object):
    expected = json.loads(expected_path.read_text(encoding="utf-8"), object_pairs_hook=unique_object)
    if not isinstance(expected, dict) or set(expected) != {"files"} or not isinstance(expected["files"], list):
        raise ValueError("Invalid dictionary digest list")
    digests = {}
    for entry in expected["files"]:
        if not isinstance(entry, dict) or set(entry) != {"path", "sha256"}:
            raise ValueError("Invalid dictionary digest entry")
        path, sha256 = entry["path"], entry["sha256"]
        if (not isinstance(path, str) or path not in DICTIONARY_PATHS or path in digests
                or not isinstance(sha256, str) or not re.fullmatch("[0-9a-f]{64}", sha256)):
            raise ValueError("Invalid or duplicate dictionary digest")
        digests[path] = sha256
    if set(digests) != DICTIONARY_PATHS:
        raise ValueError("Dictionary digest list must cover all six dictionaries")
    return digests


def validate_dictionary_names(raw, path, unique_object):
    entries = json.loads(raw.decode("utf-8"), object_pairs_hook=unique_object)
    extension = path.split("/")[0]
    names = set()
    if not isinstance(entries, dict):
        raise ValueError("Invalid dictionary object: " + path)
    for name in entries:
        if not re.fullmatch(r"[A-Za-z0-9_().\x20\-]+\." + extension, name, re.IGNORECASE | re.ASCII):
            raise ValueError(
                f"[ASSET_DICTIONARY_FILENAME_INVALID] 素材辞書に、現在の仕様で使えないファイル名があります。\n"
                f"辞書: {path}\nファイル名: {name}\n"
                "拡張子の前に使える文字は、半角英数字・半角スペース・ _ - ( ) です。"
            )
        key = name.lower()
        if key in names:
            raise ValueError(f"Duplicate dictionary asset name in {path}: {name}")
        names.add(key)
    return entries


def allowed_path(kind, path):
    reserved = {
        "data/character/character_quest_display.json": "character_quest_display_json",
        "data/skill/skill_quest_display.json": "skill_quest_display_json",
    }
    expected = "quest_metadata_json" if path.startswith("data/quest_metadata/") else reserved.get(path)
    if expected is not None and kind != expected:
        return False
    masters = {name + "_csv": f"data/{name}/{name}_master.csv"
               for name in ("character", "skill", "ability", "tactics")}
    masters["formation_csv"] = "data/formation/formation.csv"
    if kind in masters:
        return path == masters[kind]
    if kind == "offline_item_csv":
        return path.startswith("data/") and path.endswith(".csv")
    if kind == "scene_json":
        return re.fullmatch(r"scene/[a-z][a-z0-9_]*\.json", path) and path != "scene/scene_index.json"
    if kind == "fallback_asset":
        return path.startswith("fallback_assets/") and path.endswith((".png", ".jpg"))
    if kind == "quest_json":
        return re.fullmatch(r"quest/(0|[1-9][0-9]*)\.json", path)
    if kind == "gacha_json":
        return re.fullmatch(r"gacha/gacha_(rare|normal)_(0|[1-9][0-9]*)\.json", path)
    if kind == "quest_metadata_json":
        match = re.fullmatch(r"data/quest_metadata/(0|[1-9][0-9]{0,9})\.json", path)
        return match is not None and int(match[1]) <= 4294967295
    if kind in ("character_quest_display_json", "skill_quest_display_json"):
        domain = kind.split("_", 1)[0]
        return path == f"data/{domain}/{domain}_quest_display.json"
    if kind == "quest_rewards_json":
        return path.endswith(".json") and not path.startswith(("scene/", "master_data/", "fallback_assets/"))
    if kind == "display_dictionary":
        return path.endswith(".json") and not path.startswith(("scene/", "data/", "quest/", "gacha/", "fallback_assets/", "dict/"))
    return False


def write(files, destination):
    for path, raw in files:
        target = destination / pathlib.PurePosixPath(path)
        if not target.resolve().is_relative_to(destination.resolve()):
            raise ValueError("Managed data output escapes distribution root")
        if target.is_file() and target.read_bytes() != raw:
            raise ValueError("Conflicting Client and GameAssets file: " + path)
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(raw)


def verify_publication(manifest, destination):
    for entry in manifest["files"]:
        target = destination / pathlib.PurePosixPath(entry["path"][2:])
        if (target.stat().st_size != entry["size_bytes"]
                or hashlib.sha256(target.read_bytes()).hexdigest() != entry["sha256"]):
            raise ValueError("公開ファイルが GameAssets の原本と一致しません: " + entry["path"])

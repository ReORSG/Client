"""Build the offline WASM shell. Scene inputs must be real editor outputs."""
import argparse
from contextlib import ExitStack
import hashlib
import json
import pathlib
import re
import shutil
import subprocess
import sys
import tempfile
import urllib.parse
import managed_assets
from distribution_packages import expand_packages, stage_packages
from publish_build import build_manifest, publication_version, publish_build, require_separate_publication_root

ROOT = pathlib.Path(__file__).resolve().parent.parent
DIST = ROOT / "dist"
SCENE_NAME = re.compile(r"[a-z][a-z0-9_]*", re.ASCII)
ENTRY_SCENE = "title"
INITIAL_PROGRESS_SCENE = "scene_downloading"
SCENE_INDEX = "assets/scene/scene_index.json"
RETIRED_IMPORT_MODULE = re.compile(
    r"data/(?:asset-(?:import|ready|repair|direct-placement)[\w-]*|pending-assets?[\w-]*"
    r"|asset-operation-(?:recovery|replacement)|asset-preferences)\.js",
    re.ASCII,
)
IMPORT_MODULES = {
    "asset-import-batches.js", "asset-import-candidate-names.js", "asset-import-confirmation.js",
    "asset-import-controller.js", "asset-import-dictionaries.js", "asset-import-format.js",
    "asset-import-payloads.js", "asset-import-plans.js", "asset-import-records.js",
    "direct-placement/asset-direct-placement-files.js", "direct-placement/asset-direct-placement-repair.js",
    "direct-placement/asset-direct-placement.js", "direct-placement/recovery-dictionary.js",
    "input/asset-import-directory.js",
}

class SceneInputError(ValueError):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code

def unique_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("duplicate JSON key")
        result[key] = value
    return result


def read_json(path):
    return json.loads(path.read_text(encoding="utf-8"), object_pairs_hook=unique_object)


def scenes(source, *, write=True, destination=DIST):
    if not source.is_dir():
        raise SceneInputError("BUILD_SCENE_DIRECTORY_MISSING",
                              f"画面データのフォルダーが見つかりません。指定先を確認してください。\n対象：{source}")
    entries = []
    ids = set()
    target = destination / "assets" / "scene"
    pending = []
    mismatches = []
    for path in sorted(source.glob("*.json")):
        name = path.stem
        if name == "scene_index" or not SCENE_NAME.fullmatch(name):
            raise SceneInputError("BUILD_SCENE_FILENAME_INVALID", f"画面データのファイル名を確認してください。\n対象：{path.name}")
        raw = path.read_bytes()
        if len(raw) > 8_000_000:
            raise SceneInputError("BUILD_SCENE_TOO_LARGE", f"画面データのサイズが上限を超えています。\n対象：{path.name}")
        try:
            data = json.loads(raw, object_pairs_hook=unique_object)
        except ValueError as error:
            raise SceneInputError("BUILD_SCENE_JSON_INVALID", f"画面データを読み込めませんでした。JSONの内容を確認してください。\n対象：{path.name}") from error
        if (not isinstance(data, dict) or type(data.get("version")) is not int
                or data["version"] != 2 or data.get("scene") != name):
            mismatches.append(f"{path.name} (expected version=2, scene={name})")
            continue
        assets = data.get("assets")
        bgm = assets.get("bgm") if isinstance(assets, dict) else None
        if not isinstance(bgm, dict):
            raise SceneInputError(
                "BUILD_SCENE_BGM_INVALID",
                f"{path.name}: assets.bgm をJSONオブジェクトで指定してください。"
                "BGM指定がない場合は空のオブジェクト {} を指定してください。"
                "\nこの検査はScene JSONの設定が対象です。音源ファイルは不要です。",
            )
        # SceneID = big-endian integer of SHA-256(UTF-8(name))[0:6].
        scene_id = int.from_bytes(hashlib.sha256(name.encode("utf-8")).digest()[:6], "big")
        if scene_id == 0 or scene_id in ids:
            raise SceneInputError("BUILD_SCENE_ID_INVALID", f"画面データの識別子を確定できませんでした。\n対象：{path.name}")
        ids.add(scene_id)
        entries.append({"scene_id": scene_id, "scene_name": name})
        pending.append((path.name, raw))
    if mismatches:
        raise SceneInputError("BUILD_SCENE_METADATA_INVALID",
                              "画面データの名前またはバージョンが一致しません。\n対象：" + "、".join(mismatches))
    names = {item["scene_name"] for item in entries}
    if ENTRY_SCENE not in names:
        raise SceneInputError("BUILD_TITLE_MISSING", "タイトル画面のデータがありません。画面データのフォルダーに title.json を用意してください。")
    if INITIAL_PROGRESS_SCENE not in names:
        raise SceneInputError("BUILD_INITIAL_PROGRESS_SCENE_MISSING",
                              f"初回準備画面のデータがありません。画面データのフォルダーに {INITIAL_PROGRESS_SCENE}.json を用意してください。")
    if write:
        target.mkdir(parents=True, exist_ok=True)
        for name, raw in pending:
            (target / name).write_bytes(raw)
    return entries

def write_json(name, value, destination=DIST):
    (destination / name).parent.mkdir(parents=True, exist_ok=True)
    (destination / name).write_text(json.dumps(value, ensure_ascii=False, separators=(",", ":")),
                             encoding="utf-8")

def runtime_configuration(path):
    result = {"entry_scene": ENTRY_SCENE}
    if path is None:
        return result
    settings = read_json(path)
    origins = ("client_origin", "public_api_origin")
    limits = ("api_timeout_ms", "api_max_response_bytes", "api_max_frame_bytes")
    if not isinstance(settings, dict) or set(settings) != set(origins + limits):
        raise ValueError("API configuration requires exactly the two origins and three limits")
    for key in origins:
        value = settings[key]
        if not isinstance(value, str):
            raise ValueError(key + " must be an HTTPS origin")
        parsed = urllib.parse.urlsplit(value)
        if (parsed.scheme != "https" or not parsed.hostname or parsed.username is not None
                or parsed.password is not None or parsed.path not in ("", "/")
                or parsed.query or parsed.fragment):
            raise ValueError(key + " must be an HTTPS origin")
        # Accessing port validates malformed or out-of-range port numbers.
        parsed.port
    for key in limits:
        if type(settings[key]) is not int or not 0 < settings[key] <= 9007199254740991:
            raise ValueError(key + " must be a positive JavaScript-safe integer")
    result.update(settings)
    return result


def game_assets_configuration(path):
    settings = read_json(path)
    if not isinstance(settings, dict) or set(settings) != {"schema_version", "commit_sha", "release_tag"}:
        raise ValueError("GameAssets source requires schema_version, commit_sha and release_tag")
    if type(settings["schema_version"]) is not int or settings["schema_version"] != 2:
        raise ValueError("Unsupported GameAssets source schema")
    if not isinstance(settings["commit_sha"], str) or not re.fullmatch("[0-9a-f]{40}", settings["commit_sha"]):
        raise ValueError("Invalid GameAssets commit_sha")
    if settings["release_tag"] is not None and (not isinstance(settings["release_tag"], str) or not settings["release_tag"]):
        raise ValueError("GameAssets release_tag must not be empty")
    return settings


def client_build_id(version):
    if not version:
        raise ValueError("Client version must not be empty")
    # Client Build ID = big-endian integer of SHA-256(UTF-8(version))[0:6].
    identifier = int.from_bytes(hashlib.sha256(version.encode("utf-8")).digest()[:6], "big")
    if identifier == 0:
        raise ValueError("Client Build ID must not be zero")
    return identifier


def static_file_entries(output, paths):
    entries = []
    for path in sorted(paths):
        target = output / path
        entries.append({
            "path": path,
            "size_bytes": target.stat().st_size,
            "sha256": hashlib.sha256(target.read_bytes()).hexdigest(),
        })
    return entries


def embed_build_identity(version, files, output):
    identifier = client_build_id(version)
    index = output / "index.html"
    html = index.read_text(encoding="utf-8")
    placeholder = '<meta name="client-build-id" content="">'
    if html.count(placeholder) != 1:
        raise ValueError("Missing unique Client Build ID marker")
    page = html.replace(placeholder, f'<meta name="client-build-id" content="{identifier}">').encode("utf-8")
    index.write_bytes(page)
    next(entry for entry in files if entry["path"] == "index.html").update(
        size_bytes=len(page), sha256=hashlib.sha256(page).hexdigest())
    worker_entry = next((entry for entry in files if entry["path"] == "sw.js"), None)
    if worker_entry is not None:
        worker = output / "sw.js"
        script = worker.read_bytes()
        marker = b"const CLIENT_BUILD_ID = 0;"
        if script.count(marker) != 1:
            raise ValueError("Missing unique Service Worker Build ID marker")
        script = script.replace(marker, f"const CLIENT_BUILD_ID = {identifier};".encode("ascii"))
        worker.write_bytes(script)
        worker_entry.update(size_bytes=len(script), sha256=hashlib.sha256(script).hexdigest())
    return identifier


def reserve_build_identity(history, version, candidate):
    history.mkdir(parents=True, exist_ok=True)
    path = history / f'{candidate["client_build_id"]}.json'
    record = {"client_version": version, "static_manifest": candidate}
    try:
        with path.open("x", encoding="utf-8") as stream:
            json.dump(record, stream, ensure_ascii=False, separators=(",", ":"))
    except FileExistsError:
        existing = read_json(path)
        if existing != record:
            raise ValueError("Client Build ID is already reserved for another version or content") from None


def stage_scenes(managed, extra_scenes, scene_source):
    for path, raw in managed:
        if (path.startswith("assets/scene/") and path.count("/") == 2
                and path.endswith(".json") and path != SCENE_INDEX):
            (scene_source / pathlib.PurePosixPath(path).name).write_bytes(raw)
    if extra_scenes is not None:
        scenes(extra_scenes, write=False)
        for path in extra_scenes.glob("*.json"):
            target = scene_source / path.name
            raw = path.read_bytes()
            if target.exists() and target.read_bytes() != raw:
                raise ValueError("Scene が GameAssets の固定コミットと一致しません: " + path.name)
            target.write_bytes(raw)
    scenes(scene_source, write=False)


def copy_web_files(web_root, output):
    paths = []
    for source in sorted(path for path in web_root.rglob("*") if path.is_file()):
        relative = source.relative_to(web_root)
        path = relative.as_posix()
        if (path.startswith("data/legacy-import/") and path.removeprefix("data/legacy-import/") not in IMPORT_MODULES
                or RETIRED_IMPORT_MODULE.fullmatch(path)):
            continue
        if relative.parts[0].lower() == "assets":
            raise ValueError("Managed assets must come from the verified GameAssets input: " + path)
        target = output / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(source, target)
        if path != "config.cfg":
            paths.append(path)
    return paths


def build_distribution_decoder(output):
    subprocess.run(["cargo", "build", "--offline", "--locked", "--release",
                    "--target", "wasm32-unknown-unknown", "--example", "distribution_decoder"],
                   cwd=ROOT, check=True)
    directory = "data/distribution/packages"
    subprocess.run(["wasm-bindgen", "--target", "web", "--no-typescript",
                    "--out-dir", str(output / directory),
                    str(ROOT / "target/wasm32-unknown-unknown/release/examples/distribution_decoder.wasm")],
                   cwd=ROOT, check=True)
    return [f"{directory}/distribution_decoder.js", f"{directory}/distribution_decoder_bg.wasm"]


def validate_publication_manifest(path, dictionary=None):
    with ExitStack() as scratch:
        def expand(root, marker):
            manifest = read_json(root / marker)
            if "packages" not in manifest:
                return root
            output = pathlib.Path(scratch.enter_context(tempfile.TemporaryDirectory(prefix="reorsg-verified-", dir=ROOT)))
            expand_packages(root, manifest, output)
            shutil.copyfile(root / marker, output / marker)
            return output

        arguments = [str(path.resolve())]
        if dictionary is not None:
            arguments = [str((expand(path.parent, path.name) / path.name).resolve()),
                         str(expand(dictionary, "asset_dictionary_manifest.json").resolve())]
        subprocess.run(["cargo", "run", "--offline", "--locked", "--bin", "check-published-masters",
                        "--", "--build-manifest", *arguments], cwd=ROOT, check=True)


def published_dictionary_root(root):
    latest = root / "asset_dictionary_manifest.json"
    if not latest.is_file():
        raise ValueError("公開先に独立辞書の目録がありません。先に publish_dictionary.py で辞書世代を作成してください。")
    manifest = read_json(latest)
    version = manifest.get("dictionary_version") if isinstance(manifest, dict) else None
    if type(version) is not int or not 1 <= version < 1 << 53:
        raise ValueError("Invalid published dictionary version")
    fixed = root / "dictionaries" / str(version)
    if (fixed / latest.name).read_bytes() != latest.read_bytes():
        raise ValueError("Latest and fixed dictionary manifests differ")
    return fixed


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--client-version", help="Explicit immutable Client version (default: derive from output)")
    parser.add_argument("--publication-root", required=True, type=pathlib.Path,
                        help="Staging output outside the live static document root. "
                             "Deploy the complete output only after validation succeeds.")
    parser.add_argument("--character-fallback", type=pathlib.Path,
                        help="Explicit redistributable PNG for assets/fallback_assets/character.png")
    parser.add_argument("--scenes", type=pathlib.Path,
                        help="Additional Scene source directory (default: pinned GameAssets scenes)")
    parser.add_argument("--api-config", type=pathlib.Path,
                        help="Deployment API origins and request/stream budgets (optional)")
    parser.add_argument("--operator-config", type=pathlib.Path,
                        help="Publish an explicit Schema 2 operator policy for this deployment")
    parser.add_argument("--game-assets-config", type=pathlib.Path,
                        help="Optional Schema 2 metadata for the pinned GameAssets commit")
    parser.add_argument("--game-assets-manifest", type=pathlib.Path,
                        help="Explicit kind classifications for GameAssets files")
    parser.add_argument("--managed-assets-root", type=pathlib.Path, default=ROOT / "assets",
                        help="Local GameAssets repository containing the pinned commit")
    parser.add_argument("--dictionary-digests", type=pathlib.Path,
                        help="Expected SHA-256 list for the six Client-distributed dictionaries")
    args = parser.parse_args()
    try:
        require_separate_publication_root(args.publication_root, ROOT, args.managed_assets_root)
    except ValueError as error:
        parser.error(str(error))
    except OSError as error:
        parser.error(f"[BUILD_DIRECTORY_CHECK_FAILED] 配信先と素材入力のパスを安全に照合できませんでした。 {error}")
    scratch = ExitStack()
    try:
        dictionary = published_dictionary_root(args.publication_root)
        output = pathlib.Path(scratch.enter_context(
            tempfile.TemporaryDirectory(prefix="reorsg-build-", dir=ROOT)))
        configuration = runtime_configuration(args.api_config)
        declared = game_assets_configuration(args.game_assets_config) if args.game_assets_config else None
        source, managed, inventory, digests = managed_assets.prepare_repository(
            ROOT, args.managed_assets_root, args.game_assets_manifest,
            declared["release_tag"] if declared else None, unique_object)
        if args.character_fallback is not None:
            managed_assets.add_character_fallback(args.character_fallback, managed, inventory)
        if declared is not None and source != declared:
            raise ValueError("GameAssets source does not match the Client gitlink")
        if args.dictionary_digests is not None:
            supplied = managed_assets.dictionary_digests(args.dictionary_digests, unique_object)
            if supplied != {entry["path"]: entry["sha256"] for entry in digests["files"]}:
                raise ValueError("GameAssets dictionary digest list does not match the fixed commit")
        configuration["game_assets"] = True
        if not any(entry["path"] == managed_assets.CHARACTER_FALLBACK for entry in inventory["files"]):
            raise ValueError(
                f"必須のキャラクター代替画像 {managed_assets.CHARACTER_FALLBACK} がありません。"
                "固定GameAssetsに含めるか、--character-fallback で配布可能なPNGを指定してください。"
            )
        scene_source = pathlib.Path(scratch.enter_context(
            tempfile.TemporaryDirectory(prefix="reorsg-scenes-", dir=ROOT)))
        stage_scenes(managed, args.scenes, scene_source)
        paths = copy_web_files(ROOT / "web", output)
        if args.operator_config is not None:
            shutil.copyfile(args.operator_config, output / "config.cfg")
        subprocess.run(["cargo", "run", "--offline", "--locked", "--bin", "check-published-masters",
                        "--", "--operator-config", str(output / "config.cfg")], cwd=ROOT, check=True)
        entries = scenes(scene_source, destination=output)
        write_json(SCENE_INDEX, {"scenes": entries}, output)
        managed_paths = {item["path"] for item in inventory["files"]}
        if any("./assets/scene/" + item["scene_name"] + ".json" not in managed_paths for item in entries):
            raise ValueError("Published Scenes must be present in the fixed GameAssets commit.")
        managed_assets.write(managed, output)
        managed_assets.verify_publication(inventory, output)
        for name, document in (("game_assets_source.json", source), ("game_assets_manifest.json", inventory),
                               ("asset_dictionary_sha256.json", digests)):
            write_json(name, document, output)
        subprocess.run(["cargo", "run", "--offline", "--locked", "--bin", "check-published-masters",
                        "--", str(output)], cwd=ROOT, check=True)
        subprocess.run(["cargo", "build", "--offline", "--locked", "--release", "--lib",
                        "--target", "wasm32-unknown-unknown"], cwd=ROOT, check=True)
        shutil.copyfile(ROOT / "LICENSE", output / "LICENSE")
        subprocess.run(["wasm-bindgen", "--target", "web", "--no-typescript",
                        "--out-dir", str(output / "pkg"),
                        str(ROOT / "target/wasm32-unknown-unknown/release/reorsg_client.wasm")],
                       cwd=ROOT, check=True)
        write_json("runtime_config.json", configuration, output)
        paths += build_distribution_decoder(output)
        paths += ["LICENSE", "pkg/reorsg_client.js", "pkg/reorsg_client_bg.wasm",
                  SCENE_INDEX, "runtime_config.json"]
        paths += ["assets/scene/" + item["scene_name"] + ".json" for item in entries]
        paths += ["game_assets_source.json", "game_assets_manifest.json", "asset_dictionary_sha256.json"]
        files = static_file_entries(output, paths)
        logical = build_manifest("", 0, source["commit_sha"], files, inventory)
        packed = stage_packages(output, output, logical)
        version = args.client_version
        if version is None:
            identity = json.dumps({**logical, **packed, "schema_version":4},
                                  ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")
            version = "build-" + hashlib.sha256(identity).hexdigest()
        identifier = embed_build_identity(version, files, output)
        history = ROOT / ".build-history"
        for entry in packed["files"]:
            if entry["path"] in ("./index.html", "./sw.js"):
                actual = next(item for item in files if "./" + item["path"] == entry["path"])
                entry.update(size_bytes=actual["size_bytes"], sha256=actual["sha256"])
        generation = {**logical, **packed, "schema_version":4, "client_version":version, "client_build_id":identifier}
        publish_build(args.publication_root, output, generation, validate_publication_manifest,
                      lambda path: validate_publication_manifest(path, dictionary),
                      lambda document: reserve_build_identity(history / "publications", version, document),
                      replace_policy=args.operator_config is not None)
    except SceneInputError as error:
        print(f"{error}\nエラーコード：{error.code}", file=sys.stderr)
        if error.__cause__ is not None:
            print(f"詳細：{error.__cause__}", file=sys.stderr)
        return 1
    except (OSError, ValueError, subprocess.CalledProcessError) as error:
        print(f"テスト用ファイルを作成できませんでした。\nエラーコード：CLIENT_BUILD_FAILED\n詳細：{error}", file=sys.stderr)
        return 1
    finally:
        scratch.close()
    print(f"Published Build {version} to {args.publication_root}", file=sys.stderr)
    return 0

if __name__ == "__main__":
    sys.exit(main())

"""Assemble a fixed Client generation from verified local build artifacts."""
import hashlib
import json
import pathlib
import tempfile

MANIFEST = "static_manifest.json"
SCENE_INDEX = "assets/scene/scene_index.json"
PROGRAM_FILE_LIMIT = 25_000_000
STATIC_FILE_LIMIT = 26_214_400
PROGRAM_SUFFIXES = {".html", ".js", ".mjs", ".wasm"}
DICTIONARY_EXTENSIONS = ("css", "exportjson", "hca", "html", "jpg", "js", "json", "plist", "png", "usm")
DICTIONARIES = {f"assets/dict/{extension}/assets_dict.json" for extension in DICTIONARY_EXTENSIONS}
BOOTSTRAP_FILES = {
    "index.html": "bootstrap/index.html",
    "bootstrap.js": "bootstrap/bootstrap.js",
    "bootstrap.css": "bootstrap/bootstrap.css",
    "manifest.webmanifest": "manifest.webmanifest",
    "shared/error-log.js": "shared/error-log.js",
    "shared/error-log-event.js": "shared/error-log-event.js",
    "shared/error-log-export.js": "shared/error-log-export.js",
    "shared/error-log-storage.js": "shared/error-log-storage.js",
}
QUEST_RECOVERY_MODULE = "data/bootstrap-quest-recovery.js"

def require_separate_publication_root(root, client_root, asset_root):
    root = root.resolve()
    client_root = client_root.resolve()
    if root == client_root or root in client_root.parents:
        raise ValueError("公開先にClientやその親フォルダーを指定できません。")
    for source in ((client_root / "dist").resolve(), (client_root / "assets").resolve(), asset_root.resolve()):
        if root == source or source in root.parents or root in source.parents:
            raise ValueError("公開先は素材入力と dist から分離してください。")


def check_artifact_size(path, size):
    suffix = pathlib.PurePosixPath(path).suffix.lower()
    limit = PROGRAM_FILE_LIMIT if suffix in PROGRAM_SUFFIXES else STATIC_FILE_LIMIT
    if size > limit or (suffix == ".wasm" and size == 0):
        raise ValueError(f"Invalid uncompressed size for {path}: {size:,} bytes (limit {limit:,})")


def artifact_kind(path):
    if path == SCENE_INDEX:
        return "scene_index"
    if path == "sw.js":
        return "service_worker"
    if path == "LICENSE":
        return "license"
    return {
        ".html": "html", ".css": "css", ".js": "javascript", ".mjs": "javascript",
        ".wasm": "wasm", ".webmanifest": "web_app_manifest",
    }.get(pathlib.PurePosixPath(path).suffix, "static_resource")


def build_manifest(version, identifier, commit, static_files, managed_inventory):
    entries = {
        entry["path"]: {**entry, "kind": artifact_kind(entry["path"])}
        for entry in static_files
        if entry["path"] not in {
            "game_assets_manifest.json", "game_assets_source.json", "asset_dictionary_sha256.json",
        }
    }
    for managed in managed_inventory["files"]:
        path = managed["path"][2:]
        if path in DICTIONARIES:
            continue
        entry = {**managed, "path": path}
        if path in entries and any(entries[path][field] != entry[field] for field in ("sha256", "size_bytes")):
            raise ValueError("Client output conflicts with pinned GameAssets: " + path)
        entries[path] = entry
    return {
        "schema_version": 3,
        "client_version": version,
        "client_build_id": identifier,
        "game_assets_commit_sha": commit,
        "supported_dictionary_schema_versions": [1],
        "files": [{**entries[path], "path": "./" + path} for path in sorted(entries)],
    }


def publication_version(commit, static_files, managed_inventory):
    # Version and Build ID depend on the output inventory before embedding the Build ID in its own files.
    document = build_manifest("", 0, commit, static_files, managed_inventory)
    raw = json.dumps(document, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")
    return "build-" + hashlib.sha256(raw).hexdigest()


def publish_build(root, source, document, validate_manifest, validate_assets=None, reserve_identity=None, *,
                  replace_policy=False):
    manifest = (json.dumps(document, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8")
    check_artifact_size(MANIFEST, len(manifest))
    check_artifact_size("config.cfg", (source / "config.cfg").stat().st_size)
    root.mkdir(parents=True, exist_ok=True)
    generations = root / "builds"
    generations.mkdir(exist_ok=True)
    destination = generations / str(document["client_build_id"])
    with tempfile.TemporaryDirectory(prefix=".build-publication-", dir=root) as folder:
        scratch = pathlib.Path(folder)
        candidate = scratch / "generation"
        candidate.mkdir()
        marker = candidate / MANIFEST
        marker.write_bytes(manifest)
        validate_manifest(marker)
        for entry in document["files"]:
            path = entry["path"][2:]
            artifact = source / path
            check_artifact_size(path, artifact.stat().st_size)
            raw = artifact.read_bytes()
            if len(raw) != entry["size_bytes"] or hashlib.sha256(raw).hexdigest() != entry["sha256"]:
                raise ValueError("Build artifact disagrees with its manifest: " + path)
            if entry.get("package"):
                continue
            target = candidate / path
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(raw)
        if document.get("packages"):
            from distribution_packages import expand_packages
            for package in document["packages"]:
                path = package["path"]
                target = candidate / path
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes((source / path).read_bytes())
            expand_packages(candidate, document)
        for artifact in (*BOOTSTRAP_FILES.values(), "sw.js", "build-state.js", QUEST_RECOVERY_MODULE):
            if not (candidate / artifact).is_file():
                raise ValueError("Build is missing a required publication artifact: " + artifact)
        if validate_assets is not None:
            validate_assets(marker)
        published = destination.exists()
        if published:
            for file in candidate.rglob("*"):
                if file.is_file() and (destination / file.relative_to(candidate)).read_bytes() != file.read_bytes():
                    raise ValueError("Immutable Client Build already has different content")
        if reserve_identity is not None:
            reserve_identity(document)
        if not published:
            candidate.rename(destination)
        for path, artifact in BOOTSTRAP_FILES.items():
            target = root / path
            # The public entry must have matching markup, scripts and styles.
            # Installed clients continue using the verified copy of their Active Build.
            staged = scratch / path
            staged.parent.mkdir(parents=True, exist_ok=True)
            target.parent.mkdir(parents=True, exist_ok=True)
            staged.write_bytes((destination / artifact).read_bytes())
            staged.replace(target)
        worker = scratch / "sw.js"
        worker.write_bytes((destination / "sw.js").read_bytes())
        worker.replace(root / "sw.js")
        state = scratch / "build-state.js"
        state.write_bytes((destination / "build-state.js").read_bytes())
        state.replace(root / "build-state.js")
        policy = root / "config.cfg"
        obsolete_policy = policy.is_file() and any(
            line.partition("#")[0].strip() == "schema_version: 1"
            for line in policy.read_text(encoding="utf-8").splitlines()
        )
        if replace_policy or not policy.exists() or obsolete_policy:
            staged_policy = scratch / "config.cfg"
            staged_policy.write_bytes((source / "config.cfg").read_bytes())
            staged_policy.replace(policy)
        latest = scratch / MANIFEST
        latest.write_bytes(manifest)
        latest.replace(root / MANIFEST)

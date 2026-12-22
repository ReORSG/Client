"""Prepare an immutable local dictionary generation without rebuilding Client."""
import argparse
import hashlib
import json
import pathlib
import re
import subprocess
import tempfile

from build import ROOT, unique_object, validate_publication_manifest
from distribution_packages import expand_packages, stage_packages
from managed_assets import DICTIONARY_SCHEMA_VERSION, dictionary_paths, validate_dictionary_names, validate_dictionary_size

EXTENSIONS = ("css", "exportjson", "hca", "html", "jpg", "js", "json", "plist", "png", "usm")
MANIFEST = "asset_dictionary_manifest.json"
MAX_SAFE_INTEGER = (1 << 53) - 1


def validate_dictionary_file(raw, path):
    validate_dictionary_size(path, len(raw))
    records = validate_dictionary_names(raw, path, unique_object)
    dictionary_paths(records)
    if any(set(entry) != {"path", "paths"} for entry in records.values()):
        raise ValueError("Unexpected dictionary entry field: " + path)


def dictionary_input(repository, commit):
    if not re.fullmatch("[0-9a-f]{40}", commit):
        raise ValueError("A fixed 40-character GameAssets commit SHA is required")
    for extension in EXTENSIONS:
        path = f"{extension}/assets_dict.json"
        raw = subprocess.check_output(["git", "-C", str(repository), "cat-file", "blob", f"{commit}:dict/{path}"])
        validate_dictionary_file(raw, path)
        yield path, raw


def previous_dictionary_version(raw):
    previous = json.loads(raw, object_pairs_hook=unique_object)
    previous_version = previous.get("dictionary_version") if isinstance(previous, dict) else None
    if (not isinstance(previous, dict)
            or type(previous.get("schema_version")) is not int or previous["schema_version"] not in (1, 2)
            or type(previous.get("dictionary_schema_version")) is not int or previous["dictionary_schema_version"] not in (1, 2)
            or type(previous_version) is not int or not 1 <= previous_version <= MAX_SAFE_INTEGER):
        raise ValueError("Invalid previous dictionary manifest")
    return previous_version


def check_previous_manifest(raw, version, candidate):
    previous_version = previous_dictionary_version(raw)
    if version < previous_version:
        raise ValueError("Dictionary version cannot decrease")
    if version == previous_version and raw != candidate:
        raise ValueError(f"Dictionary version {version} already has a different manifest; choose a higher version")


def publish_dictionary(output, repository, commit, version, previous_manifest=None):
    latest = output / MANIFEST
    previous = latest.read_bytes() if version is None and latest.is_file() else None
    automatic = version is None
    if automatic:
        version = previous_dictionary_version(previous) if previous is not None else 1
    if not 1 <= version <= MAX_SAFE_INTEGER:
        raise ValueError("Dictionary version must be a positive safe integer")
    files = list(dictionary_input(repository, commit))
    manifest = {
        "schema_version": 1,
        "dictionary_version": version,
        "dictionary_schema_version": DICTIONARY_SCHEMA_VERSION,
        "source_commit_sha": commit,
        "files": [{"path":path, "size_bytes":len(raw), "sha256":hashlib.sha256(raw).hexdigest()}
                  for path, raw in files],
    }
    output.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix=".dictionary-packages-", dir=output) as folder:
        root = pathlib.Path(folder)
        for path, raw in files:
            target = root / path
            target.parent.mkdir()
            target.write_bytes(raw)
        manifest.update(stage_packages(root, root, manifest, dictionary=True), schema_version=2)
        data = manifest_bytes(manifest)
        if automatic and previous is not None and previous != data:
            if version == MAX_SAFE_INTEGER:
                raise ValueError("No higher dictionary version can be represented")
            version += 1
            manifest["dictionary_version"] = version
            data = manifest_bytes(manifest)
        packed = [(entry["path"], (root / entry["path"]).read_bytes()) for entry in manifest["packages"]]
        publish_files(output, version, data, packed, previous_manifest)


def manifest_bytes(manifest):
    return (json.dumps(manifest, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8")


def reuse_dictionary(output, source, version, previous_manifest=None):
    marker = source / MANIFEST
    validate_dictionary_size(MANIFEST, marker.stat().st_size)
    data = marker.read_bytes()
    check_previous_manifest(data, version, data)
    manifest = json.loads(data, object_pairs_hook=unique_object)
    if manifest.get("dictionary_schema_version") != DICTIONARY_SCHEMA_VERSION:
        raise ValueError("Published dictionary must use directory-index Schema 2")
    if manifest.get("schema_version") == 2:
        expected = [f"{extension}/assets_dict.json" for extension in EXTENSIONS]
        entries = manifest.get("files")
        if (set(manifest) != {"schema_version", "dictionary_version", "dictionary_schema_version",
                              "source_commit_sha", "packages", "files"}
                or not isinstance(manifest["source_commit_sha"], str)
                or not re.fullmatch("[0-9a-f]{40}", manifest["source_commit_sha"])
                or not isinstance(entries, list) or len(entries) != len(expected)):
            raise ValueError("Invalid packaged dictionary manifest")
        for entry, path in zip(entries, expected):
            if (not isinstance(entry, dict) or set(entry) != {"path", "size_bytes", "sha256", "package"}
                    or entry["path"] != path or entry["package"] != f"packages/{path.split('/')[0]}.zip"):
                raise ValueError("Invalid packaged dictionary entry: " + path)
            validate_dictionary_size(path, entry["size_bytes"])
        with tempfile.TemporaryDirectory(prefix="reorsg-dictionary-") as folder:
            expanded = pathlib.Path(folder)
            expand_packages(source, manifest, expanded)
            for entry in manifest["files"]:
                validate_dictionary_file((expanded / entry["path"]).read_bytes(), entry["path"])
        packed = [(entry["path"], (source / entry["path"]).read_bytes()) for entry in manifest["packages"]]
        return publish_files(output, version, data, packed, previous_manifest)
    commit = manifest.get("source_commit_sha")
    expected = [f"{extension}/assets_dict.json" for extension in EXTENSIONS]
    entries = manifest.get("files")
    if (set(manifest) != {"schema_version", "dictionary_version", "dictionary_schema_version",
                          "source_commit_sha", "files"}
            or manifest["dictionary_version"] != version
            or not isinstance(commit, str) or not re.fullmatch("[0-9a-f]{40}", commit)
            or not isinstance(entries, list) or len(entries) != len(expected)):
        raise ValueError("Invalid fixed dictionary manifest")
    files = []
    for item, path in zip(entries, expected):
        if (not isinstance(item, dict) or set(item) != {"path", "size_bytes", "sha256"}
                or item["path"] != path):
            raise ValueError("Invalid fixed dictionary manifest entry: " + path)
        validate_dictionary_size(path, item["size_bytes"])
        target = source / path
        if target.stat().st_size != item["size_bytes"]:
            raise ValueError("Fixed dictionary file size disagrees with its manifest: " + path)
        raw = target.read_bytes()
        if hashlib.sha256(raw).hexdigest() != item["sha256"]:
            raise ValueError("Fixed dictionary file disagrees with its manifest: " + path)
        validate_dictionary_file(raw, path)
        files.append((path, raw))
    publish_files(output, version, data, files, previous_manifest)


def publish_files(output, version, data, files, previous_manifest):
    validate_dictionary_size(MANIFEST, len(data))
    generations = output / "dictionaries"
    generations.mkdir(parents=True, exist_ok=True)
    latest = output / MANIFEST
    if latest.is_file():
        check_previous_manifest(latest.read_bytes(), version, data)
    if previous_manifest is not None:
        check_previous_manifest(previous_manifest.read_bytes(), version, data)
    destination = generations / str(version)
    with tempfile.TemporaryDirectory(prefix=".dictionary-publication-", dir=output) as folder:
        scratch = pathlib.Path(folder)
        staged = scratch / str(version)
        staged.mkdir()
        for path, raw in files:
            target = staged / path
            target.parent.mkdir(exist_ok=True)
            target.write_bytes(raw)
        (staged / MANIFEST).write_bytes(data)
        current_build = output / "static_manifest.json"
        if current_build.is_file():
            raw_build = current_build.read_bytes()
            build = json.loads(raw_build, object_pairs_hook=unique_object)
            identifier = build.get("client_build_id") if isinstance(build, dict) else None
            if type(identifier) is not int or not 1 <= identifier < 1 << 48:
                raise ValueError("Invalid published Client Build ID")
            fixed_build = output / "builds" / str(identifier) / current_build.name
            if fixed_build.read_bytes() != raw_build:
                raise ValueError("Latest and fixed Client Build manifests differ")
            validate_publication_manifest(fixed_build)
        if destination.exists():
            if (destination / MANIFEST).read_bytes() != data or any(
                    (destination / path).read_bytes() != raw for path, raw in files):
                raise ValueError("Immutable dictionary version has different files")
        else:
            staged.rename(destination)
        candidate = scratch / MANIFEST
        candidate.write_bytes(data)
        candidate.replace(latest)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", required=True, type=pathlib.Path)
    parser.add_argument("--game-assets", type=pathlib.Path, default=ROOT / "assets")
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("--commit", help="GameAssets commit to publish")
    source.add_argument("--reuse-generation", type=pathlib.Path,
                        help="Directory containing an already published fixed manifest and dictionary files")
    version = parser.add_mutually_exclusive_group(required=True)
    version.add_argument("--dictionary-version", type=int)
    version.add_argument("--auto-version", action="store_true", help="Select a version for local test publication")
    parser.add_argument("--previous-manifest", type=pathlib.Path,
                        help="Previously published dictionary manifest when assembling a fresh deployment directory")
    args = parser.parse_args()
    if args.auto_version and (args.reuse_generation is not None or args.previous_manifest is not None):
        parser.error("--auto-version is for local publication from a GameAssets commit")
    try:
        if args.reuse_generation is not None:
            reuse_dictionary(args.output, args.reuse_generation, args.dictionary_version, args.previous_manifest)
        else:
            publish_dictionary(args.output, args.game_assets, args.commit, args.dictionary_version, args.previous_manifest)
    except (OSError, ValueError, subprocess.CalledProcessError) as error:
        parser.exit(1, f"DICTIONARY_PUBLICATION_FAILED: {error}\n")


if __name__ == "__main__":
    main()

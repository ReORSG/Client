"""Generate and verify the ZIP packages for a fixed Client or dictionary inventory."""
import argparse
import hashlib
import json
import pathlib
import re
import shutil
import tempfile
import unicodedata
import zipfile
from collections import defaultdict

PACKAGE_TARGET_SIZE_BYTES = 8 * 1024 * 1024
PACKAGE_MAX_SIZE_BYTES = 20 * 1024 * 1024
PACKAGE_MAX_UNCOMPRESSED_SIZE_BYTES = 64 * 1024 * 1024
COMPRESSION_LEVEL = 6
CHUNK_SIZE = 1024 * 1024
GROUPS = {
    "quest_json": "quest",
    "quest_routes_json": "quest",
    "scene_json": "scene", "scene_index": "scene",
    "gacha_json": "gacha",
    "character_quest_display_json": "display", "skill_quest_display_json": "display",
    "display_dictionary": "display",
}
MASTER_KINDS = {"ability_csv", "character_csv", "formation_csv", "offline_item_csv", "skill_csv", "tactics_csv"}
DICTIONARY_EXTENSIONS = ("css", "exportjson", "hca", "html", "jpg", "js", "json", "plist", "png", "usm")
SHA256 = re.compile(r"[a-f0-9]{64}")


def safe_member(path):
    return (isinstance(path, str) and path and all(part not in {"", ".", ".."} for part in path.split("/"))
            and not any(character in "\\:?#%" or unicodedata.category(character) == "Cc"
                        for character in path))


def package_group(entry):
    kind = entry["kind"]
    return "master" if kind in MASTER_KINDS else GROUPS.get(kind, "repository")


def verify_bytes(stream, entry):
    expected_size = entry["size_bytes"]
    digest = hashlib.sha256()
    size = 0
    while chunk := stream.read(CHUNK_SIZE):
        size += len(chunk)
        if size > expected_size:
            raise ValueError(f"Expanded file exceeds the inventory size: {entry['path']}")
        digest.update(chunk)
    if size != expected_size or digest.hexdigest() != entry["sha256"]:
        raise ValueError(f"File does not match the inventory: {entry['path']}")


def package_descriptor(path, target, total):
    with target.open("rb") as stream:
        digest = hashlib.sha256()
        while chunk := stream.read(CHUNK_SIZE):
            digest.update(chunk)
    return {"path":path, "compression":"zip", "size_bytes":target.stat().st_size,
            "uncompressed_size_bytes":total, "sha256":digest.hexdigest()}


def write_zip(source, target, members):
    with zipfile.ZipFile(target, "w", compression=zipfile.ZIP_DEFLATED,
                         compresslevel=COMPRESSION_LEVEL, allowZip64=False) as archive:
        for name, entry in members:
            info = zipfile.ZipInfo(name, date_time=(1980, 1, 1, 0, 0, 0))
            info.create_system = 3
            info.external_attr = 0o100644 << 16
            member = source / name
            if not member.is_file() or member.resolve() != source.resolve() / name:
                raise ValueError(f"Package member is not a regular source file: {name}")
            with member.open("rb") as stream:
                # ZIP inputs are bounded by the per-package limit before this stage.
                raw = stream.read(entry["size_bytes"] + 1)
            if len(raw) != entry["size_bytes"] or hashlib.sha256(raw).hexdigest() != entry["sha256"]:
                raise ValueError(f"Package input does not match the inventory: {name}")
            archive.writestr(info, raw, compress_type=zipfile.ZIP_DEFLATED, compresslevel=COMPRESSION_LEVEL)


def verify_zip(target, members):
    with zipfile.ZipFile(target, "r") as archive:
        names = [name for name, _entry in members]
        if archive.namelist() != names:
            raise ValueError("ZIP has an unexpected member sequence")
        for info, (name, entry) in zip(archive.infolist(), members):
            if info.file_size != entry["size_bytes"]:
                raise ValueError(f"ZIP member size does not match the inventory: {name}")
            with archive.open(info) as stream:
                verify_bytes(stream, entry)


def chunks(members):
    group = []
    size = 0
    for member in members:
        member_size = member[1]["size_bytes"]
        if group and size + member_size > PACKAGE_TARGET_SIZE_BYTES:
            yield group
            group = []
            size = 0
        size += member_size
        group.append(member)
    if group:
        yield group


def write_group(source, output, group, members):
    pending = list(reversed(list(chunks(members))))
    packages = []
    while pending:
        batch = pending.pop()
        path = f"packages/{group}_{len(packages) + 1:04d}.zip"
        target = output / path
        total = sum(entry["size_bytes"] for _name, entry in batch)
        write_zip(source, target, batch)
        if target.stat().st_size > PACKAGE_MAX_SIZE_BYTES:
            if len(batch) == 1:
                raise ValueError(f"Compressed file exceeds the package limit: {batch[0][0]}")
            midpoint = len(batch) // 2
            pending.extend((batch[midpoint:], batch[:midpoint]))
            continue
        verify_zip(target, batch)
        for _name, entry in batch:
            entry["package"] = path
        packages.append(package_descriptor(path, target, total))
    return packages


def stage_packages(source, output, inventory, *, dictionary=False):
    """Return the package-aware manifest after verifying generated ZIPs against the source."""
    files = [{**entry, "package":""} for entry in inventory["files"]]
    groups = defaultdict(list)
    paths = []
    for entry in files:
        path = entry["path"]
        name = path if dictionary else path.removeprefix("./")
        size = entry["size_bytes"]
        if (not safe_member(name) or not dictionary and path == name or type(size) is not int or size < 0
                or not SHA256.fullmatch(entry["sha256"])):
            raise ValueError(f"Invalid package inventory entry: {path}")
        paths.append(name)
        if dictionary or name.startswith("assets/"):
            if size > PACKAGE_MAX_UNCOMPRESSED_SIZE_BYTES:
                raise ValueError(f"File exceeds the uncompressed package limit: {path}")
            group = name.split("/", 1)[0] if dictionary else package_group(entry)
            groups[group].append((name, entry))
    if paths != sorted(set(paths)) or not groups:
        raise ValueError("Package inventory must be sorted, distinct and contain packaged files")
    if dictionary and paths != [f"{name}/assets_dict.json" for name in DICTIONARY_EXTENSIONS]:
        raise ValueError("Dictionary packages require all ten fixed dictionary paths")
    (output / "packages").mkdir()
    packages = []
    for group, members in sorted(groups.items()):
        if dictionary:
            path = f"packages/{group}.zip"
            target = output / path
            write_zip(source, target, members)
            if target.stat().st_size > PACKAGE_MAX_SIZE_BYTES:
                raise ValueError(f"Compressed dictionary exceeds the package limit: {group}")
            verify_zip(target, members)
            members[0][1]["package"] = path
            packages.append(package_descriptor(path, target, members[0][1]["size_bytes"]))
        else:
            packages.extend(write_group(source, output, group, members))
    return {"packages":sorted(packages, key=lambda package: package["path"]), "files":files}


def expand_packages(source, manifest, destination=None):
    groups = defaultdict(list)
    for entry in manifest["files"]:
        name = entry["path"].removeprefix("./")
        if not safe_member(name):
            raise ValueError("Unsafe package inventory path")
        package = entry.get("package")
        if package:
            groups[package].append((name, entry))
        elif destination is not None:
            target = destination / name
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(source / name, target)
    if set(groups) != {package["path"] for package in manifest["packages"]}:
        raise ValueError("Package membership does not match the manifest")
    for package in manifest["packages"]:
        path = package["path"]
        if not safe_member(path) or not path.startswith("packages/"):
            raise ValueError("Unsafe ZIP path")
        members = groups[path]
        total = sum(entry["size_bytes"] for _, entry in members)
        target = source / path
        if (total > PACKAGE_MAX_UNCOMPRESSED_SIZE_BYTES or
                target.stat().st_size > PACKAGE_MAX_SIZE_BYTES or
                package_descriptor(path, target, total) != package):
            raise ValueError("ZIP does not match the package manifest: " + path)
        verify_zip(target, members)
        if destination is not None:
            with zipfile.ZipFile(target) as archive:
                for name, _ in members:
                    output = destination / name
                    output.parent.mkdir(parents=True, exist_ok=True)
                    with archive.open(name) as reader, output.open("wb") as writer:
                        shutil.copyfileobj(reader, writer, CHUNK_SIZE)


def main():
    from build import unique_object

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=pathlib.Path, help="Directory containing the non-compressed generation")
    parser.add_argument("destination", type=pathlib.Path, help="New staging directory for verified ZIPs and their inventory")
    parser.add_argument("--dictionary", action="store_true", help="Package the ten fixed dictionary files")
    args = parser.parse_args()
    manifest_name = "asset_dictionary_manifest.json" if args.dictionary else "static_manifest.json"
    if args.destination.exists():
        parser.error("The package destination already exists")
    if args.source.resolve() in args.destination.resolve().parents:
        parser.error("The package destination must be outside the source generation")
    with tempfile.TemporaryDirectory(prefix=".distribution-packages-", dir=args.destination.parent) as temporary:
        output = pathlib.Path(temporary) / "generation"
        output.mkdir()
        inventory = json.loads((args.source / manifest_name).read_bytes(), object_pairs_hook=unique_object)
        packed = stage_packages(args.source, output, inventory, dictionary=args.dictionary)
        (output / "package-inventory.json").write_text(
            json.dumps(packed, ensure_ascii=False, separators=(",", ":")) + "\n", encoding="utf-8")
        output.rename(args.destination)


if __name__ == "__main__":
    main()

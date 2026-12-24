"""Local asset routing checks using synthetic paths, never the GameAssets submodule."""
import importlib.util
import hashlib
import io
import json
import pathlib
import re
import sys
import tempfile
import unittest
import zipfile
from argparse import Namespace
from unittest.mock import patch

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[2] / "tools"))
spec = importlib.util.spec_from_file_location(
    "serve_https", pathlib.Path(__file__).resolve().parents[2] / "tools" / "serve_https.py")
server = importlib.util.module_from_spec(spec)
spec.loader.exec_module(server)
data_spec = importlib.util.spec_from_file_location(
    "managed_assets", pathlib.Path(__file__).resolve().parents[2] / "tools" / "managed_assets.py")
managed = importlib.util.module_from_spec(data_spec)
data_spec.loader.exec_module(managed)
import build
import distribution_packages
import publish_dictionary


class AssetRouting(unittest.TestCase):
    def test_root_requests_keep_the_verified_publication_generation(self):
        with tempfile.TemporaryDirectory() as folder:
            root = pathlib.Path(folder)
            with patch.object(server.http.server.SimpleHTTPRequestHandler, "__init__", return_value=None):
                handler = server.Handler(distribution=(7, 9))
            handler.directory = folder
            for url, path in (
                ("/", "builds/7/bootstrap/index.html"),
                ("/bootstrap.css?v=2", "builds/7/bootstrap/bootstrap.css"),
                ("/sw.js", "builds/7/sw.js"),
                ("/build-state.js", "builds/7/build-state.js"),
                ("/static_manifest.json", "builds/7/static_manifest.json"),
                ("/asset_dictionary_manifest.json", "dictionaries/9/asset_dictionary_manifest.json"),
                ("/builds/8/index.html", "builds/8/index.html"),
            ):
                self.assertEqual(pathlib.Path(handler.translate_path(url)), root / path)

    def test_build_packages_are_deterministic_and_separate_direct_files(self):
        with tempfile.TemporaryDirectory() as folder:
            root = pathlib.Path(folder)
            source = root / "source"
            files = []
            for name, kind, raw in (("assets/quest/1.json", "quest_json", b'{"quest":1}'),
                                    ("assets/scene/title.json", "scene_json", b'{"scene":"title"}'),
                                    ("index.html", "html", b"<title>Test</title>")):
                target = source / name
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(raw)
                files.append({"path":"./" + name, "kind":kind,
                              "size_bytes":len(raw), "sha256":hashlib.sha256(raw).hexdigest()})
            first, second = root / "first", root / "second"
            first.mkdir()
            second.mkdir()
            packed = distribution_packages.stage_packages(source, first, {"files":files})
            self.assertEqual(packed, distribution_packages.stage_packages(source, second, {"files":files}))
            self.assertEqual([entry["package"] for entry in packed["files"]],
                             ["packages/quest_0001.zip", "packages/scene_0001.zip", ""])
            for package, entry in zip(packed["packages"], packed["files"]):
                archive_path = package["path"]
                self.assertEqual((first / archive_path).read_bytes(), (second / archive_path).read_bytes())
                name = entry["path"][2:]
                with zipfile.ZipFile(first / archive_path) as archive:
                    self.assertEqual(archive.namelist(), [name])
                    self.assertEqual(archive.read(name), (source / name).read_bytes())

    def test_direct_build_requires_an_explicit_publication_root(self):
        with patch.object(sys, "argv", ["build.py"]), self.assertRaises(SystemExit) as rejected:
            build.main()
        self.assertEqual(rejected.exception.code, 2)

    def test_direct_build_rejects_output_inside_the_asset_input(self):
        with tempfile.TemporaryDirectory() as folder:
            root = pathlib.Path(folder)
            client = root / "client"
            assets = root / "input"
            output = assets / "publication"
            args = ["build.py", "--publication-root", str(output), "--managed-assets-root", str(assets)]
            errors = io.StringIO()
            with patch.object(build, "ROOT", client), patch.object(sys, "argv", args), \
                    patch.object(sys, "stderr", errors), self.assertRaises(SystemExit) as rejected:
                build.main()
            self.assertEqual(rejected.exception.code, 2)
            self.assertIn("公開先は素材入力と dist から分離してください。", errors.getvalue())
            self.assertFalse(output.exists())

    def test_dictionary_size_matches_client_parser_limit(self):
        path = "png/assets_dict.json"
        managed.validate_dictionary_size(path, 8_000_000)
        with self.assertRaisesRegex(ValueError, "8,000,000"):
            publish_dictionary.validate_dictionary_file(b" " * 8_000_001, path)
        compact = {"directories": ["./assets", "./assets/img"],
                   "files": {"Icon.PNG": [0], "icon.png": [1]},
                   "hash_groups": {"Icon.PNG": {"a" * 64: [0]}, "icon.png": {"b" * 64: [1]}}}
        publish_dictionary.validate_dictionary_file(json.dumps(compact).encode(), path)
        with self.assertRaises(ValueError):
            publish_dictionary.validate_dictionary_file(b"{}", path)
        compact["files"]["icon.png"] = [1, 1]
        with self.assertRaisesRegex(ValueError, "directory indexes"):
            publish_dictionary.validate_dictionary_file(json.dumps(compact).encode(), path)

    def test_fixed_build_requires_its_independent_dictionary_manifest(self):
        with tempfile.TemporaryDirectory() as folder:
            root = pathlib.Path(folder)
            with self.assertRaisesRegex(ValueError, "独立辞書の目録"):
                build.published_dictionary_root(root)
            marker = "asset_dictionary_manifest.json"
            content = '{"dictionary_version":7,"dictionary_schema_version":2}'
            fixed = root / "dictionaries" / "7"
            fixed.mkdir(parents=True)
            (root / marker).write_text(content, encoding="utf-8")
            (fixed / marker).write_text("{}", encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "manifests differ"):
                build.published_dictionary_root(root)
            (fixed / marker).write_text(content, encoding="utf-8")
            self.assertEqual(build.published_dictionary_root(root), fixed)

    def test_web_copy_omits_retired_import_modules_and_keeps_read_only_inspection(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = pathlib.Path(temporary)
            web, output = root / "web", root / "output"
            storage = web / "storage"
            storage.mkdir(parents=True)
            for name in ("asset-operation-guard", "legacy-import-journal"):
                (storage / (name + ".js")).write_text("// fixture", encoding="utf-8")
            retired = web / "asset-import/legacy"
            retired.mkdir(parents=True)
            (retired / "asset-import-worker.js").write_text("// fixture", encoding="utf-8")
            inputs = web / "asset-import/input"
            inputs.mkdir()
            (inputs / "asset-import-directory.js").write_text("// fixture", encoding="utf-8")
            published = build.copy_web_files(web, output)
            self.assertEqual(published, ["asset-import/input/asset-import-directory.js",
                                         "storage/asset-operation-guard.js", "storage/legacy-import-journal.js"])
            self.assertFalse((output / "asset-import/legacy").exists())
            local_assets = web / "Assets"
            local_assets.mkdir()
            (local_assets / "fixture.json").write_text("{}", encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "verified GameAssets input"):
                build.copy_web_files(web, output)
            self.assertFalse((output / "Assets/fixture.json").exists())

    def test_repository_packaging_rejects_local_character_name_files_before_reading(self):
        path = "Memorial/Json/Collection/CUT.json"
        tree = f"100644 blob {'b' * 40}\t{path}\0".encode()
        with patch.object(managed.subprocess, "check_output",
                          side_effect=[b"a" * 40, b"", tree]) as git:
            with self.assertRaisesRegex(ValueError, "must be imported locally"):
                managed.prepare_repository(pathlib.Path("client"), pathlib.Path("assets"),
                                           None, None, build.unique_object)
            self.assertEqual(git.call_count, 3)

    def test_explicit_character_fallback_enters_the_inventory_without_replacing_original(self):
        with tempfile.TemporaryDirectory() as temporary:
            source = pathlib.Path(temporary) / "fixture.png"
            raw = b"\x89PNG\r\n\x1a\nfixture"
            source.write_bytes(raw)
            files, manifest = [], {"files": []}
            managed.add_character_fallback(source, files, manifest)
            managed.add_character_fallback(source, files, manifest)
            self.assertEqual(files, [(managed.CHARACTER_FALLBACK[2:], raw)])
            self.assertEqual(manifest["files"], [{"path": managed.CHARACTER_FALLBACK, "kind": "fallback_asset",
                                                 "size_bytes": len(raw), "sha256": hashlib.sha256(raw).hexdigest()}])
            source.write_bytes(raw + b"collision")
            with self.assertRaises(ValueError):
                managed.add_character_fallback(source, files, manifest)

    def test_server_rejects_the_legacy_flat_distribution(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = pathlib.Path(temporary)
            index = root / "index.html"
            index.write_text('<meta name="client-build-id" content="">', encoding="utf-8")
            with self.assertRaisesRegex(ValueError, r"static_manifest\.json"):
                server.required_distribution_manifest(root)
            build.write_json("static_manifest.json", {"schema_version":2,"client_build_id":7,"files":[]}, root)
            with self.assertRaisesRegex(ValueError, "固定 Build Schema"):
                server.required_distribution_manifest(root)

    def test_server_accepts_bootstrap_with_fixed_build_and_dictionary(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = pathlib.Path(temporary)

            def write(path, content):
                target = root / path
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_text(content, encoding="utf-8")
                return target

            for path, artifact in server.BOOTSTRAP_FILES.items():
                write(path, "")
                write(f"builds/7/{artifact}", artifact)
            write("config.cfg", "")
            local_files = {"sw.js":"worker", "build-state.js":"build state",
                           server.QUEST_RECOVERY_MODULE:"export {};",
                           "index.html":'<meta name="client-build-id" content="7">'}
            fixed_files = [{"path": f"./{artifact}", "size_bytes": len(artifact.encode()),
                            "sha256": hashlib.sha256(artifact.encode()).hexdigest()}
                           for artifact in server.BOOTSTRAP_FILES.values()]
            for path, content in local_files.items():
                write(f"builds/7/{path}", content)
                if path in ("sw.js", "build-state.js"):
                    write(path, content)
                fixed_files.append({"path":f"./{path}", "size_bytes":len(content.encode()),
                                    "sha256":hashlib.sha256(content.encode()).hexdigest()})
            wasm_path = "builds/7/pkg/reorsg_client_bg.wasm"
            write(wasm_path, "wasm")
            fixed_files.append({"path":"./pkg/reorsg_client_bg.wasm", "size_bytes":4,
                                "sha256":hashlib.sha256(b"wasm").hexdigest()})
            build_manifest = json.dumps({"schema_version": 3, "client_build_id": 7,
                                         "supported_dictionary_schema_versions": [2], "files": fixed_files})
            write("static_manifest.json", build_manifest)
            write("builds/7/static_manifest.json", build_manifest)
            fixed_entry = root / "builds/7/index.html"
            raw_dictionary = '{"directories":[],"files":{},"hash_groups":{}}'
            dictionary_entries = [{"path":f"{extension}/assets_dict.json", "size_bytes":len(raw_dictionary),
                                   "sha256":hashlib.sha256(raw_dictionary.encode()).hexdigest()}
                                  for extension in server.DICTIONARY_EXTENSIONS]
            dictionary = json.dumps({"schema_version": 1, "dictionary_version": 9,
                                     "dictionary_schema_version": 2, "files":dictionary_entries})
            write("asset_dictionary_manifest.json", dictionary)
            pinned = write("dictionaries/9/asset_dictionary_manifest.json", dictionary)
            for extension in server.DICTIONARY_EXTENSIONS:
                write(f"dictionaries/9/{extension}/assets_dict.json", raw_dictionary)

            self.assertEqual(server.required_distribution_manifest(root), (7, 9))
            # Both dictionary manifests agree; only compatibility with the Build differs.
            unsupported = json.dumps({**json.loads(dictionary), "dictionary_schema_version": 1})
            for manifest_path in (root / server.DICTIONARY_MANIFEST, pinned):
                manifest_path.write_text(unsupported, encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "Build が使用中の辞書 Schema に対応していません"):
                server.required_distribution_manifest(root)
            for manifest_path in (root / server.DICTIONARY_MANIFEST, pinned):
                manifest_path.write_text(dictionary, encoding="utf-8")
            omitted = [entry for entry in fixed_files if entry["path"] != "./" + server.QUEST_RECOVERY_MODULE]
            without_recovery = json.dumps({**json.loads(build_manifest), "files":omitted})
            write("static_manifest.json", without_recovery)
            write("builds/7/static_manifest.json", without_recovery)
            with self.assertRaisesRegex(ValueError, r"bootstrap-quest-recovery\.js.*目録にありません"):
                server.required_distribution_manifest(root)
            write("static_manifest.json", build_manifest)
            write("builds/7/static_manifest.json", build_manifest)
            for path in ("sw.js", "build-state.js"):
                write(path, "x" * len(local_files[path]))
                self.assertEqual(server.required_distribution_manifest(root), (7, 9))
                write(f"builds/7/{path}", "x" * len(local_files[path]))
                with self.assertRaisesRegex(ValueError, rf"{re.escape(path)} の SHA-256"):
                    server.required_distribution_manifest(root)
                write(f"builds/7/{path}", local_files[path])
            write(wasm_path, "oops")
            with self.assertRaisesRegex(ValueError, r"reorsg_client_bg\.wasm の SHA-256"):
                server.required_distribution_manifest(root)
            write(wasm_path, "wasm")
            dictionary_path = "dictionaries/9/png/assets_dict.json"
            write(dictionary_path, "x" * len(raw_dictionary))
            with self.assertRaisesRegex(ValueError, r"png/assets_dict\.json の SHA-256"):
                server.required_distribution_manifest(root)
            write(dictionary_path, raw_dictionary)
            path = "builds/7/shared/error-log-storage.js"
            (root / path).unlink()
            with self.assertRaisesRegex(ValueError, path):
                server.required_distribution_manifest(root)
            write(path, path.removeprefix("builds/7/"))
            fixed_module = "builds/7/shared/error-log.js"
            write(fixed_module, "X" + fixed_module.removeprefix("builds/7/")[1:])
            with self.assertRaisesRegex(ValueError, fixed_module):
                server.required_distribution_manifest(root)
            write(fixed_module, fixed_module.removeprefix("builds/7/"))
            pinned.write_text(dictionary + " ", encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "asset_dictionary_manifest"):
                server.required_distribution_manifest(root)
            pinned.write_text(dictionary, encoding="utf-8")
            fixed_entry.write_text('<meta name="client-build-id" content="8">', encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "Client Build ID"):
                server.required_distribution_manifest(root)
            fixed_entry.write_text(local_files["index.html"], encoding="utf-8")
            scene_path = "assets/scene/title.json"
            scene = write("builds/7/" + scene_path, "{}")
            fixed_files.append({"path":"./" + scene_path, "kind":"scene_json", "size_bytes":2,
                                "sha256":hashlib.sha256(b"{}").hexdigest()})
            packed_build = distribution_packages.stage_packages(root / "builds/7", root / "builds/7",
                {"files":sorted(fixed_files, key=lambda entry: entry["path"])})
            packed_dictionary = distribution_packages.stage_packages(root / "dictionaries/9", root / "dictionaries/9",
                {"files":dictionary_entries}, dictionary=True)
            new_build = json.dumps({**json.loads(build_manifest), **packed_build, "schema_version":4})
            new_dictionary = json.dumps({**json.loads(dictionary), **packed_dictionary, "schema_version":2})
            write("static_manifest.json", new_build)
            write("builds/7/static_manifest.json", new_build)
            write("asset_dictionary_manifest.json", new_dictionary)
            write("dictionaries/9/asset_dictionary_manifest.json", new_dictionary)
            scene.unlink()
            for entry in dictionary_entries:
                (root / "dictionaries/9" / entry["path"]).unlink()
            self.assertEqual(server.required_distribution_manifest(root), (7, 9))
            write("builds/7/packages/scene_0001.zip", "corrupt")
            with self.assertRaisesRegex(ValueError, r"packages/scene_0001\.zip"):
                server.required_distribution_manifest(root)

    def test_https_build_uses_the_checked_out_dictionary_and_fixed_publication_root(self):
        with tempfile.TemporaryDirectory() as temporary:
            temporary = pathlib.Path(temporary).resolve()
            client = temporary / "client"
            client.mkdir()
            root = temporary / "publication"
            args = Namespace(client_version=None, dictionary_version=9, managed_assets_root=None,
                             character_fallback=None, scenes=None, api_config=None,
                             game_assets_config=None, game_assets_manifest=None, dictionary_digests=None)
            with patch.object(server, "CLIENT_ROOT", client):
                server.prepare_build_destination(args, root)
                with self.assertRaisesRegex(ValueError, "dist"):
                    server.prepare_build_destination(args, client / "dist")
                commit = "a" * 40
                dictionary_commit = "b" * 40
                def run_publication(command, *, check):
                    if "--commit" in command:
                        candidate = pathlib.Path(command[command.index("--output") + 1])
                        (candidate / server.DICTIONARY_MANIFEST).write_text(
                            '{"dictionary_version":9}', encoding="utf-8")

                with patch.object(server.subprocess, "check_output", side_effect=[
                    commit + "\n",
                    dictionary_commit + "\n",
                ]) as git:
                    with patch.object(server.subprocess, "run", side_effect=run_publication) as run:
                        server.prepare_build(args, root)
                (root / server.BUILD_MANIFEST).write_text("partial build", encoding="utf-8")
                self.assertFalse((root / server.DICTIONARY_MANIFEST).exists())
                server.prepare_build_destination(args, root)
                unrelated = temporary / "unrelated"
                unrelated.mkdir()
                (unrelated / "file.txt").write_text("user data", encoding="utf-8")
                with self.assertRaisesRegex(ValueError, "空のフォルダー"):
                    server.prepare_build_destination(args, unrelated)
                self.assertFalse((unrelated / server.BUILD_DIRECTORY_MARKER).exists())
            self.assertEqual(git.call_count, 2)
            self.assertEqual(git.call_args_list[0].args[0], ["git", "-C", str(client), "rev-parse", "HEAD:assets"])
            self.assertEqual(git.call_args_list[1].args[0],
                ["git", "-C", str(client / "assets"), "rev-parse", "--verify", "HEAD^{commit}"])
            dictionary, build_call, promotion = (call.args[0] for call in run.call_args_list)
            candidate = pathlib.Path(dictionary[3])
            self.assertEqual(dictionary[2:], [
                "--output", str(candidate), "--game-assets", str(client / "assets"),
                "--commit", dictionary_commit, "--dictionary-version", "9",
            ])
            self.assertEqual(build_call[2:], ["--publication-root", str(root),
                                            "--dictionary-publication-root", str(candidate)])
            self.assertEqual(promotion[2:], ["--output", str(root), "--reuse-generation",
                                            str(candidate / "dictionaries" / "9"), "--dictionary-version", "9"])
            self.assertTrue(all(call.kwargs["check"] for call in run.call_args_list))
            prior = root / server.DICTIONARY_MANIFEST
            prior.write_text('{"dictionary_version":8}', encoding="utf-8")
            def fail_build(command, *, check):
                if "--publication-root" in command:
                    raise server.subprocess.CalledProcessError(1, command)
                run_publication(command, check=check)

            with patch.object(server, "CLIENT_ROOT", client), patch.object(
                server.subprocess, "check_output", side_effect=[commit, dictionary_commit],
            ), patch.object(server.subprocess, "run", side_effect=fail_build) as failed:
                with self.assertRaises(server.subprocess.CalledProcessError):
                    server.prepare_build(args, root)
                self.assertEqual(failed.call_count, 2)
            self.assertEqual(prior.read_text(encoding="utf-8"), '{"dictionary_version":8}')

    def test_automatic_dictionary_version_preserves_the_previous_generation(self):
        with tempfile.TemporaryDirectory() as folder:
            root = pathlib.Path(folder)
            previous = root / "dictionaries/1" / server.DICTIONARY_MANIFEST
            latest = root / server.DICTIONARY_MANIFEST
            files = [(extension + "/assets_dict.json", b'{"directories":[],"files":{},"hash_groups":{}}') for extension in publish_dictionary.EXTENSIONS]
            with patch.object(publish_dictionary, "dictionary_input", return_value=files):
                publish_dictionary.publish_dictionary(root, root / "fixture", "a" * 40, None)
                original = previous.read_bytes()
                publish_dictionary.publish_dictionary(root, root / "fixture", "a" * 40, None)
                self.assertEqual(latest.read_bytes(), original)
                publish_dictionary.publish_dictionary(root, root / "fixture", "b" * 40, None)
                self.assertEqual(json.loads(latest.read_bytes())["dictionary_version"], 2)
                self.assertEqual(previous.read_bytes(), original)

    def test_repository_packaging_keeps_unrecognized_committed_files(self):
        commit = "a" * 40
        paths = ["dict/" + path for path in managed.DICTIONARY_PATHS] + ["extra/raw", "extra/project.js", "out/tool.json"]
        objects = {f"{index:040x}": path for index, path in enumerate(paths, 1)}
        tree = b"".join(f"100644 blob {oid}\t{path}\0".encode() for oid, path in objects.items())
        plist = b'{"directories":["./assets/effects"],"files":{"tc_ef_pvp_base_low_enemy_parts00 2.plist":[0]},"hash_groups":{}}'

        def git(command):
            operation, *args = command[3:]
            if operation == "rev-parse":
                self.assertEqual(args, ["HEAD:assets"])
                return commit.encode()
            if operation == "ls-tree":
                self.assertEqual(args[-1], commit)
                return tree
            if args[0] == "-e":
                return b""
            self.assertNotEqual(objects[args[-1]], "out/tool.json")
            return {"extra/raw": b"\x00\xff", "dict/plist/assets_dict.json": plist}.get(objects[args[-1]], b'{"directories":[],"files":{},"hash_groups":{}}')

        with patch.object(managed.subprocess, "check_output", side_effect=git):
            source, files, manifest, digests = managed.prepare_repository(
                pathlib.Path("client"), pathlib.Path("assets"), None, None, build.unique_object)
        self.assertEqual(source, {"schema_version": 2, "commit_sha": commit, "release_tag": None})
        self.assertEqual(dict(files)["assets/extra/raw"], b"\x00\xff")
        self.assertIn("assets/extra/project.js", dict(files))
        self.assertNotIn("assets/out/tool.json", dict(files))
        self.assertEqual(dict(files)["assets/dict/plist/assets_dict.json"], plist)
        self.assertIn({"path": "./assets/extra/raw", "kind": "repository_data", "size_bytes": 2,
                       "sha256": hashlib.sha256(b"\x00\xff").hexdigest()}, manifest["files"])
        self.assertEqual(len(digests["files"]), 6)

    def test_dictionary_metadata_and_names_match_the_six_distributed_formats(self):
        with tempfile.TemporaryDirectory() as temporary:
            listing = pathlib.Path(temporary) / "digests.json"
            paths = sorted(managed.DICTIONARY_PATHS)
            digest = hashlib.sha256(b"{}").hexdigest()
            records = [{"path": path, "sha256": digest} for path in paths]
            listing.write_text(json.dumps({"files": records}), encoding="utf-8")
            self.assertEqual(managed.dictionary_digests(listing, build.unique_object),
                             dict.fromkeys(paths, digest))
            listing.write_text(json.dumps({"files": records[:-1]}), encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "all six"):
                managed.dictionary_digests(listing, build.unique_object)
        with self.assertRaisesRegex(ValueError, "Missing dictionary hash groups"):
            managed.validate_dictionary_names(b'{"directories":["./assets"],"files":{"Sample.PNG":[0],"sample.png":[0]},"hash_groups":{}}',
                                              "png/assets_dict.json", build.unique_object)
        raw_plist = b'{"directories":["./assets"],"files":{"tc_ef_pvp_base_low_enemy_parts00 2.plist":[0]," A  B .PLIST":[0]},"hash_groups":{}}'
        self.assertEqual(managed.validate_dictionary_names(raw_plist, "plist/assets_dict.json", build.unique_object)[" a  b .plist"]["path"], " A  B .PLIST")
        self.assertEqual(managed.validate_dictionary_names(b'{"directories":["./assets"],"files":{"Chart.min.js":[0]},"hash_groups":{}}', "js/assets_dict.json", build.unique_object)["chart.min.js"]["path"], "Chart.min.js")
        for name in ("a\tb.plist", "a\nb.plist", "a\u3000b.plist"):
            with self.assertRaisesRegex(ValueError, "ASSET_DICTIONARY_FILENAME_INVALID"):
                managed.validate_dictionary_names(json.dumps({"directories":["./assets"],"files":{name:[0]},"hash_groups":{}}).encode(),
                                                  "plist/assets_dict.json", build.unique_object)

    def test_build_identity_is_embedded_in_html_and_worker_before_hashing(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = pathlib.Path(temporary)
            (root / "index.html").write_text('<meta name="client-build-id" content="">', encoding="utf-8")
            (root / "sw.js").write_bytes(b"const CLIENT_BUILD_ID = 0;")
            (root / "pkg").mkdir()
            wasm = root / "pkg/reorsg_client_bg.wasm"
            wasm.write_bytes(b"\x00asm\x01\x00\x00\x00")
            paths = ["index.html", "sw.js", "pkg/reorsg_client_bg.wasm"]
            files = build.static_file_entries(root, paths)
            identifier = build.embed_build_identity("abc", files, root)
            self.assertEqual(identifier, build.client_build_id("abc"))
            self.assertIn(str(identifier), (root / "index.html").read_text(encoding="utf-8"))
            self.assertIn(str(identifier).encode("ascii"), (root / "sw.js").read_bytes())
            self.assertTrue(wasm.read_bytes().endswith(b"reorsg.client_build_id" + identifier.to_bytes(6, "big")))
            self.assertEqual(files, build.static_file_entries(root, paths))

    def test_scene_collection_generates_index_entries_and_preserves_source_bytes(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = pathlib.Path(temporary)
            source = root / "scenes"
            source.mkdir()
            raw = b'{"scene":"menu/hub/home"}\r\n'
            (source / "menu" / "hub").mkdir(parents=True)
            (source / "menu/hub/home.json").write_bytes(raw)
            self.assertEqual(build.scenes(source, destination=root / "output"),
                             [{"scene_name":"menu/hub/home", "scene_id":int.from_bytes(hashlib.sha256(b"menu/hub/home").digest()[:6], "big"),
                               "path":"./assets/scene/menu/hub/home.json"}])
            self.assertEqual((root / "output/assets/scene/menu/hub/home.json").read_bytes(), raw)

    def test_static_manifest_uses_version_prefix_and_root_relative_paths(self):
        self.assertEqual(build.client_build_id("abc"), 0xba7816bf8f01)
        with self.assertRaises(ValueError):
            build.client_build_id("")
        paths = ["assets/scene/home.json", "assets/scene/scene_downloading.json",
                 "assets/scene/scene_index.json", "assets/scene/title.json"]
        files = [{"path": path, "size_bytes": 0, "sha256": "a" * 64} for path in paths]
        managed_scenes = [{**entry, "path":"./" + entry["path"], "kind":"scene_json"}
                          for entry in files if entry["path"] != build.SCENE_INDEX]
        manifest = build.build_manifest("version-a", 7, "c" * 40, files, {"files":managed_scenes})
        self.assertEqual(manifest["schema_version"], 3)
        self.assertEqual(manifest["client_build_id"], 7)
        self.assertEqual([entry["path"] for entry in manifest["files"]], ["./" + path for path in paths])
        self.assertEqual([entry["kind"] for entry in manifest["files"]],
                         ["scene_json", "scene_json", "scene_index", "scene_json"])
        with tempfile.TemporaryDirectory() as temporary:
            history = pathlib.Path(temporary)
            build.reserve_build_identity(history, "version-a", manifest)
            build.reserve_build_identity(history, "version-a", manifest)
            with self.assertRaisesRegex(ValueError, "another version or content"):
                build.reserve_build_identity(history, "version-b", manifest)
            with self.assertRaisesRegex(ValueError, "another version or content"):
                build.reserve_build_identity(history, "version-a",
                    {**manifest, "game_assets_commit_sha":"d" * 40})

    def test_publication_version_depends_on_all_build_files_and_excludes_dictionaries(self):
        commit = "a" * 40
        wasm = {"path": "pkg/reorsg_client_bg.wasm", "sha256": "b" * 64, "size_bytes": 10}
        digest_list = {"path": "asset_dictionary_sha256.json", "sha256": "c" * 64, "size_bytes": 20}
        managed_file = {"path": "./assets/data/master.csv", "kind": "repository_data",
                        "sha256": "d" * 64, "size_bytes": 30}
        dictionary = {"path": "./assets/dict/png/assets_dict.json", "kind": "asset_dictionary",
                      "sha256": "e" * 64, "size_bytes": 40}
        identify = lambda: build.publication_version(commit, [wasm, digest_list],
                                                      {"files": [managed_file, dictionary]})
        original = identify()
        digest_list["sha256"] = "f" * 64
        dictionary["sha256"] = "f" * 64
        self.assertEqual(identify(), original)
        managed_file["sha256"] = "f" * 64
        self.assertNotEqual(identify(), original)
        managed_file["sha256"] = "d" * 64
        wasm["sha256"] = "f" * 64
        self.assertNotEqual(identify(), original)

    def test_publication_rejects_byte_changes_and_output_collisions(self):
        with tempfile.TemporaryDirectory() as temporary:
            output = pathlib.Path(temporary)
            title = "assets/scene/title.json"
            raw = b'{"synthetic":true}'
            manifest = {"files": [{"path": "./" + title, "size_bytes": len(raw),
                                   "sha256": hashlib.sha256(raw).hexdigest()}]}
            managed.write([(title, raw)], output)
            managed.verify_publication(manifest, output)
            with self.assertRaisesRegex(ValueError, "Conflicting Client and GameAssets"):
                managed.write([(title, raw + b" ")], output)
            self.assertEqual((output / title).read_bytes(), raw)
            (output / title).write_bytes(raw.replace(b"true", b"null"))
            with self.assertRaises(ValueError):
                managed.verify_publication(manifest, output)

    def test_dictionary_publication_respects_the_previous_deployment_outside_the_output(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = pathlib.Path(temporary)
            repo = root / "fixture"
            commit = "a" * 40
            other_commit = "b" * 40
            files = [(extension + "/assets_dict.json", b'{"directories":[],"files":{},"hash_groups":{}}') for extension in publish_dictionary.EXTENSIONS]
            with patch.object(publish_dictionary, "dictionary_input", return_value=files):
                publish_dictionary.publish_dictionary(root / "deployed", repo, commit, 9)
                previous = root / "deployed" / publish_dictionary.MANIFEST
                with self.assertRaisesRegex(ValueError, "cannot decrease"):
                    publish_dictionary.publish_dictionary(root / "older", repo, commit, 8, previous)
                with self.assertRaisesRegex(ValueError, "different manifest"):
                    publish_dictionary.publish_dictionary(root / "conflict", repo, other_commit, 9, previous)
                self.assertFalse((root / "older" / publish_dictionary.MANIFEST).exists())
                self.assertFalse((root / "conflict" / publish_dictionary.MANIFEST).exists())
                publish_dictionary.publish_dictionary(root / "repeat", repo, commit, 9, previous)
                publish_dictionary.publish_dictionary(root / "updated", repo, other_commit, 10, previous)
            self.assertEqual((root / "repeat" / publish_dictionary.MANIFEST).read_bytes(), previous.read_bytes())
            updated = json.loads((root / "updated" / publish_dictionary.MANIFEST).read_bytes())
            self.assertEqual(updated["dictionary_version"], 10)

    def test_reusing_a_fixed_dictionary_preserves_the_raw_generation_without_a_git_checkout(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = pathlib.Path(temporary)
            initial = root / "previous"
            files = [(extension + "/assets_dict.json", b'{"directories":[],"files":{},"hash_groups":{}}') for extension in publish_dictionary.EXTENSIONS]
            with patch.object(publish_dictionary, "dictionary_input", return_value=files):
                publish_dictionary.publish_dictionary(initial, root / "fixture", "a" * 40, 9)
            source = initial / "dictionaries/9"
            published = initial / publish_dictionary.MANIFEST
            raw = published.read_bytes() + b"\n"
            published.write_bytes(raw)
            (source / publish_dictionary.MANIFEST).write_bytes(raw)
            with patch.object(publish_dictionary.subprocess, "check_output",
                              side_effect=AssertionError("A reused generation must not read Git")):
                publish_dictionary.reuse_dictionary(root / "next", source, 9, published)
                (source / "packages/png.zip").write_bytes(b"[]")
                with self.assertRaisesRegex(ValueError, r"packages/png\.zip"):
                    publish_dictionary.reuse_dictionary(root / "corrupt", source, 9, published)
            installed = root / "next"
            self.assertEqual((installed / publish_dictionary.MANIFEST).read_bytes(), raw)
            self.assertEqual((installed / "dictionaries/9" / publish_dictionary.MANIFEST).read_bytes(), raw)
            with zipfile.ZipFile(installed / "dictionaries/9/packages/png.zip") as package:
                self.assertEqual(package.read("png/assets_dict.json"), b'{"directories":[],"files":{},"hash_groups":{}}')
            self.assertFalse((installed / "dictionaries/9/png/assets_dict.json").exists())
            self.assertFalse((root / "corrupt" / publish_dictionary.MANIFEST).exists())

    def test_fixed_build_identity_is_reserved_only_after_candidate_validation(self):
        with tempfile.TemporaryDirectory() as temporary:
            base = pathlib.Path(temporary)
            source, root = base / "input", base / "public"
            inputs = ["bootstrap/index.html", "bootstrap/bootstrap.js", "bootstrap/bootstrap.css", "manifest.webmanifest",
                      "shared/error-log.js", "shared/error-log-event.js", "shared/error-log-export.js",
                      "shared/error-log-storage.js", "shared/asset-import-ui.js", "sw.js", "build-state.js",
                      server.QUEST_RECOVERY_MODULE, "config.cfg"]
            for path in inputs:
                destination = source / path
                destination.parent.mkdir(parents=True, exist_ok=True)
                destination.write_text(path, encoding="utf-8")
            files = build.static_file_entries(source, inputs[:-1])
            document = build.build_manifest("test-version", 7, "a" * 40, files, {"files": []})
            reservations = []
            incomplete = {**document, "files":[entry for entry in document["files"]
                                                 if entry["path"] != "./build-state.js"]}
            with self.assertRaisesRegex(ValueError, r"required publication artifact: build-state\.js"):
                build.publish_build(root, source, incomplete, lambda _: None, reserve_identity=reservations.append)
            incomplete = {**document, "files":[entry for entry in document["files"]
                                                 if entry["path"] != "./" + server.QUEST_RECOVERY_MODULE]}
            with self.assertRaisesRegex(ValueError, r"required publication artifact: data/bootstrap-quest-recovery\.js"):
                build.publish_build(root, source, incomplete, lambda _: None, reserve_identity=reservations.append)
            self.assertEqual(reservations, [])
            self.assertFalse((root / "builds/7").exists())

            def reject(_):
                raise ValueError("invalid publication manifest")

            with self.assertRaisesRegex(ValueError, "invalid publication manifest"):
                build.publish_build(root, source, document, reject, reserve_identity=reservations.append)
            self.assertEqual(reservations, [])
            self.assertFalse((root / "static_manifest.json").exists())
            worker = source / "sw.js"
            original = worker.read_bytes()
            with worker.open("wb") as oversized:
                oversized.truncate(25_000_001)
            with self.assertRaisesRegex(ValueError, r"sw\.js: 25,000,001 bytes"):
                build.publish_build(root, source, document, lambda _: None, reserve_identity=reservations.append)
            self.assertEqual(reservations, [])
            self.assertFalse((root / "static_manifest.json").exists())
            worker.write_bytes(original)
            build.publish_build(root, source, document, lambda _: None, reserve_identity=reservations.append)
            self.assertEqual(reservations, [document])
            self.assertEqual((root / "static_manifest.json").read_bytes(),
                             (root / "builds/7/static_manifest.json").read_bytes())
            self.assertEqual((root / "shared/error-log.js").read_bytes(),
                             (root / "builds/7/shared/error-log.js").read_bytes())
            (source / "bootstrap/bootstrap.js").write_text("new bootstrap", encoding="utf-8")
            (source / "bootstrap/index.html").write_text("new entry page", encoding="utf-8")
            scene_path = "assets/scene/home.json"
            scene = source / scene_path
            scene.parent.mkdir(parents=True)
            scene.write_bytes(b'{"version":2,"scene":"home"}')
            files = build.static_file_entries(source, [*inputs[:-1], scene_path])
            managed = [{**entry, "path":"./" + scene_path, "kind":"scene_json"}
                       for entry in files if entry["path"] == scene_path]
            logical = build.build_manifest("next-version", 8, "a" * 40, files, {"files":managed})
            next_build = {**logical, **build.stage_packages(source, source, logical), "schema_version":4}
            build.publish_build(root, source, next_build, lambda _: None)
            self.assertEqual(json.loads((root / "static_manifest.json").read_bytes()), next_build)
            with zipfile.ZipFile(root / "builds/8" / next_build["packages"][0]["path"]) as package:
                self.assertEqual(package.read(scene_path), scene.read_bytes())
            self.assertEqual((root / "bootstrap.js").read_bytes(), b"new bootstrap")
            self.assertEqual((root / "index.html").read_bytes(), b"new entry page")
            self.assertEqual((root / "builds/7/bootstrap/bootstrap.js").read_bytes(),
                             b"bootstrap/bootstrap.js")

if __name__ == "__main__":
    unittest.main()

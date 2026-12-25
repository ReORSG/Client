"""Serve Client over HTTPS and optionally prepare the local or fixed publication first."""
import argparse
import functools
import hashlib
import http.server
import ipaddress
import json
import os
import pathlib
import re
import shutil
import ssl
import subprocess
import sys
import tempfile
import urllib.parse

from publish_build import BOOTSTRAP_FILES, QUEST_RECOVERY_MODULE, require_separate_publication_root
from managed_assets import DICTIONARY_EXTENSIONS, DICTIONARY_SCHEMA_VERSION, validate_dictionary_size

CLIENT_ROOT = pathlib.Path(__file__).resolve().parent.parent
DEFAULT_PORT = 8443
LOOPBACK_HOST = "127.0.0.1"
PRIVATE_NETWORKS = tuple(ipaddress.IPv4Network(network) for network in
                         ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"))
BUILD_MANIFEST = "static_manifest.json"
DICTIONARY_MANIFEST = "asset_dictionary_manifest.json"
BUILD_DIRECTORY_MARKER = ".reorsg-https-publication"
DEFAULT_PUBLICATION_ROOT = CLIENT_ROOT / "target" / "local-publication"
LOCAL_ARGUMENTS = CLIENT_ROOT / "tools" / "serve_https.local.args"


class PublicationDirectoryConflict(ValueError):
    pass


def dictionary_version_arguments(version):
    if version is None:
        return ["--auto-version"]
    if type(version) is not int or not 1 <= version < 1 << 53:
        raise ValueError("辞書世代には正の安全な整数を指定してください。")
    return ["--dictionary-version", str(version)]


def required_file(root, relative):
    path = root / relative
    if not path.resolve().is_relative_to(root.resolve()) or not path.is_file():
        raise ValueError(f"{relative} が配信フォルダー内に見つかりません。")
    return path


def read_manifest(raw, path):
    try:
        manifest = json.loads(raw)
    except (UnicodeError, ValueError) as error:
        raise ValueError(f"{path} は有効な JSON ではありません。") from error
    if not isinstance(manifest, dict):
        raise ValueError(f"{path} の形式が不正です。")
    return manifest


def verify_manifest_file(root, path, entry, label, *, allow_empty=False):
    if (type(entry.get("size_bytes")) is not int or entry["size_bytes"] < (0 if allow_empty else 1)
            or not isinstance(entry.get("sha256"), str) or not re.fullmatch(r"[a-f0-9]{64}", entry["sha256"])):
        raise ValueError(f"{path} の目録項目が不正です。")
    file = required_file(root, path)
    if file.stat().st_size != entry["size_bytes"]:
        raise ValueError(f"{path} のサイズが{label}の目録と一致しません。")
    digest = hashlib.sha256()
    with file.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    if digest.hexdigest() != entry["sha256"]:
        raise ValueError(f"{path} の SHA-256 が{label}の目録と一致しません。")


def verify_dictionary_files(root, directory, dictionary):
    expected = [f"{extension}/assets_dict.json" for extension in DICTIONARY_EXTENSIONS]
    entries = dictionary.get("files")
    if not isinstance(entries, list) or len(entries) != len(expected):
        raise ValueError(f"{DICTIONARY_MANIFEST} のファイル一覧が不正です。")
    for relative, entry in zip(expected, entries):
        path = f"{directory}/{relative}"
        if not isinstance(entry, dict) or entry.get("path") != relative:
            raise ValueError(f"{path} の目録項目が不正です。")
        validate_dictionary_size(path, entry.get("size_bytes"))
        verify_manifest_file(root, path, entry, "固定辞書")


def verify_manifest_entries(root, directory, files, manifest, label):
    if not isinstance(files, list) or any(not isinstance(entry, dict) for entry in files):
        raise ValueError(f"{manifest} のファイル一覧が不正です。")
    entries = {}
    names = set()
    base = (root / directory).resolve()
    for entry in files:
        path = entry.get("path")
        if not isinstance(path, str) or not path.startswith("./"):
            raise ValueError(f"{manifest} のファイルパスが不正です: {path!r}")
        relative = path[2:]
        hidden_path = any(part.startswith(".") for part in relative.split("/"))
        if (not relative or not all(relative.split("/"))
                or (hidden_path and relative != "assets/.gitignore")
                or "\\" in relative or ":" in relative or relative.lower() in names
                or not (base / relative).resolve().is_relative_to(base)):
            raise ValueError(f"{manifest} のファイルパスが不正です: {path!r}")
        names.add(relative.lower())
        entries[relative] = entry
        path = f"{directory}/{relative}" if directory else relative
        verify_manifest_file(root, path, entry, label, allow_empty=True)
    return entries


def verify_fixed_distribution(root, latest, raw):
    build_id = latest.get("client_build_id")
    if type(build_id) is not int or not 1 <= build_id < 1 << 48:
        raise ValueError(f"{BUILD_MANIFEST} の Client Build ID が不正です。")
    build = f"builds/{build_id}"
    if required_file(root, f"{build}/{BUILD_MANIFEST}").read_bytes() != raw:
        raise ValueError(f"{BUILD_MANIFEST} が固定 Build の目録と一致しません。")
    verify_build_entry(required_file(root, f"{build}/index.html"), build_id)
    required_file(root, "config.cfg")
    if latest.get("schema_version") == 4:
        from distribution_packages import expand_packages
        expand_packages(root / build, latest)
    direct = [entry for entry in latest.get("files", []) if not entry.get("package")]
    entries = verify_manifest_entries(root, build, direct, BUILD_MANIFEST, "固定 Build")
    for path in ("index.html", "sw.js", "build-state.js", QUEST_RECOVERY_MODULE, *BOOTSTRAP_FILES.values()):
        if path not in entries:
            raise ValueError(f"{build}/{path} が固定 Build の目録にありません。")
    dictionary_file = required_file(root, DICTIONARY_MANIFEST)
    validate_dictionary_size(DICTIONARY_MANIFEST, dictionary_file.stat().st_size)
    dictionary_bytes = dictionary_file.read_bytes()
    dictionary = read_manifest(dictionary_bytes, DICTIONARY_MANIFEST)
    version = dictionary.get("dictionary_version")
    if dictionary.get("schema_version") not in (1, 2) or type(version) is not int or not 1 <= version < 1 << 53:
        raise ValueError(f"{DICTIONARY_MANIFEST} の辞書世代が不正です。")
    schemas = latest.get("supported_dictionary_schema_versions")
    dictionary_schema = dictionary.get("dictionary_schema_version")
    if (type(dictionary_schema) is not int or dictionary_schema != DICTIONARY_SCHEMA_VERSION
            or not isinstance(schemas, list) or dictionary_schema not in schemas):
        raise ValueError("Build が使用中の辞書 Schema に対応していません。")
    directory = f"dictionaries/{version}"
    if required_file(root, f"{directory}/{DICTIONARY_MANIFEST}").read_bytes() != dictionary_bytes:
        raise ValueError(f"{DICTIONARY_MANIFEST} が固定辞書世代の目録と一致しません。")
    if dictionary.get("schema_version") == 2:
        from distribution_packages import expand_packages
        expand_packages(root / directory, dictionary)
    else:
        verify_dictionary_files(root, directory, dictionary)
    return build_id, version


def verify_build_entry(index, build_id):
    marker = re.search(r'<meta name="client-build-id" content="([1-9][0-9]*)">', index.read_text(encoding="utf-8"))
    if not marker:
        raise ValueError(f"{index.name} に Client Build ID がありません。")
    if marker.group(1) != str(build_id):
        raise ValueError(f"{index.name} の Client Build ID が配布目録と一致しません。")


def required_distribution_manifest(root):
    raw = required_file(root, BUILD_MANIFEST).read_bytes()
    manifest = read_manifest(raw, BUILD_MANIFEST)
    if type(manifest.get("schema_version")) is not int or manifest["schema_version"] not in (3, 4):
        raise ValueError(f"{BUILD_MANIFEST} の固定 Build Schema を確認できません。")
    return verify_fixed_distribution(root, manifest, raw)


def verify_client_compatibility(root):
    environment = os.environ.copy()
    environment["REORSG_TEST_PUBLICATION_ROOT"] = str(root)
    subprocess.run([
        "cargo", "test", "--offline", "--locked", "--all-targets", "--all-features",
    ], cwd=CLIENT_ROOT, env=environment, check=True)
    subprocess.run([
        "cargo", "test", "--offline", "--locked", "--manifest-path", "GameLogic/Cargo.toml",
    ], cwd=CLIENT_ROOT, check=True)


def resolve_binding(mode, host=None, lan_network=None):
    if mode == "local":
        if host not in (None, LOOPBACK_HOST) or lan_network is not None:
            raise ValueError("このPCだけでテストする場合は、--host と --lan-network を省略してください。")
        return LOOPBACK_HOST, ipaddress.IPv4Network("127.0.0.1/32")
    if mode != "lan" or host is None or lan_network is None:
        raise ValueError("同じネットワークの端末でテストするには、--host と --lan-network が必要です。")
    try:
        address = ipaddress.IPv4Address(host)
        network = ipaddress.IPv4Network(lan_network, strict=True)
    except ValueError as error:
        raise ValueError("PCのIPv4アドレスと接続を許可する範囲を確認してください。入力例は 192.168.0.7 と 192.168.0.0/24 です。") from error
    if not any(network.subnet_of(private) for private in PRIVATE_NETWORKS):
        raise ValueError("接続を許可する範囲には、家庭内などで使うプライベートIPv4アドレスの範囲を指定してください。")
    if address not in network or address in (network.network_address, network.broadcast_address):
        raise ValueError("接続を許可する範囲に含まれる、このPCのIPv4アドレスを --host に指定してください。")
    return str(address), network


def nic_ipv4_addresses():
    if sys.platform == "win32":
        command = ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command",
                   "$ErrorActionPreference = 'Stop'; [Console]::OutputEncoding = [Text.Encoding]::UTF8; "
                   "ConvertTo-Json -InputObject @(Get-NetIPInterface -AddressFamily IPv4 -ConnectionState Connected | "
                   "ForEach-Object { Get-NetIPAddress -InterfaceIndex $_.InterfaceIndex -AddressFamily IPv4 "
                   "-AddressState Preferred } | Select-Object InterfaceAlias, IPAddress, PrefixLength) -Compress"]
        rows = json.loads(subprocess.check_output(command, encoding="utf-8-sig"))
        return [(row["InterfaceAlias"], row["IPAddress"], row["PrefixLength"]) for row in rows]
    if sys.platform == "darwin":
        output = subprocess.check_output(["ifconfig", "-u"], text=True)
        rows = []
        interface = ""
        for line in output.splitlines():
            if line and not line[0].isspace():
                interface = line.split(":", 1)[0]
            match = re.match(r"\s+inet (\S+) netmask (0x[\da-fA-F]+)", line)
            if match:
                mask = ipaddress.IPv4Address(int(match[2], 16))
                rows.append((interface, match[1], str(mask)))
        return rows
    rows = json.loads(subprocess.check_output(["ip", "-j", "-4", "address", "show", "up"], encoding="utf-8"))
    return [(row["ifname"], address["local"], address["prefixlen"])
            for row in rows for address in row.get("addr_info", [])]


def select_lan_binding(lan_network):
    if not sys.stdin.isatty():
        raise ValueError("非対話でLAN配信する場合は --host と --lan-network を指定してください。")
    try:
        addresses = nic_ipv4_addresses()
    except (OSError, subprocess.SubprocessError, ValueError) as error:
        raise ValueError("NICのIPv4アドレスを取得できません。--host と --lan-network を指定してください。") from error
    candidates = {}
    for interface, address, prefix in addresses:
        try:
            network = lan_network if lan_network is not None else ipaddress.IPv4Interface((address, prefix)).network
            binding = resolve_binding("lan", address, network)
        except ValueError:
            continue
        candidates.setdefault(binding, interface)
    if not candidates:
        raise ValueError("LAN配信に使えるプライベートIPv4アドレスが見つかりません。NICと --lan-network を確認してください。")
    print("LAN配信に使用するIPアドレスを選択してください。", file=sys.stderr)
    for index, ((address, network), interface) in enumerate(candidates.items(), start=1):
        print(f"  {index}. {address} ({interface}, 接続許可範囲: {network})", file=sys.stderr)
    while True:
        try:
            print("番号 (qで終了): ", end="", file=sys.stderr, flush=True)
            choice = input().strip()
        except (EOFError, KeyboardInterrupt):
            choice = "q"
        if choice.lower() == "q":
            raise ValueError("LAN配信を中止しました。")
        try:
            index = int(choice)
        except ValueError:
            index = 0
        if 1 <= index <= len(candidates):
            return list(candidates)[index - 1]
        print("表示された番号を入力してください。", file=sys.stderr)


class LocalNetworkServer(http.server.ThreadingHTTPServer):
    def __init__(self, address, handler, allowed_network):
        self.allowed_network = allowed_network
        super().__init__(address, handler)

    def verify_request(self, request, client_address):
        return ipaddress.IPv4Address(client_address[0]) in self.allowed_network


class Handler(http.server.SimpleHTTPRequestHandler):
    extensions_map = {**http.server.SimpleHTTPRequestHandler.extensions_map,
                      ".wasm": "application/wasm", ".js": "text/javascript", ".mjs": "text/javascript"}

    def __init__(self, *args, distribution, **kwargs):
        build, dictionary = distribution
        # Keep the root URLs on the verified generations for the lifetime of this server.
        self.publication_paths = {"/" + path: f"/builds/{build}/{artifact}"
                                  for path, artifact in BOOTSTRAP_FILES.items()}
        self.publication_paths.update({"/" + path: f"/builds/{build}/{path}"
                                       for path in ("sw.js", "build-state.js", BUILD_MANIFEST)})
        self.publication_paths["/"] = self.publication_paths["/index.html"]
        self.publication_paths["/" + DICTIONARY_MANIFEST] = f"/dictionaries/{dictionary}/{DICTIONARY_MANIFEST}"
        super().__init__(*args, **kwargs)

    def translate_path(self, path):
        url_path = urllib.parse.urlsplit(path).path
        return super().translate_path(self.publication_paths.get(url_path, path))
    error_message_format = """<!doctype html>
<html lang="ja">
<head><meta charset="utf-8"><title>テスト配信のエラー</title></head>
<body>
<h1>テスト配信のエラー</h1>
<p>ページやファイルを取得できませんでした。アドレスと配信内容を確認してください。</p>
<p>エラーコード：HTTPS_HTTP_%(code)d</p>
</body>
</html>
"""

    def allowed(self):
        path = urllib.parse.unquote(urllib.parse.urlsplit(self.path).path)
        parts = pathlib.PurePosixPath(path).parts
        # GameAssets is published in full, including this file at the fixed Build path.
        fixed_gitignore = re.fullmatch(r"/builds/[1-9][0-9]{0,14}/assets/\.gitignore", path)
        if any(part.startswith(".") for part in parts) and not fixed_gitignore:
            return False
        target = pathlib.Path(self.translate_path(self.path)).resolve()
        root = pathlib.Path(self.directory).resolve()
        try:
            target.relative_to(root)
        except ValueError:
            return False
        return target.suffix.lower() not in {".key", ".crt", ".pem", ".pfx", ".p12"}

    def do_GET(self):
        if not self.allowed():
            self.send_error(404)
            return
        super().do_GET()

    def do_HEAD(self):
        if not self.allowed():
            self.send_error(404)
            return
        super().do_HEAD()

    def list_directory(self, path):
        self.send_error(404)
        return None

    def end_headers(self):
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Service-Worker-Allowed", "/")
        self.send_header("Content-Security-Policy",
                         "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; "
                         "style-src 'self'; img-src 'self' blob:; "
                         "connect-src 'self'; "
                         "worker-src 'self'; object-src 'none'; "
                         "base-uri 'none'; frame-ancestors 'none'")
        super().end_headers()


def report_startup_error(code, message, error):
    details = [type(error).__name__]
    for field in ("winerror", "errno", "reason"):
        value = getattr(error, field, None)
        if value is not None:
            details.append(f"{field}={value}")
    print(message, file=sys.stderr)
    print(f"エラーコード：{code}", file=sys.stderr)
    print("詳細：" + ", ".join(details), file=sys.stderr)


def prepare_build(args, root):
    command = [sys.executable, str(CLIENT_ROOT / "tools" / "build.py")]
    for name in ("client_version", "character_fallback", "scenes", "api_config", "game_assets_config",
                 "game_assets_manifest", "managed_assets_root", "dictionary_digests"):
        value = getattr(args, name)
        if value is not None:
            command.extend(["--" + name.replace("_", "-"), str(value)])
    version_options = dictionary_version_arguments(args.dictionary_version)
    repository = (args.managed_assets_root or CLIENT_ROOT / "assets").resolve()
    commit = subprocess.check_output(
        ["git", "-C", str(CLIENT_ROOT), "rev-parse", "HEAD:assets"], text=True,
    ).strip()
    dictionary_commit = subprocess.check_output(
        ["git", "-C", str(repository), "rev-parse", "--verify", "HEAD^{commit}"], text=True,
    ).strip()
    print(f"GameAssets Build source: {commit}", file=sys.stderr)
    print(f"GameAssets dictionary source: {dictionary_commit}", file=sys.stderr)
    publisher = [sys.executable, str(CLIENT_ROOT / "tools" / "publish_dictionary.py")]
    root.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="reorsg-https-dictionary-", dir=root.parent) as folder:
        candidate = pathlib.Path(folder)
        current_manifest = root / DICTIONARY_MANIFEST
        candidate_manifest = candidate / DICTIONARY_MANIFEST
        if current_manifest.is_file():
            shutil.copyfile(current_manifest, candidate_manifest)
        subprocess.run([*publisher, "--output", str(candidate), "--game-assets", str(repository),
                        "--commit", dictionary_commit, *version_options], check=True)
        version = read_manifest(candidate_manifest.read_bytes(), DICTIONARY_MANIFEST)["dictionary_version"]
        generation = candidate / "dictionaries" / str(version)
        subprocess.run([*command, "--publication-root", str(root),
                        "--dictionary-publication-root", str(candidate)], check=True)
        subprocess.run([*publisher, "--output", str(root), "--reuse-generation", str(generation),
                        "--dictionary-version", str(version)], check=True)


def prepare_build_destination(args, root):
    require_separate_publication_root(root, CLIENT_ROOT, args.managed_assets_root or CLIENT_ROOT / "assets")
    dictionary_version_arguments(args.dictionary_version)
    marker = root / BUILD_DIRECTORY_MARKER
    owned = marker.is_file() and not marker.is_symlink()
    if root.exists() and (not root.is_dir() or (
            not owned and not (root / DICTIONARY_MANIFEST).is_file() and any(root.iterdir()))):
        raise PublicationDirectoryConflict(f"空のフォルダーか既存の固定世代の公開フォルダーを指定してください。対象: {root}")
    if not owned:
        root.mkdir(parents=True, exist_ok=True)
        # Record ownership before any build step can leave a partial publication.
        marker.touch(exist_ok=False)


def prepare_publication_root(args):
    if args.directory is not None:
        root = args.directory.resolve()
        if root == CLIENT_ROOT or root in CLIENT_ROOT.parents:
            raise ValueError("Clientや親フォルダーを配信先に指定できません。")
        if args.build:
            prepare_build_destination(args, root)
        return root
    root = DEFAULT_PUBLICATION_ROOT
    suffix = 0
    while True:
        candidate = root if suffix == 0 else root.with_name(f"{root.name}-{suffix}")
        try:
            if candidate.is_symlink():
                raise PublicationDirectoryConflict(str(candidate))
            if args.build:
                prepare_build_destination(args, candidate.resolve())
            elif candidate.exists() and not (candidate / DICTIONARY_MANIFEST).is_file():
                raise PublicationDirectoryConflict(str(candidate))
        except PublicationDirectoryConflict:
            suffix += 1
            continue
        if suffix:
            print(f"既定の公開先が使用中のため、テスト配信には {candidate} を使用します。", file=sys.stderr)
        return candidate.resolve()


def main():
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog="""Examples (replace 192.168.0.10 with this PC's LAN IPv4 address):
  python tools/serve_https.py
  python tools/serve_https.py --mode lan
  python tools/serve_https.py --build --directory ../test-publication --dictionary-version 1
  python tools/serve_https.py --build --mode lan --host 192.168.0.10 --lan-network 192.168.0.0/24 --cert C:/certs/server.crt --key C:/certs/server.key

Other devices open https://192.168.0.10:8443/.
--host is the server address; --lan-network is the allowed client subnet.
Use a certificate valid for that address and trusted by each client device.
Allow inbound TCP on the selected port through the host firewall for that subnet.
""")
    parser.add_argument("--mode", choices=("local", "lan"), default="local",
                        help="local: development machine only; lan: selected private subnet")
    parser.add_argument("--host", help="Development machine IPv4 address; omit to select a NIC address interactively")
    parser.add_argument("--lan-network", help="Allowed client subnet; defaults to the selected NIC subnet during interactive selection")
    parser.add_argument("--port", type=int, default=DEFAULT_PORT)
    parser.add_argument("--build", action="store_true", help="Build a fixed publication before serving (default)")
    parser.add_argument("--no-build", action="store_false", dest="build",
                        help="Serve an existing fixed publication without rebuilding")
    parser.set_defaults(build=True)
    parser.add_argument("--scenes", type=pathlib.Path, help="Scene input directory passed to --build")
    parser.add_argument("--api-config", type=pathlib.Path, help="API configuration passed to --build")
    parser.add_argument("--client-version", help="Immutable Client version forwarded to --build")
    parser.add_argument("--dictionary-version", type=int,
                        help="Dictionary version for a fixed build (default: automatically increment when the manifest changes)")
    parser.add_argument("--character-fallback", type=pathlib.Path,
                        help="Explicit redistributable character PNG forwarded to --build")
    parser.add_argument("--dictionary-digests", type=pathlib.Path, help="Dictionary SHA-256 list forwarded to --build")
    parser.add_argument("--game-assets-config", type=pathlib.Path,
                        help="GameAssets distribution configuration passed to --build")
    parser.add_argument("--game-assets-manifest", type=pathlib.Path,
                        help="GameAssets kind classification manifest passed to --build")
    parser.add_argument("--managed-assets-root", type=pathlib.Path,
                        help="Local GameAssets checkout. Build data uses the Client pin; the dictionary uses this checkout's HEAD.")
    parser.add_argument("--directory", type=pathlib.Path,
                        help="Publication root (default: Client/target/local-publication or a free sibling)")
    parser.add_argument("--cert", type=pathlib.Path,
                        help="Server certificate (local: .env/dev-local/server.crt; LAN: .env/server.crt)")
    parser.add_argument("--key", type=pathlib.Path,
                        help="Server key (local: .env/dev-local/server.key; LAN: .env/server.key)")
    try:
        saved = LOCAL_ARGUMENTS.read_text(encoding="utf-8-sig").splitlines()
    except FileNotFoundError:
        saved = []
    except (OSError, UnicodeError) as error:
        parser.error(f"[HTTPS_LOCAL_ARGUMENTS_INVALID] {error}")
    defaults = [line.strip() for line in saved if line.strip() and not line.lstrip().startswith("#")]
    args = parser.parse_args([*defaults, *sys.argv[1:]])
    certificate_directory = CLIENT_ROOT / ".env"
    if args.mode == "local":
        certificate_directory /= "dev-local"
    args.cert = args.cert or certificate_directory / "server.crt"
    args.key = args.key or certificate_directory / "server.key"
    try:
        if args.mode == "lan":
            if args.host is None:
                args.host = os.environ.get("REORSG_LAN_HOST") or None
            if args.lan_network is None:
                args.lan_network = os.environ.get("REORSG_LAN_NETWORK") or None
        if args.mode == "lan" and args.host is None:
            host, allowed_network = select_lan_binding(args.lan_network)
        else:
            host, allowed_network = resolve_binding(args.mode, args.host, args.lan_network)
    except ValueError as error:
        parser.error(f"[HTTPS_BINDING_INVALID] {error}")
    if args.dictionary_version is not None and not args.build:
        parser.error("[HTTPS_DICTIONARY_VERSION_UNUSED] --dictionary-version は --build と併用してください。")
    try:
        root = prepare_publication_root(args)
    except ValueError as error:
        parser.error(f"[HTTPS_BUILD_DIRECTORY_CONFLICT] {error}")
    except OSError as error:
        report_startup_error("HTTPS_BUILD_DIRECTORY_CHECK_FAILED",
                             "配信先と素材入力のパスを安全に照合できませんでした。", error)
        return 1
    if args.build:
        print("Building Client before HTTPS startup...", file=sys.stderr)
        try:
            prepare_build(args, root)
        except (OSError, ValueError, subprocess.CalledProcessError) as error:
            print("テスト用ファイルを作成できなかったため、配信を開始できませんでした。\n"
                  "エラーコード：HTTPS_BUILD_FAILED", file=sys.stderr)
            if isinstance(error, ValueError):
                print(str(error), file=sys.stderr)
            return 1
    if not root.is_dir():
        parser.error("[HTTPS_DIRECTORY_INVALID] 指定したフォルダーは配信できません。ビルド済みの出力フォルダーを指定してください。")
    try:
        manifest = required_distribution_manifest(root)
    except (OSError, ValueError) as error:
        report_startup_error("HTTPS_DISTRIBUTION_INCOMPLETE",
                             "配信に必要な固定Buildと辞書を確認できませんでした。", error)
        print(f"配信フォルダー：{root}", file=sys.stderr)
        if isinstance(error, ValueError):
            print(str(error), file=sys.stderr)
        if not args.build:
            print("このフォルダーへビルドするには --no-build を外してください。"
                  "別のビルド済み配布物を使う場合は、その配信ルートを --directory で指定してください。",
                  file=sys.stderr)
        return 1
    print("Running Client and GameLogic tests, including published Scene dictionary validation...", file=sys.stderr)
    try:
        verify_client_compatibility(root)
    except (OSError, subprocess.CalledProcessError) as error:
        report_startup_error("HTTPS_CLIENT_VALIDATION_FAILED",
                             "Client・GameLogicのテストまたは公開素材の検証に失敗したため、HTTPS配信を開始できません。", error)
        if isinstance(error, subprocess.CalledProcessError):
            print(f"Rustテスト終了コード：{error.returncode}", file=sys.stderr)
        return 1
    for secret in (args.cert.resolve(), args.key.resolve()):
        if secret == root or root in secret.parents:
            parser.error("[HTTPS_CERTIFICATE_LOCATION_INVALID] 証明書と秘密鍵は配信フォルダーの外に置いてください。")
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.minimum_version = ssl.TLSVersion.TLSv1_2
    try:
        # The TLS library reads the server pair; the local CA private key is never needed.
        context.load_cert_chain(str(args.cert), str(args.key))
    except OSError as error:
        report_startup_error("HTTPS_CERTIFICATE_LOAD_FAILED",
                             "証明書と秘密鍵を読み込めませんでした。ファイルの場所と組み合わせを確認してください。", error)
        return 1
    handler = functools.partial(Handler, directory=str(root), distribution=manifest)
    try:
        server = LocalNetworkServer((host, args.port), handler, allowed_network)
    except OSError as error:
        report_startup_error("HTTPS_LISTEN_FAILED",
                             f"{host}:{args.port} で配信を開始できませんでした。PCのIPアドレスと、ポートが使用中でないかを確認してください。", error)
        return 1
    try:
        server.socket = context.wrap_socket(server.socket, server_side=True)
    except OSError as error:
        server.server_close()
        report_startup_error("HTTPS_TLS_SETUP_FAILED", "HTTPSで接続を受け付ける準備ができませんでした。", error)
        return 1
    print(f"HTTPS ({args.mode}): https://{host}:{args.port}/", file=sys.stderr)
    print(f"Allowed client subnet: {allowed_network}", file=sys.stderr)
    print(f"Serving built files from: {root}", file=sys.stderr)
    print(f"Distribution manifest: builds/{manifest[0]}/{BUILD_MANIFEST}", file=sys.stderr)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
    return 0

if __name__ == "__main__":
    sys.exit(main())

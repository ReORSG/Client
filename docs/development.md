# 開発・検証・配布

## 前提

- Rust、`wasm32-unknown-unknown`ターゲット、Node.js、Python 3を使用する。
- [GameLogic・SceneLogic・vgmstream・GameAssets](../.gitmodules)はサブモジュール。GameAssetsは`assets/`に配置し、それぞれgitlinkが指すcommitを用意する。
- wasm-bindgen CLIは[Cargo.lock](../Cargo.lock)の`wasm-bindgen`と同じバージョンを使う。
- 以下のコマンドはリポジトリルートで実行する。offlineコマンドは未取得の依存をダウンロードしないため、不足時は失敗する。

## 検証

```sh
cargo test --offline --locked --all-targets --all-features
cargo build --offline --locked
cargo clippy --offline --locked --all-targets --all-features -- -D warnings
cargo fmt --check
```

WASMの共有契約とJavaScriptの接続層テストは、CIと同じコマンドで実行する。

```sh
npm test
```

このコマンドはテスト用WASMをオフラインで再ビルドし、共有契約FixtureとJavaScriptスイートを実行する。個別のJavaScriptテストを再実行する場合も、先に `npm run pretest` で現在のソースからWASMを生成し、`node --experimental-global-webcrypto --test <テストファイル>` で実行する。

起動・保存を再確認するときは、`error-log.test.mjs` の検証済み復旧データでの起動と、`offline-storage.test.mjs` のチェックポイント保存・カタログ再開の各ケース名と結果を確認する。

実機受入では、同じ検証済み配布候補で初回準備を済ませ、通信を遮断してPWAを再起動した後、クエストとストーリーを続けて操作する。

CIでの検査・キャッシュ・WASMサイズ制限は[workflow](../.github/workflows/wasm-size.yml)を参照。

## Clientのコード配置

| ディレクトリ | 担当 |
| --- | --- |
| `web/distribution/build/` | 固定Buildの取得、試験起動、切替、起動確認 |
| `web/distribution/` | 配布目録、ファイル検証、キャッシュの確定と復旧 |
| `web/game-data/` | 独立辞書、ゲームデータ、管理対象素材の取得・検証・修復 |
| `web/startup/`、`web/settings/` | 起動時の素材準備、復旧画面、設定 |
| `web/storage/` | IndexedDB・OPFS、排他制御、復旧記録、利用者操作による削除 |
| `web/asset-import/` | 利用者素材の取込、入力、配置、復旧。`legacy/` は既存テスト用で配布対象外 |
| `web/data/` | Bootstrap・Service Workerが固定URLで参照する入口と配布パッケージWorker |
| `web/economy/` | 常設ガチャ、所持一覧、確定結果照会の画面と保存の接続 |
| `web/quest/admission/`、`battle/`、`results/` | Quest入場、戦闘表示・入力、結果・再開の各ブラウザー接続 |
| `web/quest/party/`、`display-settings/` | 編成と表示モデル設定の編集・保存 |
| `web/quest/navigation/`、`storage/` | オフラインのホーム画面と遷移、Questの排他・チェックポイント・報酬保存 |
| `web/scene/`、`web/graphics/` | Sceneの準備・遷移、入力、描画ノードの組み立てとブラウザー描画 |
| `src/assets/catalog/` | 検証済みGameAssetsからのQuest入力、表示モデル設定、ガチャ、経済データの提供 |
| `src/assets/`、`src/quest/`、`src/presentation/`、`src/audio/` | 配布データ検証、ゲーム・経済状態、描画計算、音声ロジック |
| `src/platform/` | RustロジックをWebAssemblyから呼び出す境界 |

JavaScriptはDOM、Canvas、WebGL、Web Audio、Service Worker、IndexedDB・OPFSとWASMの接続を担当する。音量設定の読み取りは通常WASMで検証し、WASMを初期化できない起動復旧画面でも既存設定を表示できるよう、未初期化時のみブラウザー側で検証する。

Sceneの素材選定、スプライト状態、座標変換はRustで計算する。Quest描画では固定の編成とレイアウトをWASMに保持し、フレームごとの行列は従来の数値結果を保つJSON形式、透過率は `Float64Array` で渡す。チェックポイントの中断記録はRustで生成・検証し、ブラウザー側がOPFSへの書き込みと読戻しを実行する。

## 配布ビルド

Scene入力はGameAssetsサブモジュールの`assets/scene/`を使う。取得にはGameAssetsへのアクセス権が必要。

```sh
git submodule update --init -- assets
python tools/serve_https.py --build --mode local
```

HTTPSで認証できず、GitHubのSSH認証を設定済みの場合は、一度の取得だけをSSHへ切り替えられる。`.gitmodules`のURLは変更しない。

```sh
git -c "url.git@github.com:.insteadOf=https://github.com/" submodule update --init -- assets
```

`assets/`直下にGameAssetsの`scene/`・`data/`・`dict/`・`quest/`がある。固定コミットの管理データを配布し、辞書は独立した世代へ出力する。`scene_index.json`はBuildの`assets/scene/`へ生成する。

WASM検証CIはGameLogic・SceneLogic・vgmstreamを取得する。GameAssetsの取得権限は配布ビルド環境で用意する。

SceneLogicは `git submodule update --init -- SceneLogic` で初期化する。固定コミットの変更後にも同じコマンドで同期する。固定先を変更する際はToolsのSceneLogicと揃える。

Client の操作確認は iPhone・iPad（Safari 16.4 以降）と Android スマートフォン・タブレット（Chrome 120 以降）のタッチ操作で行う。通常ブラウザーとホーム画面から起動した PWA を確認する。PC 上の自動試験は座標変換・入力取消などの回帰検証に使い、実機結果は別に記録する。 [対象環境](../../Specifications/design/client/web_application.md)

[tools/build.py](../tools/build.py)を直接実行する場合は、独立辞書を先に同じ公開先へ出力する。固定BuildのWASM、Webファイル、LICENSE、管理データは配布目録で管理する。

```sh
python tools/publish_dictionary.py --output /path/to/publication --commit <固定GameAssetsの40桁SHA> --dictionary-version 1
python tools/build.py --publication-root /path/to/publication
```

静的ホスティングで配信できるのは、生成と検証が完了した成果物だけ。作業用ディレクトリは配信中のドキュメントルートと分け、固定Build・独立辞書が揃ってから成果物全体を一括でデプロイする。生成中はルートの起動ファイルが順次更新されるため、作業用ディレクトリの直接配信はサポート対象外。

ローカルHTTPSは起動時に検証したBuild・辞書の固定世代を配信する。新しい世代に切り替える場合はサーバーを再起動する。

`--scenes`にはScene JSON群のディレクトリを指定する。省略時は`assets/scene`を使用する。開始Sceneは`title`固定で、`title.json`と本文の`scene: "title"`・`version: 2`を必須検証する。`--entry`による起動先変更はできない。API設定とGameAssets設定は、それぞれ`--api-config`、`--game-assets-config`で指定できる。入力検証や配布ビルドの成功は、ゲーム全体の実装完了を意味しない。

管理データを含めるビルドでは、`--game-assets-config <固定Release設定JSON>`と`--game-assets-manifest <対応する期待値目録JSON>`を併せて指定する。設定は`game_assets_source.json`として配布マニフェストへ含める。入力ルートは`--managed-assets-root`（既定`assets`）、Sceneは`--scenes`を使う。列挙されたファイルのHash・Sizeが全件一致した場合だけコピーし、未列挙の素材は同梱しない。目録と設定が同じReleaseに属すること、入力の配布権限、実ReleaseのCORSは別途配備環境で確認する。設定形式の正本は[Loader設計](../../Specifications/design/programming/client/game_assets_loader.md)。HTTPSサーバーの`--build`にも同じ引数を渡せる。

## HTTPSでの確認

[tools/serve_https.py](../tools/serve_https.py)は既定で `target/local-publication/` の固定Buildと独立辞書を配信する。証明書と秘密鍵は配信ディレクトリの外へ用意する。辞書世代は初回が1で、辞書目録が変わったときは自動で番号を1つ進める。番号を明示する場合、新しい目録には `--dictionary-version` に既存より大きな番号を指定する。

```sh
python tools/serve_https.py --build --mode local --cert /path/to/server.crt --key /path/to/server.key
```

### 192.168.0.0/24の端末から開く

PC内でのテストは `python tools/serve_https.py` で起動する。既定の公開先 `target/local-publication/` に別用途のファイルがある場合は、そのフォルダーを保全し、`target/local-publication-1/` から順に利用可能な公開先を選ぶ。`--directory` で明示した公開先には従来の競合チェックを適用する。

LANや独自の証明書などの設定を繰り返し使う場合は、ローカルの `tools/serve_https.local.args` に引数を1行ずつ記載できる。空行と `#` で始まる行は無視し、同じオプションをコマンドラインで指定するとそちらを優先する。

```text
--mode=lan
--host=192.168.0.10
--lan-network=192.168.0.0/24
```

`tools/serve_https_local.*`と`tools/serve_https_lan.*`は、起動前にScene入力から配布ビルドを実行する。ビルドに失敗した場合は配信を開始しない。`tools/serve_https.py`を直接実行した場合も既定で起動前にビルドする。既にビルド済みの出力だけを使うときは`--no-build`を指定する。Scene入力・配布設定は`--scenes`・`--api-config`・`--game-assets-config`で指定できる。起動先は`title`固定。

対話端末で `python tools/serve_https.py --mode lan` を実行すると、接続中のNICからプライベートIPv4アドレスと接続許可範囲を表示する。番号で使用するアドレスを選ぶ。既定の許可範囲はそのIPが属する `/24`。範囲だけを変更するには `--lan-network=/23` のようにプレフィックス長を指定する。完全なCIDR（例 `192.168.0.0/23`）を指定すると、その範囲内にある候補だけを表示する。

選択なしで起動する場合は、実際のPCのアドレスを `--host` に指定する。許可範囲を変更する場合は `--lan-network` も指定する。

```powershell
python tools/serve_https.py --build --mode lan --host 192.168.0.10 --lan-network 192.168.0.0/24 --cert C:\certs\server.crt --key C:\certs\server.key
```

同じLANの端末で`https://192.168.0.10:8443/`を開く。証明書にはアクセス先IPに対応するSANが必要で、各接続端末で信頼されているものを使用する。証明書・秘密鍵は `target/local-publication/` などの配信ディレクトリの外へ置く。Windows Firewallで、指定した接続元範囲からTCP 8443への受信を許可する。ポートは`--port`で変更できる。

`--directory` は固定Buildと独立辞書の公開先を変更する引数で、省略時は `target/local-publication/` を使う。素材入力の変更には `--managed-assets-root` を使う。テスト配布の辞書は、この GameAssets チェックアウトの現在のコミット（`HEAD`）から発行する。Scene などの Build データには Client が固定した GameAssets コミットを使う。ビルド開始時のログに両方のコミットを表示する。サーバー起動時にも配信元と接続先URLを表示する。Scene の静的検証は開発ツールの正式出力工程で行う。Client の配布工程では原本を収録し、Scene Index を生成する。

Windowsの [tools/serve_https_lan.bat](../tools/serve_https_lan.bat) と [tools/serve_https_lan.sh](../tools/serve_https_lan.sh) からも同じ選択画面を使える。環境変数の `REORSG_LAN_HOST` と `REORSG_LAN_NETWORK` は引数やローカル引数ファイルで指定していない項目の既定値になる。

```powershell
$env:REORSG_LAN_HOST = "192.168.0.10"
$env:REORSG_LAN_NETWORK = "192.168.0.0/24"
.\tools\serve_https_lan.bat --cert C:\certs\server.crt --key C:\certs\server.key
```

証明書引数を省略した場合の既定値は、localが`.env/dev-local/server.crt`・`server.key`、lanが`.env/server.crt`・`server.key`。秘密鍵や認証情報をcommitしない。引数一覧と起動例は`python tools/serve_https.py --help`でも確認できる。

### Sceneを置いても「未設定」と表示される場合

`assets/scene/`はビルドの入力元であり、ブラウザーは配布済みの`runtime_config.json`と`assets/scene/scene_index.json`を使う。Sceneを置いた後はテスト起動スクリプトを再実行する。開始Sceneは`title`固定で、他Sceneへの代替起動は行わない。

再ビルド後も以前の表示が出る場合、起動中の固定Buildを確認する。PWAは検証済みのBuildを保持するため、配布更新の適用状況を確認する。開発時は`--port 8444`など未使用のポートで起動し、別Originで初回起動を確認できる。別Originの保存領域は独立している。

### 素材辞書が見つからない場合

ローカルテストでも、ブラウザーは配布データを検証して OPFS に保存する。辞書が欠落・破損している場合は、起動復旧画面の配布データ再取得、または設定の「使用中の辞書を再取得」を使う。

スマートフォンで起動エラーを調査するときは、復旧画面の「エラーログをダウンロード」でログを準備する。「端末に保存・共有」が表示されたら保存先を選ぶ。「error.log を保存」から直接保存することもできる。

GameAssets は Scene JSON、辞書、マスターデータなどを供給する。検証済み辞書が許可する既存ローカル素材は OPFS から読み込む。必要な素材本体が存在しない場合、新規の供給方法は未確定。

辞書の欠落、辞書の形式不正、辞書には登録されている素材本体の欠落は別のエラーとして表示する。辞書と素材の読込み経路を確認し、元データやブラウザーの保存領域を削除して解決しようとしない。

### 代替画像が見つからない場合

タイトル表示には、配布目録で検証できる `./assets/fallback_assets/character.png` が必要。固定GameAssetsに存在しない場合は、配布可能なPNGを `python tools/serve_https.py --build --character-fallback C:\fixtures\character.png` のように指定する。固定Buildの公開検証では代替画像の欠落をエラーとして扱う。

## ドキュメントの更新

機能の実装・接続・制限が変わったら[実装状況](implementation-status.md)を更新する。READMEはリンク集として保ち、詳細手順はこのファイルへ記載する。

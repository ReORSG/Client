# オフライン版の未確定事項

確認した仕様は `f7270d4`。実装状況と検証結果は[実装状況](implementation-status.md)を参照してください。

## 仕様から判断できない事項

| 項目 | 確認したいこと |
| --- | --- |
| 共通表示 | 全方向でSHOW_ALLの描画・入力範囲を適用します。余白素材の採用・配置・欠落時表示・端数処理は確定待ちです。 [UI-28](../../Specifications/design/programming/ui_operation_findings.md) |
| ダメージ集約 | `SELF_TAKE_ALL_DAMAGE` は分類を保持し、装備した編成の出撃と再開を保留します。独立したRuntime ID、適用攻撃と発動・競合・乱数処理は確定待ちです。 [ABILITY-01](../../Specifications/design/programming/offline_remaining_issues.md) |
| ゲーム進行全体の初期化 | 通常削除では所持モードの固定を維持します。専用初期化の対象キー、採番・旧Receipt／Runの扱い、ストーリー報酬資格の範囲は確定待ちです。 [MODE-02／STORY-03](../../Specifications/design/programming/offline_remaining_issues.md) |
| ストーリーのリダイレクト | HTML取込は `AdvRedirectPage.html` を対象とします。隔離環境内での `AdvPlayPage` の供給元と解決方法は、実HTML・JSとの照合と仕様確定が必要です。 [STORY-02](../../Specifications/design/programming/offline_remaining_issues.md) |
| 画面操作と復旧 | 戦闘開始・操作・結果・復帰はUI-19〜23、設定・素材修復・モデル選択・入力調停はUI-24〜27、他タブによる正本失効とOS離脱時の復旧はUI-29〜30で追跡します。所持も初回ガチャ残高も再開可能Runもなくなった場合の復旧はSPEC-01の判断待ちです。 [残確認事項](../../Specifications/design/programming/offline_remaining_issues.md) |
| キャラクター一覧・詳細 | 1秒長押しで同じ所持個体の詳細を開く処理を実装済みです。実 Scene 上の `card_frame` の結線、Skill・UF・Tactics のアイコン参照、復帰時の表示状態、未定義の比較キーと同値・欠落順は確定待ちです。 [UI-02〜04](../../Specifications/design/programming/ui_operation_findings.md) |
| Quest 戦闘 HUD | 数字のフレーム選択・配置間隔・演出時間、HPバーのフレーム・充填率・瀕死判定・残像補間、待機マスク位置、被弾効果名と状態アイコン候補の選択をRustで実装済みです。描画への接続には、アトラスとフレームの対応、`point_center` の位置、連続数字の変位と蘇生時の表示条件、HPバーの色とクリップ、被弾効果の複数フラグ時の処理、行動可能表示と状態アイコン切替の詳細が必要です。 [UI-17](../../Specifications/design/programming/ui_operation_findings.md) |
| 個体売却・売却防止ロック | 売却額・通貨、個体の選択・確定操作、編成参照中や最後の個体等の売却条件、ロックの永続化と全消去の扱いは確定待ちです。 [UI-18](../../Specifications/design/programming/ui_operation_findings.md) |
| Quest 編成と出撃 | 最大8件の名前付き編成を Schema 5 で保存・検証し、候補のソート・絞り込み処理を所持一覧と共用します。出撃準備の入口は辞書の完全一致と保存パーティを検証し、入場前に取得した排他権を戦闘開始へ引き継ぎます。最大3列の候補一覧は開始座標・選択操作、Formation の重ね表示は実ボタン結線・表示項目・閉じ方の確定待ちです。パーティ管理・命名操作・ID 採番、Ability 選択、Quest 辞書の実キーと生成元、出撃選択 Scene の実名・Action・復帰表示も確定待ちです。 [UI-04〜10](../../Specifications/design/programming/ui_operation_findings.md) |
| オンライン編成・強化 | Server 所持正本と編成 API の接続、Server 側 rank 検証、個別強化の採用範囲を確認します。 [UI-11〜16](../../Specifications/design/programming/ui_operation_findings.md) |
| 肩書・BGMの追加採用 | 肩書を採用する場合の合成Character IDと配布辞書の対応、複数BGMから曲を明示選択する場合の登録名と切替条件のみ、追加判断が必要です。 [仕様の残確認事項](../../Specifications/design/programming/offline_remaining_issues.md) |
| ストーリー閲覧 | 起動ページ `AdvRedirectPage.html` の辞書照合と取込に対応しました。入口・一覧・復帰と閲覧条件、HTML での起動パラメータの受け渡し、依存パス・実行順・同名素材の識別は確定待ちです。 [STORY-01/02](../../Specifications/design/programming/offline_remaining_issues.md) |
| 所持モード・Episode Level | 所持9,999枠、3モードの初期所持計算、EpLv の表示・比較、Quest 報酬の上限7,500を実装済みです。初回選択導線、永続フィールド、削除解除範囲、コンプリートモードの追加取得・追補、未到達時の内部Lvは確定待ちです。 [MODE-01/02](../../Specifications/design/programming/offline_remaining_issues.md) |
| Quest 分類・挑戦条件 | ストーリー4系列と通常Questの7桁IDの採番を実装しました。実在話と実Sceneの対応、イベント解放と鍵消費の保存・復旧は確定待ちです。騎士伝は保留対象です。 [QUEST-01～03](../../Specifications/design/programming/offline_remaining_issues.md) |
| ストーリー全開放 | 永続フィールド、失効する初期報酬の対象、解除範囲の確定待ちです。Quest の初回報酬資格の変更は適用していません。 [STORY-03](../../Specifications/design/programming/offline_remaining_issues.md) |

## 本番データまたは受入資料で確認する事項

ストーリー閲覧のオフライン動作とブラウザー隔離は、対象形式を確定してから合成入力で検証します。 [受入試験](../../Specifications/design/programming/test/test_design.md)

実素材の非配布は GameAssets 外での原本管理に従います。Client は固定コミット・配布目録・SHA-256・配置と辞書登録先の衝突を検証します。 [公開方針](../../Specifications/design/system/source_publication.md)

GameAssets `4678205` で HTTPS テスト用の配布ビルドを確認しました。Quest 0 のルートに必須の `clear_rewards` がないため、配布検証で停止しました。固定報酬なしの Quest は空配列を明示します。 [Quest 入力設計](../../Specifications/design/game/quest_json_ai_spec.md)

通常起動時にガチャの直接結線と Controller の Registry 初期化を行います。Quest の実登録名・条件との対応は未確定です。実ブラウザーでの検証は残っています。 [Scene Asset Manifest](../../Specifications/design/client/scene_asset_manifest.md)

| 項目 | 確認したいこと |
| --- | --- |
| ガチャの実Sceneと通し抽選 | ガチャの正式4ボタンは登録名から直接抽選へ接続しました。固定 GameAssets の Scene と排出テーブルを使用した通し抽選・所持反映は検証が残っています。 [ガチャ仕様](../../Specifications/specification/game/gacha.md) [Scene遷移](../../Specifications/design/client/scene_transition.md) |
| Questの画面と演出 | 通常起動からRegistryを適用します。編成保存・Quest開始・報酬受取への接続には、実Sceneの固定ボタン・遷移・条件名と業務処理の対応、および条件の意味が必要です。戦闘フィールドと効果のレイヤー・座標変換、同名候補があるSkill効果・SE等の正式な参照も実データで確認します。 [Quest画面](../../Specifications/design/client/quest_scene.md) [Scene遷移](../../Specifications/design/client/scene_transition.md) |
| Quest・Formationの本番データ | Questの本番配布Pathと対象ID、Wave・敵・報酬の参照先、およびFormation CSVの実配布URL・レコード・SHA-256を照合する必要があります。 [未確定の外部入力](../../Specifications/design/programming/undecided.md) |
| 独立辞書とBuildの互換性 | 独立辞書Manifestと10辞書の実配布物でSize・Raw SHA-256・Schemaを照合し、対象Buildとの互換性と、不一致時に旧Activeを保持する動作を確認する必要があります。 [配布世代](../../Specifications/design/programming/client/distribution_generations.md) |
| HCA再生の選定と実機確認 | デコーダーの採否に必要なiPhone Safari/WASMでの動作・メモリ使用量・ライセンス確認、鍵探索の参照Revision、および実HCAの復号・出力結果が必要です。 [未確定の外部入力](../../Specifications/design/programming/undecided.md) |
| 固定配布と実機 | 対象Origin、Build・独立辞書とGameAssetsの固定目録、初回準備・戦闘・ガチャの実Scene、数値Master、正式な代替画像の配布バイト列と権利者表示。ローディング用スプライトの実Pathと、同梱モデルがある場合の明示登録宣言・構造入力も該当します。 [Web配布](../../Specifications/design/programming/client/web_delivery.md) [ローディング](../../Specifications/design/client/loading.md) |
| 受入台帳 | ローカルの仕様ツリーには参照先の `design/test/offline_acceptance_matrix.md` がありません。現行の受入IDと正式な判定条件を照合できる台帳の配置先を確認する必要があります。 [テスト設計](../../Specifications/design/programming/test/test_design.md) |

Clientの固定GameAssets `04830d4` には、現行仕様の `scene/quest_battle.json` と `scene/unit_enhance.json` に加え、初回準備・編成・ガチャ・所持一覧のSceneと常設ガチャの両テーブルがあります。確認範囲はGitツリー上のファイル名です。配布目録との整合性、Scene本文と遷移先、初回起動からの通しプレイは未確認です。 [GameAssets Loader](../../Specifications/design/programming/client/game_assets_loader.md)

[提供済みの部分Fixture](../tests/test_assets/README.md)を再確認しました。GameAssets目録の11ファイルのサイズ・SHA-256、6辞書のSHA-256、代替PNGの形式・寸法、WASMでのQuest ID 10・11の列挙は一致しました。WASMはAbility CSV、Tactics CSVの欠落を検出しました。6辞書は空Objectで、Scene、固定Client目録、ガチャ排出JSONも含まれないため、初回起動やQuestからガチャまでの受入確認には完全なFixtureまたは固定配布集合が必要です。

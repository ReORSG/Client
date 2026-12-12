# オフライン版の未確定事項

確認した仕様は `631998f`。実装状況と検証結果は[実装状況](implementation-status.md)を参照してください。

## 仕様から判断できない事項

| 項目 | 確認したいこと |
| --- | --- |
| 元ゲーム由来の実素材・名称の供給 | 新規供給経路が未確定です。画像・音声・構造モデルやCharacterの正式名が既存の参照先にない場合に、どこから供給するかを確認する必要があります。 [基本方針](../../Specifications/design/project_policy.md) |
| 肩書・BGMの追加採用 | 肩書を採用する場合の合成Character IDと配布辞書の対応、複数BGMから曲を明示選択する場合の登録名と切替条件のみ、追加判断が必要です。 [仕様の残確認事項](../../Specifications/design/programming/offline_remaining_issues.md) |

## 本番データまたは受入資料で確認する事項

GameAssets `7e9ad5e` で HTTPS テスト用の配布ビルドを実行しました。Quest ID 0 の敵 5114 に必須の `objecttype` がなく、固定報酬 JSON も未収録のため、配布検証で停止しました。Quest JSON の敵定義と配置を現行形式に更新し、Quest ID 0 の報酬エントリを配布目録に含めた状態で再検証する必要があります。 [Quest 入力設計](../../Specifications/design/game/quest_json_ai_spec.md)

同一Scene操作の結果共有は、実行中・成功後・失敗後の再通知と旧トークンの拒否を合成入力で検証済みです。通常起動からの結線初期化、正式コードとRegistryが同一Actionを指す場合の一意実行、実ブラウザーでの検証は残っています。 [Scene Asset Manifest](../../Specifications/design/client/scene_asset_manifest.md)

| 項目 | 確認したいこと |
| --- | --- |
| ガチャの実Buttonと確定コードの対応 | 正式な4コードと抽選条件は確定済みです。固定GameAssetsでID 0の両テーブルのファイル名を確認済みです。現行ClientはRegistry結線を使っており、Pointer確定後に正式コードを直接受理する経路には、実Buttonとコードの対応、コードを返す箇所と受渡し形式が必要です。テーブルの内容と通し抽選は検証が残っています。 [ガチャ仕様](../../Specifications/specification/game/gacha.md) [Scene遷移](../../Specifications/design/client/scene_transition.md) |
| Questの画面と演出 | 実Sceneの固定ボタン・遷移・条件名と業務処理の対応、および条件の意味が必要です。編成保存・Quest開始・報酬受取のControllerとRegistry検証は実装済みですが、通常起動からRegistryを適用する呼び出しが未接続です。正式なButton返却コードまたは既存Controller宣言から対応を得る経路を確認し、実登録名を推測せずに接続する必要があります。戦闘フィールドと効果のレイヤー・座標変換、同名候補があるSkill効果・SE等の正式な参照も実データで確認します。 [Quest画面](../../Specifications/design/client/quest_scene.md) [Scene遷移](../../Specifications/design/client/scene_transition.md) |
| Quest・Formationの本番データ | Questの本番配布Pathと対象ID、Wave・敵・報酬の参照先、およびFormation CSVの実配布URL・レコード・SHA-256を照合する必要があります。 [未確定の外部入力](../../Specifications/design/programming/undecided.md) |
| 独立辞書とBuildの互換性 | 独立辞書Manifestと10辞書の実配布物でSize・Raw SHA-256・Schemaを照合し、対象Buildとの互換性と、不一致時に旧Activeを保持する動作を確認する必要があります。 [配布世代](../../Specifications/design/programming/client/distribution_generations.md) |
| HCA再生の選定と実機確認 | デコーダーの採否に必要なiPhone Safari/WASMでの動作・メモリ使用量・ライセンス確認、鍵探索の参照Revision、および実HCAの復号・出力結果が必要です。 [未確定の外部入力](../../Specifications/design/programming/undecided.md) |
| 固定配布と実機 | 対象Origin、Build・独立辞書とGameAssetsの固定目録、初回準備・戦闘・ガチャの実Scene、数値Master、正式な代替画像の配布バイト列と権利者表示。ローディング用スプライトの実Pathと、同梱モデルがある場合の明示登録宣言・構造入力も該当します。 [Web配布](../../Specifications/design/programming/client/web_delivery.md) [ローディング](../../Specifications/design/client/loading.md) |
| 受入台帳 | ローカルの仕様ツリーには参照先の `design/test/offline_acceptance_matrix.md` がありません。現行の受入IDと正式な判定条件を照合できる台帳の配置先を確認する必要があります。 [テスト設計](../../Specifications/design/programming/test/test_design.md) |

Clientの固定GameAssets `04830d4` には、現行仕様の `scene/quest_battle.json` と `scene/unit_enhance.json` に加え、初回準備・編成・ガチャ・所持一覧のSceneと常設ガチャの両テーブルがあります。確認範囲はGitツリー上のファイル名です。配布目録との整合性、Scene本文と遷移先、初回起動からの通しプレイは未確認です。 [GameAssets Loader](../../Specifications/design/programming/client/game_assets_loader.md)

[提供済みの部分Fixture](../tests/test_assets/README.md)を再確認しました。GameAssets目録の11ファイルのサイズ・SHA-256、6辞書のSHA-256、代替PNGの形式・寸法、WASMでのQuest ID 10・11の列挙は一致しました。WASMはAbility CSV、Tactics CSVの欠落を検出しました。6辞書は空Objectで、Scene、固定Client目録、ガチャ排出JSONも含まれないため、初回起動やQuestからガチャまでの受入確認には完全なFixtureまたは固定配布集合が必要です。

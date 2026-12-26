# オフライン実装接続用の合成Fixture

**本番データではありません。ネットワークに接続せずテスト内で応答を注入してください。** Release ID/tag・URL・Skill/Character/Quest ID・数値・報酬は合成値です。`mock/release_metadata.json` のURLへ実際にアクセスしないでください。

- `client/` はClient公開ルートの一部。`release/` は期待Hash一覧の模擬応答。`mock/` は固定Releaseのメタデータ応答。`expected/` は独立期待値です。
- 目録のsize_bytes・sha256は同梱Raw Bytesから実際に算出しています。6種辞書は構文・Hash・Path検査専用の空Objectです。
- Skill枠の数値解決、最大HPのf32化、目録のkind/Path解決、固定報酬のQuestID別選択、Raw Hash照合を検証する部分Fixtureです。完全な配布集合ではありません。プログラム、Scene、static_manifest、Ability/Tactics CSV、ガチャ、実音源・実アニメーションを含まないため、全体ClientReady/QuestReadyの成功を期待しないでください。
- 負例は `expected/skill_input_cases.json` と各OF-AUDIT-23～26に従い、一項目ずつ変更して検証します。入力改変のHash不一致と型検証を区別するため、型検証時は対応する合成目録を再計算してください。
- 実ブラウザー・CORS・実Release・戦闘Runtime実行の検証結果ではありません。

## 固定キャラクター代替画像（OF-AUDIT-27）

- `client/assets/fallback_assets/character.png` は外部素材を使わず生成した64×64 RGBAの合成検証用PNGです。GameAssetsの合成目録にも実サイズ・Raw SHA-256を収録しました。全陣営・全向きで同一Pathを使用する試験用です。64×64はこのFixtureの寸法であり、製品仕様の必須寸法ではありません。
- 正常系では同一Raw Bytesを取得し、Size・SHA-256・PNG Decodeを検証します。負例はエントリー欠落、PNG欠落、Raw Bytes改変、PNG以外のバイト列（目録を再計算してDecode検査に到達させる）、別PathのPNGで置換、辞書Hash OFFでも代替画像検査が必須、を各別に試験します。
- 本番Releaseに登録済みという意味ではありません。製品に採用する場合は実際の権利者の表示とMIT License本文を配布物・クレジットに付け、配備する最終Raw Bytesから目録を生成してください。このFixtureの合成Releaseや全目録を本番へ転用しないでください。

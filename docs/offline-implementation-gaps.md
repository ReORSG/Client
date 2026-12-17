# オフライン版の未確定事項

確認した仕様は `39a8906`。実装状況と検証結果は[実装状況](implementation-status.md)を参照してください。

## 仕様資料の所在

`Specifications` の `b934b35` で `readme_for_ai.md` が削除されています。参照手順は直前の `39a8906` で確認し、機能仕様は現行の [README](../../Specifications/README.md) と各正本で照合しました。影響は指定された作業ガイドの参照先です。今後も同名ガイドを参照する場合は、現行の保管先の確認が必要です。

## 仕様から判断できない事項

| 項目 | 確認したいこと |
| --- | --- |
| 共通表示 | 全方向でSHOW_ALLの描画・入力範囲を適用します。余白素材の採用・配置・欠落時表示は確定待ちです。 [UI-28](../../Specifications/design/programming/ui_operation_findings.md) |
| Scene の付属テキスト | Scene 読み込み時にラベルの構造とフォント参照を検証します。描画にはプロジェクトフォントの配布・照合方法と、Tools と共有するフォントエンジンおよび字形処理の確定が必要です。 |
| 画面操作と復旧 | 戦闘開始・操作・結果・復帰はUI-19〜23、設定内の試行音量・モデル選択・入力調停はUI-24・26・27、他タブによる正本失効とOS離脱時の復旧はUI-29〜30で追跡します。 [残確認事項](../../Specifications/design/programming/offline_remaining_issues.md) |
| キャラクター一覧・詳細 | Skill・UF・Tactics のアイコン対応表、編成選択がない場合の代表Ability値、リーダー表示の参照元が確定待ちです。 [UI-02〜03](../../Specifications/design/programming/ui_operation_findings.md) |
| Quest 戦闘 HUD | 宝箱固有の非表示条件、単一のBoss HUDの選択・切替順、未確定の被弾表示フラグと特殊Clip、昏睡のMotion、Skill予約表示の組合せが確定待ちです。 [UI-17/21](../../Specifications/design/programming/ui_operation_findings.md) |
| 個体売却・売却防止ロック | 従者としてのみ参照される個体の扱い、オンライン編成が未取得のときの売却可否、rank不明の追加取得時のロック処理が確定待ちです。価格・Gold・既知の禁止条件・既定SSRは確定しています。 [UI-18](../../Specifications/design/programming/ui_operation_findings.md) |
| Quest 編成と出撃 | 初期編成はFormation ID 1の有効GridへBP0の3体を配置する契約で、異なる基礎IDとR・SR・SSRの正式rankを検証します。Ability候補の分類、比較キー・順序・初期値・選択方法は確定待ちです。 [ローカル保存正本](../../Specifications/design/client/local_asset_storage.md) [UI-07](../../Specifications/design/programming/ui_operation_findings.md) |
| 編成のみ初期化する際のBP0個体選択 | 初期配置に必要な合成CharacterID・rank・Gridは確定済みです。ガチャ正本は重複所持を許可し、Masterと排出候補の対応に従うため、現行所持に対象のBP0合成IDと同じ個体が複数ある場合に、編成だけを戻す際の採用個体を一意に特定できません。個体ごとに装備・従者が異なり得るため、対象BP0の排出可否と、重複が成立する場合の採用個体の決め方を確認する必要があります。初回配布・全所持削除後の再配布は対象ごとに新規配布するため、この判断の対象外です。 [ガチャ正本](../../Specifications/specification/game/gacha.md) [ローカル保存正本](../../Specifications/design/client/local_asset_storage.md) |
| Quest 結果 | 正式名称を取得できない場合は確定結果のQuest IDを表示します。ストーリー名の取得元は対応する検証済みHTMLの `storyTitle`、通常Quest名は選択時の正式表示名です。現行のHTML選択欄はQuest ID・Wave数・利用可否から表示を組み立て、開始操作にはQuest IDと配布Revisionを渡します。通常Questの正式名を引き継ぐには、実Sceneで正式表示名を持つノードとQuest IDとの対応を確認する必要があります。ストーリーでは検証済みの話と実HTMLの対応が必要です。EpLv上昇演出、一画面の収まりと帰還状態も実Sceneで確認が必要です。 [Quest画面](../../Specifications/design/client/quest_scene.md) [UI-22/23](../../Specifications/design/programming/ui_operation_findings.md) |
| 固定初回報酬の明細上限 | Quest正本の `clear_rewards` の型規則は0～1件と指定し、同じ段落で同一Item IDの複数明細を許容しています。入力設計と結果画面も最大1明細と記載していますが、Clientの既存通しテストは固定GoldとGold以外の固定報酬2件の確定・受取を検証しています。影響はQuest入力検証、報酬容量、受取待ち・受取済み結果の復旧、結果表示です。Quest原本の上限と、複数明細を含む既存の確定済み結果の読込・表示条件を確定する必要があります。 [Quest正本](../../Specifications/specification/game/quest.md#固定クリア報酬とofflineitem参照) [Quest入力設計](../../Specifications/design/game/quest_json_ai_spec.md) [Quest画面](../../Specifications/design/client/quest_scene.md) |
| QuestチェックポイントのSchema | Quest正本の型規則（935行）は「`schema_version=5`だけが正式形式」と「整数値`4`以外を拒否」の両方を指定しています。704・707行はSchema 5を指定し、旧Schema 4の拒否を明記しています。現行の `checkpoint::SCHEMA_VERSION` は4で、`party::Snapshot` のMemberは未知キーを拒否します。Schema 6の配置からの投影は従者未設定でも `follower_character_ids:[0,0]` を返し、出撃ControllerがこのMemberをそのまま入場検証へ渡すため、現行の旧Snapshot型では従者未設定の編成からの出撃も成立しません。影響は保存編成からの出撃、`.cache/quest.json` の書込、再開・再挑戦、従者補正と固定入力の整合性です。正式に受理するSchema番号と旧Schemaの拒否条件を揃え、従者付きSnapshotの書込・読込を同じ形式へ切り替える必要があります。 [Quest正本・型規則](../../Specifications/specification/game/quest.md#オフライン用idの数値型規則) [ローカル保存正本](../../Specifications/design/client/local_asset_storage.md) |
| 未確定結果のストーリーQuestを明示破棄した場合の帰還記録 | ローカル保存正本は「再開しない」でのチェックポイント削除を認めていますが、結果未確定のRunに紐づくIndexedDBの帰還記録については、削除時の扱いと途中中断時の照合方法が明示されていません。チェックポイントだけが消えると、帰還記録が残る場合があります。照合できない帰還記録が残る場合は、起動時に原因を示し、新規Questの開始を拒否します。明示破棄とファイル欠落を区別し、同じRunの帰還記録を解除できる条件と確定順の確認が必要です。確定敗北の明示撤退では、敗北結果と対象ファイルを照合した記録から中断後に復旧します。 [Quest帰還コンテキストと結果表示情報](../../Specifications/design/client/local_asset_storage.md#quest帰還コンテキストと結果表示情報) [ローカル保存正本](../../Specifications/design/client/local_asset_storage.md) |
| ストーリーQuestの解放順 | 同じ章の連続する2話が検証済みの場合は、表示と新規出撃の両方で前話のクリアを確認します。クリア済みQuestは再挑戦可能と判定します。全5部・系列の実在Quest集合を入力する `MainStoryProgression` は章・部・系列間の解放判定を実装済みですが、Catalogへの接続には完全な実在話一覧が必要です。別管理のローカルGameAssets `2f9a292` の追跡済みQuest原本は `quest/0.json` だけで、初回話および各境界の最終話を確定できません。外伝はオルタンシア伝の解放元Questと外伝の対象Questの対応が策定待ちです。復旧時に解放条件を照合できない場合は記録を保全し、再確認を案内します。全開放は配布を検証済みの話の閲覧条件に適用します。未確定箇所の表示と新規出撃判定には、各章・部・系列の実在話を確認できる完全な配布資料と、外伝の正式な解放対応が必要です。 [Quest正本](../../Specifications/specification/game/quest.md#questの分類挑戦条件) [Quest遷移辞書](../../Specifications/design/game/quest_route_dictionary.md) [QUEST-01](../../Specifications/design/programming/offline_remaining_issues.md) |
| オンライン編成・強化 | Server 所持正本と編成 API の接続、Server 側 rank 検証、個別強化の採用範囲を確認します。 [UI-11〜16](../../Specifications/design/programming/ui_operation_findings.md) |
| 肩書・BGMの追加採用 | 肩書を採用する場合の合成Character IDと配布辞書の対応、複数BGMから曲を明示選択する場合の登録名と切替条件のみ、追加判断が必要です。 [仕様の残確認事項](../../Specifications/design/programming/offline_remaining_issues.md) |
| ストーリー閲覧 | 出撃確定後の未読閲覧、終了・スキップ後の戦闘移行、中断時の先頭再開は確定済みです。既読の保存処理は存在します。起動ページ `AdvRedirectPage.html` の実HTML/JSに基づく `AdvPlayPagexxxxxx.html` へのローカル解決には、取込対象を増やさずに遷移先を供給できるかを利用者提供素材で照合する必要があります。照合が済むまで当該閲覧の起動・隔離・オフライン再生は未検証です。 [Client正本](../../Specifications/design/client/client.md#ストーリー閲覧) [IMP-09](../../Specifications/design/programming/undecided.md) |
| 閲覧完了後の出撃復帰 | 起動時に完了済みの閲覧記録と編成を照合し、状態の再確認を提供します。ローカル保存正本が要求する出撃選択への復帰と明示取消は、専用の出撃パーティ選択Sceneの実名・開始操作・取消操作が確定待ちです。閲覧済みで開始未確定の記録を持つ利用者が対象です。専用Sceneの対応確定後、閲覧を再生せず、新しい操作要求で復帰・再選択できることを検証します。 [ストーリー既読フラグ](../../Specifications/design/client/local_asset_storage.md#ストーリー既読フラグ) [Quest画面](../../Specifications/design/client/quest_scene.md#初版の固定画面と論理action契約) |
| 戦闘を伴わないストーリー閲覧 | FLOW-01のA～Dはすべて回答待ちです。対応するQuest JSONのない実在話とその閲覧入口、全開放時に閲覧だけを解放するか戦闘も解放するか、有効なパーティの要否・帰還先・既読と次の閲覧対象の解放との関係、独立初回報酬の有無と正式な参照元が必要です。現行正本は戦闘付きQuestの通常導線と戦闘クリア後の初回報酬を確定しています。影響範囲は独立閲覧の選択・起動・保存・復旧・終了・報酬であり、FLOW-01の回答による採用範囲確定まで実装待ちです。 [Client正本](../../Specifications/design/client/client.md#ストーリー閲覧) [FLOW-01](../../Specifications/design/programming/offline_remaining_issues.md) [詳細回答欄](../../Specifications/remaining_questions_detail.md#flow-01ストーリーの閲覧入口) |
| Quest 分類・挑戦条件 | ストーリー4系列と通常Questの7桁IDの採番、端末タイムゾーンによる曜日判定、グランとチャレンジの同属性直前クリア判定、チャレンジの新規戦闘準備時の編成属性検証を実装しました。鍵を必要とする出撃は正式ItemIDとMasterでの解決契約の確認待ちです。クー館の個別QuestID割当は策定待ちで、残り時間の位置は実Scene照合待ちです。鍵の具体的入手経路は現行版では未採用です。騎士伝は保留対象です。 [Quest正本](../../Specifications/specification/game/quest.md) [QUEST-01](../../Specifications/design/programming/offline_remaining_issues.md) |

## 本番データまたは受入資料で確認する事項

勝利結果の現行HTML表示では報酬と参加者の累計を利用可能な横幅に応じて複数列に配置します。正式Sceneの表示枠・名称素材・画面内の収まりは実Sceneと対応端末で確認する必要があります。ストーリーの `storyTitle` 抽出は検証済み該当話HTMLとの対応が必要であり、通常Questの正式名称も選択Sceneからの引継ぎが未接続です。 [Quest画面正本](../../Specifications/design/client/quest_scene.md)

EpLv上昇演出の対象は、報酬受取済み結果の検証済み受取前後の累計からRustで導出する `episode_level_ups` で取得できます。報酬確定済み記録の上書きや新しい保存フィールドは不要です。専用演出の素材・登録名・再生完了条件は実Scene照合待ちです。 [Quest帰還コンテキストと結果表示情報](../../Specifications/design/client/local_asset_storage.md#quest帰還コンテキストと結果表示情報)

クー館の鍵について、別管理GameAssets `2f9a292` の `data/item/offline_item_master.csv` に「クー館の鍵」という名称の行は確認できました。ただし[OfflineItem Master正本](../../Specifications/design/game/offline_item_master_csv.md)は開発者指定の正式な名称／用途のビルド入力（QUEST-02/03）から完全一致で解決する契約です。Client固定配布との照合および正式な用途指定が未確認のため、この行を鍵消費処理へ自動採用しません。期限観測の起動・前景復帰処理は実装済みで、鍵使用確認と残り時間を表示するScene位置は照合待ちです。

グランの各Questに必要な鍵数はRustの既存階別費用関数から `quest_route_progress` の `grand_key_required` で取得できます。別管理GameAssetsのMasterに属性別と思われるグラン・キーの名称は存在しますが、属性と正式用途の結び付けはQUEST-03の入力待ちです。残高・不足数の計算、消費確定、コンティニュー費用への接続と残高・確認UIは、その正式対応とScene位置の確認後に行います。 [Quest正本](../../Specifications/specification/game/quest.md#グランの費用確定) [OfflineItem Master正本](../../Specifications/design/game/offline_item_master_csv.md)

編成編集の候補選択では、既存の `ownedCharacterCard` Resolverで合成CharacterIDのカード画像を読み込み、候補を3列で表示します。正式な `unit_single` 9スライス・配置座標・Clipと、Formation候補の配置可能マス・各マス補正に対応する画像の登録名は実Sceneと素材の対応確認待ちです。 [Quest画面正本](../../Specifications/design/client/quest_scene.md#編成候補一覧パーティ管理formation切替)

通常起動で出撃Controllerが登録されている場合、Quest辞書に登録されたボタンから通常のScene遷移や固定Actionへ進む経路を遮断します。専用出撃パーティ選択Sceneの実名と開始・取消操作を確認できるまで、対象ボタンは専用Scene未準備のエラーを返します。確定後に同じ辞書キーを既存 `prepareOfflineQuestSortie` の入場処理へ結線し、三つのLock取得と再検証後にSceneをpushする必要があります。 [Quest画面正本](../../Specifications/design/client/quest_scene.md)

Quest選択の分類・階層切替は、Scene共通のトグル・表示切替・スクロール処理を利用します。別管理のローカルGameAssets `2f9a292` の `scene/quest_select.json` では `tab_story` が初期ONで、他の分類タブと同じ排他グループにあります。`tab_weekly` には表示イベントがありますが、`tab_story`、`tab_other_story`、`tab_event` には表示イベントがありません。部・章・話、イベント内のクー館・チャレンジ・グラン、階層内の戻る操作を結線できる正式なScene出力とQuest遷移辞書が必要です。Client固定コミットの内容はサブモジュールのGit所有者チェックで照合できませんでした。 [Quest画面正本](../../Specifications/design/client/quest_scene.md) [Quest遷移辞書](../../Specifications/design/game/quest_route_dictionary.md)

同Sceneの `tab_weekly` には `qr_stage_01_icon02` とその派生登録名の画像4件がありますが、Quest遷移辞書とクリア状態・初回報酬の正式な対応は確認できません。Rustの `quest_route_progress` はクリア状態、受取済みアイコンの条件、報酬明細、取得可否を返します。表示にはQuestボタンごとの正式名称・描画位置・報酬及び未クリア／受取済みアイコンの素材と対応の確定が必要です。画像名や座標の近さで意味を推定しません。 [Quest遷移辞書](../../Specifications/design/game/quest_route_dictionary.md) [Scene Asset Manifest](../../Specifications/design/client/scene_asset_manifest.md)

通常起動後のホームでは、報酬とチェックポイントの復旧を優先した上で、ストーリーの保存記録を確認して起動時の復旧画面へ案内します。起動時の復旧画面では保存記録・解放条件・編成を照合し、未完了なら起動ページも確認します。未完了の閲覧は、Quest・経済・編成の排他取得後に復旧優先順、現行の解放条件、辞書、保存パーティを再検証し、保存した論理選択状態と `storyIndex=0` の起動情報で新しい出撃選択を準備する入口を実装しました。閲覧準備検証後に新しい要求IDを永続確定し、旧要求を失効させます。完了済みの閲覧は再生せず現在の出撃選択を準備し、適格パーティの再選択後に新しい要求IDを確定します。開始準備失敗から正常に再準備された選択Sceneにも同じSessionで復帰します。開始未確定の明示取消では安全停止・Snapshotの不存在・選択の終了（home代替復帰を含む）を確認して閲覧復旧記録を解除し、既読を維持します。辞書世代と保存世代を別々に照合します。模擬ブラウザーで再受付・旧通知拒否・戦闘採番・パーティ再選択・取消・保存失敗時の記録保持を確認済みです。起動時復旧画面の操作は現在も保存状態の再確認です。正式な出撃選択Sceneと操作、実HTMLによる遷移先解決と隔離再生、および復旧画面から実Sceneへの入口の照合が必要です。 [ローカル保存正本](../../Specifications/design/client/local_asset_storage.md) [Quest画面正本](../../Specifications/design/client/quest_scene.md#初版の固定画面と論理action契約) [IMP-09](../../Specifications/design/programming/undecided.md)

報酬確認後と通常の敗北撤退では `quest_select` へ戻ります。保存した論理状態から分類・階層・スクロール位置を復元する処理は未接続です。現行の帰還コールバックはScene名のみを渡すため、保存済みの帰還状態を画面へ適用できません。正本は閲覧なしの入場にも帰還状態の保存を要求していますが、現行の出撃選択から通常Questの帰還状態を保存する処理も未接続です。初期分類や有効な上位階層への復帰を含め、実 `quest_select` の分類・階層・スクロール操作と論理状態の対応を照合する必要があります。影響は報酬確認後と敗北撤退後の選択位置です。 [Quest帰還コンテキストと結果表示情報](../../Specifications/design/client/local_asset_storage.md#quest帰還コンテキストと結果表示情報) [Quest画面正本](../../Specifications/design/client/quest_scene.md)

ストーリー全開放は `story_unlock_all` と `first_reward_eligibility_lost` を経済正本の同一Transactionに保存します。全Questの固定初回クリア報酬はこの資格を参照し、証跡が欠落した既存レコードは既定値で補完しません。ゲーム進行全体の明示初期化では、閲覧設定・所持モードなどの進行を初期化し、資格失効・単調採番を保持する経済確定とOPFS復旧を既存の削除Journalに接続しました。次の所持モード選択でも保持した個体IDから採番します。合成入力でRust/WASMの初期化・Journal照合・モード再選択を確認し、模擬ブラウザー保存領域でOPFS削除失敗後の復旧、旧世代の書込拒否、復旧完了までの再選択拒否、再配布の読戻しを確認済みです。実ブラウザーでの全進行初期化中断・再起動、固定素材を用いた閲覧から戦闘クリアまでの動作確認が残っています。 [ローカル保存正本](../../Specifications/design/client/local_asset_storage.md#所持モードストーリー全開放の永続管理) [STORY-03](../../Specifications/design/programming/offline_remaining_issues.md)

全所持削除は、正式MasterのBP0 3体を新しい個体IDで再配布し、初期リーダーと8編成を再構成します。編成のみの削除では、現在の所持に対象の3体が一意に存在する場合に、初期8枠を同じ削除Journalで再構成します。旧編成が欠落・破損してRevisionを照合できない場合は、旧Revisionの扱いと再生成時の採番の起点の確認が必要です。所持ゼロなどの不正状態を自動で再生成する救済は採用されていません。 [ローカル保存正本](../../Specifications/design/client/local_asset_storage.md) [SPEC-01](../../Specifications/design/client/data_corruption_recovery.md#所持ゼロ回復不能とされた状態の判定spec-01)

Scene v2 のトグル表示とスライスを含む、実素材でのブラウザー描画・実機タップの照合が残っています。 [Scene JSON](../../Specifications/design/client/scene_json_schema.md)

前回出撃枠は開始Snapshotの確定と連動して保存し、利用できない枠は初期選択にしません。初回所持モード確定時にRustで初期編成8枠を作成し、IndexedDBの初期化記録からOPFSへ反映・読戻しします。現行の編成編集では、名前・Formation・配置と個体別Abilityを変更できます。Abilityの下書きは同じ所持個体が参加する編成間で共有し、配置との同時保存はIndexedDBのJournalからOPFSへ反映・復旧します。固定配布での初回起動、実素材を使用した編成画面の操作確認、候補カード・Formation補正の画像表示、出撃選択の実Scene結線は検証が残っています。

個体詳細と一覧の一括売却ロック、閾値設定、確認済みrankの追加取得時の自動ロック、一覧の表示切替は実装済みです。rank不明時には追加のロック判定を適用せず、扱いの確定を待ちます。売却実行はオンライン編成・従者の参照条件の確定待ちです。個体マーク、戦闘HUDのアトラス描画、同一Scene内のWave演出、EpLv上昇演出は接続と受入が残っています。旧 `receive_quest_rewards` をボタンとして登録した配布データは、自動受取に合わせて登録を確認する必要があります。

聖王石によるコンティニューは、残高とSnapshotの入場Journalを同じIDBトランザクションで確定し、OPFS反映を復旧できます。クー館の期限表示はRustの時刻判定を使って保存状態からMM:SSを算出でき、表示位置と前景復帰時の更新は実Sceneとの結線待ちです。グラン・クー館の鍵の消費、オンライン戦闘入口でのリソース解放は接続・検証が残っています。

Scene v2の座標を1280×720等倍に変更し、可変幅ボタンと押下縮小に対応しました。公開Sceneの現行エディター出力との照合、実アトラスの部品寸法、実機での描画・タップの一致は受入確認に残ります。 [Scene出力](../../Specifications/design/client/scene_json_schema.md)

ストーリー用Resolverは、正本に例示された相対参照からRustで末尾ファイル名と拡張子を抽出し、既存のActive辞書・許可Path・OPFS実体照合に接続します。起動パラメータは別管理します。現行仕様ツリーおよび追跡されているGameAssetsには `AdvRedirectPage.html`・関連JS/CSSの実体がありません。実HTML/JSON/JS/CSS内の参照箇所・動的な参照構築形式・URL形式・ローカルリダイレクト先の供給方法を確認する必要があります。これらが未確認のため、依存集合の抽出、派生表現への書換え、音声接続、ブラウザー隔離は実装・実素材検証待ちです。本番素材用の追加識別辞書は不要です。 [ストーリー用素材の参照解決](../../Specifications/design/client/local_asset_storage.md#ストーリー用素材の参照解決) [Client正本](../../Specifications/design/client/client.md#ストーリー閲覧) [IMP-09](../../Specifications/design/programming/undecided.md)

閲覧隔離の前提確認として、Client専用の検証iframeに不透明Origin・`sandbox allow-scripts`・CSPの通信制限を設定します。ゲーム本体のDOM、Cookie、Web Storage、IndexedDB、OPFS、Service Workerの参照拒否と、通信試行に対するCSPの強制違反通知を照合します。起動時の未完了閲覧の確認に接続し、検査失敗を表示します。模擬ブラウザーで不正な通知・Origin・保存領域アクセス・通信許可の拒否とiframe解放を検証済みです。実Chromeはローカル検証でGPUプロセス異常終了のため確認できませんでした。外部ナビゲーション・任意通信の全経路の遮断、実HTML/JSの実行・音声・セッション単位の素材供給を保証できるAdapterは未確定であり、元ストーリー素材の実行は未接続です。実素材と対象ブラウザーでの隔離試験が必要です。 [ストーリー閲覧Runtime](../../Specifications/design/programming/client/client.md#ストーリー閲覧runtime)

出撃選択Sessionには、信頼済み閲覧Controllerが準備検証後に呼ぶ閲覧開始・検証済み完了の入口を設けました。Quest・経済・編成の排他を維持し、保存世代・QuestID・パーティ・閲覧要求IDを一致させ、既読と閲覧復旧記録を保存します。未完了の閲覧および別の要求IDによる出撃を拒否し、同じSessionの完了保存から既存の戦闘開始・採番へ進めます。終了・正式スキップControllerは隔離Frameの通知元・不透明Origin・閲覧要求IDを照合し、信頼済みAdapterで成立確認された終了またはスキップだけを受理します。同一通知の完了保存と閲覧停止を順に確定し、両方が成立してから戦闘準備へ進みます。保存・停止失敗時の再試行と古い通知の拒否を合成入力・模擬ブラウザーで検証しました。実HTML/JSにおける終了・スキップの操作名、通知発生時点、成立条件を示す素材が確認できないため、実際の通知を信頼済みAdapterが判定する箇所と閲覧画面は未接続です。正式な論理画面状態の取得、元HTML/JSの実行と安全な隔離の確認が必要です。 [ストーリー既読フラグ](../../Specifications/design/client/local_asset_storage.md#ストーリー既読フラグ) [ストーリー閲覧Runtime](../../Specifications/design/programming/client/client.md#ストーリー閲覧runtime)

実素材の非配布は GameAssets 外での原本管理に従います。Client は固定コミット・配布目録・SHA-256・配置と辞書登録先の衝突を検証します。 [公開方針](../../Specifications/design/system/source_publication.md)

GameAssets `4678205` で HTTPS テスト用の配布ビルドを確認しました。Quest 0 のルートに必須の `clear_rewards` がないため、配布検証で停止しました。固定報酬なしの Quest は空配列を明示します。 [Quest 入力設計](../../Specifications/design/game/quest_json_ai_spec.md)

通常起動時にガチャの直接結線と Controller の Registry 初期化を行います。Quest遷移辞書の各ボタンについて、曜日の一致、チャレンジ・グランの段階解放、クリア状態、固定初回報酬、受取済みアイコンの判定を取得できます。Questの実登録名・条件と表示キーの対応は未確定です。実ブラウザーでの検証は残っています。 [Scene Asset Manifest](../../Specifications/design/client/scene_asset_manifest.md) [Quest遷移辞書](../../Specifications/design/game/quest_route_dictionary.md)

| 項目 | 確認したいこと |
| --- | --- |
| ガチャの実Sceneと通し抽選 | 正式3ボタンを登録名から直接抽選へ接続し、騎士ポイントの回数・費用を受付時と確定時に再照合します。固定 GameAssets の Scene と排出テーブルを使用した通し抽選・所持反映は検証が残っています。 [ガチャ仕様](../../Specifications/specification/game/gacha.md) [Scene遷移](../../Specifications/design/client/scene_transition.md) |
| Questの画面と演出 | 通常起動からRegistryを適用します。編成保存・Quest開始・報酬受取への接続には、実Sceneの固定ボタン・遷移・条件名と業務処理の対応、および条件の意味が必要です。戦闘フィールドと効果のレイヤー・座標変換、同名候補があるSkill効果・SE等の正式な参照も実データで確認します。 [Quest画面](../../Specifications/design/client/quest_scene.md) [Scene遷移](../../Specifications/design/client/scene_transition.md) |
| 戦闘Sceneの登録 | `registerQuestBattleScene` は通常起動で呼ばれていません。前回確認した `quest_battle` は左右の基点にスプライトを配置し、`quest_start_notice` には開始演出の参照がありました。別管理GameAssets `2f9a292` の戦闘Scene名は `battle_quest` で、正式な `quest_battle` と一致しません。Clientの登録入口ではこの不一致を拒否します。戦闘フィールドの境界・描画レイヤー、開始演出、通常攻撃・Skill・Wave切替の演出参照と完了境界は正式なScene出力と照合する必要があります。影響は新規出撃・再開・再挑戦から戦闘表示に進む経路です。 [Quest画面](../../Specifications/design/client/quest_scene.md#同一scene内のwave切替) |
| 出撃パーティ選択Sceneの結線 | Quest画面正本では、辞書でQuest IDを解決して三つのLockを取得・再検証した後に専用Sceneをpushし、そこで `start_quest` を受け付けます。専用Sceneの実名は未確定で、現行Registryの `start_quest` は `quest_select` に登録されています。辞書キーとボタンの照合、Lockを保持する出撃セッションは実装済みです。本番の新規出撃とキャンセルによる復帰を結線するには、専用Sceneの実名と実Scene JSON上の開始・キャンセル操作を確定する必要があります。 [Quest画面](../../Specifications/design/client/quest_scene.md#初版の固定画面と論理action契約) [Quest遷移辞書](../../Specifications/design/game/quest_route_dictionary.md) |
| Quest編成編集への遷移 | Quest画面正本の編集先は `edit_quest_formation` ですが、前回確認した `unit_hub.json` では同名ボタンの遷移先が `quest_edit_formation` でした。後者には編集用の固定ボタンがありませんでした。別管理のローカルGameAssets `2f9a292` の追跡済みSceneには `unit_hub` と両編集Sceneが存在せず、Client固定コミットはGit所有者チェックで照合できません。Clientでは `edit_quest_formation` のcommit時に編集Controllerを開き、未保存変更のある場合は画面遷移を拒否する処理を備えています。ホームから編成編集・保存へ進む導線には、正式配布で使用するSceneと保存・戻る操作の登録が必要です。 [Quest画面](../../Specifications/design/client/quest_scene.md#初版の固定画面と論理action契約) |
| Quest編成の従者編集と出撃保存 | Schema 6の配置と個体別Abilityの同時保存は、配置・個体設定の両Revisionを照合し、IndexedDBのJournalからOPFSへ反映・復旧します。従者はQuest編成・個体詳細とは別の専用Sceneで設定する契約です。個体別の2枠の保存形式と、出撃時の所持・Master・rank・基礎IDの検証は存在しますが、従者設定だけを更新するTransaction入口と候補選択UIは未実装です。現在の検証関数は出撃投影内で使われており、同じ条件を専用設定の書込検証でも再利用する必要があります。正式な従者編集Scene名・入口・操作を実Sceneで照合し、従者を含む出撃・再開は確定したSnapshot形式で検証します。 [ローカル保存正本](../../Specifications/design/client/local_asset_storage.md#所持個体別のability従者設定2026-12-15確定範囲) [Quest画面](../../Specifications/design/client/quest_scene.md) |
| Quest・Formationの本番データ | ローカルGameAssetsには正本が指定する `assets/data/quest/quest_routes.json` がなく、実ボタンから出撃への到達性を確認できません。正式な生成元による遷移辞書、Questの本番配布Path、採用する実在話とIDの一意性、実ボタン・既知Action・出撃Sceneの対応、Wave・敵・報酬の参照先、およびFormation CSVの実配布URL・レコード・SHA-256を照合する必要があります。 [Quest遷移辞書](../../Specifications/design/game/quest_route_dictionary.md) [未確定の外部入力](../../Specifications/design/programming/undecided.md) |
| 独立辞書とBuildの互換性 | 独立辞書Manifestと10辞書の実配布物でSize・Raw SHA-256・Schemaを照合し、対象Buildとの互換性と、不一致時に旧Activeを保持する動作を確認する必要があります。 [配布世代](../../Specifications/design/programming/client/distribution_generations.md) |
| HCA再生の選定と実機確認 | デコーダーの採否に必要なiPhone Safari/WASMでの動作・メモリ使用量・ライセンス確認、鍵探索の参照Revision、および実HCAの復号・出力結果が必要です。 [未確定の外部入力](../../Specifications/design/programming/undecided.md) |
| 固定配布と実機 | 対象Origin、Build・独立辞書とGameAssetsの固定目録、初回準備・戦闘・ガチャの実Scene、数値Master、正式な代替画像の配布バイト列と権利者表示。ローディング用スプライトの実Pathと、同梱モデルがある場合の明示登録宣言・構造入力も該当します。 [Web配布](../../Specifications/design/programming/client/web_delivery.md) [ローディング](../../Specifications/design/client/loading.md) |
| ローカルの配布目録 | `assets/static_manifest.json` は Schema 2 で、掲載された `app.js` のサイズと SHA-256 は現行 `web/app.js` と一致しません。固定GameAssetsを読むGit操作も所有者チェックで拒否されました。現行Clientの初回準備と通信断後の再起動を通しで確認するには、現行の Schema 4 目録と一致する配布一式、または固定コミットを正規のビルド手順で読み出せる環境が必要です。 [Web配布](../../Specifications/design/programming/client/web_delivery.md) |
| 受入台帳 | ローカルの仕様ツリーには参照先の `design/test/offline_acceptance_matrix.md` がありません。現行の受入IDと正式な判定条件を照合できる台帳の配置先を確認する必要があります。 [テスト設計](../../Specifications/design/programming/test/test_design.md) |

Clientが現在固定するGameAssetsは `99be945f` です。ローカルの作業ツリーにある `title`、`home`、`quest_select`、`quest_edit_formation`、`formation_select`、`quest_battle`、`result_quest`、`quest_start_notice` のScene JSONは、現行WASMのSceneデコーダーで受理されました。`quest_select` の `mypage_05` には `home` への通常遷移があり、`formation_select` の `apply` と `back` には遷移やActionの指定がありません。これらの登録名から専用出撃SceneやQuest開始操作との対応は確定できません。`quest_battle` と `result_quest` にもトップレベルの固定ボタンやアニメーションの登録はありません。サブモジュールのGit所有者チェックにより作業ツリーのバイト列と固定コミットの照合はできていません。結線と初回起動からの通しプレイには、固定配布目録との照合と専用Scene・演出の正式な対応が必要です。 [GameAssets Loader](../../Specifications/design/programming/client/game_assets_loader.md)

[提供済みの部分Fixture](../tests/test_assets/README.md)を再確認しました。GameAssets目録の11ファイルのサイズ・SHA-256、6辞書のSHA-256、代替PNGの形式・寸法、WASMでのQuest ID 10・11の列挙は一致しました。WASMはAbility CSV、Tactics CSVの欠落を検出しました。6辞書は空Objectで、Scene、固定Client目録、ガチャ排出JSONも含まれないため、初回起動やQuestからガチャまでの受入確認には完全なFixtureまたは固定配布集合が必要です。

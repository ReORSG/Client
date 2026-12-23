import {CatalogQuestSession} from "../../quest/battle/catalog-quest-session.js";
import {readCharacterNameCollections, readCharacterRarities, readInitialOwnershipCollections} from "../character/character-name-collections.js";
import {CharacterFallback} from "../character/character-fallback.js";
import {boundary, fail, ok, assetPolicy, opfsDirectory} from "../../shared/io.js";
import {corruptData} from "../../distribution/manifest/distribution-errors.js";
import {deletionPolicy, guardedWrite, generation, offlineTransaction, QUEST_PARTY_LOCK} from "../../storage/offline-store.js";
import {readSavedQuestPlacementText, requireSettledQuestPartyEdit} from "../../quest/party/quest-party-storage.js";
import {checkStoryQuestProgress, checkStoryViewingProgress, questWeekday} from "../../quest/storage/quest-storage.js";
import {normalizeInitialInventory, ownedSale, persistInitialOwnership, readOfflineHomeProgress, setOwnedFollowers} from "../../economy/offline-economy.js";
import {quoteCatalogDraw, saveCatalogDraw} from "../../economy/gacha-session.js";
import {DisplayModelSessions} from "../../quest/display-settings/display-model-sessions.js";
import {recoverManagedRevision} from "../managed/managed-asset-publication.js";
import {DECODER, MANIFEST, collectSavedEntries, parseGameAssetsManifest, readFile, readVerifiedCatalogManifest, stagePath} from "./game-assets-files.js";
import {activateStagedRevision, deferredGameAssetsSwitch, publishCatalogCandidate} from "./game-assets-activation.js";
import {stageCatalogCandidate} from "./game-assets-staging.js";
import {describeCatalogFailure, validateCatalog} from "./game-assets-catalog-validation.js";
import {repairFixedFeatureFiles} from "./game-assets-fixed-repair.js";
import {isActiveBuildWritable} from "../../distribution/build/runtime/client-build-storage.js";

import {expectedManifest, sameAssetSource} from "./asset-source.js";


function withGameAssetsWriter(write) {
  return boundary(async () => guardedWrite(await generation(),
    () => navigator.locks.request("reorsg-game-assets", {mode: "exclusive"}, write)));
}

export class GameAssets {
  #wasm;
  #source;
  #core;
  #displayModels;
  #published = null;
  #characterFallback;
  #characterAssets;
  #questSession;
  #build;
  #playerId;
  #metadata;
  #clientBuild;
  #initialResourceEvidence = null;
  #fixedPreparation = Promise.resolve();
  #verifiedCatalogFiles = {};
  #verifiedCatalogPaths = new Set();
  #unreadableFixedFeatures = new Map();
  static #rejectedRevision = null;
  constructor(wasm, source, build, playerId = () => null, metadata = null, clientBuild = null,
    characterAssets = null) {
    this.#wasm = wasm;
    this.#source = source;
    this.#build = build;
    this.#playerId = playerId;
    this.#metadata = metadata;
    this.#clientBuild = clientBuild;
    this.#characterAssets = characterAssets;
    this.#core = new wasm.GameAssetsCore();
    this.#questSession = new CatalogQuestSession(wasm, {
      readCore:() => this.#core,
      readMarker:() => this.#published,
      questReady:id => this.questReady(id),
      questRewardCapacity:(id, party, cleared) => this.questRewardCapacity(id, party, cleared),
      verifyFollowers:async (core, party, storageLocked) => {
        const snapshot = JSON.stringify({formation_id:party.formation_id, members:party.members});
        const ids = JSON.parse(core.quest_snapshot_follower_rank_ids(snapshot));
        if (!ids.ok || !ids.value.length) return ids;
        const ranks = await readCharacterRarities(this.#characterAssets, ids.value, {storageLocked, propagateDictionaryReadFailure:true});
        return JSON.parse(core.validate_quest_snapshot_follower_ranks(snapshot, JSON.stringify(Object.fromEntries(ranks))));
      },
    });
    this.#displayModels = new DisplayModelSessions(wasm);
    this.#characterFallback = new CharacterFallback(wasm, source, signal => this.#distributionManifest(signal), clientBuild?.id);
  }
  get status() { return JSON.parse(this.#core.status()); }
  #distributionManifest(signal) {
    if (this.#metadata !== null) return this.#metadata.manifest
      ? ok(this.#metadata.manifest)
      : corruptData("game_assets", MANIFEST, "missing_file");
    return expectedManifest(this.#source, signal);
  }
  get hasPublishedCandidate() { return this.#published !== null; }
  get hasVerifiedCharacterMaster() {
    return this.hasPublishedCandidate && !this.status.blockers?.includes("missing_character_csv");
  }
  get characterIds() { return JSON.parse(this.#core.ids(false)); }
  get questIds() { return JSON.parse(this.#core.ids(true)); }
  get questEntries() { return this.#published ? JSON.parse(this.#core.quest_entries()) : []; }
  get questCatalogRevision() { return this.#published?.revision ?? null; }
  validateQuestParty(text) { return JSON.parse(this.#core.party(text)); }
  validateSavedQuestParties(text, economy, partyId) {
    const result = JSON.parse(this.#core.saved_quest_parties(text, JSON.stringify(economy ?? null), partyId));
    return result.ok ? result : {...result, code:result.error === "unsupported Quest party schema"
      ? "QUEST_PARTY_SCHEMA_UNSUPPORTED" : "QUEST_PARTY_INVALID"};
  }
  questRoutes() { return JSON.parse(this.#core.quest_routes()); }
  checkStoryQuestProgress(state, questId) { return checkStoryQuestProgress(this.#core, state, questId); }
  checkStoryViewingProgress(state, questId) { return checkStoryViewingProgress(this.#core, state, questId); }
  async unlockedStoryEpisodes() {
    const core = this.#core;
    const marker = this.#published;
    if (!marker) return fail("検証済みのQuestデータがありません。");
    const read = await boundary(() => offlineTransaction((state, control) => {
      deletionPolicy("guard", control, null);
      return {answer:JSON.parse(core.unlocked_story_episodes(JSON.stringify(state ?? null)))};
    }, false, {existingOnly:true}));
    if (core !== this.#core || marker !== this.#published) return fail("Questデータが変更されました。");
    return read.ok ? read.value : read;
  }
  async questRouteProgress() {
    const core = this.#core;
    const marker = this.#published;
    if (!marker) return fail("検証済みのQuestデータがありません。");
    let weekday;
    const read = await boundary(() => offlineTransaction((state, control) => {
      deletionPolicy("guard", control, null);
      weekday = questWeekday();
      return {answer:JSON.parse(core.quest_route_progress(JSON.stringify(state ?? null), weekday))};
    }, false, {existingOnly:true}));
    if (core !== this.#core || marker !== this.#published) return fail("Questデータが変更されました。");
    if (read.ok && read.value.ok && weekday !== questWeekday())
      return {...fail("クエスト選択の確認中に曜日が変わりました。もう一度開いてください。"),
        code:"QUEST_DAILY_UNAVAILABLE"};
    return read.ok ? read.value : read;
  }
  validateQuestPartyChanges(previous, text, economy) {
    return JSON.parse(this.#core.validate_quest_party_changes(previous ?? undefined, text, JSON.stringify(economy ?? null)));
  }
  validateQuestPlacementChanges(previous, text, economy, expected) {
    return JSON.parse(this.#core.validate_quest_placement_changes(previous, text,
      JSON.stringify(economy ?? null), JSON.stringify(expected)));
  }
  prepareQuestPlacementAndEquipment(previous, text, economy, expected, edits) {
    return JSON.parse(this.#core.prepare_quest_placement_and_equipment(previous, text,
      JSON.stringify(economy), JSON.stringify(expected), JSON.stringify(edits)));
  }
  async questPartyCharacterAbilities(options = {}) {
    const [economy, names] = await Promise.all([
      offlineTransaction(state => ({answer:state}), false, {existingOnly:true}),
      readCharacterNameCollections(this.#characterAssets),
    ]);
    const read = order => JSON.parse(this.#core.saved_party_choices(JSON.stringify(economy ?? null), names,
      JSON.stringify(order)));
    return this.#orderedCharacters(options, this.#characterAssets, read, result => result.characters, names);
  }
  async characterChoices() {
    return JSON.parse(this.#core.character_choices(await readCharacterNameCollections(this.#characterAssets)));
  }
  questPartySummary(members) {
    return JSON.parse(this.#core.quest_party_summary(JSON.stringify(members)));
  }
  async characterRarity(characterId, sceneAssets) {
    return (await readCharacterRarities(sceneAssets, [characterId])).get(characterId);
  }
  async #characterListIcon(characterId, awakenings, sceneAssets, signal) {
    const collections = await readInitialOwnershipCollections(sceneAssets, [characterId], {signal});
    return assetPolicy("characterListIcon", collections[characterId], awakenings);
  }
  async acquireCharacterListIcon(characterId, awakenings, sceneAssets, pool, signal) {
    const icon = await this.#characterListIcon(characterId, awakenings, sceneAssets, signal);
    return icon.ok ? sceneAssets.acquireImageByOriginalName(icon.value, pool, {signal}) : null;
  }
  async readCharacterListIcon(characterId, awakenings, sceneAssets) {
    const icon = await this.#characterListIcon(characterId, awakenings, sceneAssets);
    return icon.ok ? sceneAssets.imageByOriginalName(icon.value) : null;
  }
  async ownedDetail({owned_instance_id, character_id}) {
    const [economy, names] = await Promise.all([
      offlineTransaction(state => ({answer:state}), false, {existingOnly:true}),
      readCharacterNameCollections(this.#characterAssets),
    ]);
    return JSON.parse(this.#core.owned_detail(JSON.stringify(economy ?? null), owned_instance_id, character_id, names));
  }
  async ownedList(options, sceneAssets) {
    const readState = () => offlineTransaction(state => ({answer:state}), false, {existingOnly:true});
    let state;
    if (options.include_card_marks) {
      await navigator.locks.request("offline-economy-write", {mode:"shared"}, () =>
        navigator.locks.request(QUEST_PARTY_LOCK, {mode:"shared"}, async () => {
          state = await readState();
          requireSettledQuestPartyEdit(state);
          const placement = await readSavedQuestPlacementText();
          if (!placement.ok) throw new Error(placement.error);
          options = {...options, quest_placement:placement.value};
        }));
    } else state = await readState();
    const economy = JSON.stringify(state ?? null);
    const read = order => JSON.parse(this.#core.owned_list(economy, JSON.stringify(order)));
    return this.#orderedCharacters(options, sceneAssets, read, records => records);
  }
  normalizeInitialInventory() {
    const core = this.#core;
    const marker = this.#published;
    if (!marker) return;
    return normalizeInitialInventory((state, placement) => {
      if (core !== this.#core || marker !== this.#published) throw new Error("ゲームデータが変更されました。");
      const result = JSON.parse(core.normalize_initial_inventory(JSON.stringify(state), placement ?? undefined));
      if (!result.ok) throw new Error(result.error);
      return result.value;
    });
  }
  setOwnedFollowers(selection, current) {
    const core = this.#core;
    const marker = this.#published;
    return setOwnedFollowers(current, async () => {
      const followers = selection.followers.filter(Boolean);
      const ids = followers.length ? [selection.body, ...followers].map(row => row.character_id) : [];
      const ranks = ids.length ? await readCharacterRarities(this.#characterAssets, ids,
        {storageLocked:true, propagateDictionaryReadFailure:true}) : new Map();
      const rankText = JSON.stringify(Object.fromEntries(ranks));
      const selectionText = JSON.stringify(selection);
      return state => {
        if (core !== this.#core || marker !== this.#published) throw new Error("ゲームデータが変更されました。");
        const result = JSON.parse(core.prepare_owned_followers(JSON.stringify(state), selectionText, rankText));
        if (!result.ok) throw new Error(result.error);
        return result.value;
      };
    });
  }
  ownedSale(selections, revision, quote, current) {
    const core = this.#core;
    const marker = this.#published;
    return ownedSale(selections, revision, quote, current, async (placement, selected) => {
      const ranks = await readCharacterRarities(this.#characterAssets, selected.map(row => row.character_id),
        {storageLocked:true, propagateDictionaryReadFailure:true});
      const rankText = JSON.stringify(Object.fromEntries(ranks));
      const selectionText = JSON.stringify(selected);
      return state => {
        if (core !== this.#core || marker !== this.#published) throw new Error("ゲームデータが変更されました。");
        const result = JSON.parse(core.prepare_owned_sale(JSON.stringify(state), placement, selectionText, rankText));
        if (!result.ok) throw new Error(result.error);
        return result.value;
      };
    });
  }
  async #orderedCharacters(options, sceneAssets, read, records, collections) {
    if (options.sort === "rarity") {
      const filtered = read({attribute:options.attribute});
      if (!filtered.ok) return filtered;
      const ids = new Set(records(filtered.value).map(row => row.character_id));
      const ranks = await readCharacterRarities(sceneAssets, ids);
      options = {...options, ranks:Object.fromEntries(ranks)};
    } else if (options.sort === "name") {
      const choices = collections === undefined ? await this.characterChoices()
        : JSON.parse(this.#core.character_choices(collections));
      const collator = new Intl.Collator("ja");
      const hasHan = ({name}) => /\p{Script=Han}/u.test(name);
      const compare = (left, right) => Number(hasHan(left)) - Number(hasHan(right)) ||
        collator.compare(left.name, right.name);
      const named = choices.filter(({name}) => name).sort(compare);
      let rank = 0;
      const ranks = Object.fromEntries(named.map((character, index) => {
        if (index && compare(named[index - 1], character) !== 0) rank++;
        return [character.character_id, rank];
      }));
      options = {...options, ranks};
    }
    return read(options);
  }
  questReady(id) { return JSON.parse(this.#core.quest_ready(JSON.stringify(id) ?? "null")); }
  questAttackEffect(questId, actorId, ally, display, available = null) {
    return JSON.parse(this.#core.quest_attack_effect(
      questId, actorId, ally, JSON.stringify(display), JSON.stringify(available),
    ));
  }
  questNormalEffects(wave) { return JSON.parse(this.#core.quest_normal_effects(wave)); }
  questVoiceReferences(wave) { return JSON.parse(this.#core.quest_voice_references(wave)); }
  questSkillTiming(skillId) { return JSON.parse(this.#core.quest_skill_timing(skillId)); }
  questSkillVoice(skillId) { return JSON.parse(this.#core.quest_skill_voice(skillId)); }
  gachaReady(kind, id) { return JSON.parse(this.#core.gacha_ready(kind, id)); }
  gachaButtonNames() { return this.#core.gacha_button_names(); }
  gachaButtonDraw(name, knightPoints = 0) { return JSON.parse(this.#core.gacha_button_draw(name, knightPoints)); }
  quoteDraw(kind, id, draws) {
    return quoteCatalogDraw(() => ({core:this.#core, marker:this.#published}), kind, id, draws);
  }
  saveDraw(kind, id, draws, quote, current = () => true) {
    return saveCatalogDraw(() => ({core:this.#core, marker:this.#published}),
      () => this.#playerId(), kind, id, draws, quote, current,
      ids => readCharacterRarities(this.#characterAssets, ids, {storageLocked:true}));
  }
  async projectSavedQuestPlacement(text, state, partyId, {storageLocked = false, expectedRevisions, questId} = {}) {
    const core = this.#core;
    const marker = this.#published;
    const economy = JSON.stringify(state);
    const ids = JSON.parse(core.saved_quest_follower_rank_ids(text, economy, partyId));
    if (!ids.ok) return ids;
    const ranks = await boundary(() => ids.value.length
      ? readCharacterRarities(this.#characterAssets, ids.value, {storageLocked, propagateDictionaryReadFailure:true})
      : []);
    if (core !== this.#core || marker !== this.#published) return fail("編成の検証中にゲームデータが変更されました。");
    if (!ranks.ok) return ranks;
    if (questId !== undefined) return JSON.parse(core.project_sortie_placement(text, economy, partyId,
      JSON.stringify(Object.fromEntries(ranks.value)), JSON.stringify(expectedRevisions), questId));
    return JSON.parse(core.project_saved_quest_placement(text, economy, partyId,
      JSON.stringify(Object.fromEntries(ranks.value)), JSON.stringify(expectedRevisions)));
  }
  initialEconomyState() { return JSON.parse(this.#core.initial_economy_state()); }
  async randomQuestHelpers(signal, questId) {
    const seed = crypto.getRandomValues(new BigUint64Array(1))[0].toString();
    const names = await readCharacterNameCollections(this.#characterAssets);
    signal?.throwIfAborted();
    return this.#withOwnershipCollections("ur_ssr_complete", false, (core, _mode, collections) =>
      core.random_quest_helpers(collections, names, seed, questId), signal);
  }
  prepareInitialOwnership(mode, {storageLocked = false, resetState = null} = {}) {
    return this.#withOwnershipCollections(mode, storageLocked, (core, modeJson, collections) =>
      resetState === null ? core.prepare_initial_ownership(modeJson, collections)
        : core.prepare_initial_ownership_after_reset(modeJson, collections, JSON.stringify(resetState)));
  }
  prepareOwnershipReset(state, placement, {storageLocked = false} = {}) {
    return this.#withOwnershipCollections("standard", storageLocked, (core, _modeJson, collections) =>
      core.prepare_ownership_reset(JSON.stringify(state), placement, collections));
  }
  preparePlacementReset(state, placement, {storageLocked = false} = {}) {
    return this.#withOwnershipCollections("standard", storageLocked, (core, _modeJson, collections) =>
      core.prepare_placement_reset(JSON.stringify(state), placement, collections));
  }
  async #withOwnershipCollections(mode, storageLocked, prepare, signal) {
    const prepared = await boundary(async () => {
      const core = this.#core;
      const published = this.#published;
      const modeJson = JSON.stringify(mode);
      const ids = JSON.parse(core.initial_ownership_rank_ids(modeJson));
      if (!ids.ok) throw new Error(ids.error);
      const collections = await readInitialOwnershipCollections(this.#characterAssets, ids.value, {storageLocked, signal});
      if (core !== this.#core || published !== this.#published)
        throw new Error("キャラクター配布の準備中にゲームデータが変更されました。");
      return JSON.parse(prepare(core, modeJson, JSON.stringify(collections)));
    });
    return prepared.ok ? prepared.value : prepared;
  }
  permitInitialOwnershipAfterTitle(evidence) {
    this.#initialResourceEvidence = evidence;
  }
  async commitInitialOwnership(mode, expectedGeneration, isPreparationCurrent) {
    const core = this.#core;
    const published = this.#published;
    const evidence = this.#initialResourceEvidence;
    const result = await persistInitialOwnership(mode, expectedGeneration,
      () => core === this.#core && published === this.#published && evidence?.active() === true && isPreparationCurrent(),
      (selected, resetState) => this.prepareInitialOwnership(selected, {storageLocked:true, resetState}),
      async () => {
        const checked = await boundary(() => evidence.verifyLocked());
        const verified = checked.ok ? checked.value : checked;
        return verified.ok ? verified : {...verified, exception:verified.exception, initialResourcesInvalidated:true};
      });
    if (result.ok) {
      evidence?.close();
      if (this.#initialResourceEvidence === evidence) this.#initialResourceEvidence = null;
    }
    return result;
  }
  itemBalances(state) { return JSON.parse(this.#core.item_balances(JSON.stringify(state))); }
  itemInventory() { return readOfflineHomeProgress(state => this.itemBalances(state)); }
  async homeProgress() {
    const collections = await readCharacterNameCollections(this.#characterAssets);
    return readOfflineHomeProgress(state => JSON.parse(this.#core.home_progress(JSON.stringify(state), collections)));
  }
  offlineItemLabel(id) { return this.#core.offline_item_label(id); }
  offlineItemIconFilename(id) { return this.#core.offline_item_icon_filename(id); }
  characterIconFilenames(id) { return this.#core.character_icon_filenames(id); }
  questRewardCapacity(id, partyText, cleared) {
    const result = JSON.parse(this.#core.quest_reward_capacity(JSON.stringify(id) ?? "null", partyText, cleared));
    if (!result.ok && result.error?.startsWith("blocked_spec:")) {
      return {...result, kind:"blocked_spec", code:"QUEST_SKILL_BLOCKED_SPEC",
        diagnostic:result.error, error:"編成に実行条件が未確定のSkillが含まれています。"};
    }
    return result;
  }
  verifyQuestCheckpoint(checkpoint, options) {
    return this.#questSession.verifyQuestCheckpoint(checkpoint, options);
  }
  activateQuestClock(wave) {
    return this.#questSession.activateQuestClock(wave);
  }
  detachQuestClock(wave) {
    return this.#questSession.detachQuestClock(wave);
  }
  setQuestForeground(value) {
    return this.#questSession.setQuestForeground(value);
  }
  resetQuestClock() {
    return this.#questSession.resetQuestClock();
  }
  get questForeground() { return this.#questSession.questForeground; }
  tickQuestClock(now) {
    return this.#questSession.tickQuestClock(now);
  }
  activeQuestBattleHud() {
    return this.#questSession.activeQuestBattleHud();
  }
  selectActiveQuestAction(manual) {
    return this.#questSession.selectActiveQuestAction(manual);
  }
  changeActiveQuestOption(option, now) {
    return this.#questSession.changeActiveQuestOption(option, now);
  }
  async resumeQuestWave(checkpointDigest, current = () => true, expectedGeneration) {
    return this.#questSession.resumeQuestWave(checkpointDigest, current, expectedGeneration);
  }
  startQuestWave(questId, readStartInputs, options) {
    return this.#questSession.startQuestWave(questId, readStartInputs, options);
  }
  prepareQuestNormalTargets(wave, origin) {
    return this.#questSession.prepareQuestNormalTargets(wave, origin);
  }
  applyQuestNormalHit(wave, index) {
    return this.#questSession.applyQuestNormalHit(wave, index);
  }
  reserveQuestAllySkill(wave, instanceId) {
    return this.#questSession.reserveQuestAllySkill(wave, instanceId);
  }
  selectQuestAction(wave, manual = null) {
    return this.#questSession.selectQuestAction(wave, manual);
  }
  questBattleView(wave) {
    return this.#questSession.questBattleView(wave);
  }
  executeQuestAllySkill(wave) {
    return this.#questSession.executeQuestAllySkill(wave);
  }
  takeQuestAction(wave) {
    return this.#questSession.takeQuestAction(wave);
  }
  beginQuestStep(wave) {
    return this.#questSession.beginQuestStep(wave);
  }
  advanceQuestWave(wave, storage, onRetired, current) {
    return this.#questSession.advanceQuestWave(wave, storage, onRetired, current);
  }
  finalizeQuest(wave, storage) {
    return this.#questSession.finalizeQuest(wave, storage);
  }
  finalizeQuestDefeat(wave, storage) {
    return this.#questSession.finalizeQuestDefeat(wave, storage);
  }
  retryQuestWave(wave, storage, current, beforeAllocation) {
    return this.#questSession.retryQuestWave(wave, storage, current, beforeAllocation);
  }
  retrySavedQuest(expectedDigest, current, beforeAllocation, expectedGeneration) {
    return this.#questSession.retrySavedQuest(expectedDigest, current, beforeAllocation, expectedGeneration);
  }
  abandonDefeatedQuest(wave, storage, current) {
    return this.#questSession.abandonDefeatedQuest(wave, storage, current);
  }
  updateEnemyDisplay(saved, selection) {
    return JSON.parse(this.#core.update_enemy_display(saved, JSON.stringify(selection), this.#displayModels.active()));
  }
  removeEnemyDisplay(saved, key) {
    return JSON.parse(this.#core.remove_enemy_display(saved, JSON.stringify(key)));
  }
  enemyDisplayChoices() { return JSON.parse(this.#core.enemy_display_choices()); }
  activeDisplayModels() { return JSON.parse(this.#displayModels.active()); }
  async loadDisplayModel(id, file, assets, options) {
    return this.#displayModels.load(id, file, assets, options);
  }
  invalidateDisplayModel(id, expected) {
    return this.#displayModels.invalidate(id, expected);
  }
  updateCharacterDisplay(saved, selection, remove = false) {
    return JSON.parse(this.#core.update_character_display(saved, JSON.stringify(selection), this.#displayModels.active(), remove));
  }
  resolveCharacterDisplay(saved, characterId, orientation) {
    return JSON.parse(this.#core.resolve_character_display(saved, JSON.stringify([characterId, orientation]), this.#displayModels.active()));
  }
  characterMovementModel(saved, characterId, orientation) {
    return this.#displayModels.movementModel(this.resolveCharacterDisplay(saved, characterId, orientation));
  }
  enemyMovementModel(saved, questId, enemyId, orientation) {
    return this.#displayModels.movementModel(JSON.parse(this.#core.resolve_enemy_display(saved,
      JSON.stringify([questId, enemyId, orientation]), this.#displayModels.active())));
  }
  async prepareCharacterFallback(staticEntry, options) {
    return this.#characterFallback.prepare(staticEntry, options);
  }

  async needsInitialGameData() {
    if (this.#clientBuild) return this.#published === null;
    if (!this.#source) return false;
    try {
      const control = await opfsDirectory(["cache", "game_assets"]);
      await control.getFileHandle("candidate.json");
      return false;
    } catch (error) {
      if (error.name === "NotFoundError") return true;
      throw error;
    }
  }

  async readCharacterFallbackImage(options) {
    return this.#characterFallback.readImage(options);
  }

  async prepare({redownload = false, onProgress = () => {}, signal, repairKinds, featureKinds} = {}) {
    const activeWaveStatus = () => {
      if (redownload) return deferredGameAssetsSwitch();
      const status = this.status;
      return featureKinds ? {...status, featurePrepared:Boolean(this.#published)} : status;
    };
    if (this.#questSession.activeWave) return activeWaveStatus();
    if (this.#clientBuild) {
      // A later scan must see any repairs completed by the preceding preparation.
      const prepared = this.#fixedPreparation.then(() => this.#questSession.activeWave
        ? activeWaveStatus()
        : this.#prepareBuildData(redownload, onProgress, signal, repairKinds, featureKinds));
      this.#fixedPreparation = prepared;
      return prepared;
    }
    if (!navigator.locks) return fail("ゲームデータの排他保存を利用できません。");
    const result = await withGameAssetsWriter(async () => {
      const prepared = await boundary(() => this.#prepare(redownload, onProgress, signal));
      const status = prepared.ok ? prepared.value : prepared;
      if (!this.#published) this.#core.set_status(JSON.stringify(status));
      return status;
    });
    return result.ok ? result.value : result;
  }
  async #prepareBuildData(redownload, onProgress, signal, repairKinds, featureKinds) {
    const marker = {source:this.#source, build:this.#build, revision:this.#clientBuild.gameAssetsHash,
      clientBuildId:this.#clientBuild.id, materialized:true, unavailable:[]};
    const attempt = await boundary(async () => {
      signal?.throwIfAborted();
      const raw = await readVerifiedCatalogManifest(marker, "missing_saved_file");
      if (!raw.ok) return raw;
      const parsed = parseGameAssetsManifest(this.#wasm, raw.value);
      if (!parsed.ok) return parsed;
      const {text} = parsed.value;
      // Fixed Build Scene files are verified and repaired through the Scene loader.
      const entries = parsed.value.files.filter(entry => entry.kind !== "scene_json");
      if (!redownload && featureKinds) {
        const required = entries.filter(entry => entry.kind.endsWith("_csv") || featureKinds.includes(entry.kind));
        const pending = required.filter(entry => !this.#verifiedCatalogPaths.has(entry.path));
        if (!pending.length && this.#published) return {...this.status, featurePrepared:true};
        const saved = await collectSavedEntries(this.#wasm, null, pending, marker, onProgress, signal);
        if (!saved.ok) return saved;
        const files = {...this.#verifiedCatalogFiles, ...saved.value.files};
        const featureManifest = JSON.parse(text);
        // Quest display inputs are mandatory only when the Quest feature is requested.
        const displayKinds = ["character_quest_display_json", "skill_quest_display_json"];
        featureManifest.files = featureManifest.files.filter(entry => !displayKinds.includes(entry.kind) ||
          featureKinds.includes(entry.kind) || Object.hasOwn(files, entry.path));
        const result = this.#validate(JSON.stringify(featureManifest), files, saved.value.failures,
          {...marker, materialized:false}, pending.length);
        if (result.kind !== "corrupt") {
          this.#verifiedCatalogFiles = files;
          const failed = new Set(saved.value.failures.map(failure => failure.path));
          for (const entry of pending) if (!failed.has(entry.path)) this.#verifiedCatalogPaths.add(entry.path);
          result.featurePrepared = true;
        }
        return result;
      }
      const saved = await collectSavedEntries(this.#wasm, null, entries, marker, onProgress, signal);
      if (!saved.ok) return saved;
      const {files} = saved.value;
      const failures = saved.value.failures.map(failure => this.#unreadableFixedFeatures.get(failure.path) ?? failure);
      signal?.throwIfAborted();
      if (redownload && failures.length) {
        this.#verifiedCatalogFiles = {};
        this.#verifiedCatalogPaths.clear();
        const repairs = await withGameAssetsWriter(async () => {
          if (this.#questSession.activeWave) return deferredGameAssetsSwitch();
          const outcomes = await repairFixedFeatureFiles(this.#wasm, this.#clientBuild,
            {manifest:text, entries, failures, files, onProgress, signal, repairKinds});
          const currentBuild = await isActiveBuildWritable(this.#clientBuild);
          signal?.throwIfAborted();
          if (!currentBuild) return {...fail("修復中に使用中のBuildが変更されました。"),
            kind:"deferred", diagnostic:"active_build_changed"};
          for (const failure of outcomes) {
            if (failure.kind !== "invalid_published_data") continue;
            // Memoize byte or table-shape failures within this immutable Build. Missing references can become resolvable.
            if (failure.diagnostic === "invalid_utf8" ||
                (failure.diagnostic?.startsWith("invalid_gacha") && !failure.diagnostic.includes("unknown CharacterID")))
              this.#unreadableFixedFeatures.set(failure.path, failure);
          }
          return this.#validate(text, files, outcomes, marker, entries.length);
        });
        return repairs.ok ? repairs.value : repairs;
      }
      const result = this.#validate(text, files, failures, marker, entries.length);
      if (result.kind !== "corrupt") {
        this.#verifiedCatalogFiles = files;
        this.#verifiedCatalogPaths = new Set(Object.keys(files));
      }
      return result;
    });
    return attempt.ok ? attempt.value : attempt;
  }
  async stageRevision({source, manifest, sharedAssets}, onProgress = () => {}) {
    const validated = assetPolicy("source", source);
    if (!validated.ok) return validated;
    const result = await withGameAssetsWriter(() =>
      this.#stageCandidate({source:validated.value, manifest, sharedAssets, onProgress, stageOnly:true}));
    return result.ok ? result.value : result;
  }
  async #prepare(redownload, onProgress, signal) {
    signal?.throwIfAborted();
    const saved = !redownload || !this.#published ? await this.#local(onProgress, signal) : null;
    const activated = await this.#activateStagedRevision(onProgress, signal);
    if (activated) return activated;
    if (!redownload) {
      // Only an absent local collection triggers initial acquisition. Corruption is explicit retry.
      if (saved.code !== "GAME_ASSET_CANDIDATE_NOT_STORED") return saved;
    }
    signal?.throwIfAborted();
    onProgress("ゲームデータの目録を確認中", 0, null);
    const received = await this.#distributionManifest(signal);
    if (!received.ok) return received;
    return this.#stageCandidate({source:this.#source, manifest:received.value, redownload, onProgress, signal});
  }
  #activateStagedRevision(onProgress, signal) {
    return activateStagedRevision({
      wasm:this.#wasm,
      source:this.#source,
      manifest:this.#metadata?.manifest,
      build:this.#build,
      readPublished:() => this.#published,
      readStage:(...args) => this.#readStage(...args),
      adoptCandidate:(candidate, marker) => this.#adoptCandidate(candidate, marker),
      isActiveCatalog:candidate => this.#core === candidate,
    }, onProgress, signal);
  }
  #stageCandidate(options) {
    return stageCatalogCandidate({
      wasm:this.#wasm,
      build:this.#build,
      readRejectedRevision:() => GameAssets.#rejectedRevision,
      rejectRevision:failure => { GameAssets.#rejectedRevision = failure; },
      readPublished:() => this.#published,
      readPublishedStage:() => this.#publishedStage(),
      catalogFailure:(...args) => this.#catalogFailure(...args),
      publishCandidate:(...args) => publishCatalogCandidate((candidate, marker) => this.#adoptCandidate(candidate, marker), ...args),
      isActiveCatalog:candidate => this.#core === candidate,
    }, options);
  }
  #adoptCandidate(candidate, marker) {
    const previousCore = this.#core;
    this.#core = candidate;
    this.#published = marker;
    previousCore.free();
  }
  async #publishedStage() {
    if (!this.#published) return null;
    const {source, revision} = this.#published;
    try {
      return await opfsDirectory(stagePath(source, revision));
    } catch (error) {
      if (error.name === "NotFoundError") return null;
      throw error;
    }
  }
  async #local(onProgress, signal) {
    onProgress("保存済みゲームデータの目録を確認中", 0, null);
    let marker;
    try {
      const control = await opfsDirectory(["cache", "game_assets"]);
      await recoverManagedRevision(control);
      marker = JSON.parse(DECODER.decode(await readFile(control, "candidate.json")));
    } catch (error) {
      if (error.reason === "writer_stop_unconfirmed") throw error;
      if (error.name === "NotFoundError") return {...fail("ゲームデータが未取得です。"),
        kind: "missing", code: "GAME_ASSET_CANDIDATE_NOT_STORED"};
      return corruptData("game_assets", MANIFEST, "invalid_local_marker");
    }
    if (!assetPolicy("revision", marker?.revision).ok) return corruptData("game_assets", MANIFEST, "invalid_revision");
    if (!assetPolicy("source", marker?.source).ok) return corruptData("game_assets", MANIFEST, "invalid_source");
    const saved = await boundary(() => this.#readStage(marker, onProgress, undefined, signal));
    signal?.throwIfAborted();
    return saved.ok ? saved.value : corruptData("game_assets", MANIFEST, "missing_file_or_invalid_encoding");
  }
  async #readStage({source, revision, build, unavailable = [], materialized = false}, onProgress, candidate, signal) {
    const stage = await opfsDirectory(stagePath(source, revision));
    const raw = await readVerifiedCatalogManifest({source, revision}, "missing_saved_file", stage);
    if (!raw.ok) return raw;
    const parsed = parseGameAssetsManifest(this.#wasm, raw.value);
    if (!parsed.ok) return parsed;
    const {text, files: entries} = parsed.value;
    const saved = await collectSavedEntries(this.#wasm, stage, entries, {unavailable, materialized}, onProgress, signal);
    signal?.throwIfAborted();
    if (!saved.ok) return saved;
    const {files, failures} = saved.value;
    return this.#validate(text, files, failures, {source, revision, build, unavailable, materialized}, entries.length, candidate);
  }
  #validate(manifest, files, failures, marker, total, candidate = this.#core) {
    if (candidate === this.#core && this.#questSession.activeWave) return this.status;
    const result = validateCatalog(candidate, manifest, files, failures);
    if (result.kind === "corrupt") return this.#catalogFailure(result, marker, failures);
    if (marker.materialized) result.publication = {stored:total - failures.length, total};
    candidate.set_status(JSON.stringify(result));
    if (candidate === this.#core) this.#published = marker;
    return result;
  }
  #catalogFailure(result, {source, revision, build}, failures) {
    const {outcome, rejectRevision} = describeCatalogFailure(result, source.commit_sha, failures,
      this.#published !== null);
    if (rejectRevision) GameAssets.#rejectedRevision = {revision, build, source, failure:outcome};
    return outcome;
  }
}

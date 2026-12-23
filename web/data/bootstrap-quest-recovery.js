import init, * as wasm from "../pkg/reorsg_client.js";
import {setRustCore} from "../shared/rust-core.js";
import {assetPolicy, boundary, digest as hashBytes, fail, ok, readOpfsFile} from "../shared/io.js";
import {deletionPolicy, generation, offlineTransaction, withLocks} from "../storage/offline-store.js";
import {LocalDeletion} from "../storage/deletion/local-deletion.js";
import {discardUnavailableCheckpoint, readQuestRecovery} from "../quest/storage/quest-storage.js";
import {updateQuestReward} from "../quest/storage/quest-reward-storage.js";
import {clearAcknowledgedStoryRecovery, finishStoryQuestReturn, readStoryViewingRecovery} from "../quest/storage/story-viewing-storage.js";
import {recoverQuestPartyEdit} from "../quest/party/quest-party-storage.js";
import {reportError} from "../shared/error-log.js";
import {collectSavedEntries, parseGameAssetsManifest, readVerifiedCatalogManifest} from "../game-data/catalog/game-assets-files.js";
import {validateCatalog} from "../game-data/catalog/game-assets-catalog-validation.js";
import {readCharacterRarities} from "../game-data/character/character-name-collections.js";
import {readGenerationDictionaryText} from "../game-data/dictionary/generation/dictionary-generation-files.js";
import {verifyStoredStoryEntry} from "../game-data/dictionary/runtime/story-asset-reader.js";
import {requireStoryIsolationPrerequisites} from "../quest/admission/story-isolation-probe.js";
import {matchesClientBuild} from "../distribution/build/runtime/client-build-storage.js";

const CHECKPOINT_REVIEW_REQUIRED = "保存状態が変更されました。再開データを確認し直してください。";
const UNRELATED_STORY_RECOVERY_FILE_KINDS = new Set(["scene_json", "gacha_json", "repository_data", "asset_dictionary"]);

export async function openBootstrapQuestRecovery({id, hash, activeRevision}) {
  const {active:preparedBuild} = await reorsgClientBuildState();
  if (!preparedBuild || preparedBuild.id !== id || preparedBuild.manifestHash !== hash ||
      (activeRevision !== undefined && preparedBuild.active_revision !== activeRevision))
    throw new Error("使用中のBuildが変更されました。保存状態の確認を開き直してください。");
  await init();
  setRustCore(wasm);
  const deletion = new LocalDeletion();
  return {
    inspect:() => recover(async (control, active) => {
      const inspected = await inspectOfflineRecovery(control, active);
      const latest = await reorsgClientBuildState();
      if (latest.pending || latest.preparing || latest.dictionaryJournal || !matchesClientBuild(latest.active, active))
        return changedRecoveryBuild();
      return inspected;
    }, {allowCheckpointJournal:true}),
    discard:(digest, kind, expectedGeneration, current) => recover(async control => {
      if (expectedGeneration !== deletionPolicy("guard", control, null))
        return fail(CHECKPOINT_REVIEW_REQUIRED);
      return discardUnavailableCheckpoint(digest, kind, current, expectedGeneration);
    }),
    reward:(runId, acknowledge, plan = null, current, expectedGeneration) => recover(async control => {
      if (expectedGeneration !== deletionPolicy("guard", control, null))
        return fail("保存状態が変更されました。報酬を確認し直してください。");
      const received = await updateQuestReward(runId, acknowledge, plan, current, expectedGeneration);
      if (received.ok && acknowledge && !received.value.checkpointCleanupError && !received.value.questCleanupError) {
        const generation = deletionPolicy("guard", control, null);
        const cleared = await finishStoryQuestReturn(generation, runId, received.value.quest_id);
        if (!cleared.ok) reportError("STORY_RETURN_RECOVERY_FAILED", {
          component:"quest", operation:"clear_acknowledged_story_return",
          detail:{diagnostic:cleared.code ?? cleared.reason}, exception:cleared.exception,
        });
      }
      return received;
    }),
    previewCheckpointReset:(digest, expectedGeneration) => recover(async control => {
      if (expectedGeneration !== deletionPolicy("guard", control, null))
        return fail(CHECKPOINT_REVIEW_REQUIRED);
      const plan = await deletion.preview({categories:["checkpoint"], assetPaths:[]});
      if (plan.generation !== expectedGeneration || !checkpointOnly(plan))
        return fail(CHECKPOINT_REVIEW_REQUIRED);
      const observed = plan.files[0]?.sha256 ?? await hashBytes(new TextEncoder().encode(plan.state.quest_checkpoint));
      if (observed !== digest)
        return fail(CHECKPOINT_REVIEW_REQUIRED);
      return ok(plan);
    }),
    resetCheckpoint:(plan, current) => recover(async () => {
      if (!checkpointOnly(plan)) return fail("初期化する保存区分を確認できません。");
      return checkpointResetResult(await deletion.execute(plan, current));
    }),
    resumeCheckpointReset:operationId => recover(async control => {
      if (!control.pending || control.pending.id !== operationId)
        return fail(CHECKPOINT_REVIEW_REQUIRED);
      return checkpointResetResult(await deletion.resume(operationId));
    }, {allowCheckpointJournal:true}),
  };

  async function recover(work, {allowCheckpointJournal = false} = {}) {
    const result = await boundary(() => withLocks(["reorsg-client-build-check"], async () => {
      const {active, pending, preparing, dictionaryJournal} = await reorsgClientBuildState();
      if (pending || preparing || dictionaryJournal)
        return fail("更新処理中のため保存データを操作できません。更新または更新の復旧が終わってから再試行してください。");
      if (!matchesClientBuild(active, preparedBuild)) return changedRecoveryBuild();
      const saved = await boundary(() => offlineTransaction((_state, control) => ({answer:control}),
        false, {existingOnly:true}));
      if (!saved.ok) return Object.assign(saved, {
        error:"保存データの形式または削除状態を確認できません。保存データは保持されています。",
        diagnostic:"quest_recovery_save_unverified",
      });
      if (saved.value.pending) {
        if (!allowCheckpointJournal || !checkpointOnly(deletionPolicy("resume", saved.value, [])))
          return fail("別のデータ削除が未完了です。保存データは保持されています。");
      }
      return work(saved.value, active);
    }));
    return result.ok ? result.value : result;
  }
}

function changedRecoveryBuild() {
  return {...fail("使用中のBuildが変更されました。保存状態の確認を開き直してください。"), kind:"read_only_recovery"};
}

async function inspectOfflineRecovery(control, active) {
  if (control.pending) return ok({kind:"checkpoint_reset_pending", operationId:control.pending.id});
  const expectedGeneration = deletionPolicy("guard", control, null);
  const quest = await inspectQuestRecovery(expectedGeneration);
  if (!quest.ok || quest.value.kind !== "home") return quest;
  const party = await recoverQuestPartyEdit();
  if (!party.ok) return {...party, exception:party.exception, diagnostic:"quest_party_edit_recovery_failed"};
  // Quest recovery may have just removed the checkpoint for an acknowledged reward.
  const cleaned = await clearAcknowledgedStoryRecovery();
  if (!cleaned.ok) return {...cleaned, exception:cleaned.exception, diagnostic:"story_viewing_recovery_unverified"};
  const story = await readStoryViewingRecovery(quest, expectedGeneration, (target, parties, economy) =>
    verifyStoryRecoveryTarget(active, target, parties, economy));
  if (story.ok && story.value.kind === "quest") {
    const next = await inspectQuestRecovery(expectedGeneration);
    if (next.ok && next.value.kind === "home")
      return {...fail(CHECKPOINT_REVIEW_REQUIRED), code:"QUEST_RECOVERY_SAVE_CHANGED"};
    return next;
  }
  if (story.code !== "STORAGE_BUSY") {
    const current = await verifyRecoveryGeneration(expectedGeneration);
    // A failed generation read cannot replace an earlier failure that exposed no Quest details.
    if (!current.ok && (story.ok || story.storyQuestUnverified || !current.exception)) return current;
  }
  if (!story.ok) return {...story, exception:story.exception,
    diagnostic:story.diagnostic ?? "story_viewing_recovery_unverified"};
  if (story.value.kind === "none") return quest;
  return ok({kind:"story_viewing_pending", questId:story.value.quest_id, completed:story.value.completed,
    partyNeedsReview:story.value.partyNeedsReview, hasPartyAlternatives:story.value.hasPartyAlternatives,
    entryIssue:story.value.entryIssue});
}

async function inspectQuestRecovery(expectedGeneration) {
  const attempt = await boundary(readQuestRecovery);
  if (!attempt.ok) return {...attempt, exception:attempt.exception, diagnostic:"quest_recovery_save_unverified"};
  const quest = attempt.value;
  const resettable = !quest.ok && quest.kind === "corrupt" && Boolean(quest.checkpointDigest);
  if (!quest.ok && !resettable) {
    if (quest.exception && !quest.diagnostic)
      return {...quest, exception:quest.exception, diagnostic:"quest_recovery_save_unverified"};
    return quest;
  }
  const current = await verifyRecoveryGeneration(expectedGeneration);
  if (!current.ok) return current;
  if (resettable) return {...quest, saveGeneration:expectedGeneration};
  if (!["reward", "resume_confirmation", "defeat_confirmation"].includes(quest.value.kind))
    return quest;
  return {...quest, value:{...quest.value, saveGeneration:expectedGeneration}};
}

async function verifyRecoveryGeneration(expectedGeneration) {
  const current = await boundary(generation);
  if (!current.ok) return {...current, exception:current.exception, code:"QUEST_RECOVERY_SAVE_CHANGED"};
  return current.value === expectedGeneration ? current
    : {...fail(CHECKPOINT_REVIEW_REQUIRED), code:"QUEST_RECOVERY_SAVE_CHANGED"};
}

async function verifyStoryRecoveryTarget(active, target, parties, economy) {
  const marker = {clientBuildId:active.id, build:active.manifestHash, revision:active.gameAssetsHash,
    materialized:true, unavailable:[]};
  const raw = await readVerifiedCatalogManifest(marker, "missing_saved_file");
  if (!raw.ok) return raw;
  const parsed = parseGameAssetsManifest(wasm, raw.value);
  if (!parsed.ok) return parsed;
  const entries = parsed.value.files.filter(entry => !UNRELATED_STORY_RECOVERY_FILE_KINDS.has(entry.kind));
  const saved = await collectSavedEntries(wasm, null, entries, marker, () => {});
  if (!saved.ok) return saved;
  const catalog = new wasm.GameAssetsCore();
  try {
    const status = validateCatalog(catalog, parsed.value.text, saved.value.files, saved.value.failures);
    if (status.kind === "corrupt") return status;
    catalog.set_status(JSON.stringify(status));
    const quest = JSON.parse(catalog.quest_ready(JSON.stringify(target.quest_id)));
    if (!quest.ok) return quest;
    const route = JSON.parse(catalog.require_quest_route(target.quest_id));
    if (!route.ok) return route;
    const unlocked = JSON.parse(target.completed
      ? catalog.story_quest_start_unlocked(economy, target.quest_id)
      : catalog.story_quest_viewing_unlocked(economy, target.quest_id));
    if (!unlocked.ok) return unlocked;
    if (unlocked.value === false)
      return {...fail(target.completed
        ? "前の話が未クリアのため出撃できません。閲覧完了の記録は保持されています。"
        : "前の話が未クリアのため閲覧を再開できません。途中の閲覧記録は保持されています。"),
        code:"QUEST_STORY_PREDECESSOR_UNCLEARED"};
    if (unlocked.value !== true)
      return {...fail(target.completed
        ? "出撃条件を確認できません。閲覧完了の記録は保持されています。"
        : "閲覧の解放条件を確認できません。途中の閲覧記録は保持されています。"),
        code:"QUEST_STORY_UNLOCK_UNVERIFIED"};
    const party = parties === null ? ok({partyNeedsReview:true, hasPartyAlternatives:false})
      : await verifyStoryRecoveryParty(catalog, active, target, parties, economy);
    if (!party.ok || target.completed) return party;
    const entry = await boundary(async () => {
      await verifyStoredStoryEntry(active.dictionary);
      await requireStoryIsolationPrerequisites();
    });
    if (entry.ok) return party;
    const issue = entry.code ?? entry.reason ?? (typeof entry.exception === "string" ? entry.exception : "");
    const entryIssue = /^[a-z][a-z0-9_]{0,63}$/i.test(issue) ? issue : "story_entry_verification_failed";
    reportError("STORY_RECOVERY_ENTRY_UNVERIFIED", {
      component:"quest", operation:"verify_story_recovery_entry",
      detail:{diagnostic:entryIssue.toLowerCase(), quest_id:target.quest_id, path:entry.exception?.assetPath},
      exception:entry.exception,
    });
    return ok({...party.value, entryIssue});
  } finally {
    catalog.free();
  }
}

async function verifyStoryRecoveryParty(catalog, active, target, parties, economy) {
  const {party_id:partyId, quest_id:questId, completed} = target;
  // Completed story viewing permits reselection from the current sortie candidates.
  const selection = completed ? undefined : partyId;
  const ids = JSON.parse(catalog.saved_quest_follower_rank_ids(parties, economy, selection));
  if (!ids.ok) return ids;
  let ranks = new Map();
  if (ids.value.length) {
    const dictionary = assetPolicy("dictionaryGeneration", JSON.stringify(active.dictionary));
    if (!dictionary.ok) return dictionary;
    const {generation_id:generation} = dictionary.value;
    const reader = {
      assetImportDictionaryGeneration:() => generation,
      async importDictionary(extension) {
        return {generationId:generation, schema:dictionary.value.dictionary_schema_version,
          text:await readGenerationDictionaryText(dictionary.value, extension, readOpfsFile)};
      },
      readFile:readOpfsFile,
    };
    ranks = await readCharacterRarities(reader, ids.value, {storageLocked:true, propagateDictionaryReadFailure:true});
  }
  const projection = JSON.parse(catalog.project_sortie_placement(
    parties, economy, selection, JSON.stringify(Object.fromEntries(ranks)), undefined, questId));
  if (!projection.ok) return {...projection,
    diagnostic:projection.diagnostic ?? projection.code ?? "story_recovery_party_projection_failed"};
  if (completed) {
    const {eligible_ids:eligible} = projection.value;
    return ok({partyNeedsReview:!eligible.includes(partyId), hasPartyAlternatives:eligible.some(id => id !== partyId)});
  }
  return ok({partyNeedsReview:false, hasPartyAlternatives:false});
}

function checkpointResetResult(outcome) {
  if (outcome.complete) return ok(null);
  const failure = outcome.results.find(item => !item.ok);
  return {...failure, ...fail("再開データの初期化が未完了です。未完了分を再試行してください。"),
    diagnostic:failure.code ?? "quest_checkpoint_reset_incomplete"};
}

function checkpointOnly(plan) {
  return plan.categories?.length === 1 && plan.categories[0] === "checkpoint" &&
    (plan.state?.quest_checkpoint !== undefined
      ? plan.files?.length === 0 && typeof plan.state.quest_checkpoint === "string"
      : plan.files?.length === 1 && plan.files[0].path === ".cache/quest.json" && plan.files[0].category === "checkpoint");
}

import {corruptData, invalidPublishedData} from "../manifest/distribution-errors.js";
import {distributionBaseUrl} from "../../shared/distribution-url.js";
import {GAME_ASSETS_MANIFEST_PATH, GAME_ASSETS_SOURCE_PATH} from "../../game-data/catalog/asset-source.js";
import {QUEST_RUN_LOCK, ASSET_STORAGE_WRITE_LOCKS, allocateLocalId, withLocks} from "../../storage/offline-store.js";
import {assetPolicy, boundary, fail, ok} from "../../shared/io.js";
import {rustCore} from "../../shared/rust-core.js";
import {cacheDistributionManifest, cacheFile, cacheStaticFile, indexedScenePaths, readActiveCacheName, readVerifiedScene, staticInventory,
  storeCachedStaticFile, writeStaticJournalStage} from "./distribution-files.js";
import {recoverStaticRevision, staticChanges} from "./distribution-recovery.js";
import {requestActivation} from "../distribution-worker.js";
import {trackDestinationWrites} from "../../storage/asset-writer-state.js";
import {questBlocksDataSwitch} from "../../quest/storage/quest-storage.js";
import {requireSettledAssetOperations} from "../../storage/asset-operation-guard.js";
import {fetchDictionaryPolicy, saveOperatorPolicy} from "../../game-data/dictionary/release/dictionary-update-policy.js";
import {switchStaticDictionary} from "../../game-data/dictionary/generation/dictionary-activation.js";
import {activeDictionaryMatchesManifest} from "../../game-data/dictionary/generation/dictionary-generation.js";
import {ACTIVE_DICTIONARY_PATH} from "../../game-data/dictionary/generation/dictionary-pointer.js";
import {dictionaryObsoletePaths} from "../../game-data/dictionary/generation/dictionary-relocation-recovery.js";
import {planStaticDictionaryReplacement} from "../../game-data/dictionary/generation/dictionary-replacement-plan.js";
import {activeCacheKey, staticUpdateJournalKey, activeCacheName, revisionPattern, stagingPrefix, staticPrefix,
  staticManifestPath} from "./distribution-cache-names.js";


export async function activateStagedDistribution(version, clientBuildId, dictionaryCandidate = null, current = () => true) {
  const locks = [QUEST_RUN_LOCK, "offline-economy-write", "reorsg-quest-party", ...ASSET_STORAGE_WRITE_LOCKS];
  const result = await boundary(() => withLocks(locks, async () => {
    if (await questBlocksDataSwitch()) return {...fail("クエストの再開データや未確認の報酬があるため、配布データの切り替えを保留しています。"), kind:"deferred"};
    return publishStagedDistribution(version, clientBuildId, dictionaryCandidate, current);
  }));
  return result.ok ? result.value : result;
}

async function planDistributionDictionary(staging, files, baseUrl, candidate) {
  const manifest = files.get(GAME_ASSETS_MANIFEST_PATH);
  if (!manifest) return ok(null);
  const decoder = new TextDecoder("utf-8", {fatal:true});
  const bytes = await cacheFile(staging, manifest, baseUrl);
  const metadata = JSON.parse(rustCore().validate_game_assets_manifest(decoder.decode(bytes)));
  if (!metadata.ok) return invalidPublishedData("game_assets", manifest.path, metadata.error);
  if (await activeDictionaryMatchesManifest(metadata.value.files)) return ok(null);
  if (candidate) {
    const sourceBytes = await cacheFile(staging, files.get(GAME_ASSETS_SOURCE_PATH), baseUrl);
    const source = assetPolicy("sourceText", decoder.decode(sourceBytes));
    if (!source.ok) return invalidPublishedData("game_assets", GAME_ASSETS_SOURCE_PATH, source.error);
    const replacement = await planStaticDictionaryReplacement(candidate.generation, source.value, metadata.value.files, candidate);
    if (replacement) {
      const index = decoder.decode(await cacheFile(staging, files.get("assets/scene/scene_index.json"), baseUrl));
      const scene = await readVerifiedScene(staging, files, baseUrl, indexedScenePaths(index, files).get("title"));
      if (!scene.ok) return scene;
      const validated = await candidate.validateTitle(scene.value, replacement.next);
      return validated.ok ? ok({replacement}) : validated;
    }
  }
  return {...fail("修正版の素材辞書で保存済み素材の確認が必要です。"),
    kind:"deferred", code:"ASSET_DICTIONARY_REVISION_MISMATCH"};
}

async function prepareActivationCache(staging, next, version, baseUrl) {
  const cache = await caches.open(staticPrefix + version);
  for (const entry of next.files.values()) {
    const bytes = await cacheFile(staging, entry, baseUrl);
    await cacheStaticFile(cache, new URL("./" + entry.path, baseUrl), bytes, entry.content_type);
  }
  await cacheDistributionManifest(cache, new URL("./" + staticManifestPath, baseUrl), next.bytes, version);
  return cache;
}

async function publishStagedDistribution(version, clientBuildId, dictionaryCandidate, current) {
  if (!revisionPattern.test(version)) return fail("起動データの識別情報が不正です。");
  const baseUrl = distributionBaseUrl();
  const control = await caches.open(activeCacheName);
  await recoverStaticRevision(control, baseUrl);
  await requireSettledAssetOperations();
  const oldName = await readActiveCacheName(control, new URL(activeCacheKey, baseUrl));
  if (!oldName?.startsWith(staticPrefix)) return fail("使用中の起動データが見つかりません。");
  if (oldName === staticPrefix + version) return ok(null);
  const staging = await caches.open(stagingPrefix + version);
  const next = await staticInventory(staging, version, baseUrl);
  const html = await cacheFile(staging, next.files.get("index.html"), baseUrl);
  const document = new DOMParser().parseFromString(new TextDecoder("utf-8", {fatal:true}).decode(html), "text/html");
  if (document.querySelector('meta[name="client-build-id"]')?.content !== String(clientBuildId))
    return corruptData("manifest", "index.html", "client_build_id_mismatch");
  const dictionary = await planDistributionDictionary(staging, next.files, baseUrl, dictionaryCandidate);
  if (!dictionary.ok) return dictionary;
  const oldCache = await caches.open(oldName);
  const previous = await staticInventory(oldCache, oldName.slice(staticPrefix.length), baseUrl);
  const replacement = await staticChanges(previous.files, next.files);
  for (const path of replacement.replaced) await cacheFile(oldCache, previous.files.get(path), baseUrl);
  const cache = await prepareActivationCache(staging, next, version, baseUrl);
  const operationId = await allocateLocalId("operation_id");
  const journalUrl = new URL(staticUpdateJournalKey, baseUrl);
  const journal = {operation_id:operationId, target_identity:{unit:"client", version}, base_active_revision:oldName,
    manifest_path:staticManifestPath, manifest_sha256:version, replacement,
    ...(dictionary.value && {dictionary:dictionary.value.replacement})};
  const entries = [...replacement.created, ...replacement.replaced].map(path => next.files.get(path));
  const destinations = entries.map(entry => "./" + entry.parts.join("/"));
  if (journal.dictionary)
    destinations.push(ACTIVE_DICTIONARY_PATH, ...await dictionaryObsoletePaths(journal.dictionary, operationId, true));
  if (journal.dictionary) {
    const operator = await fetchDictionaryPolicy();
    if (!operator.ok) return Object.assign(operator, {kind:"deferred",
      diagnostic:operator.diagnostic ?? "operator_policy_unavailable"});
    await saveOperatorPolicy(operator.value.text, {locked:true});
    if (!operator.value.enabled) return {...fail("運営が素材辞書の更新を停止しています。"),
      kind:"deferred", diagnostic:"operator_dictionary_update_disabled"};
  }
  if (!current()) return {...fail("配布データの確認画面が更新されました。"),
    kind:"deferred", diagnostic:"revision_view_changed"};
  await writeStaticJournalStage(control, journalUrl, journal, "staging");
  try {
    await trackDestinationWrites(operationId, destinations, async () => {
      for (const entry of entries) await storeCachedStaticFile(cache, entry, baseUrl);
      if (journal.dictionary) {
        await switchStaticDictionary(journal.dictionary, true);
      }
    });
    await writeStaticJournalStage(control, journalUrl, journal, "verified");
    const worker = (await navigator.serviceWorker.ready).active;
    if (!worker) throw new Error("オフライン起動の更新を確定できませんでした。");
    const activated = await requestActivation(worker, version, operationId, true);
    if (activated === null) return fail("起動データの切り替え結果を確認できません。再起動時に確認します。");
    if (!activated) throw new Error("オフライン起動の更新を確定できませんでした。");
  } catch (error) {
    await recoverStaticRevision(control, baseUrl);
    throw error;
  }
  await writeStaticJournalStage(control, journalUrl, journal, "committed");
  return ok(null);
}

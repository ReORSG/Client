import {assetPathKeys, assetPolicy, boundary, fail, ok, opfsDirectory, readOpfsFileIfPresent} from "../../shared/io.js";
import {questBlocksDataSwitch} from "../../quest/storage/quest-storage.js";
import {QUEST_RUN_LOCK, ASSET_STORAGE_WRITE_LOCKS, offlineTransaction, withLocks} from "../storage/offline-store.js";
import {requireSettledAssetOperations} from "../storage/asset-operation-guard.js";
import {prepareVersionedDictionary} from "../dictionary/dictionary-generation.js";
import {readActiveRecord} from "../dictionary/dictionary-pointer.js";
import {planStaticDictionaryReplacement} from "../dictionary/dictionary-replacement-plan.js";
import {managedAssetPathKeys} from "../managed-assets/managed-asset-paths.js";
import {openBuildFile} from "./client-build-storage.js";
import {DICTIONARY_DIGESTS_PATH, GAME_ASSETS_SOURCE_PATH} from "../game-assets/asset-source.js";
import {fetchDictionaryPolicy, readDictionaryPolicy, saveOperatorPolicy} from "../dictionary/dictionary-update-policy.js";
import {controlCandidateBuild, requestBuildWorker} from "../distribution/distribution-worker.js";
import {checkPublishedClientBuild, readPreparedClientBuild} from "./client-build-manifests.js";
import {stageClientBuild} from "./client-build-candidate.js";
import {cacheFile, staticInventory} from "../distribution/distribution-files.js";
import {staticPrefix} from "../distribution/distribution-cache-names.js";
import {verifyBuildDictionaryCompatibility} from "../dictionary/build-dictionary-compatibility.js";
import {checkDictionaryRelease, stageDictionaryRelease} from "../dictionary/dictionary-release.js";
import {runIsolatedSaveProbe} from "./isolated-save-probe.js";

function defer(message, diagnostic) {
  return {...fail(message), kind:"deferred", diagnostic};
}

const saveProbeMessages = {
  save_probe_active_cache_missing:"使用中のBuildの検証済み復旧データがなく、保存データの互換性を確認できません。",
  save_probe_database_version_mismatch:"使用中のBuildと候補Buildで保存データベースの形式が一致しません。",
  save_probe_quest_placement_invalid:"候補Buildで保存したクエスト編成の形式を確認できませんでした。",
  save_probe_timeout:"候補Buildでの保存データ検証が制限時間内に完了しませんでした。",
};

function saveProbeFailure(diagnostic, path = "static_manifest.json") {
  const message = saveProbeMessages[diagnostic] ?? "候補Buildで既存の保存データを安全に読み込めることを確認できませんでした。";
  return {...defer(message, "save_compatibility_unverified"),
    path, logContext:{stage:"verify_save_compatibility", candidate_diagnostic:diagnostic}};
}

async function probeSaveReader(scope, active, candidate, staged, releaseFiles) {
  const cacheName = active.cacheName ?? staticPrefix + active.manifestHash;
  if (!await caches.has(cacheName))
    return saveProbeFailure("save_probe_active_cache_missing");
  const cache = await caches.open(cacheName);
  const previous = await staticInventory(cache, active.manifestHash, scope, {recorded:true});
  const stagedCache = await caches.open(staged.cacheName);
  const inventory = await staticInventory(stagedCache, candidate.manifestHash, scope);
  const storageEntry = files => files.get("data/storage/offline-store.js");
  const currentStore = await cacheFile(cache, storageEntry(previous.files), scope);
  const candidateStore = await cacheFile(stagedCache, storageEntry(inventory.files), scope);
  const decoder = new TextDecoder("utf-8", {fatal:true});
  const existing = decoder.decode(currentStore);
  const declared = /^const OFFLINE_DATABASE_VERSION = ([1-9][0-9]*);\r?$/m;
  const currentVersion = declared.exec(existing)?.[1];
  if (!currentVersion || declared.exec(decoder.decode(candidateStore))?.[1] !== currentVersion)
    return saveProbeFailure("save_probe_database_version_mismatch", "data/storage/offline-store.js");
  const saved = await offlineTransaction((state, control) => ({answer:{state, control}}), false, {existingOnly:true});
  const names = {
    party:"quest_party.json",
  };
  await Promise.all(Object.entries(names).map(async ([key, filename]) => {
    const file = await readOpfsFileIfPresent(["settings", filename]);
    saved[key] = file ? await file.text() : null;
  }));
  const wasm = await cacheFile(stagedCache, inventory.files.get("pkg/reorsg_client_bg.wasm"), scope);
  const moduleBytes = await cacheFile(stagedCache, inventory.files.get("pkg/reorsg_client.js"), scope);
  const runnerEntry = inventory.files.get("data/client-build/client-build-save-probe.js");
  const runner = await cacheFile(stagedCache, runnerEntry, scope);
  const url = new URL(`__build_probe/${candidate.manifestHash}/frame.html`, scope).href;
  const input = {
    runner:decoder.decode(runner), moduleBytes, wasm, saved, manifest:staged.managed.manifest, files:staged.managed.files,
  };
  if (releaseFiles) delete staged.managed.files;
  const result = await runIsolatedSaveProbe(url, input);
  if (result?.ok) return ok(null);
  const diagnostic = typeof result?.diagnostic === "string" && /^save_probe_[a-z_]+$/.test(result.diagnostic)
    ? result.diagnostic : "save_probe_result_unavailable";
  return saveProbeFailure(diagnostic, diagnostic === "save_probe_quest_placement_invalid"
    ? "settings/quest_party.json" : "static_manifest.json");
}

async function resolveDictionary(candidate, staged, scope, active, localOnly) {
  const {entries} = staged.managed;
  if (candidate.generation) {
    const checked = assetPolicy("dictionaryGeneration", JSON.stringify(active.dictionary ?? null));
    if (!checked.ok) return defer("使用中の素材辞書を確認できません。", "active_dictionary_missing");
    return resolveFixedDictionary({...candidate, cacheName:staged.cacheName}, scope, checked.value, entries, localOnly);
  }
  const current = await readActiveRecord(await opfsDirectory(["assets", "dict"]));
  if (!current) return defer("使用中の素材辞書を確認できません。", "active_dictionary_missing");
  if (assetPolicy("dictionaryMatchesManifest", current, entries).value) return ok({record:current, plan:null});
  const source = assetPolicy("sourceText", await (await openBuildFile(candidate.id, GAME_ASSETS_SOURCE_PATH)).text());
  if (!source.ok) return source;
  const operator = await fetchDictionaryPolicy();
  if (!operator.ok) return defer("運営の辞書更新設定を確認できないため、更新を保留します。", "operator_policy_unavailable");
  await saveOperatorPolicy(operator.value.text, {locked:true});
  if (!operator.value.enabled)
    return defer("運営が素材辞書の更新を停止しています。", "operator_dictionary_update_disabled");
  if (!(await readDictionaryPolicy()).automatic &&
      !window.confirm("候補Buildには更新された素材辞書が含まれています。辞書も更新しますか？"))
    return defer("素材辞書の更新を確認するまで、Clientの更新を保留します。", "dictionary_update_deferred");
  const digestListText = await (await openBuildFile(candidate.id, DICTIONARY_DIGESTS_PATH)).text();
  const dictionary = await prepareVersionedDictionary({
    validationLevel:"digest_verified", digestListText,
    async readSource(path, limit) {
      const file = await openBuildFile(candidate.id, path);
      if (file.size > limit) throw new Error("Dictionary exceeds the permitted size");
      return file.arrayBuffer();
    },
  });
  return planDictionary(dictionary, source.value, entries);
}

async function resolveFixedDictionary(candidate, scope, current, entries, localOnly) {
  const compatible = await verifyBuildDictionaryCompatibility(candidate, scope, current);
  if (compatible.ok) return ok({record:current, plan:null});
  if (compatible.kind !== "deferred" || localOnly && navigator.onLine === false) return compatible;
  const operator = await fetchDictionaryPolicy();
  if (!operator.ok) return defer("運営の辞書更新設定を確認できません。", "operator_policy_unavailable");
  await saveOperatorPolicy(operator.value.text, {locked:true});
  if (!operator.value.enabled) return defer("運営が素材辞書の更新を停止しています。", "operator_dictionary_update_disabled");
  if (!window.confirm("更新するBuildには別の素材辞書が必要です。Buildと辞書を一緒に更新しますか？"))
    return defer("素材辞書の同時更新を確認するまで、Clientの更新を保留します。", "dictionary_update_deferred");
  const published = await checkDictionaryRelease();
  if (!published.ok) return published;
  const incoming = published.value.manifest;
  if (incoming.dictionary_version <= (current.dictionary_version ?? 0) ||
      !candidate.generation.supported_dictionary_schema_versions.includes(incoming.dictionary_schema_version))
    return {...defer("更新するBuildに対応する新しい辞書が見つかりません。", "compatible_dictionary_release_unavailable"),
      path:compatible.path, logContext:{...compatible.logContext, candidate_diagnostic:compatible.diagnostic}};
  const staged = await stageDictionaryRelease(published.value, {locked:true});
  if (!staged.ok) return staged;
  const release = staged.value;
  const replacement = await planDictionary(release.generation, {
    commit_sha:release.sourceCommit, release_tag:null,
  }, entries, release, current);
  if (!replacement.ok) return replacement;
  const verified = await verifyBuildDictionaryCompatibility(candidate, scope, replacement.value.record, {
    previous:current,
  });
  return verified.ok ? replacement : verified;
}

async function planDictionary(dictionary, source, entries, release, activeDictionary) {
  const plan = await planStaticDictionaryReplacement(dictionary, source, entries, {
    release, activeDictionary,
  });
  return ok({record:plan.next, plan});
}

async function validateManagedDestinations(entries) {
  const known = await managedAssetPathKeys();
  const paths = entries.map(entry => entry.path.slice("./assets/".length));
  const keys = assetPathKeys(paths);
  for (const [index, path] of paths.entries()) {
    const key = keys[index];
    if (key === null || known.has(key)) continue;
    if (await readOpfsFileIfPresent(["assets", ...path.split("/")]))
      return {...defer("取り込み済み素材と候補Buildの保存先が重なっています。", "managed_asset_destination_conflict"),
        path:entries[index].path};
  }
  return ok(null);
}

export async function applyClientBuild({candidate, staged, active, scope, canApply, localOnly = false, onProgress = () => {}}) {
  const names = ["reorsg-client-build-check", QUEST_RUN_LOCK,
    "offline-economy-write", "reorsg-quest-party", ...ASSET_STORAGE_WRITE_LOCKS];
  const applied = await boundary(() => withLocks(names, async () => {
    if (!canApply() || await questBlocksDataSwitch())
      return defer("進行中のゲームや保存処理を終えてから、更新を適用してください。", "game_operation_active");
    const deletion = await offlineTransaction((_state, control) => ({answer:control.pending}), false, {existingOnly:true});
    if (deletion)
      return defer("保存データの削除を完了してから、更新を適用してください。", "local_deletion_pending");
    await requireSettledAssetOperations();
    const current = candidate.generation ? (await reorsgClientBuildState()).active : active;
    if (!current || current.id !== active.id || current.manifestHash !== active.manifestHash ||
        (active.active_revision !== undefined && current.active_revision !== active.active_revision))
      return defer("使用中の配布世代が変わりました。候補Buildを再確認してください。", "active_build_changed");
    if (localOnly) {
      const saved = await readPreparedClientBuild(current, scope);
      if (!saved.ok) return saved;
      if (saved.value?.id !== candidate.id || saved.value.manifestHash !== candidate.manifestHash)
        return defer("取得済みの更新候補が変わりました。もう一度確認してください。", "prepared_build_changed");
      let verified = await stageClientBuild(saved.value, scope, onProgress, {localOnly:true, includeSaveProbeFiles:true});
      if (!verified.ok && navigator.onLine !== false && ["missing", "corrupt"].includes(verified.kind))
        verified = await stageClientBuild(saved.value, scope, onProgress, {includeSaveProbeFiles:true});
      if (!verified.ok) return verified;
      staged = verified.value;
    } else if (!staged?.managed?.files) {
      const verified = await stageClientBuild(candidate, scope, onProgress, {localOnly:true, includeSaveProbeFiles:true});
      if (!verified.ok) return verified;
      staged = verified.value;
    }
    onProgress("保存データとの互換性を確認中", 0, 1);
    const compatible = await probeSaveReader(scope, active, candidate, staged, localOnly);
    if (!compatible.ok) return compatible;
    onProgress("保存データとの互換性を確認中", 1, 1);
    const safe = await validateManagedDestinations(staged.managed.entries);
    if (!safe.ok) return safe;
    onProgress("素材辞書との互換性を確認中", 0, 1);
    const dictionary = await resolveDictionary(candidate, staged, scope, current, localOnly);
    if (!dictionary.ok) return dictionary;
    onProgress("素材辞書との互換性を確認中", 1, 1);
    if (!localOnly) {
      const latest = await checkPublishedClientBuild(candidate);
      if (!latest.ok) return latest;
      if (latest.value.changed) return defer("公開Buildが変わりました。もう一度更新を確認してください。", "published_build_changed");
    }
    if (!await controlCandidateBuild(candidate.id, {prepared:localOnly}))
      return defer("候補のService Workerをまだ使用できません。しばらく待って再試行してください。", "worker_control_unavailable");
    if (!canApply())
      return defer("現在の画面から更新を適用できません。", "game_operation_active");
    const ownership = await requestBuildWorker("client-build-owner");
    if (ownership?.reason === "other_client_open")
      return defer("ほかのClientのタブやPWAウィンドウを閉じてから、更新を適用してください。", "other_client_open");
    if (!ownership?.ok) return fail("更新を実行するウィンドウを確認できませんでした。");
    try {
      if (candidate.generation) {
        const latestActive = (await reorsgClientBuildState()).active;
        if (latestActive?.manifestHash !== current.manifestHash ||
            latestActive?.active_revision !== current.active_revision)
          return defer("使用中の配布世代が変わりました。候補Buildを再確認してください。", "active_build_changed");
      }
      if (dictionary.value.plan) {
        if (candidate.generation) {
          const repeated = await verifyBuildDictionaryCompatibility({...candidate, cacheName:staged.cacheName}, scope,
            dictionary.value.record, {previous:current.dictionary});
          if (!repeated.ok) return repeated;
        }
        const permission = await fetchDictionaryPolicy();
        if (!permission.ok)
          return defer("運営の辞書更新許可を再確認できないため、更新を保留します。", "operator_policy_unavailable");
        await saveOperatorPolicy(permission.value.text, {locked:true});
        if (!permission.value.enabled)
          return defer("運営が素材辞書の更新を停止しています。", "operator_dictionary_update_disabled");
      }
      if (!canApply())
        return defer("現在の画面から更新を適用できません。", "game_operation_active");
      onProgress("試験起動を準備中", 0, 1);
      const result = await requestBuildWorker("client-build-begin", {
        candidate:{id:candidate.id, manifestHash:candidate.manifestHash, cacheName:staged.cacheName,
          gameAssetsHash:staged.managed.revision, dictionary:dictionary.value.record},
        expectedRevision:active.manifestHash, expectedBuildId:active.id, dictionaryOperation:null,
        expectedActiveRevision:current.active_revision,
      });
      if (result?.ok && result.trialId) return ok(result.trialId);
      const {pending} = await reorsgClientBuildState();
      if (pending?.owner === ownership.clientId && pending.candidate?.id === candidate.id)
        return ok(pending.id);
      return {...fail("Clientの更新を確定できませんでした。"), diagnostic:result?.reason ?? "worker_no_response"};
    } finally {
      await requestBuildWorker("client-build-release");
    }
  }));
  return applied.ok ? applied.value : applied;
}

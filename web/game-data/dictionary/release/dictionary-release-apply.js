import {assetPolicy, fail, ok} from "../../../shared/io.js";
import {syncDictionaryPointer} from "../generation/dictionary-pointer.js";
import {questBlocksDataSwitch} from "../../../quest/storage/quest-storage.js";
import {requireSettledAssetOperations} from "../../../storage/asset-operation-guard.js";
import {verifyBuildDictionaryCompatibility} from "../runtime/build-dictionary-compatibility.js";
import {recoverBuildDictionary} from "../../../distribution/build/update/client-build-dictionary-journal.js";
import {selectedClientBuild} from "../../../distribution/build/runtime/client-build-storage.js";
import {staticInventory} from "../../../distribution/cache/distribution-files.js";
import {requestBuildWorker} from "../../../distribution/distribution-worker.js";
import {checkDictionaryRelease, stageDictionaryRelease} from "./dictionary-release.js";
import {planStaticDictionaryReplacement} from "../generation/dictionary-replacement-plan.js";
import {automaticUpdatesEnabled, fetchDictionaryPolicy, readDictionaryUpdatePreference, saveOperatorPolicy} from "./dictionary-update-policy.js";
import {QUEST_RUN_LOCK, ASSET_STORAGE_WRITE_LOCKS, withLocks} from "../../../storage/offline-store.js";

function deferred(error, diagnostic) {
  return {...fail(error), kind:"deferred", diagnostic};
}

async function currentPolicy(locked, signal) {
  const operator = await fetchDictionaryPolicy(signal);
  signal?.throwIfAborted();
  if (!operator.ok) return deferred("運営の更新設定を確認できません。", "operator_policy_unavailable");
  await saveOperatorPolicy(operator.value.text, {locked});
  return operator.value.enabled ? ok(null)
    : deferred("運営が辞書の更新を停止しています。", "operator_dictionary_update_disabled");
}

export async function applyPublishedDictionary({
  canApply, stopRuntime, onProgress, manual = false, release, signal,
}) {
  const allowedLocally = async () =>
    manual || await automaticUpdatesEnabled() && await readDictionaryUpdatePreference();
  const build = selectedClientBuild();
  if (!build?.dictionary?.dictionary_version)
    return deferred("使用中の辞書の配布世代を確認できません。", "active_dictionary_missing");
  if (!await allowedLocally()) return ok({changed:false});
  const policy = await currentPolicy(false, signal);
  if (!await allowedLocally()) return ok({changed:false});
  if (!policy.ok) return policy;
  const published = release ? ok(release) : await checkDictionaryRelease(signal);
  if (!await allowedLocally()) return ok({changed:false});
  if (!published.ok) return published;
  const next = published.value.manifest.dictionary_version;
  const current = build.dictionary.dictionary_version;
  if (next < current || (next === current && published.value.hash === build.dictionary.manifest_sha256))
    return ok({changed:false});
  if (next === current)
    return {...fail("同じ辞書世代に異なる配布目録が公開されています。"), diagnostic:"dictionary_manifest_conflict"};
  signal?.throwIfAborted();
  if (!canApply()) return deferred("画面の状態が変わりました。", "game_operation_active");
  const acquired = await stageDictionaryRelease(published.value, {onProgress, expectedActive:build, signal});
  if (!acquired.ok) return acquired;
  const scope = (await navigator.serviceWorker.getRegistration())?.scope;
  if (!scope) return deferred("配布範囲を確認できません。", "worker_control_unavailable");

  signal?.throwIfAborted();
  if (!canApply()) return deferred("画面の状態が変わりました。", "game_operation_active");
  return withLocks(["reorsg-client-build-check", QUEST_RUN_LOCK, "offline-economy-write",
    "reorsg-quest-party", ...ASSET_STORAGE_WRITE_LOCKS], async () => {
    if (!canApply() || selectedClientBuild() !== build || await questBlocksDataSwitch())
      return deferred("進行中の操作が終わってから更新してください。", "game_operation_active");
    await requireSettledAssetOperations();
    if (!await allowedLocally()) return ok({changed:false});
    const ownership = await requestBuildWorker("dictionary-update-owner");
    if (!ownership?.ok)
      return deferred("ほかのClientを閉じてから素材辞書を更新してください。", ownership?.reason);
    try {
      signal?.throwIfAborted();
      const {active} = await reorsgClientBuildState();
      if (active?.manifestHash !== build.manifestHash || active.dictionary?.generation_id !== build.dictionary.generation_id ||
          active.active_revision !== build.active_revision)
        return deferred("使用中の配布世代が変更されました。", "dictionary_generation_changed");
      const staged = acquired.value;
      const plan = await planStaticDictionaryReplacement(staged.generation, {
        commit_sha:staged.sourceCommit, release_tag:null,
      }, [], {
        release:staged, activeDictionary:active.dictionary,
      });
      signal?.throwIfAborted();
      const cache = await caches.open(build.cacheName);
      const saved = await staticInventory(cache, build.manifestHash, scope);
      const identity = assetPolicy("distributedBuildManifest", new TextDecoder("utf-8", {fatal:true}).decode(saved.bytes));
      if (!identity.ok) return identity;
      const target = {...build, generation:identity.value};
      const compatible = await verifyBuildDictionaryCompatibility(target, scope, plan.next, {
        previous:plan.previous, fetchMissingOptionalScenes:true, signal,
      });
      if (!compatible.ok) return compatible;
      const allowed = await currentPolicy(true, signal);
      if (!await allowedLocally()) return ok({changed:false});
      if (!allowed.ok) return allowed;
      signal?.throwIfAborted();
      if (!canApply()) return deferred("画面の状態が変わりました。", "game_operation_active");
      stopRuntime();
      const committed = await requestBuildWorker("dictionary-update-commit", {
        expectedRevision:build.manifestHash, baseRevision:build.active_revision ?? build.dictionary.active_revision,
        baseDictionary:build.dictionary.generation_id, dictionary:plan.next, operation:null,
      });
      if (!committed?.ok) {
        const {active} = await reorsgClientBuildState();
        if (active?.manifestHash !== build.manifestHash || active.dictionary?.generation_id !== plan.next.generation_id)
          return deferred("素材辞書の切り替えを確認できませんでした。", "dictionary_commit_failed");
      }
      await syncDictionaryPointer(plan.next);
      return ok({changed:true});
    } finally {
      try { await recoverBuildDictionary({locked:true}); }
      finally { await requestBuildWorker("client-build-release"); }
    }
  }, {signal});
}

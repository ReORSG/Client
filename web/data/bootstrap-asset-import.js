import init, * as wasm from "../pkg/reorsg_client.js";
import {SceneAssets} from "../scene/scene-assets.js";
import {setRustCore} from "../shared/rust-core.js";
import {QUEST_IDLE_ASSET_WRITE_LOCKS, deletionPolicy, generation as deletionGeneration, offlineTransaction,
  withLocks} from "./storage/offline-store.js";
import {requireSettledAssetOperations} from "./storage/asset-operation-guard.js";
import {beginAssetWriterRecovery, verifyAssetWriterStopped} from "./storage/asset-writer-state.js";
import {assetHash} from "./storage/asset-blob.js";
import {selectClientBuild} from "./client-build/client-build-storage.js";
import {managedAssetPathKeys} from "./managed-assets/managed-asset-paths.js";
import {createAssetImportDictionaries} from "./legacy-import/asset-import-dictionaries.js";
import {createAssetImportPlans} from "./legacy-import/asset-import-plans.js";
import {validateImportFormat} from "./legacy-import/asset-import-format.js";
import {stageImportFiles, placeReadyImports} from "./legacy-import/asset-import-controller.js";
import {placeDirectImportBatch, recoverDirectImportBatches} from "./legacy-import/direct-placement/asset-direct-placement.js";
import {requestBuildWorker} from "./distribution/distribution-worker.js";
import {installDictionarySettingsUI} from "./dictionary/dictionary-settings-ui.js";
import {verifyPublishedDictionary} from "./dictionary/published-dictionary.js";
import {updateManifestChecks} from "./client-build/client-build-discovery.js";
import {saveOperatorPolicy} from "./dictionary/dictionary-update-policy.js";
import "../build-state.js";

const extensions = new Set(["png", "jpg", "hca", "usm", "plist", "exportjson", "json"]);

function reject(message) { throw new Error(message); }

export async function openRecoveryUpdateSettings(elements) {
  await init();
  setRustCore(wasm);
  return installDictionarySettingsUI(elements);
}

export async function checkRecoveryUpdates() {
  await init();
  setRustCore(wasm);
  const active = (await reorsgClientBuildState()).active;
  if (!active) reject("初回データの取得が必要です。");
  const [build, policy, dictionary] = await Promise.all(updateManifestChecks(active, true));
  if (policy.ok && policy.value.ok) await saveOperatorPolicy(policy.value.value.text);
  const registration = await navigator.serviceWorker.getRegistration();
  if (registration) await registration.update();
  if (!build.ok || !build.value.ok) throw new Error(build.value?.error ?? build.error);
  const candidate = build.value.value;
  const version = dictionary.ok ? dictionary.value.version : null;
  const summary = candidate.changed ? `更新があります。公開 Build: ${candidate.id}` : "Client は最新版です。";
  return version == null ? summary : `${summary} 公開素材辞書: ${version}`;
}

export async function importRecoveryAssets(files, {signal, onProgress, confirmPlan}) {
  await init();
  setRustCore(wasm);
  const epoch = await deletionGeneration();
  signal.throwIfAborted();
  const owner = await requestBuildWorker("client-build-owner");
  if (!owner?.ok) reject("素材の取込を開始できません。戦闘や更新が終わり、他の画面を閉じてからお試しください。");
  try {
    return await withLocks(QUEST_IDLE_ASSET_WRITE_LOCKS, async () => {
      await offlineTransaction((_state, control) => ({answer:deletionPolicy("guard", control, epoch)}));
      return importUnderLock(files, owner.clientId, {signal, onProgress, confirmPlan});
    });
  } finally {
    if (!(await requestBuildWorker("client-build-release"))?.ok)
      reject("素材取込の排他を解除できませんでした。ページを再読み込みしてください。");
  }
}

async function importUnderLock(files, clientId, {signal, onProgress, confirmPlan}) {
  const state = await reorsgClientBuildState();
  if (!state.active?.dictionary || state.preparing?.owner !== clientId || state.pending || state.dictionaryJournal)
    reject("有効な素材辞書を確認できません。配布データの修復後にお試しください。");
  selectClientBuild(state.active);
  const assets = new SceneAssets();
  const generation = state.active.dictionary.generation_id;
  await verifyPublishedDictionary(state.active.dictionary, parts => assets.readFile(parts));
  await beginAssetWriterRecovery();
  await verifyAssetWriterStopped();
  await recoverDirectImportBatches(assets);
  await requireSettledAssetOperations();
  const managed = await managedAssetPathKeys();
  const dictionaries = createAssetImportDictionaries(assets, generation);
  try {
    const plans = createAssetImportPlans({readDictionary:dictionaries.readDictionary, hashAsset:assetHash,
      generation, managed, allowOverwrite:true, signal});
    const entries = await inspectSelection(files, plans, signal, onProgress);
    await verifyImportCapacity(entries);
    if (!await confirmPlan(entries)) return entries;
    for (const [index, entry] of entries.entries()) {
      signal.throwIfAborted();
      if (entry.status !== "matched") continue;
      onProgress("保存・読戻し検証", index + 1, entries.length);
      entry.status = await placeFile(entry, plans, dictionaries, state.active, signal);
    }
    return entries;
  } finally {
    dictionaries.dispose();
  }
}

async function verifyImportCapacity(entries) {
  let required = 0;
  for (const {file, status, paths, retainedPaths, replacements} of entries) {
    if (status !== "matched" || retainedPaths.length === paths.length) continue;
    // Payload plus each destination copy and each backup can coexist during a write.
    required += file.size * (1 + paths.length - retainedPaths.length) +
      replacements.reduce((bytes, [, , size]) => bytes + size, 0);
  }
  if (!required) return;
  const {quota, usage} = await navigator.storage.estimate();
  if (!Number.isSafeInteger(required) || !Number.isFinite(quota) || !Number.isFinite(usage) || required > quota - usage)
    reject("素材を取り込むための空き容量を確認できません。");
}

async function inspectSelection(files, plans, signal, onProgress) {
  const entries = [];
  const destinations = new Map();
  for (const [index, file] of files.entries()) {
    signal.throwIfAborted();
    onProgress("選択素材の検証", index + 1, files.length);
    try {
      const extension = file.name.split(".").at(-1).toLowerCase();
      if (!extensions.has(extension)) {
        entries.push({file, status:"unsupported_extension"});
        continue;
      }
      const plan = await plans.plan(file);
      if (plan.status !== "matched") {
        entries.push({file, status:plan.status, reason:plan.reason});
        continue;
      }
      const collectionDirectory = "memorial/json/collection/";
      if (extension === "json" && plan.paths.some(path =>
        !path.startsWith(collectionDirectory) || path.slice(collectionDirectory.length).includes("/")))
        throw new Error("キャラクター表示用の名称保存先だけを指定できます。");
      await validateImportFormat(file, extension, plan.paths);
      const resolved = await plans.readyPlan({original_filename:file.name, size_bytes:file.size, content_sha256:plan.hash});
      if (!resolved || resolved.status !== "matched")
        throw new Error("素材の保存先が検証中に変わりました。");
      const entry = {file, ...plan, ...resolved};
      entries.push(entry);
      for (const path of plan.paths) {
        const previous = destinations.get(path);
        if (previous && previous.hash !== entry.hash) previous.status = entry.status = "conflict";
        else if (!previous) destinations.set(path, entry);
      }
    } catch (error) {
      signal.throwIfAborted();
      entries.push({file, status:"failed", reason:error.message});
    }
  }
  return entries;
}

async function placeFile(entry, plans, dictionaries, active, signal) {
  const {file} = entry;
  if (entry.retainedPaths.length === entry.paths.length) return "identical";
  if (entry.replacements.length && !window.confirm(file.name + " の既存素材を差し替えますか？\n" +
    entry.replacements.map(([path]) => path).join("\n"))) return "conflict";
  const path = file.name;
  const staged = await stageImportFiles({sourceKind:"file", label:path,
    sources:[{name:file.name, size:file.size, path, destinationPaths:entry.paths, useFile:use => use(file)}],
    excludedCount:0, signal, onResult:() => {}});
  if (!staged.ready) return "failed";
  let status = "failed";
  await placeReadyImports({id:staged.job.job_id, attemptId:staged.job.attempt_id, signal,
    async readyPlan(item) {
      if (item.content_sha256 !== entry.hash) return null;
      const current = await plans.readyPlan(item);
      return current?.status === "matched" && JSON.stringify(current.paths) === JSON.stringify(entry.paths) &&
        JSON.stringify(current.replacements) === JSON.stringify(entry.replacements) ? current : null;
    },
    approveOverwrite:(_name, receipt) => JSON.stringify(receipt.previous) === JSON.stringify(entry.replacements),
    place:(job, targets) => placeDirectImportBatch({job, targets, signal, generationId:active.dictionary.generation_id,
      async requireDictionary(generation, items) {
        const current = (await reorsgClientBuildState()).active;
        if (current?.id !== active.id || current.active_revision !== active.active_revision)
          reject("取込中に有効な配布世代が変更されました。");
        await dictionaries.requireDirectDestinations(generation, items);
      }}),
    onResult:(_source, result) => { status = result.result; }});
  return status;
}

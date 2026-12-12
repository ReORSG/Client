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
import {countImportDirectory} from "./legacy-import/input/asset-import-directory.js";
import {recoverZipStages, verifyRecoveryCapacity, withRecoveryZip} from "./recovery-zip-import.js";
import "../build-state.js";

const extensions = new Set(["png", "jpg", "hca", "usm", "plist", "exportjson", "json"]);

const extensionOf = name => name.split(".").at(-1).toLowerCase();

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

// A Bootstrap shell can remain open while the active recovery Build changes.
export async function importRecoveryAssets(selection, options) {
  if (!Array.isArray(selection)) return importRecoveryAssetSelection(selection, options);
  const legacyResults = entries => entries.map(entry => ({...entry, file:entry.file ?? {name:entry.label}}));
  const entries = await importRecoveryAssetSelection({kind:"file", files:selection}, {
    ...options,
    async confirmPlan(entries, validate) {
      if (!await options.confirmPlan(legacyResults(entries))) return null;
      const selected = new Set();
      await validate(selected);
      return selected;
    },
  });
  return legacyResults(entries);
}

export async function importRecoveryAssetSelection(selection, {signal, onProgress, confirmPlan}) {
  await init();
  setRustCore(wasm);
  const epoch = await deletionGeneration();
  signal.throwIfAborted();
  const owner = await requestBuildWorker("client-build-owner");
  if (!owner?.ok) reject("素材の取込を開始できません。戦闘や更新が終わり、他の画面を閉じてからお試しください。");
  try {
    return await withLocks(QUEST_IDLE_ASSET_WRITE_LOCKS, async () => {
      await offlineTransaction((_state, control) => ({answer:deletionPolicy("guard", control, epoch)}));
      return importUnderLock(selection, owner.clientId, {signal, onProgress, confirmPlan});
    });
  } finally {
    if (!(await requestBuildWorker("client-build-release"))?.ok)
      reject("素材取込の排他を解除できませんでした。ページを再読み込みしてください。");
  }
}

async function importUnderLock(selection, clientId, options) {
  const {signal, onProgress} = options;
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
  await recoverZipStages();
  const managed = await managedAssetPathKeys();
  const dictionaries = createAssetImportDictionaries(assets, generation);
  try {
    const plans = createAssetImportPlans({readDictionary:dictionaries.readDictionary, hashAsset:assetHash,
      generation, managed, allowOverwrite:true, signal});
    const process = sources => processSelection(sources, selection.kind, plans, dictionaries, state.active, options);
    if (selection.kind === "zip") return await withRecoveryZip(selection.files[0], {
      signal, onProgress, supports:name => extensions.has(extensionOf(name)),
    }, process);
    const sources = selection.directory
      ? (await countImportDirectory(selection.directory, signal, count => onProgress("フォルダーを列挙中", count)))
        .map(source => ({name:source.name, label:source.path, open:() => source.useFile(file => file)}))
      : selection.files.map(file => ({name:file.name, label:file.webkitRelativePath || file.name, open:() => file}));
    onProgress("選択素材を列挙", sources.length, sources.length);
    return await process(sources);
  } finally {
    dictionaries.dispose();
  }
}

async function processSelection(sources, kind, plans, dictionaries, active, {signal, onProgress, confirmPlan}) {
  const entries = await inspectSelection(sources, plans, signal, onProgress);
  await verifyImportCapacity(entries.filter(entry => entry.status === "matched"));
  const selected = await confirmPlan(entries, async choices => {
    const pending = entries.filter(entry => entry.status === "matched" || choices.has(entry));
    if (findConflicts(pending).size) reject("同じ保存先に対して内容が異なる素材が選ばれています。");
    await verifyImportCapacity(pending);
  });
  signal.throwIfAborted();
  if (!selected) return entries;
  for (const entry of selected) entry.status = "matched";
  const pending = entries.filter(entry => entry.status === "matched");
  for (const [index, entry] of pending.entries()) {
    signal.throwIfAborted();
    onProgress("保存・読戻し検証", index + 1, pending.length);
    entry.status = await placeFile(entry, kind, plans, dictionaries, active, signal);
  }
  return entries;
}

async function verifyImportCapacity(entries) {
  let required = 0;
  for (const {file, status, paths, retainedPaths, replacements} of entries) {
    if (!["matched", "conflict"].includes(status) || retainedPaths.length === paths.length) continue;
    // Payload plus each destination copy and each backup can coexist during a write.
    required += file.size * (1 + paths.length - retainedPaths.length) +
      replacements.reduce((bytes, [, , size]) => bytes + size, 0);
  }
  await verifyRecoveryCapacity(required);
}

function findConflicts(entries) {
  const destinations = new Map();
  for (const entry of entries) {
    for (const path of entry.paths) {
      if (!destinations.has(path)) destinations.set(path, []);
      destinations.get(path).push(entry);
    }
  }
  const result = new Set();
  for (const group of destinations.values()) {
    if (new Set(group.map(entry => entry.hash)).size > 1)
      for (const entry of group) result.add(entry);
  }
  return result;
}

async function inspectSelection(sources, plans, signal, onProgress) {
  const entries = [];
  for (const [index, {name, label, open}] of sources.entries()) {
    signal.throwIfAborted();
    onProgress("素材の形式・辞書を照合中", index + 1, sources.length);
    try {
      const extension = extensionOf(name);
      if (!extensions.has(extension)) {
        entries.push({label, status:"unsupported_extension"});
        continue;
      }
      const file = await open();
      const plan = await plans.plan(file);
      if (plan.status !== "matched") {
        entries.push({label, status:plan.status, reason:plan.reason});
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
      entries.push({file, label, ...plan, ...resolved});
    } catch (error) {
      signal.throwIfAborted();
      entries.push({label, status:"failed", reason:error.message});
    }
  }
  for (const entry of findConflicts(entries.filter(entry => entry.status === "matched"))) entry.status = "conflict";
  for (const entry of entries) {
    if (entry.status === "matched" && entry.retainedPaths.length === entry.paths.length)
      entry.status = "identical";
  }
  return entries;
}

async function placeFile(entry, sourceKind, plans, dictionaries, active, signal) {
  const {file, label} = entry;
  const current = await plans.readyPlan({original_filename:file.name, size_bytes:file.size, content_sha256:entry.hash});
  if (current?.status !== "matched" || JSON.stringify(current.paths) !== JSON.stringify(entry.paths) ||
    current.replacements.some(replacement => !entry.replacements.some(previous =>
      JSON.stringify(previous) === JSON.stringify(replacement)))) {
    entry.reason = "確認後に保存先または既存素材が変わりました。";
    return "conflict";
  }
  if (current.retainedPaths.length === entry.paths.length) return "identical";
  if (current.replacements.length && !window.confirm(label + " の既存素材を差し替えますか？\n" +
    current.replacements.map(([path]) => path).join("\n"))) {
    entry.reason = "差し替えが承認されませんでした。";
    return "conflict";
  }
  const expectedReplacements = current.replacements;
  const path = file.name;
  const staged = await stageImportFiles({sourceKind, label,
    sources:[{name:file.name, size:file.size, path, destinationPaths:entry.paths, useFile:use => use(file)}],
    excludedCount:0, signal, onResult:(_source, result) => { entry.reason = result.reason; }});
  if (!staged.ready) return "failed";
  let status = "failed";
  await placeReadyImports({id:staged.job.job_id, attemptId:staged.job.attempt_id, signal,
    async readyPlan(item) {
      if (item.content_sha256 !== entry.hash) return null;
      const current = await plans.readyPlan(item);
      return current?.status === "matched" && JSON.stringify(current.paths) === JSON.stringify(entry.paths) &&
        JSON.stringify(current.replacements) === JSON.stringify(expectedReplacements) ? current : null;
    },
    approveOverwrite:(_name, receipt) => JSON.stringify(receipt.previous) === JSON.stringify(expectedReplacements),
    place:(job, targets) => placeDirectImportBatch({job, targets, signal, generationId:active.dictionary.generation_id,
      async requireDictionary(generation, items) {
        const current = (await reorsgClientBuildState()).active;
        if (current?.id !== active.id || current.active_revision !== active.active_revision)
          reject("取込中に有効な配布世代が変更されました。");
        await dictionaries.requireDirectDestinations(generation, items);
      }}),
    onResult:(_source, result) => {
      status = result.result;
      entry.reason = result.reason;
    }});
  return status;
}

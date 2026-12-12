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
import {MAX_BATCH_ITEMS} from "./legacy-import/asset-import-records.js";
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
  for (const entry of entries) {
    if (selected.has(entry)) entry.status = "matched";
    else if (entry.status === "replacement") entry.status = "kept";
  }
  const pending = entries.filter(entry => entry.status === "matched");
  await placeSelection(pending, kind, plans, dictionaries, active, signal, onProgress);
  return entries;
}

async function verifyImportCapacity(entries) {
  let required = 0;
  for (const {file, status, paths, retainedPaths, replacements} of entries) {
    if (!["matched", "conflict", "replacement"].includes(status) || retainedPaths.length === paths.length) continue;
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
  const entries = new Array(sources.length);
  let next = 0;
  let done = 0;
  const inspect = async () => {
    while (next < sources.length) {
      signal.throwIfAborted();
      const index = next++;
      entries[index] = await inspectSource(sources[index], plans, signal);
      onProgress("素材の形式・辞書を照合中", ++done, sources.length);
    }
  };
  // Wait for all OPFS reads to settle before releasing the asset locks or freeing dictionary indexes.
  const scans = await Promise.allSettled(Array.from({length:Math.min(sources.length, 4)}, inspect));
  for (const scan of scans) if (scan.status === "rejected") throw scan.reason;
  for (const entry of findConflicts(entries.filter(entry => entry.status === "matched"))) entry.status = "conflict";
  for (const entry of entries) {
    if (entry.status !== "matched") continue;
    if (entry.retainedPaths.length === entry.paths.length) entry.status = "identical";
    else if (entry.replacements.length) entry.status = "replacement";
  }
  return entries;
}

async function inspectSource({name, label, open}, plans, signal) {
  try {
    const extension = extensionOf(name);
    if (!extensions.has(extension)) return {label, status:"unsupported_extension"};
    const file = await open();
    const plan = await plans.plan(file);
    if (plan.status !== "matched") return {label, status:plan.status, reason:plan.reason};
    const collectionDirectory = "memorial/json/collection/";
    if (extension === "json" && plan.paths.some(path =>
      !path.startsWith(collectionDirectory) || path.slice(collectionDirectory.length).includes("/")))
      throw new Error("キャラクター表示用の名称保存先だけを指定できます。");
    await validateImportFormat(file, extension, plan.paths);
    const resolved = await plans.inspectDestinations(plan, file.size, plan.hash);
    return {file, label, ...resolved};
  } catch (error) {
    signal.throwIfAborted();
    return {label, status:"failed", reason:error.message};
  }
}

async function placeSelection(entries, kind, plans, dictionaries, active, signal, onProgress) {
  const placedPaths = new Set();
  let batch = new Map();
  let batchPaths = new Set();
  let done = 0;
  const flush = async () => {
    if (!batch.size) return;
    await placeBatch(batch, kind, dictionaries, active, signal, () => onProgress("保存・読戻し検証", ++done, entries.length));
    for (const entry of batch.values()) {
      if (["new_saved", "overwritten"].includes(entry.status))
        for (const path of entry.paths) placedPaths.add(path);
    }
    batch = new Map();
    batchPaths = new Set();
  };
  onProgress("保存・読戻し検証", 0, entries.length);
  for (const entry of entries) {
    signal.throwIfAborted();
    const {file} = entry;
    const key = file.name.toLowerCase();
    if (batch.size === MAX_BATCH_ITEMS || batch.has(key) || entry.paths.some(path => batchPaths.has(path)))
      await flush();
    if (entry.paths.some(path => placedPaths.has(path))) {
      const current = await plans.readyPlan({original_filename:file.name, size_bytes:file.size, content_sha256:entry.hash});
      if (!current || current.status !== "matched" ||
          JSON.stringify(current.paths) !== JSON.stringify(entry.paths) ||
          current.replacements.some(replacement => !entry.replacements.some(previous =>
            JSON.stringify(previous) === JSON.stringify(replacement)))) {
        entry.status = "conflict";
        entry.reason = "確認後に保存先または既存素材が変わりました。";
      } else if (current.retainedPaths.length === current.paths.length) {
        entry.status = "identical";
      } else {
        Object.assign(entry, current);
      }
      if (entry.status !== "matched") {
        onProgress("保存・読戻し検証", ++done, entries.length);
        continue;
      }
    }
    batch.set(key, entry);
    for (const path of entry.paths) batchPaths.add(path);
  }
  await flush();
}

async function placeBatch(batch, sourceKind, dictionaries, active, signal, onDone) {
  const lookup = name => batch.get(name.toLowerCase());
  const complete = (entry, status, reason) => {
    entry.status = status;
    entry.reason = reason;
    onDone();
  };
  // Both staging and final placement verify the exact bytes already checked during selection.
  const sources = [...batch.values()].map(({file, paths, hash}) =>
    ({name:file.name, size:file.size, path:file.name, destinationPaths:paths, validatedSha256:hash, useFile:use => use(file)}));
  const staged = await stageImportFiles({sourceKind, label:"素材の取り込み", sources, excludedCount:0, signal,
    onResult(source, result) {
      if (result.state === "failed") complete(lookup(source.name), "failed", result.reason);
    }});
  if (staged.ready) await placeReadyImports({id:staged.job.job_id, attemptId:staged.job.attempt_id, signal,
    readyPlan(item) {
      const entry = lookup(item.original_filename);
      return item.content_sha256 === entry.hash ? entry : null;
    },
    approveOverwrite(name, receipt) {
      return JSON.stringify(receipt.previous) === JSON.stringify(lookup(name).replacements);
    },
    place:(job, targets) => placeDirectImportBatch({job, targets, signal, validatedFormat:true,
      generationId:active.dictionary.generation_id,
      async requireDictionary(generation, items) {
        const current = (await reorsgClientBuildState()).active;
        if (current?.id !== active.id || current.active_revision !== active.active_revision)
          reject("取込中に有効な配布世代が変更されました。");
        await dictionaries.requireDirectDestinations(generation, items);
      }}),
    onResult(source, result) { complete(lookup(source.name), result.result, result.reason); },
  });
  for (const entry of batch.values()) {
    if (entry.status === "matched") complete(entry, "failed", "確認時と素材の内容が変わったか、保存を確認できませんでした。");
  }
}

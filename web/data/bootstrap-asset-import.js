import init, * as wasm from "../pkg/reorsg_client.js";
import {SceneAssets} from "../scene/assets/scene-assets.js";
import {setRustCore} from "../shared/rust-core.js";
import {QUEST_IDLE_ASSET_WRITE_LOCKS, deletionPolicy, generation as deletionGeneration, offlineTransaction,
  verifyLocalOperationSession, withLocks} from "../storage/offline-store.js";
import {requireSettledAssetOperations} from "../storage/asset-operation-guard.js";
import {beginAssetWriterRecovery, verifyAssetWriterStopped} from "../storage/asset-writer-state.js";
import {matchesClientBuild, selectClientBuild, selectedClientBuild} from "../distribution/build/runtime/client-build-storage.js";
import {managedAssetPathKeys} from "../game-data/managed/managed-asset-paths.js";
import {createAssetImportDictionaries} from "../asset-import/planning/asset-import-dictionaries.js";
import {MAX_BATCH_ITEMS} from "../asset-import/storage/asset-import-records.js";
import {recoverDirectImportBatches} from "../asset-import/direct/asset-direct-placement.js";
import {requestBuildWorker} from "../distribution/distribution-worker.js";
import {installDictionarySettingsUI} from "../game-data/dictionary/settings/dictionary-settings-ui.js";
import {verifyPublishedDictionary} from "../game-data/dictionary/release/published-dictionary.js";
import {updateManifestChecks} from "../distribution/build/update/client-build-discovery.js";
import {saveOperatorPolicy} from "../game-data/dictionary/release/dictionary-update-policy.js";
import {countImportDirectory} from "../asset-import/input/asset-import-directory.js";
import {recoverZipStages, verifyRecoveryCapacity, withRecoveryZip} from "./recovery-zip-import.js";
import {groupRecoveryDestinations, inspectRecoveryDestinations, planRecoverySource,
  conflictingChoices} from "../asset-import/recovery/recovery-import-plan.js";
import {placeRecoveryBatch} from "../asset-import/recovery/recovery-import-placement.js";
import {importDestinations, pendingRecoveryImports, recoverInterruptedImports} from "../storage/recovery-import-journal.js";
import "../build-state.js";


function reject(message) { throw new Error(message); }

const IMPORT_ACTIVITY_INTERVAL_MS = 60 * 1000;

function importActivity(signal) {
  let last = -Infinity;
  let pending;
  return async (force = false) => {
    signal.throwIfAborted();
    if (!pending && (force || performance.now() - last >= IMPORT_ACTIVITY_INTERVAL_MS)) {
      pending = verifyLocalOperationSession(true).then(() => {
        last = performance.now();
      }).finally(() => { pending = undefined; });
    }
    if (pending) await pending;
    signal.throwIfAborted();
  };
}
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

export async function importRecoveryAssetSelection(selection, {signal, onProgress, confirmPlan, runtimeAssets, expectedEpoch}) {
  await init();
  setRustCore(wasm);
  const epoch = expectedEpoch ?? await deletionGeneration();
  signal.throwIfAborted();
  const owner = await requestBuildWorker("client-build-owner");
  if (!owner?.ok) reject("素材の取込を開始できません。戦闘や更新が終わり、他の画面を閉じてからお試しください。");
  try {
    return await withLocks(QUEST_IDLE_ASSET_WRITE_LOCKS, async () => {
      await offlineTransaction((_state, control) => ({answer:deletionPolicy("guard", control, epoch)}));
      const activity = importActivity(signal);
      await activity(true);
      return importUnderLock(selection, owner.clientId, {signal, onProgress, confirmPlan, runtimeAssets, activity});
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
  if (options.runtimeAssets && !matchesClientBuild(selectedClientBuild(), state.active))
    reject("現在の画面と有効な配布データが一致しません。タイトルを再試行してください。");
  selectClientBuild(state.active);
  const assets = options.runtimeAssets ?? new SceneAssets();
  const generation = state.active.dictionary.generation_id;
  await verifyPublishedDictionary(state.active.dictionary, parts => assets.readFile(parts));
  await beginAssetWriterRecovery();
  await verifyAssetWriterStopped();
  await recoverDirectImportBatches(assets);
  const interrupted = await pendingRecoveryImports();
  if (interrupted.length) {
    onProgress("中断した素材取込を復旧中", 0, interrupted.length);
    await recoverInterruptedImports(interrupted);
    onProgress("中断した素材取込を復旧", interrupted.length, interrupted.length);
  }
  await requireSettledAssetOperations();
  await recoverZipStages();
  const managed = await managedAssetPathKeys();
  const dictionaries = createAssetImportDictionaries(assets, generation);
  try {
    const process = sources => processSelection(sources, dictionaries, managed, assets, state.active, options,
      selection.kind === "zip" ? "ZIP 素材を展開・保存中" : "素材を保存中");
    if (selection.kind === "zip") return await withRecoveryZip(selection.files[0],
      {signal, onProgress, activeHash:state.active.manifestHash, activity:options.activity}, process);
    const sources = selection.directory
      ? (await countImportDirectory(selection.directory, signal, async count => {
        onProgress("フォルダーを列挙中", count);
        await options.activity();
      }, false))
        .map(source => ({name:source.name, label:source.path, open:() => source.useFile(file => file)}))
      : selection.files.map(file => ({name:file.name, size:file.size,
        label:file.webkitRelativePath || file.name, open:() => file}));
    onProgress("選択素材を列挙", sources.length, sources.length);
    return await process(sources);
  } finally {
    dictionaries.dispose();
  }
}

async function processSelection(sources, dictionaries, managed, assets, active, {signal, onProgress, confirmPlan, activity}, saveTask) {
  await activity(true);
  const entries = [];
  for (const [index, source] of sources.entries()) {
    if (index % MAX_BATCH_ITEMS === 0) await new Promise(resolve => setTimeout(resolve, 0));
    signal.throwIfAborted();
    onProgress("辞書を照合中", index, sources.length);
    try {
      entries.push(await planRecoverySource(source, dictionaries, managed, signal));
    } catch (error) {
      if (signal.aborted || error.reason === "writer_stop_unconfirmed" || error.name === "QuotaExceededError") throw error;
      entries.push({label:source.label, status:"failed", reason:error.message, reasonCode:error.supportCode});
    }
    await activity();
  }
  const destinations = importDestinations();
  const groups = await groupRecoveryDestinations(entries, signal, onProgress, activity);
  await inspectRecoveryDestinations(groups, destinations, signal, onProgress, activity);
  for (const entry of entries) {
    if (entry.status !== "matched") continue;
    if (!entry.writePaths.length) entry.status = "identical";
    else if (entry.writePaths.some(path => entry.previous.has(path))) entry.status = "replacement";
  }
  const selected = await confirmPlan(entries, async choices => {
    await verifyLocalOperationSession();
    if (conflictingChoices(groups, choices)) reject("同じ保存先に対して内容が異なる素材が選ばれています。");
    const writes = new Map();
    for (const entry of entries) {
      if (entry.status !== "matched" && !choices.has(entry)) continue;
      for (const path of entry.writePaths) writes.set(path, entry.size + (entry.previous.get(path)?.size ?? 0));
    }
    // Every new copy and its backup can coexist until the batch commits.
    await verifyRecoveryCapacity([...writes.values()].reduce((sum, bytes) => sum + bytes, 0));
  });
  signal.throwIfAborted();
  if (!selected) return entries;
  await activity(true);
  for (const entry of entries) {
    if (selected.has(entry)) entry.status = "matched";
    else if (entry.status === "replacement") entry.status = "kept";
  }
  const progress = (done, total, detail) => onProgress(saveTask, done, total, detail);
  const matched = entries.filter(entry => entry.status === "matched");
  if (matched.every(entry => Number.isSafeInteger(entry.readOrder)))
    matched.sort((left, right) => left.readOrder - right.readOrder);
  await saveSelection(matched, active, destinations, assets, signal, progress, activity);
  await activity(true);
  return entries;
}

async function saveSelection(entries, active, destinations, assets, signal, onProgress, activity) {
  const written = new Set();
  let pending = [];
  let pendingPaths = new Set();
  let done = 0;
  let lastProgress = -Infinity;
  const changed = [];
  const report = (detail, force = false) => {
    const now = performance.now();
    if (!force && now - lastProgress < 100) return;
    lastProgress = now;
    onProgress(detail?.completed ?? done, detail?.total ?? entries.length, detail);
  };
  const progress = () => { done++; report(undefined, done === entries.length); };
  report(undefined, true);
  const flush = async () => {
    if (!pending.length) return;
    await activity();
    const previousDone = done;
    await placeRecoveryBatch(pending, active, destinations, signal, () => { done++; }, items => {
      changed.push(...items);
      for (const item of items) for (const entry of item.entries) written.add(entry.destination_path);
    }, (task, detail) => report({...detail, task, previousDone, selectionTotal:entries.length},
      detail.recovering === true || detail.phaseStart === true || detail.phaseEnd === true), activity);
    pending = [];
    pendingPaths = new Set();
    await activity();
  };
  try {
    for (const entry of entries) {
      signal.throwIfAborted();
      if (pending.length === MAX_BATCH_ITEMS || entry.writePaths.some(path => pendingPaths.has(path))) await flush();
      signal.throwIfAborted();
      entry.writePaths = entry.writePaths.filter(path => !written.has(path));
      if (!entry.writePaths.length) {
        entry.status = "identical";
        progress();
        continue;
      }
      pending.push(entry);
      for (const path of entry.writePaths) pendingPaths.add(path);
    }
    await flush();
    signal.throwIfAborted();
    report(undefined, true);
  } finally {
    assets.invalidateImportedAssets(changed, active.dictionary.generation_id);
  }
}

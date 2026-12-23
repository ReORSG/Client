import {appendImportItems, completeImportEnumeration, createImportJob,
  finishImportJob, isPlacedImportResult, MAX_BATCH_ITEMS, readReadyPlacement, readResumableImport,
  startImportAttempt, startReadyPlacement} from "../storage/asset-import-records.js";
import {assetPolicy} from "../../shared/io.js";
import {verifyLocalOperationSession} from "../../storage/offline-store.js";
import {addImportName, isUniqueImportName} from "../planning/asset-import-candidate-names.js";
import {readImportPayload, stageImportPayloads} from "../storage/asset-import-payloads.js";

function sourceChanged() {
  return Object.assign(new Error("元データまたは辞書の保存先が取込記録と一致しません。"),
    {supportCode: "ASSET_IMPORT_SELECTION_CHANGED"});
}

export async function importDirectFiles({sourceKind, label, move, entries, excludedCount, signal, place, onResult}) {
  const job = await createImportJob(sourceKind, label, move ? "move" : "copy", "immediate");
  return runAttempt(job, signal, async () => {
    const items = await registerEnumeration(job, [], entries, signal, excludedCount);
    return placeRegistered(job, items, signal, place, onResult);
  });
}

export async function stageImportFiles({sourceKind, label, sources, excludedCount, signal, onResult}) {
  const job = await createImportJob(sourceKind, label, "copy", "stage_only");
  return runAttempt(job, signal, async () => {
    const items = await registerEnumeration(job, [], sources.map(source => ({source})), signal, excludedCount);
    return {...await stageRegistered(job, items, signal, onResult), job};
  }, stagedStatus);
}

async function stageRegistered(job, items, signal, onResult) {
  let ready = false;
  let hasIssues = false;
  for (let index = 0; index < items.length; index += MAX_BATCH_ITEMS) {
    signal.throwIfAborted();
    const segment = items.slice(index, index + MAX_BATCH_ITEMS);
    const sourceById = new Map(segment.map(({item, source}) => [item.import_id, source]));
    const {outcomes, stopped} = await stageImportPayloads(job, segment, signal);
    for (const outcome of outcomes) {
      ready ||= outcome.state === "ready";
      hasIssues ||= outcome.state === "failed";
      onResult(sourceById.get(outcome.importId), outcome);
    }
    if (stopped) throw stopped;
    signal.throwIfAborted();
  }
  return {ready, hasIssues};
}

async function registerEnumeration(job, registered, entries, signal, excludedCount) {
  const firstIndex = registered.length;
  for (let index = 0; index < entries.length; index += MAX_BATCH_ITEMS) {
    signal.throwIfAborted();
    const sources = entries.slice(index, index + MAX_BATCH_ITEMS).map(entry => entry.source);
    const items = await appendImportItems(job.job_id, job.attempt_id, firstIndex + index, sources);
    for (const [offset, item] of items.entries()) registered.push({item, ...entries[index + offset]});
  }
  await completeImportEnumeration(job.job_id, job.attempt_id, registered.length, excludedCount);
  return registered;
}

async function placeRegistered(job, entries, signal, place, onResult) {
  let hasIssues = false;
  for (let index = 0; index < entries.length; index += MAX_BATCH_ITEMS) {
    const segment = entries.slice(index, index + MAX_BATCH_ITEMS);
    const targets = [];
    const sources = new Map();
    for (const {item, source, result} of segment) {
      signal.throwIfAborted();
      const file = source.openDirect ? source.openDirect() : await source.useFile(file => file);
      if (file.name !== item.original_filename || file.size !== item.size_bytes) throw sourceChanged();
      sources.set(item.import_id, source);
      const paths = assetPolicy("assetOperationDestinations", result.paths.map(path => "./assets/" + path));
      if (!paths.ok) throw new Error(paths.error);
      targets.push({item, file, paths:paths.value, retainedPaths:result.retainedPaths ?? [],
        replacements:result.replacements ?? [], group:result.group ?? null, approvedAt:result.approvedAt ?? Date.now()});
    }
    const {outcomes, stopped} = await place(job, targets);
    for (const outcome of outcomes) {
      if (outcome.result === null) continue;
      hasIssues ||= outcome.result === "failed";
      onResult(sources.get(outcome.importId), outcome);
    }
    if (stopped) throw stopped;
    signal.throwIfAborted();
    if (outcomes.some(outcome => outcome.result === null)) throw sourceChanged();
    await verifyLocalOperationSession(true);
  }
  return hasIssues;
}

function completedStatus(hasIssues) {
  return hasIssues ? "completed_with_issues" : "completed";
}

function stagedStatus({ready, hasIssues}) {
  return ready ? "awaiting_placement" : completedStatus(hasIssues);
}

async function runAttempt(job, signal, work, status = completedStatus) {
  try {
    const outcome = await work();
    await finishImportJob(job, status(outcome));
    return outcome;
  } catch (error) {
    if (error.supportCode !== "ASSET_IMPORT_RECOVERY_REQUIRED") {
      const status = signal.aborted || error.supportCode === "LOCAL_OPERATION_SESSION_INVALID" ? "paused"
        : error.name === "QuotaExceededError" ? "storage_failed" : "source_unavailable";
      await finishImportJob(job, status);
    }
    throw error;
  }
}

export async function resumeImportFiles({id, attemptId, sourceKind, label, move, sources,
  signal, plan, preflight, place, onResult, onTotal = () => {}, retryIds = null}) {
  const saved = await readResumableImport(id, attemptId, retryIds);
  const staging = saved.job.placement_mode === "stage_only";
  if (saved.job.source_kind !== sourceKind || (saved.job.external_mode === "move") !== move)
    throw sourceChanged();
  const reenumerate = !saved.job.enumeration_complete;
  if (reenumerate && saved.job.source_label !== label) throw sourceChanged();
  const {entries, additions, excludedCount} = await prepareResumedEntries(saved.items, sources, {
    staging, reenumerate, signal, plan, preflight,
  });
  signal.throwIfAborted();
  const job = await startImportAttempt(saved.job, retryIds === null ? null : saved.items);
  return runAttempt(job, signal, async () => {
    if (reenumerate) await registerEnumeration(job, entries, additions, signal, excludedCount);
    onTotal(saved.total + additions.length, {finished:saved.finished, ready:saved.ready, read:saved.read, placed:saved.placed});
    if (staging) {
      const staged = await stageRegistered(job, entries, signal, onResult);
      return {ready: saved.ready > 0 || staged.ready, hasIssues: staged.hasIssues || saved.hasIssues,
        remainingUnread:saved.remainingUnread};
    }
    const issues = await placeRegistered(job, entries, signal, place, onResult);
    return {ready: false, hasIssues: issues || saved.hasIssues, remainingUnread:saved.remainingUnread};
  }, outcome => outcome.remainingUnread ? "paused" : stagedStatus(outcome));
}

async function prepareResumedEntries(items, sources, {staging, reenumerate, signal, plan, preflight}) {
  const {byPath, uniquePaths, excludedCount} = indexResumedSources(sources);
  const entries = [];
  for (const item of items) {
    signal.throwIfAborted();
    const source = byPath.get(item.source_relative_path);
    if (!source || source.name !== item.original_filename || source.size !== item.size_bytes ||
        (!staging && !uniquePaths.has(source.path))) throw sourceChanged();
    const match = staging ? null : await preflight(source.name, source.size);
    if (!staging && !match) throw sourceChanged();
    if (!staging && item.content_sha256 !== null) {
      const hashed = await source.useFile(file => plan(file));
      if (hashed.hash !== item.content_sha256) throw sourceChanged();
    }
    entries.push({item, source, result: match});
  }
  const additions = [];
  if (reenumerate) {
    const registered = new Set(entries.map(entry => entry.source.path));
    for (const source of byPath.values()) {
      signal.throwIfAborted();
      if (registered.has(source.path) || (!staging && !uniquePaths.has(source.path))) continue;
      const result = staging ? null : await preflight(source.name, source.size);
      if (staging || result) additions.push({source, result});
    }
  }
  return {entries, additions, excludedCount};
}

function indexResumedSources(sources) {
  const indexed = assetPolicy("resumedAssetImportSources", sources.map(({name, size, path}) => [name, size, path]));
  if (!indexed.ok) throw new Error(indexed.error);
  if (indexed.value === null) throw sourceChanged();
  const byPath = new Map();
  const uniquePaths = new Set();
  for (const [index, unique] of indexed.value.entries) {
    const source = sources[index];
    byPath.set(source.path, source);
    if (unique) uniquePaths.add(source.path);
  }
  return {byPath, uniquePaths, excludedCount:indexed.value.excludedCount};
}

export async function placeReadyImports({id, attemptId, selectedIds = null, signal, readyPlan, place, onResult,
  chooseGroup = () => null, approveOverwrite = () => false, onProgress = () => {}}) {
  const saved = await readReadyPlacement(id, attemptId);
  const selected = selectedIds === null ? null : new Set(selectedIds);
  const eligible = selected === null ? saved.items : saved.items.filter(item => selected.has(item.import_id));
  if (selected !== null && (!selected.size || selected.size !== selectedIds.length || selected.size !== eligible.length))
    throw new Error("選択した配置待ち素材の状態が更新されました。");
  let placed = 0;
  const progress = () => onProgress(saved.total, saved.read, saved.placed + placed);
  progress();
  const entries = await planReadyPlacements(eligible, {signal, readyPlan, chooseGroup, approveOverwrite});
  if (!entries.length) return {placed:0, waiting:saved.items.length, complete:false};
  const job = await startReadyPlacement(saved.job);
  const waiting = saved.items.length - entries.length;
  const issues = await runAttempt(job, signal, async () => {
    const issues = await placeRegistered(job, entries, signal, place, (source, outcome) => {
      if (isPlacedImportResult(outcome.result)) placed++;
      onResult(source, outcome);
      progress();
    });
    return issues || saved.hasIssues;
  }, issues => waiting ? "awaiting_placement" : saved.unread ? "paused" : completedStatus(issues));
  return {placed, waiting, complete:!waiting && !saved.unread && !issues};
}

async function planReadyPlacements(eligible, {signal, readyPlan, chooseGroup, approveOverwrite}) {
  const names = new Map();
  for (const item of eligible) addImportName(names, item.original_filename);
  const entries = [];
  for (const item of eligible) {
    signal.throwIfAborted();
    if (!isUniqueImportName(names, item.original_filename)) continue;
    let result = await readyPlan(item);
    if (result?.status === "selection_required") {
      const group = await chooseGroup(item.original_filename, result.groups);
      signal.throwIfAborted();
      result = group === null ? null : await readyPlan(item, group);
    }
    if (!result) continue;
    if (result.replacements?.length) {
      const receipt = {size:item.size_bytes, hash:item.content_sha256,
        paths:result.paths.map(path => "./assets/" + path), previous:result.replacements};
      const approved = await approveOverwrite(item.original_filename, receipt);
      signal.throwIfAborted();
      if (!approved) continue;
      result = {...result, approvedAt:Date.now()};
    }
    const source = {name:item.original_filename, path:item.source_relative_path,
      useFile:async use => use(await readImportPayload(item))};
    entries.push({item, source, result});
  }
  return entries;
}

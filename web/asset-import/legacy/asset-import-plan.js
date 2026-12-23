import {boundary, ok} from "../../shared/io.js";
import {importCandidate} from "./asset-import-candidate.js";
import {importDirectFiles} from "../direct/asset-import-controller.js";
import {addImportName, inspectImportCandidates, isUniqueImportName} from "../planning/asset-import-candidate-names.js";
import {MAX_BATCH_ITEMS} from "../storage/asset-import-records.js";

const yieldForImportControls = () => new Promise(resolve => setTimeout(resolve, 0));

export async function selectImportCandidates(sources, onExcluded, signal) {
  const candidates = [];
  for (let offset = 0; offset < sources.length; offset += MAX_BATCH_ITEMS) {
    if (offset > 0) await yieldForImportControls();
    signal?.throwIfAborted();
    const batch = sources.slice(offset, offset + MAX_BATCH_ITEMS);
    for (const [index, check] of inspectImportCandidates(batch).entries()) {
      signal?.throwIfAborted();
      if (!check.ok) throw new Error(check.error);
      if (check.value === null) candidates.push(batch[index]);
      else onExcluded(batch[index], check.value);
    }
  }
  return candidates;
}

async function initialImportCandidateIndex(candidates, candidatePaths, signal) {
  const byPath = new Map();
  const bySource = new Map();
  for (const [index, source] of candidates.entries()) {
    if (index > 0 && index % MAX_BATCH_ITEMS === 0) await yieldForImportControls();
    signal?.throwIfAborted();
    const paths = await candidatePaths(source);
    signal?.throwIfAborted();
    bySource.set(source, paths);
    for (const path of paths) {
      if (!byPath.has(path)) byPath.set(path, []);
      byPath.get(path).push(source);
    }
  }
  return {byPath, bySource};
}

function relatedCandidates(needed, index, remaining) {
  // Keep every candidate that can compete for the same destination in one plan.
  const related = new Set(needed);
  const priority = new Set();
  for (const path of related) {
    for (const source of index.byPath.get(path) ?? []) {
      if (!remaining.delete(source)) continue;
      priority.add(source);
      for (const destination of index.bySource.get(source)) related.add(destination);
    }
  }
  return priority;
}

export async function runPlannedImportPhases(candidates, {needed, candidatePaths, run, afterPriority, signal}) {
  signal?.throwIfAborted();
  if (!afterPriority) return run(candidates, false);
  const remaining = new Set(candidates);
  let index;
  let pending = needed;
  let displayedOrProbed = false;
  do {
    const priority = pending?.size
      ? relatedCandidates(pending, index ??= await initialImportCandidateIndex(candidates, candidatePaths, signal), remaining)
      : new Set();
    signal?.throwIfAborted();
    if (!priority.size && displayedOrProbed) break;
    if (priority.size && !await run(candidates.filter(source => priority.has(source)), true)) return false;
    signal?.throwIfAborted();
    pending = await afterPriority();
    displayedOrProbed = true;
  } while (pending?.size && remaining.size);
  signal?.throwIfAborted();
  return run(candidates.filter(source => remaining.has(source)), false);
}

export async function savePlannedImports(planned, {
  skipped, sourceKind, label, move, excludedCount, job, place, importFile, total,
  choosePendingAssignment, chooseImportOverwrite, onDirectStart, onDirectResult, onCandidateStart, onCandidateResult,
}) {
  const signal = job.controller.signal;
  const direct = new Set(planned.filter(item => item.result.hash === undefined && !skipped.has(item)));
  const saveCandidate = async item => {
    const {source, result: plan} = item;
    signal.throwIfAborted();
    onCandidateStart(source);
    const attempt = skipped.has(item) ? ok(ok({status: "skipped"})) :
      await boundary(() => source.useFile(file => importCandidate(file, importFile, job, total, plan, {
        choosePendingAssignment, chooseImportOverwrite,
      })));
    const result = attempt.ok ? attempt.value : attempt;
    if (!result.ok && signal.aborted && result.code !== "ASSET_IMPORT_RECOVERY_REQUIRED") signal.throwIfAborted();
    return onCandidateResult(source, result);
  };
  if (direct.size) {
    onDirectStart();
    await importDirectFiles({
      sourceKind, label, move, entries:[...direct], excludedCount, signal, place, onResult:onDirectResult,
    });
  }
  for (const item of planned) {
    if (direct.has(item)) continue;
    if (!await saveCandidate(item)) return false;
  }
  return true;
}

export async function planImportCandidates(candidates, {plan, preflight, signal, progress, onFailure, chooseGroup}) {
  const planned = [];
  const names = new Map();
  for (const {name} of candidates) addImportName(names, name);
  for (const [index, source] of candidates.entries()) {
    if (index > 0 && index % MAX_BATCH_ITEMS === 0) await yieldForImportControls();
    signal.throwIfAborted();
    progress(`取込計画の確認中…\n${source.path}`);
    const attempt = await boundary(async () => {
      const match = isUniqueImportName(names, source.name) ? await preflight(source.name, source.size) : null;
      return match ?? source.useFile(file => plan(file));
    });
    if (!attempt.ok) {
      if (attempt.code !== "ASSET_IMPORT_RECOVERY_REQUIRED") signal.throwIfAborted();
      onFailure(source, attempt);
      if (stopImportAfter(attempt))
        return {planned, failure: attempt};
      continue;
    }
    signal.throwIfAborted();
    let result = attempt.value;
    if (result.status === "selection_required") {
      const group = await chooseGroup(source.name, result.groups);
      signal.throwIfAborted();
      if (group !== null)
        result = {...result, status: "matched", group, paths: result.groups[group]};
    }
    planned.push({source, result});
  }
  return {planned};
}

export function stopImportAfter(failure) {
  return failure.kind === "storage_full" ||
    ["ASSET_IMPORT_DICTIONARY_CHANGED", "ASSET_IMPORT_SOURCE_UNAVAILABLE", "ASSET_IMPORT_WORKER_STOPPED",
      "ASSET_IMPORT_RECOVERY_REQUIRED"].includes(failure.code);
}

export async function chooseConflictingSources(planned, signal, chooseSource) {
  const placements = new Map();
  for (const item of planned) {
    for (const path of item.result.paths ?? []) {
      const items = placements.get(path);
      if (items) items.push(item);
      else placements.set(path, [item]);
    }
  }
  const skipped = new Set();
  for (const [path, items] of placements) {
    signal.throwIfAborted();
    if (items.length < 2) continue;
    const conflicts = items.filter(item => !skipped.has(item));
    if (new Set(conflicts.map(item => item.result.hash)).size < 2) continue;
    const selected = await chooseSource(path, conflicts.map(item => ({
      path: `${item.source.path} → ${item.result.paths.join("、")}`,
      item,
    })));
    signal.throwIfAborted();
    const approvedHash = selected?.item.result.hash;
    for (const item of conflicts) if (item.result.hash !== approvedHash) skipped.add(item);
  }
  return skipped;
}

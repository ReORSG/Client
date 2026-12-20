import {assetPolicy} from "../shared/io.js";
import {assetHash} from "./storage/asset-blob.js";
import {parallelRecoveryItems, streamImportBlob} from "./storage/recovery-import-journal.js";
import {dictionaryPlan, dictionaryPreflight} from "./legacy-import/asset-import-dictionaries.js";
import {requireUserAssetDestinations} from "./legacy-import/asset-import-confirmation.js";
import {MAX_BATCH_ITEMS} from "./legacy-import/asset-import-records.js";

function checked(result) {
  if (!result.ok) throw new Error(result.error);
  return result.value;
}

export async function planRecoverySource(source, dictionaries, managed, signal) {
  const {name, label} = source;
  const rejected = checked(assetPolicy("assetImportCandidate", name, source.size ?? 1));
  if (rejected !== null) return {label, status:rejected === "unsupported_extension" ? rejected : "invalid", reason:rejected};
  const extension = name.split(".").at(-1).toLowerCase();
  const dictionary = await dictionaries.readDictionary(extension);
  if (!dictionary) return {label, status:"unmatched"};
  let plan = checked(dictionaryPreflight(dictionary, name, source.size ?? 1));
  if (!["matched", "hash_required"].includes(plan.status)) return {label, ...plan};
  let file;
  const open = async () => file ??= await source.open();
  const size = source.size ?? (await open()).size;
  if (source.size === undefined) plan = checked(dictionaryPreflight(dictionary, name, size));
  let hash;
  if (plan.status === "hash_required") {
    hash = await assetHash(await open(), signal);
    plan = checked(dictionaryPlan(dictionary, {name, size}, hash));
  }
  if (plan.status !== "matched") return {label, ...plan};
  if (extension === "json" && plan.paths.some(path =>
    !checked(assetPolicy("assetImportCollectionDestination", path))))
    throw new Error("名称表示用の保存先が不正です。");
  const paths = checked(assetPolicy("assetOperationDestinations", plan.paths.map(path => "./assets/" + path)));
  requireUserAssetDestinations(paths, managed);
  return {name, label, size, hash, paths, status:"matched", open, readOrder:source.readOrder,
    stream:source.stream ?? (async (signal, use) => streamImportBlob(await open(), signal, use)),
    previous:new Map(), writePaths:[]};
}

async function sameBytes(left, right, size, signal) {
  const chunk = 1 << 20;
  for (let offset = 0; offset < size; offset += chunk) {
    signal.throwIfAborted();
    const end = Math.min(offset + chunk, size);
    const [a, b] = await Promise.all([left.slice(offset, end).arrayBuffer(), right.slice(offset, end).arrayBuffer()]);
    if (a.byteLength !== end - offset || b.byteLength !== end - offset)
      throw new Error("比較中に素材が読み取れなくなりました。");
    const other = new Uint8Array(b);
    if (new Uint8Array(a).some((byte, index) => byte !== other[index])) return false;
  }
  return true;
}

async function yieldBatch(index, signal) {
  if (index % MAX_BATCH_ITEMS === 0) await new Promise(resolve => setTimeout(resolve, 0));
  signal.throwIfAborted();
}

export async function groupRecoveryDestinations(entries, signal, onProgress = () => {}, activity = () => {}) {
  const counts = new Map();
  for (const [index, entry] of entries.entries()) {
    await yieldBatch(index, signal);
    if (entry.status !== "matched") continue;
    for (const path of entry.paths) {
      const key = path + "\n" + entry.size;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  // Open comparable sources individually so a corrupt ZIP member cannot hide a valid neighbor.
  for (const [index, entry] of entries.entries()) {
    onProgress("比較対象を確認中", index, entries.length);
    await yieldBatch(index, signal);
    await activity();
    if (entry.status !== "matched" || !entry.paths.some(path => counts.get(path + "\n" + entry.size) > 1)) continue;
    try {
      await entry.open();
    } catch (error) {
      if (signal.aborted || error.reason === "writer_stop_unconfirmed" || error.name === "QuotaExceededError") throw error;
      Object.assign(entry, {status:"failed", reason:error.message, reasonCode:error.supportCode});
    }
  }
  const groups = new Map();
  for (const [index, entry] of entries.entries()) {
    onProgress("候補の競合を照合中", index, entries.length);
    await yieldBatch(index, signal);
    await activity();
    if (entry.status !== "matched") continue;
    const candidateGroups = [];
    for (const path of entry.paths) {
      if (!groups.has(path)) groups.set(path, []);
      candidateGroups.push(groups.get(path));
    }
    try {
      const matches = [];
      for (const group of candidateGroups) {
        let matching;
        for (const candidate of group) {
          const other = candidate[0];
          if (entry.size === other.size && (entry.hash && other.hash ? entry.hash === other.hash :
            await sameBytes(await entry.open(), await other.open(), entry.size, signal))) {
            matching = candidate;
            break;
          }
        }
        matches.push(matching);
      }
      for (const [index, group] of candidateGroups.entries()) {
        if (matches[index]) matches[index].push(entry);
        else group.push([entry]);
      }
    } catch (error) {
      if (signal.aborted || error.reason === "writer_stop_unconfirmed" || error.name === "QuotaExceededError") throw error;
      entry.status = "failed";
      entry.reason = error.message;
      entry.reasonCode = error.supportCode;
    }
  }
  onProgress("候補の競合を照合中", entries.length, entries.length);
  return groups;
}

async function inspectDestination(path, candidates, old, signal) {
  for (const group of candidates) {
    const active = group.filter(entry => entry.status !== "failed");
    if (!active.length) continue;
    const candidate = active[0];
    let identical = false;
    try {
      identical = old?.size === candidate.size && await sameBytes(await candidate.open(), old, candidate.size, signal);
    } catch (error) {
      if (signal.aborted || error.reason === "writer_stop_unconfirmed" || error.name === "QuotaExceededError") throw error;
      for (const entry of active) Object.assign(entry,
        {status:"failed", reason:error.message, reasonCode:error.supportCode});
      continue;
    }
    for (const entry of active) {
      if (!identical) entry.writePaths.push(path);
      if (old) entry.previous.set(path, old);
    }
  }
}

export async function inspectRecoveryDestinations(groups, destinations, signal, onProgress = () => {}, activity = () => {}) {
  let inspected = 0;
  const paths = [...groups];
  for (let offset = 0; offset < paths.length; offset += MAX_BATCH_ITEMS) {
    const batch = paths.slice(offset, offset + MAX_BATCH_ITEMS);
    const existing = new Array(batch.length);
    await parallelRecoveryItems(batch, async ([path, candidates], index) => {
      signal.throwIfAborted();
      if (candidates.length) existing[index] = await destinations.read(path);
    });
    // Opening a candidate may stage a ZIP payload under its own writer ticket.
    // Keep those comparisons sequential while destination metadata reads overlap.
    for (const [index, [path, candidates]] of batch.entries()) {
      signal.throwIfAborted();
      await inspectDestination(path, candidates, existing[index], signal);
      onProgress("保存先の内容を確認中", ++inspected, groups.size);
      await activity();
    }
  }
  onProgress("保存先の内容を確認中", inspected, groups.size);
  for (const candidates of groups.values()) {
    const valid = candidates.filter(group => group.some(entry => entry.status !== "failed"));
    if (valid.length > 1)
      for (const entry of valid.flat()) if (entry.status !== "failed") entry.status = "conflict";
  }
  return groups;
}

export function conflictingChoices(groups, selected) {
  return [...groups.values()].some(candidates =>
    candidates.filter(group => group.some(entry => selected.has(entry))).length > 1);
}

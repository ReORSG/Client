import {opfsDirectory} from "../../../shared/io.js";
import {isManagedAssetPath, managedAssetPathKeys} from "../../managed/managed-asset-paths.js";
import {readAssetVerification} from "../../../storage/asset-verification.js";

import {checkedDictionaryReplacement} from "./dictionary-activation.js";
import {GENERATIONS_PATH, readVerifiedDictionary} from "./dictionary-generation-files.js";
import {policy} from "../runtime/dictionary-policy.js";

import {dictionaryAssetFile, obsoleteBackupPath, verifyRelocationTarget} from "./dictionary-relocation-files.js";

const ASSET_PATH_PREFIX = "./assets/";

function relativeAssetPath(path) {
  return path.slice(ASSET_PATH_PREFIX.length);
}

async function relocationEvidence(previous, next, extension, path, size, sha256, group = null, snapshotReceipt) {
  const receipt = snapshotReceipt === undefined ? await readAssetVerification(path) : snapshotReceipt;
  if (!receipt) return null;
  const decoder = new TextDecoder("utf-8", {fatal:true});
  const text = async record => {
    const directory = await opfsDirectory([...GENERATIONS_PATH, String(record.generation_id)]);
    const {sha256, size_bytes} = record.files[extension];
    return decoder.decode(await readVerifiedDictionary(directory, extension, {sha256, sizeBytes:size_bytes}));
  };
  return policy("dictionaryRelocationEvidence", await text(previous), await text(next), receipt,
    path, size, sha256, group);
}

export async function dictionaryObsoletePaths(replacement, id, requireAbsent = false) {
  if (!Number.isSafeInteger(id) || id < 1) throw new Error("素材退避の操作IDが不正です。");
  const obsolete = replacement.obsolete ?? [];
  if (obsolete.length === 0) return [];
  const previous = policy("dictionaryGeneration", JSON.stringify(replacement.previous));
  const next = policy("dictionaryGeneration", JSON.stringify(replacement.next));
  const files = Object.fromEntries(Object.entries(next.files).map(([extension, file]) =>
    [extension, {sha256:file.sha256, sizeBytes:file.size_bytes}]));
  const checked = await checkedDictionaryReplacement({
    generationId:next.generation_id, validationLevel:next.validation_level, files,
  }, {commitSha:next.commit_sha, releaseTag:next.release_tag}, previous, {legacyRecovery:true});
  const targets = obsolete.flatMap(entry => entry.relocation?.targets ?? []);
  const retired = obsolete.filter(entry => !entry.relocation?.retain_source);
  const paths = policy("assetOperationDestinations", [...retired.map(entry => entry.path), ...targets]);
  const backups = retired.map(entry => obsoleteBackupPath(id, entry.path));
  const managed = await managedAssetPathKeys();
  const byPath = new Map(obsolete.map(entry => [entry.path, entry]));
  const removedByExtension = new Map(Object.entries(checked.transitions)
    .map(([extension, transition]) => [extension, new Set(transition.removed)]));
  const sourceSets = new Map(obsolete.filter(entry => Array.isArray(entry.relocation?.sources))
    .map(entry => [entry.path, new Set(entry.relocation.sources)]));
  if (paths.some(path => isManagedAssetPath(managed, path)) ||
      obsolete.some(entry => !/^[a-f0-9]{64}$/.test(entry.sha256) ||
        !Number.isSafeInteger(entry.size_bytes) || entry.size_bytes < 0))
    throw new Error("素材退避の対象が不正です。");
  for (const entry of obsolete) {
    const extension = entry.path.split(".").at(-1).toLowerCase();
    const relative = relativeAssetPath(entry.path);
    const transition = checked.transitions[extension];
    const retainedSource = entry.relocation?.retain_source === true;
    if ((retainedSource ? !transition?.recheck.includes(relative) : !removedByExtension.get(extension)?.has(relative)) ||
        Boolean(entry.relocation || entry.relocation_source) !== Object.hasOwn(transition.relocated, relative) ||
        (entry.relocation_source && (entry.relocation || !sourceSets.get(entry.relocation_source)?.has(entry.path))))
      throw new Error("素材退避の対象が新旧の辞書と一致しません。");
    if (entry.relocation) {
      await verifyRecordedRelocation(entry, {
        previous, next, extension, retainedSource, id, requireAbsent, byPath, backups,
      });
    }
  }
  if (requireAbsent) {
    for (const path of backups)
      if (await dictionaryAssetFile(path)) throw new Error("素材の退避先が既に使用されています: " + path);
  }
  return [...paths, ...backups];
}

async function verifyRecordedRelocation(entry, {
  previous, next, extension, retainedSource, id, requireAbsent, byPath, backups,
}) {
  const {sources, targets: savedTargets, existing, group, original_filename, approved_at} = entry.relocation;
  if (retainedSource !== savedTargets.includes(entry.path)) throw new Error("素材の再配置元が不正です。");
  const evidence = await relocationEvidence(previous, next, extension, entry.path, entry.size_bytes, entry.sha256, group,
    retainedSource ? existing?.[entry.path]?.receipt ?? null : undefined);
  if (!evidence || evidence.original_filename !== original_filename ||
      evidence.plan.status !== "matched" || (evidence.plan.group ?? null) !== group ||
      JSON.stringify(savedTargets) !== JSON.stringify(evidence.plan.paths.map(assetPath)) ||
      JSON.stringify(sources) !== JSON.stringify(evidence.source_paths.map(assetPath)) ||
      !Number.isSafeInteger(approved_at) || approved_at < 0)
    throw new Error("素材の再配置記録を確認できません。");
  if (!policy("dictionaryRelocationTargetSnapshots", savedTargets, existing))
    throw new Error("素材の上書き記録が不正です。");
  const targetSet = new Set(savedTargets);
  for (const target of savedTargets) {
    const snapshot = existing[target];
    if (snapshot && snapshot.sha256 !== entry.sha256) backups.push(obsoleteBackupPath(id, target));
    if (requireAbsent) await verifyRelocationTarget(target, snapshot);
  }
  for (const source of sources) {
    if (source === entry.path && !retainedSource) continue;
    if (targetSet.has(source)) {
      const snapshot = existing[source];
      if (!snapshot || snapshot.size_bytes !== entry.size_bytes || snapshot.sha256 !== entry.sha256 ||
          !policy("dictionaryRelocationSourceMatches", snapshot.receipt, source, evidence))
        throw new Error("保持する複製先が旧辞書・取込記録と一致しません。");
      continue;
    }
    const member = byPath.get(source);
    if (member?.relocation_source !== entry.path || member.size_bytes !== entry.size_bytes ||
        member.sha256 !== entry.sha256 ||
        !policy("dictionaryRelocationSourceMatches", await readAssetVerification(source), source, evidence))
      throw new Error("素材の複製先が旧辞書・取込記録と一致しません。");
  }
}

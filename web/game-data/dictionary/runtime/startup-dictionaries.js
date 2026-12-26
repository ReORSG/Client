import {boundary, fail, ok} from "../../../shared/io.js";
import {rustCore} from "../../../shared/rust-core.js";
import {activateDictionaryGeneration} from "../generation/dictionary-activation.js";
import {prepareDictionaryGeneration, repairActiveDictionaryGeneration} from "../generation/dictionary-generation.js";
import {DECODER} from "../../catalog/game-assets-files.js";
import {checkDictionaryRelease, stageDictionaryRelease} from "../release/dictionary-release.js";
import {repairSavedDictionaryRelease} from "../release/dictionary-release-repair.js";
import {isActiveBuildWritable} from "../../../distribution/build/runtime/client-build-storage.js";

const STARTUP_DICTIONARY_BUILD_CHANGED = "STARTUP_DICTIONARY_BUILD_CHANGED";
const DICTIONARY_STARTUP_MESSAGES = {
  ASSET_DICTIONARY_MISSING:"保存済みの素材辞書が見つかりません。配布データを修復してください。",
  ASSET_DICTIONARY_READ_FAILED:"保存済みの素材辞書を読み込めません。保存領域を確認して再試行してください。",
  ASSET_DICTIONARY_INVALID:"保存済みの素材辞書を検証できません。配布データを修復してください。",
};

export async function prepareStartupDictionaries(options) {
  const attempt = await boundary(() => prepareDictionaries(options));
  const prepared = attempt.ok ? attempt.value : attempt;
  return prepared.ok ? prepared : describeStartupDictionaryFailure(prepared);
}

export function describeStartupDictionaryFailure(prepared) {
  if (prepared.code === STARTUP_DICTIONARY_BUILD_CHANGED ||
      prepared.reason === "dictionary_generation_changed" || prepared.diagnostic === "dictionary_generation_changed") {
    return {...prepared, exception:prepared.exception, kind:"deferred",
      startupCode:"CLIENT_BUILD_MISMATCH",
      startupMessage:"使用中のBuildまたは素材辞書が変更されました。起動ページを開き直してください。"};
  }
  return {...prepared,
    exception:prepared.exception,
    path:prepared.path ?? prepared.exception?.assetPath,
    diagnostic:prepared.diagnostic ?? prepared.code,
    startupCode: "ASSET_DICTIONARY_UNAVAILABLE",
    startupMessage: DICTIONARY_STARTUP_MESSAGES[prepared.code] ??
      "素材辞書を準備できませんでした。配布データを再ダウンロードしてください。"};
}

export async function requireStartupDictionarySnapshot(sceneAssets, signal, activeBuild, reuseVerified = false) {
  const requireCurrentBuild = async () => {
    if (activeBuild && !await isActiveBuildWritable(activeBuild))
      throw Object.assign(new Error("辞書の確認中に使用中のBuildが変更されました。"),
        {supportCode:STARTUP_DICTIONARY_BUILD_CHANGED});
    signal?.throwIfAborted();
  };
  signal?.throwIfAborted();
  const readSnapshot = async () => {
    await requireCurrentBuild();
    try {
      if (!reuseVerified || sceneAssets.dictionaryGenerationId !== activeBuild?.dictionary?.generation_id)
        await sceneAssets.prepareDictionaries();
    } finally {
      await requireCurrentBuild();
    }
  };
  const locks = globalThis.navigator?.locks;
  if (activeBuild && typeof locks?.request === "function")
    return locks.request("asset-storage-io", {mode:"shared", signal}, readSnapshot);
  return readSnapshot();
}

async function prepareDictionaries({
  sceneAssets, source, metadata, activeBuild, networkOnly, signal,
  onCancelable, onDownload, onProgress,
}) {
  try {
    await requireStartupDictionarySnapshot(sceneAssets, signal, activeBuild);
    return ok(null);
  } catch (error) {
    signal.throwIfAborted();
    if (error.supportCode === STARTUP_DICTIONARY_BUILD_CHANGED || error.reason === "dictionary_generation_changed")
      throw error;
    if (networkOnly) {
      const repaired = await repairSavedDictionaryRelease({signal, onProgress, expectedBuild:activeBuild});
      signal.throwIfAborted();
      if (repaired && !repaired.ok) return repaired;
      if (repaired?.ok || (!activeBuild && await repairActiveDictionaryGeneration())) {
        await requireStartupDictionarySnapshot(sceneAssets, signal, activeBuild);
        return ok(null);
      }
    }
    // A fixed Build can only use the dictionary generation recorded with its Active reference.
    if (activeBuild) throw error;
    if (error.name !== "NotFoundError") throw error;
  }
  if (!networkOnly) onCancelable();
  signal.throwIfAborted();
  onDownload();
  const release = await checkDictionaryRelease(signal);
  signal.throwIfAborted();
  if (release.ok) {
    const verified = await stageDictionaryRelease(release.value, {signal, onProgress});
    if (!verified.ok) return verified;
    return activateInitialDictionary(sceneAssets, verified.value.generation, {
      commitSha:verified.value.sourceCommit, releaseTag:null, release:verified.value,
    }, signal);
  }
  if (release.kind !== "missing" || release.path !== "asset_dictionary_manifest.json") return release;
  if (source === null) return {...fail("素材辞書の配信元が設定されていません。"),
    code: "ASSET_DISTRIBUTION_UNCONFIGURED"};
  const verified = verifiedDictionaryOptions(metadata);
  if (!verified.ok) return verified;
  const generation = await prepareDictionaryGeneration({...verified.value, signal, onProgress});
  return activateInitialDictionary(sceneAssets, generation, {
    commitSha: source.commit_sha,
    releaseTag: source.release_tag,
  }, signal);
}

async function activateInitialDictionary(sceneAssets, generation, identity, signal) {
  signal.throwIfAborted();
  const activated = await activateDictionaryGeneration(generation, {...identity, baseActiveRevision:null, signal});
  if (typeof BroadcastChannel === "function") {
    const channel = new BroadcastChannel("reorsg-dictionary");
    channel.postMessage({generation_id: activated.generation_id});
    channel.close();
  }
  await requireStartupDictionarySnapshot(sceneAssets, signal);
  return ok(null);
}

function verifiedDictionaryOptions(metadata) {
  if (!metadata.dictionaryDigests)
    return {...fail("素材辞書の検証情報が見つかりません。"), code:"ASSET_DICTIONARY_DIGESTS_MISSING"};
  const digests = metadata.manifest && JSON.parse(rustCore().validate_startup_dictionary_digests(
    DECODER.decode(metadata.manifest), DECODER.decode(metadata.dictionaryDigests)));
  if (!digests?.ok)
    return {...fail("素材辞書の検証情報が一致しません。"), code:"ASSET_DICTIONARY_DIGESTS_MISMATCH"};
  return ok({validationLevel: "digest_verified", expectedDigests: digests.value});
}

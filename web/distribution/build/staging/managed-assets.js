import {digest, fail, ok} from "../../../shared/io.js";
import {rustCore} from "../../../shared/rust-core.js";
import {GAME_ASSETS_MANIFEST_PATH} from "../../../game-data/catalog/asset-source.js";
import {decodeFile, parseGameAssetsManifest} from "../../../game-data/catalog/game-assets-files.js";
import {validateCatalog} from "../../../game-data/catalog/game-assets-catalog-validation.js";
import {prepareFile} from "./build-file.js";

export async function prepareManagedAssets(cache, candidate, scope, contents, onProgress, sourceOptions, unavailable, {
  includeSaveProbeFiles, validateInSaveProbe,
}) {
  const manifest = contents.get(GAME_ASSETS_MANIFEST_PATH);
  if (!manifest) return fail("GameAssets全量目録がありません。");
  const raw = manifest instanceof Blob ? await manifest.arrayBuffer() : manifest;
  const wasm = rustCore();
  const parsed = parseGameAssetsManifest(wasm, raw, candidate.files);
  if (!parsed.ok) return parsed;
  const files = Object.create(null);
  const {files:entries, plan:{totalBytes, firstMismatch}} = parsed.value;
  let prepared = 0;
  let received = 0;
  const progress = () => onProgress("ゲームデータを取得・検証中", prepared, entries.length,
    {received, total:totalBytes});
  progress();
  for (const [index, entry] of entries.entries()) {
    sourceOptions.signal?.throwIfAborted();
    const path = entry.path.slice(2);
    if (index === firstMismatch)
      return {...fail("静的配布目録とGameAssets全量目録が一致しません。"), path};
    if (unavailable.has(path)) continue;
    const priorReceived = received;
    const saved = contents.has(path) ? ok(contents.get(path))
      : await prepareFile(cache, candidate, {...entry, path}, scope, "application/octet-stream", {
        ...sourceOptions,
        onBytes(bytes) {
          // The reader reports a cumulative byte count for this response.
          received = priorReceived + bytes;
          progress();
        },
      });
    if (!saved.ok) return saved;
    // Fixed Build Scene files already passed static validation. The catalog and save probe
    // need game data, while Scene content is resolved by the verified Build at runtime.
    if (entry.kind === "repository_data" || entry.kind === "asset_dictionary" ||
        candidate.generation && entry.kind === "scene_json") {
      prepared++;
      progress();
      continue;
    }
    const bytes = saved.value instanceof Blob ? await saved.value.arrayBuffer() : saved.value;
    const decoded = await decodeFile(wasm, entry, bytes, files, false);
    if (!decoded.ok) return decoded;
    prepared++;
    progress();
  }
  const revision = await digest(raw);
  // Application re-verifies the exact prepared files, and the isolated candidate
  // validates the catalog together with the saved data before any Active switch.
  // Avoid constructing the same full catalog in the host WASM during application.
  if (validateInSaveProbe) return ok({revision, entries, manifest:parsed.value.text, files});
  const core = new wasm.GameAssetsCore();
  try {
    sourceOptions.signal?.throwIfAborted();
    const result = validateCatalog(core, parsed.value.text, files);
    const deferredQuest = entries.some(entry => entry.kind === "quest_json"
      && unavailable.has(entry.path.slice(2)));
    const onlyQuestMissing = deferredQuest && result.kind === "missing" &&
      result.blockers?.length === 1 && result.blockers[0] === "missing_quest_json";
    if (!result.ok && !onlyQuestMissing) return result;
    const features = JSON.parse(core.revision_feature_status(deferredQuest));
    if (!features.ok) return features;
    return ok({revision, entries, ...(includeSaveProbeFiles && {manifest:parsed.value.text, files})});
  } finally {
    core.free();
  }
}

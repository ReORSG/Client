import {assetPolicy, boundary, digest, fetchBytes, ok, readBoundedBody, readOpfsFileIfPresent} from "../../../shared/io.js";
import {corruptData, invalidPublishedData} from "../../../distribution/manifest/distribution-errors.js";
import {verifiedBytes} from "../../../distribution/cache/distribution-files.js";
import {matchingPackage, readPackageEntry, withFixedPackage} from "../../../data/distribution/packages/fixed-package-source.js";
import {selectedClientBuild} from "../../../distribution/build/runtime/client-build-storage.js";

const decoder = new TextDecoder("utf-8", {fatal:true});

export async function cachedDictionaryBytes(cache, url, limit, signal) {
  const response = await cache.match(url);
  if (!response) return null;
  const read = await boundary(() => readBoundedBody(response, limit, undefined, signal));
  signal?.throwIfAborted();
  return read.ok && read.value.ok ? read.value.value : null;
}

export async function fetchDictionaryFile(path, limit, signal, onBytes) {
  const request = () => fetchBytes(path, {dictionaryRelease:true, limit, signal, onBytes});
  const first = await request();
  signal?.throwIfAborted();
  return ["network", "missing"].includes(first.kind) && !first.diagnostic ? request() : first;
}

export function validateReleaseJson(bytes, path, extension, schema) {
  let text;
  try { text = decoder.decode(bytes); }
  catch (exception) {
    return {...invalidPublishedData("dictionary", path, "invalid_utf8"), exception,
      logContext:{stage:"decode_dictionary_json"}};
  }
  const parsed = extension === undefined
    ? assetPolicy("distributedDictionaryManifest", text)
    : assetPolicy("validateDictionaryReleaseText", text, extension, schema ?? null);
  if (parsed.ok) return parsed;
  return {...invalidPublishedData("dictionary", path,
    extension === undefined ? "invalid_dictionary_manifest" : "invalid_dictionary_schema"),
    logContext:{stage:"validate_dictionary_json", candidate_diagnostic:parsed.error}};
}

export async function readMatchingDictionary(parts, entry, signal) {
  const read = await boundary(async () => {
    const file = await readOpfsFileIfPresent([...parts, ...entry.path.split("/")]);
    return file ? verifiedBytes(file, entry, "dictionary") : null;
  });
  signal?.throwIfAborted();
  return read.ok && read.value?.ok ? read.value : null;
}

export async function acquireReleaseFiles(release, signal, progress, localParts = null, initialStage = null,
  {repairActive = false} = {}) {
  if (release.manifest.schema_version === 2)
    return acquirePackagedDictionaries(release, signal, progress, localParts, initialStage, repairActive);
  const sizes = assetPolicy("dictionaryTransferSize", release.manifest.files);
  if (!sizes.ok) return sizes;
  const {oversized, limit, total:totalBytes} = sizes.value;
  if (oversized)
    return {...invalidPublishedData("dictionary", release.prefix + oversized.path, "dictionary_size_limit_exceeded"),
      logContext:{stage:"validate_dictionary_file_size", expected_size:limit, actual_size:oversized.size_bytes}};
  const files = new Map();
  const total = release.manifest.files.length;
  let received = 0;
  const report = () => progress("素材辞書を取得・検証中", files.size, total,
    {received, total:totalBytes});
  report();
  for (const entry of release.manifest.files) {
    signal?.throwIfAborted();
    const path = release.prefix + entry.path;
    let verified = localParts && await readMatchingDictionary(localParts, entry, signal);
    const stagedUrl = initialStage && new URL(path, initialStage.scope);
    let fromStage = false;
    if (!verified && stagedUrl) {
      const cached = await cachedDictionaryBytes(initialStage.cache, stagedUrl, entry.size_bytes, signal);
      const checked = cached && await verifiedBytes(cached, entry, "dictionary");
      if (checked?.ok) {
        verified = checked;
        fromStage = true;
      }
    }
    if (!verified) {
      let fileReceived = 0;
      const result = await fetchDictionaryFile(path, entry.size_bytes, signal, bytes => {
        if (bytes <= fileReceived) return;
        // Count only bytes beyond the largest prefix received for this file.
        received += bytes - fileReceived;
        fileReceived = bytes;
        report();
      });
      if (result.diagnostic === "size_mismatch")
        return {...corruptData("dictionary", path, result.diagnostic), httpStatus:result.httpStatus,
          logContext:{stage:"read_dictionary_release", expected_size:entry.size_bytes, actual_size:result.actualSize,
            expected_sha256:entry.sha256}};
      if (!result.ok) return {...result, dataType:"dictionary",
        logContext:{stage:"fetch_dictionary_release", expected_size:entry.size_bytes, expected_sha256:entry.sha256}};
      verified = await verifiedBytes(result.value, entry, "dictionary");
    }
    if (!verified.ok) return {...verified, path};
    const valid = validateReleaseJson(verified.value, path, entry.path.split("/")[0], release.manifest.dictionary_schema_version);
    if (!valid.ok) return valid;
    signal?.throwIfAborted();
    if (stagedUrl && !fromStage) await initialStage.cache.put(stagedUrl, new Response(verified.value));
    files.set(entry.path, verified.value);
    report();
  }
  return ok(files);
}

async function acquirePackagedDictionaries(release, signal, progress, localParts, initialStage, repairActive) {
  const {manifest, prefix} = release;
  let scope = initialStage?.scope;
  const priorRead = repairActive ? ok(manifest) : await boundary(() => readPreviousDictionaryManifest(release, localParts));
  signal?.throwIfAborted();
  const previous = priorRead.ok ? priorRead.value : null;
  const descriptors = new Map(manifest.packages.map(item => [item.path, item]));
  const total = manifest.packages.reduce((size, item) => size + item.size_bytes, 0);
  const files = new Map();
  let received = 0;
  for (const entry of manifest.files) {
    signal?.throwIfAborted();
    const descriptor = descriptors.get(entry.package);
    const path = prefix + entry.path;
    const stagedUrl = initialStage && new URL(path, scope);
    let verified = localParts && (repairActive || matchingPackage(previous, descriptor, [entry])) &&
      await readMatchingDictionary(localParts, entry, signal);
    if (!verified && stagedUrl) {
      const cached = await cachedDictionaryBytes(initialStage.cache, stagedUrl, entry.size_bytes, signal);
      if (cached) {
        const checked = await verifiedBytes(cached, entry, "dictionary");
        if (checked.ok) verified = checked;
      }
    }
    if (!verified) {
      scope ??= (await navigator.serviceWorker?.getRegistration?.())?.scope;
      signal?.throwIfAborted();
      if (!scope) return invalidPublishedData("dictionary", prefix, "distribution_scope_unavailable");
      const result = await withFixedPackage({scope, prefix, descriptor, files:[entry], dictionary:true, signal,
        onBytes:bytes => progress("辞書 ZIP を取得中", files.size, manifest.files.length, {received:received + bytes, total}),
        onProgress:({count, bytes}) => progress("辞書 ZIP を展開・検証中", count, 1,
          {expanded:bytes, total:entry.size_bytes}),
      }, async directory => (await readPackageEntry(directory, entry)).arrayBuffer());
      if (!result.ok) return result;
      verified = result;
      received += descriptor.size_bytes;
    }
    const valid = validateReleaseJson(verified.value, path, entry.path.split("/")[0], manifest.dictionary_schema_version);
    if (!valid.ok) return valid;
    if (stagedUrl) await initialStage.cache.put(stagedUrl, new Response(verified.value));
    files.set(entry.path, verified.value);
    progress("素材辞書を検証済み", files.size, manifest.files.length, {received, total});
  }
  return ok(files);
}

async function readPreviousDictionaryManifest(release, parts) {
  if (!parts) return null;
  const file = await readOpfsFileIfPresent([...parts, "asset_dictionary_manifest.json"]);
  if (!file) return null;
  const {value:limit} = assetPolicy("jsonByteLimit");
  if (file.size > limit) return null;
  const bytes = await file.arrayBuffer();
  const hash = await digest(bytes);
  if (hash === release.hash) return release.manifest;
  const active = selectedClientBuild()?.dictionary;
  if (hash !== active?.manifest_sha256 || parts.at(-1) !== String(active.generation_id)) return null;
  const checked = validateReleaseJson(bytes, file.name);
  return checked.ok ? checked.value : null;
}

import {assetPolicy, boundary, digest, fail, fetchBytes, ok, readOpfsFileIfPresent} from "../../../shared/io.js";
import {assetMatches} from "../../../storage/asset-blob.js";
import {matchingPackage, readPackageEntry, withFixedPackage} from "../../../data/distribution/packages/fixed-package-source.js";
import {verifyCachedStaticFile} from "../../cache/distribution-files.js";
import {missingData} from "../../manifest/distribution-errors.js";
import {readCachedRepairClientBuild} from "../runtime/client-build-manifests.js";
import {buildStorageParts, selectedClientBuild} from "../runtime/client-build-storage.js";

export function buildPackageStaging(candidate, scope, cache, plan, {signal, onBytes, onProgress, prior, repairActive, localOnly = false}) {
  const descriptors = new Map((candidate.generation?.packages ?? []).map(entry => [entry.path, entry]));
  const members = new Map();
  const paths = new Map();
  for (const [index, entry] of candidate.files.entries()) {
    if (!entry.package) continue;
    const path = entry.path.slice(2);
    if (!members.has(entry.package)) members.set(entry.package, []);
    members.get(entry.package).push(entry);
    paths.set(path, {entry, type:plan.files[index].content_type});
  }
  const staged = new Map();
  const active = prior ?? selectedClientBuild();
  let previous;

  return {
    async prepare(path) {
      const file = paths.get(path);
      if (!file) return ok(null);
      const name = file.entry.package;
      if (!staged.has(name)) staged.set(name, prepareGroup(descriptors.get(name), members.get(name)));
      return staged.get(name);
    },
    totalBytes:[...descriptors.values()].reduce((sum, entry) => sum + entry.size_bytes, 0) +
      candidate.files.reduce((sum, entry) => sum + (entry.package ? 0 : entry.size_bytes), 0),
  };

  async function prepareGroup(descriptor, entries) {
    signal?.throwIfAborted();
    if ((repairActive || localOnly) && await copyVerified(entries, candidate.id, true)) return ok(null);
    const marker = new URL(`__verified_package/${descriptor.path}`, scope);
    const reference = await boundary(async () => (await cache.match(marker))?.text());
    signal?.throwIfAborted();
    if (reference.kind === "storage_full") throw reference.exception;
    if (reference.ok && reference.value === descriptor.sha256 &&
        await copyVerified(entries, candidate.id)) return ok(null);
    if (active) {
      const priorManifest = await (previous ??= boundary(() => readVerifiedManifest(active)));
      signal?.throwIfAborted();
      if (priorManifest.kind === "storage_full") throw priorManifest.exception;
      if (priorManifest.ok && matchingPackage(priorManifest.value, descriptor, entries) &&
          await copyVerified(entries, active.id)) {
        signal?.throwIfAborted();
        await cache.put(marker, new Response(descriptor.sha256));
        signal?.throwIfAborted();
        return ok(null);
      }
    }
    if (localOnly) return missingData("static", entries[0].path.slice(2), "prepared_package_incomplete");
    const result = await withFixedPackage({
      scope, prefix:`builds/${candidate.id}/`, descriptor, files:entries, revision:candidate.manifestHash, signal,
      onBytes:bytes => onBytes(descriptor.path, bytes),
      onProgress:({count, bytes}) => onProgress("ZIP を展開・検証中", count, entries.length,
        {expanded:bytes, total:descriptor.uncompressed_size_bytes}),
    }, async directory => {
      for (const entry of entries) {
        signal?.throwIfAborted();
        if (repairActive && await cachedEntryVerified(entry)) continue;
        await cacheEntry(entry, await readPackageEntry(directory, entry));
      }
    });
    signal?.throwIfAborted();
    if (result.ok) {
      await cache.put(marker, new Response(descriptor.sha256));
      signal?.throwIfAborted();
    }
    return result;
  }

  async function copyVerified(entries, buildId, reuseCache = false) {
    const verified = [];
    for (const entry of entries) {
      signal?.throwIfAborted();
      if (reuseCache && await cachedEntryVerified(entry)) continue;
      const stored = await boundary(async () => {
        const file = await readOpfsFileIfPresent(buildStorageParts(buildId, entry.path.slice(2)));
        return file && await assetMatches(file, entry.size_bytes, entry.sha256, signal) ? file : null;
      });
      signal?.throwIfAborted();
      if (stored.kind === "storage_full") throw stored.exception;
      if (!stored.ok || !stored.value) return false;
      verified.push({entry, file:stored.value});
    }
    for (const {entry, file} of verified) {
      signal?.throwIfAborted();
      await cacheEntry(entry, file);
    }
    signal?.throwIfAborted();
    return true;
  }

  async function cachedEntryVerified(entry) {
    const cached = await boundary(() => verifyCachedStaticFile(cache, new URL(entry.path, scope), entry, "static", {signal, verifyOnly:true}));
    signal?.throwIfAborted();
    if (cached.kind === "storage_full") throw cached.exception;
    return cached.ok && cached.value.ok;
  }

  function cacheEntry(entry, file) {
    const spec = paths.get(entry.path.slice(2));
    return cache.put(new URL(entry.path, scope), new Response(file, {headers:{"Content-Type":spec.type}}));
  }
}

async function readVerifiedManifest(active) {
  const file = await readOpfsFileIfPresent(buildStorageParts(active.id, "static_manifest.json"));
  const limit = assetPolicy("jsonByteLimit");
  if (!file || !limit.ok || file.size > limit.value) return null;
  const bytes = await file.arrayBuffer();
  if (await digest(bytes) !== active.manifestHash) return null;
  const manifest = assetPolicy("distributedBuildManifest", new TextDecoder("utf-8", {fatal:true}).decode(bytes));
  return manifest.ok && manifest.value.client_build_id === active.id ? manifest.value : null;
}

export async function readFixedBuildEntry(build, entry, signal, cachedManifestScope) {
  const path = entry.path.replace(/^\.\//, "");
  const stored = await boundary(() => readVerifiedManifest(build));
  signal?.throwIfAborted();
  let manifest = stored.ok ? stored.value : null;
  if (!manifest && cachedManifestScope) {
    const cached = await readCachedRepairClientBuild(build, cachedManifestScope, signal);
    if (cached.ok) manifest = cached.value.generation;
  }
  if (!manifest && !stored.ok) return {...stored, exception:stored.exception, path};
  const file = manifest?.files.find(item => item.path === "./" + path);
  if (!file) return {...fail("固定 Build の対象ファイルを確認できません。"), path, diagnostic:"missing_fixed_manifest_entry"};
  if (file.size_bytes !== entry.size_bytes || file.sha256 !== entry.sha256)
    return {...fail("対象ファイルと固定 Build の目録が一致しません。"), path, diagnostic:"fixed_manifest_entry_mismatch"};
  if (!file.package) return fetchBytes(`builds/${build.id}/${path}`,
    {updateRevision:build.manifestHash, limit:file.size_bytes, signal});
  const scope = (await navigator.serviceWorker.getRegistration())?.scope;
  if (!scope) return {...fail("固定 Build の配布範囲を確認できません。"), path};
  const descriptor = manifest.packages.find(item => item.path === file.package);
  return withFixedPackage({scope, prefix:`builds/${build.id}/`, descriptor, revision:build.manifestHash, signal,
    files:manifest.files.filter(item => item.package === file.package),
  }, async directory => (await readPackageEntry(directory, file)).arrayBuffer());
}

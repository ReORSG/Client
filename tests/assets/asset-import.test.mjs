import core from "../support/wasm-core.mjs";
import {createHash} from "node:crypto";
import {deflateRawSync} from "node:zlib";
import assert from "node:assert/strict";
import test from "node:test";
import {importSelectedAsset, recoverAssetOperations, repairCommittedImportedAsset, repairCommittedImportedAssets,
  requireSettledAssetOperations, withAssetImportJob} from "../../web/asset-import/legacy/asset-operation-recovery.js";
import {LocalDeletion} from "../../web/storage/deletion/local-deletion.js";
import {allocateLocalId,assetImportTransaction,bindLocalOperationSession,deletionPolicy,generation,guardedWrite,localOperationSession,offlineTransaction,OFFLINE_SAVE_CHANNEL,verifyLocalOperationSession} from "../../web/storage/offline-store.js";
import {activeDictionaryMatchesManifest, prepareDictionaryFromRevision,
  repairActiveDictionaryGeneration} from "../../web/game-data/dictionary/generation/dictionary-generation.js";
import {appendImportItems, completeImportEnumeration, createImportJob, finishImportJob, listWaitingImportJobs} from "../../web/asset-import/storage/asset-import-records.js";
import {commitDirectImportBatch, prepareDirectImportBatch} from "../../web/asset-import/storage/asset-import-batches.js";
import {importDirectFiles, placeReadyImports, resumeImportFiles, stageImportFiles} from "../../web/asset-import/direct/asset-import-controller.js";
import {placeWaitingAssetJob} from "../../web/asset-import/legacy/asset-ready-placement.js";
import {stageImportPayloads} from "../../web/asset-import/storage/asset-import-payloads.js";
import {readAssetVerification, recordAssetVerification} from "../../web/storage/asset-verification.js";
import {readZipEntries, streamZipEntry} from "../../web/asset-import/legacy/input/asset-import-zip.js";
import {createZipReader} from "../../web/data/distribution/packages/user-zip-reader.js";
import {SceneAssets} from "../../web/scene/assets/scene-assets.js";
import {trackDestinationWrites, verifyAssetWriterStopped} from "../../web/storage/asset-writer-state.js";
import {ASSET_STORAGE_WRITE_LOCKS, withLocks} from "../../web/storage/offline-store.js";
import {backupPath, importDestinations, pendingRecoveryImports, persistRecoveryImport,
  recoverInterruptedImports} from "../../web/storage/recovery-import-journal.js";
import {groupRecoveryDestinations, inspectRecoveryDestinations, planRecoverySource} from "../../web/asset-import/recovery/recovery-import-plan.js";
import {placeRecoveryBatch} from "../../web/asset-import/recovery/recovery-import-placement.js";
import {browser, dictionaryFixture} from "../support/storage-fixtures.mjs";

test("asset overwrite approval expires when a destination changes", async t => {
  const env = browser();
  t.after(() => env.restore());
  const decoder = Object.getOwnPropertyDescriptor(globalThis, "createImageBitmap");
  Object.defineProperty(globalThis, "createImageBitmap", {configurable: true, value: async () => ({close() {}})});
  t.after(() => {
    if (decoder) Object.defineProperty(globalThis, "createImageBitmap", decoder);
    else delete globalThis.createImageBitmap;
  });
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO9Z7N0AAAAASUVORK5CYII=", "base64");
  const file = Object.assign(new Blob([png]), {name: "fixture.png"});
  const sceneAssets = {importDictionary: async () => ({
    generationId: 3,
    text: dictionaryFixture("images/fixture.png"),
  })};
  const destination = "assets/images/fixture.png";
  env.files.set(destination, "prior image");
  const options = {sceneAssets, file, deletionGeneration: await generation()};
  const proposed = await importSelectedAsset(options);
  assert.equal(proposed.status, "overwrite_confirmation_required");
  assert.equal(env.files.get(destination), "prior image");
  env.files.set(destination, "changed by another operation");
  await assert.rejects(importSelectedAsset({...options, confirmed: proposed.receipt}), /変更/);
  assert.equal(env.files.get(destination), "changed by another operation");

  env.files.delete(destination);
  env.writes.length = 0;
  const saved = await importSelectedAsset(options);
  assert.equal(saved.status, "dictionary_matched");
  assert.deepEqual(Buffer.from(env.files.get(destination)), png);
  assert.equal(env.writes.filter(path => path.startsWith("cache/temp/user_import/source-")).length, 1);
  assert.equal(env.writes.filter(path => path.endsWith("/staged")).length, 0);
  assert.equal(env.writes.filter(path => path === destination).length, 1);
  const verification = env.imports.get("asset_verification");
  const canonical = "./" + destination;
  assert.equal(verification.get(canonical).sha256, createHash("sha256").update(png).digest("hex"));
  env.files.delete(destination);
  verification.delete(canonical);
  env.failures.add("asset_verification:" + canonical);
  await assert.rejects(importSelectedAsset(options), {supportCode:"ASSET_IMPORT_RECOVERY_REQUIRED"});
  assert.deepEqual(Buffer.from(env.files.get(destination)), png);
  assert.equal(verification.has(canonical), false);
  await assert.rejects(requireSettledAssetOperations(canonical), {supportCode:"ASSET_IMPORT_RECOVERY_REQUIRED"});
  env.failures.delete("asset_verification:" + canonical);
  await recoverAssetOperations();
  await requireSettledAssetOperations(canonical);
  assert.equal(verification.get(canonical).original_filename, file.name);

  env.files.delete(destination);
  env.failures.add(destination);
  env.abortFailures.add(destination);
  const failure = {supportCode: "ASSET_IMPORT_RECOVERY_REQUIRED", reason: "writer_stop_unconfirmed"};
  await assert.rejects(importSelectedAsset(options), failure);
  const interrupted = env.records.get("owner");
  assert.equal(interrupted.tickets[0].state, "issued");
  assert.equal(env.held.size, 0);
  await assert.rejects(recoverAssetOperations(), failure);
  const handover = env.records.get("owner");
  assert.ok(handover.writer_epoch > interrupted.writer_epoch);
  assert.equal(handover.state, "recovering");
  assert.deepEqual(handover.tickets, interrupted.tickets);
  await assert.rejects(recoverAssetOperations(), failure);
  assert.deepEqual(env.records.get("owner"), handover);
  await assert.rejects(repairActiveDictionaryGeneration(), failure);
  await assert.rejects(requireSettledAssetOperations("./" + destination), failure);
  await requireSettledAssetOperations("./assets/images/unrelated.png");
});

test("asset import uses one validated dictionary per extension and rejects a stale generation", async t => {
  const env = browser();
  t.after(() => env.restore());
  const file = Object.assign(new Blob(["fixture"]), {name: "EXAMPLE.PNG"});
  let reads = 0;
  let generationId = 3;
  const assets = {
    assetImportDictionaryGeneration: async () => generationId,
    importDictionary: async extension => {
      assert.equal(extension, "png");
      reads++;
      return {generationId, text: dictionaryFixture("images/example.png",
        ["images/variants.png","a".repeat(64)],["variants/variants.png","b".repeat(64)])};
    },
  };
  await withAssetImportJob(assets, await generation(), new AbortController().signal, async (importFile, plan, preflight) => {
    const unregistered = {name:"unregistered.png", size:file.size,
      slice:() => assert.fail("A file missing from the dictionary must not be hashed")};
    const [candidate, unmatched] = await Promise.all([preflight(file.name, file.size), plan(unregistered)]);
    assert.deepEqual(candidate, {
      status:"matched", paths:["images/example.png"], generationId:3, name:file.name, size:file.size,
    });
    assert.equal(unmatched.status, "unmatched");
    assert.equal(await preflight("variants.png", file.size), null);
    assert.equal(await preflight("unregistered.png", file.size), null);
    env.files.set("assets/images/example.png", "existing");
    assert.equal(await preflight(file.name, file.size), null);
    env.files.delete("assets/images/example.png");
    const first = await plan(file);
    assert.deepEqual(first.paths, ["images/example.png"]);
    assert.deepEqual(await plan(file), first);
    assert.equal(reads, 1);
    generationId++;
    await assert.rejects(importFile({file, plannedHash:first.hash}), {supportCode:"ASSET_IMPORT_DICTIONARY_CHANGED"});
    assert.equal(env.files.has("assets/images/example.png"), false);
  });
});

test("recovery import opens no unmatched files and directly saves new single-path bytes without validating their format", async t => {
  const env = browser();
  const savedState = globalThis.reorsgClientBuildState;
  const active = {id:9, active_revision:1, dictionary:{generation_id:3}};
  globalThis.reorsgClientBuildState = async () => ({active});
  t.after(() => {
    env.restore();
    globalThis.reorsgClientBuildState = savedState;
  });
  const index = new core.AssetImportIndex(dictionaryFixture("images/fixture.png"), "png");
  t.after(() => index.free());
  const dictionaries = {readDictionary:async () => ({index})};
  const signal = new AbortController().signal;
  const source = new Blob(["these bytes are not PNG"]);
  let reads = 0;
  let chunks = 0;
  const slice = source.slice.bind(source);
  source.slice = (...args) => { chunks++; return slice(...args); };
  const unmatched = await planRecoverySource({name:"absent.png", size:source.size,
    open:() => assert.fail("Unregistered file was opened")}, dictionaries, new Set(), signal);
  assert.equal(unmatched.status, "unmatched");
  const candidate = await planRecoverySource({name:"fixture.png", size:source.size, open:async () => {
    reads++;
    return source;
  }}, dictionaries, new Set(), signal);
  const destinations = importDestinations();
  await inspectRecoveryDestinations(await groupRecoveryDestinations([candidate], signal), destinations, signal);
  assert.equal(reads, 0);
  await withLocks(ASSET_STORAGE_WRITE_LOCKS, () => placeRecoveryBatch(
    [candidate], active, destinations, signal, () => {}, () => {}));
  assert.equal(reads, 1);
  assert.equal(chunks, 1);
  assert.equal(candidate.status, "new_saved");
  assert.deepEqual(env.writes, ["assets/images/fixture.png"]);
  assert.equal(Buffer.from(env.files.get("assets/images/fixture.png")).toString(), await source.text());
  assert.equal((await readAssetVerification("./assets/images/fixture.png")).sha256, "");
  assert.deepEqual(await pendingRecoveryImports(), []);

  const storyIndex = new core.AssetImportIndex(dictionaryFixture("adventure/AdvRedirectPage.html", "adventure/another.html"), "html");
  t.after(() => storyIndex.free());
  const storyDictionaries = {readDictionary:async extension => {
    assert.equal(extension,"html");
    return {index:storyIndex};
  }};
  const story = new Blob(["<!doctype html><title>Fixture</title>"]);
  const storySource = name => ({name, size:story.size, open:async () => story});
  assert.equal((await planRecoverySource(storySource("another.html"), storyDictionaries, new Set(), signal)).status,
    "unsupported_extension");
  const entry = await planRecoverySource(storySource("AdvRedirectPage.HTML"), storyDictionaries, new Set(), signal);
  assert.deepEqual(entry.paths,["./assets/adventure/AdvRedirectPage.html"]);
  await inspectRecoveryDestinations(await groupRecoveryDestinations([entry], signal), destinations, signal);
  await withLocks(ASSET_STORAGE_WRITE_LOCKS, () => placeRecoveryBatch(
    [entry], active, destinations, signal, () => {}, () => {}));
  assert.equal(await new Blob([env.files.get("assets/adventure/AdvRedirectPage.html")]).text(), await story.text());

  const groupedStory = new core.AssetImportIndex(dictionaryFixture(["adventure/grouped/AdvRedirectPage.html","a".repeat(64)], ["adventure/other/AdvRedirectPage.html","b".repeat(64)]), "html");
  t.after(() => groupedStory.free());
  const mismatched = await planRecoverySource(storySource("AdvRedirectPage.html"),
    {readDictionary:async () => ({index:groupedStory})}, new Set(), signal);
  assert.equal(mismatched.status, "hash_mismatch");
  assert.equal(mismatched.paths, undefined);
  assert.equal(env.files.has("assets/adventure/grouped/AdvRedirectPage.html"), false);

  const original = new Blob(["existing"]);
  const member = "./assets/images/existing.png";
  const added = "./assets/images/second.png";
  env.files.set(member.slice(2), original);
  let copies = 0;
  const broken = {size:source.size, writePaths:[member, added],
    previous:new Map([[member, original]]), async stream(_signal, use) {
      await use(new Uint8Array(await source.arrayBuffer()));
      if (++copies === 2) throw new Error("synthetic ZIP CRC mismatch");
    }};
  await withLocks(ASSET_STORAGE_WRITE_LOCKS, () => placeRecoveryBatch(
    [broken], active, destinations, signal, () => {}, items => assert.equal(items.length, 0)));
  assert.equal(broken.status, "failed");
  assert.equal(Buffer.from(env.files.get(member.slice(2))).toString(), "existing");
  assert.equal(env.files.has(added.slice(2)), false);
  assert.equal(await readAssetVerification(member), undefined);
  assert.deepEqual(await pendingRecoveryImports(), []);

  const interrupted = {schema_version:2, operation_id:1000, build_id:active.id,
    phase:"prepared", generation:active.dictionary.generation_id, revision:active.active_revision,
    items:[{size:source.size, hash:"", entries:[
      {destination_path:member, oldSize:original.size}, {destination_path:added, oldSize:null},
    ]}]};
  await persistRecoveryImport(interrupted);
  env.files.set(backupPath(interrupted, 0, 0).slice(2), original);
  env.files.set(member.slice(2), source);
  env.files.set(added.slice(2), source);
  await withLocks(ASSET_STORAGE_WRITE_LOCKS, async () => recoverInterruptedImports(await pendingRecoveryImports()));
  assert.equal(Buffer.from(env.files.get(member.slice(2))).toString(), "existing");
  assert.equal(env.files.has(added.slice(2)), false);
  assert.deepEqual(await pendingRecoveryImports(), []);

  // Independent prepared items overlap, but a quota failure stops new assignments
  // and waits for every already-started writer before committing the batch.
  let inFlight = 0;
  let peak = 0;
  let attempted = 0;
  const candidates = Array.from({length:32}, (_, index) => ({size:1, status:"matched",
    writePaths:[`./assets/images/parallel/group-${index}.png`], previous:new Map(),
    async stream(_signal, use) {
      attempted++;
      peak = Math.max(peak, ++inFlight);
      try {
        if (index === 0) throw new DOMException("fixture quota", "QuotaExceededError");
        await new Promise(resolve => setTimeout(resolve, 10));
        await use(new Uint8Array([index]));
      } finally { inFlight--; }
    },
  }));
  let committed;
  await assert.rejects(withLocks(ASSET_STORAGE_WRITE_LOCKS, () => placeRecoveryBatch(
    candidates, active, destinations, signal, () => {}, items => { committed = items; })),
    {name:"QuotaExceededError"});
  assert.ok(peak > 1 && peak <= 16);
  assert.ok(attempted <= 16);
  assert.equal(inFlight, 0);
  assert.equal(committed.length, attempted - 1);
  assert.equal(env.files.has("assets/images/parallel/group-0.png"), false);
  assert.deepEqual(await pendingRecoveryImports(), []);

  const controller = new AbortController();
  const staged = Array.from({length:32}, (_, index) => ({
    size:1, status:"matched", previous:new Map(),
    writePaths:[`./assets/images/parallel/verify-${index}.png`],
    async stream(_signal, use) { await use(new Uint8Array([index])); },
  }));
  staged[0].writePaths.push("./assets/images/parallel/verify-extra.png");
  let open = 0, verified = 0, checking = 0, peakChecking = 0, earlyChecks = 0;
  const phases = [];
  const observed = {...destinations, async locate(path, create) {
    const {directory, name} = await destinations.locate(path, create);
    if (!directory) return {directory, name};
    return {name, directory:{...directory, async getFileHandle(filename, options) {
      const handle = await directory.getFileHandle(filename, options);
      return {...handle, async createWritable() {
        const writer = await handle.createWritable();
        open++;
        return {...writer, async close() {
          if (filename === "verify-extra.png") {
            controller.abort();
            await new Promise(resolve => setTimeout(resolve, 20));
          }
          await writer.close();
          open--;
        }, async abort() { await writer.abort(); open--; }};
      }, async getFile() {
        if (open !== 0) earlyChecks++;
        verified++;
        peakChecking = Math.max(peakChecking, ++checking);
        try {
          await new Promise(resolve => setTimeout(resolve, 5));
          if (filename === "verify-extra.png") return new Blob([]);
          return await handle.getFile();
        } finally { checking--; }
      }};
    }}};
  }};
  await withLocks(ASSET_STORAGE_WRITE_LOCKS, () => placeRecoveryBatch(
    staged, active, observed, controller.signal, () => {}, items => { committed = items; },
    (task, detail) => { if (detail.phaseStart) phases.push(task); }));
  assert.equal(open, 0);
  assert.equal(earlyChecks, 0);
  assert.ok(verified > 1 && verified < 33);
  assert.ok(peakChecking > 1 && peakChecking <= 16);
  assert.deepEqual(phases, ["素材を書き込み中", "保存結果を確認しています"]);
  assert.ok(committed.length > 0 && committed.length < staged.length);
  assert.equal(committed.length, verified - 2);
  assert.equal(env.files.has("assets/images/parallel/verify-0.png"), false);
  assert.equal(env.files.has("assets/images/parallel/verify-extra.png"), false);
  assert.deepEqual(await pendingRecoveryImports(), []);
});

test("multi-path import preserves matching bytes while verifying every destination", async t => {
  const env = browser();
  const decoder = Object.getOwnPropertyDescriptor(globalThis, "createImageBitmap");
  Object.defineProperty(globalThis, "createImageBitmap", {configurable:true, value:async () => ({close() {}})});
  t.after(() => {
    env.restore();
    if (decoder) Object.defineProperty(globalThis, "createImageBitmap", decoder);
    else delete globalThis.createImageBitmap;
  });
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO9Z7N0AAAAASUVORK5CYII=", "base64");
  const hash = createHash("sha256").update(png).digest("hex");
  const file = Object.assign(new Blob([png]), {name:"fixture.png"});
  const existing = "images/existing/fixture.png";
  const added = "images/new/fixture.png";
  const text = dictionaryFixture([existing,hash], [added,hash]);
  const sceneAssets = {importDictionary:async () => ({generationId:3, text})};
  env.files.set("assets/" + existing, png);
  const options = {sceneAssets, file, deletionGeneration:await generation()};
  assert.equal((await importSelectedAsset(options)).status, "dictionary_matched");
  assert.deepEqual(env.writes.filter(path => path.startsWith("assets/")), ["assets/" + added]);
  assert.equal(env.writes.some(path => path.includes("/backup/")), false);
  for (const path of [existing, added]) {
    assert.deepEqual(Buffer.from(env.files.get("assets/" + path)), png);
    assert.equal(env.imports.get("asset_verification").get("./assets/" + path).sha256, hash);
  }
  env.writes.length = 0;
  assert.equal((await importSelectedAsset(options)).status, "unchanged");
  assert.equal(env.writes.some(path => path.startsWith("assets/")), false);
});

test("import enumeration reserves IDs and remains incomplete until all source indices are registered", async t => {
  const env = browser();
  t.after(() => env.restore());
  const job = await createImportJob("folder", "fixture", "copy", "immediate");
  const source = {name:"fixture.png", path:"nested/fixture.png", size:12};
  const append = (index, attempt = 1) => appendImportItems(job.job_id, attempt, index, [source]);
  const finish = count => completeImportEnumeration(job.job_id, 1, count, 3);
  assert.equal(job.enumeration_complete, false);
  await assert.rejects(append(1));
  await assert.rejects(append(0, 2));
  const [first] = await append(0);
  assert.equal(first.state, "unread");
  assert.equal(first.read_complete, false);
  await assert.rejects(finish(2));
  await assert.rejects(append(0));
  const [last] = await append(1);
  assert.equal(last.import_id, first.import_id + 1);
  const completed = await finish(2);
  assert.equal(completed.enumeration_complete, true);
  assert.equal(completed.excluded_count, 3);
  await assert.rejects(append(2));

  const placement = {
    operationId: 2, jobId: job.job_id, attemptId: 1, generationId: 3,
    placements: [
      {importId:first.import_id, path:"./assets/images/first.png", size:12, approvedAt:42},
      {importId:last.import_id, path:"./assets/images/last.png", size:12, approvedAt:42},
    ],
  };
  await assert.rejects(prepareDirectImportBatch({...placement, attemptId:2}));
  const prepared = await prepareDirectImportBatch(placement);
  assert.equal(prepared.phase, "prepared");
  const items = env.imports.get("asset_import_items");
  assert.equal(items.get(first.import_id).operation_id, 2);
  assert.equal(items.get(last.import_id).state, "placing");
  const outcomes = [{importId:first.import_id, result:"new_saved"}, {importId:last.import_id, result:null}];
  await assert.rejects(commitDirectImportBatch(2, 1, outcomes));
  assert.equal(items.get(first.import_id).state, "placing");
  assert.equal(env.imports.get("asset_import_batches").get(2).phase, "prepared");
  outcomes[0].sha256 = "b".repeat(64);
  const committed = await commitDirectImportBatch(2, 1, outcomes);
  assert.equal(committed.phase, "committed");
  assert.equal(items.get(first.import_id).read_complete, true);
  assert.equal(items.get(first.import_id).content_sha256, outcomes[0].sha256);
  assert.deepEqual(items.get(last.import_id), last);
  await assert.rejects(commitDirectImportBatch(2, 1, outcomes));
});

function zip64Fixture(local, central, count, comment = "") {
  const directoryOffset = local.reduce((size, part) => size + part.length, 0);
  const directorySize = central.reduce((size, part) => size + part.length, 0);
  const end64 = Buffer.alloc(56);
  end64.writeUInt32LE(0x06064b50);
  end64.writeBigUInt64LE(44n, 4);
  end64.writeBigUInt64LE(BigInt(count), 24);
  end64.writeBigUInt64LE(BigInt(count), 32);
  end64.writeBigUInt64LE(BigInt(directorySize), 40);
  end64.writeBigUInt64LE(BigInt(directoryOffset), 48);
  const locator = Buffer.alloc(20);
  locator.writeUInt32LE(0x07064b50);
  locator.writeBigUInt64LE(BigInt(directoryOffset + directorySize), 8);
  locator.writeUInt32LE(1, 16);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(0xffff, 8);
  end.writeUInt16LE(0xffff, 10);
  end.writeUInt32LE(0xffffffff, 12);
  end.writeUInt32LE(0xffffffff, 16);
  end.writeUInt16LE(Buffer.byteLength(comment), 20);
  return new Blob([...local, ...central, end64, locator, end, comment]);
}

test("user ZIP accepts a nested ZIP64 entry with a descriptor and validates exact names and CRC", async t => {
  function archive(name, crc = 0x3610a686, stored = null, descriptorCrc = crc) {
    const compressed = stored ?? deflateRawSync("hello");
    const uncompressed = stored?.length ?? 5;
    const method = stored ? 0 : 8;
    const extra = Buffer.alloc(20);
    extra.writeUInt16LE(1);
    extra.writeUInt16LE(16, 2);
    extra.writeBigUInt64LE(BigInt(uncompressed), 4);
    extra.writeBigUInt64LE(BigInt(compressed.length), 12);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt16LE(45, 4);
    local.writeUInt16LE(8, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(0xffffffff, 18);
    local.writeUInt32LE(0xffffffff, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(extra.length, 28);
    const descriptor = Buffer.alloc(24);
    descriptor.writeUInt32LE(0x08074b50);
    descriptor.writeUInt32LE(descriptorCrc, 4);
    descriptor.writeBigUInt64LE(BigInt(compressed.length), 8);
    descriptor.writeBigUInt64LE(BigInt(uncompressed), 16);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50);
    central.writeUInt16LE(45, 6);
    central.writeUInt16LE(8, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(0xffffffff, 20);
    central.writeUInt32LE(0xffffffff, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(extra.length, 30);
    return zip64Fixture([local, name, extra, compressed, descriptor], [central, name, extra], 1, "comment");
  }

  const name = Buffer.from([0x82, ...Buffer.from("/fixture.png")]);
  const source = archive(name);
  const [location] = await readZipEntries(source);
  assert.equal(location.entry.path, "é/fixture.png");
  const output = [];
  await streamZipEntry(source, location, undefined, chunk => output.push(chunk));
  assert.equal(Buffer.concat(output).toString(), "hello");
  await assert.rejects(readZipEntries(archive(Buffer.from("../fixture.png"))), /Unsafe ZIP entry path/);
  const damaged = archive(name, 0);
  const [damagedEntry] = await readZipEntries(damaged);
  await assert.rejects(streamZipEntry(damaged, damagedEntry, undefined, () => {}), /CRC32 mismatch/);

  const stored = Buffer.alloc(16 * 1024 * 1024);
  const sparse = archive(name, 0, stored);
  let sparseBytes = 0;
  const [sparseEntry] = await readZipEntries({size:sparse.size, slice(start, finish) {
    sparseBytes += finish - start;
    return sparse.slice(start, finish);
  }});
  assert.equal(sparseEntry.entry.compressed, stored.length);
  assert.ok(sparseBytes < 1024 * 1024, "The isolated payload should not be read during inspection");
  await assert.rejects(readZipEntries(archive(name, 0, stored, 1)), /Invalid ZIP data descriptor/);

  // Exercise the actual inspection read count across central and local window boundaries.
  // The entries are synthetic Stored records; payload CRC is checked only when extracted.
  const count = 70_000;
  const prefix = "fixtures/" + "a".repeat(70) + "/";
  const nameSize = prefix.length + 5 + ".png".length;
  const payloadSize = 128;
  const payloadCrc = 0xc2a8fa9d; // CRC32 of 128 zero bytes.
  const localSize = 30 + nameSize + payloadSize;
  const centralSize = 46 + nameSize;
  const localBytes = Buffer.alloc(localSize * count);
  const centralBytes = Buffer.alloc(centralSize * count);
  for (let index = 0; index < count; index++) {
    const name = prefix + String(index).padStart(5, "0") + ".png";
    const local = index * localSize;
    const central = (count - index - 1) * centralSize;
    localBytes.writeUInt32LE(0x04034b50, local);
    localBytes.writeUInt32LE(payloadCrc, local + 14);
    localBytes.writeUInt32LE(payloadSize, local + 18);
    localBytes.writeUInt32LE(payloadSize, local + 22);
    localBytes.writeUInt16LE(nameSize, local + 26);
    localBytes.write(name, local + 30);
    centralBytes.writeUInt32LE(0x02014b50, central);
    centralBytes.writeUInt32LE(payloadCrc, central + 16);
    centralBytes.writeUInt32LE(payloadSize, central + 20);
    centralBytes.writeUInt32LE(payloadSize, central + 24);
    centralBytes.writeUInt16LE(nameSize, central + 28);
    centralBytes.writeUInt32LE(local, central + 42);
    centralBytes.write(name, central + 46);
  }
  const large = zip64Fixture([localBytes], [centralBytes], count);
  let reads = 0;
  let largestRead = 0;
  const started = performance.now();
  const locations = await readZipEntries({size:large.size, slice(start, finish) {
    reads++;
    largestRead = Math.max(largestRead, finish - start);
    return large.slice(start, finish);
  }});
  assert.equal(locations.length, count);
  assert.equal(locations[0].entry.path, prefix + "00000.png");
  assert.equal(locations.at(-1).dataOffset, (count - 1) * localSize + 30 + nameSize);
  assert.ok(reads < 100, `70,000 entries required ${reads} Blob reads`);
  assert.ok(largestRead <= 8 * 1024 * 1024);
  t.diagnostic(`${count} entries: ${reads} Blob reads in ${Math.round(performance.now() - started)} ms`);
  const payloadSource = {size:large.size, slice(start, finish) {
    reads++;
    return large.slice(start, finish);
  }};
  const cached = createZipReader(core, {payloadArchive:payloadSource});
  reads = 0;
  const crossing = locations.findIndex(location =>
    location.dataOffset < 4 * 1024 * 1024 && location.dataOffset + payloadSize > 4 * 1024 * 1024);
  const selected = [...locations.slice(0, 128), ...locations.slice(crossing - 8, crossing + 8)];
  await Promise.all(selected.map(async location => {
    let total = 0;
    await cached.streamZipEntry(payloadSource, location, undefined, bytes => {
      assert.ok(bytes.every(byte => byte === 0));
      total += bytes.length;
    });
    assert.equal(total, payloadSize);
  }));
  assert.equal(reads, 2, "Nearby payloads should share each aligned ZIP read");
});

test("file and ZIP direct placement write once and reject invalid format or CRC", async t => {
  const env = browser();
  const decoder = Object.getOwnPropertyDescriptor(globalThis, "createImageBitmap");
  Object.defineProperty(globalThis, "createImageBitmap", {configurable:true, value:async () => ({close() {}})});
  t.after(() => {
    env.restore();
    if (decoder) Object.defineProperty(globalThis, "createImageBitmap", decoder);
    else delete globalThis.createImageBitmap;
  });
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO9Z7N0AAAAASUVORK5CYII=", "base64");
  const files = [
    Object.assign(new Blob([png]), {name:"valid.png"}),
    Object.assign(new Blob(["malformed"]), {name:"invalid.png"}),
  ];
  const signal = new AbortController().signal;
  const assets = {
    assetImportDictionaryGeneration: async () => 3,
    importDictionary:async () => ({generationId:3, text:dictionaryFixture(...files.map(file => "images/" + file.name))}),
  };
  const outcomes = [];
  await withAssetImportJob(assets, await generation(), signal, async (_importFile, _plan, preflight, place) => {
    const entries = [];
    for (const file of files) entries.push({
      source:{name:file.name, path:file.name, size:file.size, useFile:use => use(file)},
      result:await preflight(file.name, file.size),
    });
    await importDirectFiles({sourceKind:"folder", label:"fixture", move:false, entries,
      excludedCount:0, signal, place, onResult:(_source, outcome) => outcomes.push(outcome)});
  });
  assert.deepEqual(outcomes.map(outcome => outcome.result), ["new_saved", "failed"]);
  assert.deepEqual(Buffer.from(env.files.get("assets/images/valid.png")), png);
  assert.equal(env.files.has("assets/images/invalid.png"), false);
  assert.deepEqual(env.writes, ["assets/images/valid.png", "assets/images/invalid.png"]);
  assert.equal(env.imports.get("asset_import_batches").size, 0);
  assert.equal(env.imports.get("asset_import_jobs").get(1).status, "completed_with_issues");
  assert.equal(env.imports.get("asset_import_items").get(outcomes[0].importId).content_sha256,
    createHash("sha256").update(png).digest("hex"));
  const sceneAssets = new SceneAssets();
  sceneAssets.canonicalAssetPath = async path => path;
  const path = "./assets/images/valid.png";
  const original = env.files.get(path.slice(2));
  assert.equal((await sceneAssets.bytes(path)).hash, outcomes[0].sha256);
  const cancelledRead = new AbortController();
  const interrupted = new SceneAssets({onUnavailableAsset:() =>
    assert.fail("Cancellation must not mark a material as unavailable")});
  interrupted.canonicalAssetPath = async path => path;
  interrupted.readFile = async () => ({
    size:original.length,
    slice:() => ({async arrayBuffer() {
      cancelledRead.abort();
      return new Blob([original]).arrayBuffer();
    }}),
  });
  await assert.rejects(interrupted.file(path, {signal:cancelledRead.signal}), {name:"AbortError"});
  assert.equal(cancelledRead.signal.aborted, true);
  const changed = Buffer.from(original);
  changed[changed.length - 1] ^= 1;
  env.files.set(path.slice(2), changed);
  await assert.rejects(sceneAssets.file(path), {supportCode:"ASSET_LOCAL_HASH_MISMATCH"});
  env.files.set(path.slice(2), original);

  const names = ["zip-valid.png", "zip-bad-crc.png"];
  const deflated = deflateRawSync(png);
  const archive = new Blob([deflated, deflated]);
  const archiveDictionary = dictionaryFixture(...names.map(name => "images/" + name));
  const archiveAssets = {...assets,
    importDictionary:async () => ({generationId:3, text:archiveDictionary})};
  const zipOutcomes = [];
  env.writes.length = 0;
  await withAssetImportJob(archiveAssets, await generation(), signal, async (_importFile, _plan, preflight, place) => {
    const entries = [];
    for (const [index, name] of names.entries()) {
      const location = {entry:{method:8, compressed:deflated.length, uncompressed:png.length,
        crc:index === 0 ? 0x1077db32 : 0}, dataOffset:index * deflated.length};
      entries.push({source:{
        name, path:"fixture/" + name, size:png.length,
        useFile:() => assert.fail("Direct ZIP import must not stage an extracted File"),
        openDirect:() => ({name, size:png.length, streamChunks:(signal, use) => streamZipEntry(archive, location, signal, use)}),
      }, result:await preflight(name, png.length)});
    }
    await importDirectFiles({sourceKind:"zip", label:"fixture.zip", move:false, entries, excludedCount:0,
      signal, place, onResult:(_source, outcome) => zipOutcomes.push(outcome)});
  });
  assert.deepEqual(zipOutcomes.map(({result, reason}) => [result, reason]),
    [["new_saved", undefined], ["failed", "ASSET_IMPORT_ZIP_ENTRY_INVALID"]]);
  assert.deepEqual(env.writes, ["assets/images/zip-valid.png"]);
  assert.deepEqual(Buffer.from(env.files.get("assets/images/zip-valid.png")), png);
  assert.equal(env.files.has("assets/images/zip-bad-crc.png"), false);

  const staged = [];
  const stageSources = files.map(file => ({name:file.name, path:"stage/" + file.name, size:file.size, useFile:use => use(file)}));
  await withAssetImportJob(assets, await generation(), signal, async () => stageImportFiles({
    sourceKind:"folder", label:"stage", sources:stageSources, excludedCount:0, signal,
    onResult:(_source, outcome) => staged.push(outcome),
  }));
  assert.deepEqual(staged.map(outcome => outcome.state), ["ready", "failed"]);
  const payload = `cache/temp/asset_import/${staged[0].importId}/payload`;
  assert.deepEqual(Buffer.from(env.files.get(payload)), png);
  assert.equal(env.files.has(payload + ".part"), false);
  assert.equal(deletionPolicy("category", payload, []), null);
  assert.equal(deletionPolicy("category", "cache/temp/user_import/source-1", []), null);
  await recoverAssetOperations();
  assert.equal(env.files.has(payload), true);
  const [waiting] = await listWaitingImportJobs();
  assert.equal(waiting.status, "awaiting_placement");
  assert.equal(waiting.ready, 1);
  const placedPath = "images/from-queue/" + files[0].name;
  const otherPath = "images/other-queue/" + files[0].name;
  const changedDictionary = {
    assetImportDictionaryGeneration:async () => 4,
    importDictionary:async () => ({generationId:4, text:dictionaryFixture([otherPath,staged[0].sha256],[placedPath,staged[0].sha256])}),
  };
  env.files.set("assets/" + otherPath, "existing data");
  await withAssetImportJob(changedDictionary, await generation(), signal, async (_file, _plan, _preflight, place, readyPlan) => {
    const placements = [];
    const options = {id:waiting.id, attemptId:waiting.attemptId, signal, readyPlan, place,
      onProgress:(_total, _read, placed) => placements.push(placed),
      onResult:(_source, outcome) => assert.equal(outcome.result, "new_saved")};
    assert.deepEqual(await placeReadyImports(options), {placed:0, waiting:1, complete:false});
    assert.equal(env.files.has("assets/" + placedPath), false);
    assert.equal(env.files.get("assets/" + otherPath), "existing data");
    env.files.set("assets/" + otherPath, png);
    env.writes.length = 0;
    const results = await placeReadyImports(options);
    assert.deepEqual(results, {placed:1, waiting:0, complete:false});
    assert.deepEqual(placements, [0, 0, 1]);
    assert.deepEqual(env.writes.filter(path => path.startsWith("assets/")), ["assets/" + placedPath]);
  });
  assert.deepEqual(Buffer.from(env.files.get("assets/" + placedPath)), png);
  assert.deepEqual(Buffer.from(env.files.get("assets/" + otherPath)), png);
  assert.equal(env.files.has(payload), false);
  assert.equal(env.imports.get("asset_import_items").get(staged[0].importId).result, "new_saved");
  assert.equal(env.imports.get("asset_verification").get("./assets/" + placedPath).dictionary_generation_id, 4);
  assert.equal(env.imports.get("asset_verification").get("./assets/" + otherPath).candidate_group_sha256, staged[0].sha256);
  await withAssetImportJob(changedDictionary, await generation(), signal, async (_file, _plan, _preflight, place, readyPlan) => {
    await stageImportFiles({sourceKind:"file", label:"repeat", sources:[stageSources[0]],
      excludedCount:0, signal, onResult:() => {}});
    const [repeat] = await listWaitingImportJobs();
    env.writes.length = 0;
    const progress = [];
    const result = await placeReadyImports({id:repeat.id, attemptId:repeat.attemptId, signal, readyPlan, place,
      onResult:(_source, outcome) => assert.equal(outcome.result, "identical"),
      onProgress:(...counts) => progress.push(counts)});
    assert.deepEqual(result, {placed:1, waiting:0, complete:true});
    assert.deepEqual(progress, [[1, 1, 0], [1, 1, 1]]);
    assert.deepEqual(env.writes, []);
  });
  const previous = "older contents";
  env.files.set("assets/" + otherPath, previous);
  env.files.set("config.cnf", "allow_user_asset_override: true\n");
  await withAssetImportJob(changedDictionary, await generation(), signal, async (_file, _plan, _preflight, place, readyPlan) => {
    await stageImportFiles({sourceKind:"file", label:"replace", sources:[stageSources[0]],
      excludedCount:0, signal, onResult:() => {}});
    const [queued] = await listWaitingImportJobs();
    const options = {id:queued.id, attemptId:queued.attemptId, signal, readyPlan, place,
      onResult:(_source, result) => assert.equal(result.result, "overwritten")};
    assert.deepEqual(await placeReadyImports(options), {placed:0, waiting:1, complete:false});
    assert.equal(env.files.get("assets/" + otherPath), previous);
    env.writes.length = 0;
    const result = await placeReadyImports({...options, approveOverwrite(_name, receipt) {
      assert.deepEqual(receipt.previous, [["./assets/" + otherPath,
        createHash("sha256").update(previous).digest("hex"), previous.length]]);
      return true;
    }});
    assert.deepEqual(result, {placed:1, waiting:0, complete:true});
    assert.deepEqual(env.writes.filter(path => path.startsWith("assets/")), ["assets/" + otherPath]);
    assert.ok(env.writes.some(path => path.includes("/backup/")));
    assert.equal([...env.files.keys()].some(path => path.includes("/backup/")), false);
    assert.notEqual(env.removed.find(path => /^cache\/temp\/asset_ops\/\d+$/.test(path)), undefined);
    assert.deepEqual(Buffer.from(env.files.get("assets/" + otherPath)), png);
  });

  const moveTargets = ["move","copy","recover-move"].map(directory => "images/" + directory + "/" + files[0].name);
  for (const [index, path] of moveTargets.entries()) {
    const moveAssets = {assetImportDictionaryGeneration:async () => 5, importDictionary:async () => ({
      generationId:5, text:dictionaryFixture(path),
    })};
    let payloadPath;
    await withAssetImportJob(moveAssets, await generation(), signal, async (_file, _plan, _preflight, place, readyPlan) => {
      await stageImportFiles({sourceKind:"file", label:"move", sources:[stageSources[0]], excludedCount:0, signal,
        onResult:(_source, outcome) => { payloadPath = `cache/temp/asset_import/${outcome.importId}/payload`; }});
      const [job] = await listWaitingImportJobs();
      env.movePaths.add(payloadPath);
      if (index === 1) env.refusedMoves.add(payloadPath);
      if (index === 2) env.failures.add("asset_verification:./assets/" + path);
      env.writes.length = 0;
      const placement = placeReadyImports({id:job.id, attemptId:job.attemptId, signal, readyPlan, place,
        onResult:(_source, outcome) => assert.equal(outcome.result, "new_saved")});
      if (index === 2) await assert.rejects(placement, {supportCode:"ASSET_IMPORT_RECOVERY_REQUIRED"});
      else assert.deepEqual(await placement, {placed:1, waiting:0, complete:true});
      assert.deepEqual(env.writes, index === 1 ? ["assets/" + path] : []);
      assert.equal(env.files.has(payloadPath), false);
      assert.deepEqual(Buffer.from(env.files.get("assets/" + path)), png);
    });
    if (index === 2) {
      env.failures.delete("asset_verification:./assets/" + path);
      await recoverAssetOperations(moveAssets);
      assert.equal(env.files.has("assets/" + path), false);
      assert.deepEqual(Buffer.from(env.files.get(payloadPath)), png);
    }
  }

  const previousPng = Buffer.concat([png, Buffer.from([0])]);
  const paths = [otherPath, placedPath].map(path => "assets/" + path);
  for (const path of paths) env.files.set(path, previousPng);
  const interruptedCommit = "asset_verification:./" + paths[0];
  await withAssetImportJob(changedDictionary, await generation(), signal, async (_file, _plan, _preflight, place, readyPlan) => {
    await stageImportFiles({sourceKind:"file", label:"restore alternate backup", sources:[stageSources[0]],
      excludedCount:0, signal, onResult:() => {}});
    const queued = (await listWaitingImportJobs()).find(job => job.label === "restore alternate backup");
    env.failures.add(interruptedCommit);
    await assert.rejects(placeReadyImports({id:queued.id, attemptId:queued.attemptId, signal, place, readyPlan,
      approveOverwrite:() => true, onResult:() => assert.fail("The interrupted placement cannot report success")}),
    {supportCode:"ASSET_IMPORT_RECOVERY_REQUIRED"});
  });
  env.failures.delete(interruptedCommit);
  const [batch] = env.imports.get("asset_import_batches").values();
  assert.equal(batch.phase, "prepared");
  const [damaged, retained] = batch.items[0].entries.map(entry => entry.backup_path.slice(2));
  const evidence = damaged.replace("/asset_ops/", "/asset_repair/").replace("/backup/", "/backup-evidence/");
  assert.ok(env.files.has(damaged));
  env.files.set(damaged, "damaged previous backup");
  assert.deepEqual(Buffer.from(env.files.get(retained)), previousPng);
  await recoverAssetOperations(changedDictionary);
  for (const path of paths) assert.deepEqual(Buffer.from(env.files.get(path)), previousPng);
  assert.equal(await new Blob([env.files.get(evidence)]).text(), "damaged previous backup");
  assert.equal(env.files.has(damaged), false);
  assert.equal(env.imports.get("asset_import_batches").size, 0);
});

test("a selected failed placement retries a verified payload without rereading its source", async t => {
  const env = browser();
  t.after(() => env.restore());
  const decoder = Object.getOwnPropertyDescriptor(globalThis, "createImageBitmap");
  Object.defineProperty(globalThis, "createImageBitmap", {configurable:true,
    value:async () => ({width:1, height:1, close() {}})});
  t.after(() => decoder ? Object.defineProperty(globalThis, "createImageBitmap", decoder) : delete globalThis.createImageBitmap);
  const name = "retry.png";
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO9Z7N0AAAAASUVORK5CYII=", "base64");
  const file = Object.assign(new Blob([png]), {name});
  const source = {name, path:name, size:file.size, useFile:use => use(file)};
  const signal = new AbortController().signal;
  const assets = {assetImportDictionaryGeneration:async () => 3,
    importDictionary:async () => ({generationId:3, text:dictionaryFixture("images/retry.png")})};
  await withAssetImportJob(assets, await generation(), signal, () => stageImportFiles({
    sourceKind:"file", label:"retry fixture", sources:[source], excludedCount:0, signal, onResult() {},
  }));
  const [queued] = await listWaitingImportJobs();
  const items = env.imports.get("asset_import_items");
  const [item] = items.values();
  items.set(item.import_id, {...item, state:"finished", result:"failed", reason:"write_failed"});
  const jobs = env.imports.get("asset_import_jobs");
  jobs.set(queued.id, {...jobs.get(queued.id), status:"completed_with_issues"});
  const [retry] = await listWaitingImportJobs();
  assert.equal(retry.retryable, 1);
  const payload = `cache/temp/asset_import/${item.import_id}/payload`;
  env.files.set(payload, "damaged contents");
  await assert.rejects(placeWaitingAssetJob(assets, retry, [item.import_id], {signal, retry:true}),
    {supportCode:"ASSET_PAYLOAD_INVALID"});
  assert.equal(items.get(item.import_id).result, "failed");
  env.files.set(payload, png);
  const placed = await placeWaitingAssetJob(assets, retry, [item.import_id], {signal, retry:true});
  assert.deepEqual(placed, {placed:1, waiting:0, complete:true, failed:0});
  assert.deepEqual(Buffer.from(env.files.get("assets/images/retry.png")), png);
  assert.equal(items.get(item.import_id).result, "new_saved");
  await withAssetImportJob(assets, await generation(), signal, () => stageImportFiles({
    sourceKind:"file", label:"external retry", sources:[source], excludedCount:0, signal, onResult() {},
  }));
  const [external] = await listWaitingImportJobs();
  const failed = [...items.values()].find(record => record.job_id === external.id);
  items.set(failed.import_id, {...failed, state:"finished", result:"failed", reason:"read_failed",
    read_complete:false, content_sha256:null});
  env.files.delete(`cache/temp/asset_import/${failed.import_id}/payload`);
  jobs.set(external.id, {...jobs.get(external.id), status:"completed_with_issues"});
  assert.equal((await listWaitingImportJobs())[0].sourceRetry, 1);
  const options = {id:external.id, attemptId:external.attemptId, sourceKind:"file", label:"external retry",
    move:false, retryIds:[failed.import_id], signal, onResult() {}};
  await withAssetImportJob(assets, await generation(), signal, async () => {
    await assert.rejects(resumeImportFiles({...options, sources:[{...source, size:source.size + 1}]}),
      {supportCode:"ASSET_IMPORT_SELECTION_CHANGED"});
    assert.equal(items.get(failed.import_id).state, "finished");
    assert.deepEqual(await resumeImportFiles({...options, sources:[source]}),
      {ready:true, hasIssues:false, remainingUnread:false});
  });
  assert.equal(items.get(failed.import_id).state, "ready");
  assert.equal(items.get(item.import_id).result, "new_saved");
});

test("startup rolls back an uncommitted direct batch only with matching stop evidence", async t => {
  const env = browser();
  t.after(() => env.restore());
  const path = "./assets/images/unfinished.png";
  const source = {name:"unfinished.png", path:"unfinished.png", size:12};
  const job = await createImportJob("file", "fixture", "copy", "immediate");
  const [item] = await appendImportItems(job.job_id, 1, 0, [source]);
  await completeImportEnumeration(job.job_id, 1, 1, 0);
  const batch = await prepareDirectImportBatch({
    operationId:2, jobId:job.job_id, attemptId:1, generationId:3,
    placements:[{importId:item.import_id, path, size:12, approvedAt:42}],
  });
  const dictionaries = {importDictionary:async () => ({generationId:3, text:dictionaryFixture(path.slice("./assets/".length))})};
  env.files.set(path.slice(2), "partial data");
  await assert.rejects(recoverAssetOperations(dictionaries), {reason:"writer_stop_unconfirmed"});
  assert.equal(env.files.has(path.slice(2)), true);
  await withLocks(ASSET_STORAGE_WRITE_LOCKS, () => trackDestinationWrites(batch.operation_id, [path], async () => {}, job));
  await assert.rejects(requireSettledAssetOperations(path), {supportCode:"ASSET_IMPORT_RECOVERY_REQUIRED"});
  await recoverAssetOperations(dictionaries);
  assert.equal(env.files.has(path.slice(2)), false);
  assert.equal(env.imports.get("asset_import_batches").size, 0);
  assert.deepEqual(env.imports.get("asset_import_items").get(item.import_id), item);
  assert.deepEqual(await listWaitingImportJobs(), [{
    id:job.job_id, label:"fixture", status:"paused", enumerated:true, unread:1, ready:0, finished:0,
    attemptId:1, sourceKind:"file", move:false, placementMode:"immediate",
    read:0, readyBytes:0, placed:0, issues:0, retryable:0, sourceRetry:0,
  }]);
  await recoverAssetOperations(dictionaries);
  const input = Object.assign(new Blob(["invalid data"]), {name:source.name});
  const signal = new AbortController().signal;
  const assets = {...dictionaries, assetImportDictionaryGeneration:async () => 3};
  await withAssetImportJob(assets, await generation(), signal, async (_importFile, plan, preflight, place) => {
    const options = {id:job.job_id, attemptId:1, sourceKind:"file", move:false, signal, plan, preflight, place,
      onResult:(_source, outcome) => assert.equal(outcome.result, "failed")};
    const selected = {...source, useFile: use => use(input)};
    await assert.rejects(resumeImportFiles({...options, sources:[{...selected, size:13}]}));
    assert.equal(env.imports.get("asset_import_jobs").get(job.job_id).attempt_id, 1);
    assert.deepEqual(await resumeImportFiles({...options, sources:[selected]}),
      {ready:false, hasIssues:true, remainingUnread:false});
    assert.equal(env.imports.get("asset_import_jobs").get(job.job_id).attempt_id, 2);
    assert.equal(env.imports.get("asset_import_items").get(item.import_id).result, "failed");
    await assert.rejects(resumeImportFiles({...options, sources:[selected]}));
  });
});

test("resuming an incomplete enumeration retains IDs and registers newly found input", async t => {
  const env = browser();
  t.after(() => env.restore());
  const job = await createImportJob("folder", "fixture", "copy", "immediate");
  const sources = ["first.png", "second.png", "skip.txt"].map(name => {
    const file = Object.assign(new Blob(["invalid data"]), {name});
    return {name, path:"fixture/" + name, size:file.size, useFile:use => use(file)};
  });
  const [first] = await appendImportItems(job.job_id, 1, 0, [sources[0]]);
  await recoverAssetOperations();
  const text = dictionaryFixture(...sources.slice(0, 2).map(({name}) => "images/" + name));
  const assets = {assetImportDictionaryGeneration:async () => 3,
    importDictionary:async () => ({generationId:3, text})};
  const signal = new AbortController().signal;
  const outcomes = [];
  await withAssetImportJob(assets, await generation(), signal, async (_file, plan, preflight, place) => {
    const resume = {id:job.job_id, attemptId:1, sourceKind:"folder", label:"fixture", move:false,
      sources, signal, plan, preflight, place,
      onTotal:count => assert.equal(count, 2), onResult:(_source, result) => outcomes.push(result)};
    await assert.rejects(resumeImportFiles({...resume, label:"another-folder"}));
    assert.equal(env.imports.get("asset_import_items").size, 1);
    await resumeImportFiles(resume);
  });
  const recorded = env.imports.get("asset_import_jobs").get(job.job_id);
  assert.equal(recorded.attempt_id, 2);
  assert.equal(recorded.excluded_count, 1);
  assert.equal(recorded.enumeration_complete, true);
  assert.deepEqual(outcomes.map(outcome => outcome.importId), [first.import_id, first.import_id + 1]);
  assert.deepEqual(outcomes.map(outcome => outcome.result), ["failed", "failed"]);
});

async function checkCommittedImportRepair(t, provideFile) {
  const mixed = provideFile === "mixed";
  const localDamaged = provideFile === "local-damaged";
  if (localDamaged) provideFile = false;
  const damaged = provideFile === "damaged";
  const env = browser();
  const decoder = Object.getOwnPropertyDescriptor(globalThis, "createImageBitmap");
  Object.defineProperty(globalThis, "createImageBitmap", {configurable:true, value:async () => ({close() {}})});
  t.after(() => {
    env.restore();
    if (decoder) Object.defineProperty(globalThis, "createImageBitmap", decoder);
    else delete globalThis.createImageBitmap;
  });
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO9Z7N0AAAAASUVORK5CYII=", "base64");
  const sources = ["first.png", "last.png"].map(name => {
    const file = Object.assign(new Blob([png]), {name});
    return {name, path:"fixture/" + name, size:file.size, useFile:use => use(file)};
  });
  const job = await createImportJob("folder", "fixture", "copy", "stage_only");
  const [first, last] = await appendImportItems(job.job_id, 1, 0, sources);
  await completeImportEnumeration(job.job_id, 1, 2, 0);
  const signal = new AbortController().signal;
  await withLocks(ASSET_STORAGE_WRITE_LOCKS, () => stageImportPayloads(job, [{item:first, source:sources[0]}], signal));
  assert.deepEqual(env.writes.filter(path => path.includes(`/asset_import/${first.import_id}/`)),
    [`cache/temp/asset_import/${first.import_id}/payload`]);
  await recoverAssetOperations();
  env.writes.length = 0;
  const store = env.imports.get("asset_import_items");
  const firstRecorded = structuredClone(store.get(first.import_id));
  const results = [];
  const assets = {assetImportDictionaryGeneration:async () => null};
  const resumed = await withAssetImportJob(assets, await generation(), signal, () => resumeImportFiles({
    id:job.job_id, attemptId:1, sourceKind:"folder", label:"fixture", move:false,
    sources:[sources[1]], signal, onResult:(_source, outcome) => results.push(outcome),
    onTotal:(total, counts) => {
      assert.equal(total, 2);
      assert.deepEqual(counts, {finished:0, ready:1, read:1, placed:0});
    },
  }));
  assert.deepEqual(resumed, {ready:true, hasIssues:false, remainingUnread:false});
  assert.deepEqual(results.map(result => [result.importId, result.state]), [[last.import_id, "ready"]]);
  assert.deepEqual(store.get(first.import_id), firstRecorded);
  assert.equal(env.writes.some(path => path.includes(`/${first.import_id}/`)), false);
  const [waiting] = await listWaitingImportJobs();
  assert.equal(waiting.attemptId, 2);
  assert.equal(waiting.status, "awaiting_placement");
  assert.equal(waiting.ready, 2);
  assert.equal(waiting.read, 2);
  assert.equal(waiting.readyBytes, sources[0].size + sources[1].size);
  assert.equal(waiting.placed, 0);
  assert.equal(waiting.issues, 0);
  const dictionary = {
    assetImportDictionaryGeneration:async () => 3,
    importDictionary:async () => ({generationId:3, text:dictionaryFixture("images/first.png",
      ["images/last.png",createHash("sha256").update(png).digest("hex")],
      ["images/replica/last.png",createHash("sha256").update(png).digest("hex")])}),
  };
  const committedPayload = `cache/temp/asset_import/${last.import_id}/payload`;
  await withAssetImportJob(dictionary, await generation(), signal, async (_file, _plan, _preflight, place, readyPlan) => {
    const options = {id:waiting.id, attemptId:waiting.attemptId, signal, place, readyPlan,
      onResult:(source, result) => {
        const expected = source.name === sources[0].name && mixed ? first : last;
        assert.equal(result.importId, expected.import_id);
      }};
    await assert.rejects(placeReadyImports({...options, selectedIds:[last.import_id, last.import_id + 1]}));
    assert.equal(env.files.has("assets/images/last.png"), false);
    env.failures.add(committedPayload);
    await assert.rejects(placeReadyImports({...options, selectedIds:mixed ? [first.import_id, last.import_id] : [last.import_id]}),
      {supportCode:"ASSET_IMPORT_RECOVERY_REQUIRED"});
  });
  const durable = structuredClone(store.get(last.import_id));
  assert.equal(durable.result,"new_saved");
  const batches = env.imports.get("asset_import_batches");
  assert.equal([...batches.values()][0].phase,"committed");
  env.failures.delete(committedPayload);
  if (mixed) {
    env.files.delete(`cache/temp/asset_import/${first.import_id}/payload`);
    env.files.delete("assets/images/first.png");
    env.files.delete("assets/images/last.png");
    const verification = env.imports.get("asset_verification");
    const path = "./assets/images/last.png";
    const expected = structuredClone(verification.get(path));
    const conflicting = {...expected, import_id:first.import_id};
    verification.set(path, conflicting);
    await assert.rejects(recoverAssetOperations(dictionary), /配置と検証記録が一致しません/);
    assert.equal(env.files.has(path.slice(2)), false);
    assert.deepEqual(verification.get(path), conflicting);
    verification.delete(path);
    await assert.rejects(recoverAssetOperations(dictionary), {reason:"committed_missing"});
    assert.deepEqual(Buffer.from(env.files.get("assets/images/last.png")), png);
    assert.equal(env.files.has("assets/images/first.png"), false);
    const repairs = env.imports.get("asset_repair_operations");
    assert.deepEqual([...repairs.values()].map(record => [record.scope_import_id, record.phase]), [[last.import_id,"committed"]]);
    await repairCommittedImportedAssets(dictionary, [
      {size:1, useFile:() => assert.fail("A different size cannot match a repair")},
      {size:png.length, useFile:use => use(new Blob([Buffer.alloc(png.length)]))},
      {size:png.length, useFile:use => use(new Blob([png]))},
    ]);
    assert.deepEqual(Buffer.from(env.files.get("assets/images/first.png")), png);
    assert.deepEqual(verification.get(path), expected);
    assert.deepEqual(store.get(last.import_id),durable);
    assert.equal(batches.size,0);
    assert.equal(repairs.size,0);
    return;
  }
  const damagedPayload = localDamaged || damaged;
  if (damagedPayload) env.files.set(committedPayload, "unexpected staging bytes");
  else env.files.delete(committedPayload);
  env.files.delete("assets/images/last.png");
  env.files.set("assets/images/replica/last.png","unexpected bytes");
  await assert.rejects(recoverAssetOperations(dictionary),
    {supportCode:"ASSET_IMPORT_RECOVERY_REQUIRED",reason:"committed_hash_mismatch",
      message:/素材操作 \d+[\s\S]+last\.png（欠落）[\s\S]+replica\/last\.png（内容不一致）/});
  assert.equal(env.files.has("assets/images/last.png"),false);
  assert.equal(env.files.get("assets/images/replica/last.png"),"unexpected bytes");
  if (localDamaged) env.files.set("assets/images/last.png",png);
  else if (!damaged) env.files.set("assets/images/replica/last.png",png);
  const repairRecords = env.imports.get("asset_repair_operations");
  const failing = damaged || localDamaged ? "assets/images/replica/last.png" : "assets/images/last.png";
  env.failures.add(failing);
  if (provideFile) {
    if (!damaged) {
      env.files.delete("assets/images/replica/last.png");
      await assert.rejects(recoverAssetOperations(dictionary), {reason:"committed_missing"});
    }
    await assert.rejects(repairCommittedImportedAsset(dictionary,new Blob(["wrong"])), /SHA-256/);
    if (damaged) {
      await assert.rejects(repairCommittedImportedAsset(dictionary,new Blob([png]), () => false), /承認/);
      assert.equal(env.files.get(failing),"unexpected bytes");
    }
    assert.equal(repairRecords.size,0);
    const confirm = details => {
      assert.equal(damaged,true);
      assert.deepEqual(details.damaged,["./assets/images/replica/last.png"]);
      return true;
    };
    await assert.rejects(repairCommittedImportedAsset(dictionary,new Blob([png]), confirm),
      {supportCode:"ASSET_IMPORT_RECOVERY_REQUIRED"});
  } else {
    await assert.rejects(recoverAssetOperations(dictionary), {supportCode:"ASSET_IMPORT_RECOVERY_REQUIRED"});
  }
  const [pendingRepair] = repairRecords.values();
  assert.equal(pendingRepair.phase,"prepared");
  if (provideFile) {
    assert.match(pendingRepair.entries[0].source_path,/^\.\/cache\/temp\/asset_repair\/[0-9]+\/payload$/);
    assert.equal(pendingRepair.entries[1].source_path,pendingRepair.entries[0].source_path);
  } else if (localDamaged) {
    assert.equal(pendingRepair.confirmed_at,null);
    assert.equal(pendingRepair.entries[0].source_path,null);
    assert.equal(pendingRepair.entries[1].source_path,"./assets/images/last.png");
  } else {
    assert.equal(pendingRepair.entries[0].source_path,"./assets/images/replica/last.png");
    assert.equal(pendingRepair.entries[1].source_path,null);
  }
  const evidence = `cache/temp/asset_repair/${pendingRepair.repair_id}/evidence/1`;
  if (damaged || localDamaged) {
    assert.equal(pendingRepair.entries[1].expected_before_sha256,createHash("sha256").update("unexpected bytes").digest("hex"));
    assert.equal(await new Blob([env.files.get(evidence)]).text(),"unexpected bytes");
    assert.equal(env.files.get(failing),"unexpected bytes");
  }
  env.failures.delete(failing);
  env.writes.length = 0;
  await recoverAssetOperations(dictionary);
  assert.deepEqual(env.writes.filter(path => path.startsWith("assets/")),
    damaged || localDamaged ? ["assets/images/replica/last.png"]
      : provideFile ? ["assets/images/last.png","assets/images/replica/last.png"] : ["assets/images/last.png"]);
  if (damaged || localDamaged) assert.equal(await new Blob([env.files.get(evidence)]).text(),"unexpected bytes");
  if (provideFile) assert.equal(env.files.has(pendingRepair.entries[0].source_path.slice(2)),false);
  assert.deepEqual(store.get(last.import_id),durable);
  assert.equal(batches.size,0);
  assert.equal(repairRecords.size,0);
  if (damagedPayload) assert.equal(env.files.get(committedPayload),"unexpected staging bytes");
  assert.deepEqual(Buffer.from(env.files.get("assets/images/last.png")), png);
  assert.equal(env.files.has("assets/images/first.png"), false);
  assert.equal(store.get(first.import_id).state, "ready");
  const payload = `cache/temp/asset_import/${first.import_id}/payload`;
  assert.equal(env.files.has(payload), true);
  const deletion = new LocalDeletion();
  await assert.rejects(deletion.preview({categories:["queued_imports"], assetPaths:[payload]}),
    {supportCode:"LOCAL_DELETION_CATEGORY_RETIRED"});
  assert.equal(env.files.has(payload), true);
  assert.equal(store.get(first.import_id).state, "ready");
  assert.deepEqual(Buffer.from(env.files.get("assets/images/last.png")), png);
}

test("resuming a stage-only job preserves ready payloads and restores lost copies",
  t => checkCommittedImportRepair(t, false));
test("a re-provided file restores a committed asset after all saved copies are lost",
  t => checkCommittedImportRepair(t, true));
test("an approved repair preserves damaged bytes before replacing a committed asset",
  t => checkCommittedImportRepair(t, "damaged"));
test("a verified sibling repairs a damaged committed copy and preserves evidence across restart",
  t => checkCommittedImportRepair(t, "local-damaged"));
test("committed recovery fixes a recoverable item while preserving an unresolved sibling item",
  t => checkCommittedImportRepair(t, "mixed"));

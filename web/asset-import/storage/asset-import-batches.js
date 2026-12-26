import {assetPolicy} from "../../shared/io.js";
import {assetImportTransaction} from "../../storage/offline-store.js";
import {checkedBatch} from "../../storage/legacy-import-journal.js";
export {pendingImportBatches} from "../../storage/legacy-import-journal.js";

function readPlacementItems(items, planned, handle, loaded) {
  let remaining = planned.length;
  const records = new Map();
  for (const plan of planned) {
    const request = items.get(plan.import_id);
    request.onsuccess = handle(() => {
      records.set(plan.import_id, request.result);
      if (--remaining === 0) loaded(records);
    });
  }
}

function checkJob(job, jobId, attemptId) {
  if (job?.schema_version !== 1 || job.job_id !== jobId || job.attempt_id !== attemptId ||
      job.enumeration_complete !== true || !["immediate", "stage_only"].includes(job.placement_mode) ||
      !["planning", "importing"].includes(job.status))
    throw new Error("素材取込の試行状態が更新されました。");
}

export function prepareDirectImportBatch({operationId, jobId, attemptId, generationId, placements}) {
  const needsBackup = placements.some(placement => placement.replacements?.length);
  const batch = checkedBatch({
    schema_version: 1, operation_id: operationId, job_id: jobId, attempt_id: attemptId,
    dictionary_generation_id: generationId, phase: needsBackup ? "planned" : "prepared",
    items: placements.map(({importId, path, paths = [path], retainedPaths = [], replacements = [],
      size, approvedAt, payloadHash = null, group = null, nativeMove = false}) => ({
      import_id: importId, mode: payloadHash === null ? "direct" : "payload", candidate_group_sha256: group, approved_at: approvedAt,
      ...(nativeMove ? {native_move:true} : {}),
      result_on_commit: null, reason: null, entries: paths.map((destination_path, index) => {
        const retained = retainedPaths.includes(destination_path);
        const replacement = replacements.find(([path]) => path === destination_path);
        return {
          destination_path, new_sha256: payloadHash, new_size_bytes: size,
          previous_existed: retained || Boolean(replacement), previous_sha256: retained ? payloadHash : replacement?.[1] ?? null,
          backup_path: replacement ? `./cache/temp/asset_ops/${operationId}/${importId}/backup/${index}` : null,
          write_required: !retained,
        };
      }),
    })),
  });
  return assetImportTransaction(({jobs, items, batches, handle, complete}) => {
    const request = jobs.get(jobId);
    request.onsuccess = handle(() => {
      checkJob(request.result, jobId, attemptId);
      readPlacementItems(items, batch.items, handle, records => {
        for (const plan of batch.items) {
          const item = records.get(plan.import_id);
          const entry = plan.entries[0];
          const ready = plan.mode === "payload";
          if (item?.schema_version !== 1 || item.import_id !== plan.import_id || item.job_id !== jobId ||
              item.state !== (ready ? "ready" : "unread") || item.operation_id !== null ||
              item.read_complete !== ready || (ready && item.content_sha256 !== entry.new_sha256) ||
              (ready ? request.result.placement_mode !== "stage_only" : request.result.placement_mode !== "immediate") ||
              item.result !== null || !newPathsMatch(plan, item.size_bytes, entry.new_sha256))
            throw new Error("配置対象の素材が未読込み状態と一致しません。");
          items.put({...item, state: "placing", operation_id: operationId,
            destination_paths: plan.entries.map(entry => entry.destination_path)}, item.import_id);
        }
        batches.add(batch, operationId);
        jobs.put({...request.result, status: "importing"}, jobId);
        complete(batch);
      });
    });
  }, true);
}

function newPathsMatch(plan, size, digest) {
  return plan.entries.every(entry =>
    entry.new_size_bytes === size && entry.new_sha256 === digest &&
    (entry.write_required ? (!entry.previous_existed || plan.mode === "payload") : plan.mode === "payload" &&
      entry.previous_existed && entry.previous_sha256 === digest));
}

function pathsMatch(record, plan) {
  return record.destination_paths?.length === plan.entries.length &&
    plan.entries.every((entry, index) => record.destination_paths[index] === entry.destination_path);
}

function placementVerification(batch, item, plan, path) {
  return {
    schema_version: 1, path, import_id: item.import_id, original_filename: item.original_filename,
    sha256: item.content_sha256, size_bytes: item.size_bytes,
    dictionary_generation_id: batch.dictionary_generation_id,
    candidate_group_sha256: plan.candidate_group_sha256, approved_at: plan.approved_at,
  };
}

function reconcileVerification(verification, batch, items, handle, done, restore = false) {
  const expected = batch.items.flatMap((plan, index) => {
    const item = items[index];
    return item.destination_paths.map(path => placementVerification(batch, item, plan, path));
  });
  let remaining = expected.length;
  if (!remaining) return done();
  for (const record of expected) {
    const request = verification.get(record.path);
    request.onsuccess = handle(() => {
      const saved = request.result;
      if (saved !== undefined && Object.entries(record).some(([key, value]) => saved?.[key] !== value))
        throw new Error("素材の配置と検証記録が一致しません: " + record.path);
      if (restore && saved === undefined) verification.put(record, record.path);
      if (--remaining === 0) done();
    });
  }
}

function commitDirectItem(record, batch, plan, outcome) {
  const entry = plan.entries[0];
  const ready = plan.mode === "payload";
  if (record?.schema_version !== 1 || record.import_id !== plan.import_id ||
      record.job_id !== batch.job_id || record.state !== "placing" ||
      record.operation_id !== batch.operation_id || record.read_complete !== ready || record.result !== null ||
      (ready && record.content_sha256 !== entry.new_sha256) ||
      !newPathsMatch(plan, record.size_bytes, entry.new_sha256) || !pathsMatch(record, plan) ||
      !outcome || ![null, "new_saved", "identical", "overwritten", "failed"].includes(outcome.result))
    throw new Error("直接配置の確定対象が耐久記録と一致しません。");
  const success = ["new_saved", "identical", "overwritten"].includes(outcome.result);
  const written = plan.entries.filter(entry => entry.write_required);
  const expected = written.some(entry => entry.previous_existed) ? "overwritten" : written.length ? "new_saved" : "identical";
  if (success && outcome.result !== expected)
    throw new Error("素材の配置結果が変更予定と一致しません。");
  if (ready && success && outcome.sha256 !== entry.new_sha256)
    throw new Error("配置した素材のSHA-256が配置待ち記録と一致しません。");
  const digest = success ? outcome.sha256 : ready ? entry.new_sha256 : null;
  const reason = outcome.reason ?? null;
  const item = {
    ...record, state: outcome.result === null ? (ready ? "ready" : "unread") : "finished",
    content_sha256: digest, read_complete: success || ready, result: outcome.result, reason,
  };
  if (!success) {
    item.operation_id = null;
    item.destination_paths = [];
  }
  return {item, plan: {...plan, result_on_commit: outcome.result, reason,
    entries: plan.entries.map(entry => ({...entry, new_sha256: digest}))}};
}

// Only call after every destination was verified or reverted under the writer lock.
export function commitDirectImportBatch(operationId, attemptId, outcomes) {
  const results = new Map(outcomes.map(outcome => [outcome.importId, outcome]));
  if (results.size !== outcomes.length) throw new Error("直接配置の確定結果が重複しています。");
  return assetImportTransaction(({jobs, items, batches, verification, handle, complete}) => {
    const request = batches.get(operationId);
    request.onsuccess = handle(() => {
      const batch = checkedBatch(request.result);
      if (batch.operation_id !== operationId || batch.attempt_id !== attemptId ||
          batch.phase !== "prepared" || batch.items.length !== results.size)
        throw new Error("直接配置の確定対象が更新されました。");
      const job = jobs.get(batch.job_id);
      job.onsuccess = handle(() => {
        checkJob(job.result, batch.job_id, attemptId);
        readPlacementItems(items, batch.items, handle, records => {
          const updates = batch.items.map(plan => commitDirectItem(
            records.get(plan.import_id), batch, plan, results.get(plan.import_id)));
          const committed = checkedBatch({...batch, phase: "committed", items: updates.map(update => update.plan)});
          for (const {item, plan} of updates) {
            items.put(item, item.import_id);
            if (!["new_saved", "overwritten", "identical"].includes(item.result)) continue;
            for (const path of item.destination_paths) {
              verification.put(placementVerification(committed, item, plan, path), path);
            }
          }
          batches.put(committed, operationId);
          complete(committed);
        });
      });
    });
  }, true, false, {terminal:true});
}

export function readDirectRecoveryItems(batch) {
  return assetImportTransaction(({jobs, items, verification, handle, complete}) => {
    const job = jobs.get(batch.job_id);
    job.onsuccess = handle(() => {
      checkJob(job.result, batch.job_id, batch.attempt_id);
      readPlacementItems(items, batch.items, handle, records => {
        const verified = batch.items.map(plan => {
          const item = records.get(plan.import_id);
          if (batch.phase !== "committed") {
            commitDirectItem(item, batch, plan, {result: null});
            return item;
          }
          const entry = plan.entries[0];
          const success = ["new_saved", "overwritten", "identical"].includes(plan.result_on_commit);
          const ready = plan.mode === "payload";
          if (item?.schema_version !== 1 || item.import_id !== plan.import_id ||
              item.job_id !== batch.job_id || item.result !== plan.result_on_commit ||
              item.state !== (item.result === null ? (ready ? "ready" : "unread") : "finished") ||
              item.read_complete !== (success || ready) || item.content_sha256 !== entry.new_sha256 ||
              !newPathsMatch(plan, item.size_bytes, item.content_sha256) ||
              item.operation_id !== (success ? batch.operation_id : null) ||
              (success ? !pathsMatch(item, plan) : item.destination_paths?.length !== 0))
            throw new Error("直接配置の確定記録が耐久記録と一致しません。");
          return item;
        });
        if (batch.phase === "committed")
          reconcileVerification(verification, batch, verified, handle, () => complete(verified));
        else complete(verified);
      });
    });
  });
}

export function transitionPlannedImportBatch(batch) {
  return assetImportTransaction(({batches, handle, complete}) => {
    const request = batches.get(batch.operation_id);
    request.onsuccess = handle(() => {
      const current = checkedBatch(request.result);
      if (current.phase !== "planned" || JSON.stringify(current) !== JSON.stringify(batch))
        throw new Error("素材配置の計画が更新されました。");
      const prepared = checkedBatch({...current, phase:"prepared"});
      batches.put(prepared, batch.operation_id);
      complete(prepared);
    });
  }, true);
}

export function validateAssetRepair(plan, batch) {
  const checked = assetPolicy("assetRepairOperation", plan, batch);
  if (!checked.ok) throw new Error(checked.error);
  return checked.value;
}

export function readBatchRepairs(batch) {
  return assetImportTransaction(({repairs, handle, complete}) => {
    const request = repairs.index("operation").getAll(batch.operation_id);
    request.onsuccess = handle(() => complete(request.result.map(plan => validateAssetRepair(plan, batch))));
  });
}

export function storeBatchRepair(batch, plan, previous = null) {
  const checked = validateAssetRepair(plan, batch);
  if (previous === null ? checked.phase !== "prepared"
    : previous.phase !== "prepared" || JSON.stringify(checked) !== JSON.stringify({...previous, phase:"committed"}))
    throw new Error("素材修復の確定手順が不正です。");
  return assetImportTransaction(({batches, repairs, handle, complete}) => {
    const original = batches.get(batch.operation_id);
    original.onsuccess = handle(() => {
      if (JSON.stringify(checkedBatch(original.result)) !== JSON.stringify(batch))
        throw new Error("修復元の配置バッチが変更されました。");
      const request = repairs.get(plan.repair_id);
      request.onsuccess = handle(() => {
        if (JSON.stringify(request.result ?? null) !== JSON.stringify(previous))
          throw new Error("素材修復の計画が変更されました。");
        repairs.put(checked, plan.repair_id);
        complete(checked);
      });
    });
  }, true);
}

export function finishDirectImportBatch(committed, verifiedItems = null) {
  return assetImportTransaction(({batches, repairs, verification, handle, complete}) => {
    const request = batches.get(committed.operation_id);
    request.onsuccess = handle(() => {
      const current = checkedBatch(request.result);
      if (current.phase !== "committed" || JSON.stringify(current) !== JSON.stringify(committed))
        throw new Error("配置バッチの確定記録が更新されました。");
      const pending = repairs.index("operation").getAll(committed.operation_id);
      pending.onsuccess = handle(() => {
        for (const record of pending.result) {
          const plan = validateAssetRepair(record, current);
          if (plan.phase !== "committed") throw new Error("未確定の素材修復があります。");
          repairs.delete(plan.repair_id);
        }
        const finish = () => {
          batches.delete(committed.operation_id);
          complete(null);
        };
        if (verifiedItems) reconcileVerification(verification, current, verifiedItems, handle, finish, true);
        else finish();
      });
    });
  }, true, false, {terminal:true});
}

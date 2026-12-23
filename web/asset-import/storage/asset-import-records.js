import {inspectImportCandidates} from "../planning/asset-import-candidate-names.js";
import {assetImportTransaction, canReserveLocalIds} from "../../storage/offline-store.js";

export const MAX_BATCH_ITEMS = 256;
const ACTIVE = ["scanning", "planning", "importing"];
const WAITING = ["paused", "source_unavailable", "storage_failed", "awaiting_placement", "recovery_required", "completed_with_issues"];
const RESUMABLE = ["paused", "source_unavailable", "storage_failed"];
const ITEM_STATES = ["unread", "ready", "finished"];

function matchesJobAttempt(job, id, attemptId) {
  return job?.schema_version === 1 && job.job_id === id && job.attempt_id === attemptId;
}

function canAdvanceAttempt(attemptId) {
  return Number.isSafeInteger(attemptId) && attemptId >= 1 && attemptId < Number.MAX_SAFE_INTEGER;
}

function requireScanningJob(job, id, attemptId) {
  if (!matchesJobAttempt(job, id, attemptId) || job.status !== "scanning" ||
      job.enumeration_complete !== false)
    throw new Error("素材取込の列挙状態が更新されました。");
}

function reserveIds(counters, kind, count, handle, reserved) {
  const key = "local-id:" + kind;
  const request = counters.get(key);
  request.onsuccess = handle(() => {
    const previous = request.result === undefined ? 0 : request.result;
    if (!canReserveLocalIds(previous, count))
      throw new Error("素材取込IDの上限に達したか、記録が破損しています。");
    // Reserved IDs are previous + 1 through previous + count.
    counters.put(previous + count, key);
    reserved(previous + 1);
  });
}

export function createImportJob(sourceKind, label, externalMode, placementMode) {
  if (!["file", "folder", "zip", "opfs_pending"].includes(sourceKind) ||
      typeof label !== "string" || !["copy", "move"].includes(externalMode) ||
      (externalMode === "move" && !["file", "folder"].includes(sourceKind)) ||
      !["immediate", "stage_only"].includes(placementMode))
    throw new Error("不正な素材取込設定です。");
  return assetImportTransaction(({jobs, counters, handle, complete}) => {
    reserveIds(counters, "operation_id", 1, handle, jobId => {
      const job = {
        schema_version: 1, job_id: jobId, source_kind: sourceKind, source_label: label,
        external_mode: externalMode, placement_mode: placementMode,
        enumeration_complete: false, excluded_count: 0, status: "scanning",
        attempt_id: 1, created_at: Date.now(),
      };
      jobs.add(job, jobId);
      complete(job);
    });
  }, true, false, {activity:true});
}

export function appendImportItems(jobId, attemptId, firstIndex, sources) {
  if (!Number.isSafeInteger(firstIndex) || firstIndex < 0 ||
      sources.length < 1 || sources.length > MAX_BATCH_ITEMS ||
      !Number.isSafeInteger(firstIndex + sources.length - 1))
    throw new Error("素材取込の列挙範囲が不正です。");
  const checks = inspectImportCandidates(sources);
  if (checks.some((check, index) => !check.ok || check.value !== null || typeof sources[index].path !== "string"))
    throw new Error("不正な素材入力を登録できません。");
  return assetImportTransaction(({jobs, items, counters, handle, complete}) => {
    const request = jobs.get(jobId);
    request.onsuccess = handle(() => {
      const job = request.result;
      requireScanningJob(job, jobId, attemptId);
      const reserve = () => reserveIds(counters, "import_id", sources.length, handle, firstId => {
        const registered = sources.map((source, index) => ({
          schema_version: 1, import_id: firstId + index, job_id: jobId,
          source_index: firstIndex + index, original_filename: source.name,
          source_relative_path: source.path, size_bytes: source.size, content_sha256: null,
          read_complete: false, state: "unread", operation_id: null,
          destination_paths: [], result: null, reason: null,
        }));
        for (const item of registered) items.add(item, item.import_id);
        complete(registered);
      });
      if (firstIndex === 0) return reserve();
      const previous = items.index("job_source").getKey([jobId, firstIndex - 1]);
      previous.onsuccess = handle(() => {
        if (previous.result === undefined) throw new Error("素材取込の列挙に欠番があります。");
        reserve();
      });
    });
  }, true, false, {activity:true});
}

export function completeImportEnumeration(jobId, attemptId, count, excludedCount) {
  if (![count, excludedCount].every(value => Number.isSafeInteger(value) && value >= 0))
    throw new Error("素材取込の件数が不正です。");
  return assetImportTransaction(({jobs, items, handle, complete}) => {
    const request = jobs.get(jobId);
    request.onsuccess = handle(() => {
      const job = request.result;
      requireScanningJob(job, jobId, attemptId);
      const index = items.index("job_source");
      const extra = index.getKey([jobId, count]);
      const last = count === 0 ? null : index.getKey([jobId, count - 1]);
      // IDB completes requests in the order in which they were issued.
      (last ?? extra).onsuccess = handle(() => {
        if (extra.result !== undefined || (last && last.result === undefined))
          throw new Error("素材取込の列挙件数が記録と一致しません。");
        const completed = {...job, enumeration_complete: true, excluded_count: excludedCount, status: "planning"};
        jobs.put(completed, jobId);
        complete(completed);
      });
    });
  }, true, false, {activity:true});
}

export function finishImportJob(job, status) {
  if (!["completed", "completed_with_issues", "paused", "source_unavailable",
      "storage_failed", "recovery_required", "awaiting_placement"].includes(status))
    throw new Error("不正な素材取込結果です。");
  return assetImportTransaction(({jobs, handle}) => {
    const request = jobs.get(job.job_id);
    request.onsuccess = handle(() => {
      const current = request.result;
      if (!matchesJobAttempt(current, job.job_id, job.attempt_id) || !ACTIVE.includes(current.status))
        throw new Error("素材取込の試行状態が更新されました。");
      jobs.put({...current, status}, job.job_id);
    });
  }, true, false, {terminal:true});
}

export function recordStagedImportItems(job, outcomes) {
  const ids = new Set(outcomes.map(({importId}) => importId));
  if (outcomes.length < 1 || outcomes.length > MAX_BATCH_ITEMS || ids.size !== outcomes.length)
    throw new Error("配置待ちの保存結果が不正です。");
  return assetImportTransaction(({jobs, items, handle}) => {
    const parent = jobs.get(job.job_id);
    parent.onsuccess = handle(() => {
      const current = parent.result;
      if (!matchesJobAttempt(current, job.job_id, job.attempt_id) ||
          !["planning", "importing"].includes(current.status) || current.enumeration_complete !== true ||
          current.placement_mode !== "stage_only")
        throw new Error("配置待ちの取込試行が更新されました。");
      for (const outcome of outcomes) {
        const request = items.get(outcome.importId);
        request.onsuccess = handle(() => {
          const item = request.result;
          if (item?.schema_version !== 1 || item.job_id !== job.job_id ||
              item.import_id !== outcome.importId || item.state !== "unread" || item.read_complete !== false)
            throw new Error("配置待ちの素材が未読込み記録と一致しません。");
          if (outcome.state === "ready" && /^[a-f0-9]{64}$/.test(outcome.sha256)) {
            items.put({...item, state:"ready", content_sha256:outcome.sha256, read_complete:true}, item.import_id);
          } else if (outcome.state === "failed" && typeof outcome.reason === "string") {
            items.put({...item, state:"finished", result:"failed", reason:outcome.reason}, item.import_id);
          } else {
            throw new Error("未検証の素材を配置待ちとして保存できません。");
          }
        });
      }
      jobs.put({...current, status:"importing"}, job.job_id);
    });
  }, true, false, {activity:true});
}

// Run only during startup recovery, with both asset locks held and journals settled.
export function pauseInterruptedImportJobs() {
  return assetImportTransaction(({jobs, handle}) => {
    const index = jobs.index("status");
    for (const status of ACTIVE) {
      const request = index.getAll(status);
      request.onsuccess = handle(() => {
        for (const job of request.result) {
          if (job.schema_version !== 1 || !Number.isSafeInteger(job.job_id) || job.job_id < 1)
            throw new Error("中断した素材取込の記録が不正です。");
          jobs.put({...job, status: "paused"}, job.job_id);
        }
      });
    }
  }, true);
}

export function listWaitingImportJobs() {
  return assetImportTransaction(({jobs, items, handle, complete}) => {
    let remainingJobs = WAITING.length;
    const waiting = [];
    for (const status of WAITING) {
      const request = jobs.index("status").getAll(status);
      request.onsuccess = handle(() => {
        waiting.push(...request.result);
        if (--remainingJobs === 0) finishWaitingSummary(waiting, items.index("job"), handle, complete);
      });
    }
  });
}

export const isPlacedImportResult = result => ["new_saved", "identical", "overwritten"].includes(result);

function finishWaitingSummary(jobs, items, handle, complete) {
  jobs.sort((left, right) => Number(left.status === "completed_with_issues") -
    Number(right.status === "completed_with_issues") || left.job_id - right.job_id);
  let remaining = jobs.length;
  if (!remaining) return complete([]);
  const summary = jobs.map(job => ({
    id: job.job_id, label: job.source_label, status: job.status, enumerated: job.enumeration_complete,
    attemptId: job.attempt_id, sourceKind: job.source_kind, move: job.external_mode === "move",
    placementMode: job.placement_mode,
    unread:0, ready:0, finished:0, read:0, readyBytes:0, placed:0, issues:0, retryable:0, sourceRetry:0,
  }));
  for (const job of summary) {
    const request = items.openCursor(job.id);
    request.onsuccess = handle(() => {
      const cursor = request.result;
      if (!cursor) {
        if (--remaining === 0)
          complete(summary.filter(row => row.status !== "completed_with_issues" ||
            row.placementMode === "stage_only" && row.retryable > 0 || row.sourceRetry > 0));
        return;
      }
      const item = cursor.value;
      if (!ITEM_STATES.includes(item.state)) throw new Error("素材取込の記録が不正です。");
      job[item.state]++;
      if (item.read_complete === true) job.read++;
      if (item.state === "ready") {
        if (!Number.isSafeInteger(item.size_bytes) || item.size_bytes < 1 ||
            !Number.isSafeInteger(job.readyBytes + item.size_bytes))
          throw new Error("配置待ち素材の容量記録が不正です。");
        job.readyBytes += item.size_bytes;
      }
      if (isPlacedImportResult(item.result)) job.placed++;
      if (["failed", "skipped"].includes(item.result)) job.issues++;
      if (canRetryPayload(item)) job.retryable++;
      if (canRetrySource(item)) job.sourceRetry++;
      cursor.continue();
    });
  }
}

function checkResumable(job, id, attemptId) {
  if (!matchesJobAttempt(job, id, attemptId) ||
      !canAdvanceAttempt(attemptId) ||
      !RESUMABLE.includes(job.status) || typeof job.enumeration_complete !== "boolean" ||
      !["immediate", "stage_only"].includes(job.placement_mode))
    throw new Error("この素材取込は現在の状態から再開できません。");
}

export function readResumableImport(id, attemptId, retryIds = null) {
  const selected = retryIds === null ? null : new Set(retryIds);
  return readImportAttemptItems(id, attemptId, selected ? checkSourceRetryJob : checkResumable, (job, items) => {
    const records = items.sort((left, right) => left.source_index - right.source_index);
    const unread = [];
    let hasIssues = false;
    let finished = 0;
    let ready = 0;
    let read = 0;
    let placed = 0;
    let remainingUnread = false;
    for (const [index, item] of records.entries()) {
      if (item.schema_version !== 1 || item.job_id !== id || item.source_index !== index ||
          !ITEM_STATES.includes(item.state) ||
          (item.state === "ready" && job.placement_mode !== "stage_only") ||
          (!job.enumeration_complete && item.state !== "unread"))
        throw new Error("再開する素材の記録を確認できません。");
      if (selected?.has(item.import_id)) {
        if (!canRetrySource(item)) throw new Error("再試行する素材の記録が更新されました。");
        unread.push(item);
        continue;
      }
      if (item.state === "unread") {
        if (selected) remainingUnread = true;
        else unread.push(item);
      }
      if (item.state === "finished") finished++;
      if (item.state === "ready") ready++;
      if (item.read_complete === true) read++;
      if (isPlacedImportResult(item.result)) placed++;
      hasIssues ||= item.result === "failed";
    }
    if (selected && (!selected.size || unread.length !== selected.size || selected.size !== retryIds.length))
      throw new Error("再試行する素材の記録が更新されました。");
    return {job, items:unread, hasIssues, finished, ready, read, placed, total:records.length, remainingUnread};
  });
}

function readImportAttemptItems(id, attemptId, validate, summarize) {
  return assetImportTransaction(({jobs, items, handle, complete}) => {
    const request = jobs.get(id);
    request.onsuccess = handle(() => {
      const job = request.result;
      validate(job, id, attemptId);
      const all = items.index("job").getAll(id);
      all.onsuccess = handle(() => complete(summarize(job, all.result)));
    });
  });
}

export function startImportAttempt(job, retryItems = null) {
  return startValidatedAttempt(job, retryItems ? checkSourceRetryJob : checkResumable, retryItems);
}

function startValidatedAttempt(job, validate, retryItems = null) {
  return assetImportTransaction(({jobs, items, handle, complete}) => {
    const request = jobs.get(job.job_id);
    request.onsuccess = handle(() => {
      const current = request.result;
      validate(current, job.job_id, job.attempt_id);
      for (const expected of retryItems ?? []) {
        const read = items.get(expected.import_id);
        read.onsuccess = handle(() => {
          const item = read.result;
          if (!canRetrySource(item) || item.job_id !== current.job_id || item.result !== expected.result ||
              item.content_sha256 !== expected.content_sha256 || item.size_bytes !== expected.size_bytes ||
              item.source_relative_path !== expected.source_relative_path || item.original_filename !== expected.original_filename)
            throw new Error("再試行する素材の記録が更新されました。");
          items.put({...item, state:"unread", result:null, reason:null}, item.import_id);
        });
      }
      // The next attempt ID is the validated current ID plus one.
      const next = {...current, attempt_id: current.attempt_id + 1,
        status: current.enumeration_complete ? "planning" : "scanning"};
      jobs.put(next, next.job_id);
      complete(next);
    });
  }, true, false, {activity:true});
}

function checkReadyJob(job, id, attemptId) {
  if (!matchesJobAttempt(job, id, attemptId) ||
      job.placement_mode !== "stage_only" || job.enumeration_complete !== true ||
      !canAdvanceAttempt(attemptId) ||
      (job.status !== "awaiting_placement" && !RESUMABLE.includes(job.status)))
    throw new Error("この配置待ちの取込 Job は現在の状態から配置できません。");
}

export function readReadyPlacement(id, attemptId) {
  return readImportAttemptItems(id, attemptId, checkReadyJob, (job, items) => {
    const ready = [];
    let unread = false;
    let hasIssues = false;
    let read = 0;
    let placed = 0;
    for (const item of items) {
      unread ||= item.state === "unread";
      hasIssues ||= item.result === "failed";
      if (item.read_complete === true) read++;
      if (isPlacedImportResult(item.result)) placed++;
      if (item.state !== "ready") continue;
      if (item.schema_version !== 1 || item.job_id !== id || item.read_complete !== true ||
          item.operation_id !== null || item.result !== null ||
          !Number.isSafeInteger(item.size_bytes) || item.size_bytes < 1 ||
          typeof item.content_sha256 !== "string" || !/^[a-f0-9]{64}$/.test(item.content_sha256))
        throw new Error("配置待ちの素材記録が不正です。");
      ready.push(item);
    }
    ready.sort((left, right) => left.import_id - right.import_id);
    return {job, items:ready, unread, hasIssues, total:items.length, read, placed};
  });
}

export function startReadyPlacement(job) {
  return startValidatedAttempt(job, checkReadyJob);
}

function canDiscardPayload(item, id, alreadyDiscarded = false) {
  return item?.schema_version === 1 && item.import_id === id && Number.isSafeInteger(id) && id > 0 &&
    Number.isSafeInteger(item.job_id) && item.job_id > 0 && item.operation_id === null &&
    Number.isSafeInteger(item.size_bytes) && item.size_bytes > 0 &&
    typeof item.content_sha256 === "string" && /^[a-f0-9]{64}$/.test(item.content_sha256) &&
    (item.state === "ready" && item.read_complete === true && item.result === null ||
      alreadyDiscarded && item.state === "finished" && item.read_complete === false &&
        item.result === "skipped" && item.reason === "user_discarded");
}

function canRetryPayload(item) {
  return item?.state === "finished" && ["failed", "skipped"].includes(item.result) &&
    canDiscardPayload({...item, state:"ready", result:null}, item.import_id);
}

function canRetrySource(item) {
  return item?.schema_version === 1 && item.state === "finished" && item.read_complete === false &&
    item.operation_id === null && item.reason !== "user_discarded" && ["failed", "skipped"].includes(item.result);
}

function checkSourceRetryJob(job, id, attemptId) {
  if (!matchesJobAttempt(job, id, attemptId) || !canAdvanceAttempt(attemptId) || !job.enumeration_complete ||
      !["immediate", "stage_only"].includes(job.placement_mode) ||
      !["completed_with_issues", "awaiting_placement", ...RESUMABLE].includes(job.status))
    throw new Error("この素材取込は現在の状態から再試行できません。");
}

export function readRetryableSources(id, attemptId) {
  return readImportAttemptItems(id, attemptId, checkSourceRetryJob, (_job, items) => items.filter(canRetrySource));
}

function checkRetryJob(job, id, attemptId) {
  if (!matchesJobAttempt(job, id, attemptId) || job.placement_mode !== "stage_only" ||
      !job.enumeration_complete || !canAdvanceAttempt(attemptId) ||
      !["completed_with_issues", "awaiting_placement", ...RESUMABLE].includes(job.status))
    throw new Error("この取り込みの失敗項目は現在の状態から再試行できません。");
}

export function readRetryablePayloads(id, attemptId) {
  return readImportAttemptItems(id, attemptId, checkRetryJob, (job, items) =>
    items.filter(canRetryPayload));
}

export function requeueVerifiedPayloads(id, attemptId, verified) {
  return assetImportTransaction(({jobs, items, handle}) => {
    const job = jobs.get(id);
    job.onsuccess = handle(() => {
      checkRetryJob(job.result, id, attemptId);
      for (const expected of verified) {
        const request = items.get(expected.import_id);
        request.onsuccess = handle(() => {
          const item = request.result;
          if (!canRetryPayload(item) || item.job_id !== id ||
              item.content_sha256 !== expected.content_sha256 || item.size_bytes !== expected.size_bytes ||
              item.result !== expected.result)
            throw new Error("再試行する素材の記録が更新されました。");
          items.put({...item, state:"ready", result:null, reason:null}, item.import_id);
        });
      }
      jobs.put({...job.result, status:"awaiting_placement"}, id);
    });
  }, true);
}

export function queuedPayloadChoices() {
  return assetImportTransaction(({items, handle, complete}) => {
    const request = items.index("state").getAll("ready");
    request.onsuccess = handle(() => {
      if (request.result.some(item => !canDiscardPayload(item, item.import_id)))
        throw new Error("配置待ち素材の記録を確認できません。");
      complete(request.result);
    });
  });
}

export function queuedDeletionRecord(id, expected) {
  return assetImportTransaction(({items, handle, complete}) => {
    const request = items.get(id);
    request.onsuccess = handle(() => {
      const record = request.result;
      if (!canDiscardPayload(record, id, true) || record.content_sha256 !== expected.sha256 ||
          record.size_bytes !== expected.size) throw new Error("破棄対象の素材記録が更新されました。");
      complete(record);
    });
  });
}

export function markQueuedPayloadDiscarded(item) {
  return assetImportTransaction(({jobs, items, handle}) => {
    const current = items.get(item.import_id);
    current.onsuccess = handle(() => {
      if (!canDiscardPayload(current.result, item.import_id, true) ||
          current.result.content_sha256 !== item.content_sha256 || current.result.job_id !== item.job_id)
        throw new Error("破棄対象の素材記録が更新されました。");
      items.put({...current.result, state:"finished", result:"skipped",
        reason:"user_discarded", read_complete:false}, item.import_id);
      const job = jobs.get(item.job_id);
      job.onsuccess = handle(() => {
        const unread = items.index("job_state").count([item.job_id, "unread"]);
        const ready = items.index("job_state").count([item.job_id, "ready"]);
        ready.onsuccess = handle(() => {
          if (job.result?.enumeration_complete === true && unread.result === 0 && ready.result === 0)
            jobs.put({...job.result, status:"cancelled"}, item.job_id);
        });
      });
    });
  }, true);
}

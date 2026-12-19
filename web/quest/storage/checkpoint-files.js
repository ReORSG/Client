import {assetPolicy, boundary, digest, fail, ok, opfsDirectory, writeFile} from "../../shared/io.js";
import {deletionPolicy, offlineTransaction} from "../../data/storage/offline-store.js";
import {rustCore} from "../../shared/rust-core.js";
import {reportError} from "../../shared/error-log.js";

export const checkpointDecoder = new TextDecoder("utf-8", {fatal:true});
export const checkpointName = "quest.json";
const checkpointBackup = "quest.previous.json";
const checkpointPending = "quest.pending.json";
export const checkpointWriteJournal = "quest.write.json";
export const expiredCheckpointWrite = "クエストの開始操作が更新されました。";
export const QUEST_CHECKPOINT_WRITE_PATH = ".cache/" + checkpointWriteJournal;

export function hasQuestCheckpointEvidence() {
  return hasCheckpointFile([checkpointName, checkpointWriteJournal, checkpointBackup]);
}

export function hasActiveQuestCheckpoint() {
  // A backup left after journal removal is kept as evidence but cannot resume a run.
  return hasCheckpointFile([checkpointName, checkpointWriteJournal]);
}

async function hasCheckpointFile(names) {
  const active = await offlineTransaction(state => ({answer:state && Object.hasOwn(state, "quest_checkpoint")
    ? state.quest_checkpoint !== null : undefined}), false, {initialOwnershipRecovery:true});
  if (active !== undefined) return active;
  let directory;
  try {
    directory = await opfsDirectory([".cache"]);
  } catch (error) {
    if (error.name === "NotFoundError") return false;
    throw error;
  }
  for (const name of names) {
    try {
      await directory.getFileHandle(name);
      return true;
    } catch (error) {
      if (error.name !== "NotFoundError") throw error;
    }
  }
  return false;
}

export function checkpointRecoveryFailure(failure, stage, name = checkpointName) {
  return Object.assign(failure, {code:"QUEST_CHECKPOINT_RECOVERY_REQUIRED", path:"./.cache/" + name,
    logContext:{...failure.logContext, stage}});
}

export async function readCheckpointText(file) {
  return checkpointDecoder.decode(await readBoundedCheckpointBytes(file));
}

export async function readCheckpointBytes(directory, name) {
  const handle = await directory.getFileHandle(name);
  return readBoundedCheckpointBytes(await handle.getFile());
}

export function requireCheckpointSize(size) {
  const limit = assetPolicy("jsonByteLimit");
  if (!limit.ok) throw new Error(limit.error);
  if (size > limit.value)
    throw Object.assign(new Error("クエストの再開データがサイズ上限を超えています。保存データは保持されます。"),
      {supportCode:"QUEST_CHECKPOINT_SIZE_LIMIT"});
}

export async function readBoundedCheckpointBytes(file) {
  requireCheckpointSize(file.size);
  return new Uint8Array(await file.arrayBuffer());
}

async function checkpointBytesMatch(directory, name, expected) {
  const bytes = await readCheckpointBytes(directory, name);
  return sameCheckpointBytes(bytes, expected);
}

function sameCheckpointBytes(bytes, expected) {
  if (bytes === null || expected === null) return bytes === expected;
  return bytes.length === expected.length && bytes.every((byte, index) => byte === expected[index]);
}

export async function optionalCheckpointBytes(directory, name) {
  let handle;
  try {
    handle = await directory.getFileHandle(name);
  } catch (error) {
    if (error.name === "NotFoundError") return null;
    throw error;
  }
  return readBoundedCheckpointBytes(await handle.getFile());
}

export async function removeCheckpointFileAndVerifyAbsent(directory, name, expectedBytes) {
  if (expectedBytes !== undefined) {
    const current = await optionalCheckpointBytes(directory, name);
    if (current === null) return;
    if (!sameCheckpointBytes(current, expectedBytes))
      throw new Error("削除前にクエストの再開データが変更されました。保存データは保持されています。");
  }
  try {
    await directory.removeEntry(name);
  } catch (error) {
    if (error.name !== "NotFoundError") throw error;
  }
  try {
    await directory.getFileHandle(name);
  } catch (error) {
    if (error.name === "NotFoundError") return;
    throw error;
  }
  throw new Error("削除対象のクエスト再開データが残っています。");
}

function removeUncommittedCheckpoint(directory, expectedBytes) {
  return removeCheckpointFileAndVerifyAbsent(directory, checkpointName, expectedBytes);
}

async function removeCheckpointTemporaryFile(directory, name, code) {
  try {
    await directory.removeEntry(name);
  } catch (error) {
    if (error.name !== "NotFoundError")
      reportError(code, {
        component:"quest", operation:"remove_checkpoint_temporary_file", exception:error,
        detail:{path:"./.cache/" + name},
      });
  }
}

async function finishCheckpointWrite(directory, journal, hasBackup, partyId, committedText) {
  if (partyId !== undefined && partyId !== null) {
    await offlineTransaction((state, control) => {
      const generation = deletionPolicy("guard", control, null);
      const result = JSON.parse(rustCore().finalize_committed_quest_party(
        JSON.stringify(state ?? null), JSON.stringify(generation), JSON.stringify(partyId), committedText));
      if (!result.ok) throw new Error(result.error);
      return {state:result.value};
    }, true);
  }
  // Removing the journal first leaves an inert backup if cleanup is interrupted.
  await removeCheckpointFileAndVerifyAbsent(directory, checkpointWriteJournal, journal);
  if (hasBackup)
    await removeCheckpointTemporaryFile(directory, checkpointBackup, "QUEST_CHECKPOINT_BACKUP_CLEANUP_FAILED");
  await removeCheckpointTemporaryFile(directory, checkpointPending, "QUEST_CHECKPOINT_PENDING_CLEANUP_FAILED");
}

export async function recoverCheckpointWrite(directory) {
  const diagnosed = await boundary(async () => {
    const marker = await optionalCheckpointBytes(directory, checkpointWriteJournal);
    if (!marker) return ok(null);
    const current = await optionalCheckpointBytes(directory, checkpointName);
    const currentHash = current && await digest(current);
    const recovery = assetPolicy("questCheckpointWriteRecovery", checkpointDecoder.decode(marker), currentHash);
    if (!recovery.ok)
      return checkpointRecoveryFailure({...fail("再開データの中断記録が不正です。"),
        diagnostic:recovery.error}, "validate_checkpoint_journal", checkpointWriteJournal);
    const {action, previous_sha256:previous} = recovery.value;
    if (action === "preserve")
      return checkpointRecoveryFailure({...fail("中断した書込みと再開データが一致しません。"),
        kind:"corrupt", logContext:{actual_sha256:currentHash}},
        "compare_checkpoint_journal", checkpointWriteJournal);
    const requireUnchangedEvidence = async () => {
      if (!sameCheckpointBytes(await optionalCheckpointBytes(directory, checkpointWriteJournal), marker) ||
          !sameCheckpointBytes(await optionalCheckpointBytes(directory, checkpointName), current))
        throw new Error("復旧中に再開データが変更されました。保存データは保持されています。");
    };
    if (action === "restore") {
      const backup = await readCheckpointBytes(directory, checkpointBackup);
      if (await digest(backup) !== previous) throw new Error("退避した再開データのSHA-256が一致しません。");
      await requireUnchangedEvidence();
      await writeFile(directory, checkpointName, backup);
      if (!await checkpointBytesMatch(directory, checkpointName, backup))
        throw new Error("復元した再開データの読戻しに失敗しました。");
    } else {
      await requireUnchangedEvidence();
      if (action === "discard_empty") await removeUncommittedCheckpoint(directory, current);
    }
    const partyId = recovery.value.party_id;
    await finishCheckpointWrite(directory, marker, previous !== null, partyId,
      partyId == null ? undefined : checkpointDecoder.decode(current));
    return ok(null);
  });
  return diagnosed.ok ? diagnosed.value : checkpointRecoveryFailure(diagnosed, "recover_checkpoint", checkpointWriteJournal);
}

export async function writeCheckpoint(directory, text, validate, previousBytes, confirm, current, partyId = null) {
  if (current && !current()) return fail(expiredCheckpointWrite);
  const expected = new TextEncoder().encode(text);
  requireCheckpointSize(expected.byteLength);
  const existingJournal = await boundary(() => optionalCheckpointBytes(directory, checkpointWriteJournal));
  if (!existingJournal.ok)
    return checkpointRecoveryFailure(existingJournal, "check_checkpoint_journal", checkpointWriteJournal);
  if (existingJournal.value !== null)
    return checkpointRecoveryFailure(fail("未完了の再開データの書込みを先に復旧してください。"),
      "check_checkpoint_journal", checkpointWriteJournal);
  const previous = await boundary(() => optionalCheckpointBytes(directory, checkpointName));
  if (!previous.ok) return checkpointRecoveryFailure(previous, "check_previous_checkpoint");
  if (!sameCheckpointBytes(previous.value, previousBytes))
    return fail("再開データが変更されました。保存状態を確認し直してください。");
  const record = assetPolicy("createQuestCheckpointWrite",
    previousBytes === null ? null : await digest(previousBytes), await digest(expected), partyId);
  if (!record.ok) return record;
  if (current && !current()) return fail(expiredCheckpointWrite);
  const cancellation = new Error(expiredCheckpointWrite);
  const requireCurrent = () => {
    if (current && !current()) throw cancellation;
  };
  let backupVerified = false;
  const rejectBeforeJournal = async failure => {
    await removeCheckpointTemporaryFile(directory, checkpointPending, "QUEST_CHECKPOINT_PENDING_CLEANUP_FAILED");
    if (backupVerified)
      await removeCheckpointTemporaryFile(directory, checkpointBackup, "QUEST_CHECKPOINT_BACKUP_CLEANUP_FAILED");
    return failure;
  };
  const cancelBeforeJournal = () => rejectBeforeJournal(fail(expiredCheckpointWrite));
  const stageFailure = (failure, stage) => Object.assign(failure, {
    code:failure.code ?? "QUEST_CHECKPOINT_STAGE_FAILED", path:"./.cache/" + checkpointPending,
    logContext:{stage},
  });
  const staged = await boundary(() => writeFile(directory, checkpointPending, text, requireCurrent));
  if (staged.exception === cancellation) return cancelBeforeJournal();
  if (staged.exception?.ioStopUnconfirmed)
    return checkpointRecoveryFailure(staged, "cancel_checkpoint_stage", checkpointPending);
  if (!staged.ok)
    return rejectBeforeJournal(stageFailure(staged, "write_checkpoint_stage"));
  const verified = await boundary(async () => {
    if (!await checkpointBytesMatch(directory, checkpointPending, expected))
      return stageFailure(fail("再開データの保存検証に失敗しました"), "verify_checkpoint_stage");
    return validate(text);
  });
  if (!verified.ok)
    return rejectBeforeJournal(stageFailure(verified, "verify_checkpoint_stage"));
  if (!verified.value.ok) return rejectBeforeJournal(verified.value);
  if (current && !current()) return cancelBeforeJournal();
  if (partyId != null) {
    const bound = await boundary(() => offlineTransaction((state, control) => {
      requireCurrent();
      if (state?.story_viewing_pending == null) return {};
      const generation = deletionPolicy("guard", control, null);
      const result = JSON.parse(rustCore().bind_story_checkpoint_candidate(
        JSON.stringify(state), JSON.stringify(generation), JSON.stringify(partyId), text));
      if (!result.ok) throw new Error(result.error);
      return result.value === null ? {} : {state:result.value};
    }, true));
    if (bound.exception === cancellation) return cancelBeforeJournal();
    if (!bound.ok) return rejectBeforeJournal(bound);
  }
  if (previousBytes !== null) {
    const backup = await boundary(async () => {
      await writeFile(directory, checkpointBackup, previousBytes);
      if (!await checkpointBytesMatch(directory, checkpointBackup, previousBytes))
        throw new Error("更新前の再開データの退避を検証できませんでした。");
    });
    if (!backup.ok) {
      const failure = checkpointRecoveryFailure(backup, "stage_checkpoint_backup", checkpointBackup);
      return backup.exception?.ioStopUnconfirmed ? failure : rejectBeforeJournal(failure);
    }
    backupVerified = true;
  }
  if (current && !current()) return cancelBeforeJournal();
  const journal = new TextEncoder().encode(record.value);
  const journalWrite = await boundary(async () => {
    await writeFile(directory, checkpointWriteJournal, journal, requireCurrent);
    if (!await checkpointBytesMatch(directory, checkpointWriteJournal, journal))
      throw new Error("再開データの中断記録を検証できませんでした");
  });
  if (journalWrite.exception === cancellation) {
    const stopped = await boundary(async () => {
      const placeholder = await optionalCheckpointBytes(directory, checkpointWriteJournal);
      if (placeholder === null) return;
      if (placeholder.length !== 0)
        throw new Error("未確定の書込みジャーナルを確認できませんでした。");
      await removeCheckpointFileAndVerifyAbsent(directory, checkpointWriteJournal, placeholder);
    });
    return stopped.ok ? cancelBeforeJournal()
      : checkpointRecoveryFailure(stopped, "cancel_checkpoint_journal", checkpointWriteJournal);
  }
  if (!journalWrite.ok) return checkpointRecoveryFailure(journalWrite, "write_checkpoint_journal", checkpointWriteJournal);
  if (current && !current()) return cancelCheckpointClose(directory, journal, previousBytes);
  // createWritable keeps the prior committed file until close succeeds.
  const written = await boundary(() => writeFile(directory, checkpointName, text, requireCurrent));
  if (written.exception === cancellation) return cancelCheckpointClose(directory, journal, previousBytes);
  if (!written.ok) return checkpointRecoveryFailure(written, "write_checkpoint");
  const readback = await boundary(() => optionalCheckpointBytes(directory, checkpointName));
  if (!readback.ok) return checkpointRecoveryFailure(readback, "read_checkpoint");
  if (!sameCheckpointBytes(readback.value, expected)) {
    const rollback = await boundary(async () => {
      if (previousBytes === null) {
        await removeUncommittedCheckpoint(directory, readback.value);
        return;
      }
      if (!sameCheckpointBytes(await optionalCheckpointBytes(directory, checkpointName), readback.value))
        throw new Error("復元前にクエストの再開データが変更されました。保存データは保持されています。");
      await writeFile(directory, checkpointName, previousBytes);
      if (!await checkpointBytesMatch(directory, checkpointName, previousBytes))
        throw new Error("更新前の再開データの読戻し検証に失敗しました");
    });
    if (!rollback.ok) {
      rollback.error = `更新前の再開データを復元できませんでした: ${rollback.error}`;
      rollback.backupPath = previousBytes === null ? null : `./.cache/${checkpointBackup}`;
      return checkpointRecoveryFailure(rollback, "restore_checkpoint");
    }
    const finished = await boundary(() => finishCheckpointWrite(directory, journal, previousBytes !== null));
    if (!finished.ok) return checkpointRecoveryFailure(finished, "clean_checkpoint_journal", checkpointWriteJournal);
    return fail("再開データの読戻し検証に失敗しました");
  }
  const finished = await boundary(() => finishCheckpointWrite(directory, journal, previousBytes !== null, partyId, text));
  if (!finished.ok) return checkpointRecoveryFailure(finished, "clean_checkpoint_journal", checkpointWriteJournal);
  // Byte equality binds the committed checkpoint to the snapshot validated before replacement.
  confirm?.(text);
  return ok(null);
}

async function cancelCheckpointClose(directory, journal, previousBytes) {
  const finished = await boundary(async () => {
    if (previousBytes !== null) {
      if (!await checkpointBytesMatch(directory, checkpointName, previousBytes))
        throw new Error("更新前の再開データを確認できませんでした。");
    } else {
      const placeholder = await optionalCheckpointBytes(directory, checkpointName);
      // Creating the handle can leave an empty file even though close was never called.
      if (placeholder?.length === 0) await removeUncommittedCheckpoint(directory, placeholder);
      else if (placeholder) throw new Error("未確定の再開データを確認できませんでした。");
    }
    await finishCheckpointWrite(directory, journal, previousBytes !== null);
  });
  return finished.ok ? fail(expiredCheckpointWrite)
    : checkpointRecoveryFailure(finished, "cancel_checkpoint_write");
}

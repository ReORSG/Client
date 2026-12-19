import {assetPolicy} from "../../shared/io.js";
import {allocateLocalId, assetWriterTransaction} from "./offline-store.js";

function unconfirmed(cause) {
  return Object.assign(new Error("以前の素材書込みの終了を確認できません。", {cause}), {
    supportCode: "ASSET_IMPORT_RECOVERY_REQUIRED",
    reason: "writer_stop_unconfirmed",
  });
}

export function verifyAssetWriterStopped(path = null, operationId = null) {
  return assetWriterTransaction((owner, fresh) => {
    if (owner === undefined && fresh && operationId === null) return {};
    const result = assetPolicy("assetWriterStopped", owner, path, operationId);
    if (!result.ok) throw unconfirmed(result.error);
    if (!result.value) throw unconfirmed();
    return {};
  });
}

export function verifyBatchWriterStopped(batch, paths) {
  return assetWriterTransaction((owner, fresh) => {
    if (owner === undefined && fresh) throw unconfirmed();
    const result = assetPolicy("assetBatchWriterStopped", owner, batch, paths);
    if (!result.ok) throw unconfirmed(result.error);
    if (!result.value) throw unconfirmed();
    return {};
  });
}

export async function beginAssetWriterRecovery() {
  const interrupted = await assetWriterTransaction((owner, fresh) => {
    if (owner === undefined && fresh) return {answer: null};
    const result = assetPolicy("interruptedAssetWriterEpoch", owner);
    if (!result.ok) throw unconfirmed(result.error);
    return {answer: result.value};
  });
  if (interrupted === null) return;
  const epoch = await allocateLocalId("operation_id");
  await assetWriterTransaction(owner => {
    const result = assetPolicy("recoverAssetWriter", owner, interrupted, epoch);
    if (!result.ok) throw unconfirmed(result.error);
    if (result.value === null) throw unconfirmed();
    return {owner: result.value};
  }, true);
}

// The caller holds both asset locks and has already checked for unresolved legacy operations.
async function issueDestinationWrite(operationId, paths, job) {
  const epoch = await allocateLocalId("operation_id");
  const ticketId = await allocateLocalId("operation_id");
  return assetWriterTransaction((owner, fresh) => {
    const request = {ticket_id: ticketId, writer_epoch: epoch, operation_id: operationId, paths,
      job_id: job?.job_id ?? null, attempt_id: job?.attempt_id ?? null};
    const result = assetPolicy("issueAssetWriterTicket", owner, owner === undefined && fresh, request);
    if (!result.ok) throw unconfirmed(result.error);
    if (result.value === null) throw unconfirmed();
    return result.value;
  }, true);
}

function drainDestinationWrite(identity) {
  return assetWriterTransaction(owner => {
    const result = assetPolicy("finishAssetWriterTicket", owner, identity);
    if (!result.ok) throw unconfirmed(result.error);
    return {owner: result.value};
  }, true, {terminal:true});
}

export async function trackDestinationWrites(operationId, destinations, write, job = null) {
  const paths = assetPolicy("assetWriterPaths", destinations);
  if (!paths.ok) throw unconfirmed(paths.error);
  const identity = await issueDestinationWrite(operationId, paths.value, job);
  let result;
  let writeError;
  try {
    result = await write();
  } catch (error) {
    if (error.ioStopUnconfirmed) throw unconfirmed(error);
    writeError = error;
  }
  try {
    await drainDestinationWrite(identity);
  } catch (error) {
    throw unconfirmed(error);
  }
  if (writeError) throw writeError;
  return result;
}

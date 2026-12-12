import {assetPolicy} from "../../shared/io.js";
import {assetImportTransaction} from "./offline-store.js";
import {checkedRecoveryImport} from "./recovery-import-journal.js";

export function checkedBatch(batch) {
  const checked = assetPolicy("assetImportBatch", batch);
  if (!checked.ok) throw new Error(checked.error);
  return checked.value;
}

export function pendingImportBatches(includeRecovery = false) {
  return assetImportTransaction(({batches, handle, complete}) => {
    const request = batches.getAll();
    request.onsuccess = handle(() => complete(request.result.flatMap(item => item?.schema_version === 2
      ? (includeRecovery ? [checkedRecoveryImport(item)] : []) : [checkedBatch(item)])));
  });
}

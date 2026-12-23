import {placeReadyImports} from "../direct/asset-import-controller.js";
import {withAssetImportJob} from "./asset-operation-recovery.js";
import {generation as deletionGeneration} from "../../storage/offline-store.js";
import {readRetryablePayloads, requeueVerifiedPayloads} from "../storage/asset-import-records.js";
import {verifiedPayloadHandle} from "../storage/asset-import-payloads.js";

export async function placeWaitingAssetJob(sceneAssets, job, selectedIds, {
  signal, chooseGroup, approveOverwrite, onProgress, retry = false,
}) {
  let failed = 0;
  const result = await withAssetImportJob(sceneAssets, await deletionGeneration(), signal,
    async (_importFile, _plan, _preflight, place, readyPlan) => {
      if (retry) {
        const selected = new Set(selectedIds);
        const records = (await readRetryablePayloads(job.id, job.attemptId))
          .filter(item => selected.has(item.import_id));
        if (!records.length || records.length !== selected.size)
          throw new Error("再試行する素材の記録が更新されました。");
        for (const item of records) {
          signal.throwIfAborted();
          await verifiedPayloadHandle(item);
        }
        signal.throwIfAborted();
        await requeueVerifiedPayloads(job.id, job.attemptId, records);
      }
      return placeReadyImports({
        id: job.id, attemptId: job.attemptId, selectedIds, signal, readyPlan, place,
        chooseGroup, approveOverwrite, onProgress,
        onResult(_source, outcome) {
          if (outcome.result === "failed") failed++;
        },
      });
    });
  return {...result, failed};
}

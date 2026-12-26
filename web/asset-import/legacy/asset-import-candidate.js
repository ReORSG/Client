import {boundary, fail, ok} from "../../shared/io.js";

export async function importCandidate(file, importFile, job, count, planned, {choosePendingAssignment, chooseImportOverwrite}) {
  if (planned.hash === undefined && (file.name !== planned.name || file.size !== planned.size))
    return {...fail("計画時と素材の名前またはサイズが異なります。"),
      code: "ASSET_IMPORT_SELECTION_CHANGED"};
  const selection = planned.group ? {generationId: planned.generationId, hash: planned.hash, group: planned.group} : null;
  const signal = job.controller.signal;
  const attempt = options => boundary(() => importFile({file, plannedHash: planned.hash,
    selection, onSaving: job.onSaving, ...options}));
  let result = await attempt();
  if (result.ok && ["unmatched", "selection_required"].includes(result.value.status)) {
    const {generationId, hash} = result.value;
    const assignment = await choosePendingAssignment(file.name, result.value, job);
    signal.throwIfAborted();
    result = assignment === null ? ok({status: "skipped"}) :
      await attempt({pending: {...assignment, generationId, hash}});
  }
  if (result.ok && result.value.status === "overwrite_confirmation_required") {
    const {receipt} = result.value;
    const decision = job.overwrite === "ask" ? await chooseImportOverwrite(file.name, receipt, count, job) : job.overwrite;
    signal.throwIfAborted();
    result = decision === "overwrite" ? await attempt({confirmed: receipt}) : ok({status: "skipped"});
  }
  return result;
}

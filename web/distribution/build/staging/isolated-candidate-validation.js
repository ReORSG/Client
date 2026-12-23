import {digest, fail, ok} from "../../../shared/io.js";
import {invalidPublishedData, missingData} from "../../manifest/distribution-errors.js";
import {runIsolatedSaveProbe} from "../trial/isolated-save-probe.js";

const runnerPath = "data/client-build/candidate-validation-probe.js";
const sceneDiagnostics = new Map([
  ["invalid transition shape", "invalid_transition_shape"],
  ["invalid scene destination", "invalid_scene_destination"],
  ["invalid conditional route", "invalid_conditional_route"],
  ["invalid routes", "invalid_routes"],
  ["transition is only valid on a normal button", "invalid_transition_owner"],
  ["Scene v52 has no action key", "invalid_scene_action"],
]);

async function copyBytes(source) {
  return new Blob([source]).arrayBuffer();
}

export async function validateIsolatedCandidate(candidate, scope, contents, {signal, includeSaveProbeFiles, dictionaryInput}) {
  const logContext = {stage:"validate_candidate_sources", validation_build_identity:"not_executed",
    manifest_sha256:candidate.manifestHash};
  for (const path of [runnerPath, "pkg/reorsg_client.js", "pkg/reorsg_client_bg.wasm"]) {
    if (!contents.has(path)) return {...missingData("static", path, "candidate_validator_missing"), logContext};
  }
  const input = {
    runner:new TextDecoder("utf-8", {fatal:true}).decode(await copyBytes(contents.get(runnerPath))),
    moduleBytes:await copyBytes(contents.get("pkg/reorsg_client.js")),
    wasm:await copyBytes(contents.get("pkg/reorsg_client_bg.wasm")),
    manifestText:new TextDecoder("utf-8", {fatal:true}).decode(candidate.bytes), buildId:candidate.id,
    files:contents, includeSaveProbeFiles, ...dictionaryInput,
  };
  const url = new URL(`__build_probe/${candidate.manifestHash}/frame.html`, scope).href;
  const result = await runIsolatedSaveProbe(url, input, {signal, timeout:null});
  signal?.throwIfAborted();
  if (Number.isSafeInteger(result?.validationBuildId)) {
    logContext.validation_build_id = result.validationBuildId;
    logContext.validation_build_identity = "executed";
  } else if (result?.diagnostic === "candidate_validator_identity_missing") {
    logContext.validation_build_identity = "missing";
  }
  if (["candidate_validation_module_failed", "candidate_validator_wasm_initialize_failed",
    "candidate_validator_identity_missing", "candidate_validator_identity_mismatch"].includes(result?.diagnostic))
    logContext.stage = "initialize_candidate_wasm";
  if (!result?.ok) {
    if (result?.dataType && result.path) {
      const diagnostic = result.diagnostic ?? result.error;
      const [reference, reason] = typeof diagnostic === "string" ? diagnostic.split(": ", 2) : [];
      const candidateDiagnostic = /^[a-z][a-z0-9_]{0,63}$/.test(diagnostic) ? diagnostic
        : sceneDiagnostics.get(reason ?? reference) ?? "candidate_data_invalid";
      const failure = diagnostic === "missing_required_file"
        ? missingData(result.dataType, result.path, diagnostic)
        : invalidPublishedData(result.dataType, result.path, diagnostic);
      return {...result, ...failure, logContext:{...logContext, data_type:result.dataType,
        candidate_diagnostic:candidateDiagnostic, reference:reason === undefined ? undefined : reference,
        master_diagnostics:[...(result.masterDiagnostics ?? []), ...(result.invalidCsv ?? [])]}};
    }
    return {...fail("候補Buildの検証環境で配布データを確認できませんでした。"),
      diagnostic:result?.diagnostic ?? "candidate_validation_unavailable", logContext};
  }
  if (result.validationBuildId !== candidate.id)
    return {...fail("候補BuildのWASM識別情報が一致しません。"), diagnostic:"candidate_validator_identity_mismatch", logContext};
  if (dictionaryInput) return ok(result.bindings);
  const revision = await digest(new TextEncoder().encode(result.manifest));
  return ok({revision, entries:result.entries,
    ...(includeSaveProbeFiles && {manifest:result.manifest, files:result.files})});
}

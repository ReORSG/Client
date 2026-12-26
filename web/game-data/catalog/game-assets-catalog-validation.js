import {invalidPublishedData} from "../../distribution/manifest/distribution-errors.js";

export function validateCatalog(candidate, manifest, files, failures = []) {
  const paths = Object.keys(files).filter(path => files[path] !== undefined);
  const result = JSON.parse(candidate.validate_file_entries(manifest, paths, paths.map(path => files[path])));
  if (result.kind !== "corrupt" && failures.length) result.failures = failures;
  return result;
}

export function describeCatalogFailure(result, commitSha, failures, previousActive) {
  const duplicate = result.diagnostic === "duplicate_id";
  const independentCsvFailure = duplicate || result.invalidCsv?.length > 0;
  if (failures.length && !independentCsvFailure)
    return {outcome:{...failures[0], failures}, rejectRevision:false};

  const failure = invalidPublishedData(result.dataType, result.path, result.diagnostic);
  if (duplicate) failure.code = "MASTER_DUPLICATE_ID";
  const outcome = {...result, ...failure, commitSha, previousActive};
  if (failures.length) outcome.failures = [{...outcome}, ...failures];
  return {outcome, rejectRevision:failures.length === 0};
}

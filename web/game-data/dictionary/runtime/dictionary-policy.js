import {assetPolicy} from "../../../shared/io.js";

export function policy(method, ...args) {
  const result = assetPolicy(method, ...args);
  if (!result.ok) throw new Error(result.error);
  return result.value;
}

import {rustCore} from "../../shared/rust-core.js";

export function plan(method,...args) {
  return readPlan(rustCore().animation_assets(method,JSON.stringify(args)));
}
export function readPlan(response) {
  return planValue(JSON.parse(response));
}
export function planValue(result) {
  if(!result.ok)throw new Error(result.error);
  return result.value;
}

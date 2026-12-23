import {rustCore} from "../../shared/rust-core.js";

export function imageStateSources(model) {
  const result = JSON.parse(rustCore().scene_geometry("imageStateSources", JSON.stringify([model.kind, model.data])));
  if (!result.ok) throw new Error(result.error);
  return result.value;
}

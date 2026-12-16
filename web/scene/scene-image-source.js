import {rustCore} from "../shared/rust-core.js";

export function validateButtonImageStates(model) {
  if (model.kind !== "button") return;
  const result = JSON.parse(rustCore().scene_geometry("buttonImageStates", JSON.stringify([model.data])));
  if (!result.ok) throw new Error(result.error);
}

export function imageSource(model, state) {
  const source = state === "normal" ? model.data : model.data.state?.[state];
  if (!source || (state !== "normal" && model.data.repeat_width === undefined && !source.source && !source.uv))
    throw new Error("Missing image state: " + state);
  return source;
}

export function imageParts(model, state) {
  const edge = imageSource(model, state);
  if (model.kind !== "button" || model.data.repeat_width === undefined) return [edge];
  return edge.edge_layout?.mode === "separate"
    ? [edge, edge.repeat, edge.edge_layout.right] : [edge, edge.repeat];
}

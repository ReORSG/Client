import {rustCore} from "../shared/rust-core.js";

export function renderGeometry(method, ...args) {
  const result = JSON.parse(rustCore().render_geometry(method, JSON.stringify(args)));
  if (!result.ok) throw new Error(result.error);
  return result.value;
}

// Two triangles per patch, three vertices per triangle, and four floats per vertex.
const PATCH_VERTEX_FLOATS = 2 * 3 * 4;

export function renderDrawGeometry(...args) {
  const plan = rustCore().render_draw_geometry(JSON.stringify(args));
  if (!plan) return null;
  const [metadata, vertices] = plan;
  const [scissor, patches] = JSON.parse(metadata);
  return {scissor, patches:patches.map(([tiled, uv], index) => {
    const start = index * PATCH_VERTEX_FLOATS;
    const buffer = patches.length === 1 ? vertices : vertices.subarray(start, start + PATCH_VERTEX_FLOATS);
    return {tiled, uv, vertices:buffer};
  })};
}

function geometry(method, args) {
  const result = JSON.parse(rustCore().scene_geometry(method, JSON.stringify(args)));
  if (!result.ok) throw new Error(result.error);
  return result.value;
}
export const transform = data => geometry("transform", [data]);
export const point = (matrix, x, y) => geometry("point", [matrix, x, y]);
export const inversePoint = (matrix, x, y) => geometry("inversePoint", [matrix, x, y]);
export const viewport = (width, height, inset = {}) => geometry("viewport", [width, height, inset]);
export const contains = (rect, x, y) => geometry("contains", [rect, x, y]);
// Browser image handles expose dimensions as prototype properties, not JSON fields.
export const imageGeometry = (image, data) => geometry("imageGeometry", [{width:image.width,height:image.height}, data]);
export const backgroundGeometry = image => geometry("backgroundGeometry", [{width:image.width,height:image.height}]);
export const windowGeometry = (image, data) => geometry("windowGeometry", [{width:image.width,height:image.height}, data]);
export const buttonGeometry = (parts, width, layout) => geometry("buttonGeometry", [parts, width, layout]);
export function portraitRect(image, side) {
  return JSON.parse(rustCore().scene_geometry("portraitRect", JSON.stringify([image.width, image.height, side])));
}

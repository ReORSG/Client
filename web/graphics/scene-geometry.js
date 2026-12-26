import {rustCore} from "../shared/rust-core.js";

export function renderGeometry(method, ...args) {
  const result = JSON.parse(rustCore().render_geometry(method, JSON.stringify(args)));
  if (!result.ok) throw new Error(result.error);
  return result.value;
}

// Two triangles per patch, three vertices per triangle.
export const PATCH_VERTEX_COUNT = 2 * 3;

export function renderDrawGeometryBatch(...args) {
  const [metadata, vertices] = rustCore().render_draw_geometry_batch(JSON.stringify(args));
  let firstVertex = 0;
  const plans = JSON.parse(metadata).map(plan => {
    if (!plan) return null;
    const [scissor, tint, blend, patches] = plan;
    return {scissor, tint, blend, patches:patches.map(([tiled, uv, atlas]) => {
      const patch = {tiled, uv, firstVertex, ...(atlas ? {atlas} : {})};
      firstVertex += PATCH_VERTEX_COUNT;
      return patch;
    })};
  });
  return {plans, vertices};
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
export const loadingGaugeGeometry = (image, fraction) => geometry("loadingGauge", [image, fraction]);
export const textRaster = (bounds, pixels) => geometry("textRaster", [bounds, pixels]);
export const backgroundGeometry = image => geometry("backgroundGeometry", [{width:image.width,height:image.height}]);
export const windowGeometry = (image, data) => geometry("windowGeometry", [{width:image.width,height:image.height}, data]);
export const windowLayers = (images, data) => geometry("windowLayers", [images.map(({width,height}) => ({width,height})), data]);
export const buttonGeometry = (parts, button, key) => geometry("sceneButtonGeometry", [parts, button, key]);
export function portraitRect(image, side) {
  return JSON.parse(rustCore().scene_geometry("portraitRect", JSON.stringify([image.width, image.height, side])));
}

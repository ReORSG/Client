import {rustCore} from "../../../shared/rust-core.js";

export function buildQuestFieldNodes(actors, localNodes) {
  const parts = actors.flatMap(({instance_id, matrix, alpha}) =>
    localNodes(instance_id).map((node, index) => ({node, matrix, alpha, ref:`quest.${instance_id}.${index}`})));
  if (!parts.length) return [];
  // Each part contributes a local opacity and an actor opacity.
  const opacities = new Float64Array(parts.length * 2);
  const pairs = parts.map(({node, matrix, alpha}, index) => {
    opacities[index * 2] = node.tint == null ? 1 : node.tint[3];
    opacities[index * 2 + 1] = alpha;
    return [matrix, node.matrix];
  });
  const [matricesJson, opacity] = rustCore().quest_field_geometry(JSON.stringify([pairs]), opacities);
  const matrices = JSON.parse(matricesJson);
  return parts.map(({node, alpha, ref}, index) => {
    const [r, g, b] = node.tint ?? [1, 1, 1, 1];
    return {...node, ref, matrix:matrices[index],
      ...(alpha === 1 ? {} : {tint:[r, g, b, opacity[index]]}), interactive:false};
  });
}

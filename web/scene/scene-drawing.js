import {multiplyBatch} from "../graphics/animation/sprite-animation.js";

export function buildSceneNodes(view, state, visible, pressedReference, pendingEffects) {
  const nodes = [];
  let running = false;
  const sprites = [];
  const background = state.models.get("background.main");
  for (const model of [background, ...state.order].filter(Boolean)) {
    if (!visible.get(model.ref)) continue;
    if (!model.pending) view.load(state, model);
    if (model.animation) {
      appendSpriteNodes(view, state, sprites, pressedReference, nodes);
      const time = view.logic(state, "animationTime", model.ref, performance.now());
      if (time.first && model.data.se) {
        const reference = "se." + model.data.se;
        if (pendingEffects) pendingEffects.push(reference);
        else view.playAudio(state, reference, "se");
      }
      const evaluated = model.animation.evaluate(time.seconds);
      running ||= !evaluated.finished;
      if (evaluated.nodes.length) {
        const matrices = multiplyBatch(evaluated.nodes.map(part => [model.matrix, part.matrix]));
        const scrolled = view.logic(state, "scrollNodes", model.ref,
          evaluated.nodes.map((part, index) => ({matrix:matrices[index], clip:part.clip})));
        for (const [index, part] of evaluated.nodes.entries()) {
          nodes.push({...part, ref:model.ref, ...scrolled[index]});
        }
      }
      continue;
    }
    if (model.states.size) sprites.push(model);
  }
  appendSpriteNodes(view, state, sprites, pressedReference, nodes);
  return {nodes, running};
}

function appendSpriteNodes(view, state, models, pressedReference, nodes) {
  if (!models.length) return;
  const displays = view.logic(state, "spriteNodes", models.map(model => [model.ref, model.matrix]), pressedReference);
  for (const [index, model] of models.entries()) {
    const {sprite:display, node:geometry} = displays[index];
    const sprite = model.states.get(display.key);
    if (!sprite) continue;
    const hitGeometry = model.kind === "button" ? model.states.get("idle")?.geometry : undefined;
    nodes.push({...sprite, ...geometry, hitGeometry, ref:model.ref,
      button:model.kind === "button" || model.kind === "toggle button",
      interactive:display.interactive && state.ready.has(model.ref)});
  }
  models.length = 0;
}

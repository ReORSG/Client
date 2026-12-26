export function buildSceneNodes(view, state, visible, pressedReference, pendingEffects) {
  const nodes = [];
  let running = false;
  const resources = new Map();
  const animations = new Map();
  let animationNow;
  for (const model of state.order) {
    if (!visible.get(model.ref)) continue;
    if (!model.pending) view.load(state, model);
    if (model.animation) {
      // All animations drawn together sample the shared clock at the same instant.
      animationNow ??= performance.now();
      const time = view.logic(state, "animationTime", model.ref, animationNow);
      if (time.effect) {
        if (pendingEffects) pendingEffects.push(time.effect);
        else view.playAudio(state, time.effect, "se");
      }
      const evaluated = model.animation.evaluate(time.seconds);
      running ||= !evaluated.finished;
      if (evaluated.nodes.length || model.labels?.length) {
        animations.set(model.ref, evaluated.nodes);
        resources.set(model.ref, {matrix:model.matrix,
          parts:evaluated.nodes.map(({matrix, clip}) => ({matrix, clip})),
          ...(model.labels?.length ? {labelSizes:model.labels.map(label => label ? [label.image.width,label.image.height] : null)} : {})});
      }
      continue;
    }
    if (model.states.size) resources.set(model.ref, {matrix:model.matrix,
      states:[...model.states.keys()], ready:state.ready.has(model.ref),
      ...(model.labels?.length ? {labelSizes:model.labels.map(label => label ? [label.image.width,label.image.height] : null)} : {})});
  }
  if (!resources.size) return {nodes, running};
  const frame = view.logic(state, "frameNodes", Object.fromEntries(resources), pressedReference);
  for (const entry of frame) {
    const {reference:ref} = entry;
    const model = state.models.get(ref);
    if (entry.parts) {
      const parts = animations.get(ref);
      for (const [index, geometry] of entry.parts.entries()) {
        nodes.push({...parts[index], ref, ...geometry});
      }
    } else {
      nodes.push({...model.states.get(entry.key), ...entry.node, ref,
        hitGeometry:model.states.get(entry.hitKey)?.geometry,
        button:entry.button, interactive:entry.interactive});
    }
    for (const [index, geometry] of (entry.labels ?? []).entries()) {
      if (geometry && model.labels[index]) nodes.push({...model.labels[index], ...geometry, ref,
        sceneText:true, button:false, interactive:false});
    }
  }
  return {nodes, running};
}

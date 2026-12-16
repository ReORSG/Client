import {parseExportJson,prepareArmaturePose,hitTiming} from "./sprite-animation.js";
import {parseWidgets,prepareWidgetPose} from "./widget-animation.js";
import {decodeAssetBytes, digest} from "../../shared/io.js";
import {rustCore} from "../../shared/rust-core.js";
import {plan, planValue} from "./asset-policy.js";
import {AnimationDependencies} from "./dependencies.js";
import {inspectParticleSource, readParticleTexture, verifyParticleTexture} from "../atlas/plist.js";
import {embeddedImage} from "../atlas/bitmap.js";

async function loadParticleTextures(data, deps, signal) {
  const loaded = new Set();
  if (data.embedded_textures === undefined) return loaded;
  for (const file of plan("particlePlists", data.embedded_textures)) {
    signal?.throwIfAborted();
    try {
      const {bytes, path} = await deps.assets.bytes(file, {signal});
      signal?.throwIfAborted();
      const canonical = path === undefined ? file : "./assets/" + path;
      if (loaded.has(canonical)) continue;
      if (deps.inspect) {
        verifyParticleTexture(bytes, file);
      } else {
        const image = await embeddedImage(readParticleTexture(bytes, file));
        if (signal?.aborted) {
          image.close();
          signal.throwIfAborted();
        }
        deps.images.set("particle:" + canonical, image);
      }
      loaded.add(canonical);
    } catch (error) {
      signal?.throwIfAborted();
      throw Object.assign(error instanceof Error ? error : new Error(String(error)), {assetPath:file});
    }
  }
  return loaded;
}

function geometryInput(matrix, image, px, py, fraction = 1) {
  return [matrix, image.width, image.height, px, py, fraction];
}
function* armatureDisplays(model) {
  for (const armature of model.armatures.values()) {
    for (const bone of armature.bones.values()) yield* bone.displays;
  }
}
async function loadArmatureImages(model,deps) {
  // File probes handle particle dependencies separately from sprite frames.
  const displays = [...armatureDisplays(model)].filter(display =>
    display.type === 0 || (!deps.inspect && display.type === 2));
  if (!displays.length) return;
  const textures = plan("textureBatch", displays.map(display => display.name), [...model.textures.values()]);
  for (const [index, d] of displays.entries()) {
    if(d.type!==0)throw new Error("Unsupported animation display type: "+d.type);
    const t=planValue(textures[index]);
    const image=await deps.sprite(d.name,d.plist??t?.plist);
    if (!deps.inspect) {
      d.image = image;
      Object.assign(d,plan("dimensions",t,image.width,image.height));
    }
  }
}
async function loadDependencies(model,deps,particles = new Set()) {
  await deps.initialize();
  if (deps.inspect && model.kind === "armature") {
    for (const display of armatureDisplays(model)) {
      if (display.type !== 2) continue;
      const reference = display.plist ?? display.name;
      const file = deps.resolve(reference);
      if (!file) throw Object.assign(new Error("Unresolved animation particle plist: " + reference),
        {assetPath:reference});
      if (particles.has(file)) continue;
      let external;
      try {
        const {bytes, path} = await deps.assets.bytes(file, {signal:deps.signal});
        deps.signal?.throwIfAborted();
        external = inspectParticleSource(bytes, path === undefined ? file : "./assets/" + path);
      } catch (error) {
        deps.signal?.throwIfAborted();
        throw Object.assign(error instanceof Error ? error : new Error(String(error)), {assetPath:file});
      }
      if (external) await deps.confirmFile(external);
      particles.add(file);
    }
  }
  const dependencies=planValue(model.dependencies);
  const resolved = deps.resolveBatch([...dependencies.atlases, ...dependencies.images]);
  // Consume results in authored order so earlier file errors keep their precedence.
  for (const [index, outcome] of resolved.entries()) {
    const path = planValue(outcome);
    if (index < dependencies.atlases.length) {
      if (!path) throw new Error("Unresolved animation plist");
      if (!particles.has(path)) await deps.atlas(path);
    } else {
      if (!path) throw new Error("Unresolved animation texture dependency");
      if (deps.inspect) await deps.confirmFile(path);
    }
  }
}
async function prepareAnimationModel(data, model, deps, signal) {
  const particles = await loadParticleTextures(data, deps, signal);
  await loadDependencies(model, deps, particles);
  if (model.kind === "armature") {
    await loadArmatureImages(model, deps);
    return null;
  }
  const widget = parseWidgets(model.raw);
  const action = widget.actions.get(data.key);
  if (!action) throw new Error("Unknown widget action key");
  for (const node of widget.nodes) {
    if (node.image) node.sprite = await deps.sprite(node.image);
  }
  return {widget, action};
}
function armatureMovement(armature,key) {
  const movement=armature?.movements.get(key);
  if (!movement) return null;
  let prepared = null;
  const evaluate=elapsed=>{
    prepared ??= prepareArmaturePose(armature, movement);
    const result=prepared.evaluate(elapsed);
    const geometry = result.draw.length ? plan("geometryBatch", result.draw.map(d =>
      geometryInput(d.matrix, d.display.image, d.display.pX, d.display.pY))) : [];
    const nodes = result.draw.map((d, index) => ({image:d.display.image, ...geometry[index],
      tint:d.tint, blend:d.blend, interactive:false}));
    return {finished:result.finished, loopCompleted:result.loopCompleted, nodes};
  };
  evaluate.dispose = () => prepared?.dispose();
  evaluate.hitTiming=()=>hitTiming(armature);
  evaluate.hitMovements=Object.freeze([...armature.movements.values()].map(({name,sourceDuration}) =>
    Object.freeze({name,sourceDuration})));
  return evaluate;
}
function widgetRuntime({widget, action}) {
  const pose = prepareWidgetPose(widget, action);
  const evaluate = elapsed=>{
    const result=pose.evaluate(elapsed);
    const geometry = result.draw.length ? plan("geometryBatch", result.draw.map(d =>
      geometryInput(d.matrix, d.node.sprite, d.node.ax, d.node.ay, d.fraction))) : [];
    const nodes = result.draw.map((d, index) => ({image:d.node.sprite, ...geometry[index],
      tint:d.tint, interactive:false}));
    return {finished:result.finished, nodes};
  };
  evaluate.dispose = pose.dispose;
  return evaluate;
}
function readAnimation(data, loaded) {
  if(typeof data.key!=="string"||!data.key)throw new Error("Animation key required");
  if (data.fingerprint !== undefined && loaded.hash !== data.fingerprint) {
    const error = new Error("Selected display model has changed");
    error.name = "StaleDisplayModelError";
    throw error;
  }
  const model=parseExportJson(loaded.bytes, data.file);
  let selected;
  if (model.kind === "armature" || data.armatureName !== undefined) {
    try {
      if (data.armatureName !== undefined && typeof data.armatureName !== "string")
        throw new Error("Movement not found");
      const armatures = model.kind === "armature"
        ? [...model.armatures.values()].map(a=>({name:a.name,movements:[...a.movements.keys()]}))
        : [];
      selected = plan("armature",armatures,data.key,data.armatureName);
    } catch (cause) {
      if (cause.message !== "Movement not found") throw cause;
      if (data.armatureName === undefined) {
        cause.name = "MissingMovementError";
        throw cause;
      }
      const error = new Error("Movement not found in the selected armature");
      error.name = "MissingMovementError";
      throw error;
    }
  }
  return {model, selected, loaded};
}
export async function confirmAnimationFiles(data, assets, signal) {
  signal?.throwIfAborted();
  const {model} = readAnimation(data, await assets.bytes(data.file, {signal}));
  const deps = new AnimationDependencies(data.file, assets, true, signal);
  try {
    await prepareAnimationModel(data, model, deps, signal);
    signal?.throwIfAborted();
  } finally { deps.dispose(); }
}
export async function decodeAnimation(data,assets) {
  data.signal?.throwIfAborted();
  return decodeAssetBytes(assets, data.file, "scene_animation", data.signal,
    loaded => prepareAnimation(data, assets, loaded), animation => animation.dispose());
}

async function prepareAnimation(data, assets, loaded) {
  const {model, selected} = readAnimation(data, loaded);
  const deps = new AnimationDependencies(data.file,assets,false,data.signal);
  let evaluate;
  const dispose = () => {
    try { evaluate?.dispose?.(); }
    finally { deps.dispose(); }
  };
  try {
    const widget = await prepareAnimationModel(data, model, deps, data.signal);
    evaluate = widget ? widgetRuntime(widget) : armatureMovement(model.armatures.get(selected), data.key);
    if (data.structureSha256 !== undefined &&
        data.structureSha256 !== await structureFingerprint(data.file, model, loaded.bytes, deps)) {
      const error = new Error("Selected display model dependencies have changed");
      error.name = "StaleDisplayModelError";
      throw error;
    }
    data.signal?.throwIfAborted();
    return {evaluate,hitTiming:evaluate.hitTiming,hitMovements:evaluate.hitMovements,
      images:[...deps.images.values()],dispose};
  }catch(error){dispose();throw error;}
}

export async function describeDisplayModel(file, assets) {
  const prepared = await prepareDisplayModel(file, assets);
  try {
    const {fingerprint, structureSha256, armatures} = prepared;
    return {fingerprint, structureSha256, armatures};
  } finally {
    prepared.dispose();
  }
}

export async function prepareDisplayModel(file, assets, {signal} = {}) {
  signal?.throwIfAborted();
  return decodeAssetBytes(assets, file, "scene_animation", signal,
    loaded => prepareDisplayModelFromBytes(file, assets, signal, loaded), model => model.dispose());
}

async function prepareDisplayModelFromBytes(file, assets, signal, {bytes, hash}) {
  const model = parseExportJson(bytes, file);
  if (model.kind !== "armature") throw new Error("Display model must contain armatures");
  const deps = new AnimationDependencies(file, assets, false, signal);
  try {
    await loadDependencies(model,deps);
    await loadArmatureImages(model,deps);
    signal?.throwIfAborted();
    const structureSha256 = await structureFingerprint(file,model,bytes,deps);
    signal?.throwIfAborted();
    const movements = new Map();
    return {fingerprint:hash, structureSha256,
      armatures:[...model.armatures.keys()], images:[...deps.images.values()],
      movement(armature, key) {
        const source = model.armatures.get(armature);
        if (!source?.movements.has(key)) return null;
        if (!movements.has(source)) movements.set(source, new Map());
        const cache = movements.get(source);
        if (!cache.has(key)) cache.set(key, armatureMovement(source, key));
        const evaluate = cache.get(key);
        return {evaluate, hitTiming:evaluate.hitTiming, hitMovements:evaluate.hitMovements};
      },
      dispose() {
        try {
          for (const cache of movements.values()) for (const evaluate of cache.values()) evaluate.dispose();
          movements.clear();
        } finally { deps.dispose(); }
      }};
  } catch (error) {
    deps.dispose();
    throw error;
  }
}

function structureFingerprint(file, model, bytes, deps) {
  // Atlases follow first use in the authored dependency list, then in authored display order.
  const modelLabel = model.raw.config_file_path == null
    ? "exportjson:" + file.split("/").at(-1) : "exportjson";
  const labels = [modelLabel, ...deps.structureAtlases.map((_, index) => "atlas:" + index)];
  const modelBytes = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const framed = rustCore().structure_model_digest_input("client.exportjson.v1", labels,
    [modelBytes, ...deps.structureAtlases]);
  return digest(framed);
}

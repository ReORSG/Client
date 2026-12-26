import {parseExportJson,prepareArmaturePose,hitTiming} from "./sprite-animation.js";
import {parseWidgets,prepareWidgetPose} from "./widget-animation.js";
import {decodeAssetBytes, digest} from "../../shared/io.js";
import {rustCore} from "../../shared/rust-core.js";
import {plan, planValue} from "./asset-policy.js";
import {AnimationDependencies, animationDependencyError} from "./dependencies.js";
import {animationPlistKind, inspectParticleSource, prepareParticleAsset, verifyParticleTexture} from "../atlas/plist.js";
import {embeddedImage} from "../atlas/bitmap.js";
import {rasterizeSceneLabel} from "../../scene/rendering/scene-text.js";

async function loadParticleFile(file, deps, loaded, embedded = false, source) {
  if (loaded.has(file)) return;
  const {signal} = deps;
  signal?.throwIfAborted();
  try {
    const {bytes, path, hash} = source ?? await deps.assets.bytes(file, {signal});
    signal?.throwIfAborted();
    const canonical = path === undefined ? file : "./assets/" + path;
    if (!loaded.has(canonical)) {
      const particle = {structureBytes:new Uint8Array(bytes)};
      if (deps.inspect) {
        if (embedded) {
          const reference = verifyParticleTexture(bytes, canonical);
          deps.rememberEmbeddedTexture(canonical, reference);
        } else {
          const {external, embedded_reference:reference} = inspectParticleSource(bytes, canonical);
          if (external) await deps.confirmFile(external);
          else deps.rememberEmbeddedTexture(canonical, reference);
        }
      } else {
        const {external, bytes:embeddedBytes, emitter, embeddedReference} = prepareParticleAsset(bytes, canonical, embedded);
        if (!external) deps.rememberEmbeddedTexture(canonical, embeddedReference);
        if (emitter) {
          deps.particleEmitters.add(emitter);
          const key = external ?? "particle:" + canonical;
          const image = external ? await deps.loadFileImage(external)
            : await deps.loadImage(key, () => deps.pool
              ? deps.pool.acquire(JSON.stringify(["particle", canonical, hash, deps.assets.dictionaryGenerationId]),
                async () => ({image:await embeddedImage(embeddedBytes)}))
              : embeddedImage(embeddedBytes));
          Object.assign(particle, {emitter, image});
        } else console.warn("Unsupported particle emitter mode:", canonical);
      }
      loaded.set(canonical, particle);
    }
    loaded.set(file, loaded.get(canonical));
  } catch (error) {
    signal?.throwIfAborted();
    throw Object.assign(error instanceof Error ? error : new Error(String(error)), {
      assetPath:error?.assetPath ?? file,
      logContext:{stage:"prepare_animation_plist", animation_path:deps.file, dependency_reference:file,
        diagnostic:error?.supportCode ? undefined : "animation_particle_invalid", ...error?.logContext},
    });
  }
}

async function loadConfigPlist(path, deps, particles) {
  if (particles.has(path)) {
    deps.recordParticle(particles.get(path));
    return;
  }
  if (deps.hasAtlas(path)) return;
  let source, kind;
  try {
    source = await deps.assets.bytes(path, {signal:deps.signal});
    kind = animationPlistKind(source.bytes);
  } catch (cause) {
    const error = cause instanceof Error ? cause : new Error(String(cause));
    throw Object.assign(error, {assetPath:error.assetPath ?? path,
      logContext:{stage:"classify_animation_plist", animation_path:deps.file, dependency_reference:path,
        diagnostic:error.supportCode ? undefined : "animation_plist_invalid", ...error.logContext}});
  }
  if (kind === "particle") {
    await loadParticleFile(path, deps, particles, false, source);
    deps.recordParticle(particles.get(path));
  } else {
    await deps.atlas(path, source);
  }
}

function geometryInput(matrix, image, px, py, fraction = 1) {
  return [matrix, image.width, image.height, px, py, fraction];
}
function* armatureDisplays(model) {
  for (const armature of model.armatures.values()) {
    for (const bone of armature.bones.values()) for (const display of bone.displays) yield {bone:bone.name, display};
  }
}
async function loadArmatureImages(model,deps,particles) {
  const displays = [];
  for (const {bone, display} of armatureDisplays(model)) {
    if (display.type === 0) displays.push({bone, display});
    if (display.type === 2 && !deps.inspect) {
      const {emitter, image} = particles.get(await deps.resolveForUse(display.plist ?? display.name));
      display.particle = {emitter, image};
    }
  }
  if (!displays.length) return;
  const textures = plan("textureBatch", displays.map(({display}) => display.name), [...model.textures.values()]);
  for (const [index, {bone, display:d}] of displays.entries()) {
    const t=planValue(textures[index]);
    const image=await deps.sprite(d.name,d.plist??t?.plist,bone);
    if (image?.dynamic) {
      d.dynamic = image.dynamic;
      continue;
    }
    if (!deps.inspect) {
      d.image = image.atlasImage ?? image;
      const dimensions = image.frame ?? image;
      if (image.frame) {
        // The prepared quad stays fixed across the animation; only the pose and anchor move.
        d.atlasGeometry = plan("geometry", [[1,0,0,1,0,0], d.image.width, d.image.height,
          0.5, 0.5, 1, image.frame]).geometry;
      }
      Object.assign(d,plan("dimensions",t,dimensions.width,dimensions.height));
    }
  }
}
async function loadDependencies(model,deps,particles) {
  await deps.initialize();
  if (model.kind === "armature") {
    for (const reference of model.particleReferences) {
      const file = await deps.resolveForUse(reference);
      if (!file) throw Object.assign(animationDependencyError(deps.file, reference, "Unresolved animation particle plist"),
        {assetPath:reference});
      await loadParticleFile(file, deps, particles);
      deps.recordParticle(particles.get(file));
    }
  }
  const dependencies=planValue(model.dependencies);
  const plistReferences = new Set([...dependencies.atlases, ...(model.particleReferences ?? [])]
    .map(reference => reference.replaceAll("\\", "/").toLowerCase()));
  const references = [...dependencies.atlases, ...dependencies.images];
  const resolved = await deps.resolveBatchForUse(references);
  // Consume results in authored order so earlier file errors keep their precedence.
  for (const [index, outcome] of resolved.entries()) {
    let path;
    try {
      path = planValue(outcome);
      // config_png_path lists image candidates. A verified embedded texture
      // satisfies its own authored reference, including an absent external file.
      if (index >= dependencies.atlases.length) {
        const embedded = deps.resolveEmbeddedImage(references[index]);
        if (embedded && (!path || embedded.toLowerCase() === path.toLowerCase())) continue;
        // A matching authored plist reference can also identify an embedded
        // candidate when textureFileName is absent or uses a different name.
        // Standalone images used by displays are still resolved separately.
        if (!path && /\.(png|jpg)$/i.test(references[index])) {
          const paired = references[index].replace(/\.(png|jpg)$/i, ".plist");
          if (plistReferences.has(paired.replaceAll("\\", "/").toLowerCase())) {
            const plist = await deps.resolveForUse(paired);
            if (plist && deps.embeddedPlists.has(plist)) continue;
          }
        }
      }
    } catch (cause) {
      throw animationDependencyError(deps.file, references[index], "Invalid animation dependency", cause);
    }
    if (index < dependencies.atlases.length) {
      if (!path) throw animationDependencyError(deps.file, references[index], "Unresolved animation plist");
      await loadConfigPlist(path, deps, particles);
    } else {
      if (!path) throw animationDependencyError(deps.file, references[index], "Unresolved animation texture dependency");
      if (deps.inspect) await deps.confirmFile(path);
    }
  }
}
async function prepareAnimationModel(data, model, deps) {
  const particles = new Map();
  if (data.embedded_textures !== undefined) {
    for (const file of plan("particlePlists", data.embedded_textures)) {
      await loadParticleFile(file, deps, particles, true);
    }
  }
  await loadDependencies(model, deps, particles);
  if (model.kind === "armature") {
    await loadArmatureImages(model, deps, particles);
    return null;
  }
  const widget = parseWidgets(model.raw);
  const action = widget.actions.get(data.key);
  if (!action) throw new Error("Unknown widget action key");
  let labelPixels = 0;
  for (const node of widget.nodes) {
    if (node.image) node.sprite = await deps.sprite(node.image);
    else if (node.label && !deps.inspect) {
      const label = node.label;
      const key = JSON.stringify(["widget-label", label]);
      const create = async () => {
        const raster = rasterizeSceneLabel({...label,color:`rgb(${label.color.slice(0,3).join(",")})`}, labelPixels);
        labelPixels = raster.pixels;
        return createImageBitmap(raster.image, {premultiplyAlpha:"none",imageOrientation:"none"});
      };
      node.sprite = await deps.loadImage(key, () => deps.pool
        ? deps.pool.acquire(key, async () => ({image:await create()}))
        : create());
    }
  }
  return {widget, action};
}

function armatureParts(draw) {
  const {display, matrix, tint, blend, particle:interval} = draw;
  if (display.type === 0) return display.dynamic ? [] : [{matrix, tint, blend, ...display}];
  const {emitter, image} = display.particle ?? {};
  if (!emitter || !interval) return [];
  const samples = emitter.sample(JSON.stringify([interval, matrix, tint]), image.width, image.height);
  return JSON.parse(samples).map(([matrix, tint, blend]) => ({matrix, tint, blend, image, pX:.5, pY:.5}));
}
function armatureMovement(armature,key) {
  const movement=armature?.movements.get(key);
  if (!movement) return null;
  let prepared = null;
  const evaluate=elapsed=>{
    prepared ??= prepareArmaturePose(armature, movement);
    const result=prepared.evaluate(elapsed);
    const parts = result.draw.flatMap(armatureParts);
    const geometry = parts.length ? plan("geometryBatch", parts.map(d =>
      geometryInput(d.matrix, d.atlasGeometry ?? d.image, d.pX, d.pY))) : [];
    const nodes = parts.map((d, index) => ({image:d.image, matrix:geometry[index].matrix,
      geometry:d.atlasGeometry ?? geometry[index].geometry,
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
  const {model, loaded} = readAnimation(data, await assets.bytes(data.file, {signal}));
  const deps = new AnimationDependencies(data.file, assets, true, signal);
  try {
    await prepareAnimationModel(data, model, deps);
    await verifyStructure(data, model, loaded.bytes, deps);
    signal?.throwIfAborted();
  } finally { deps.dispose(); }
}
export async function decodeAnimation(data,assets,pool) {
  data.signal?.throwIfAborted();
  return decodeAssetBytes(assets, data.file, "scene_animation", data.signal,
    loaded => prepareAnimation(data, assets, loaded, pool), animation => animation.dispose());
}

async function prepareAnimation(data, assets, loaded, pool) {
  const {model, selected} = readAnimation(data, loaded);
  const deps = new AnimationDependencies(data.file,assets,false,data.signal,pool);
  let evaluate;
  const dispose = () => {
    try { evaluate?.dispose?.(); }
    finally { deps.dispose(); }
  };
  try {
    const widget = await prepareAnimationModel(data, model, deps);
    deps.releaseDependencyLookup();
    evaluate = widget ? widgetRuntime(widget) : armatureMovement(model.armatures.get(selected), data.key);
    await verifyStructure(data, model, loaded.bytes, deps);
    data.signal?.throwIfAborted();
    return {evaluate,hitTiming:evaluate.hitTiming,hitMovements:evaluate.hitMovements,
      images:deps.renderImages(), sharedImages:Boolean(pool), dispose};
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
    await prepareAnimationModel({file}, model, deps);
    deps.releaseDependencyLookup();
    signal?.throwIfAborted();
    const structureSha256 = await structureFingerprint(file,model,bytes,deps);
    signal?.throwIfAborted();
    const movements = new Map();
    return {fingerprint:hash, structureSha256,
      armatures:[...model.armatures.keys()], images:deps.renderImages(),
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

async function verifyStructure(data, model, bytes, deps) {
  if (data.structureSha256 !== undefined &&
      data.structureSha256 !== await structureFingerprint(data.file, model, bytes, deps)) {
    const error = new Error("Selected display model dependencies have changed");
    error.name = "StaleDisplayModelError";
    throw error;
  }
}

function structureFingerprint(file, model, bytes, deps) {
  // Atlases follow first use in the authored dependency list, then in authored display order.
  const modelLabel = model.raw.config_file_path == null
    ? "exportjson:" + file.split("/").at(-1) : "exportjson";
  const particles = deps.structureParticles;
  const labels = [modelLabel, ...deps.structureAtlases.map((_, index) => "atlas:" + index),
    ...particles.map((_, index) => "particle:" + index)];
  const modelBytes = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const adapter = particles.length ? "client.exportjson.v2" : "client.exportjson.v1";
  const framed = rustCore().structure_model_digest_input(adapter, labels,
    [modelBytes, ...deps.structureAtlases, ...particles]);
  return digest(framed);
}

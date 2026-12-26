import {inspectPlistAtlas, loadPlistAtlas} from "../atlas/plist-sprite.js";
import {assetPolicy} from "../../shared/io.js";
import {rustCore} from "../../shared/rust-core.js";
import {plan, planValue, readPlan} from "./asset-policy.js";

export function animationDependencyError(file, reference, message, cause) {
  const diagnostic = cause?.message === "Ambiguous animation dependency"
    ? "animation_dependency_ambiguous"
    : cause ? "animation_dependency_invalid" : "animation_dependency_missing";
  return Object.assign(new Error(message + ": " + reference, {cause}), {
    assetPath:file,
    logContext:{stage:"resolve_animation_dependency", diagnostic,
      animation_path:file, dependency_reference:reference},
  });
}

export class AnimationDependencies {
  #atlases = new Map();
  #sharedAtlases = new Set();
  particleEmitters = new Set();
  structureParticles = [];
  #recordedParticles = new Set();
  embeddedImages = new Set();
  embeddedPlists = new Set();
  #paths = new Set();
  #dependencyResolver;
  #externalResolver;
  #spriteIndex;
  #imageLeases = new Map();
  constructor(file,assets,inspect=false,signal,pool){this.file=file;this.assets=assets;this.inspect=inspect;this.signal=signal;this.pool=pool;this.images=new Map();this.structureAtlases=[];this.checked=new Set();}
  async initialize(){
    this.#externalResolver = await this.assets.openAnimationResolver?.(this.file);
    if (this.#externalResolver) return;
    for (const ext of ["plist","png","jpg"]) {
      this.signal?.throwIfAborted();
      for (const path of await this.assets.paths(ext,true)) this.#paths.add("./assets/"+path);
    }
    this.#dependencyResolver?.free();
    this.#dependencyResolver = undefined;
  }
  resolve(reference, base = this.file) {
    if (base !== this.file || typeof reference !== "string") {
      const result = assetPolicy("resolve", reference, base, [...this.#paths]);
      if (!result.ok) throw new Error(result.error);
      return result.value;
    }
    this.#dependencyResolver ??= new (rustCore().AnimationDependencyCore)(base, [...this.#paths]);
    return readPlan(this.#dependencyResolver.resolve(reference));
  }
  resolveBatch(references) {
    if (references.length === 0) return [];
    this.#dependencyResolver ??= new (rustCore().AnimationDependencyCore)(this.file, [...this.#paths]);
    return JSON.parse(this.#dependencyResolver.resolve_batch(references));
  }
  async resolveForUse(reference) {
    if (!this.#externalResolver) return this.resolve(reference);
    const [outcome] = await this.#externalResolver.resolveBatch([reference]);
    return planValue(outcome);
  }
  async resolveBatchForUse(references) {
    return this.#externalResolver ? this.#externalResolver.resolveBatch(references) : this.resolveBatch(references);
  }
  resolveEmbeddedImage(reference) {
    if (!this.embeddedImages.size) return null;
    const result = assetPolicy("resolve", reference, this.file, [...this.embeddedImages]);
    if (!result.ok) throw new Error(result.error);
    return result.value;
  }
  rememberEmbeddedTexture(plist, reference) {
    this.embeddedPlists.add(plist);
    if (reference) this.embeddedImages.add(reference);
  }
  recordParticle(particle) {
    if (this.#recordedParticles.has(particle)) return;
    this.#recordedParticles.add(particle);
    this.structureParticles.push(particle.structureBytes);
  }
  hasAtlas(path) { return this.#atlases.has(path); }
  async atlas(path, loaded) {
    this.signal?.throwIfAborted();
    if(this.#atlases.has(path))return;
    const loader = this.inspect ? inspectPlistAtlas : loadPlistAtlas;
    let atlas;
    try {
      atlas = await loader({plist:path, animation:this.file}, this.assets, this.signal, this.inspect ? loaded : this.pool);
    } catch (cause) {
      const error = cause instanceof Error ? cause : new Error(String(cause));
      throw Object.assign(error, {assetPath:error.assetPath ?? path,
        logContext:{stage:"prepare_animation_plist", animation_path:this.file, dependency_reference:path,
          diagnostic:error.supportCode ? undefined : "animation_atlas_invalid", ...error.logContext}});
    }
    if (this.registerAtlas(path, atlas)) {
      this.structureAtlases.push(new Uint8Array(atlas.structureBytes));
      if (atlas.embeddedTexture || Object.hasOwn(atlas.texture ?? {}, "embedded"))
        this.rememberEmbeddedTexture(path, atlas.embedded_reference);
    } else {
      atlas.dispose?.();
    }
  }
  registerAtlas(path, atlas) {
    if (this.#atlases.has(path)) return false;
    this.#spriteIndex ??= new (rustCore().AnimationSpriteCore)();
    this.#spriteIndex.add_atlas(path, [...atlas.frames.keys()]);
    this.#atlases.set(path,atlas);
    return true;
  }
  async sprite(name,plist=null,bone=null) {
    this.signal?.throwIfAborted();
    if(typeof name!=="string"||!name)throw new Error("Missing display image");
    const scope=plist?await this.resolveForUse(plist):null;
    if(plist&&!scope)throw animationDependencyError(this.file, plist, "Unresolved display atlas");
    if(scope)await this.atlas(scope);
    this.signal?.throwIfAborted();
    this.#spriteIndex ??= new (rustCore().AnimationSpriteCore)();
    const selected=readPlan(this.#spriteIndex.select(name,scope ?? undefined));
    if (selected.atlas) {
      const {path, frame} = selected.atlas;
      const key = path + "#" + frame;
      const atlas = this.#atlases.get(path);
      if (atlas.frames.get(frame)?.dynamic) {
        const dynamic = plan("dynamicSlot", this.file, path, frame, bone);
        if (!dynamic) throw new Error("Invalid dynamic animation frame");
        return {dynamic};
      }
      if (this.inspect) return;
      if (bone !== null) {
        this.#sharedAtlases.add(atlas.image);
        return {atlasImage:atlas.image, frame:atlas.frames.get(frame)};
      }
      return this.loadImage(key, () => this.pool ? atlas.spriteLease(frame) : atlas.sprite(frame));
    }
    for (const path of this.#atlases.keys()) {
      if ((!scope || scope === path) && plan("dynamicFrame", this.file, path, name))
        throw animationDependencyError(this.file, name, "Missing dynamic animation frame");
    }
    for (const candidate of selected.candidates) {
      const file = await this.resolveForUse(candidate);
      if (!file) continue;
      if (this.inspect) return this.confirmFile(file);
      return this.loadFileImage(file);
    }
    throw animationDependencyError(this.file, name, "Unresolved animation image");
  }
  async loadImage(key, create) {
    if (this.images.has(key)) return this.images.get(key);
    const resource = await create();
    const image = this.pool ? resource.image : resource;
    if (this.signal?.aborted) {
      if (this.pool) resource.release(); else image.close();
      this.signal.throwIfAborted();
    }
    if (this.images.has(key)) {
      if (this.pool) resource.release(); else image.close();
      return this.images.get(key);
    }
    if (this.pool) this.#imageLeases.set(key, resource);
    this.images.set(key, image);
    return image;
  }
  loadFileImage(file) {
    return this.loadImage(file, () => this.pool
      ? this.assets.acquireSceneImage({file}, {signal:this.signal, pool:this.pool})
      : this.assets.image({file}, {signal:this.signal}));
  }
  async confirmFile(file) {
    this.signal?.throwIfAborted();
    if (this.checked.has(file)) return;
    try { await this.assets.file(file, {signal:this.signal}); }
    catch (error) { throw Object.assign(error, {assetPath:file}); }
    this.checked.add(file);
  }
  releaseDependencyLookup() {
    this.#externalResolver?.close();
    this.#externalResolver = undefined;
    this.#dependencyResolver?.free();
    this.#dependencyResolver = undefined;
    this.#paths.clear();
    this.#spriteIndex?.free();
    this.#spriteIndex = undefined;
  }
  renderImages() { return [...new Set([...this.images.values(), ...this.#sharedAtlases])]; }
  dispose(){
    this.releaseDependencyLookup();
    for(const atlas of this.#atlases.values())atlas.dispose?.();
    this.#sharedAtlases.clear();
    for(const emitter of this.particleEmitters)emitter.free();
    if (this.pool) for (const lease of this.#imageLeases.values()) lease.release();
    else for (const image of this.images.values()) image.close();
    this.#imageLeases.clear();
    this.particleEmitters.clear();
    this.structureParticles.length = 0;
    this.#atlases.clear();
    this.images.clear();
  }
}

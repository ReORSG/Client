import {inspectPlistAtlas, loadPlistAtlas} from "../atlas/plist-sprite.js";
import {assetPolicy} from "../../shared/io.js";
import {rustCore} from "../../shared/rust-core.js";
import {readPlan} from "./asset-policy.js";

export class AnimationDependencies {
  #atlases = new Map();
  particleEmitters = new Set();
  structureParticles = [];
  #paths = new Set();
  #dependencyResolver;
  #spriteIndex;
  constructor(file,assets,inspect=false,signal){this.file=file;this.assets=assets;this.inspect=inspect;this.signal=signal;this.images=new Map();this.structureAtlases=[];this.checked=new Set();}
  async initialize(){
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
  async atlas(path) {
    this.signal?.throwIfAborted();
    if(this.#atlases.has(path))return;
    const loader = this.inspect ? inspectPlistAtlas : loadPlistAtlas;
    let atlas;
    try { atlas = await loader({plist:path},this.assets,this.signal); }
    catch (error) { throw Object.assign(error, {assetPath:error.assetPath ?? path}); }
    if (this.registerAtlas(path, atlas)) {
      this.structureAtlases.push(new Uint8Array(atlas.structureBytes));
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
  async sprite(name,plist=null) {
    this.signal?.throwIfAborted();
    if(typeof name!=="string"||!name)throw new Error("Missing display image");
    const scope=plist?this.resolve(plist):null;if(plist&&!scope)throw new Error("Unresolved display atlas");
    if(scope)await this.atlas(scope);
    this.signal?.throwIfAborted();
    this.#spriteIndex ??= new (rustCore().AnimationSpriteCore)();
    const selected=readPlan(this.#spriteIndex.select(name,scope ?? undefined));
    if (selected.atlas) {
      if (this.inspect) return;
      const {path, frame} = selected.atlas;
      const key = path + "#" + frame;
      if (!this.images.has(key)) this.images.set(key, await this.#atlases.get(path).sprite(frame));
      return this.images.get(key);
    }
    for (const candidate of selected.candidates) {
      const file = this.resolve(candidate);
      if (!file) continue;
      if (this.inspect) return this.confirmFile(file);
      if (!this.images.has(file)) this.images.set(file, await this.assets.image({file}, {signal:this.signal}));
      return this.images.get(file);
    }
    throw new Error("Unresolved animation image");
  }
  async confirmFile(file) {
    this.signal?.throwIfAborted();
    if (this.checked.has(file)) return;
    try { await this.assets.file(file, {signal:this.signal}); }
    catch (error) { throw Object.assign(error, {assetPath:file}); }
    this.checked.add(file);
  }
  dispose(){
    this.#dependencyResolver?.free();
    this.#dependencyResolver = undefined;
    this.#spriteIndex?.free();
    this.#spriteIndex = undefined;
    for(const atlas of this.#atlases.values())atlas.dispose?.();
    for(const emitter of this.particleEmitters)emitter.free();
    for(const image of this.images.values())image.close();
    this.particleEmitters.clear();
    this.structureParticles.length = 0;
    this.#atlases.clear();
    this.images.clear();
  }
}

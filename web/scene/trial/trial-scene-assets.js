import {SceneAssets} from "../assets/scene-assets.js";

export class TrialSceneAssets extends SceneAssets {
  #request;
  #generation;
  #paths = new Map();
  #remoteCanonical = true;
  #remoteAnimations = true;

  constructor(options, request, generation) {
    super({...options, localAssetSource:true, readBuildAsset:async path => ({
      // Structured-cloned Blobs retain the verified file instead of copying a full byte buffer.
      blob:await request("file", "./" + path),
    })});
    this.#request = request;
    this.#generation = generation;
  }

  get dictionaryGenerationId() { return this.#generation; }
  async prepareDictionaries() {}
  async resolveSceneReference(reference, signal) {
    signal?.throwIfAborted();
    const path = await this.#request("sceneReference", JSON.stringify(reference));
    signal?.throwIfAborted();
    return path;
  }
  async canonicalAssetPath(requested, extension, optional = false, key) {
    if (this.#remoteCanonical) {
      try {
        return await this.#request("canonicalPath", JSON.stringify({requested, extension, optional})) ?? undefined;
      } catch (error) {
        if (!error.message.startsWith("Unsupported trial asset request")) throw error;
        // The trial host may still be the previous Build during an update.
        this.#remoteCanonical = false;
      }
    }
    return super.canonicalAssetPath(requested, extension, optional, key);
  }
  async openAnimationResolver(base) {
    if (!this.#remoteAnimations) return null;
    try {
      const id = await this.#request("openAnimationResolver", base);
      return {
        resolveBatch:references => this.#request("resolveAnimationBatch", JSON.stringify({id, references})),
        close:() => { void this.#request("closeAnimationResolver", String(id)).catch(() => {}); },
      };
    } catch (error) {
      if (!error.message.startsWith("Unsupported trial asset request")) throw error;
      this.#remoteAnimations = false;
      return null;
    }
  }
  async paths(extension) {
    if (!this.#paths.has(extension)) {
      const paths = this.#request("paths", extension).then(values => new Set(values));
      this.#paths.set(extension, paths);
    }
    return this.#paths.get(extension);
  }
}

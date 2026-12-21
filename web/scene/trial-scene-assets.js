import {SceneAssets} from "./scene-assets.js";

export class TrialSceneAssets extends SceneAssets {
  #request;
  #generation;
  #paths = new Map();

  constructor(options, request, generation) {
    super({...options, localAssetSource:true, readBuildAsset:async path => {
      const {bytes, hash} = await request("bytes", "./" + path);
      return {blob:new Blob([bytes]), hash};
    }});
    this.#request = request;
    this.#generation = generation;
  }

  get dictionaryGenerationId() { return this.#generation; }
  async prepareDictionaries() {}
  async paths(extension) {
    if (!this.#paths.has(extension)) {
      const paths = this.#request("paths", extension).then(values => new Set(values));
      this.#paths.set(extension, paths);
    }
    return this.#paths.get(extension);
  }
}

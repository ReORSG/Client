import {SceneAssets} from "./scene-assets.js";

export class TrialSceneAssets extends SceneAssets {
  #request;
  #generation;

  constructor(options, request, generation) {
    super(options);
    this.#request = request;
    this.#generation = generation;
  }

  get dictionaryGenerationId() { return this.#generation; }
  async prepareDictionaries() {}
  async paths(extension) { return new Set(await this.#request("paths", extension)); }
  file(path) { return this.#request("file", path); }
  bytes(path) { return this.#request("bytes", path); }
}

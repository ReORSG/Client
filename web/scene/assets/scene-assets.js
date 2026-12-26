import {captureAdmissionAssets} from "./admission.js";
import {readPhysicalSceneAsset, readSceneFile} from "./file-source.js";
import {decodeAnimation} from "../../graphics/animation/animation-assets.js";
import {decodePlistSprite} from "../../graphics/atlas/plist-sprite.js";
import {assetPathKeys, assetPolicy, digest} from "../../shared/io.js";
import {requireSettledAssetOperations} from "../../storage/asset-operation-guard.js";
import {assetHash} from "../../storage/asset-blob.js";
import {verifyStoredAsset} from "../../storage/asset-verification.js";
import {readGenerationDictionaryText} from "../../game-data/dictionary/generation/dictionary-generation-files.js";
import {readRuntimeDictionaryPointer} from "../../game-data/dictionary/generation/dictionary-pointer.js";
import {policy as dictionaryPolicy} from "../../game-data/dictionary/runtime/dictionary-policy.js";
import {readRuntimeDictionary, readRuntimeDictionarySnapshot, releaseRuntimeDictionary,
  RUNTIME_DICTIONARY_EXTENSIONS} from "../../game-data/dictionary/runtime/runtime-dictionary.js";
import {selectedClientBuild} from "../../distribution/build/runtime/client-build-storage.js";

import {rustCore} from "../../shared/rust-core.js";
function extensionOf(name) { return name.split(".").at(-1).toLowerCase(); }
function decodeImage(file, bytes, extension) {
  let mime;
  try { mime = rustCore().image_mime(extension, new Uint8Array(bytes)); }
  catch (error) { throw new Error(String(error) + ": " + file); }
  return createImageBitmap(new Blob([bytes], {type:mime}), {premultiplyAlpha:"none", imageOrientation:"none"});
}
// Increment the contract for a use when its accepted inputs or decoding rules change.
const PARSER_CONTRACT = Object.freeze({scene_image:1, scene_animation:1, sprite_atlas:1, bgm:1, se:1, voice:1, usm:1});
const canonicalPathIndexes = new WeakMap();
const ownedCardPathIndexes = new WeakMap();
function pathKey(path) {
  return sceneAssetReference("./assets/" + path)[1];
}
function sceneAssetReference(file) {
  if (typeof file !== "string") throw new Error("Unsafe Scene asset path");
  try { return rustCore().scene_asset_reference(file); }
  catch (error) { throw new Error(String(error)); }
}
export function dictionaryPaths(data, extension) {
  const result = assetPolicy("dictionary", data, extension);
  if (!result.ok) throw new Error(result.error);
  return new Set(result.value);
}
export class SceneAssets {
  #dictionaryEpoch = 0;
  #dictionaryGenerationId = null;
  #dictionaryPreparation = null;
  #publishedDictionaryPaths = new Map();
  #activationCandidate = false;
  #readBuildAsset;
  #admissionAssets = new WeakMap();
  #assetReads = new WeakMap();
  #physicalReads = new Map();
  #localChangeRevision = 0;
  #validation = new Map();
  #contentHashes = new Map();
  assetEvents = new EventTarget();
  constructor({spriteDecoder,animationDecoder,audioDecoder,onUnavailableAsset,readBuildAsset,localAssetSource=false}={}) {
    this.spriteDecoder=spriteDecoder??decodePlistSprite;this.animationDecoder=animationDecoder??decodeAnimation;this.audioDecoder=audioDecoder;
    this.dictionaries=new Map();
    this.localAssetSource=localAssetSource;
    this.onUnavailableAsset=onUnavailableAsset;
    this.#readBuildAsset = readBuildAsset;
  }
  get dictionaryGenerationId() {
    return this.#dictionaryGenerationId;
  }
  publishedDictionaryPaths() {
    return this.#publishedDictionaryPaths.entries();
  }
  async readFile(parts) {
    return readSceneFile(parts, this.localAssetSource);
  }
  async paths(extension, optional = false) {
    extension = extension.toLowerCase();
    if (!this.localAssetSource) {
      try {
        if (!this.dictionaries.has(extension)) await this.prepareDictionaries();
      } catch (error) {
        if (optional && error.name === "NotFoundError") return new Set();
        throw error;
      }
      const dictionary = this.dictionaries.get(extension);
      if (!dictionary) throw new Error("素材辞書の読込中に保存状態が変更されました。");
      return dictionary.paths;
    }
    if (!this.dictionaries.has(extension)) {
      const epoch = this.#dictionaryEpoch;
      const dictionary = await readRuntimeDictionary(parts => this.readFile(parts), extension,
        {optional, localAssetSource:this.localAssetSource});
      if (epoch !== this.#dictionaryEpoch) {
        releaseRuntimeDictionary(dictionary);
        throw new Error("素材辞書の読込中に保存状態が変更されました。");
      }
      if (!dictionary) return new Set();
      if (!this.dictionaries.has(extension)) this.dictionaries.set(extension, dictionary);
      else releaseRuntimeDictionary(dictionary);
    }
    return this.dictionaries.get(extension).paths;
  }
  prepareDictionaries() {
    if (this.#dictionaryPreparation) return this.#dictionaryPreparation;
    const preparation = this.#prepareDictionarySnapshot().finally(() => {
      if (this.#dictionaryPreparation === preparation) this.#dictionaryPreparation = null;
    });
    this.#dictionaryPreparation = preparation;
    return preparation;
  }
  async #readActiveDictionary() {
    const build = !this.localAssetSource && selectedClientBuild();
    if (build) return dictionaryPolicy("dictionaryGeneration", JSON.stringify(build.dictionary));
    return readRuntimeDictionaryPointer(parts => this.readFile(parts));
  }
  async forDictionaryGeneration(record) {
    const candidate = new SceneAssets({
      spriteDecoder: this.spriteDecoder,
      animationDecoder: this.animationDecoder,
      audioDecoder: this.audioDecoder,
      onUnavailableAsset: this.onUnavailableAsset,
      readBuildAsset: this.#readBuildAsset,
    });
    candidate.#activationCandidate = true;
    await candidate.#prepareDictionarySnapshot(dictionaryPolicy("dictionaryGeneration", JSON.stringify(record)));
    return candidate;
  }
  // Import preview already holds the asset writer lock.
  async forLockedDictionary() {
    return this.forDictionaryGeneration(await this.#readActiveDictionary());
  }
  async importDictionary(extension) {
    extension = extension.toLowerCase();
    if (this.localAssetSource)
      throw new Error("素材取り込みに使用できない拡張子です: " + extension);
    if (!RUNTIME_DICTIONARY_EXTENSIONS.includes(extension) && !["json", "html", "otf", "ttc", "ttf"].includes(extension))
      throw Object.assign(new Error("素材取り込みに使用できない拡張子です: " + extension),
        {supportCode: "ASSET_IMPORT_FORMAT_UNSUPPORTED"});
    let active;
    try {
      active = await this.#readActiveDictionary();
    } catch (error) {
      if (error.name === "NotFoundError") return null;
      throw error;
    }
    const text = await readGenerationDictionaryText(active, extension, parts => this.readFile(parts));
    return {generationId:active.generation_id, schema:active.dictionary_schema_version, text};
  }
  async assetImportDictionaryGeneration() {
    try {
      return (await this.#readActiveDictionary()).generation_id;
    } catch (error) {
      if (error.name === "NotFoundError") return null;
      throw error;
    }
  }
  async #prepareDictionarySnapshot(candidate = null) {
    const epoch = this.#dictionaryEpoch;
    const active = candidate ?? (this.localAssetSource ? null : await this.#readActiveDictionary());
    const {dictionaries, publishedPaths} = await readRuntimeDictionarySnapshot(parts => this.readFile(parts),
      {active, localAssetSource:this.localAssetSource});
    if (epoch !== this.#dictionaryEpoch) {
      for (const dictionary of dictionaries.values()) releaseRuntimeDictionary(dictionary);
      throw Object.assign(new Error("素材辞書の読込中に保存状態が変更されました。"),
        {reason:"dictionary_generation_changed"});
    }
    for (const dictionary of this.dictionaries.values()) releaseRuntimeDictionary(dictionary);
    this.#dictionaryEpoch++;
    this.dictionaries = dictionaries;
    this.#publishedDictionaryPaths = publishedPaths;
    this.#dictionaryGenerationId = active?.generation_id ?? 0;
  }
  invalidateDictionaries({generation = this.dictionaryGenerationId, reason = "dictionary_invalidated"} = {}) {
    const previousGeneration = this.dictionaryGenerationId;
    this.#dictionaryEpoch++;
    this.#dictionaryGenerationId = null;
    this.#dictionaryPreparation = null;
    for (const dictionary of this.dictionaries.values()) releaseRuntimeDictionary(dictionary);
    this.dictionaries.clear();
    this.#publishedDictionaryPaths.clear();
    this.#invalidateRuntimeAssets(previousGeneration, generation, reason);
  }
  invalidateRuntimeAssets(reason) {
    const generation = this.dictionaryGenerationId;
    this.#invalidateRuntimeAssets(generation, generation, reason);
  }
  #invalidateRuntimeAssets(previousGeneration, generation, reason) {
    const tracked = [...this.#contentHashes];
    const revision = ++this.#localChangeRevision;
    this.#validation.clear();
    this.#contentHashes.clear();
    for (const [path, {hash}] of tracked)
      this.#notifyInvalidation(path, hash, hash, previousGeneration, generation, reason, revision);
  }
  #notifyInvalidation(path, oldHash, newHash, oldGeneration, newGeneration, reason, revision) {
    const event = new Event("asset_invalidated");
    event.detail = Object.freeze({path, old_hash:oldHash ?? "", new_hash:newHash ?? "",
      old_generation:oldGeneration, new_generation:newGeneration, reason, local_change_revision:revision});
    this.assetEvents.dispatchEvent(event);
  }
  #invalidateAssetContent(path, nextHash, reason) {
    const previousHash = this.#contentHashes.get(path)?.hash;
    if (previousHash === undefined || previousHash === nextHash) return;
    for (const [key, entry] of this.#validation) {
      if (entry.path === path) this.#validation.delete(key);
    }
    if (nextHash === null) this.#contentHashes.delete(path);
    else this.#contentHashes.set(path, {hash:nextHash});
    const generation = this.dictionaryGenerationId;
    this.#notifyInvalidation(path, previousHash, nextHash, generation, generation, reason, ++this.#localChangeRevision);
  }
  invalidateImportedAssets(items, generation) {
    if (!items.length) return;
    const revision = ++this.#localChangeRevision;
    const changed = new Map(items.flatMap(item =>
      item.entries.map(entry => [entry.destination_path, item.hash])));
    for (const [key, entry] of this.#validation)
      if (changed.has(entry.path)) this.#validation.delete(key);
    for (const [path, hash] of changed) {
      const previous = this.#contentHashes.get(path)?.hash;
      this.#contentHashes.delete(path);
      this.#notifyInvalidation(path, previous, hash, generation, generation, "import_committed", revision);
    }
  }
  trackAdmissionAssets(signal) {
    const revision = this.#localChangeRevision;
    const {tracked, resources} = captureAdmissionAssets(signal, {
      isRevisionCurrent:() => revision === this.#localChangeRevision,
      isUseCurrent:(key, use) => this.#validation.get(key)?.state === "usable" &&
        use.generation === this.dictionaryGenerationId && this.#contentHashes.get(use.path) === use.content,
      readPhysicalAsset:path => readPhysicalSceneAsset(this, "./assets/" + path, path),
      forget:() => this.#admissionAssets.delete(signal),
    });
    this.#admissionAssets.set(signal, tracked);
    return resources;
  }
  async file(file, {signal} = {}) {
    return (await this.#resolveFile(file, signal)).blob;
  }
  async sceneReferencePaths(reference) {
    return (await this.#sceneReferenceCandidates(reference)).paths;
  }
  async #sceneReferenceCandidates(reference) {
    const extension = extensionOf(reference.name);
    if (!RUNTIME_DICTIONARY_EXTENSIONS.includes(extension))
      throw Object.assign(new Error("Unsupported asset extension: " + extension), {assetPath:reference.name});
    await this.paths(extension);
    const result = JSON.parse(this.dictionaries.get(extension).references.scene_candidates(JSON.stringify(reference)));
    if (!result.ok) throw Object.assign(new Error(result.error), {
      assetPath:reference.name, supportCode:"SCENE_REQUIRED_ASSET_UNAVAILABLE",
      logContext:{scene_asset_name:reference.name, scene_asset_sha256:reference.sha256, diagnostic:result.error},
    });
    return result.value;
  }
  async resolveSceneReference(reference, signal) {
    signal?.throwIfAborted();
    const {paths:candidates, hashRequired} = await this.#sceneReferenceCandidates(reference);
    signal?.throwIfAborted();
    if (!hashRequired) return candidates[0];
    const epoch = this.#dictionaryEpoch;
    for (const path of candidates) {
      signal?.throwIfAborted();
      try {
        const blob = this.#readBuildAsset ? (await this.#readBuildAsset(path.slice(2))).blob
          : await this.#readPhysicalAsset(path, path.slice("./assets/".length));
        if (!blob.size || await assetHash(blob, signal) !== reference.sha256) continue;
        signal?.throwIfAborted();
        if (epoch !== this.#dictionaryEpoch) throw new Error("Scene素材の解決中に辞書が変更されました。");
        return path;
      } catch (error) {
        if (error.name !== "NotFoundError" && error.cause?.name !== "NotFoundError" && error.reason !== "empty_asset") throw error;
      }
    }
    signal?.throwIfAborted();
    throw Object.assign(new Error("指定されたハッシュの素材を利用できません。"),
      {assetPath:candidates[0], supportCode:"SCENE_REQUIRED_ASSET_UNAVAILABLE",
        logContext:{scene_asset_name:reference.name, scene_asset_sha256:reference.sha256,
          diagnostic:"dictionary_scene_candidates_unavailable"}});
  }
  trackAssetReads(parentSignal, schedule, binding) {
    const controller = new AbortController();
    const {signal} = controller;
    const paths = new Set();
    const completed = new Set();
    const abort = () => controller.abort(parentSignal?.reason);
    const finish = () => parentSignal?.removeEventListener("abort", abort);
    if (parentSignal?.aborted) abort();
    else parentSignal?.addEventListener("abort", abort, {once:true});
    this.#assetReads.set(signal, {paths, completed, schedule, binding});
    const admission = this.#admissionAssets.get(parentSignal);
    if (admission) this.#admissionAssets.set(signal, admission);
    return {signal, paths, completed, finish, cancel() { abort(); finish(); }};
  }
  async #resolveFile(file, signal, reuse) {
    signal?.throwIfAborted();
    if (this.localAssetSource || this.#activationCandidate || this.#admissionAssets.get(signal)?.writerHeld)
      return this.#readSceneAsset(file, signal);
    if (!navigator.locks) throw new Error("排他保存に対応したブラウザーが必要です。");
    const options = {mode:"shared"};
    if (signal) options.signal = signal;
    return navigator.locks.request("asset-storage-io", options, () => this.#readSceneAsset(file, signal, reuse));
  }
  async #readSceneAsset(file, signal, reuse) {
    signal?.throwIfAborted();
    const [requested, key, extension] = sceneAssetReference(file);
    if(!RUNTIME_DICTIONARY_EXTENSIONS.includes(extension))throw new Error("Unsupported asset extension: "+extension);
    const path = await this.canonicalAssetPath(requested, extension, false, key);
    if(!path)throw new Error("Asset path is not allowed by dictionary: "+file);
    const reads = this.#assetReads.get(signal);
    const canonical = "./assets/" + path;
    reads?.paths.add(canonical);
    if (!this.localAssetSource && !this.#activationCandidate)
      await requireSettledAssetOperations("./assets/" + path);
    signal?.throwIfAborted();
    try {
      const lease = reuse?.(canonical);
      if (lease) {
        reads?.completed.add(canonical);
        return {lease};
      }
      // Only the physical read is batched. Each consumer keeps its lock and verification.
      const read = start => {
        const checked = () => {
          signal?.throwIfAborted();
          return start();
        };
        return reads?.schedule ? reads.schedule(requested, checked, reads.binding) : checked();
      };
      if (this.#readBuildAsset) {
        const asset = await read(() => this.#readBuildAsset("assets/" + path));
        signal?.throwIfAborted();
        if (!asset.blob.size) throw new Error("Empty asset: " + file);
        reads?.completed.add(canonical);
        return {...asset, path};
      }
      const blob = await read(() => this.#readPhysicalAsset(canonical, path));
      signal?.throwIfAborted();
      let hash = this.localAssetSource ? null : await verifyStoredAsset("./assets/" + path, blob, signal);
      const tracked = this.#admissionAssets.get(signal);
      if (tracked && !tracked.closed) {
        hash ??= await assetHash(blob, signal);
        if (tracked.files.has(path) && tracked.files.get(path) !== hash) {
          tracked.changed = true;
          throw new Error("クエスト素材の内容が準備中に変わりました: " + file);
        }
        tracked.files.set(path, hash);
      }
      signal?.throwIfAborted();
      reads?.completed.add(canonical);
      return {blob, hash, path};
    } catch (error) {
      if (!signal?.aborted && (error?.name === "NotFoundError" || error?.cause?.name === "NotFoundError"))
        this.#invalidateAssetContent("./assets/" + path, null, "content_missing");
      if (!signal?.aborted) this.onUnavailableAsset?.(pathKey(path));
      throw error;
    }
  }
  #readPhysicalAsset(canonical, path) {
    const epoch = this.#dictionaryEpoch;
    const revision = this.#localChangeRevision;
    const active = this.#physicalReads.get(canonical);
    if (active?.epoch === epoch && active.revision === revision) return active.promise;
    // Only the physical read is shared. Each caller retains its own storage
    // lock, cancellation, integrity verification and readiness report.
    const entry = {epoch, revision, promise:readPhysicalSceneAsset(this, canonical, path).finally(() => {
      if (this.#physicalReads.get(canonical) === entry) this.#physicalReads.delete(canonical);
    })};
    this.#physicalReads.set(canonical, entry);
    return entry.promise;
  }
  async canonicalAssetPath(requested, extension, optional = false, key = pathKey(requested)) {
    const index = await this.#canonicalPathIndex(extension, optional);
    return index.get(key);
  }
  async ownedCharacterCard(characterId) {
    if (!Number.isInteger(characterId) || characterId < 1 || characterId >= 0xffffffff) return null;
    const name = `card_n_${characterId}_c.png`;
    const paths = await this.paths("png", true);
    let index = ownedCardPathIndexes.get(paths);
    if (!index) {
      index = new Map();
      for (const path of paths) {
        const basename = path.split("/").at(-1).toLowerCase();
        if (/^card_n_[0-9]+_c\.png$/.test(basename)) index.set(basename, index.has(basename) ? null : path);
      }
      ownedCardPathIndexes.set(paths, index);
    }
    const path = index.get(name);
    return path ? this.image({file:"./assets/" + path}) : null;
  }
  async imageByOriginalName(name, {signal, required = false} = {}) {
    const source = await this.#originalImageSource(name, signal, required);
    return source ? this.image(source, {signal}) : null;
  }
  async acquireImageByOriginalName(name, pool, {signal} = {}) {
    const source = await this.#originalImageSource(name, signal);
    return source ? this.acquireSceneImage(source, {signal, pool}) : null;
  }
  async #originalImageSource(name, signal, required = false) {
    if (!name) return null;
    signal?.throwIfAborted();
    const extension = extensionOf(name);
    if (extension !== "png" && extension !== "jpg") return null;
    await this.paths(extension, !required);
    signal?.throwIfAborted();
    const dictionary = this.dictionaries.get(extension);
    const index = dictionary?.uniqueImageNames;
    if (!index || !Object.hasOwn(index, name.toLowerCase())) {
      if (required) {
        const {count, hash} = JSON.parse(dictionary.references.name_content(name));
        if (hash) return {file:await this.resolveSceneReference({name, sha256:hash}, signal)};
        const code = count > 1 ? "ASSET_ORIGINAL_NAME_AMBIGUOUS" : "ASSET_ORIGINAL_NAME_MISSING";
        throw Object.assign(new Error(code), {supportCode:code, logContext:{count}});
      }
      return null;
    }
    return {file:"./assets/" + index[name.toLowerCase()]};
  }
  async prependItemIcon(element, name) {
    let image;
    try {
      const generation = this.dictionaryGenerationId;
      image = await this.imageByOriginalName(name);
      if (!image || !element.isConnected || generation !== this.dictionaryGenerationId) return;
      const canvas = element.ownerDocument.createElement("canvas");
      canvas.width = image.width;
      canvas.height = image.height;
      canvas.style.width = "2em";
      canvas.style.height = "2em";
      canvas.style.objectFit = "contain";
      canvas.style.verticalAlign = "middle";
      canvas.setAttribute("aria-hidden", "true");
      canvas.getContext("2d").drawImage(image, 0, 0);
      element.prepend(canvas);
    } catch {
      // Icons use the existing text-only fallback when the image is unavailable.
    } finally { image?.close(); }
  }
  async hasCanonicalAssetKey(key, extension) {
    const index = await this.#canonicalPathIndex(extension, false);
    if (key === null) throw new Error("Invalid asset path");
    return index.has(key);
  }
  async #canonicalPathIndex(extension, optional) {
    const paths = await this.paths(extension, optional);
    let index = canonicalPathIndexes.get(paths);
    if (!index) {
      const destinations = [...paths];
      const dictionary = this.dictionaries.get(extension.toLowerCase());
      const overrides = dictionary?.paths === paths ? dictionary.canonicalOverrides : undefined;
      const keys = overrides ? destinations.map(path => Object.hasOwn(overrides, path) ? overrides[path] : path)
        : assetPathKeys(destinations);
      index = new Map();
      for (const [position, path] of destinations.entries()) {
        const key = keys[position];
        if (key === null) throw new Error("Invalid asset path");
        index.set(key, path);
      }
      canonicalPathIndexes.set(paths, index);
    }
    return index;
  }
  async bytes(file, {signal} = {}) {
    const {blob, hash, path} = await this.#resolveFile(file, signal);
    signal?.throwIfAborted();
    const bytes = await blob.arrayBuffer();
    signal?.throwIfAborted();
    const contentHash = hash ?? await digest(bytes);
    signal?.throwIfAborted();
    return {bytes, hash:contentHash, path, extension:extensionOf(file)};
  }
  #runtimeKey(path, hash, useKind) {
    return Object.freeze([path, hash, this.dictionaryGenerationId, useKind, PARSER_CONTRACT[useKind]]);
  }
  useValidation(path, hash, useKind) {
    const entry = this.#validation.get(JSON.stringify(this.#runtimeKey(path, hash, useKind)));
    return entry ? {...entry} : {state:"not_checked", local_change_revision:this.#localChangeRevision};
  }
  async decodeForUse(file, useKind, signal, decode, dispose) {
    return this.#validateUse(useKind, signal, () => this.bytes(file, {signal}), decode, dispose);
  }
  async decodeVideo(file, signal, prepare, stop) {
    return this.#validateUse("usm", signal, () => this.#hashedBlob(file, signal),
      ({blob}) => prepare(blob), stop);
  }
  async #hashedBlob(file, signal) {
    const {blob, hash, path} = await this.#resolveFile(file, signal);
    return {blob, path, hash:hash ?? await assetHash(blob, signal)};
  }
  async #validateUse(useKind, signal, read, decode, dispose) {
    const parserContract = PARSER_CONTRACT[useKind];
    if (!Number.isInteger(parserContract)) throw new Error("Unknown asset use: " + useKind);
    const revision = this.#localChangeRevision;
    const loaded = await read();
    const current = expected => !signal?.aborted && expected === this.#localChangeRevision;
    if (!current(revision)) throw signal?.reason ?? new Error("素材の検証要求が失効しました。");
    const path = "./assets/" + loaded.path;
    this.#invalidateAssetContent(path, loaded.hash, "content_changed");
    const content = this.#contentHashes.get(path) ?? {hash:loaded.hash};
    this.#contentHashes.set(path, content);
    const startedAt = this.#localChangeRevision;
    const generation = this.dictionaryGenerationId;
    const runtimeKey = this.#runtimeKey(path, loaded.hash, useKind);
    const key = JSON.stringify(runtimeKey);
    const pending = {path, runtime_key:runtimeKey, state:"checking", local_change_revision:startedAt};
    if (this.#validation.get(key)?.state !== "usable") this.#validation.set(key, pending);
    const finish = (state, error) => {
      if (current(startedAt))
        this.#validation.set(key, {...pending, state, ...(error && {error})});
    };
    try {
      const resource = await decode({...loaded, assetPath:path, isCurrentAsset:() =>
        generation === this.dictionaryGenerationId && this.#contentHashes.get(path) === content});
      if (!current(startedAt)) {
        dispose(resource);
        throw signal?.reason ?? new Error("素材の検証要求が失効しました。");
      }
      finish("usable");
      const admission = this.#admissionAssets.get(signal);
      if (admission && !admission.closed) admission.uses.set(key, {path, generation, content});
      return resource;
    } catch (error) {
      finish("unavailable", error?.detailCode ?? error?.supportCode ?? error?.name ?? "decode_failed");
      if (this.#validation.get(key) === pending) this.#validation.delete(key);
      throw error;
    }
  }
  async image(data, {signal} = {}) {
    signal?.throwIfAborted();
    if(data.source) {
      if(data.file!==undefined||data.uv!==undefined)throw new Error("Mixed file and plist source");
      if(!this.spriteDecoder)throw new Error("unsupported_format: plist sprite decoder is not connected");
      return this.spriteDecoder(data.source,this,signal);
    }
    return this.decodeForUse(data.file, "scene_image", signal, ({bytes, extension}) =>
      decodeImage(data.file, bytes, extension), image => image.close());
  }
  async acquireSceneImage(data, {signal, pool}) {
    signal?.throwIfAborted();
    if (this.image !== SceneAssets.prototype.image) return pool.own(await this.image(data, {signal}));
    if (data.source) {
      if (data.file !== undefined || data.uv !== undefined) throw new Error("Mixed file and plist source");
      if (this.spriteDecoder === decodePlistSprite) return decodePlistSprite(data.source, this, signal, pool);
      return pool.own(await this.image(data, {signal}));
    }
    const revision = this.#localChangeRevision;
    const reuse = this.#admissionAssets.get(signal) ? undefined : path => {
      if (revision !== this.#localChangeRevision) return null;
      const hash = this.#contentHashes.get(path)?.hash;
      if (!hash) return null;
      const key = JSON.stringify(this.#runtimeKey(path, hash, "scene_image"));
      const validated = this.#validation.get(key);
      return validated?.state === "usable" && validated.local_change_revision === revision ? pool.acquireReady(key) : null;
    };
    const loaded = await this.#resolveFile(data.file, signal, reuse);
    if (signal?.aborted || revision !== this.#localChangeRevision) {
      loaded.lease?.release();
      signal?.throwIfAborted();
      throw new Error("Scene image changed during acquisition");
    }
    if (loaded.lease) return loaded.lease;
    return this.#validateUse("scene_image", signal, async () => ({...loaded,
      hash:loaded.hash ?? await assetHash(loaded.blob, signal), extension:extensionOf(data.file)}), loaded => {
      const key = JSON.stringify(this.#runtimeKey(loaded.assetPath, loaded.hash, "scene_image"));
      const reads = this.#assetReads.get(signal);
      const decode = async () => ({image:await decodeImage(data.file, await loaded.blob.arrayBuffer(), loaded.extension)});
      return pool.acquire(key, () => reads?.schedule?.decode ? reads.schedule.decode(reads.binding, decode) : decode());
    }, lease => lease.release());
  }
  async animation(data, pool) {
    if(!this.animationDecoder)throw new Error("unsupported_format: ExportJson decoder is not connected");
    return this.animationDecoder(data,this,pool);
  }
  async attackEffect(name, {signal} = {}) {
    signal?.throwIfAborted();
    await this.paths("exportjson");
    signal?.throwIfAborted();
    const paths = this.dictionaries.get("exportjson")?.effects.get(name);
    if (!paths?.length) return null;
    if (paths.length !== 1) throw new Error("攻撃エフェクトの配布先を一意に解決できません: " + name);
    return this.animation({file:"./assets/" + paths[0], key:"action", signal});
  }
  async audio(data) {
    if(!this.audioDecoder)throw new Error("unsupported_format: HCA decoder is not connected");
    return this.audioDecoder(data,this);
  }
  async voice(reference, {persistKey, signal} = {}) {
    signal?.throwIfAborted();
    await this.paths("hca");
    const resolved = JSON.parse(this.dictionaries.get("hca").audio.resolve(reference, true));
    if (!resolved.ok) throw Object.assign(new Error(resolved.error), {
      supportCode:resolved.error === "Voice reference is missing" ? "VOICE_REFERENCE_MISSING" : "VOICE_DICTIONARY_INVALID",
    });
    let failure;
    for(const file of resolved.value){
      signal?.throwIfAborted();
      try{return await this.audio({file,persistKey,signal,useKind:"voice"});}catch(error){
        signal?.throwIfAborted();
        if (error instanceof Error) error.assetPath ??= file;
        failure=error;
      }
    }
    throw failure??new Error("Voice resource unavailable");
  }
  async soundEffect(reference) {
    await this.paths("hca");
    const resolved = JSON.parse(this.dictionaries.get("hca").audio.resolve(reference, false));
    if(!resolved.ok)throw new Error(resolved.error);
    for(const file of resolved.value){
      try{return await this.audio({file,useKind:"se"});}catch(error){
        if(error.name!=="NotFoundError"&&error.cause?.name!=="NotFoundError")throw error;
      }
    }
    return null;
  }
}

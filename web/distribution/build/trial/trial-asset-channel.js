import {SceneAssets} from "../../../scene/assets/scene-assets.js";
import {rustCore} from "../../../shared/rust-core.js";

const dictionaryExtensions = new Set(["png", "jpg", "hca", "usm", "plist", "exportjson"]);

export function serveTrialAssets(port, source, release = () => {}) {
  let closed = false;
  let reading = 0;
  let nextResolver = 0;
  const resolvers = new Map();
  const releaseAll = () => {
    for (const resolver of resolvers.values()) resolver.free();
    resolvers.clear();
    release();
  };
  const operations = {
    async paths(extension) {
      if (!dictionaryExtensions.has(extension)) throw new Error("Unsupported trial dictionary extension");
      return [...await source.paths(extension)];
    },
    async canonicalPath(argument) {
      const {requested, extension, optional} = JSON.parse(argument);
      if (typeof requested !== "string" || !dictionaryExtensions.has(extension) || typeof optional !== "boolean")
        throw new Error("Invalid trial asset reference");
      return await source.canonicalAssetPath(requested, extension, optional) ?? null;
    },
    async sceneReference(argument) {
      return source.resolveSceneReference(JSON.parse(argument));
    },
    async openAnimationResolver(base) {
      const paths = [];
      for (const extension of ["plist", "png", "jpg"]) {
        for (const path of await source.paths(extension, true)) paths.push("./assets/" + path);
      }
      const resolver = new (rustCore().AnimationDependencyCore)(base, paths);
      const id = ++nextResolver;
      resolvers.set(id, resolver);
      return id;
    },
    async resolveAnimationBatch(argument) {
      const {id, references} = JSON.parse(argument);
      const resolver = resolvers.get(id);
      if (!resolver || !Array.isArray(references) || references.some(reference => typeof reference !== "string"))
        throw new Error("Invalid trial animation dependency request");
      return JSON.parse(resolver.resolve_batch(references));
    },
    async closeAnimationResolver(argument) {
      const id = Number(argument);
      resolvers.get(id)?.free();
      resolvers.delete(id);
      return null;
    },
    file:path => source.file(path),
    bytes:path => source.bytes(path),
  };
  port.onmessage = async ({data}) => {
    if (closed || !Number.isSafeInteger(data?.id) || data.id < 1) return;
    if (typeof data.method !== "string" || !Object.hasOwn(operations, data.method) || typeof data.argument !== "string") {
      port.postMessage({id:data.id, ok:false, name:"TypeError", message:"Unsupported trial asset request"});
      return;
    }
    reading++;
    try {
      const value = await operations[data.method](data.argument);
      if (closed) return;
      const transfers = data.method === "bytes" ? [value.bytes] : [];
      port.postMessage({id:data.id, ok:true, value}, transfers);
    } catch (error) {
      if (!closed) port.postMessage({id:data.id, ok:false, name:error.name, message:error.message,
        supportCode:error.supportCode, assetPath:error.assetPath, causeName:error.cause?.name});
    } finally {
      reading--;
      if (closed && reading === 0) releaseAll();
    }
  };
  return () => {
    if (closed) return;
    closed = true;
    port.close();
    if (reading === 0) releaseAll();
  };
}

export function connectTrialAssets(port) {
  let next = 0;
  let closed = false;
  const requests = new Map();
  port.onmessage = ({data}) => {
    const pending = requests.get(data?.id);
    if (!pending) return;
    requests.delete(data.id);
    if (data.ok) pending.resolve(data.value);
    else {
      const cause = data.causeName ? {name:data.causeName} : undefined;
      pending.reject(Object.assign(new Error(data.message, {cause}), {
        name:data.name, supportCode:data.supportCode, assetPath:data.assetPath,
      }));
    }
  };
  return {
    request(method, argument) {
      if (closed) return Promise.reject(new Error("Trial asset channel closed"));
      return new Promise((resolve, reject) => {
        const id = ++next;
        try {
          port.postMessage({id, method, argument});
          requests.set(id, {resolve, reject});
        } catch (error) { reject(error); }
      });
    },
    close() {
      closed = true;
      port.close();
      for (const {reject} of requests.values()) reject(new Error("Trial asset channel closed"));
      requests.clear();
    },
  };
}

export async function openTrialAssets(dictionary) {
  const source = await new SceneAssets().forDictionaryGeneration(dictionary);
  const {port1, port2} = new MessageChannel();
  const stop = serveTrialAssets(port1, source, () => source.invalidateDictionaries());
  return {port:port2, close:stop};
}

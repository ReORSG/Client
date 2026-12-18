import {SceneAssets} from "../../scene/scene-assets.js";

const dictionaryExtensions = new Set(["png", "jpg", "hca", "usm", "plist", "exportjson"]);

export function serveTrialAssets(port, source, release = () => {}) {
  let closed = false;
  let reading = 0;
  const operations = {
    async paths(extension) {
      if (!dictionaryExtensions.has(extension)) throw new Error("Unsupported trial dictionary extension");
      return [...await source.paths(extension)];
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
      if (closed && reading === 0) release();
    }
  };
  return () => {
    if (closed) return;
    closed = true;
    port.close();
    if (reading === 0) release();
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

import {parsePlistAtlas} from "./plist.js";
import {embeddedImage, restoreSprite} from "./bitmap.js";
import {rustCore} from "../../shared/rust-core.js";
import {decodeAssetBytes} from "../../shared/io.js";
import {RUNTIME_DICTIONARY_EXTENSIONS} from "../../game-data/dictionary/runtime/runtime-dictionary.js";
function plan(method,...args) {
  const result=JSON.parse(rustCore().image_source(method,JSON.stringify(args)));
  if(!result.ok)throw new Error(result.error);
  return result.value;
}
async function atlasSource(selected, assets, signal) {
  if (Object.hasOwn(selected, "embedded")) return selected;
  for (const tier of selected.tiers) {
    const candidates=[];
    for (const file of tier) {
      signal?.throwIfAborted();
      const extension = file.split(".").at(-1).toLowerCase();
      if (!RUNTIME_DICTIONARY_EXTENSIONS.includes(extension)) continue;
      const relative = file.slice("./assets/".length);
      if (assets.canonicalAssetPath) {
        const path = await assets.canonicalAssetPath(relative, extension, true);
        if (path) candidates.push("./assets/" + path);
      } else if (!assets.paths || (await assets.paths(extension, true)).has(relative)) {
        candidates.push(file);
      }
    }
    signal?.throwIfAborted();
    if (candidates.length) return {file:plan("select_external",candidates)};
  }
  return {file:plan("select_external",[])};
}
async function readAtlas(source, assets, {bytes}, signal) {
  const parsed = parsePlistAtlas(bytes, source);
  const frames = new Map(parsed.frames);
  if (source.sprite !== undefined && !frames.has(source.sprite))
    throw Object.assign(new Error("Unknown atlas sprite"), {assetPath:source.plist});
  return {...parsed, frames, structureBytes:bytes, texture:await atlasSource(parsed.texture, assets, signal)};
}
export async function inspectPlistAtlas(source, assets, signal, loaded) {
  const atlas = await readAtlas({...source, verifyEmbedded:true}, assets,
    loaded ?? await assets.bytes(source.plist, {signal}), signal);
  signal?.throwIfAborted();
  const {texture} = atlas;
  if (texture.file) {
    try {
      await assets.file(texture.file, {signal});
    } catch (error) {
      throw Object.assign(error, {assetPath:texture.file});
    }
  }
  return atlas;
}
export async function confirmPlistSpriteFiles(source, assets, signal) {
  plan("source", source);
  await inspectPlistAtlas(source, assets, signal);
}
export async function loadPlistAtlas(source,assets,signal,pool) {
  return decodeAssetBytes(assets, source.plist, "sprite_atlas", signal,
    loaded => prepareAtlas(source, assets, signal, loaded, pool), atlas => atlas.dispose());
}

async function prepareAtlas(source, assets, signal, loaded, pool) {
  const {frames, structureBytes, texture, extent, embedded_reference} = await readAtlas(source, assets, loaded, signal);
  signal?.throwIfAborted();
  let image, lease;
  const atlasKey = JSON.stringify(["plist", loaded.path ?? source.plist, loaded.hash, assets.dictionaryGenerationId]);
  try {
    if (pool) {
      lease = texture.file ? await assets.acquireSceneImage(texture, {signal, pool})
        : await pool.acquire(JSON.stringify([atlasKey, "embedded"]), async () => ({image:await embeddedImage(texture.embedded)}));
      image = lease.image;
    } else image = texture.file ? await assets.image(texture, {signal}) : await embeddedImage(texture.embedded);
  } catch (error) {
    if (texture.file && error instanceof Error && error.assetPath === undefined)
      error.assetPath = texture.file;
    throw error;
  }
  try{
    signal?.throwIfAborted();
    plan("check_extent",extent,image.width,image.height);
    return {frames, image, structureBytes, embeddedTexture:Object.hasOwn(texture, "embedded"), embedded_reference, async sprite(name) {
      const geometry = frames.get(name);
      if (!geometry || geometry.dynamic) throw new Error("Unknown atlas sprite");
      return restoreSprite(image, geometry);
    }, async spriteLease(name) {
      const geometry = frames.get(name);
      if (!geometry || geometry.dynamic) throw new Error("Unknown atlas sprite");
      const key = JSON.stringify([atlasKey, lease.key, name]);
      return pool.acquire(key, async () => {
        const textureLease = lease.retain();
        try {
          return {image:await restoreSprite(image, geometry), dispose:() => textureLease.release()};
        } catch (error) {
          textureLease.release();
          throw error;
        }
      });
    }, dispose() { if (lease) lease.release(); else image.close(); }};
  }catch(error){if(lease)lease.release();else image.close();throw error;}
}
export async function decodePlistSprite(source,assets,signal,pool) {
  plan("source",source);
  const atlas=await loadPlistAtlas(source,assets,signal,pool);
  try {
    signal?.throwIfAborted();
    return await (pool ? atlas.spriteLease(source.sprite) : atlas.sprite(source.sprite));
  } finally { atlas.dispose(); }
}

import {parsePlistAtlas} from "./plist.js";
import {embeddedImage, restoreSprite} from "./bitmap.js";
import {rustCore} from "../../shared/rust-core.js";
import {decodeAssetBytes} from "../../shared/io.js";
function plan(method,...args) {
  const result=JSON.parse(rustCore().image_source(method,JSON.stringify(args)));
  if(!result.ok)throw new Error(result.error);
  return result.value;
}
async function atlasSource(selected, assets) {
  if (Object.hasOwn(selected, "embedded")) return selected;
  const candidates=[];
  for (const candidate of selected.candidates) {
    if (!candidate.ok) throw new Error(candidate.error);
    const {file, extension} = candidate.value;
    if (assets.canonicalAssetPath) {
      const path = await assets.canonicalAssetPath(file.slice(9), extension, true);
      if (path) candidates.push("./assets/" + path);
    } else if (!assets.paths || (await assets.paths(extension, true)).has(file.slice(9))) {
      candidates.push(file);
    }
  }
  return {file:plan("select_external",candidates)};
}
async function readAtlas(source, assets, {bytes}) {
  const parsed = parsePlistAtlas(bytes, source, {typedImage:true});
  return {...parsed, frames:new Map(parsed.frames), structureBytes:bytes, texture:await atlasSource(parsed.texture, assets)};
}
export async function inspectPlistAtlas(source, assets, signal) {
  const atlas = await readAtlas(source, assets, await assets.bytes(source.plist, {signal}));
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
  const {frames} = await inspectPlistAtlas(source, assets, signal);
  if (!frames.has(source.sprite)) throw new Error("Unknown atlas sprite");
}
export async function loadPlistAtlas(source,assets,signal) {
  return decodeAssetBytes(assets, source.plist, "sprite_atlas", signal,
    loaded => prepareAtlas(source, assets, signal, loaded), atlas => atlas.dispose());
}

async function prepareAtlas(source, assets, signal, loaded) {
  const {frames, structureBytes, texture, extent} = await readAtlas(source, assets, loaded);
  signal?.throwIfAborted();
  const image = texture.file ? await assets.image(texture, {signal}) : await embeddedImage(texture.embedded);
  try{
    signal?.throwIfAborted();
    plan("check_extent",extent,image.width,image.height);
    return {frames,structureBytes,async sprite(name){const g=frames.get(name);if(!g)throw new Error("Unknown atlas sprite");return restoreSprite(image,g);},dispose(){image.close();}};
  }catch(error){image.close();throw error;}
}
export async function decodePlistSprite(source,assets,signal) {
  plan("source",source);
  const atlas=await loadPlistAtlas(source,assets,signal);
  try {
    signal?.throwIfAborted();
    return await atlas.sprite(source.sprite);
  } finally { atlas.dispose(); }
}

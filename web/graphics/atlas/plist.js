import {rustCore} from "../../shared/rust-core.js";

function byteView(bytes) {
  return bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
}

function decoded(text) {
  const result = JSON.parse(text);
  if (!result.ok) throw new Error(result.error);
  return result.value;
}
export function base64(text) {
  try { return rustCore().decode_plist_base64(text); }
  catch (error) { throw new Error(String(error)); }
}
export function parsePlist(bytes) {
  try { return JSON.parse(rustCore().parse_plist(byteView(bytes))); }
  catch (error) { throw new Error(String(error)); }
}

export function animationPlistKind(bytes) {
  return rustCore().read_animation_plist_kind(byteView(bytes));
}

export function verifyParticleTexture(bytes, file) {
  return rustCore().verify_plist_particle_texture(byteView(bytes), file);
}

export function inspectParticleSource(bytes, file) {
  return JSON.parse(rustCore().inspect_plist_particle_source(byteView(bytes), file));
}

export function prepareParticleAsset(bytes, file, embedded) {
  const asset = rustCore().prepare_plist_particle_asset(byteView(bytes), file, embedded);
  try {
    return {external:asset.external_path(), bytes:asset.embedded_bytes(), emitter:asset.take_emitter(),
      embeddedReference:asset.embedded_reference()};
  } finally { asset.free(); }
}

export function parsePlistAtlas(bytes, source) {
  const [metadata, image] = rustCore().read_plist_atlas(byteView(bytes), JSON.stringify(source));
  const atlas = decoded(metadata);
  if (image !== undefined) atlas.texture.embedded = image;
  return atlas;
}

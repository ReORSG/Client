import {rustCore} from "../../shared/rust-core.js";

function decoded(text) {
  const result = JSON.parse(text);
  if (!result.ok) throw new Error(result.error);
  return result.value;
}
function tree(node) {
  const children = [...node.children].map(tree);
  return {tag:node.tagName, text:children.length === 0 ? node.textContent : "", children};
}
export function base64(text) {
  try { return rustCore().decode_plist_base64(text); }
  catch (error) { throw new Error(String(error)); }
}
export function parsePlist(bytes) {
  const input = plistInput(bytes);
  return decoded(input.binary ? rustCore().parse_binary_plist(input.binary)
    : rustCore().parse_xml_plist_tree(input.xml));
}

export function animationPlistKind(bytes) {
  const input = plistInput(bytes);
  return input.binary ? rustCore().binary_animation_plist_kind(input.binary)
    : rustCore().xml_animation_plist_kind(input.xml);
}

export function verifyParticleTexture(bytes, file) {
  const input = plistInput(bytes);
  if (input.binary) return rustCore().verify_binary_particle_texture(input.binary, file);
  return rustCore().verify_xml_particle_texture(input.xml, file);
}

export function inspectParticleSource(bytes, file) {
  const input = plistInput(bytes);
  return JSON.parse(input.binary ? rustCore().inspect_binary_particle_source(input.binary, file)
    : rustCore().inspect_xml_particle_source(input.xml, file));
}

export function prepareParticleAsset(bytes, file, embedded) {
  const input = plistInput(bytes);
  const asset = input.binary ? rustCore().prepare_binary_particle_asset(input.binary, file, embedded)
    : rustCore().prepare_xml_particle_asset(input.xml, file, embedded);
  try {
    return {external:asset.external_path(), bytes:asset.embedded_bytes(), emitter:asset.take_emitter(),
      embeddedReference:asset.embedded_reference()};
  } finally { asset.free(); }
}

export function parsePlistAtlas(bytes, source) {
  const input = plistInput(bytes);
  const argument = JSON.stringify(source);
  const [metadata, image] = input.binary ? rustCore().read_binary_plist_atlas(input.binary, argument)
    : rustCore().read_xml_plist_atlas(input.xml, argument);
  const atlas = decoded(metadata);
  if (image !== undefined) atlas.texture.embedded = image;
  return atlas;
}

function plistInput(bytes) {
  const array = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (new TextDecoder().decode(array.subarray(0,8)) === "bplist00") return {binary:array};
  const document = new DOMParser().parseFromString(new TextDecoder("utf-8",{fatal:true}).decode(bytes),"application/xml");
  if (document.querySelector("parsererror") || document.documentElement.tagName !== "plist"
      || document.documentElement.children.length !== 1) throw new Error("Invalid XML plist");
  return {xml:JSON.stringify(tree(document.documentElement.firstElementChild))};
}

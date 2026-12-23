import core from "../support/wasm-core.mjs";
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {gzipSync} from "node:zlib";
import test from "node:test";
import {parseExportJson, pose, prepareArmaturePose, easing, hitTiming, multiply, multiplyBatch} from "../../web/graphics/animation/sprite-animation.js";
import {parseWidgets, prepareWidgetPose, widgetPose} from "../../web/graphics/animation/widget-animation.js";
import {parsePlist} from "../../web/graphics/atlas/plist.js";
import {restoreSprite} from "../../web/graphics/atlas/bitmap.js";
import {dictionaryPaths} from "../../web/scene/assets/scene-assets.js";
import {AnimationDependencies, confirmAnimationFiles, decodeAnimation, describeDisplayModel} from "../../web/graphics/animation/animation-assets.js";
import {SceneAssets} from "../../web/scene/assets/scene-assets.js";
import {confirmPlistSpriteFiles, decodePlistSprite} from "../../web/graphics/atlas/plist-sprite.js";
import {createCriticalSceneFileCheck} from "../../web/scene/startup/critical-assets.js";

test("batched affine composition exactly matches individual WASM calls", () => {
  let seed = 12345;
  function coefficient() {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 2 ** 32 * 12 - 6;
  }
  const pairs = Array.from({length:256}, () =>
    Array.from({length:2}, () => Array.from({length:6}, coefficient)));
  assert.deepEqual(multiplyBatch(pairs), pairs.map(([parent, local]) => multiply(parent, local)));
});

test("plist startup preflight checks the canonical external texture before decoding", async () => {
  // Binary plist containing one frame, hero, with metadata.textureFileName = Texture.PNG.
  const plist = Buffer.from("YnBsaXN0MDDSAQIDClZmcmFtZXNYbWV0YWRhdGHRBAVUaGVyb9IGBwgJVWZyYW1lWnNvdXJjZVNpemVZezAsMCw0LDh9V3sxMCwxMn3RCwxfEA90ZXh0dXJlRmlsZU5hbWVbVGV4dHVyZS5QTkcIDRQdICUqMDtFTVBiAAAAAAAAAQEAAAAAAAAADQAAAAAAAAAAAAAAAAAAAG4=", "base64");
  const source = {type:"plist_sprite", plist:"./assets/atlas/Hero.PLIST", sprite:"hero"};
  const lookups = [];
  const assets = {
    async bytes(path) {
      assert.equal(path, source.plist);
      return {bytes:plist};
    },
    async canonicalAssetPath(path, extension) {
      lookups.push(path);
      if (path === "atlas/Texture.PNG") {
        assert.equal(extension, "png");
        return "atlas/texture.png";
      }
      if (path === "atlas/Hero.png") return "atlas/hero.png";
    },
    async file(path) { assert.equal(path, "./assets/atlas/texture.png"); throw new Error("texture missing"); },
  };
  await assert.rejects(confirmPlistSpriteFiles(source, assets), {assetPath:"./assets/atlas/texture.png"});
  assert.deepEqual(lookups, ["atlas/Texture.PNG"]);
  const opened = [];
  const path = "./assets/atlas/texture.png";
  await assert.rejects(decodePlistSprite(source, {...assets,
    async image(texture) {
      assert.equal(texture.file, path);
      throw new Error("texture decode failed");
    },
  }), {message:"texture decode failed", assetPath:path});
  const confirm = createCriticalSceneFileCheck({...assets, async file(file) { opened.push(file); }});
  assert.equal((await confirm([{ref:"ui.image.portrait", sources:[{source}]}])).ok, true);
  assert.equal((await confirm([{ref:"ui.image.texture", sources:[{file:path}]}])).ok, true);
  const result = await confirm([{ref:"ui.image.invalid", sources:[{source:{...source, sprite:"missing"}}]}]);
  assert.deepEqual(opened, [path]);
  assert.equal(result.ok, false);
  assert.match(result.error, /Unknown atlas sprite/);
  await assert.rejects(confirmPlistSpriteFiles(source, {
    ...assets,
    async canonicalAssetPath(path) {
      return ["atlas/Hero.png","atlas/Hero.jpg"].includes(path) ? path : undefined;
    },
    async file() { assert.fail("ambiguous texture must not be opened"); },
  }), /External atlas reference is unresolved or ambiguous/);
});

test("plist startup preflight uses the atlas page name after same-stem candidates", async () => {
  const plist = Buffer.from("YnBsaXN0MDDRAQJWZnJhbWVz0gMEBQpYcGFnZS5wbmdec3RhbmRhbG9uZS5wbmfRBgdUaGVyb9EICVVmcmFtZVl7MCwwLDQsOH3RCAtZezQsMCw0LDh9CAsSFyAvMjc6QEpNAAAAAAAAAQEAAAAAAAAADAAAAAAAAAAAAAAAAAAAAFc=", "base64");
  const source = {type:"plist_sprite", plist:"./assets/atlas/sheet.plist", sprite:"page.png/hero"};
  const lookups = [];
  const assets = {
    async bytes() { return {bytes:plist}; },
    async canonicalAssetPath(path) {
      lookups.push(path);
      if (path === "atlas/page.png" || path === "atlas/standalone.png") return path;
    },
    async file(path) { assert.equal(path, "./assets/atlas/page.png"); },
  };
  await confirmPlistSpriteFiles(source, assets);
  assert.deepEqual(lookups, ["atlas/sheet.png", "atlas/sheet.jpg", "atlas/page.png"]);
  const missing = {...source, sprite:"page.png/missing"};
  const unopened = {...assets,
    async canonicalAssetPath() { assert.fail("Missing sprite must be detected before resolving its texture"); },
  };
  for (const read of [confirmPlistSpriteFiles, decodePlistSprite]) {
    await assert.rejects(read(missing, unopened), {message:"Unknown atlas sprite",assetPath:source.plist});
  }
});

const fixture = () => ({armature_data:[{name:"body",bone_data:[
  {name:"child",parent:"root",x:10,display_data:[{name:"child.png"}]},
  {name:"root",x:100,display_data:[{name:"root.png"}]},
]}],animation_data:[{name:"body",mov_data:[{name:"walk",dr:10,mov_bone_data:[
  {name:"root",frame_data:[{fi:0,x:0},{fi:10,x:100}]},
]}]}]});
const parse = value => parseExportJson(new TextEncoder().encode(JSON.stringify(value)));

test("Rust animation assets select unique frames and apply pivot and UV corrections", async t => {
  const deps = new AnimationDependencies("./assets/test.ExportJson",{});
  const image = {width:100,height:40};
  deps.registerAtlas("./assets/test.plist",{frames:new Map([["Hero.PNG",{}]]),async sprite(){return image;}});
  assert.equal(await deps.sprite("hero"),image);
  deps.registerAtlas("./assets/other.plist",{frames:new Map([["hero.jpg",{}]])});
  await assert.rejects(deps.sprite("hero"),/Ambiguous animation sprite/);
  const sprites = new core.AnimationSpriteCore();
  try {
    sprites.add_atlas("./assets/test.plist", ["Hero.PNG"]);
    sprites.add_atlas("./assets/other.plist", ["hero.jpg"]);
    assert.deepEqual(JSON.parse(sprites.select("folder/HERO.JPG", "./assets/test.plist")).value,
      {atlas:{path:"./assets/test.plist",frame:"Hero.PNG"}});
    assert.equal(JSON.parse(sprites.select("missing", "./assets/test.plist")).error,
      "Display missing from specified atlas");
  } finally {
    sprites.free();
  }
  const result = JSON.parse(core.animation_assets("geometry",JSON.stringify([[1,0,0,1,10,20],100,40,0,1,0.25])));
  assert.equal(result.ok,true);
  assert.deepEqual(result.value.matrix,[1,0,0,1,60,0]);
  assert.equal(result.value.geometry.patches[0].u1,0.25);

  const source = {...fixture(),config_file_path:[]};
  source.armature_data[0].bone_data.push({name:"unsupported",display_data:[{displayType:99}]});
  const bytes = new TextEncoder().encode(JSON.stringify(source));
  const decoded = [];
  const closed = [];
  const checked = [];
  const modelAssets = {
    bytes: async () => ({bytes, hash:"a".repeat(64)}),
    paths: async extension => extension === "png" ? ["models/root.png","models/child.png"] : [],
    file: async path => { checked.push(path); },
    image: async ({file}) => {
      decoded.push(file);
      return {width:100,height:40,close(){closed.push(file);}};
    },
  };
  const animation = {file:"./assets/models/test.ExportJson", key:"walk"};
  await confirmAnimationFiles(animation, modelAssets);
  assert.deepEqual(checked.sort(), ["./assets/models/child.png","./assets/models/root.png"]);
  assert.deepEqual(decoded, []);
  await assert.rejects(confirmAnimationFiles(animation, {...modelAssets,
    file: async path => { if (path.endsWith("/root.png")) throw new Error("texture not installed"); },
  }), {assetPath:"./assets/models/root.png"});
  const particle = "./assets/models/particle.plist";
  const annotated = {...animation, embedded_textures:[{type:"plist_embedded", plist:particle, field:"textureImageData"}]};
  const embedded = Buffer.from("YnBsaXN0MDDVAQIDBAUGBwgJCltlbWl0dGVyVHlwZVxtYXhQYXJ0aWNsZXNfEBBwYXJ0aWNsZUxpZmVzcGFuXxAPdGV4dHVyZUZpbGVOYW1lXxAQdGV4dHVyZUltYWdlRGF0YRAAEAEQAVlzcGFyay5wbmdPEBRzeW50aGV0aWMgcGl4ZWwgZGF0YQgTHyw/UWRmaGp0AAAAAAAAAQEAAAAAAAAACwAAAAAAAAAAAAAAAAAAAIs=", "base64");
  const missing = Buffer.from("YnBsaXN0MDDTAQIDBAUFW2VtaXR0ZXJUeXBlXG1heFBhcnRpY2xlc18QEHBhcnRpY2xlTGlmZXNwYW4QABABCA8bKDs9AAAAAAAAAQEAAAAAAAAABgAAAAAAAAAAAAAAAAAAAD8=", "base64");
  const withParticle = plist => ({...modelAssets,
    bytes: async file => file === particle ? {bytes:plist} : modelAssets.bytes(file),
  });
  await confirmAnimationFiles(annotated, withParticle(embedded));
  const withConfigReference = withParticle(embedded);
  const paths = withConfigReference.paths;
  const referenced = new TextEncoder().encode(JSON.stringify({...source, config_file_path:["particle.plist"],
    config_png_path:["particle.png", "spark.png"]}));
  withConfigReference.paths = async extension => extension === "plist" ? ["models/particle.plist"] : paths(extension);
  withConfigReference.bytes = async file => file === particle
    ? {bytes:embedded, path:"models/particle.plist"}
    : {bytes:referenced};
  await confirmAnimationFiles(annotated, withConfigReference);
  await confirmAnimationFiles(animation, withConfigReference);
  await assert.rejects(confirmAnimationFiles(animation, {...withConfigReference,
    bytes:async file => file === particle ? {bytes:missing} : withConfigReference.bytes(file),
  }), {assetPath:particle});
  const particleDisplay = structuredClone(source);
  particleDisplay.armature_data[0].bone_data[0].display_data.push({displayType:2,
    name:"particle.plist", plist:"particle.plist"});
  particleDisplay.config_file_path = ["particle.plist"];
  particleDisplay.config_png_path = ["particle.png"];
  await confirmAnimationFiles(animation, {...withConfigReference,
    bytes:async file => file === particle ? withConfigReference.bytes(file) : {
      bytes:new TextEncoder().encode(JSON.stringify(particleDisplay)),
    },
  });
  await assert.rejects(confirmAnimationFiles(annotated, {...withConfigReference,
    bytes:async file => file === particle ? withConfigReference.bytes(file) : {bytes:new TextEncoder().encode(
      JSON.stringify({...source, config_file_path:["particle.plist"], config_png_path:["unrelated.png"]}))},
  }), /Unresolved animation texture dependency: unrelated.png/);
  for (const load of [confirmAnimationFiles, decodeAnimation]) {
    await assert.rejects(load(annotated, withParticle(missing)), {assetPath:particle, message:/Missing textureImageData/});
  }
  const length = bytes => {
    const encoded = Buffer.alloc(8);
    encoded.writeBigUInt64BE(BigInt(bytes.length));
    return Buffer.concat([encoded, bytes]);
  };
  const framed = Buffer.concat([Buffer.from("structure-model-v1"),length(Buffer.from("client.exportjson.v1")),
    Buffer.from([0,0,0,1]),length(Buffer.from("exportjson")),length(bytes)]);
  assert.deepEqual(await describeDisplayModel("./assets/models/test.ExportJson",modelAssets),
    {fingerprint:"a".repeat(64),structureSha256:createHash("sha256").update(framed).digest("hex"),armatures:["body"]});
  assert.deepEqual(decoded.sort(),["./assets/models/child.png","./assets/models/root.png"]);
  assert.deepEqual(closed.sort(),decoded);
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aJ1sAAAAASUVORK5CYII=", "base64");
  const particlePlist = Buffer.from("YnBsaXN0MDDUAQIDBAUGBgdbZW1pdHRlclR5cGVcbWF4UGFydGljbGVzXxAQcGFydGljbGVMaWZlc3Bhbl8QEHRleHR1cmVJbWFnZURhdGEQABABTxBRH4sIAAAAAAAC/+sM8HPn5ZLiYmBg4PX0cAkC0owgzMECJLfK8DABKW5PF8eQilvJf/7LMzAzMzG8n6UeDRRm8HT1c1nnlNAEALnjCwhEAAAACBEdKj1QUlQAAAAAAAABAQAAAAAAAAAIAAAAAAAAAAAAAAAAAAAAqA==", "base64");
  const previousBitmap = Object.getOwnPropertyDescriptor(globalThis, "createImageBitmap");
  t.after(() => previousBitmap ? Object.defineProperty(globalThis, "createImageBitmap", previousBitmap)
    : delete globalThis.createImageBitmap);
  let particleClosed = 0;
  const bitmap = {width:1,height:1,close(){particleClosed++;}};
  Object.defineProperty(globalThis, "createImageBitmap", {configurable:true, value:async blob => {
    assert.deepEqual(Buffer.from(await blob.arrayBuffer()), png);
    return bitmap;
  }});
  const prepared = await decodeAnimation(annotated, withParticle(particlePlist));
  assert.ok(prepared.images.includes(bitmap));
  assert.equal(prepared.evaluate(0).nodes.length, 2);
  prepared.dispose();
  assert.equal(particleClosed, 1);
  await assert.rejects(decodeAnimation({
    file:"./assets/models/test.ExportJson",key:"walk",armatureName:"body",fingerprint:"b".repeat(64),
  },modelAssets),{name:"StaleDisplayModelError"});
  await assert.rejects(describeDisplayModel("./assets/models/test.ExportJson",
    {...modelAssets,paths:async () => []}),/Unresolved animation image/);
});

test("Armature particle displays resolve and draw using the authored plist texture", async () => {
  const plist = "./assets/models/particle.plist";
  const external = "./assets/models/particles/dot.png";
  const particle = Buffer.from("YnBsaXN0MDDUAQIDBAUGBgdbZW1pdHRlclR5cGVcbWF4UGFydGljbGVzXxAQcGFydGljbGVMaWZlc3Bhbl8QD3RleHR1cmVGaWxlTmFtZRAAEAFfEBFwYXJ0aWNsZXMvZG90LnBuZwgRHSo9T1FTAAAAAAAAAQEAAAAAAAAACAAAAAAAAAAAAAAAAAAAAGc=", "base64");
  const source = {...fixture(), config_file_path:["particle.plist"]};
  source.armature_data[0].bone_data[0].display_data = [
    {displayType:2,name:"different.plist",plist:"particle.plist",skin_data:[{x:99}]},
  ];
  const movement = source.animation_data[0].mov_data[0];
  movement.dr = 120;
  movement.mov_bone_data.push({name:"child",frame_data:[
    {fi:0,dI:0,color:{r:128.5},tweenFrame:false}, {fi:75,dI:99}, {fi:90,dI:0},
  ]});
  const model = parse(source);
  assert.deepEqual(model.particleReferences, ["particle.plist"]);
  const body = model.armatures.get("body");
  const sample = pose(body, body.movements.get("walk"), 0);
  assert.equal(sample.draw.find(draw => draw.display.type === 2).matrix[4], 110);
  const animation = {file:"./assets/models/test.ExportJson",key:"walk"};
  const checked = [];
  const assets = {
    bytes:async file => ({bytes:file === plist ? particle : new TextEncoder().encode(JSON.stringify(source))}),
    paths:async extension => extension === "plist" ? ["models/particle.plist"]
      : extension === "png" ? ["models/root.png","models/particles/dot.png"] : [],
    file:async file => { checked.push(file); },
  };
  await confirmAnimationFiles(animation, assets);
  assert.deepEqual(checked, [external, "./assets/models/root.png"]);
  await assert.rejects(confirmAnimationFiles(animation, {...assets,
    file:async file => { if (file === external) throw new Error("particle image not installed"); },
  }), {assetPath:external});
  const bytes = assets.bytes;
  const canonicalChecked = [];
  await confirmAnimationFiles(animation, {...assets,
    bytes:async file => file === plist ? {bytes:particle, path:"models/resolved/particle.plist"} : bytes(file),
    file:async file => canonicalChecked.push(file),
  });
  assert.equal(canonicalChecked[0], "./assets/models/resolved/particles/dot.png");
  const closed = [];
  const runtimeAssets = {...assets,
    image:async ({file}) => ({file,width:20,height:10,close(){closed.push(file);}}),
  };
  await assert.rejects(decodeAnimation({...animation, embedded_textures:[{
    type:"plist_embedded", plist, field:"textureImageData",
  }]}, runtimeAssets), {assetPath:plist, message:/Missing textureImageData/});
  const prepared = await decodeAnimation(animation, runtimeAssets);
  try {
    assert.equal(prepared.evaluate(0).nodes.length, 1);
    const {nodes} = prepared.evaluate(1);
    assert.deepEqual(nodes.map(node => node.image.file), [external, "./assets/models/root.png"]);
    assert.deepEqual(nodes[0].matrix, [1,0,0,1,210,0]);
    assert.deepEqual(nodes[0].tint, [128/255,1,1,1]);
    assert.deepEqual(nodes[0].blend, [770,771]);
    assert.equal(prepared.evaluate(1.3).nodes.length, 1);
    assert.equal(prepared.evaluate(1.5).nodes.length, 1);
  } finally { prepared.dispose(); }
  assert.deepEqual(closed.sort(), [external, "./assets/models/root.png"]);
  const originalStructure = (await describeDisplayModel(animation.file, runtimeAssets)).structureSha256;
  const framed = ["client.exportjson.v2", "exportjson", (await bytes(animation.file)).bytes,
    "particle:0", particle].map(input => {
    const data = Buffer.from(input);
    const size = Buffer.alloc(8);
    size.writeBigUInt64BE(BigInt(data.length));
    return Buffer.concat([size, data]);
  });
  assert.equal(originalStructure, createHash("sha256").update(Buffer.concat([
    Buffer.from("structure-model-v1"), framed[0], Buffer.from([0,0,0,2]), ...framed.slice(1),
  ])).digest("hex"));
  const changedParticle = Buffer.from(particle);
  const integer = changedParticle.indexOf(Buffer.from([0x10,0x00,0x10,0x01]));
  assert.notEqual(integer, -1);
  changedParticle[integer + 3] = 2;
  const changedAssets = {...runtimeAssets,
    bytes:async file => file === plist ? {bytes:changedParticle} : bytes(file),
  };
  assert.notEqual((await describeDisplayModel(animation.file, changedAssets)).structureSha256, originalStructure);
  await confirmAnimationFiles({...animation, structureSha256:originalStructure}, runtimeAssets);
  for (const load of [confirmAnimationFiles, decodeAnimation]) {
    await assert.rejects(load({...animation, structureSha256:originalStructure}, changedAssets),
      {name:"StaleDisplayModelError"});
  }
  const changedTexture = {...runtimeAssets,
    image:async ({file}) => ({width:file === external ? 30 : 20,height:10,close(){}}),
  };
  assert.equal((await describeDisplayModel(animation.file, changedTexture)).structureSha256, originalStructure);
  await confirmAnimationFiles({...animation, structureSha256:originalStructure}, changedTexture);
  await assert.rejects(confirmAnimationFiles(animation, {...assets,
    paths:async () => [],
  }), {assetPath:"particle.plist"});
  const unsafe = Buffer.from(particle);
  const original = Buffer.from("particles/dot.png");
  const offset = unsafe.indexOf(original);
  assert.notEqual(offset, -1);
  Buffer.from("../escaped/aa.png").copy(unsafe, offset);
  assert.throws(() => core.inspect_plist_particle_source(unsafe, plist), /Invalid particle textureFileName/);
  const unsupported = Buffer.from(particle);
  Buffer.from("particles/dot.gif").copy(unsupported, offset);
  assert.throws(() => core.inspect_plist_particle_source(unsupported, plist),
    /Unsupported Scene particle texture format/);
  assert.throws(() => core.prepare_plist_particle_asset(unsupported, plist, false),
    /Unsupported Scene particle texture format/);
});

test("Rust armatures preserve draw order and the selected effect timing", async () => {
  const model = parse(fixture()), body = model.armatures.get("body");
  assert.deepEqual(body.ordered.map(b => b.name), ["root","child"]);
  const result = pose(body, body.movements.get("walk"), 5 / 60);
  assert.deepEqual(result.draw.map(d => d.bone.name), ["child","root"]);
  assert.equal(result.draw[0].matrix[4], 160);
  assert.equal(result.draw[1].matrix[4], 150);
  assert.equal(result.draw[0].display, body.bones.get("child").displays[0]);
  assert.equal(result.finished, false);
  const end = pose(body, body.movements.get("walk"), 1);
  assert.equal(end.finished, true);
  assert.equal(end.draw[1].matrix[4], 190);
  const dense = fixture();
  const denseMovement = dense.animation_data[0].mov_data[0];
  denseMovement.dr = 256;
  denseMovement.mov_bone_data[0].frame_data = Array.from({length:128}, (_, index) => ({
    fi:2 * (128 - index), x:128 - index, tweenFrame:false,
  }));
  const denseBody = parse(dense).armatures.get("body");
  const denseWalk = denseBody.movements.get("walk");
  for (const [frame, x] of [[0, 101], [125, 162], [126, 163], [255, 227]]) {
    const state = pose(denseBody, denseWalk, (frame + 0.25) / 60);
    assert.equal(state.draw.find(draw => draw.bone.name === "root").matrix[4], x);
  }
  const longClip = fixture();
  const longMovement = longClip.animation_data[0].mov_data[0];
  const frameOffset = 2 ** 32;
  longMovement.dr += frameOffset;
  for (const frame of longMovement.mov_bone_data[0].frame_data) frame.fi += frameOffset;
  const longBody = parse(longClip).armatures.get("body");
  const longResult = pose(longBody, longBody.movements.get("walk"), (frameOffset + 5.5) / 60);
  assert.deepEqual(longResult.draw.map(d => d.matrix), result.draw.map(d => d.matrix));
  const prepared = prepareArmaturePose(body, body.movements.get("walk"));
  try {
    for (const elapsed of [0, 5 / 60, 0.1 + 0.2, 1]) {
      assert.deepEqual(prepared.evaluate(elapsed), pose(body, body.movements.get("walk"), elapsed));
    }
  } finally { prepared.dispose(); }
  const effect=fixture();
  effect.animation_data[0].mov_data=[{name:"blank",dr:12},{name:"span",dr:6},{name:"span_flip"}];
  const parsed=parse(effect).armatures.get("body");
  assert.equal(parsed.movements.get("span_flip").duration,1);
  assert.deepEqual(hitTiming(parsed),{start:Math.fround(12*Math.fround(1/60)),span:Math.fround(6*Math.fround(1/60)),spanFlip:0});
  effect.animation_data[0].mov_data[0].dr=-1;
  const negative=parse(effect).armatures.get("body");
  assert.equal(negative.movements.get("blank").duration,1);
  assert.throws(()=>hitTiming(negative),/Invalid hit-delay movement duration/);
  const fallbackClip=fixture();
  const fallbackMovement=fallbackClip.animation_data[0].mov_data[0];
  const keyed=fallbackMovement.mov_bone_data[0];
  fallbackMovement.mov_bone_data=[{...keyed,frame_data:[{...keyed.frame_data[0],fi:5.75}]}];
  fallbackMovement.dr=-2;
  assert.equal(parse(fallbackClip).armatures.get("body").movements.get("walk").duration,6);
  fallbackMovement.dr=3.5;
  assert.throws(()=>parse(fallbackClip),/Invalid movement duration/);
  const timed = fixture();
  timed.armature_data.push({...timed.armature_data[0],name:"effect"});
  timed.animation_data[0].mov_data.push({name:"blank",dr:120});
  timed.animation_data.push({name:"effect",mov_data:[
    {name:"action",dr:8},{name:"blank",dr:12},{name:"span_repeat",dr:15},
  ]});
  timed.config_file_path = [];
  const source = new SceneAssets();
  const path = "./assets/models/test.ExportJson";
  const hash = "a".repeat(64);
  source.bytes = async () => ({bytes:new TextEncoder().encode(JSON.stringify(timed)), hash,
    path:path.slice("./assets/".length)});
  source.paths = async extension => extension === "png" ? ["models/root.png","models/child.png"] : [];
  source.image = async () => { throw new Error("Missing dependency"); };
  await assert.rejects(source.animation({file:path, key:"action", armatureName:"effect"}), /Missing dependency/);
  assert.equal(source.useValidation(path, hash, "scene_animation").state, "unavailable");
  source.image = async () => ({width:10,height:10,close(){}});
  const animation = await source.animation({file:path, key:"action", armatureName:"effect"});
  try {
    assert.equal(source.useValidation(path, hash, "scene_animation").state, "usable");
    assert.deepEqual(animation.hitMovements,[
      {name:"action",sourceDuration:8},{name:"blank",sourceDuration:12},{name:"span_repeat",sourceDuration:15},
    ]);
    assert.equal(animation.hitTiming().start,Math.fround(12*Math.fround(1/60)));
  } finally { animation.dispose(); }
  const controller = new AbortController();
  let images = 0;
  let closed = 0;
  await assert.rejects(decodeAnimation({file:"./assets/models/test.ExportJson",
    key:"action", armatureName:"effect", signal:controller.signal}, {
    bytes:async () => ({bytes:new TextEncoder().encode(JSON.stringify(timed))}),
    paths:async extension => extension === "png" ? ["models/root.png","models/child.png"] : [],
    image:async () => {
      images++;
      controller.abort();
      return {width:10,height:10,close() { closed++; }};
    },
  }), {name:"AbortError"});
  assert.deepEqual([images, closed], [1, 1]);
});

test("Rust parsing rejects cycles and duplicate frames before publication", () => {
  const cyclic = fixture(); cyclic.armature_data[0].bone_data[1].parent = "child";
  assert.throws(() => parse(cyclic), /Cyclic/);
  const duplicate = fixture(); duplicate.animation_data[0].mov_data[0].mov_bone_data[0].frame_data[1].fi = 0;
  assert.throws(() => parse(duplicate), /Duplicate/);
  const blended = fixture();
  const frame = blended.animation_data[0].mov_data[0].mov_bone_data[0].frame_data[0];
  frame.bd_src = 776;
  frame.bd_dst = 0;
  const body = parse(blended).armatures.get("body");
  const root = pose(body, body.movements.get("walk"), 0).draw.find(entry => entry.bone.name === "root");
  assert.deepEqual(root.blend, [776,0]);
  frame.bd_dst = 776;
  assert.throws(() => parse(blended), /Unsupported blend factor/);
  frame.bd_dst = 770.5;
  assert.throws(() => parse(blended), /Invalid animation index or blend factor/);
  assert.equal(easing(4,0.5),0.25);
  assert.equal(easing(6,0.5),0.5);
  assert.equal(easing(99,0.3),0.3);
});

test("Rust widgets preserve node identity, interpolation and parent opacity", () => {
  const root = {designWidth:200,designHeight:100,widgetTree:{classname:"Panel",
    options:{width:200,height:100,x:100,y:50,opacity:128},children:[{classname:"LoadingBar",
      options:{name:"bar",width:100,height:20,x:10,y:20,percent:50,opacity:128}}]},
    animation:{actionlist:[{name:"fill",unittime:0.1,actionnodelist:[{name:"bar",
      actionframelist:[{frameid:0,positionx:10},{frameid:10,positionx:30}]}]}]}};
  const model = parseWidgets(root), node = model.nodes[1];
  node.sprite = Object.create({width:100,height:20});
  assert.equal(node.parent, model.tree);
  assert.equal(model.actions.get("fill").tracks.has(node), true);
  const result = widgetPose(model, model.actions.get("fill"), 0.5);
  assert.equal(result.draw[0].node, node);
  assert.equal(result.draw[0].fraction, 0.5);
  assert.deepEqual(result.draw[0].matrix, [0.5,0,0,1,-80,-30]);
  assert.ok(Math.abs(result.draw[0].tint[3] - (128/255)**2) < 1e-12);
  assert.equal(result.finished, false);
  const prepared = prepareWidgetPose(model, model.actions.get("fill"));
  try {
    for (const elapsed of [0, 0.1 + 0.2, 0.49999999999999994, 0.5, 1, 10]) {
      assert.deepEqual(prepared.evaluate(elapsed), widgetPose(model, model.actions.get("fill"), elapsed));
    }
  } finally {
    prepared.dispose();
    prepared.dispose();
  }
  root.widgetTree.children.push(structuredClone(root.widgetTree.children[0]));
  assert.throws(() => parseWidgets(root), /ambiguous/);
});

function plistBytes(tree) {
  const xml = node => `<${node.tag}>${node.children.length ? node.children.map(xml).join("") : node.text ?? ""}</${node.tag}>`;
  return new TextEncoder().encode(`<plist>${xml(tree)}</plist>`);
}

test("Rust plist adapters decode binary and XML values and atlas geometry", () => {
  const bytes = new Uint8Array(43), view = new DataView(bytes.buffer);
  bytes.set(new TextEncoder().encode("bplist00")); bytes.set([0x51,97,8],8);
  bytes[17] = 1; bytes[18] = 1; view.setBigUint64(19,1n); view.setBigUint64(35,10n);
  assert.equal(parsePlist(bytes.buffer), "a");
  const xml = {tag:"dict",children:[
    {tag:"key",text:"image",children:[]},
    {tag:"data",text:"AAEC/w==",children:[]},
  ]};
  assert.deepEqual(parsePlist(plistBytes(xml)),
    {image:[0,1,2,255]});
  const parsed = JSON.parse(core.animation("atlasFrames", JSON.stringify([{hero:{frame:"{0,0,4,8}",sourceSize:"{10,12}"}}])));
  assert.equal(parsed.ok, true);
  assert.equal(parsed.value[0][1].ox, 3);
  assert.equal(parsed.value[0][1].oy, 2);
});

test("embedded plist textures cross WASM as raw bytes", () => {
  const element = (tag, text) => ({tag,text,children:[]});
  const dict = fields => ({tag:"dict",children:Object.entries(fields).flatMap(([key,value]) =>
    [element("key",key), value])});
  const tree = dict({
    frames:dict({hero:dict({frame:element("string","{2,3,4,8}")})}),
    metadata:dict({textureImageData:element("data","AAEC/w=="), realTextureFileName:element("string","hero_page.png")}),
  });
  const source = {type:"plist_sprite",plist:"./assets/ui/hero.plist",sprite:"hero"};
  const [metadata, bytes] = core.read_plist_atlas(plistBytes(tree), JSON.stringify(source));
  assert.deepEqual(bytes, Uint8Array.of(0,1,2,255));
  const plan = JSON.parse(metadata).value;
  assert.deepEqual(plan.extent,[6,11]);
  assert.deepEqual(plan.texture,{embedded:null});
  assert.equal(plan.embedded_reference,"./assets/ui/hero_page.png");
  const [mismatch] = core.read_plist_atlas(plistBytes(tree), JSON.stringify({...source,texture:"external"}));
  assert.equal(JSON.parse(mismatch).error,"Invalid plist source");
  const gzip = gzipSync(bytes);
  assert.deepEqual(core.inflate_embedded_texture(gzip), bytes);
  assert.equal(core.inflate_embedded_texture(bytes), undefined);
  const particle = payload => plistBytes(dict({
    emitterType:element("integer","0"), maxParticles:element("integer","1"),
    particleLifespan:element("real","1"), textureImageData:element("data", payload.toString("base64")),
  }));
  core.verify_plist_particle_texture(particle(gzip), "./assets/particle.plist");
  const empty = gzipSync(Buffer.alloc(0));
  assert.throws(() => core.inflate_embedded_texture(empty), /Empty gzip embedded texture/);
  assert.throws(() => core.verify_plist_particle_texture(particle(empty), "./assets/particle.plist"),
    /Empty gzip embedded texture/);
  const multiMember = Buffer.concat([empty,gzip]);
  assert.deepEqual(core.inflate_embedded_texture(multiMember), bytes);
  core.verify_plist_particle_texture(particle(multiMember), "./assets/particle.plist");
  const damaged = Buffer.from(gzip);
  damaged[damaged.length - 8] ^= 1;
  assert.throws(() => core.inflate_embedded_texture(damaged), /Invalid gzip embedded texture/);
  assert.throws(() => core.verify_plist_particle_texture(particle(damaged), "./assets/particle.plist"),
    /Invalid gzip embedded texture/);
  for (const [payload, error] of [[gzip,null], [empty,"Empty gzip embedded texture"],
    [damaged,"Invalid gzip embedded texture"]]) {
    const atlas = dict({
      frames:dict({hero:dict({frame:element("string","{2,3,4,8}")})}),
      metadata:dict({textureImageData:element("data",payload.toString("base64"))}),
    });
    const [result] = core.read_plist_atlas(plistBytes(atlas),
      JSON.stringify({...source,verifyEmbedded:true}));
    assert.equal(JSON.parse(result).error ?? null, error);
  }
});

test("shared atlas restoration drives canvas copies and rejects sprites outside the texture", async () => {
  const calls=[];
  const originalCanvas=globalThis.OffscreenCanvas, originalBitmap=globalThis.createImageBitmap;
  globalThis.OffscreenCanvas=class {
    constructor(width,height){calls.push(["size",width,height]);this.pixels=new Map();}
    getContext(){
      let transform;
      return {
        setTransform:(...matrix)=>{calls.push(["setTransform",...matrix]);transform=matrix;},
        drawImage:(image,x,y,w,h,dx,dy,dw,dh)=>{
          calls.push(["drawImage",image,x,y,w,h,dx,dy,dw,dh]);
          const [a,b,c,d,tx,ty]=transform;
          // Apply the affine matrix to each destination pixel center.
          for(let row=0;row<dh;row++)for(let column=0;column<dw;column++){
            const localX=dx+column+0.5,localY=dy+row+0.5;
            const outputX=Math.floor(tx+a*localX+c*localY);
            const outputY=Math.floor(ty+b*localX+d*localY);
            this.pixels.set(`${outputX},${outputY}`,image.pixel(x+column,y+row));
          }
        },
      };
    }
  };
  globalThis.createImageBitmap=async canvas=>canvas;
  try {
    const image={width:32,height:24,pixel:(x,y)=>[x,y,17,191]};
    const frame={x:4,y:3,sw:6,sh:4,width:12,height:14,ox:2,oy:3,rotated:true};
    const rotated=await restoreSprite(image,frame);
    assert.deepEqual(calls, [["size",12,14],["setTransform",0,-1,1,0,2,9],
      ["drawImage",image,4,3,6,4,0,0,6,4]]);
    assert.deepEqual(["2,3","5,3","2,8","5,8"].map(point=>rotated.pixels.get(point)),
      [image.pixel(9,3),image.pixel(9,6),image.pixel(4,3),image.pixel(4,6)]);
    assert.equal(rotated.pixels.size,24);
    assert.equal(rotated.pixels.has("1,3"),false);
    calls.length=0;
    const straight=await restoreSprite(image,{...frame,rotated:false});
    assert.deepEqual(calls, [["size",12,14],["setTransform",1,0,0,1,2,3],
      ["drawImage",image,4,3,6,4,0,0,6,4]]);
    assert.deepEqual([straight.pixels.get("2,3"),straight.pixels.get("7,6")],
      [image.pixel(4,3),image.pixel(9,6)]);
    assert.equal(straight.pixels.size,24);
    assert.equal(straight.pixels.has("2,2"),false);
    calls.length=0;
    await assert.rejects(restoreSprite(image,{...frame,x:30}), /packed atlas frame bounds/);
    assert.deepEqual(calls,[]);
  } finally {
    globalThis.OffscreenCanvas=originalCanvas;
    globalThis.createImageBitmap=originalBitmap;
  }
});

test("asset adapters expose validated paths and resolve texture dependencies", async () => {
  assert.deepEqual([...dictionaryPaths({directories:["./assets/character"],files:{"hero.png":[0]},hash_groups:{}},"png")],["character/hero.png"]);
  assert.throws(() => dictionaryPaths({directories:["./assets/scene"],files:{"hero.png":[0]},hash_groups:{}},"png"), /invalid/i);
  const deps = new AnimationDependencies("./assets/unit/animation/unit.ExportJson",{
    async paths(ext) {
      return ext === "png" ? ["unit/animation/Hero.PNG", "unit/textures/hero.png"] : [];
    },
  });
  await deps.initialize();
  assert.equal(deps.resolve("hero.png"),"./assets/unit/animation/Hero.PNG");
  assert.deepEqual(deps.resolveBatch(["textures/hero.png","absent.png"]),
    [{ok:true,value:"./assets/unit/textures/hero.png"},{ok:true,value:null}]);
  deps.dispose();
});

test("ExportJson kind, default atlas and motion scope use shared rules", () => {
  const invoke = (method, ...args) => JSON.parse(core.animation_assets(method, JSON.stringify(args)));
  assert.throws(() => parse({...fixture(), widgetTree:{}}), /Ambiguous ExportJson structure/);
  assert.throws(() => parse({widgetTree:[]}), /Unsupported ExportJson structure/);
  assert.deepEqual(invoke("dependencies", "armature", {armature_data:[]}, "./assets/unit/model.EXPORTJSON").value,
    {atlases:["model0.plist"],images:[]});
  assert.deepEqual(invoke("dependencies", "armature", {armature_data:[],config_file_path:[]}, "./assets/unit/model.EXPORTJSON").value,
    {atlases:[],images:[]});
  assert.deepEqual(invoke("dependencies", "widget", {widgetTree:{},textures:"atlas.plist",texturesPng:["page.png"]},
    "./assets/unit/model.ExportJson").value, {atlases:["atlas.plist"],images:["page.png"]});
  const armatures = [{name:"first",movements:["idle"]},{name:"second",movements:["idle"]}];
  assert.match(invoke("armature", armatures, "idle").error, /ambiguous/);
  assert.equal(invoke("armature", armatures, "idle", "second").value, "second");
  assert.equal(invoke("armature", armatures, "walk", "second").error, "Movement not found");
});

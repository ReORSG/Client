import {rustCore} from "../../shared/rust-core.js";

export function parseExportJson(bytes, file) {
  const parsed = JSON.parse(rustCore().parse_export_json(new Uint8Array(bytes), file));
  if (!parsed.ok) throw new Error(parsed.error);
  const result = parsed.value;
  if (result.kind === "widget") return result;
  result.armatures = new Map(result.armatures.map(a => {
    a.ordered = a.order.map(index => a.bones[index]);
    a.bones = new Map(a.bones.map(b => [b.name, b]));
    a.movements = new Map(a.movements.map(m => [m.name, {...m, timelines:new Map(m.timelines)}]));
    delete a.order;
    return [a.name, a];
  }));
  result.textures = new Map(result.textures.map(t => [t.name, t]));
  return result;
}
function evaluate(method, args) {
  const result = JSON.parse(rustCore().animation(method, JSON.stringify(args)));
  if (!result.ok) throw new Error(result.error);
  return result.value;
}
export const multiply = (parent, local) => evaluate("multiply", [parent, local]);
export const multiplyBatch = pairs => evaluate("multiplyBatch", [pairs]);
export const matrix = value => evaluate("matrix", [value]);
export const easing = (code, ratio) => evaluate("easing", [code, ratio]);
export const sample = (frames, at) => evaluate("sample", [frames, at]);
export function hitTiming(armature) {
  const result=JSON.parse(rustCore().animation_assets("hitTiming",JSON.stringify([[...armature.movements.values()]])));
  if(!result.ok)throw new Error(result.error);
  return result.value;
}
function armatureInput(armature, movement) {
  return [{ordered:armature.ordered,order:[...armature.bones.keys()]},
    {...movement,timelines:Object.fromEntries(movement.timelines)}];
}
function attachBoneDisplays(result, armature) {
  return {...result,draw:result.draw.map(({boneIndex,displayIndex,...item}) => {
    const bone = armature.ordered[boneIndex];
    return {...item,bone,display:bone.displays[displayIndex]};
  })};
}

export function pose(armature, movement, elapsed) {
  return attachBoneDisplays(evaluate("pose", [...armatureInput(armature, movement), elapsed]), armature);
}

export function prepareAnimationPose(method, input) {
  let core = new (rustCore().AnimationPoseCore)(method, JSON.stringify(input));
  return {
    evaluate(elapsed) {
      const result = JSON.parse(core.evaluate(JSON.stringify([elapsed])));
      if (!result.ok) throw new Error(result.error);
      return result.value;
    },
    dispose() {
      core?.free();
      core = null;
    },
  };
}

export function prepareArmaturePose(armature, movement) {
  const prepared = prepareAnimationPose("pose", armatureInput(armature, movement));
  return {evaluate:elapsed => attachBoneDisplays(prepared.evaluate(elapsed), armature), dispose:prepared.dispose};
}

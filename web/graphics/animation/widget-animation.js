import {rustCore} from "../../shared/rust-core.js";
import {prepareAnimationPose} from "./sprite-animation.js";

function evaluate(method, args) {
  const result = JSON.parse(rustCore().animation(method, JSON.stringify(args)));
  if (!result.ok) throw new Error(result.error);
  return result.value;
}
export function parseWidgets(root) {
  const model = evaluate("parseWidgets", [root]);
  const nodes = model.nodes;
  for (const node of nodes) {
    node.parent = node.parent === null ? null : nodes[node.parent];
    node.children = node.children.map(index => nodes[index]);
  }
  model.tree = nodes[model.tree];
  model.actions = new Map(model.actions.map(([name, action]) => [name,
    {...action,tracks:new Map(action.tracks.map(([index, frames]) => [nodes[index], frames]))}]));
  return model;
}
function poseInput(model, action) {
  const indices = new Map(model.nodes.map((node, index) => [node, index]));
  const nodes = model.nodes.map(({parent, children, sprite, ...node}) => ({...node,
    children:children.map(child => indices.get(child)),
    sprite:sprite ? {width:sprite.width,height:sprite.height} : null}));
  return [{nodes,tree:indices.get(model.tree),width:model.width,height:model.height},
    {...action,tracks:Object.fromEntries([...action.tracks].map(([node, frames]) => [indices.get(node), frames]))}];
}

function attachDrawNodes(result, model) {
  return {...result,draw:result.draw.map(({nodeIndex,...item}) => ({...item,node:model.nodes[nodeIndex]}))};
}

export function widgetPose(model, action, elapsed) {
  return attachDrawNodes(evaluate("widgetPose", [...poseInput(model, action), elapsed]), model);
}

export function prepareWidgetPose(model, action) {
  const prepared = prepareAnimationPose("widgetPose", poseInput(model, action));
  return {evaluate:elapsed => attachDrawNodes(prepared.evaluate(elapsed), model), dispose:prepared.dispose};
}

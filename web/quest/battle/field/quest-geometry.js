import {rustCore} from "../../../shared/rust-core.js";

export function fieldPosition(...args) {
  return JSON.parse(rustCore().quest_geometry("fieldPosition", JSON.stringify(args)));
}
export function fieldPointer(...args) {
  return JSON.parse(rustCore().quest_geometry("fieldPointer", JSON.stringify(args)));
}
export function characterOffsets(...args) {
  return JSON.parse(rustCore().quest_geometry("characterOffsets", JSON.stringify(args)));
}
export function armatureAnchor(...args) {
  return JSON.parse(rustCore().quest_geometry("armatureAnchor", JSON.stringify(args)));
}
export function localZOrder(...args) {
  return JSON.parse(rustCore().quest_geometry("localZOrder", JSON.stringify(args)));
}
export function bodyHit(...args) {
  return JSON.parse(rustCore().quest_geometry("bodyHit", JSON.stringify(args)));
}
export function nearestFace(...args) {
  return JSON.parse(rustCore().quest_geometry("nearestFace", JSON.stringify(args)));
}
export function attackDestination(...args) {
  return JSON.parse(rustCore().quest_geometry("attackDestination", JSON.stringify(args)));
}
export function hitDelay(...args) {
  return JSON.parse(rustCore().quest_geometry("hitDelay", JSON.stringify(args)));
}
export function attackEffect(...args) {
  return JSON.parse(rustCore().quest_geometry("attackEffect", JSON.stringify(args)));
}

import {createHash} from "node:crypto";

export const emptyDictionaryText = JSON.stringify({directories:[],files:{},hash_groups:{}});
export const dictionaryText = (directory, ...names) => JSON.stringify({directories:["./assets/"+directory],files:Object.fromEntries(names.map(name => [name,[0]])),hash_groups:{}});
const fixturePaths = new Map();
export function wireSceneText(scene) {
  return JSON.stringify(scene, (key, value) => {
    if (!["file", "plist"].includes(key) || typeof value !== "string") return value;
    const sha256 = createHash("sha256").update(value).digest("hex");
    fixturePaths.set(sha256, value);
    return {name:value.split("/").at(-1),sha256};
  });
}
export const fixtureAssets = {resolveSceneReference:async reference => fixturePaths.get(reference.sha256)};

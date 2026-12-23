import {fail, ok} from "../../shared/io.js";
import {rustCore} from "../../shared/rust-core.js";

export function resolveBindings(registry, scenes, index, handlers) {
  if (!(handlers instanceof Map) || !(scenes instanceof Map) || !(index instanceof Map))
    return fail("不正なAction対応表です");
  const input = {registry,scenes:Object.fromEntries(scenes),index:[...index],
    handlers:Object.fromEntries([...handlers].map(([name,handler]) => [name,
      {kind:handler?.kind,executable:typeof handler?.execute === "function",
        scene:handler?.scene,sameScene:handler?.sameScene}]))};
  const result = JSON.parse(rustCore().scene_bindings(JSON.stringify(input)));
  return result.ok ? {...ok(new Map(result.value.map(([key,action]) => [key,handlers.get(action).execute]))),
    actions:new Map(result.value)} : result;
}

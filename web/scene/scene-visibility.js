import {rustCore} from "../shared/rust-core.js";

export function sceneVisibility({models, groups, overrides}) {
  const input = {models:Object.fromEntries([...models].map(([ref, model]) => [ref,
    {kind:model.kind,on:model.on,parent:model.parent,group:model.group,data:{events:model.data.events}}])),
    groups:[...groups.keys()],overrides:Object.fromEntries(overrides)};
  const result = JSON.parse(rustCore().scene_visibility(JSON.stringify(input)));
  if (!result.ok) throw new Error(result.error);
  return {visible:new Map(result.value.visible),groupVisibility:new Map(result.value.groupVisibility)};
}

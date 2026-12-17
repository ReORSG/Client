import {digest, opfsDirectory, readOpfsFileIfPresent, writeFile} from "../../shared/io.js";
import {assetHash, assetMatches} from "../storage/asset-blob.js";
import {deletionPolicy} from "../storage/offline-store.js";
import {synchronizeInitialQuestParties} from "../../quest/party/quest-party-storage.js";

export const INVENTORY = "settings/gacha/owned_characters.json";
export const QUEST_PARTY = "settings/quest_party.json";
export const PARTY_RESET_STARTED = "party_reset_started";

export async function file(path) {
  return readOpfsFileIfPresent(path.split("/"));
}
async function fingerprint(path,blob) {
  const hash = await assetHash(blob);
  return {path,size:blob.size,sha256:hash};
}

export async function inspectDeletionPath(path) {
  const blob = await file(path);
  return blob ? [await fingerprint(path, blob)] : [];
}

export async function inspectDeletionFiles(categories) {
  const selected = new Set(categories);
  const roots = new Set();
  if (selected.has("cache")) roots.add("cache");
  if (selected.has("settings") || selected.has("party")) roots.add("settings");
  if (selected.has("checkpoint")) roots.add(".cache");
  const files=[];
  async function visit(directory,prefix="") {
    for await(const [name,handle] of directory.entries()){
      const path=prefix+name;
      if(handle.kind==="directory") {
        if (!prefix && !roots.has(name)) continue;
        if(["cache/game_assets","cache/unknown_resource","settings/gacha"].includes(path))continue;
        await visit(handle,path+'/');
      }else{
        const category=deletionPolicy("category",path,[]);
        if(!selected.has(category))continue;
        files.push(await fingerprint(path,await handle.getFile()));
      }
    }
  }
  await visit(await opfsDirectory([]));
  return files;
}

export async function removeConfirmedFile(item) {
  const current=await file(item.path);
  if(current){
    const checked=await fingerprint(item.path,current);
    if(checked.sha256!==item.sha256||checked.size!==item.size)
      throw Object.assign(new Error("The confirmed file fingerprint changed"),{supportCode:"LOCAL_DELETION_FILE_CHANGED"});
    const parts=item.path.split('/');
    await (await opfsDirectory(parts.slice(0,-1))).removeEntry(parts.at(-1));
  }
  if(await file(item.path))throw new Error("削除後もファイルが存在します。");
}

export async function syncDeletionInventory(state, control, reset) {
  const expected=JSON.stringify(reset ? deletionPolicy("resetInventory",state,control)
    : deletionPolicy("clearedInventory",state));
  await writeFile(await opfsDirectory(["settings","gacha"],true),"owned_characters.json",expected);
  if(await(await file(INVENTORY)).text()!==expected)throw new Error("所持コピーの読戻しが一致しません。");
}

export async function syncResetParties(item, payload, started, markStarted) {
  if (started) {
    await synchronizeInitialQuestParties(payload);
    return;
  }
  const current = await file(QUEST_PARTY);
  if (current) {
    const replacement = new TextEncoder().encode(JSON.stringify(payload));
    if (await assetMatches(current,replacement.byteLength,await digest(replacement))) return;
    if (!item)
      throw Object.assign(new Error("The confirmed party file fingerprint changed"),
        {supportCode:"LOCAL_DELETION_FILE_CHANGED"});
    await removeConfirmedFile(item);
  }
  // The confirmed old file is gone. A retry can now replace an incomplete new write.
  await markStarted();
  await synchronizeInitialQuestParties(payload);
}

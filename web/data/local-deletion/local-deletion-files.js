import {opfsDirectory, readOpfsFileIfPresent, writeFile} from "../../shared/io.js";
import {assetHash} from "../storage/asset-blob.js";
import {deletionPolicy} from "../storage/offline-store.js";

export const INVENTORY = "settings/gacha/owned_characters.json";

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
  const files=[];
  async function visit(directory,prefix="") {
    for await(const [name,handle] of directory.entries()){
      const path=prefix+name;
      if(handle.kind==="directory") {
        // Only these user-data roots can contain deletable files; protected roots are never opened.
        if(!prefix&&!["cache","settings",".cache"].includes(name))continue;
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

export async function syncClearedInventory(state) {
  if(!Array.isArray(state?.owned_characters)||state.owned_characters.length!==1000||state.owned_characters.some(item=>item?.owned_instance_id!==0||item?.character_id!==0))throw new Error("削除後の所持正本が不正です。");
  const expected=JSON.stringify(state.owned_characters);
  await writeFile(await opfsDirectory(["settings","gacha"],true),"owned_characters.json",expected);
  if(await(await file(INVENTORY)).text()!==expected)throw new Error("所持コピーの読戻しが一致しません。");
}

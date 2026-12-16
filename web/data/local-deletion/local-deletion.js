import {QUEST_RUN_LOCK, ASSET_STORAGE_WRITE_LOCKS, deletionPolicy,offlineTransaction,requireBuildWritesAllowed,withLocks} from "../storage/offline-store.js";
import {requireSettledAssetOperations} from "../storage/asset-operation-guard.js";
import {QUEST_CHECKPOINT_WRITE_PATH} from "../../quest/storage/quest-storage.js";
import {checkpointName, readCheckpointText} from "../../quest/storage/checkpoint-files.js";
import {assetPolicy} from "../../shared/io.js";
import {INVENTORY, file, inspectDeletionFiles, inspectDeletionPath, removeConfirmedFile, syncClearedInventory} from "./local-deletion-files.js";

const LOCKS=[QUEST_RUN_LOCK,"offline-economy-write","reorsg-quest-party",...ASSET_STORAGE_WRITE_LOCKS];
const DELETION_ASSET_GUARD = Object.freeze({rejectPreparingBuild:true});
export const RETIRED_DELETION_CATEGORIES = Object.freeze(["assets", "queued_imports"]);
function requireSupportedCategories(categories) {
  if (categories.some(category => RETIRED_DELETION_CATEGORIES.includes(category)))
    throw Object.assign(new Error("旧バージョンの素材削除は実行できません。"),
      {supportCode:"LOCAL_DELETION_CATEGORY_RETIRED"});
}
function deletionFailure(category,path,error) {
  return {category,path,ok:false,error:error.message,exception:error,code:error.supportCode,
    kind:error.name==="QuotaExceededError"?"storage_full":undefined};
}
async function snapshot() {
  return offlineTransaction((state,control)=>({answer:{state:state??null,control}}));
}
export class LocalDeletion {
  constructor(invalidate=()=>{},balanceRows=()=>[]){this.invalidate=invalidate;this.balanceRows=balanceRows;}
  status(){return snapshot();}
  options(){return offlineTransaction(state=>({answer:[
    ...deletionPolicy("options").filter(({id}) => !RETIRED_DELETION_CATEGORIES.includes(id)),
    ...(state===undefined?[]:this.balanceRows(state))
      .filter(row=>row.item_id>4).map(row=>({id:"currency:"+row.item_id,label:row.name})),
  ]}));}
  #selection(selection,state){
    if(!selection.categories.some(category=>category.startsWith("currency:"))||state===undefined)return selection;
    return {...selection,masterItemIds:this.balanceRows(state).map(row=>row.item_id)};
  }
  async #inspectSelection(selection) {
    requireSupportedCategories(selection.categories);
    const history = selection.categories.includes("history");
    if ((history || selection.categories.includes("checkpoint")) && await file(QUEST_CHECKPOINT_WRITE_PATH))
      throw Object.assign(new Error("Questの再開データに未完了の保存処理があります。"),
        {supportCode:"QUEST_CHECKPOINT_RECOVERY_REQUIRED"});
    if (selection.categories.length === 1 && selection.categories[0] === "checkpoint")
      return {files:await inspectDeletionPath(".cache/" + checkpointName), selection};
    const files = await inspectDeletionFiles(selection.categories);
    if (!history) return {files, selection};
    const checkpoint = await file(".cache/" + checkpointName);
    const limit = assetPolicy("jsonByteLimit");
    if (checkpoint && (!limit.ok || checkpoint.size > limit.value))
      throw new Error("Questの再開データのサイズを確認できません。保存データは保持されています。");
    const historyCheckpoint = checkpoint === null ? null
      : deletionPolicy("historyCheckpointIdentity", await readCheckpointText(checkpoint));
    return {files, selection:{...selection, historyCheckpoint}};
  }
  async preview(selection){return withLocks(LOCKS,async()=>{
    await requireSettledAssetOperations(null, DELETION_ASSET_GUARD);
    const inspected = await this.#inspectSelection(selection);
    const {state,control}=await snapshot();
    return deletionPolicy("prepare",state,control,this.#selection(inspected.selection,state),inspected.files,[]);
  });}
  async execute(confirmed){const result=await withLocks(LOCKS,async()=>{
    await requireSettledAssetOperations(null, DELETION_ASSET_GUARD);
    const inspected = await this.#inspectSelection(confirmed.selection);
    await offlineTransaction((state,control)=>{
      const current=deletionPolicy("prepare",state??null,control,this.#selection(inspected.selection,state),inspected.files,[]);
      const committed=deletionPolicy("commit",state??null,control,confirmed,current);
      const result={control:committed.control,answer:null};
      if(state!==undefined)result.state=committed.state;
      return result;
    },true);
    return this.#resume();
  });await this.invalidate(confirmed.categories);return result;}
  async resume(expectedOperationId) {
    const result = await withLocks(LOCKS, () => this.#resume(expectedOperationId));
    if (result.categories) await this.invalidate(result.categories);
    return result;
  }
  async #mark(path){await offlineTransaction((_state,control)=>({control:deletionPolicy("progress",control,path),answer:null}),true);}
  async #resume(expectedOperationId){
    const {state,control}=await snapshot();
    if (expectedOperationId !== undefined && control.pending?.id !== expectedOperationId)
      throw Object.assign(new Error("未完了の初期化が変更されました。保存状態を確認し直してください。"),
        {supportCode:"LOCAL_DELETION_OPERATION_CHANGED"});
    if(!control.pending)return {complete:true,results:[]};
    await requireBuildWritesAllowed();
    await requireSettledAssetOperations(null, DELETION_ASSET_GUARD);
    requireSupportedCategories(control.pending.categories);
    const journal=deletionPolicy("resume",control,[],state);
    const results=[];
    for(const category of journal.categories)
      if(category.startsWith("currency:")||["history","episode"].includes(category))results.push({category,path:"IndexedDB",ok:true});
    if(journal.inventory_synced&&journal.categories.includes("ownership"))results.push({category:"ownership",path:INVENTORY,ok:true});
    if(!journal.inventory_synced){
      try{
        await syncClearedInventory(state);
        await this.#mark(INVENTORY);results.push({category:"ownership",path:INVENTORY,ok:true});
      }catch(error){results.push(deletionFailure("ownership",INVENTORY,error));}
    }
    const completed = new Set(journal.completed);
    for(const item of journal.files){
      if(completed.has(item.path)){results.push({category:item.category,path:item.path,ok:true});continue;}
      try{
        await removeConfirmedFile(item);
        await this.#mark(item.path);results.push({category:item.category,path:item.path,ok:true});
      }catch(error){results.push(deletionFailure(item.category,item.path,error));}
    }
    if(results.some(r=>!r.ok))return {complete:false,results,categories:journal.categories,operationId:journal.id};
    await offlineTransaction((_state,current)=>({control:deletionPolicy("finish",current),answer:null}),true);
    return {complete:true,results,categories:journal.categories};
  }
}

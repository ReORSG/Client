import {QUEST_RUN_LOCK, ASSET_STORAGE_WRITE_LOCKS, deletionPolicy,offlineTransaction,requireBuildWritesAllowed,withLocks} from "../storage/offline-store.js";
import {requireSettledAssetOperations} from "../storage/asset-operation-guard.js";
import {QUEST_CHECKPOINT_WRITE_PATH} from "../../quest/storage/quest-storage.js";
import {checkpointName, readCheckpointText} from "../../quest/storage/checkpoint-files.js";
import {assetPolicy} from "../../shared/io.js";
import {requireSynchronizedInventory} from "../../economy/offline-economy.js";
import {readSavedQuestPlacementText} from "../../quest/party/quest-party-storage.js";
import {INVENTORY, QUEST_PARTY, PARTY_RESET_STARTED, file, inspectDeletionFiles, inspectDeletionPath, removeConfirmedFile,
  syncDeletionInventory, syncResetParties} from "./local-deletion-files.js";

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
  constructor(invalidate=()=>{},balanceRows=()=>[],prepareOwnershipReset=null){
    this.invalidate=invalidate;this.balanceRows=balanceRows;this.prepareOwnershipReset=prepareOwnershipReset;
  }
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
  async #inspectSelection(selection, state) {
    requireSupportedCategories(selection.categories);
    const history = selection.categories.includes("history");
    const indexed = state?.quest_checkpoint !== undefined;
    if (!indexed && (history || selection.categories.includes("checkpoint")) && await file(QUEST_CHECKPOINT_WRITE_PATH))
      throw Object.assign(new Error("Questの再開データに未完了の保存処理があります。"),
        {supportCode:"QUEST_CHECKPOINT_RECOVERY_REQUIRED"});
    if (selection.categories.length === 1 && selection.categories[0] === "checkpoint")
      return {files:indexed ? [] : await inspectDeletionPath(".cache/" + checkpointName), selection};
    let reset = null;
    const categories = selection.categories.filter(category => !indexed || category !== "checkpoint");
    const resetOwnership = categories.includes("ownership");
    if (selection.progressReset === true) {
      await requireSynchronizedInventory(state);
      return {files:await inspectDeletionFiles(categories), selection};
    }
    if ((resetOwnership || categories.includes("party")) && this.prepareOwnershipReset && state?.progress_initialized === true) {
      await requireSynchronizedInventory(state);
      const placement = await readSavedQuestPlacementText();
      if (!placement.ok && !["quest_party_collection_too_large", "invalid_utf8"].includes(placement.diagnostic))
        throw new Error(placement.error);
      const prepared = await this.prepareOwnershipReset(state, placement.value ?? "", resetOwnership);
      if (!prepared.ok) throw new Error(prepared.error);
      reset = prepared.value;
      if (!categories.includes("party")) categories.push("party");
    }
    const files = await inspectDeletionFiles(categories);
    if (!history) return {files, selection, reset};
    if (indexed) {
      const historyCheckpoint = state.quest_checkpoint === null ? null
        : deletionPolicy("historyCheckpointIdentity", state.quest_checkpoint);
      return {files, selection:{...selection, historyCheckpoint}, reset};
    }
    const checkpoint = await file(".cache/" + checkpointName);
    const limit = assetPolicy("jsonByteLimit");
    if (checkpoint && (!limit.ok || checkpoint.size > limit.value))
      throw new Error("Questの再開データのサイズを確認できません。保存データは保持されています。");
    const historyCheckpoint = checkpoint === null ? null
      : deletionPolicy("historyCheckpointIdentity", await readCheckpointText(checkpoint));
    return {files, selection:{...selection, historyCheckpoint}, reset};
  }
  async preview(selection){return withLocks(LOCKS,async()=>{
    await requireSettledAssetOperations(null, DELETION_ASSET_GUARD);
    const {state,control}=await snapshot();
    const inspected = await this.#inspectSelection(selection,state);
    return deletionPolicy("prepare",state,control,this.#selection(inspected.selection,state),inspected.files,[],inspected.reset);
  });}
  async execute(confirmed, isCurrent = () => true){const result=await withLocks(LOCKS,async()=>{
    await requireSettledAssetOperations(null, DELETION_ASSET_GUARD);
    const {state: inspectedState} = await snapshot();
    const inspected = await this.#inspectSelection(confirmed.selection,inspectedState);
    await offlineTransaction((state,control)=>{
      if (!isCurrent()) throw new Error("初期化の確認操作が更新されました。保存状態を確認し直してください。");
      const current=deletionPolicy("prepare",state??null,control,this.#selection(inspected.selection,state),inspected.files,[],inspected.reset);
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
    const inventoryCategory = journal.duplicate_inventory_reset ? "party" : "ownership";
    if (journal.inventory_synced && (journal.duplicate_inventory_reset || journal.categories.includes("ownership")))
      results.push({category:inventoryCategory,path:INVENTORY,ok:true});
    if(!journal.inventory_synced){
      try{
        await syncDeletionInventory(state,control,journal.party_reset);
        await this.#mark(INVENTORY);results.push({category:inventoryCategory,path:INVENTORY,ok:true});
      }catch(error){results.push(deletionFailure(inventoryCategory,INVENTORY,error));}
    }
    const completed = new Set(journal.completed);
    for(const item of journal.files){
      if(completed.has(item.path)){results.push({category:item.category,path:item.path,ok:true});continue;}
      try{
        if (journal.party_reset && item.path === QUEST_PARTY) await syncResetParties(item,journal.party_reset,
          journal[PARTY_RESET_STARTED] === true, () => this.#mark(PARTY_RESET_STARTED));
        else await removeConfirmedFile(item);
        await this.#mark(item.path);results.push({category:item.category,path:item.path,ok:true});
      }catch(error){results.push(deletionFailure(item.category,item.path,error));}
    }
    if (journal.party_reset && !journal.party_reset_synced && !journal.files.some(item => item.path === QUEST_PARTY)) {
      try {
        await syncResetParties(null, journal.party_reset, journal[PARTY_RESET_STARTED] === true,
          () => this.#mark(PARTY_RESET_STARTED));
        await this.#mark(QUEST_PARTY);
        results.push({category:"party",path:QUEST_PARTY,ok:true});
      } catch (error) { results.push(deletionFailure("party", QUEST_PARTY, error)); }
    }
    if(results.some(r=>!r.ok))return {complete:false,results,categories:journal.categories,operationId:journal.id};
    await offlineTransaction((_state,current)=>({control:deletionPolicy("finish",current),answer:null}),true);
    return {complete:true,results,categories:journal.categories};
  }
}

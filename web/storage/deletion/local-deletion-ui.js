import {boundary} from "../../shared/io.js";
import {storageError, userError} from "../../shared/user-error.js";
import {deletionPolicy} from "../offline-store.js";
import {RETIRED_DELETION_CATEGORIES} from "./local-deletion.js";
import {writerStopMessage} from "../../game-data/catalog/game-data-diagnostics.js";

function element(tag,text) {const node=document.createElement(tag);if(text!==undefined)node.textContent=text;return node;}
function operationError(failure) {
  const options = {exception:failure.exception, occurrence:failure.exception ?? failure, operation:"local_deletion"};
  if (failure.reason === "writer_stop_unconfirmed")
    return userError(failure.code ?? "ASSET_IMPORT_RECOVERY_REQUIRED", writerStopMessage, failure.error,
      {...options, record:true});
  if (failure.code === "CLIENT_BUILD_UPDATE_PENDING" || failure.code === "ASSET_IMPORT_RECOVERY_REQUIRED")
    return userError(failure.code, "起動復旧でClientの更新や素材操作の復旧を完了してから、削除を再試行してください。",
      failure.error, options);
  return storageError(failure,"LOCAL_DELETION_FAILED",
    "データの削除操作を続けられませんでした。削除状況を確認してください。",failure.error,options);
}
export class LocalDeletionUI {
  constructor(service,{onComplete=()=>{},onOpen=()=>{},cacheOnly=false}={}) {
    this.service=service;this.onComplete=onComplete;this.onOpen=onOpen;this.busy=false;this.changed=false;
    this.labels=new Map(deletionPolicy("options").map(option=>[option.id,option.label]));
    this.cacheOnly=cacheOnly;
    this.button=element("button",cacheOnly?"通常キャッシュをクリア":"データ削除");this.button.hidden=true;
    document.querySelector("#settings-local-data").append(this.button);
    this.dialog=element("dialog");this.dialog.setAttribute("aria-label","ローカルデータ削除");document.body.append(this.dialog);
    this.button.onclick=()=>this.open();
    this.dialog.addEventListener("cancel",event=>{if(this.busy)event.preventDefault();});
    this.dialog.addEventListener("close",()=>{if(this.changed)this.onComplete();});
  }
  setScene(name){this.button.hidden=name!=="title";if(name!=="title"&&this.dialog.open)this.dialog.close();}
  discardUnconfirmed() {
    if(!this.dialog.open||this.changed)return;
    if(this.busy)this.discardPending=true;
    else this.dialog.close();
  }
  action(label,handler) {const button=element("button",label);button.type="button";button.onclick=()=>this.run(handler);this.dialog.append(button);return button;}
  async run(handler) {
    if(this.busy)return;this.busy=true;
    this.dialog.querySelectorAll("button,input").forEach(node=>node.disabled=true);
    try{
      const result=await boundary(handler);
      if(!result.ok)this.status.textContent=operationError(result);
    }
    finally{
      this.busy=false;this.dialog.querySelectorAll("button,input").forEach(node=>node.disabled=false);
      if(this.discardPending&&!this.changed&&this.dialog.open)this.dialog.close();
      this.discardPending=false;
    }
  }
  page(title) {
    this.dialog.replaceChildren(element("h2",title));
    this.status=element("p");this.status.setAttribute("role","status");this.dialog.append(this.status);
  }
  async open() {
    if(this.dialog.open || this.onOpen() === false)return;
    this.changed=false;this.page("データ削除");this.dialog.showModal();
    await this.run(async()=>{
      const {control}=await this.service.status();
      if(control.pending){this.recovery(control.pending);return;}
      if(this.cacheOnly)this.confirm(await this.service.preview({categories:["cache"],assetPaths:[]}));
      else await this.select();
    });
    if(!this.dialog.querySelector("button"))this.action("閉じる",()=>this.dialog.close());
  }
  async select() {
    this.page("削除するデータを選択");
    const fields=element("fieldset"),checks=[];this.dialog.append(fields);
    for(const option of await this.service.options()){
      this.labels.set(option.id,option.label);
      const label=element("label"),input=element("input");input.type="checkbox";input.value=option.id;
      label.append(input,document.createTextNode(option.label));fields.append(label,element("br"));checks.push(input);
    }
    this.action("全区分を選択", () => checks.forEach(input => { input.checked = true; }));
    this.action("確認へ", async () => {
      const categories = checks.filter(input => input.checked).map(input => input.value);
      this.confirm(await this.service.preview({categories, assetPaths:[]}));
    });
    this.action("ゲーム進行全体を初期化", async () => {
      this.confirm(await this.service.preview(deletionPolicy("progressResetSelection")));
    });
    this.action("取消",()=>this.dialog.close());
  }
  confirm(plan) {
    const progressReset = plan.selection?.progressReset === true;
    this.page(progressReset ? "ゲーム進行全体の初期化の確認" : "削除内容の確認");
    this.dialog.append(element("p",progressReset
      ? "所持、残高、Episode Pt、編成、クリア・既読、履歴、ロック、全開放設定、Client設定を初期化します。過去の全開放による初回報酬資格の失効は保持します。配布物と取り込んだ素材は残ります。この操作は取り消せません。"
      : "この操作は取り消せません。選択していないデータとゲームの配布物は残ります。"));
    const list=element("ul");
    for(const item of plan.summary){
      const targets=item.category==="currency"
        ? item.targets.map(({item_id,before})=>`Item #${item_id}（残高 ${before}）`).join("、")
        : item.targets.length?JSON.stringify(item.targets):"";
      list.append(element("li",`${item.label} (${item.category}): ${item.count}件 — ${item.after}${targets?" / "+targets:""}`));
    }
    for(const file of plan.files)list.append(element("li",`${file.path} (${file.size} bytes)`));
    this.dialog.append(list);
    this.action(progressReset ? "ゲーム進行全体を初期化する" : "確認したデータを削除",async()=>{
      try{this.result(await this.service.execute(plan));}
      catch(error){const {control}=await this.service.status();if(control.pending)this.recovery(control.pending);throw error;}
    });
    if (!this.cacheOnly) this.action("選び直す",()=>this.select());
    this.action("取消",()=>this.dialog.close());
  }
  recovery(journal) {
    this.page("未完了の削除があります");
    if (this.cacheOnly && journal.categories.some(category => category !== "cache")) {
      this.status.textContent = "通常キャッシュ以外の削除が未完了です。起動復旧から削除状況を確認してください。";
      this.action("閉じる", () => this.dialog.close());
      return;
    }
    if (journal.categories.some(category => RETIRED_DELETION_CATEGORIES.includes(category))) {
      this.status.textContent = "旧バージョンの素材削除記録が残っています。";
      this.action("閉じる", () => this.dialog.close());
      return;
    }
    this.dialog.append(element("p",`${journal.categories.map(category=>this.labels.get(category)??"アイテム残高").join("、")}のうち、未完了の項目だけを再試行します。`));
    this.action("未完了分を再試行",async()=>this.result(await this.service.resume(journal.id)));
    this.action("閉じる",()=>this.dialog.close());
  }
  result(result) {
    this.changed=true;this.page(result.complete?"選択したデータの削除が完了しました":"一部の削除が未完了です");
    const list=element("ul");
    for(const item of result.results){
      const detail={category:item.category,path:item.path,error:item.error};
      const status=item.ok?"完了":item.code==="LOCAL_DELETION_FILE_CHANGED"
        ? userError(item.code,"確認した後にファイルが変更されたため、削除できませんでした。",detail)
        : storageError(item,"LOCAL_DELETION_ITEM_FAILED","削除できませんでした。",detail);
      const label=this.labels.get(item.category)??"アイテム残高";
      const target=item.category==="assets"?`${label}（${item.path}）`:label;
      list.append(element("li",`${target}：${status}`));
    }
    this.dialog.append(list);
    if(!result.complete)this.action("未完了分を再試行",async()=>this.result(await this.service.resume(result.operationId)));
    this.action("閉じる",()=>this.dialog.close());
  }
  destroy(){this.button.remove();this.dialog.remove();}
}

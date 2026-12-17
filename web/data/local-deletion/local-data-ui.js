import {LocalDeletion} from "./local-deletion.js";
import {LocalDeletionUI} from "./local-deletion-ui.js";

export function installLocalDataUI(view, {stopVoice, itemBalances, prepareOwnershipReset, beforeOpen}) {
  const deletionChannel = new BroadcastChannel("reorsg-local-deletion");
  deletionChannel.onmessage = () => location.reload();
  const dictionaryChannel = new BroadcastChannel("reorsg-dictionary");
  dictionaryChannel.onmessage = ({data}) => {
    const generationId = data?.generation_id;
    if (!Number.isSafeInteger(generationId) || generationId < 1
        || generationId === view.assets.dictionaryGenerationId) return;
    stopVoice();
    view.assets.invalidateDictionaries({generation:generationId, reason:"dictionary_generation_changed"});
  };
  const deletion = new LocalDeletion(categories=>{
    stopVoice();
    if (categories.includes("cache")) view.assets.invalidateRuntimeAssets("local_cache_deleted");
    deletionChannel.postMessage({changed:true});
  },state=>{
    const balances=itemBalances(state);
    if(!balances.ok)throw new Error(balances.error);
    return balances.value;
  },prepareOwnershipReset);
  const deletionUI = new LocalDeletionUI(deletion,{onOpen:()=>{
    if (beforeOpen?.() === false) return false;
    view.cancelPointer();
  },onComplete:()=>location.reload()});
  return {
    deletionUI,
    dispose() {
      deletionChannel.close();
      dictionaryChannel.close();
      deletionUI.destroy();
    },
  };
}

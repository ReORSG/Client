import {fail, ok} from "../../shared/io.js";
import {QUEST_RUN_LOCK} from "../../data/storage/offline-store.js";

export async function acquireQuestRunLock(createStorage, name = QUEST_RUN_LOCK, signal) {
  if (typeof navigator.locks?.request !== "function")
    return {...fail("このブラウザーではQuestの排他保存を利用できません"), code:"STORAGE_LOCK_UNAVAILABLE"};
  return new Promise(resolve => {
    const options = signal ? {mode:"exclusive", signal} : {mode:"exclusive", ifAvailable:true};
    const request = Promise.resolve().then(() => navigator.locks.request(name, options,
      async lock => {
        if (!lock) {
          resolve({...fail(name === QUEST_RUN_LOCK ? "別のタブでQuestを実行中です" :
            "別の画面で所持または編成を更新しています。"), code:"STORAGE_BUSY", logContext:{storage_lock:name}});
          return;
        }
        let release;
        let held = true;
        const done = new Promise(end => { release = end; });
        let pending = 0;
        let closing = false;
        const lease = {
          async perform(work) {
            if (!held || closing) return fail("Questの実行権がありません");
            pending++;
            try { return await work(); }
            finally { pending--; if (closing && pending === 0) release(); }
          },
          release() {
            closing = true;
            if (pending === 0) release();
            return request;
          },
        };
        try {
          resolve(ok(await createStorage(lease)));
          await done;
        } finally {
          closing = true;
          if (pending === 0) release();
          await done;
          held = false;
        }
      }));
    request.catch(exception => resolve({...fail(exception.message),
      code:exception.supportCode ?? "QUEST_LEASE_ACQUIRE_FAILED", exception}));
  });
}

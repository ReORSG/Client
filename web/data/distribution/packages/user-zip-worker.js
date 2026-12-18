import init, * as core from "./distribution_decoder.js";
import {createZipReader} from "./user-zip-reader.js";

const controller = new AbortController();
const PROGRESS_INTERVAL_MS = 100;
self.addEventListener("message", async ({data}) => {
  if (data.type === "cancel") {
    controller.abort();
    return;
  }
  if (data.type !== "inspect") return;
  try {
    await init();
  } catch (error) {
    self.postMessage({type:"unavailable", error:error.message ?? String(error)});
    return;
  }
  try {
    let lastProgress = -Infinity;
    const entries = await createZipReader(core).readZipEntries(data.archive, controller.signal, (count, total) => {
      const now = performance.now();
      if (count === total || now - lastProgress >= PROGRESS_INTERVAL_MS) {
        lastProgress = now;
        self.postMessage({type:"progress", count, total});
      }
    });
    self.postMessage({type:"complete", entries});
  } catch (error) {
    self.postMessage({type:"failed", error:error.message ?? String(error), code:error.supportCode});
  }
});

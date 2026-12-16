import init, * as core from "./distribution_decoder.js";
import {createZipReader} from "./user-zip-reader.js";

const controller = new AbortController();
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
    const entries = await createZipReader(core).readZipEntries(data.archive, controller.signal);
    self.postMessage({type:"complete", entries});
  } catch (error) {
    self.postMessage({type:"failed", error:error.message ?? String(error), code:error.supportCode});
  }
});

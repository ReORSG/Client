import init from "./distribution_decoder.js";
import {extractPackage} from "./package-extraction.js";
import {openPackageStage} from "./package-stage.js";

let running = false;
let cancelled = false;
self.addEventListener("message", async ({data}) => {
  if (data?.type === "cancel") {
    cancelled = true;
    return;
  }
  if (data?.type !== "extract" || running) return;
  running = true;
  try {
    await init();
    // Some browsers cannot structured-clone OPFS handles. Open the same private
    // staging directory in the Worker using only its generated identifier.
    const stage = await openPackageStage(data.stageName);
    const archive = await (await stage.getFileHandle("archive.zip")).getFile();
    const destination = await stage.getDirectoryHandle("expanded", {create:true});
    await extractPackage(archive, data.descriptor, data.files, destination, {
      progress:detail => self.postMessage({type:"progress", ...detail}),
      checkCancelled() {
        if (cancelled) throw Object.assign(new Error("Package extraction cancelled"), {name:"AbortError"});
      },
    });
    self.postMessage({type:"complete"});
  } catch (error) {
    self.postMessage({type:"failed", stage:error?.stage ?? "expand_package", path:error?.path,
      cancelled:error?.name === "AbortError", error:String(error?.message ?? error)});
  }
});

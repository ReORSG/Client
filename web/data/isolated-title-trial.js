const TITLE_TRIAL_TIMEOUT_MS = 30_000;

export async function runIsolatedTitleTrial(url, input, assetPort, onProgress = () => {}) {
  const frame = document.createElement("iframe");
  // The Service Worker response applies the sandbox; an attribute would bypass its synthetic URL.
  frame.title = "Client Build 試験起動";
  frame.width = "640";
  frame.height = "360";
  frame.src = url;
  const channel = new MessageChannel();
  let finish;
  function deliver(event) {
    if (event.source !== frame.contentWindow || event.origin !== "null" ||
        event.data?.type !== "isolated-title-trial-ready") return;
    window.removeEventListener("message", deliver);
    try {
      frame.contentWindow?.postMessage(input, "*", [channel.port2, assetPort, input.wasm, input.title]);
    } catch {
      finish({ok:false, diagnostic:"candidate_trial_message_failed"});
    } finally {
      input.modules = null;
      input = null;
    }
  }
  let timer;
  try {
    return await new Promise(resolve => {
      finish = resolve;
      timer = setTimeout(() => resolve({ok:false, diagnostic:"candidate_startup_timeout"}), TITLE_TRIAL_TIMEOUT_MS);
      channel.port1.onmessage = event => {
        if (event.data?.type === "trial_progress") onProgress(event.data.stage);
        else resolve(event.data);
      };
      window.addEventListener("message", deliver);
      frame.addEventListener("error", () => resolve({ok:false, diagnostic:"candidate_trial_frame_failed"}), {once:true});
      document.body.append(frame);
    });
  } finally {
    clearTimeout(timer);
    window.removeEventListener("message", deliver);
    channel.port1.close();
    frame.remove();
  }
}

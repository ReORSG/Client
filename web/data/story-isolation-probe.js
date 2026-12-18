// Use the same bounded wait as the isolated save compatibility probe.
const STORY_ISOLATION_PROBE_TIMEOUT_MS = 10_000;

// This document contains only Client-owned verification code and receives no story bytes.
async function inspectIsolation(challenge) {
  const denied = async read => {
    try {
      await read();
      return false;
    } catch (error) {
      return error?.name === "SecurityError" || error?.name === "NotAllowedError";
    }
  };
  const absentOrDenied = async (get, read) => {
    try {
      const api = get();
      return !api || await denied(() => read(api));
    } catch (error) {
      return error?.name === "SecurityError" || error?.name === "NotAllowedError";
    }
  };
  const inspectIndexedDB = database => {
    if (typeof database.databases === "function") return database.databases();
    // Older browsers lack databases(). Abort before any new database can be committed.
    return new Promise((resolve, reject) => {
      const request = database.open(challenge);
      request.onupgradeneeded = () => {
        request.transaction.abort();
        resolve();
      };
      request.onsuccess = () => { request.result.close(); resolve(); };
      request.onerror = () => reject(request.error);
    });
  };

  let verified = false;
  try {
    if (self.origin === "null" && await denied(() => parent.document)) {
      const storageDenied = await Promise.all([
        denied(() => document.cookie),
        absentOrDenied(() => self.localStorage, storage => storage.getItem(challenge)),
        absentOrDenied(() => self.sessionStorage, storage => storage.getItem(challenge)),
        absentOrDenied(() => self.indexedDB, inspectIndexedDB),
        absentOrDenied(() => navigator.storage?.getDirectory && navigator.storage, storage => storage.getDirectory()),
        absentOrDenied(() => navigator.serviceWorker, worker => worker.getRegistration()),
      ]);
      if (storageDenied.every(Boolean)) {
        const violation = new Promise(resolve => {
          document.addEventListener("securitypolicyviolation", event => {
            if (event.effectiveDirective === "connect-src" && event.disposition === "enforce") resolve(true);
          });
        });
        // A data URL requires no external connection even if CSP is missing.
        const blocked = await fetch("data:text/plain,story-isolation-probe").then(() => false, () => true);
        verified = blocked && await violation;
      }
    }
  } finally {
    parent.postMessage({type:"story-isolation-probe-result", challenge, verified}, "*");
  }
}

// Verify the opaque-origin and subresource restrictions before any viewing adapter
// receives data. External navigation and the real story execution are separate checks.
export async function requireStoryIsolationPrerequisites() {
  const challenge = crypto.randomUUID();
  const frame = document.createElement("iframe");
  frame.hidden = true;
  frame.setAttribute("sandbox", "allow-scripts");
  frame.referrerPolicy = "no-referrer";
  const policy = `default-src 'none'; script-src 'nonce-${challenge}'; connect-src 'none'; base-uri 'none'; form-action 'none'`;
  frame.srcdoc = `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${policy}">
<script nonce="${challenge}">(${inspectIsolation.toString()})(${JSON.stringify(challenge)})</script>`;
  let timer;
  let receive;
  try {
    const result = await new Promise(resolve => {
      receive = event => {
        if (event.source === frame.contentWindow && event.origin === "null" &&
            event.data?.type === "story-isolation-probe-result" && event.data.challenge === challenge)
          resolve(event.data.verified === true);
      };
      window.addEventListener("message", receive);
      frame.addEventListener("error", () => resolve(false), {once:true});
      timer = setTimeout(() => resolve(false), STORY_ISOLATION_PROBE_TIMEOUT_MS);
      document.body.append(frame);
    });
    if (!result) throw Object.assign(new Error("ストーリー閲覧のブラウザー隔離を確認できません。"),
      {supportCode:"STORY_ISOLATION_UNVERIFIED"});
  } finally {
    clearTimeout(timer);
    window.removeEventListener("message", receive);
    frame.remove();
  }
}

import {boundary, fail, ok} from "../../shared/io.js";

// These are the trusted adapter's normalized outcomes, independent of the source HTML's protocol.
const COMPLETION_KINDS = new Set(["normal_end", "official_skip"]);

export function createStoryCompletionController({requestId, source, verifyNotice, current, viewerCurrent,
  commit, stop, start}) {
  let accepted = null;
  let durable = false;
  let stopped = false;
  let stopping = null;
  let invalidated = false;
  let pending = null;
  const active = () => !invalidated && current();
  const expired = () => fail("ストーリー閲覧の完了操作が更新されました。");

  const stopOnce = () => {
    if (stopped) return Promise.resolve(ok(null));
    if (stopping) return stopping;
    stopping = boundary(stop).then(result => {
      const released = result.ok ? result.value : result;
      if (released.ok) stopped = true;
      return released;
    }).finally(() => { stopping = null; });
    return stopping;
  };

  const advance = () => {
    if (!accepted || !active()) return Promise.resolve(expired());
    if (pending) return pending;
    pending = boundary(async () => {
      if (!durable) {
        if (!viewerCurrent()) return expired();
        const completed = await commit();
        if (!completed.ok) return completed;
        durable = true;
      }
      if (!active()) return expired();
      const released = await stopOnce();
      if (!released.ok) return released;
      if (!active()) return expired();
      const result = await start();
      if ((result.ok && result.value != null) || result.savedWaveIndex !== undefined) invalidated = true;
      return result;
    }).then(result => result.ok ? result.value : result).finally(() => { pending = null; });
    return pending;
  };

  return {
    get busy() { return pending !== null || stopping !== null; },
    async handleNotice(event) {
      if (accepted || !active() || !viewerCurrent() || event?.source !== source || event.origin !== "null")
        return ok(null);
      const checked = await boundary(() => verifyNotice(event.data));
      if (!checked.ok) return checked;
      const notice = checked.value;
      if (accepted || !active() || !viewerCurrent() || notice?.request_id !== requestId ||
          !COMPLETION_KINDS.has(notice.kind)) return ok(null);
      accepted = notice.kind;
      return advance();
    },
    retry:advance,
    invalidate() { invalidated = true; },
    async stopAndWait() {
      invalidated = true;
      await pending;
      return stopOnce();
    },
  };
}

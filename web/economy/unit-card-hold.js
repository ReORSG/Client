const HOLD_MS = 1_000;

export function installUnitCardHold(list, cards, select, current, {
  now = () => performance.now(), schedule = setTimeout, unschedule = clearTimeout,
} = {}) {
  const document = list.ownerDocument;
  const listeners = new AbortController();
  const options = {signal:listeners.signal, passive:true};
  let press;
  function cancel() {
    if (press) unschedule(press.timer);
    press = undefined;
  }
  function onCard(operation) {
    return current() && operation.card.isConnected &&
      operation.card.contains(document.elementFromPoint(operation.x, operation.y));
  }
  function confirm(operation, time) {
    if (press !== operation) return;
    if (!onCard(operation)) {
      cancel();
      return;
    }
    // Remaining hold duration = required duration − elapsed monotonic time.
    const remaining = HOLD_MS - (time - operation.startedAt);
    if (remaining > 0) {
      operation.timer = schedule(() => confirm(operation, now()), Math.ceil(remaining));
      return;
    }
    cancel();
    select(cards.get(operation.card));
  }
  list.addEventListener("pointerdown", event => {
    if (event.pointerType !== "touch" || event.button !== 0 || press || !current()) return;
    const card = event.target.closest?.("button");
    if (!cards.has(card)) return;
    const operation = {card,id:event.pointerId,startedAt:event.timeStamp,x:event.clientX,y:event.clientY};
    press = operation;
    confirm(operation, now());
  }, options);
  list.addEventListener("pointermove", event => {
    if (press?.id !== event.pointerId) return;
    for (const sample of [...(event.getCoalescedEvents?.() ?? []), event]) {
      press.x = sample.clientX;
      press.y = sample.clientY;
      if (!onCard(press)) { cancel(); break; }
    }
  }, options);
  list.addEventListener("pointerup", event => {
    if (press?.id !== event.pointerId) return;
    const operation = press;
    operation.x = event.clientX;
    operation.y = event.clientY;
    if (event.timeStamp - operation.startedAt >= HOLD_MS) confirm(operation, event.timeStamp);
    cancel();
  }, options);
  for (const name of ["pointercancel", "lostpointercapture", "pointerleave"]) {
    list.addEventListener(name, event => { if (press?.id === event.pointerId) cancel(); }, options);
  }
  list.addEventListener("scroll", cancel, options);
  document.addEventListener("visibilitychange", () => { if (document.hidden) cancel(); }, options);
  list.addEventListener("contextmenu", event => {
    if (cards.has(event.target.closest?.("button"))) event.preventDefault();
  }, {signal:listeners.signal});
  return () => { cancel(); listeners.abort(); };
}

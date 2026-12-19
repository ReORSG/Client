import {boundary, ok} from "../shared/io.js";
import {portraitRect} from "../graphics/scene-geometry.js";
import {installUnitCardHold} from "./unit-card-hold.js";

export function characterLists(gameAssets, showError, current, renderOwnedIcons = null) {
  let session;
  const requests = new WeakMap();
  const observers = new WeakMap();
  const disposeHolds = new WeakMap();
  function cancelHolds(list) {
    disposeHolds.get(list)?.();
    disposeHolds.delete(list);
  }
  function isCurrent(active) {
    const source = gameAssets();
    return current() && session === active && source === active.source &&
      source.questCatalogRevision === active.revision && source.hasVerifiedCharacterMaster === active.hasMaster;
  }
  function reset() {
    if (session?.imageUrl) URL.revokeObjectURL(session.imageUrl);
    session = null;
  }
  function display(list, records, labels = null, imageUrl = null, select = null, readCard = null) {
    const scrollTop = list.scrollTop;
    cancelHolds(list);
    const cards = new Map();
    observers.get(list)?.disconnect();
    observers.delete(list);
    const matches = new Map();
    const observer = readCard && typeof IntersectionObserver === "function" ? new IntersectionObserver(entries => {
      for (const {target, isIntersecting} of entries) {
        const thumbnail = matches.get(target);
        if (!thumbnail) continue;
        const {characterId, frame, fallback} = thumbnail;
        if (!isIntersecting) {
          thumbnail.icons?.replaceChildren();
          thumbnail.pending = null;
          thumbnail.card?.remove();
          thumbnail.card = null;
          if (fallback) fallback.hidden = false;
          continue;
        }
        if (thumbnail.pending || thumbnail.card) continue;
        if (thumbnail.icons) {
          thumbnail.icons.replaceChildren();
          renderOwnedIcons(thumbnail.icons, characterId);
        }
        const ticket = Symbol();
        thumbnail.pending = ticket;
        void boundary(() => readCard(characterId)).then(result => {
          const image = result.ok ? result.value : null;
          if (!image) return;
          try {
            if (!current() || observers.get(list) !== observer || !target.isConnected || thumbnail.pending !== ticket) return;
            const card = frame.ownerDocument.createElement("canvas");
            card.width = card.height = 40;
            card.className = "owned-unit-thumbnail";
            card.setAttribute("aria-hidden", "true");
            const context = card.getContext("2d");
            const rectangle = portraitRect(image, card.width);
            if (!context || !rectangle.ok) return;
            context.drawImage(image, ...rectangle.value);
            thumbnail.card = card;
            frame.append(card);
            if (fallback) fallback.hidden = true;
          } finally {
            image.close?.();
          }
        }).catch(error => {
          if (current() && observers.get(list) === observer)
            showError(error.message, "キャラクター画像を表示できませんでした。", "CHARACTER_IMAGE_DISPLAY_FAILED");
        }).finally(() => {
          if (thumbnail.pending === ticket) thumbnail.pending = null;
        });
      }
    }, {root:list}) : null;
    list.replaceChildren(...records.map(({character_id, owned_instance_id, level, limit_break, display_value}) => {
      const item = document.createElement("li");
      const target = select ? document.createElement("button") : item;
      if (select) {
        target.type = "button";
        cards.set(target, {owned_instance_id, character_id});
        item.append(target);
      }
      const frame = observer ? document.createElement("span") : target;
      if (observer) {
        frame.className = "owned-unit-thumbnail-frame";
        target.append(frame);
      }
      let fallback;
      if (imageUrl) {
        const image = document.createElement("img");
        image.src = imageUrl;
        image.alt = "";
        image.width = image.height = 40;
        image.loading = "lazy";
        frame.append(image);
        fallback = image;
      }
      if (observer) {
        const icons = select && renderOwnedIcons ? document.createElement("span") : null;
        if (icons) target.append(icons);
        matches.set(item, {characterId:character_id, frame, fallback, icons, card:null, pending:null});
      }
      const label = labels?.get(character_id);
      if (select) {
        const name = label?.name ?? `Character ID ${character_id}`;
        target.append(display_value === undefined ? name : String(display_value ?? "—"));
        target.setAttribute("aria-label", name);
      } else {
        target.append(`${label?.label ?? `Character ID ${character_id}`}${labels && !label ? "（Master未収録）" : ""}・所持個体 ${owned_instance_id}`);
        if (level !== undefined && limit_break !== undefined) target.append(`・Lv ${level}・限界突破 ${limit_break}`);
      }
      return item;
    }));
    list.scrollTop = scrollTop;
    if (cards.size > 0) {
      disposeHolds.set(list, installUnitCardHold(list, cards, selection => {
        void boundary(() => select(selection)).then(result => {
          if (!result.ok && current())
            showError(result.error, "キャラクター詳細を開けませんでした。", "UNIT_DETAIL_OPEN_FAILED");
        });
      }, current));
    }
    if (observer) {
      observers.set(list, observer);
      for (const item of matches.keys()) observer.observe(item);
    }
  }
  async function presentation(active) {
    const [names, image] = await Promise.all([
      active.hasMaster ? boundary(() => active.source.characterChoices()) : ok(null),
      boundary(() => active.source.readCharacterFallbackImage()),
    ]);
    const result = image.ok ? image.value : image;
    const bitmap = result.ok ? result.value : null;
    let imageUrl = null;
    try {
      if (!isCurrent(active)) return null;
      if (!names.ok) showError(names.error, "キャラクター名を読み込めませんでした。", "CHARACTER_NAME_READ_FAILED");
      if (!result.ok) showError(result.error, "キャラクター画像を読み込めませんでした。", "CHARACTER_FALLBACK_LOAD_FAILED");
      if (bitmap) {
        const thumbnail = await boundary(async () => {
          const canvas = document.createElement("canvas");
          canvas.width = canvas.height = 40;
          const rectangle = portraitRect(bitmap, canvas.width);
          if (!rectangle.ok) throw new Error(rectangle.error);
          canvas.getContext("2d").drawImage(bitmap, ...rectangle.value);
          const blob = await new Promise(resolve => canvas.toBlob(resolve));
          if (!blob) throw new Error("キャラクター画像を生成できませんでした。");
          return isCurrent(active) ? URL.createObjectURL(blob) : null;
        });
        if (thumbnail.ok) {
          if (isCurrent(active)) active.imageUrl = imageUrl = thumbnail.value;
          else if (thumbnail.value) URL.revokeObjectURL(thumbnail.value);
        }
        else if (isCurrent(active)) showError(thumbnail.error, "キャラクター画像を表示できませんでした。", "CHARACTER_FALLBACK_LOAD_FAILED");
      }
      return {labels:names.ok && names.value ? new Map(names.value.map(entry => [entry.character_id, entry])) : null, imageUrl};
    } finally { bitmap?.close(); }
  }
  return {
    clear(list) {
      cancelHolds(list);
      requests.delete(list);
      observers.get(list)?.disconnect();
      observers.delete(list);
      list.replaceChildren();
    },
    render(list, records, select = null, readCard = null) {
      const request = Symbol();
      requests.set(list, request);
      display(list, records, null, null, select);
      if (!records.length) return;
      const source = gameAssets();
      const revision = source.questCatalogRevision;
      const hasMaster = source.hasVerifiedCharacterMaster;
      if (session && (session.source !== source || session.revision !== revision || session.hasMaster !== hasMaster)) reset();
      const active = session ??= {source, revision, hasMaster};
      active.ready ??= presentation(active);
      void active.ready.then(result => {
        if (result && isCurrent(active) && requests.get(list) === request)
          display(list, records, result.labels, result.imageUrl, select, readCard);
      }).catch(error => {
        if (isCurrent(active)) showError(error.message, "キャラクター画像を表示できませんでした。", "CHARACTER_FALLBACK_LOAD_FAILED");
      });
    },
    reset,
  };
}

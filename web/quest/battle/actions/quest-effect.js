import {boundary, fail, ok} from "../../../shared/io.js";
import {reportError} from "../../../shared/error-log.js";

function missingMovement(error) {
  if (error?.supportCode?.startsWith("ASSET_DICTIONARY_")) return false;
  return ["NotFoundError", "MissingMovementError"].includes(error?.name)
    || error?.cause?.name === "NotFoundError";
}

function missingEffect(failure) {
  if (failure.code?.startsWith("ASSET_DICTIONARY_")) return false;
  return failure.kind === "missing" || missingMovement(failure.exception ?? failure);
}

async function loadResolvedNormalEffect(name, load, current) {
  const loaded = await boundary(() => load(name));
  const effect = loaded.ok ? loaded.value : null;
  if (!current()) {
    effect?.dispose();
    return fail("Questの演出先が更新されました。");
  }
  if (loaded.code === "QUEST_PREPARED_EFFECT_UNPLANNED" || loaded.code?.startsWith("ASSET_DICTIONARY_"))
    return loaded;
  const checked = effect ? await boundary(() => {
    if (typeof effect.hitTiming !== "function") throw new Error("攻撃エフェクトのアーマチュアが必要です。");
    return effect.hitTiming();
  }) : loaded;
  if (!checked.ok) {
    effect?.dispose();
    if (!missingMovement(checked.exception)) {
      reportError("QUEST_ATTACK_EFFECT_FAILED", {
        component:"quest", operation:"prepare_normal_effect", exception:checked.exception,
        detail:{effect:name, diagnostic:checked.error},
      });
    }
    return ok(null);
  }
  return ok(effect ? {effect, timing:checked.value} : null);
}

export async function startNormalEffect({selection, load, start, current}) {
  if (!selection.ok) return selection;
  if (selection.value.reuse) return fail("再利用する攻撃エフェクトが指定されていません。");
  for (const name of new Set([selection.value.effect, selection.value.fallback])) {
    if (!current()) return fail("Questの演出先が更新されました。");
    const prepared = await loadResolvedNormalEffect(name, load, current);
    if (!prepared.ok) return prepared;
    if (!prepared.value) continue;
    const {effect, timing} = prepared.value;
    let started = false;
    try {
      if (!current()) return fail("Questの演出先が更新されました。");
      const attempt = await boundary(() => start(effect, name, current));
      const result = attempt.ok ? attempt.value : attempt;
      if (!result.ok) {
        if (missingEffect(result)) continue;
        return result;
      }
      started = true;
      return ok({attackEffect:{effect:name,timing}});
    } finally {
      if (!started) effect.dispose();
    }
  }
  return {...fail("攻撃エフェクトがありません。"), kind:"missing"};
}

export async function prepareQuestEffect(prepare, fallback) {
  const missing = () => ({ok:true, value:fallback, effectMissing:true});
  try {
    const result = await prepare();
    return result?.ok === false && missingEffect(result)
      ? missing() : result;
  } catch (error) {
    if (missingMovement(error)) return missing();
    throw error;
  }
}

export async function prepareQuestNormalEffects(wave, {gameAssets, assets, current, signal, plan}) {
  const stale = () => fail("クエストの攻撃エフェクト準備が失効しました。");
  if (!current()) return stale();
  const effectsPlan = plan ? ok(plan.effects) : gameAssets.questNormalEffects(wave);
  if (!effectsPlan.ok) return effectsPlan;
  const {primary, fallback} = effectsPlan.value;
  const effects = new Map();
  const references = new Map();
  const dispose = (release = () => {}) => {
    for (const prepared of effects.values()) {
      if (!prepared) continue;
      const {effect} = prepared;
      for (const image of effect.images) release(image);
      effect.dispose();
    }
    effects.clear();
    references.clear();
  };
  const load = async name => {
    if (!current()) return stale();
    const reads = assets.trackAssetReads?.(signal);
    let result;
    try {
      result = await loadResolvedNormalEffect(name, candidate =>
        assets.attackEffect(candidate, {signal:reads?.signal ?? signal}), current);
    } finally { reads?.finish(); }
    if (!result.ok) return result;
    effects.set(name, result.value);
    if (reads) references.set(name, {paths:reads.paths, current:true});
    if (!current()) return stale();
    return ok(null);
  };
  let ready = false;
  try {
    for (const name of primary) {
      const loaded = await load(name);
      if (!loaded.ok) return loaded;
    }
    if (primary.length && !effects.has(fallback)) {
      const loaded = await load(fallback);
      if (!loaded.ok) return loaded;
    }
    ready = true;
    return ok({
      borrow(name) {
        if (!effects.has(name)) throw Object.assign(new Error("準備済みの攻撃エフェクトに含まれていません: " + name),
          {supportCode:"QUEST_PREPARED_EFFECT_UNPLANNED"});
        const prepared = effects.get(name);
        if (!prepared) return null;
        const reference = references.get(name);
        return {...prepared.effect, evaluate(seconds) {
          const frame = prepared.effect.evaluate(seconds);
          return reference?.current === false ? {...frame, nodes:[]} : frame;
        }, hitTiming:() => prepared.timing, images:[], dispose() {}};
      },
      invalidate(path) {
        for (const reference of references.values()) {
          if (reference.paths.has(path)) reference.current = false;
        }
      },
      dispose,
    });
  } finally {
    if (!ready) dispose();
  }
}

export async function prepareNormalEffect(prepare, type) {
  const prepared = await prepareQuestEffect(prepare, {type, attackEffect:{effect:null}});
  if (!prepared?.ok || typeof prepared.value?.hitTiming !== "function") return prepared;
  return {...prepared,value:{type,...prepared.value.hitTiming()}};
}

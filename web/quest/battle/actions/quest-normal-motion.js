import {boundary, ok} from "../../../shared/io.js";
import {prepareNormalEffect} from "./quest-effect.js";

const movements = new Set(["attack_in", "attack", "attack2", "attack_out", "landing"]);

function value(result) {
  if (!result.ok) throw new Error(result.error);
  return result.value;
}

export async function presentNormalMotion(presentation, visuals, actor, options, {
  nextFrame, canContinue, secondStage, afterAttackStart, signal, reaction,
}) {
  const presented = await boundary(async () => {
    signal.throwIfAborted();
    const id = actor.instance_id;
    const request = value(reaction
      ? presentation.startReactionAttack(id, options, reaction)
      : presentation.startNormalAttack(id, options));
    let playing = null;
    for (;;) {
      signal.throwIfAborted();
      const phase = value(presentation.characterMotionPhase(id));
      if (phase === "complete" || phase === "wait") return;
      if (phase === null) throw new Error("通常攻撃の演出が終了しました。");
      if ((phase === "await_attack" || phase === "await_return") && canContinue(phase)) {
        value(presentation.continueAttack(id, request));
        continue;
      }
      if (movements.has(phase) && playing !== phase) {
        const movement = {id, request, name:phase};
        const attacking = phase === "attack" || phase === "attack2";
        let struck;
        if (attacking) {
          struck = await secondStage(movement);
          if (struck?.ok === false) value(struck);
          signal.throwIfAborted();
        }
        if (value(await visuals.playMovement(movement)) === false)
          throw new Error("通常攻撃の描画先が更新されました。");
        playing = phase;
        if (attacking && afterAttackStart) {
          signal.throwIfAborted();
          await afterAttackStart(struck);
        }
      }
      await nextFrame(signal);
    }
  });
  return presented.ok ? ok(null) : presented;
}

export function presentNormalAction(presentation, visuals, actor, plan, applyHit, options, {
  nextFrame, canContinue, prepareEffect, prepareReaction, onConfirmedHits, signal,
}) {
  return presentNormalMotion(presentation, visuals, actor, options, {
    nextFrame, canContinue, signal,
    async secondStage(movement) {
      const timing = value(await prepareNormalEffect(() => prepareEffect(movement, plan), options.type));
      await nextFrame(signal);
      signal.throwIfAborted();
      return value(presentation.applyPreparedNormalHits(plan, applyHit, timing));
    },
    async afterAttackStart(hits) {
      for (const {hit} of hits) {
        for (const kind of ["pursuit", "counter"]) {
          if (!hit[kind]) continue;
          const knockoutCounter = kind === "counter" && hit.knocked_out &&
            hit.counter.attacker_instance === hit.target_instance;
          try {
            await presentReaction(presentation, visuals, hit[kind], kind, {nextFrame, prepareReaction, signal});
          } finally {
            if (knockoutCounter) value(presentation.releaseKnockoutCounter(hit.counter.attacker_instance));
          }
        }
      }
      onConfirmedHits?.(hits);
    },
  });
}

async function presentReaction(presentation, visuals, hit, kind, {nextFrame, prepareReaction, signal}) {
  signal.throwIfAborted();
  const actor = visuals.actor(hit.attacker_instance);
  if (!actor || !prepareReaction) throw new Error("確定した反撃・追撃の表示を準備できません。");
  const plan = {cover_instance_id:null, targets:[{...hit, original_target_instance:hit.target_instance}]};
  const selection = {kind, trayType:0};
  const adapter = value(await prepareReaction(actor, plan, selection));
  const options = {...adapter.options, trayType:selection.trayType};
  value(await presentNormalMotion(presentation, visuals, actor, options, {
    nextFrame, signal, reaction:kind, canContinue:adapter.canContinue,
    async secondStage(movement) {
      const timing = value(await prepareNormalEffect(() => adapter.prepareEffect(movement), options.type));
      signal.throwIfAborted();
      return presentation.scheduleReactionHit(movement, timing, hit);
    },
  }));
}

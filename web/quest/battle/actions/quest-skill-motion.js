import {fail} from "../../../shared/io.js";
import {prepareQuestEffect} from "./quest-effect.js";

export async function presentQuestSkill(skill, {prepareEffect, scheduleHits, finish, current, waitForForeground}) {
  if (!current()) return fail("Questの演出先が更新されました。");
  const prepared = await prepareQuestEffect(() => prepareEffect(skill), []);
  if (!prepared.ok) return prepared;
  if (!current()) return fail("Questの演出先が更新されました。");
  if (waitForForeground) await waitForForeground();
  if (!current()) return fail("Questの演出先が更新されました。");
  const effect = Array.isArray(prepared.value?.hitMovements) ? prepared.value : null;
  if (skill.hits.length) {
    const scheduled = scheduleHits(skill, effect?.hitMovements ?? prepared.value);
    if (!scheduled.ok) return scheduled;
  }
  if (!current()) return fail("Questの演出先が更新されました。");
  const finished = await finish(skill, {effectMissing:prepared.effectMissing === true, effect, current});
  return current() ? finished : fail("Questの演出先が更新されました。");
}

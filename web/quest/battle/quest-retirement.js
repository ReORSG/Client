import {boundary, fail, ok} from "../../shared/io.js";

export function prepareQuestRetirement(pendingByWave, wave, finalWave) {
  let pending = pendingByWave.get(wave);
  if (!pending) {
    const retired = JSON.parse(wave.retire_remaining_objects(finalWave));
    if (!retired.ok || retired.value.length === 0) return retired;
    pending = {finalWave, objects:retired.value};
    pendingByWave.set(wave, pending);
  }
  if (pending.finalWave !== finalWave) return fail("Questの終了種別が一致しません。");
  return ok([...pending.objects]);
}

export async function presentQuestRetirement(pendingByWave, wave, finalWave, present) {
  const retired = prepareQuestRetirement(pendingByWave, wave, finalWave);
  if (!retired.ok || retired.value.length === 0) return retired;
  if (typeof present !== "function") return fail("Questの退場表示を完了できませんでした。");
  const presented = await boundary(() => present(retired.value));
  if (presented.ok && presented.value?.ok === false) return presented.value;
  if (presented.ok) pendingByWave.delete(wave);
  return presented;
}

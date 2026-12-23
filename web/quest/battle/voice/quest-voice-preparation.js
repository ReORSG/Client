import {reportError} from "../../../shared/error-log.js";
import {boundary, fail, ok} from "../../../shared/io.js";

function voiceFailureStage(error, code) {
  if (code === "VOICE_REFERENCE_MISSING") return "voice_reference_missing";
  if (code?.startsWith("ASSET_DICTIONARY_") || code === "VOICE_DICTIONARY_INVALID")
    return "voice_dictionary_unavailable";
  return error?.name === "NotFoundError" || error?.cause?.name === "NotFoundError"
    ? "voice_asset_missing" : "voice_decode_failed";
}

export async function prepareQuestVoices(wave, {gameAssets, assets, current, signal, plan}) {
  const stale = () => fail("クエストの音声準備が失効しました。");
  if (!current()) return stale();
  const planned = plan ? ok(plan.voices) : gameAssets.questVoiceReferences(wave);
  if (!planned.ok) return planned;
  const voices = new Map();
  const dispose = () => {
    for (const resource of voices.values()) resource?.dispose();
    voices.clear();
  };
  let prepared = false;
  try {
    for (const reference of planned.value) {
      if (!current()) return stale();
      const decoded = await boundary(() => assets.voice(reference, {persistKey:false, signal}));
      voices.set(reference, decoded.ok ? decoded.value : null);
      if (!current()) return stale();
      if (!decoded.ok) {
        const {code, exception} = decoded;
        reportError(code ?? "QUEST_VOICE_FAILED", {
          component:"quest", operation:"prepare_voice", exception,
          detail:{quest_id:plan?.questId ?? wave.quest_id(), voice_reference:reference, diagnostic:voiceFailureStage(exception, code)},
        });
      }
    }
    prepared = true;
    return ok({voices, dispose});
  } finally {
    if (!prepared) dispose();
  }
}

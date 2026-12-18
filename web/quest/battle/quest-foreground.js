export function installQuestForeground(runtime, audio, {showError, renderer, verifyCurrent, discardUnconfirmed}) {
  const lifecycle = new AbortController();
  let foregroundSerial = 0;
  let pagePresent = true;
  let wasBackground = document.hidden;

  async function foreground(visible) {
    const serial = ++foregroundSerial;
    if (!visible) wasBackground = true;
    else if (wasBackground) {
      wasBackground = false;
      discardUnconfirmed?.();
    }
    if (visible && verifyCurrent) {
      runtime.gameAssets.setQuestForeground(false);
      runtime.questPresentation.setForeground(false);
      runtime.questVoice.setForeground(false);
      try {
        visible = await verifyCurrent();
      } catch (error) {
        visible = false;
        if (!lifecycle.signal.aborted && serial === foregroundSerial)
          showError(error, "保存状態を確認できませんでした。起動を再試行してください。", "STARTUP_SAVE_READ_FAILED");
      }
      if (lifecycle.signal.aborted || serial !== foregroundSerial) return;
    }
    const value = visible && !renderer?.lost;
    runtime.gameAssets.setQuestForeground(value);
    runtime.questPresentation.setForeground(value);
    if (!value) {
      runtime.cancelQuestInput();
      runtime.questVoice.setForeground(false);
    }
    try {
      await audio.setForeground(visible);
    } catch (error) {
      if (!lifecycle.signal.aborted && serial === foregroundSerial)
        showError(error, "音声を再生できませんでした。", "AUDIO_PLAYBACK_FAILED");
    }
    if (!lifecycle.signal.aborted && serial === foregroundSerial) runtime.questVoice.setForeground(value);
  }

  const {signal} = lifecycle;
  const update = () => foreground(pagePresent && !document.hidden);
  document.addEventListener("visibilitychange", update, {signal});
  renderer?.canvas.addEventListener("webglcontextlost", update, {signal});
  renderer?.canvas.addEventListener("webglcontextrestored", update, {signal});
  window.addEventListener("pagehide", () => {
    pagePresent = false;
    foreground(false);
  }, {signal});
  window.addEventListener("pageshow", () => {
    pagePresent = true;
    foreground(!document.hidden);
  }, {signal});
  void foreground(!document.hidden);
  return () => lifecycle.abort();
}

export class QuestClock {
  #wave = null;
  #foreground = true;

  get wave() { return this.#wave; }
  get foreground() { return this.#foreground; }

  attach(wave) {
    wave.set_clock_foreground(this.#foreground);
    this.#wave = wave;
  }
  detach(wave = this.#wave) {
    if (this.#wave === wave) this.#wave = null;
  }
  setForeground(value) {
    if (this.#foreground === value) return;
    this.#foreground = value;
    this.reset();
  }
  reset() { this.#wave?.set_clock_foreground(this.#foreground); }
  tick(now) { this.#wave?.tick_clock(now); }
  changeOption(option, now) {
    const wave = this.#wave;
    if (!wave || !this.#foreground) return;
    if (option === "auto") {
      wave.toggle_battle_auto();
    } else if (option === "speed") {
      wave.cycle_battle_speed_at(now);
    }
  }
}

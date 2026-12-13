class MonitorEffects extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [{ name: "mix", defaultValue: 0, minValue: 0, maxValue: 1, automationRate: "k-rate" }];
  }

  constructor({ processorOptions: { channels } }) {
    super();
    this.window = 2 * Math.round(sampleRate * 0.02);
    this.halfWindow = this.window / 2;
    this.mask = 2 ** Math.ceil(Math.log2(this.window + 2)) - 1;
    this.envelope = Float32Array.from({ length: this.window },
      (_, i) => 0.5 - 0.5 * Math.cos(2 * Math.PI * i / this.window));
    this.filters = [220, 329.63, 440].map((frequency) => {
      const angle = 2 * Math.PI * frequency / sampleRate;
      const alpha = Math.sin(angle) / 24;
      return [alpha / (1 + alpha), -2 * Math.cos(angle) / (1 + alpha), (1 - alpha) / (1 + alpha)];
    });
    this.channels = Array.from({ length: channels }, () => ({
      delay: new Float32Array(this.mask + 1),
      state: new Float32Array(this.filters.length * 2),
    }));
    this.position = 0;
    this.phase = 0;
    this.active = false;
  }

  process([input], [output], { mix: [mix] }) {
    if (!mix) {
      if (this.active) {
        for (const { delay, state } of this.channels) {
          delay.fill(0);
          state.fill(0);
        }
        this.active = false;
      }
      for (let channel = 0; channel < output.length; channel++) {
        if (input[channel]) output[channel].set(input[channel]);
      }
      return true;
    }

    this.active = true;
    let position = this.position;
    let phase = this.phase;
    for (let i = 0; i < output[0].length; i++) {
      const other = (phase + this.halfWindow) % this.window;
      const firstTap = (position - this.window + phase - 1) & this.mask;
      const secondTap = (position - this.window + other - 1) & this.mask;
      const weight = this.envelope[phase];
      for (let channel = 0; channel < output.length; channel++) {
        const dry = input[channel]?.[i] ?? 0;
        const { delay, state } = this.channels[channel];
        delay[position] = dry;
        // Two crossfaded taps each read at twice the input speed.
        const octave = weight * delay[firstTap] + (1 - weight) * delay[secondTap];
        let resonance = 0;
        for (let band = 0; band < this.filters.length; band++) {
          const [b0, a1, a2] = this.filters[band];
          const index = band * 2;
          const value = b0 * dry + state[index];
          state[index] = state[index + 1] - a1 * value;
          state[index + 1] = -b0 * dry - a2 * value;
          resonance += value;
        }
        const processed = 0.6 * dry + 0.28 * octave + 0.24 * resonance;
        const limited = Math.max(-1, Math.min(1, processed));
        output[channel][i] = dry + mix * (limited - dry);
      }
      position = (position + 1) & this.mask;
      if (++phase === this.window) phase = 0;
    }
    this.position = position;
    this.phase = phase;
    return true;
  }
}

registerProcessor("monitor-effects", MonitorEffects);

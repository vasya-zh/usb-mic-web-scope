import { layout, clamp } from "./resonator-notes.js?v=1";

const ramp = Math.round(sampleRate * 0.025);

function bandpass(hz, q) {
  const angle = 2 * Math.PI * hz / sampleRate;
  const alpha = Math.sin(angle) / (2 * q);
  const a = 1 + alpha;
  return new Filter(alpha / a, -2 * Math.cos(angle) / a, (1 - alpha) / a);
}

function octaveBand(low, high) {
  const lo = Math.tan(Math.PI * low / sampleRate);
  const hi = Math.tan(Math.PI * Math.min(high, sampleRate * 0.49999) / sampleRate);
  const width = hi - lo, center2 = lo * hi;
  const a = 1 + width + center2;
  return new Filter(width / a, 2 * (center2 - 1) / a, (1 - width + center2) / a);
}

class Filter {
  constructor(b, a1, a2) {
    Object.assign(this, { b, a1, a2, z1: 0, z2: 0 });
  }

  tick(x) {
    const y = this.b * x + this.z1;
    this.z1 = this.z2 - this.a1 * y;
    this.z2 = -this.b * x - this.a2 * y;
    return y;
  }
}

function resonators(centers, q) {
  const filters = centers.map((hz) => bandpass(hz, q));
  const gain = Math.min(1, 2 / Math.sqrt(filters.length));
  return (x) => {
    let y = 0;
    for (let i = 0; i < filters.length; i++) y += filters[i].tick(x);
    return y * gain;
  };
}

function vocoder({ bands, voices }, { attack, release }) {
  const filters = bands.map(([lo, hi]) => octaveBand(lo, hi));
  const rise = 1 - Math.exp(-1000 / (attack * sampleRate));
  const fall = 1 - Math.exp(-1000 / (release * sampleRate));
  const size = 2048;
  const table = new Float32Array(size + 1);
  for (let i = 0; i <= size; i++) table[i] = Math.sin(2 * Math.PI * i / size);
  const steps = voices.map((hz) => hz * size / sampleRate);
  const envelopes = new Float64Array(voices.length);
  const phases = new Float64Array(voices.length);
  const gain = 2 / Math.sqrt(voices.length);
  return (x) => {
    let y = 0;
    for (let i = 0; i < filters.length; i++) {
      const value = Math.abs(filters[i].tick(x));
      const envelope = envelopes[i];
      envelopes[i] = envelope + (value - envelope) * (value > envelope ? rise : fall);
      let phase = phases[i] + steps[i];
      if (phase >= size) phase -= size;
      phases[i] = phase;
      const j = phase | 0;
      y += envelopes[i] * (table[j] + (phase - j) * (table[j + 1] - table[j]));
    }
    return y * gain;
  };
}

function pitchDown(octave) {
  const ratio = 2 ** -octave;
  const length = Math.round(sampleRate * 0.048);
  const size = 2 ** Math.ceil(Math.log2(length * 2 + 8));
  const ring = new Float32Array(size);
  const mask = size - 1;
  let write = 0, phase = 0;
  function read(delay) {
    const index = write - delay;
    const floor = Math.floor(index);
    const a = ring[floor & mask];
    return a + (index - floor) * (ring[(floor + 1) & mask] - a);
  }
  return (value) => {
    ring[write] = value;
    const second = phase < 0.5 ? phase + 0.5 : phase - 0.5;
    const weight = 1 - Math.abs(phase * 2 - 1);
    const y = weight * read(2 + phase * length) + (1 - weight) * read(2 + second * length);
    write = (write + 1) & mask;
    phase += (1 - ratio) / length;
    if (phase >= 1) phase -= 1;
    return y;
  };
}

function fold({ bands, centers, range }, { balance, q }) {
  const filters = bands.map(([lo, hi]) => octaveBand(lo, hi));
  const prefilters = bands.map(([lo, hi]) => octaveBand(lo, hi));
  const shifts = bands.map((_, i) => i ? pitchDown(i) : null);
  const weights = bands.map((_, i) => Math.exp(balance * i / Math.max(1, bands.length - 1) * 2));
  const gain = 1 / Math.sqrt(weights.reduce((sum, weight) => sum + weight * weight, 0));
  const target = octaveBand(...range);
  const postfilter = octaveBand(...range);
  const ring = centers.length ? resonators(centers, q) : null;
  return (x) => {
    let y = filters[0].tick(prefilters[0].tick(x)) * weights[0];
    for (let i = 1; i < filters.length; i++) y += weights[i] * shifts[i](filters[i].tick(prefilters[i].tick(x)));
    y = postfilter.tick(target.tick(y * gain));
    return ring ? y * 0.45 + ring(y) * 0.75 : y;
  };
}

function processor(mode, params) {
  const spec = layout(mode, params, sampleRate);
  if (mode === "fold") return fold(spec, params);
  if (mode === "vocoder") return vocoder(spec, params);
  return resonators(spec.centers, clamp(params.q, 0.5, 80));
}

class ResonatorLab extends AudioWorkletProcessor {
  constructor({ processorOptions }) {
    super();
    this.current = processor(processorOptions.mode, processorOptions.params);
    this.remaining = 0;
    this.port.onmessage = ({ data }) => {
      this.pending = processor(data.mode, data.params);
      if (!this.remaining) this.transition();
    };
  }

  transition() {
    this.next = this.pending;
    this.pending = null;
    this.remaining = this.next ? ramp : 0;
  }

  process(inputs, outputs) {
    const input = inputs[0][0];
    const output = outputs[0][0];
    for (let i = 0; i < output.length; i++) {
      // A tiny alternating offset avoids subnormal IIR state on silent input.
      const x = (input?.[i] ?? 0) + (i & 1 ? 1e-20 : -1e-20);
      let y = this.current(x);
      if (this.remaining) {
        y += (this.next(x) - y) * (1 - this.remaining / ramp);
        if (!--this.remaining) {
          this.current = this.next;
          this.transition();
        }
      }
      output[i] = y;
    }
    return true;
  }
}

registerProcessor("resonator-lab", ResonatorLab);

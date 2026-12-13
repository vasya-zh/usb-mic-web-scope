export const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
export const notes = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
export const scales = {
  Major: [0, 2, 4, 5, 7, 9, 11],
  Minor: [0, 2, 3, 5, 7, 8, 10],
  Maj7: [0, 4, 7, 11],
  Min7: [0, 3, 7, 10],
  Pentatonic: [0, 2, 4, 7, 9],
  Dorian: [0, 2, 3, 5, 7, 9, 10],
  Chromatic: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
};
const noteHz = (midi) => 440 * 2 ** ((midi - 69) / 12);
const midiHz = (hz) => 69 + 12 * Math.log2(hz / 440);

function musical(root, scale, low, high) {
  const frequencies = [];
  for (let n = Math.ceil(midiHz(low)); n <= Math.floor(midiHz(high)); n++) {
    if (scales[scale].includes(((n - root) % 12 + 12) % 12)) frequencies.push(noteHz(n));
  }
  return frequencies;
}

export function customShift(log, low, high, max, shift) {
  if (log) return shift < 0 ? (low / 20) ** shift : (max / high) ** shift;
  return shift * (shift < 0 ? low - 20 : max - high);
}

export function layout(mode, p, rate) {
  const max = rate * 0.495;
  const low = clamp(p.low, 20, max - 10);
  const high = clamp(p.high, low + 10, max);
  if (mode === "musical") {
    const candidates = musical(p.root, p.scale, low, high);
    if (!candidates.length) return { centers: [Math.sqrt(low * high)] };
    const count = Math.min(p.count, candidates.length);
    return { centers: Array.from({ length: count }, (_, i) =>
      candidates[Math.round(i * (candidates.length - 1) / Math.max(1, count - 1))]) };
  }
  if (mode === "custom") {
    const log = p.distribution === "Log";
    const move = customShift(log, low, high, max, p.shift / 100);
    return { centers: Array.from({ length: p.count }, (_, i) => {
      const part = i / (p.count - 1);
      return log ? low * (high / low) ** part * move : low + part * (high - low) + move;
    }), move };
  }
  if (mode === "fold") {
    const base = Number(p.target);
    const range = [base, 2 * base];
    const bands = [];
    for (let i = 0; i <= p.octaves && base * 2 ** i < rate / 2; i++) {
      bands.push([base * 2 ** i, Math.min(rate / 2, base * 2 ** (i + 1))]);
    }
    const centers = p.ring === "On" ? musical(0, "Minor", ...range) : [];
    return { bands, centers, range };
  }
  const edge = (i) => 20 * (rate / 40) ** (i / p.count);
  const bands = Array.from({ length: p.count }, (_, i) => [edge(i), edge(i + 1)]);
  const chord = musical(p.root, p.chord, 55, 4186);
  let seed = 12631;
  const fundamental = Math.min(p.fundamental, Math.floor(max / p.count));
  const voices = bands.map(([lo, hi], i) => {
    if (p.mapping === "Natural") return Math.sqrt(lo * hi);
    if (p.mapping === "Harmonic") return fundamental * (i + 1);
    if (p.mapping === "Chord") return chord[Math.round(i * (chord.length - 1) / (p.count - 1))];
    if (p.mapping === "Bass") return p.fundamental * 4 ** (i / (p.count - 1));
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return p.fundamental * 32 ** (seed / 2 ** 32);
  });
  return { bands, voices: voices.map((hz) => Math.min(hz, max)) };
}

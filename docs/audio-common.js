"use strict";

const media = navigator.mediaDevices;
const AudioContext = window.AudioContext || window.webkitAudioContext;
const audio = {
  sampleRate: { ideal: 48000 },
  channelCount: { ideal: 1 },
  autoGainControl: false,
  noiseSuppression: false,
  echoCancellation: false,
};

const builtIn = /built[ -]?in|\binternal\b|^(?:apple )?(?:iphone|ipad|macbook)\b/i;
const pico = /\busb mic scope\b/i;
const isUSB = (label) => pico.test(label) || /\busb\b/i.test(label);
const isInternal = (label) => builtIn.test(label) && !pico.test(label);
const selectable = (device) => !isInternal(device.label);
const retryableInputErrors = new Set(["NotReadableError", "AbortError", "NotFoundError"]);
const waitForRoute = () => new Promise((resolve) => setTimeout(resolve, 350));

function setSession(type) {
  try {
    if (navigator.audioSession) navigator.audioSession.type = type;
  } catch {
    // AudioSession is optional and its types vary between browsers.
  }
}

function openStream(deviceId, channels = 1) {
  setSession("auto");
  return media.getUserMedia({
    audio: deviceId ? { ...audio, channelCount: { ideal: channels }, deviceId: { exact: deviceId } } : audio,
  });
}

function stopStream(stream) {
  for (const track of stream.getTracks()) track.stop();
}

function resetSession() {
  setSession("playback");
  setSession("auto");
}

async function listInputs() {
  const all = await media.enumerateDevices();
  return all.filter(({ kind, deviceId }) =>
    kind === "audioinput" && deviceId && deviceId !== "default" && deviceId !== "communications");
}

function chooseDevice(devices, manual) {
  const choices = devices.filter(selectable);
  if (!manual) {
    return choices.find(({ label }) => pico.test(label)) || choices.find(({ label }) => isUSB(label));
  }
  const matchingLabel = choices.filter(({ label }) => label && label === manual.label);
  return choices.find(({ deviceId }) => deviceId === manual.deviceId) ||
    (matchingLabel.length === 1 ? matchingLabel[0] : undefined);
}

function trackMatches(track, device) {
  const { deviceId } = track.getSettings();
  return !isInternal(track.label) &&
    (deviceId ? deviceId === device.deviceId : !!device.label && track.label === device.label);
}

function frequencyLabel(hz) {
  return hz ? `${hz.toFixed(hz < 100 ? 1 : 0)} Hz` : "—";
}

function findPeaks(bins, rate, separation = 1, limit = 6) {
  const strongest = [];
  for (let bin = 1; bin < bins.length; bin++) {
    const level = bins[bin];
    const left = bins[bin - 1], right = bins[bin + 1] ?? -Infinity;
    if (level <= -135 || level < left || level <= right) continue;
    if (separation > 1) {
      const nearby = strongest.findIndex((peak) => Math.abs(peak.bin - bin) < separation);
      if (nearby >= 0 && strongest[nearby].level >= level) continue;
      if (nearby >= 0) strongest.splice(nearby, 1);
    }
    const index = strongest.findIndex((peak) => peak.level < level);
    if (index >= 0) strongest.splice(index, 0, { bin, level });
    else if (strongest.length < limit) strongest.push({ bin, level });
    if (strongest.length > limit) strongest.pop();
  }
  return strongest.filter(({ level }) => level >= strongest[0].level - 32).map(({ bin, level }) => {
    const left = bins[bin - 1], right = bins[bin + 1];
    const curve = left - 2 * level + right;
    const delta = Number.isFinite(curve) && curve < 0 ? 0.5 * (left - right) / curve : 0;
    return { bin, level, frequency: (bin + delta) * rate / (2 * bins.length) };
  });
}

"use strict";

const byId = (id) => document.getElementById(id);
const canvas = byId("scope");
const pen = canvas.getContext("2d");
const spectrumCanvas = byId("spectrum");
const spectrumPen = spectrumCanvas.getContext("2d");
const run = byId("run");
const monitor = byId("monitor");
const effects = byId("effects");
const stereoChannels = byId("stereo-channels");
const channelButtons = [byId("channel-1"), byId("channel-2")];
const offsetControl = byId("ch2-offset-control");
const ch2Offset = byId("ch2-offset");
const offsetValue = byId("ch2-offset-value");
const channelSelect = byId("plot-channel");
const input = byId("device");
const status = byId("status");
const time = byId("time");
const scale = byId("scale");
const level = byId("level");
const auto = byId("auto");
const triggerState = byId("trigger-state");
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
const stereoToneInput = /\busb mic scope stereo\b/i;
const stereoAdcInput = /\busb mic scope adc 2ch\b/i;
const sixChannelInput = /\busb mic scope 6ch\b/i;
const toneInput = /\busb mic scope\s+1\s*kHz\b/i;
const channelColors = ["#ffe15a", "#ff7070", "#71dcff", "#cf9aff", "#94df7c", "#ffb56b"];
const spectrumColors = ["#65dcff", "#d397ff"];
// The ADC firmware maps half of its nominal 3.3 V reference to one PCM full scale.
const adcVoltsPerFS = 3.3 / 2;
const isUSB = (label) => pico.test(label) || /\busb\b/i.test(label);
const isInternal = (label) => builtIn.test(label) && !pico.test(label);
const selectable = (device) => !isInternal(device.label);
let devices = [];
let deviceList = "";
let manual;
let permission = "unknown";
let wanted = true;
let busy = false;
let activePage = true;
let failure;
let capture;
let probeStream;
let context;
let effectsModule;
let traces = [];
let spectra = [];
let sampleRate;
let voltsPerFS = 0;
let autoScale = false;
let scaleManuallySet = false;
let automaticOffset = true;
let channel2Peak = 0;
let lastMeasurement = -Infinity;
let frame = 0;
const retryableInputErrors = new Set(["NotReadableError", "AbortError", "NotFoundError"]);
const captureWanted = () => activePage && !document.hidden && wanted;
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

async function closeContext() {
  const idle = context;
  context = undefined;
  effectsModule = undefined;
  if (!idle) return;
  idle.removeEventListener("statechange", showCaptureState);
  await idle.close().catch(() => {});
}

function clearMeasurements() {
  traces = [];
  spectra = [];
  sampleRate = undefined;
  lastMeasurement = -Infinity;
  for (const id of ["rate", "peak", "rms", "frequency"]) byId(id).textContent = "—";
  drawSpectrum();
  drawSoon();
}

function release(freeze = false) {
  if (!capture) return;
  const old = capture;
  capture = undefined;
  old.source.disconnect();
  old.splitter.disconnect();
  old.analyser.disconnect();
  for (const analyser of old.extraAnalysers) analyser.disconnect();
  old.monitorOutput.disconnect();
  old.monitorSource.disconnect();
  old.monitorSplitter?.disconnect();
  old.monitorMerger?.disconnect();
  old.effectsNode?.disconnect();
  old.effectsNode?.port.close();
  for (const gain of old.stereoGains) gain.disconnect();
  old.stereoOutput?.disconnect();
  old.silentPlot?.disconnect();
  stopStream(old.stream);
  resetSession();
  if (!freeze) clearMeasurements();
}

function updateButton() {
  run.disabled = busy || !media?.getUserMedia || !AudioContext;
  run.textContent = capture && context?.state === "running" ? "Stop" : traces.length && !wanted ? "Run" : "Start";
  monitor.disabled = !capture || context?.state !== "running";
  monitor.setAttribute("aria-pressed", String(capture?.monitoring === true));
  effects.disabled = !capture || !context?.audioWorklet || context.state !== "running" || !!capture.effectsLoading;
  effects.setAttribute("aria-pressed", String(capture?.effectsEnabled === true));
  effects.textContent = capture?.effectsLoading ? "FX…" : "FX";
  stereoChannels.hidden = !capture?.stereoGains.length;
  offsetControl.hidden = !capture?.stereoGains.length && !traces.some(({ movable }) => movable);
  channelButtons.forEach((button, index) => {
    button.setAttribute("aria-pressed", String(capture?.visibleChannels[index] === true));
  });
  channelSelect.hidden = capture?.extraAnalysers.length !== 5;
  channelSelect.value = capture?.plotIndex ?? 0;
}

function prepareContext() {
  if (!context) {
    context = new AudioContext();
    context.addEventListener("statechange", showCaptureState);
  }
  // Call resume in the Start handler before awaiting permission or enumeration.
  if (context.state !== "running") context.resume().catch(() => {});
}

function showCaptureState() {
  updateButton();
  if (!capture) return;
  if (capture.track.muted) {
    status.textContent = "USB input interrupted. Check the connection.";
  } else if (context.state !== "running") {
    status.textContent = "Audio paused. Tap Start to resume.";
  } else {
    status.textContent = capture.description;
    drawSoon();
    return;
  }
  clearMeasurements();
}

async function listInputs() {
  const all = await media.enumerateDevices();
  return all.filter(({ kind, deviceId }) =>
    kind === "audioinput" && deviceId && deviceId !== "default" && deviceId !== "communications");
}

function chooseDevice() {
  const choices = devices.filter(selectable);
  if (!manual) {
    return choices.find(({ label }) => pico.test(label)) || choices.find(({ label }) => isUSB(label));
  }
  const matchingLabel = choices.filter(({ label }) => label && label === manual.label);
  return choices.find(({ deviceId }) => deviceId === manual.deviceId) ||
    (matchingLabel.length === 1 ? matchingLabel[0] : undefined);
}

function showInputs(device) {
  const choices = devices.filter(selectable);
  const key = JSON.stringify(choices.map(({ deviceId, label }) => [deviceId, label]));
  if (key !== deviceList) {
    deviceList = key;
    const options = choices.map(({ deviceId, label }, index) =>
      new Option(label || `Input ${index + 1}`, deviceId));
    input.replaceChildren(new Option("Select USB input", ""), ...options);
  }
  input.value = (capture?.device || device)?.deviceId || "";
  input.hidden = choices.length === 0 || (choices.length === 1 && !!device && !manual && !failure);
}

function captureDescription(device, settings, plotChannel) {
  const processing = [
    ["AGC", settings.autoGainControl],
    ["NS", settings.noiseSuppression],
    ["AEC", settings.echoCancellation],
  ].map(([label, value]) => `${label} ${value === undefined ? "?" : value ? "on" : "off"}`);
  const rate = settings.sampleRate ? `${settings.sampleRate / 1000} kHz` : "rate unknown";
  const channels = settings.channelCount ? `${settings.channelCount} ch` : "channels unknown";
  const channelSource = plotChannel ? ` · Plot: ${plotChannel}` : "";
  const voltage = voltsPerFS ? " · ADC 3.3 V nominal" : "";
  return `${device.label || "Selected input"} · Capture ${rate}, ${channels}${channelSource} · ${processing.join(" · ")}${voltage}`;
}

function formatAmplitude(fs) {
  if (!voltsPerFS) return `${fs.toFixed(3)} FS`;
  const volts = fs * voltsPerFS;
  const magnitude = Math.abs(volts);
  if (magnitude >= 1 || magnitude === 0) return `${Number(volts.toPrecision(3))} V`;
  if (magnitude >= 0.001) return `${Number((volts * 1000).toPrecision(3))} mV`;
  return `${Number((volts * 1e6).toPrecision(3))} µV`;
}

function showTriggerLevel() {
  byId("level-value").textContent = formatAmplitude(Number(level.value));
}

function setVoltageScale(device) {
  voltsPerFS = pico.test(device.label) && !toneInput.test(device.label) &&
    !stereoToneInput.test(device.label) && !sixChannelInput.test(device.label) ? adcVoltsPerFS : 0;
  for (const option of scale.options) {
    option.textContent = voltsPerFS ? `${formatAmplitude(Number(option.value))}/div` : `${option.value} FS/div`;
  }
  showTriggerLevel();
}

function trackMatches(track, device) {
  const { deviceId } = track.getSettings();
  return !isInternal(track.label) &&
    (deviceId ? deviceId === device.deviceId : !!device.label && track.label === device.label);
}

async function startInput(device, probeStream) {
  const stereo = stereoToneInput.test(device.label) || stereoAdcInput.test(device.label);
  const channelCount = sixChannelInput.test(device.label) ? 6 : stereo ? 2 : 1;
  const stream = await openStream(device.deviceId, channelCount);
  try {
    if (probeStream) stopStream(probeStream);
    if (!captureWanted()) return;
    setSession("play-and-record");
    const track = stream.getAudioTracks()[0];
    if (navigator.audioSession && track?.readyState === "live" && !trackMatches(track, device)) {
      await waitForRoute();
      if (!captureWanted()) return;
    }
    if (!track || track.readyState !== "live" || !trackMatches(track, device)) {
      throw new DOMException("The browser did not open the selected USB input.", "NotReadableError");
    }

    prepareContext();
    const source = context.createMediaStreamSource(stream);
    const analyser = context.createAnalyser();
    analyser.smoothingTimeConstant = 0;
    // Keep at least one full 200 ms sweep plus a trigger search interval.
    analyser.fftSize = Math.min(32768, 2 ** Math.ceil(Math.log2(context.sampleRate * 0.3)));
    for (const option of time.options) {
      option.disabled = Number(option.value) * context.sampleRate / 100 > analyser.fftSize - 2;
    }
    if (time.selectedOptions[0].disabled) {
      time.value = Array.from(time.options).filter((option) => !option.disabled).at(-1).value;
    }
    const splitter = context.createChannelSplitter(Math.max(2, channelCount));
    const monitorSource = context.createGain();
    const monitorOutput = context.createGain();
    monitorOutput.gain.value = 0;
    monitorOutput.connect(context.destination);
    source.connect(splitter);

    const firstChannel = pico.test(device.label);
    let silentPlot;
    if (firstChannel) {
      // Take channel 1 directly to avoid attenuation from downmixing.
      splitter.connect(analyser, 0);
      if (channelCount !== 2) analyser.connect(monitorSource);
    } else {
      analyser.channelCount = 1;
      analyser.channelCountMode = "explicit";
      silentPlot = context.createGain();
      silentPlot.gain.value = 0;
      source.connect(analyser).connect(silentPlot).connect(context.destination);
      splitter.connect(monitorSource, 0);
    }
    const extraAnalysers = [];
    if (channelCount > 1) {
      for (let index = 1; index < channelCount; index++) {
        const extra = context.createAnalyser();
        extra.fftSize = analyser.fftSize;
        extra.smoothingTimeConstant = 0;
        splitter.connect(extra, index);
        extraAnalysers.push(extra);
      }
    }
    let stereoOutput, monitorSplitter, monitorMerger;
    let monitorBus = monitorOutput;
    const stereoGains = [];
    if (channelCount === 2) {
      stereoOutput = context.createChannelMerger(2);
      stereoOutput.connect(monitorSource);
      monitorSplitter = context.createChannelSplitter(2);
      monitorMerger = context.createChannelMerger(2);
      monitorMerger.connect(monitorOutput);
      monitorBus = monitorSplitter;
      [analyser, extraAnalysers[0]].forEach((channel, index) => {
        const gain = context.createGain();
        channel.connect(stereoOutput, 0, index);
        monitorSplitter.connect(gain, index);
        gain.connect(monitorMerger, 0, index);
        stereoGains.push(gain);
      });
    } else if (extraAnalysers.length) {
      silentPlot = context.createGain();
      silentPlot.gain.value = 0;
      silentPlot.connect(context.destination);
      for (const extra of extraAnalysers) extra.connect(silentPlot);
    }
    monitorSource.connect(monitorBus);
    clearMeasurements();
    setVoltageScale(device);
    automaticOffset = true;
    channel2Peak = 0;
    showOffset();
    capture = {
      device, stream, track, source, splitter, analyser, extraAnalysers, monitorOutput, silentPlot,
      monitorSource, monitorBus, monitorSplitter, monitorMerger,
      stereoOutput, stereoGains,
      visibleChannels: [true, true],
      monitoring: false,
      plotIndex: 0,
      buffer: new Float32Array(analyser.fftSize),
      rightBuffer: stereoOutput ? new Float32Array(analyser.fftSize) : undefined,
      spectra: Array.from({ length: stereoOutput ? 2 : 1 }, () => new Float32Array(analyser.frequencyBinCount)),
      fitStereoOnce: !!stereoOutput && !scaleManuallySet,
      description: captureDescription(device, track.getSettings(),
        stereoOutput ? "Ch 1 + Ch 2" : firstChannel ? "Ch 1" : ""),
    };
    track.addEventListener("ended", () => {
      if (capture?.track === track) {
        release();
        status.textContent = "USB input disconnected.";
        updateButton();
        refreshInputs();
      }
    });
    for (const event of ["mute", "unmute"]) track.addEventListener(event, showCaptureState);
  } finally {
    if (capture?.stream !== stream) stopStream(stream);
  }
}

async function refreshInputs({ probe = false, retry = false } = {}) {
  if (!activePage || document.hidden || busy) return;
  let visible;
  try {
    visible = await listInputs();
  } catch {
    if (!capture) status.textContent = "Unable to list audio inputs.";
    return;
  }
  if (!activePage || document.hidden || busy) return;
  devices = visible;
  if (failure?.deviceId && devices.length && !devices.some(({ deviceId }) => deviceId === failure.deviceId)) {
    failure = undefined;
  }
  if (retry) failure = undefined;

  // WebKit can temporarily hide the entire list after an AudioSession change.
  if (capture && (!trackMatches(capture.track, capture.device) ||
                  (devices.length && !devices.some(({ deviceId }) => deviceId === capture.device.deviceId)))) {
    release();
    status.textContent = "USB input disconnected or rerouted.";
    updateButton();
  }
  let device = chooseDevice();
  showInputs(device);
  if (!wanted || capture) return;
  if (failure && (!failure.deviceId || failure.deviceId === device?.deviceId || !devices.length)) return;
  if (!retry && (permission === "prompt" || permission === "denied")) {
    status.textContent = permission === "denied" ? "Allow microphone access in site settings, then tap Start." :
      "Connect the USB microphone, then tap Start.";
    return;
  }
  const canChoose = devices.some((entry) => selectable(entry) && entry.label);
  if (!device && (!probe || manual || canChoose)) {
    status.textContent = manual ? "Reconnect the selected input or choose another USB input." :
      devices.some(selectable) ? "Select the USB microphone." :
      permission === "unknown" || permission === "prompt" ? "Connect the USB microphone, then tap Start." :
      "Connect a USB microphone. The browser has exposed no USB input.";
    return;
  }

  busy = true;
  updateButton();
  input.disabled = true;
  status.textContent = "Opening audio input…";
  try {
    if (!device) {
      // iOS can hide USB IDs after switching AudioSession. Enumerate with the
      // discovery stream active and the session still in auto.
      probeStream = await openStream();
      if (!activePage || document.hidden || !wanted) return;
      permission = "granted";
      devices = await listInputs();
      device = chooseDevice();
      if (!device && navigator.audioSession) {
        await waitForRoute();
        if (!activePage || document.hidden || !wanted) return;
        devices = await listInputs();
        device = chooseDevice();
      }
    }
    if (!activePage || document.hidden || !wanted) return;
    if (device) {
      try {
        await startInput(device, probeStream);
      } catch (error) {
        if (!navigator.audioSession || !retryableInputErrors.has(error.name) || !captureWanted()) throw error;
        if (probeStream?.active) stopStream(probeStream);
        status.textContent = "Retrying USB input…";
        await waitForRoute();
        const current = await listInputs().catch(() => []);
        if (!captureWanted()) return;
        if (current.length) devices = current;
        const sameLabel = current.filter(({ label }) => label === device.label);
        const sameId = current.find(({ deviceId }) => deviceId === device.deviceId);
        device = sameId || (sameLabel.length === 1 ? sameLabel[0] : device);
        await startInput(device);
      }
      permission = "granted";
    } else {
      status.textContent = devices.some(selectable) ? "Select the USB microphone." :
        "Connect a USB microphone. The browser has exposed no USB input.";
    }
  } catch (error) {
    if (!activePage || document.hidden || !wanted) return;
    const blocked = error.name === "NotAllowedError" || error.name === "SecurityError";
    failure = { deviceId: blocked ? undefined : device?.deviceId };
    status.textContent = blocked ? "Microphone access blocked. Allow it in site settings, then tap Start." :
      `${error.name}: ${error.message || "Unable to open the USB microphone."} Check the connection or choose an input.`;
  } finally {
    if (probeStream?.active) stopStream(probeStream);
    probeStream = undefined;
    if (!capture) {
      await closeContext();
      resetSession();
    }
    busy = false;
    input.disabled = false;
    showInputs(device);
    showCaptureState();
  }
}

function measure(data) {
  let min = Infinity;
  let max = -Infinity;
  let sum = 0;
  for (const value of data) {
    min = Math.min(min, value);
    max = Math.max(max, value);
    sum += value * value;
  }
  return { min, max, peak: max - min, rms: Math.sqrt(sum / data.length) };
}

function frequencyLabel(hz) {
  return hz ? `${hz.toFixed(hz < 100 ? 1 : 0)} Hz` : "—";
}

function findPeaks(bins, rate) {
  const strongest = [];
  for (let bin = 1; bin < bins.length; bin++) {
    const level = bins[bin];
    const left = bins[bin - 1], right = bins[bin + 1] ?? -Infinity;
    if (level <= -135 || level < left || level <= right) continue;
    const index = strongest.findIndex((peak) => peak.level < level);
    if (index >= 0) strongest.splice(index, 0, { bin, level });
    else if (strongest.length < 6) strongest.push({ bin, level });
    if (strongest.length > 6) strongest.pop();
  }
  return strongest.filter(({ level }) => level >= strongest[0].level - 32).map(({ bin, level }) => {
    const left = bins[bin - 1], right = bins[bin + 1];
    const curve = left - 2 * level + right;
    const delta = Number.isFinite(curve) && curve < 0 ? 0.5 * (left - right) / curve : 0;
    return { bin, level, frequency: (bin + delta) * rate / (2 * bins.length) };
  });
}

function offsetDivisions(divisionScale = Number(scale.value)) {
  return automaticOffset ? channel2Peak / divisionScale : Number(ch2Offset.value);
}

function showOffset() {
  const divisions = Math.round(offsetDivisions() * 100) / 100;
  if (automaticOffset) ch2Offset.value = divisions;
  offsetValue.textContent = `${divisions > 0 ? "+" : ""}${divisions} div`;
  ch2Offset.setAttribute("aria-valuetext", `${divisions} divisions`);
}

function showMeasurements(refreshSpectrum = true) {
  if (refreshSpectrum) {
    spectra = traces.map(({ analyser, bins, channel }) => {
      analyser.getFloatFrequencyData(bins);
      return { bins, channel, peaks: findPeaks(bins, sampleRate) };
    });
    drawSpectrum();
  }
  const readings = traces.map(({ data }, index) => ({
    ...measure(data), frequency: spectra[index]?.peaks[0]?.frequency,
  }));
  const rightIndex = traces.findIndex(({ movable }) => movable);
  if (automaticOffset && rightIndex >= 0) {
    const { min, max } = readings[rightIndex];
    channel2Peak = Math.max(Math.abs(min), Math.abs(max));
  }
  byId("rate").textContent = `${sampleRate / 1000} kHz`;
  for (const [id, format] of [
    ["peak", formatAmplitude],
    ["rms", formatAmplitude],
    ["frequency", frequencyLabel],
  ]) {
    const field = byId(id);
    if (readings.length === 1) {
      field.textContent = format(readings[0][id]);
    } else {
      field.replaceChildren(...readings.map((reading, index) => {
        const value = document.createElement("span");
        value.className = "channel-reading";
        value.style.color = id === "frequency" ? spectrumColors[traces[index].channel] : traces[index].color;
        value.setAttribute("aria-label", `Channel ${traces[index].channel + 1}: ${format(reading[id])}`);
        value.textContent = format(reading[id]);
        return value;
      }));
    }
  }
  const initialFit = capture?.fitStereoOnce && channel2Peak >= 0.002;
  if (autoScale || initialFit) {
    const fit = Array.from(scale.options).find(({ value }) => {
      const step = Number(value);
      return (autoScale || step >= Number(scale.value)) && readings.every(({ min, max }, index) => {
        const shift = index === rightIndex ? offsetDivisions(step) * step : 0;
        return Math.max(Math.abs(min + shift), Math.abs(max + shift)) <= 3.8 * step;
      });
    });
    scale.value = (fit || scale.options[scale.length - 1]).value;
    if (capture) capture.fitStereoOnce = false;
  }
  if (rightIndex >= 0) showOffset();
}

function drawSpectrum() {
  const width = spectrumCanvas.clientWidth;
  const height = spectrumCanvas.clientHeight;
  if (!width || !height) return;
  const dpr = window.devicePixelRatio || 1;
  const pixelsWide = Math.round(width * dpr), pixelsHigh = Math.round(height * dpr);
  if (spectrumCanvas.width !== pixelsWide || spectrumCanvas.height !== pixelsHigh) {
    spectrumCanvas.width = pixelsWide;
    spectrumCanvas.height = pixelsHigh;
  }
  const ctx = spectrumPen;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, width, height);
  ctx.font = "10px system-ui, sans-serif";
  ctx.lineWidth = 1;
  ctx.textBaseline = "alphabetic";
  const top = 23, bottom = height - 14;
  const y = (db) => bottom - Math.max(0, Math.min(1, (db + 120) / 120)) * (bottom - top);
  ctx.strokeStyle = "#233237";
  ctx.fillStyle = "#aab9bc";
  ctx.beginPath();
  ctx.moveTo(0, bottom);
  ctx.lineTo(width, bottom);
  for (let tick = 0; tick <= 4; tick++) {
    const x = tick * width / 4;
    ctx.moveTo(x, top);
    ctx.lineTo(x, bottom);
    if (sampleRate) {
      ctx.textAlign = tick === 0 ? "left" : tick === 4 ? "right" : "center";
      const khz = tick * sampleRate / 8000;
      ctx.fillText(khz ? `${Number(khz.toPrecision(3))} kHz` : "0", x, height - 3);
    }
  }
  ctx.stroke();
  ctx.textAlign = "left";
  if (!spectra.length) ctx.fillText("FFT", 6, 12);

  for (const { bins, channel, peaks } of spectra) {
    ctx.strokeStyle = ctx.fillStyle = spectrumColors[channel ?? 0];
    ctx.beginPath();
    ctx.moveTo(0, bottom);
    for (let x = 0; x < width; x++) {
      const start = Math.max(1, Math.floor(x * bins.length / width));
      const end = Math.min(bins.length, Math.max(start + 1, Math.floor((x + 1) * bins.length / width)));
      let level = -Infinity;
      for (let bin = start; bin < end; bin++) level = Math.max(level, bins[bin]);
      ctx.lineTo(x, y(level));
    }
    ctx.stroke();
    const occupied = [];
    const labelY = 10 + (channel ?? 0) * 11;
    const leftMargin = channel === undefined ? 4 : 33;
    if (channel !== undefined) ctx.fillText(`Ch ${channel + 1}`, 4, labelY);
    for (const { frequency, level } of peaks) {
      const peakX = 2 * frequency * width / sampleRate;
      const label = frequencyLabel(frequency);
      const size = ctx.measureText(label).width;
      const target = peakX - size / 2;
      const choices = [target, ...occupied.flatMap(([start, end]) => [start - size - 5, end + 5])];
      const x = choices.map((left) => Math.max(leftMargin, Math.min(width - size - 4, left)))
        .sort((a, b) => Math.abs(a - target) - Math.abs(b - target))
        .find((left) => occupied.every(([start, end]) => left + size + 4 <= start || left >= end + 4));
      if (x === undefined) continue;
      occupied.push([x, x + size]);
      ctx.fillText(label, x, labelY);
      ctx.fillRect(Math.round(peakX) - 1, y(level) - 1, 3, 3);
      if (occupied.length === 3) break;
    }
  }
}

function drawSoon() {
  if (!frame) frame = requestAnimationFrame(render);
}

function render(now) {
  frame = 0;
  if (capture && context.state === "running" && !capture.track.muted && activePage && !document.hidden) {
    if (capture.stereoGains.length) {
      traces = [capture.analyser, capture.extraAnalysers[0]].flatMap((analyser, index) => {
        if (!capture.visibleChannels[index]) return [];
        const data = index === 0 ? capture.buffer : capture.rightBuffer;
        analyser.getFloatTimeDomainData(data);
        return [{ data, analyser, bins: capture.spectra[index], channel: index,
          color: channelColors[index], movable: index === 1 }];
      });
    } else {
      const analyser = capture.extraAnalysers[capture.plotIndex - 1] ?? capture.analyser;
      analyser.getFloatTimeDomainData(capture.buffer);
      traces = [{ data: capture.buffer, analyser, bins: capture.spectra[0],
        color: capture.extraAnalysers.length ? channelColors[capture.plotIndex] : "#62e5bc" }];
    }
    sampleRate = context.sampleRate;
    if (traces.length && now - lastMeasurement >= 170) {
      lastMeasurement = now;
      showMeasurements();
    }
    if (traces.length) drawSoon();
  }

  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  if (!width || !height) return;
  const dpr = window.devicePixelRatio || 1;
  if (canvas.width !== Math.round(width * dpr) || canvas.height !== Math.round(height * dpr)) {
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
  }
  pen.setTransform(dpr, 0, 0, dpr, 0, 0);
  pen.clearRect(0, 0, width, height);
  pen.lineWidth = 1;
  pen.strokeStyle = "#233237";
  pen.beginPath();
  for (let i = 1; i < 10; i++) {
    pen.moveTo(i * width / 10, 0);
    pen.lineTo(i * width / 10, height);
  }
  for (let i = 1; i < 8; i++) {
    pen.moveTo(0, i * height / 8);
    pen.lineTo(width, i * height / 8);
  }
  pen.stroke();
  pen.strokeStyle = "#536266";
  pen.beginPath();
  pen.moveTo(0, height / 2);
  pen.lineTo(width, height / 2);
  pen.stroke();

  const y = (value) => height * (0.5 - value / (8 * Number(scale.value)));
  const offsetPixels = offsetDivisions() * height / 8;
  const shiftedY = (value) => y(value) - offsetPixels;
  const threshold = Number(level.value);
  const triggerY = (traces[0]?.movable ? shiftedY : y)(threshold);
  pen.strokeStyle = "#f0bf75";
  pen.setLineDash([5, 5]);
  pen.beginPath();
  pen.moveTo(0, triggerY);
  pen.lineTo(width, triggerY);
  pen.stroke();
  pen.setLineDash([]);

  if (!traces.length) {
    if (triggerState.textContent !== "—") triggerState.textContent = "—";
    return;
  }
  const { data: samples } = traces[0];
  const span = Math.min(samples.length - 2, sampleRate * Number(time.value) / 100);
  const pre = span * 0.2;
  let start = samples.length - 1 - span;
  let triggered = false;
  for (let i = Math.floor(start + pre); i - 1 >= pre; i--) {
    if (samples[i - 1] < threshold && samples[i] >= threshold) {
      start = i - 1 + (threshold - samples[i - 1]) / (samples[i] - samples[i - 1]) - pre;
      triggered = true;
      break;
    }
  }
  if (triggered) {
    pen.fillStyle = "#f0bf75";
    pen.beginPath();
    pen.moveTo(width * 0.2 - 4, 0);
    pen.lineTo(width * 0.2 + 4, 0);
    pen.lineTo(width * 0.2, 6);
    pen.fill();
  }
  const label = triggered ? "Triggered" : "Free run";
  if (triggerState.textContent !== label) triggerState.textContent = label;

  for (const { data, color, movable } of traces) {
    drawTrace(data, color, start, span, movable ? shiftedY : y, width);
  }
}

function drawTrace(samples, color, start, span, y, width) {
  const read = (index) => {
    const i = Math.floor(index);
    return samples[i] + (samples[Math.min(i + 1, samples.length - 1)] - samples[i]) * (index - i);
  };
  pen.strokeStyle = color;
  pen.lineWidth = 1.5;
  pen.beginPath();
  pen.moveTo(0, y(read(start)));
  for (let x = 1; x <= width; x++) {
    const end = start + x * span / width;
    if (span > width) {
      // Show both extrema when a pixel covers several PCM samples.
      let lowIndex = Math.ceil(start + (x - 1) * span / width);
      let highIndex = lowIndex;
      for (let i = lowIndex + 1; i <= end; i++) {
        if (samples[i] < samples[lowIndex]) lowIndex = i;
        if (samples[i] > samples[highIndex]) highIndex = i;
      }
      pen.lineTo(x, y(samples[Math.min(lowIndex, highIndex)]));
      pen.lineTo(x, y(samples[Math.max(lowIndex, highIndex)]));
    }
    pen.lineTo(x, y(read(end)));
  }
  pen.stroke();
}

run.addEventListener("click", () => {
  if (capture && context.state === "running") {
    wanted = false;
    release(true);
    context.suspend().catch(() => {});
    status.textContent = "Stopped";
    updateButton();
    return;
  }
  wanted = true;
  prepareContext();
  refreshInputs({ probe: true, retry: true });
});

monitor.addEventListener("click", () => {
  if (!capture || context?.state !== "running") return;
  capture.monitoring = !capture.monitoring;
  capture.monitorOutput.gain.setTargetAtTime(capture.monitoring ? 1 : 0, context.currentTime, 0.005);
  updateEffectsMix(capture);
  updateButton();
});

function updateEffectsMix(state) {
  const mix = state.effectsNode?.parameters.get("mix");
  if (!mix) return;
  const now = context.currentTime;
  mix.cancelScheduledValues(now);
  mix.setValueAtTime(mix.value, now);
  mix.linearRampToValueAtTime(state.monitoring && state.effectsEnabled ? 1 : 0, now + 0.02);
}

effects.addEventListener("click", async () => {
  if (effects.disabled) return;
  const state = capture;
  const audioContext = context;
  if (state.effectsNode) {
    state.effectsEnabled = !state.effectsEnabled;
    updateEffectsMix(state);
    updateButton();
    return;
  }
  state.effectsLoading = true;
  updateButton();
  try {
    effectsModule ??= audioContext.audioWorklet.addModule("monitor-effects.js?v=1");
    await effectsModule;
    if (capture !== state || context !== audioContext) return;
    const channels = state.stereoGains.length || 1;
    const node = new AudioWorkletNode(audioContext, "monitor-effects", {
      channelCount: channels,
      channelCountMode: "explicit",
      channelInterpretation: "discrete",
      outputChannelCount: [channels],
      processorOptions: { channels },
    });
    node.onprocessorerror = () => {
      if (capture !== state) return;
      state.monitorSource.disconnect(node);
      node.disconnect();
      node.port.close();
      state.monitorSource.connect(state.monitorBus);
      state.effectsNode = undefined;
      state.effectsEnabled = false;
      updateButton();
      status.textContent = "FX unavailable. Monitor is dry.";
    };
    state.monitorSource.disconnect(state.monitorBus);
    state.monitorSource.connect(node).connect(state.monitorBus);
    state.effectsNode = node;
    state.effectsEnabled = true;
    updateEffectsMix(state);
  } catch {
    if (context === audioContext) effectsModule = undefined;
    if (capture === state) status.textContent = "FX unavailable. Monitor is dry.";
  } finally {
    state.effectsLoading = false;
    if (capture === state) updateButton();
  }
});

function selectPlotChannel(index) {
  if (!capture || index < 0 || index > capture.extraAnalysers.length) return;
  capture.plotIndex = index;
  capture.description = captureDescription(capture.device, capture.track.getSettings(),
    `Ch ${index + 1}`);
  clearMeasurements();
  showCaptureState();
}

channelButtons.forEach((button, index) => {
  button.addEventListener("click", () => {
    if (!capture?.stereoGains.length) return;
    const visible = capture.visibleChannels[index] = !capture.visibleChannels[index];
    capture.stereoGains[index].gain.setTargetAtTime(visible ? 1 : 0, context.currentTime, 0.005);
    const channels = capture.visibleChannels.flatMap((enabled, index) => enabled ? [`Ch ${index + 1}`] : []);
    capture.description = captureDescription(capture.device, capture.track.getSettings(), channels.join(" + ") || "Off");
    clearMeasurements();
    showCaptureState();
  });
});

channelSelect.addEventListener("change", () => selectPlotChannel(Number(channelSelect.value)));

input.addEventListener("change", () => {
  manual = devices.find(({ deviceId }) => deviceId === input.value);
  release();
  wanted = true;
  prepareContext();
  refreshInputs({ probe: true, retry: true });
});

time.addEventListener("change", drawSoon);
scale.addEventListener("change", () => {
  scaleManuallySet = true;
  if (capture) capture.fitStereoOnce = false;
  autoScale = false;
  auto.setAttribute("aria-pressed", "false");
  showOffset();
  drawSoon();
});
level.addEventListener("input", () => {
  showTriggerLevel();
  drawSoon();
});
ch2Offset.addEventListener("input", () => {
  automaticOffset = false;
  showOffset();
  drawSoon();
});
auto.addEventListener("click", () => {
  autoScale = !autoScale;
  auto.setAttribute("aria-pressed", String(autoScale));
  if (autoScale && traces.length) showMeasurements(false);
  drawSoon();
});
new ResizeObserver(drawSoon).observe(canvas);
new ResizeObserver(drawSpectrum).observe(spectrumCanvas);

function stopOnHide() {
  if (!capture && !context && !busy) return;
  const wasCapturing = !!capture;
  wanted = false;
  if (probeStream?.active) stopStream(probeStream);
  release(true);
  closeContext();
  if (!wasCapturing) resetSession();
  status.textContent = "Stopped";
  updateButton();
}

async function init() {
  if (!media?.getUserMedia || !AudioContext) {
    status.textContent = "Microphone capture requires HTTPS and Web Audio.";
    return;
  }
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      stopOnHide();
    } else {
      refreshInputs();
      drawSoon();
    }
  });
  window.addEventListener("pagehide", () => {
    activePage = false;
    stopOnHide();
  });
  window.addEventListener("pageshow", () => {
    activePage = true;
    refreshInputs();
  });
  try {
    const microphone = await navigator.permissions.query({ name: "microphone" });
    permission = microphone.state;
    microphone.addEventListener("change", () => {
      permission = microphone.state;
      refreshInputs({ probe: permission === "granted", retry: true });
    });
  } catch {
    // The device list and Start button also work without the Permissions API.
  }
  updateButton();
  media.addEventListener("devicechange", () => refreshInputs());
  // Some iOS builds omit devicechange events.
  setInterval(() => refreshInputs(), 1800);
  refreshInputs({ probe: permission === "granted" });
}

drawSoon();
init();

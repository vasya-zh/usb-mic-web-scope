import { clamp, layout, notes, scales } from "./resonator-notes.js?v=1";

const byId = (id) => document.getElementById(id);
const run = byId("run"), bypass = byId("bypass"), input = byId("device"), status = byId("status");
const controls = byId("mode-controls"), globalControls = byId("global-controls");
const graph = byId("lab-spectrum"), pen = graph.getContext("2d");
const view = byId("spectrum-view"), axis = byId("axis"), overlayKey = byId("overlay-key");
const tabs = Array.from(document.querySelectorAll('[role="tab"]'));
const hz = (value) => `${value} Hz`;
const db = (value) => `${value} dB`;
const ms = (value) => `${value} ms`;
const pct = (value) => `${value}%`;
const range = (key, label, value, min, max, step = 1, format = String) =>
  ({ key, label, value, min, max, step, format });
const select = (key, label, value, options, numeric = false) => ({ key, label, value, options, numeric });
const root = select("root", "Root", 0, notes.map((name, i) => [i, name]), true);
const low = (value) => range("low", "Low edge", value, 20, 20000, 1, hz);
const high = range("high", "High edge", 22000, 30, 24000, 1, hz);
const definitions = {
  musical: [root, select("scale", "Scale / chord", "Minor", Object.keys(scales)),
    range("count", "Resonators", 24, 3, 64), low(55), high],
  fold: [select("target", "Target octave", 220, [55, 110, 220, 440, 880].map((x) => [x, `${x}–${x * 2} Hz`]), true),
    range("octaves", "Downshift limit", 5, 1, 5, 1, (x) => `${x} oct`),
    range("balance", "Low / high bands", 0, -1, 1, 0.05, (x) => x ? `${Math.round(Math.abs(x) * 100)}% ${x < 0 ? "low" : "high"}` : "Even"),
    select("ring", "Resonators", "Off", ["Off", "On"])],
  vocoder: [range("count", "Analysis bands", 24, 4, 64), range("attack", "Attack", 10, 1, 250, 1, ms),
    range("release", "Release", 120, 10, 1200, 5, ms),
    select("mapping", "Voice mapping", "Harmonic", ["Natural", "Harmonic", "Chord", "Bass", "Chaos"]),
    range("fundamental", "Fundamental", 110, 25, 1000, 1, hz), root,
    select("chord", "Chord", "Min7", ["Major", "Minor", "Maj7", "Min7"])],
  custom: [range("count", "Resonators", 24, 2, 64),
    select("distribution", "Spacing", "Log", ["Log", "Linear"]), low(120),
    { ...high, value: 12000 }, range("shift", "Bank shift", 0, -100, 100)],
};
const globals = [range("q", "Q", 12, 0.5, 80, 0.5), range("mix", "Dry / wet", 100, 0, 100, 1, pct),
  range("inputGain", "Input gain", 0, -30, 24, 1, db), range("outputGain", "Output gain", -18, -48, 12, 1, db),
  range("reverb", "Reverb", 0, 0, 100, 1, pct)];
const valuesFor = (defs) => Object.fromEntries(defs.map(({ key, value }) => [key, value]));
const settings = Object.fromEntries(Object.entries(definitions).map(([name, defs]) => [name, valuesFor(defs)]));
const global = valuesFor(globals);
let mode = "musical", rate = 48000, spec;
let active, opening, manual, reconnect = false, changeTimer, wanted = false;
let deviceChoices = [];
let frame, lastFrame = 0, lastPeaks = -Infinity;
const spectra = [
  { key: "input", label: "In", color: "#65dcff", bins: new Float32Array(4096), peaks: [] },
  { key: "output", label: "Out", color: "#da9bff", bins: new Float32Array(4096), peaks: [] },
];

function params() {
  return { ...settings[mode], q: global.q };
}

function renderControls(parent, defs, values) {
  parent.replaceChildren(...defs.map((def) => {
    const { key, label, min, max, step, options } = def;
    const field = document.createElement("label");
    field.dataset.key = key;
    const legend = document.createElement("span");
    legend.textContent = label;
    const element = document.createElement(options ? "select" : "input");
    element.id = `lab-${key}`;
    let reading;
    if (options) {
      element.replaceChildren(...options.map((entry) => new Option(...(Array.isArray(entry) ?
        [entry[1], entry[0]] : [entry, entry]))));
    } else {
      Object.assign(element, { type: "range", min, max, step });
      reading = document.createElement("output");
      reading.htmlFor = element.id;
      legend.append(reading);
    }
    element.value = values[key];
    if (reading) reading.textContent = def.format(values[key]);
    element.addEventListener("input", () => {
      values[key] = options && !def.numeric ? element.value : Number(element.value);
      if (reading) reading.textContent = def.format(values[key]);
      if (parent === controls || key === "q") refreshMode();
      else updateMix();
    });
    field.append(legend, element);
    return field;
  }));
}

function refreshMode(immediate = false) {
  const values = settings[mode];
  if (mode === "custom" || mode === "musical") {
    const maximum = Math.floor(rate * 0.495);
    const lowInput = byId("lab-low"), highInput = byId("lab-high");
    // Reserve enough musical span for at least three notes in every scale.
    const minHigh = () => mode === "musical" ? Math.ceil(values.low * 2.01) : values.low + 10;
    values.high = Math.min(values.high, maximum);
    values.low = Math.min(values.low, mode === "musical" ? Math.floor(values.high / 2.01) : values.high - 10);
    lowInput.max = mode === "musical" ? Math.floor(values.high / 2.01) : values.high - 10;
    highInput.min = minHigh();
    highInput.max = maximum;
    for (const [key, element] of [["low", lowInput], ["high", highInput]]) {
      element.value = values[key];
      element.parentElement.querySelector("output").textContent = hz(values[key]);
    }
  }
  spec = layout(mode, params(), rate);
  overlayKey.textContent = mode === "vocoder" ? "Voice frequencies" :
    spec.centers.length ? `${spec.centers.length} resonators` : "No resonators";
  globalControls.querySelector('[data-key="q"]').hidden = mode === "vocoder" || (mode === "fold" && values.ring === "Off");
  if (mode === "custom") {
    controls.querySelector('[data-key="shift"] output').textContent = values.distribution === "Log" ?
      `×${spec.move.toFixed(2)}` : `${Math.round(spec.move)} Hz`;
  }
  if (mode === "vocoder") {
    const fundamental = byId("lab-fundamental");
    const rangeMax = Math.floor(rate * 0.495 / values.count);
    fundamental.max = values.mapping === "Harmonic" ? Math.min(1000, rangeMax) : 1000;
    // Keep the user's dial value when moving between different mappings.
    fundamental.value = values.fundamental;
    fundamental.parentElement.querySelector("output").textContent = hz(Number(fundamental.value));
    for (const key of ["root", "chord", "fundamental"]) {
      controls.querySelector(`[data-key="${key}"]`).hidden = key === "fundamental" ?
        ["Natural", "Chord"].includes(values.mapping) : values.mapping !== "Chord";
    }
  }
  clearTimeout(changeTimer);
  const update = () => active?.effect.port.postMessage({ mode, params: params() });
  if (immediate) update();
  else changeTimer = setTimeout(update, 55);
  draw();
}

function selectMode(tab) {
  mode = tab.id.slice(4);
  graph.classList.toggle("bank-draggable", mode === "custom");
  for (const button of tabs) {
    button.setAttribute("aria-selected", button === tab);
    button.tabIndex = button === tab ? 0 : -1;
  }
  controls.setAttribute("aria-labelledby", tab.id);
  renderControls(controls, definitions[mode], settings[mode]);
  refreshMode(true);
}

for (const tab of tabs) {
  tab.addEventListener("click", () => selectMode(tab));
  tab.addEventListener("keydown", (event) => {
    const offset = { ArrowLeft: -1, ArrowRight: 1, Home: -tabs.indexOf(tab), End: tabs.length - 1 - tabs.indexOf(tab) }[event.key];
    if (offset === undefined) return;
    event.preventDefault();
    const next = tabs[(tabs.indexOf(tab) + offset + tabs.length) % tabs.length];
    selectMode(next);
    next.focus();
  });
}

function updateMix(smooth = true) {
  if (!active) return;
  const { ctx, dry, wet, inputGain, outputGain, reverbGain } = active;
  const isBypassed = bypass.getAttribute("aria-pressed") === "true";
  const mix = isBypassed ? 0 : global.mix / 100;
  const targets = [[dry, 1 - mix], [wet, mix], [inputGain, 10 ** (global.inputGain / 20)],
    [outputGain, 10 ** (global.outputGain / 20)], [reverbGain, isBypassed ? 0 : global.reverb / 100 * mix]];
  for (const [node, value] of targets) {
    if (smooth) node.gain.setTargetAtTime(value, ctx.currentTime, 0.015);
    else node.gain.value = value;
  }
}

function analyser(ctx) {
  const node = ctx.createAnalyser();
  node.fftSize = 8192;
  node.smoothingTimeConstant = 0.62;
  return node;
}

function impulse(ctx) {
  const length = Math.round(ctx.sampleRate * 0.65);
  const buffer = ctx.createBuffer(1, length, ctx.sampleRate);
  const data = buffer.getChannelData(0);
  for (let i = 0; i < length; i++) data[i] = (2 * Math.random() - 1) * (1 - i / length) ** 4;
  return buffer;
}

function buildGraph(state) {
  const { ctx, stream } = state;
  const source = ctx.createMediaStreamSource(stream), splitter = ctx.createChannelSplitter(2);
  const [inputGain, dry, wet, outputGain, reverbGain] = Array.from({ length: 5 }, () => ctx.createGain());
  const effect = new AudioWorkletNode(ctx, "resonator-lab", {
    numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1], channelCount: 1, channelCountMode: "explicit",
    processorOptions: { mode, params: params() },
  });
  const inputSpectrum = analyser(ctx), outputSpectrum = analyser(ctx);
  const convolver = ctx.createConvolver();
  convolver.buffer = impulse(ctx);
  const limit = ctx.createWaveShaper();
  limit.curve = Float32Array.from({ length: 2049 }, (_, i) => {
    const x = (i - 1024) / 1024;
    return Math.sign(x) * (Math.abs(x) < 0.75 ? Math.abs(x) : 0.75 + 0.23 * Math.tanh((Math.abs(x) - 0.75) / 0.23));
  });
  // Inspect and process Ch 1 directly. iOS may expose a silent second channel.
  source.connect(splitter);
  splitter.connect(inputSpectrum, 0).connect(inputGain);
  inputGain.connect(dry).connect(outputGain);
  inputGain.connect(effect).connect(wet).connect(outputGain);
  effect.connect(convolver).connect(reverbGain).connect(outputGain);
  Object.assign(state, { effect, inputGain, dry, wet, outputGain, reverbGain, analysers: [inputSpectrum, outputSpectrum] });
  active = state;
  updateMix(false);
  outputGain.connect(limit).connect(outputSpectrum).connect(ctx.destination);
  effect.onprocessorerror = () => {
    if (active === state) stop("Audio processor stopped. Tap Start to retry.");
  };
}

function updateInputs(devices) {
  deviceChoices = devices.filter(selectable);
  input.replaceChildren(new Option("Select USB input", ""), ...deviceChoices.map(({ label, deviceId }, i) =>
    new Option(label || `Input ${i + 1}`, deviceId)));
  const selected = active?.device ?? chooseDevice(devices, manual);
  input.value = selected?.deviceId ?? "";
  input.hidden = deviceChoices.length === 0 || (deviceChoices.length === 1 && !!selected && !manual);
}

function releaseState(state) {
  if (state?.probe) stopStream(state.probe);
  if (state?.stream) stopStream(state.stream);
  if (state && state.ctx.state !== "closed") state.ctx.close().catch(() => {});
}

function stop(message, tryReconnect = false) {
  const state = active || opening;
  active = opening = undefined;
  wanted = reconnect = tryReconnect;
  releaseState(state);
  resetSession();
  run.textContent = "Start";
  statuses(message);
  for (const item of spectra) item.peaks = [];
  if (frame) cancelAnimationFrame(frame);
  frame = 0;
  draw();
}

function statuses(message) {
  status.textContent = status.title = message;
}

async function start(allowProbe) {
  if (active || opening || !wanted || document.hidden) return;
  if (!media || !AudioContext || !window.AudioWorkletNode) {
    statuses("AudioWorklet and microphone access require a supported HTTPS browser.");
    return;
  }
  let ctx;
  try {
    setSession("auto");
    ctx = new AudioContext();
  } catch (error) {
    statuses(error.message);
    return;
  }
  const state = opening = { ctx };
  const stillOpening = () => opening === state && !document.hidden;
  ctx.resume().catch(() => {});
  const module = ctx.audioWorklet.addModule("resonator-worklet.js?v=1");
  module.catch(() => {});
  run.textContent = "Cancel";
  statuses("Opening USB input…");
  try {
    let devices = await listInputs();
    let device = chooseDevice(devices, manual);
    if (!stillOpening()) return;
    if (!device && allowProbe && !manual && !devices.some((device) => selectable(device) && device.label)) {
      state.probe = await openStream();
      if (!stillOpening()) return;
      devices = await listInputs();
      device = chooseDevice(devices, manual);
      if (!device && navigator.audioSession) {
        await waitForRoute();
        if (!stillOpening()) return;
        devices = await listInputs();
        device = chooseDevice(devices, manual);
      }
    }
    if (!stillOpening()) return;
    updateInputs(devices);
    if (!device) {
      stop(deviceChoices.length ? "Select the USB microphone." : "No external microphone is visible.", true);
      return;
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        state.stream = await openStream(device.deviceId, 2);
        if (!stillOpening()) return;
        if (state.probe) stopStream(state.probe);
        setSession("play-and-record");
        state.track = state.stream.getAudioTracks()[0];
        if (navigator.audioSession && state.track && !trackMatches(state.track, device)) await waitForRoute();
        if (!stillOpening()) return;
        if (!state.track || state.track.readyState !== "live" || !trackMatches(state.track, device)) {
          throw new DOMException("Browser did not open the selected USB input.", "NotReadableError");
        }
        break;
      } catch (error) {
        if (attempt || !navigator.audioSession || !retryableInputErrors.has(error.name)) throw error;
        if (!stillOpening()) return;
        if (state.probe) stopStream(state.probe);
        if (state.stream) stopStream(state.stream);
        await waitForRoute();
        const current = await listInputs().catch(() => []);
        if (!stillOpening()) return;
        const matches = current.filter(({ label }) => label === device.label);
        device = current.find(({ deviceId }) => deviceId === device.deviceId) ||
          (matches.length === 1 ? matches[0] : device);
      }
    }
    await module;
    if (!stillOpening()) return;
    rate = ctx.sampleRate;
    refreshMode(true);
    state.device = device;
    buildGraph(state);
    opening = undefined;
    reconnect = false;
    run.textContent = "Stop";
    lastPeaks = -Infinity;
    state.track.addEventListener("ended", () => {
      if (active === state) stop("USB input disconnected.", true);
    });
    for (const event of ["mute", "unmute"]) state.track.addEventListener(event, showState);
    ctx.addEventListener("statechange", showState);
    showState();
    frame = requestAnimationFrame(render);
  } catch (error) {
    if (opening === state || active === state) stop(`${error.name}: ${error.message || "Unable to open USB input."}`);
  } finally {
    if (active !== state) releaseState(state);
  }
}

function showState() {
  if (!active) return;
  const { ctx, track, device } = active;
  const formatRate = (x) => `${+(x / 1000).toFixed(2)} kHz`;
  const captureRate = track.getSettings().sampleRate;
  const label = `${device.label || "USB input"} · ${formatRate(ctx.sampleRate)}`;
  statuses(track.muted ? `${label} · Input muted` : ctx.state !== "running" ? `${label} · Tap Resume` :
    captureRate && captureRate !== ctx.sampleRate ? `${label} · Capture ${formatRate(captureRate)}` : label);
  run.textContent = ctx.state === "running" ? "Stop" : "Resume";
}

run.addEventListener("click", () => {
  if (active && active.ctx.state !== "running") {
    active.ctx.resume().catch(() => stop("Audio could not resume. Tap Start to retry."));
  } else if (active || opening) stop("Stopped.");
  else {
    wanted = true;
    start(true);
  }
});

bypass.addEventListener("click", () => {
  bypass.setAttribute("aria-pressed", bypass.getAttribute("aria-pressed") !== "true");
  updateMix();
});
input.addEventListener("change", () => {
  manual = deviceChoices.find(({ deviceId }) => deviceId === input.value);
  stop("Input changed.");
  if (manual) {
    wanted = true;
    start(true);
  }
});

async function deviceChanged() {
  if (opening) return;
  const devices = await listInputs().catch(() => []);
  if (opening || document.hidden) return;
  if (active && (!trackMatches(active.track, active.device) ||
      (devices.length && !devices.some(({ deviceId }) => deviceId === active.device.deviceId)))) {
    stop("USB input disconnected or rerouted.", true);
  }
  if (devices.length || !active) updateInputs(devices);
  if (reconnect && chooseDevice(devices, manual)) start(false);
}

media?.addEventListener("devicechange", deviceChanged);
window.addEventListener("pagehide", () => stop("Stopped."));
document.addEventListener("visibilitychange", () => {
  if (document.hidden && (active || opening || reconnect)) stop("Stopped.");
  else if (!document.hidden) deviceChanged();
});

const axisPosition = (f) => axis.value === "linear" ? f / (rate / 2) :
  Math.log(Math.max(f, 20) / 20) / Math.log(rate / 40);
const frequencyAt = (fraction) => axis.value === "linear" ? fraction * rate / 2 : 20 * (rate / 40) ** fraction;
const floor = -115;
const minFrequency = () => axis.value === "linear" ? 0 : 20;

function render(now) {
  frame = 0;
  if (!active) return;
  if (now - lastFrame >= 31) {
    lastFrame = now;
    const updatePeaks = now - lastPeaks >= 300;
    if (updatePeaks) lastPeaks = now;
    for (let i = 0; i < spectra.length; i++) {
      const item = spectra[i];
      active.analysers[i].getFloatFrequencyData(item.bins);
      if (!updatePeaks) continue;
      const previous = item.peaks;
      item.peaks = findPeaks(item.bins, rate, 4, 5).filter(({ level }) => level > -105).map((peak) => {
        const match = previous.find(({ bin }) => Math.abs(bin - peak.bin) < 3);
        if (match) peak.frequency = match.frequency * 0.6 + peak.frequency * 0.4;
        return peak;
      });
    }
    draw();
  }
  frame = requestAnimationFrame(render);
}

function draw() {
  const width = graph.clientWidth, height = graph.clientHeight;
  if (!width || !height || !spec) return;
  const dpr = devicePixelRatio || 1;
  if (graph.width !== Math.round(width * dpr) || graph.height !== Math.round(height * dpr)) {
    graph.width = Math.round(width * dpr);
    graph.height = Math.round(height * dpr);
  }
  pen.setTransform(dpr, 0, 0, dpr, 0, 0);
  pen.clearRect(0, 0, width, height);
  const x = (f) => 2 + axisPosition(f) * (width - 4);
  const top = 29, bottom = Math.max(top + 6, height - 19);
  const y = (level) => bottom - clamp((level - floor) / -floor, 0, 1) * (bottom - top);
  pen.lineWidth = 1;
  pen.font = "10px system-ui, sans-serif";
  pen.textBaseline = "alphabetic";
  pen.strokeStyle = "#29383e";
  pen.fillStyle = "#aab9bc";
  pen.beginPath();
  for (const level of [-100, -75, -50, -25, 0]) {
    const row = y(level);
    pen.moveTo(0, row);
    pen.lineTo(width, row);
  }
  const ticks = axis.value === "log" ? [20, 100, 1000, 10000, rate / 2] :
    Array.from({ length: 5 }, (_, i) => i * rate / 8);
  ticks.forEach((f, index) => {
    const col = x(f);
    pen.moveTo(col, top);
    pen.lineTo(col, bottom);
    pen.textAlign = index === 0 ? "left" : index === ticks.length - 1 ? "right" : "center";
    pen.fillText(f >= 1000 ? `${+(f / 1000).toFixed(1)}k` : String(f), col, height - 4);
  });
  pen.stroke();
  pen.fillText("dBFS / Hz", width - 4, Math.min(height - 4, top - 4));
  pen.textAlign = "left";
  pen.strokeStyle = "#eab96f66";
  pen.beginPath();
  for (const f of spec.centers ?? spec.voices) {
    pen.moveTo(x(f), top + 2);
    pen.lineTo(x(f), bottom);
  }
  pen.stroke();

  spectra.forEach(({ key, label, color, bins, peaks }, index) => {
    if (view.value !== "both" && view.value !== key) return;
    pen.strokeStyle = pen.fillStyle = color;
    const row = 10 + index * 12;
    pen.fillText(label, 4, row);
    if (!active) return;
    const lastBin = bins.length - 1;
    const slot = rate / (2 * bins.length);
    pen.beginPath();
    for (let col = 2; col < width - 1; col++) {
      const left = frequencyAt((col - 2) / Math.max(1, width - 4));
      const right = frequencyAt(Math.min(1, (col - 1) / Math.max(1, width - 4)));
      const start = clamp(Math.floor(left / slot), 1, lastBin);
      const end = clamp(Math.ceil(right / slot), start + 1, bins.length);
      let level = -Infinity;
      for (let bin = start; bin < end; bin++) level = Math.max(level, bins[bin]);
      if (col === 2) pen.moveTo(col, y(level));
      else pen.lineTo(col, y(level));
    }
    pen.stroke();
    const occupied = [];
    for (const { frequency, level } of peaks) {
      if (frequency < minFrequency()) continue;
      const col = x(frequency);
      const label = frequencyLabel(frequency).replace(" Hz", "");
      const size = pen.measureText(label).width;
      const target = col - size / 2;
      const candidates = [target, ...occupied.flatMap(([l, r]) => [l - size - 4, r + 4])];
      const position = candidates.map((l) => clamp(l, 28, Math.max(28, width - size - 62)))
        .sort((a, b) => Math.abs(a - target) - Math.abs(b - target))
        .find((l) => occupied.every(([a, b]) => l + size + 3 <= a || l >= b + 3));
      if (position === undefined) continue;
      occupied.push([position, position + size]);
      pen.fillText(label, position, row);
      pen.fillRect(col - 1, y(level) - 1, 3, 3);
    }
  });
}

let drag;
graph.addEventListener("pointerdown", (event) => {
  if (mode !== "custom" || !event.isPrimary || event.button !== 0) return;
  const fraction = (event.offsetX - 2) / Math.max(1, graph.clientWidth - 4);
  drag = { start: fraction, bank: axisPosition(spec.centers[0]), pointer: event.pointerId };
  graph.setPointerCapture(event.pointerId);
});
graph.addEventListener("pointermove", (event) => {
  if (mode !== "custom" || drag?.pointer !== event.pointerId) return;
  const fraction = (event.offsetX - 2) / Math.max(1, graph.clientWidth - 4);
  const target = frequencyAt(clamp(drag.bank + fraction - drag.start, 0, 1));
  const { low, high, distribution } = settings.custom;
  const max = rate * 0.495;
  let shift;
  if (distribution === "Log") {
    const span = target < low ? Math.log(low / 20) : Math.log(max / high);
    shift = span > 0 ? Math.log(Math.max(20, target) / low) / span : 0;
  } else {
    const span = target < low ? low - 20 : max - high;
    shift = span > 0 ? (target - low) / span : 0;
  }
  const slider = byId("lab-shift");
  slider.value = Math.round(clamp(shift * 100, -100, 100));
  slider.dispatchEvent(new Event("input"));
});
graph.addEventListener("lostpointercapture", () => { drag = undefined; });

renderControls(globalControls, globals, global);
selectMode(tabs[0]);
new ResizeObserver(draw).observe(graph);
for (const element of [view, axis]) element.addEventListener("change", draw);
if (media) deviceChanged();

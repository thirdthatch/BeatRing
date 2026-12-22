"use strict";

const $ = id => document.getElementById(id);
const stage = $("stage");
const canvas = $("canvas");
const drawing = canvas.getContext("2d");
const ringFields = [...document.querySelectorAll("[data-ring]")];
const bgFields = [...document.querySelectorAll("[data-bg]")];
const ringSettingKeys = ["audible", "deviceId", "spinAnchorAngle", "spinAnchorTime", ...ringFields.map(field => field.dataset.ring)];
const settingsRingKeys = ["id", ...ringSettingKeys];
const MAX_RINGS = 8;
const SETTINGS_VERSION = 2;
// Keep the original storage key so saved scenes survive the app rename.
const SCENE_KEY = "ncs-ring-scene-1";
const hueChoices = [92, 163, 39, 201, 330, 270, 8, 235];
const waveDefaults = {waveMode: "none", waveStrength: 100, waveSpeed: 100, waveCount: 5, foldStrength: 100};
const defaultBg = {x: 50, y: 50, zoom: 108, dim: 0};
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const previewStarted = performance.now() / 1000;

function signedSpin(speed, direction) {
  return direction === "fixed" ? 0 : direction === "counterclockwise" ? -speed : speed;
}

function migrateMarks(marks) {
  // The old "ncs" key was used by the full-rim wave renderer.
  return marks === "ncs" ? "ncs-wave" : marks;
}

function newRing(number, settings = {}) {
  const {name: oldLabel, spinDirection: oldDirection, ...config} = settings;
  if (oldDirection !== undefined) {
    const oldDefault = oldDirection === "clockwise" && config.spinSpeed === 52 &&
      config.spinAnchorAngle === 0 && config.spinAnchorTime === 0;
    config.spinSpeed = oldDefault ? 0 : signedSpin(config.spinSpeed ?? 0, oldDirection);
  }
  const oldCustomName = oldLabel && !["原曲", "ライブ"].includes(oldLabel) && !/^リング \d+$/.test(oldLabel);
  return {
    id: `ring-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`,
    listName: oldCustomName ? oldLabel : "", stageName: oldLabel ?? "",
    hue: hueChoices[number], cycleHue: oldLabel === undefined, x: 50, y: 49, points: 188, radius: 30, gain: 115,
    smoothing: 34, dotSize: 100, rotation: 0, geometry: "circle", particleShape: "sphere",
    spinSpeed: 0, spinAnchorAngle: 0, spinAnchorTime: 0, hideGlobeBack: false,
    offset: 0, audible: false, deviceId: "", micName: "", configured: oldLabel !== undefined,
    ...waveDefaults, ...config,
    marks: migrateMarks(config.marks ?? "ncs-free"),
    motion: new Float32Array(RingSpectrum.BANDS), audio: null, mic: null, job: null,
    player: null, playback: null, trackRequest: null, message: "", error: false,
    revision: 0, micStarted: 0, renderedSpinAngle: 0, renderedSpinTime: 0
  };
}

let saved;
try {
  saved = JSON.parse(localStorage.getItem(SCENE_KEY));
} catch {}
const rings = Array.isArray(saved?.rings)
  ? saved.rings.slice(0, MAX_RINGS).map((ring, index) => newRing(index, ring))
  : [newRing(0)];
const background = {...defaultBg, ...saved?.background};
let backgroundImage;
let backgroundName = "";
let backgroundRevision = 0;
let selected = rings.find(ring => ring.id === saved?.selected) || rings[0] || null;
let showLabels = saved?.showLabels ?? true;
let movingBackground = false;
let presenting = false;
let nativeFullscreen = false;
let drag;
let devices = [];
let pickerRing;
let ringSettingsTarget;
let deleteTarget;
let settingsRead = 0;
let noticeTimer;
let animation = 0;
let lastFrame = 0;
let clock;
let position = 0;
let startAt;
let transportRevision = 0;
let playPending = false;
let playUI;
const trackViews = new Map();

function notify(message) {
  $("notice").textContent = message;
  $("notice").hidden = false;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => { $("notice").hidden = true; }, 4800);
}

function sceneSnapshot(ringKeys) {
  const configs = rings.map(ring => pickRingSettings(ring, ringKeys));
  return {rings: configs, background: {...background}, showLabels, selected: selected?.id ?? null};
}

function pickRingSettings(ring, keys) {
  return Object.fromEntries(keys.map(key => [key, ring[key]]));
}

function saveScene() {
  try {
    const keys = [...settingsRingKeys, "micName", "configured"];
    localStorage.setItem(SCENE_KEY, JSON.stringify(sceneSnapshot(keys)));
  } catch {
    notify("ブラウザの保存領域を利用できません。設定はこのページを開いている間だけ保持されます。");
  }
}

function downloadSettings(data, filename) {
  const file = new Blob([JSON.stringify(data, null, 2) + "\n"], {type: "application/json"});
  const url = URL.createObjectURL(file);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function exportSettings() {
  downloadSettings({format: "BeatRing", version: SETTINGS_VERSION, ...sceneSnapshot(settingsRingKeys)}, "BeatRing-settings.json");
}

function exportRingSettings() {
  if (!selected) return;
  downloadSettings({
    format: "BeatRing-ring", version: SETTINGS_VERSION, ring: pickRingSettings(selected, ringSettingKeys)
  }, "BeatRing-ring-settings.json");
}

function readFields(values, fields, group) {
  if (!values || typeof values !== "object" || Array.isArray(values)) throw new Error("設定JSONの項目が不足しています。");
  return Object.fromEntries(fields.map(field => {
    const key = field.dataset[group];
    const value = values[key];
    let valid;
    if (field.type === "checkbox") valid = typeof value === "boolean";
    else if (field.type === "select-one") valid = [...field.options].some(option => option.value === value);
    else if (field.type === "number" || field.type === "range") {
      valid = Number.isFinite(value) && value >= Number(field.min) && value <= Number(field.max)
        && (field.step !== "1" || Number.isInteger(value));
    } else valid = typeof value === "string" && value.length <= field.maxLength;
    if (!valid) throw new Error("設定JSONの値が正しくありません。");
    return [key, value];
  }));
}

function readRingSettings(config, version) {
  if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error("リング設定が不足しています。");
  const {audible, deviceId, spinAnchorAngle, spinAnchorTime} = config;
  if (typeof audible !== "boolean" || !Number.isFinite(spinAnchorAngle) ||
      Math.abs(spinAnchorAngle) > Number.MAX_SAFE_INTEGER || !Number.isFinite(spinAnchorTime) ||
      spinAnchorTime < 0 || spinAnchorTime > Number.MAX_SAFE_INTEGER ||
      (deviceId !== undefined && (typeof deviceId !== "string" || deviceId.length > 256))) {
    throw new Error("設定JSONの値が正しくありません。");
  }
  if (version === 1 && (!["fixed", "clockwise", "counterclockwise"].includes(config.spinDirection) ||
      !Number.isInteger(config.spinSpeed) || config.spinSpeed < 0 || config.spinSpeed > 180)) {
    throw new Error("設定JSONの値が正しくありません。");
  }
  const fields = {...waveDefaults, ...config, marks: migrateMarks(config.marks)};
  if (version === 1) fields.spinSpeed = signedSpin(config.spinSpeed, config.spinDirection);
  return {
    audible, spinAnchorAngle, spinAnchorTime,
    ...(deviceId === undefined ? {} : {deviceId}),
    ...readFields(fields, ringFields, "ring")
  };
}

function readSettings(data) {
  if (data?.format !== "BeatRing" || (data.version !== 1 && data.version !== SETTINGS_VERSION)) {
    throw new Error("BeatRingで保存した設定JSONを選んでください。");
  }
  if (!Array.isArray(data.rings) || data.rings.length > MAX_RINGS || typeof data.showLabels !== "boolean") {
    throw new Error("設定JSONのリング構成が正しくありません。");
  }
  const ids = new Set();
  const configs = data.rings.map(config => {
    const id = config?.id;
    if (typeof id !== "string" || !/^ring-[a-z0-9-]{1,100}$/i.test(id) || ids.has(id)) {
      throw new Error("設定JSONのリング構成が正しくありません。");
    }
    ids.add(id);
    return {id, ...readRingSettings(config, data.version)};
  });
  return {
    rings: configs, background: readFields(data.background, bgFields, "bg"),
    showLabels: data.showLabels, selected: ids.has(data.selected) ? data.selected : null
  };
}

function assignRingSettings(ring, settings) {
  const {deviceId, ...values} = settings;
  const playbackChanged = ring.audible !== values.audible || (!ring.playback && ring.offset !== values.offset);
  if (deviceId !== undefined && deviceId !== ring.deviceId && !ring.mic && ring.job?.kind !== "mic") {
    ring.deviceId = deviceId;
    ring.micName = "";
  }
  Object.assign(ring, values, {configured: true});
  return playbackChanged;
}

function refreshConfiguredPlayer(ring) {
  stopPlayer(ring);
  if ((playPending || trackPlaying(ring)) && ring.audible) preparePlayer(ring);
}

function applySettings(scene) {
  const existing = new Map(rings.map(ring => [ring.id, ring]));
  const importedIds = new Set(scene.rings.map(config => config.id));
  const available = rings.filter(ring => !importedIds.has(ring.id));
  const added = [];
  const playbackChanges = [];
  const next = scene.rings.map(({id, ...settings}, index) => {
    const previous = existing.get(id) || available.shift();
    if (!previous) {
      const ring = newRing(index, {id, ...settings, configured: true});
      added.push(ring);
      return ring;
    }
    if (assignRingSettings(previous, settings)) playbackChanges.push(previous);
    return previous;
  });

  for (const ring of rings) {
    if (next.includes(ring)) continue;
    if (drag?.ring === ring && stage.hasPointerCapture(drag.pointer)) stage.releasePointerCapture(drag.pointer);
    cancelJob(ring);
    stopPlayer(ring);
    closeMic(ring);
  }
  rings.splice(0, rings.length, ...next);
  selected = next[scene.rings.findIndex(config => config.id === scene.selected)] || next[0] || null;
  Object.assign(background, scene.background);
  showLabels = scene.showLabels;
  $("stage-labels").checked = showLabels;

  if (!fileLength()) pause(false);
  for (const ring of playbackChanges) refreshConfiguredPlayer(ring);
  renderEditor();
  renderBackground();
  updateSources();
  saveScene();
  for (const ring of added) restoreRingSource(ring);
}

async function importSettings(file, target = null) {
  const revision = ++settingsRead;
  try {
    const text = await file.text();
    if (revision !== settingsRead) return;
    const data = JSON.parse(text);
    if (target) {
      if (!rings.includes(target)) return;
      if (data?.format !== "BeatRing-ring" || data.version !== SETTINGS_VERSION) {
        throw new Error("リング設定で書き出したJSONを選んでください。");
      }
      const settings = readRingSettings(data.ring, data.version);
      if (assignRingSettings(target, settings)) refreshConfiguredPlayer(target);
      if (selected === target) renderEditor();
      updateSources();
      saveScene();
      notify("リングの設定を適用しました。");
    } else {
      applySettings(readSettings(data));
      notify("全体の設定を適用しました。");
    }
  } catch (error) {
    if (revision !== settingsRead) return;
    notify(error instanceof SyntaxError ? "JSONを読み込めませんでした。ファイルの形式を確認してください。" : error.message);
  }
}

function saveAsset(key, asset) {
  SavedAssets.save(key, asset).catch(() => notify("音源または画像をブラウザに保存できませんでした。このページでは引き続き使えます。"));
}

function shortStatus(ring) {
  if (ring.job) return ring.job.kind === "file" ? "解析中" : "接続中";
  if (ring.mic) return "ライブ入力";
  if (ring.audio) return "解析済み";
  if (ring.error) return "要確認";
  return "音源なし";
}

function sourceName(ring) {
  return ring.job?.sourceName || ring.audio?.file.name || ring.mic?.track.label || ring.micName;
}

function listName(ring, index) {
  return ring.listName.trim() || sourceName(ring) || `リング ${index + 1}`;
}

function renderList() {
  const list = $("ring-list");
  const focused = document.activeElement;
  const focusedId = focused?.closest("[data-ring-id]")?.dataset.ringId;
  const rows = rings.map((ring, index) => {
    let row = [...list.children].find(item => item.dataset.ringId === ring.id);
    if (!row) {
      row = document.createElement("div");
      row.className = "ring-row";
      row.dataset.ringId = ring.id;
      row.innerHTML = `
        <button type="button" class="ring-select">
          <span class="ring-icon" aria-hidden="true"></span><span class="ring-name"></span><span class="ring-status"></span>
        </button>
        <button type="button" class="button icon quiet ring-delete">
          <svg aria-hidden="true"><use href="#i-trash"/></svg>
        </button>`;
      row.firstElementChild.addEventListener("click", () => selectRing(ring));
      row.lastElementChild.addEventListener("click", () => requestDelete(ring));
    }
    const name = listName(ring, index);
    const [select, remove] = row.children;
    row.classList.toggle("active", ring === selected);
    select.setAttribute("aria-pressed", String(ring === selected));
    row.style.setProperty("--ring-color", RingStage.color(ring.hue));
    select.children[1].textContent = name;
    select.children[1].title = name;
    select.children[2].textContent = shortStatus(ring);
    select.children[2].classList.toggle("live", Boolean(ring.mic));
    remove.title = `${name}を削除`;
    remove.setAttribute("aria-label", remove.title);
    return row;
  });
  if (rows.length !== list.children.length || rows.some((row, i) => row !== list.children[i])) {
    list.replaceChildren(...rows);
    if (focusedId && focused.isConnected) focused.focus();
  }
  $("ring-count").textContent = rings.length;
  $("add").disabled = rings.length >= MAX_RINGS;
  $("arrange").disabled = !rings.length;
  $("empty-rings").hidden = Boolean(rings.length);
  syncTrackViews();
}

function renderSource() {
  const ring = selected;
  const status = $("stage-status");
  const isLive = rings.some(candidate => candidate.mic);
  status.classList.toggle("is-live", isLive);
  status.querySelector("span").textContent = isLive ? "ライブ入力中" : rings.length ? "プレビュー" : "リングなし";
  if (!ring) return;
  $("ring-list-name").placeholder = sourceName(ring) || "音源名を使用";
  $("source-status").textContent = ring.message || (ring.mic
    ? ring.mic.track.label || "マイクで入力中"
    : ring.audio ? `${ring.audio.file.name} ・ ${ring.audio.reused ? "保存済みの解析を使用" : "解析済み"}` : "音源を選択");
  $("source-status").classList.toggle("error", ring.error);
  $("analysis-progress").hidden = ring.job?.kind !== "file";
  $("analysis-progress").value = ring.job?.progress || 0;
  $("file-options").hidden = !ring.audio;
  $("audible").checked = ring.audible;
  $("mic-device-field").hidden = !devices.length;
  const deviceSelect = $("mic-device");
  deviceSelect.replaceChildren(new Option("既定のマイク", ""), ...devices.map((device, index) =>
    new Option(device.label || `マイク ${index + 1}`, device.deviceId)));
  deviceSelect.value = ring.deviceId;
  $("microphone").querySelector("span").textContent = ring.job?.kind === "mic"
    ? "接続を取消" : ring.mic ? "マイクを停止" : "マイクを開始";
}

function renderReadout(field) {
  const output = document.querySelector(`output[data-for="${field.id}"]`);
  if (!output) return;
  const value = Math.round(Number(field.value));
  if (field.id === "spin-speed") {
    output.value = value === 0 ? "0°/秒" : `${value > 0 ? "+" : "−"}${Math.abs(value)}°/秒`;
    return;
  }
  const suffix = field.id === "rotation" ? "°" : ["points", "wave-count"].includes(field.id) ? "" : "%";
  output.value = `${value}${suffix}`;
}

function renderHue() {
  const rotation = selected.hue * Math.PI / 180;
  $("hue-wheel").style.setProperty("--current-hue", RingStage.color(selected.hue));
  $("hue-marker").style.left = `${50 + 42.75 * Math.cos(rotation)}%`;
  $("hue-marker").style.top = `${50 + 42.75 * Math.sin(rotation)}%`;
}

function hasParticles(ring) {
  return ring.marks !== "line" && ring.marks !== "bars";
}

function renderParticleControls() {
  const particles = hasParticles(selected);
  const noWave = selected.waveMode === "none";
  $("wave-strength").disabled = $("wave-speed").disabled = noWave;
  $("wave-count").disabled = noWave || selected.waveMode === "pulse";
  $("fold-strength").closest("label").hidden = !["globe", "ncs-free"].includes(selected.marks);
  $("particle-shape").disabled = !particles;
  $("spin-speed").disabled = !particles;
  $("globe-back-control").hidden = selected.marks !== "globe";
}

function renderEditor() {
  $("inspector").hidden = !selected;
  if (!selected) {
    renderSource();
    return;
  }
  for (const field of ringFields) {
    if (field.type === "checkbox") field.checked = selected[field.dataset.ring];
    else field.value = selected[field.dataset.ring];
    renderReadout(field);
  }
  renderHue();
  renderParticleControls();
  renderSource();
}

function renderBackground() {
  for (const field of bgFields) {
    field.value = background[field.dataset.bg];
    renderReadout(field);
  }
  $("background-name").textContent = backgroundName || "背景画像を選択";
  $("move-background").setAttribute("aria-pressed", String(movingBackground));
  $("drag-hint").textContent = movingBackground ? "背景をドラッグして配置" : "リングをドラッグして配置";
}

function updateSources() {
  renderList();
  renderSource();
  renderTransport();
  invalidate();
}

function selectRing(ring) {
  if (ring === selected) return;
  selected = ring;
  renderEditor();
  renderList();
  saveScene();
}

function cancelJob(ring) {
  if (!ring.job) return;
  ring.job.controller.abort();
  ring.job = null;
  ring.revision++;
}

function beginJob(ring, kind, message, sourceName) {
  cancelJob(ring);
  const job = {controller: new AbortController(), kind, progress: 0, sourceName};
  ring.job = job;
  ring.revision++;
  ring.message = message;
  ring.error = false;
  updateSources();
  return job;
}

function closeMic(ring) {
  ring.mic?.close();
  ring.mic = null;
}

function errorFor(error, fallback) {
  if (error.name === "NotAllowedError") return "ブラウザまたはOSでマイクの使用を許可してください。";
  if (error.name === "NotFoundError" || error.name === "OverconstrainedError") return "選択したマイクが見つかりません。";
  if (error.name === "NotReadableError") return "マイクを開けません。入力機器を確認してください。";
  if (error.name === "EncodingError" || error.name === "DataError") return "このファイルから音声を読み込めませんでした。別の形式を試してください。";
  return error.name === "Error" && error.message ? error.message : fallback;
}

async function setFile(ring, file) {
  if (!ring || !rings.includes(ring)) return;
  const job = beginJob(ring, "file", `${file.name} を準備しています…`, file.name);
  try {
    const audio = await AudioFiles.load(file, rings.map(item => item.audio), job.controller.signal, progress => {
      job.progress = progress;
      if (ring === selected && ring.job === job) {
        $("analysis-progress").value = progress;
        $("source-status").textContent = `${file.name} を解析中 · ${Math.floor(progress * 100)}%`;
      }
    });
    if (ring.job !== job) return;
    stopPlayer(ring);
    clearTrackPlayback(ring);
    closeMic(ring);
    ring.audio = audio;
    ring.micName = "";
    ring.configured = true;
    ring.motion.fill(0);
    ring.message = "";
    const {data, rms, duration, key, version} = audio;
    saveAsset(ring.id, {file, data, rms, duration, key, version});
    saveScene();
    if (startAt !== undefined && ring.audible) preparePlayer(ring);
  } catch (error) {
    if (ring.job !== job) return;
    ring.error = true;
    ring.message = errorFor(error, "ファイルの解析に失敗しました。");
  } finally {
    if (ring.job === job) {
      ring.job = null;
      updateSources();
    }
  }
}

async function refreshDevices() {
  try {
    devices = (await navigator.mediaDevices?.enumerateDevices() || [])
      .filter(device => device.kind === "audioinput" && device.deviceId && device.deviceId !== "default");
    renderSource();
  } catch {}
}

async function setMic(ring, deviceId) {
  const inputName = devices.find(device => device.deviceId === deviceId)?.label || "マイク";
  const job = beginJob(ring, "mic", "マイクの接続を待っています…", inputName);
  try {
    const mic = await AudioFiles.microphone(deviceId);
    if (ring.job !== job) {
      mic.close();
      return;
    }
    stopPlayer(ring);
    clearTrackPlayback(ring);
    closeMic(ring);
    ring.audio = null;
    ring.mic = mic;
    ring.deviceId = deviceId;
    ring.micName = mic.track.label || inputName;
    ring.configured = true;
    ring.micStarted = performance.now() / 1000;
    ring.motion.fill(0);
    ring.message = "";
    mic.track.addEventListener("ended", () => {
      if (ring.mic !== mic) return;
      closeMic(ring);
      ring.error = true;
      ring.message = "マイクの接続が切れました。";
      updateSources();
    });
    saveAsset(ring.id, null);
    saveScene();
    refreshDevices();
  } catch (error) {
    if (ring.job !== job) return;
    ring.error = true;
    ring.message = errorFor(error, "マイクを接続できませんでした。");
  } finally {
    if (ring.job === job) {
      ring.job = null;
      updateSources();
    }
  }
}

async function restoreRingSource(ring) {
  const revision = ring.revision;
  try {
    const asset = await SavedAssets.read(ring.id);
    if (ring.revision !== revision || !asset || !rings.includes(ring)) return;
    if (asset.version === RingSpectrum.VERSION) {
      ring.audio = {...asset, reused: true};
      updateSources();
      if (startAt !== undefined && ring.audible) preparePlayer(ring);
    } else {
      await setFile(ring, asset.file);
    }
  } catch {}
}

function fileLength() {
  return Math.max(0, ...rings.map(ring => ring.audio ? ring.audio.duration - ring.offset : 0));
}

function timeNow() {
  return startAt === undefined ? position : position + Math.max(0, clock.currentTime - startAt);
}

function trackStartAt(ring) {
  return ring.playback ? ring.playback.startAt : startAt;
}

function trackTimeNow(ring) {
  if (!ring.playback) return timeNow() + ring.offset;
  const playback = ring.playback;
  return playback.startAt === undefined ? playback.position
    : playback.position + Math.max(0, clock.currentTime - playback.startAt);
}

function trackPlaying(ring) {
  return Boolean(ring.audio && trackStartAt(ring) !== undefined && trackTimeNow(ring) < ring.audio.duration);
}

function clearTrackPlayback(ring) {
  ring.playback = null;
  ring.trackRequest = null;
}

function formatTime(seconds) {
  const secondsInt = Math.max(0, Math.floor(seconds));
  return `${Math.floor(secondsInt / 60)}:${String(secondsInt % 60).padStart(2, "0")}`;
}

function syncTrackViews() {
  const list = $("track-player-list");
  const focused = document.activeElement;
  const fileRings = rings.filter(ring => ring.audio);
  for (const ring of trackViews.keys()) {
    if (!fileRings.includes(ring)) trackViews.delete(ring);
  }
  const rows = fileRings.map(ring => {
    let view = trackViews.get(ring);
    if (!view) {
      const row = $("track-player-template").content.firstElementChild.cloneNode(true);
      view = {
        row, name: row.querySelector(".track-name"), play: row.querySelector(".track-play"),
        current: row.querySelector(".track-current"), seek: row.querySelector(".track-seek"),
        end: row.querySelector(".track-end"), audible: row.querySelector(".track-audible")
      };
      row.dataset.ringId = ring.id;
      view.play.addEventListener("click", () => toggleTrackPlayback(ring));
      view.seek.addEventListener("input", () => seekTrack(ring, Number(view.seek.value)));
      view.audible.addEventListener("click", () => setAudible(ring, !ring.audible));
      trackViews.set(ring, view);
    }
    const name = listName(ring, rings.indexOf(ring));
    view.name.textContent = name;
    view.name.title = ring.audio.file.name;
    view.row.style.setProperty("--track-color", RingStage.color(ring.hue));
    view.seek.setAttribute("aria-label", `${name}の再生位置`);
    view.seek.max = ring.audio.duration;
    view.end.value = formatTime(ring.audio.duration);
    view.running = undefined;
    view.sound = undefined;
    return view.row;
  });
  if (rows.length !== list.children.length || rows.some((row, i) => row !== list.children[i])) {
    list.replaceChildren(...rows);
    if (focused?.isConnected && list.contains(focused)) focused.focus();
  }
  $("track-players").hidden = !rows.length;
  renderTrackViews();
}

function renderTrackViews() {
  for (const [ring, view] of trackViews) {
    const current = clamp(trackTimeNow(ring), 0, ring.audio.duration);
    view.seek.value = current;
    view.current.value = formatTime(current);
    const running = trackPlaying(ring) || Boolean(ring.trackRequest);
    if (view.running !== running) {
      view.running = running;
      view.play.querySelector("use").setAttribute("href", running ? "#i-pause" : "#i-play");
      const label = `${view.name.textContent}を${running ? "一時停止" : "再生"}`;
      view.play.setAttribute("aria-label", label);
      view.play.setAttribute("aria-pressed", String(running));
      view.play.title = label;
    }
    if (view.sound !== ring.audible) {
      view.sound = ring.audible;
      view.audible.querySelector("use").setAttribute("href", ring.audible ? "#i-volume" : "#i-muted");
      view.audible.setAttribute("aria-pressed", String(ring.audible));
      view.audible.setAttribute("aria-label", `${view.name.textContent}の音声出力`);
      view.audible.title = ring.audible ? "音声をミュート" : "音声のミュートを解除";
    }
  }
}

function renderTransport() {
  const length = fileLength();
  const seek = $("seek");
  const current = Math.min(timeNow(), length);
  seek.max = length || 1;
  seek.value = current;
  seek.disabled = !length;
  $("restart").disabled = !length;
  $("current-time").value = formatTime(current);
  $("end-time").value = formatTime(length);
  $("play").disabled = !length && !playPending && startAt === undefined;
  const running = startAt !== undefined || playPending;
  if (running !== playUI) {
    playUI = running;
    $("play").querySelector("use").setAttribute("href", running ? "#i-pause" : "#i-play");
    $("play").setAttribute("aria-label", running ? "ファイルを一時停止" : "ファイルを一斉再生");
  }
  renderTrackViews();
}

function stopPlayer(ring) {
  const player = ring.player;
  ring.player = null;
  if (!player) return;
  const {node, volume} = player;
  node.onended = null;
  try { node.stop(); } catch {}
  node.disconnect();
  volume.disconnect();
  setPlaybackVolume();
}

function setPlaybackVolume() {
  const players = rings.map(ring => ring.player).filter(Boolean);
  for (const {volume} of players) volume.gain.value = .85 / players.length;
}

async function getBuffer(audio) {
  if (audio.buffer) return audio.buffer;
  audio.decoding ||= AudioFiles.decode(audio.file);
  try {
    audio.buffer = await audio.decoding;
    return audio.buffer;
  } finally {
    audio.decoding = null;
  }
}

function startPlayer(ring) {
  stopPlayer(ring);
  if (!ring.audible || !ring.audio?.buffer || !trackPlaying(ring)) return;
  const duration = ring.audio.buffer.duration;
  const current = trackTimeNow(ring);
  const when = Math.max(trackStartAt(ring), clock.currentTime) + Math.max(0, -current);
  const offset = Math.max(0, current);
  if (offset >= duration) return;
  const node = clock.createBufferSource();
  const volume = clock.createGain();
  node.buffer = ring.audio.buffer;
  node.connect(volume).connect(clock.destination);
  node.onended = () => {
    if (ring.player?.node === node) ring.player = null;
    node.disconnect();
    volume.disconnect();
    setPlaybackVolume();
  };
  ring.player = {node, volume};
  setPlaybackVolume();
  node.start(when, offset);
}

async function preparePlayer(ring, schedule = true) {
  const audio = ring.audio;
  if (!audio || !ring.audible) return;
  try {
    await getBuffer(audio);
    if (schedule && ring.audio === audio && ring.audible && rings.includes(ring)) startPlayer(ring);
  } catch {
    if (ring.audio !== audio || !rings.includes(ring)) return;
    ring.audible = false;
    ring.error = true;
    ring.message = "音声を再生できませんでした。リングの表示は続けられます。";
    saveScene();
    updateSources();
  }
}

function setAudible(ring, audible) {
  ring.audible = audible;
  if (audible) preparePlayer(ring);
  else stopPlayer(ring);
  if (ring === selected) renderSource();
  renderTransport();
  saveScene();
}

function cancelPendingGroup() {
  if (playPending) {
    transportRevision++;
    playPending = false;
  }
}

function pause(includeTracks = true) {
  position = Math.min(timeNow(), fileLength());
  startAt = undefined;
  transportRevision++;
  playPending = false;
  for (const ring of rings) {
    if (!includeTracks && ring.playback) continue;
    if (ring.playback && ring.audio) ring.playback = {position: clamp(trackTimeNow(ring), 0, ring.audio.duration)};
    ring.trackRequest = null;
    stopPlayer(ring);
  }
  renderTransport();
  invalidate();
}

async function togglePlayback() {
  if (playPending || startAt !== undefined) {
    pause();
    return;
  }
  if (!fileLength()) return;
  const revision = ++transportRevision;
  playPending = true;
  renderTransport();
  try {
    clock = await AudioFiles.resume();
    await Promise.all(rings.map(ring => preparePlayer(ring, false)));
    if (revision !== transportRevision || !fileLength()) return;
    if (position >= fileLength() - .002) position = 0;
    startAt = clock.currentTime + .045;
    for (const ring of rings) {
      clearTrackPlayback(ring);
      startPlayer(ring);
    }
  } catch (error) {
    notify(errorFor(error, "ファイルの再生を開始できませんでした。"));
  } finally {
    if (revision === transportRevision) playPending = false;
    renderTransport();
    invalidate();
  }
}

function seekTo(seconds) {
  position = clamp(seconds, 0, fileLength());
  if (startAt !== undefined) startAt = clock.currentTime + .025;
  for (const ring of rings) {
    clearTrackPlayback(ring);
    ring.motion.fill(0);
    startPlayer(ring);
  }
  renderTransport();
  invalidate();
}

async function toggleTrackPlayback(ring) {
  if (!ring.audio) return;
  cancelPendingGroup();
  const current = clamp(trackTimeNow(ring), 0, ring.audio.duration);
  if (ring.trackRequest || trackPlaying(ring)) {
    ring.trackRequest = null;
    ring.playback = {position: current};
    stopPlayer(ring);
    renderTransport();
    invalidate();
    return;
  }
  const request = {};
  const audio = ring.audio;
  ring.trackRequest = request;
  ring.playback = {position: current >= audio.duration - .002 ? 0 : current};
  renderTransport();
  try {
    clock = await AudioFiles.resume();
    if (ring.trackRequest !== request || !rings.includes(ring)) return;
    await preparePlayer(ring, false);
    if (ring.trackRequest !== request || ring.audio !== audio || !rings.includes(ring)) return;
    ring.playback.startAt = clock.currentTime + .025;
    startPlayer(ring);
  } catch (error) {
    if (ring.trackRequest === request) notify(errorFor(error, "音源を再生できませんでした。"));
  } finally {
    if (ring.trackRequest === request) ring.trackRequest = null;
    renderTransport();
    invalidate();
  }
}

function seekTrack(ring, seconds) {
  if (!ring.audio) return;
  cancelPendingGroup();
  const running = trackPlaying(ring);
  ring.trackRequest = null;
  ring.playback = {
    position: clamp(seconds, 0, ring.audio.duration),
    startAt: running && seconds < ring.audio.duration ? clock.currentTime + .025 : undefined
  };
  ring.motion.fill(0);
  startPlayer(ring);
  renderTransport();
  invalidate();
}

function frame(now) {
  animation = 0;
  if (startAt !== undefined && timeNow() >= fileLength()) pause(false);
  let updateTracks = startAt !== undefined;
  let tracksPlaying = false;
  for (const ring of trackViews.keys()) {
    if (ring.playback?.startAt === undefined) continue;
    updateTracks = true;
    if (trackPlaying(ring)) tracksPlaying = true;
    else {
      ring.playback = {position: ring.audio.duration};
      stopPlayer(ring);
    }
  }
  if (updateTracks) renderTransport();
  const active = startAt !== undefined || tracksPlaying || rings.some(ring => ring.mic);
  const preview = !presenting && rings.every(ring => !ring.audio && !ring.mic);
  const delta = active && lastFrame ? clamp((now - lastFrame) / 1000, .001, .2) : 1;
  lastFrame = active ? now : 0;
  RingStage.draw(canvas, drawing, stage.clientWidth, stage.clientHeight, rings, background, backgroundImage,
    timeNow(), delta, {labels: showLabels, playing: startAt !== undefined, fileTime: trackTimeNow, filePlaying: trackPlaying, now: now / 1000,
      preview, previewTime: Math.max(0, now / 1000 - previewStarted)});
  if (active || (preview && rings.some(ring =>
    (hasParticles(ring) && ring.spinSpeed !== 0) ||
    (ring.waveMode !== "none" && ring.waveStrength && ring.waveSpeed && ring.gain &&
      !["ncs-wave", "ncs-point", "ncs-reference"].includes(ring.marks))))) {
    invalidate();
  }
}

function invalidate() {
  if (!animation) animation = requestAnimationFrame(frame);
}

function backgroundImageFrom(src) {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error("この画像を開けませんでした。"));
    image.src = src;
  });
}

async function setBackground(file, {restore = false, reset = false} = {}) {
  if (file?.size > 35 * 1024 * 1024) {
    notify("背景画像は35 MB以内にしてください。");
    return;
  }
  const revision = ++backgroundRevision;
  const objectUrl = file && URL.createObjectURL(file);
  try {
    const image = await backgroundImageFrom(objectUrl || "assets/night-lake.jpg");
    if (revision !== backgroundRevision) return;
    backgroundImage = image;
    backgroundName = file?.name || "";
    if (!restore) {
      Object.assign(background, defaultBg);
      saveAsset("$background", file);
      saveScene();
    }
    if (reset) movingBackground = false;
    renderBackground();
    invalidate();
  } catch (error) {
    if (revision === backgroundRevision) notify(error.message);
  } finally {
    if (objectUrl) URL.revokeObjectURL(objectUrl);
  }
}

async function restoreBackground() {
  await setBackground(null, {restore: true});
  if (!saved || backgroundRevision !== 1) return;
  try {
    const asset = await SavedAssets.read("$background");
    if (asset && backgroundRevision === 1) await setBackground(asset, {restore: true});
  } catch {}
}

function stagePoint(event) {
  const rect = stage.getBoundingClientRect();
  return {x: event.clientX - rect.left, y: event.clientY - rect.top, w: rect.width, h: rect.height};
}

stage.addEventListener("pointerdown", event => {
  if (presenting || drag || event.button !== 0) return;
  const {x, y, w, h} = stagePoint(event);
  const ring = movingBackground ? null : RingStage.hit(rings, x, y, w, h, selected);
  if (!ring && (!movingBackground || !backgroundImage)) return;
  if (ring) selectRing(ring);
  const target = ring || background;
  drag = {pointer: event.pointerId, ring, x, y, startX: target.x, startY: target.y};
  stage.setPointerCapture(event.pointerId);
  stage.classList.add("is-dragging");
});

stage.addEventListener("pointermove", event => {
  if (presenting) return;
  const {x, y, w, h} = stagePoint(event);
  if (!drag) {
    const grab = movingBackground || RingStage.hit(rings, x, y, w, h, selected);
    stage.classList.toggle("is-grab", Boolean(grab));
    return;
  }
  if (drag.pointer !== event.pointerId) return;
  const target = drag.ring || background;
  const bounds = drag.ring ? null : RingStage.backgroundBounds(backgroundImage, background, w, h);
  const spanX = bounds ? w - bounds.w : w;
  const spanY = bounds ? h - bounds.h : h;
  if (Math.abs(spanX) > 1) target.x = clamp(drag.startX + (x - drag.x) / spanX * 100, 0, 100);
  if (Math.abs(spanY) > 1) target.y = clamp(drag.startY + (y - drag.y) / spanY * 100, 0, 100);
  if (drag.ring && (target.x !== drag.startX || target.y !== drag.startY)) target.configured = true;
  const fields = drag.ring
    ? ringFields.filter(field => ["x", "y"].includes(field.dataset.ring))
    : bgFields.filter(field => ["x", "y"].includes(field.dataset.bg));
  for (const field of fields) {
    field.value = target[field.dataset.ring || field.dataset.bg];
    renderReadout(field);
  }
  invalidate();
});

stage.addEventListener("lostpointercapture", event => {
  if (drag?.pointer !== event.pointerId) return;
  drag = null;
  stage.classList.remove("is-dragging");
  saveScene();
});

async function togglePresentation() {
  if (presenting) {
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
    } finally {
      if (presenting) setPresentation(false);
    }
    return;
  }
  setPresentation(true);
  if (stage.requestFullscreen) {
    try {
      await stage.requestFullscreen();
      nativeFullscreen = Boolean(document.fullscreenElement);
    } catch {}
  }
}

function setPresentation(on) {
  presenting = on;
  if (!on) nativeFullscreen = false;
  document.body.classList.toggle("presenting", on);
  $("fullscreen").setAttribute("aria-pressed", String(on));
  if (on) {
    stage.focus({preventScroll: true});
    $("stage-status").setAttribute("aria-hidden", "true");
  } else {
    $("stage-status").removeAttribute("aria-hidden");
    $("fullscreen").focus({preventScroll: true});
  }
  invalidate();
}

document.addEventListener("fullscreenchange", () => {
  if (document.fullscreenElement === stage) nativeFullscreen = true;
  if (!document.fullscreenElement && nativeFullscreen) setPresentation(false);
});

function arrange() {
  if (!rings.length) return;
  const columns = rings.length <= 2 ? rings.length : rings.length <= 4 ? 2 : rings.length <= 6 ? 3 : 4;
  const rows = Math.ceil(rings.length / columns);
  rings.forEach((ring, index) => {
    const row = Math.floor(index / columns);
    const rowSize = Math.min(columns, rings.length - row * columns);
    ring.x = rowSize === 1 ? 50 : 50 + (index % columns - (rowSize - 1) / 2) * (86 / rowSize);
    ring.y = rows === 1 ? 49 : 27 + row * 46;
    ring.radius = rows > 1 ? Math.min(16, ring.radius) : ring.radius;
  });
  renderEditor();
  saveScene();
  invalidate();
}

function changeHue(event) {
  if (!selected) return;
  const bounds = $("hue-wheel").getBoundingClientRect();
  const angle = Math.atan2(event.clientY - bounds.top - bounds.height / 2,
    event.clientX - bounds.left - bounds.width / 2) * 180 / Math.PI;
  selected.hue = (Math.round(angle) + 360) % 360;
  selected.configured = true;
  $("hue-number").value = selected.hue;
  renderHue();
  renderList();
  invalidate();
}

$("hue-wheel").addEventListener("pointerdown", event => {
  if (event.button !== 0) return;
  event.currentTarget.setPointerCapture(event.pointerId);
  changeHue(event);
});
$("hue-wheel").addEventListener("pointermove", event => {
  if (event.currentTarget.hasPointerCapture(event.pointerId)) changeHue(event);
});
$("hue-wheel").addEventListener("lostpointercapture", saveScene);

for (const field of ringFields) {
  const {ring: key} = field.dataset;
  field.addEventListener("input", () => {
    if (!selected) return;
    if (field.type === "number" && !field.validity.valid) return;
    if (field.type === "number" && !field.value) return;
    if (key === "spinSpeed") {
      selected.spinAnchorAngle = selected.renderedSpinAngle;
      selected.spinAnchorTime = selected.renderedSpinTime;
    }
    if (field.type === "checkbox") selected[key] = field.checked;
    else if (field.type === "range" || field.type === "number") selected[key] = Number(field.value);
    else selected[key] = field.value;
    selected.configured = true;
    if (key === "hue") renderHue();
    if (key === "marks" || key === "waveMode") renderParticleControls();
    if (key === "listName" || key === "hue") renderList();
    if (key === "offset") {
      if (!selected.playback) startPlayer(selected);
      renderTransport();
    }
    renderReadout(field);
    saveScene();
    invalidate();
  });
  if (field.type === "number") {
    field.addEventListener("change", () => { if (selected) field.value = selected[key]; });
  }
}
for (const field of bgFields) {
  field.addEventListener("input", () => {
    background[field.dataset.bg] = Number(field.value);
    renderReadout(field);
    saveScene();
    invalidate();
  });
}

function newRingPosition() {
  if (!rings.length) return {};
  const first = rings[0];
  if (rings.length === 1 && first.x === 50 && first.y === 49) {
    first.x = 28;
    first.radius = Math.min(first.radius, 26);
    return {x: 72, radius: first.radius};
  }
  const grid = [[50, 72], [50, 30], [28, 75], [72, 75], [28, 25], [72, 25], [50, 50]];
  const clearance = ([x, y]) => Math.min(...rings.map(ring => Math.hypot((ring.x - x) * 1.6, ring.y - y)));
  grid.sort((left, right) => clearance(right) - clearance(left));
  const [x, y] = grid[0];
  return {x, y, radius: 14};
}

$("add").addEventListener("click", () => {
  if (rings.length >= MAX_RINGS) return;
  const ring = newRing(rings.length, newRingPosition());
  rings.push(ring);
  selectRing(ring);
  updateSources();
});

function deleteRing(ring) {
  const index = rings.indexOf(ring);
  if (index === -1) return;
  if (drag?.ring === ring && stage.hasPointerCapture(drag.pointer)) stage.releasePointerCapture(drag.pointer);
  cancelJob(ring);
  ring.trackRequest = null;
  stopPlayer(ring);
  closeMic(ring);
  rings.splice(index, 1);
  if (!fileLength()) pause(false);
  if (ring === selected) selectRing(rings[index] || rings.at(-1) || null);
  else saveScene();
  saveAsset(ring.id, null);
  updateSources();
  const next = $("ring-list").children[Math.min(index, rings.length - 1)];
  (next?.firstElementChild || $("add")).focus();
}

function requestDelete(ring) {
  if (!(ring.configured || ring.audio || ring.mic || ring.job)) {
    deleteRing(ring);
    return;
  }
  const dialog = $("confirm-delete");
  deleteTarget = ring;
  $("delete-description").textContent = `「${listName(ring, rings.indexOf(ring))}」を一覧から削除します。`;
  dialog.returnValue = "cancel";
  dialog.showModal();
}

$("confirm-delete").addEventListener("close", event => {
  const target = deleteTarget;
  deleteTarget = null;
  if (target && event.currentTarget.returnValue === "delete") deleteRing(target);
});

$("choose-audio").addEventListener("click", () => {
  if (!selected) return;
  pickerRing = selected;
  $("audio-file").click();
});
$("audio-file").addEventListener("change", event => {
  const [file] = event.target.files;
  if (file) setFile(pickerRing, file);
  event.target.value = "";
});
$("microphone").addEventListener("click", () => {
  const ring = selected;
  if (!ring) return;
  if (ring.job?.kind === "mic") {
    cancelJob(ring);
    ring.message = "";
    updateSources();
  } else if (ring.mic) {
    closeMic(ring);
    ring.message = "";
    ring.error = false;
    updateSources();
  } else {
    setMic(ring, ring.deviceId);
  }
});
$("mic-device").addEventListener("change", event => {
  if (!selected) return;
  const deviceId = event.target.value;
  if (selected.mic || selected.job?.kind === "mic") setMic(selected, deviceId);
  else {
    selected.deviceId = deviceId;
    selected.micName = devices.find(device => device.deviceId === deviceId)?.label || "マイク";
    selected.configured = true;
    saveScene();
    updateSources();
  }
});
navigator.mediaDevices?.addEventListener("devicechange", refreshDevices);
$("audible").addEventListener("change", event => {
  if (selected) setAudible(selected, event.target.checked);
});

for (const type of ["dragenter", "dragover", "drop"]) {
  stage.addEventListener(type, event => {
    if (!event.dataTransfer.types.includes("Files")) return;
    event.preventDefault();
    if (type !== "drop" || presenting) return;
    const [file] = event.dataTransfer.files;
    if (!file) return;
    const {x, y, w, h} = stagePoint(event);
    if (file.type.startsWith("image/")) setBackground(file);
    else if (selected) setFile(RingStage.hit(rings, x, y, w, h, selected) || selected, file);
    else notify("「追加」でリングを作成してから音源をドロップしてください。");
  });
}

$("choose-background").addEventListener("click", () => $("background-file").click());
$("background-file").addEventListener("change", event => {
  const [file] = event.target.files;
  if (file) setBackground(file);
  event.target.value = "";
});
$("reset-background").addEventListener("click", () => setBackground(null, {reset: true}));
$("move-background").addEventListener("click", () => {
  movingBackground = !movingBackground;
  renderBackground();
});
$("stage-labels").checked = showLabels;
$("stage-labels").addEventListener("change", event => {
  showLabels = event.target.checked;
  saveScene();
  invalidate();
});
$("help").addEventListener("click", () => $("instructions").showModal());
$("save-settings").addEventListener("click", exportSettings);
$("load-settings").addEventListener("click", () => $("settings-file").click());
$("settings-file").addEventListener("change", event => {
  const [file] = event.target.files;
  event.target.value = "";
  if (file) importSettings(file);
});
$("save-ring-settings").addEventListener("click", exportRingSettings);
$("load-ring-settings").addEventListener("click", () => {
  if (!selected) return;
  ringSettingsTarget = selected;
  $("ring-settings-file").click();
});
$("ring-settings-file").addEventListener("change", event => {
  const [file] = event.target.files;
  const target = ringSettingsTarget;
  ringSettingsTarget = null;
  event.target.value = "";
  if (file && target) importSettings(file, target);
});
$("arrange").addEventListener("click", arrange);
$("fullscreen").addEventListener("click", togglePresentation);
$("play").addEventListener("click", togglePlayback);
$("restart").addEventListener("click", () => seekTo(0));
$("seek").addEventListener("input", event => seekTo(Number(event.target.value)));
$("ring-form").addEventListener("submit", event => event.preventDefault());

document.addEventListener("keydown", event => {
  if (event.repeat || event.isComposing || event.altKey || event.ctrlKey || event.metaKey ||
      document.querySelector("dialog[open]") || event.target.closest("input, select, textarea")) return;
  if (event.key.toLowerCase() === "f" || (presenting && event.key === "Escape")) {
    event.preventDefault();
    togglePresentation();
  } else if ((event.code === "Space" || event.key === " ") && !event.target.closest("button, summary, a")) {
    event.preventDefault();
    togglePlayback();
  }
});

new ResizeObserver(invalidate).observe(stage);
renderEditor();
renderList();
renderBackground();
renderTransport();
invalidate();
if (saved?.rings?.length) rings.forEach(restoreRingSource);
restoreBackground();
refreshDevices();

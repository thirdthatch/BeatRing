"use strict";

const AudioFiles = (() => {
  const {FFT_SIZE, VERSION, createAnalyzer, analyzeFile} = RingSpectrum;
  let context;

  function getContext() {
    const Context = window.AudioContext || window.webkitAudioContext;
    if (!Context) throw new Error("このブラウザは Web Audio に対応していません。");
    context ||= new Context();
    return context;
  }

  async function resume() {
    const ctx = getContext();
    if (ctx.state !== "running") await ctx.resume();
    return ctx;
  }

  function checkLength(buffer) {
    if (!buffer.duration || buffer.duration > 900) throw new Error("音源は15分以内にしてください。");
    return buffer;
  }

  async function decode(file) {
    return checkLength(await getContext().decodeAudioData(await file.arrayBuffer()));
  }

  function monoSamples(buffer) {
    if (buffer.numberOfChannels === 1) return buffer.getChannelData(0).slice();
    const mono = new Float32Array(buffer.length);
    const weight = 1 / buffer.numberOfChannels;
    for (let channel = 0; channel < buffer.numberOfChannels; channel++) {
      const data = buffer.getChannelData(channel);
      for (let i = 0; i < data.length; i++) mono[i] += data[i] * weight;
    }
    return mono;
  }

  async function analyze(buffer, signal, onProgress) {
    let samples = monoSamples(buffer);
    let worker;
    try {
      if (location.protocol !== "file:" && typeof Worker === "function") {
        worker = new Worker("analysis-worker.js");
        return await new Promise((resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), {once: true});
          worker.onmessage = ({data}) => {
            if (data.result) resolve(data.result);
            else onProgress(data.progress);
          };
          worker.onerror = () => reject(new Error("ファイルを解析できませんでした。"));
          worker.postMessage({samples, sampleRate: buffer.sampleRate}, [samples.buffer]);
        });
      }
      const job = analyzeFile(samples, buffer.sampleRate);
      let frame = job.next();
      while (!frame.done) {
        signal.throwIfAborted();
        onProgress(frame.value);
        await new Promise(resolve => setTimeout(resolve, 0));
        frame = job.next();
      }
      return frame.value;
    } finally {
      worker?.terminate();
    }
  }

  async function load(file, cached, signal, onProgress) {
    if (file.size > 140 * 1024 * 1024) throw new Error("音源ファイルは140 MB以内にしてください。");
    const ctx = getContext();
    const bytes = await file.arrayBuffer();
    const hash = crypto.subtle ? await crypto.subtle.digest("SHA-256", bytes) : null;
    signal.throwIfAborted();
    const key = hash && [VERSION, ctx.sampleRate, ...new Uint8Array(hash)].join(":");
    const match = key && cached.find(source => source?.key === key && source.rms);
    if (match) return {...match, file, reused: true};
    const buffer = checkLength(await ctx.decodeAudioData(bytes));
    signal.throwIfAborted();
    const result = await analyze(buffer, signal, onProgress);
    return {...result, file, key, version: VERSION, buffer};
  }

  async function microphone(deviceId) {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error("マイクを使うには「起動.command」からブラウザで開いてください。");
    }
    const ctx = await resume();
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        ...(deviceId ? {deviceId: {exact: deviceId}} : {}),
        channelCount: {ideal: 1},
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false
      }
    });
    try {
      const input = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = FFT_SIZE;
      input.connect(analyser);
      const samples = new Float32Array(FFT_SIZE);
      const analyze = createAnalyzer(ctx.sampleRate);
      return {
        track: stream.getAudioTracks()[0],
        read(output) {
          analyser.getFloatTimeDomainData(samples);
          return analyze(samples, output);
        },
        close() {
          for (const track of stream.getTracks()) track.stop();
          input.disconnect();
        }
      };
    } catch (error) {
      for (const track of stream.getTracks()) track.stop();
      throw error;
    }
  }

  return {getContext, resume, load, decode, microphone};
})();

const SavedAssets = (() => {
  let database;
  function open() {
    database ||= new Promise((resolve, reject) => {
      // Reuse the audio and background cache created before the app rename.
      const request = indexedDB.open("ncs-ring", 1);
      request.onupgradeneeded = () => request.result.createObjectStore("assets");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    return database;
  }

  async function read(key) {
    const db = await open();
    return new Promise((resolve, reject) => {
      const request = db.transaction("assets").objectStore("assets").get(key);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }

  async function save(key, data) {
    const db = await open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction("assets", "readwrite");
      const store = tx.objectStore("assets");
      if (data) store.put(data, key);
      else store.delete(key);
      tx.oncomplete = resolve;
      tx.onabort = () => reject(tx.error);
    });
  }

  return {read, save};
})();

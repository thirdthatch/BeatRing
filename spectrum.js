"use strict";

globalThis.RingSpectrum = (() => {
  const FFT_SIZE = 2048;
  const BANDS = 72;
  const RATE = 50;
  const VERSION = 1;

  const reverse = new Uint16Array(FFT_SIZE);
  const window = new Float32Array(FFT_SIZE);
  const cosine = new Float32Array(FFT_SIZE / 2);
  const sine = new Float32Array(FFT_SIZE / 2);
  for (let i = 0; i < FFT_SIZE; i++) {
    reverse[i] = (reverse[i >> 1] >> 1) | ((i & 1) * (FFT_SIZE >> 1));
    const angle = 2 * Math.PI * i / FFT_SIZE;
    window[i] = 0.5 - 0.5 * Math.cos(angle);
    if (i < FFT_SIZE / 2) {
      cosine[i] = Math.cos(angle);
      sine[i] = -Math.sin(angle);
    }
  }

  function createAnalyzer(sampleRate) {
    const real = new Float32Array(FFT_SIZE);
    const imag = new Float32Array(FFT_SIZE);
    const power = new Float32Array(FFT_SIZE / 2);
    const maxHz = Math.min(16000, sampleRate * 0.48);
    const edges = Array.from({length: BANDS + 1}, (_, i) =>
      Math.max(1, Math.round(45 * (maxHz / 45) ** (i / BANDS) * FFT_SIZE / sampleRate)));

    return (samples, output) => {
      let energy = 0;
      for (let i = 0; i < FFT_SIZE; i++) {
        const sample = samples[i];
        real[reverse[i]] = sample * window[i];
        energy += sample * sample;
      }
      imag.fill(0);
      for (let width = 2; width <= FFT_SIZE; width *= 2) {
        const half = width / 2;
        const step = FFT_SIZE / width;
        for (let block = 0; block < FFT_SIZE; block += width) {
          for (let i = block, twiddle = 0; i < block + half; i++, twiddle += step) {
            const j = i + half;
            const re = real[j] * cosine[twiddle] - imag[j] * sine[twiddle];
            const im = real[j] * sine[twiddle] + imag[j] * cosine[twiddle];
            real[j] = real[i] - re;
            imag[j] = imag[i] - im;
            real[i] += re;
            imag[i] += im;
          }
        }
      }
      for (let i = 1; i < edges[BANDS]; i++) power[i] = real[i] ** 2 + imag[i] ** 2;
      for (let band = 0; band < BANDS; band++) {
        const start = edges[band];
        const end = Math.max(start + 1, edges[band + 1]);
        let peak = 1e-12;
        for (let bin = start; bin < end; bin++) peak = Math.max(peak, power[bin]);
        const db = 10 * Math.log10(peak * (4 / FFT_SIZE) ** 2);
        output[band] = Math.round(255 * Math.max(0, Math.min(1, (db + 76) / 63)));
      }
      return Math.sqrt(energy / FFT_SIZE);
    };
  }

  // File frames use the samples preceding each timestamp, the same window seen by the live input.
  function* analyzeFile(samples, sampleRate) {
    const duration = samples.length / sampleRate;
    const frames = Math.ceil(duration * RATE) + 1;
    const data = new Uint8Array(frames * BANDS);
    const rms = new Float32Array(frames);
    const windowSamples = new Float32Array(FFT_SIZE);
    const analyze = createAnalyzer(sampleRate);
    for (let frame = 0; frame < frames; frame++) {
      const end = Math.min(samples.length, Math.round(frame * sampleRate / RATE));
      const start = Math.max(0, end - FFT_SIZE);
      const pad = FFT_SIZE - (end - start);
      if (pad) windowSamples.fill(0, 0, pad);
      windowSamples.set(samples.subarray(start, end), pad);
      rms[frame] = analyze(windowSamples, data.subarray(frame * BANDS, (frame + 1) * BANDS));
      if (frame % 24 === 0) yield frame / frames;
    }
    return {duration, data, rms};
  }

  function sampleFrame(source, time, output) {
    if (time < 0 || time >= source.duration) {
      output.fill(0);
      return 0;
    }
    const frame = time * RATE;
    const base = Math.floor(frame) * BANDS;
    const next = base + BANDS;
    const mix = frame % 1;
    for (let i = 0; i < BANDS; i++) {
      output[i] = source.data[base + i] * (1 - mix) + source.data[next + i] * mix;
    }
    if (source.rms) {
      const i = Math.floor(frame);
      return source.rms[i] * (1 - mix) + source.rms[i + 1] * mix;
    }
  }

  return {FFT_SIZE, BANDS, RATE, VERSION, createAnalyzer, analyzeFile, sampleFrame};
})();

"use strict";

const NcsReference = (() => {
  const TAU = 2 * Math.PI;
  const ANGLES = 144;
  const STRIDE = 4;
  const TAPS = 13;
  const WINDOW = 0.34;
  const MIC_FRAMES = 160;
  const CHANNELS = 4;
  const meshes = new Map();
  const traces = new WeakMap();
  const spectra = new Float32Array(RingSpectrum.BANDS);
  const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
  const wrap = phase => phase - Math.floor(phase);
  const mix = (a, b, f) => a + (b - a) * f;

  function band(levels, start, end) {
    let sum = 0;
    let peak = 0;
    for (let i = start; i < end; i++) {
      const value = Math.max(0, (levels[i] / 255 - .45) / .55);
      sum += value;
      peak = Math.max(peak, value);
    }
    return .65 * peak + .35 * sum / (end - start);
  }

  function features(out, offset, rms, levels) {
    out[offset + 1] = band(levels, 0, 15);
    out[offset + 2] = band(levels, 15, 42);
    out[offset + 3] = band(levels, 42, RingSpectrum.BANDS);
    if (rms === undefined) {
      let energy = 0;
      for (const level of levels) {
        if (level > 0) energy += 10 ** ((level / 255 * 63 - 76) / 10);
      }
      rms = .44 * Math.sqrt(energy);
    }
    out[offset] = rms >= .002 ? rms : 0;
  }

  function readTrace(ring, options) {
    let trace = traces.get(ring);
    if (!trace) {
      trace = {
        samples: new Float32Array((TAPS + 7) * CHANNELS),
        profile: new Float32Array((ANGLES + 1) * STRIDE),
        signals: new Float32Array(TAPS * CHANNELS),
        history: new Float32Array(MIC_FRAMES * CHANNELS),
        times: new Float64Array(MIC_FRAMES),
        head: -1,
        count: 0
      };
      traces.set(ring, trace);
    }
    const {samples, times, history} = trace;
    const {time, inputRms, levels, sourceTime} = options;
    const step = WINDOW / (TAPS - 1);
    if (ring.audio && sourceTime >= 0 && sourceTime < ring.audio.duration) {
      for (let i = 0; i < samples.length / CHANNELS; i++) {
        const rms = RingSpectrum.sampleFrame(ring.audio, sourceTime - i * step, spectra);
        features(samples, i * CHANNELS, rms, spectra);
      }
    } else if (ring.mic) {
      const last = times[trace.head];
      if (trace.mic !== ring.mic || time < last || time - last > .5) {
        trace.mic = ring.mic;
        trace.head = -1;
        trace.count = 0;
      }
      if (trace.head < 0 || time > times[trace.head]) {
        trace.head = (trace.head + 1) % MIC_FRAMES;
        trace.count = Math.min(trace.count + 1, MIC_FRAMES);
      }
      times[trace.head] = time;
      features(history, trace.head * CHANNELS, inputRms, levels);

      samples.fill(0);
      let age = 0;
      for (let i = 0; i < samples.length / CHANNELS; i++) {
        const target = time - i * step;
        let newer = (trace.head - age + MIC_FRAMES) % MIC_FRAMES;
        let older = (newer - 1 + MIC_FRAMES) % MIC_FRAMES;
        while (age + 1 < trace.count && target < times[older]) {
          newer = older;
          older = (newer - 1 + MIC_FRAMES) % MIC_FRAMES;
          age++;
        }
        if (age + 1 === trace.count && target < times[newer]) break;
        const f = target < times[newer] ? (times[newer] - target) / (times[newer] - times[older]) : 0;
        for (let c = 0; c < CHANNELS; c++) {
          samples[i * CHANNELS + c] = mix(history[newer * CHANNELS + c], history[older * CHANNELS + c], f);
        }
      }
    } else {
      samples.fill(0);
    }
    return trace;
  }

  function buildSignals(trace, smoothing) {
    const {samples, signals} = trace;
    const blend = smoothing / 100 * .66;
    const soften = (p, channel) => {
      const current = samples[p + channel];
      const past = (samples[p + CHANNELS + channel] + samples[p + 2 * CHANNELS + channel]) / 2;
      return mix(current, past, blend);
    };
    for (let i = 0; i < TAPS; i++) {
      const p = i * CHANNELS;
      const energy = soften(p, 0);
      const bass = soften(p, 1);
      const mid = soften(p, 2);
      const high = soften(p, 3);
      const previous = p + 3 * CHANNELS;
      const onset = energy - soften(previous, 0);
      const body = mid - soften(previous, 2);
      const edge = high - soften(previous, 3);
      // Store signed motion as well as the energy that makes a fold visible.
      signals[p] = clamp(3.85 * energy + .20 * mid, 0, 1);
      signals[p + 1] = clamp(3.1 * onset + .66 * body + .26 * edge, -.76, .95);
      signals[p + 2] = mid;
      signals[p + 3] = clamp(.52 * bass - .34 * mid - .35 * high, -.55, .55);
    }
    return mix(samples[0], (samples[CHANNELS] + samples[2 * CHANNELS]) / 2, blend);
  }

  function sampleSignal(signals, position, channel) {
    const index = Math.min(TAPS - 2, Math.floor(position));
    const p = index * CHANNELS + channel;
    return mix(signals[p], signals[p + CHANNELS], position - index);
  }

  function mesh(density) {
    let cached = meshes.get(density);
    if (cached) return cached;

    const columns = Math.round(47 + density * .57);
    const rows = Math.round(22 + density * .27);
    const skin = [];
    const tilt = .35;
    const cosTilt = Math.cos(tilt), sinTilt = Math.sin(tilt);
    for (let i = 0; i < rows; i++) {
      const latitude = ((i + .5) / rows - .5) * Math.PI;
      const y = Math.sin(latitude);
      const cross = Math.cos(latitude);
      const count = Math.max(4, Math.round(columns * cross));
      for (let j = 0; j < count; j++) {
        const angle = (j + (i % 2) * .37) / count * TAU;
        const x = Math.cos(angle) * cross;
        const z0 = Math.sin(angle) * cross;
        const sy = y * cosTilt - z0 * sinTilt;
        const z = y * sinTilt + z0 * cosTilt;
        const boundary = z * z;
        // This curved line of arrival is fixed on the sheet. Neighbouring
        // points sample neighbouring instants of the same audio envelope.
        const arrival = clamp(.49 + .46 * sy - .22 * x * x + .14 * x + .20 * z, 0, 1);
        skin.push(x, sy, z, boundary, arrival * (TAPS - 2));
      }
    }

    const lipRows = 19;
    const lipColumns = 130 + density * 2;
    const lip = new Float32Array(lipRows * lipColumns * 2);
    let cursor = 0;
    for (let i = 0; i < lipRows; i++) {
      for (let j = 0; j < lipColumns; j++) {
        const phase = wrap((j + (i * .381966) % 1 + .15) / lipColumns);
        const depth = (i + .5) / lipRows;
        lip[cursor++] = phase;
        lip[cursor++] = depth ** 1.48;
      }
    }

    cached = {skin: new Float32Array(skin), lip};
    if (meshes.size >= 18) meshes.clear();
    meshes.set(density, cached);
    return cached;
  }

  function profile(trace, gain) {
    const {profile: values, signals} = trace;
    for (let i = 0; i < ANGLES; i++) {
      const angle = i / ANGLES * TAU;
      const x = Math.cos(angle), y = Math.sin(angle);
      const arrival = clamp(.49 + .46 * y - .22 * x * x + .14 * x, 0, 1) * (TAPS - 2);
      const energy = sampleSignal(signals, arrival, 0);
      const pulse = sampleSignal(signals, arrival, 1);
      const balance = sampleSignal(signals, arrival, 3);
      const slope = Math.abs(sampleSignal(signals, Math.min(TAPS - 1, arrival + 1.2), 1) - pulse);
      const thickness = .48 + .052 * (x + .62 * Math.cos(3 * angle + .6));
      const p = i * STRIDE;
      values[p] = 1 + .016 * gain * pulse;
      values[p + 1] = clamp(thickness + gain * (.24 * pulse + .15 * energy * x + .18 * balance), .24, .76);
      values[p + 2] = clamp(.56 + gain * (.51 * pulse + .19 * energy * x), .12, 1);
      values[p + 3] = clamp(gain * (1.45 * slope + .14 * Math.max(0, pulse)), 0, 1);
    }
    values.set(values.subarray(0, STRIDE), ANGLES * STRIDE);
    return values;
  }

  function drawHalo(ctx, extent, ellipse, hue, motion) {
    ctx.save();
    ctx.scale(1, ellipse);
    const glow = ctx.createRadialGradient(0, 0, extent * .78, 0, 0, extent * 1.19);
    glow.addColorStop(0, `hsl(${hue} 100% 52% / 0)`);
    glow.addColorStop(.28, `hsl(${hue} 95% 50% / .024)`);
    glow.addColorStop(.51, `hsl(${hue} 100% 55% / ${.19 + .075 * motion})`);
    glow.addColorStop(.59, `hsl(${hue} 100% 56% / .15)`);
    glow.addColorStop(.75, `hsl(${hue} 97% 52% / .045)`);
    glow.addColorStop(1, `hsl(${hue} 100% 52% / 0)`);
    ctx.fillStyle = glow;
    ctx.fillRect(-extent * 1.2, -extent * 1.2, extent * 2.4, extent * 2.4);
    ctx.restore();
  }

  function drawLipSurface(ctx, ring, options, values, extent, roll, hue) {
    const {ellipse, rotation, shape} = options;
    const circular = options.circular;
    const outer = new Float32Array((ANGLES + 1) * 2);
    const inner = new Float32Array(outer.length);
    const paths = Array.from({length: 7}, () => new Path2D());
    for (let i = 0; i <= ANGLES; i++) {
      const p = i * STRIDE;
      const angle = roll + i / ANGLES * TAU;
      const outline = circular ? 1 : shape(wrap((angle - rotation) / TAU) * TAU);
      const r = extent * values[p] * outline;
      const depth = values[p + 1] * .93;
      outer[i * 2] = Math.cos(angle) * r;
      outer[i * 2 + 1] = Math.sin(angle) * r * ellipse;
      inner[i * 2] = outer[i * 2] * Math.sqrt(1 - depth ** 2);
      inner[i * 2 + 1] = outer[i * 2 + 1] * Math.sqrt(1 - depth ** 2);
    }
    const glints = new Path2D();
    for (let i = 0; i < ANGLES; i++) {
      const light = (values[i * STRIDE + 2] + values[(i + 1) * STRIDE + 2]) / 2;
      const path = paths[Math.min(paths.length - 1, Math.round(light * (paths.length - 1)))];
      const j = i * 2;
      path.moveTo(outer[j], outer[j + 1]);
      path.lineTo(outer[j + 2], outer[j + 3]);
      path.lineTo(inner[j + 2], inner[j + 3]);
      path.lineTo(inner[j], inner[j + 1]);
      path.closePath();
      const start = values[i * STRIDE + 3] ** 1.5 * .65;
      const end = values[(i + 1) * STRIDE + 3] ** 1.5 * .65;
      glints.moveTo(outer[j], outer[j + 1]);
      glints.lineTo(outer[j + 2], outer[j + 3]);
      glints.lineTo(outer[j + 2] + end * (inner[j + 2] - outer[j + 2]), outer[j + 3] + end * (inner[j + 3] - outer[j + 3]));
      glints.lineTo(outer[j] + start * (inner[j] - outer[j]), outer[j + 1] + start * (inner[j + 1] - outer[j + 1]));
      glints.closePath();
    }
    for (let i = 0; i < paths.length; i++) {
      const strength = i / (paths.length - 1);
      ctx.fillStyle = `hsl(${hue - 14 * strength} 100% ${42 + 23 * strength}% / ${.07 + .56 * strength ** 1.6})`;
      ctx.fill(paths[i]);
    }
    ctx.fillStyle = `hsl(${hue - 15} 100% 81% / .76)`;
    ctx.fill(glints);
  }

  function drawLip(batch, lip, ring, options, values, extent, roll) {
    const {ellipse, rotation, shape} = options;
    const diameter = Math.max(2.0, extent * .021) * ring.dotSize / 100;
    const circular = options.circular;
    for (let i = 0; i < lip.length; i += 2) {
      const phase = lip[i];
      const index = phase * ANGLES;
      const p = Math.floor(index) * STRIDE;
      const f = index % 1;
      const outer = values[p] * (1 - f) + values[p + STRIDE] * f;
      const width = values[p + 1] * (1 - f) + values[p + STRIDE + 1] * f;
      const light = mix(values[p + 2], values[p + STRIDE + 2], f);
      const z = width * lip[i + 1];
      const angle = roll + phase * TAU;
      const outline = circular ? 1 : shape(wrap((angle - rotation) / TAU) * TAU);
      const r = extent * outer * outline * Math.sqrt(1 - z ** 2);
      const alpha = .42 + .30 * light - .18 * lip[i + 1];
      batch.add(r * Math.cos(angle), r * Math.sin(angle) * ellipse, diameter, alpha);
    }
  }

  function drawSkin(batch, skin, ring, options, signals, extent, roll, gain) {
    const {ellipse, rotation, shape} = options;
    const circular = options.circular;
    const diameter = Math.max(1.5, extent * .020) * ring.dotSize / 100;
    const cos = Math.cos(roll), sin = Math.sin(roll);
    for (let i = 0; i < skin.length; i += 5) {
      const x = skin[i], y = skin[i + 1], z = skin[i + 2];
      const boundary = skin[i + 3], arrival = skin[i + 4];
      const energy = sampleSignal(signals, arrival, 0);
      const pulse = sampleSignal(signals, arrival, 1);
      const mid = sampleSignal(signals, arrival, 2);
      const balance = sampleSignal(signals, arrival, 3);
      // A displacement that steepens along the direction of travel packs
      // nearby rows together. The same slope drives the extra light.
      const ahead = sampleSignal(signals, Math.min(TAPS - 1, arrival + 1.3), 1);
      const compression = clamp((pulse - ahead) * 2.8, 0, 1);
      const envelope = gain * boundary;
      const shear = envelope * (.33 * pulse + .21 * balance + .09 * mid) * (.60 + .45 * z);
      const dx = x + shear * (.39 - .72 * x);
      const dy = y + shear * (1.13 + .52 * x);
      const rx = dx * cos - dy * sin;
      const ry = dx * sin + dy * cos;
      const outline = circular ? 1 : shape(wrap((Math.atan2(ry, rx) - rotation) / TAU) * TAU);
      const limit = 1 / Math.max(1, Math.hypot(dx, dy));
      const scale = extent * outline * limit;
      const face = .58 + .42 * clamp(.5 + z, 0, 1);
      const sheet = .34 + .66 * boundary;
      const alpha = (.019 + gain * sheet * (.055 * energy + .52 * Math.max(0, pulse) +
        .95 * compression + .15 * mid * energy)) * face;
      batch.add(rx * scale, ry * scale * ellipse, diameter * (1 + .34 * compression), Math.min(.90, alpha));
    }
  }

  function draw(ctx, ring, options, hue) {
    const {radius, ellipse, rotation, spinAngle, cx, cy} = options;
    const gain = ring.gain / 115;
    const trace = readTrace(ring, options);
    const rms = buildSignals(trace, ring.smoothing);
    const extent = radius * (1 + .565 * Math.min(.68, rms) * gain);
    const roll = rotation + Math.PI / 2 + spinAngle;
    const {skin, lip} = mesh(ring.points);
    const values = profile(trace, gain);
    const activity = Math.min(1, trace.signals[0] * gain);

    drawHalo(ctx, extent, ellipse, hue, activity);
    drawLipSurface(ctx, ring, options, values, extent, roll, hue);
    ctx.save();
    ctx.globalCompositeOperation = "lighter";
    const stamp = RingParticles.texture(ring.particleShape, hue);
    const batch = RingParticles.batch(ctx, stamp, cx, cy, skin.length / 5 + lip.length / 2);
    drawSkin(batch, skin, ring, options, trace.signals, extent, roll, gain);
    drawLip(batch, lip, ring, options, values, extent, roll);
    batch.finish();
    ctx.restore();
  }

  return {draw};
})();

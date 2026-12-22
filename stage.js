"use strict";

const RingStage = (() => {
  const TAU = Math.PI * 2;
  const {BANDS, sampleFrame} = RingSpectrum;
  const spatialModes = new Set(["ncs-reference", "ncs-wave", "ncs-point", "ncs-free", "globe"]);
  const levels = new Float32Array(BANDS);
  const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
  const demo = Array.from({length: 2}, (_, variant) => Float32Array.from({length: BANDS}, (_, i) => {
    const x = i / (BANDS - 1);
    const bump = (center, width) => Math.exp(-(((x - center) / width) ** 2));
    return 255 * clamp(0.70 * bump(.057 + variant * .062, .12) +
      0.55 * bump(.37 + variant * .23, .105) + .18 * bump(.83, .11) + .08 +
      (.10 + .05 * Math.cos(i * .63)) * (1 + Math.sin(i * (1.82 + variant * .27))), 0, 1);
  }));

  function color(hue, light = 74, alpha = 1) {
    return `hsl(${hue} 92% ${light}% / ${alpha})`;
  }

  function backgroundBounds(image, settings, width, height) {
    const cover = Math.max(width / image.naturalWidth, height / image.naturalHeight);
    const scale = cover * settings.zoom / 100;
    const w = image.naturalWidth * scale;
    const h = image.naturalHeight * scale;
    return {w, h, x: (width - w) * settings.x / 100, y: (height - h) * settings.y / 100};
  }

  function geometry(ring, width, height) {
    return {
      cx: ring.x * width / 100, cy: ring.y * height / 100,
      radius: Math.min(width, height) * ring.radius / 100
    };
  }

  function shapeRadius(ring, phase) {
    if (ring.geometry === "polygon") {
      return Math.cos(Math.PI / 6) / Math.cos((phase + Math.PI / 6) % (Math.PI / 3) - Math.PI / 6);
    }
    if (ring.geometry === "flower") return 1 + Math.cos(phase * 5) * .15;
    return 1;
  }

  // Evaluate the same audio-driven offset around every outline, before ellipse scaling.
  function outlineWave(ring, clock) {
    if (!ring.waveMode || ring.waveMode === "none" || !ring.waveStrength || !ring.gain) return null;
    let peak = 0;
    for (const value of ring.motion) peak = Math.max(peak, value);
    if (!peak) return null;
    const amplitude = .16 * Math.tanh(peak * ring.gain / 115) * ring.waveStrength / 100;
    const phase = TAU * clock * ring.waveSpeed / 100;
    if (ring.waveMode === "pulse") {
      const pulse = amplitude * Math.cos(phase);
      return () => pulse;
    }
    if (ring.waveMode === "standing") {
      const height = amplitude * Math.cos(phase);
      return angle => height * Math.cos(angle * ring.waveCount);
    }
    const shift = ring.waveMode === "cw" ? -phase : phase;
    return angle => amplitude * Math.cos(angle * ring.waveCount + shift);
  }

  function drawRing(ctx, ring, width, height, time, delta, demoIndex, options) {
    const {cx, cy, radius} = geometry(ring, width, height);
    const fileTime = ring.audio ? options.fileTime?.(ring) ?? (time + ring.offset) : 0;
    const restsAtRim = ring.marks === "ncs-wave" || ring.marks === "ncs-point";
    const showDemo = !restsAtRim && ring.marks !== "ncs-reference" && demoIndex >= 0;
    const playingFile = options.filePlaying?.(ring) ?? options.playing ?? true;
    let rms;
    if (ring.mic) rms = ring.mic.read(levels);
    else if (ring.audio && (!restsAtRim || playingFile)) rms = sampleFrame(ring.audio, fileTime, levels);
    else if (showDemo) levels.set(demo[demoIndex % 2]);
    else {
      levels.fill(0);
      rms = 0;
    }
    const decay = 1 - Math.exp(-delta / (.013 + .36 * (ring.smoothing / 100) ** 2));
    for (let i = 0; i < BANDS; i++) ring.motion[i] += (levels[i] / 255 - ring.motion[i]) * decay;

    ctx.save();
    ctx.translate(cx, cy);
    const start = (ring.rotation - 90) * Math.PI / 180;
    const micTime = ring.mic ? Math.max(0, options.now - ring.micStarted) : 0;
    const t = ring.audio ? Math.max(0, fileTime)
      : ring.mic ? (options.playing && ring.marks !== "ncs-reference" ? Math.max(0, time) : micTime)
      : showDemo ? 1.2 + demoIndex * 4 : 0;
    const spinClock = ring.mic ? micTime
      : demoIndex >= 0 ? options.previewTime ?? t : t;
    const spinAngle = ring.spinAnchorAngle + (spinClock - ring.spinAnchorTime) * ring.spinSpeed * Math.PI / 180;
    ring.renderedSpinTime = spinClock;
    ring.renderedSpinAngle = spinAngle;
    const ellipse = ring.geometry === "ellipse" ? .66 : 1;
    const wave = outlineWave(ring, spinClock);
    const shape = wave
      ? (angle, weight = 1) => shapeRadius(ring, angle) * (1 + weight * wave(angle))
      : angle => shapeRadius(ring, angle);
    if (spatialModes.has(ring.marks) || ring.marks === "ribbon") {
      const renderer = ring.marks === "ribbon" ? RibbonSphere : NcsSphere;
      renderer.draw(ctx, ring, {
        cx, cy, radius, ellipse, rotation: start, shape, circular: !wave && (ring.geometry === "circle" || ring.geometry === "ellipse"),
        levels, inputRms: rms, time: t, sourceTime: fileTime, spinAngle, delta
      });
    } else {
      const hue = ring.hue + (ring.cycleHue ? t * 4.71 % 360 : 0);
      drawSpectrum(ctx, ring, radius, ellipse, start, Math.min(width, height) / 530, hue, spinAngle, shape);
    }
    ctx.restore();
  }

  function drawSpectrum(ctx, ring, radius, ellipse, start, zoom, hue, spinAngle, shape) {
    const dot = Math.max(.55, zoom * 1.15 * ring.dotSize / 100);
    const pointCount = ring.points;
    const useBars = ring.marks === "bars";
    const useDots = ring.marks === "dots";
    const path = new Path2D();
    const trails = new Path2D();
    const highlights = new Path2D();

    const halo = ctx.createRadialGradient(0, 0, radius * .50, 0, 0, radius * 1.72);
    halo.addColorStop(0, color(hue, 53, 0));
    halo.addColorStop(.34, color(hue, 53, .105));
    halo.addColorStop(1, color(hue, 53, 0));
    ctx.fillStyle = halo;
    ctx.fillRect(-radius * 1.72, -radius * 1.72, radius * 3.44, radius * 3.44);

    for (let i = 0; i < pointCount; i++) {
      const phase = i / pointCount * TAU;
      const orbit = useDots ? ((phase + spinAngle) % TAU + TAU) % TAU : phase;
      const angle = orbit + start;
      const band = (1 - Math.abs(2 * i / pointCount - 1)) * (BANDS - 1);
      const low = Math.floor(band);
      const power = ring.motion[low] + (ring.motion[Math.min(low + 1, BANDS - 1)] - ring.motion[low]) * (band - low);
      const base = radius * shape(orbit);
      const wave = power ** 1.7 * radius * .47 * ring.gain / 100;
      const cos = Math.cos(angle);
      const sin = Math.sin(angle) * ellipse;
      const x = cos * (base + wave);
      const y = sin * (base + wave);
      if (useDots) {
        const size = dot * (.65 + .47 * power);
        RingParticles.append(path, ring.particleShape, x, y, size);
        if (ring.particleShape === "sphere") {
          RingParticles.append(highlights, "sphere", x - size * .23, y - size * .27, size * .47);
        }
        if (wave > dot * 2) {
          trails.moveTo(x, y);
          trails.lineTo(cos * (base + wave * .42), sin * (base + wave * .42));
        }
      } else if (useBars) {
        path.moveTo(cos * (base - dot), sin * (base - dot));
        path.lineTo(cos * (base + wave + dot), sin * (base + wave + dot));
      } else if (i === 0) path.moveTo(x, y);
      else path.lineTo(x, y);
    }
    if (!useDots && !useBars) path.closePath();
    if (useDots) {
      ctx.strokeStyle = color(hue, 64, .23);
      ctx.lineWidth = Math.max(.55, dot * .66);
      ctx.stroke(trails);
    }
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.strokeStyle = color(hue, 73);
    ctx.fillStyle = color(hue, 78);
    ctx.shadowBlur = 10 * zoom;
    ctx.shadowColor = color(hue, 67, .85);
    ctx.lineWidth = Math.max(.75, dot * 1.2);
    if (useDots) {
      ctx.fill(path);
      ctx.shadowBlur = 0;
      ctx.fillStyle = color(hue, 98, .64);
      ctx.fill(highlights);
    } else ctx.stroke(path);

  }

  function drawLabel(ctx, text, radius) {
    const fontSize = clamp(radius * .17, 10, 34);
    ctx.font = `650 ${fontSize}px "Hiragino Sans", system-ui, sans-serif`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.shadowBlur = 7;
    ctx.shadowColor = "#140921";
    ctx.strokeStyle = "#1b1225";
    ctx.lineWidth = Math.max(2.5, fontSize * .14);
    ctx.strokeText(text, 0, 0, radius * 1.53);
    ctx.fillStyle = "#fff9ff";
    ctx.fillText(text, 0, 0, radius * 1.53);
  }

  function draw(canvas, ctx, width, height, rings, bg, image, time, delta, options) {
    if (width <= 0 || height <= 0) return;
    const dpi = Math.min(devicePixelRatio || 1, 2);
    const pixelsWide = Math.max(1, Math.round(width * dpi));
    const pixelsHigh = Math.max(1, Math.round(height * dpi));
    if (canvas.width !== pixelsWide || canvas.height !== pixelsHigh) {
      canvas.width = pixelsWide;
      canvas.height = pixelsHigh;
    }
    ctx.setTransform(pixelsWide / width, 0, 0, pixelsHigh / height, 0, 0);
    ctx.fillStyle = "#0c0915";
    ctx.fillRect(0, 0, width, height);
    if (image?.naturalWidth) {
      const bounds = backgroundBounds(image, bg, width, height);
      ctx.drawImage(image, bounds.x, bounds.y, bounds.w, bounds.h);
    }
    if (bg.dim) {
      ctx.fillStyle = `rgba(0,0,0,${bg.dim / 100})`;
      ctx.fillRect(0, 0, width, height);
    }
    const spatial = rings.some(ring => spatialModes.has(ring.marks));
    if (spatial) RingParticles.beginFrame(width, height, pixelsWide, pixelsHigh);
    rings.forEach((ring, index) => drawRing(ctx, ring, width, height, time, delta,
      options.preview ? index : -1, options));
    if (spatial) RingParticles.endFrame(ctx, width, height);
    if (options.labels) {
      for (const ring of rings) {
        if (!ring.stageName.trim()) continue;
        const {cx, cy, radius} = geometry(ring, width, height);
        ctx.save();
        ctx.translate(cx, cy);
        drawLabel(ctx, ring.stageName, radius);
        ctx.restore();
      }
    }
  }

  function hit(rings, x, y, width, height, selected) {
    let best = Infinity;
    let found;
    for (const ring of rings) {
      const {cx, cy, radius} = geometry(ring, width, height);
      const distance = Math.hypot(x - cx, (y - cy) / (ring.geometry === "ellipse" ? .66 : 1));
      if (distance > radius * (1.35 + .5 * ring.gain / 100)) continue;
      const score = Math.min(distance, Math.abs(radius - distance)) - (ring === selected ? 1 : 0);
      if (score < best) {
        best = score;
        found = ring;
      }
    }
    return found;
  }

  return {draw, hit, color, backgroundBounds};
})();

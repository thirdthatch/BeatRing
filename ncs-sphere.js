"use strict";

const NcsSphere = (() => {
  const TAU = 2 * Math.PI;
  const HUE_RATE = 4.71;
  const CAMERA_DISTANCE = 9;
  const PROJECTION_SCALE = Math.sqrt(1 - 1 / CAMERA_DISTANCE ** 2);
  const OPEN_RMS = .002;
  const CLOSE_RMS = .001;
  const BANDS = [0, 11, 22, 34, 47, 60, 72];
  const EDGE_SAMPLES = 64;
  const meshByDensity = new Map();
  const states = new WeakMap();
  const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
  const wrap = phase => phase - Math.floor(phase);

  function mesh(density, type) {
    const meridians = Math.round(42 + density * .48);
    const parallels = Math.round(17 + density * .27);
    const key = `${type}-${meridians}-${parallels}`;
    let points = meshByDensity.get(key);
    if (points) return points;
    const rim = type === "rim";
    const rows = rim ? 12 : parallels;
    const columns = rim ? meridians * 6 : type === "cap" ? Math.ceil(meridians / 2) : meridians;
    const span = type === "cap" ? Math.PI : TAU;
    const grid = new Float32Array(rows * columns * 3);
    let i = 0;
    for (let row = 0; row < rows; row++) {
      const progress = (row + .5) / rows;
      const latitude = progress * Math.PI - Math.PI / 2;
      const axial = rim ? .42 * progress ** 2 : Math.sin(latitude);
      const radial = Math.sqrt(1 - axial ** 2);
      const meridianCount = Math.max(3, Math.round(columns * radial));
      for (let col = 0; col < meridianCount; col++) {
        const angle = (col + .18 + (row % 2) * .31) * span / meridianCount;
        // Stagger the samples within each depth interval to avoid visible
        // concentric stripes from coincident rows at the lip.
        const depth = rim ? .42 * ((row + (col * .618034 + row * .414214) % 1) / rows) ** 2 : axial;
        const distance = rim ? Math.sqrt(1 - depth ** 2) : radial;
        const sine = Math.sin(angle) * distance;
        grid[i++] = Math.cos(angle) * distance;
        grid[i++] = rim ? sine : axial;
        grid[i++] = rim ? depth : sine;
      }
    }
    points = grid.subarray(0, i);
    if (meshByDensity.size >= 20) meshByDensity.clear();
    meshByDensity.set(key, points);
    return points;
  }

  // Older cached files contain log magnitudes but no RMS envelope.
  function estimateRms(levels) {
    let energy = 0;
    for (const value of levels) {
      if (value) energy += 10 ** ((value / 255 * 63 - 76) / 10);
    }
    return Math.sqrt(energy) * .44;
  }

  function membraneMesh(density, rim) {
    const key = `membrane-${rim}-${density}`;
    let points = meshByDensity.get(key);
    if (points) return points;
    const count = rim ? 1000 + density * 42 : 430 + density * 13;
    points = new Float32Array(count * 2);
    let seed = rim ? 0x61c88647 : 0x3c6ef372;
    function random() {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      return (seed >>> 0) / 4294967296;
    }
    for (let i = 0; i < count; i++) {
      // Keep the samples stable across frames while breaking up visible rows.
      points[i * 2] = random();
      const depth = (i + random()) / count;
      points[i * 2 + 1] = rim ? .44 * depth ** 2 : depth;
    }
    if (meshByDensity.size >= 20) meshByDensity.clear();
    meshByDensity.set(key, points);
    return points;
  }

  function driveMembrane(state, time, delta, jumped) {
    state.edge ||= {
      displacement: new Float32Array(EDGE_SAMPLES),
      velocity: new Float32Array(EDGE_SAMPLES),
      force: new Float32Array(EDGE_SAMPLES)
    };
    const {displacement, velocity, force} = state.edge;
    if (jumped || state.opening === 0) {
      displacement.fill(0);
      velocity.fill(0);
      if (state.opening === 0) return;
    }

    force.fill(0);
    const {level, attack, opening} = state;
    for (let band = 0; band < level.length; band++) {
      const center = wrap(.153 * band + time * (.097 + band * .019) +
        .073 * Math.sin(time * (.67 + band * .32) + band * 2.3));
      const width = .062 + .011 * band + .035 * level[band];
      const pressure = (9 * level[band] + 28 * attack[band]) * opening;
      for (let i = 0; i < force.length; i++) {
        const offset = Math.abs(i / force.length - center);
        const distance = Math.min(offset, 1 - offset) / width;
        force[i] += pressure * Math.exp(-.5 * distance ** 2);
      }
    }

    // A periodic damped wave equation transfers energy between neighboring
    // sections. Its mean force is removed so a beat does not rescale the ring.
    const average = force.reduce((sum, value) => sum + value, 0) / force.length;
    const elapsed = Math.min(jumped ? Math.max(.036, delta) : delta, .12);
    if (elapsed <= 0) return;
    const steps = Math.ceil(elapsed * 160);
    const step = elapsed / steps;
    const damping = Math.exp(-7.4 * step);
    for (let j = 0; j < steps; j++) {
      for (let i = 0; i < displacement.length; i++) {
        const left = displacement[(i + displacement.length - 1) % displacement.length];
        const right = displacement[(i + 1) % displacement.length];
        const coupling = 3250 * (left + right - 2 * displacement[i]);
        velocity[i] = (velocity[i] + step * (coupling - 106 * displacement[i] + force[i] - average)) * damping;
      }
      for (let i = 0; i < displacement.length; i++) displacement[i] += velocity[i] * step;
    }
  }

  function edgeAt(samples, phase) {
    const position = wrap(phase) * samples.length;
    const i = Math.floor(position);
    const mix = position - i;
    return samples[i] * (1 - mix) + samples[(i + 1) % samples.length] * mix;
  }

  function drive(ring, levels, inputRms, time, delta) {
    let state = states.get(ring);
    if (!state) {
      state = {
        level: new Float32Array(BANDS.length - 1),
        baseline: new Float32Array(BANDS.length - 1),
        attack: new Float32Array(BANDS.length - 1),
        time: -Infinity, mode: null, rms: 0, audible: false, opening: 0
      };
      states.set(ring, state);
    }
    const jumped = ring.marks !== state.mode || time < state.time - .001 || time - state.time > .24;
    const smoothing = ring.smoothing / 100;
    const rms = inputRms ?? estimateRms(levels);
    const rmsTime = rms > state.rms ? .016 + .046 * smoothing : .035 + .085 * smoothing;
    state.rms = jumped ? rms : state.rms + (rms - state.rms) * (1 - Math.exp(-delta / rmsTime));

    if (ring.marks === "ncs-wave" || ring.marks === "ncs-point") {
      const threshold = !jumped && state.audible ? CLOSE_RMS : OPEN_RMS;
      state.audible = rms >= threshold;
      const target = state.audible ? 1 : 0;
      const settle = state.audible ? .018 + .02 * smoothing : .045 + .035 * smoothing;
      state.opening = jumped ? target : target + (state.opening - target) * Math.exp(-delta / settle);
      if (Math.abs(target - state.opening) < .004) state.opening = target;
    }

    const attackTime = .010 + .039 * smoothing;
    const relaxTime = .040 + .130 * smoothing;
    for (let i = 0; i < state.level.length; i++) {
      let sum = 0;
      for (let j = BANDS[i]; j < BANDS[i + 1]; j++) sum += levels[j];
      const mean = sum / ((BANDS[i + 1] - BANDS[i]) * 255);
      const target = clamp((mean - .29) / .61, 0, 1);
      if (jumped) {
        state.level[i] = state.baseline[i] = target;
        state.attack[i] = 0;
        continue;
      }
      const rate = target > state.level[i] ? attackTime : relaxTime;
      state.level[i] += (target - state.level[i]) * (1 - Math.exp(-delta / rate));
      state.baseline[i] += (state.level[i] - state.baseline[i]) * (1 - Math.exp(-delta / .23));
      const accent = clamp((state.level[i] - state.baseline[i]) * 2.45, 0, 1);
      state.attack[i] = Math.max(accent, state.attack[i] * Math.exp(-delta / (.065 + .10 * smoothing)));
    }
    if (ring.marks === "ncs-wave") driveMembrane(state, time, delta, jumped);
    state.time = time;
    state.mode = ring.marks;
    return state;
  }

  function foldAmplitudes({level, attack}, strength) {
    return [
      strength * (.048 * level[0] + .089 * attack[0] + .030 * attack[1]),
      strength * (.054 * level[2] + .095 * attack[2] + .040 * attack[3]),
      strength * (.050 * level[4] + .092 * attack[4] + .044 * attack[5])
    ];
  }

  function drawMembrane(batch, points, ring, options, state, rim) {
    const {radius, ellipse, rotation, shape, spinAngle, time} = options;
    const {opening, rms, level} = state;
    const {displacement, velocity} = state.edge;
    const strength = opening * ring.gain / 115;
    const roll = rotation + Math.PI / 2 + spinAngle;
    const diameter = Math.max(2, radius * .020) * ring.dotSize / 100 * (rim ? 1.14 : 1);
    const opacity = rim ? .16 + .24 * opening : .095 + opening * (.03 + .18 * level[3]);
    const circular = options.circular;

    for (let i = 0; i < points.length; i += 2) {
      let phase = points[i];
      let extent = radius;
      let bend = opening * points[i + 1];
      if (strength > 0) {
        const edge = edgeAt(displacement, phase);
        const nearVelocity = edgeAt(velocity, phase);
        // A crest draws a wider band of particles inward. Troughs leave a
        // thin lip, with both regions traveling with the same boundary wave.
        const lipStretch = rim ? .95 + .55 * Math.tanh(strength * (26 * edge + 1.4 * nearVelocity)) : 1;
        const depth = Math.min(1, bend * lipStretch);
        const flow = edgeAt(displacement, phase + .018) - edgeAt(displacement, phase - .018);
        const travelling = edgeAt(displacement, phase - .143 * depth);
        const impulse = edgeAt(velocity, phase - .071 * depth);
        const flutter = .010 * level[4] * Math.sin(13 * depth + 4.9 * time + 4.4 * edge);
        bend = clamp(depth + depth * (1 - depth) * strength *
          (3.8 * travelling + 3.4 * (travelling - edge) + .29 * impulse + .5 * rms + flutter), 0, 1);
        phase += strength * (.53 * flow + depth * (.23 * (travelling - edge) + .011 * impulse));
        extent *= (1 + clamp(2 * strength * edge, -.17, .17));
      }
      const angle = phase * TAU + roll;
      const footprint = circular ? 1 : shape(wrap((angle - rotation) / TAU) * TAU);
      const r = extent * footprint * Math.sqrt(1 - bend ** 2);
      batch.add(Math.cos(angle) * r, Math.sin(angle) * r * ellipse, diameter, opacity);
    }
  }

  function drawAnchoredShell(batch, vertices, ring, options, state, rim) {
    const {radius, ellipse, rotation, shape, time, spinAngle} = options;
    const {opening, level, attack} = state;
    const strength = ring.gain / 115;
    const roll = rotation + Math.PI / 2 + spinAngle;
    const diameter = Math.max(2, radius * .020) * ring.dotSize / 100 * (rim ? 1.10 : 1);
    const opacity = rim ? .17 + .23 * opening : .095 + opening * (.015 + .18 * level[3] + .12 * attack[4]);
    const [waveX, waveY, waveZ] = foldAmplitudes(state, strength * opening * (rim ? .53 : .80));
    const swell = .60 * Math.min(.68, state.rms) * strength * opening;
    const twist = strength * opening * (.115 * level[3] + .105 * attack[1] + .130 * attack[4]);
    const roundFootprint = options.circular;

    for (let i = 0; i < vertices.length; i += 3) {
      const azimuth = Math.atan2(vertices[i + 1], vertices[i]);
      const angle = azimuth + roll;
      const latitude = vertices[i + 2];
      const depth = rim && latitude < .018 ? 0 : opening * latitude;
      const footprint = roundFootprint ? 1 : shape(((angle - rotation) % TAU + TAU) % TAU, Math.min(1, depth * 4));
      const anchorRadius = radius * footprint;
      const x = Math.cos(angle);
      const y = Math.sin(angle);
      let inset = 0;
      let drift = 0;
      if (depth > 0) {
        // Waves travel inward from the lip. A particle at depth zero remains
        // at its assigned rim point even during the strongest fold.
        const waveTime = time - depth * .14;
        const foldX = Math.sin(4.3 * Math.cos(azimuth) + 2.6 * depth - waveTime * 4.4);
        const foldY = Math.sin(3 * azimuth + 2.1 * depth + waveTime * 5.3);
        const foldZ = Math.sin(5 * azimuth + 4.8 * depth - waveTime * 7.2);
        const wave = 2.2 * (waveX * foldX + waveY * foldY + waveZ * foldZ);
        const bentDepth = clamp(depth + depth * (1 - depth) * (swell + wave), 0, 1);
        inset = anchorRadius * (1 - Math.sqrt(1 - bentDepth ** 2));
        drift = inset * clamp(2.4 * twist * (foldY + .55 * foldZ), -.55, .55);
      }
      batch.add(x * (anchorRadius - inset) - y * drift,
        (y * (anchorRadius - inset) + x * drift) * ellipse, diameter, opacity);
    }
  }

  function drawShell(batch, vertices, ring, options, state, type, shell = 0) {
    const {radius, ellipse, rotation, shape, time, spinAngle} = options;
    const {level, attack} = state;
    const strength = ring.gain / 115;
    const half = type !== "globe";
    const rim = type === "rim";
    const response = .565 * Math.min(.68, state.rms) * strength;
    const extent = radius * (1 + response);
    const width = Math.max(2.0, extent * (half ? .020 : .027)) * ring.dotSize / 100;

    const spinTime = spinAngle / .91;
    const yaw = half ? .22 * Math.sin(spinTime * 2 + .54) : spinTime * 1.53 + shell * .13;
    const pitch = half ? .21 * Math.cos(spinTime * 1.68) : .16 + .38 * Math.sin(spinTime * 1.28);
    const roll = rotation + Math.PI / 2 + spinAngle + (half ? 0 : .22 * Math.sin(spinTime * 1.79 + shell * .19));
    const cosYaw = Math.cos(yaw), sinYaw = Math.sin(yaw);
    const cosPitch = Math.cos(pitch), sinPitch = Math.sin(pitch);
    const cosRoll = Math.cos(roll), sinRoll = Math.sin(roll);

    const deformation = strength * ((ring.foldStrength ?? 100) / 100);
    // Separate frequency ranges drive moving folds along different 3D axes.
    const [waveX, waveY, waveZ] = foldAmplitudes(state, deformation * (rim ? .53 : half ? .80 : 1));
    const twist = deformation * (.115 * level[3] + .105 * attack[1] + .130 * attack[4]);
    const phaseX = time * 4.4 + shell * .16;
    const phaseY = time * 5.3 + shell * .23;
    const phaseZ = time * 7.2 - shell * .20;
    const depth = half || !shell ? 1 : .983;
    const size = width * (rim ? 1.10 : shell ? .96 : 1);
    const opacity = rim ? .46 : half ? .11 + .18 * level[3] + .12 * attack[4] : shell ? .42 : .60;
    const roundFootprint = options.circular;
    const frontOnly = !half && ring.hideGlobeBack;

    for (let i = 0; i < vertices.length; i += 3) {
      const vx = vertices[i], vy = vertices[i + 1], vz = vertices[i + 2];
      const spinX = vx * cosYaw - vz * sinYaw;
      const spinZ = vx * sinYaw + vz * cosYaw;
      const x = spinX;
      const y = vy * cosPitch - spinZ * sinPitch;
      const z = vy * sinPitch + spinZ * cosPitch;
      const foldX = Math.sin(4.3 * x + 2.6 * z - phaseX);
      const foldY = Math.sin(5.8 * y - 1.7 * x + 2.1 * z + phaseY);
      const foldZ = Math.sin(4.8 * z + 3.2 * x + 1.7 * y - phaseZ);
      const radial = depth + .17 * Math.tanh((waveX * foldX + waveY * foldY + waveZ * foldZ) / .17);
      // Near the open lip, folds redistribute the points along the rim instead
      // of sending them through the middle. The interior can still twist in depth.
      const lip = half ? .78 * (1 - vz) ** 3 : 0;
      const shear = twist * (foldY * .67 + foldZ * .51) * (half ? z - lip : z);
      const dx = (x - shear * y) * radial;
      const dy = (y + shear * x) * radial;
      const dz = z * radial + .53 * (waveY * foldX - waveX * foldZ);
      // A sphere's surface faces the perspective camera when N · (camera - P) is positive.
      if (frontOnly && dz * CAMERA_DISTANCE < dx ** 2 + dy ** 2 + dz ** 2) continue;
      const rx = dx * cosRoll - dy * sinRoll;
      const ry = dx * sinRoll + dy * cosRoll;
      const perspective = CAMERA_DISTANCE / (CAMERA_DISTANCE - dz);
      const footprint = roundFootprint ? 1 : shape((Math.atan2(ry, rx) - rotation + 2 * TAU) % TAU);
      const scale = extent * perspective * PROJECTION_SCALE * footprint;
      const diameter = size * perspective;
      const alpha = dz >= 0 ? opacity : opacity * .72;
      batch.add(rx * scale, ry * scale * ellipse, diameter, alpha);
    }
  }

  function draw(ctx, ring, options) {
    const {time, delta, inputRms, levels, cx, cy} = options;
    const hue = ring.hue + (ring.cycleHue ? time * HUE_RATE % 360 : 0);
    if (ring.marks === "ncs-reference") {
      NcsReference.draw(ctx, ring, options, hue);
      return;
    }
    const state = drive(ring, levels, inputRms, time, delta);
    const bitmap = RingParticles.texture(ring.particleShape, hue);
    ctx.save();
    ctx.globalCompositeOperation = "lighter";
    if (ring.marks === "ncs-wave") {
      const cap = membraneMesh(ring.points, false);
      const lip = membraneMesh(ring.points, true);
      const batch = RingParticles.batch(ctx, bitmap, cx, cy, (cap.length + lip.length) / 2);
      drawMembrane(batch, cap, ring, options, state, false);
      drawMembrane(batch, lip, ring, options, state, true);
      batch.finish();
    } else if (ring.marks === "ncs-point" || ring.marks === "ncs-free") {
      const cap = mesh(ring.points, "cap");
      const rim = mesh(ring.points, "rim");
      const batch = RingParticles.batch(ctx, bitmap, cx, cy, (cap.length + rim.length) / 3);
      if (ring.marks === "ncs-point") {
        drawAnchoredShell(batch, cap, ring, options, state, false);
        drawAnchoredShell(batch, rim, ring, options, state, true);
      } else {
        drawShell(batch, cap, ring, options, state, "cap");
        drawShell(batch, rim, ring, options, state, "rim");
      }
      batch.finish();
    } else {
      const vertices = mesh(ring.points, "globe");
      const batch = RingParticles.batch(ctx, bitmap, cx, cy, vertices.length * 2 / 3);
      drawShell(batch, vertices, ring, options, state, "globe", 1);
      drawShell(batch, vertices, ring, options, state, "globe");
      batch.finish();
    }
    ctx.restore();
  }

  return {draw};
})();

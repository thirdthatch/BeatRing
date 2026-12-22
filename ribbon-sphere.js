"use strict";

const RibbonSphere = (() => {
  const TAU = 2 * Math.PI;
  const meshes = new Map();
  const states = new WeakMap();
  const clamp = x => Math.max(0, Math.min(1, x));
  const smooth = x => {
    const p = clamp(x);
    return p * p * (3 - 2 * p);
  };
  const color = (h, l, a) => `hsl(${h} 100% ${l}% / ${a})`;

  function mesh(density) {
    const meridians = Math.round(28 + density * .34);
    const parallels = Math.round(14 + density * .24);
    const key = meridians + parallels * 200;
    if (meshes.has(key)) return meshes.get(key);
    const vertices = new Float32Array((parallels - 1) * meridians * 3);
    let i = 0;
    for (let row = 1; row < parallels; row++) {
      const latitude = row * Math.PI / parallels - Math.PI / 2;
      const radial = Math.cos(latitude);
      for (let col = 0; col < meridians; col++) {
        const longitude = (col + row % 2 * .17) * TAU / meridians;
        vertices[i++] = Math.cos(longitude) * radial;
        vertices[i++] = Math.sin(latitude);
        vertices[i++] = Math.sin(longitude) * radial;
      }
    }
    if (meshes.size >= 20) meshes.clear();
    meshes.set(key, vertices);
    return vertices;
  }

  function mean(levels, start, end) {
    let sum = 0;
    for (let i = start; i < end; i++) sum += levels[i];
    return sum / (end - start);
  }

  function drive(ring, inputRms, delta) {
    let state = states.get(ring);
    if (!state) {
      state = {rms: 0, exposure: 0};
      states.set(ring, state);
    }
    const levels = ring.motion;
    const rms = inputRms ?? Math.sqrt(levels.reduce((sum, level) =>
      sum + (level ? 10 ** ((level * 63 - 76) / 10) : 0), 0)) * .44;
    const settle = ring.smoothing / 100;
    const rate = rms > state.rms ? .016 + .046 * settle : .035 + .085 * settle;
    state.rms += (rms - state.rms) * (1 - Math.exp(-delta / rate));

    const body = mean(levels, 19, 39);
    const detail = mean(levels, 40, 64);
    const target = smooth((body * .62 + detail * .38 - .40) / .39);
    const fade = target > state.exposure ? .034 + settle * .052 : .10 + settle * .15;
    state.exposure += (target - state.exposure) * (1 - Math.exp(-delta / fade));
    return state;
  }

  function trace(path, outline, radius, ellipse, rotation, reverse = false) {
    for (let i = 0; i < outline.length; i++) {
      const j = reverse ? outline.length - 1 - i : i;
      const angle = j * TAU / outline.length + rotation;
      const extent = radius * outline[j];
      const x = Math.cos(angle) * extent;
      const y = Math.sin(angle) * extent * ellipse;
      if (i === 0) path.moveTo(x, y);
      else path.lineTo(x, y);
    }
    path.closePath();
    return path;
  }

  function buildContours(ring, shape, strength, time, exposure) {
    const steps = Math.max(84, ring.points);
    const outside = new Float32Array(steps);
    const ribbon = new Float32Array(steps);
    const fold = new Float32Array(steps);
    const accents = new Float32Array(steps);
    const turns = time * 1.32;
    for (let i = 0; i < steps; i++) {
      const phase = i * TAU / steps;
      const channel = (1 - Math.abs(2 * i / steps - 1)) * (ring.motion.length - 1);
      const band = Math.floor(channel);
      const mix = channel - band;
      const level = ring.motion[band] * (1 - mix) + ring.motion[Math.min(band + 1, ring.motion.length - 1)] * mix;
      const lick = Math.sin(2 * phase + .43 + .16 * Math.sin(turns) + .39 * Math.sin(3 * phase - turns));
      const shoulder = lick ** 2;
      const edgeRipple = .013 * Math.sin(3 * phase - turns * .6) +
        .010 * Math.sin(5 * phase + turns) + .008 * Math.sin(9 * phase - turns * .91);
      const edge = shape(phase) * (1 + strength * level * edgeRipple);
      const asymmetry = .9 + .25 * Math.sin(phase * 3 - turns * .58);
      const span = .008 + shoulder ** 1.12 * asymmetry * (.047 + strength * (.074 * level + .071 * exposure));
      const shear = .61 + .37 * Math.sin(5 * phase - turns * 1.21 + .58 * Math.cos(phase * 3));
      outside[i] = edge;
      ribbon[i] = edge - span;
      fold[i] = edge - span * (.23 + .76 * shear);
      accents[i] = shoulder * Math.max(0, Math.cos(8 * phase + turns * .89 + 1.25 * shear));
    }
    return {outside, ribbon, fold, accents};
  }

  function drawAccents(ctx, accents, outside, ribbon, radius, ellipse, rotation, hue) {
    const bright = new Path2D();
    const tint = new Path2D();
    const steps = accents.length;
    for (let i = 0; i < steps; i++) {
      const next = (i + 1) % steps;
      const amount = (accents[i] + accents[next]) / 2;
      if (amount < .28) continue;
      const angle = i * TAU / steps + rotation;
      const angleNext = (i + 1.10) * TAU / steps + rotation;
      const x = Math.cos(angle), y = Math.sin(angle) * ellipse;
      const nx = Math.cos(angleNext), ny = Math.sin(angleNext) * ellipse;
      const inner = radius * (outside[i] + (ribbon[i] - outside[i]) * (.30 + .61 * amount));
      const outer = radius * outside[i];
      const nextInner = radius * (outside[next] + (ribbon[next] - outside[next]) * (.30 + .61 * amount));
      const nextOuter = radius * outside[next];
      const path = amount > .68 ? bright : tint;
      path.moveTo(x * inner, y * inner);
      path.lineTo(nx * nextInner, ny * nextInner);
      path.lineTo(nx * nextOuter, ny * nextOuter);
      path.lineTo(x * outer, y * outer);
      path.closePath();
    }
    ctx.fillStyle = color(hue - 23, 69, .50);
    ctx.fill(tint);
    ctx.fillStyle = color(hue - 31, 81, .71);
    ctx.fill(bright);
  }

  function drawCurtain(ctx, radius, ellipse, rotation, hue, exposure, time) {
    const reveal = Math.max(0, Math.cos(time * .58 - 2.42)) ** 6;
    const visibility = exposure * (1 - reveal) * Math.max(0, Math.cos(time * .52 - .65)) ** 2;
    if (visibility < .025) return;
    ctx.save();
    ctx.scale(1, ellipse);
    ctx.rotate(rotation + Math.PI / 2 + .62 * Math.sin(time * .69));
    for (const [width, alpha] of [[.43, .081], [.27, .085], [.10, .105]]) {
      const path = new Path2D();
      for (const side of [-1, 1]) {
        for (let i = 0; i <= 42; i++) {
          const y = side * (i / 21 - 1);
          const taper = Math.sqrt(1 - y * y);
          const bend = .32 * Math.sin(3.75 * y - time * 1.13) + .17 * y;
          const x = (bend + side * width * (.74 + .23 * Math.cos(4 * y + time))) * taper;
          if (side < 0 && i === 0) path.moveTo(x * radius, y * radius);
          else path.lineTo(x * radius, y * radius);
        }
      }
      path.closePath();
      ctx.fillStyle = color(hue + width * 32, 58, visibility * alpha);
      ctx.fill(path);
    }
    ctx.restore();
  }

  function drawMesh(ctx, ring, outline, radius, ellipse, rotation, hue, size, exposure, time, strength, spinAngle) {
    const verts = mesh(ring.points);
    const bins = Array.from({length: 5}, () => new Path2D());
    const spinTime = spinAngle / .91;
    const turn = spinTime * .58;
    const pitch = .13 + .38 * Math.sin(spinTime * .72);
    const roll = rotation + spinAngle + .23 * Math.cos(spinTime * .89) - Math.PI / 2;
    const cosTurn = Math.cos(turn), sinTurn = Math.sin(turn);
    const cosPitch = Math.cos(pitch), sinPitch = Math.sin(pitch);
    const cosRoll = Math.cos(roll), sinRoll = Math.sin(roll);
    const sweep = time * 1.54;
    const reveal = exposure * Math.max(0, Math.cos(turn - 2.42)) ** 6;
    const threshold = .66 - (.92 * exposure + .67 * reveal) * Math.min(1, strength);

    for (let i = 0; i < verts.length; i += 3) {
      const x = verts[i] * cosTurn - verts[i + 2] * sinTurn;
      const tangentZ = verts[i] * sinTurn + verts[i + 2] * cosTurn;
      const y = verts[i + 1] * cosPitch - tangentZ * sinPitch;
      const z = verts[i + 1] * sinPitch + tangentZ * cosPitch;
      const px = x * cosRoll - y * sinRoll;
      const py = x * sinRoll + y * cosRoll;
      const axis = .72 * px * Math.cos(sweep) + .81 * py * Math.sin(sweep) + .43 * z;
      const curl = .19 * Math.sin(4.7 * py + 2.5 * px - sweep) + .13 * Math.cos(3.8 * z + 2 * px + sweep * .7);
      const crease = axis + curl - threshold;
      const lit = smooth((crease + .21) / .53);
      const fold = Math.max(0, 1 - Math.abs(crease - .23) / .17);
      const weight = (1 - Math.abs(z)) ** 2;
      const facing = z >= 0 ? 1 : .29;
      const alpha = facing * (.039 + .45 * lit + .49 * reveal + .31 * fold * exposure) +
        weight * (.25 + .31 * lit);
      const bin = Math.min(bins.length - 1, Math.floor(alpha * bins.length));
      if (bin === 0 && weight < .08 && lit < .10) continue;
      const angle = (Math.atan2(py, px) - rotation + 2 * TAU) % TAU;
      const extent = outline[Math.round(angle / TAU * outline.length) % outline.length];
      const ripple = 1 - Math.min(1.7, strength) * (.009 + .063 * exposure) * Math.sin(7 * px + 3 * py - sweep) * Math.abs(z);
      const scale = radius * extent * ripple;
      const width = size * (.63 + .30 * lit + .27 * reveal + .30 * weight);
      RingParticles.append(bins[bin], ring.particleShape, px * scale, py * scale * ellipse, width / 2);
    }

    const alphas = [.07, .20, .39, .67, .94];
    bins.forEach((path, index) => {
      ctx.fillStyle = color(hue + 13 - index * 5, 56 + index * 9, alphas[index]);
      ctx.fill(path);
    });
  }

  function draw(ctx, ring, {radius, ellipse, rotation, shape, inputRms, time, spinAngle, delta}) {
    const strength = ring.gain / 115;
    const {rms, exposure} = drive(ring, inputRms, delta);
    const extent = radius * (1 + .565 * Math.min(.68, rms) * strength);
    const hue = ring.hue + (ring.cycleHue ? time * 4.71 % 360 : 0);
    const size = Math.max(.69, extent * .0063) * ring.dotSize / 100;
    const {outside, ribbon, fold, accents} = buildContours(ring, shape, strength, time, exposure);
    const edge = trace(new Path2D(), outside, extent, ellipse, rotation);
    const belt = trace(new Path2D(edge), ribbon, extent, ellipse, rotation, true);
    const seam = trace(new Path2D(), fold, extent, ellipse, rotation);

    ctx.save();
    ctx.scale(1, ellipse);
    const light = ctx.createRadialGradient(0, 0, extent * .69, 0, 0, extent * 1.17);
    light.addColorStop(0, color(hue, 40, 0));
    light.addColorStop(.59, color(hue, 47, .07 + exposure * .045));
    light.addColorStop(.66, color(hue, 54, .17 + exposure * .06));
    light.addColorStop(.83, color(hue, 48, .048));
    light.addColorStop(1, color(hue, 43, 0));
    ctx.fillStyle = light;
    ctx.fillRect(-extent * 1.20, -extent * 1.20, extent * 2.4, extent * 2.4);
    ctx.restore();

    ctx.save();
    ctx.clip(edge);
    drawCurtain(ctx, extent, ellipse, rotation, hue, exposure * Math.min(1, strength), time);
    drawMesh(ctx, ring, outside, extent, ellipse, rotation, hue, size, exposure, time, strength, spinAngle);
    ctx.restore();

    ctx.fillStyle = color(hue, 57, .57 + exposure * .17);
    ctx.fill(belt, "evenodd");
    drawAccents(ctx, accents, outside, ribbon, extent, ellipse, rotation, hue);
    ctx.strokeStyle = color(hue - 17, 79, .51 + exposure * .19);
    ctx.lineWidth = Math.max(.61, extent * .006);
    ctx.stroke(seam);
    ctx.lineJoin = "round";
    ctx.strokeStyle = color(hue, 68, .84);
    ctx.lineWidth = Math.max(1.1, extent * .015);
    ctx.stroke(edge);
    ctx.strokeStyle = color(hue + 7, 91, .95);
    ctx.lineWidth = Math.max(.65, extent * .0074);
    ctx.stroke(edge);
  }

  return {draw};
})();

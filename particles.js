"use strict";

const RingParticles = (() => {
  const textures = new Map();
  const width = 48;
  const center = width / 2;
  const core = 12;
  let layer;
  let ready = false;
  let active = false;
  let vertices = new Float32Array(0);

  function append(path, shape, x, y, radius) {
    if (shape === "square") {
      path.rect(x - radius, y - radius, radius * 2, radius * 2);
    } else if (shape === "diamond") {
      path.moveTo(x, y - radius);
      path.lineTo(x + radius, y);
      path.lineTo(x, y + radius);
      path.lineTo(x - radius, y);
      path.closePath();
    } else {
      path.moveTo(x + radius, y);
      path.arc(x, y, radius, 0, Math.PI * 2);
    }
  }

  function texture(shape, hue) {
    const tone = (Math.round(hue / 2) * 2 + 360) % 360;
    const key = `${shape}-${tone}`;
    if (textures.has(key)) return textures.get(key);

    const image = document.createElement("canvas");
    image.width = image.height = width;
    const ctx = image.getContext("2d");
    const glow = ctx.createRadialGradient(center, center, core / 2, center, center, center);
    glow.addColorStop(0, `hsl(${tone} 100% 58% / .35)`);
    glow.addColorStop(.46, `hsl(${tone} 100% 54% / .13)`);
    glow.addColorStop(1, `hsl(${tone} 100% 50% / 0)`);
    ctx.fillStyle = glow;
    ctx.fillRect(0, 0, width, width);

    const path = new Path2D();
    append(path, shape, center, center, core);
    if (shape === "sphere") {
      const surface = ctx.createRadialGradient(center - 4, center - 5, 0, center, center, core);
      surface.addColorStop(0, `hsl(${tone - 12} 100% 98%)`);
      surface.addColorStop(.40, `hsl(${tone - 9} 100% 87%)`);
      surface.addColorStop(.79, `hsl(${tone} 100% 68%)`);
      surface.addColorStop(1, `hsl(${tone} 100% 48% / .72)`);
      ctx.fillStyle = surface;
    } else {
      ctx.fillStyle = `hsl(${tone} 100% 81%)`;
    }
    ctx.fill(path);

    if (textures.size >= 96) textures.delete(textures.keys().next().value);
    textures.set(key, image);
    return image;
  }

  function createLayer() {
    const canvas = document.createElement("canvas");
    const gl = canvas.getContext("webgl", {alpha: true, antialias: false, depth: false});
    if (!gl) return null;
    const makeShader = (type, source) => {
      const shader = gl.createShader(type);
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      return shader;
    };
    const vertex = makeShader(gl.VERTEX_SHADER, `
      attribute vec4 particle;
      uniform vec2 offset;
      uniform vec2 size;
      uniform float dpi;
      varying mediump float opacity;
      void main() {
        vec2 point = (particle.xy + offset) / size;
        gl_Position = vec4(point.x * 2.0 - 1.0, 1.0 - point.y * 2.0, 0.0, 1.0);
        gl_PointSize = particle.z * dpi;
        opacity = particle.w;
      }`);
    const fragment = makeShader(gl.FRAGMENT_SHADER, `
      precision mediump float;
      uniform sampler2D stamp;
      varying mediump float opacity;
      void main() {
        gl_FragColor = texture2D(stamp, gl_PointCoord) * opacity;
      }`);
    const program = gl.createProgram();
    gl.attachShader(program, vertex);
    gl.attachShader(program, fragment);
    gl.linkProgram(program);
    gl.deleteShader(vertex);
    gl.deleteShader(fragment);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return null;
    gl.useProgram(program);
    const buffer = gl.createBuffer();
    const location = gl.getAttribLocation(program, "particle");
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.enableVertexAttribArray(location);
    gl.vertexAttribPointer(location, 4, gl.FLOAT, false, 0, 0);
    const stamp = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, stamp);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE);
    const uniforms = Object.fromEntries(["offset", "size", "dpi"].map(name => [name, gl.getUniformLocation(program, name)]));
    canvas.addEventListener("webglcontextlost", event => event.preventDefault());
    canvas.addEventListener("webglcontextrestored", () => { ready = false; });
    return {canvas, gl, uniforms, bitmap: null};
  }

  function beginFrame(width, height, pixelsWide, pixelsHigh) {
    if (!ready) {
      ready = true;
      try { layer = createLayer(); } catch { layer = null; }
    }
    active = Boolean(layer && !layer.gl.isContextLost());
    if (!active) return;
    const {canvas, gl, uniforms} = layer;
    if (canvas.width !== pixelsWide || canvas.height !== pixelsHigh) {
      canvas.width = pixelsWide;
      canvas.height = pixelsHigh;
      gl.viewport(0, 0, pixelsWide, pixelsHigh);
    }
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.uniform2f(uniforms.size, width, height);
    gl.uniform1f(uniforms.dpi, pixelsWide / width);
  }

  function batch(ctx, bitmap, cx, cy, count) {
    if (!active) {
      let lastOpacity;
      return {
        add(x, y, size, opacity) {
          if (opacity !== lastOpacity) ctx.globalAlpha = lastOpacity = opacity;
          ctx.drawImage(bitmap, x - size / 2, y - size / 2, size, size);
        },
        finish() {}
      };
    }
    if (vertices.length < count * 4) vertices = new Float32Array(count * 4);
    let end = 0;
    return {
      add(x, y, size, opacity) {
        vertices[end++] = x;
        vertices[end++] = y;
        vertices[end++] = size;
        vertices[end++] = opacity;
      },
      finish() {
        const {gl, uniforms} = layer;
        if (layer.bitmap !== bitmap) {
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, bitmap);
          layer.bitmap = bitmap;
        }
        gl.uniform2f(uniforms.offset, cx, cy);
        gl.bufferData(gl.ARRAY_BUFFER, vertices.subarray(0, end), gl.STREAM_DRAW);
        gl.drawArrays(gl.POINTS, 0, end / 4);
      }
    };
  }

  function endFrame(ctx, width, height) {
    if (!active) return;
    active = false;
    ctx.save();
    ctx.globalCompositeOperation = "lighter";
    ctx.drawImage(layer.canvas, 0, 0, width, height);
    ctx.restore();
  }

  return {append, texture, beginFrame, batch, endFrame};
})();

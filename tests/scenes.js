/* Deterministic synthetic photos with known object positions. */
'use strict';

function random(seed) {
  return () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };
}

const SHAPES = {
  disc: { size: [26, 26], inside: (u, v) => u * u + v * v <= 1 },
  stick: { size: [40, 7], inside: (u, v) => Math.abs(u) <= 1 && Math.abs(v) <= 1 },
  washer: {
    size: [26, 26],
    inside: (u, v) => {
      const d = Math.hypot(u, v);
      return d <= 1 && d >= 0.45;
    },
  },
  screw: {
    size: [38, 14],
    inside: (u, v) => (u < -0.6 && u >= -1 && Math.abs(v) <= 1) || (u >= -0.6 && u <= 1 && Math.abs(v) <= 0.45),
  },
};

/** options: width, height, background, noise, gradient, seed, objects[{shape,x,y,angle,color,scale}] */
function render({ width = 1200, height = 900, background, noise = 4, gradient = 0, seed = 1, objects }) {
  const rand = random(seed);
  const data = new Uint8ClampedArray(width * height * 4);
  const light = (x, y) => 1 - gradient * ((x / width + y / height) / 2);
  const put = (x, y, color) => {
    const i = (y * width + x) * 4;
    const n = (rand() + rand() - 1) * noise;
    for (let k = 0; k < 3; k++) data[i + k] = color[k] * light(x, y) + n;
    data[i + 3] = 255;
  };
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) put(x, y, background);
  for (const { shape, x, y, angle = 0, color, scale = 1 } of objects) {
    const { size, inside } = SHAPES[shape];
    const [a, b] = [size[0] * scale, size[1] * scale];
    const reach = Math.ceil(Math.hypot(a, b));
    const [cos, sin] = [Math.cos(angle), Math.sin(angle)];
    for (let py = Math.max(0, Math.round(y) - reach); py < Math.min(height, y + reach); py++) {
      for (let px = Math.max(0, Math.round(x) - reach); px < Math.min(width, x + reach); px++) {
        const dx = px - x;
        const dy = py - y;
        if (inside((dx * cos + dy * sin) / a, (-dx * sin + dy * cos) / b)) put(px, py, color);
      }
    }
  }
  return { data, width, height };
}

/** Objects on a jittered grid, never touching. */
function scatter({ shape, count, color, seed = 7, columns = 10, pitch = 105, scale = 1, origin = 75 }) {
  const rand = random(seed);
  return Array.from({ length: count }, (_, i) => ({
    shape,
    color: typeof color === 'function' ? color(i) : color,
    scale: scale * (0.94 + 0.12 * rand()),
    x: origin + (i % columns) * pitch + (rand() - 0.5) * 12,
    y: origin + Math.floor(i / columns) * pitch + (rand() - 0.5) * 12,
    angle: rand() * Math.PI,
  }));
}

function rectAround(object, margin = 6) {
  const [a, b] = SHAPES[object.shape].size.map((s) => s * (object.scale || 1));
  const angle = object.angle || 0;
  const w = Math.hypot(a * Math.cos(angle), b * Math.sin(angle)) + margin;
  const h = Math.hypot(a * Math.sin(angle), b * Math.cos(angle)) + margin;
  return { x: object.x - w, y: object.y - h, width: 2 * w, height: 2 * h };
}

module.exports = { render, scatter, rectAround };

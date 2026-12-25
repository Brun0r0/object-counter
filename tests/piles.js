/*
 * Harder synthetic photos: shaded, shiny pieces with soft shadows, packed next to
 * or against each other. `gap` is the space left between neighbours in pixels.
 */
'use strict';

function random(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Each piece maps local coordinates to a height (0 = outside), for shading. */
const PIECES = {
  // Wrapped sweet: a rounded body and two pleated paper twists.
  candy: {
    reach: 48,
    height(u, v) {
      const body = 1 - (u / 27) ** 2 - (v / 19) ** 2;
      if (body > 0) return 0.25 + Math.sqrt(body);
      const a = Math.abs(u);
      if (a < 22 || a > 45) return 0;
      const half = 5 + (a - 22) * 0.45;
      return Math.abs(v) < half ? 0.3 + 0.12 * Math.sin(v * 1.6) : 0;
    },
  },
  bonbon: {
    reach: 30,
    height(u, v) {
      const r = Math.hypot(u, v);
      const edge = 27 + 1.5 * Math.sin(Math.atan2(v, u) * 9);
      return r < edge ? 0.2 + Math.sqrt(1 - (r / 29) ** 2) : 0;
    },
  },
  spoon: {
    reach: 88,
    height(u, v) {
      const bowl = 1 - ((u + 58) / 28) ** 2 - (v / 18) ** 2;
      if (bowl > 0) return 0.35 + 0.3 * Math.abs(bowl - 0.45);
      const half = 4.5 + Math.max(0, u) * 0.035;
      return u > -40 && u < 86 && Math.abs(v) < half ? 0.35 + 0.1 * (1 - (v / half) ** 2) : 0;
    },
  },
  stick: { reach: 62, height: (u, v) => (Math.abs(u) < 60 && Math.abs(v) < 6 ? 0.5 : 0) },
};

function inside(kind, dx, dy, angle, scale) {
  const cos = Math.cos(angle) / scale;
  const sin = Math.sin(angle) / scale;
  return PIECES[kind].height(dx * cos + dy * sin, -dx * sin + dy * cos);
}

/**
 * Packs pieces outwards from a few cluster centres without overlapping, then adds
 * `loose` ones along the bottom, away from the clusters.
 */
function pack({ kind, count, gap, clusters, aligned, loose, vary, width, height, rand }) {
  const taken = new Uint8Array(width * height);
  const reach = Math.ceil(PIECES[kind].reach * (1 + vary));
  const pad = Math.max(0, gap);
  const size = () => 1 + vary * (2 * rand() - 1);
  const cells = (angle, scale) => {
    const list = [];
    for (let y = -reach; y <= reach; y++) {
      for (let x = -reach; x <= reach; x++) if (inside(kind, x, y, angle, scale)) list.push([x, y]);
    }
    return list;
  };
  const centers = Array.from({ length: clusters }, (_, i) => ({
    x: ((i % 3) + 0.5) * (width / Math.min(3, clusters)),
    y: (Math.floor(i / 3) + 0.5) * (height / Math.ceil(clusters / 3)),
    angle: rand() * Math.PI * 2,
  }));
  const placed = [];
  for (let i = 0; i < count; i++) {
    const center = centers[i % clusters];
    let best = null;
    const scale = size();
    for (let attempt = 0; attempt < 14; attempt++) {
      const angle = aligned ? center.angle + (rand() - 0.5) * 0.3 : rand() * Math.PI * 2;
      const shape = cells(angle, scale);
      const heading = rand() * Math.PI * 2;
      // Slide outwards until the piece fits, so that it ends up in contact.
      for (let r = 0; r < Math.max(width, height); r += 1) {
        if (best && r >= best.r) break;
        const x = Math.round(center.x + Math.cos(heading) * r);
        const y = Math.round(center.y + Math.sin(heading) * r);
        if (x < reach || y < reach || x >= width - reach || y >= height - reach) break;
        if (shape.every(([a, b]) => !taken[(y + b) * width + x + a])) {
          best = { r, x, y, angle, shape };
          break;
        }
      }
    }
    if (!best) continue;
    for (const [a, b] of best.shape) {
      for (let p = -pad; p <= pad; p++) {
        for (let q = -pad; q <= pad; q++) {
          if (p * p + q * q > pad * pad) continue;
          const at = (best.y + b + q) * width + best.x + a + p;
          if (at >= 0 && at < taken.length) taken[at] = 1;
        }
      }
    }
    placed.push({ kind, x: best.x, y: best.y, angle: best.angle, scale });
  }
  for (let i = 0; i < loose; i++) {
    placed.push({ kind, x: 150 + i * 220, y: height - 100, angle: rand() * Math.PI * 2, scale: size() });
  }
  return placed;
}

function renderPile({
  kind, count, gap = 0, clusters = 3, aligned = false, loose = 0, vary = 0.06, color, background,
  shine = 0.5, shadow = 0.35, noise = 5, gradient = 0.15, seed = 1, width = 1200, height = 900,
}) {
  const rand = random(seed);
  const objects = pack({ kind, count, gap, clusters, aligned, loose, vary, width, height, rand });
  const reach = Math.ceil(PIECES[kind].reach * (1 + vary));

  // Soft shadow: the pieces' silhouette, shifted and blurred.
  const shade = new Float32Array(width * height);
  const each = (object, visit) => {
    for (let dy = -reach; dy <= reach; dy++) {
      for (let dx = -reach; dx <= reach; dx++) {
        const h = inside(kind, dx, dy, object.angle, object.scale);
        if (h) visit(object.x + dx, object.y + dy, dx, dy, h);
      }
    }
  };
  for (const object of objects) {
    each(object, (x, y) => {
      if (x + 4 < width && y + 6 < height) shade[(y + 6) * width + x + 4] = 1;
    });
  }
  for (let pass = 0; pass < 2; pass++) {
    for (const [step, lines, length] of [[1, height, width], [width, width, height]]) {
      for (let line = 0; line < lines; line++) {
        const start = step === 1 ? line * width : line;
        const row = Float32Array.from({ length }, (_, i) => shade[start + i * step]);
        let sum = 0;
        for (let i = -4; i < length; i++) {
          sum += (row[i + 4] || 0) - (row[i - 5] || 0);
          if (i >= 0) shade[start + i * step] = sum / 9;
        }
      }
    }
  }

  const data = new Uint8ClampedArray(width * height * 4);
  const put = (x, y, rgb, light, gloss) => {
    const i = (y * width + x) * 4;
    const lamp = light * (1 - (gradient * (x / width + y / height)) / 2);
    const n = (rand() + rand() - 1) * noise;
    for (let k = 0; k < 3; k++) data[i + k] = (rgb[k] * lamp) * (1 - gloss) + 250 * gloss + n;
    data[i + 3] = 255;
  };
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) put(x, y, background, 1 - shadow * shade[y * width + x], 0);
  }
  for (const object of objects) {
    const phase = rand() * 6;
    each(object, (x, y, dx, dy, h) => {
      const hx = (inside(kind, dx + 1, dy, object.angle, object.scale) || 0) - h;
      const hy = (inside(kind, dx, dy + 1, object.angle, object.scale) || 0) - h;
      const slope = Math.max(-1, Math.min(1, (hx + hy) * 5));
      const crinkle = Math.sin(dx * 0.35 + phase) * Math.sin(dy * 0.42 + phase * 2);
      const gloss = shine * Math.max(0, crinkle * 1.6 - 0.75 + 0.5 * slope);
      put(x, y, color, 0.88 + 0.22 * slope + 0.08 * crinkle, Math.min(0.95, gloss));
    });
  }
  return { image: { data, width, height }, objects };
}

/** Rectangle a person would draw around a piece. */
function rectAroundPiece({ kind, x, y, angle, scale }, margin = 3) {
  const reach = Math.ceil(PIECES[kind].reach * scale);
  let [x0, y0, x1, y1] = [reach, reach, -reach, -reach];
  for (let dy = -reach; dy <= reach; dy++) {
    for (let dx = -reach; dx <= reach; dx++) {
      if (!inside(kind, dx, dy, angle, scale)) continue;
      x0 = Math.min(x0, dx);
      x1 = Math.max(x1, dx);
      y0 = Math.min(y0, dy);
      y1 = Math.max(y1, dy);
    }
  }
  return { x: x + x0 - margin, y: y + y0 - margin, width: x1 - x0 + 2 * margin, height: y1 - y0 + 2 * margin };
}

/** How many pieces own exactly one marker, and how many markers hit nothing. */
function matchMarkers(objects, markers) {
  const hits = objects.map(() => 0);
  let stray = 0;
  for (const m of markers) {
    const i = objects.findIndex((o) => inside(o.kind, Math.round(m.x - o.x), Math.round(m.y - o.y), o.angle, o.scale));
    if (i < 0) stray++;
    else hits[i]++;
  }
  return { single: hits.filter((n) => n === 1).length, stray };
}

module.exports = { renderPile, rectAroundPiece, matchMarkers };

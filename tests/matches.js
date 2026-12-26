/*
 * Synthetic photo of matches on a pale, slightly textured table with two light
 * reflections: loose ones in every direction plus crossed and touching heaps.
 * `cast` adds the hard shadow of a side lamp: { dx, dy, depth, tint }.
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

const HALF = 62;
const WIDTH = 4.2;

/** 0 = outside, 1 = stick, 2 = head. The head is slightly wider. */
function part(match, x, y) {
  const dx = x - match.x;
  const dy = y - match.y;
  const u = (dx * Math.cos(match.angle) + dy * Math.sin(match.angle)) / match.scale;
  const v = (-dx * Math.sin(match.angle) + dy * Math.cos(match.angle)) / match.scale;
  if (((u - HALF + 8) / 10) ** 2 + (v / 6.2) ** 2 <= 1) return 2;
  return Math.abs(u) <= HALF && Math.abs(v) <= WIDTH ? 1 : 0;
}

/** Smooth random field built from interpolated noise. */
function texture(rand, width, height, cell) {
  const cols = Math.ceil(width / cell) + 2;
  const grid = Float32Array.from({ length: cols * (Math.ceil(height / cell) + 2) }, () => rand() * 2 - 1);
  return (x, y) => {
    const i = Math.floor(x / cell);
    const j = Math.floor(y / cell);
    const u = x / cell - i;
    const v = y / cell - j;
    const at = (a, b) => grid[(j + b) * cols + i + a];
    return (at(0, 0) * (1 - u) + at(1, 0) * u) * (1 - v) + (at(0, 1) * (1 - u) + at(1, 1) * u) * v;
  };
}

function renderMatches({ seed = 1, loose = 22, heaped = 18, distractors = 0, glare = 1, grain = 9, stick = [222, 184, 112], cast = null, width = 1200, height = 1600 } = {}) {
  const rand = random(seed);
  const matches = [];
  const clear = (m, room) => matches.every((o) => {
    // Distance between the two segments, sampled.
    for (let s = -1; s <= 1; s += 0.1) {
      for (let t = -1; t <= 1; t += 0.1) {
        const ax = m.x + Math.cos(m.angle) * HALF * s - o.x - Math.cos(o.angle) * HALF * t;
        const ay = m.y + Math.sin(m.angle) * HALF * s - o.y - Math.sin(o.angle) * HALF * t;
        if (Math.hypot(ax, ay) < room) return false;
      }
    }
    return true;
  });
  const heaps = [[0.42, 0.47], [0.6, 0.58]];
  for (let i = 0; i < heaped; i++) {
    const [cx, cy] = heaps[i % 2];
    const spread = 85;
    matches.push({
      x: width * cx + (rand() - 0.5) * 2 * spread, y: height * cy + (rand() - 0.5) * 2 * spread,
      angle: rand() * 2 * Math.PI, scale: 0.95 + 0.1 * rand(), loose: false,
    });
  }
  for (let tries = 0, n = 0; n < loose && tries < 20000; tries++) {
    const m = {
      x: 90 + rand() * (width - 180), y: 90 + rand() * (height - 180),
      angle: rand() * 2 * Math.PI, scale: 0.95 + 0.1 * rand(), loose: true,
    };
    if (!clear(m, 26)) continue;
    matches.push(m);
    n++;
  }
  const others = []; // things that are not matches
  for (let tries = 0; others.length < distractors && tries < 5000; tries++) {
    const o = { x: 60 + rand() * (width - 120), y: 60 + rand() * (height - 120), angle: 0, r: 9 + rand() * 9 };
    if (clear(o, 90)) others.push({ ...o, kind: others.length % 3 });
  }

  const coarse = texture(rand, width, height, 14);
  const streak = texture(rand, width * 0.2, height, 5);
  const lights = [[0.28, 0.2, 260], [0.75, 0.72, 300]];
  const owner = new Int16Array(width * height).fill(-1);
  matches.forEach((m, k) => {
    for (let y = Math.max(0, Math.floor(m.y - 80)); y < Math.min(height, m.y + 80); y++) {
      for (let x = Math.max(0, Math.floor(m.x - 80)); x < Math.min(width, m.x + 80); x++) {
        if (part(m, x, y)) owner[y * width + x] = k;
      }
    }
  });
  /** Share of the lamp hidden from this table pixel, soft over about 3 px. */
  const castAt = (x, y) => {
    if (!cast) return 0;
    let hidden = 0;
    for (let b = -1; b <= 1; b++) {
      for (let a = -1; a <= 1; a++) {
        const sx = x - cast.dx + a;
        const sy = y - cast.dy + b;
        if (sx >= 0 && sy >= 0 && sx < width && sy < height && owner[sy * width + sx] >= 0) hidden++;
      }
    }
    return hidden / 9;
  };
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const k = owner[y * width + x];
      let rgb = [196, 184, 168];
      let shine = 0;
      let tint = 0;
      const grainHere = grain * (0.6 * coarse(x, y) + 0.8 * streak(x * 0.2, y));
      for (const [lx, ly, r] of lights) {
        shine += glare * 0.75 * Math.exp(-(((x - lx * width) / r) ** 2 + ((y - ly * height) / (r * 0.8)) ** 2) * 2);
      }
      let light = 1 - 0.15 * (y / height) + grainHere / 190;
      if (k >= 0) {
        rgb = part(matches[k], x, y) === 2 ? [168, 42, 38] : stick;
        const m = matches[k];
        const v = (-(x - m.x) * Math.sin(m.angle) + (y - m.y) * Math.cos(m.angle)) / m.scale;
        light = 0.98 - 0.15 * (y / height) - 0.035 * v;
        shine *= 0.35;
      } else {
        // Contact shadow below and to the right.
        for (const [d, s] of [[3, 0.2], [6, 0.12]]) {
          const i = (y - d) * width + x - d;
          if (x >= d && y >= d && owner[i] >= 0) light -= s;
        }
        tint = castAt(x, y);
        if (tint) {
          light *= 1 - cast.depth * tint;
          shine *= 1 - tint;
        }
        for (const o of others) {
          if (Math.hypot(x - o.x, y - o.y) < o.r) rgb = [stick, [168, 42, 38], [90, 120, 160]][o.kind];
        }
      }
      shine = Math.max(0, Math.min(0.92, shine));
      const n = (rand() + rand() - 1) * 7;
      const i = (y * width + x) * 4;
      for (let c = 0; c < 3; c++) data[i + c] = rgb[c] * light * (1 - shine) * (1 + tint * ((cast?.tint || [0, 0, 0])[c])) + 252 * shine + n;
      data[i + 3] = 255;
    }
  }
  return { image: { data, width, height }, matches };
}

function rectAroundMatch({ x, y, angle, scale }, margin = 4) {
  const w = (Math.abs(Math.cos(angle)) * HALF + 6) * scale + margin;
  const h = (Math.abs(Math.sin(angle)) * HALF + 6) * scale + margin;
  return { x: x - w, y: y - h, width: 2 * w, height: 2 * h };
}

/** Loose matches with exactly one marker, and markers that touch no match. */
function review(matches, markers) {
  const near = (m, p) => [[0, 0], [4, 0], [-4, 0], [0, 4], [0, -4]].some(([a, b]) => part(m, p.x + a, p.y + b));
  const alone = matches.filter((m) => m.loose);
  return {
    looseTotal: alone.length,
    looseFound: alone.filter((m) => markers.filter((p) => near(m, p)).length === 1).length,
    stray: markers.filter((p) => !matches.some((m) => near(m, p))).length,
  };
}

module.exports = { renderMatches, rectAroundMatch, review };

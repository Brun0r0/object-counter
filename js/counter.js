/*
 * Counting engine: takes an image and 1-3 example rectangles, returns scored
 * candidates. It knows nothing about the UI. Runs in a classic worker
 * (importScripts) and in Node (require).
 */
(function (root) {
  'use strict';

  const L_SCALE = 100 / 255; // OpenCV stores L in 0-255; a and b keep unit steps
  const DIST_GAIN = 2.5; // spreads colour distances over the 8-bit range
  const MAX_COMPONENTS = 4000;
  const MAX_CLUSTER = 400; // blobs bigger than this many objects are not objects

  /** Collects OpenCV objects so they are freed even when a step throws. */
  function withScope(fn) {
    const owned = [];
    const own = (obj) => {
      owned.push(obj);
      return obj;
    };
    try {
      return fn(own);
    } finally {
      for (const obj of owned) obj.delete();
    }
  }

  function percentile(values, p) {
    if (!values.length) return 0;
    const sorted = Float64Array.from(values).sort();
    return sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
  }

  function clampRect(rect, width, height) {
    const x = Math.max(0, Math.min(width - 1, Math.round(rect.x)));
    const y = Math.max(0, Math.min(height - 1, Math.round(rect.y)));
    return {
      x,
      y,
      width: Math.max(1, Math.min(width - x, Math.round(rect.width))),
      height: Math.max(1, Math.min(height - y, Math.round(rect.height))),
    };
  }

  function expandRect(rect, width, height) {
    const pad = Math.max(5, Math.round(0.25 * Math.max(rect.width, rect.height)));
    const x = Math.max(0, rect.x - pad);
    const y = Math.max(0, rect.y - pad);
    return {
      x,
      y,
      width: Math.min(width, rect.x + rect.width + pad) - x,
      height: Math.min(height, rect.y + rect.height + pad) - y,
    };
  }

  const contains = (r, x, y) => x >= r.x && y >= r.y && x < r.x + r.width && y < r.y + r.height;

  /** Visits pixel indexes inside the examples, or in the band around them. */
  function forEachSample(rects, width, height, inside, visit) {
    for (const rect of rects) {
      const area = inside ? rect : expandRect(rect, width, height);
      for (let y = area.y; y < area.y + area.height; y++) {
        for (let x = area.x; x < area.x + area.width; x++) {
          if (inside || !rects.some((r) => contains(r, x, y))) visit(y * width + x);
        }
      }
    }
  }

  const colorDistance = (L, a, b, L2, a2, b2) =>
    Math.hypot((L - L2) * L_SCALE, a - a2, b - b2);

  /**
   * Smooth background colour for every pixel. Starts from the colour around the
   * examples and spreads outwards through pixels that match the colour known
   * nearby, so uneven lighting is followed while objects are left out.
   */
  function estimateBackground(cv, own, lab, examples, seed, tolerance, objectSize) {
    const { cols: width, rows: height } = lab;
    const factor = Math.min(1, 240 / Math.max(width, height));
    const w = Math.max(1, Math.round(width * factor));
    const h = Math.max(1, Math.round(height * factor));
    const small = own(new cv.Mat());
    cv.resize(lab, small, new cv.Size(w, h), 0, 0, cv.INTER_AREA);
    const px = small.data;

    const field = new Float32Array(w * h * 3);
    for (let i = 0; i < w * h; i++) field.set(seed, i * 3);
    // How much background was seen near each pixel; zero = not reached yet.
    const known = new Float32Array(w * h);
    const reach = examples.map((r) => ({
      x: Math.floor(r.x * factor) - 2,
      y: Math.floor(r.y * factor) - 2,
      width: Math.ceil(r.width * factor) + 4,
      height: Math.ceil(r.height * factor) + 4,
    }));
    for (let i = 0; i < w * h; i++) {
      if (reach.some((r) => contains(r, i % w, Math.floor(i / w)))) known[i] = 1;
    }

    const weighted = own(new cv.Mat(h, w, cv.CV_32FC4));
    const blurred = own(new cv.Mat());
    const sigma = Math.max(0.06 * Math.max(w, h), objectSize * factor * 0.8);
    let previousCount = -1;
    for (let pass = 0; pass < 40; pass++) {
      const src = weighted.data32F;
      let count = 0;
      for (let i = 0; i < w * h; i++) {
        const c = i * 3;
        const isBackground =
          known[i] > 0.02 &&
          colorDistance(px[c], px[c + 1], px[c + 2], field[c], field[c + 1], field[c + 2]) < tolerance;
        if (isBackground) count++;
        const o = i * 4;
        for (let k = 0; k < 3; k++) src[o + k] = isBackground ? px[c + k] : 0;
        src[o + 3] = isBackground ? 1 : 0;
      }
      if (Math.abs(count - previousCount) < 0.0005 * w * h) break;
      previousCount = count;
      cv.GaussianBlur(weighted, blurred, new cv.Size(0, 0), sigma, sigma, cv.BORDER_REPLICATE);
      const out = blurred.data32F;
      for (let i = 0; i < w * h; i++) {
        known[i] = out[i * 4 + 3];
        if (known[i] < 0.002) continue;
        for (let k = 0; k < 3; k++) field[i * 3 + k] = out[i * 4 + k] / known[i];
      }
    }

    const smallField = own(new cv.Mat(h, w, cv.CV_8UC3));
    for (let i = 0; i < field.length; i++) smallField.data[i] = Math.round(field[i]);
    const full = own(new cv.Mat());
    cv.resize(smallField, full, new cv.Size(width, height), 0, 0, cv.INTER_LINEAR);
    return full;
  }

  /** Otsu threshold over a 256-bin histogram. */
  function otsu(hist) {
    let total = 0;
    let sum = 0;
    for (let i = 0; i < 256; i++) {
      total += hist[i];
      sum += i * hist[i];
    }
    let below = 0;
    let sumBelow = 0;
    let best = 0;
    let threshold = 0;
    for (let i = 0; i < 256; i++) {
      below += hist[i];
      sumBelow += i * hist[i];
      const above = total - below;
      if (!below || !above) continue;
      const diff = sumBelow / below - (sum - sumBelow) / above;
      const variance = below * above * diff * diff;
      if (variance > best) {
        best = variance;
        threshold = i;
      }
    }
    return threshold;
  }

  /** Fills holes too small to be background showing between objects. */
  function fillSmallHoles(cv, own, mask, maxArea) {
    const contours = own(new cv.MatVector());
    const hierarchy = own(new cv.Mat());
    cv.findContours(mask, contours, hierarchy, cv.RETR_CCOMP, cv.CHAIN_APPROX_SIMPLE);
    for (let i = 0; i < contours.size(); i++) {
      if (hierarchy.data32S[i * 4 + 3] < 0) continue;
      const contour = contours.get(i);
      if (cv.contourArea(contour) <= maxArea) {
        cv.drawContours(mask, contours, i, new cv.Scalar(255), cv.FILLED);
      }
      contour.delete();
    }
  }

  /** Copies the pixels with a given label into a padded mask of their own. */
  function extractMask(cv, labels, id, box) {
    const pad = 1;
    const mask = cv.Mat.zeros(box.height + 2 * pad, box.width + 2 * pad, cv.CV_8UC1);
    const src = labels.data32S;
    const dst = mask.data;
    for (let y = 0; y < box.height; y++) {
      const from = (box.y + y) * labels.cols + box.x;
      const to = (y + pad) * mask.cols + pad;
      for (let x = 0; x < box.width; x++) if (src[from + x] === id) dst[to + x] = 255;
    }
    return mask;
  }

  function readBox(stats, i) {
    const s = stats.data32S;
    return { x: s[i * 5], y: s[i * 5 + 1], width: s[i * 5 + 2], height: s[i * 5 + 3], area: s[i * 5 + 4] };
  }

  /** Measures one object. `mask` is padded by 1 px around `box`. */
  function describe(cv, lab, mask, box) {
    return withScope((own) => {
      const sums = [0, 0, 0];
      let area = 0;
      let sx = 0;
      let sy = 0;
      for (let y = 0; y < box.height; y++) {
        for (let x = 0; x < box.width; x++) {
          if (!mask.data[(y + 1) * mask.cols + x + 1]) continue;
          const c = ((box.y + y) * lab.cols + box.x + x) * 3;
          for (let k = 0; k < 3; k++) sums[k] += lab.data[c + k];
          sx += x;
          sy += y;
          area++;
        }
      }
      if (!area) return null;

      const contours = own(new cv.MatVector());
      cv.findContours(mask, contours, own(new cv.Mat()), cv.RETR_EXTERNAL, cv.CHAIN_APPROX_NONE);
      let outline = null;
      for (let i = 0; i < contours.size(); i++) {
        const contour = own(contours.get(i));
        if (!outline || contour.rows > outline.rows) outline = contour;
      }
      const hull = own(new cv.Mat());
      cv.convexHull(outline, hull);
      const side = cv.minAreaRect(outline).size;
      // +1: contours run through pixel centres
      const long = Math.max(side.width, side.height) + 1;
      const short = Math.min(side.width, side.height) + 1;
      const perimeter = cv.arcLength(outline, true);
      const outlineArea = cv.contourArea(outline);
      return {
        x: box.x + sx / area + 0.5,
        y: box.y + sy / area + 0.5,
        area,
        long,
        aspect: long / short,
        solidity: outlineArea / Math.max(1, cv.contourArea(hull)),
        circularity: perimeter ? Math.min(1, (4 * Math.PI * outlineArea) / (perimeter * perimeter)) : 1,
        color: sums.map((s) => s / area),
      };
    });
  }

  function colorTerm(object, ref) {
    const [L, a, b] = object.color;
    const [L2, a2, b2] = ref.color;
    // Lightness counts less: it changes with shadows and reflections.
    const distance = Math.hypot((L - L2) * L_SCALE * 0.6, a - a2, b - b2);
    return distance / Math.max(12, 0.35 * ref.contrast);
  }

  const areaTerm = (object, ref) => Math.abs(Math.log2(object.area / ref.area)) / 1.1;

  function shapeTerm(object, ref) {
    const reliability = ref.area < 80 ? 0.5 : 1; // tiny outlines are mostly noise
    return (
      reliability *
      Math.max(
        Math.abs(Math.log(object.aspect / ref.aspect)) / 0.7,
        Math.abs(object.solidity - ref.solidity) / 0.25,
        Math.abs(object.circularity - ref.circularity) / 0.35
      )
    );
  }

  /** 0 = identical to an example; the UI accepts scores up to its tolerance. */
  function dissimilarity(object, refs, useShape) {
    return Math.min(
      ...refs.map((ref) =>
        Math.max(areaTerm(object, ref), colorTerm(object, ref), useShape ? shapeTerm(object, ref) : 0)
      )
    );
  }

  /** Learns what the example looks like from the foreground inside its rectangle. */
  function learnExample(cv, lab, mask, labels, stats, dist, rect) {
    const counts = new Map();
    for (let y = rect.y; y < rect.y + rect.height; y++) {
      for (let x = rect.x; x < rect.x + rect.width; x++) {
        const id = labels.data32S[y * labels.cols + x];
        if (id) counts.set(id, (counts.get(id) || 0) + 1);
      }
    }
    let id = 0;
    let inside = 0;
    for (const [key, count] of counts) if (count > inside) [id, inside] = [key, count];
    if (inside < Math.max(9, 0.03 * rect.width * rect.height)) return null;

    // Use the whole blob when the rectangle merely clipped it; otherwise the
    // example touches a neighbour and only the marked part is trusted.
    const whole = readBox(stats, id);
    const box = whole.area <= 1.6 * inside ? whole : rect;
    const own = extractMask(cv, labels, id, box);
    const distance = new cv.Mat();
    try {
      const ref = describe(cv, lab, own, box);
      cv.distanceTransform(own, distance, cv.DIST_L2, 5);
      ref.innerRadius = cv.minMaxLoc(distance).maxVal;
      let sum = 0;
      for (let y = 0; y < box.height; y++) {
        for (let x = 0; x < box.width; x++) {
          if (own.data[(y + 1) * own.cols + x + 1]) sum += dist[(box.y + y) * lab.cols + box.x + x];
        }
      }
      ref.contrast = sum / ref.area / DIST_GAIN;
      return ref;
    } finally {
      own.delete();
      distance.delete();
    }
  }

  /** Gives each blob pixel the label of the core that reaches it first. */
  function growCores(labels, mask, stride) {
    let front = [];
    for (let i = 0; i < labels.length; i++) if (labels[i]) front.push(i);
    // Alternating 4- and 8-neighbour steps approximates a circular front.
    const straight = [-1, 1, -stride, stride];
    const all = [...straight, -stride - 1, -stride + 1, stride - 1, stride + 1];
    for (let step = 0; front.length; step++) {
      const next = [];
      for (const i of front) {
        for (const offset of step % 2 ? all : straight) {
          const j = i + offset;
          if (mask[j] && !labels[j]) {
            labels[j] = labels[i];
            next.push(j);
          }
        }
      }
      // Straight steps can stall on diagonal links, so retry those pixels once.
      front = next.length || step % 2 ? next : front;
    }
  }

  /**
   * Splits a blob of touching objects: the centres of a distance transform are
   * the objects' cores, which then grow back to share the whole blob.
   */
  function splitCluster(cv, lab, mask, box, ref, expected) {
    return withScope((own) => {
      const distance = own(new cv.Mat());
      cv.distanceTransform(mask, distance, cv.DIST_L2, 5);
      let best = null;
      for (const level of [0.4, 0.5, 0.6, 0.7, 0.8, 0.9]) {
        const cores = own(new cv.Mat());
        cv.threshold(distance, cores, level * ref.innerRadius, 255, cv.THRESH_BINARY);
        cores.convertTo(cores, cv.CV_8U);
        const markers = own(new cv.Mat());
        const count = cv.connectedComponents(cores, markers, 8, cv.CV_32S) - 1;
        const error = Math.abs(count - expected);
        if (count > 0 && (!best || error < best.error)) best = { markers, count, error };
      }
      if (!best || best.count < 2 || best.error > Math.max(0.6, 0.25 * expected)) return null;

      const { markers, count } = best;
      growCores(markers.data32S, mask.data, mask.cols);

      const pieces = [];
      for (let id = 1; id <= count; id++) {
        const local = own(extractMask(cv, markers, id, { x: 1, y: 1, width: box.width, height: box.height }));
        const piece = describe(cv, lab, local, box);
        if (piece) pieces.push(piece);
      }
      return pieces;
    });
  }

  /** Spreads `count` points over a blob that could not be split (k-means). */
  function spreadPoints(mask, box, count) {
    const xs = [];
    const ys = [];
    const step = Math.max(1, Math.floor(Math.sqrt((box.width * box.height) / 20000)));
    for (let y = 0; y < box.height; y += step) {
      for (let x = 0; x < box.width; x += step) {
        if (mask.data[(y + 1) * mask.cols + x + 1]) {
          xs.push(x);
          ys.push(y);
        }
      }
    }
    // Start from points along the longest side so the result is repeatable.
    const order = xs.map((_, i) => i);
    if (box.width >= box.height) order.sort((i, j) => xs[i] - xs[j] || ys[i] - ys[j]);
    else order.sort((i, j) => ys[i] - ys[j] || xs[i] - xs[j]);
    const centers = [];
    for (let i = 0; i < count; i++) {
      const pick = order[Math.min(order.length - 1, Math.floor(((i + 0.5) * order.length) / count))];
      if (pick !== undefined) centers.push({ x: xs[pick], y: ys[pick] });
    }
    for (let pass = 0; pass < 12; pass++) {
      const sums = centers.map(() => [0, 0, 0]);
      for (let i = 0; i < xs.length; i++) {
        let nearest = 0;
        let min = Infinity;
        for (let c = 0; c < centers.length; c++) {
          const d = (xs[i] - centers[c].x) ** 2 + (ys[i] - centers[c].y) ** 2;
          if (d < min) [nearest, min] = [c, d];
        }
        sums[nearest][0] += xs[i];
        sums[nearest][1] += ys[i];
        sums[nearest][2]++;
      }
      sums.forEach(([x, y, n], c) => {
        if (n) centers[c] = { x: x / n, y: y / n };
      });
    }
    return centers.map((c) => ({ x: box.x + c.x + 0.5, y: box.y + c.y + 0.5 }));
  }

  /**
   * @param cv     initialised OpenCV.js module
   * @param image  { data: RGBA bytes, width, height }
   * @param rects  1-3 rectangles { x, y, width, height } in image pixels
   * @returns { candidates: [{ id, x, y, score, estimated }], radius, warnings }
   */
  function analyze(cv, image, rects) {
    return withScope((own) => {
      const { width, height } = image;
      const size = width * height;
      const examples = rects.map((r) => clampRect(r, width, height));

      const rgba = own(new cv.Mat(height, width, cv.CV_8UC4));
      rgba.data.set(image.data);
      const lab = own(new cv.Mat());
      cv.cvtColor(rgba, lab, cv.COLOR_RGBA2RGB);
      cv.GaussianBlur(lab, lab, new cv.Size(3, 3), 0);
      cv.cvtColor(lab, lab, cv.COLOR_RGB2Lab);

      // 1. Background: colour around the examples, then followed over the photo.
      const ring = [[], [], []];
      forEachSample(examples, width, height, false, (i) => {
        for (let k = 0; k < 3; k++) ring[k].push(lab.data[i * 3 + k]);
      });
      if (!ring[0].length) return { candidates: [], radius: 0, warnings: ['exampleNotFound'] };
      const seed = ring.map((channel) => percentile(channel, 0.5));
      const contrasts = [];
      forEachSample(examples, width, height, true, (i) => {
        const c = i * 3;
        contrasts.push(colorDistance(lab.data[c], lab.data[c + 1], lab.data[c + 2], ...seed));
      });
      const tolerance = Math.max(4, Math.min(22, 0.4 * percentile(contrasts, 0.75)));
      const objectSize = Math.max(...examples.map((r) => Math.max(r.width, r.height)));
      const background = estimateBackground(cv, own, lab, examples, seed, tolerance, objectSize);

      // 2. Foreground: distance to that background, threshold learned on the examples.
      const distMat = own(new cv.Mat(height, width, cv.CV_8UC1));
      const dist = distMat.data;
      const p = lab.data;
      const q = background.data;
      for (let i = 0, c = 0; i < size; i++, c += 3) {
        const dL = (p[c] - q[c]) * L_SCALE;
        const da = p[c + 1] - q[c + 1];
        const db = p[c + 2] - q[c + 2];
        dist[i] = Math.min(255, DIST_GAIN * Math.sqrt(dL * dL + da * da + db * db));
      }
      const hist = new Float64Array(256);
      const ringDist = [];
      forEachSample(examples, width, height, true, (i) => hist[dist[i]]++);
      forEachSample(examples, width, height, false, (i) => {
        hist[dist[i]]++;
        ringDist.push(dist[i]);
      });
      const noiseMedian = percentile(ringDist, 0.5);
      const noiseSpread = percentile(ringDist.map((d) => Math.abs(d - noiseMedian)), 0.5);
      const threshold = Math.max(8, noiseMedian + 4 * noiseSpread, 0.85 * otsu(hist));
      const mask = own(new cv.Mat());
      cv.threshold(distMat, mask, threshold, 255, cv.THRESH_BINARY);

      const shortSide = Math.min(...examples.map((r) => Math.min(r.width, r.height)));
      if (shortSide >= 12) {
        const kernel = (n) => own(cv.getStructuringElement(cv.MORPH_ELLIPSE, new cv.Size(n, n)));
        cv.morphologyEx(mask, mask, cv.MORPH_OPEN, kernel(3));
        cv.morphologyEx(mask, mask, cv.MORPH_CLOSE, kernel(shortSide >= 60 ? 5 : 3));
      }
      // Large enough for washers and nuts, too small for gaps between objects.
      const exampleArea = Math.min(...examples.map((r) => r.width * r.height));
      fillSmallHoles(cv, own, mask, 0.35 * exampleArea);

      const labels = own(new cv.Mat());
      const stats = own(new cv.Mat());
      const components = cv.connectedComponentsWithStats(mask, labels, stats, own(new cv.Mat()), 8, cv.CV_32S);

      // 3. Learn the examples.
      const refs = examples
        .map((rect) => learnExample(cv, lab, mask, labels, stats, dist, rect))
        .filter(Boolean);
      if (!refs.length) return { candidates: [], radius: 0, warnings: ['exampleNotFound'] };
      const maxArea = Math.max(...refs.map((r) => r.area));
      const minArea = Math.min(...refs.map((r) => r.area));
      const meanArea = refs.reduce((sum, r) => sum + r.area, 0) / refs.length;

      // 4. Score every blob, splitting the ones that hold several objects.
      const candidates = [];
      const add = (point, score, estimated) =>
        candidates.push({ id: candidates.length, x: point.x, y: point.y, score, estimated });
      let specks = 0;
      const blobs = [];
      for (let i = 1; i < components; i++) {
        const box = readBox(stats, i);
        if (box.area < 0.2 * minArea) specks++;
        else blobs.push([i, box]);
      }
      blobs.sort((a, b) => b[1].area - a[1].area);
      for (const [i, box] of blobs.slice(0, MAX_COMPONENTS)) {
        if (box.area > MAX_CLUSTER * meanArea) continue;
        const local = extractMask(cv, labels, i, box);
        try {
          const blob = describe(cv, lab, local, box);
          const ref = refs.reduce((a, b) => (colorTerm(blob, b) < colorTerm(blob, a) ? b : a));
          const color = colorTerm(blob, ref);
          const expected = blob.area / meanArea;
          const sameShape = shapeTerm(blob, ref) < 0.3 && ref.area >= 80;
          if (blob.area <= 1.5 * maxArea || (expected < 4 && sameShape) || color > 3) {
            add(blob, dissimilarity(blob, refs, true), false);
            continue;
          }
          const pieces = splitCluster(cv, lab, local, box, ref, expected);
          if (pieces) {
            for (const piece of pieces) add(piece, dissimilarity(piece, refs, false), false);
          } else if (expected < 1.7) {
            add(blob, dissimilarity(blob, refs, true), false);
          } else {
            for (const point of spreadPoints(local, box, Math.round(expected))) add(point, color, true);
          }
        } finally {
          local.delete();
        }
      }
      // Number objects in reading order.
      const rowHeight = Math.max(...refs.map((r) => r.long));
      candidates.sort((a, b) => Math.floor(a.y / rowHeight) - Math.floor(b.y / rowHeight) || a.x - b.x);
      candidates.forEach((c, i) => (c.id = i));

      // 5. Judge the photo.
      const accepted = candidates.filter((c) => c.score <= 1);
      const warnings = [];
      if (accepted.filter((c) => c.estimated).length > 0.15 * accepted.length) warnings.push('touching');
      if (specks > 20 + 2 * accepted.length || noiseSpread > 12) warnings.push('busyBackground');
      if (Math.max(...refs.map((r) => r.contrast)) < 12) warnings.push('lowContrast');
      if (minArea < 60) warnings.push('smallObject');
      return { candidates, radius: Math.sqrt(meanArea / Math.PI), warnings };
    });
  }

  const api = { analyze };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.ObjectCounter = api;
})(typeof self !== 'undefined' ? self : globalThis);

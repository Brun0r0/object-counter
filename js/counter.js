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
   * Picks the background colour near an example. Neighbouring objects may fill
   * most of that area, so colours are clustered and the winner is the one that is
   * common around the example and in the whole photo, but not at its centre.
   */
  function findBackgroundColor(lab, example, examples) {
    const { cols: width, rows: height, data } = lab;
    const ring = [];
    const center = [];
    const inExample = (i) => examples.some((r) => contains(r, i % width, Math.floor(i / width)));
    forEachSample([example], width, height, false, (i) => {
      if (!inExample(i)) ring.push(i);
    });
    if (!ring.length) return null;
    const { x: left, y: top, width: w, height: h } = example;
    for (let y = top; y < top + h; y++) {
      for (let x = left; x < left + w; x++) {
        if (Math.hypot((x - left) / w - 0.5, (y - top) / h - 0.5) < 0.22) center.push(y * width + x);
      }
    }
    const thin = (list, n) => list.filter((_, i) => i % Math.ceil(list.length / n) === 0);
    const groups = [thin(ring, 2000), thin(center, 2000), []];
    const stride = Math.max(1, Math.floor((width * height) / 4000));
    for (let i = 0; i < width * height; i += stride) groups[2].push(i);

    const at = (i) => [data[i * 3], data[i * 3 + 1], data[i * 3 + 2]];
    const local = [...groups[0], ...groups[1]].map(at);
    const means = [local[0]]; // k-means, seeded with mutually distant colours
    while (means.length < 4) {
      let far = null;
      let max = -1;
      for (const c of local) {
        const d = Math.min(...means.map((m) => colorDistance(...c, ...m)));
        if (d > max) [far, max] = [c, d];
      }
      if (max < 6) break;
      means.push(far);
    }
    const nearest = (c) => {
      let best = 0;
      for (let k = 1; k < means.length; k++) {
        if (colorDistance(...c, ...means[k]) < colorDistance(...c, ...means[best])) best = k;
      }
      return best;
    };
    for (let pass = 0; pass < 8; pass++) {
      const sums = means.map(() => [0, 0, 0, 0]);
      for (const c of local) {
        const sum = sums[nearest(c)];
        for (let k = 0; k < 3; k++) sum[k] += c[k];
        sum[3]++;
      }
      sums.forEach((sum, k) => {
        if (sum[3]) means[k] = [sum[0] / sum[3], sum[1] / sum[3], sum[2] / sum[3]];
      });
    }
    const shares = groups.map((group) => {
      const share = means.map(() => 0);
      for (const i of group) {
        const c = at(i);
        const k = nearest(c);
        if (colorDistance(...c, ...means[k]) < 25) share[k] += 1 / group.length;
      }
      return share;
    });
    let best = 0;
    const score = (k) => (shares[0][k] + shares[2][k]) / (shares[1][k] + 0.15);
    for (let k = 1; k < means.length; k++) if (score(k) > score(best)) best = k;
    return means[best];
  }

  /**
   * Smooth background colour for every pixel. Starts from the colour around the
   * examples and spreads outwards through pixels that match the colour known
   * nearby, so uneven lighting is followed while objects are left out.
   */
  function estimateBackground(cv, own, lab, examples, seeds, tolerance, objectSize) {
    const { cols: width, rows: height } = lab;
    const factor = Math.min(1, 240 / Math.max(width, height));
    const w = Math.max(1, Math.round(width * factor));
    const h = Math.max(1, Math.round(height * factor));
    const small = own(new cv.Mat());
    cv.resize(lab, small, new cv.Size(w, h), 0, 0, cv.INTER_AREA);
    const px = small.data;

    const field = new Float32Array(w * h * 3);
    for (let i = 0; i < w * h; i++) {
      const away = examples.map((r) =>
        Math.hypot((i % w) / factor - r.x - r.width / 2, Math.floor(i / w) / factor - r.y - r.height / 2)
      );
      field.set(seeds[away.indexOf(Math.min(...away))], i * 3);
    }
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

  /**
   * How far a pixel's tint is from the background's, whatever the light. A cast
   * shadow is the background darkened and a reflection is it washed out towards
   * white: both change lightness and scale the tint, so both score near zero.
   */
  function tintDifference(p, q, c) {
    const scale = p[c] < q[c] ? p[c] / Math.max(1, q[c]) : (255 - p[c]) / Math.max(1, 255 - q[c]);
    const da = p[c + 1] - 128 - (q[c + 1] - 128) * scale;
    const db = p[c + 2] - 128 - (q[c + 2] - 128) * scale;
    return Math.hypot(da, db);
  }

  /** True when the pixel is just the background under other light. */
  function isLightChange(p, q, c) {
    // Shadows are lit by the surroundings, so deep ones drift a little in tint.
    const depth = Math.max(0, 1 - p[c] / Math.max(1, q[c]));
    return depth < 0.85 && tintDifference(p, q, c) < 5 + 6 * depth;
  }

  /** Per-pixel colour distance from `q` to `p`, optionally playing down shadows and reflections. */
  function measureDistance(p, q, dist, softenLight) {
    for (let i = 0, c = 0; i < dist.length; i++, c += 3) {
      const dL = (p[c] - q[c]) * L_SCALE;
      const da = p[c + 1] - q[c + 1];
      const db = p[c + 2] - q[c + 2];
      const distance = DIST_GAIN * Math.sqrt(dL * dL + da * da + db * db);
      dist[i] = Math.min(255, softenLight && isLightChange(p, q, c) ? 0.1 * distance : distance);
    }
  }

  /**
   * Whether the example itself could pass for a change of light (grey, white or
   * black). Its own shadow may be stronger than the object, so what counts is
   * whether enough of the rectangle, from side to side, has a tint of its own.
   */
  function looksLikeLight(lab, background, dist, examples) {
    const p = lab.data;
    const q = background.data;
    return examples.some((example) => {
      const inside = [];
      forEachSample([example], lab.cols, lab.rows, true, (i) => inside.push(i));
      const least = objectValues(inside.map((i) => dist[i])).reduce((a, b) => Math.min(a, b));
      const light = inside.filter((i) => dist[i] >= least && isLightChange(p, q, i * 3)).length;
      const tinted = inside.filter((i) => tintDifference(p, q, i * 3) > 8 && !isLightChange(p, q, i * 3));
      const span = (values, length) => (percentile(values, 0.97) - percentile(values, 0.03)) / length;
      return (
        tinted.length < Math.max(9, 0.25 * light) ||
        // Along the longer side only: the margin around a thin object is wide in the other.
        (example.width >= example.height
          ? span(tinted.map((i) => i % lab.cols), example.width)
          : span(tinted.map((i) => Math.floor(i / lab.cols)), example.height)) < 0.6
      );
    });
  }

  /**
   * The contrasts inside a rectangle that belong to the object. A thin object set
   * diagonally covers little of its rectangle, so no fixed share can be assumed.
   */
  function objectValues(values) {
    const hist = new Float64Array(256);
    for (const v of values) hist[Math.min(255, Math.round(v))]++;
    const limit = Math.max(1, 0.6 * otsu(hist));
    const object = values.filter((v) => v > limit);
    return object.length ? object : values;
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

  /**
   * Otsu separates the strongest contrast, which on a two-coloured object may be
   * just one part (a match head, not its stick). While a lower threshold adds
   * pixels that are clearly concentrated inside the examples, it is preferred.
   */
  function foregroundThreshold(cv, dist, hist, floor, examples, width, height) {
    let threshold = otsu(hist);
    for (let pass = 0; pass < 2; pass++) {
      const lower = otsu(hist.map((n, d) => (d < threshold ? n : 0)));
      if (0.85 * lower < 1.15 * floor) break;
      const share = (inside, keep) => {
        let hits = 0;
        let total = 0;
        forEachSample(examples, width, height, inside, (i) => {
          total++;
          if (keep(dist[i])) hits++;
        });
        return hits / Math.max(1, total);
      };
      const added = (d) => d > lower && d <= threshold;
      const gain = share(true, added);
      const spill = share(false, added);
      if (gain < 0.3 * share(true, (d) => d > threshold) || gain < 2.5 * spill) break;
      threshold = lower;
    }
    return threshold;
  }

  /**
   * Fills specks and the holes that belong to the object (washers, nuts), judged
   * by the hole at the centre of an example. Gaps between objects stay open.
   */
  function fillObjectHoles(cv, own, mask, examples) {
    const contours = own(new cv.MatVector());
    const hierarchy = own(new cv.Mat());
    cv.findContours(mask, contours, hierarchy, cv.RETR_CCOMP, cv.CHAIN_APPROX_SIMPLE);
    let limit = 0.02 * Math.min(...examples.map((r) => r.width * r.height));
    const holes = [];
    for (let i = 0; i < contours.size(); i++) {
      if (hierarchy.data32S[i * 4 + 3] < 0) continue;
      const contour = contours.get(i);
      const area = cv.contourArea(contour);
      const box = cv.boundingRect(contour);
      contour.delete();
      holes.push([i, area]);
      const x = box.x + box.width / 2;
      const y = box.y + box.height / 2;
      for (const r of examples) {
        const offset = Math.hypot((x - r.x) / r.width - 0.5, (y - r.y) / r.height - 0.5);
        if (offset < 0.15 && area < 0.6 * r.width * r.height) limit = Math.max(limit, 1.6 * area);
      }
    }
    for (const [i, area] of holes) {
      if (area <= limit) cv.drawContours(mask, contours, i, new cv.Scalar(255), cv.FILLED);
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
      const squares = [0, 0, 0];
      const pixels = []; // colour offsets, for the palette comparison
      let area = 0;
      let sx = 0;
      let sy = 0;
      for (let y = 0; y < box.height; y++) {
        for (let x = 0; x < box.width; x++) {
          if (!mask.data[(y + 1) * mask.cols + x + 1]) continue;
          const c = ((box.y + y) * lab.cols + box.x + x) * 3;
          for (let k = 0; k < 3; k++) {
            sums[k] += lab.data[c + k];
            squares[k] += lab.data[c + k] ** 2;
          }
          pixels.push(c);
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
        lab,
        pixels,
        x: box.x + sx / area + 0.5,
        y: box.y + sy / area + 0.5,
        area,
        long,
        aspect: long / short,
        solidity: outlineArea / Math.max(1, cv.contourArea(hull)),
        circularity: perimeter ? Math.min(1, (4 * Math.PI * outlineArea) / (perimeter * perimeter)) : 1,
        color: sums.map((s) => s / area),
        // Shiny wrappers vary a lot inside one object, so colour says less.
        colorSpread: Math.hypot(
          ...sums.map((s, k) => Math.sqrt(Math.max(0, squares[k] / area - (s / area) ** 2)) * (k ? 1 : 0.6 * L_SCALE))
        ),
      };
    });
  }

  const softDistance = (L, a, b, L2, a2, b2) =>
    // Lightness counts less: it changes with shadows and reflections.
    Math.hypot((L - L2) * L_SCALE * 0.6, a - a2, b - b2);

  /** The example's main colours and how much of it each one covers. */
  function buildPalette(lab, ref) {
    const step = Math.max(1, Math.floor(ref.pixels.length / 1500));
    const colors = [];
    for (let i = 0; i < ref.pixels.length; i += step) {
      const c = ref.pixels[i];
      colors.push([lab.data[c], lab.data[c + 1], lab.data[c + 2]]);
    }
    const means = [ref.color];
    // Far colours open a new entry only when several pixels share them.
    while (means.length < 4) {
      const far = colors.filter((c) => means.every((m) => softDistance(...c, ...m) > 16));
      if (far.length < 0.08 * colors.length) break;
      means.push([0, 1, 2].map((k) => percentile(far.map((c) => c[k]), 0.5)));
      for (let pass = 0; pass < 4; pass++) {
        const sums = means.map(() => [0, 0, 0, 0]);
        for (const c of colors) {
          const sum = sums[closest(means, c).index];
          for (let k = 0; k < 3; k++) sum[k] += c[k];
          sum[3]++;
        }
        sums.forEach((sum, k) => {
          if (sum[3]) means[k] = [sum[0] / sum[3], sum[1] / sum[3], sum[2] / sum[3]];
        });
      }
    }
    ref.palette = means;
    ref.paletteReach = Math.max(
      16,
      Math.min(32, 1.3 * percentile(colors.map((c) => closest(means, c).distance), 0.9))
    );
    ref.paletteShares = paletteShares(lab, ref, ref.pixels);
  }

  function closest(means, color) {
    let index = 0;
    let distance = Infinity;
    means.forEach((m, k) => {
      const d = softDistance(...color, ...m);
      if (d < distance) [index, distance] = [k, d];
    });
    return { index, distance };
  }

  /** Share of the pixels on each palette colour; the last entry is "none of them". */
  function paletteShares(lab, ref, pixels) {
    const shares = new Array(ref.palette.length + 1).fill(0);
    const step = Math.max(1, Math.floor(pixels.length / 600));
    let n = 0;
    for (let i = 0; i < pixels.length; i += step, n++) {
      const c = pixels[i];
      const { index, distance } = closest(ref.palette, [lab.data[c], lab.data[c + 1], lab.data[c + 2]]);
      shares[distance <= ref.paletteReach ? index : ref.palette.length]++;
    }
    return shares.map((count) => count / Math.max(1, n));
  }

  /** Compares average colour and the mix of colours, neither of which depends on rotation. */
  function colorTerm(object, ref) {
    const average =
      softDistance(...object.color, ...ref.color) /
      Math.max(12, Math.min(20, Math.max(0.35 * ref.contrast, 1.2 * ref.colorSpread)));
    if (!object.pixels.length) return average;
    const shares = paletteShares(object.lab, ref, object.pixels);
    const mix = shares.reduce((sum, share, k) => sum + Math.abs(share - ref.paletteShares[k]), 0) / 2;
    return Math.max(average, mix / 0.5);
  }

  const colorScore = (object, refs) => Math.min(...refs.map((ref) => colorTerm(object, ref)));

  const isLong = (ref) => ref.aspect > 2.2;

  const areaTerm = (object, ref) => Math.abs(Math.log2(object.area / ref.area)) / 0.9;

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

  /**
   * 0 = identical to an example; the UI accepts scores up to its tolerance. Size,
   * outline and colour must all agree: one bad term is enough to reject, and so
   * are three mediocre ones. None of them depends on rotation.
   */
  function dissimilarity(object, refs) {
    return Math.min(
      ...refs.map((ref) => {
        const length = Math.abs(Math.log(object.long / ref.long)) / 0.45;
        const terms = [Math.max(areaTerm(object, ref), length), shapeTerm(object, ref), colorTerm(object, ref)];
        return Math.max(...terms, 0.75 * Math.hypot(...terms));
      })
    );
  }

  /**
   * Isolates the marked object inside its rectangle when it touches neighbours.
   * The mask is cut at increasing thickness; the smallest part that still spans
   * the rectangle in both directions is the object.
   */
  function isolateExample(cv, mask, box) {
    return withScope((own) => {
      const distance = own(new cv.Mat());
      cv.distanceTransform(mask, distance, cv.DIST_L2, 5);
      const { cols } = mask;
      // The object's own core is near the centre; neighbours come in from the sides.
      let peak = 0;
      for (let i = 0; i < distance.data32F.length; i++) peak = Math.max(peak, distance.data32F[i]);
      let best = null;
      for (let level = 0; level < 0.95; level += 0.07) {
        const cores = own(new cv.Mat());
        cv.threshold(distance, cores, Math.max(0.5, level * peak), 255, cv.THRESH_BINARY);
        cores.convertTo(cores, cv.CV_8U);
        const labels = own(new cv.Mat());
        const count = cv.connectedComponents(cores, labels, 4, cv.CV_32S) - 1;
        growCores(labels.data32S, mask.data, cols);
        const parts = Array.from({ length: count + 1 }, () => ({ area: 0, x0: cols, y0: mask.rows, x1: 0, y1: 0 }));
        labels.data32S.forEach((id, i) => {
          if (!id) return;
          const part = parts[id];
          const x = i % cols;
          const y = (i - x) / cols;
          part.area++;
          part.x0 = Math.min(part.x0, x);
          part.x1 = Math.max(part.x1, x);
          part.y0 = Math.min(part.y0, y);
          part.y1 = Math.max(part.y1, y);
        });
        parts.forEach((part, id) => {
          if (!part.area) return;
          const span = Math.min((part.x1 - part.x0 + 1) / box.width, (part.y1 - part.y0 + 1) / box.height);
          if (span >= 0.8 && (!best || part.area < 0.97 * best.area)) best = { area: part.area, id, labels };
        });
      }
      if (!best) return;
      for (let i = 0; i < mask.data.length; i++) if (best.labels.data32S[i] !== best.id) mask.data[i] = 0;
    });
  }

  /** Learns what the example looks like from the foreground inside its rectangle. */
  function learnExample(cv, lab, labels, stats, dist, rect) {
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
    // example touches a neighbour and must be isolated first.
    const whole = readBox(stats, id);
    const touching =
      whole.area > 1.25 * inside &&
      (whole.width > 1.35 * rect.width || whole.height > 1.35 * rect.height || whole.area > 1.8 * inside);
    const box = touching ? rect : whole;
    const mask = extractMask(cv, labels, id, box);
    try {
      if (touching) isolateExample(cv, mask, box);
      return { ...learnFromMask(cv, lab, mask, box, dist, touching), rect };
    } finally {
      mask.delete();
    }
  }

  function learnFromMask(cv, lab, mask, box, dist, touching) {
    const distance = new cv.Mat();
    try {
      const ref = describe(cv, lab, mask, box);
      cv.distanceTransform(mask, distance, cv.DIST_L2, 5);
      ref.innerRadius = cv.minMaxLoc(distance).maxVal;
      ref.touching = touching;
      ref.points = []; // silhouette relative to the centroid
      let sum = 0;
      for (let y = 0; y < box.height; y++) {
        for (let x = 0; x < box.width; x++) {
          if (!mask.data[(y + 1) * mask.cols + x + 1]) continue;
          sum += dist[(box.y + y) * lab.cols + box.x + x];
          ref.points.push([box.x + x + 0.5 - ref.x, box.y + y + 0.5 - ref.y]);
        }
      }
      ref.contrast = sum / ref.area / DIST_GAIN;
      buildPalette(lab, ref);
      return ref;
    } finally {
      distance.delete();
    }
  }

  /** Whether some rotation of the object would fill the rectangle the user drew. */
  function fitsRectangle(object, rect) {
    const short = object.long / object.aspect;
    let best = Infinity;
    for (let k = 0; k <= 30; k++) {
      const angle = (k * Math.PI) / 60;
      const width = object.long * Math.cos(angle) + short * Math.sin(angle);
      const height = object.long * Math.sin(angle) + short * Math.cos(angle);
      best = Math.min(best, Math.max(Math.abs(width - rect.width), Math.abs(height - rect.height)));
    }
    return best < Math.max(6, 0.15 * Math.max(rect.width, rect.height));
  }

  /**
   * An example cut out of a pile is only approximate, and may include parts of its
   * neighbours. Loose objects with matching colours that would fill the rectangle
   * at some angle are the same thing measured cleanly, so the typical one is used.
   */
  function refineExample(cv, lab, labels, blobs, dist, ref, rect) {
    const similar = [];
    for (const [id, box] of blobs) {
      const reach = Math.hypot(rect.width, rect.height) * 1.2;
      if (box.width > reach || box.height > reach) continue;
      const mask = extractMask(cv, labels, id, box);
      const blob = describe(cv, lab, mask, box);
      if (blob.area < 1.6 * ref.area && fitsRectangle(blob, rect) && colorTerm(blob, ref) < 1.5) {
        similar.push({ mask, box, blob });
      } else mask.delete();
    }
    similar.sort((a, b) => a.blob.area - b.blob.area);
    // The typical one must be backed by others of the same size.
    const typical = similar[Math.floor(similar.length / 2)];
    const backing = typical && similar.filter(({ blob }) => Math.abs(Math.log2(blob.area / typical.blob.area)) < 0.35);
    const refined =
      backing && backing.length >= Math.max(2, 0.5 * similar.length)
        ? learnFromMask(cv, lab, typical.mask, typical.box, dist, false)
        : ref;
    for (const { mask } of similar) mask.delete();
    return refined;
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
   * Splits a blob at the peaks of its distance transform. Peaks must be as thick
   * as the example's core and at least a core apart, so ridges and narrow parts
   * (handles, wrapper ends) do not add objects.
   */
  function splitAtPeaks(cv, lab, mask, box, ref) {
    return withScope((own) => {
      const distance = own(new cv.Mat());
      cv.distanceTransform(mask, distance, cv.DIST_L2, 5);
      const depth = distance.data32F;
      const { cols } = mask;
      const peaks = [];
      for (let i = cols; i < depth.length - cols; i++) {
        const d = depth[i];
        if (d < 0.75 * ref.innerRadius) continue;
        if (d >= depth[i - 1] && d >= depth[i + 1] && d >= depth[i - cols] && d >= depth[i + cols]) peaks.push(i);
      }
      peaks.sort((a, b) => depth[b] - depth[a] || a - b);
      const spacing = 1.4 * ref.innerRadius;
      const kept = [];
      for (const i of peaks) {
        const x = i % cols;
        const y = (i - x) / cols;
        if (kept.every((k) => Math.hypot(k.x - x, k.y - y) >= spacing)) kept.push({ x, y, i });
      }
      if (kept.length > MAX_CLUSTER) return [];
      const labels = own(cv.Mat.zeros(mask.rows, cols, cv.CV_32S));
      kept.forEach((peak, k) => (labels.data32S[peak.i] = k + 1));
      growCores(labels.data32S, mask.data, cols);
      const pieces = [];
      const inner = { x: 1, y: 1, width: box.width, height: box.height };
      kept.forEach((_, k) => {
        const piece = describe(cv, lab, own(extractMask(cv, labels, k + 1, inner)), box);
        if (piece) pieces.push(piece);
      });
      return pieces;
    });
  }

  /** The example's silhouette at `scale`, turned to evenly spaced angles. */
  function turnedSilhouettes(ref, scale) {
    const reach = Math.ceil(Math.max(...ref.points.map(([x, y]) => Math.hypot(x, y))) * scale) + 2;
    const size = 2 * reach + 1;
    const cells = new Set(ref.points.map(([x, y]) => Math.floor(y) * 65536 + Math.floor(x)));
    const steps = ref.aspect > 1.3 ? 48 : 12;
    const shapes = [];
    for (let k = 0; k < steps; k++) {
      const cos = Math.cos((2 * Math.PI * k) / steps);
      const sin = Math.sin((2 * Math.PI * k) / steps);
      const grid = new Uint8Array(size * size);
      const area = [];
      for (let y = -reach; y <= reach; y++) {
        for (let x = -reach; x <= reach; x++) {
          const u = (x * cos + y * sin) / scale;
          const v = (-x * sin + y * cos) / scale;
          if (!cells.has(Math.floor(v) * 65536 + Math.floor(u))) continue;
          grid[(y + reach) * size + x + reach] = 1;
          area.push([x, y]);
        }
      }
      const rim = []; // cells just outside the outline
      for (let y = 1; y < size - 1; y++) {
        for (let x = 1; x < size - 1; x++) {
          const i = y * size + x;
          if (!grid[i] && (grid[i - 1] || grid[i + 1] || grid[i - size] || grid[i + size])) {
            rim.push([x - reach, y - reach]);
          }
        }
      }
      shapes.push({ area, rim });
    }
    return { shapes, reach };
  }

  /**
   * Explains a blob as about `expected` copies of the example's silhouette. Copies are
   * placed one at a time where they cover the most and line up with free edges,
   * then each is re-placed given the others.
   */
  function fitSilhouettes(mask, box, ref, expected) {
    // Small enough to be fast, large enough to keep thin objects visible.
    const scale = Math.min(1, Math.max(Math.sqrt(260 / ref.area), 4.5 / (2 * ref.innerRadius)));
    const { shapes, reach } = turnedSilhouettes(ref, scale);
    const pad = reach + 1;
    const cols = Math.ceil(box.width * scale) + 2 * pad;
    const rows = Math.ceil(box.height * scale) + 2 * pad;
    const cover = new Int16Array(cols * rows).fill(-1); // -1 outside, else copies on it
    for (let y = 0; y < rows - 2 * pad; y++) {
      for (let x = 0; x < cols - 2 * pad; x++) {
        const sx = Math.min(box.width - 1, Math.floor((x + 0.5) / scale));
        const sy = Math.min(box.height - 1, Math.floor((y + 0.5) / scale));
        if (mask.data[(sy + 1) * mask.cols + sx + 1]) cover[(y + pad) * cols + x + pad] = 0;
      }
    }
    const flat = shapes.map(({ area, rim }) => ({
      area: Int32Array.from(area, ([x, y]) => y * cols + x),
      rim: Int32Array.from(rim, ([x, y]) => y * cols + x),
    }));
    const score = (shape, at) => {
      let free = 0;
      for (let i = 0; i < shape.area.length; i++) if (cover[at + shape.area[i]] === 0) free++;
      const fill = free / shape.area.length;
      if (fill < 0.4) return -1;
      let edge = 0;
      for (let i = 0; i < shape.rim.length; i++) if (cover[at + shape.rim[i]] !== 0) edge++;
      return 2 * fill - 1 + (0.6 * edge) / shape.rim.length;
    };

    const spots = [];
    const stride = Math.max(1, Math.ceil(Math.sqrt((cols * rows * flat.length) / 400000)));
    flat.forEach((shape, k) => {
      for (let y = pad; y < rows - pad; y += stride) {
        for (let x = pad; x < cols - pad; x += stride) {
          const at = y * cols + x;
          const value = score(shape, at);
          if (value > 0.3) spots.push({ k, at, x, y, value });
        }
      }
    });
    spots.sort((a, b) => b.value - a.value);
    spots.length = Math.min(spots.length, 12000);

    const paint = (spot, delta) => {
      for (const offset of flat[spot.k].area) if (cover[spot.at + offset] >= 0) cover[spot.at + offset] += delta;
      // Only spots close enough to overlap this copy change their score.
      for (const other of spots) {
        if (Math.abs(other.x - spot.x) > 2 * reach || Math.abs(other.y - spot.y) > 2 * reach) continue;
        other.value = score(flat[other.k], other.at);
      }
    };
    const bestSpot = () => {
      let best = spots[0];
      for (const spot of spots) if (spot.value > best.value) best = spot;
      return best;
    };
    // Area left unexplained plus area explained twice or outside the blob.
    const cost = (placed) => {
      let total = 0;
      for (const value of cover) if (value >= 0) total += Math.abs(value - 1);
      for (const spot of placed) for (const offset of flat[spot.k].area) if (cover[spot.at + offset] < 0) total++;
      return total;
    };
    const settle = (placed) => {
      for (let sweep = 0; sweep < 3; sweep++) {
        let moved = false;
        for (let i = 0; i < placed.length; i++) {
          paint(placed[i], -1);
          const spot = bestSpot();
          if (spot.value > placed[i].value + 1e-6) {
            placed[i] = spot;
            moved = true;
          }
          paint(placed[i], 1);
        }
        if (!moved) break;
      }
    };
    // The example is rarely the exact average size, so nearby counts are tried too.
    const least = Math.max(1, Math.round(expected * 0.88));
    const most = Math.max(least, Math.round(expected * 1.12));
    const current = [];
    let placed = [];
    let lowest = Infinity;
    while (spots.length && current.length < most) {
      const spot = bestSpot();
      if (spot.value < 0) break;
      paint(spot, 1);
      current.push(spot);
      if (current.length < least) continue;
      settle(current);
      const value = cost(current);
      if (value < lowest) [placed, lowest] = [[...current], value];
    }
    for (const spot of current) paint(spot, -1);
    for (const spot of placed) paint(spot, 1);
    return placed.map((spot) => {
      const { k, x, y } = spot;
      paint(spot, -1);
      const { value } = spot;
      paint(spot, 1);
      return {
        x: box.x + (x - pad + 0.5) / scale,
        y: box.y + (y - pad + 0.5) / scale,
        fit: value,
        cells: shapes[k].area.map(([dx, dy]) => [
          Math.floor(box.x + (x - pad + dx + 0.5) / scale),
          Math.floor(box.y + (y - pad + dy + 0.5) / scale),
        ]),
      };
    });
  }

  /** Colour of a fitted copy, in the form `colorTerm` expects. */
  function colorOf(lab, cells) {
    const sum = [0, 0, 0];
    const pixels = [];
    let n = 0;
    for (const [x, y] of cells) {
      if (x < 0 || y < 0 || x >= lab.cols || y >= lab.rows) continue;
      const i = (y * lab.cols + x) * 3;
      for (let k = 0; k < 3; k++) sum[k] += lab.data[i + k];
      pixels.push(i);
      n++;
    }
    return { lab, pixels, color: sum.map((v) => v / Math.max(1, n)) };
  }

  function blobRadius(cv, mask) {
    return withScope((own) => {
      const distance = own(new cv.Mat());
      cv.distanceTransform(mask, distance, cv.DIST_L2, 5);
      return cv.minMaxLoc(distance).maxVal;
    });
  }

  /**
   * Turns a blob of several objects into one point per object. The number comes
   * from the area; peaks are trusted when they agree with it, and otherwise the
   * example's silhouette is fitted that many times.
   */
  function splitCluster(cv, lab, mask, box, ref, refs, expected) {
    const count = Math.round(expected);
    const pieces = splitAtPeaks(cv, lab, mask, box, ref);
    // More peaks than the area allows: the smallest leftovers are not objects.
    pieces.sort((a, b) => b.area - a.area);
    while (pieces.length > count && pieces[pieces.length - 1].area < 0.55 * ref.area) pieces.pop();
    if (pieces.length > 1 && Math.abs(pieces.length - expected) <= Math.max(0.7, 0.2 * expected)) {
      const even = pieces.filter((p) => areaTerm(p, ref) < 0.8).length;
      if (even >= 0.8 * pieces.length) {
        return pieces.map((p) => ({ x: p.x, y: p.y, score: colorScore(p, refs), estimated: false, crowded: isLong(ref) }));
      }
    }
    // Far thicker than a layer of examples can be: a stain or another object.
    if (blobRadius(cv, mask) > (isLong(ref) ? 6 : 3) * ref.innerRadius) return [];
    const fitted = fitSilhouettes(mask, box, ref, expected);
    if (!fitted.length) {
      const score = colorScore(describe(cv, lab, mask, box), refs);
      return spreadPoints(mask, box, count).map((p) => ({ ...p, score, estimated: true, crowded: true }));
    }
    return fitted.map((p) => ({
      x: p.x,
      y: p.y,
      // A copy that barely fits the blob is not an object either.
      score: Math.max(colorScore(colorOf(lab, p.cells), refs), (1 - p.fit) / 0.7),
      estimated: p.fit < 0.7,
      crowded: true,
    }));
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
   * @returns { candidates: [{ id, x, y, score, estimated, crowded? }], radius, warnings }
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
      // One colour per example: the light may differ between them.
      const seeds = examples.map((example) => findBackgroundColor(lab, example, examples));
      if (seeds.includes(null)) return { candidates: [], radius: 0, warnings: ['exampleNotFound'] };
      const contrasts = [];
      examples.forEach((example, k) => {
        forEachSample([example], width, height, true, (i) => {
          const c = i * 3;
          contrasts.push(colorDistance(lab.data[c], lab.data[c + 1], lab.data[c + 2], ...seeds[k]));
        });
      });
      const tolerance = Math.max(4, Math.min(22, 0.5 * percentile(objectValues(contrasts), 0.5)));
      const objectSize = Math.max(...examples.map((r) => Math.max(r.width, r.height)));
      const background = estimateBackground(cv, own, lab, examples, seeds, tolerance, objectSize);

      // 2. Foreground: distance to that background, threshold learned on the examples.
      const distMat = own(new cv.Mat(height, width, cv.CV_8UC1));
      const dist = distMat.data;
      measureDistance(lab.data, background.data, dist, false);
      if (!looksLikeLight(lab, background, dist, examples)) {
        measureDistance(lab.data, background.data, dist, true);
      }
      const hist = new Float64Array(256);
      const ringDist = [];
      forEachSample(examples, width, height, true, (i) => hist[dist[i]]++);
      forEachSample(examples, width, height, false, (i) => {
        hist[dist[i]]++;
        // Neighbouring objects in the ring are not background noise.
        if (dist[i] < 1.5 * DIST_GAIN * tolerance) ringDist.push(dist[i]);
      });
      const noiseMedian = percentile(ringDist, 0.5);
      const noiseSpread = percentile(ringDist.map((d) => Math.abs(d - noiseMedian)), 0.5);
      const floor = Math.max(8, noiseMedian + 4 * noiseSpread);
      const threshold = Math.max(floor, 0.85 * foregroundThreshold(cv, dist, hist, floor, examples, width, height));
      const mask = own(new cv.Mat());
      cv.threshold(distMat, mask, threshold, 255, cv.THRESH_BINARY);

      const shortSide = Math.min(...examples.map((r) => Math.min(r.width, r.height)));
      if (shortSide >= 12) {
        const kernel = (n) => own(cv.getStructuringElement(cv.MORPH_ELLIPSE, new cv.Size(n, n)));
        cv.morphologyEx(mask, mask, cv.MORPH_OPEN, kernel(3));
        cv.morphologyEx(mask, mask, cv.MORPH_CLOSE, kernel(shortSide >= 60 ? 5 : 3));
      }
      fillObjectHoles(cv, own, mask, examples);

      const labels = own(new cv.Mat());
      const stats = own(new cv.Mat());
      const components = cv.connectedComponentsWithStats(mask, labels, stats, own(new cv.Mat()), 8, cv.CV_32S);

      // 3. Learn the examples.
      let refs = examples.map((rect) => learnExample(cv, lab, labels, stats, dist, rect)).filter(Boolean);
      if (!refs.length) return { candidates: [], radius: 0, warnings: ['exampleNotFound'] };
      const minArea = Math.min(...refs.map((r) => r.area));
      let specks = 0;
      const blobs = [];
      for (let i = 1; i < components; i++) {
        const box = readBox(stats, i);
        if (box.area < 0.2 * minArea) specks++;
        else blobs.push([i, box]);
      }
      blobs.sort((a, b) => b[1].area - a[1].area);
      blobs.length = Math.min(blobs.length, MAX_COMPONENTS);
      refs = refs.map((ref) => (ref.touching ? refineExample(cv, lab, labels, blobs, dist, ref, ref.rect) : ref));
      const exampleTouching = refs.some((ref) => ref.touching);
      const maxArea = Math.max(...refs.map((r) => r.area));
      const meanArea = refs.reduce((sum, r) => sum + r.area, 0) / refs.length;

      // 4. Score every blob, splitting the ones that hold several objects.
      const candidates = [];
      for (const [i, box] of blobs) {
        if (box.area > MAX_CLUSTER * meanArea) continue;
        const local = extractMask(cv, labels, i, box);
        try {
          const blob = describe(cv, lab, local, box);
          const ref = refs.reduce((a, b) => (colorTerm(blob, b) < colorTerm(blob, a) ? b : a));
          const expected = blob.area / meanArea;
          const sameShape = shapeTerm(blob, ref) < 0.3 && ref.area >= 80;
          const single = blob.area <= 1.5 * maxArea || (expected < 4 && sameShape) || colorTerm(blob, ref) > 1.6;
          const found = single
            ? [{ x: blob.x, y: blob.y, score: dissimilarity(blob, refs), estimated: false }]
            : splitCluster(cv, lab, local, box, ref, refs, expected);
          candidates.push(...found);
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
      if (exampleTouching) warnings.push('exampleTouching');
      // Peaks separate compact objects well; silhouettes on a pile are less certain.
      if (accepted.filter((c) => c.crowded).length > 0.15 * accepted.length) {
        warnings.push(refs.some(isLong) ? 'touchingLong' : 'touching');
      }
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

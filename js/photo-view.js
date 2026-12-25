/**
 * Canvas that shows a photo with pinch zoom and pan. One finger either draws a
 * rectangle (mode "mark") or pans and taps (mode "view"). Coordinates passed to
 * callbacks are image pixels.
 */
const TAP_SLOP = 8; // CSS pixels a finger may wander and still count as a tap
const MAX_ZOOM = 12;

/** `scale` turns image pixels into canvas units; `left` and `top` shift them. */
export function paintRects(c, rects, { left, top, scale, line = 2.5 }) {
  for (const rect of rects) {
    const box = [left + rect.x * scale, top + rect.y * scale, rect.width * scale, rect.height * scale];
    c.lineWidth = 2 * line;
    c.strokeStyle = 'rgba(0, 0, 0, 0.55)';
    c.strokeRect(...box);
    c.lineWidth = line;
    c.strokeStyle = '#ffd23f';
    c.strokeRect(...box);
  }
}

export function paintMarkers(c, markers, { left, top, scale, radius }) {
  const colors = { found: '#1fd17c', estimated: '#ffa726', manual: '#4db5ff' };
  c.textAlign = 'center';
  c.textBaseline = 'middle';
  markers.forEach((marker, i) => {
    const x = left + marker.x * scale;
    const y = top + marker.y * scale;
    c.beginPath();
    c.arc(x, y, radius, 0, 2 * Math.PI);
    c.fillStyle = colors[marker.kind];
    c.fill();
    c.lineWidth = 1.5;
    c.strokeStyle = 'rgba(0, 0, 0, 0.75)';
    c.stroke();
    if (radius >= 8) {
      const label = String(i + 1);
      c.font = `700 ${Math.round(radius * (label.length > 2 ? 0.95 : 1.15))}px -apple-system, system-ui, sans-serif`;
      c.fillStyle = '#06130c';
      c.fillText(label, x, y + 0.5);
    }
  });
}

export class PhotoView {
  constructor(canvas, { onTap, onRect }) {
    this.canvas = canvas;
    this.context = canvas.getContext('2d');
    this.onTap = onTap;
    this.onRect = onRect;
    this.mode = 'view';
    this.photo = null;
    this.rects = [];
    this.markers = [];
    this.markerRadius = 0;
    this.draft = null;
    this.pointers = new Map();
    this.gesture = null;
    this.zoom = 1;
    this.center = { x: 0, y: 0 };

    canvas.addEventListener('pointerdown', (e) => this.#down(e));
    canvas.addEventListener('pointermove', (e) => this.#move(e));
    canvas.addEventListener('pointerup', (e) => this.#up(e));
    canvas.addEventListener('pointercancel', (e) => this.#cancel(e));
    canvas.addEventListener('wheel', (e) => this.#wheel(e), { passive: false });
    new ResizeObserver(() => this.#resize()).observe(canvas);
  }

  show(photo, mode) {
    this.photo = photo;
    this.mode = mode;
    this.rects = [];
    this.markers = [];
    this.draft = null;
    this.gesture = null;
    this.pointers.clear();
    this.resetZoom();
    this.#resize();
  }

  resetZoom() {
    this.zoom = 1;
    if (this.photo) this.center = { x: this.photo.width / 2, y: this.photo.height / 2 };
    this.draw();
  }

  /** CSS pixels per image pixel. */
  get scale() {
    const { clientWidth, clientHeight } = this.canvas;
    const fit = Math.min(clientWidth / this.photo.width, clientHeight / this.photo.height);
    return (fit || 1) * this.zoom;
  }

  #toImage(point) {
    return {
      x: this.center.x + (point.x - this.canvas.clientWidth / 2) / this.scale,
      y: this.center.y + (point.y - this.canvas.clientHeight / 2) / this.scale,
    };
  }

  #point(event) {
    const box = this.canvas.getBoundingClientRect();
    return { x: event.clientX - box.left, y: event.clientY - box.top };
  }

  /** Zooms while keeping the image point `anchor` under the screen point `at`. */
  #zoomTo(zoom, anchor, at) {
    this.zoom = Math.max(1, Math.min(MAX_ZOOM, zoom));
    this.center.x = anchor.x - (at.x - this.canvas.clientWidth / 2) / this.scale;
    this.center.y = anchor.y - (at.y - this.canvas.clientHeight / 2) / this.scale;
    this.#clamp();
  }

  #clamp() {
    const limit = (center, size, view) => {
      const half = view / 2 / this.scale;
      return half * 2 >= size ? size / 2 : Math.max(half, Math.min(size - half, center));
    };
    this.center.x = limit(this.center.x, this.photo.width, this.canvas.clientWidth);
    this.center.y = limit(this.center.y, this.photo.height, this.canvas.clientHeight);
  }

  #down(event) {
    if (!this.photo) return;
    this.canvas.setPointerCapture(event.pointerId);
    const point = this.#point(event);
    this.pointers.set(event.pointerId, point);
    if (this.pointers.size === 1) {
      this.gesture = { type: 'press', start: point, center: { ...this.center } };
    } else if (this.pointers.size === 2) {
      this.draft = null;
      const [a, b] = [...this.pointers.values()];
      const middle = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      this.gesture = {
        type: 'pinch',
        distance: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)),
        zoom: this.zoom,
        anchor: this.#toImage(middle),
      };
      this.draw();
    }
  }

  #move(event) {
    if (!this.pointers.has(event.pointerId) || !this.gesture) return;
    const point = this.#point(event);
    this.pointers.set(event.pointerId, point);
    const { gesture } = this;

    if (gesture.type === 'pinch') {
      if (this.pointers.size < 2) return;
      const [a, b] = [...this.pointers.values()];
      const spread = Math.hypot(a.x - b.x, a.y - b.y) / gesture.distance;
      this.#zoomTo(gesture.zoom * spread, gesture.anchor, { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
      this.draw();
      return;
    }
    const dx = point.x - gesture.start.x;
    const dy = point.y - gesture.start.y;
    if (gesture.type === 'press' && Math.hypot(dx, dy) > TAP_SLOP) gesture.type = 'drag';
    if (gesture.type !== 'drag') return;
    if (this.mode === 'mark') {
      this.draft = this.#rectBetween(gesture.start, point);
    } else {
      this.center = { x: gesture.center.x - dx / this.scale, y: gesture.center.y - dy / this.scale };
      this.#clamp();
    }
    this.draw();
  }

  #up(event) {
    if (!this.pointers.delete(event.pointerId)) return;
    const { gesture, draft } = this;
    if (this.pointers.size) return; // lifting one finger of a pinch does nothing
    this.gesture = null;
    this.draft = null;
    if (gesture?.type === 'press') {
      const point = this.#toImage(gesture.start);
      if (point.x >= 0 && point.y >= 0 && point.x < this.photo.width && point.y < this.photo.height) {
        this.onTap?.(point);
      }
    } else if (gesture?.type === 'drag' && draft) {
      this.onRect?.(draft);
    }
    this.draw();
  }

  #cancel(event) {
    this.pointers.delete(event.pointerId);
    this.gesture = null;
    this.draft = null;
    this.draw();
  }

  #wheel(event) {
    if (!this.photo) return;
    event.preventDefault();
    const point = this.#point(event);
    this.#zoomTo(this.zoom * Math.exp(-event.deltaY / 300), this.#toImage(point), point);
    this.draw();
  }

  #rectBetween(from, to) {
    const a = this.#toImage(from);
    const b = this.#toImage(to);
    const clampX = (v) => Math.max(0, Math.min(this.photo.width, v));
    const clampY = (v) => Math.max(0, Math.min(this.photo.height, v));
    const x = clampX(Math.min(a.x, b.x));
    const y = clampY(Math.min(a.y, b.y));
    return { x, y, width: clampX(Math.max(a.x, b.x)) - x, height: clampY(Math.max(a.y, b.y)) - y };
  }

  #resize() {
    const ratio = Math.min(3, window.devicePixelRatio || 1);
    const { clientWidth, clientHeight } = this.canvas;
    if (!clientWidth || !clientHeight) return;
    this.canvas.width = Math.round(clientWidth * ratio);
    this.canvas.height = Math.round(clientHeight * ratio);
    this.ratio = ratio;
    if (this.photo) this.#clamp();
    this.draw();
  }

  draw() {
    if (!this.photo || !this.ratio) return;
    const { context: c, ratio, scale } = this;
    c.setTransform(1, 0, 0, 1, 0, 0);
    c.clearRect(0, 0, this.canvas.width, this.canvas.height);
    c.setTransform(ratio, 0, 0, ratio, 0, 0);
    const left = this.canvas.clientWidth / 2 - this.center.x * scale;
    const top = this.canvas.clientHeight / 2 - this.center.y * scale;
    c.drawImage(this.photo, left, top, this.photo.width * scale, this.photo.height * scale);

    const place = { left, top, scale };
    paintRects(c, [...this.rects, this.draft].filter(Boolean), place);
    // Small on purpose: the object must stay visible under its marker.
    const radius = Math.max(4, Math.min(11, this.markerRadius * scale * 0.5));
    paintMarkers(c, this.markers, { ...place, radius });
  }
}

/**
 * The count being reviewed: engine candidates filtered by sensitivity, plus the
 * user's corrections. Corrections survive sensitivity changes and can be undone.
 */
export const DEFAULT_SENSITIVITY = 50;

/** Slider position (0-100) to accepted dissimilarity: 0.3x to 3.3x around 1. */
export const toleranceFor = (sensitivity) => 3.3 ** ((sensitivity - 50) / 50);

export class Tally {
  constructor({ candidates, radius }) {
    this.candidates = candidates;
    this.radius = radius;
    this.sensitivity = DEFAULT_SENSITIVITY;
    this.actions = []; // { type: 'add', x, y } | { type: 'remove', key }
  }

  get markers() {
    const removed = new Set();
    const added = [];
    this.actions.forEach((action, i) => {
      if (action.type === 'add') added.push({ key: `m${i}`, x: action.x, y: action.y, kind: 'manual' });
      else removed.add(action.key);
    });
    const tolerance = toleranceFor(this.sensitivity);
    const manual = added.filter((m) => !removed.has(m.key));
    const automatic = this.candidates
      .filter((c) => c.score <= tolerance && !removed.has(`c${c.id}`))
      // An object the user already added must not be counted twice.
      .filter((c) => !manual.some((m) => Math.hypot(m.x - c.x, m.y - c.y) < 0.6 * this.radius))
      .map((c) => ({ key: `c${c.id}`, x: c.x, y: c.y, kind: c.estimated ? 'estimated' : 'found' }));
    return [...automatic, ...manual];
  }

  get total() {
    return this.markers.length;
  }

  get corrections() {
    return this.actions.length;
  }

  /** Removes the marker within `reach` of the point, or adds one there. */
  toggle(x, y, reach) {
    let nearest = null;
    let min = reach;
    for (const marker of this.markers) {
      const distance = Math.hypot(marker.x - x, marker.y - y);
      if (distance <= min) [nearest, min] = [marker, distance];
    }
    this.actions.push(nearest ? { type: 'remove', key: nearest.key } : { type: 'add', x, y });
    return nearest ? 'removed' : 'added';
  }

  undo() {
    return this.actions.pop();
  }
}

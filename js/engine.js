/** Promise-based client for the counting worker. Restarts it after a crash. */
let worker = null;
let nextId = 1;
const pending = new Map();

function reset(error) {
  if (worker) worker.terminate();
  worker = null;
  for (const { reject } of pending.values()) reject(error);
  pending.clear();
}

/** Starts loading OpenCV early so the first count does not have to wait. */
export function warmUp() {
  if (worker) return;
  worker = new Worker(new URL('./worker.js', import.meta.url));
  worker.onerror = (event) => reset(new Error(event.message || 'worker failed'));
  worker.onmessage = ({ data }) => {
    if (data.type === 'failed') return reset(new Error(data.message));
    const request = pending.get(data.id);
    if (!request) return;
    pending.delete(data.id);
    if (data.type === 'result') request.resolve(data.result);
    else request.reject(new Error(data.message));
  };
}

export function analyze(image, rects) {
  warmUp();
  return new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    const { data, width, height } = image;
    worker.postMessage({ id, image: { data, width, height }, rects });
  });
}

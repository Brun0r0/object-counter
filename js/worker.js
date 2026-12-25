/* Runs the counting engine off the main thread. */
'use strict';
importScripts('../vendor/opencv.js', 'opencv-loader.js', 'counter.js');

const ready = self.OpenCvLoader.whenReady(self.cv);
ready.then(
  () => self.postMessage({ type: 'ready' }),
  (error) => self.postMessage({ type: 'failed', message: String(error) })
);

self.onmessage = async ({ data }) => {
  const { id, image, rects } = data;
  try {
    await ready;
    self.postMessage({ type: 'result', id, result: self.ObjectCounter.analyze(self.cv, image, rects) });
  } catch (error) {
    // OpenCV throws raw exception pointers, so keep whatever text there is.
    self.postMessage({ type: 'error', id, message: String((error && error.message) || error) });
  }
};

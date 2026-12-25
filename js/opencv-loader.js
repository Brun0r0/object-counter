/*
 * Waits for the OpenCV.js runtime. The module object is "thenable", so it must
 * never be the resolved value of a promise: awaiting it would never settle.
 */
(function (root) {
  'use strict';
  function whenReady(cv) {
    return new Promise((resolve, reject) => {
      if (cv.Mat) resolve();
      else {
        cv.onRuntimeInitialized = () => resolve();
        cv.onAbort = (reason) => reject(new Error(String(reason)));
      }
    });
  }
  const api = { whenReady };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.OpenCvLoader = api;
})(typeof self !== 'undefined' ? self : globalThis);

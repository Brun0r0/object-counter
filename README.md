# object-counter

Offline PWA that counts objects in a photo from one example you mark on the image, powered by OpenCV.js. Made for Safari on iPhone; the interface is in Portuguese.

1. Take a photo or choose one.
2. Drag a rectangle around one object (up to three examples if they vary in colour or position).
3. Check the numbered markers. Tap a marker to remove it, tap an object to add it, or move the sensitivity slider.
4. Save the count to the on-device history, or save the photo with its markers (on the iPhone, choose "Save Image" in the share sheet).

Photos never leave the device. After the first visit, everything works without a connection.

It works best with objects spread over a plain background. Touching objects are separated too, but mark a loose one as the example: its size and outline are what the pile is measured with. Long objects such as spoons should not touch. Orange markers are estimates. The app warns when a photo looks unsuitable.

## Publish on GitHub Pages

There is no build step; the repository root is the site.

1. Merge the code into `main`.
2. Open **Settings > Pages**.
3. Under **Build and deployment**, set **Source** to **Deploy from a branch**, choose `main` and `/ (root)`, then **Save**.
4. After a minute or two the app is at `https://<user>.github.io/object-counter/`.

On GitHub Free, Pages requires a public repository.

## Install on an iPhone

1. Open the address in **Safari**.
2. Tap **Share**, then **Add to Home Screen**, then **Add**.
3. Open the app from the new icon **while still online** and wait for "Pronto para usar sem internet". The first visit downloads about 4 MB.

Use the icon from then on: iOS keeps the installed app's saved counts separate from Safari's.

## Development

```sh
npm start         # serves http://localhost:8080
npm test          # engine, review logic, metrics, offline file list (Node 22.7+)
npm install && npx playwright install chromium
npm run test:e2e  # full flow in Chromium, including offline
```

| Path | Role |
| --- | --- |
| `js/counter.js` | Counting engine: image and rectangles in, scored points out |
| `js/worker.js`, `js/engine.js` | Runs the engine off the main thread |
| `js/tally.js` | Sensitivity, corrections and undo |
| `js/photo-view.js` | Canvas with pinch zoom, marking and markers |
| `js/marked-photo.js` | Exports the photo with markers and total |
| `js/history.js` | Saved counts (IndexedDB) |
| `sw.js` | Offline cache |
| `diagnostics.html` | Accuracy report for a set of hand-counted photos |

**Releasing a change:** bump `APP_VERSION` in `sw.js`, otherwise installed apps keep the old files. The update downloads the next time the app opens online and takes effect after it is closed and reopened.

### How counting works

1. Shrink the photo to 1600 px and convert it to Lab colour.
2. Learn the background colour around the example and follow it across the photo, so uneven light is tolerated.
3. Separate the foreground with a threshold learned from the example.
   Shadows and reflections (same tint as the background, darker or washed out) are ignored, unless the object itself has no tint of its own: strong shadows of grey, white or black objects can still be counted. Objects of two colours keep their fainter part.
4. Split blobs of touching objects. The blob's area divided by the example's area says how many to expect. Distance transform peaks, spaced by the example's thickness, are used when they agree with that number; otherwise copies of the example's silhouette are fitted to the blob, which handles long objects.
5. Score each candidate by size, outline and colour, none of which depends on rotation. All three must agree. Colour compares both the average and the mix, so a red and yellow match is not confused with a yellow stain. When the example touches a neighbour, loose objects that would fill the same rectangle at some angle are measured instead. The slider only changes the accepted score, so it is instant.

### Measuring accuracy

Open "Diagnóstico de precisão" in the app and choose the test photos plus a CSV:

```csv
arquivo,tipo,dificuldade,contagem_real,exemplar_x,exemplar_y,exemplar_largura,exemplar_altura
foto_001.jpg,parafuso,facil,42,512,300,64,40
```

Rectangles use pixels of the original photo. The report shows mean error, exact counts, counts within 5% and time, by difficulty.

## Third-party code

`vendor/opencv.js` is OpenCV 4.12.0 from [`@techstark/opencv-js`](https://www.npmjs.com/package/@techstark/opencv-js) 4.12.0-release.1, under the Apache License 2.0 (`vendor/opencv.LICENSE`).

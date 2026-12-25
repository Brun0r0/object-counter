import { paintMarkers, paintRects } from './photo-view.js';
import { toJpeg } from './photo.js';

/** Copy of the photo with the examples, the markers and the total drawn on it. */
export function renderMarkedPhoto({ photo, markers, examples, radius, total }) {
  const canvas = document.createElement('canvas');
  const band = Math.round(Math.max(photo.width, photo.height) * 0.05);
  canvas.width = photo.width;
  canvas.height = photo.height + band;
  const c = canvas.getContext('2d');
  c.drawImage(photo, 0, 0);
  const place = { left: 0, top: 0, scale: 1 };
  paintRects(c, examples, { ...place, line: 4 });
  paintMarkers(c, markers, { ...place, radius: Math.max(9, Math.min(20, radius * 0.5)) });
  c.fillStyle = '#14181d';
  c.fillRect(0, photo.height, canvas.width, band);
  c.fillStyle = '#ffffff';
  c.font = `700 ${Math.round(band * 0.6)}px -apple-system, system-ui, sans-serif`;
  c.textAlign = 'center';
  c.textBaseline = 'middle';
  c.fillText(`Total: ${total}`, canvas.width / 2, photo.height + band / 2);
  return canvas;
}

/**
 * Web apps cannot write to the camera roll directly. On the iPhone the share
 * sheet offers "Save Image"; elsewhere the picture is downloaded.
 */
export async function exportMarkedPhoto(details) {
  const blob = await toJpeg(renderMarkedPhoto(details), Infinity, 0.9);
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
  const file = new File([blob], `contagem-${stamp}.jpg`, { type: 'image/jpeg' });
  if (navigator.canShare?.({ files: [file] })) {
    try {
      await navigator.share({ files: [file] });
      return 'shared';
    } catch (error) {
      if (error.name === 'AbortError') return 'cancelled';
      throw error;
    }
  }
  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  link.download = file.name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 10000);
  return 'downloaded';
}

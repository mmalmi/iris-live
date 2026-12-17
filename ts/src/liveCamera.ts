export interface CameraRenditionInput {
  stream: MediaStream;
  stop: () => void;
}

export interface CameraRenditionOptions {
  /** Subtle corner badge rendered only on this rendition's canvas (e.g. HLS preview). */
  overlayText?: string;
  fps?: number;
}

export type RenditionPreviewSource = HTMLVideoElement | HTMLCanvasElement;

function previewDimensions(preview: RenditionPreviewSource | null): { width: number; height: number } {
  if (!preview) return { width: 0, height: 0 };
  if ('videoWidth' in preview) return { width: preview.videoWidth, height: preview.videoHeight };
  return { width: preview.width, height: preview.height };
}

function previewReady(preview: RenditionPreviewSource | null): boolean {
  if (!preview) return false;
  if ('readyState' in preview) return preview.readyState >= 2;
  return preview.width > 0 && preview.height > 0;
}

function drawCornerBadge(
  context: CanvasRenderingContext2D,
  width: number,
  height: number,
  text: string,
): void {
  const fontSize = Math.max(11, Math.round(height * 0.038));
  const padX = Math.round(fontSize * 0.65);
  const padY = Math.round(fontSize * 0.35);
  const margin = Math.max(8, Math.round(height * 0.025));
  context.save();
  context.font = `600 ${fontSize}px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif`;
  context.textBaseline = 'middle';
  const textWidth = context.measureText(text).width;
  const boxWidth = Math.ceil(textWidth + padX * 2);
  const boxHeight = Math.ceil(fontSize + padY * 2);
  const x = Math.max(margin, width - boxWidth - margin);
  const y = Math.max(margin, height - boxHeight - margin);
  const radius = Math.min(6, Math.floor(boxHeight / 2));
  context.fillStyle = 'rgba(0, 0, 0, 0.58)';
  context.beginPath();
  if (typeof context.roundRect === 'function') {
    context.roundRect(x, y, boxWidth, boxHeight, radius);
  } else {
    context.rect(x, y, boxWidth, boxHeight);
  }
  context.fill();
  context.fillStyle = 'rgba(255, 255, 255, 0.92)';
  context.fillText(text, x + padX, y + boxHeight / 2);
  context.restore();
}

// Resample the source pixels before encoding. A constrained clone can report
// 360p in getSettings() while MediaRecorder still encodes the full-size source.
export async function createCameraRenditionInput(
  input: MediaStream,
  getPreview: () => RenditionPreviewSource | null,
  size: '240p' | '360p',
  options?: CameraRenditionOptions,
): Promise<CameraRenditionInput | null> {
  const camera = input.getVideoTracks()[0];
  if (!camera) return null;
  const preview = getPreview();
  const settings = camera.getSettings();
  const dims = previewDimensions(preview);
  const width = dims.width || settings.width || 1280;
  const height = dims.height || settings.height || 720;
  const compact = size === '240p';
  const fps = options?.fps ?? (compact ? 12 : 15);
  const overlayText = options?.overlayText?.trim() || '';
  const longEdge = compact ? 426 : 640;
  const shortEdge = compact ? 240 : 360;
  const scale = Math.min(1, longEdge / Math.max(width, height), shortEdge / Math.min(width, height));
  const targetWidth = Math.max(2, 2 * Math.round(width * scale / 2));
  const targetHeight = Math.max(2, 2 * Math.round(height * scale / 2));

  if (preview && typeof HTMLCanvasElement !== 'undefined' && typeof HTMLCanvasElement.prototype.captureStream === 'function') {
    const canvas = document.createElement('canvas');
    canvas.width = targetWidth;
    canvas.height = targetHeight;
    const context = canvas.getContext('2d', { alpha: false });
    if (context) {
      let captured: MediaStream | undefined;
      try {
        captured = canvas.captureStream(fps);
        const track = captured.getVideoTracks()[0];
        if (track) {
          const stream = new MediaStream([track, ...input.getAudioTracks()]);
          const draw = () => {
            const current = getPreview();
            if (current && previewReady(current)) {
              context.drawImage(current, 0, 0, targetWidth, targetHeight);
              if (overlayText) drawCornerBadge(context, targetWidth, targetHeight, overlayText);
            }
          };
          draw();
          const timer = globalThis.setInterval(draw, 1000 / fps);
          return { stream, stop() { globalThis.clearInterval(timer); track.stop(); } };
        }
      } catch {
        captured?.getVideoTracks().forEach(track => track.stop());
      }
    }
  }

  // Browsers without canvas capture can constrain the cloned camera track.
  // Only the cloned camera track belongs to this rendition; audio is shared.
  const track = camera.clone();
  try {
    await track.applyConstraints({
      width: { ideal: targetWidth, max: targetWidth },
      height: { ideal: targetHeight, max: targetHeight },
      frameRate: { ideal: fps, max: fps },
    }).catch(() => {});
    return { stream: new MediaStream([track, ...input.getAudioTracks()]), stop: () => track.stop() };
  } catch (error) {
    track.stop();
    throw error;
  }
}

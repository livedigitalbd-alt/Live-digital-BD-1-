export interface DecodedAnimationFrame {
  bitmap: ImageBitmap | HTMLCanvasElement;
  durationMs: number;
  startMs: number;
  endMs: number;
}

export interface AnimatedImageRuntime {
  frames: DecodedAnimationFrame[];
  width: number;
  height: number;
  totalDurationMs: number;
  avgFps: number;
  mimeType: string;
}

interface ImageDecoderLike {
  tracks: {
    ready: Promise<void>;
    selectedTrack: {
      frameCount: number;
      animated?: boolean;
    } | null;
  };
  decode(options: { frameIndex: number; completeFramesOnly?: boolean }): Promise<{
    image: {
      duration?: number | null; // microseconds
      displayWidth?: number;
      displayHeight?: number;
      codedWidth?: number;
      codedHeight?: number;
      close(): void;
    };
    complete: boolean;
  }>;
  close(): void;
}

interface ImageDecoderCtor {
  new (init: { data: BufferSource; type: string }): ImageDecoderLike;
  isTypeSupported?: (type: string) => Promise<boolean>;
}

const MAX_DECODED_FRAMES = 180;
const MAX_FRAME_DIM = 1024;

function detectImageMimeFromBytes(bytes: Uint8Array, fallbackMime: string): string {
  if (bytes.length >= 12) {
    // RIFF....WEBP
    if (
      bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
      bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
    ) {
      return 'image/webp';
    }
  }
  if (bytes.length >= 6) {
    // GIF87a / GIF89a
    if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) {
      return 'image/gif';
    }
  }
  if (bytes.length >= 8) {
    // PNG / APNG signature
    if (
      bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
      bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
    ) {
      return 'image/png';
    }
  }
  return (fallbackMime || '').split(';')[0].trim().toLowerCase();
}

export function looksLikeAnimatedImageBytes(bytes: Uint8Array, mimeHint = ''): boolean {
  const mime = detectImageMimeFromBytes(bytes, mimeHint);
  if (mime === 'image/gif') {
    // Count GIF image descriptor blocks (0x2c) quickly
    let count = 0;
    for (let i = 6; i < Math.min(bytes.length, 512 * 1024); i++) {
      if (bytes[i] === 0x2c) {
        count++;
        if (count >= 2) return true;
      }
    }
    return false;
  }
  if (mime === 'image/webp' && bytes.length >= 21) {
    // Walk RIFF chunks looking for VP8X anim flag (0x02) or ANMF chunk
    let pos = 12;
    while (pos + 8 <= bytes.length) {
      const c0 = bytes[pos];
      const c1 = bytes[pos + 1];
      const c2 = bytes[pos + 2];
      const c3 = bytes[pos + 3];
      const sz =
        bytes[pos + 4] |
        (bytes[pos + 5] << 8) |
        (bytes[pos + 6] << 16) |
        (bytes[pos + 7] << 24);
      if (c0 === 0x56 && c1 === 0x50 && c2 === 0x38 && c3 === 0x58 && pos + 9 <= bytes.length) {
        // VP8X
        if ((bytes[pos + 8] & 0x02) !== 0) return true;
      }
      if (c0 === 0x41 && c1 === 0x4e && c2 === 0x4d && c3 === 0x46) {
        // ANMF
        return true;
      }
      if (sz < 0) break;
      pos += 8 + sz + (sz & 1);
    }
    return false;
  }
  if (mime === 'image/png' || mime === 'image/apng') {
    // Look for APNG 'acTL' chunk inside PNG chunks
    let pos = 8;
    while (pos + 8 <= bytes.length) {
      const sz =
        ((bytes[pos] << 24) |
          (bytes[pos + 1] << 16) |
          (bytes[pos + 2] << 8) |
          bytes[pos + 3]) >>> 0;
      if (
        bytes[pos + 4] === 0x61 &&
        bytes[pos + 5] === 0x63 &&
        bytes[pos + 6] === 0x54 &&
        bytes[pos + 7] === 0x4c
      ) {
        return true;
      }
      if (
        bytes[pos + 4] === 0x49 &&
        bytes[pos + 5] === 0x44 &&
        bytes[pos + 6] === 0x41 &&
        bytes[pos + 7] === 0x54
      ) {
        // Reached IDAT without seeing acTL
        break;
      }
      pos += 12 + sz;
    }
    return false;
  }
  return false;
}

/**
 * Decodes animated WebP, GIF, or APNG into per-frame transparent bitmaps using the
 * browser's native ImageDecoder API so frames animate smoothly with full alpha
 * transparency on HTML <canvas> and inside Studio exports.
 * Returns null for static 1-frame images or unsupported browsers.
 */
export async function decodeAnimatedImageFromBlob(
  blob: Blob,
  mimeHint = ''
): Promise<AnimatedImageRuntime | null> {
  if (typeof window === 'undefined') return null;
  const ImageDecoderClass = (window as unknown as { ImageDecoder?: ImageDecoderCtor }).ImageDecoder;
  if (!ImageDecoderClass) return null;

  const buffer = await blob.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  const mime = detectImageMimeFromBytes(bytes, mimeHint || blob.type);
  const decodeMime = mime === 'image/apng' ? 'image/png' : mime;

  if (!['image/webp', 'image/gif', 'image/png'].includes(decodeMime)) {
    return null;
  }

  // Skip static images immediately for speed
  if (!looksLikeAnimatedImageBytes(bytes, decodeMime)) {
    return null;
  }

  if (typeof ImageDecoderClass.isTypeSupported === 'function') {
    const supported = await ImageDecoderClass.isTypeSupported(decodeMime).catch(() => false);
    if (!supported) return null;
  }

  let decoder: ImageDecoderLike | null = null;
  try {
    decoder = new ImageDecoderClass({
      data: bytes,
      type: decodeMime,
    });
    await decoder.tracks.ready;
    const track = decoder.tracks.selectedTrack;
    if (!track || track.frameCount <= 1) {
      return null;
    }

    const totalFrames = track.frameCount;
    const step = totalFrames > MAX_DECODED_FRAMES ? Math.ceil(totalFrames / MAX_DECODED_FRAMES) : 1;
    const frames: DecodedAnimationFrame[] = [];
    let cursorMs = 0;
    let width = 0;
    let height = 0;

    for (let i = 0; i < totalFrames; i += step) {
      const result = await decoder.decode({ frameIndex: i, completeFramesOnly: true });
      const vf = result.image;
      try {
        const rawW = Math.max(1, vf.displayWidth || vf.codedWidth || 1);
        const rawH = Math.max(1, vf.displayHeight || vf.codedHeight || 1);
        if (!width || !height) {
          width = rawW;
          height = rawH;
        }
        const scale = Math.min(1, MAX_FRAME_DIM / Math.max(rawW, rawH));
        const targetW = Math.max(1, Math.round(rawW * scale));
        const targetH = Math.max(1, Math.round(rawH * scale));

        let bitmap: ImageBitmap | HTMLCanvasElement;
        if (typeof createImageBitmap === 'function') {
          bitmap = await createImageBitmap(
            vf as unknown as ImageBitmapSource,
            scale < 1
              ? { resizeWidth: targetW, resizeHeight: targetH, resizeQuality: 'high', premultiplyAlpha: 'premultiply' }
              : { premultiplyAlpha: 'premultiply' }
          );
        } else {
          const canvas = document.createElement('canvas');
          canvas.width = targetW;
          canvas.height = targetH;
          const ctx = canvas.getContext('2d');
          if (!ctx) continue;
          ctx.clearRect(0, 0, targetW, targetH);
          ctx.drawImage(vf as unknown as CanvasImageSource, 0, 0, targetW, targetH);
          bitmap = canvas;
        }

        // VideoFrame duration is in microseconds; WebP/GIF default when 0/missing is ~66ms-100ms
        const durUs = typeof vf.duration === 'number' && vf.duration > 0 ? vf.duration : 80_000;
        const durationMs = Math.max(16, (durUs / 1000) * step);
        frames.push({
          bitmap,
          durationMs,
          startMs: cursorMs,
          endMs: cursorMs + durationMs,
        });
        cursorMs += durationMs;
      } finally {
        vf.close();
      }
    }

    if (frames.length <= 1) {
      disposeAnimatedImageRuntime({
        frames,
        width,
        height,
        totalDurationMs: cursorMs,
        avgFps: 15,
        mimeType: mime,
      });
      return null;
    }

    const totalDurationMs = Math.max(100, cursorMs);
    const avgFps = Math.max(4, Math.min(60, Math.round((frames.length / totalDurationMs) * 1000)));
    return {
      frames,
      width,
      height,
      totalDurationMs,
      avgFps,
      mimeType: mime,
    };
  } catch {
    return null;
  } finally {
    try {
      decoder?.close();
    } catch {
      // Ignore close errors
    }
  }
}

export function getAnimatedImageFrameAt(
  runtime: AnimatedImageRuntime,
  timeMs: number
): ImageBitmap | HTMLCanvasElement | null {
  if (!runtime || runtime.frames.length === 0) return null;
  if (runtime.frames.length === 1) return runtime.frames[0].bitmap;
  const dur = Math.max(1, runtime.totalDurationMs);
  const t = ((timeMs % dur) + dur) % dur;

  // Binary search for matching frame
  let lo = 0;
  let hi = runtime.frames.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const f = runtime.frames[mid];
    if (t < f.startMs) hi = mid - 1;
    else if (t >= f.endMs) lo = mid + 1;
    else return f.bitmap;
  }
  return runtime.frames[runtime.frames.length - 1].bitmap;
}

export function disposeAnimatedImageRuntime(runtime?: AnimatedImageRuntime | null): void {
  if (!runtime) return;
  for (const frame of runtime.frames) {
    if (typeof ImageBitmap !== 'undefined' && frame.bitmap instanceof ImageBitmap) {
      try {
        frame.bitmap.close();
      } catch {
        // Ignore already-closed bitmap
      }
    }
  }
}

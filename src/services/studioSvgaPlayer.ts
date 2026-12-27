import {
  parseSvgaBinary,
  type ParsedSvgaMovie,
  type SvgaRgbaColor,
  type SvgaShape,
} from './svgaEncoder';
import type { TextEffectKind } from '../types/studio';

export interface LoadedSvgaRuntime {
  movie: ParsedSvgaMovie;
  bitmaps: Map<string, ImageBitmap>;
  durationMs: number;
}

function rgbaToCss(color?: SvgaRgbaColor): string {
  if (!color) return 'rgba(0,0,0,0)';
  const r = Math.max(0, Math.min(255, Math.round(color.r <= 1 ? color.r * 255 : color.r)));
  const g = Math.max(0, Math.min(255, Math.round(color.g <= 1 ? color.g * 255 : color.g)));
  const b = Math.max(0, Math.min(255, Math.round(color.b <= 1 ? color.b * 255 : color.b)));
  const a = Math.max(0, Math.min(1, color.a));
  return `rgba(${r}, ${g}, ${b}, ${a})`;
}

function drawSvgaShape(ctx: CanvasRenderingContext2D, shape: SvgaShape): void {
  ctx.save();
  if (shape.transform) {
    ctx.transform(
      shape.transform.a,
      shape.transform.b,
      shape.transform.c,
      shape.transform.d,
      shape.transform.tx,
      shape.transform.ty
    );
  }

  let path: Path2D | null = null;
  if (shape.type === 'shape' && shape.d) {
    try {
      path = new Path2D(shape.d);
    } catch {
      path = null;
    }
  } else if (shape.type === 'rect' && shape.rect) {
    const { x, y, width, height, cornerRadius } = shape.rect;
    path = new Path2D();
    if (cornerRadius > 0 && typeof path.roundRect === 'function') {
      path.roundRect(x, y, width, height, cornerRadius);
    } else {
      path.rect(x, y, width, height);
    }
  } else if (shape.type === 'ellipse' && shape.ellipse) {
    const { x, y, radiusX, radiusY } = shape.ellipse;
    path = new Path2D();
    path.ellipse(x, y, Math.max(0, radiusX), Math.max(0, radiusY), 0, 0, Math.PI * 2);
  }

  if (path) {
    const styles = shape.styles;
    if (styles?.fill && styles.fill.a > 0.001) {
      ctx.fillStyle = rgbaToCss(styles.fill);
      ctx.fill(path);
    }
    if (styles?.stroke && styles.stroke.a > 0.001 && (styles.strokeWidth ?? 1) > 0) {
      ctx.strokeStyle = rgbaToCss(styles.stroke);
      ctx.lineWidth = styles.strokeWidth ?? 1;
      if (styles.lineCap) ctx.lineCap = styles.lineCap as CanvasLineCap;
      if (styles.lineJoin) ctx.lineJoin = styles.lineJoin as CanvasLineJoin;
      if (styles.miterLimit) ctx.miterLimit = styles.miterLimit;
      if (styles.lineDash && typeof ctx.setLineDash === 'function') {
        ctx.setLineDash(styles.lineDash);
      }
      ctx.stroke(path);
    }
  }
  ctx.restore();
}

export async function loadSvgaRuntimeFromBlob(blob: Blob): Promise<LoadedSvgaRuntime> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const movie = parseSvgaBinary(bytes);
  const bitmaps = new Map<string, ImageBitmap>();
  const metaByKey = new Map(movie.assetMetadata.map((m) => [m.key, m]));

  for (const [key, imgBytes] of movie.images.entries()) {
    const meta = metaByKey.get(key);
    if (meta?.isAudio) continue;
    const mime =
      meta?.format === 'JPEG'
        ? 'image/jpeg'
        : meta?.format === 'WebP'
          ? 'image/webp'
          : meta?.format === 'GIF'
            ? 'image/gif'
            : 'image/png';
    try {
      const bmp = await createImageBitmap(new Blob([imgBytes as BlobPart], { type: mime }));
      bitmaps.set(key, bmp);
    } catch {
      // Skip non-image or corrupt sprite entry
    }
  }

  const durationMs = Math.max(200, Math.round((movie.frameCount / Math.max(1, movie.fps)) * 1000));
  return { movie, bitmaps, durationMs };
}

export function drawSvgaRuntimeFrame(
  ctx: CanvasRenderingContext2D,
  runtime: LoadedSvgaRuntime,
  timeMs: number,
  drawW: number,
  drawH: number
): void {
  const { movie, bitmaps } = runtime;
  if (movie.width <= 0 || movie.height <= 0 || movie.frameCount <= 0) return;

  const frameIdx =
    Math.floor((Math.max(0, timeMs) / 1000) * Math.max(1, movie.fps)) % movie.frameCount;

  ctx.save();
  ctx.translate(-drawW / 2, -drawH / 2);
  ctx.scale(drawW / movie.width, drawH / movie.height);

  for (const sprite of movie.sprites) {
    const frame = sprite.frames[frameIdx];
    if (!frame || frame.alpha <= 0.001) continue;

    ctx.save();
    ctx.globalAlpha *= Math.max(0, Math.min(1, frame.alpha));
    ctx.transform(
      frame.transform.a,
      frame.transform.b,
      frame.transform.c,
      frame.transform.d,
      frame.transform.tx,
      frame.transform.ty
    );

    if (frame.clipPath) {
      try {
        ctx.clip(new Path2D(frame.clipPath));
      } catch {
        // Ignore malformed SVG clipPath
      }
    }

    const bmp = sprite.imageKey ? bitmaps.get(sprite.imageKey) : undefined;
    if (bmp) {
      const w = frame.layout.width > 0 ? frame.layout.width : bmp.width;
      const h = frame.layout.height > 0 ? frame.layout.height : bmp.height;
      ctx.drawImage(bmp, frame.layout.x, frame.layout.y, w, h);
    }

    let activeShapes = frame.shapes;
    if (activeShapes?.some((s) => s.type === 'keep')) {
      for (let back = frameIdx - 1; back >= 0; back -= 1) {
        const prevShapes = sprite.frames[back]?.shapes;
        if (prevShapes && prevShapes.length > 0 && !prevShapes.some((s) => s.type === 'keep')) {
          activeShapes = prevShapes;
          break;
        }
      }
    }
    if (activeShapes && activeShapes.length > 0) {
      for (const shape of activeShapes) {
        if (shape.type !== 'keep') {
          drawSvgaShape(ctx, shape);
        }
      }
    }
    ctx.restore();
  }

  ctx.restore();
}

export const STUDIO_FONT_OPTIONS: Array<{ label: string; value: string; group: 'English' | 'Bengali' }> = [
  { label: 'Outfit (Modern Bold)', value: 'Outfit, sans-serif', group: 'English' },
  { label: 'Poppins (Clean)', value: 'Poppins, sans-serif', group: 'English' },
  { label: 'Cinzel (Royal VIP)', value: 'Cinzel, serif', group: 'English' },
  { label: 'Playfair Display (Luxury)', value: '"Playfair Display", serif', group: 'English' },
  { label: 'Montserrat (Heavy)', value: 'Montserrat, sans-serif', group: 'English' },
  { label: 'Bebas Neue (Impact)', value: '"Bebas Neue", sans-serif', group: 'English' },
  { label: 'Orbitron (Sci-Fi Neon)', value: 'Orbitron, sans-serif', group: 'English' },
  { label: 'Pacifico (Signature)', value: 'Pacifico, cursive', group: 'English' },
  { label: 'Hind Siliguri (বাংলা)', value: '"Hind Siliguri", sans-serif', group: 'Bengali' },
  { label: 'Noto Sans Bengali (বাংলা)', value: '"Noto Sans Bengali", sans-serif', group: 'Bengali' },
  { label: 'Tiro Bangla (ক্লাসিক)', value: '"Tiro Bangla", serif', group: 'Bengali' },
  { label: 'Galada (স্টাইলিশ বাংলা)', value: 'Galada, cursive', group: 'Bengali' },
];

export const TEXT_EFFECT_OPTIONS: Array<{ id: TextEffectKind; label: string }> = [
  { id: 'none', label: 'None' },
  { id: 'shimmer', label: 'Gold Shimmer' },
  { id: 'glow-pulse', label: 'Glow Pulse' },
  { id: 'neon-flicker', label: 'Neon Flicker' },
  { id: 'rainbow', label: 'Rainbow Flow' },
  { id: 'wave', label: 'Letter Wave' },
  { id: 'bounce', label: 'Letter Bounce' },
  { id: 'float', label: 'Smooth Float' },
  { id: 'pulse', label: 'Beat Pulse' },
  { id: 'shake', label: 'Energy Shake' },
  { id: 'typewriter', label: 'Typewriter' },
  { id: 'slide-in', label: 'Slide In' },
  { id: 'zoom-pop', label: 'Zoom Pop' },
];

export interface TextStylePresetDef {
  id: string;
  label: string;
  swatch: string;
  patch: {
    textFillMode: 'solid' | 'gradient';
    fillColor: string;
    fillGradientEnd: string;
    strokeColor: string;
    strokeWidth: number;
    shadowColor: string;
    shadowBlur: number;
    fontWeight: number;
    textEffect: TextEffectKind;
  };
}

export const TEXT_STYLE_PRESETS: TextStylePresetDef[] = [
  {
    id: 'gold-vip',
    label: 'Gold VIP',
    swatch: 'linear-gradient(135deg,#fef08a,#d97706)',
    patch: {
      textFillMode: 'gradient',
      fillColor: '#fef08a',
      fillGradientEnd: '#d97706',
      strokeColor: '#451a03',
      strokeWidth: 3,
      shadowColor: '#f59e0b',
      shadowBlur: 18,
      fontWeight: 800,
      textEffect: 'shimmer',
    },
  },
  {
    id: 'neon-cyan',
    label: 'Neon Cyan',
    swatch: 'linear-gradient(135deg,#a5f3fc,#0ea5e9)',
    patch: {
      textFillMode: 'gradient',
      fillColor: '#e0f2fe',
      fillGradientEnd: '#06b6d4',
      strokeColor: '#083344',
      strokeWidth: 2,
      shadowColor: '#22d3ee',
      shadowBlur: 24,
      fontWeight: 700,
      textEffect: 'glow-pulse',
    },
  },
  {
    id: 'fire',
    label: 'Fire Flame',
    swatch: 'linear-gradient(135deg,#fde047,#dc2626)',
    patch: {
      textFillMode: 'gradient',
      fillColor: '#fde047',
      fillGradientEnd: '#dc2626',
      strokeColor: '#450a0a',
      strokeWidth: 3,
      shadowColor: '#f97316',
      shadowBlur: 22,
      fontWeight: 800,
      textEffect: 'wave',
    },
  },
  {
    id: 'royal-purple',
    label: 'Royal',
    swatch: 'linear-gradient(135deg,#f5d0fe,#7c3aed)',
    patch: {
      textFillMode: 'gradient',
      fillColor: '#f5d0fe',
      fillGradientEnd: '#9333ea',
      strokeColor: '#2e1065',
      strokeWidth: 3,
      shadowColor: '#c084fc',
      shadowBlur: 20,
      fontWeight: 700,
      textEffect: 'neon-flicker',
    },
  },
  {
    id: 'rainbow',
    label: 'Rainbow',
    swatch: 'linear-gradient(90deg,#f43f5e,#f59e0b,#10b981,#3b82f6,#a855f7)',
    patch: {
      textFillMode: 'gradient',
      fillColor: '#f43f5e',
      fillGradientEnd: '#3b82f6',
      strokeColor: '#0f172a',
      strokeWidth: 3,
      shadowColor: '#ec4899',
      shadowBlur: 18,
      fontWeight: 800,
      textEffect: 'rainbow',
    },
  },
  {
    id: 'rose',
    label: 'Rose Glow',
    swatch: 'linear-gradient(135deg,#fecdd3,#e11d48)',
    patch: {
      textFillMode: 'gradient',
      fillColor: '#fff1f2',
      fillGradientEnd: '#f43f5e',
      strokeColor: '#4c0519',
      strokeWidth: 2,
      shadowColor: '#fb7185',
      shadowBlur: 20,
      fontWeight: 700,
      textEffect: 'pulse',
    },
  },
  {
    id: 'ice',
    label: 'Ice',
    swatch: 'linear-gradient(135deg,#ffffff,#60a5fa)',
    patch: {
      textFillMode: 'gradient',
      fillColor: '#ffffff',
      fillGradientEnd: '#60a5fa',
      strokeColor: '#1e3a8a',
      strokeWidth: 2,
      shadowColor: '#93c5fd',
      shadowBlur: 20,
      fontWeight: 700,
      textEffect: 'float',
    },
  },
  {
    id: 'clean-white',
    label: 'Clean',
    swatch: 'linear-gradient(135deg,#ffffff,#cbd5e1)',
    patch: {
      textFillMode: 'solid',
      fillColor: '#ffffff',
      fillGradientEnd: '#e2e8f0',
      strokeColor: '#000000',
      strokeWidth: 3,
      shadowColor: '#000000',
      shadowBlur: 10,
      fontWeight: 700,
      textEffect: 'none',
    },
  },
];

import type {
  EasingKind,
  EffectConfig,
  LayerChromaKey,
  LayerEdgeFade,
  ShapeKind,
  StudioAudioTrack,
  StudioKeyframe,
  StudioLayer,
  StudioProject,
} from '../types/studio';
import { drawSvgaRuntimeFrame, type LoadedSvgaRuntime } from './studioSvgaPlayer';
import { getAnimatedImageFrameAt, type AnimatedImageRuntime } from './studioAnimatedImage';

export interface InterpolatedTransform {
  x: number;
  y: number;
  scaleX: number;
  scaleY: number;
  rotation: number;
  opacity: number;
}

export function applyEasing(t: number, easing: EasingKind): number {
  const x = Math.max(0, Math.min(1, t));
  switch (easing) {
    case 'ease-in':
      return x * x * x;
    case 'ease-out':
      return 1 - Math.pow(1 - x, 3);
    case 'ease-in-out':
      return x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2;
    case 'bounce': {
      const n1 = 7.5625;
      const d1 = 2.75;
      if (x < 1 / d1) return n1 * x * x;
      if (x < 2 / d1) {
        const k = x - 1.5 / d1;
        return n1 * k * k + 0.75;
      }
      if (x < 2.5 / d1) {
        const k = x - 2.25 / d1;
        return n1 * k * k + 0.9375;
      }
      const k = x - 2.625 / d1;
      return n1 * k * k + 0.984375;
    }
    case 'elastic': {
      if (x === 0 || x === 1) return x;
      return Math.pow(2, -10 * x) * Math.sin((x * 10 - 0.75) * ((2 * Math.PI) / 3)) + 1;
    }
    default:
      return x;
  }
}

export function interpolateLayerTransform(
  layer: StudioLayer,
  timeMs: number,
  durationMs: number
): InterpolatedTransform {
  const base: InterpolatedTransform = {
    x: layer.x,
    y: layer.y,
    scaleX: layer.scaleX,
    scaleY: layer.scaleY,
    rotation: layer.rotation,
    opacity: layer.opacity,
  };

  if (!layer.keyframes || layer.keyframes.length === 0) return base;
  const sorted = [...layer.keyframes].sort((a, b) => a.timeMs - b.timeMs);

  let result: InterpolatedTransform;
  if (timeMs <= sorted[0].timeMs) {
    const k = sorted[0];
    result = { x: k.x, y: k.y, scaleX: k.scaleX, scaleY: k.scaleY, rotation: k.rotation, opacity: k.opacity };
  } else if (timeMs >= sorted[sorted.length - 1].timeMs) {
    const k = sorted[sorted.length - 1];
    result = { x: k.x, y: k.y, scaleX: k.scaleX, scaleY: k.scaleY, rotation: k.rotation, opacity: k.opacity };
  } else {
    let a: StudioKeyframe = sorted[0];
    let b: StudioKeyframe = sorted[1];
    for (let i = 0; i < sorted.length - 1; i++) {
      if (timeMs >= sorted[i].timeMs && timeMs <= sorted[i + 1].timeMs) {
        a = sorted[i];
        b = sorted[i + 1];
        break;
      }
    }
    const span = Math.max(1, b.timeMs - a.timeMs);
    const e = applyEasing((timeMs - a.timeMs) / span, a.easing);
    result = {
      x: a.x + (b.x - a.x) * e,
      y: a.y + (b.y - a.y) * e,
      scaleX: a.scaleX + (b.scaleX - a.scaleX) * e,
      scaleY: a.scaleY + (b.scaleY - a.scaleY) * e,
      rotation: a.rotation + (b.rotation - a.rotation) * e,
      opacity: a.opacity + (b.opacity - a.opacity) * e,
    };
  }

  // Apply motion-type layer effects directly onto the transform
  for (const fx of layer.effects || []) {
    if (!fx.enabled) continue;
    const fxDur = Math.max(200, fx.durationMs || durationMs);
    const p = ((timeMs * fx.speed) % fxDur) / fxDur;
    const rad = (fx.direction * Math.PI) / 180;
    const amt = fx.intensity / 100;

    if (fx.type === 'float') {
      const wave = Math.sin(p * Math.PI * 2);
      result.x += Math.cos(rad) * wave * 24 * amt * fx.size;
      result.y += Math.sin(rad) * wave * 24 * amt * fx.size;
    } else if (fx.type === 'transform') {
      const bounce = Math.abs(Math.sin(p * Math.PI * 2));
      result.scaleX *= 1 + (bounce - 0.35) * 0.28 * amt * fx.size;
      result.scaleY *= 1 + (bounce - 0.35) * 0.28 * amt * fx.size;
      result.rotation += Math.sin(p * Math.PI * 2) * 14 * amt;
    } else if (fx.type === 'fade') {
      const env = Math.sin(Math.min(1, Math.max(0, timeMs / Math.max(1, durationMs))) * Math.PI);
      result.opacity *= 1 - amt + amt * Math.max(0, Math.min(1, env * 1.15));
    } else if (fx.type === 'motion3d') {
      const spin = Math.cos(p * Math.PI * 2);
      const squashed = Math.max(0.22, Math.abs(spin));
      result.scaleX *= 1 - amt * (1 - squashed) * 0.85;
      result.rotation += Math.sin(p * Math.PI * 2) * 8 * amt;
    }
  }

  return {
    ...result,
    opacity: Math.max(0, Math.min(1, result.opacity)),
  };
}

function seededRand(seed: number): number {
  const x = Math.sin(seed * 127.1 + 311.7) * 43758.5453123;
  return x - Math.floor(x);
}

function drawHeartPath(ctx: CanvasRenderingContext2D, r: number) {
  ctx.beginPath();
  ctx.moveTo(0, r * 0.82);
  ctx.bezierCurveTo(-r * 1.2, r * 0.1, -r * 1.05, -r * 0.95, 0, -r * 0.32);
  ctx.bezierCurveTo(r * 1.05, -r * 0.95, r * 1.2, r * 0.1, 0, r * 0.82);
  ctx.closePath();
}

function drawStarPath(ctx: CanvasRenderingContext2D, outerR: number, innerR: number, points = 5) {
  ctx.beginPath();
  for (let i = 0; i < points * 2; i++) {
    const rad = i % 2 === 0 ? outerR : innerR;
    const angle = (i * Math.PI) / points - Math.PI / 2;
    const px = Math.cos(angle) * rad;
    const py = Math.sin(angle) * rad;
    if (i === 0) ctx.moveTo(px, py);
    else ctx.lineTo(px, py);
  }
  ctx.closePath();
}

function drawShape(ctx: CanvasRenderingContext2D, layer: StudioLayer) {
  const w = layer.width;
  const h = layer.height;
  const hw = w / 2;
  const hh = h / 2;
  const r = Math.min(hw, hh);
  const kind: ShapeKind = layer.shapeKind || 'circle';

  const rawFill = (layer.fillColor || '').trim();
  const isTransparentFill = rawFill.toLowerCase() === 'transparent' || rawFill.toLowerCase() === 'none';
  const safeFill = isTransparentFill ? 'rgba(0,0,0,0)' : rawFill || '#38bdf8';
  const rawGradEnd = (layer.fillGradientEnd || '').trim();
  const safeGradEnd = isTransparentFill
    ? 'rgba(0,0,0,0)'
    : rawGradEnd && rawGradEnd.toLowerCase() !== 'transparent'
      ? rawGradEnd
      : safeFill;

  const grad = ctx.createLinearGradient(-hw, -hh, hw, hh);
  try {
    grad.addColorStop(0, safeFill);
  } catch {
    grad.addColorStop(0, '#38bdf8');
  }
  try {
    grad.addColorStop(1, safeGradEnd);
  } catch {
    grad.addColorStop(1, '#6366f1');
  }

  ctx.save();
  if (layer.shadowBlur && layer.shadowBlur > 0) {
    ctx.shadowColor = layer.shadowColor || layer.fillColor || '#38bdf8';
    ctx.shadowBlur = layer.shadowBlur;
  }

  ctx.beginPath();
  if (kind === 'circle') {
    ctx.ellipse(0, 0, hw, hh, 0, 0, Math.PI * 2);
  } else if (kind === 'ring') {
    const thickness = Math.max(8, Math.min(28, r * 0.12));
    ctx.arc(0, 0, r - thickness / 2, 0, Math.PI * 2);
    ctx.strokeStyle = grad;
    ctx.lineWidth = thickness;
    ctx.stroke();
    if (layer.strokeColor && (layer.strokeWidth || 0) > 0) {
      ctx.beginPath();
      ctx.arc(0, 0, r - thickness - (layer.strokeWidth || 1) / 2, 0, Math.PI * 2);
      ctx.strokeStyle = layer.strokeColor;
      ctx.lineWidth = layer.strokeWidth || 2;
      ctx.stroke();
    }
    ctx.restore();
    return;
  } else if (kind === 'rect' || kind === 'ribbon') {
    const cr = Math.min(r, layer.cornerRadius ?? (kind === 'ribbon' ? h * 0.35 : 18));
    ctx.roundRect(-hw, -hh, w, h, cr);
  } else if (kind === 'star') {
    drawStarPath(ctx, r, r * 0.46, 5);
  } else if (kind === 'heart') {
    drawHeartPath(ctx, r);
  } else if (kind === 'diamond') {
    ctx.moveTo(0, -hh);
    ctx.lineTo(hw, 0);
    ctx.lineTo(0, hh);
    ctx.lineTo(-hw, 0);
    ctx.closePath();
  } else if (kind === 'shield') {
    ctx.moveTo(0, -hh);
    ctx.quadraticCurveTo(hw * 0.9, -hh * 0.88, hw, -hh * 0.45);
    ctx.lineTo(hw * 0.84, hh * 0.25);
    ctx.quadraticCurveTo(hw * 0.48, hh * 0.78, 0, hh);
    ctx.quadraticCurveTo(-hw * 0.48, hh * 0.78, -hw * 0.84, hh * 0.25);
    ctx.lineTo(-hw, -hh * 0.45);
    ctx.quadraticCurveTo(-hw * 0.9, -hh * 0.88, 0, -hh);
    ctx.closePath();
  }

  ctx.fillStyle = grad;
  ctx.fill();
  if (layer.strokeColor && (layer.strokeWidth || 0) > 0) {
    ctx.strokeStyle = layer.strokeColor;
    ctx.lineWidth = layer.strokeWidth || 2;
    ctx.stroke();
  }
  ctx.restore();
}

export function renderEffectToCanvas(
  ctx: CanvasRenderingContext2D,
  fx: EffectConfig,
  cx: number,
  cy: number,
  boxW: number,
  boxH: number,
  timeMs: number
): void {
  if (!fx.enabled || fx.opacity <= 0.01) return;
  const dur = Math.max(200, fx.durationMs || 3000);
  const t = ((timeMs * fx.speed) % dur) / dur;
  const intensity = Math.max(0.1, fx.intensity / 100);
  const baseR = Math.max(24, Math.min(boxW, boxH) * 0.46) * fx.size;
  const dirRad = (fx.direction * Math.PI) / 180;

  ctx.save();
  ctx.translate(cx, cy);
  ctx.globalAlpha *= fx.opacity;

  switch (fx.type) {
    case 'glow': {
      const pulse = 0.85 + Math.sin(t * Math.PI * 2) * 0.15;
      const g = ctx.createRadialGradient(0, 0, baseR * 0.15, 0, 0, baseR * 1.35 * pulse);
      g.addColorStop(0, `${fx.color}aa`);
      g.addColorStop(0.55, `${fx.secondaryColor}44`);
      g.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.globalCompositeOperation = 'screen';
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.arc(0, 0, baseR * 1.35 * pulse, 0, Math.PI * 2);
      ctx.fill();
      break;
    }
    case 'rays': {
      const count = Math.max(8, Math.round(14 * intensity));
      ctx.rotate(t * Math.PI * 2 + dirRad);
      ctx.globalCompositeOperation = 'screen';
      for (let i = 0; i < count; i++) {
        ctx.save();
        ctx.rotate((i * Math.PI * 2) / count);
        const len = baseR * (1.25 + seededRand(i * 3) * 0.45);
        const g = ctx.createLinearGradient(0, 0, len, 0);
        g.addColorStop(0, `${fx.color}cc`);
        g.addColorStop(1, 'rgba(0,0,0,0)');
        ctx.fillStyle = g;
        ctx.beginPath();
        ctx.moveTo(0, -4 * fx.size);
        ctx.lineTo(len, -22 * fx.size);
        ctx.lineTo(len, 22 * fx.size);
        ctx.lineTo(0, 4 * fx.size);
        ctx.closePath();
        ctx.fill();
        ctx.restore();
      }
      break;
    }
    case 'fire': {
      const count = Math.max(12, Math.round(28 * intensity));
      ctx.globalCompositeOperation = 'screen';
      for (let i = 0; i < count; i++) {
        const phase = (t + seededRand(i * 11)) % 1;
        const spread = (seededRand(i * 17) - 0.5) * boxW * 0.72;
        const travel = phase * baseR * 1.45;
        const px = spread + Math.cos(dirRad) * travel + Math.sin(phase * 10 + i) * 14;
        const py = boxH * 0.34 + Math.sin(dirRad) * travel;
        const rad = Math.max(2, (1 - phase) * 28 * fx.size * (0.65 + seededRand(i * 5) * 0.7));
        const g = ctx.createRadialGradient(px, py, 0, px, py, rad);
        g.addColorStop(0, fx.secondaryColor);
        g.addColorStop(0.42, fx.color);
        g.addColorStop(1, 'rgba(0,0,0,0)');
        ctx.globalAlpha = fx.opacity * (1 - phase * 0.9);
        ctx.fillStyle = g;
        ctx.beginPath();
        ctx.arc(px, py, rad, 0, Math.PI * 2);
        ctx.fill();
      }
      break;
    }
    case 'smoke': {
      const count = Math.max(6, Math.round(14 * intensity));
      for (let i = 0; i < count; i++) {
        const phase = (t + seededRand(i * 7)) % 1;
        const spread = (seededRand(i * 13) - 0.5) * boxW * 0.65;
        const px = spread + Math.cos(dirRad) * phase * baseR * 0.8 + Math.sin(phase * 5 + i) * 18;
        const py = boxH * 0.28 + Math.sin(dirRad) * phase * baseR * 1.1;
        const rad = (24 + phase * 58) * fx.size;
        const g = ctx.createRadialGradient(px, py, 0, px, py, rad);
        g.addColorStop(0, `${fx.color}99`);
        g.addColorStop(1, 'rgba(0,0,0,0)');
        ctx.globalAlpha = fx.opacity * Math.sin(phase * Math.PI) * 0.8;
        ctx.fillStyle = g;
        ctx.beginPath();
        ctx.arc(px, py, rad, 0, Math.PI * 2);
        ctx.fill();
      }
      break;
    }
    case 'lightning': {
      const bolts = Math.max(2, Math.round(5 * intensity));
      const frameBucket = Math.floor((timeMs * fx.speed) / 90);
      ctx.globalCompositeOperation = 'screen';
      for (let b = 0; b < bolts; b++) {
        const angle = (b * Math.PI * 2) / bolts + seededRand(frameBucket + b * 19) * 0.9 + dirRad;
        ctx.beginPath();
        let px = Math.cos(angle) * baseR * 0.12;
        let py = Math.sin(angle) * baseR * 0.12;
        ctx.moveTo(px, py);
        const segs = 6;
        for (let s = 1; s <= segs; s++) {
          const rStep = baseR * (0.18 + (s / segs) * 0.92);
          const jitter = (seededRand(frameBucket * 31 + b * 13 + s * 7) - 0.5) * 34 * fx.size;
          px = Math.cos(angle) * rStep - Math.sin(angle) * jitter;
          py = Math.sin(angle) * rStep + Math.cos(angle) * jitter;
          ctx.lineTo(px, py);
        }
        ctx.strokeStyle = fx.color;
        ctx.lineWidth = 6 * fx.size;
        ctx.shadowColor = fx.color;
        ctx.shadowBlur = 14;
        ctx.stroke();

        ctx.strokeStyle = fx.secondaryColor;
        ctx.lineWidth = 2 * fx.size;
        ctx.stroke();
      }
      break;
    }
    case 'sparkles':
    case 'stars': {
      const count = Math.max(10, Math.round(28 * intensity));
      for (let i = 0; i < count; i++) {
        const phase = (t + seededRand(i * 19)) % 1;
        const angle = seededRand(i * 23) * Math.PI * 2;
        const dist = baseR * (0.3 + seededRand(i * 29) * 0.92);
        const px = Math.cos(angle) * dist + Math.cos(dirRad) * phase * 22;
        const py = Math.sin(angle) * dist + Math.sin(dirRad) * phase * 22;
        const twinkle = Math.max(0.05, Math.sin(phase * Math.PI));
        const r = (fx.type === 'stars' ? 12 : 10) * fx.size * twinkle * (0.65 + seededRand(i * 3));
        ctx.save();
        ctx.translate(px, py);
        ctx.rotate(phase * Math.PI);
        ctx.globalAlpha = fx.opacity * twinkle;
        ctx.fillStyle = i % 2 === 0 ? fx.color : fx.secondaryColor;
        drawStarPath(ctx, r, r * (fx.type === 'stars' ? 0.44 : 0.24), fx.type === 'stars' ? 5 : 4);
        ctx.fill();
        ctx.restore();
      }
      break;
    }
    case 'hearts': {
      const count = Math.max(6, Math.round(16 * intensity));
      for (let i = 0; i < count; i++) {
        const phase = (t + seededRand(i * 41)) % 1;
        const spread = (seededRand(i * 47) - 0.5) * boxW * 0.85;
        const px = spread + Math.sin(phase * Math.PI * 3 + i) * 20;
        const py = boxH * 0.42 - phase * boxH * 0.95;
        const size = (10 + seededRand(i * 53) * 14) * fx.size;
        ctx.save();
        ctx.translate(px, py);
        ctx.rotate(Math.sin(phase * 6 + i) * 0.25);
        ctx.globalAlpha = fx.opacity * Math.sin(phase * Math.PI);
        ctx.fillStyle = i % 2 === 0 ? fx.color : fx.secondaryColor;
        drawHeartPath(ctx, size);
        ctx.fill();
        ctx.restore();
      }
      break;
    }
    case 'magic': {
      ctx.globalCompositeOperation = 'screen';
      ctx.strokeStyle = fx.color;
      ctx.lineWidth = 3 * fx.size;
      ctx.save();
      ctx.rotate(t * Math.PI * 2);
      ctx.setLineDash([16, 10]);
      ctx.beginPath();
      ctx.arc(0, 0, baseR * 0.95, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();

      ctx.strokeStyle = fx.secondaryColor;
      ctx.lineWidth = 2 * fx.size;
      ctx.save();
      ctx.rotate(-t * Math.PI * 2);
      ctx.setLineDash([8, 8]);
      ctx.beginPath();
      ctx.arc(0, 0, baseR * 0.78, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();

      const orbs = Math.max(4, Math.round(8 * intensity));
      for (let i = 0; i < orbs; i++) {
        const a = t * Math.PI * 2 + (i * Math.PI * 2) / orbs;
        const px = Math.cos(a) * baseR * 0.95;
        const py = Math.sin(a) * baseR * 0.95;
        ctx.fillStyle = fx.secondaryColor;
        ctx.beginPath();
        ctx.arc(px, py, 5 * fx.size, 0, Math.PI * 2);
        ctx.fill();
      }
      break;
    }
    case 'explosion': {
      const burstT = t;
      ctx.globalCompositeOperation = 'screen';
      ctx.strokeStyle = fx.color;
      ctx.lineWidth = Math.max(1, (1 - burstT) * 14 * fx.size);
      ctx.globalAlpha = fx.opacity * (1 - burstT);
      ctx.beginPath();
      ctx.arc(0, 0, Math.max(4, burstT * baseR * 1.25), 0, Math.PI * 2);
      ctx.stroke();

      const count = Math.max(12, Math.round(28 * intensity));
      for (let i = 0; i < count; i++) {
        const angle = (i * Math.PI * 2) / count + seededRand(i * 9) * 0.2;
        const dist = burstT * baseR * (0.65 + seededRand(i * 15) * 0.75);
        const px = Math.cos(angle) * dist;
        const py = Math.sin(angle) * dist;
        ctx.fillStyle = i % 2 === 0 ? fx.secondaryColor : fx.color;
        ctx.beginPath();
        ctx.arc(px, py, Math.max(1.5, (1 - burstT) * 9 * fx.size), 0, Math.PI * 2);
        ctx.fill();
      }
      break;
    }
    default:
      break;
  }

  ctx.restore();
}

export interface RenderFrameOptions {
  includeCheckerboard?: boolean;
  forceTransparent?: boolean;
  overrideBackgroundColor?: string;
  imageCache: Map<string, HTMLImageElement>;
  animatedImageCache?: Map<string, AnimatedImageRuntime>;
  videoCache?: Map<string, HTMLVideoElement>;
  svgaCache?: Map<string, LoadedSvgaRuntime>;
  selectedLayerId?: string | null;
  showGuides?: boolean;
  gridSize?: number;
  showEmptyTextPlaceholder?: boolean;
}

export function drawCheckerboard(ctx: CanvasRenderingContext2D, w: number, h: number, cell = 16) {
  ctx.save();
  ctx.fillStyle = '#1e293b';
  ctx.fillRect(0, 0, w, h);
  ctx.fillStyle = '#334155';
  for (let y = 0; y < h; y += cell) {
    for (let x = 0; x < w; x += cell) {
      if ((Math.floor(x / cell) + Math.floor(y / cell)) % 2 === 0) {
        ctx.fillRect(x, y, cell, cell);
      }
    }
  }
  ctx.restore();
}

let sharedScratchCanvas: HTMLCanvasElement | null = null;

function getLayerScratchCanvas(
  rawW: number,
  rawH: number
): { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D; w: number; h: number } | null {
  if (typeof document === 'undefined') return null;
  const maxDim = 2048;
  const scale = Math.min(1, maxDim / Math.max(1, rawW, rawH));
  const w = Math.max(4, Math.ceil(rawW * scale));
  const h = Math.max(4, Math.ceil(rawH * scale));
  if (!sharedScratchCanvas) {
    sharedScratchCanvas = document.createElement('canvas');
  }
  if (sharedScratchCanvas.width !== w) sharedScratchCanvas.width = w;
  if (sharedScratchCanvas.height !== h) sharedScratchCanvas.height = h;
  const ctx = sharedScratchCanvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;
  return { canvas: sharedScratchCanvas, ctx, w, h };
}

function parseHexRgb(hex: string): [number, number, number] {
  const clean = (hex || '#000000').replace('#', '').trim();
  if (clean.length === 3) {
    const r = parseInt(clean[0] + clean[0], 16) || 0;
    const g = parseInt(clean[1] + clean[1], 16) || 0;
    const b = parseInt(clean[2] + clean[2], 16) || 0;
    return [r, g, b];
  }
  const num = parseInt(clean.slice(0, 6), 16);
  if (Number.isNaN(num)) return [0, 0, 0];
  return [(num >> 16) & 255, (num >> 8) & 255, num & 255];
}

function applyChromaKeyToCanvas(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  ck: LayerChromaKey
): void {
  try {
    const imgData = ctx.getImageData(0, 0, w, h);
    const data = imgData.data;
    const [tr, tg, tb] = parseHexRgb(ck.color);
    // Max Euclidean RGB distance is ~441.67
    const maxDist = 441.67;
    const tol = Math.max(0.01, Math.min(100, ck.tolerance)) / 100 * maxDist * 0.72;
    const feather = Math.max(0.01, Math.min(100, ck.smoothness)) / 100 * maxDist * 0.45;
    const upper = tol + feather;

    for (let i = 0; i < data.length; i += 4) {
      const a = data[i + 3];
      if (a === 0) continue;
      const dr = data[i] - tr;
      const dg = data[i + 1] - tg;
      const db = data[i + 2] - tb;
      const dist = Math.sqrt(dr * dr + dg * dg + db * db);
      if (dist <= tol) {
        data[i + 3] = 0;
      } else if (dist < upper) {
        const t = (dist - tol) / Math.max(0.001, feather);
        const smooth = t * t * (3 - 2 * t);
        data[i + 3] = Math.round(a * smooth);
      }
    }
    ctx.putImageData(imgData, 0, 0);
  } catch {
    // Ignore tainted canvas errors from cross-origin media
  }
}

function applyEdgeFadeToCanvas(
  ctx: CanvasRenderingContext2D,
  rx: number,
  ry: number,
  rw: number,
  rh: number,
  ef: LayerEdgeFade
): void {
  const smooth = ef.smoothness ?? 70;
  ctx.save();
  ctx.globalCompositeOperation = 'destination-in';

  const topPx = Math.max(0, (Math.min(50, ef.top) / 100) * rh);
  const bottomPx = Math.max(0, (Math.min(50, ef.bottom) / 100) * rh);
  const leftPx = Math.max(0, (Math.min(50, ef.left) / 100) * rw);
  const rightPx = Math.max(0, (Math.min(50, ef.right) / 100) * rw);

  if (topPx > 0.5 || bottomPx > 0.5) {
    const g = ctx.createLinearGradient(0, ry, 0, ry + rh);
    if (topPx > 0.5) {
      const stopEnd = Math.min(0.495, topPx / rh);
      const innerSteps = 5;
      for (let i = 0; i <= innerSteps; i++) {
        const lt = i / innerSteps;
        const sm = lt * lt * (3 - 2 * lt);
        const eased = lt * (1 - smooth / 100) + sm * (smooth / 100);
        g.addColorStop(lt * stopEnd, `rgba(0,0,0,${eased.toFixed(4)})`);
      }
    } else {
      g.addColorStop(0, 'rgba(0,0,0,1)');
    }
    if (bottomPx > 0.5) {
      const stopStart = Math.max(0.505, 1 - bottomPx / rh);
      const innerSteps = 5;
      for (let i = 0; i <= innerSteps; i++) {
        const lt = i / innerSteps;
        const inv = 1 - lt;
        const sm = inv * inv * (3 - 2 * inv);
        const eased = inv * (1 - smooth / 100) + sm * (smooth / 100);
        g.addColorStop(stopStart + lt * (1 - stopStart), `rgba(0,0,0,${eased.toFixed(4)})`);
      }
    } else {
      g.addColorStop(1, 'rgba(0,0,0,1)');
    }
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, ctx.canvas.width, ctx.canvas.height);
  }

  if (leftPx > 0.5 || rightPx > 0.5) {
    const g = ctx.createLinearGradient(rx, 0, rx + rw, 0);
    if (leftPx > 0.5) {
      const stopEnd = Math.min(0.495, leftPx / rw);
      const innerSteps = 5;
      for (let i = 0; i <= innerSteps; i++) {
        const lt = i / innerSteps;
        const sm = lt * lt * (3 - 2 * lt);
        const eased = lt * (1 - smooth / 100) + sm * (smooth / 100);
        g.addColorStop(lt * stopEnd, `rgba(0,0,0,${eased.toFixed(4)})`);
      }
    } else {
      g.addColorStop(0, 'rgba(0,0,0,1)');
    }
    if (rightPx > 0.5) {
      const stopStart = Math.max(0.505, 1 - rightPx / rw);
      const innerSteps = 5;
      for (let i = 0; i <= innerSteps; i++) {
        const lt = i / innerSteps;
        const inv = 1 - lt;
        const sm = inv * inv * (3 - 2 * inv);
        const eased = inv * (1 - smooth / 100) + sm * (smooth / 100);
        g.addColorStop(stopStart + lt * (1 - stopStart), `rgba(0,0,0,${eased.toFixed(4)})`);
      }
    } else {
      g.addColorStop(1, 'rgba(0,0,0,1)');
    }
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, ctx.canvas.width, ctx.canvas.height);
  }

  ctx.restore();
}

function drawRichTextLayer(
  ctx: CanvasRenderingContext2D,
  layer: StudioLayer,
  timeMs: number,
  durationMs: number,
  showEmptyPlaceholder = false
): void {
  const rawText = layer.text || '';
  if (!rawText.trim()) {
    if (!showEmptyPlaceholder) return;
    ctx.save();
    ctx.strokeStyle = 'rgba(251, 191, 36, 0.75)';
    ctx.lineWidth = 2;
    ctx.setLineDash([6, 4]);
    ctx.strokeRect(-layer.width / 2, -layer.height / 2, layer.width, layer.height);
    ctx.setLineDash([]);
    ctx.fillStyle = 'rgba(251, 191, 36, 0.85)';
    ctx.font = `600 ${Math.max(14, Math.min(24, Math.round(layer.height * 0.34)))}px Outfit, sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('Type name...', 0, 0);
    ctx.restore();
    return;
  }
  const fontSize = Math.max(8, layer.fontSize || 36);
  const weight = layer.fontWeight || 700;
  const style = layer.fontStyle === 'italic' ? 'italic' : 'normal';
  const family = layer.fontFamily || 'Outfit, sans-serif';
  const align = layer.textAlign || 'center';
  const lineH = fontSize * Math.max(0.8, Math.min(2.5, layer.lineHeight || 1.2));
  const displayText = layer.textTransform === 'uppercase' ? rawText.toUpperCase() : rawText;
  const effect = layer.textEffect || 'none';
  const fxSpeed = Math.max(0.2, Math.min(4, layer.textEffectSpeed || 1));
  const fxAmt = Math.max(0.1, Math.min(1, (layer.textEffectIntensity ?? 75) / 100));
  const cycleMs = Math.max(400, durationMs || 3000);
  const p = ((Math.max(0, timeMs) * fxSpeed) % cycleMs) / cycleMs;
  const phaseRad = p * Math.PI * 2;

  ctx.save();
  ctx.font = `${style} ${weight} ${fontSize}px ${family}`;
  ctx.textAlign = align;
  ctx.textBaseline = 'middle';
  ctx.lineJoin = 'round';
  ctx.miterLimit = 2;
  if ('letterSpacing' in ctx) {
    (ctx as CanvasRenderingContext2D & { letterSpacing?: string }).letterSpacing = `${layer.letterSpacing || 0}px`;
  }

  // Whole-text motion effects
  let tx = 0;
  let ty = 0;
  let sx = 1;
  let sy = 1;
  let extraShadowBoost = 0;
  let alphaMul = 1;

  if (effect === 'float') {
    ty = Math.sin(phaseRad) * fontSize * 0.22 * fxAmt;
  } else if (effect === 'pulse') {
    const s = 1 + Math.sin(phaseRad) * 0.14 * fxAmt;
    sx = s;
    sy = s;
  } else if (effect === 'shake') {
    tx = Math.sin(phaseRad * 11) * fontSize * 0.08 * fxAmt;
    ty = Math.cos(phaseRad * 13) * fontSize * 0.05 * fxAmt;
  } else if (effect === 'glow-pulse') {
    extraShadowBoost = (0.5 + 0.5 * Math.sin(phaseRad)) * 28 * fxAmt;
  } else if (effect === 'neon-flicker') {
    const flick = Math.sin(phaseRad * 7) * Math.cos(phaseRad * 13);
    alphaMul = flick < -0.78 ? 0.45 : 1;
    extraShadowBoost = flick < -0.78 ? 0 : 18 * fxAmt;
  } else if (effect === 'slide-in') {
    const e = p < 0.35 ? 1 - Math.pow(1 - p / 0.35, 3) : p > 0.85 ? 1 - (p - 0.85) / 0.15 : 1;
    tx = (1 - e) * -Math.max(120, layer.width * 0.65) * fxAmt;
    alphaMul = Math.min(1, e * 1.4);
  } else if (effect === 'zoom-pop') {
    const s =
      p < 0.25
        ? 0.2 + applyEasing(p / 0.25, 'bounce') * 0.9
        : p < 0.4
          ? 1.1 - ((p - 0.25) / 0.15) * 0.1
          : 1;
    sx = 1 + (s - 1) * fxAmt;
    sy = 1 + (s - 1) * fxAmt;
  }

  ctx.translate(tx, ty);
  ctx.scale(sx, sy);
  ctx.globalAlpha *= alphaMul;

  const lines = displayText.split('\n');
  const maxLineW = Math.max(
    40,
    ...lines.map((line) => ctx.measureText(line || ' ').width)
  );
  const totalH = Math.max(lineH, lines.length * lineH);
  const startY = -((lines.length - 1) * lineH) / 2;

  // Optional rounded background plate behind text
  if ((layer.textBgOpacity || 0) > 0.01 && layer.textBgColor) {
    const pad = Math.max(0, layer.textBgPadding ?? 14);
    const rad = Math.max(0, layer.textBgRadius ?? 14);
    const bx =
      align === 'left'
        ? -pad
        : align === 'right'
          ? -maxLineW - pad
          : -maxLineW / 2 - pad;
    const by = -totalH / 2 - pad * 0.6;
    const bw = maxLineW + pad * 2;
    const bh = totalH + pad * 1.2;
    ctx.save();
    ctx.globalAlpha *= Math.max(0, Math.min(1, layer.textBgOpacity || 0));
    ctx.fillStyle = layer.textBgColor;
    ctx.beginPath();
    ctx.roundRect(bx, by, bw, bh, Math.min(rad, bh / 2));
    ctx.fill();
    ctx.restore();
  }

  // Build fill style (Solid, Linear Gradient, Shimmer sweep, or Rainbow flow)
  const buildFillStyle = (lineWidth: number): string | CanvasGradient => {
    if (effect === 'rainbow') {
      const grad = ctx.createLinearGradient(-lineWidth / 2, 0, lineWidth / 2, 0);
      const shift = p * 360;
      for (let i = 0; i <= 4; i++) {
        grad.addColorStop(i / 4, `hsl(${(shift + i * 90) % 360}, 95%, 64%)`);
      }
      return grad;
    }
    if (effect === 'shimmer') {
      const sweepX = -lineWidth * 0.8 + p * lineWidth * 1.6;
      const grad = ctx.createLinearGradient(sweepX - lineWidth * 0.35, -fontSize / 2, sweepX + lineWidth * 0.35, fontSize / 2);
      const base = layer.fillColor || '#fef08a';
      const end = layer.fillGradientEnd || '#d97706';
      grad.addColorStop(0, end);
      grad.addColorStop(0.35, base);
      grad.addColorStop(0.5, '#ffffff');
      grad.addColorStop(0.65, base);
      grad.addColorStop(1, end);
      return grad;
    }
    if (layer.textFillMode === 'gradient' && layer.fillGradientEnd) {
      const ang = ((layer.textGradientAngle ?? 90) * Math.PI) / 180;
      const span = Math.max(lineWidth, fontSize) * 0.6;
      const grad = ctx.createLinearGradient(
        -Math.cos(ang) * span,
        -Math.sin(ang) * span,
        Math.cos(ang) * span,
        Math.sin(ang) * span
      );
      grad.addColorStop(0, layer.fillColor || '#ffffff');
      grad.addColorStop(1, layer.fillGradientEnd);
      return grad;
    }
    return layer.fillColor || '#ffffff';
  };

  const applyShadow = () => {
    const blur = Math.max(0, (layer.shadowBlur || 0) + extraShadowBoost);
    if (blur > 0 || layer.textShadowOffsetX || layer.textShadowOffsetY) {
      ctx.shadowColor = layer.shadowColor || layer.fillColor || '#38bdf8';
      ctx.shadowBlur = blur;
      ctx.shadowOffsetX = layer.textShadowOffsetX || 0;
      ctx.shadowOffsetY = layer.textShadowOffsetY || 0;
    }
  };

  const strokeW = Math.max(0, layer.strokeWidth || 0);
  const perCharEffect = effect === 'wave' || effect === 'bounce';
  const typewriterRatio = effect === 'typewriter' ? Math.min(1, p / 0.75) : 1;
  const totalChars = Math.max(1, displayText.replace(/\n/g, '').length);
  let visibleCharsLeft = effect === 'typewriter' ? Math.max(1, Math.ceil(totalChars * typewriterRatio)) : Infinity;

  lines.forEach((rawLine, idx) => {
    const ly = startY + idx * lineH;
    const line =
      effect === 'typewriter'
        ? rawLine.slice(0, Math.max(0, visibleCharsLeft))
        : rawLine;
    if (effect === 'typewriter') {
      visibleCharsLeft = Math.max(0, visibleCharsLeft - rawLine.length);
    }
    if (!line) return;

    if (perCharEffect) {
      const chars = Array.from(line);
      const widths = chars.map((ch) => ctx.measureText(ch).width);
      const totalLineW = widths.reduce((sum, w) => sum + w, 0);
      let cursorX =
        align === 'left' ? 0 : align === 'right' ? -totalLineW : -totalLineW / 2;
      const savedAlign = ctx.textAlign;
      ctx.textAlign = 'left';

      chars.forEach((ch, ci) => {
        const cw = widths[ci];
        let dy = 0;
        let cyScale = 1;
        if (effect === 'wave') {
          dy = Math.sin(phaseRad + ci * 0.55 + idx * 0.4) * fontSize * 0.24 * fxAmt;
        } else if (effect === 'bounce') {
          const b = Math.abs(Math.sin(phaseRad + ci * 0.45));
          dy = -b * fontSize * 0.28 * fxAmt;
          cyScale = 1 + (b - 0.3) * 0.14 * fxAmt;
        }
        ctx.save();
        ctx.translate(cursorX + cw / 2, ly + dy);
        ctx.scale(1, cyScale);
        if (strokeW > 0 && layer.strokeColor) {
          ctx.save();
          applyShadow();
          ctx.strokeStyle = layer.strokeColor;
          ctx.lineWidth = strokeW * 2;
          ctx.strokeText(ch, -cw / 2, 0);
          ctx.restore();
        }
        ctx.save();
        if (strokeW <= 0) applyShadow();
        ctx.fillStyle = buildFillStyle(totalLineW);
        ctx.fillText(ch, -cw / 2, 0);
        ctx.restore();
        ctx.restore();
        cursorX += cw;
      });
      ctx.textAlign = savedAlign;
      return;
    }

    const fillStyle = buildFillStyle(maxLineW);
    if (strokeW > 0 && layer.strokeColor) {
      ctx.save();
      applyShadow();
      ctx.strokeStyle = layer.strokeColor;
      ctx.lineWidth = strokeW * 2;
      ctx.strokeText(line, 0, ly);
      ctx.restore();
    }
    ctx.save();
    if (strokeW <= 0) applyShadow();
    ctx.fillStyle = fillStyle;
    ctx.fillText(line, 0, ly);
    ctx.restore();
  });

  ctx.restore();
}

function drawLayerContent(
  ctx: CanvasRenderingContext2D,
  layer: StudioLayer,
  options: RenderFrameOptions,
  timeMs: number,
  durationMs: number
): void {
  if (layer.kind === 'shape') {
    drawShape(ctx, layer);
  } else if (layer.kind === 'text') {
    drawRichTextLayer(ctx, layer, timeMs, durationMs, Boolean(options.showEmptyTextPlaceholder));
  } else if (layer.kind === 'svga') {
    const key = layer.assetId || layer.id;
    const runtime = options.svgaCache?.get(key);
    if (runtime) {
      drawSvgaRuntimeFrame(ctx, runtime, timeMs, layer.width, layer.height);
    }
  } else if (layer.kind === 'image' || layer.kind === 'svg') {
    const key = layer.assetId || layer.id;
    const anim = options.animatedImageCache?.get(key);
    if (anim) {
      const frame = getAnimatedImageFrameAt(anim, timeMs);
      if (frame) {
        ctx.drawImage(frame, -layer.width / 2, -layer.height / 2, layer.width, layer.height);
        return;
      }
    }
    const img = options.imageCache.get(key);
    if (img && img.complete && img.naturalWidth > 0) {
      ctx.drawImage(img, -layer.width / 2, -layer.height / 2, layer.width, layer.height);
    }
  } else if (layer.kind === 'video') {
    const key = layer.assetId || layer.id;
    const vid = options.videoCache?.get(key);
    if (vid && vid.readyState >= 2) {
      ctx.drawImage(vid, -layer.width / 2, -layer.height / 2, layer.width, layer.height);
    }
  }
}

export function renderProjectFrame(
  ctx: CanvasRenderingContext2D,
  project: StudioProject,
  timeMs: number,
  options: RenderFrameOptions
): void {
  const { width, height, durationMs } = project.canvas;
  ctx.clearRect(0, 0, width, height);

  if (options.includeCheckerboard && (options.forceTransparent ?? project.canvas.transparent)) {
    drawCheckerboard(ctx, width, height, 18);
  } else if (!(options.forceTransparent ?? project.canvas.transparent)) {
    ctx.fillStyle = options.overrideBackgroundColor || project.canvas.backgroundColor || '#0f172a';
    ctx.fillRect(0, 0, width, height);
  }

  // Optional editor grid
  if (options.showGuides && options.gridSize && options.gridSize >= 8) {
    ctx.save();
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.14)';
    ctx.lineWidth = 1;
    for (let x = options.gridSize; x < width; x += options.gridSize) {
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, height);
      ctx.stroke();
    }
    for (let y = options.gridSize; y < height; y += options.gridSize) {
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(width, y);
      ctx.stroke();
    }
    ctx.strokeStyle = 'rgba(56, 189, 248, 0.25)';
    ctx.beginPath();
    ctx.moveTo(width / 2, 0);
    ctx.lineTo(width / 2, height);
    ctx.moveTo(0, height / 2);
    ctx.lineTo(width, height / 2);
    ctx.stroke();
    ctx.restore();
  }

  // Global behind effects
  for (const fx of project.globalEffects) {
    if (fx.enabled && fx.placement === 'behind') {
      renderEffectToCanvas(ctx, fx, width / 2, height / 2, width, height, timeMs);
    }
  }

  // Layers (bottom to top)
  for (const layer of project.layers) {
    if (!layer.visible) continue;
    const tf = interpolateLayerTransform(layer, timeMs, durationMs);

    // Layer behind effects
    for (const fx of layer.effects || []) {
      if (fx.enabled && fx.placement === 'behind' && !['float', 'transform', 'fade', 'motion3d'].includes(fx.type)) {
        renderEffectToCanvas(
          ctx,
          fx,
          tf.x,
          tf.y,
          layer.width * Math.abs(tf.scaleX),
          layer.height * Math.abs(tf.scaleY),
          timeMs
        );
      }
    }

    ctx.save();
    ctx.globalAlpha = tf.opacity;
    ctx.globalCompositeOperation = layer.blendMode || 'source-over';
    ctx.translate(tf.x, tf.y);
    ctx.rotate((tf.rotation * Math.PI) / 180);
    ctx.scale(tf.scaleX, tf.scaleY);

    // Apply layer crop, optional chroma-key background removal, and smooth edge fade
    const c = layer.crop || { top: 0, right: 0, bottom: 0, left: 0 };
    const ef = layer.edgeFade;
    const ck = layer.chromaKey;
    const hasCrop = c.top > 0 || c.right > 0 || c.bottom > 0 || c.left > 0;
    const hasEdgeFade = Boolean(ef && (ef.top > 0 || ef.right > 0 || ef.bottom > 0 || ef.left > 0));
    const hasChromaKey = Boolean(ck && ck.enabled);

    if (hasEdgeFade || hasChromaKey) {
      const scratch = getLayerScratchCanvas(layer.width, layer.height);
      if (scratch) {
        const { canvas: sCanvas, ctx: sCtx, w: sw, h: sh } = scratch;
        sCtx.save();
        sCtx.setTransform(1, 0, 0, 1, 0, 0);
        sCtx.clearRect(0, 0, sw, sh);
        const sxScale = sw / Math.max(1, layer.width);
        const syScale = sh / Math.max(1, layer.height);
        sCtx.translate(sw / 2, sh / 2);
        sCtx.scale(sxScale, syScale);

        const rx = -layer.width / 2 + (layer.width * c.left) / 100;
        const ry = -layer.height / 2 + (layer.height * c.top) / 100;
        const rw = Math.max(4, layer.width * (1 - (c.left + c.right) / 100));
        const rh = Math.max(4, layer.height * (1 - (c.top + c.bottom) / 100));

        if (hasCrop) {
          sCtx.beginPath();
          sCtx.rect(rx, ry, rw, rh);
          sCtx.clip();
        }
        drawLayerContent(sCtx, layer, options, timeMs, durationMs);
        sCtx.restore();

        if (hasChromaKey && ck) {
          applyChromaKeyToCanvas(sCtx, sw, sh, ck);
        }
        if (hasEdgeFade && ef) {
          applyEdgeFadeToCanvas(
            sCtx,
            (c.left / 100) * sw,
            (c.top / 100) * sh,
            Math.max(4, (rw / Math.max(1, layer.width)) * sw),
            Math.max(4, (rh / Math.max(1, layer.height)) * sh),
            ef
          );
        }

        ctx.drawImage(sCanvas, 0, 0, sw, sh, -layer.width / 2, -layer.height / 2, layer.width, layer.height);
        ctx.restore();
      } else {
        if (hasCrop) {
          const cx = -layer.width / 2 + (layer.width * c.left) / 100;
          const cy = -layer.height / 2 + (layer.height * c.top) / 100;
          const cw = Math.max(4, layer.width * (1 - (c.left + c.right) / 100));
          const ch = Math.max(4, layer.height * (1 - (c.top + c.bottom) / 100));
          ctx.beginPath();
          ctx.rect(cx, cy, cw, ch);
          ctx.clip();
        }
        drawLayerContent(ctx, layer, options, timeMs, durationMs);
        ctx.restore();
      }
    } else {
      if (hasCrop) {
        const cx = -layer.width / 2 + (layer.width * c.left) / 100;
        const cy = -layer.height / 2 + (layer.height * c.top) / 100;
        const cw = Math.max(4, layer.width * (1 - (c.left + c.right) / 100));
        const ch = Math.max(4, layer.height * (1 - (c.top + c.bottom) / 100));
        ctx.beginPath();
        ctx.rect(cx, cy, cw, ch);
        ctx.clip();
      }
      drawLayerContent(ctx, layer, options, timeMs, durationMs);
      ctx.restore();
    }

    // Layer front effects
    for (const fx of layer.effects || []) {
      if (fx.enabled && fx.placement !== 'behind' && !['float', 'transform', 'fade', 'motion3d'].includes(fx.type)) {
        renderEffectToCanvas(
          ctx,
          fx,
          tf.x,
          tf.y,
          layer.width * Math.abs(tf.scaleX),
          layer.height * Math.abs(tf.scaleY),
          timeMs
        );
      }
    }

    // Selection bounding box (editor preview only — NEVER in exports!)
    if (options.selectedLayerId && options.selectedLayerId === layer.id) {
      ctx.save();
      ctx.translate(tf.x, tf.y);
      ctx.rotate((tf.rotation * Math.PI) / 180);
      const sw = layer.width * Math.abs(tf.scaleX);
      const sh = layer.height * Math.abs(tf.scaleY);
      ctx.strokeStyle = '#38bdf8';
      ctx.lineWidth = 2;
      ctx.setLineDash([6, 4]);
      ctx.strokeRect(-sw / 2, -sh / 2, sw, sh);
      ctx.setLineDash([]);
      ctx.fillStyle = '#0ea5e9';
      const corners = [
        [-sw / 2, -sh / 2],
        [sw / 2, -sh / 2],
        [sw / 2, sh / 2],
        [-sw / 2, sh / 2],
      ];
      for (const [hx, hy] of corners) {
        ctx.fillRect(hx - 5, hy - 5, 10, 10);
      }
      // Rotation handle stem
      ctx.beginPath();
      ctx.moveTo(0, -sh / 2);
      ctx.lineTo(0, -sh / 2 - 24);
      ctx.strokeStyle = '#38bdf8';
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(0, -sh / 2 - 24, 6, 0, Math.PI * 2);
      ctx.fillStyle = '#ffffff';
      ctx.fill();
      ctx.stroke();
      ctx.restore();
    }
  }

  // Global front effects
  for (const fx of project.globalEffects) {
    if (fx.enabled && fx.placement !== 'behind') {
      renderEffectToCanvas(ctx, fx, width / 2, height / 2, width, height, timeMs);
    }
  }
}

function escapeXml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function shapeToSvgMarkup(layer: StudioLayer, gradId: string): string {
  const hw = layer.width / 2;
  const hh = layer.height / 2;
  const r = Math.min(hw, hh);
  const stroke =
    layer.strokeColor && (layer.strokeWidth || 0) > 0
      ? `stroke="${escapeXml(layer.strokeColor)}" stroke-width="${layer.strokeWidth}"`
      : '';
  const kind = layer.shapeKind || 'circle';

  if (kind === 'circle') {
    return `<ellipse cx="0" cy="0" rx="${hw}" ry="${hh}" fill="url(#${gradId})" ${stroke} />`;
  }
  if (kind === 'ring') {
    const t = Math.max(8, Math.min(28, r * 0.12));
    return `<circle cx="0" cy="0" r="${(r - t / 2).toFixed(2)}" fill="none" stroke="url(#${gradId})" stroke-width="${t.toFixed(2)}" />`;
  }
  if (kind === 'rect' || kind === 'ribbon') {
    const cr = Math.min(r, layer.cornerRadius ?? (kind === 'ribbon' ? layer.height * 0.35 : 18));
    return `<rect x="${-hw}" y="${-hh}" width="${layer.width}" height="${layer.height}" rx="${cr}" fill="url(#${gradId})" ${stroke} />`;
  }
  if (kind === 'diamond') {
    return `<polygon points="0,${-hh} ${hw},0 0,${hh} ${-hw},0" fill="url(#${gradId})" ${stroke} />`;
  }
  if (kind === 'star') {
    const pts: string[] = [];
    for (let i = 0; i < 10; i++) {
      const rad = i % 2 === 0 ? r : r * 0.46;
      const a = (i * Math.PI) / 5 - Math.PI / 2;
      pts.push(`${(Math.cos(a) * rad).toFixed(2)},${(Math.sin(a) * rad).toFixed(2)}`);
    }
    return `<polygon points="${pts.join(' ')}" fill="url(#${gradId})" ${stroke} />`;
  }
  if (kind === 'heart') {
    const d = `M 0 ${(r * 0.82).toFixed(2)} C ${(-r * 1.2).toFixed(2)} ${(r * 0.1).toFixed(2)}, ${(-r * 1.05).toFixed(2)} ${(-r * 0.95).toFixed(2)}, 0 ${(-r * 0.32).toFixed(2)} C ${(r * 1.05).toFixed(2)} ${(-r * 0.95).toFixed(2)}, ${(r * 1.2).toFixed(2)} ${(r * 0.1).toFixed(2)}, 0 ${(r * 0.82).toFixed(2)} Z`;
    return `<path d="${d}" fill="url(#${gradId})" ${stroke} />`;
  }
  // shield
  const d = `M 0 ${-hh} Q ${(hw * 0.9).toFixed(2)} ${(-hh * 0.88).toFixed(2)} ${hw} ${(-hh * 0.45).toFixed(2)} L ${(hw * 0.84).toFixed(2)} ${(hh * 0.25).toFixed(2)} Q ${(hw * 0.48).toFixed(2)} ${(hh * 0.78).toFixed(2)} 0 ${hh} Q ${(-hw * 0.48).toFixed(2)} ${(hh * 0.78).toFixed(2)} ${(-hw * 0.84).toFixed(2)} ${(hh * 0.25).toFixed(2)} L ${-hw} ${(-hh * 0.45).toFixed(2)} Q ${(-hw * 0.9).toFixed(2)} ${(-hh * 0.88).toFixed(2)} 0 ${-hh} Z`;
  return `<path d="${d}" fill="url(#${gradId})" ${stroke} />`;
}

export async function exportProjectToSvgString(
  project: StudioProject,
  assetBlobLookup: (assetId: string) => Promise<Blob | null>,
  opts?: { width?: number; height?: number; transparent?: boolean; backgroundColor?: string; includeAnimation?: boolean }
): Promise<string> {
  const w = opts?.width || project.canvas.width;
  const h = opts?.height || project.canvas.height;
  const transparent = opts?.transparent ?? project.canvas.transparent;
  const bg = opts?.backgroundColor || project.canvas.backgroundColor || '#0f172a';
  const durSec = Math.max(0.2, project.canvas.durationMs / 1000);
  const repeat = project.canvas.loop ? 'indefinite' : '1';

  const defs: string[] = [];
  const body: string[] = [];

  if (!transparent) {
    body.push(`<rect x="0" y="0" width="${project.canvas.width}" height="${project.canvas.height}" fill="${escapeXml(bg)}" />`);
  }

  for (let i = 0; i < project.layers.length; i++) {
    const layer = project.layers[i];
    if (!layer.visible) continue;
    const gradId = `lg_${i}`;
    let inner = '';

    if (layer.kind === 'shape') {
      defs.push(
        `<linearGradient id="${gradId}" x1="0%" y1="0%" x2="100%" y2="100%"><stop offset="0%" stop-color="${escapeXml(layer.fillColor || '#38bdf8')}" /><stop offset="100%" stop-color="${escapeXml(layer.fillGradientEnd || layer.fillColor || '#6366f1')}" /></linearGradient>`
      );
      inner = shapeToSvgMarkup(layer, gradId);
    } else if (layer.kind === 'text') {
      const lines = (layer.textTransform === 'uppercase' ? (layer.text || '').toUpperCase() : layer.text || '').split('\n');
      const fontSize = layer.fontSize || 36;
      const lineH = fontSize * Math.max(0.8, Math.min(2.5, layer.lineHeight || 1.2));
      const startY = -((lines.length - 1) * lineH) / 2;
      const anchor = layer.textAlign === 'left' ? 'start' : layer.textAlign === 'right' ? 'end' : 'middle';
      let fillAttr = escapeXml(layer.fillColor || '#ffffff');
      if (layer.textFillMode === 'gradient' && layer.fillGradientEnd) {
        defs.push(
          `<linearGradient id="${gradId}" x1="0%" y1="0%" x2="100%" y2="100%"><stop offset="0%" stop-color="${escapeXml(layer.fillColor || '#ffffff')}" /><stop offset="100%" stop-color="${escapeXml(layer.fillGradientEnd)}" /></linearGradient>`
        );
        fillAttr = `url(#${gradId})`;
      }
      const strokeAttr =
        layer.strokeColor && (layer.strokeWidth || 0) > 0
          ? `stroke="${escapeXml(layer.strokeColor)}" stroke-width="${(layer.strokeWidth || 0) * 2}" paint-order="stroke"`
          : '';
      const styleAttr = layer.fontStyle === 'italic' ? 'font-style="italic"' : '';
      inner = lines
        .map(
          (line, idx) =>
            `<text x="0" y="${(startY + idx * lineH).toFixed(2)}" text-anchor="${anchor}" dominant-baseline="central" fill="${fillAttr}" ${strokeAttr} ${styleAttr} font-family="${escapeXml(layer.fontFamily || 'Outfit, sans-serif')}" font-weight="${layer.fontWeight || 700}" font-size="${fontSize}" letter-spacing="${layer.letterSpacing || 0}">${escapeXml(line)}</text>`
        )
        .join('');
    } else if ((layer.kind === 'image' || layer.kind === 'svg') && layer.assetId) {
      const blob = await assetBlobLookup(layer.assetId);
      if (blob) {
        const dataUrl = await blobToDataUrl(blob);
        inner = `<image href="${dataUrl}" x="${-layer.width / 2}" y="${-layer.height / 2}" width="${layer.width}" height="${layer.height}" preserveAspectRatio="none" />`;
      }
    }

    if (!inner) continue;

    let animTags = '';
    if (opts?.includeAnimation !== false && layer.keyframes.length >= 2) {
      const sorted = [...layer.keyframes].sort((a, b) => a.timeMs - b.timeMs);
      const total = Math.max(1, project.canvas.durationMs);
      const kt = sorted.map((k) => (k.timeMs / total).toFixed(3)).join(';');
      const rotVals = sorted.map((k) => k.rotation.toFixed(1)).join(';');
      const transVals = sorted.map((k) => `${k.x.toFixed(1)} ${k.y.toFixed(1)}`).join(';');
      const scaleVals = sorted.map((k) => `${k.scaleX.toFixed(3)} ${k.scaleY.toFixed(3)}`).join(';');
      const opVals = sorted.map((k) => k.opacity.toFixed(3)).join(';');
      animTags = [
        `<animateTransform attributeName="transform" type="translate" values="${transVals}" keyTimes="${kt}" dur="${durSec}s" repeatCount="${repeat}" additive="replace" />`,
        `<animateTransform attributeName="transform" type="rotate" values="${rotVals}" keyTimes="${kt}" dur="${durSec}s" repeatCount="${repeat}" additive="sum" />`,
        `<animateTransform attributeName="transform" type="scale" values="${scaleVals}" keyTimes="${kt}" dur="${durSec}s" repeatCount="${repeat}" additive="sum" />`,
        `<animate attributeName="opacity" values="${opVals}" keyTimes="${kt}" dur="${durSec}s" repeatCount="${repeat}" />`,
      ].join('\n');
    }

    const baseTransform = `translate(${layer.x.toFixed(2)} ${layer.y.toFixed(2)}) rotate(${layer.rotation.toFixed(2)}) scale(${layer.scaleX.toFixed(3)} ${layer.scaleY.toFixed(3)})`;
    body.push(
      `<g id="${escapeXml(layer.id)}" opacity="${layer.opacity.toFixed(3)}" transform="${baseTransform}">\n${animTags}\n${inner}\n</g>`
    );
  }

  return `<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${project.canvas.width} ${project.canvas.height}" fill="none">\n<defs>\n${defs.join('\n')}\n</defs>\n${body.join('\n')}\n</svg>\n`;
}

export function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(reader.error || new Error('Failed to read blob.'));
    reader.readAsDataURL(blob);
  });
}

export async function decodeAudioWaveform(blob: Blob, buckets = 96): Promise<{
  durationMs: number;
  peaks: number[];
}> {
  const arr = await blob.arrayBuffer();
  const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  const ctx = new AudioCtx();
  try {
    const decoded = await ctx.decodeAudioData(arr.slice(0));
    const channel = decoded.getChannelData(0);
    const step = Math.max(1, Math.floor(channel.length / buckets));
    const peaks: number[] = [];
    let maxPeak = 0.001;
    for (let i = 0; i < buckets; i++) {
      const start = i * step;
      const end = Math.min(channel.length, start + step);
      let peak = 0;
      for (let j = start; j < end; j++) {
        const v = Math.abs(channel[j]);
        if (v > peak) peak = v;
      }
      if (peak > maxPeak) maxPeak = peak;
      peaks.push(peak);
    }
    return {
      durationMs: Math.round(decoded.duration * 1000),
      peaks: peaks.map((p) => Number((p / maxPeak).toFixed(3))),
    };
  } finally {
    await ctx.close().catch(() => {});
  }
}

function audioBufferToWavBlob(buffer: AudioBuffer): Blob {
  const numChannels = Math.min(2, buffer.numberOfChannels);
  const sampleRate = buffer.sampleRate;
  const length = buffer.length * numChannels * 2;
  const out = new ArrayBuffer(44 + length);
  const view = new DataView(out);

  const writeStr = (offset: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(offset + i, s.charCodeAt(i));
  };

  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + length, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * numChannels * 2, true);
  view.setUint16(32, numChannels * 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, length, true);

  const channels: Float32Array[] = [];
  for (let c = 0; c < numChannels; c++) channels.push(buffer.getChannelData(c));
  let offset = 44;
  for (let i = 0; i < buffer.length; i++) {
    for (let c = 0; c < numChannels; c++) {
      const s = Math.max(-1, Math.min(1, channels[c][i]));
      view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
      offset += 2;
    }
  }
  return new Blob([out], { type: 'audio/wav' });
}

export async function mixAudioTracksToWav(
  tracks: StudioAudioTrack[],
  durationMs: number,
  getBlob: (assetId: string) => Promise<Blob | null>
): Promise<Blob | null> {
  const active = tracks.filter((t) => !t.muted && t.volume > 0.001);
  if (active.length === 0) return null;

  const sampleRate = 44100;
  const totalSec = Math.max(0.2, durationMs / 1000);
  const offline = new OfflineAudioContext(2, Math.ceil(totalSec * sampleRate), sampleRate);
  let scheduledCount = 0;

  for (const track of active) {
    const blob = await getBlob(track.assetId);
    if (!blob) continue;
    const arr = await blob.arrayBuffer();
    const decoded = await offline.decodeAudioData(arr.slice(0));

    const src = offline.createBufferSource();
    src.buffer = decoded;
    const gain = offline.createGain();
    src.connect(gain);
    gain.connect(offline.destination);

    const startSec = Math.max(0, track.startOffsetMs / 1000);
    const trimStart = Math.max(0, track.trimStartMs / 1000);
    const rawTrimEnd = track.trimEndMs > track.trimStartMs ? track.trimEndMs / 1000 : decoded.duration;
    const clipDur = Math.max(0.05, Math.min(decoded.duration - trimStart, rawTrimEnd - trimStart));
    const maxPlay = Math.max(0.05, totalSec - startSec);
    const playDur = track.loop ? maxPlay : Math.min(clipDur, maxPlay);

    if (track.loop) {
      src.loop = true;
      src.loopStart = trimStart;
      src.loopEnd = Math.min(decoded.duration, trimStart + clipDur);
    }

    const vol = Math.max(0, Math.min(2, track.volume));
    const fadeIn = Math.min(playDur / 2, Math.max(0, track.fadeInMs / 1000));
    const fadeOut = Math.min(playDur / 2, Math.max(0, track.fadeOutMs / 1000));

    if (fadeIn > 0.01) {
      gain.gain.setValueAtTime(0.0001, startSec);
      gain.gain.linearRampToValueAtTime(vol, startSec + fadeIn);
    } else {
      gain.gain.setValueAtTime(vol, startSec);
    }
    if (fadeOut > 0.01) {
      gain.gain.setValueAtTime(vol, Math.max(startSec, startSec + playDur - fadeOut));
      gain.gain.linearRampToValueAtTime(0.0001, startSec + playDur);
    }

    src.start(startSec, trimStart, playDur);
    scheduledCount++;
  }

  if (scheduledCount === 0) return null;
  const rendered = await offline.startRendering();
  return audioBufferToWavBlob(rendered);
}

export async function triggerVerifiedDownload(blob: Blob, filename: string): Promise<void> {
  if (!blob || blob.size === 0) {
    throw new Error('Generated file is empty; download aborted.');
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  window.setTimeout(() => URL.revokeObjectURL(url), 5000);
}

export async function generateProjectThumbnail(
  project: StudioProject,
  imageCache: Map<string, HTMLImageElement>,
  svgaCache?: Map<string, LoadedSvgaRuntime>,
  animatedImageCache?: Map<string, AnimatedImageRuntime>
): Promise<string> {
  const c = document.createElement('canvas');
  const scale = Math.min(1, 240 / Math.max(project.canvas.width, project.canvas.height));
  c.width = Math.max(64, Math.round(project.canvas.width * scale));
  c.height = Math.max(64, Math.round(project.canvas.height * scale));
  const ctx = c.getContext('2d');
  if (!ctx) return '';
  ctx.scale(c.width / project.canvas.width, c.height / project.canvas.height);
  renderProjectFrame(ctx, project, Math.min(400, project.canvas.durationMs * 0.25), {
    includeCheckerboard: true,
    imageCache,
    animatedImageCache,
    svgaCache,
  });
  return c.toDataURL('image/png');
}

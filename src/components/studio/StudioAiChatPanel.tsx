import React, { useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  Bot,
  Eye,
  ImagePlus,
  Loader2,
  Mic,
  Plus,
  Send,
  Sparkles,
  Square,
  Trash2,
  Undo2,
  Volume2,
  X,
} from 'lucide-react';
import { createEffectFromPreset } from '../../services/studioEffectsLibrary';
import { generateStudioId } from '../../services/studioStorage';
import { authFetch } from '../../services/privateAuth';
import type {
  BlendModeKind,
  EasingKind,
  EffectCategoryId,
  LayerChromaKey,
  LayerCrop,
  LayerEdgeFade,
  ShapeKind,
  StudioLayer,
  StudioProject,
} from '../../types/studio';

interface AiOperation {
  op:
    | 'add_layer'
    | 'update_layer'
    | 'delete_layer'
    | 'duplicate_layer'
    | 'reorder_layer'
    | 'add_effect'
    | 'clear_effects'
    | 'set_keyframes';
  targetLayerId?: string;
  targetName?: string;
  targetScope?: 'layer' | 'global';
  zOrder?: 'front' | 'back' | 'up' | 'down';
  layer?: {
    name?: string;
    kind?: 'shape' | 'text';
    shapeKind?: ShapeKind;
    x?: number;
    y?: number;
    width?: number;
    height?: number;
    scaleX?: number;
    scaleY?: number;
    rotation?: number;
    opacity?: number;
    fillColor?: string;
    fillGradientEnd?: string;
    strokeColor?: string;
    strokeWidth?: number;
    cornerRadius?: number;
    text?: string;
    fontSize?: number;
    fontWeight?: number;
    shadowColor?: string;
    shadowBlur?: number;
    blendMode?: BlendModeKind;
    crop?: Partial<LayerCrop>;
    edgeFade?: Partial<LayerEdgeFade>;
    chromaKey?: Partial<LayerChromaKey>;
  };
  effect?: {
    type?: EffectCategoryId;
    name?: string;
    placement?: 'behind' | 'front';
    intensity?: number;
    speed?: number;
    direction?: number;
    size?: number;
    opacity?: number;
    color?: string;
  };
  keyframes?: Array<{
    timeMs: number;
    x?: number;
    y?: number;
    scaleX?: number;
    scaleY?: number;
    rotation?: number;
    opacity?: number;
    easing?: EasingKind;
  }>;
}

interface AiResponsePayload {
  reply: string;
  replaceAllLayers?: boolean;
  canvas?: Partial<StudioProject['canvas']>;
  operations?: AiOperation[];
}

interface AttachedImage {
  id: string;
  mimeType: string;
  data: string;
  previewUrl: string;
  name: string;
  file: File;
}

interface ChatMessage {
  id: string;
  role: 'user' | 'assistant' | 'error';
  text: string;
  summary?: string;
  imagePreviews?: string[];
}

interface StudioAiChatPanelProps {
  project: StudioProject;
  selectedLayerId: string | null;
  onSelectLayer: (id: string | null) => void;
  onUpdateProject: (updater: (prev: StudioProject) => StudioProject, pushUndo?: boolean) => void;
  onUndo: () => void;
  canUndo: boolean;
  onClose?: () => void;
  getCanvasSnapshot?: () => { mimeType: string; data: string } | null;
  onAddImageAsLayer?: (file: File) => void;
}

const QUICK_PROMPTS = [
  'সব গ্যালারি পার্ট সুন্দরভাবে সাজিয়ে ফ্রেম তৈরি করো',
  'কালো ব্যাকগ্রাউন্ড রিমুভ করে স্মুথ এজ করে দাও',
  'সাইজ 1080×1080 করো এবং ট্রান্সপারেন্ট রাখো',
  'আগুন, স্পার্কেল ও গ্লো ইফেক্ট অ্যাড করো',
  'সাইবারপাঙ্ক নিয়ন নীল ও গোলাপি ফ্রেম বানাও',
];

const DEFAULT_CROP: LayerCrop = { top: 0, right: 0, bottom: 0, left: 0 };

function clampNum(v: unknown, min: number, max: number, fallback: number): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) return fallback;
  return Math.min(max, Math.max(min, v));
}

function normalizeOpName(raw: unknown): AiOperation['op'] | null {
  const s = String(raw || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (['add_layer', 'add', 'create', 'create_layer', 'new_layer', 'insert', 'insert_layer', 'badge', 'tag', 'frame', 'text'].includes(s)) return 'add_layer';
  if (['update_layer', 'update', 'edit', 'edit_layer', 'modify', 'modify_layer', 'resize', 'style', 'move', 'transform', 'set'].includes(s)) return 'update_layer';
  if (['delete_layer', 'delete', 'remove', 'remove_layer'].includes(s)) return 'delete_layer';
  if (['duplicate_layer', 'duplicate', 'copy', 'clone'].includes(s)) return 'duplicate_layer';
  if (['reorder_layer', 'reorder', 'z_order', 'layer_order', 'bring_front', 'send_back'].includes(s)) return 'reorder_layer';
  if (['add_effect', 'effect', 'add_fx', 'fx', 'apply_effect'].includes(s)) return 'add_effect';
  if (['clear_effects', 'clear_fx', 'remove_effects'].includes(s)) return 'clear_effects';
  if (['set_keyframes', 'keyframes', 'keyframe', 'animate', 'add_keyframes'].includes(s)) return 'set_keyframes';
  return null;
}

function normalizeShapeKind(raw: unknown): ShapeKind {
  const s = String(raw || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (['rect', 'rectangle', 'box', 'square', 'rounded_rect', 'rounded_rectangle', 'badge', 'tag', 'pill', 'card', 'bar', 'panel'].includes(s)) return 'rect';
  if (['circle', 'ellipse', 'oval', 'dot', 'disc', 'round'].includes(s)) return 'circle';
  if (['ring', 'frame', 'border', 'halo', 'outline', 'hoop', 'donut', 'circle_frame'].includes(s)) return 'ring';
  if (['star', 'spark', 'burst', 'asterisk'].includes(s)) return 'star';
  if (['heart', 'love'].includes(s)) return 'heart';
  if (['diamond', 'rhombus', 'gem', 'crystal'].includes(s)) return 'diamond';
  if (['shield', 'crown', 'emblem', 'crest', 'medal', 'trophy'].includes(s)) return 'shield';
  if (['ribbon', 'banner', 'label', 'sash', 'flag', 'ribbon_banner'].includes(s)) return 'ribbon';
  return 'ring';
}

function normalizeEffectType(raw: unknown): EffectCategoryId | null {
  const s = String(raw || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  const valid: EffectCategoryId[] = [
    'fire', 'lightning', 'glow', 'sparkles', 'smoke', 'rays',
    'hearts', 'stars', 'magic', 'explosion', 'float', 'transform', 'fade', 'motion3d',
  ];
  if (valid.includes(s as EffectCategoryId)) return s as EffectCategoryId;
  if (['flame', 'flames', 'blaze'].includes(s)) return 'fire';
  if (['bolt', 'thunder', 'electric', 'zap'].includes(s)) return 'lightning';
  if (['shine', 'shimmer', 'aura', 'neon', 'halo'].includes(s)) return 'glow';
  if (['sparkle', 'glitter', 'twinkle'].includes(s)) return 'sparkles';
  if (['mist', 'fog', 'cloud'].includes(s)) return 'smoke';
  if (['ray', 'sunburst', 'beam', 'beams', 'godrays'].includes(s)) return 'rays';
  if (['heart', 'love'].includes(s)) return 'hearts';
  if (['star', 'starburst'].includes(s)) return 'stars';
  if (['magic_dust', 'swirl', 'fairy'].includes(s)) return 'magic';
  if (['explode', 'burst', 'confetti', 'boom'].includes(s)) return 'explosion';
  if (['bob', 'hover', 'levitate'].includes(s)) return 'float';
  if (['3d', 'spin', 'flip', 'rotate3d'].includes(s)) return 'motion3d';
  return null;
}

function normalizeColor(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string') return fallback;
  const s = raw.trim().toLowerCase();
  if (!s) return fallback;
  if (s === 'transparent' || s === 'none') return 'transparent';
  if (/^#[0-9a-f]{6}$/.test(s)) return s;
  if (/^#[0-9a-f]{3}$/.test(s)) {
    return `#${s[1]}${s[1]}${s[2]}${s[2]}${s[3]}${s[3]}`;
  }
  const rgbMatch = s.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([\d.]+))?\s*\)/);
  if (rgbMatch) {
    const alpha = rgbMatch[4] !== undefined ? Number(rgbMatch[4]) : 1;
    if (alpha <= 0.01) return 'transparent';
    const hex = (n: string) => Math.max(0, Math.min(255, Math.round(Number(n)))).toString(16).padStart(2, '0');
    return `#${hex(rgbMatch[1])}${hex(rgbMatch[2])}${hex(rgbMatch[3])}`;
  }
  const named: Record<string, string> = {
    gold: '#f59e0b',
    yellow: '#facc15',
    red: '#ef4444',
    white: '#ffffff',
    black: '#000000',
    blue: '#3b82f6',
    cyan: '#06b6d4',
    purple: '#a855f7',
    pink: '#ec4899',
    green: '#22c55e',
    orange: '#f97316',
    silver: '#cbd5e1',
  };
  return named[s] || fallback;
}

function applyAiPlan(
  prev: StudioProject,
  plan: AiResponsePayload,
  selectedLayerId: string | null
): { next: StudioProject; summary: string; lastAddedId: string | null } {
  let canvas = { ...prev.canvas };
  if (plan.canvas) {
    if (typeof plan.canvas.width === 'number') canvas.width = Math.min(4096, Math.max(16, Math.round(plan.canvas.width)));
    if (typeof plan.canvas.height === 'number') canvas.height = Math.min(4096, Math.max(16, Math.round(plan.canvas.height)));
    if (typeof plan.canvas.fps === 'number') canvas.fps = Math.min(60, Math.max(1, Math.round(plan.canvas.fps)));
    if (typeof plan.canvas.durationMs === 'number') canvas.durationMs = Math.min(20000, Math.max(300, Math.round(plan.canvas.durationMs)));
    if (typeof plan.canvas.backgroundColor === 'string' && /^#[0-9a-fA-F]{6}$/.test(plan.canvas.backgroundColor)) {
      canvas.backgroundColor = plan.canvas.backgroundColor;
    }
    if (typeof plan.canvas.transparent === 'boolean') canvas.transparent = plan.canvas.transparent;
    if (typeof plan.canvas.loop === 'boolean') canvas.loop = plan.canvas.loop;
  }

  let layers = plan.replaceAllLayers ? [] : [...prev.layers];
  let globalEffects = plan.replaceAllLayers ? [] : [...prev.globalEffects];

  let added = 0;
  let updated = 0;
  let deleted = 0;
  let duplicated = 0;
  let reordered = 0;
  let effectsAdded = 0;
  let keyframesSet = 0;
  let lastAddedId: string | null = null;

  const findLayerIndex = (id?: string, name?: string): number => {
    if (id) {
      const idx = layers.findIndex((l) => l.id === id);
      if (idx >= 0) return idx;
    }
    if (name) {
      const lower = name.trim().toLowerCase();
      const exact = layers.findIndex((l) => l.name.toLowerCase() === lower);
      if (exact >= 0) return exact;
      const partial = layers.findIndex((l) => l.name.toLowerCase().includes(lower));
      if (partial >= 0) return partial;
    }
    if (selectedLayerId) {
      return layers.findIndex((l) => l.id === selectedLayerId);
    }
    return layers.length > 0 ? layers.length - 1 : -1;
  };

  for (const rawOp of plan.operations || []) {
    const opName = normalizeOpName((rawOp as { op?: unknown }).op);
    if (!opName) continue;
    const op = { ...rawOp, op: opName };
    if (op.op === 'add_layer' && op.layer) {
      const src = op.layer;
      const kind = src.kind === 'text' || (typeof src.text === 'string' && src.text.trim().length > 0 && !src.shapeKind) ? 'text' : 'shape';
      const id = generateStudioId('layer');
      const normalizedShape = kind === 'shape' ? normalizeShapeKind(src.shapeKind) : undefined;
      const layerW = typeof src.width === 'number' && src.width > 0 ? Math.max(12, src.width) : Math.round(canvas.width * (kind === 'text' ? 0.7 : 0.6));
      const layerH = typeof src.height === 'number' && src.height > 0 ? Math.max(12, src.height) : kind === 'text' ? 76 : Math.round(canvas.height * 0.6);
      // Guard against models sending top-left (0, 0) or omitting (x, y) on a text label right after adding a badge/ribbon
      const prevAddedLayer =
        kind === 'text' && lastAddedId ? layers.find((l) => l.id === lastAddedId) : undefined;
      const defaultX = prevAddedLayer && prevAddedLayer.kind === 'shape' ? prevAddedLayer.x : canvas.width / 2;
      const defaultY = prevAddedLayer && prevAddedLayer.kind === 'shape' ? prevAddedLayer.y : canvas.height / 2;
      const rawX = typeof src.x === 'number' && Number.isFinite(src.x) ? src.x : defaultX;
      const rawY = typeof src.y === 'number' && Number.isFinite(src.y) ? src.y : defaultY;
      const looksTopLeftFull = rawX === 0 && rawY === 0 && (layerW >= canvas.width * 0.4 || layerH >= canvas.height * 0.4);
      const safeX = looksTopLeftFull ? defaultX : rawX;
      const safeY = looksTopLeftFull ? defaultY : rawY;
      const fillColor = normalizeColor(src.fillColor, kind === 'text' ? '#ffffff' : '#38bdf8');
      const fillGradientEnd =
        fillColor === 'transparent'
          ? 'transparent'
          : normalizeColor(src.fillGradientEnd, fillColor);
      const newLayer: StudioLayer = {
        id,
        name: src.name || (kind === 'text' ? (src.text || 'AI Text') : `AI ${normalizedShape || 'Ring'}`),
        kind,
        visible: true,
        locked: false,
        blendMode: src.blendMode || 'source-over',
        x: safeX,
        y: safeY,
        width: layerW,
        height: layerH,
        scaleX: clampNum(src.scaleX, 0.1, 5, 1),
        scaleY: clampNum(src.scaleY, 0.1, 5, 1),
        rotation: typeof src.rotation === 'number' ? src.rotation : 0,
        opacity: clampNum(src.opacity, 0.02, 1, 1),
        crop: {
          top: clampNum(src.crop?.top, 0, 45, 0),
          right: clampNum(src.crop?.right, 0, 45, 0),
          bottom: clampNum(src.crop?.bottom, 0, 45, 0),
          left: clampNum(src.crop?.left, 0, 45, 0),
        },
        edgeFade: src.edgeFade
          ? {
              top: clampNum(src.edgeFade.top, 0, 50, 0),
              right: clampNum(src.edgeFade.right, 0, 50, 0),
              bottom: clampNum(src.edgeFade.bottom, 0, 50, 0),
              left: clampNum(src.edgeFade.left, 0, 50, 0),
              smoothness: clampNum(src.edgeFade.smoothness, 0, 100, 75),
            }
          : undefined,
        chromaKey: src.chromaKey
          ? {
              enabled: Boolean(src.chromaKey.enabled),
              color: normalizeColor(src.chromaKey.color, '#000000') === 'transparent' ? '#000000' : normalizeColor(src.chromaKey.color, '#000000'),
              tolerance: clampNum(src.chromaKey.tolerance, 1, 100, 18),
              smoothness: clampNum(src.chromaKey.smoothness, 0, 100, 28),
            }
          : undefined,
        shapeKind: normalizedShape,
        fillColor,
        fillGradientEnd,
        strokeColor: normalizeColor(src.strokeColor, '#e2e8f0'),
        strokeWidth: typeof src.strokeWidth === 'number' ? Math.max(0, src.strokeWidth) : kind === 'shape' ? 4 : 0,
        cornerRadius: typeof src.cornerRadius === 'number' ? src.cornerRadius : normalizedShape === 'ribbon' ? 24 : 20,
        text: kind === 'text' ? src.text || 'TEXT' : undefined,
        fontFamily: 'Outfit, sans-serif',
        fontSize: clampNum(src.fontSize, 10, 220, 40),
        fontWeight: typeof src.fontWeight === 'number' ? src.fontWeight : 700,
        textAlign: 'center',
        shadowColor: normalizeColor(src.shadowColor, '#0ea5e9'),
        shadowBlur: typeof src.shadowBlur === 'number' ? src.shadowBlur : 12,
        keyframes: [],
        effects: [],
      };
      layers.push(newLayer);
      lastAddedId = id;
      added += 1;
    } else if (op.op === 'update_layer' && op.layer) {
      const idx = findLayerIndex(op.targetLayerId, op.targetName);
      if (idx >= 0) {
        const cur = layers[idx];
        const src = op.layer;
        const nextCrop: LayerCrop = src.crop
          ? {
              top: clampNum(src.crop.top, 0, 45, cur.crop.top),
              right: clampNum(src.crop.right, 0, 45, cur.crop.right),
              bottom: clampNum(src.crop.bottom, 0, 45, cur.crop.bottom),
              left: clampNum(src.crop.left, 0, 45, cur.crop.left),
            }
          : cur.crop;
        const curFade = cur.edgeFade || { top: 0, right: 0, bottom: 0, left: 0, smoothness: 75 };
        const nextEdgeFade: LayerEdgeFade | undefined = src.edgeFade
          ? {
              top: clampNum(src.edgeFade.top, 0, 50, curFade.top),
              right: clampNum(src.edgeFade.right, 0, 50, curFade.right),
              bottom: clampNum(src.edgeFade.bottom, 0, 50, curFade.bottom),
              left: clampNum(src.edgeFade.left, 0, 50, curFade.left),
              smoothness: clampNum(src.edgeFade.smoothness, 0, 100, curFade.smoothness),
            }
          : cur.edgeFade;
        const curCk = cur.chromaKey || { enabled: false, color: '#000000', tolerance: 18, smoothness: 28 };
        const nextChromaKey: LayerChromaKey | undefined = src.chromaKey
          ? {
              enabled: typeof src.chromaKey.enabled === 'boolean' ? src.chromaKey.enabled : curCk.enabled,
              color:
                typeof src.chromaKey.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(src.chromaKey.color)
                  ? src.chromaKey.color
                  : curCk.color,
              tolerance: clampNum(src.chromaKey.tolerance, 1, 100, curCk.tolerance),
              smoothness: clampNum(src.chromaKey.smoothness, 0, 100, curCk.smoothness),
            }
          : cur.chromaKey;
        layers[idx] = {
          ...cur,
          name: src.name ?? cur.name,
          x: typeof src.x === 'number' ? src.x : cur.x,
          y: typeof src.y === 'number' ? src.y : cur.y,
          width: typeof src.width === 'number' ? Math.max(12, src.width) : cur.width,
          height: typeof src.height === 'number' ? Math.max(12, src.height) : cur.height,
          scaleX: typeof src.scaleX === 'number' ? clampNum(src.scaleX, 0.1, 5, cur.scaleX) : cur.scaleX,
          scaleY: typeof src.scaleY === 'number' ? clampNum(src.scaleY, 0.1, 5, cur.scaleY) : cur.scaleY,
          rotation: typeof src.rotation === 'number' ? src.rotation : cur.rotation,
          opacity: typeof src.opacity === 'number' ? clampNum(src.opacity, 0.02, 1, cur.opacity) : cur.opacity,
          fillColor: src.fillColor ?? cur.fillColor,
          fillGradientEnd: src.fillGradientEnd ?? cur.fillGradientEnd,
          strokeColor: src.strokeColor ?? cur.strokeColor,
          strokeWidth: typeof src.strokeWidth === 'number' ? src.strokeWidth : cur.strokeWidth,
          text: src.text ?? cur.text,
          fontSize: typeof src.fontSize === 'number' ? src.fontSize : cur.fontSize,
          shadowColor: src.shadowColor ?? cur.shadowColor,
          shadowBlur: typeof src.shadowBlur === 'number' ? src.shadowBlur : cur.shadowBlur,
          blendMode: src.blendMode ?? cur.blendMode,
          crop: nextCrop,
          edgeFade: nextEdgeFade,
          chromaKey: nextChromaKey,
        };
        updated += 1;
      }
    } else if (op.op === 'delete_layer') {
      const idx = findLayerIndex(op.targetLayerId, op.targetName);
      if (idx >= 0) {
        layers.splice(idx, 1);
        deleted += 1;
      }
    } else if (op.op === 'duplicate_layer') {
      const idx = findLayerIndex(op.targetLayerId, op.targetName);
      if (idx >= 0) {
        const clone = structuredClone(layers[idx]) as StudioLayer;
        clone.id = generateStudioId('layer');
        clone.name = `${clone.name} Copy`;
        clone.x += 18;
        clone.y += 18;
        layers.push(clone);
        lastAddedId = clone.id;
        duplicated += 1;
      }
    } else if (op.op === 'reorder_layer' && op.zOrder) {
      const idx = findLayerIndex(op.targetLayerId, op.targetName);
      if (idx >= 0) {
        const [item] = layers.splice(idx, 1);
        if (op.zOrder === 'front') layers.push(item);
        else if (op.zOrder === 'back') layers.unshift(item);
        else if (op.zOrder === 'up') layers.splice(Math.min(layers.length, idx + 1), 0, item);
        else if (op.zOrder === 'down') layers.splice(Math.max(0, idx - 1), 0, item);
        reordered += 1;
      }
    } else if (op.op === 'add_effect' && op.effect?.type) {
      const fxType = normalizeEffectType(op.effect.type);
      if (!fxType) continue;
      const fxBase = createEffectFromPreset(
        fxType,
        canvas.durationMs,
        op.effect.placement ||
          (fxType === 'glow' || fxType === 'rays' || fxType === 'smoke'
            ? 'behind'
            : 'front')
      );
      const fxColor = normalizeColor(op.effect.color, fxBase.color);
      const fx = {
        ...fxBase,
        name: op.effect.name || fxBase.name,
        intensity: clampNum(op.effect.intensity, 10, 100, fxBase.intensity),
        speed: clampNum(op.effect.speed, 0.2, 3, fxBase.speed),
        direction: typeof op.effect.direction === 'number' ? op.effect.direction : fxBase.direction,
        size: clampNum(op.effect.size, 0.3, 2.5, fxBase.size),
        opacity: clampNum(op.effect.opacity, 0.1, 1, fxBase.opacity),
        color: fxColor !== 'transparent' ? fxColor : fxBase.color,
      };
      if (op.targetScope === 'global' || (!op.targetLayerId && !op.targetName && !lastAddedId)) {
        globalEffects.push(fx);
      } else {
        const idx =
          op.targetLayerId || op.targetName
            ? findLayerIndex(op.targetLayerId, op.targetName)
            : layers.findIndex((l) => l.id === lastAddedId);
        if (idx >= 0) {
          layers[idx] = { ...layers[idx], effects: [...layers[idx].effects, fx] };
        } else {
          globalEffects.push(fx);
        }
      }
      effectsAdded += 1;
    } else if (op.op === 'clear_effects') {
      if (op.targetScope === 'global') {
        globalEffects = [];
      } else {
        const idx = findLayerIndex(op.targetLayerId, op.targetName);
        if (idx >= 0) {
          layers[idx] = { ...layers[idx], effects: [] };
        }
      }
    } else if (op.op === 'set_keyframes' && Array.isArray(op.keyframes)) {
      const idx =
        op.targetLayerId || op.targetName
          ? findLayerIndex(op.targetLayerId, op.targetName)
          : layers.findIndex((l) => l.id === (lastAddedId || selectedLayerId));
      if (idx >= 0) {
        const base = layers[idx];
        const kfs = op.keyframes
          .map((k) => ({
            id: generateStudioId('kf'),
            timeMs: Math.min(canvas.durationMs, Math.max(0, Math.round(Number(k.timeMs) || 0))),
            x: typeof k.x === 'number' ? k.x : base.x,
            y: typeof k.y === 'number' ? k.y : base.y,
            scaleX: typeof k.scaleX === 'number' ? k.scaleX : base.scaleX,
            scaleY: typeof k.scaleY === 'number' ? k.scaleY : base.scaleY,
            rotation: typeof k.rotation === 'number' ? k.rotation : base.rotation,
            opacity: typeof k.opacity === 'number' ? clampNum(k.opacity, 0, 1, base.opacity) : base.opacity,
            easing: k.easing || ('ease-in-out' as EasingKind),
          }))
          .sort((a, b) => a.timeMs - b.timeMs);
        layers[idx] = { ...base, keyframes: kfs };
        keyframesSet += kfs.length;
      }
    }
  }

  const parts: string[] = [];
  if (plan.replaceAllLayers) parts.push('Reset canvas');
  if (plan.canvas && (plan.canvas.width || plan.canvas.height)) parts.push(`${canvas.width}×${canvas.height}`);
  if (added > 0) parts.push(`+${added} layer${added > 1 ? 's' : ''}`);
  if (updated > 0) parts.push(`~${updated} updated`);
  if (duplicated > 0) parts.push(`+${duplicated} copy`);
  if (reordered > 0) parts.push(`${reordered} reordered`);
  if (deleted > 0) parts.push(`-${deleted} deleted`);
  if (effectsAdded > 0) parts.push(`+${effectsAdded} effect${effectsAdded > 1 ? 's' : ''}`);
  if (keyframesSet > 0) parts.push(`${keyframesSet} keyframes`);

  return {
    next: { ...prev, canvas, layers, globalEffects, updatedAt: Date.now() },
    summary: parts.length > 0 ? parts.join(' · ') : 'No canvas changes needed',
    lastAddedId,
  };
}

export function StudioAiChatPanel({
  project,
  selectedLayerId,
  onSelectLayer,
  onUpdateProject,
  onUndo,
  canUndo,
  onClose,
  getCanvasSnapshot,
  onAddImageAsLayer,
}: StudioAiChatPanelProps) {
  const [messages, setMessages] = useState<ChatMessage[]>([
    {
      id: 'welcome',
      role: 'assistant',
      text: 'আসসালামু আলাইকুম! আমি আপনার Animation Studio AI। ফাঁকা ক্যানভাস থেকে নতুন ফ্রেম/গিফট বানান, যেকোনো কাস্টম সাইজ (16–4096 px) দিন, অথবা গ্যালারি থেকে একাধিক পার্ট এনে বলুন — আমি দেখে সাজিয়ে, ব্যাকগ্রাউন্ড রিমুভ, স্মুথ এজ ও অ্যানিমেশন করে দেব।',
    },
  ]);
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);
  const [configured, setConfigured] = useState<boolean | null>(null);
  const [includeCanvasPreview, setIncludeCanvasPreview] = useState(project.layers.length > 0);
  const [attachedImages, setAttachedImages] = useState<AttachedImage[]>([]);
  const [recording, setRecording] = useState(false);
  const [transcribing, setTranscribing] = useState(false);
  const [speakingMsgId, setSpeakingMsgId] = useState<string | null>(null);
  const [loadingTtsMsgId, setLoadingTtsMsgId] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);
  const endRef = useRef<HTMLDivElement | null>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const recordedChunksRef = useRef<Blob[]>([]);
  const ttsAudioRef = useRef<HTMLAudioElement | null>(null);
  const ttsObjectUrlRef = useRef<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const checkStatus = async (attempt = 0) => {
      try {
        const r = await authFetch('/api/studio/ai/status', { cache: 'no-store' });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const d = (await r.json()) as { configured?: boolean };
        if (!cancelled && typeof d?.configured === 'boolean') {
          setConfigured(d.configured);
        }
      } catch {
        if (!cancelled && attempt === 0) {
          window.setTimeout(() => {
            if (!cancelled) void checkStatus(1);
          }, 1200);
        }
        // Do NOT flip configured to false on transient network blips; only an explicit server { configured: false } warns.
      }
    };
    void checkStatus();
    return () => {
      cancelled = true;
      if (ttsAudioRef.current) {
        ttsAudioRef.current.pause();
        ttsAudioRef.current = null;
      }
      if (ttsObjectUrlRef.current) {
        URL.revokeObjectURL(ttsObjectUrlRef.current);
        ttsObjectUrlRef.current = null;
      }
      if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
        window.speechSynthesis.cancel();
      }
    };
  }, []);

  useEffect(() => {
    if (project.layers.length > 0) setIncludeCanvasPreview(true);
  }, [project.layers.length]);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, sending]);

  const stopPlayback = () => {
    if (ttsAudioRef.current) {
      ttsAudioRef.current.pause();
      ttsAudioRef.current.currentTime = 0;
      ttsAudioRef.current = null;
    }
    if (ttsObjectUrlRef.current) {
      URL.revokeObjectURL(ttsObjectUrlRef.current);
      ttsObjectUrlRef.current = null;
    }
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      window.speechSynthesis.cancel();
    }
    setSpeakingMsgId(null);
    setLoadingTtsMsgId(null);
  };

  const handleToggleSpeak = async (msg: ChatMessage) => {
    if (speakingMsgId === msg.id || loadingTtsMsgId === msg.id) {
      stopPlayback();
      return;
    }
    stopPlayback();
    setLoadingTtsMsgId(msg.id);

    try {
      const res = await authFetch('/api/studio/ai/tts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: msg.text }),
      });
      if (!res.ok) throw new Error('TTS server unavailable');
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      ttsObjectUrlRef.current = url;
      const audio = new Audio(url);
      ttsAudioRef.current = audio;
      setLoadingTtsMsgId(null);
      setSpeakingMsgId(msg.id);
      audio.onended = () => stopPlayback();
      audio.onerror = () => stopPlayback();
      await audio.play();
    } catch {
      // Seamless browser Web Speech fallback so Play always works cleanly
      setLoadingTtsMsgId(null);
      if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
        const utter = new SpeechSynthesisUtterance(msg.text);
        utter.lang = /[\u0980-\u09FF]/.test(msg.text) ? 'bn-BD' : 'en-US';
        utter.onend = () => setSpeakingMsgId(null);
        utter.onerror = () => setSpeakingMsgId(null);
        setSpeakingMsgId(msg.id);
        window.speechSynthesis.speak(utter);
      }
    }
  };

  const handleToggleMic = async () => {
    if (recording) {
      mediaRecorderRef.current?.stop();
      setRecording(false);
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      setMessages((prev) => [
        ...prev,
        { id: generateStudioId('msg'), role: 'assistant', text: 'এই ব্রাউজারে মাইক রেকর্ডিং সাপোর্ট পাওয়া যায়নি। লিখে প্রশ্ন করুন!' },
      ]);
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const mimeType = MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
        ? 'audio/webm;codecs=opus'
        : MediaRecorder.isTypeSupported('audio/webm')
          ? 'audio/webm'
          : 'audio/mp4';
      const recorder = new MediaRecorder(stream, { mimeType });
      recordedChunksRef.current = [];
      recorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) recordedChunksRef.current.push(ev.data);
      };
      recorder.onstop = async () => {
        stream.getTracks().forEach((t) => t.stop());
        const blob = new Blob(recordedChunksRef.current, { type: mimeType });
        if (blob.size < 200) return;
        setTranscribing(true);
        try {
          const base64 = await new Promise<string>((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => {
              const s = String(reader.result || '');
              const idx = s.indexOf(',');
              resolve(idx >= 0 ? s.slice(idx + 1) : '');
            };
            reader.onerror = () => reject(new Error('Read error'));
            reader.readAsDataURL(blob);
          });
          const cleanMime = mimeType.split(';')[0];
          const res = await authFetch('/api/studio/ai/transcribe', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ audioBase64: base64, mimeType: cleanMime }),
          });
          const data = (await res.json()) as { text?: string };
          if (res.ok && data.text?.trim()) {
            setInput((prev) => (prev ? `${prev} ${data.text!.trim()}` : data.text!.trim()));
            void sendPrompt(data.text.trim());
          }
        } catch {
          // ignore silent transcription drop
        } finally {
          setTranscribing(false);
        }
      };
      mediaRecorderRef.current = recorder;
      recorder.start();
      setRecording(true);
    } catch {
      setMessages((prev) => [
        ...prev,
        { id: generateStudioId('msg'), role: 'assistant', text: 'মাইক্রোফোন অনুমতি দেওয়া হয়নি। অনুমতি দিয়ে আবার চাপ দিন অথবা সরাসরি টাইপ করুন।' },
      ]);
    }
  };

  const handleAttachFiles = (files: FileList | File[]) => {
    const list = Array.from(files);
    const remaining = Math.max(0, 4 - attachedImages.length);
    if (remaining === 0) {
      setMessages((prev) => [
        ...prev,
        { id: generateStudioId('msg'), role: 'error', text: 'You can attach up to 4 images per message.' },
      ]);
      return;
    }
    list.slice(0, remaining).forEach((file) => {
      if (!/^image\/(png|jpeg|jpg|webp|gif)$/i.test(file.type)) {
        setMessages((prev) => [
          ...prev,
          { id: generateStudioId('msg'), role: 'error', text: `Skipped "${file.name}". Use PNG, JPG, WebP, or GIF.` },
        ]);
        return;
      }
      const reader = new FileReader();
      reader.onload = () => {
        const dataUrl = String(reader.result || '');
        const comma = dataUrl.indexOf(',');
        if (comma < 0) return;
        setAttachedImages((prev) => {
          if (prev.length >= 4) return prev;
          return [
            ...prev,
            {
              id: generateStudioId('att'),
              mimeType: file.type,
              data: dataUrl.slice(comma + 1),
              previewUrl: dataUrl,
              name: file.name,
              file,
            },
          ];
        });
      };
      reader.readAsDataURL(file);
    });
  };

  const sendPrompt = async (promptText?: string) => {
    const text = (promptText ?? input).trim();
    if (!text || sending) return;

    const currentImgs = attachedImages;
    const canvasSnapshot =
      includeCanvasPreview && project.layers.length > 0 && getCanvasSnapshot
        ? getCanvasSnapshot()
        : null;

    setInput('');
    setAttachedImages([]);
    setMessages((prev) => [
      ...prev,
      {
        id: generateStudioId('msg'),
        role: 'user',
        text,
        imagePreviews: currentImgs.length > 0 ? currentImgs.map((i) => i.previewUrl) : undefined,
      },
    ]);
    setSending(true);

    try {
      const compactContext = {
        canvas: project.canvas,
        layers: project.layers.map((l, idx) => ({
          order: idx,
          id: l.id,
          name: l.name,
          kind: l.kind,
          shapeKind: l.shapeKind,
          x: Math.round(l.x),
          y: Math.round(l.y),
          width: Math.round(l.width),
          height: Math.round(l.height),
          scaleX: l.scaleX,
          scaleY: l.scaleY,
          rotation: Math.round(l.rotation),
          opacity: l.opacity,
          blendMode: l.blendMode,
          fillColor: l.fillColor,
          strokeColor: l.strokeColor,
          text: l.text,
          crop: l.crop,
          edgeFade: l.edgeFade,
          chromaKey: l.chromaKey,
          effects: l.effects.map((e) => ({ id: e.id, type: e.type, name: e.name })),
        })),
        globalEffects: project.globalEffects.map((e) => ({ id: e.id, type: e.type, name: e.name })),
      };

      const history = messages
        .filter((m) => m.id !== 'welcome' && (m.role === 'user' || m.role === 'assistant'))
        .slice(-10)
        .map((m) => ({ role: m.role, text: m.text }));

      const res = await authFetch('/api/studio/ai/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prompt: text,
          selectedLayerId,
          history,
          projectContext: compactContext,
          referenceImages:
            currentImgs.length > 0
              ? currentImgs.map((img) => ({
                  mimeType: img.mimeType,
                  data: img.data,
                  label: img.name,
                }))
              : undefined,
          canvasSnapshot: canvasSnapshot || undefined,
        }),
      });
      const data = (await res.json()) as AiResponsePayload & { error?: string };
      if (!res.ok) {
        throw new Error(data?.error || 'AI request failed.');
      }

      let appliedSummary = '';
      let selectAfter: string | null = null;
      onUpdateProject((prev) => {
        const result = applyAiPlan(prev, data, selectedLayerId);
        appliedSummary = result.summary;
        selectAfter = result.lastAddedId;
        return result.next;
      }, true);
      if (selectAfter) onSelectLayer(selectAfter);

      setMessages((prev) => [
        ...prev,
        {
          id: generateStudioId('msg'),
          role: 'assistant',
          text: data.reply || 'Done!',
          summary: appliedSummary,
        },
      ]);
      setConfigured(true);
    } catch (err) {
      setMessages((prev) => [
        ...prev,
        {
          id: generateStudioId('msg'),
          role: 'error',
          text: (err as Error).message || 'Could not reach AI assistant.',
        },
      ]);
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="flex flex-col h-full bg-slate-900 text-slate-100">
      <div className="px-3 py-2.5 border-b border-slate-800 flex items-center justify-between gap-2 shrink-0">
        <div className="flex items-center gap-2 min-w-0">
          <div className="w-7 h-7 rounded-lg bg-indigo-500/20 border border-indigo-500/40 flex items-center justify-center text-indigo-300 shrink-0">
            <Bot className="w-4 h-4" />
          </div>
          <div className="min-w-0">
            <p className="text-xs font-semibold text-white truncate">AI Designer &amp; Assembler</p>
            <p className="text-[10px] text-slate-400 truncate">
              {configured === false ? 'Setup needed in Secrets' : 'Gemini 3.5 Flash-Lite ready'}
            </p>
          </div>
        </div>
        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            disabled={!canUndo}
            onClick={onUndo}
            title="Undo last AI edit"
            className="min-h-[30px] px-2 rounded-lg bg-slate-800 hover:bg-slate-700 disabled:opacity-35 text-[11px] text-slate-200 inline-flex items-center gap-1"
          >
            <Undo2 className="w-3 h-3" />
            <span>Undo</span>
          </button>
          {onClose && (
            <button
              type="button"
              onClick={onClose}
              aria-label="Close AI chat"
              className="min-h-[30px] min-w-[30px] flex items-center justify-center rounded-lg text-slate-400 hover:text-white hover:bg-slate-800"
            >
              <X className="w-4 h-4" />
            </button>
          )}
        </div>
      </div>

      {configured === false && (
        <div className="mx-3 mt-2.5 p-2.5 rounded-lg bg-amber-950/50 border border-amber-800/70 flex items-start gap-2 text-[11px] text-amber-200">
          <AlertCircle className="w-3.5 h-3.5 shrink-0 mt-0.5 text-amber-400" />
          <span>সার্ভারে <span className="font-mono">GEMINI_API_KEY</span> কনফিগার করা নেই। <strong>Settings &gt; Secrets</strong> থেকে কী যোগ করুন।</span>
        </div>
      )}

      {/* Messages */}
      <div className="flex-1 overflow-y-auto p-3 space-y-2.5">
        {messages.map((m) => (
          <div
            key={m.id}
            className={`flex flex-col ${m.role === 'user' ? 'items-end' : 'items-start'}`}
          >
            <div
              className={`max-w-[92%] rounded-xl px-3 py-2 text-xs leading-relaxed space-y-1.5 ${
                m.role === 'user'
                  ? 'bg-sky-600 text-white'
                  : m.role === 'error'
                    ? 'bg-rose-950/70 border border-rose-800 text-rose-200'
                    : 'bg-slate-950 border border-slate-800 text-slate-200'
              }`}
            >
              {m.imagePreviews && m.imagePreviews.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {m.imagePreviews.map((url, idx) => (
                    <img
                      key={idx}
                      src={url}
                      alt={`Attachment ${idx + 1}`}
                      className="max-h-20 rounded-lg object-contain border border-white/20 bg-black/20"
                    />
                  ))}
                </div>
              )}
              <p className="whitespace-pre-wrap">{m.text}</p>
              {m.summary && m.summary !== 'No canvas changes needed' && (
                <div className="pt-1 border-t border-slate-800/80 flex items-center gap-1 text-[10px] font-medium text-emerald-300">
                  <Sparkles className="w-3 h-3 shrink-0" />
                  <span>{m.summary}</span>
                </div>
              )}
              {m.role === 'assistant' && m.text && (
                <div className="pt-1 flex items-center justify-end">
                  <button
                    type="button"
                    onClick={() => void handleToggleSpeak(m)}
                    aria-label={speakingMsgId === m.id ? 'Stop voice' : 'Play voice'}
                    title={speakingMsgId === m.id ? 'Stop voice' : 'Play reply audio'}
                    className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-medium transition-colors border ${
                      speakingMsgId === m.id
                        ? 'bg-emerald-600/30 border-emerald-500/60 text-emerald-200'
                        : 'bg-slate-800/80 border-slate-700 text-slate-300 hover:text-white hover:border-indigo-500/60'
                    }`}
                  >
                    {loadingTtsMsgId === m.id ? (
                      <Loader2 className="w-2.5 h-2.5 animate-spin" />
                    ) : speakingMsgId === m.id ? (
                      <Square className="w-2.5 h-2.5 fill-current" />
                    ) : (
                      <Volume2 className="w-2.5 h-2.5" />
                    )}
                    <span>{speakingMsgId === m.id ? 'Stop' : 'Play'}</span>
                  </button>
                </div>
              )}
            </div>
          </div>
        ))}
        {sending && (
          <div className="flex items-center gap-2 text-xs text-indigo-300 px-2 py-1">
            <Loader2 className="w-3.5 h-3.5 animate-spin" />
            <span>Designing &amp; assembling on canvas...</span>
          </div>
        )}
        <div ref={endRef} />
      </div>

      {/* Quick Prompt Chips */}
      <div className="px-3 pb-2 flex gap-1.5 overflow-x-auto shrink-0">
        {QUICK_PROMPTS.map((q) => (
          <button
            key={q}
            type="button"
            disabled={sending}
            onClick={() => void sendPrompt(q)}
            className="px-2.5 py-1 rounded-full bg-slate-800 hover:bg-slate-700 border border-slate-700 text-[10px] text-slate-200 whitespace-nowrap shrink-0 transition-colors"
          >
            {q}
          </button>
        ))}
      </div>

      {/* Composer */}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void sendPrompt();
        }}
        className="p-2.5 border-t border-slate-800 bg-slate-950/60 space-y-2 shrink-0"
      >
        {getCanvasSnapshot && project.layers.length > 0 && (
          <label className="flex items-center gap-2 text-[11px] text-slate-300 cursor-pointer px-1">
            <input
              type="checkbox"
              checked={includeCanvasPreview}
              onChange={(e) => setIncludeCanvasPreview(e.target.checked)}
              className="accent-indigo-500"
            />
            <Eye className="w-3.5 h-3.5 text-indigo-300 shrink-0" />
            <span>Include current canvas preview</span>
          </label>
        )}

        {attachedImages.length > 0 && (
          <div className="space-y-1.5 max-h-32 overflow-y-auto">
            {attachedImages.map((img) => (
              <div
                key={img.id}
                className="flex items-center gap-2 px-2 py-1 rounded-lg bg-slate-800/80 border border-slate-700"
              >
                <img src={img.previewUrl} alt="" className="w-8 h-8 rounded object-cover shrink-0" />
                <span className="text-[11px] text-slate-300 truncate flex-1">{img.name}</span>
                {onAddImageAsLayer && (
                  <button
                    type="button"
                    onClick={() => onAddImageAsLayer(img.file)}
                    title="Add this image directly to canvas as a layer"
                    className="px-1.5 py-0.5 rounded bg-sky-600/30 hover:bg-sky-600/50 border border-sky-500/40 text-[10px] font-medium text-sky-200 inline-flex items-center gap-0.5 shrink-0"
                  >
                    <Plus className="w-3 h-3" />
                    <span>Canvas</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setAttachedImages((prev) => prev.filter((x) => x.id !== img.id))}
                  className="p-1 text-slate-400 hover:text-rose-400 shrink-0"
                  aria-label="Remove attached image"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              </div>
            ))}
          </div>
        )}

        <div className="flex items-end gap-1.5">
          <input
            ref={fileRef}
            type="file"
            multiple
            accept="image/png,image/jpeg,image/webp,image/gif"
            className="hidden"
            onChange={(e) => {
              if (e.target.files && e.target.files.length > 0) {
                handleAttachFiles(e.target.files);
              }
              e.target.value = '';
            }}
          />
          <button
            type="button"
            onClick={() => fileRef.current?.click()}
            title="Attach up to 4 reference/part images"
            className="relative min-h-[38px] min-w-[38px] flex items-center justify-center rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 shrink-0"
          >
            <ImagePlus className="w-4 h-4" />
            {attachedImages.length > 0 && (
              <span className="absolute -top-1 -right-1 w-4 h-4 rounded-full bg-indigo-500 text-[9px] font-bold text-white flex items-center justify-center">
                {attachedImages.length}
              </span>
            )}
          </button>
          <button
            type="button"
            onClick={() => void handleToggleMic()}
            disabled={transcribing || sending}
            title={recording ? 'Stop recording & send' : 'Speak voice command'}
            aria-label={recording ? 'Stop voice recording' : 'Start voice recording'}
            className={`min-h-[38px] min-w-[38px] flex items-center justify-center rounded-lg shrink-0 transition-colors ${
              recording
                ? 'bg-rose-600 hover:bg-rose-500 text-white animate-pulse'
                : 'bg-slate-800 hover:bg-slate-700 text-slate-300'
            }`}
          >
            {transcribing ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : recording ? (
              <Square className="w-3.5 h-3.5 fill-current" />
            ) : (
              <Mic className="w-4 h-4" />
            )}
          </button>
          <textarea
            rows={2}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                void sendPrompt();
              }
            }}
            placeholder={
              recording
                ? 'শুনছি... কথা শেষে আবার মাইক বাটনে চাপ দিন'
                : transcribing
                  ? 'ভয়েস টেক্সটে রূপান্তর হচ্ছে...'
                  : 'যেকোনো প্রশ্ন করুন বা ফ্রেম ডিজাইনের নির্দেশ লিখুন...'
            }
            className="flex-1 px-2.5 py-2 rounded-lg bg-slate-900 border border-slate-700 focus:border-indigo-500 text-xs text-white placeholder:text-slate-500 resize-none focus:outline-none"
          />
          <button
            type="submit"
            disabled={sending || !input.trim()}
            aria-label="Send instruction to AI"
            className="min-h-[38px] min-w-[38px] flex items-center justify-center rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:opacity-40 text-white shrink-0"
          >
            <Send className="w-4 h-4" />
          </button>
        </div>
      </form>
    </div>
  );
}

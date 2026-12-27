import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlignCenterHorizontal,
  AlignCenterVertical,
  AlignEndHorizontal,
  AlignEndVertical,
  AlignStartHorizontal,
  AlignStartVertical,
  ArrowDown,
  ArrowUp,
  Bot,
  Copy,
  Diamond,
  Download,
  Eye,
  EyeOff,
  Grid3x3,
  Layers,
  Link2,
  Lock,
  Pause,
  Play,
  Plus,
  Redo2,
  Repeat,
  RotateCcw,
  Save,
  Search,
  Sparkles,
  Trash2,
  Type,
  Undo2,
  Unlink2,
  Unlock,
  Upload,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { StudioAiChatPanel } from './StudioAiChatPanel';
import {
  EFFECT_PRESETS,
  createEffectFromPreset,
} from '../../services/studioEffectsLibrary';
import {
  generateProjectThumbnail,
  interpolateLayerTransform,
  renderProjectFrame,
} from '../../services/studioEngine';
import {
  generateStudioId,
  getStudioAssetBlob,
  getStudioAssetObjectUrl,
  saveStudioAssetBlob,
} from '../../services/studioStorage';
import {
  STUDIO_FONT_OPTIONS,
  TEXT_EFFECT_OPTIONS,
  TEXT_STYLE_PRESETS,
  loadSvgaRuntimeFromBlob,
  type LoadedSvgaRuntime,
} from '../../services/studioSvgaPlayer';
import {
  decodeAnimatedImageFromBlob,
  disposeAnimatedImageRuntime,
  type AnimatedImageRuntime,
} from '../../services/studioAnimatedImage';
import type {
  BlendModeKind,
  EasingKind,
  EffectCategoryId,
  EffectConfig,
  ShapeKind,
  StudioLayer,
  StudioProject,
  TextEffectKind,
} from '../../types/studio';

interface StudioCanvasEditorProps {
  project: StudioProject;
  onUpdateProject: (updater: (prev: StudioProject) => StudioProject, pushUndo?: boolean) => void;
  onUndo: () => void;
  onRedo: () => void;
  canUndo: boolean;
  canRedo: boolean;
  onSave: (thumbnailDataUrl: string) => Promise<void>;
  onOpenExport: () => void;
  saving: boolean;
}

const DEFAULT_CROP = { top: 0, right: 0, bottom: 0, left: 0 };

type DragMode =
  | { type: 'move'; layerId: string; startX: number; startY: number; origX: number; origY: number }
  | { type: 'resize'; layerId: string; startX: number; startY: number; origW: number; origH: number; origFontSize?: number }
  | { type: 'rotate'; layerId: string; cx: number; cy: number; startAngle: number; origRot: number };

export function StudioCanvasEditor({
  project,
  onUpdateProject,
  onUndo,
  onRedo,
  canUndo,
  canRedo,
  onSave,
  onOpenExport,
  saving,
}: StudioCanvasEditorProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const imageCacheRef = useRef<Map<string, HTMLImageElement>>(new Map());
  const animatedImageCacheRef = useRef<Map<string, AnimatedImageRuntime>>(new Map());
  const videoCacheRef = useRef<Map<string, HTMLVideoElement>>(new Map());
  const svgaCacheRef = useRef<Map<string, LoadedSvgaRuntime>>(new Map());
  const audioElsRef = useRef<Map<string, HTMLAudioElement>>(new Map());
  const nameInputRef = useRef<HTMLTextAreaElement | null>(null);
  const focusNamePendingRef = useRef(false);
  const dragRef = useRef<DragMode | null>(null);
  const pinchRef = useRef<{ dist: number; zoom: number } | null>(null);

  const [selectedLayerId, setSelectedLayerId] = useState<string | null>(
    project.layers[project.layers.length - 1]?.id || null
  );
  const [rightTab, setRightTab] = useState<'props' | 'effects' | 'ai' | 'canvas'>('props');
  const [mobilePanel, setMobilePanel] = useState<'none' | 'layers' | 'inspector'>('none');
  const [effectSearch, setEffectSearch] = useState('');
  const [effectTarget, setEffectTarget] = useState<'layer' | 'global'>('layer');
  const [zoom, setZoom] = useState(0.85);
  const [timeMs, setTimeMs] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [assetVersion, setAssetVersion] = useState(0);
  const [importError, setImportError] = useState<string | null>(null);
  const [renamingLayerId, setRenamingLayerId] = useState<string | null>(null);
  const [renameText, setRenameText] = useState('');
  const [aspectLocked, setAspectLocked] = useState(false);
  const [isDraggingFiles, setIsDraggingFiles] = useState(false);
  const [clearConfirm, setClearConfirm] = useState(false);

  const selectedLayer = useMemo(
    () => project.layers.find((l) => l.id === selectedLayerId) || null,
    [project.layers, selectedLayerId]
  );

  const deleteLayerById = useCallback(
    (layerId: string) => {
      onUpdateProject((prev) => ({
        ...prev,
        layers: prev.layers.filter((x) => x.id !== layerId),
      }));
      setSelectedLayerId((cur) => (cur === layerId ? null : cur));
    },
    [onUpdateProject]
  );

  // Keyboard shortcuts: Delete/Backspace deletes selected layer, Ctrl/Cmd+Z undo/redo, Arrows nudge
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const isEditingText =
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable);
      if (isEditingText) return;

      if ((e.key === 'Delete' || e.key === 'Backspace') && selectedLayerId) {
        const layer = project.layers.find((l) => l.id === selectedLayerId);
        if (layer && !layer.locked) {
          e.preventDefault();
          deleteLayerById(selectedLayerId);
        }
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey) onRedo();
        else onUndo();
        return;
      }
      if (selectedLayerId && ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.key)) {
        const layer = project.layers.find((l) => l.id === selectedLayerId);
        if (!layer || layer.locked) return;
        e.preventDefault();
        const step = e.shiftKey ? 10 : 1;
        const dx = e.key === 'ArrowLeft' ? -step : e.key === 'ArrowRight' ? step : 0;
        const dy = e.key === 'ArrowUp' ? -step : e.key === 'ArrowDown' ? step : 0;
        onUpdateProject((prev) => ({
          ...prev,
          layers: prev.layers.map((l) =>
            l.id === selectedLayerId ? { ...l, x: l.x + dx, y: l.y + dy } : l
          ),
        }));
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [selectedLayerId, project.layers, deleteLayerById, onUndo, onRedo, onUpdateProject]);

  // Preload image/svg/video assets for canvas rendering
  useEffect(() => {
    let active = true;
    for (const layer of project.layers) {
      if ((layer.kind === 'image' || layer.kind === 'svg') && layer.assetId) {
        const aid = layer.assetId;
        if (!imageCacheRef.current.has(aid)) {
          void getStudioAssetObjectUrl(aid).then((url) => {
            if (!active || !url) return;
            const img = new Image();
            img.onload = () => {
              imageCacheRef.current.set(aid, img);
              setAssetVersion((v) => v + 1);
            };
            img.src = url;
          });
        }
        if (layer.kind === 'image' && !animatedImageCacheRef.current.has(aid)) {
          void getStudioAssetBlob(aid).then(async (blob) => {
            if (!active || !blob || animatedImageCacheRef.current.has(aid)) return;
            const anim = await decodeAnimatedImageFromBlob(blob, layer.assetMimeType || blob.type);
            if (!active || !anim) return;
            animatedImageCacheRef.current.set(aid, anim);
            setAssetVersion((v) => v + 1);
          });
        }
      } else if (layer.kind === 'video' && layer.assetId) {
        if (!videoCacheRef.current.has(layer.assetId)) {
          void getStudioAssetObjectUrl(layer.assetId).then((url) => {
            if (!active || !url) return;
            const vid = document.createElement('video');
            vid.src = url;
            vid.muted = true;
            vid.playsInline = true;
            vid.loop = true;
            vid.crossOrigin = 'anonymous';
            vid.onloadeddata = () => {
              videoCacheRef.current.set(layer.assetId!, vid);
              setAssetVersion((v) => v + 1);
            };
            vid.load();
          });
        }
      } else if (layer.kind === 'svga' && layer.assetId) {
        if (!svgaCacheRef.current.has(layer.assetId)) {
          const aid = layer.assetId;
          void getStudioAssetBlob(aid).then(async (blob) => {
            if (!active || !blob || svgaCacheRef.current.has(aid)) return;
            try {
              const runtime = await loadSvgaRuntimeFromBlob(blob);
              if (!active) return;
              svgaCacheRef.current.set(aid, runtime);
              setAssetVersion((v) => v + 1);
            } catch {
              // Skip unreadable SVGA binary
            }
          });
        }
      }
    }
    return () => {
      active = false;
    };
  }, [project.layers]);

  // Sync video layer playback frames
  useEffect(() => {
    for (const vid of videoCacheRef.current.values()) {
      const targetSec = (timeMs / 1000) % Math.max(0.1, vid.duration || 1);
      if (playing) {
        if (vid.paused) void vid.play().catch(() => {});
      } else {
        vid.pause();
        if (Math.abs(vid.currentTime - targetSec) > 0.08) {
          vid.currentTime = targetSec;
        }
      }
    }
  }, [playing, timeMs]);

  // Sync attached audio tracks during live preview playback
  const stopAllAudio = useCallback(() => {
    for (const el of audioElsRef.current.values()) {
      el.pause();
    }
  }, []);

  useEffect(() => {
    if (!playing) {
      stopAllAudio();
      return;
    }
    let cancelled = false;
    for (const track of project.audioTracks) {
      if (track.muted || track.volume <= 0.001) continue;
      let el = audioElsRef.current.get(track.id);
      const startTrack = (audio: HTMLAudioElement) => {
        if (cancelled) return;
        const offset = Math.max(0, timeMs - track.startOffsetMs);
        if (timeMs >= track.startOffsetMs) {
          audio.currentTime = (track.trimStartMs + offset) / 1000;
          audio.volume = Math.min(1, Math.max(0, track.volume));
          audio.loop = track.loop;
          void audio.play().catch(() => {});
        }
      };
      if (!el) {
        void getStudioAssetBlob(track.assetId).then((blob) => {
          if (!blob || cancelled) return;
          const url = URL.createObjectURL(blob);
          const audio = new Audio(url);
          audioElsRef.current.set(track.id, audio);
          startTrack(audio);
        });
      } else {
        startTrack(el);
      }
    }
    return () => {
      cancelled = true;
      stopAllAudio();
    };
  }, [playing, project.audioTracks, stopAllAudio]);

  // Animation playback loop
  useEffect(() => {
    if (!playing) return;
    let rafId = 0;
    let last = performance.now();
    const step = (now: number) => {
      const dt = now - last;
      last = now;
      setTimeMs((prev) => {
        const next = prev + dt;
        if (next >= project.canvas.durationMs) {
          if (project.canvas.loop) return next % project.canvas.durationMs;
          setPlaying(false);
          return project.canvas.durationMs;
        }
        return next;
      });
      rafId = requestAnimationFrame(step);
    };
    rafId = requestAnimationFrame(step);
    return () => cancelAnimationFrame(rafId);
  }, [playing, project.canvas.durationMs, project.canvas.loop]);

  // Cleanup decoded animation bitmaps on unmount
  useEffect(() => {
    const cache = animatedImageCacheRef.current;
    return () => {
      for (const anim of cache.values()) {
        disposeAnimatedImageRuntime(anim);
      }
      cache.clear();
    };
  }, []);

  // Auto-focus name input when user adds a new blank Name/Text layer
  useEffect(() => {
    if (!focusNamePendingRef.current) return;
    if (selectedLayer?.kind === 'text' && nameInputRef.current) {
      focusNamePendingRef.current = false;
      nameInputRef.current.focus();
    }
  }, [selectedLayer, rightTab, mobilePanel]);

  // Render central canvas frame
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    renderProjectFrame(ctx, project, timeMs, {
      includeCheckerboard: true,
      imageCache: imageCacheRef.current,
      animatedImageCache: animatedImageCacheRef.current,
      videoCache: videoCacheRef.current,
      svgaCache: svgaCacheRef.current,
      selectedLayerId: playing ? null : selectedLayerId,
      showGuides: project.canvas.showGuides && !playing,
      gridSize: project.canvas.gridSize,
      showEmptyTextPlaceholder: true,
    });
  }, [project, timeMs, selectedLayerId, playing, assetVersion]);

  const toCanvasCoords = (clientX: number, clientY: number) => {
    const canvas = canvasRef.current;
    if (!canvas) return { x: 0, y: 0 };
    const rect = canvas.getBoundingClientRect();
    return {
      x: ((clientX - rect.left) / rect.width) * project.canvas.width,
      y: ((clientY - rect.top) / rect.height) * project.canvas.height,
    };
  };

  const snapValue = (v: number) => {
    if (!project.canvas.snapToGrid) return Math.round(v);
    const g = Math.max(4, project.canvas.gridSize || 16);
    return Math.round(v / g) * g;
  };

  const handleCanvasPointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const pt = toCanvasCoords(e.clientX, e.clientY);

    // Check active layer handles first
    if (selectedLayer && !selectedLayer.locked && selectedLayer.visible) {
      const tf = interpolateLayerTransform(selectedLayer, timeMs, project.canvas.durationMs);
      const sw = selectedLayer.width * Math.abs(tf.scaleX);
      const sh = selectedLayer.height * Math.abs(tf.scaleY);
      const rad = (tf.rotation * Math.PI) / 180;
      const cos = Math.cos(-rad);
      const sin = Math.sin(-rad);
      const lx = (pt.x - tf.x) * cos - (pt.y - tf.y) * sin;
      const ly = (pt.x - tf.x) * sin + (pt.y - tf.y) * cos;

      // Rotate handle
      if (Math.hypot(lx, ly - (-sh / 2 - 24)) <= 24) {
        e.currentTarget.setPointerCapture(e.pointerId);
        dragRef.current = {
          type: 'rotate',
          layerId: selectedLayer.id,
          cx: tf.x,
          cy: tf.y,
          startAngle: Math.atan2(pt.y - tf.y, pt.x - tf.x),
          origRot: selectedLayer.rotation,
        };
        return;
      }

      // Corner resize handle (enlarged touch area for mobile)
      if (Math.abs(Math.abs(lx) - sw / 2) <= 24 && Math.abs(Math.abs(ly) - sh / 2) <= 24) {
        e.currentTarget.setPointerCapture(e.pointerId);
        dragRef.current = {
          type: 'resize',
          layerId: selectedLayer.id,
          startX: pt.x,
          startY: pt.y,
          origW: selectedLayer.width,
          origH: selectedLayer.height,
          origFontSize: selectedLayer.kind === 'text' ? selectedLayer.fontSize || 40 : undefined,
        };
        return;
      }
    }

    // Hit-test layers top to bottom
    for (let i = project.layers.length - 1; i >= 0; i--) {
      const layer = project.layers[i];
      if (!layer.visible) continue;
      const tf = interpolateLayerTransform(layer, timeMs, project.canvas.durationMs);
      const hw = (layer.width * Math.abs(tf.scaleX)) / 2;
      const hh = (layer.height * Math.abs(tf.scaleY)) / 2;
      if (Math.abs(pt.x - tf.x) <= hw + 8 && Math.abs(pt.y - tf.y) <= hh + 8) {
        setSelectedLayerId(layer.id);
        if (!layer.locked) {
          e.currentTarget.setPointerCapture(e.pointerId);
          dragRef.current = {
            type: 'move',
            layerId: layer.id,
            startX: pt.x,
            startY: pt.y,
            origX: layer.x,
            origY: layer.y,
          };
        }
        return;
      }
    }
    setSelectedLayerId(null);
  };

  const handleCanvasPointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const drag = dragRef.current;
    if (!drag) return;
    const pt = toCanvasCoords(e.clientX, e.clientY);

    if (drag.type === 'move') {
      const nx = snapValue(drag.origX + (pt.x - drag.startX));
      const ny = snapValue(drag.origY + (pt.y - drag.startY));
      onUpdateProject(
        (prev) => ({
          ...prev,
          layers: prev.layers.map((l) => (l.id === drag.layerId ? { ...l, x: nx, y: ny } : l)),
        }),
        false
      );
    } else if (drag.type === 'resize') {
      const dx = (pt.x - drag.startX) * 2;
      const dy = (pt.y - drag.startY) * 2;
      onUpdateProject(
        (prev) => ({
          ...prev,
          layers: prev.layers.map((l) => {
            if (l.id !== drag.layerId) return l;
            const newW = Math.max(24, Math.round(drag.origW + dx));
            const newH = Math.max(24, Math.round(drag.origH + dy));
            if (l.kind === 'text' && drag.origFontSize) {
              const scale = Math.max(0.25, Math.min(4, Math.max(newW / Math.max(1, drag.origW), newH / Math.max(1, drag.origH))));
              return {
                ...l,
                width: newW,
                height: newH,
                fontSize: Math.max(10, Math.min(260, Math.round(drag.origFontSize * scale))),
              };
            }
            return { ...l, width: newW, height: newH };
          }),
        }),
        false
      );
    } else if (drag.type === 'rotate') {
      const angle = Math.atan2(pt.y - drag.cy, pt.x - drag.cx);
      const deltaDeg = ((angle - drag.startAngle) * 180) / Math.PI;
      const deg = Math.round(drag.origRot + deltaDeg);
      onUpdateProject(
        (prev) => ({
          ...prev,
          layers: prev.layers.map((l) => (l.id === drag.layerId ? { ...l, rotation: deg } : l)),
        }),
        false
      );
    }
  };

  const handleCanvasPointerUp = () => {
    dragRef.current = null;
  };

  const handleTouchMovePinch = (e: React.TouchEvent<HTMLDivElement>) => {
    if (e.touches.length !== 2) {
      pinchRef.current = null;
      return;
    }
    const dx = e.touches[0].clientX - e.touches[1].clientX;
    const dy = e.touches[0].clientY - e.touches[1].clientY;
    const dist = Math.hypot(dx, dy);
    if (!pinchRef.current) {
      pinchRef.current = { dist, zoom };
    } else {
      const ratio = dist / Math.max(1, pinchRef.current.dist);
      setZoom(Math.max(0.3, Math.min(2.2, Number((pinchRef.current.zoom * ratio).toFixed(2)))));
    }
  };

  const updateLayer = (layerId: string, patch: Partial<StudioLayer>) => {
    onUpdateProject((prev) => ({
      ...prev,
      layers: prev.layers.map((l) => (l.id === layerId ? { ...l, ...patch } : l)),
    }));
  };

  const addShapeLayer = (shapeKind: ShapeKind) => {
    const id = generateStudioId('layer');
    const layer: StudioLayer = {
      id,
      name: `${shapeKind[0].toUpperCase() + shapeKind.slice(1)} Layer`,
      kind: 'shape',
      visible: true,
      locked: false,
      blendMode: 'source-over',
      x: project.canvas.width / 2,
      y: project.canvas.height / 2,
      width: shapeKind === 'ribbon' ? Math.round(project.canvas.width * 0.72) : Math.round(Math.min(project.canvas.width, project.canvas.height) * 0.42),
      height: shapeKind === 'ribbon' ? 88 : Math.round(Math.min(project.canvas.width, project.canvas.height) * 0.42),
      scaleX: 1,
      scaleY: 1,
      rotation: 0,
      opacity: 1,
      crop: { ...DEFAULT_CROP },
      shapeKind,
      fillColor: '#38bdf8',
      fillGradientEnd: '#6366f1',
      strokeColor: '#ffffff',
      strokeWidth: 3,
      cornerRadius: 20,
      keyframes: [],
      effects: [],
    };
    onUpdateProject((prev) => ({ ...prev, layers: [...prev.layers, layer] }));
    setSelectedLayerId(id);
  };

  const createStyledTextLayer = (initialText: string, yFactor: number, nameLabel: string) => {
    const id = generateStudioId('layer');
    const fontSize = Math.max(20, Math.min(64, Math.round(project.canvas.height * 0.08)));
    const layer: StudioLayer = {
      id,
      name: nameLabel,
      kind: 'text',
      visible: true,
      locked: false,
      blendMode: 'source-over',
      x: Math.round(project.canvas.width / 2),
      y: Math.round(project.canvas.height * yFactor),
      width: Math.round(project.canvas.width * 0.78),
      height: Math.round(fontSize * 1.9),
      scaleX: 1,
      scaleY: 1,
      rotation: 0,
      opacity: 1,
      crop: { ...DEFAULT_CROP },
      text: initialText,
      fontFamily: 'Outfit, sans-serif',
      fontSize,
      fontWeight: 800,
      fontStyle: 'normal',
      textAlign: 'center',
      textTransform: 'none',
      letterSpacing: 1,
      lineHeight: 1.2,
      textFillMode: 'gradient',
      fillColor: '#fef08a',
      fillGradientEnd: '#d97706',
      textGradientAngle: 90,
      strokeColor: '#451a03',
      strokeWidth: 2,
      shadowColor: '#f59e0b',
      shadowBlur: 14,
      textShadowOffsetX: 0,
      textShadowOffsetY: 2,
      textEffect: 'shimmer',
      textEffectSpeed: 1,
      textEffectIntensity: 75,
      keyframes: [],
      effects: [],
    };
    onUpdateProject((prev) => ({ ...prev, layers: [...prev.layers, layer] }));
    setSelectedLayerId(id);
    setRightTab('props');
    setMobilePanel('inspector');
    focusNamePendingRef.current = true;
  };

  const addTextLayer = () => {
    createStyledTextLayer('', 0.5, 'Text Layer');
  };

  const addNameLayer = () => {
    createStyledTextLayer('', 0.78, 'Name Tag');
  };

  const applyTextMotionPreset = (preset: 'float' | 'bounce' | 'slide-in' | 'zoom-pop' | 'clear') => {
    if (!selectedLayer) return;
    const dur = Math.max(400, project.canvas.durationMs);
    const bx = selectedLayer.x;
    const by = selectedLayer.y;
    const sx = selectedLayer.scaleX;
    const sy = selectedLayer.scaleY;

    if (preset === 'clear') {
      updateLayer(selectedLayer.id, { keyframes: [] });
      return;
    }

    const mk = (t: number, dx: number, dy: number, sMul: number, opacity: number, easing: EasingKind) => ({
      id: generateStudioId('kf'),
      timeMs: Math.round(t),
      x: Math.round(bx + dx),
      y: Math.round(by + dy),
      scaleX: Number((sx * sMul).toFixed(2)),
      scaleY: Number((sy * sMul).toFixed(2)),
      rotation: selectedLayer.rotation,
      opacity,
      easing,
    });

    const frames =
      preset === 'float'
        ? [
            mk(0, 0, 0, 1, 1, 'ease-in-out'),
            mk(dur * 0.5, 0, -14, 1.03, 1, 'ease-in-out'),
            mk(dur, 0, 0, 1, 1, 'ease-in-out'),
          ]
        : preset === 'bounce'
          ? [
              mk(0, 0, 0, 1, 1, 'ease-out'),
              mk(dur * 0.25, 0, -22, 1.06, 1, 'ease-in'),
              mk(dur * 0.5, 0, 0, 0.96, 1, 'ease-out'),
              mk(dur * 0.75, 0, -12, 1.03, 1, 'ease-in'),
              mk(dur, 0, 0, 1, 1, 'ease-out'),
            ]
          : preset === 'slide-in'
            ? [
                mk(0, -Math.round(project.canvas.width * 0.45), 0, 0.92, 0, 'ease-out'),
                mk(dur * 0.22, 0, 0, 1.03, 1, 'ease-out'),
                mk(dur * 0.3, 0, 0, 1, 1, 'linear'),
                mk(dur, 0, 0, 1, 1, 'linear'),
              ]
            : [
                mk(0, 0, 0, 0.35, 0, 'ease-out'),
                mk(dur * 0.18, 0, 0, 1.12, 1, 'ease-in-out'),
                mk(dur * 0.28, 0, 0, 1, 1, 'linear'),
                mk(dur, 0, 0, 1, 1, 'linear'),
              ];

    updateLayer(selectedLayer.id, { keyframes: frames });
    setPlaying(true);
  };

  const handleImportDeviceAsset = useCallback(
    async (file: File, offsetIndex = 0) => {
      setImportError(null);
      try {
        const mime = (file.type || '').toLowerCase();
        const name = file.name.toLowerCase();
        let isSvga =
          name.endsWith('.svga') ||
          mime.includes('svga');

        if (!isSvga && (!mime || mime === 'application/octet-stream')) {
          const head = new Uint8Array(await file.slice(0, 2).arrayBuffer());
          if (
            head.length >= 2 &&
            ((head[0] === 0x78 && (head[1] === 0x9c || head[1] === 0xda || head[1] === 0x01 || head[1] === 0x5e)) ||
              (head[0] === 0x50 && head[1] === 0x4b))
          ) {
            isSvga = true;
          }
        }

        const isSvg = !isSvga && (mime.includes('svg') || name.endsWith('.svg'));
        const isVideo = !isSvga && (mime.startsWith('video/') || /\.(mp4|webm|mov|mkv|ogv)$/.test(name));
        const isImage = !isSvga && (mime.startsWith('image/') || /\.(png|jpe?g|webp|gif|apng)$/.test(name));

        if (!isSvga && !isSvg && !isImage && !isVideo) {
          throw new Error('Unsupported asset file. Use SVGA, SVG, PNG, JPG, WebP, GIF, APNG, MP4, WebM or MOV.');
        }

        const kind = isSvga ? 'svga' : isSvg ? 'svg' : isVideo ? 'video' : 'image';
        const saved = await saveStudioAssetBlob(file, file.name, kind);
        const objUrl = isSvga ? null : await getStudioAssetObjectUrl(saved.id);

        let w = Math.round(project.canvas.width * 0.72);
        let h = Math.round(project.canvas.height * 0.72);
        let svgaMeta: Partial<StudioLayer> = {};
        let autoDurationMs: number | null = null;
        let autoFps: number | null = null;

        let isAnimatedFrame = isSvga;
        if (isSvga) {
          const runtime = await loadSvgaRuntimeFromBlob(file);
          svgaCacheRef.current.set(saved.id, runtime);
          const mv = runtime.movie;
          const scale = Math.min(
            (project.canvas.width * 0.9) / Math.max(1, mv.width),
            (project.canvas.height * 0.9) / Math.max(1, mv.height)
          );
          w = Math.max(16, Math.round(mv.width * scale));
          h = Math.max(16, Math.round(mv.height * scale));
          svgaMeta = {
            svgaFps: mv.fps,
            svgaFrameCount: mv.frameCount,
            svgaDurationMs: runtime.durationMs,
          };
          autoDurationMs = Math.max(300, Math.min(15000, Math.round(runtime.durationMs)));
          if (mv.fps >= 4 && mv.fps <= 60) {
            autoFps = Math.round(mv.fps);
          }
        } else if (objUrl && (isImage || isSvg)) {
          if (isImage) {
            const anim = await decodeAnimatedImageFromBlob(file, file.type || saved.mimeType);
            if (anim) {
              animatedImageCacheRef.current.set(saved.id, anim);
              isAnimatedFrame = true;
              const scale = Math.min(
                (project.canvas.width * 0.9) / Math.max(1, anim.width),
                (project.canvas.height * 0.9) / Math.max(1, anim.height)
              );
              w = Math.max(16, Math.round(anim.width * scale));
              h = Math.max(16, Math.round(anim.height * scale));
              autoDurationMs = Math.max(300, Math.min(15000, Math.round(anim.totalDurationMs)));
              if (anim.avgFps >= 4 && anim.avgFps <= 60) {
                autoFps = anim.avgFps;
              }
            }
          }
          await new Promise<void>((resolve) => {
            const img = new Image();
            img.onload = () => {
              imageCacheRef.current.set(saved.id, img);
              if (!isAnimatedFrame) {
                const scale = Math.min(
                  1,
                  (project.canvas.width * 0.78) / Math.max(1, img.naturalWidth),
                  (project.canvas.height * 0.78) / Math.max(1, img.naturalHeight)
                );
                w = Math.max(16, Math.round(img.naturalWidth * scale));
                h = Math.max(16, Math.round(img.naturalHeight * scale));
              }
              resolve();
            };
            img.onerror = () => resolve();
            img.src = objUrl;
          });
        }

        const stagger = offsetIndex > 0 ? ((offsetIndex % 6) - 2.5) * 18 : 0;
        const id = generateStudioId('layer');
        const layer: StudioLayer = {
          id,
          name: file.name.slice(0, 32),
          kind,
          visible: true,
          locked: false,
          blendMode: 'source-over',
          x: Math.round(project.canvas.width / 2 + stagger),
          y: Math.round(project.canvas.height / 2 + stagger),
          width: w,
          height: h,
          scaleX: 1,
          scaleY: 1,
          rotation: 0,
          opacity: 1,
          crop: { ...DEFAULT_CROP },
          assetId: saved.id,
          assetMimeType: saved.mimeType,
          ...svgaMeta,
          keyframes: [],
          effects: [],
        };
        onUpdateProject((prev) => {
          const isFirst = prev.layers.length === 0;
          return {
            ...prev,
            canvas: isFirst
              ? {
                  ...prev.canvas,
                  transparent: isSvg || isImage || isSvga ? true : prev.canvas.transparent,
                  ...(autoDurationMs
                    ? {
                        durationMs: autoDurationMs,
                        fps: autoFps ?? prev.canvas.fps,
                      }
                    : {}),
                }
              : prev.canvas,
            layers: [...prev.layers, layer],
          };
        });
        setSelectedLayerId(id);
        setAssetVersion((v) => v + 1);
        if (isAnimatedFrame || isVideo) setPlaying(true);
      } catch (err) {
        setImportError(err instanceof Error ? err.message : 'Unable to import asset.');
      }
    },
    [onUpdateProject, project.canvas.height, project.canvas.width]
  );

  const handleImportMultipleAssets = useCallback(
    async (files: FileList | File[]) => {
      const list = Array.from(files);
      for (let i = 0; i < list.length; i++) {
        await handleImportDeviceAsset(list[i], list.length > 1 ? i : 0);
      }
    },
    [handleImportDeviceAsset]
  );

  const getCanvasSnapshot = useCallback((): { mimeType: string; data: string } | null => {
    try {
      const maxDim = 640;
      const scale = Math.min(1, maxDim / Math.max(1, project.canvas.width, project.canvas.height));
      const snapW = Math.max(16, Math.round(project.canvas.width * scale));
      const snapH = Math.max(16, Math.round(project.canvas.height * scale));
      const off = document.createElement('canvas');
      off.width = snapW;
      off.height = snapH;
      const ctx = off.getContext('2d');
      if (!ctx) return null;
      ctx.scale(snapW / Math.max(1, project.canvas.width), snapH / Math.max(1, project.canvas.height));
      renderProjectFrame(ctx, project, timeMs, {
        includeCheckerboard: true,
        imageCache: imageCacheRef.current,
        animatedImageCache: animatedImageCacheRef.current,
        videoCache: videoCacheRef.current,
        svgaCache: svgaCacheRef.current,
        selectedLayerId: null,
        showGuides: false,
      });
      const dataUrl = off.toDataURL('image/png');
      const comma = dataUrl.indexOf(',');
      if (comma < 0) return null;
      return { mimeType: 'image/png', data: dataUrl.slice(comma + 1) };
    } catch {
      return null;
    }
  }, [project, timeMs]);

  const moveLayerOrder = (layerId: string, dir: 'up' | 'down') => {
    onUpdateProject((prev) => {
      const idx = prev.layers.findIndex((l) => l.id === layerId);
      if (idx === -1) return prev;
      const target = dir === 'up' ? idx + 1 : idx - 1;
      if (target < 0 || target >= prev.layers.length) return prev;
      const copy = [...prev.layers];
      const [item] = copy.splice(idx, 1);
      copy.splice(target, 0, item);
      return { ...prev, layers: copy };
    });
  };

  const duplicateLayer = (layer: StudioLayer) => {
    const clone = structuredClone(layer) as StudioLayer;
    clone.id = generateStudioId('layer');
    clone.name = `${layer.name} Copy`;
    clone.x += 18;
    clone.y += 18;
    onUpdateProject((prev) => ({ ...prev, layers: [...prev.layers, clone] }));
    setSelectedLayerId(clone.id);
  };

  const alignSelected = (axis: 'left' | 'cx' | 'right' | 'top' | 'cy' | 'bottom') => {
    if (!selectedLayer) return;
    const hw = (selectedLayer.width * selectedLayer.scaleX) / 2;
    const hh = (selectedLayer.height * selectedLayer.scaleY) / 2;
    const patch: Partial<StudioLayer> = {};
    if (axis === 'left') patch.x = hw;
    if (axis === 'cx') patch.x = project.canvas.width / 2;
    if (axis === 'right') patch.x = project.canvas.width - hw;
    if (axis === 'top') patch.y = hh;
    if (axis === 'cy') patch.y = project.canvas.height / 2;
    if (axis === 'bottom') patch.y = project.canvas.height - hh;
    updateLayer(selectedLayer.id, patch);
  };

  const addKeyframeAtPlayhead = () => {
    if (!selectedLayer) return;
    const t = Math.round(timeMs);
    const tf = interpolateLayerTransform(selectedLayer, t, project.canvas.durationMs);
    const kf = {
      id: generateStudioId('kf'),
      timeMs: t,
      x: Math.round(tf.x),
      y: Math.round(tf.y),
      scaleX: Number(tf.scaleX.toFixed(2)),
      scaleY: Number(tf.scaleY.toFixed(2)),
      rotation: Math.round(tf.rotation),
      opacity: Number(tf.opacity.toFixed(2)),
      easing: 'ease-in-out' as EasingKind,
    };
    onUpdateProject((prev) => ({
      ...prev,
      layers: prev.layers.map((l) => {
        if (l.id !== selectedLayer.id) return l;
        const filtered = l.keyframes.filter((k) => Math.abs(k.timeMs - t) > 25);
        return { ...l, keyframes: [...filtered, kf].sort((a, b) => a.timeMs - b.timeMs) };
      }),
    }));
  };

  const duplicateSequence = () => {
    if (!selectedLayer || selectedLayer.keyframes.length === 0) return;
    const half = Math.round(project.canvas.durationMs / 2);
    const extra = selectedLayer.keyframes
      .filter((k) => k.timeMs <= half)
      .map((k) => ({ ...k, id: generateStudioId('kf'), timeMs: Math.min(project.canvas.durationMs, k.timeMs + half) }));
    onUpdateProject((prev) => ({
      ...prev,
      layers: prev.layers.map((l) =>
        l.id === selectedLayer.id
          ? { ...l, keyframes: [...l.keyframes, ...extra].sort((a, b) => a.timeMs - b.timeMs) }
          : l
      ),
    }));
  };

  const addEffect = (type: EffectCategoryId) => {
    const fx = createEffectFromPreset(
      type,
      project.canvas.durationMs,
      type === 'glow' || type === 'rays' || type === 'smoke' ? 'behind' : 'front'
    );
    if (effectTarget === 'layer' && selectedLayer) {
      updateLayer(selectedLayer.id, { effects: [...(selectedLayer.effects || []), fx] });
    } else {
      onUpdateProject((prev) => ({ ...prev, globalEffects: [...prev.globalEffects, fx] }));
    }
  };

  const updateEffect = (fxId: string, patch: Partial<EffectConfig>, isGlobal: boolean) => {
    if (isGlobal) {
      onUpdateProject((prev) => ({
        ...prev,
        globalEffects: prev.globalEffects.map((f) => (f.id === fxId ? { ...f, ...patch } : f)),
      }));
    } else if (selectedLayer) {
      updateLayer(selectedLayer.id, {
        effects: selectedLayer.effects.map((f) => (f.id === fxId ? { ...f, ...patch } : f)),
      });
    }
  };

  const removeEffect = (fxId: string, isGlobal: boolean) => {
    if (isGlobal) {
      onUpdateProject((prev) => ({
        ...prev,
        globalEffects: prev.globalEffects.filter((f) => f.id !== fxId),
      }));
    } else if (selectedLayer) {
      updateLayer(selectedLayer.id, {
        effects: selectedLayer.effects.filter((f) => f.id !== fxId),
      });
    }
  };

  const filteredEffects = useMemo(() => {
    const q = effectSearch.trim().toLowerCase();
    if (!q) return EFFECT_PRESETS;
    return EFFECT_PRESETS.filter(
      (e) =>
        e.name.toLowerCase().includes(q) ||
        e.description.toLowerCase().includes(q) ||
        e.group.toLowerCase().includes(q)
    );
  }, [effectSearch]);

  const handleSaveClick = async () => {
    const thumb = await generateProjectThumbnail(
      project,
      imageCacheRef.current,
      svgaCacheRef.current,
      animatedImageCacheRef.current
    );
    await onSave(thumb);
  };

  const activeEffectsList =
    effectTarget === 'global'
      ? project.globalEffects
      : selectedLayer?.effects || [];

  return (
    <div className="flex flex-col h-full min-h-[calc(100dvh-110px)] bg-slate-950 text-slate-100">
      {/* Editor Top Toolbar */}
      <div className="px-3 py-2 bg-slate-900 border-b border-slate-800 flex items-center justify-between gap-2 overflow-x-auto">
        <div className="flex items-center gap-1.5 shrink-0">
          <input
            type="text"
            aria-label="Project name"
            value={project.name}
            onChange={(e) => onUpdateProject((prev) => ({ ...prev, name: e.target.value }))}
            className="w-36 sm:w-48 min-h-[36px] px-2.5 rounded-lg bg-slate-950 border border-slate-800 focus:border-sky-500 text-xs font-medium text-white focus:outline-none"
          />
          <button type="button" onClick={onUndo} disabled={!canUndo} title="Undo" className="min-h-[36px] min-w-[36px] flex items-center justify-center rounded-lg bg-slate-800 hover:bg-slate-700 disabled:opacity-35 text-slate-200">
            <Undo2 className="w-4 h-4" />
          </button>
          <button type="button" onClick={onRedo} disabled={!canRedo} title="Redo" className="min-h-[36px] min-w-[36px] flex items-center justify-center rounded-lg bg-slate-800 hover:bg-slate-700 disabled:opacity-35 text-slate-200">
            <Redo2 className="w-4 h-4" />
          </button>
          <button
            type="button"
            onClick={() =>
              onUpdateProject((prev) => ({
                ...prev,
                canvas: { ...prev.canvas, showGuides: !prev.canvas.showGuides, snapToGrid: !prev.canvas.snapToGrid },
              }))
            }
            title="Toggle Grid & Snap"
            className={`min-h-[36px] min-w-[36px] flex items-center justify-center rounded-lg ${
              project.canvas.showGuides ? 'bg-sky-500/20 text-sky-300 border border-sky-500/40' : 'bg-slate-800 text-slate-300'
            }`}
          >
            <Grid3x3 className="w-4 h-4" />
          </button>
          <button type="button" onClick={() => setZoom((z) => Math.max(0.3, Number((z - 0.15).toFixed(2))))} aria-label="Zoom out" className="min-h-[36px] min-w-[36px] flex items-center justify-center rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200">
            <ZoomOut className="w-4 h-4" />
          </button>
          <span className="text-xs text-slate-400 w-11 text-center tabular-nums">{Math.round(zoom * 100)}%</span>
          <button type="button" onClick={() => setZoom((z) => Math.min(2.2, Number((z + 0.15).toFixed(2))))} aria-label="Zoom in" className="min-h-[36px] min-w-[36px] flex items-center justify-center rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200">
            <ZoomIn className="w-4 h-4" />
          </button>
          <button
            type="button"
            onClick={() => {
              setRightTab('canvas');
              setMobilePanel('inspector');
            }}
            title="Edit custom canvas size"
            className="min-h-[36px] px-2.5 rounded-lg bg-slate-950 hover:bg-slate-800 border border-slate-700 text-[11px] font-mono text-sky-300 tabular-nums whitespace-nowrap"
          >
            {project.canvas.width}×{project.canvas.height}
          </button>
          <button
            type="button"
            onClick={() =>
              onUpdateProject((prev) => ({
                ...prev,
                canvas: { ...prev.canvas, transparent: !prev.canvas.transparent },
              }))
            }
            title="Toggle transparent background"
            className={`min-h-[36px] px-2.5 rounded-lg border text-[11px] font-semibold whitespace-nowrap ${
              project.canvas.transparent
                ? 'bg-emerald-500/15 border-emerald-500/50 text-emerald-300'
                : 'bg-slate-800 border-slate-700 text-slate-300'
            }`}
          >
            {project.canvas.transparent ? 'Transparent' : 'Solid BG'}
          </button>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            onClick={() => {
              setRightTab('ai');
              setMobilePanel('inspector');
            }}
            className={`min-h-[36px] px-2.5 rounded-lg text-xs font-semibold inline-flex items-center gap-1 whitespace-nowrap ${
              rightTab === 'ai'
                ? 'bg-indigo-600 text-white'
                : 'bg-indigo-500/20 hover:bg-indigo-500/30 border border-indigo-500/40 text-indigo-300'
            }`}
          >
            <Bot className="w-3.5 h-3.5" />
            <span>AI Chat</span>
          </button>
          <button
            type="button"
            onClick={() => setMobilePanel((p) => (p === 'layers' ? 'none' : 'layers'))}
            className="lg:hidden min-h-[36px] px-2.5 rounded-lg bg-slate-800 text-xs font-medium text-slate-200 inline-flex items-center gap-1"
          >
            <Layers className="w-3.5 h-3.5" />
            <span>Layers</span>
          </button>
          <button
            type="button"
            onClick={() => setMobilePanel((p) => (p === 'inspector' ? 'none' : 'inspector'))}
            className="lg:hidden min-h-[36px] px-2.5 rounded-lg bg-slate-800 text-xs font-medium text-slate-200 inline-flex items-center gap-1"
          >
            <Sparkles className="w-3.5 h-3.5" />
            <span>Edit</span>
          </button>
          <button
            type="button"
            disabled={saving}
            onClick={() => void handleSaveClick()}
            className="min-h-[36px] px-3 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs font-medium text-white inline-flex items-center gap-1.5 whitespace-nowrap"
          >
            <Save className="w-3.5 h-3.5" />
            <span>{saving ? 'Saving...' : 'Save'}</span>
          </button>
          <button
            type="button"
            onClick={onOpenExport}
            className="min-h-[36px] px-3 rounded-lg bg-sky-500 hover:bg-sky-400 text-xs font-semibold text-slate-950 inline-flex items-center gap-1.5 whitespace-nowrap"
          >
            <Download className="w-3.5 h-3.5" />
            <span>Export</span>
          </button>
        </div>
      </div>

      {importError && (
        <div className="px-4 py-2 bg-rose-950/70 border-b border-rose-900 text-xs text-rose-200">
          {importError}
        </div>
      )}

      {/* Main 3-Pane Studio Workspace */}
      <div className="flex-1 flex flex-col lg:flex-row min-h-0 overflow-hidden">
        {/* Left: Layers & Asset Import */}
        <aside
          className={`${
            mobilePanel === 'layers' ? 'flex' : 'hidden'
          } lg:flex flex-col w-full lg:w-64 bg-slate-900 border-b lg:border-b-0 lg:border-r border-slate-800 shrink-0 max-h-72 lg:max-h-none overflow-hidden`}
        >
          <div className="p-3 border-b border-slate-800 space-y-2">
            <input
              ref={fileInputRef}
              type="file"
              multiple
              accept="image/*,.svga,.svg,.png,.jpg,.jpeg,.webp,.gif,.apng,video/mp4,video/webm,video/quicktime,.mp4,.webm,.mov,.mkv,application/octet-stream"
              className="hidden"
              onChange={(e) => {
                if (e.target.files && e.target.files.length > 0) {
                  void handleImportMultipleAssets(e.target.files);
                }
                e.target.value = '';
              }}
            />
            <div className="flex gap-1.5">
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="flex-1 min-h-[38px] px-2.5 rounded-lg bg-sky-500/15 hover:bg-sky-500/25 border border-sky-500/40 text-xs font-semibold text-sky-300 inline-flex items-center justify-center gap-1.5"
                title="Import SVGA, SVG, GIF, WebP, APNG, PNG, JPG or Video"
              >
                <Upload className="w-3.5 h-3.5 shrink-0" />
                <span className="truncate">Import Frame</span>
              </button>
              <button
                type="button"
                onClick={addNameLayer}
                className="min-h-[38px] px-2.5 rounded-lg bg-amber-500/15 hover:bg-amber-500/25 border border-amber-500/40 text-xs font-semibold text-amber-300 inline-flex items-center justify-center gap-1 shrink-0"
                title="Add editable Name over frame"
              >
                <Type className="w-3.5 h-3.5 shrink-0" />
                <span>Add Name</span>
              </button>
            </div>
            <div className="grid grid-cols-4 gap-1">
              <button type="button" onClick={addTextLayer} className="min-h-[32px] rounded bg-slate-800 hover:bg-slate-700 text-[11px] text-slate-200 flex items-center justify-center gap-0.5" title="Add Text">
                <Type className="w-3 h-3" />T
              </button>
              <button type="button" onClick={() => addShapeLayer('ring')} className="min-h-[32px] rounded bg-slate-800 hover:bg-slate-700 text-[11px] text-slate-200">Ring</button>
              <button type="button" onClick={() => addShapeLayer('star')} className="min-h-[32px] rounded bg-slate-800 hover:bg-slate-700 text-[11px] text-slate-200">Star</button>
              <button type="button" onClick={() => addShapeLayer('heart')} className="min-h-[32px] rounded bg-slate-800 hover:bg-slate-700 text-[11px] text-slate-200">Heart</button>
              <button type="button" onClick={() => addShapeLayer('circle')} className="min-h-[32px] rounded bg-slate-800 hover:bg-slate-700 text-[11px] text-slate-200">Circle</button>
              <button type="button" onClick={() => addShapeLayer('ribbon')} className="min-h-[32px] rounded bg-slate-800 hover:bg-slate-700 text-[11px] text-slate-200">Tag</button>
              <button type="button" onClick={() => addShapeLayer('shield')} className="min-h-[32px] rounded bg-slate-800 hover:bg-slate-700 text-[11px] text-slate-200">Shield</button>
              <button type="button" onClick={() => addShapeLayer('diamond')} className="min-h-[32px] rounded bg-slate-800 hover:bg-slate-700 text-[11px] text-slate-200">Gem</button>
            </div>
          </div>

          <div className="flex-1 overflow-y-auto p-2 space-y-1">
            <div className="px-2 py-1 flex items-center justify-between gap-2">
              <p className="text-[11px] font-semibold text-slate-400">
                Layers ({project.layers.length})
              </p>
              {project.layers.length > 0 && (
                clearConfirm ? (
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => {
                        onUpdateProject((prev) => ({ ...prev, layers: [], globalEffects: [] }));
                        setSelectedLayerId(null);
                        setClearConfirm(false);
                      }}
                      className="px-1.5 py-0.5 rounded bg-rose-600 hover:bg-rose-500 text-[10px] font-semibold text-white"
                    >
                      Confirm
                    </button>
                    <button
                      type="button"
                      onClick={() => setClearConfirm(false)}
                      className="px-1.5 py-0.5 rounded bg-slate-800 text-[10px] text-slate-300"
                    >
                      No
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => setClearConfirm(true)}
                    className="text-[10px] font-medium text-rose-400 hover:text-rose-300"
                  >
                    Clear All
                  </button>
                )
              )}
            </div>
            {project.layers.length === 0 ? (
              <p className="px-2 py-4 text-xs text-slate-500 text-center leading-relaxed">
                Blank canvas ready. Import multiple parts from Gallery, drop images here, or ask AI to build.
              </p>
            ) : (
              [...project.layers].reverse().map((layer) => {
                const active = layer.id === selectedLayerId;
                return (
                  <div
                    key={layer.id}
                    onClick={() => setSelectedLayerId(layer.id)}
                    className={`group rounded-lg px-2 py-1.5 border text-xs flex items-center gap-1.5 cursor-pointer ${
                      active
                        ? 'bg-slate-800 border-sky-500/60 text-white'
                        : 'bg-slate-950/60 border-transparent hover:bg-slate-800/70 text-slate-300'
                    }`}
                  >
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        updateLayer(layer.id, { visible: !layer.visible });
                      }}
                      className="p-1 text-slate-400 hover:text-white"
                      aria-label={layer.visible ? 'Hide layer' : 'Show layer'}
                    >
                      {layer.visible ? <Eye className="w-3.5 h-3.5" /> : <EyeOff className="w-3.5 h-3.5 opacity-50" />}
                    </button>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        updateLayer(layer.id, { locked: !layer.locked });
                      }}
                      className="p-1 text-slate-400 hover:text-white"
                      aria-label={layer.locked ? 'Unlock layer' : 'Lock layer'}
                    >
                      {layer.locked ? <Lock className="w-3.5 h-3.5 text-amber-400" /> : <Unlock className="w-3.5 h-3.5 opacity-50" />}
                    </button>
                    {renamingLayerId === layer.id ? (
                      <input
                        autoFocus
                        value={renameText}
                        onChange={(e) => setRenameText(e.target.value)}
                        onBlur={() => {
                          if (renameText.trim()) updateLayer(layer.id, { name: renameText.trim() });
                          setRenamingLayerId(null);
                        }}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            if (renameText.trim()) updateLayer(layer.id, { name: renameText.trim() });
                            setRenamingLayerId(null);
                          }
                        }}
                        className="flex-1 min-w-0 px-1.5 py-0.5 rounded bg-slate-950 border border-sky-500 text-xs text-white"
                      />
                    ) : (
                      <span
                        onDoubleClick={(e) => {
                          e.stopPropagation();
                          setRenamingLayerId(layer.id);
                          setRenameText(layer.name);
                        }}
                        className="flex-1 min-w-0 truncate"
                      >
                        {layer.name}
                      </span>
                    )}
                    <div className="flex items-center shrink-0 gap-0.5">
                      <button type="button" onClick={(e) => { e.stopPropagation(); moveLayerOrder(layer.id, 'up'); }} className="p-1 text-slate-400 hover:text-white" aria-label="Move up"><ArrowUp className="w-3.5 h-3.5" /></button>
                      <button type="button" onClick={(e) => { e.stopPropagation(); moveLayerOrder(layer.id, 'down'); }} className="p-1 text-slate-400 hover:text-white" aria-label="Move down"><ArrowDown className="w-3.5 h-3.5" /></button>
                      <button type="button" onClick={(e) => { e.stopPropagation(); duplicateLayer(layer); }} className="p-1 text-slate-400 hover:text-white" aria-label="Duplicate"><Copy className="w-3.5 h-3.5" /></button>
                      <button type="button" onClick={(e) => {
                        e.stopPropagation();
                        deleteLayerById(layer.id);
                      }} className={`p-1 rounded ${active ? 'text-rose-400 bg-rose-500/15 hover:bg-rose-500/30' : 'text-slate-400 hover:text-rose-400'}`} aria-label="Delete layer"><Trash2 className="w-3.5 h-3.5" /></button>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </aside>

        {/* Center: Interactive Canvas Viewport with Selected-Item Quick Bar & Floating Corner Delete */}
        <div
          className={`flex-1 min-h-[300px] lg:min-h-0 bg-slate-950 flex flex-col overflow-hidden relative ${
            isDraggingFiles ? 'ring-2 ring-inset ring-sky-400' : ''
          }`}
          onTouchMove={handleTouchMovePinch}
          onTouchEnd={() => {
            pinchRef.current = null;
          }}
          onDragOver={(e) => {
            if (e.dataTransfer.types.includes('Files')) {
              e.preventDefault();
              setIsDraggingFiles(true);
            }
          }}
          onDragLeave={(e) => {
            if (e.currentTarget === e.target) setIsDraggingFiles(false);
          }}
          onDrop={(e) => {
            e.preventDefault();
            setIsDraggingFiles(false);
            if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
              void handleImportMultipleAssets(e.dataTransfer.files);
            }
          }}
        >
          {isDraggingFiles && (
            <div className="pointer-events-none absolute inset-0 z-30 bg-sky-950/60 flex items-center justify-center">
              <div className="px-5 py-3 rounded-xl bg-slate-900 border border-sky-400 text-sm font-semibold text-sky-200 shadow-xl">
                Drop parts to add them as layers
              </div>
            </div>
          )}
          {selectedLayer && !playing && (
            <div className="px-3 py-1.5 bg-slate-900/95 border-b border-slate-800 flex items-center justify-between gap-2 overflow-x-auto shrink-0">
              <span className="text-xs font-medium text-sky-300 truncate max-w-[140px]">
                {selectedLayer.name}
              </span>
              <div className="flex items-center gap-1 shrink-0">
                <button
                  type="button"
                  onClick={() => duplicateLayer(selectedLayer)}
                  title="Duplicate selected item"
                  className="min-h-[30px] px-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-[11px] font-medium text-slate-200 inline-flex items-center gap-1"
                >
                  <Copy className="w-3 h-3" />
                  <span className="hidden sm:inline">Copy</span>
                </button>
                <button
                  type="button"
                  onClick={() => moveLayerOrder(selectedLayer.id, 'up')}
                  title="Bring forward"
                  className="min-h-[30px] min-w-[30px] rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 flex items-center justify-center"
                >
                  <ArrowUp className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => moveLayerOrder(selectedLayer.id, 'down')}
                  title="Send backward"
                  className="min-h-[30px] min-w-[30px] rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 flex items-center justify-center"
                >
                  <ArrowDown className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => {
                    alignSelected('cx');
                    alignSelected('cy');
                  }}
                  title="Center on canvas"
                  className="min-h-[30px] min-w-[30px] rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 flex items-center justify-center"
                >
                  <AlignCenterVertical className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => updateLayer(selectedLayer.id, { locked: !selectedLayer.locked })}
                  title={selectedLayer.locked ? 'Unlock item' : 'Lock item'}
                  className="min-h-[30px] min-w-[30px] rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 flex items-center justify-center"
                >
                  {selectedLayer.locked ? <Lock className="w-3.5 h-3.5 text-amber-400" /> : <Unlock className="w-3.5 h-3.5" />}
                </button>
                <button
                  type="button"
                  onClick={() => deleteLayerById(selectedLayer.id)}
                  title="Delete selected item (Delete key)"
                  className="min-h-[30px] px-2.5 rounded-lg bg-rose-600 hover:bg-rose-500 text-[11px] font-semibold text-white inline-flex items-center gap-1"
                >
                  <Trash2 className="w-3 h-3" />
                  <span>Delete</span>
                </button>
              </div>
            </div>
          )}

          <div className="flex-1 overflow-auto flex items-center justify-center p-4 sm:p-6 touch-pan-x touch-pan-y">
            <div
              className="relative shadow-2xl border border-slate-700/80 shrink-0 rounded-sm"
              style={{
                width: Math.round(project.canvas.width * zoom),
                height: Math.round(project.canvas.height * zoom),
              }}
            >
              <canvas
                ref={canvasRef}
                width={project.canvas.width}
                height={project.canvas.height}
                onPointerDown={handleCanvasPointerDown}
                onPointerMove={handleCanvasPointerMove}
                onPointerUp={handleCanvasPointerUp}
                onPointerCancel={handleCanvasPointerUp}
                className="w-full h-full block touch-none cursor-crosshair rounded-sm overflow-hidden"
              />
              {selectedLayer && !playing && !selectedLayer.locked && (() => {
                const tf = interpolateLayerTransform(selectedLayer, timeMs, project.canvas.durationMs);
                const cornerX = (tf.x + (selectedLayer.width * Math.abs(tf.scaleX)) / 2) * zoom;
                const cornerY = (tf.y - (selectedLayer.height * Math.abs(tf.scaleY)) / 2) * zoom;
                const maxW = project.canvas.width * zoom;
                const maxH = project.canvas.height * zoom;
                const left = Math.min(Math.max(cornerX - 10, 4), Math.max(4, maxW - 28));
                const top = Math.min(Math.max(cornerY - 12, 4), Math.max(4, maxH - 28));
                return (
                  <button
                    type="button"
                    onPointerDown={(e) => e.stopPropagation()}
                    onClick={(e) => {
                      e.stopPropagation();
                      deleteLayerById(selectedLayer.id);
                    }}
                    title="Delete item"
                    aria-label={`Delete ${selectedLayer.name}`}
                    style={{ left, top }}
                    className="absolute z-10 w-7 h-7 rounded-full bg-rose-600 hover:bg-rose-500 text-white shadow-lg border-2 border-white flex items-center justify-center transition-transform active:scale-90"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                );
              })()}
            </div>
          </div>
        </div>

        {/* Right: Inspector / Effects Library / AI Assistant / Canvas Settings */}
        <aside
          className={`${
            mobilePanel === 'inspector' ? 'flex' : 'hidden'
          } lg:flex flex-col w-full lg:w-80 bg-slate-900 border-t lg:border-t-0 lg:border-l border-slate-800 shrink-0 max-h-96 lg:max-h-none overflow-hidden`}
        >
          <div className="grid grid-cols-4 border-b border-slate-800 text-xs font-medium shrink-0">
            {(['props', 'effects', 'ai', 'canvas'] as const).map((tab) => (
              <button
                key={tab}
                type="button"
                onClick={() => setRightTab(tab)}
                className={`min-h-[40px] transition-colors inline-flex items-center justify-center gap-1 ${
                  rightTab === tab
                    ? tab === 'ai'
                      ? 'bg-indigo-950/70 text-indigo-300 border-b-2 border-indigo-400'
                      : 'bg-slate-800 text-sky-300 border-b-2 border-sky-400'
                    : 'text-slate-400 hover:text-white'
                }`}
              >
                {tab === 'ai' && <Bot className="w-3.5 h-3.5" />}
                <span>
                  {tab === 'props' ? 'Layer' : tab === 'effects' ? 'Effects' : tab === 'ai' ? 'AI' : 'Canvas'}
                </span>
              </button>
            ))}
          </div>

          {rightTab === 'ai' ? (
            <div className="flex-1 min-h-0 overflow-hidden">
              <StudioAiChatPanel
                project={project}
                selectedLayerId={selectedLayerId}
                onSelectLayer={setSelectedLayerId}
                onUpdateProject={onUpdateProject}
                onUndo={onUndo}
                canUndo={canUndo}
                getCanvasSnapshot={getCanvasSnapshot}
                onAddImageAsLayer={(file) => void handleImportDeviceAsset(file)}
              />
            </div>
          ) : (
          <div className="flex-1 overflow-y-auto p-3.5 space-y-4 text-xs">
            {rightTab === 'props' && (
              selectedLayer ? (
                <>
                  <div className="grid grid-cols-2 gap-1.5">
                    <button
                      type="button"
                      onClick={() => duplicateLayer(selectedLayer)}
                      className="min-h-[34px] rounded-lg bg-slate-800 hover:bg-slate-700 text-xs font-medium text-slate-200 inline-flex items-center justify-center gap-1.5"
                    >
                      <Copy className="w-3.5 h-3.5" />
                      <span>Duplicate</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => deleteLayerById(selectedLayer.id)}
                      className="min-h-[34px] rounded-lg bg-rose-600/90 hover:bg-rose-500 text-xs font-semibold text-white inline-flex items-center justify-center gap-1.5"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                      <span>Delete Layer</span>
                    </button>
                  </div>

                  <div className="space-y-1.5">
                    <span className="text-slate-400 font-medium">Align</span>
                    <div className="grid grid-cols-6 gap-1">
                      <button type="button" onClick={() => alignSelected('left')} className="min-h-[32px] rounded bg-slate-800 hover:bg-slate-700 flex items-center justify-center"><AlignStartVertical className="w-3.5 h-3.5" /></button>
                      <button type="button" onClick={() => alignSelected('cx')} className="min-h-[32px] rounded bg-slate-800 hover:bg-slate-700 flex items-center justify-center"><AlignCenterVertical className="w-3.5 h-3.5" /></button>
                      <button type="button" onClick={() => alignSelected('right')} className="min-h-[32px] rounded bg-slate-800 hover:bg-slate-700 flex items-center justify-center"><AlignEndVertical className="w-3.5 h-3.5" /></button>
                      <button type="button" onClick={() => alignSelected('top')} className="min-h-[32px] rounded bg-slate-800 hover:bg-slate-700 flex items-center justify-center"><AlignStartHorizontal className="w-3.5 h-3.5" /></button>
                      <button type="button" onClick={() => alignSelected('cy')} className="min-h-[32px] rounded bg-slate-800 hover:bg-slate-700 flex items-center justify-center"><AlignCenterHorizontal className="w-3.5 h-3.5" /></button>
                      <button type="button" onClick={() => alignSelected('bottom')} className="min-h-[32px] rounded bg-slate-800 hover:bg-slate-700 flex items-center justify-center"><AlignEndHorizontal className="w-3.5 h-3.5" /></button>
                    </div>
                  </div>

                  <div className="grid grid-cols-2 gap-2.5">
                    <label className="space-y-1"><span className="text-slate-400">X</span><input type="number" value={Math.round(selectedLayer.x)} onChange={(e) => updateLayer(selectedLayer.id, { x: Number(e.target.value) || 0 })} className="w-full min-h-[32px] px-2 rounded bg-slate-950 border border-slate-700 text-white tabular-nums" /></label>
                    <label className="space-y-1"><span className="text-slate-400">Y</span><input type="number" value={Math.round(selectedLayer.y)} onChange={(e) => updateLayer(selectedLayer.id, { y: Number(e.target.value) || 0 })} className="w-full min-h-[32px] px-2 rounded bg-slate-950 border border-slate-700 text-white tabular-nums" /></label>
                    <label className="space-y-1"><span className="text-slate-400">Width</span><input type="number" min={12} value={Math.round(selectedLayer.width)} onChange={(e) => updateLayer(selectedLayer.id, { width: Math.max(12, Number(e.target.value) || 12) })} className="w-full min-h-[32px] px-2 rounded bg-slate-950 border border-slate-700 text-white tabular-nums" /></label>
                    <label className="space-y-1"><span className="text-slate-400">Height</span><input type="number" min={12} value={Math.round(selectedLayer.height)} onChange={(e) => updateLayer(selectedLayer.id, { height: Math.max(12, Number(e.target.value) || 12) })} className="w-full min-h-[32px] px-2 rounded bg-slate-950 border border-slate-700 text-white tabular-nums" /></label>
                    <label className="space-y-1"><span className="text-slate-400">Rotation (°)</span><input type="number" value={Math.round(selectedLayer.rotation)} onChange={(e) => updateLayer(selectedLayer.id, { rotation: Number(e.target.value) || 0 })} className="w-full min-h-[32px] px-2 rounded bg-slate-950 border border-slate-700 text-white tabular-nums" /></label>
                    <label className="space-y-1"><span className="text-slate-400">Blend Mode</span>
                      <select value={selectedLayer.blendMode} onChange={(e) => updateLayer(selectedLayer.id, { blendMode: e.target.value as BlendModeKind })} className="w-full min-h-[32px] px-1.5 rounded bg-slate-950 border border-slate-700 text-white">
                        <option value="source-over">Normal</option>
                        <option value="screen">Screen</option>
                        <option value="lighter">Add / Glow</option>
                        <option value="multiply">Multiply</option>
                        <option value="overlay">Overlay</option>
                      </select>
                    </label>
                  </div>

                  <label className="block space-y-1">
                    <span className="text-slate-400 tabular-nums">Opacity ({Math.round(selectedLayer.opacity * 100)}%)</span>
                    <input type="range" min={0} max={1} step={0.02} value={selectedLayer.opacity} onChange={(e) => updateLayer(selectedLayer.id, { opacity: Number(e.target.value) })} className="w-full accent-sky-500" />
                  </label>

                  {/* Crop Controls */}
                  <div className="space-y-1.5 pt-2 border-t border-slate-800">
                    <span className="text-slate-400 font-medium">Crop (%)</span>
                    <div className="grid grid-cols-2 gap-2">
                      {(['top', 'right', 'bottom', 'left'] as const).map((edge) => (
                        <label key={edge} className="space-y-0.5">
                          <span className="text-[11px] text-slate-500 capitalize tabular-nums">{edge}: {selectedLayer.crop[edge]}%</span>
                          <input type="range" min={0} max={45} value={selectedLayer.crop[edge]} onChange={(e) => updateLayer(selectedLayer.id, { crop: { ...selectedLayer.crop, [edge]: Number(e.target.value) } })} className="w-full accent-sky-500" />
                        </label>
                      ))}
                    </div>
                  </div>

                  {/* Background Removal & Smooth Edge Fade Controls */}
                  {(() => {
                    const ck = selectedLayer.chromaKey || {
                      enabled: false,
                      color: '#000000',
                      tolerance: 18,
                      smoothness: 25,
                    };
                    const ef = selectedLayer.edgeFade || {
                      top: 0,
                      right: 0,
                      bottom: 0,
                      left: 0,
                      smoothness: 75,
                    };
                    return (
                      <div className="space-y-2.5 pt-2 border-t border-slate-800">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-slate-300 font-medium">Background &amp; Smooth Edge</span>
                          <button
                            type="button"
                            onClick={() =>
                              updateLayer(selectedLayer.id, {
                                chromaKey: { ...ck, enabled: false },
                                edgeFade: { top: 0, right: 0, bottom: 0, left: 0, smoothness: 75 },
                              })
                            }
                            className="text-[10px] text-slate-400 hover:text-white px-1.5 py-0.5 rounded bg-slate-800/80 hover:bg-slate-700"
                          >
                            Reset
                          </button>
                        </div>

                        <div className="flex flex-wrap gap-1.5">
                          <button
                            type="button"
                            onClick={() =>
                              onUpdateProject((prev) => ({
                                ...prev,
                                canvas: { ...prev.canvas, transparent: !prev.canvas.transparent },
                              }))
                            }
                            className={`px-2 py-1 rounded text-[11px] font-medium border transition-colors ${
                              project.canvas.transparent
                                ? 'bg-emerald-600/20 border-emerald-500/60 text-emerald-300'
                                : 'bg-slate-950 border-slate-700 text-slate-300 hover:bg-slate-800'
                            }`}
                          >
                            {project.canvas.transparent ? 'Canvas: Transparent' : 'Make Canvas Transparent'}
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              onUpdateProject((prev) => ({
                                ...prev,
                                canvas: { ...prev.canvas, transparent: true },
                              }));
                              updateLayer(selectedLayer.id, {
                                chromaKey: { enabled: true, color: '#000000', tolerance: 18, smoothness: 28 },
                              });
                            }}
                            className="px-2 py-1 rounded text-[11px] bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700"
                          >
                            Remove Black BG
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              onUpdateProject((prev) => ({
                                ...prev,
                                canvas: { ...prev.canvas, transparent: true },
                              }));
                              updateLayer(selectedLayer.id, {
                                chromaKey: { enabled: true, color: '#00ff00', tolerance: 28, smoothness: 28 },
                              });
                            }}
                            className="px-2 py-1 rounded text-[11px] bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700"
                          >
                            Remove Green BG
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              onUpdateProject((prev) => ({
                                ...prev,
                                canvas: { ...prev.canvas, transparent: true },
                              }));
                              updateLayer(selectedLayer.id, {
                                chromaKey: { enabled: true, color: '#ffffff', tolerance: 16, smoothness: 24 },
                              });
                            }}
                            className="px-2 py-1 rounded text-[11px] bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700"
                          >
                            Remove White BG
                          </button>
                        </div>

                        <div className="p-2 rounded-lg bg-slate-950/70 border border-slate-800 space-y-2">
                          <label className="flex items-center justify-between gap-2 text-[11px] text-slate-300 cursor-pointer">
                            <span>BG Color Remover (Chroma Key)</span>
                            <input
                              type="checkbox"
                              checked={ck.enabled}
                              onChange={(e) =>
                                updateLayer(selectedLayer.id, {
                                  chromaKey: { ...ck, enabled: e.target.checked },
                                })
                              }
                              className="accent-sky-500"
                            />
                          </label>
                          {ck.enabled && (
                            <div className="space-y-1.5 pt-1">
                              <div className="flex items-center gap-2">
                                <span className="text-[11px] text-slate-500 shrink-0">Color</span>
                                <input
                                  type="color"
                                  value={ck.color}
                                  onChange={(e) =>
                                    updateLayer(selectedLayer.id, {
                                      chromaKey: { ...ck, color: e.target.value },
                                    })
                                  }
                                  className="w-10 h-6 rounded bg-transparent border border-slate-700"
                                />
                                <span className="text-[11px] font-mono text-slate-400">{ck.color}</span>
                              </div>
                              <label className="block space-y-0.5">
                                <span className="text-[11px] text-slate-500 tabular-nums">Tolerance: {ck.tolerance}%</span>
                                <input
                                  type="range"
                                  min={1}
                                  max={100}
                                  value={ck.tolerance}
                                  onChange={(e) =>
                                    updateLayer(selectedLayer.id, {
                                      chromaKey: { ...ck, tolerance: Number(e.target.value) },
                                    })
                                  }
                                  className="w-full accent-sky-500"
                                />
                              </label>
                              <label className="block space-y-0.5">
                                <span className="text-[11px] text-slate-500 tabular-nums">Edge Feather: {ck.smoothness}%</span>
                                <input
                                  type="range"
                                  min={0}
                                  max={100}
                                  value={ck.smoothness}
                                  onChange={(e) =>
                                    updateLayer(selectedLayer.id, {
                                      chromaKey: { ...ck, smoothness: Number(e.target.value) },
                                    })
                                  }
                                  className="w-full accent-sky-500"
                                />
                              </label>
                            </div>
                          )}
                        </div>

                        <div className="space-y-1.5">
                          <div className="flex items-center justify-between gap-1.5">
                            <span className="text-[11px] text-slate-400 font-medium">Smooth Edge Remove (%)</span>
                            <div className="flex gap-1">
                              <button
                                type="button"
                                onClick={() =>
                                  updateLayer(selectedLayer.id, {
                                    edgeFade: { top: 18, bottom: 18, left: 0, right: 0, smoothness: 75 },
                                  })
                                }
                                className="px-1.5 py-0.5 rounded text-[10px] bg-sky-600/20 border border-sky-500/40 text-sky-300 hover:bg-sky-600/30"
                              >
                                Top+Bottom
                              </button>
                              <button
                                type="button"
                                onClick={() =>
                                  updateLayer(selectedLayer.id, {
                                    edgeFade: { top: 14, bottom: 14, left: 14, right: 14, smoothness: 80 },
                                  })
                                }
                                className="px-1.5 py-0.5 rounded text-[10px] bg-slate-800 border border-slate-700 text-slate-300 hover:bg-slate-700"
                              >
                                All Edges
                              </button>
                            </div>
                          </div>
                          <div className="grid grid-cols-2 gap-2">
                            {(['top', 'bottom', 'left', 'right'] as const).map((edge) => (
                              <label key={edge} className="space-y-0.5">
                                <span className="text-[11px] text-slate-500 capitalize tabular-nums">{edge}: {ef[edge]}%</span>
                                <input
                                  type="range"
                                  min={0}
                                  max={50}
                                  value={ef[edge]}
                                  onChange={(e) =>
                                    updateLayer(selectedLayer.id, {
                                      edgeFade: { ...ef, [edge]: Number(e.target.value) },
                                    })
                                  }
                                  className="w-full accent-sky-500"
                                />
                              </label>
                            ))}
                          </div>
                          <label className="block space-y-0.5">
                            <span className="text-[11px] text-slate-500 tabular-nums">Fade Smoothness: {ef.smoothness}%</span>
                            <input
                              type="range"
                              min={0}
                              max={100}
                              value={ef.smoothness}
                              onChange={(e) =>
                                updateLayer(selectedLayer.id, {
                                  edgeFade: { ...ef, smoothness: Number(e.target.value) },
                                })
                              }
                              className="w-full accent-sky-500"
                            />
                          </label>
                        </div>
                      </div>
                    );
                  })()}

                  {selectedLayer.kind === 'svga' && (
                    <div className="space-y-2 pt-2 border-t border-slate-800 text-[11px]">
                      <p className="font-semibold text-sky-300">Imported SVGA Frame</p>
                      <div className="grid grid-cols-3 gap-1.5 p-2 rounded-lg bg-slate-950/70 border border-slate-800 text-center tabular-nums">
                        <div><div className="text-slate-500">FPS</div><div className="text-slate-200 font-semibold">{selectedLayer.svgaFps || '—'}</div></div>
                        <div><div className="text-slate-500">Frames</div><div className="text-slate-200 font-semibold">{selectedLayer.svgaFrameCount || '—'}</div></div>
                        <div><div className="text-slate-500">Length</div><div className="text-slate-200 font-semibold">{selectedLayer.svgaDurationMs ? `${(selectedLayer.svgaDurationMs / 1000).toFixed(1)}s` : '—'}</div></div>
                      </div>
                      <button
                        type="button"
                        onClick={addNameLayer}
                        className="w-full min-h-[34px] rounded-lg bg-amber-500/15 hover:bg-amber-500/25 border border-amber-500/40 text-amber-300 font-semibold inline-flex items-center justify-center gap-1.5"
                      >
                        <Type className="w-3.5 h-3.5" />
                        <span>Add Name Over This Frame</span>
                      </button>
                    </div>
                  )}

                  {selectedLayer.kind === 'text' && (
                    <div className="space-y-3 pt-2 border-t border-slate-800">
                      <label className="block space-y-1">
                        <span className="text-slate-400 font-medium">Name / Text (বাংলা বা English)</span>
                        <textarea
                          ref={nameInputRef}
                          rows={2}
                          value={selectedLayer.text || ''}
                          onChange={(e) => updateLayer(selectedLayer.id, { text: e.target.value })}
                          placeholder="এখানে আপনার নাম লিখুন / Type your name..."
                          className="w-full p-2 rounded-lg bg-slate-950 border border-amber-500/50 focus:border-amber-400 text-white focus:outline-none"
                        />
                      </label>

                      {/* 1-Click Style Presets */}
                      <div className="space-y-1">
                        <span className="text-[11px] text-slate-400 font-medium">1-Click Style Presets</span>
                        <div className="grid grid-cols-4 gap-1.5">
                          {TEXT_STYLE_PRESETS.map((preset) => (
                            <button
                              key={preset.id}
                              type="button"
                              onClick={() => updateLayer(selectedLayer.id, { ...preset.patch })}
                              className="p-1.5 rounded-lg bg-slate-950 hover:bg-slate-800 border border-slate-800 hover:border-slate-600 flex flex-col items-center gap-1"
                              title={preset.label}
                            >
                              <span
                                className="w-full h-3 rounded"
                                style={{ background: preset.swatch }}
                              />
                              <span className="text-[10px] text-slate-300 truncate w-full text-center">
                                {preset.label}
                              </span>
                            </button>
                          ))}
                        </div>
                      </div>

                      {/* Font Family */}
                      <label className="block space-y-1">
                        <span className="text-[11px] text-slate-400 font-medium">Font Family</span>
                        <select
                          value={selectedLayer.fontFamily || 'Outfit, sans-serif'}
                          onChange={(e) => updateLayer(selectedLayer.id, { fontFamily: e.target.value })}
                          className="w-full min-h-[34px] px-2 rounded-lg bg-slate-950 border border-slate-700 text-white text-xs"
                        >
                          <optgroup label="English Fonts">
                            {STUDIO_FONT_OPTIONS.filter((f) => f.group === 'English').map((f) => (
                              <option key={f.value} value={f.value}>{f.label}</option>
                            ))}
                          </optgroup>
                          <optgroup label="বাংলা Fonts (Bengali)">
                            {STUDIO_FONT_OPTIONS.filter((f) => f.group === 'Bengali').map((f) => (
                              <option key={f.value} value={f.value}>{f.label}</option>
                            ))}
                          </optgroup>
                        </select>
                      </label>

                      {/* Typography Grid */}
                      <div className="grid grid-cols-2 gap-2">
                        <label className="space-y-1">
                          <span className="text-[11px] text-slate-400">Size (px)</span>
                          <input
                            type="number"
                            min={10}
                            max={260}
                            value={selectedLayer.fontSize || 40}
                            onChange={(e) => updateLayer(selectedLayer.id, { fontSize: Number(e.target.value) || 40 })}
                            className="w-full min-h-[32px] px-2 rounded bg-slate-950 border border-slate-700 text-white tabular-nums"
                          />
                        </label>
                        <label className="space-y-1">
                          <span className="text-[11px] text-slate-400">Weight</span>
                          <select
                            value={selectedLayer.fontWeight || 700}
                            onChange={(e) => updateLayer(selectedLayer.id, { fontWeight: Number(e.target.value) })}
                            className="w-full min-h-[32px] px-2 rounded bg-slate-950 border border-slate-700 text-white"
                          >
                            <option value={400}>Regular</option>
                            <option value={500}>Medium</option>
                            <option value={600}>SemiBold</option>
                            <option value={700}>Bold</option>
                            <option value={800}>ExtraBold</option>
                            <option value={900}>Black</option>
                          </select>
                        </label>
                      </div>

                      <div className="grid grid-cols-5 gap-1">
                        {(['left', 'center', 'right'] as const).map((al) => (
                          <button
                            key={al}
                            type="button"
                            onClick={() => updateLayer(selectedLayer.id, { textAlign: al })}
                            className={`min-h-[30px] rounded text-[11px] border ${
                              (selectedLayer.textAlign || 'center') === al
                                ? 'bg-sky-600/25 border-sky-500/60 text-sky-200'
                                : 'bg-slate-950 border-slate-800 text-slate-400 hover:text-white'
                            }`}
                          >
                            {al === 'left' ? 'L' : al === 'center' ? 'C' : 'R'}
                          </button>
                        ))}
                        <button
                          type="button"
                          onClick={() =>
                            updateLayer(selectedLayer.id, {
                              fontStyle: selectedLayer.fontStyle === 'italic' ? 'normal' : 'italic',
                            })
                          }
                          className={`min-h-[30px] rounded text-[11px] italic border ${
                            selectedLayer.fontStyle === 'italic'
                              ? 'bg-sky-600/25 border-sky-500/60 text-sky-200'
                              : 'bg-slate-950 border-slate-800 text-slate-400 hover:text-white'
                          }`}
                          title="Italic"
                        >
                          I
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            updateLayer(selectedLayer.id, {
                              textTransform: selectedLayer.textTransform === 'uppercase' ? 'none' : 'uppercase',
                            })
                          }
                          className={`min-h-[30px] rounded text-[11px] font-semibold border ${
                            selectedLayer.textTransform === 'uppercase'
                              ? 'bg-sky-600/25 border-sky-500/60 text-sky-200'
                              : 'bg-slate-950 border-slate-800 text-slate-400 hover:text-white'
                          }`}
                          title="Uppercase"
                        >
                          AA
                        </button>
                      </div>

                      <div className="grid grid-cols-2 gap-2">
                        <label className="space-y-0.5">
                          <span className="text-[11px] text-slate-500 tabular-nums">Spacing: {selectedLayer.letterSpacing ?? 0}px</span>
                          <input
                            type="range"
                            min={-4}
                            max={24}
                            step={0.5}
                            value={selectedLayer.letterSpacing ?? 0}
                            onChange={(e) => updateLayer(selectedLayer.id, { letterSpacing: Number(e.target.value) })}
                            className="w-full accent-sky-500"
                          />
                        </label>
                        <label className="space-y-0.5">
                          <span className="text-[11px] text-slate-500 tabular-nums">Line H: {(selectedLayer.lineHeight ?? 1.2).toFixed(2)}</span>
                          <input
                            type="range"
                            min={0.8}
                            max={2.2}
                            step={0.05}
                            value={selectedLayer.lineHeight ?? 1.2}
                            onChange={(e) => updateLayer(selectedLayer.id, { lineHeight: Number(e.target.value) })}
                            className="w-full accent-sky-500"
                          />
                        </label>
                      </div>

                      {/* Solid / Gradient Fill */}
                      <div className="p-2 rounded-lg bg-slate-950/70 border border-slate-800 space-y-2">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-[11px] text-slate-400 font-medium">Text Color</span>
                          <div className="flex gap-1">
                            {(['solid', 'gradient'] as const).map((m) => (
                              <button
                                key={m}
                                type="button"
                                onClick={() => updateLayer(selectedLayer.id, { textFillMode: m })}
                                className={`px-2 py-0.5 rounded text-[10px] font-medium capitalize ${
                                  (selectedLayer.textFillMode || 'solid') === m
                                    ? 'bg-sky-500 text-slate-950'
                                    : 'bg-slate-800 text-slate-300'
                                }`}
                              >
                                {m}
                              </button>
                            ))}
                          </div>
                        </div>
                        <div className="grid grid-cols-2 gap-2">
                          <label className="space-y-1">
                            <span className="text-[10px] text-slate-500">
                              {selectedLayer.textFillMode === 'gradient' ? 'Start Color' : 'Color'}
                            </span>
                            <input
                              type="color"
                              value={selectedLayer.fillColor || '#ffffff'}
                              onChange={(e) => updateLayer(selectedLayer.id, { fillColor: e.target.value })}
                              className="w-full h-8 rounded bg-transparent border border-slate-700"
                            />
                          </label>
                          {selectedLayer.textFillMode === 'gradient' && (
                            <label className="space-y-1">
                              <span className="text-[10px] text-slate-500">End Color</span>
                              <input
                                type="color"
                                value={selectedLayer.fillGradientEnd || '#d97706'}
                                onChange={(e) => updateLayer(selectedLayer.id, { fillGradientEnd: e.target.value })}
                                className="w-full h-8 rounded bg-transparent border border-slate-700"
                              />
                            </label>
                          )}
                        </div>
                        {selectedLayer.textFillMode === 'gradient' && (
                          <label className="block space-y-0.5">
                            <span className="text-[10px] text-slate-500 tabular-nums">
                              Gradient Angle: {selectedLayer.textGradientAngle ?? 90}°
                            </span>
                            <input
                              type="range"
                              min={0}
                              max={360}
                              value={selectedLayer.textGradientAngle ?? 90}
                              onChange={(e) => updateLayer(selectedLayer.id, { textGradientAngle: Number(e.target.value) })}
                              className="w-full accent-sky-500"
                            />
                          </label>
                        )}
                      </div>

                      {/* Outline & Glow */}
                      <div className="grid grid-cols-2 gap-2">
                        <label className="space-y-1">
                          <span className="text-[11px] text-slate-400">Outline Color</span>
                          <input
                            type="color"
                            value={selectedLayer.strokeColor || '#000000'}
                            onChange={(e) => updateLayer(selectedLayer.id, { strokeColor: e.target.value })}
                            className="w-full h-8 rounded bg-transparent border border-slate-700"
                          />
                        </label>
                        <label className="space-y-1">
                          <span className="text-[11px] text-slate-400">Outline Width</span>
                          <input
                            type="number"
                            min={0}
                            max={20}
                            value={selectedLayer.strokeWidth ?? 0}
                            onChange={(e) => updateLayer(selectedLayer.id, { strokeWidth: Number(e.target.value) || 0 })}
                            className="w-full min-h-[32px] px-2 rounded bg-slate-950 border border-slate-700 text-white tabular-nums"
                          />
                        </label>
                        <label className="space-y-1">
                          <span className="text-[11px] text-slate-400">Glow / Shadow</span>
                          <input
                            type="color"
                            value={selectedLayer.shadowColor || '#38bdf8'}
                            onChange={(e) => updateLayer(selectedLayer.id, { shadowColor: e.target.value })}
                            className="w-full h-8 rounded bg-transparent border border-slate-700"
                          />
                        </label>
                        <label className="space-y-1">
                          <span className="text-[11px] text-slate-400">Glow Blur</span>
                          <input
                            type="number"
                            min={0}
                            max={60}
                            value={selectedLayer.shadowBlur ?? 0}
                            onChange={(e) => updateLayer(selectedLayer.id, { shadowBlur: Number(e.target.value) || 0 })}
                            className="w-full min-h-[32px] px-2 rounded bg-slate-950 border border-slate-700 text-white tabular-nums"
                          />
                        </label>
                        <label className="space-y-0.5">
                          <span className="text-[10px] text-slate-500 tabular-nums">Shadow X: {selectedLayer.textShadowOffsetX ?? 0}</span>
                          <input
                            type="range"
                            min={-20}
                            max={20}
                            value={selectedLayer.textShadowOffsetX ?? 0}
                            onChange={(e) => updateLayer(selectedLayer.id, { textShadowOffsetX: Number(e.target.value) })}
                            className="w-full accent-sky-500"
                          />
                        </label>
                        <label className="space-y-0.5">
                          <span className="text-[10px] text-slate-500 tabular-nums">Shadow Y: {selectedLayer.textShadowOffsetY ?? 0}</span>
                          <input
                            type="range"
                            min={-20}
                            max={20}
                            value={selectedLayer.textShadowOffsetY ?? 0}
                            onChange={(e) => updateLayer(selectedLayer.id, { textShadowOffsetY: Number(e.target.value) })}
                            className="w-full accent-sky-500"
                          />
                        </label>
                      </div>

                      {/* Optional Background Plate */}
                      <div className="p-2 rounded-lg bg-slate-950/70 border border-slate-800 space-y-2">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-[11px] text-slate-400 font-medium">Name Plate Background</span>
                          <button
                            type="button"
                            onClick={() =>
                              updateLayer(selectedLayer.id, {
                                textBgOpacity: (selectedLayer.textBgOpacity ?? 0) > 0 ? 0 : 0.72,
                                textBgColor: selectedLayer.textBgColor || '#0f172a',
                                textBgPadding: selectedLayer.textBgPadding ?? 10,
                                textBgRadius: selectedLayer.textBgRadius ?? 12,
                              })
                            }
                            className={`px-2 py-0.5 rounded text-[10px] font-medium ${
                              (selectedLayer.textBgOpacity ?? 0) > 0
                                ? 'bg-sky-500 text-slate-950'
                                : 'bg-slate-800 text-slate-300'
                            }`}
                          >
                            {(selectedLayer.textBgOpacity ?? 0) > 0 ? 'On' : 'Off'}
                          </button>
                        </div>
                        {(selectedLayer.textBgOpacity ?? 0) > 0 && (
                          <div className="grid grid-cols-2 gap-2">
                            <label className="space-y-1">
                              <span className="text-[10px] text-slate-500">Plate Color</span>
                              <input
                                type="color"
                                value={selectedLayer.textBgColor || '#0f172a'}
                                onChange={(e) => updateLayer(selectedLayer.id, { textBgColor: e.target.value })}
                                className="w-full h-7 rounded bg-transparent border border-slate-700"
                              />
                            </label>
                            <label className="space-y-0.5">
                              <span className="text-[10px] text-slate-500 tabular-nums">
                                Opacity: {Math.round((selectedLayer.textBgOpacity ?? 0.72) * 100)}%
                              </span>
                              <input
                                type="range"
                                min={0}
                                max={100}
                                value={Math.round((selectedLayer.textBgOpacity ?? 0.72) * 100)}
                                onChange={(e) =>
                                  updateLayer(selectedLayer.id, { textBgOpacity: Number(e.target.value) / 100 })
                                }
                                className="w-full accent-sky-500"
                              />
                            </label>
                            <label className="space-y-0.5">
                              <span className="text-[10px] text-slate-500 tabular-nums">Padding: {selectedLayer.textBgPadding ?? 10}px</span>
                              <input
                                type="range"
                                min={0}
                                max={36}
                                value={selectedLayer.textBgPadding ?? 10}
                                onChange={(e) => updateLayer(selectedLayer.id, { textBgPadding: Number(e.target.value) })}
                                className="w-full accent-sky-500"
                              />
                            </label>
                            <label className="space-y-0.5">
                              <span className="text-[10px] text-slate-500 tabular-nums">Radius: {selectedLayer.textBgRadius ?? 12}px</span>
                              <input
                                type="range"
                                min={0}
                                max={50}
                                value={selectedLayer.textBgRadius ?? 12}
                                onChange={(e) => updateLayer(selectedLayer.id, { textBgRadius: Number(e.target.value) })}
                                className="w-full accent-sky-500"
                              />
                            </label>
                          </div>
                        )}
                      </div>

                      {/* Animated Text Effects */}
                      <div className="p-2 rounded-lg bg-slate-950/70 border border-slate-800 space-y-2">
                        <label className="block space-y-1">
                          <span className="text-[11px] text-amber-300 font-semibold">Animated Name Effect</span>
                          <select
                            value={selectedLayer.textEffect || 'none'}
                            onChange={(e) =>
                              updateLayer(selectedLayer.id, { textEffect: e.target.value as TextEffectKind })
                            }
                            className="w-full min-h-[34px] px-2 rounded bg-slate-900 border border-slate-700 text-white text-xs"
                          >
                            {TEXT_EFFECT_OPTIONS.map((fx) => (
                              <option key={fx.id} value={fx.id}>{fx.label}</option>
                            ))}
                          </select>
                        </label>
                        {selectedLayer.textEffect && selectedLayer.textEffect !== 'none' && (
                          <div className="grid grid-cols-2 gap-2">
                            <label className="space-y-0.5">
                              <span className="text-[10px] text-slate-500 tabular-nums">
                                Speed: {(selectedLayer.textEffectSpeed ?? 1).toFixed(1)}x
                              </span>
                              <input
                                type="range"
                                min={0.2}
                                max={4}
                                step={0.1}
                                value={selectedLayer.textEffectSpeed ?? 1}
                                onChange={(e) =>
                                  updateLayer(selectedLayer.id, { textEffectSpeed: Number(e.target.value) })
                                }
                                className="w-full accent-amber-400"
                              />
                            </label>
                            <label className="space-y-0.5">
                              <span className="text-[10px] text-slate-500 tabular-nums">
                                Intensity: {selectedLayer.textEffectIntensity ?? 75}%
                              </span>
                              <input
                                type="range"
                                min={10}
                                max={100}
                                value={selectedLayer.textEffectIntensity ?? 75}
                                onChange={(e) =>
                                  updateLayer(selectedLayer.id, { textEffectIntensity: Number(e.target.value) })
                                }
                                className="w-full accent-amber-400"
                              />
                            </label>
                          </div>
                        )}
                      </div>

                      {/* 1-Click Motion Keyframes */}
                      <div className="space-y-1.5">
                        <span className="text-[11px] text-slate-400 font-medium">1-Click Text Motion</span>
                        <div className="grid grid-cols-3 gap-1.5">
                          <button type="button" onClick={() => applyTextMotionPreset('float')} className="min-h-[30px] rounded bg-slate-800 hover:bg-slate-700 text-[11px] text-slate-200 border border-slate-700">Float</button>
                          <button type="button" onClick={() => applyTextMotionPreset('bounce')} className="min-h-[30px] rounded bg-slate-800 hover:bg-slate-700 text-[11px] text-slate-200 border border-slate-700">Bounce</button>
                          <button type="button" onClick={() => applyTextMotionPreset('slide-in')} className="min-h-[30px] rounded bg-slate-800 hover:bg-slate-700 text-[11px] text-slate-200 border border-slate-700">Slide In</button>
                          <button type="button" onClick={() => applyTextMotionPreset('zoom-pop')} className="min-h-[30px] rounded bg-slate-800 hover:bg-slate-700 text-[11px] text-slate-200 border border-slate-700">Zoom Pop</button>
                          <button type="button" onClick={() => applyTextMotionPreset('clear')} className="col-span-2 min-h-[30px] rounded bg-rose-950/60 hover:bg-rose-900/60 text-[11px] text-rose-300 border border-rose-900">Clear Motion</button>
                        </div>
                      </div>
                    </div>
                  )}

                  {selectedLayer.kind === 'shape' && (
                    <div className="space-y-2.5 pt-2 border-t border-slate-800">
                      <div className="grid grid-cols-2 gap-2">
                        <label className="space-y-1"><span className="text-slate-400">Fill Start</span><input type="color" value={selectedLayer.fillColor || '#38bdf8'} onChange={(e) => updateLayer(selectedLayer.id, { fillColor: e.target.value })} className="w-full h-8 rounded bg-transparent border border-slate-700" /></label>
                        <label className="space-y-1"><span className="text-slate-400">Fill End</span><input type="color" value={selectedLayer.fillGradientEnd || '#6366f1'} onChange={(e) => updateLayer(selectedLayer.id, { fillGradientEnd: e.target.value })} className="w-full h-8 rounded bg-transparent border border-slate-700" /></label>
                        <label className="space-y-1"><span className="text-slate-400">Stroke</span><input type="color" value={selectedLayer.strokeColor || '#ffffff'} onChange={(e) => updateLayer(selectedLayer.id, { strokeColor: e.target.value })} className="w-full h-8 rounded bg-transparent border border-slate-700" /></label>
                        <label className="space-y-1"><span className="text-slate-400">Stroke W</span><input type="number" min={0} max={24} value={selectedLayer.strokeWidth || 0} onChange={(e) => updateLayer(selectedLayer.id, { strokeWidth: Number(e.target.value) || 0 })} className="w-full min-h-[32px] px-2 rounded bg-slate-950 border border-slate-700 text-white tabular-nums" /></label>
                      </div>
                    </div>
                  )}
                </>
              ) : (
                <p className="text-slate-500 py-8 text-center">Select a layer on the canvas or in the Layers panel to edit its transform, crop and style.</p>
              )
            )}

            {rightTab === 'effects' && (
              <div className="space-y-3">
                <div className="grid grid-cols-2 gap-1 p-1 bg-slate-950 rounded-lg border border-slate-800">
                  <button type="button" onClick={() => setEffectTarget('layer')} className={`min-h-[30px] rounded text-xs font-medium ${effectTarget === 'layer' ? 'bg-slate-800 text-sky-300' : 'text-slate-400'}`}>Selected Layer</button>
                  <button type="button" onClick={() => setEffectTarget('global')} className={`min-h-[30px] rounded text-xs font-medium ${effectTarget === 'global' ? 'bg-slate-800 text-sky-300' : 'text-slate-400'}`}>Whole Canvas</button>
                </div>

                {/* Active Effects */}
                {activeEffectsList.length > 0 && (
                  <div className="space-y-2 pb-3 border-b border-slate-800">
                    <p className="text-[11px] font-semibold text-slate-400">Active Effects ({activeEffectsList.length})</p>
                    {activeEffectsList.map((fx) => (
                      <div key={fx.id} className="p-2.5 rounded-lg bg-slate-950 border border-slate-800 space-y-2">
                        <div className="flex items-center justify-between">
                          <span className="font-medium text-white">{fx.name}</span>
                          <div className="flex items-center gap-1">
                            <input type="checkbox" checked={fx.enabled} onChange={(e) => updateEffect(fx.id, { enabled: e.target.checked }, effectTarget === 'global')} className="accent-sky-500" />
                            <button type="button" onClick={() => removeEffect(fx.id, effectTarget === 'global')} className="text-slate-400 hover:text-rose-400 p-0.5"><Trash2 className="w-3.5 h-3.5" /></button>
                          </div>
                        </div>
                        <div className="grid grid-cols-2 gap-2 text-[11px]">
                          <label className="space-y-0.5"><span className="text-slate-400 tabular-nums">Intensity {fx.intensity}%</span><input type="range" min={10} max={100} value={fx.intensity} onChange={(e) => updateEffect(fx.id, { intensity: Number(e.target.value) }, effectTarget === 'global')} className="w-full accent-sky-500" /></label>
                          <label className="space-y-0.5"><span className="text-slate-400 tabular-nums">Speed {fx.speed}x</span><input type="range" min={0.2} max={3} step={0.1} value={fx.speed} onChange={(e) => updateEffect(fx.id, { speed: Number(e.target.value) }, effectTarget === 'global')} className="w-full accent-sky-500" /></label>
                          <label className="space-y-0.5"><span className="text-slate-400 tabular-nums">Size {fx.size}x</span><input type="range" min={0.3} max={2.5} step={0.1} value={fx.size} onChange={(e) => updateEffect(fx.id, { size: Number(e.target.value) }, effectTarget === 'global')} className="w-full accent-sky-500" /></label>
                          <label className="space-y-0.5"><span className="text-slate-400 tabular-nums">Opacity {Math.round(fx.opacity * 100)}%</span><input type="range" min={0.1} max={1} step={0.05} value={fx.opacity} onChange={(e) => updateEffect(fx.id, { opacity: Number(e.target.value) }, effectTarget === 'global')} className="w-full accent-sky-500" /></label>
                          <label className="space-y-0.5"><span className="text-slate-400 tabular-nums">Direction {fx.direction}°</span><input type="range" min={0} max={360} value={fx.direction} onChange={(e) => updateEffect(fx.id, { direction: Number(e.target.value) }, effectTarget === 'global')} className="w-full accent-sky-500" /></label>
                          <label className="space-y-0.5"><span className="text-slate-400">Color</span><input type="color" value={fx.color} onChange={(e) => updateEffect(fx.id, { color: e.target.value }, effectTarget === 'global')} className="w-full h-6 rounded bg-transparent border border-slate-700" /></label>
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                <div className="relative">
                  <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
                  <input type="search" value={effectSearch} onChange={(e) => setEffectSearch(e.target.value)} placeholder="Search effects..." className="w-full min-h-[34px] pl-8 pr-2.5 rounded-lg bg-slate-950 border border-slate-800 text-xs text-white focus:border-sky-500 focus:outline-none" />
                </div>

                <div className="space-y-1.5">
                  {filteredEffects.map((preset) => (
                    <button
                      key={preset.type}
                      type="button"
                      disabled={effectTarget === 'layer' && !selectedLayer}
                      onClick={() => addEffect(preset.type)}
                      className="w-full text-left p-2.5 rounded-lg bg-slate-950 hover:bg-slate-800 border border-slate-800 disabled:opacity-40 flex items-center justify-between gap-2"
                    >
                      <div className="min-w-0">
                        <p className="font-medium text-slate-100 truncate">{preset.name}</p>
                        <p className="text-[11px] text-slate-400 truncate">{preset.description}</p>
                      </div>
                      <Plus className="w-4 h-4 text-sky-400 shrink-0" />
                    </button>
                  ))}
                </div>
              </div>
            )}

            {rightTab === 'canvas' && (
              <div className="space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-slate-300 font-medium">Custom Canvas Size (16–4096 px)</span>
                  <button
                    type="button"
                    onClick={() => setAspectLocked((v) => !v)}
                    title={aspectLocked ? 'Unlock aspect ratio' : 'Lock aspect ratio'}
                    className={`min-h-[28px] px-2 rounded border text-[11px] inline-flex items-center gap-1 ${
                      aspectLocked
                        ? 'bg-sky-500/20 border-sky-500/50 text-sky-300'
                        : 'bg-slate-950 border-slate-700 text-slate-400 hover:text-white'
                    }`}
                  >
                    {aspectLocked ? <Link2 className="w-3 h-3" /> : <Unlink2 className="w-3 h-3" />}
                    <span>{aspectLocked ? 'Locked' : 'Free'}</span>
                  </button>
                </div>

                <div className="grid grid-cols-2 gap-2.5">
                  <label className="space-y-1">
                    <span className="text-slate-400">Width (px)</span>
                    <input
                      type="number"
                      min={16}
                      max={4096}
                      value={project.canvas.width}
                      onChange={(e) => {
                        const raw = Math.max(16, Math.min(4096, Number(e.target.value) || 512));
                        onUpdateProject((prev) => {
                          if (!aspectLocked) return { ...prev, canvas: { ...prev.canvas, width: raw } };
                          const ratio = prev.canvas.height / Math.max(1, prev.canvas.width);
                          const nextH = Math.max(16, Math.min(4096, Math.round(raw * ratio)));
                          return { ...prev, canvas: { ...prev.canvas, width: raw, height: nextH } };
                        });
                      }}
                      className="w-full min-h-[34px] px-2 rounded bg-slate-950 border border-slate-700 text-white tabular-nums"
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="text-slate-400">Height (px)</span>
                    <input
                      type="number"
                      min={16}
                      max={4096}
                      value={project.canvas.height}
                      onChange={(e) => {
                        const raw = Math.max(16, Math.min(4096, Number(e.target.value) || 512));
                        onUpdateProject((prev) => {
                          if (!aspectLocked) return { ...prev, canvas: { ...prev.canvas, height: raw } };
                          const ratio = prev.canvas.width / Math.max(1, prev.canvas.height);
                          const nextW = Math.max(16, Math.min(4096, Math.round(raw * ratio)));
                          return { ...prev, canvas: { ...prev.canvas, width: nextW, height: raw } };
                        });
                      }}
                      className="w-full min-h-[34px] px-2 rounded bg-slate-950 border border-slate-700 text-white tabular-nums"
                    />
                  </label>
                  <label className="space-y-1"><span className="text-slate-400">FPS</span><input type="number" min={1} max={60} value={project.canvas.fps} onChange={(e) => onUpdateProject((prev) => ({ ...prev, canvas: { ...prev.canvas, fps: Math.max(1, Math.min(60, Number(e.target.value) || 24)) } }))} className="w-full min-h-[34px] px-2 rounded bg-slate-950 border border-slate-700 text-white tabular-nums" /></label>
                  <label className="space-y-1"><span className="text-slate-400">Duration (ms)</span><input type="number" min={300} max={15000} step={100} value={project.canvas.durationMs} onChange={(e) => onUpdateProject((prev) => ({ ...prev, canvas: { ...prev.canvas, durationMs: Math.max(300, Math.min(15000, Number(e.target.value) || 3000)) } }))} className="w-full min-h-[34px] px-2 rounded bg-slate-950 border border-slate-700 text-white tabular-nums" /></label>
                </div>

                <div className="space-y-1.5">
                  <span className="text-[11px] text-slate-400 font-medium">Quick Size Presets</span>
                  <div className="grid grid-cols-3 gap-1.5">
                    {(
                      [
                        [512, 512],
                        [720, 1280],
                        [1080, 1080],
                        [1080, 1920],
                        [720, 280],
                        [480, 180],
                        [1280, 720],
                      ] as const
                    ).map(([pw, ph]) => (
                      <button
                        key={`${pw}x${ph}`}
                        type="button"
                        onClick={() =>
                          onUpdateProject((prev) => ({
                            ...prev,
                            canvas: { ...prev.canvas, width: pw, height: ph },
                          }))
                        }
                        className={`min-h-[30px] px-1.5 rounded border text-[10px] font-mono tabular-nums transition-colors ${
                          project.canvas.width === pw && project.canvas.height === ph
                            ? 'bg-sky-500/20 border-sky-500/50 text-sky-300'
                            : 'bg-slate-950 border-slate-800 hover:bg-slate-800 text-slate-300'
                        }`}
                      >
                        {pw}×{ph}
                      </button>
                    ))}
                  </div>
                </div>

                <label className="flex items-center gap-2 text-slate-300 cursor-pointer">
                  <input type="checkbox" checked={project.canvas.transparent} onChange={(e) => onUpdateProject((prev) => ({ ...prev, canvas: { ...prev.canvas, transparent: e.target.checked } }))} className="accent-sky-500" />
                  <span>Transparent background (no fill)</span>
                </label>

                {!project.canvas.transparent && (
                  <label className="flex items-center gap-2 text-slate-300">
                    <span>Background Color</span>
                    <input type="color" value={project.canvas.backgroundColor} onChange={(e) => onUpdateProject((prev) => ({ ...prev, canvas: { ...prev.canvas, backgroundColor: e.target.value } }))} className="w-8 h-7 rounded bg-transparent border border-slate-700" />
                  </label>
                )}

                <label className="flex items-center gap-2 text-slate-300 cursor-pointer">
                  <input type="checkbox" checked={project.canvas.loop} onChange={(e) => onUpdateProject((prev) => ({ ...prev, canvas: { ...prev.canvas, loop: e.target.checked } }))} className="accent-sky-500" />
                  <span>Loop timeline animation</span>
                </label>
              </div>
            )}
          </div>
          )}
        </aside>
      </div>

      {/* Bottom Working Timeline */}
      <div className="bg-slate-900 border-t border-slate-800 p-2.5 sm:px-4 space-y-2 shrink-0">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            <button type="button" onClick={() => { setTimeMs(0); stopAllAudio(); }} title="Restart" className="min-h-[34px] min-w-[34px] flex items-center justify-center rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200"><RotateCcw className="w-3.5 h-3.5" /></button>
            <button type="button" onClick={() => setPlaying((p) => !p)} title={playing ? 'Pause' : 'Play'} className="min-h-[34px] px-3 rounded-lg bg-sky-500 hover:bg-sky-400 text-slate-950 font-semibold text-xs inline-flex items-center gap-1">
              {playing ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5" />}
              <span>{playing ? 'Pause' : 'Play'}</span>
            </button>
            <button
              type="button"
              onClick={() => onUpdateProject((prev) => ({ ...prev, canvas: { ...prev.canvas, loop: !prev.canvas.loop } }))}
              title="Toggle Loop"
              className={`min-h-[34px] min-w-[34px] flex items-center justify-center rounded-lg ${
                project.canvas.loop ? 'bg-sky-500/20 text-sky-300 border border-sky-500/40' : 'bg-slate-800 text-slate-400'
              }`}
            >
              <Repeat className="w-3.5 h-3.5" />
            </button>
            <span className="text-xs font-mono text-slate-300 tabular-nums px-1.5">
              {(timeMs / 1000).toFixed(2)}s / {(project.canvas.durationMs / 1000).toFixed(2)}s · {project.canvas.fps} FPS
            </span>
          </div>

          <div className="flex items-center gap-1.5">
            <button
              type="button"
              disabled={!selectedLayer}
              onClick={addKeyframeAtPlayhead}
              className="min-h-[34px] px-2.5 rounded-lg bg-slate-800 hover:bg-slate-700 disabled:opacity-40 text-xs font-medium text-sky-300 inline-flex items-center gap-1 whitespace-nowrap"
            >
              <Diamond className="w-3 h-3" />
              <span>Add Keyframe</span>
            </button>
            <button
              type="button"
              disabled={!selectedLayer || selectedLayer.keyframes.length === 0}
              onClick={duplicateSequence}
              className="min-h-[34px] px-2.5 rounded-lg bg-slate-800 hover:bg-slate-700 disabled:opacity-40 text-xs text-slate-300 whitespace-nowrap"
            >
              Duplicate Seq
            </button>
          </div>
        </div>

        {/* Scrubber */}
        <input
          type="range"
          min={0}
          max={project.canvas.durationMs}
          step={10}
          value={timeMs}
          onChange={(e) => {
            setPlaying(false);
            setTimeMs(Number(e.target.value));
          }}
          className="w-full accent-sky-500"
        />

        {/* Selected Layer Keyframe Bar + Audio Track Indicators */}
        <div className="space-y-1 max-h-24 overflow-y-auto">
          {selectedLayer && (
            <div className="flex items-center gap-2 text-[11px]">
              <span className="w-24 truncate text-slate-400 shrink-0">{selectedLayer.name}</span>
              <div className="flex-1 h-6 rounded bg-slate-950 border border-slate-800 relative">
                {selectedLayer.keyframes.map((kf) => {
                  const pct = Math.max(0, Math.min(100, (kf.timeMs / Math.max(1, project.canvas.durationMs)) * 100));
                  return (
                    <button
                      key={kf.id}
                      type="button"
                      title={`Keyframe ${(kf.timeMs / 1000).toFixed(2)}s (${kf.easing}) — Click to jump, Shift+Click to delete`}
                      onClick={(e) => {
                        if (e.shiftKey) {
                          updateLayer(selectedLayer.id, {
                            keyframes: selectedLayer.keyframes.filter((k) => k.id !== kf.id),
                          });
                        } else {
                          setPlaying(false);
                          setTimeMs(kf.timeMs);
                        }
                      }}
                      style={{ left: `${pct}%` }}
                      className="absolute top-1/2 -translate-x-1/2 -translate-y-1/2 w-3 h-3 rotate-45 bg-sky-400 hover:bg-amber-300 border border-slate-950"
                    />
                  );
                })}
              </div>
              {selectedLayer.keyframes.length > 0 && (
                <select
                  aria-label="Keyframe easing"
                  value={selectedLayer.keyframes[0]?.easing || 'ease-in-out'}
                  onChange={(e) => {
                    const easing = e.target.value as EasingKind;
                    updateLayer(selectedLayer.id, {
                      keyframes: selectedLayer.keyframes.map((k) => ({ ...k, easing })),
                    });
                  }}
                  className="bg-slate-950 border border-slate-700 rounded px-1.5 py-0.5 text-[11px] text-slate-200"
                >
                  <option value="linear">Linear</option>
                  <option value="ease-in">Ease In</option>
                  <option value="ease-out">Ease Out</option>
                  <option value="ease-in-out">Ease In-Out</option>
                  <option value="bounce">Bounce</option>
                  <option value="elastic">Elastic</option>
                </select>
              )}
            </div>
          )}

          {project.audioTracks.map((track) => {
            const leftPct = Math.min(100, (track.startOffsetMs / Math.max(1, project.canvas.durationMs)) * 100);
            const durMs = Math.max(100, track.trimEndMs - track.trimStartMs);
            const widthPct = Math.min(100 - leftPct, (durMs / Math.max(1, project.canvas.durationMs)) * 100);
            return (
              <div key={track.id} className="flex items-center gap-2 text-[11px]">
                <span className="w-24 truncate text-emerald-400 shrink-0">{track.name}</span>
                <div className="flex-1 h-5 rounded bg-slate-950 border border-slate-800 relative overflow-hidden">
                  <div
                    style={{ left: `${leftPct}%`, width: `${Math.max(4, widthPct)}%` }}
                    className={`absolute top-0.5 bottom-0.5 rounded-sm ${track.muted ? 'bg-slate-700' : 'bg-emerald-600/60 border border-emerald-400/50'}`}
                  />
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

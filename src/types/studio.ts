export type StudioSection =
  | 'dashboard'
  | 'editor'
  | 'sound'
  | 'extractor'
  | 'templates'
  | 'projects'
  | 'export';

export type StudioCategory =
  | 'svg'
  | 'png'
  | 'gif'
  | 'profile-frame'
  | 'gift'
  | 'entry'
  | 'badge'
  | 'effect'
  | 'sound'
  | 'extractor'
  | 'projects'
  | 'export';

export type LayerKind = 'image' | 'svg' | 'svga' | 'shape' | 'text' | 'video' | 'effect';

export type ShapeKind = 'rect' | 'circle' | 'ring' | 'star' | 'heart' | 'diamond' | 'shield' | 'ribbon';

export type TextEffectKind =
  | 'none'
  | 'shimmer'
  | 'wave'
  | 'bounce'
  | 'pulse'
  | 'glow-pulse'
  | 'typewriter'
  | 'rainbow'
  | 'float'
  | 'shake'
  | 'slide-in'
  | 'zoom-pop'
  | 'neon-flicker';

export type EasingKind = 'linear' | 'ease-in' | 'ease-out' | 'ease-in-out' | 'bounce' | 'elastic';

export type BlendModeKind =
  | 'source-over'
  | 'screen'
  | 'lighter'
  | 'multiply'
  | 'overlay'
  | 'soft-light';

export type EffectCategoryId =
  | 'fire'
  | 'lightning'
  | 'glow'
  | 'sparkles'
  | 'smoke'
  | 'rays'
  | 'hearts'
  | 'stars'
  | 'magic'
  | 'explosion'
  | 'float'
  | 'transform'
  | 'fade'
  | 'motion3d';

export interface EffectConfig {
  id: string;
  type: EffectCategoryId;
  name: string;
  enabled: boolean;
  intensity: number; // 0..100
  speed: number; // 0.2..4
  direction: number; // degrees 0..360
  size: number; // 0.2..3
  opacity: number; // 0..1
  durationMs: number;
  color: string;
  secondaryColor: string;
  placement?: 'behind' | 'front';
}

export interface StudioKeyframe {
  id: string;
  timeMs: number;
  x: number;
  y: number;
  scaleX: number;
  scaleY: number;
  rotation: number;
  opacity: number;
  easing: EasingKind;
}

export interface LayerCrop {
  top: number; // 0..45 %
  right: number;
  bottom: number;
  left: number;
}

export interface LayerEdgeFade {
  top: number; // 0..50 %
  right: number;
  bottom: number;
  left: number;
  smoothness: number; // 0..100 %
}

export interface LayerChromaKey {
  enabled: boolean;
  color: string; // hex color, e.g. '#000000'
  tolerance: number; // 1..100
  smoothness: number; // 0..100
}

export interface StudioLayer {
  id: string;
  name: string;
  kind: LayerKind;
  visible: boolean;
  locked: boolean;
  blendMode: BlendModeKind;
  x: number; // center x in canvas px
  y: number; // center y in canvas px
  width: number;
  height: number;
  scaleX: number;
  scaleY: number;
  rotation: number; // degrees
  opacity: number; // 0..1
  crop: LayerCrop;
  edgeFade?: LayerEdgeFade;
  chromaKey?: LayerChromaKey;
  // Asset reference (stored in object/IndexedDB storage, never duplicated as giant raw strings in project DB)
  assetId?: string;
  assetMimeType?: string;
  assetUrl?: string;
  // Inline vector / text / shape properties
  svgMarkup?: string;
  shapeKind?: ShapeKind;
  fillColor?: string;
  fillGradientEnd?: string;
  strokeColor?: string;
  strokeWidth?: number;
  cornerRadius?: number;
  text?: string;
  fontFamily?: string;
  fontSize?: number;
  fontWeight?: number;
  fontStyle?: 'normal' | 'italic';
  textAlign?: 'left' | 'center' | 'right';
  letterSpacing?: number;
  lineHeight?: number;
  textTransform?: 'none' | 'uppercase';
  textFillMode?: 'solid' | 'gradient';
  textGradientAngle?: number;
  shadowColor?: string;
  shadowBlur?: number;
  textShadowOffsetX?: number;
  textShadowOffsetY?: number;
  textBgColor?: string;
  textBgOpacity?: number;
  textBgPadding?: number;
  textBgRadius?: number;
  textEffect?: TextEffectKind;
  textEffectSpeed?: number; // 0.2..4
  textEffectIntensity?: number; // 10..100
  // SVGA metadata
  svgaFps?: number;
  svgaFrameCount?: number;
  svgaDurationMs?: number;
  // Animation & Effects
  keyframes: StudioKeyframe[];
  effects: EffectConfig[];
}

export interface StudioAudioTrack {
  id: string;
  name: string;
  assetId: string;
  mimeType: string;
  durationMs: number;
  startOffsetMs: number;
  trimStartMs: number;
  trimEndMs: number;
  volume: number; // 0..2
  fadeInMs: number;
  fadeOutMs: number;
  loop: boolean;
  muted: boolean;
  waveformPeaks: number[];
  sourceVideoName?: string;
}

export interface StudioCanvasSettings {
  width: number;
  height: number;
  fps: number;
  durationMs: number;
  loop: boolean;
  transparent: boolean;
  backgroundColor: string;
  snapToGrid: boolean;
  gridSize: number;
  showGuides: boolean;
}

export interface StudioProject {
  id: string;
  name: string;
  category: Exclude<StudioCategory, 'sound' | 'extractor' | 'projects' | 'export'>;
  canvas: StudioCanvasSettings;
  layers: StudioLayer[];
  globalEffects: EffectConfig[];
  audioTracks: StudioAudioTrack[];
  thumbnailDataUrl?: string;
  createdAt: number;
  updatedAt: number;
}

export interface StudioExportCapabilities {
  ffmpegAvailable: boolean;
  ffprobeAvailable: boolean;
  formats: {
    svg: boolean;
    png: boolean;
    webp: boolean;
    gif: boolean;
    apng: boolean;
    webmAlpha: boolean;
    mp4: boolean;
    wav: boolean;
    mp3: boolean;
    m4a: boolean;
    ogg: boolean;
  };
  notes: string[];
}

export interface EffectPresetDef {
  type: EffectCategoryId;
  name: string;
  description: string;
  defaultColor: string;
  defaultSecondaryColor: string;
  defaultIntensity: number;
  defaultSpeed: number;
  defaultDirection: number;
  defaultSize: number;
  defaultOpacity: number;
  layerApplicable: boolean;
  group: 'Elements' | 'Light' | 'Particles' | 'Motion';
}

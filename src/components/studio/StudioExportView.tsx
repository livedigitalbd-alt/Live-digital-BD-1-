import React, { useState } from 'react';
import { AlertTriangle, CheckCircle2, Download } from 'lucide-react';
import {
  exportProjectToSvgString,
  mixAudioTracksToWav,
  renderProjectFrame,
  triggerVerifiedDownload,
} from '../../services/studioEngine';
import { getStudioAssetBlob } from '../../services/studioStorage';
import { loadSvgaRuntimeFromBlob, type LoadedSvgaRuntime } from '../../services/studioSvgaPlayer';
import {
  decodeAnimatedImageFromBlob,
  disposeAnimatedImageRuntime,
  type AnimatedImageRuntime,
} from '../../services/studioAnimatedImage';
import { authFetch } from '../../services/privateAuth';
import type { StudioExportCapabilities, StudioProject } from '../../types/studio';

interface StudioExportViewProps {
  project: StudioProject;
  capabilities: StudioExportCapabilities | null;
}

type ExportFormatId = 'svg' | 'png' | 'webp' | 'gif' | 'apng' | 'webm' | 'mp4' | 'wav' | 'mp3';

const FORMAT_SPECS: Array<{
  id: ExportFormatId;
  label: string;
  subtitle: string;
  supportsAlpha: boolean;
  isAnimated: boolean;
  isAudio: boolean;
  caveat: string;
}> = [
  {
    id: 'svg',
    label: 'SVG',
    subtitle: 'Scalable vector graphics with transparent background.',
    supportsAlpha: true,
    isAnimated: true,
    isAudio: false,
    caveat: 'Vector format (not raster PNG). Procedural particle effects are raster-only; shapes, text, images and keyframes export cleanly.',
  },
  {
    id: 'png',
    label: 'PNG',
    subtitle: 'Lossless transparent static image (single frame).',
    supportsAlpha: true,
    isAnimated: false,
    isAudio: false,
    caveat: 'Static PNG cannot contain animation. Use APNG, GIF or WebM for motion.',
  },
  {
    id: 'webp',
    label: 'WebP',
    subtitle: 'Optimized transparent static image (single frame).',
    supportsAlpha: true,
    isAnimated: false,
    isAudio: false,
    caveat: 'Exports the selected keyframe timestamp with full alpha transparency.',
  },
  {
    id: 'gif',
    label: 'GIF',
    subtitle: 'Universal animated image with binary transparency.',
    supportsAlpha: true,
    isAnimated: true,
    isAudio: false,
    caveat: 'GIF supports 1-bit transparency (on/off) and max 256 colors; soft semi-transparent glows may sharpen at edges.',
  },
  {
    id: 'apng',
    label: 'APNG',
    subtitle: 'Animated PNG with full 32-bit smooth RGBA alpha.',
    supportsAlpha: true,
    isAnimated: true,
    isAudio: false,
    caveat: 'Preserves full translucent shadows, glows and flames without GIF color limits.',
  },
  {
    id: 'webm',
    label: 'WebM (VP9 Alpha)',
    subtitle: 'Smooth animated video with real alpha transparency & audio.',
    supportsAlpha: true,
    isAnimated: true,
    isAudio: false,
    caveat: 'Uses VP9 yuva420p for true alpha transparency plus Opus audio when tracks are attached.',
  },
  {
    id: 'mp4',
    label: 'MP4 (H.264)',
    subtitle: 'Standard video with AAC audio and solid background.',
    supportsAlpha: false,
    isAnimated: true,
    isAudio: false,
    caveat: 'Standard MP4 does not support alpha transparency; a solid background color will be composited.',
  },
  {
    id: 'wav',
    label: 'WAV',
    subtitle: 'Uncompressed 16-bit PCM stereo audio mixdown.',
    supportsAlpha: false,
    isAnimated: false,
    isAudio: true,
    caveat: 'Exports all unmuted timeline audio tracks synced with trim, fades and volume.',
  },
  {
    id: 'mp3',
    label: 'MP3',
    subtitle: 'Compressed 192 kbps stereo audio mixdown.',
    supportsAlpha: false,
    isAnimated: false,
    isAudio: true,
    caveat: 'Requires server ffmpeg libmp3lame encoder.',
  },
];

async function preloadProjectImages(project: StudioProject): Promise<Map<string, HTMLImageElement>> {
  const cache = new Map<string, HTMLImageElement>();
  for (const layer of project.layers) {
    if ((layer.kind === 'image' || layer.kind === 'svg') && layer.assetId) {
      const blob = await getStudioAssetBlob(layer.assetId);
      if (!blob) continue;
      const url = URL.createObjectURL(blob);
      await new Promise<void>((resolve) => {
        const img = new Image();
        img.onload = () => {
          cache.set(layer.assetId!, img);
          URL.revokeObjectURL(url);
          resolve();
        };
        img.onerror = () => {
          URL.revokeObjectURL(url);
          resolve();
        };
        img.src = url;
      });
    }
  }
  return cache;
}

async function preloadProjectSvgas(project: StudioProject): Promise<Map<string, LoadedSvgaRuntime>> {
  const cache = new Map<string, LoadedSvgaRuntime>();
  for (const layer of project.layers) {
    if (layer.kind === 'svga' && layer.assetId) {
      const blob = await getStudioAssetBlob(layer.assetId);
      if (!blob) continue;
      try {
        const runtime = await loadSvgaRuntimeFromBlob(blob);
        cache.set(layer.assetId, runtime);
      } catch {
        // Skip unreadable SVGA
      }
    }
  }
  return cache;
}

async function preloadProjectAnimatedImages(project: StudioProject): Promise<Map<string, AnimatedImageRuntime>> {
  const cache = new Map<string, AnimatedImageRuntime>();
  for (const layer of project.layers) {
    if (layer.kind === 'image' && layer.assetId) {
      const blob = await getStudioAssetBlob(layer.assetId);
      if (!blob) continue;
      try {
        const anim = await decodeAnimatedImageFromBlob(blob, layer.assetMimeType || blob.type);
        if (anim) cache.set(layer.assetId, anim);
      } catch {
        // Fallback to static imageCache
      }
    }
  }
  return cache;
}

export function StudioExportView({ project, capabilities }: StudioExportViewProps) {
  const [format, setFormat] = useState<ExportFormatId>('png');
  const [width, setWidth] = useState(project.canvas.width);
  const [height, setHeight] = useState(project.canvas.height);
  const [fps, setFps] = useState(project.canvas.fps);
  const [durationMs, setDurationMs] = useState(project.canvas.durationMs);
  const [quality, setQuality] = useState(88);
  const [loop, setLoop] = useState(project.canvas.loop);
  const [transparent, setTransparent] = useState(project.canvas.transparent);
  const [bgColor, setBgColor] = useState(project.canvas.backgroundColor || '#0f172a');
  const [staticTimeMs, setStaticTimeMs] = useState(Math.min(400, project.canvas.durationMs * 0.25));
  const [includeAudio, setIncludeAudio] = useState(project.audioTracks.length > 0);
  const [filename, setFilename] = useState(
    project.name.replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 50) || 'live-digital-asset'
  );

  const [exporting, setExporting] = useState(false);
  const [progress, setProgress] = useState(0);
  const [statusText, setStatusText] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [lastSuccess, setLastSuccess] = useState<{
    filename: string;
    sizeBytes: number;
    url: string;
    mime: string;
  } | null>(null);

  const spec = FORMAT_SPECS.find((s) => s.id === format) || FORMAT_SPECS[0];

  const isFormatSupported = (id: ExportFormatId): boolean => {
    if (!capabilities) return true;
    if (id === 'webm') return Boolean(capabilities.formats.webmAlpha);
    return Boolean(capabilities.formats[id]);
  };

  const handleExport = async () => {
    if (exporting) return;
    setError(null);
    setProgress(0);
    setStatusText('Preparing export...');
    setExporting(true);

    try {
      const baseName = filename.replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 60) || 'asset';

      if (format === 'wav' || format === 'mp3') {
        setStatusText('Mixing audio tracks...');
        setProgress(40);
        const wav = await mixAudioTracksToWav(project.audioTracks, durationMs, getStudioAssetBlob);
        if (!wav) throw new Error('No unmuted audio tracks are attached to this project.');
        let finalBlob = wav;
        if (format === 'mp3') {
          const res = await authFetch(
            `/api/studio/convert-audio?format=mp3&name=${encodeURIComponent(baseName)}`,
            {
              method: 'POST',
              headers: { 'Content-Type': 'audio/wav' },
              body: wav,
            }
          );
          if (!res.ok) {
            const errJson = (await res.json().catch(() => ({}))) as { error?: string };
            throw new Error(errJson.error || `MP3 export failed (HTTP ${res.status}).`);
          }
          finalBlob = await res.blob();
        }
        const outName = `${baseName}.${format}`;
        await triggerVerifiedDownload(finalBlob, outName);
        if (lastSuccess?.url) URL.revokeObjectURL(lastSuccess.url);
        setLastSuccess({
          filename: outName,
          sizeBytes: finalBlob.size,
          url: URL.createObjectURL(finalBlob),
          mime: finalBlob.type,
        });
        setProgress(100);
        setStatusText('Export verified and downloaded.');
        return;
      }

      if (format === 'svg') {
        setStatusText('Building scalable transparent SVG...');
        setProgress(50);
        const svgStr = await exportProjectToSvgString(project, getStudioAssetBlob, {
          width,
          height,
          transparent,
          backgroundColor: bgColor,
          includeAnimation: true,
        });
        const blob = new Blob([svgStr], { type: 'image/svg+xml;charset=utf-8' });
        const outName = `${baseName}.svg`;
        await triggerVerifiedDownload(blob, outName);
        if (lastSuccess?.url) URL.revokeObjectURL(lastSuccess.url);
        setLastSuccess({
          filename: outName,
          sizeBytes: blob.size,
          url: URL.createObjectURL(blob),
          mime: 'image/svg+xml',
        });
        setProgress(100);
        setStatusText('SVG generated and downloaded.');
        return;
      }

      setStatusText('Loading layer assets...');
      const imageCache = await preloadProjectImages(project);
      const animatedImageCache = await preloadProjectAnimatedImages(project);
      const svgaCache = await preloadProjectSvgas(project);

      try {
      if (format === 'png' || format === 'webp') {
        setStatusText(`Rendering ${format.toUpperCase()} frame...`);
        setProgress(55);
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        if (!ctx) throw new Error('Canvas 2D context is unavailable.');
        ctx.scale(width / project.canvas.width, height / project.canvas.height);
        renderProjectFrame(ctx, project, staticTimeMs, {
          includeCheckerboard: false,
          forceTransparent: transparent,
          overrideBackgroundColor: bgColor,
          imageCache,
          animatedImageCache,
          svgaCache,
        });
        const mime = format === 'png' ? 'image/png' : 'image/webp';
        const blob = await new Promise<Blob>((resolve, reject) => {
          canvas.toBlob(
            (b) => (b && b.size > 0 ? resolve(b) : reject(new Error(`${format.toUpperCase()} encoding returned empty data.`))),
            mime,
            format === 'webp' ? quality / 100 : undefined
          );
        });
        const outName = `${baseName}.${format}`;
        await triggerVerifiedDownload(blob, outName);
        if (lastSuccess?.url) URL.revokeObjectURL(lastSuccess.url);
        setLastSuccess({
          filename: outName,
          sizeBytes: blob.size,
          url: URL.createObjectURL(blob),
          mime,
        });
        setProgress(100);
        setStatusText(`${format.toUpperCase()} generated and downloaded.`);
        return;
      }

      // Server-encoded animated formats: GIF / APNG / WebM Alpha / MP4
      const clampedFps = Math.max(1, Math.min(60, fps));
      const frameCount = Math.min(240, Math.max(2, Math.round((durationMs / 1000) * clampedFps)));
      const effectiveTransparent = format === 'mp4' ? false : transparent;

      setStatusText(`Starting ${format.toUpperCase()} encoder (${frameCount} frames)...`);
      const startRes = await authFetch('/api/studio/export-sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          width,
          height,
          fps: clampedFps,
          loop,
          transparent: effectiveTransparent,
          backgroundColor: bgColor,
          quality,
        }),
      });
      if (!startRes.ok) {
        const errData = (await startRes.json().catch(() => ({}))) as { error?: string };
        throw new Error(errData.error || `Failed to start export session (HTTP ${startRes.status}).`);
      }
      const { id: sessionId } = (await startRes.json()) as { id: string };

      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('Canvas 2D context is unavailable.');

      for (let i = 0; i < frameCount; i++) {
        const tMs = (i / Math.max(1, frameCount - 1)) * durationMs;
        ctx.save();
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.clearRect(0, 0, width, height);
        ctx.scale(width / project.canvas.width, height / project.canvas.height);
        renderProjectFrame(ctx, project, tMs, {
          includeCheckerboard: false,
          forceTransparent: effectiveTransparent,
          overrideBackgroundColor: bgColor,
          imageCache,
          animatedImageCache,
          svgaCache,
        });
        ctx.restore();

        const pngBlob = await new Promise<Blob>((resolve, reject) => {
          canvas.toBlob(
            (b) => (b ? resolve(b) : reject(new Error(`Failed to render frame ${i + 1}`))),
            'image/png'
          );
        });

        const frameRes = await authFetch(`/api/studio/export-sessions/${sessionId}/frame/${i}`, {
          method: 'POST',
          headers: { 'Content-Type': 'image/png' },
          body: pngBlob,
        });
        if (!frameRes.ok) {
          throw new Error(`Frame ${i + 1} upload failed.`);
        }
        setProgress(Math.round(((i + 1) / frameCount) * 75));
        setStatusText(`Rendering & uploading frame ${i + 1}/${frameCount}...`);
      }

      if (includeAudio && (format === 'webm' || format === 'mp4') && project.audioTracks.length > 0) {
        setStatusText('Mixing synced audio tracks...');
        const wav = await mixAudioTracksToWav(project.audioTracks, durationMs, getStudioAssetBlob);
        if (wav) {
          await authFetch(`/api/studio/export-sessions/${sessionId}/audio`, {
            method: 'POST',
            headers: { 'Content-Type': 'audio/wav' },
            body: wav,
          });
        }
      }

      setProgress(86);
      setStatusText(`Encoding final ${format.toUpperCase()} file...`);
      const finishRes = await authFetch(`/api/studio/export-sessions/${sessionId}/finish`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ format, filename: baseName }),
      });
      if (!finishRes.ok) {
        const errData = (await finishRes.json().catch(() => ({}))) as { error?: string };
        throw new Error(errData.error || `Encoding failed (HTTP ${finishRes.status}).`);
      }

      const finalBlob = await finishRes.blob();
      if (!finalBlob || finalBlob.size === 0) {
        throw new Error('Server returned an empty export file.');
      }
      const outName = `${baseName}.${format}`;
      await triggerVerifiedDownload(finalBlob, outName);
      if (lastSuccess?.url) URL.revokeObjectURL(lastSuccess.url);
      setLastSuccess({
        filename: outName,
        sizeBytes: finalBlob.size,
        url: URL.createObjectURL(finalBlob),
        mime: finalBlob.type,
      });
      setProgress(100);
      setStatusText(`${format.toUpperCase()} verified and downloaded.`);
      } finally {
        for (const anim of animatedImageCache.values()) {
          disposeAnimatedImageRuntime(anim);
        }
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Export failed.');
      setStatusText('');
    } finally {
      setExporting(false);
    }
  };

  return (
    <div className="p-4 sm:p-6 lg:p-8 max-w-5xl mx-auto space-y-6">
      <div className="border-b border-slate-800 pb-5 space-y-1">
        <h1 className="text-xl sm:text-2xl font-bold text-white">Export Center</h1>
        <p className="text-sm text-slate-400">
          Export &ldquo;{project.name}&rdquo; in verified vector, transparent image, animation, video or audio formats. Checkerboard previews are never included in exported files.
        </p>
      </div>

      {/* Format Selector Grid */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
        {FORMAT_SPECS.map((item) => {
          const supported = isFormatSupported(item.id);
          const active = format === item.id;
          return (
            <button
              key={item.id}
              type="button"
              disabled={!supported}
              onClick={() => setFormat(item.id)}
              className={`text-left p-4 rounded-xl border transition-colors disabled:opacity-40 ${
                active
                  ? 'border-sky-500 bg-sky-500/10'
                  : 'border-slate-800 bg-slate-900 hover:border-slate-700'
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-sm font-semibold text-white">{item.label}</span>
                <span className="text-[11px] text-slate-400">
                  {!supported
                    ? 'Unavailable'
                    : item.supportsAlpha
                      ? 'Alpha OK'
                      : item.isAudio
                        ? 'Audio'
                        : 'Opaque'}
                </span>
              </div>
              <p className="mt-1 text-xs text-slate-400">{item.subtitle}</p>
            </button>
          );
        })}
      </div>

      {/* Configuration Panel */}
      <div className="rounded-xl bg-slate-900 border border-slate-800 p-5 space-y-5">
        <div className="p-3 rounded-lg bg-slate-950 border border-slate-800 text-xs text-slate-300">
          {spec.caveat}
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3.5 text-xs">
          <label className="space-y-1 sm:col-span-2">
            <span className="text-slate-400">Output Filename</span>
            <input
              type="text"
              value={filename}
              onChange={(e) => setFilename(e.target.value)}
              className="w-full min-h-[40px] px-3 rounded-lg bg-slate-950 border border-slate-700 text-sm text-white focus:border-sky-500 focus:outline-none"
            />
          </label>

          {!spec.isAudio && (
            <>
              <label className="space-y-1">
                <span className="text-slate-400">Width (px)</span>
                <input
                  type="number"
                  min={16}
                  max={4096}
                  value={width}
                  onChange={(e) => setWidth(Math.max(16, Math.min(4096, Number(e.target.value) || 512)))}
                  className="w-full min-h-[40px] px-3 rounded-lg bg-slate-950 border border-slate-700 text-sm text-white tabular-nums focus:border-sky-500 focus:outline-none"
                />
              </label>
              <label className="space-y-1">
                <span className="text-slate-400">Height (px)</span>
                <input
                  type="number"
                  min={16}
                  max={4096}
                  value={height}
                  onChange={(e) => setHeight(Math.max(16, Math.min(4096, Number(e.target.value) || 512)))}
                  className="w-full min-h-[40px] px-3 rounded-lg bg-slate-950 border border-slate-700 text-sm text-white tabular-nums focus:border-sky-500 focus:outline-none"
                />
              </label>
            </>
          )}

          {spec.isAnimated && (
            <>
              <label className="space-y-1">
                <span className="text-slate-400">Frame Rate (FPS)</span>
                <input
                  type="number"
                  min={1}
                  max={60}
                  value={fps}
                  onChange={(e) => setFps(Math.max(1, Math.min(60, Number(e.target.value) || 24)))}
                  className="w-full min-h-[40px] px-3 rounded-lg bg-slate-950 border border-slate-700 text-sm text-white tabular-nums focus:border-sky-500 focus:outline-none"
                />
              </label>
              <label className="space-y-1">
                <span className="text-slate-400">Duration (ms)</span>
                <input
                  type="number"
                  min={200}
                  max={15000}
                  step={100}
                  value={durationMs}
                  onChange={(e) => setDurationMs(Math.max(200, Math.min(15000, Number(e.target.value) || 3000)))}
                  className="w-full min-h-[40px] px-3 rounded-lg bg-slate-950 border border-slate-700 text-sm text-white tabular-nums focus:border-sky-500 focus:outline-none"
                />
              </label>
            </>
          )}

          {!spec.isAnimated && !spec.isAudio && (
            <label className="space-y-1">
              <span className="text-slate-400">Capture Time (ms)</span>
              <input
                type="number"
                min={0}
                max={project.canvas.durationMs}
                step={50}
                value={staticTimeMs}
                onChange={(e) => setStaticTimeMs(Math.max(0, Number(e.target.value) || 0))}
                className="w-full min-h-[40px] px-3 rounded-lg bg-slate-950 border border-slate-700 text-sm text-white tabular-nums focus:border-sky-500 focus:outline-none"
              />
            </label>
          )}

          {!spec.isAudio && format !== 'svg' && format !== 'png' && (
            <label className="space-y-1">
              <span className="text-slate-400 tabular-nums">Quality ({quality}%)</span>
              <input
                type="range"
                min={20}
                max={100}
                value={quality}
                onChange={(e) => setQuality(Number(e.target.value))}
                className="w-full accent-sky-500 mt-2"
              />
            </label>
          )}
        </div>

        {!spec.isAudio && (
          <div className="flex flex-wrap items-center gap-5 text-xs text-slate-300">
            {spec.supportsAlpha && (
              <label className="inline-flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={transparent}
                  onChange={(e) => setTransparent(e.target.checked)}
                  className="accent-sky-500"
                />
                <span>Preserve transparent background</span>
              </label>
            )}

            {(!spec.supportsAlpha || !transparent) && (
              <label className="inline-flex items-center gap-2">
                <span className="text-slate-400">Background</span>
                <input
                  type="color"
                  value={bgColor}
                  onChange={(e) => setBgColor(e.target.value)}
                  className="w-8 h-7 rounded bg-transparent border border-slate-700 cursor-pointer"
                />
              </label>
            )}

            {spec.isAnimated && (
              <label className="inline-flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={loop}
                  onChange={(e) => setLoop(e.target.checked)}
                  className="accent-sky-500"
                />
                <span>Loop animation</span>
              </label>
            )}

            {(format === 'webm' || format === 'mp4') && project.audioTracks.length > 0 && (
              <label className="inline-flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={includeAudio}
                  onChange={(e) => setIncludeAudio(e.target.checked)}
                  className="accent-sky-500"
                />
                <span>Include synced audio ({project.audioTracks.length} track)</span>
              </label>
            )}
          </div>
        )}

        {error && (
          <div className="p-3 rounded-lg bg-rose-950/60 border border-rose-900 text-xs text-rose-200 flex items-start gap-2">
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
            <span>{error}</span>
          </div>
        )}

        {exporting && (
          <div className="space-y-1.5">
            <div className="h-2 rounded-full bg-slate-800 overflow-hidden">
              <div
                className="h-full bg-sky-500 transition-all duration-150"
                style={{ width: `${progress}%` }}
              />
            </div>
            <p className="text-xs text-slate-400 tabular-nums">
              {statusText} ({progress}%)
            </p>
          </div>
        )}

        <button
          type="button"
          disabled={exporting || !isFormatSupported(format)}
          onClick={() => void handleExport()}
          className="w-full sm:w-auto min-h-[44px] px-6 py-2.5 rounded-lg bg-sky-500 hover:bg-sky-400 disabled:opacity-50 text-sm font-semibold text-slate-950 inline-flex items-center justify-center gap-2 transition-colors"
        >
          <Download className="w-4 h-4" />
          <span>{exporting ? 'Exporting...' : `Export & Download ${spec.label}`}</span>
        </button>
      </div>

      {/* Verified Output Preview */}
      {lastSuccess && (
        <div className="rounded-xl bg-slate-900 border border-emerald-900/70 p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-emerald-300 text-sm font-medium">
              <CheckCircle2 className="w-4 h-4" />
              <span>{lastSuccess.filename}</span>
            </div>
            <span className="text-xs text-slate-400 tabular-nums">
              {(lastSuccess.sizeBytes / 1024).toFixed(1)} KB · Verified
            </span>
          </div>

          {lastSuccess.mime.startsWith('image/') && (
            <div className="rounded-lg bg-slate-950 border border-slate-800 p-4 flex items-center justify-center max-h-64 overflow-hidden">
              <img src={lastSuccess.url} alt={lastSuccess.filename} className="max-h-56 object-contain" />
            </div>
          )}
          {lastSuccess.mime.startsWith('video/') && (
            <video src={lastSuccess.url} controls loop autoPlay muted playsInline className="w-full max-h-64 rounded-lg bg-black" />
          )}
          {lastSuccess.mime.startsWith('audio/') && (
            <audio src={lastSuccess.url} controls className="w-full" />
          )}
        </div>
      )}
    </div>
  );
}

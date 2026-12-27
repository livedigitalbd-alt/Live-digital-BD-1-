import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  FileUp,
  Film,
  Music,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  Volume2,
  X,
} from 'lucide-react';
import { authFetch } from '../services/privateAuth';
import {
  parseSvgaBinary,
  type ParsedSvgaMovie,
} from '../services/svgaEncoder';
import { triggerVerifiedDownload } from '../services/studioEngine';
import { formatBytes } from '../services/urlUtils';
import { SvgaCanvasPlayer } from './SvgaCanvasPlayer';

type ResolutionPreset = 'original' | '720p' | '1080p' | '2k' | '4k' | '8k' | 'custom';
type ClarityPreset = 'natural' | 'crisp' | 'ultra';
type OutputFormat = 'original' | 'svga' | 'mp4' | 'webm' | 'gif' | 'webp' | 'png' | 'jpg';
type AudioMode = 'keep' | 'replace' | 'mix' | 'mute';

interface HdMediaInfo {
  mediaType: 'image' | 'animated-image' | 'svg' | 'svga' | 'video';
  format: string;
  ext: string;
  width: number;
  height: number;
  fps: number;
  durationSec: number;
  frameCount: number;
  hasAudio: boolean;
  hasAlpha: boolean;
  sizeBytes: number;
}

interface ProcessedResult {
  filename: string;
  format: string;
  mime: string;
  blob: Blob;
  previewUrl: string;
  width: number;
  height: number;
  hasAudio: boolean;
  hasAlpha: boolean;
  durationSec: number;
  summary: string;
  svgaMovie?: ParsedSvgaMovie;
  svgaValid?: boolean;
}

interface HdStudioViewProps {
  onNotify?: (message: string, tone?: 'info' | 'success' | 'error') => void;
  onSaveSvga?: (opts: {
    bytes: Uint8Array;
    filename: string;
    sourceUrl?: string;
    movie: ParsedSvgaMovie;
  }) => { started: boolean; message?: string };
}

const CHUNK_SIZE_BYTES = 4 * 1024 * 1024; // 4 MB chunks (safe across Cloud Run / proxies)

const RESOLUTION_OPTIONS: Array<{ id: ResolutionPreset; label: string; hint: string }> = [
  { id: 'original', label: 'Original', hint: 'Keep size' },
  { id: '720p', label: 'HD 720p', hint: '1280px' },
  { id: '1080p', label: 'Full HD', hint: '1920px' },
  { id: '2k', label: '2K QHD', hint: '2560px' },
  { id: '4k', label: '4K UHD', hint: '3840px' },
  { id: '8k', label: '8K Max', hint: '7680px' },
  { id: 'custom', label: 'Custom', hint: 'W × H' },
];

const OUTPUT_FORMATS: Array<{ id: OutputFormat; label: string; detail: string }> = [
  { id: 'original', label: 'Original', detail: 'Same type' },
  { id: 'svga', label: 'SVGA 2.0', detail: 'With MP3' },
  { id: 'mp4', label: 'MP4 Video', detail: 'H.264 + AAC' },
  { id: 'webm', label: 'WebM', detail: 'VP9 Alpha' },
  { id: 'gif', label: 'GIF', detail: 'Animated' },
  { id: 'webp', label: 'WebP', detail: 'HD / Alpha' },
  { id: 'png', label: 'PNG', detail: 'Lossless' },
  { id: 'jpg', label: 'JPG', detail: 'Photo HD' },
];

function getFileExt(name: string, fallback: string): string {
  const m = name.toLowerCase().match(/\.([a-z0-9]+)$/);
  return m?.[1] || fallback;
}

function getBaseName(name: string): string {
  const cleaned = name
    .replace(/\.[a-z0-9]{1,8}$/i, '')
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .replace(/^[_.-]+/, '')
    .slice(0, 60);
  return cleaned || 'enhanced';
}

function computeEstimatedDims(
  info: HdMediaInfo | null,
  resolution: ResolutionPreset,
  outputFormat: OutputFormat,
  customWidth: number,
  customHeight: number
): { width: number; height: number } | null {
  if (!info) return null;
  const maxAllowed =
    outputFormat === 'gif' || outputFormat === 'svga'
      ? 1440
      : outputFormat === 'webp' && info.mediaType !== 'image'
        ? 1920
        : 7680;
  const requireEven = outputFormat === 'mp4' || outputFormat === 'webm' || outputFormat === 'svga';

  let w = info.width;
  let h = info.height;
  if (resolution === 'custom') {
    w = Math.max(64, Math.min(maxAllowed, Math.round(customWidth || w)));
    h = Math.max(64, Math.min(maxAllowed, Math.round(customHeight || h)));
  } else if (resolution !== 'original') {
    const longTarget =
      resolution === '720p'
        ? 1280
        : resolution === '1080p'
          ? 1920
          : resolution === '2k'
            ? 2560
            : resolution === '4k'
              ? 3840
              : 7680;
    const capped = Math.min(longTarget, maxAllowed);
    const scale = capped / Math.max(info.width, info.height);
    w = Math.max(64, Math.round(info.width * scale));
    h = Math.max(64, Math.round(info.height * scale));
  }
  w = Math.min(maxAllowed, w);
  h = Math.min(maxAllowed, h);
  if (requireEven) {
    w = w % 2 === 0 ? w : Math.max(64, w - 1);
    h = h % 2 === 0 ? h : Math.max(64, h - 1);
  }
  return { width: w, height: h };
}

export function HdStudioView({ onNotify, onSaveSvga }: HdStudioViewProps) {
  const sourceInputRef = useRef<HTMLInputElement | null>(null);
  const audioInputRef = useRef<HTMLInputElement | null>(null);
  const sessionIdRef = useRef<string | null>(null);

  const [sessionId, setSessionId] = useState<string | null>(null);
  const [sourceFile, setSourceFile] = useState<File | null>(null);
  const [sourcePreviewUrl, setSourcePreviewUrl] = useState<string | null>(null);
  const [sourceSvgaMovie, setSourceSvgaMovie] = useState<ParsedSvgaMovie | null>(null);
  const [sourceInfo, setSourceInfo] = useState<HdMediaInfo | null>(null);
  const [uploadingSource, setUploadingSource] = useState(false);

  const [audioFile, setAudioFile] = useState<File | null>(null);
  const [audioPreviewUrl, setAudioPreviewUrl] = useState<string | null>(null);
  const [uploadingAudio, setUploadingAudio] = useState(false);
  const audioFileRef = useRef<File | null>(null);
  const sourceInfoRef = useRef<HdMediaInfo | null>(null);

  useEffect(() => {
    audioFileRef.current = audioFile;
  }, [audioFile]);

  useEffect(() => {
    sourceInfoRef.current = sourceInfo;
  }, [sourceInfo]);

  const [resolution, setResolution] = useState<ResolutionPreset>('1080p');
  const [customWidth, setCustomWidth] = useState(1920);
  const [customHeight, setCustomHeight] = useState(1080);
  const [clarity, setClarity] = useState<ClarityPreset>('crisp');
  const [denoise, setDenoise] = useState(false);
  const [outputFormat, setOutputFormat] = useState<OutputFormat>('original');
  const [outputFilename, setOutputFilename] = useState('enhanced_hd');
  const [backgroundColor, setBackgroundColor] = useState('#0f172a');

  const [audioMode, setAudioMode] = useState<AudioMode>('keep');
  const [audioVolume, setAudioVolume] = useState(100);
  const [originalVolume, setOriginalVolume] = useState(100);
  const [audioTrimStartSec, setAudioTrimStartSec] = useState(0);
  const [loopAudio, setLoopAudio] = useState(true);
  const [fadeOut, setFadeOut] = useState(true);

  const [processing, setProcessing] = useState(false);
  const [progress, setProgress] = useState(0);
  const [stage, setStage] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<ProcessedResult | null>(null);
  const [serverAvailable, setServerAvailable] = useState<boolean>(true);

  useEffect(() => {
    let active = true;
    authFetch('/api/hd-studio/capabilities')
      .then((res) => res.json())
      .then((data: { ffmpegAvailable?: boolean }) => {
        if (active) setServerAvailable(Boolean(data?.ffmpegAvailable));
      })
      .catch(() => {
        if (active) setServerAvailable(false);
      });
    return () => {
      active = false;
      if (sessionIdRef.current) {
        void authFetch(`/api/hd-studio/sessions/${sessionIdRef.current}`, { method: 'DELETE' }).catch(() => {});
      }
    };
  }, []);

  useEffect(() => {
    return () => {
      if (sourcePreviewUrl) URL.revokeObjectURL(sourcePreviewUrl);
    };
  }, [sourcePreviewUrl]);

  useEffect(() => {
    return () => {
      if (audioPreviewUrl) URL.revokeObjectURL(audioPreviewUrl);
    };
  }, [audioPreviewUrl]);

  useEffect(() => {
    return () => {
      if (result?.previewUrl) URL.revokeObjectURL(result.previewUrl);
    };
  }, [result]);

  const ensureSession = async (): Promise<string> => {
    if (sessionIdRef.current) return sessionIdRef.current;
    const res = await authFetch('/api/hd-studio/sessions', { method: 'POST' });
    if (!res.ok) {
      throw new Error(`Could not start processing session (HTTP ${res.status}).`);
    }
    const data = (await res.json()) as { id: string };
    sessionIdRef.current = data.id;
    setSessionId(data.id);
    return data.id;
  };

  const uploadFileInChunks = async (
    sid: string,
    file: File,
    role: 'source' | 'audio',
    ext: string,
    onPct?: (pct: number) => void
  ): Promise<void> => {
    const total = file.size;
    let offset = 0;
    while (offset < total) {
      const end = Math.min(total, offset + CHUNK_SIZE_BYTES);
      const slice = file.slice(offset, end);
      const qs = new URLSearchParams({
        role,
        ext,
        offset: String(offset),
        name: file.name,
      });
      const res = await authFetch(`/api/hd-studio/sessions/${sid}/chunk?${qs.toString()}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: slice,
      });
      if (!res.ok) {
        const errJson = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(errJson?.error || `Upload failed at chunk ${offset} (HTTP ${res.status}).`);
      }
      offset = end;
      onPct?.(Math.round((offset / total) * 100));
    }
  };

  const handleSelectSource = async (file: File) => {
    setError(null);
    setResult(null);
    setSourceInfo(null);
    setSourceSvgaMovie(null);
    setSourceFile(file);
    setOutputFilename(`${getBaseName(file.name)}_hd`);

    if (sourcePreviewUrl) URL.revokeObjectURL(sourcePreviewUrl);
    const previewUrl = URL.createObjectURL(file);
    setSourcePreviewUrl(previewUrl);

    const ext = getFileExt(file.name, 'mp4');
    if (ext === 'svga') {
      try {
        const buf = new Uint8Array(await file.arrayBuffer());
        setSourceSvgaMovie(parseSvgaBinary(buf));
      } catch {
        // Let server inspect report exact error
      }
    }

    setUploadingSource(true);
    setProgress(0);
    setStage('Uploading media...');
    try {
      const sid = await ensureSession();
      await uploadFileInChunks(sid, file, 'source', ext, (pct) => {
        setProgress(pct);
        setStage(`Uploading source file... ${pct}%`);
      });
      setStage('Inspecting dimensions & audio...');
      const inspectRes = await authFetch(`/api/hd-studio/sessions/${sid}/inspect`, { method: 'POST' });
      const data = (await inspectRes.json()) as { info?: HdMediaInfo; error?: string };
      if (!inspectRes.ok || !data.info) {
        throw new Error(data.error || 'Unable to inspect uploaded file.');
      }
      setSourceInfo(data.info);
      sourceInfoRef.current = data.info;
      setCustomWidth(data.info.width);
      setCustomHeight(data.info.height);
      if (audioFileRef.current) {
        setAudioMode(data.info.hasAudio ? 'mix' : 'replace');
      }
      setStage('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to upload source file.');
      setStage('');
    } finally {
      setUploadingSource(false);
    }
  };

  const handleSelectAudio = async (file: File) => {
    setError(null);
    setAudioFile(file);
    audioFileRef.current = file;
    if (audioPreviewUrl) URL.revokeObjectURL(audioPreviewUrl);
    setAudioPreviewUrl(URL.createObjectURL(file));
    setAudioMode(sourceInfoRef.current?.hasAudio ? 'mix' : 'replace');

    setUploadingAudio(true);
    try {
      const sid = await ensureSession();
      const ext = getFileExt(file.name, 'mp3');
      await uploadFileInChunks(sid, file, 'audio', ext);
      onNotify?.(`Audio track attached: ${file.name}`, 'success');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to upload audio track.');
      setAudioFile(null);
    } finally {
      setUploadingAudio(false);
    }
  };

  const handleRemoveAudio = async () => {
    setAudioFile(null);
    if (audioPreviewUrl) {
      URL.revokeObjectURL(audioPreviewUrl);
      setAudioPreviewUrl(null);
    }
    setAudioMode('keep');
    if (sessionIdRef.current) {
      await authFetch(`/api/hd-studio/sessions/${sessionIdRef.current}/audio`, { method: 'DELETE' }).catch(() => {});
    }
  };

  const handleResetAll = async () => {
    if (sessionIdRef.current) {
      void authFetch(`/api/hd-studio/sessions/${sessionIdRef.current}`, { method: 'DELETE' }).catch(() => {});
      sessionIdRef.current = null;
      setSessionId(null);
    }
    setSourceFile(null);
    setSourceInfo(null);
    setSourceSvgaMovie(null);
    if (sourcePreviewUrl) URL.revokeObjectURL(sourcePreviewUrl);
    setSourcePreviewUrl(null);
    setAudioFile(null);
    if (audioPreviewUrl) URL.revokeObjectURL(audioPreviewUrl);
    setAudioPreviewUrl(null);
    setResult(null);
    setError(null);
    setProgress(0);
    setStage('');
  };

  const estimatedDims = useMemo(
    () => computeEstimatedDims(sourceInfo, resolution, outputFormat, customWidth, customHeight),
    [sourceInfo, resolution, outputFormat, customWidth, customHeight]
  );

  const handleProcess = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!sessionId || !sourceFile || processing || uploadingSource || uploadingAudio) return;

    setError(null);
    setProcessing(true);
    setProgress(15);
    setStage('Enhancing resolution & syncing audio...');

    try {
      const progressTimer = window.setInterval(() => {
        setProgress((prev) => (prev < 88 ? prev + 6 : prev));
      }, 900);

      let res: Response;
      try {
        res = await authFetch(`/api/hd-studio/sessions/${sessionId}/process`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            outputFormat,
            resolution,
            customWidth,
            customHeight,
            clarity,
            denoise,
            audioMode,
            audioVolume,
            originalVolume,
            audioTrimStartSec,
            loopAudio,
            fadeOut,
            backgroundColor,
            filename: outputFilename || getBaseName(sourceFile.name),
          }),
        });
      } finally {
        window.clearInterval(progressTimer);
      }

      if (!res.ok) {
        const errJson = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(errJson?.error || `Enhancement failed (HTTP ${res.status}).`);
      }

      setProgress(94);
      setStage('Preparing preview & download...');
      const blob = await res.blob();
      if (!blob || blob.size === 0) throw new Error('Encoder returned an empty output file.');

      const outFmt = (res.headers.get('X-Output-Format') || outputFormat || 'mp4').toLowerCase();
      const outW = Number(res.headers.get('X-Output-Width') || estimatedDims?.width || 0);
      const outH = Number(res.headers.get('X-Output-Height') || estimatedDims?.height || 0);
      const hasAudio = res.headers.get('X-Output-Has-Audio') === 'true';
      const hasAlpha = res.headers.get('X-Output-Has-Alpha') === 'true';
      const durationSec = Number(res.headers.get('X-Output-Duration-Sec') || '0');
      const summaryRaw = res.headers.get('X-Output-Summary');
      const summary = summaryRaw ? decodeURIComponent(summaryRaw) : `HD ${outFmt.toUpperCase()}`;
      const svgaValid = res.headers.get('X-Svga-Integrity') === 'true';
      const finalName = `${getBaseName(outputFilename || sourceFile.name)}.${outFmt}`;

      let svgaMovie: ParsedSvgaMovie | undefined;
      if (outFmt === 'svga') {
        const bytes = new Uint8Array(await blob.arrayBuffer());
        svgaMovie = parseSvgaBinary(bytes);
      }

      const previewUrl = URL.createObjectURL(blob);
      setResult({
        filename: finalName,
        format: outFmt,
        mime: blob.type || res.headers.get('Content-Type') || 'application/octet-stream',
        blob,
        previewUrl,
        width: outW,
        height: outH,
        hasAudio,
        hasAlpha,
        durationSec,
        summary,
        svgaMovie,
        svgaValid: outFmt === 'svga' ? svgaValid : undefined,
      });
      setProgress(100);
      setStage('');
      onNotify?.(`Ready: ${finalName} (${outW}×${outH})`, 'success');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Processing failed.');
      setStage('');
    } finally {
      setProcessing(false);
    }
  };

  const handleDownloadResult = async () => {
    if (!result) return;
    if (result.format === 'svga' && result.svgaMovie && onSaveSvga) {
      const bytes = new Uint8Array(await result.blob.arrayBuffer());
      onSaveSvga({
        bytes,
        filename: result.filename,
        sourceUrl: sourceFile?.name,
        movie: result.svgaMovie,
      });
      return;
    }
    await triggerVerifiedDownload(result.blob, result.filename);
    onNotify?.(`Downloaded ${result.filename}`, 'success');
  };

  const showAudioControls = outputFormat === 'mp4' || outputFormat === 'webm' || outputFormat === 'svga' || (outputFormat === 'original' && (sourceInfo?.mediaType === 'video' || sourceInfo?.mediaType === 'svga'));

  return (
    <div className="max-w-6xl mx-auto px-4 sm:px-6 lg:px-8 py-6 sm:py-8 space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4 border-b border-slate-200 dark:border-slate-800 pb-5">
        <div className="space-y-1">
          <h1 className="text-xl sm:text-2xl font-bold tracking-tight text-slate-900 dark:text-white flex items-center gap-2.5">
            <SlidersHorizontal className="w-5 h-5 text-sky-600 dark:text-sky-400" />
            <span>HD &amp; Audio Studio</span>
          </h1>
          <p className="text-xs sm:text-sm text-slate-600 dark:text-slate-400 max-w-2xl">
            Upload any image, SVG, GIF, animated WebP, SVGA, or video. Upscale cleanly up to 8K, attach or mix custom music, and export as SVGA, original format, GIF, WebP, MP4, or WebM.
          </p>
        </div>

        {(sourceFile || audioFile) && (
          <button
            type="button"
            onClick={() => void handleResetAll()}
            className="min-h-[40px] px-3.5 py-2 rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 text-xs font-medium text-slate-700 dark:text-slate-200 inline-flex items-center gap-1.5 whitespace-nowrap self-start sm:self-auto transition-colors"
          >
            <Trash2 className="w-3.5 h-3.5" />
            <span>Clear Project</span>
          </button>
        )}
      </div>

      {!serverAvailable && (
        <div className="rounded-xl border border-amber-200 dark:border-amber-900/60 bg-amber-50 dark:bg-amber-950/30 p-3.5 flex items-start gap-2.5 text-xs text-amber-800 dark:text-amber-200">
          <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
          <span>
            The server media encoder (ffmpeg) is currently unavailable in this environment. 4K/8K video rendering and audio muxing require the active server backend.
          </span>
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* Left Column: Upload + HD Settings + Audio + Format */}
        <form onSubmit={handleProcess} className="lg:col-span-7 space-y-5">
          {/* 1. Source File Upload */}
          <div className="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-5 space-y-4">
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
                01. Upload Any Media File
              </h2>
              {sourceInfo && (
                <span className="text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400">
                  {sourceInfo.width} × {sourceInfo.height} px · {formatBytes(sourceInfo.sizeBytes)}
                </span>
              )}
            </div>

            <input
              ref={sourceInputRef}
              type="file"
              accept="image/*,video/*,.svga,.webp,.gif,.apng,.svg,.mp4,.webm,.mov,.mkv,.m4v"
              className="hidden"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) void handleSelectSource(file);
                e.currentTarget.value = '';
              }}
            />

            <button
              type="button"
              disabled={uploadingSource || processing}
              onClick={() => sourceInputRef.current?.click()}
              onDragOver={(e) => e.preventDefault()}
              onDrop={(e) => {
                e.preventDefault();
                const file = e.dataTransfer.files?.[0];
                if (file) void handleSelectSource(file);
              }}
              className="w-full min-h-[128px] rounded-xl border border-dashed border-slate-300 dark:border-slate-700 hover:border-sky-500 bg-slate-50 dark:bg-slate-950/60 p-5 flex flex-col items-center justify-center gap-2 text-center transition-colors"
            >
              <FileUp className="w-6 h-6 text-sky-600 dark:text-sky-400" />
              {sourceFile ? (
                <>
                  <p className="text-sm font-semibold text-slate-900 dark:text-white break-all">{sourceFile.name}</p>
                  <p className="text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums">
                    {uploadingSource
                      ? stage || 'Uploading...'
                      : `${formatBytes(sourceFile.size)} · Tap to replace`}
                  </p>
                </>
              ) : (
                <>
                  <p className="text-sm font-semibold text-slate-900 dark:text-white">
                    Choose or drop a Video, SVGA, GIF, WebP, PNG, JPG, or SVG
                  </p>
                  <p className="text-xs text-slate-500 dark:text-slate-400">
                    Up to 100 MB · Preserves transparency, animation frames, and aspect ratio
                  </p>
                </>
              )}
            </button>

            {sourceInfo && (
              <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-slate-600 dark:text-slate-400 font-mono tabular-nums">
                <span>Type: {sourceInfo.mediaType}</span>
                <span aria-hidden="true">·</span>
                <span>{sourceInfo.format.toUpperCase()}</span>
                {sourceInfo.durationSec > 0 && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span>{sourceInfo.durationSec}s @ {sourceInfo.fps} FPS</span>
                  </>
                )}
                <span aria-hidden="true">·</span>
                <span>{sourceInfo.hasAlpha ? 'Transparent Alpha' : 'Opaque'}</span>
                <span aria-hidden="true">·</span>
                <span>{sourceInfo.hasAudio ? 'Has Original Sound' : 'Silent'}</span>
              </div>
            )}

            {sourcePreviewUrl && sourceInfo?.mediaType === 'video' && (
              <video
                src={sourcePreviewUrl}
                controls
                playsInline
                preload="metadata"
                className="w-full max-h-48 rounded-lg bg-black object-contain"
              />
            )}
            {sourceSvgaMovie && <SvgaCanvasPlayer movie={sourceSvgaMovie} />}
          </div>

          {/* 2. HD / Ultra-HD Enhancement */}
          <div className="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-5 space-y-4">
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
                02. HD &amp; Ultra-HD Clarity
              </h2>
              {estimatedDims && (
                <span className="text-xs font-mono tabular-nums text-sky-600 dark:text-sky-400">
                  Target: {estimatedDims.width} × {estimatedDims.height} px
                </span>
              )}
            </div>

            <div className="grid grid-cols-3 sm:grid-cols-7 gap-1.5">
              {RESOLUTION_OPTIONS.map((opt) => {
                const active = resolution === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => setResolution(opt.id)}
                    className={`min-h-[50px] px-2 py-1.5 rounded-lg border text-center transition-colors ${
                      active
                        ? 'border-sky-500 bg-sky-50 dark:bg-sky-950/50 text-sky-700 dark:text-sky-300'
                        : 'border-slate-200 dark:border-slate-800 hover:bg-slate-50 dark:hover:bg-slate-800/60 text-slate-700 dark:text-slate-300'
                    }`}
                  >
                    <span className="block text-xs font-semibold whitespace-nowrap">{opt.label}</span>
                    <span className="block text-[10px] font-mono tabular-nums text-slate-500 dark:text-slate-400">
                      {opt.hint}
                    </span>
                  </button>
                );
              })}
            </div>

            {resolution === 'custom' && (
              <div className="grid grid-cols-2 gap-3">
                <label className="space-y-1 text-xs">
                  <span className="text-slate-600 dark:text-slate-400">Width (px, max 7680)</span>
                  <input
                    type="number"
                    min={64}
                    max={7680}
                    value={customWidth}
                    onChange={(e) => setCustomWidth(Math.max(64, Math.min(7680, Number(e.target.value) || 64)))}
                    className="w-full min-h-[42px] px-3 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 font-mono tabular-nums text-sm text-slate-900 dark:text-white"
                  />
                </label>
                <label className="space-y-1 text-xs">
                  <span className="text-slate-600 dark:text-slate-400">Height (px, max 7680)</span>
                  <input
                    type="number"
                    min={64}
                    max={7680}
                    value={customHeight}
                    onChange={(e) => setCustomHeight(Math.max(64, Math.min(7680, Number(e.target.value) || 64)))}
                    className="w-full min-h-[42px] px-3 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 font-mono tabular-nums text-sm text-slate-900 dark:text-white"
                  />
                </label>
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 items-center">
              <div className="space-y-1.5">
                <span className="block text-xs font-medium text-slate-600 dark:text-slate-400">Sharpening Mode</span>
                <div className="grid grid-cols-3 gap-1 p-1 rounded-lg bg-slate-100 dark:bg-slate-800">
                  {([
                    { id: 'natural', label: 'Natural' },
                    { id: 'crisp', label: 'Crisp HD' },
                    { id: 'ultra', label: 'Ultra' },
                  ] as const).map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => setClarity(item.id)}
                      className={`min-h-[34px] rounded-md text-xs font-medium transition-colors whitespace-nowrap ${
                        clarity === item.id
                          ? 'bg-white dark:bg-slate-950 text-slate-900 dark:text-white shadow-sm'
                          : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                      }`}
                    >
                      {item.label}
                    </button>
                  ))}
                </div>
              </div>

              <label className="flex items-center gap-2.5 p-3 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/60 cursor-pointer text-xs mt-4 sm:mt-5">
                <input
                  type="checkbox"
                  checked={denoise}
                  onChange={(e) => setDenoise(e.target.checked)}
                  className="accent-sky-500"
                />
                <span className="text-slate-700 dark:text-slate-300">Clean noise &amp; compression blocks</span>
              </label>
            </div>
          </div>

          {/* 3. Direct Audio / Music Adder */}
          <div className="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-5 space-y-4">
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-sm font-semibold text-slate-900 dark:text-white flex items-center gap-2">
                <Music className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
                <span>03. Add or Mix Music / Sound</span>
              </h2>
              <span className="text-xs text-slate-500 dark:text-slate-400">
                {showAudioControls ? 'Included in export' : 'Pick MP4, WebM, or SVGA'}
              </span>
            </div>

            <input
              ref={audioInputRef}
              type="file"
              accept="audio/*,.mp3,.wav,.m4a,.ogg,.opus,.aac,.flac,.3gp,.mp4,.m4r"
              className="hidden"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) void handleSelectAudio(file);
                e.currentTarget.value = '';
              }}
            />

            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={uploadingAudio || processing}
                onClick={() => audioInputRef.current?.click()}
                className="flex-1 min-h-[44px] px-4 rounded-xl border border-dashed border-slate-300 dark:border-slate-700 hover:border-emerald-500 bg-slate-50 dark:bg-slate-950/60 text-xs font-medium text-slate-700 dark:text-slate-300 inline-flex items-center justify-center gap-2 transition-colors truncate"
              >
                <Volume2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
                <span className="truncate">
                  {uploadingAudio
                    ? 'Uploading audio...'
                    : audioFile
                      ? `${audioFile.name} (${formatBytes(audioFile.size)})`
                      : 'Choose Music / Sound File (.mp3, .wav, .m4a, .ogg, .aac)'}
                </span>
              </button>
              {audioFile && (
                <button
                  type="button"
                  onClick={() => void handleRemoveAudio()}
                  aria-label="Remove audio file"
                  className="min-h-[44px] min-w-[44px] rounded-xl border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-500 flex items-center justify-center shrink-0"
                >
                  <X className="w-4 h-4" />
                </button>
              )}
            </div>

            {audioPreviewUrl && <audio src={audioPreviewUrl} controls className="w-full h-9" />}

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-1 p-1 rounded-lg bg-slate-100 dark:bg-slate-800">
              {([
                { id: 'keep', label: 'Keep Original' },
                { id: 'replace', label: 'Replace Sound' },
                { id: 'mix', label: 'Mix Both' },
                { id: 'mute', label: 'Mute Audio' },
              ] as const).map((m) => (
                <button
                  key={m.id}
                  type="button"
                  onClick={() => setAudioMode(m.id)}
                  className={`min-h-[34px] rounded-md text-xs font-medium transition-colors whitespace-nowrap ${
                    audioMode === m.id
                      ? 'bg-white dark:bg-slate-950 text-slate-900 dark:text-white shadow-sm'
                      : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                  }`}
                >
                  {m.label}
                </button>
              ))}
            </div>

            {audioFile && (
              <p className={`text-[11px] px-2.5 py-1.5 rounded-lg border ${
                audioMode === 'mute' || (audioMode === 'keep' && sourceInfo?.hasAudio)
                  ? 'border-amber-200 dark:border-amber-800/70 bg-amber-50 dark:bg-amber-950/30 text-amber-800 dark:text-amber-200'
                  : 'border-emerald-200 dark:border-emerald-800/70 bg-emerald-50 dark:bg-emerald-950/30 text-emerald-800 dark:text-emerald-200'
              }`}>
                {audioMode === 'replace'
                  ? 'Added music will replace the original sound in the exported file.'
                  : audioMode === 'mix'
                    ? sourceInfo?.hasAudio
                      ? 'Added music will be mixed loudly with the original video sound.'
                      : 'Source is silent — added music will be embedded as the main track.'
                    : audioMode === 'keep'
                      ? sourceInfo?.hasAudio
                        ? 'Currently set to Keep Original. Choose "Replace Sound" or "Mix Both" to embed your added music.'
                        : 'Source is silent — your added music will still be embedded.'
                      : 'Audio is muted — switch to "Replace Sound" or "Mix Both" to include your music.'}
              </p>
            )}

            {audioMode !== 'mute' && (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                {(audioMode === 'replace' || audioMode === 'mix') && (
                  <label className="space-y-1">
                    <span className="text-slate-600 dark:text-slate-400 tabular-nums">
                      Added Music Volume ({audioVolume}%)
                    </span>
                    <input
                      type="range"
                      min={0}
                      max={200}
                      value={audioVolume}
                      onChange={(e) => setAudioVolume(Number(e.target.value))}
                      className="w-full accent-emerald-600"
                    />
                  </label>
                )}
                {(audioMode === 'keep' || audioMode === 'mix') && (
                  <label className="space-y-1">
                    <span className="text-slate-600 dark:text-slate-400 tabular-nums">
                      Original Sound Volume ({originalVolume}%)
                    </span>
                    <input
                      type="range"
                      min={0}
                      max={200}
                      value={originalVolume}
                      onChange={(e) => setOriginalVolume(Number(e.target.value))}
                      className="w-full accent-sky-600"
                    />
                  </label>
                )}
                {(audioMode === 'replace' || audioMode === 'mix') && audioFile && (
                  <label className="space-y-1">
                    <span className="text-slate-600 dark:text-slate-400">Music Start Offset (sec)</span>
                    <input
                      type="number"
                      min={0}
                      max={600}
                      step={0.5}
                      value={audioTrimStartSec}
                      onChange={(e) => setAudioTrimStartSec(Math.max(0, Number(e.target.value) || 0))}
                      className="w-full min-h-[38px] px-3 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 font-mono tabular-nums text-slate-900 dark:text-white"
                    />
                  </label>
                )}
                <div className="flex items-center gap-4 pt-2 sm:pt-4">
                  <label className="inline-flex items-center gap-2 cursor-pointer text-slate-700 dark:text-slate-300">
                    <input
                      type="checkbox"
                      checked={loopAudio}
                      onChange={(e) => setLoopAudio(e.target.checked)}
                      className="accent-emerald-600"
                    />
                    <span>Loop music</span>
                  </label>
                  <label className="inline-flex items-center gap-2 cursor-pointer text-slate-700 dark:text-slate-300">
                    <input
                      type="checkbox"
                      checked={fadeOut}
                      onChange={(e) => setFadeOut(e.target.checked)}
                      className="accent-emerald-600"
                    />
                    <span>Fade out</span>
                  </label>
                </div>
              </div>
            )}
          </div>

          {/* 4. Output Format & Process */}
          <div className="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-5 space-y-4">
            <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
              04. Choose Output Format
            </h2>

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
              {OUTPUT_FORMATS.map((fmt) => {
                const active = outputFormat === fmt.id;
                return (
                  <button
                    key={fmt.id}
                    type="button"
                    onClick={() => setOutputFormat(fmt.id)}
                    className={`min-h-[54px] px-3 py-2 rounded-xl border text-left transition-colors ${
                      active
                        ? 'border-indigo-500 bg-indigo-50 dark:bg-indigo-950/50 text-indigo-700 dark:text-indigo-300'
                        : 'border-slate-200 dark:border-slate-800 hover:bg-slate-50 dark:hover:bg-slate-800/60 text-slate-800 dark:text-slate-200'
                    }`}
                  >
                    <span className="block text-xs font-semibold whitespace-nowrap">{fmt.label}</span>
                    <span className="block text-[11px] text-slate-500 dark:text-slate-400">{fmt.detail}</span>
                  </button>
                );
              })}
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 items-end">
              <label className="sm:col-span-2 space-y-1 text-xs">
                <span className="text-slate-600 dark:text-slate-400">Output Filename</span>
                <input
                  type="text"
                  value={outputFilename}
                  onChange={(e) => setOutputFilename(e.target.value)}
                  className="w-full min-h-[44px] px-3 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 font-mono text-sm text-slate-900 dark:text-white"
                />
              </label>

              {(outputFormat === 'mp4' || outputFormat === 'jpg') && sourceInfo?.hasAlpha && (
                <label className="space-y-1 text-xs">
                  <span className="text-slate-600 dark:text-slate-400">Backdrop Color</span>
                  <input
                    type="color"
                    value={backgroundColor}
                    onChange={(e) => setBackgroundColor(e.target.value)}
                    className="w-full h-[44px] rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 p-1 cursor-pointer"
                  />
                </label>
              )}
            </div>

            {(processing || uploadingSource) && (
              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-xs">
                  <span className="text-slate-700 dark:text-slate-300">{stage || 'Processing...'}</span>
                  <span className="font-mono tabular-nums text-sky-600 dark:text-sky-400">{progress}%</span>
                </div>
                <div className="h-2 rounded-full bg-slate-200 dark:bg-slate-800 overflow-hidden">
                  <div
                    className="h-full bg-sky-600 transition-[width] duration-200"
                    style={{ width: `${Math.max(8, progress)}%` }}
                  />
                </div>
              </div>
            )}

            {error && (
              <div className="p-3.5 rounded-xl border border-rose-200 dark:border-rose-900/60 bg-rose-50 dark:bg-rose-950/30 flex items-start gap-2 text-xs text-rose-700 dark:text-rose-300">
                <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                <span>{error}</span>
              </div>
            )}

            <button
              type="submit"
              disabled={!sourceFile || !sessionId || uploadingSource || uploadingAudio || processing || !serverAvailable}
              className="w-full min-h-[48px] px-5 py-3 rounded-xl bg-sky-600 hover:bg-sky-700 disabled:opacity-50 text-sm font-semibold text-white inline-flex items-center justify-center gap-2 transition-colors"
            >
              <Sparkles className="w-4 h-4" />
              <span>
                {processing
                  ? 'Enhancing & Exporting...'
                  : 'Enhance to HD & Generate Output'}
              </span>
            </button>
          </div>
        </form>

        {/* Right Column: Processed Output Preview */}
        <div className="lg:col-span-5 rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-5 space-y-4 lg:sticky lg:top-6">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-slate-900 dark:text-white">Output Preview</h2>
            {result && (
              <span className="text-xs font-mono text-emerald-600 dark:text-emerald-400 inline-flex items-center gap-1">
                <CheckCircle2 className="w-3.5 h-3.5" />
                <span>Verified</span>
              </span>
            )}
          </div>

          {result ? (
            <div className="space-y-4">
              {result.format === 'svga' && result.svgaMovie ? (
                <SvgaCanvasPlayer movie={result.svgaMovie} showAdvancedControls />
              ) : result.mime.startsWith('video/') ? (
                <video
                  src={result.previewUrl}
                  controls
                  playsInline
                  loop
                  className="w-full max-h-[340px] rounded-xl bg-black object-contain"
                />
              ) : (
                <div className="rounded-xl border border-slate-200 dark:border-slate-800 p-3 flex items-center justify-center min-h-[220px] max-h-[340px] overflow-hidden bg-[radial-gradient(#cbd5e1_1px,transparent_1px)] dark:bg-[radial-gradient(#334155_1px,transparent_1px)] [background-size:14px_14px] bg-slate-100 dark:bg-slate-950">
                  <img
                    src={result.previewUrl}
                    alt={result.filename}
                    className="max-w-full max-h-[310px] object-contain"
                  />
                </div>
              )}

              <div className="rounded-xl border border-slate-200 dark:border-slate-800 divide-y divide-slate-100 dark:divide-slate-800 text-xs">
                <div className="px-3.5 py-2.5 flex justify-between gap-3">
                  <span className="text-slate-500 dark:text-slate-400">Filename</span>
                  <span className="font-mono text-slate-900 dark:text-white truncate">{result.filename}</span>
                </div>
                <div className="px-3.5 py-2.5 flex justify-between gap-3">
                  <span className="text-slate-500 dark:text-slate-400">Resolution</span>
                  <span className="font-mono tabular-nums text-slate-900 dark:text-white">
                    {sourceInfo ? `${sourceInfo.width}×${sourceInfo.height} → ` : ''}
                    {result.width}×{result.height} px
                  </span>
                </div>
                <div className="px-3.5 py-2.5 flex justify-between gap-3">
                  <span className="text-slate-500 dark:text-slate-400">File Size</span>
                  <span className="font-mono tabular-nums text-slate-900 dark:text-white">
                    {formatBytes(result.blob.size)}
                  </span>
                </div>
                <div className="px-3.5 py-2.5 flex justify-between gap-3">
                  <span className="text-slate-500 dark:text-slate-400">Audio Track</span>
                  <span className="font-mono text-slate-900 dark:text-white">
                    {result.hasAudio
                      ? result.svgaMovie?.audioKeys?.length
                        ? (() => {
                            const key = result.svgaMovie.audioKeys[0];
                            const size = result.svgaMovie.images.get(key)?.byteLength || 0;
                            return `Embedded MP3 (${formatBytes(size)})`;
                          })()
                        : 'Embedded & Verified'
                      : 'None'}
                  </span>
                </div>
                <div className="px-3.5 py-2.5 flex justify-between gap-3">
                  <span className="text-slate-500 dark:text-slate-400">Transparency</span>
                  <span className="text-slate-900 dark:text-white">
                    {result.hasAlpha ? 'Preserved (Alpha)' : 'Solid'}
                  </span>
                </div>
                <div className="px-3.5 py-2.5 flex justify-between gap-3">
                  <span className="text-slate-500 dark:text-slate-400">Pipeline</span>
                  <span className="text-right text-slate-700 dark:text-slate-300">{result.summary}</span>
                </div>
              </div>

              <button
                type="button"
                onClick={() => void handleDownloadResult()}
                className="w-full min-h-[46px] px-4 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-sm font-semibold text-white inline-flex items-center justify-center gap-2 transition-colors"
              >
                <Download className="w-4 h-4" />
                <span>Download {result.filename}</span>
              </button>
            </div>
          ) : (
            <div className="py-14 px-4 text-center space-y-2.5 border border-dashed border-slate-200 dark:border-slate-800 rounded-xl">
              <Film className="w-8 h-8 text-slate-400 mx-auto" />
              <p className="text-sm font-medium text-slate-900 dark:text-white">
                Ready for HD Enhancement
              </p>
              <p className="text-xs text-slate-500 dark:text-slate-400 max-w-xs mx-auto">
                Upload any video, SVGA, GIF, WebP, image, or SVG on the left, pick HD/4K/8K clarity and optional music, then export.
              </p>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

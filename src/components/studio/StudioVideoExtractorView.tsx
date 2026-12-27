import React, { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Download,
  FileAudio,
  Film,
  Pause,
  Play,
  Plus,
  Trash2,
  Upload,
} from 'lucide-react';
import {
  decodeAudioWaveform,
  triggerVerifiedDownload,
} from '../../services/studioEngine';
import {
  generateStudioId,
  saveStudioAssetBlob,
} from '../../services/studioStorage';
import type { StudioAudioTrack, StudioExportCapabilities } from '../../types/studio';
import { authFetch } from '../../services/privateAuth';

interface StudioVideoExtractorViewProps {
  capabilities: StudioExportCapabilities | null;
  onAddAudioTrack: (track: StudioAudioTrack) => void;
}

export function StudioVideoExtractorView({
  capabilities,
  onAddAudioTrack,
}: StudioVideoExtractorViewProps) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);

  const [videoFile, setVideoFile] = useState<File | null>(null);
  const [videoPreviewUrl, setVideoPreviewUrl] = useState<string | null>(null);
  const [videoDurationSec, setVideoDurationSec] = useState(0);
  const [discardVideoVisuals, setDiscardVideoVisuals] = useState(false);

  const [outputFormat, setOutputFormat] = useState<'mp3' | 'wav' | 'm4a' | 'ogg'>('mp3');
  const [trimStartSec, setTrimStartSec] = useState(0);
  const [trimEndSec, setTrimEndSec] = useState(0);

  const [extracting, setExtracting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [extractedBlob, setExtractedBlob] = useState<Blob | null>(null);
  const [extractedUrl, setExtractedUrl] = useState<string | null>(null);
  const [extractedFilename, setExtractedFilename] = useState('extracted-audio.mp3');
  const [extractedDurationMs, setExtractedDurationMs] = useState(0);
  const [waveform, setWaveform] = useState<number[]>([]);
  const [audioPlaying, setAudioPlaying] = useState(false);
  const [addedToTimeline, setAddedToTimeline] = useState(false);

  useEffect(() => {
    return () => {
      if (videoPreviewUrl) URL.revokeObjectURL(videoPreviewUrl);
      if (extractedUrl) URL.revokeObjectURL(extractedUrl);
    };
  }, [videoPreviewUrl, extractedUrl]);

  const handleSelectVideo = (file: File) => {
    setError(null);
    setExtractedBlob(null);
    setExtractedUrl((prev) => {
      if (prev) URL.revokeObjectURL(prev);
      return null;
    });
    setWaveform([]);
    setAddedToTimeline(false);
    setDiscardVideoVisuals(false);

    if (videoPreviewUrl) URL.revokeObjectURL(videoPreviewUrl);
    setVideoFile(file);
    setVideoPreviewUrl(URL.createObjectURL(file));
    setTrimStartSec(0);
    setTrimEndSec(0);
  };

  const handleExtract = async () => {
    if (!videoFile || extracting) return;
    setError(null);
    setExtracting(true);
    setAddedToTimeline(false);

    try {
      const extMatch = videoFile.name.match(/\.([a-z0-9]+)$/i);
      const ext = extMatch ? extMatch[1].toLowerCase() : 'mp4';
      const baseName = videoFile.name.replace(/\.[^.]+$/, '') || 'extracted-audio';
      const qs = new URLSearchParams({
        ext,
        format: outputFormat,
        name: baseName,
      });
      if (trimStartSec > 0) qs.set('trimStart', String(trimStartSec));
      if (trimEndSec > trimStartSec) qs.set('trimEnd', String(trimEndSec));

      const res = await authFetch(`/api/studio/extract-audio?${qs.toString()}`, {
        method: 'POST',
        headers: {
          'Content-Type': videoFile.type || 'application/octet-stream',
        },
        body: videoFile,
      });

      if (!res.ok) {
        let msg = `Audio extraction failed (HTTP ${res.status}).`;
        try {
          const data = (await res.json()) as { error?: string };
          if (data?.error) msg = data.error;
        } catch {
          // ignore
        }
        throw new Error(msg);
      }

      const blob = await res.blob();
      if (!blob || blob.size === 0) {
        throw new Error('Extracted audio file was empty.');
      }

      if (extractedUrl) URL.revokeObjectURL(extractedUrl);
      const url = URL.createObjectURL(blob);
      setExtractedBlob(blob);
      setExtractedUrl(url);
      setExtractedFilename(`${baseName}.${outputFormat}`);

      const headerDur = Number(res.headers.get('X-Audio-Duration-Ms') || '0');
      try {
        const wf = await decodeAudioWaveform(blob, 96);
        setWaveform(wf.peaks);
        setExtractedDurationMs(wf.durationMs || headerDur);
      } catch {
        setWaveform([]);
        setExtractedDurationMs(headerDur);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to extract audio from this video.');
    } finally {
      setExtracting(false);
    }
  };

  const handleDiscardVisuals = () => {
    setDiscardVideoVisuals(true);
    if (videoRef.current) {
      videoRef.current.pause();
    }
  };

  const handleAddToTimeline = async () => {
    if (!extractedBlob) return;
    const saved = await saveStudioAssetBlob(extractedBlob, extractedFilename, 'audio');
    const track: StudioAudioTrack = {
      id: generateStudioId('aud'),
      name: extractedFilename,
      assetId: saved.id,
      mimeType: extractedBlob.type || `audio/${outputFormat}`,
      durationMs: Math.max(200, extractedDurationMs || 1000),
      startOffsetMs: 0,
      trimStartMs: 0,
      trimEndMs: Math.max(200, extractedDurationMs || 1000),
      volume: 1,
      fadeInMs: 0,
      fadeOutMs: 0,
      loop: false,
      muted: false,
      waveformPeaks: waveform,
      sourceVideoName: videoFile?.name,
    };
    onAddAudioTrack(track);
    setAddedToTimeline(true);
  };

  const handleDownloadAudio = async () => {
    if (!extractedBlob) return;
    await triggerVerifiedDownload(extractedBlob, extractedFilename);
  };

  const formatAllowed = (fmt: 'mp3' | 'wav' | 'm4a' | 'ogg') => {
    if (!capabilities) return true;
    return Boolean(capabilities.formats[fmt]);
  };

  return (
    <div className="p-4 sm:p-6 lg:p-8 max-w-5xl mx-auto space-y-6">
      <div className="border-b border-slate-800 pb-5 space-y-1">
        <h1 className="text-xl sm:text-2xl font-bold text-white">Video-to-Audio Extractor</h1>
        <p className="text-sm text-slate-400">
          Import a video from your device, preview it, extract only its original audio track, discard the video visuals, trim, add to your timeline or download.
        </p>
      </div>

      {/* Upload Drop Area */}
      <div className="rounded-xl border border-dashed border-slate-700 bg-slate-900 p-6 flex flex-col sm:flex-row items-center justify-between gap-4">
        <div className="flex items-center gap-3.5">
          <div className="w-11 h-11 rounded-lg bg-slate-800 flex items-center justify-center text-sky-400 shrink-0">
            <Film className="w-5 h-5" />
          </div>
          <div>
            <p className="text-sm font-medium text-white">
              {videoFile ? videoFile.name : 'Select a video file (MP4, WebM, MOV, MKV, OGV)'}
            </p>
            <p className="text-xs text-slate-400 tabular-nums">
              {videoFile
                ? `${(videoFile.size / (1024 * 1024)).toFixed(2)} MB · Original file stays unchanged on your device`
                : 'Up to 100 MB per video · Original audio extracted losslessly via server processor'}
            </p>
          </div>
        </div>
        <input
          ref={inputRef}
          type="file"
          accept="video/*,.mp4,.webm,.mov,.mkv,.ogv,.avi,.3gp"
          className="hidden"
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) handleSelectVideo(f);
            e.target.value = '';
          }}
        />
        <button
          type="button"
          onClick={() => inputRef.current?.click()}
          className="min-h-[42px] px-4 py-2 rounded-lg bg-sky-500 hover:bg-sky-400 text-sm font-semibold text-slate-950 inline-flex items-center gap-1.5 whitespace-nowrap shrink-0"
        >
          <Upload className="w-4 h-4" />
          <span>{videoFile ? 'Choose Another Video' : 'Import Video'}</span>
        </button>
      </div>

      {videoFile && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
          {/* Original Video Preview / Discarded Notice */}
          <div className="rounded-xl bg-slate-900 border border-slate-800 p-4 space-y-3">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-semibold text-slate-200">Source Video Preview</h2>
              {extractedBlob && !discardVideoVisuals && (
                <button
                  type="button"
                  onClick={handleDiscardVisuals}
                  className="text-xs font-medium text-amber-400 hover:text-amber-300 inline-flex items-center gap-1"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  <span>Discard Visuals</span>
                </button>
              )}
            </div>

            {discardVideoVisuals ? (
              <div className="aspect-video rounded-lg bg-slate-950 border border-slate-800 flex flex-col items-center justify-center p-6 text-center gap-2">
                <FileAudio className="w-8 h-8 text-sky-400" />
                <p className="text-sm font-medium text-white">Video visuals discarded from workspace</p>
                <p className="text-xs text-slate-400">
                  Only the extracted audio track is kept here. Your original device video file was not modified.
                </p>
                <button
                  type="button"
                  onClick={() => setDiscardVideoVisuals(false)}
                  className="mt-2 text-xs text-sky-400 hover:text-sky-300"
                >
                  Show preview again
                </button>
              </div>
            ) : (
              videoPreviewUrl && (
                <video
                  ref={videoRef}
                  src={videoPreviewUrl}
                  controls
                  playsInline
                  onLoadedMetadata={(e) => {
                    const dur = e.currentTarget.duration;
                    if (Number.isFinite(dur) && dur > 0) {
                      setVideoDurationSec(dur);
                      setTrimEndSec(Number(dur.toFixed(2)));
                    }
                  }}
                  className="w-full aspect-video rounded-lg bg-black object-contain"
                />
              )
            )}
          </div>

          {/* Trim & Extraction Settings */}
          <div className="rounded-xl bg-slate-900 border border-slate-800 p-4 space-y-4">
            <h2 className="text-sm font-semibold text-slate-200">Extraction Settings</h2>

            <div className="space-y-2">
              <label className="block text-xs font-medium text-slate-400">Output Audio Format</label>
              <div className="grid grid-cols-4 gap-2">
                {(['mp3', 'wav', 'm4a', 'ogg'] as const).map((fmt) => {
                  const ok = formatAllowed(fmt);
                  return (
                    <button
                      key={fmt}
                      type="button"
                      disabled={!ok}
                      onClick={() => setOutputFormat(fmt)}
                      className={`min-h-[38px] rounded-lg border text-xs font-semibold uppercase transition-colors disabled:opacity-35 ${
                        outputFormat === fmt
                          ? 'border-sky-500 bg-sky-500/15 text-sky-300'
                          : 'border-slate-700 bg-slate-950 text-slate-300 hover:bg-slate-800'
                      }`}
                    >
                      {fmt}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <label className="space-y-1">
                <span className="text-xs text-slate-400">Trim Start (sec)</span>
                <input
                  type="number"
                  min={0}
                  max={Math.max(0, videoDurationSec)}
                  step={0.1}
                  value={trimStartSec}
                  onChange={(e) => setTrimStartSec(Math.max(0, Number(e.target.value) || 0))}
                  className="w-full min-h-[38px] px-3 rounded-lg bg-slate-950 border border-slate-700 text-sm text-white tabular-nums focus:border-sky-500 focus:outline-none"
                />
              </label>
              <label className="space-y-1">
                <span className="text-xs text-slate-400">Trim End (sec)</span>
                <input
                  type="number"
                  min={0}
                  max={Math.max(0, videoDurationSec || 9999)}
                  step={0.1}
                  value={trimEndSec}
                  onChange={(e) => setTrimEndSec(Math.max(0, Number(e.target.value) || 0))}
                  className="w-full min-h-[38px] px-3 rounded-lg bg-slate-950 border border-slate-700 text-sm text-white tabular-nums focus:border-sky-500 focus:outline-none"
                />
              </label>
            </div>

            {error && (
              <div className="p-3 rounded-lg bg-rose-950/60 border border-rose-900 text-xs text-rose-200 flex items-start gap-2">
                <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                <span>{error}</span>
              </div>
            )}

            <button
              type="button"
              onClick={() => void handleExtract()}
              disabled={extracting}
              className="w-full min-h-[44px] px-4 py-2 rounded-lg bg-sky-500 hover:bg-sky-400 disabled:opacity-50 text-sm font-semibold text-slate-950 transition-colors"
            >
              {extracting ? 'Extracting Audio Track...' : `Extract Audio as ${outputFormat.toUpperCase()}`}
            </button>
          </div>
        </div>
      )}

      {/* Extracted Audio Waveform Result */}
      {extractedUrl && extractedBlob && (
        <div className="rounded-xl bg-slate-900 border border-slate-800 p-5 space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <h2 className="text-sm font-semibold text-white">{extractedFilename}</h2>
              <p className="text-xs text-slate-400 tabular-nums">
                {(extractedDurationMs / 1000).toFixed(2)}s · {(extractedBlob.size / 1024).toFixed(1)} KB · Audio Only
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => {
                  const a = audioRef.current;
                  if (!a) return;
                  if (audioPlaying) a.pause();
                  else void a.play();
                }}
                className="min-h-[40px] px-3.5 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs font-medium text-white inline-flex items-center gap-1.5"
              >
                {audioPlaying ? <Pause className="w-4 h-4" /> : <Play className="w-4 h-4" />}
                <span>{audioPlaying ? 'Pause' : 'Preview Audio'}</span>
              </button>
              <button
                type="button"
                onClick={() => void handleAddToTimeline()}
                disabled={addedToTimeline}
                className="min-h-[40px] px-3.5 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:opacity-60 text-xs font-semibold text-white inline-flex items-center gap-1.5"
              >
                <Plus className="w-4 h-4" />
                <span>{addedToTimeline ? 'Added to Timeline' : 'Add to Timeline'}</span>
              </button>
              <button
                type="button"
                onClick={() => void handleDownloadAudio()}
                className="min-h-[40px] px-3.5 py-2 rounded-lg bg-sky-500 hover:bg-sky-400 text-xs font-semibold text-slate-950 inline-flex items-center gap-1.5"
              >
                <Download className="w-4 h-4" />
                <span>Download</span>
              </button>
            </div>
          </div>

          {/* Waveform Bars */}
          {waveform.length > 0 && (
            <div className="h-20 rounded-lg bg-slate-950 border border-slate-800 px-3 flex items-center gap-[2px]">
              {waveform.map((peak, idx) => (
                <div
                  key={idx}
                  className="flex-1 bg-sky-400/80 rounded-sm"
                  style={{ height: `${Math.max(8, Math.round(peak * 90))}%` }}
                />
              ))}
            </div>
          )}

          <audio
            ref={audioRef}
            src={extractedUrl}
            controls
            onPlay={() => setAudioPlaying(true)}
            onPause={() => setAudioPlaying(false)}
            onEnded={() => setAudioPlaying(false)}
            className="w-full"
          />
        </div>
      )}
    </div>
  );
}

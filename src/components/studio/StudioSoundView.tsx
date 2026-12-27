import React, { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Download,
  Music,
  Pause,
  Play,
  RefreshCw,
  Trash2,
  Upload,
  Volume2,
  VolumeX,
} from 'lucide-react';
import {
  decodeAudioWaveform,
  mixAudioTracksToWav,
  triggerVerifiedDownload,
} from '../../services/studioEngine';
import {
  generateStudioId,
  getStudioAssetBlob,
  saveStudioAssetBlob,
} from '../../services/studioStorage';
import { authFetch } from '../../services/privateAuth';
import type {
  StudioAudioTrack,
  StudioExportCapabilities,
  StudioProject,
} from '../../types/studio';

interface StudioSoundViewProps {
  project: StudioProject;
  capabilities: StudioExportCapabilities | null;
  onUpdateProject: (updater: (prev: StudioProject) => StudioProject) => void;
}

export function StudioSoundView({
  project,
  capabilities,
  onUpdateProject,
}: StudioSoundViewProps) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const replaceTrackIdRef = useRef<string | null>(null);
  const previewAudioRef = useRef<HTMLAudioElement | null>(null);

  const [importing, setImporting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [mixBusy, setMixBusy] = useState(false);
  const [mixFormat, setMixFormat] = useState<'wav' | 'mp3' | 'm4a' | 'ogg'>('mp3');
  const [playingTrackId, setPlayingTrackId] = useState<string | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);

  useEffect(() => {
    return () => {
      if (previewUrl) URL.revokeObjectURL(previewUrl);
    };
  }, [previewUrl]);

  const handleImportAudioFile = async (file: File, replaceId?: string | null) => {
    setError(null);
    setImporting(true);
    try {
      const saved = await saveStudioAssetBlob(file, file.name, 'audio');
      let durationMs = 3000;
      let peaks: number[] = [];
      try {
        const wf = await decodeAudioWaveform(file, 96);
        durationMs = Math.max(100, wf.durationMs);
        peaks = wf.peaks;
      } catch {
        // Browser may not decode exotic container directly; keep asset stored
      }

      if (replaceId) {
        onUpdateProject((prev) => ({
          ...prev,
          audioTracks: prev.audioTracks.map((t) =>
            t.id === replaceId
              ? {
                  ...t,
                  name: file.name,
                  assetId: saved.id,
                  mimeType: file.type || 'audio/mpeg',
                  durationMs,
                  trimStartMs: 0,
                  trimEndMs: durationMs,
                  waveformPeaks: peaks,
                }
              : t
          ),
        }));
      } else {
        const newTrack: StudioAudioTrack = {
          id: generateStudioId('aud'),
          name: file.name,
          assetId: saved.id,
          mimeType: file.type || 'audio/mpeg',
          durationMs,
          startOffsetMs: 0,
          trimStartMs: 0,
          trimEndMs: durationMs,
          volume: 1,
          fadeInMs: 0,
          fadeOutMs: 0,
          loop: false,
          muted: false,
          waveformPeaks: peaks,
        };
        onUpdateProject((prev) => ({
          ...prev,
          audioTracks: [...prev.audioTracks, newTrack],
        }));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to import audio file.');
    } finally {
      setImporting(false);
      replaceTrackIdRef.current = null;
    }
  };

  const updateTrack = (id: string, patch: Partial<StudioAudioTrack>) => {
    onUpdateProject((prev) => ({
      ...prev,
      audioTracks: prev.audioTracks.map((t) => (t.id === id ? { ...t, ...patch } : t)),
    }));
  };

  const removeTrack = (id: string) => {
    if (playingTrackId === id) {
      previewAudioRef.current?.pause();
      setPlayingTrackId(null);
    }
    onUpdateProject((prev) => ({
      ...prev,
      audioTracks: prev.audioTracks.filter((t) => t.id !== id),
    }));
  };

  const togglePlayTrack = async (track: StudioAudioTrack) => {
    if (playingTrackId === track.id) {
      previewAudioRef.current?.pause();
      setPlayingTrackId(null);
      return;
    }
    const blob = await getStudioAssetBlob(track.assetId);
    if (!blob) {
      setError('Audio asset could not be loaded.');
      return;
    }
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    const url = URL.createObjectURL(blob);
    setPreviewUrl(url);
    setPlayingTrackId(track.id);
    window.setTimeout(() => {
      const a = previewAudioRef.current;
      if (!a) return;
      a.currentTime = Math.max(0, track.trimStartMs / 1000);
      a.volume = Math.min(1, Math.max(0, track.volume));
      void a.play().catch(() => setPlayingTrackId(null));
    }, 30);
  };

  const handleExportMixdown = async () => {
    setError(null);
    setMixBusy(true);
    try {
      const wavBlob = await mixAudioTracksToWav(
        project.audioTracks,
        project.canvas.durationMs,
        getStudioAssetBlob
      );
      if (!wavBlob) {
        throw new Error('Add at least one unmuted audio track before exporting.');
      }

      const safeBase = project.name.replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 50) || 'studio-mix';
      if (mixFormat === 'wav') {
        await triggerVerifiedDownload(wavBlob, `${safeBase}.wav`);
        return;
      }

      const res = await authFetch(
        `/api/studio/convert-audio?format=${encodeURIComponent(mixFormat)}&name=${encodeURIComponent(safeBase)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'audio/wav' },
          body: wavBlob,
        }
      );
      if (!res.ok) {
        let msg = `Audio export failed (HTTP ${res.status}).`;
        try {
          const data = (await res.json()) as { error?: string };
          if (data?.error) msg = data.error;
        } catch {
          // ignore
        }
        throw new Error(msg);
      }
      const outBlob = await res.blob();
      await triggerVerifiedDownload(outBlob, `${safeBase}.${mixFormat}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to export audio mix.');
    } finally {
      setMixBusy(false);
    }
  };

  return (
    <div className="p-4 sm:p-6 lg:p-8 max-w-5xl mx-auto space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4 border-b border-slate-800 pb-5">
        <div className="space-y-1">
          <h1 className="text-xl sm:text-2xl font-bold text-white">Sound Studio</h1>
          <p className="text-sm text-slate-400">
            Import MP3, WAV, AAC, M4A or OGG audio. Trim, fade, adjust delay and volume, loop, and sync multiple tracks with your animation timeline ({(project.canvas.durationMs / 1000).toFixed(2)}s).
          </p>
        </div>

        <input
          ref={fileInputRef}
          type="file"
          accept="audio/*,.mp3,.wav,.aac,.m4a,.ogg"
          className="hidden"
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) void handleImportAudioFile(f, replaceTrackIdRef.current);
            e.target.value = '';
          }}
        />

        <button
          type="button"
          disabled={importing}
          onClick={() => {
            replaceTrackIdRef.current = null;
            fileInputRef.current?.click();
          }}
          className="min-h-[42px] px-4 py-2 rounded-lg bg-sky-500 hover:bg-sky-400 disabled:opacity-50 text-sm font-semibold text-slate-950 inline-flex items-center gap-1.5 whitespace-nowrap shrink-0"
        >
          <Upload className="w-4 h-4" />
          <span>{importing ? 'Importing...' : 'Import Audio'}</span>
        </button>
      </div>

      {error && (
        <div className="p-3 rounded-lg bg-rose-950/60 border border-rose-900 text-xs text-rose-200 flex items-start gap-2">
          <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
          <span>{error}</span>
        </div>
      )}

      {project.audioTracks.length === 0 ? (
        <div className="rounded-xl border border-dashed border-slate-800 bg-slate-900/50 p-10 text-center space-y-3">
          <Music className="w-8 h-8 text-slate-600 mx-auto" />
          <p className="text-sm text-slate-400">
            No audio tracks attached to &ldquo;{project.name}&rdquo; yet.
          </p>
          <p className="text-xs text-slate-500">
            Import an audio file from your device or extract one using the Video-to-Audio Extractor.
          </p>
        </div>
      ) : (
        <div className="space-y-4">
          {project.audioTracks.map((track) => (
            <div
              key={track.id}
              className="rounded-xl bg-slate-900 border border-slate-800 p-4 space-y-4"
            >
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="min-w-0">
                  <p className="text-sm font-semibold text-white truncate">{track.name}</p>
                  <p className="text-xs text-slate-400 tabular-nums">
                    Duration {(track.durationMs / 1000).toFixed(2)}s · Offset {(track.startOffsetMs / 1000).toFixed(2)}s
                    {track.sourceVideoName ? ` · Extracted from ${track.sourceVideoName}` : ''}
                  </p>
                </div>

                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => void togglePlayTrack(track)}
                    className="min-h-[36px] px-3 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs font-medium text-white inline-flex items-center gap-1.5"
                  >
                    {playingTrackId === track.id ? (
                      <Pause className="w-3.5 h-3.5" />
                    ) : (
                      <Play className="w-3.5 h-3.5" />
                    )}
                    <span>{playingTrackId === track.id ? 'Pause' : 'Play'}</span>
                  </button>
                  <button
                    type="button"
                    aria-label={track.muted ? 'Unmute track' : 'Mute track'}
                    onClick={() => updateTrack(track.id, { muted: !track.muted })}
                    className={`min-h-[36px] min-w-[36px] flex items-center justify-center rounded-lg border ${
                      track.muted
                        ? 'border-amber-700 bg-amber-950/40 text-amber-300'
                        : 'border-slate-700 bg-slate-800 text-slate-200'
                    }`}
                  >
                    {track.muted ? <VolumeX className="w-4 h-4" /> : <Volume2 className="w-4 h-4" />}
                  </button>
                  <button
                    type="button"
                    title="Replace audio file"
                    aria-label="Replace audio file"
                    onClick={() => {
                      replaceTrackIdRef.current = track.id;
                      fileInputRef.current?.click();
                    }}
                    className="min-h-[36px] min-w-[36px] flex items-center justify-center rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300"
                  >
                    <RefreshCw className="w-3.5 h-3.5" />
                  </button>
                  <button
                    type="button"
                    title="Remove track"
                    aria-label="Remove track"
                    onClick={() => removeTrack(track.id)}
                    className="min-h-[36px] min-w-[36px] flex items-center justify-center rounded-lg bg-slate-800 hover:bg-rose-950 text-slate-300 hover:text-rose-300"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>

              {/* Waveform */}
              <div className="h-14 rounded-lg bg-slate-950 border border-slate-800 px-2.5 flex items-center gap-[2px] overflow-hidden">
                {(track.waveformPeaks.length > 0 ? track.waveformPeaks : Array(64).fill(0.18)).map(
                  (peak, idx) => (
                    <div
                      key={idx}
                      className={`flex-1 rounded-sm ${track.muted ? 'bg-slate-700' : 'bg-sky-400/75'}`}
                      style={{ height: `${Math.max(8, Math.round(peak * 90))}%` }}
                    />
                  )
                )}
              </div>

              {/* Controls Grid */}
              <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3 text-xs">
                <label className="space-y-1">
                  <span className="text-slate-400 tabular-nums">Volume ({Math.round(track.volume * 100)}%)</span>
                  <input
                    type="range"
                    min={0}
                    max={2}
                    step={0.05}
                    value={track.volume}
                    onChange={(e) => updateTrack(track.id, { volume: Number(e.target.value) })}
                    className="w-full accent-sky-500"
                  />
                </label>

                <label className="space-y-1">
                  <span className="text-slate-400">Delay (ms)</span>
                  <input
                    type="number"
                    min={0}
                    step={50}
                    value={track.startOffsetMs}
                    onChange={(e) => updateTrack(track.id, { startOffsetMs: Math.max(0, Number(e.target.value) || 0) })}
                    className="w-full min-h-[34px] px-2 rounded-md bg-slate-950 border border-slate-700 text-white tabular-nums"
                  />
                </label>

                <label className="space-y-1">
                  <span className="text-slate-400">Trim Start (ms)</span>
                  <input
                    type="number"
                    min={0}
                    max={track.durationMs}
                    step={50}
                    value={track.trimStartMs}
                    onChange={(e) => updateTrack(track.id, { trimStartMs: Math.max(0, Number(e.target.value) || 0) })}
                    className="w-full min-h-[34px] px-2 rounded-md bg-slate-950 border border-slate-700 text-white tabular-nums"
                  />
                </label>

                <label className="space-y-1">
                  <span className="text-slate-400">Trim End (ms)</span>
                  <input
                    type="number"
                    min={0}
                    max={track.durationMs}
                    step={50}
                    value={track.trimEndMs}
                    onChange={(e) => updateTrack(track.id, { trimEndMs: Math.max(0, Number(e.target.value) || 0) })}
                    className="w-full min-h-[34px] px-2 rounded-md bg-slate-950 border border-slate-700 text-white tabular-nums"
                  />
                </label>

                <label className="space-y-1">
                  <span className="text-slate-400">Fade In (ms)</span>
                  <input
                    type="number"
                    min={0}
                    step={50}
                    value={track.fadeInMs}
                    onChange={(e) => updateTrack(track.id, { fadeInMs: Math.max(0, Number(e.target.value) || 0) })}
                    className="w-full min-h-[34px] px-2 rounded-md bg-slate-950 border border-slate-700 text-white tabular-nums"
                  />
                </label>

                <label className="space-y-1">
                  <span className="text-slate-400">Fade Out (ms)</span>
                  <input
                    type="number"
                    min={0}
                    step={50}
                    value={track.fadeOutMs}
                    onChange={(e) => updateTrack(track.id, { fadeOutMs: Math.max(0, Number(e.target.value) || 0) })}
                    className="w-full min-h-[34px] px-2 rounded-md bg-slate-950 border border-slate-700 text-white tabular-nums"
                  />
                </label>
              </div>

              <label className="inline-flex items-center gap-2 text-xs text-slate-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={track.loop}
                  onChange={(e) => updateTrack(track.id, { loop: e.target.checked })}
                  className="accent-sky-500 rounded"
                />
                <span>Loop track to fill timeline duration</span>
              </label>
            </div>
          ))}

          {/* Mixdown Export Bar */}
          <div className="rounded-xl bg-slate-900 border border-slate-800 p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <p className="text-sm font-semibold text-white">Export Combined Audio Mix</p>
              <p className="text-xs text-slate-400">
                Renders all unmuted tracks with trim, delay, volume, fades and loop synced to {(project.canvas.durationMs / 1000).toFixed(2)}s.
              </p>
            </div>
            <div className="flex items-center gap-2">
              <select
                value={mixFormat}
                onChange={(e) => setMixFormat(e.target.value as 'wav' | 'mp3' | 'm4a' | 'ogg')}
                className="min-h-[40px] px-3 rounded-lg bg-slate-950 border border-slate-700 text-xs font-medium text-white"
              >
                <option value="wav">WAV (PCM)</option>
                <option value="mp3" disabled={capabilities ? !capabilities.formats.mp3 : false}>MP3</option>
                <option value="m4a" disabled={capabilities ? !capabilities.formats.m4a : false}>M4A (AAC)</option>
                <option value="ogg" disabled={capabilities ? !capabilities.formats.ogg : false}>OGG</option>
              </select>
              <button
                type="button"
                disabled={mixBusy}
                onClick={() => void handleExportMixdown()}
                className="min-h-[40px] px-4 py-2 rounded-lg bg-sky-500 hover:bg-sky-400 disabled:opacity-50 text-xs font-semibold text-slate-950 inline-flex items-center gap-1.5 whitespace-nowrap"
              >
                <Download className="w-4 h-4" />
                <span>{mixBusy ? 'Rendering...' : 'Download Mix'}</span>
              </button>
            </div>
          </div>
        </div>
      )}

      <audio
        ref={previewAudioRef}
        src={previewUrl || undefined}
        onEnded={() => setPlayingTrackId(null)}
        className="hidden"
      />
    </div>
  );
}

import React, { useMemo, useState } from 'react';
import { authFetch } from '../services/privateAuth';
import {
  AlertCircle,
  CheckCircle2,
  Copy,
  Download,
  ExternalLink,
  Eye,
  File,
  FileArchive,
  FileText,
  Film,
  FolderOpen,
  Globe,
  Image as ImageIcon,
  Loader2,
  Music,
  Pause,
  Play,
  RotateCcw,
  Search,
  Smartphone,
  Trash2,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import type { DownloadItem, DownloadStatus, FileCategory } from '../types/browser';
import { formatBytes, formatMediaTypeLabel, formatSpeed, getDisplayHost, parseOmniboxInput } from '../services/urlUtils';

interface ProbedVideoItem {
  url: string;
  filename: string;
  title: string;
  mimeType: string;
  extension: string;
  sizeBytes?: number;
  width?: number;
  height?: number;
  qualityLabel: string;
  durationSec?: number;
  videoCodec?: string;
  hasAudio: boolean;
  audioCodec?: string;
  posterUrl?: string;
}

interface ProbedImageItem {
  url: string;
  filename: string;
  mimeType?: string;
  extension: string;
  width?: number;
  height?: number;
  sizeBytes?: number;
  isAnimated?: boolean;
}

interface ProbeResponse {
  pageTitle?: string;
  finalUrl: string;
  isDirectFile: boolean;
  videos: ProbedVideoItem[];
  images: ProbedImageItem[];
  note?: string;
}

interface DownloadManagerViewProps {
  downloads: DownloadItem[];
  onStartDirectDownload: (url: string, filename?: string, mimeType?: string) => void;
  onInspectPageUrl?: (url: string) => void;
  onPause: (id: string) => void;
  onResume: (id: string) => void;
  onCancel: (id: string) => void;
  onRetry: (id: string) => void;
  onOpenFile: (id: string) => boolean;
  onPreviewDownloaded: (id: string) => void;
  hasSessionFile: (id: string) => boolean;
  onRemove: (id: string) => void;
  onClearHistory: () => void;
  onCopyUrl: (url: string, label: string) => void;
}

function getCategoryIcon(category: FileCategory) {
  switch (category) {
    case 'image':
      return ImageIcon;
    case 'video':
      return Film;
    case 'audio':
      return Music;
    case 'document':
      return FileText;
    case 'archive':
      return FileArchive;
    default:
      return File;
  }
}

function getStatusLabel(status: DownloadStatus): string {
  switch (status) {
    case 'queued':
      return 'Queued';
    case 'downloading':
      return 'Downloading';
    case 'paused':
      return 'Paused';
    case 'completed':
      return 'Completed';
    case 'failed':
      return 'Failed';
    case 'cancelled':
      return 'Cancelled';
    case 'native':
      return 'Android Native Queue';
  }
}

function getStatusColorClass(status: DownloadStatus): string {
  switch (status) {
    case 'completed':
      return 'text-emerald-600 dark:text-emerald-400';
    case 'failed':
      return 'text-rose-600 dark:text-rose-400';
    case 'cancelled':
      return 'text-slate-500 dark:text-slate-400';
    case 'paused':
      return 'text-amber-600 dark:text-amber-400';
    default:
      return 'text-blue-600 dark:text-blue-400';
  }
}

export function DownloadManagerView({
  downloads,
  onStartDirectDownload,
  onInspectPageUrl,
  onPause,
  onResume,
  onCancel,
  onRetry,
  onOpenFile,
  onPreviewDownloaded,
  hasSessionFile,
  onRemove,
  onClearHistory,
  onCopyUrl,
}: DownloadManagerViewProps) {
  const [filter, setFilter] = useState<'all' | 'active' | 'completed' | 'failed'>('all');
  const [searchTerm, setSearchTerm] = useState('');
  const [downloadTab, setDownloadTab] = useState<'file' | 'video'>('file');
  const [directUrl, setDirectUrl] = useState('');
  const [directError, setDirectError] = useState<string | null>(null);
  const [directHintPageUrl, setDirectHintPageUrl] = useState<string | null>(null);
  const [videoUrl, setVideoUrl] = useState('');
  const [videoProbing, setVideoProbing] = useState(false);
  const [videoError, setVideoError] = useState<string | null>(null);
  const [probeResult, setProbeResult] = useState<ProbeResponse | null>(null);

  const counts = useMemo(() => {
    const active = downloads.filter((d) => ['queued', 'downloading', 'paused', 'native'].includes(d.status)).length;
    const completed = downloads.filter((d) => d.status === 'completed').length;
    const failed = downloads.filter((d) => d.status === 'failed' || d.status === 'cancelled').length;
    return { all: downloads.length, active, completed, failed };
  }, [downloads]);

  const filteredDownloads = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
    return downloads.filter((d) => {
      if (filter === 'active' && !['queued', 'downloading', 'paused', 'native'].includes(d.status)) return false;
      if (filter === 'completed' && d.status !== 'completed') return false;
      if (filter === 'failed' && d.status !== 'failed' && d.status !== 'cancelled') return false;
      if (q && !d.filename.toLowerCase().includes(q) && !d.url.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [downloads, filter, searchTerm]);

  const handleDirectSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setDirectError(null);
    setDirectHintPageUrl(null);
    const parsed = parseOmniboxInput(directUrl);
    if (parsed.kind === 'invalid') {
      setDirectError(parsed.error);
      return;
    }
    if (parsed.kind !== 'url') {
      setDirectError('Enter a direct http:// or https:// file URL (for example PNG, WebP, GIF, SVG, ZIP, PDF, or SVGA).');
      return;
    }
    const cleanPath = parsed.url.split('?')[0].split('#')[0].toLowerCase();
    const hasFileExt = /\.(png|jpe?g|webp|gif|apng|svg|avif|bmp|ico|pdf|zip|rar|7z|tar|gz|mp3|wav|m4a|ogg|aac|mp4|webm|mov|m4v|svga|doc|docx|xls|xlsx|txt|json)$/i.test(cleanPath);
    if (!hasFileExt && onInspectPageUrl) {
      // Warn before downloading an HTML webpage as a raw file
      setDirectHintPageUrl(parsed.url);
    }
    onStartDirectDownload(parsed.url);
    setDirectUrl('');
  };

  const handleVideoProbe = async (e: React.FormEvent) => {
    e.preventDefault();
    setVideoError(null);
    setProbeResult(null);
    const parsed = parseOmniboxInput(videoUrl);
    if (parsed.kind === 'invalid') {
      setVideoError(parsed.error);
      return;
    }
    if (parsed.kind !== 'url') {
      setVideoError('Enter a valid http:// or https:// video or website URL.');
      return;
    }
    setVideoProbing(true);
    try {
      const res = await authFetch('/api/video-downloader/probe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: parsed.url }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data?.error || 'Could not inspect this URL.');
      }
      setProbeResult(data as ProbeResponse);
    } catch (err) {
      setVideoError((err as Error).message || 'Failed to check video link.');
    } finally {
      setVideoProbing(false);
    }
  };

  return (
    <div className="max-w-5xl mx-auto px-4 sm:px-6 lg:px-8 py-6 sm:py-8 space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-slate-900 dark:text-white">Download Manager</h1>
          <p className="text-xs sm:text-sm text-slate-600 dark:text-slate-400">
            Download original PNG/WebP/GIF/SVG files byte-for-byte, or use the dedicated HD Video Downloader with original sound preserved.
          </p>
        </div>

        {downloads.length > 0 && (
          <button
            type="button"
            onClick={onClearHistory}
            className="min-h-[40px] px-3.5 py-2 rounded-xl border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 text-xs font-medium text-slate-700 dark:text-slate-200 inline-flex items-center gap-1.5 self-start sm:self-auto whitespace-nowrap transition-colors"
          >
            <Trash2 className="w-3.5 h-3.5" />
            <span>Clear Finished History</span>
          </button>
        )}
      </div>

      {/* Mode Switcher: Original File/Image vs Dedicated HD Video Downloader */}
      <div className="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 overflow-hidden">
        <div className="grid grid-cols-2 border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/60 p-1 gap-1">
          <button
            type="button"
            onClick={() => setDownloadTab('file')}
            className={`min-h-[40px] rounded-xl text-xs font-semibold inline-flex items-center justify-center gap-2 transition-colors ${
              downloadTab === 'file'
                ? 'bg-white dark:bg-slate-900 text-blue-600 dark:text-blue-400 shadow-sm'
                : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
            }`}
          >
            <ImageIcon className="w-4 h-4" />
            <span>Original File / Image</span>
          </button>
          <button
            type="button"
            onClick={() => setDownloadTab('video')}
            className={`min-h-[40px] rounded-xl text-xs font-semibold inline-flex items-center justify-center gap-2 transition-colors ${
              downloadTab === 'video'
                ? 'bg-white dark:bg-slate-900 text-emerald-600 dark:text-emerald-400 shadow-sm'
                : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
            }`}
          >
            <Film className="w-4 h-4" />
            <span>Video Downloader (HD)</span>
          </button>
        </div>

        {downloadTab === 'file' ? (
          <form onSubmit={handleDirectSubmit} className="p-4 space-y-2.5">
            <label htmlFor="direct-download-input" className="block text-xs font-semibold text-slate-700 dark:text-slate-300">
              Direct File or Original Image URL (PNG, WebP, GIF, SVG, ZIP, PDF, SVGA)
            </label>
            <div className="flex flex-col sm:flex-row gap-2.5">
              <input
                id="direct-download-input"
                type="text"
                value={directUrl}
                onChange={(e) => {
                  setDirectUrl(e.target.value);
                  if (directError) setDirectError(null);
                  if (directHintPageUrl) setDirectHintPageUrl(null);
                }}
                placeholder="https://example.com/frame.png"
                className="flex-1 min-h-[44px] px-3.5 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-sm text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:outline-none focus:border-blue-500 font-mono"
              />
              <button
                type="submit"
                className="min-h-[44px] px-5 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 text-xs font-semibold text-white inline-flex items-center justify-center gap-2 transition-colors whitespace-nowrap shrink-0"
              >
                <Download className="w-4 h-4" />
                <span>Download Original</span>
              </button>
            </div>
            <p className="text-[11px] text-slate-500 dark:text-slate-400">
              Preserves exact original bytes and file format (PNG/WebP/GIF/SVG are never converted into video).
            </p>
            {directError && <p className="text-xs text-rose-600 dark:text-rose-400">{directError}</p>}
            {directHintPageUrl && onInspectPageUrl && (
              <div className="rounded-xl border border-amber-200 dark:border-amber-900/60 bg-amber-50 dark:bg-amber-950/30 p-3 flex flex-wrap items-center justify-between gap-2 text-xs text-amber-800 dark:text-amber-200">
                <span>This link looks like a webpage rather than a direct image/file. Want to pick original PNG/WebP/GIF images from it instead?</span>
                <button
                  type="button"
                  onClick={() => {
                    onInspectPageUrl(directHintPageUrl);
                    setDirectHintPageUrl(null);
                  }}
                  className="px-3 py-1.5 rounded-lg bg-amber-600 hover:bg-amber-700 text-white font-semibold inline-flex items-center gap-1.5 whitespace-nowrap"
                >
                  <Globe className="w-3.5 h-3.5" />
                  <span>Open in Browser</span>
                </button>
              </div>
            )}
          </form>
        ) : (
          <div className="p-4 space-y-4">
            <form onSubmit={(e) => void handleVideoProbe(e)} className="space-y-2.5">
              <label htmlFor="hd-video-input" className="block text-xs font-semibold text-slate-700 dark:text-slate-300">
                Video or Website URL (Full HD Quality + Original Sound Preserved)
              </label>
              <div className="flex flex-col sm:flex-row gap-2.5">
                <input
                  id="hd-video-input"
                  type="text"
                  value={videoUrl}
                  onChange={(e) => {
                    setVideoUrl(e.target.value);
                    if (videoError) setVideoError(null);
                  }}
                  placeholder="https://example.com/video.mp4 or webpage URL"
                  className="flex-1 min-h-[44px] px-3.5 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-sm text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:outline-none focus:border-emerald-500 font-mono"
                />
                <button
                  type="submit"
                  disabled={videoProbing}
                  className="min-h-[44px] px-5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:opacity-60 text-xs font-semibold text-white inline-flex items-center justify-center gap-2 transition-colors whitespace-nowrap shrink-0"
                >
                  {videoProbing ? <Loader2 className="w-4 h-4 animate-spin" /> : <Search className="w-4 h-4" />}
                  <span>{videoProbing ? 'Scanning...' : 'Find HD Video'}</span>
                </button>
              </div>
              <p className="text-[11px] text-slate-500 dark:text-slate-400">
                Checks resolution (4K/1080p/720p), codec, and audio track. Downloads lossless original HD or universal HD MP4 with AAC sound.
              </p>
              {videoError && <p className="text-xs text-rose-600 dark:text-rose-400">{videoError}</p>}
            </form>

            {probeResult && (
              <div className="space-y-4 pt-3 border-t border-slate-200 dark:border-slate-800">
                {probeResult.note && (
                  <p className="text-xs text-amber-700 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-900/60 rounded-xl px-3 py-2">
                    {probeResult.note}
                  </p>
                )}

                {probeResult.videos.length > 0 && (
                  <div className="space-y-2.5">
                    <p className="text-xs font-semibold text-slate-700 dark:text-slate-300">
                      Detected HD Videos ({probeResult.videos.length})
                    </p>
                    <div className="space-y-2.5">
                      {probeResult.videos.map((v, idx) => (
                        <div
                          key={`${v.url}_${idx}`}
                          className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/70 p-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                        >
                          <div className="min-w-0 space-y-1">
                            <p className="text-xs font-semibold text-slate-900 dark:text-white truncate">{v.filename}</p>
                            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-slate-600 dark:text-slate-400">
                              <span className="px-1.5 py-0.5 rounded bg-emerald-100 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300 font-semibold">
                                {v.qualityLabel}
                              </span>
                              <span className="inline-flex items-center gap-1">
                                {v.hasAudio ? (
                                  <>
                                    <Volume2 className="w-3 h-3 text-emerald-600 dark:text-emerald-400" />
                                    <span className="text-emerald-700 dark:text-emerald-400">
                                      Sound: {v.audioCodec?.toUpperCase() || 'YES'}
                                    </span>
                                  </>
                                ) : (
                                  <>
                                    <VolumeX className="w-3 h-3 text-slate-400" />
                                    <span>Silent / Unknown</span>
                                  </>
                                )}
                              </span>
                              {v.videoCodec && <span className="uppercase font-mono">{v.videoCodec}</span>}
                              {v.durationSec && <span className="tabular-nums">{v.durationSec}s</span>}
                              {v.sizeBytes && <span className="font-mono tabular-nums">{formatBytes(v.sizeBytes)}</span>}
                            </div>
                          </div>
                          <div className="flex flex-wrap items-center gap-2 shrink-0">
                            <button
                              type="button"
                              onClick={() => onStartDirectDownload(v.url, v.filename, v.mimeType)}
                              className="min-h-[38px] px-3 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-700 text-xs font-semibold text-white inline-flex items-center gap-1.5 whitespace-nowrap"
                            >
                              <Download className="w-3.5 h-3.5" />
                              <span>Original HD</span>
                            </button>
                            <a
                              href={`/api/video-downloader/mp4?url=${encodeURIComponent(v.url)}&filename=${encodeURIComponent(v.filename)}&referer=${encodeURIComponent(probeResult.finalUrl)}`}
                              download={v.filename.replace(/\.[^.]+$/, '') + '.mp4'}
                              className="min-h-[38px] px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-xs font-semibold text-white inline-flex items-center gap-1.5 whitespace-nowrap"
                            >
                              <Film className="w-3.5 h-3.5" />
                              <span>HD MP4 + Sound</span>
                            </a>
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {probeResult.images.length > 0 && (
                  <div className="space-y-2.5 pt-2 border-t border-slate-200 dark:border-slate-800">
                    <p className="text-xs font-semibold text-slate-700 dark:text-slate-300">
                      Original Images Found on This Page ({probeResult.images.length})
                    </p>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                      {probeResult.images.slice(0, 6).map((im, idx) => (
                        <div
                          key={`${im.url}_${idx}`}
                          className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/60 p-2.5 flex items-center justify-between gap-2.5"
                        >
                          <div className="min-w-0">
                            <p className="text-xs font-medium text-slate-900 dark:text-white truncate">{im.filename}</p>
                            <p className="text-[11px] text-slate-500 font-mono">
                              {im.extension.toUpperCase()}
                              {im.width && im.height ? ` · ${im.width}×${im.height}` : ''}
                              {im.sizeBytes ? ` · ${formatBytes(im.sizeBytes)}` : ''}
                            </p>
                          </div>
                          <button
                            type="button"
                            onClick={() => onStartDirectDownload(im.url, im.filename, im.mimeType)}
                            className="min-h-[34px] px-2.5 rounded-lg bg-blue-600 hover:bg-blue-700 text-xs font-semibold text-white shrink-0"
                          >
                            Save {im.extension.toUpperCase()}
                          </button>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Filter & Search Bar */}
      <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-3">
        <div className="flex items-center p-1 rounded-xl bg-slate-200/70 dark:bg-slate-800 overflow-x-auto">
          {(
            [
              { id: 'all', label: `All (${counts.all})` },
              { id: 'active', label: `Active (${counts.active})` },
              { id: 'completed', label: `Completed (${counts.completed})` },
              { id: 'failed', label: `Failed / Cancelled (${counts.failed})` },
            ] as const
          ).map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setFilter(tab.id)}
              className={`min-h-[36px] px-3 py-1.5 rounded-lg text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                filter === tab.id
                  ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-white shadow-sm'
                  : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>

        <div className="relative sm:w-64">
          <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="text"
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            placeholder="Filter by filename..."
            aria-label="Filter downloads"
            className="w-full min-h-[40px] pl-9 pr-3 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-xs text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:outline-none focus:border-blue-500"
          />
        </div>
      </div>

      {/* Download List */}
      {filteredDownloads.length === 0 ? (
        <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-10 text-center space-y-2.5">
          <Download className="w-7 h-7 text-slate-400 mx-auto" />
          <p className="text-sm font-semibold text-slate-900 dark:text-white">
            {downloads.length === 0 ? 'No downloads yet' : 'No downloads match this filter'}
          </p>
          <p className="text-xs text-slate-500 dark:text-slate-400 max-w-md mx-auto">
            {downloads.length === 0
              ? 'Long-press any accessible image inside the Website Viewer or paste a direct file URL above to start downloading.'
              : 'Try switching tabs or clearing your filename search.'}
          </p>
        </div>
      ) : (
        <div className="space-y-3">
          {filteredDownloads.map((item) => {
            const Icon = getCategoryIcon(item.category);
            const isActive = item.status === 'downloading' || item.status === 'queued';
            const isPaused = item.status === 'paused';
            const isCompleted = item.status === 'completed';
            const isFailed = item.status === 'failed' || item.status === 'cancelled';
            const canOpenSession = hasSessionFile(item.id) || Boolean(item.viaAndroidNative);

            return (
              <div
                key={item.id}
                className="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-4 space-y-3"
              >
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                  <div className="flex items-start gap-3 min-w-0">
                    <div className="w-10 h-10 rounded-xl bg-slate-100 dark:bg-slate-800 border border-slate-200/70 dark:border-slate-700/70 flex items-center justify-center text-slate-600 dark:text-slate-300 shrink-0 overflow-hidden">
                      {item.thumbnailDataUrl ? (
                        <img
                          src={item.thumbnailDataUrl}
                          alt={item.filename}
                          className="w-full h-full object-contain"
                        />
                      ) : (
                        <Icon className="w-5 h-5" />
                      )}
                    </div>

                    <div className="min-w-0 space-y-1">
                      <div className="flex items-center gap-2">
                        <p className="text-sm font-semibold text-slate-900 dark:text-white truncate">
                          {item.filename}
                        </p>
                        {item.viaAndroidNative && (
                          <Smartphone
                            className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 shrink-0"
                            aria-label="Android Native DownloadManager"
                          />
                        )}
                      </div>

                      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-slate-500 dark:text-slate-400">
                        <span className={`font-medium ${getStatusColorClass(item.status)}`}>
                          {getStatusLabel(item.status)}
                        </span>
                        <span aria-hidden="true">·</span>
                        <span className="font-mono uppercase">{item.extension}</span>
                        <span aria-hidden="true">·</span>
                        <span className="font-mono tabular-nums">
                          {formatBytes(item.downloadedBytes)}
                          {item.totalBytes ? ` / ${formatBytes(item.totalBytes)}` : ''}
                        </span>
                        {item.status === 'downloading' && item.speedBps > 0 && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span className="font-mono tabular-nums">{formatSpeed(item.speedBps)}</span>
                          </>
                        )}
                        <span aria-hidden="true">·</span>
                        <span className="truncate max-w-[180px]">{getDisplayHost(item.url)}</span>
                      </div>
                    </div>
                  </div>

                  {/* Controls */}
                  <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                    {isActive && (
                      <button
                        type="button"
                        onClick={() => onPause(item.id)}
                        className="min-h-[38px] px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 text-xs font-medium text-slate-800 dark:text-slate-200 inline-flex items-center gap-1.5 transition-colors"
                      >
                        <Pause className="w-3.5 h-3.5" />
                        <span>Pause</span>
                      </button>
                    )}

                    {isPaused && (
                      <button
                        type="button"
                        onClick={() => onResume(item.id)}
                        className="min-h-[38px] px-3 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-700 text-xs font-semibold text-white inline-flex items-center gap-1.5 transition-colors"
                      >
                        <Play className="w-3.5 h-3.5" />
                        <span>{item.supportsRange ? 'Resume' : 'Restart'}</span>
                      </button>
                    )}

                    {(isActive || isPaused || item.status === 'native') && (
                      <button
                        type="button"
                        onClick={() => onCancel(item.id)}
                        className="min-h-[38px] px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-rose-50 dark:hover:bg-rose-950/40 hover:text-rose-600 dark:hover:text-rose-400 text-xs font-medium text-slate-700 dark:text-slate-300 inline-flex items-center gap-1.5 transition-colors"
                      >
                        <X className="w-3.5 h-3.5" />
                        <span>Cancel</span>
                      </button>
                    )}

                    {isFailed && (
                      <button
                        type="button"
                        onClick={() => onRetry(item.id)}
                        className="min-h-[38px] px-3 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-700 text-xs font-semibold text-white inline-flex items-center gap-1.5 transition-colors"
                      >
                        <RotateCcw className="w-3.5 h-3.5" />
                        <span>Retry</span>
                      </button>
                    )}

                    {isCompleted && (
                      <>
                        {hasSessionFile(item.id) && (item.category === 'image' || item.category === 'video') && (
                          <button
                            type="button"
                            onClick={() => onPreviewDownloaded(item.id)}
                            className="min-h-[38px] px-3 py-1.5 rounded-lg border border-blue-200 dark:border-blue-800 bg-blue-50 dark:bg-blue-950/40 hover:bg-blue-100 dark:hover:bg-blue-900/50 text-xs font-semibold text-blue-700 dark:text-blue-300 inline-flex items-center gap-1.5 transition-colors whitespace-nowrap"
                          >
                            <Eye className="w-3.5 h-3.5" />
                            <span>Preview Downloaded</span>
                          </button>
                        )}
                        {canOpenSession ? (
                          <button
                            type="button"
                            onClick={() => onOpenFile(item.id)}
                            className="min-h-[38px] px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-xs font-semibold text-white inline-flex items-center gap-1.5 transition-colors"
                          >
                            <FolderOpen className="w-3.5 h-3.5" />
                            <span>Save / Open</span>
                          </button>
                        ) : (
                          <button
                            type="button"
                            onClick={() => onRetry(item.id)}
                            className="min-h-[38px] px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 text-xs font-medium text-slate-700 dark:text-slate-200 inline-flex items-center gap-1.5 transition-colors"
                          >
                            <RotateCcw className="w-3.5 h-3.5" />
                            <span>Re-download</span>
                          </button>
                        )}
                      </>
                    )}

                    <button
                      type="button"
                      onClick={() => onCopyUrl(item.url, 'Download URL copied')}
                      aria-label={`Copy link for ${item.filename}`}
                      className="min-h-[38px] min-w-[38px] flex items-center justify-center rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-600 dark:text-slate-300 transition-colors"
                    >
                      <Copy className="w-3.5 h-3.5" />
                    </button>

                    <a
                      href={item.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      aria-label={`Open source URL for ${item.filename}`}
                      className="min-h-[38px] min-w-[38px] flex items-center justify-center rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-600 dark:text-slate-300 transition-colors"
                    >
                      <ExternalLink className="w-3.5 h-3.5" />
                    </a>

                    <button
                      type="button"
                      onClick={() => onRemove(item.id)}
                      aria-label={`Remove ${item.filename}`}
                      className="min-h-[38px] min-w-[38px] flex items-center justify-center rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-rose-50 dark:hover:bg-rose-950/40 hover:text-rose-600 dark:hover:text-rose-400 text-slate-600 dark:text-slate-300 transition-colors"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>

                {/* Progress Bar */}
                {(isActive || isPaused || isCompleted || item.status === 'native') && (
                  <div className="flex items-center gap-3">
                    <div className="flex-1 h-2 rounded-full bg-slate-100 dark:bg-slate-800 overflow-hidden">
                      <div
                        className={`h-full rounded-full transition-[width] duration-150 ${
                          isCompleted
                            ? 'bg-emerald-600'
                            : isPaused
                              ? 'bg-amber-500'
                              : 'bg-blue-600'
                        }`}
                        style={{ width: `${Math.max(item.progress, item.status === 'downloading' ? 4 : 0)}%` }}
                      />
                    </div>
                    <span className="text-xs font-mono tabular-nums text-slate-600 dark:text-slate-400 w-10 text-right">
                      {item.progress}%
                    </span>
                  </div>
                )}

                {/* Error Message */}
                {item.status === 'failed' && item.error && (
                  <div className="flex items-start gap-2 text-xs text-rose-600 dark:text-rose-400 bg-rose-50 dark:bg-rose-950/30 rounded-xl px-3 py-2">
                    <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                    <span>{item.error}</span>
                  </div>
                )}

                {item.status === 'completed' && (
                  <div className="flex flex-wrap items-center gap-1.5 text-xs text-emerald-600 dark:text-emerald-400">
                    <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                    <span>
                      {item.verifiedFormat
                        ? `Verified: ${formatMediaTypeLabel({
                            mediaFormat: item.verifiedFormat,
                            extension: item.extension,
                            isAnimated: item.verifiedIsAnimated,
                            frameCount: item.verifiedFrameCount,
                          })}${
                            item.verifiedWidth && item.verifiedHeight
                              ? ` · ${item.verifiedWidth} x ${item.verifiedHeight}`
                              : ''
                          }`
                        : 'Saved in original quality'}
                      {item.completedAt ? ` · ${new Date(item.completedAt).toLocaleTimeString()}` : ''}
                    </span>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

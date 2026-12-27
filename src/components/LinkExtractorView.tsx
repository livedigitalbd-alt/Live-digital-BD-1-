import React, { useMemo, useState } from 'react';
import {
  CheckCircle2,
  Clapperboard,
  Download,
  Image as ImageIcon,
  Layers,
  Link2,
  Loader2,
  Music,
  Package,
  Search,
  Sparkles,
} from 'lucide-react';
import type { ExtractedAssetCategory, ExtractedPackItem } from '../../server/linkExtractorRoutes';
import type { SvgaConversionTarget } from '../types/browser';
import { authFetch } from '../services/privateAuth';

interface LinkExtractorViewProps {
  onDownloadItem: (url: string, filename?: string, mimeType?: string) => void;
  onConvertToSvga: (target: SvgaConversionTarget) => void;
  onOpenInStudio?: () => void;
  onNotify?: (message: string, tone?: 'info' | 'success' | 'error') => void;
}

type FilterTab = 'all' | 'svga' | 'lottie' | 'gif' | 'video' | 'image' | 'audio';

const FORMAT_TABS: Array<{ id: FilterTab; label: string }> = [
  { id: 'all', label: 'সব' },
  { id: 'image', label: 'WebP / PNG / APNG' },
  { id: 'svga', label: 'SVGA' },
  { id: 'gif', label: 'GIF' },
  { id: 'lottie', label: 'PAG / VAP / Lottie' },
  { id: 'audio', label: 'MP3' },
  { id: 'video', label: 'MP4 / WebM' },
];

function FallbackMediaImg({
  proxySrc,
  directSrc,
  fallbackSrc,
  alt,
}: {
  proxySrc: string;
  directSrc: string;
  fallbackSrc?: string;
  alt: string;
}) {
  const candidates = [proxySrc, directSrc, fallbackSrc].filter(
    (u, i, arr): u is string => Boolean(u) && arr.indexOf(u) === i
  );
  const [step, setStep] = useState(0);
  const current = candidates[step];

  if (!current) {
    return (
      <div className="flex flex-col items-center gap-1.5 text-slate-400">
        <ImageIcon className="w-8 h-8" />
        <span className="text-[10px]">প্রিভিউ নেই</span>
      </div>
    );
  }

  return (
    <img
      src={current}
      alt={alt}
      loading="lazy"
      referrerPolicy="no-referrer"
      onError={() => setStep((s) => s + 1)}
      className="w-full h-full object-contain"
    />
  );
}

export function LinkExtractorView({
  onDownloadItem,
  onConvertToSvga,
  onOpenInStudio,
  onNotify,
}: LinkExtractorViewProps) {
  const [urlInput, setUrlInput] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sourceUrl, setSourceUrl] = useState('');
  const [pageTitle, setPageTitle] = useState('');
  const [items, setItems] = useState<ExtractedPackItem[]>([]);
  const [activeFilter, setActiveFilter] = useState<FilterTab>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [batchRunning, setBatchRunning] = useState(false);

  const handleScan = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    const trimmed = urlInput.trim();
    if (!trimmed) {
      setError('প্রথমে যেকোনো প্যাক বা প্রোডাক্ট লিংক পেস্ট করুন।');
      return;
    }

    setLoading(true);
    setError(null);
    try {
      const res = await authFetch('/api/extractor/scan', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: trimmed }),
      });
      const data = (await res.json()) as {
        ok?: boolean;
        sourceUrl?: string;
        title?: string;
        items?: ExtractedPackItem[];
        error?: string;
      };
      if (!res.ok) {
        throw new Error(data?.error || 'লিংক থেকে প্রোডাক্ট আনা যায়নি।');
      }
      setSourceUrl(data.sourceUrl || trimmed);
      setPageTitle(data.title || '');
      setItems(Array.isArray(data.items) ? data.items : []);
      setActiveFilter('all');
      if (!data.items || data.items.length === 0) {
        setError('এই লিংকে সরাসরি কোনো ফ্রেম, SVGA বা মিডিয়া ফাইল পাওয়া যায়নি। অন্য পেজ বা প্যাক লিংক দিয়ে চেষ্টা করুন।');
      } else {
        onNotify?.(`মোট ${data.items.length}টি ফাইল খুঁজে পাওয়া গেছে!`, 'success');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'লিংক স্ক্যান করা যায়নি।');
    } finally {
      setLoading(false);
    }
  };

  const counts = useMemo(() => {
    const c: Record<string, number> = { all: items.length };
    for (const item of items) {
      c[item.category] = (c[item.category] || 0) + 1;
    }
    return c;
  }, [items]);

  const filteredItems = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return items.filter((item) => {
      if (activeFilter !== 'all' && item.category !== activeFilter) return false;
      if (!q) return true;
      return (
        item.title.toLowerCase().includes(q) ||
        item.filename.toLowerCase().includes(q) ||
        item.ext.toLowerCase().includes(q) ||
        item.kindLabel.toLowerCase().includes(q)
      );
    });
  }, [items, activeFilter, searchQuery]);

  const handleDownloadAll = async () => {
    if (filteredItems.length === 0 || batchRunning) return;
    setBatchRunning(true);
    const list = filteredItems.slice(0, 25);
    onNotify?.(`${list.length}টি ফাইল ডাউনলোড শুরু হচ্ছে...`, 'info');
    for (let i = 0; i < list.length; i += 1) {
      const it = list[i];
      onDownloadItem(it.url, it.filename, it.mimeType);
      if (i < list.length - 1) {
        await new Promise((r) => window.setTimeout(r, 420));
      }
    }
    setBatchRunning(false);
    onNotify?.(`${list.length}টি ফাইল ডাউনলোড কিউতে পাঠানো হয়েছে।`, 'success');
  };

  const buildProxyUrl = (url: string) =>
    `/api/proxy?url=${encodeURIComponent(url)}${sourceUrl ? `&referer=${encodeURIComponent(sourceUrl)}` : ''}`;

  const handleOpenSvga = (item: ExtractedPackItem) => {
    onConvertToSvga({
      url: item.url,
      filename: item.filename.replace(/\.[a-z0-9]+$/i, '') + '.svga',
      mimeType: item.mimeType,
      isAnimated: item.isAnimated,
      referer: sourceUrl || undefined,
    });
  };

  return (
    <div className="max-w-6xl mx-auto px-3 sm:px-5 py-4 sm:py-6 space-y-5">
      {/* Header & Link Input Card */}
      <div className="rounded-3xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-sm p-4 sm:p-6 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div className="flex items-center gap-2.5">
            <div className="w-10 h-10 rounded-2xl bg-sky-500/15 border border-sky-500/30 flex items-center justify-center text-sky-600 dark:text-sky-400 shrink-0">
              <Package className="w-5 h-5" />
            </div>
            <div>
              <h1 className="text-base sm:text-lg font-bold tracking-tight text-slate-900 dark:text-white">
                লিংক থেকে ফ্রেম ও SVGA ডাউনলোড
              </h1>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                যেকোনো লিংক পেস্ট করুন — সম্পূর্ণ প্যাক, অ্যানিমেটেড ফ্রেম, SVGA, GIF ও ভিডিও অরিজিনাল কোয়ালিটিতে চলে আসবে।
              </p>
            </div>
          </div>
          {items.length > 0 && (
            <button
              type="button"
              onClick={() => void handleDownloadAll()}
              disabled={batchRunning || filteredItems.length === 0}
              className="min-h-[40px] px-4 rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white text-xs font-semibold inline-flex items-center justify-center gap-1.5 shrink-0"
            >
              {batchRunning ? <Loader2 className="w-4 h-4 animate-spin" /> : <Download className="w-4 h-4" />}
              <span>সব ডাউনলোড ({Math.min(25, filteredItems.length)})</span>
            </button>
          )}
        </div>

        <form onSubmit={handleScan} className="flex flex-col sm:flex-row gap-2">
          <div className="flex-1 flex items-center gap-2.5 min-h-[46px] px-3.5 rounded-2xl bg-slate-100 dark:bg-slate-950 border border-slate-200 dark:border-slate-700 focus-within:border-sky-500 transition-colors">
            <Link2 className="w-4 h-4 text-slate-400 shrink-0" />
            <input
              type="text"
              value={urlInput}
              onChange={(e) => setUrlInput(e.target.value)}
              placeholder="https://svgahub.com/packs/... বা যেকোনো লিংক পেস্ট করুন"
              className="w-full bg-transparent text-xs sm:text-sm text-slate-900 dark:text-white placeholder:text-slate-400 focus:outline-none min-w-0"
            />
          </div>
          <button
            type="submit"
            disabled={loading}
            className="min-h-[46px] px-5 rounded-2xl bg-sky-600 hover:bg-sky-500 disabled:opacity-60 text-white text-xs sm:text-sm font-semibold inline-flex items-center justify-center gap-2 shrink-0 transition-colors"
          >
            {loading ? <Loader2 className="w-4 h-4 animate-spin" /> : <Search className="w-4 h-4" />}
            <span>{loading ? 'খুঁজছি...' : 'খুঁজুন ও আনুন'}</span>
          </button>
        </form>

        {/* Format Filter Chips */}
        <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5">
          {FORMAT_TABS.map((tab) => {
            const count = counts[tab.id] || 0;
            const active = activeFilter === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setActiveFilter(tab.id)}
                className={`px-3 py-1.5 rounded-xl text-[11px] font-semibold whitespace-nowrap shrink-0 transition-colors border ${
                  active
                    ? 'bg-sky-600 border-sky-600 text-white'
                    : 'bg-slate-100 dark:bg-slate-800 border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white'
                }`}
              >
                {tab.label}
                {items.length > 0 && <span className="ml-1 opacity-80">({count})</span>}
              </button>
            );
          })}
        </div>

        {error && (
          <div className="rounded-xl bg-amber-50 dark:bg-amber-950/50 border border-amber-200 dark:border-amber-800/70 px-3.5 py-2.5 text-xs text-amber-800 dark:text-amber-200">
            {error}
          </div>
        )}
      </div>

      {/* Results Toolbar */}
      {items.length > 0 && (
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 px-1">
          <div className="flex items-center gap-2 text-xs text-slate-600 dark:text-slate-300 min-w-0">
            <CheckCircle2 className="w-4 h-4 text-emerald-500 shrink-0" />
            <span className="font-semibold truncate">{pageTitle || sourceUrl}</span>
            <span className="text-slate-400 shrink-0">· {filteredItems.length}টি ফাইল</span>
          </div>
          <div className="flex items-center gap-2 px-3 min-h-[38px] rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 sm:w-64">
            <Search className="w-3.5 h-3.5 text-slate-400 shrink-0" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="ফাইলের নাম বা ফরম্যাট খুঁজুন..."
              className="w-full bg-transparent text-xs text-slate-900 dark:text-white placeholder:text-slate-400 focus:outline-none"
            />
          </div>
        </div>
      )}

      {/* Product / Frame Grid */}
      {filteredItems.length > 0 && (
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-3 sm:gap-4">
          {filteredItems.map((item) => {
            const safePreview = buildProxyUrl(item.previewUrl || item.url);
            const isVideo = item.category === 'video';
            const isAudio = item.category === 'audio';
            const isSvga = item.category === 'svga';

            return (
              <div
                key={item.id}
                className="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 overflow-hidden flex flex-col shadow-sm hover:border-sky-400 dark:hover:border-sky-600 transition-colors"
              >
                {/* Checkerboard Transparent Preview */}
                <div
                  className="relative aspect-square flex items-center justify-center overflow-hidden p-2"
                  style={{
                    backgroundImage:
                      'linear-gradient(45deg, rgba(148,163,184,0.16) 25%, transparent 25%), linear-gradient(-45deg, rgba(148,163,184,0.16) 25%, transparent 25%), linear-gradient(45deg, transparent 75%, rgba(148,163,184,0.16) 75%), linear-gradient(-45deg, transparent 75%, rgba(148,163,184,0.16) 75%)',
                    backgroundSize: '18px 18px',
                    backgroundPosition: '0 0, 0 9px, 9px -9px, -9px 0',
                  }}
                >
                  <span className="absolute top-2 left-2 z-10 px-2 py-0.5 rounded-md bg-slate-900/80 text-white text-[10px] font-semibold">
                    {item.kindLabel}
                  </span>
                  <span className="absolute top-2 right-2 z-10 px-1.5 py-0.5 rounded-md bg-sky-600/90 text-white text-[9px] font-mono uppercase">
                    {item.ext}
                  </span>

                  {isAudio ? (
                    <div className="flex flex-col items-center gap-2 text-indigo-500">
                      <Music className="w-10 h-10" />
                      <span className="text-[10px] text-slate-500 dark:text-slate-400">Audio Track</span>
                    </div>
                  ) : isSvga ? (
                    <div className="flex flex-col items-center gap-2 text-sky-500">
                      <Layers className="w-10 h-10" />
                      <span className="text-[10px] font-semibold text-slate-600 dark:text-slate-300">SVGA File</span>
                    </div>
                  ) : isVideo ? (
                    <video
                      src={item.url}
                      poster={item.previewUrl !== item.url ? item.previewUrl : undefined}
                      muted
                      loop
                      autoPlay
                      playsInline
                      className="w-full h-full object-contain rounded-lg"
                    />
                  ) : (
                    <FallbackMediaImg
                      proxySrc={safePreview}
                      directSrc={item.previewUrl || item.url}
                      fallbackSrc={item.url}
                      alt={item.title}
                    />
                  )}
                </div>

                {/* Metadata & Actions */}
                <div className="p-2.5 sm:p-3 flex flex-col gap-2 flex-1">
                  <p className="text-[11px] font-semibold text-slate-800 dark:text-slate-100 truncate" title={item.filename}>
                    {item.title || item.filename}
                  </p>

                  <div className="mt-auto space-y-1.5">
                    <button
                      type="button"
                      onClick={() => onDownloadItem(item.url, item.filename, item.mimeType)}
                      className="w-full min-h-[34px] px-2.5 rounded-xl bg-sky-600 hover:bg-sky-500 text-white text-[11px] font-semibold inline-flex items-center justify-center gap-1.5 transition-colors"
                    >
                      <Download className="w-3.5 h-3.5 shrink-0" />
                      <span>ফ্রি ডাউনলোড</span>
                    </button>

                    {!isAudio && !isSvga && (
                      <button
                        type="button"
                        onClick={() => handleOpenSvga(item)}
                        className="w-full min-h-[32px] px-2.5 rounded-xl bg-emerald-600/15 hover:bg-emerald-600/25 border border-emerald-500/30 text-emerald-700 dark:text-emerald-300 text-[10px] font-semibold inline-flex items-center justify-center gap-1 transition-colors"
                      >
                        <Sparkles className="w-3 h-3 shrink-0" />
                        <span>SVGA হিসেবে নামান</span>
                      </button>
                    )}

                    <div className="grid grid-cols-2 gap-1.5">
                      <button
                        type="button"
                        onClick={() => onDownloadItem(item.url, item.filename, item.mimeType)}
                        className="min-h-[28px] px-2 rounded-lg bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-[10px] font-medium text-slate-700 dark:text-slate-200 inline-flex items-center justify-center gap-1"
                      >
                        <ImageIcon className="w-3 h-3 shrink-0" />
                        <span>{item.ext.toUpperCase()}</span>
                      </button>

                      {onOpenInStudio && (
                        <button
                          type="button"
                          onClick={onOpenInStudio}
                          className="min-h-[28px] px-2 rounded-lg bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-[10px] font-medium text-slate-700 dark:text-slate-200 inline-flex items-center justify-center gap-1"
                        >
                          <Clapperboard className="w-3 h-3 shrink-0" />
                          <span>এডিট</span>
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Empty State */}
      {!loading && items.length === 0 && !error && (
        <div className="rounded-3xl border border-dashed border-slate-300 dark:border-slate-700 p-10 text-center space-y-2">
          <Package className="w-9 h-9 mx-auto text-slate-400" />
          <p className="text-sm font-semibold text-slate-700 dark:text-slate-200">
            উপরে যেকোনো প্যাক বা ওয়েবসাইটের লিংক পেস্ট করুন
          </p>
          <p className="text-xs text-slate-500 dark:text-slate-400 max-w-md mx-auto">
            এক ক্লিকেই সব অ্যানিমেটেড ফ্রেম (ট্রান্সপারেন্ট ব্যাকগ্রাউন্ড সহ), SVGA, GIF, ভিডিও ও সাউন্ড বের হয়ে আসবে — সরাসরি অরিজিনাল কোয়ালিটিতে ডাউনলোড করতে পারবেন।
          </p>
        </div>
      )}
    </div>
  );
}

import express, { type Express, type Request, type Response } from 'express';
import * as cheerio from 'cheerio';
import { safeFetchWithRedirects, validatePublicUrl } from './security.ts';
import { getHdCandidateUrls } from './hdUrlUpgrader.ts';

function upgradeUrlToHd(rawUrl: string): string {
  const cands = getHdCandidateUrls(rawUrl);
  return cands[0] || rawUrl;
}

export type ExtractedAssetCategory = 'svga' | 'lottie' | 'gif' | 'video' | 'image' | 'audio';

export interface ExtractedPackItem {
  id: string;
  title: string;
  url: string;
  previewUrl: string;
  filename: string;
  ext: string;
  category: ExtractedAssetCategory;
  kindLabel: string;
  mimeType: string;
  companionVideoUrl?: string;
  isAnimated: boolean;
  sourceHost: string;
}

const SKIP_IMG_PATTERNS =
  /(?:logo|favicon|avatar-placeholder|icon-192|icon-512|og-image|sprite|pixel|1x1|analytics|badge-play|google-play|app-store|\/icons\/|\/category\/|\/categories\/|\/brand\/cat\/|\/cat\/|-(?:16|24|32|48|64|72|96)\.(?:webp|png|jpg|jpeg)(?:$|\?|#))/i;

function resolveAbsUrl(raw: string | undefined, baseUrl: string): string | null {
  if (!raw) return null;
  const trimmed = raw
    .trim()
    .replace(/\\u002F/gi, '/')
    .replace(/\\\//g, '/')
    .replace(/\\u0026/gi, '&')
    .replace(/[\\'"`]+$/g, '')
    .replace(/^[\\'"`]+/g, '');
  if (!trimmed || trimmed.startsWith('data:') || trimmed.startsWith('blob:') || trimmed.startsWith('javascript:') || trimmed.startsWith('#')) {
    return null;
  }
  try {
    const abs = new URL(trimmed, baseUrl);
    if (abs.protocol !== 'http:' && abs.protocol !== 'https:') return null;
    const str = abs.toString().replace(/\\+$/g, '');
    return str;
  } catch {
    return null;
  }
}

function getCleanExt(urlStr: string): string {
  try {
    const u = new URL(urlStr);
    const p = u.pathname.toLowerCase();
    const dot = p.lastIndexOf('.');
    if (dot >= 0) {
      const ext = p.slice(dot + 1).replace(/[^a-z0-9]/g, '');
      if (ext.length >= 2 && ext.length <= 5) return ext;
    }
  } catch {
    // ignore
  }
  return '';
}

function getFilenameFromUrl(urlStr: string, fallbackExt: string): string {
  try {
    const u = new URL(urlStr);
    const base = decodeURIComponent(u.pathname.split('/').pop() || '').trim();
    if (base && base.length <= 120) {
      const cleaned = base.replace(/[^a-zA-Z0-9._-]+/g, '_');
      if (cleaned.includes('.')) return cleaned;
      return `${cleaned}.${fallbackExt}`;
    }
  } catch {
    // ignore
  }
  return `asset_${Date.now()}.${fallbackExt}`;
}

function classifyUrl(urlStr: string): {
  category: ExtractedAssetCategory;
  ext: string;
  mimeType: string;
  isAnimated: boolean;
} | null {
  const ext = getCleanExt(urlStr);
  const lower = urlStr.toLowerCase();

  if (ext === 'svga' || lower.includes('.svga?')) {
    return { category: 'svga', ext: 'svga', mimeType: 'application/x-svga', isAnimated: true };
  }
  if (ext === 'pag' || ext === 'vap' || (ext === 'json' && /lottie|anim|svga|pag|vap|effect|gift/i.test(lower))) {
    return { category: 'lottie', ext: ext || 'json', mimeType: 'application/json', isAnimated: true };
  }
  if (ext === 'gif') {
    return { category: 'gif', ext: 'gif', mimeType: 'image/gif', isAnimated: true };
  }
  if (['mp4', 'webm', 'mov', 'm4v', 'ogv'].includes(ext)) {
    const mime = ext === 'webm' ? 'video/webm' : ext === 'mov' ? 'video/quicktime' : 'video/mp4';
    return { category: 'video', ext, mimeType: mime, isAnimated: true };
  }
  if (['webp', 'png', 'apng', 'jpg', 'jpeg', 'svg'].includes(ext)) {
    const isPosterOnly = /_poster\./i.test(lower);
    const isAnim =
      ext === 'apng' ||
      (ext === 'webp' && !isPosterOnly && /_card|anim|frame|gift|preview|media\/|pack|cdn\.|sticker|effect/i.test(lower)) ||
      (ext === 'svg' && lower.includes('anim'));
    const mime =
      ext === 'webp' ? 'image/webp' : ext === 'svg' ? 'image/svg+xml' : ext === 'png' || ext === 'apng' ? 'image/png' : 'image/jpeg';
    return { category: 'image', ext: ext === 'jpeg' ? 'jpg' : ext, mimeType: mime, isAnimated: isAnim };
  }
  if (['mp3', 'wav', 'm4a', 'ogg', 'aac', 'flac'].includes(ext)) {
    const mime = ext === 'mp3' ? 'audio/mpeg' : ext === 'wav' ? 'audio/wav' : ext === 'ogg' ? 'audio/ogg' : 'audio/mp4';
    return { category: 'audio', ext, mimeType: mime, isAnimated: false };
  }
  return null;
}

function inferKindLabel(title: string, urlStr: string, category: ExtractedAssetCategory): string {
  const hay = `${title} ${urlStr}`.toLowerCase();
  if (category === 'svga') return 'SVGA';
  if (category === 'audio') return 'অডিও';
  if (category === 'lottie') return 'অ্যানিমেশন';
  if (/frame|border|ring|avatar/.test(hay)) return 'ফ্রেম';
  if (/gift|rose|car|castle|dragon|heart/.test(hay)) return 'গিফট';
  if (/entry|entrance|banner|bar/.test(hay)) return 'এন্ট্রি';
  if (category === 'video') return 'ভিডিও';
  if (category === 'gif') return 'GIF';
  return 'ফাইল';
}

function stripPosterPairKey(urlStr: string): string {
  try {
    const u = new URL(urlStr);
    const p = u.pathname
      .replace(/_poster(\.[a-z0-9]+)$/i, '')
      .replace(/_play(\.[a-z0-9]+)$/i, '')
      .replace(/_card(\.[a-z0-9]+)$/i, '')
      .replace(/_thumb(\.[a-z0-9]+)$/i, '')
      .replace(/\.[a-z0-9]+$/i, '');
    return `${u.origin}${p}`.toLowerCase();
  } catch {
    return urlStr.toLowerCase();
  }
}

async function headExistsOk(urlStr: string, referer?: string): Promise<boolean> {
  try {
    const r = await safeFetchWithRedirects(urlStr, {
      method: 'HEAD',
      timeoutMs: 3500,
      maxRedirects: 3,
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
        ...(referer ? { Referer: referer } : {}),
      },
    });
    const ct = (r.response.headers.get('content-type') || '').toLowerCase();
    return r.response.ok && !ct.includes('text/html');
  } catch {
    return false;
  }
}

export function registerLinkExtractorRoutes(app: Express): void {
  app.post('/api/extractor/scan', express.json({ limit: '32kb' }), async (req: Request, res: Response) => {
    const rawUrl = typeof req.body?.url === 'string' ? req.body.url.trim() : '';
    if (!rawUrl) {
      return res.status(400).json({ error: 'একটি বৈধ লিংক দিন।' });
    }

    let normalizedUrl = rawUrl;
    if (!/^https?:\/\//i.test(normalizedUrl)) {
      normalizedUrl = `https://${normalizedUrl}`;
    }

    const validation = await validatePublicUrl(normalizedUrl);
    if (!validation.ok) {
      return res.status(400).json({ error: validation.reason || 'অবৈধ বা অনিরাপদ লিংক।' });
    }

    try {
      const fetchHtml = async (ua: string) =>
        safeFetchWithRedirects(validation.url.toString(), {
          timeoutMs: 20_000,
          maxRedirects: 5,
          headers: {
            'User-Agent': ua,
            Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8',
            'Accept-Language': 'en-US,en;q=0.9,bn;q=0.8',
          },
        });

      let fetchRes = await fetchHtml(
        'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36'
      );
      if (fetchRes.response.status === 403 || fetchRes.response.status === 429) {
        fetchRes = await fetchHtml(
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
        );
      }

      const finalUrl = fetchRes.finalUrl || normalizedUrl;
      const contentType = (fetchRes.response.headers.get('content-type') || '').toLowerCase();
      const sourceHost = (() => {
        try {
          return new URL(finalUrl).hostname.replace(/^www\./, '');
        } catch {
          return '';
        }
      })();

      // Direct media link pasted directly!
      const directMeta = classifyUrl(finalUrl);
      if (directMeta && !contentType.includes('text/html')) {
        const hdUrl = upgradeUrlToHd(finalUrl);
        const filename = getFilenameFromUrl(hdUrl, directMeta.ext);
        return res.json({
          ok: true,
          sourceUrl: finalUrl,
          title: filename,
          total: 1,
          items: [
            {
              id: 'item_0',
              title: filename.replace(/\.[a-z0-9]+$/i, ''),
              url: hdUrl,
              previewUrl: hdUrl,
              filename,
              ext: directMeta.ext,
              category: directMeta.category,
              kindLabel: inferKindLabel(filename, hdUrl, directMeta.category),
              mimeType: directMeta.mimeType,
              isAnimated: directMeta.isAnimated,
              sourceHost,
            },
          ],
        });
      }

      const html = await fetchRes.response.text();
      const $ = cheerio.load(html);
      const pageTitle = $('title').first().text().trim() || sourceHost;

      const byUrl = new Map<string, { title: string; url: string; previewUrl?: string; meta: NonNullable<ReturnType<typeof classifyUrl>> }>();

      const addCandidate = (raw: string | undefined, titleHint?: string, previewHint?: string) => {
        const abs = resolveAbsUrl(raw, finalUrl);
        if (!abs) return;
        if (SKIP_IMG_PATTERNS.test(abs)) return;
        const upgraded = upgradeUrlToHd(abs);
        const meta = classifyUrl(upgraded) || classifyUrl(abs);
        if (!meta) return;
        const target = meta ? upgraded : abs;
        const existing = byUrl.get(target);
        const cleanTitle = (titleHint || '').replace(/\s+/g, ' ').trim().slice(0, 80);
        if (!existing) {
          byUrl.set(target, {
            title: cleanTitle || getFilenameFromUrl(target, meta.ext).replace(/\.[a-z0-9]+$/i, ''),
            url: target,
            previewUrl: previewHint ? resolveAbsUrl(previewHint, finalUrl) || undefined : undefined,
            meta,
          });
        } else if (!existing.title && cleanTitle) {
          existing.title = cleanTitle;
        }
      };

      // 1. DOM elements: links, videos, sources, picture, images, audio, inline background-image
      $('a[href]').each((_, el) => {
        const href = $(el).attr('href');
        const text = $(el).text().trim() || $(el).attr('title') || $(el).attr('download') || '';
        addCandidate(href, text);
      });

      $('picture source[srcset]').each((_, el) => {
        const srcset = $(el).attr('srcset');
        if (!srcset) return;
        const last = srcset.split(',').pop()?.trim().split(/\s+/)[0];
        addCandidate(last);
      });

      $('video').each((_, el) => {
        const poster = $(el).attr('poster');
        const title = $(el).attr('title') || $(el).attr('aria-label') || $(el).closest('article,li,div').find('h2,h3,h4,p,span').first().text().trim();
        addCandidate($(el).attr('src') || $(el).attr('data-src'), title, poster);
        $(el).find('source').each((__, srcEl) => {
          addCandidate($(srcEl).attr('src'), title, poster);
        });
      });

      $('audio, audio source').each((_, el) => {
        addCandidate($(el).attr('src'), $(el).attr('title') || 'Audio Track');
      });

      $('img').each((_, el) => {
        const src =
          $(el).attr('data-svga') ||
          $(el).attr('data-webp') ||
          $(el).attr('data-original') ||
          $(el).attr('data-lazy-src') ||
          $(el).attr('data-lazy') ||
          $(el).attr('data-url') ||
          $(el).attr('data-src') ||
          $(el).attr('src');
        const alt = $(el).attr('alt') || $(el).attr('title') || '';
        const w = Number($(el).attr('width') || 0);
        const h = Number($(el).attr('height') || 0);
        if ((w > 0 && w < 44) || (h > 0 && h < 44)) return;
        addCandidate(src, alt);
        const srcset = $(el).attr('data-srcset') || $(el).attr('srcset');
        if (srcset) {
          const last = srcset.split(',').pop()?.trim().split(/\s+/)[0];
          addCandidate(last, alt);
        }
      });

      $('[style*="background-image"]').each((_, el) => {
        const style = $(el).attr('style') || '';
        const matches = style.match(/url\((['"]?)([^'")]+)\1\)/gi) || [];
        for (const m of matches) {
          const inner = m.replace(/^url\(['"]?|['"]?\)$/gi, '');
          addCandidate(inner);
        }
      });

      // 2. Scan embedded scripts/JSON/HTML for direct media URLs (captures SVGAHub packs, Next.js __NEXT_DATA__, SPA catalogs!)
      const urlMatches = html.match(/https?:(?:\\?\/){2}[^\s"'<>\\)]+\.(?:svga|webp|mp4|webm|gif|apng|png|jpg|jpeg|mp3|wav|m4a|pag|vap|json)(?:\?[^\s"'<>\\)]*)?/gi) || [];
      for (const match of urlMatches.slice(0, 1200)) {
        const clean = match.replace(/\\u002F/gi, '/').replace(/\\\//g, '/').replace(/\\u0026/gi, '&');
        if (SKIP_IMG_PATTERNS.test(clean)) continue;
        if (/_next\/static|fonts\.googleapis|gstatic\.com|manifest\.json|package\.json/i.test(clean)) continue;
        addCandidate(clean);
      }

      // 3. Also catch root-relative asset paths like /uploads/xxx.webp or /media/xxx.svga
      const relMatches = html.match(/["'](\/[a-zA-Z0-9_./-]+\.(?:svga|webp|mp4|webm|gif|apng|png|mp3|pag|vap))(?:\?[^"'\\]*)?["']/gi) || [];
      for (const match of relMatches.slice(0, 400)) {
        const inner = match.slice(1, -1);
        if (SKIP_IMG_PATTERNS.test(inner)) continue;
        addCandidate(inner);
      }

      // 4. Pair poster images with real full-size animated WebP/GIF frames (never hijack with _play.mp4!)
      const grouped = new Map<string, { video?: ExtractedPackItem; animatedWebp?: ExtractedPackItem; bestStatic?: ExtractedPackItem; others: ExtractedPackItem[] }>();
      let idx = 0;
      for (const entry of byUrl.values()) {
        const item: ExtractedPackItem = {
          id: `ext_${idx++}`,
          title: entry.title,
          url: entry.url,
          previewUrl: entry.previewUrl || entry.url,
          filename: getFilenameFromUrl(entry.url, entry.meta.ext),
          ext: entry.meta.ext,
          category: entry.meta.category,
          kindLabel: inferKindLabel(entry.title, entry.url, entry.meta.category),
          mimeType: entry.meta.mimeType,
          isAnimated: entry.meta.isAnimated,
          sourceHost,
        };

        if (item.category === 'svga' || item.category === 'audio' || item.category === 'lottie') {
          const gKey = `direct_${item.url}`;
          grouped.set(gKey, { others: [item] });
          continue;
        }

        const key = stripPosterPairKey(item.url);
        if (!grouped.has(key)) grouped.set(key, { others: [] });
        const g = grouped.get(key)!;
        if (item.category === 'video') {
          g.video = item;
        } else if (item.ext === 'webp' && !/_poster\./i.test(item.url)) {
          g.animatedWebp = item;
        } else if (item.category === 'gif') {
          g.others.push(item);
        } else if (!g.bestStatic || item.url.length < g.bestStatic.url.length) {
          g.bestStatic = item;
        }
      }

      const finalItems: ExtractedPackItem[] = [];
      for (const g of grouped.values()) {
        if (g.animatedWebp) {
          if (g.bestStatic && /_poster\./i.test(g.bestStatic.url)) {
            g.animatedWebp.previewUrl = g.bestStatic.url;
          }
          g.animatedWebp.isAnimated = true;
          finalItems.push(g.animatedWebp);
        } else if (g.bestStatic) {
          // Only push static item here; skip duplicate companion _play.mp4 videos when a frame card exists!
          finalItems.push(g.bestStatic);
        } else if (g.video && !/_play\.|_preview\./i.test(g.video.url)) {
          finalItems.push(g.video);
        }
        for (const o of g.others) finalItems.push(o);
      }

      // 5. Auto-promote *_poster.webp (static thumbnail) to full animated *.webp if it exists (fast parallel HEAD check!)
      const posterCandidates = finalItems
        .filter((it) => it.ext === 'webp' && /_poster\.webp(?:$|\?)/i.test(it.url))
        .slice(0, 32);
      if (posterCandidates.length > 0) {
        const promoTarget = (u: string) => u.replace(/_poster\.webp(?=$|\?)/i, '.webp');
        // Probe first item quickly to confirm this host serves full animated <hash>.webp files
        const sampleFull = promoTarget(posterCandidates[0].url);
        const hostSupportsFull = await headExistsOk(sampleFull, finalUrl);
        if (hostSupportsFull) {
          for (const it of finalItems) {
            if (it.ext === 'webp' && /_poster\.webp(?:$|\?)/i.test(it.url)) {
              const fullUrl = promoTarget(it.url);
              it.previewUrl = it.url; // crisp fast poster preview in grid
              it.url = fullUrl; // REAL full animated transparent WebP on download & SVGA!
              it.filename = getFilenameFromUrl(fullUrl, 'webp');
              it.isAnimated = true;
              it.kindLabel = inferKindLabel(it.title, fullUrl, 'image');
            }
          }
        }
      }

      // Sort: SVGA -> Animated WebP/GIF -> Images -> Lottie -> Audio -> Video
      const rank: Record<ExtractedAssetCategory, number> = {
        svga: 0,
        gif: 1,
        image: 2,
        lottie: 3,
        audio: 4,
        video: 5,
      };
      finalItems.sort((a, b) => {
        if (a.isAnimated !== b.isAnimated) return a.isAnimated ? -1 : 1;
        return rank[a.category] - rank[b.category];
      });

      res.setHeader('Cache-Control', 'no-store');
      res.json({
        ok: true,
        sourceUrl: finalUrl,
        title: pageTitle,
        total: finalItems.length,
        items: finalItems.slice(0, 160),
      });
    } catch (err) {
      res.status(502).json({
        error: err instanceof Error ? err.message : 'লিংক থেকে প্রোডাক্ট আনা যায়নি।',
      });
    }
  });
}

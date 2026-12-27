import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { Express, Request, Response } from 'express';
import { getFfmpegBin, probeMedia } from './ffmpegBin.ts';
import { inspectTargetUrl } from './inspector.ts';
import { safeFetchWithRedirects, validatePublicUrl } from './security.ts';

const execFileAsync = promisify(execFile);
const MAX_VIDEO_BYTES = 120 * 1024 * 1024;

export interface ProbedVideoItem {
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

export interface ProbedImageItem {
  url: string;
  filename: string;
  mimeType?: string;
  extension: string;
  width?: number;
  height?: number;
  sizeBytes?: number;
  isAnimated?: boolean;
}

function formatQualityLabel(width?: number, height?: number): string {
  const maxDim = Math.max(width || 0, height || 0);
  const minDim = Math.min(width || 0, height || 0);
  if (!width || !height) return 'Original Quality';
  if (minDim >= 2160 || maxDim >= 3840) return `4K UHD (${width}×${height})`;
  if (minDim >= 1440 || maxDim >= 2560) return `2K QHD (${width}×${height})`;
  if (minDim >= 1080 || maxDim >= 1920) return `1080p Full HD (${width}×${height})`;
  if (minDim >= 720 || maxDim >= 1280) return `720p HD (${width}×${height})`;
  if (minDim >= 480) return `480p (${width}×${height})`;
  return `${width}×${height}`;
}

function sanitizeMp4Name(raw: string): string {
  const stem = raw
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .replace(/^\.+/, '')
    .replace(/\.[a-z0-9]{1,8}$/i, '')
    .slice(0, 72);
  return `${stem || 'video-hd'}.mp4`;
}

async function probeVideoFile(filePath: string): Promise<{
  width?: number;
  height?: number;
  durationSec?: number;
  videoCodec?: string;
  hasAudio: boolean;
  audioCodec?: string;
}> {
  try {
    const data = await probeMedia(filePath, 12_000);
    const vStream = data.streams.find((s) => s.codec_type === 'video');
    const aStream = data.streams.find((s) => s.codec_type === 'audio');
    const dur = Number(vStream?.duration || data.format?.duration || 0);
    return {
      width: vStream?.width,
      height: vStream?.height,
      durationSec: Number.isFinite(dur) && dur > 0 ? Number(dur.toFixed(2)) : undefined,
      videoCodec: vStream?.codec_name,
      hasAudio: Boolean(aStream),
      audioCodec: aStream?.codec_name,
    };
  } catch {
    return { hasAudio: false };
  }
}

async function fetchVideoHeadToTemp(
  rawUrl: string,
  tempDir: string,
  maxBytes: number,
  referer?: string
): Promise<{ filePath: string; totalBytes?: number; mimeType: string }> {
  const headers: Record<string, string> = { Accept: '*/*' };
  if (referer && /^https?:\/\//i.test(referer)) {
    headers.Referer = referer.replace(/[\r\n]/g, '').slice(0, 1024);
  }
  const { response } = await safeFetchWithRedirects(rawUrl, {
    method: 'GET',
    headers: maxBytes <= 4 * 1024 * 1024 ? { ...headers, Range: `bytes=0-${maxBytes - 1}` } : headers,
    timeoutMs: 25000,
  });

  if (!response.ok && response.status !== 206) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`Remote server returned HTTP ${response.status}.`);
  }

  const mimeType = (response.headers.get('content-type') || 'video/mp4').split(';')[0].trim().toLowerCase();
  const contentRange = response.headers.get('content-range');
  const contentLength = Number(response.headers.get('content-length') || 0);
  let totalBytes: number | undefined;
  if (contentRange) {
    const match = /\/(\d+)$/.exec(contentRange);
    if (match?.[1]) totalBytes = Number(match[1]);
  } else if (Number.isFinite(contentLength) && contentLength > 0) {
    totalBytes = contentLength;
  }

  const ext = mimeType.includes('webm')
    ? 'webm'
    : mimeType.includes('quicktime')
      ? 'mov'
      : mimeType.includes('ogg')
        ? 'ogv'
        : 'mp4';
  const filePath = path.join(tempDir, `source.${ext}`);
  const out = fs.createWriteStream(filePath);
  const reader = response.body?.getReader();
  let written = 0;

  if (!reader) {
    out.end();
    throw new Error('Remote server returned an empty video stream.');
  }

  try {
    while (written < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        const remaining = maxBytes - written;
        const chunk = value.byteLength > remaining ? value.subarray(0, remaining) : value;
        out.write(chunk);
        written += chunk.byteLength;
        if (written >= maxBytes) {
          await reader.cancel().catch(() => {});
          break;
        }
      }
    }
  } finally {
    await new Promise<void>((resolve) => out.end(resolve));
  }

  if (maxBytes >= MAX_VIDEO_BYTES && totalBytes && totalBytes > MAX_VIDEO_BYTES) {
    throw new Error(`Video exceeds the ${Math.round(MAX_VIDEO_BYTES / (1024 * 1024))} MB transcode limit. Download the original file directly instead.`);
  }

  return { filePath, totalBytes, mimeType };
}

export function registerVideoDownloaderRoutes(app: Express): void {
  // Probe a direct video link OR webpage URL for downloadable HD videos & original images
  app.post('/api/video-downloader/probe', async (req: Request, res: Response) => {
    const rawUrl = typeof req.body?.url === 'string' ? req.body.url.trim() : '';
    if (!rawUrl) {
      return res.status(400).json({ error: 'Enter a valid http:// or https:// video or website URL.' });
    }
    const check = await validatePublicUrl(rawUrl);
    if (!check.ok) {
      return res.status(check.statusCode).json({ error: check.reason });
    }

    let tempDir = '';
    try {
      const inspection = await inspectTargetUrl(check.url.toString());
      const videos: ProbedVideoItem[] = [];
      const images: ProbedImageItem[] = [];

      const rawVideos = inspection.mediaFiles.filter(
        (m) => m.kind === 'video' && !m.staticPreviewOnly
      );

      for (const im of inspection.images.slice(0, 20)) {
        images.push({
          url: im.url,
          filename: im.filename,
          mimeType: im.mimeType,
          extension: im.extension,
          width: im.width,
          height: im.height,
          sizeBytes: im.sizeBytes,
          isAnimated: im.isAnimated,
        });
      }

      if (rawVideos.length > 0) {
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ldbd-vprobe-'));
      }

      // Deep-probe up to 6 videos via ffprobe on the header bytes to reveal real HD resolution & audio track
      for (let i = 0; i < Math.min(rawVideos.length, 6); i += 1) {
        const media = rawVideos[i];
        let probed: {
          width?: number;
          height?: number;
          durationSec?: number;
          videoCodec?: string;
          hasAudio: boolean;
          audioCodec?: string;
        } = { hasAudio: false };
        let sizeBytes = media.sizeBytes;
        try {
          const head = await fetchVideoHeadToTemp(
            media.url,
            tempDir,
            3 * 1024 * 1024,
            inspection.finalUrl
          );
          if (!sizeBytes && head.totalBytes) sizeBytes = head.totalBytes;
          probed = await probeVideoFile(head.filePath);
          fs.rmSync(head.filePath, { force: true });
        } catch {
          // Keep metadata fallback if range probe is blocked by origin
        }
        videos.push({
          url: media.url,
          filename: media.filename,
          title: media.title || media.filename,
          mimeType: media.mimeType || 'video/mp4',
          extension: media.extension || 'mp4',
          sizeBytes,
          width: probed.width,
          height: probed.height,
          qualityLabel: formatQualityLabel(probed.width, probed.height),
          durationSec: probed.durationSec,
          videoCodec: probed.videoCodec,
          hasAudio: probed.hasAudio,
          audioCodec: probed.audioCodec,
          posterUrl: media.posterUrl,
        });
      }

      // Include any remaining discovered videos beyond the first 6 without extra probes
      for (let i = 6; i < rawVideos.length; i += 1) {
        const media = rawVideos[i];
        videos.push({
          url: media.url,
          filename: media.filename,
          title: media.title || media.filename,
          mimeType: media.mimeType || 'video/mp4',
          extension: media.extension || 'mp4',
          sizeBytes: media.sizeBytes,
          qualityLabel: 'Original Quality',
          hasAudio: false,
          posterUrl: media.posterUrl,
        });
      }

      res.setHeader('Cache-Control', 'no-store');
      res.json({
        pageTitle: inspection.title,
        finalUrl: inspection.finalUrl,
        isDirectFile: inspection.isDirectFile,
        videos,
        images,
        note:
          videos.length === 0
            ? 'No direct downloadable MP4/WebM video file was found at this link. If this site uses streaming playlists or images only, check Original Images below or copy the direct video URL.'
            : undefined,
      });
    } catch (err) {
      res.status(502).json({
        error: (err as Error).message || 'Could not inspect this URL for video files.',
      });
    } finally {
      if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  // High-quality MP4 download (lossless stream copy when already H.264, or CRF 18 HD encode + 192k AAC audio)
  app.get('/api/video-downloader/mp4', async (req: Request, res: Response) => {
    const rawUrl = typeof req.query.url === 'string' ? req.query.url.trim() : '';
    const requestedName = typeof req.query.filename === 'string' ? req.query.filename.trim() : 'video-hd';
    const rawReferer = typeof req.query.referer === 'string' ? req.query.referer.trim() : undefined;

    if (!rawUrl) {
      return res.status(400).json({ error: 'Missing video url.' });
    }
    const check = await validatePublicUrl(rawUrl);
    if (!check.ok) {
      return res.status(check.statusCode).json({ error: check.reason });
    }

    let tempDir = '';
    try {
      tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ldbd-vhd-'));
      const source = await fetchVideoHeadToTemp(
        check.url.toString(),
        tempDir,
        MAX_VIDEO_BYTES,
        rawReferer
      );
      const info = await probeVideoFile(source.filePath);
      const outputPath = path.join(tempDir, 'output-hd.mp4');

      const args: string[] = ['-y', '-hide_banner', '-loglevel', 'error', '-i', source.filePath];
      if (info.videoCodec === 'h264') {
        // Lossless video copy keeps exact HD pixels without re-compression blur
        args.push('-c:v', 'copy');
      } else {
        args.push(
          '-c:v',
          'libx264',
          '-crf',
          '18',
          '-preset',
          'veryfast',
          '-vf',
          'pad=ceil(iw/2)*2:ceil(ih/2)*2',
          '-pix_fmt',
          'yuv420p'
        );
      }

      if (info.hasAudio) {
        if (info.audioCodec === 'aac') {
          args.push('-c:a', 'copy');
        } else {
          args.push('-c:a', 'aac', '-b:a', '192k', '-ar', '44100');
        }
      } else {
        args.push('-an');
      }
      args.push('-movflags', '+faststart', outputPath);

      await execFileAsync(getFfmpegBin(), args, { timeout: 120_000, maxBuffer: 4 * 1024 * 1024 });
      const outBytes = fs.readFileSync(outputPath);
      if (outBytes.length === 0) {
        throw new Error('HD MP4 packaging produced an empty file.');
      }

      const safeFilename = sanitizeMp4Name(requestedName);
      res.setHeader('Content-Type', 'video/mp4');
      res.setHeader('Content-Disposition', `attachment; filename="${safeFilename}"`);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('X-Has-Audio', String(info.hasAudio));
      res.setHeader('Cache-Control', 'no-store');
      res.send(outBytes);
    } catch (err) {
      const error = err as Error & { stderr?: string };
      res.status(502).json({
        error:
          error.stderr?.trim().slice(0, 260) ||
          error.message ||
          'Failed to prepare HD MP4 download.',
      });
    } finally {
      if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
}

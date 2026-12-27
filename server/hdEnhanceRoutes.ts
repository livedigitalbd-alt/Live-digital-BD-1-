import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import express, { type Express, type Request, type Response } from 'express';
import sharp from 'sharp';
import {
  encodeSvga20Binary,
  parseSvgaBinary,
  verifySvgaIntegrity,
  type SvgaEncodeAudioInput,
} from '../src/services/svgaEncoder.ts';
import { findSystemFfprobe, getFfmpegBin, probeMedia } from './ffmpegBin.ts';

const execFileAsync = promisify(execFile);

const HD_SESSIONS_ROOT = path.join(os.tmpdir(), 'ldbd-hd-studio');
const SAFE_SESSION_RE = /^hd_[a-f0-9]{16}$/;
const MAX_SOURCE_BYTES = 100 * 1024 * 1024; // 100 MB
const MAX_AUDIO_BYTES = 40 * 1024 * 1024; // 40 MB
const MAX_CHUNK_BYTES = 8 * 1024 * 1024; // 8 MB per chunk (well below proxy limits)
const MAX_IMAGE_DIM = 7680; // True 8K
const MAX_VIDEO_DIM = 7680; // Up to 8K video (guarded by duration/memory caps)
const MAX_DURATION_SEC = 60;
const SESSION_TTL_MS = 30 * 60 * 1000;

const ALLOWED_SOURCE_EXTS = new Set([
  'png', 'jpg', 'jpeg', 'webp', 'gif', 'apng', 'svg', 'svga',
  'mp4', 'webm', 'mov', 'mkv', 'm4v', 'ogv', 'avi', '3gp',
]);
const ALLOWED_AUDIO_EXTS = new Set(['mp3', 'wav', 'm4a', 'aac', 'ogg', 'opus', 'webm', 'flac', 'mp4', '3gp', 'mpeg', 'mpga', 'm4r']);
const ALLOWED_OUTPUT_FORMATS = new Set(['original', 'svga', 'gif', 'webp', 'png', 'jpg', 'svg', 'mp4', 'webm']);
const ALLOWED_RESOLUTIONS = new Set(['original', '720p', '1080p', '2k', '4k', '8k', 'custom']);
const ALLOWED_CLARITY = new Set(['natural', 'crisp', 'ultra']);
const ALLOWED_AUDIO_MODES = new Set(['keep', 'replace', 'mix', 'mute']);

type MediaKind = 'image' | 'animated-image' | 'svg' | 'svga' | 'video';

export interface HdMediaInspectInfo {
  mediaType: MediaKind;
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

interface HdSession {
  id: string;
  dir: string;
  sourcePath?: string;
  sourceExt?: string;
  sourceSize: number;
  sourceName?: string;
  audioPath?: string;
  audioExt?: string;
  audioSize: number;
  audioName?: string;
  createdAt: number;
  lastTouchedAt: number;
}

const sessions = new Map<string, HdSession>();

function ensureRoot(): void {
  if (!fs.existsSync(HD_SESSIONS_ROOT)) {
    fs.mkdirSync(HD_SESSIONS_ROOT, { recursive: true });
  }
}

function assertInsideDir(rootDir: string, candidate: string): string {
  const safeRoot = path.resolve(rootDir);
  const resolved = path.resolve(candidate);
  if (!resolved.startsWith(safeRoot + path.sep)) {
    throw new Error('Invalid temporary file path.');
  }
  return resolved;
}

function cleanExt(raw: unknown, allowed: Set<string>, fallback: string): string {
  const s = String(raw || '').trim().toLowerCase().replace(/^\./, '');
  if (allowed.has(s)) return s;
  return fallback;
}

function sanitizeBaseName(raw: unknown): string {
  const s = String(raw || 'enhanced')
    .replace(/\.[a-z0-9]{1,8}$/i, '')
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .replace(/^[_.-]+/, '')
    .slice(0, 72);
  return s || 'enhanced';
}

function hasValidMp3Sync(buf: Buffer): boolean {
  if (buf.length < 64) return false;
  if (buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33) return true;
  if (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0) return true;
  return false;
}

function cleanupSession(id: string): void {
  const s = sessions.get(id);
  if (!s) return;
  sessions.delete(id);
  void fsp.rm(s.dir, { recursive: true, force: true }).catch(() => {});
}

function startSessionGarbageCollector(): void {
  const timer = setInterval(() => {
    const now = Date.now();
    for (const [id, s] of sessions.entries()) {
      if (now - s.lastTouchedAt > SESSION_TTL_MS) {
        cleanupSession(id);
      }
    }
  }, 10 * 60 * 1000);
  if (typeof timer.unref === 'function') timer.unref();
}

function parseFractionFps(raw?: string): number {
  if (!raw || raw === '0/0') return 0;
  const parts = raw.split('/');
  if (parts.length === 2) {
    const num = Number(parts[0]);
    const den = Number(parts[1]);
    if (Number.isFinite(num) && Number.isFinite(den) && den > 0) {
      return num / den;
    }
  }
  const v = Number(raw);
  return Number.isFinite(v) && v > 0 ? v : 0;
}

function parsePositiveDuration(...vals: Array<string | number | undefined>): number {
  for (const v of vals) {
    if (v === undefined || v === null) continue;
    const s = String(v).trim();
    if (!s || s.toUpperCase() === 'N/A') continue;
    const n = Number(s);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return 0;
}

function isAnimatedWebpBuffer(buf: Buffer): boolean {
  if (buf.length < 30) return false;
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WEBP') return false;
  return buf.includes(Buffer.from('ANIM')) || buf.includes(Buffer.from('ANMF'));
}

function hasWebpAlphaBuffer(buf: Buffer): boolean {
  if (buf.length < 30) return false;
  if (buf.toString('ascii', 12, 16) === 'VP8X' && buf.length > 20) {
    return (buf[20] & 0x10) !== 0;
  }
  return buf.includes(Buffer.from('ALPH'));
}

function isAnimatedPngBuffer(buf: Buffer): boolean {
  if (buf.length < 16) return false;
  return buf[0] === 0x89 && buf[1] === 0x50 && buf.includes(Buffer.from('acTL'));
}

function parseSvgDimensions(svgText: string): { width: number; height: number } {
  const vbMatch = svgText.match(/viewBox\s*=\s*["']\s*[-\d.]+\s+[-\d.]+\s+([\d.]+)\s+([\d.]+)\s*["']/i);
  const wMatch = svgText.match(/\bwidth\s*=\s*["']\s*([\d.]+)(?:px)?\s*["']/i);
  const hMatch = svgText.match(/\bheight\s*=\s*["']\s*([\d.]+)(?:px)?\s*["']/i);
  let w = wMatch ? Number(wMatch[1]) : 0;
  let h = hMatch ? Number(hMatch[1]) : 0;
  if ((w <= 0 || h <= 0) && vbMatch) {
    w = Number(vbMatch[1]) || 0;
    h = Number(vbMatch[2]) || 0;
  }
  if (w <= 0 || h <= 0) {
    w = 512;
    h = 512;
  }
  return { width: Math.round(w), height: Math.round(h) };
}

async function probeCapabilities(): Promise<{
  ffmpegAvailable: boolean;
  ffprobeAvailable: boolean;
  ffmpegVersion: string;
}> {
  let ffmpegAvailable = false;
  let ffprobeAvailable = false;
  let ffmpegVersion = '';
  try {
    const { stdout } = await execFileAsync(getFfmpegBin(), ['-version'], {
      timeout: 4000,
      windowsHide: true,
    });
    ffmpegAvailable = true;
    ffmpegVersion = (stdout || '').split('\n')[0]?.trim() || 'available';
  } catch {
    ffmpegAvailable = false;
  }
  ffprobeAvailable = Boolean(findSystemFfprobe()) || ffmpegAvailable;
  return { ffmpegAvailable, ffprobeAvailable, ffmpegVersion };
}

function readPngDimensions(buf: Buffer): { width: number; height: number; hasAlpha: boolean } | null {
  if (buf.length < 26) return null;
  if (buf[0] !== 0x89 || buf[1] !== 0x50 || buf[2] !== 0x4e || buf[3] !== 0x47) return null;
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  const colorType = buf[25];
  const hasAlpha = colorType === 4 || colorType === 6 || buf.includes(Buffer.from('tRNS'));
  return width > 0 && height > 0 ? { width, height, hasAlpha } : null;
}

function readGifDimensions(buf: Buffer): { width: number; height: number } | null {
  if (buf.length < 10) return null;
  const sig = buf.toString('ascii', 0, 6);
  if (sig !== 'GIF87a' && sig !== 'GIF89a') return null;
  const width = buf.readUInt16LE(6);
  const height = buf.readUInt16LE(8);
  return width > 0 && height > 0 ? { width, height } : null;
}

function readJpegDimensions(buf: Buffer): { width: number; height: number } | null {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 4 < buf.length) {
    if (buf[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    const marker = buf[offset + 1];
    offset += 2;
    if (marker === 0xd9 || marker === 0xda) break;
    if (offset + 2 > buf.length) break;
    const len = buf.readUInt16BE(offset);
    if (len < 2 || offset + len > buf.length) break;
    if (
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf)
    ) {
      if (offset + 7 <= buf.length) {
        const height = buf.readUInt16BE(offset + 3);
        const width = buf.readUInt16BE(offset + 5);
        if (width > 0 && height > 0) return { width, height };
      }
      break;
    }
    offset += len;
  }
  return null;
}

function readWebpDimensions(buf: Buffer): { width: number; height: number; hasAlpha: boolean; isAnimated: boolean } | null {
  if (buf.length < 30) return null;
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WEBP') return null;
  const chunkType = buf.toString('ascii', 12, 16);
  const isAnimated = buf.includes(Buffer.from('ANIM')) || buf.includes(Buffer.from('ANMF'));
  if (chunkType === 'VP8X' && buf.length >= 30) {
    const flags = buf[20];
    const width = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
    const height = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
    if (width > 0 && height > 0) {
      return { width, height, hasAlpha: (flags & 0x10) !== 0 || buf.includes(Buffer.from('ALPH')), isAnimated: isAnimated || (flags & 0x02) !== 0 };
    }
  }
  if (chunkType === 'VP8L' && buf.length >= 25 && buf[20] === 0x2f) {
    const b1 = buf[21];
    const b2 = buf[22];
    const b3 = buf[23];
    const b4 = buf[24];
    const width = 1 + (((b2 & 0x3f) << 8) | b1);
    const height = 1 + (((b4 & 0x0f) << 10) | (b3 << 2) | ((b2 & 0xc0) >> 6));
    const hasAlpha = (b4 & 0x10) !== 0;
    if (width > 0 && height > 0) return { width, height, hasAlpha, isAnimated };
  }
  if (chunkType === 'VP8 ' && buf.length >= 30) {
    if (buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a) {
      const width = buf.readUInt16LE(26) & 0x3fff;
      const height = buf.readUInt16LE(28) & 0x3fff;
      if (width > 0 && height > 0) return { width, height, hasAlpha: false, isAnimated };
    }
  }
  return null;
}

function detectFormatFromMagic(buf: Buffer): string | null {
  if (buf.length < 12) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return buf.includes(Buffer.from('acTL')) ? 'apng' : 'png';
  }
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  const asc4 = buf.toString('ascii', 0, 4);
  if (asc4 === 'GIF8') return 'gif';
  if (asc4 === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'webp';
  if (buf[0] === 0x78 && (buf[1] === 0x9c || buf[1] === 0xda || buf[1] === 0x01)) return 'svga';
  if (buf.toString('ascii', 4, 8) === 'ftyp') return 'mp4';
  if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return 'webm';
  const headText = buf.subarray(0, 512).toString('utf8').trimStart();
  if (headText.startsWith('<svg') || (headText.startsWith('<?xml') && headText.includes('<svg'))) return 'svg';
  return null;
}

function countWebpFrames(buf: Buffer): { frames: number; durationMs: number } {
  let frames = 0;
  let durationMs = 0;
  let pos = 12;
  while (pos + 8 <= buf.length) {
    const fourcc = buf.toString('ascii', pos, pos + 4);
    const size = buf.readUInt32LE(pos + 4);
    if (fourcc === 'ANMF' && pos + 24 <= buf.length) {
      frames += 1;
      const dur = buf[pos + 20] | (buf[pos + 21] << 8) | (buf[pos + 22] << 16);
      durationMs += dur > 0 ? dur : 80;
    }
    pos += 8 + size + (size % 2);
    if (pos <= 12) break;
  }
  return { frames: Math.max(frames, 1), durationMs };
}

async function inspectSourceFile(filePath: string, ext: string): Promise<HdMediaInspectInfo> {
  const stat = await fsp.stat(filePath);
  const sizeBytes = stat.size;

  // Peek header bytes first so extensionless or misnamed files (e.g. WebP frames) are identified accurately
  const fd = await fsp.open(filePath, 'r');
  let headBuf = Buffer.alloc(0);
  try {
    const peekLen = Math.min(sizeBytes, 2 * 1024 * 1024);
    headBuf = Buffer.alloc(peekLen);
    await fd.read(headBuf, 0, peekLen, 0);
  } finally {
    await fd.close();
  }

  const magicExt = detectFormatFromMagic(headBuf);
  const effectiveExt = (magicExt || (ext === 'jpeg' ? 'jpg' : ext)).toLowerCase();

  // 1. Check SVGA binary directly
  if (effectiveExt === 'svga') {
    const buf = await fsp.readFile(filePath);
    try {
      const movie = parseSvgaBinary(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
      return {
        mediaType: 'svga',
        format: 'svga',
        ext: 'svga',
        width: movie.width,
        height: movie.height,
        fps: movie.fps,
        durationSec: Number((movie.frameCount / Math.max(1, movie.fps)).toFixed(2)),
        frameCount: movie.frameCount,
        hasAudio: movie.audioKeys.length > 0,
        hasAlpha: true,
        sizeBytes,
      };
    } catch {
      // Not actually SVGA — continue probing normally
    }
  }

  // 2. Check SVG XML
  if (effectiveExt === 'svg') {
    const svgText = await fsp.readFile(filePath, 'utf8');
    const dims = parseSvgDimensions(svgText);
    const isAnim = /<animate|<animateTransform|<animateMotion|@keyframes/i.test(svgText);
    return {
      mediaType: 'svg',
      format: 'svg',
      ext: 'svg',
      width: dims.width,
      height: dims.height,
      fps: isAnim ? 15 : 1,
      durationSec: isAnim ? 3 : 0,
      frameCount: isAnim ? 45 : 1,
      hasAudio: false,
      hasAlpha: true,
      sizeBytes,
    };
  }

  const isAnimWebp = effectiveExt === 'webp' && isAnimatedWebpBuffer(headBuf);
  const isAnimPng = (effectiveExt === 'png' || effectiveExt === 'apng') && isAnimatedPngBuffer(headBuf);
  const webpHeader = effectiveExt === 'webp' ? readWebpDimensions(headBuf) : null;
  const webpAlpha = effectiveExt === 'webp' && (Boolean(webpHeader?.hasAlpha) || hasWebpAlphaBuffer(headBuf));

  // Authoritative native libwebp / sharp inspection for WebP (handles ANIM/ANMF frames cleanly)
  if (effectiveExt === 'webp') {
    try {
      const meta = await sharp(filePath, {
        animated: true,
        failOn: 'none',
        limitInputPixels: 268402689,
      }).metadata();
      const pages = Math.max(1, meta.pages || 1);
      const frameW = meta.width || webpHeader?.width || 0;
      const frameH = meta.pageHeight || (pages > 1 && meta.height ? Math.round(meta.height / pages) : meta.height) || webpHeader?.height || 0;
      if (frameW > 0 && frameH > 0) {
        const delays = Array.isArray(meta.delay) ? meta.delay : [];
        const totalDelayMs =
          pages > 1
            ? delays.length > 0
              ? delays.reduce((sum, d) => sum + (Number.isFinite(d) && d > 0 ? d : 80), 0)
              : pages * 100
            : 0;
        const durSec = pages > 1 ? Math.max(0.2, Math.min(MAX_DURATION_SEC, totalDelayMs / 1000)) : 0;
        const fps = pages > 1 ? Math.max(1, Math.min(30, Math.round(pages / Math.max(0.2, durSec)))) : 1;
        return {
          mediaType: pages > 1 ? 'animated-image' : 'image',
          format: 'webp',
          ext: 'webp',
          width: frameW,
          height: frameH,
          fps,
          durationSec: Number(durSec.toFixed(2)),
          frameCount: pages,
          hasAudio: false,
          hasAlpha: Boolean(meta.hasAlpha) || webpAlpha,
          sizeBytes,
        };
      }
    } catch {
      // Fall through to pure-Node WebP header parser below
    }
  }

  // Pure-Node fast path for animated WebP fallback
  if (webpHeader && (isAnimWebp || webpHeader.isAnimated)) {
    const fullBuf = sizeBytes <= 25 * 1024 * 1024 ? await fsp.readFile(filePath) : headBuf;
    const timing = countWebpFrames(fullBuf);
    const durSec = Math.max(0.4, timing.durationMs / 1000);
    const fps = Math.max(1, Math.min(30, Math.round(timing.frames / durSec)));
    return {
      mediaType: 'animated-image',
      format: 'webp',
      ext: 'webp',
      width: webpHeader.width,
      height: webpHeader.height,
      fps,
      durationSec: Number(durSec.toFixed(2)),
      frameCount: timing.frames,
      hasAudio: false,
      hasAlpha: webpAlpha,
      sizeBytes,
    };
  }

  // Pure-Node + sharp fallback for GIF / PNG / APNG / JPG if ffprobe ever struggles
  if (effectiveExt === 'gif' || effectiveExt === 'png' || effectiveExt === 'apng' || effectiveExt === 'jpg') {
    try {
      const meta = await sharp(filePath, {
        animated: effectiveExt === 'gif' || effectiveExt === 'apng',
        failOn: 'none',
        limitInputPixels: 268402689,
      }).metadata();
      const pages = Math.max(1, meta.pages || 1);
      const frameW = meta.width || 0;
      const frameH = meta.pageHeight || (pages > 1 && meta.height ? Math.round(meta.height / pages) : meta.height) || 0;
      if (frameW > 0 && frameH > 0) {
        const delays = Array.isArray(meta.delay) ? meta.delay : [];
        const totalDelayMs =
          pages > 1
            ? delays.length > 0
              ? delays.reduce((sum, d) => sum + (Number.isFinite(d) && d > 0 ? d : 80), 0)
              : pages * 100
            : 0;
        const durSec = pages > 1 ? Math.max(0.2, Math.min(MAX_DURATION_SEC, totalDelayMs / 1000)) : 0;
        const fps = pages > 1 ? Math.max(1, Math.min(30, Math.round(pages / Math.max(0.2, durSec)))) : 1;
        return {
          mediaType: pages > 1 || effectiveExt === 'gif' || isAnimPng ? 'animated-image' : 'image',
          format: effectiveExt === 'apng' ? 'png' : effectiveExt,
          ext: effectiveExt === 'apng' ? 'png' : effectiveExt,
          width: frameW,
          height: frameH,
          fps,
          durationSec: Number((durSec || (pages > 1 ? 2 : 0)).toFixed(2)),
          frameCount: pages,
          hasAudio: false,
          hasAlpha: Boolean(meta.hasAlpha) || effectiveExt === 'gif',
          sizeBytes,
        };
      }
    } catch {
      // Continue to ffprobe fallback
    }
  }

  // 3. Run ffprobe for dimensions, FPS, duration, audio, alpha (with pure-Node header fallback)
  let parsed: {
    streams?: Array<{
      codec_type?: string;
      codec_name?: string;
      width?: number;
      height?: number;
      pix_fmt?: string;
      r_frame_rate?: string;
      avg_frame_rate?: string;
      duration?: string;
      nb_frames?: string;
      tags?: { rotate?: string | number };
      side_data_list?: Array<{ rotation?: string | number }>;
    }>;
    format?: { duration?: string; format_name?: string };
  } = {};

  try {
    parsed = await probeMedia(filePath, 15_000);
  } catch {
    parsed = {};
  }

  const streams = parsed.streams || [];
  const v = streams.find((s) => s.codec_type === 'video');
  const a = streams.find((s) => s.codec_type === 'audio');

  let width = v?.width ? Math.round(v.width) : 0;
  let height = v?.height ? Math.round(v.height) : 0;
  let fallbackAlpha = false;

  if (width <= 0 || height <= 0) {
    const pngInfo = readPngDimensions(headBuf);
    const gifInfo = readGifDimensions(headBuf);
    const jpgInfo = readJpegDimensions(headBuf);
    if (webpHeader) {
      width = webpHeader.width;
      height = webpHeader.height;
      fallbackAlpha = webpHeader.hasAlpha;
    } else if (pngInfo) {
      width = pngInfo.width;
      height = pngInfo.height;
      fallbackAlpha = pngInfo.hasAlpha;
    } else if (gifInfo) {
      width = gifInfo.width;
      height = gifInfo.height;
      fallbackAlpha = true;
    } else if (jpgInfo) {
      width = jpgInfo.width;
      height = jpgInfo.height;
    }
  }

  if (width <= 0 || height <= 0) {
    // Last-resort parse from ffmpeg -i stderr (handles exotic MP4/MKV/MOV/WebM containers)
    try {
      await execFileAsync(getFfmpegBin(), ['-hide_banner', '-i', filePath], { timeout: 8_000, windowsHide: true });
    } catch (ffErr) {
      const stderr = String((ffErr as { stderr?: string })?.stderr || '');
      const dimMatch = stderr.match(/Video:.*?,\s*(\d{2,5})x(\d{2,5})/);
      if (dimMatch) {
        width = Number(dimMatch[1]);
        height = Number(dimMatch[2]);
      }
    }
  }

  if (width <= 0 || height <= 0) {
    throw new Error('Could not detect image or video dimensions in the uploaded file.');
  }

  let rotation = Number(v?.tags?.rotate || 0);
  if (!rotation && Array.isArray(v?.side_data_list)) {
    for (const sd of v.side_data_list) {
      if (Number.isFinite(Number(sd.rotation)) && Number(sd.rotation) !== 0) {
        rotation = Number(sd.rotation);
        break;
      }
    }
  }
  if (Math.abs(Math.round(rotation)) % 180 === 90) {
    const tmp = width;
    width = height;
    height = tmp;
  }

  const pixFmt = String(v?.pix_fmt || '').toLowerCase();
  const hasAlpha =
    fallbackAlpha ||
    webpAlpha ||
    /rgba|yuva|argb|abgr|bgra|gbra|pal8|ya8|ya16/.test(pixFmt) ||
    effectiveExt === 'gif';
  const durationSec = parsePositiveDuration(v?.duration, parsed.format?.duration, a?.duration);
  const fpsVal = parseFractionFps(v?.avg_frame_rate) || parseFractionFps(v?.r_frame_rate) || 0;
  const nbFrames = Number(v?.nb_frames || 0);

  const isVideoExt = ['mp4', 'webm', 'mov', 'mkv', 'm4v', 'ogv', 'avi', '3gp'].includes(effectiveExt);
  let mediaType: MediaKind = 'image';
  if (isVideoExt && !isAnimWebp && !isAnimPng) {
    mediaType = 'video';
  } else if (effectiveExt === 'gif' || isAnimWebp || isAnimPng || nbFrames > 1) {
    mediaType = 'animated-image';
  }

  return {
    mediaType,
    format: effectiveExt === 'jpeg' ? 'jpg' : effectiveExt,
    ext: effectiveExt === 'jpeg' ? 'jpg' : effectiveExt,
    width,
    height,
    fps: fpsVal > 0 ? Math.min(60, Math.max(1, Math.round(fpsVal))) : mediaType === 'image' ? 1 : 15,
    durationSec: Number((durationSec || (mediaType === 'animated-image' ? 2 : 0)).toFixed(2)),
    frameCount: nbFrames > 0 ? nbFrames : durationSec > 0 && fpsVal > 0 ? Math.round(durationSec * fpsVal) : 1,
    hasAudio: Boolean(a),
    hasAlpha,
    sizeBytes,
  };
}

function resolveTargetResolution(
  srcW: number,
  srcH: number,
  resolution: string,
  customW?: number,
  customH?: number,
  maxAllowedDim = MAX_IMAGE_DIM,
  requireEven = true
): { width: number; height: number } {
  const safeW = Math.max(2, Math.round(srcW || 512));
  const safeH = Math.max(2, Math.round(srcH || 512));

  let targetW = safeW;
  let targetH = safeH;

  if (resolution === 'custom' && customW && customH) {
    targetW = Math.max(64, Math.min(maxAllowedDim, Math.round(customW)));
    targetH = Math.max(64, Math.min(maxAllowedDim, Math.round(customH)));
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
              : resolution === '8k'
                ? 7680
                : Math.max(safeW, safeH);
    const cappedLong = Math.min(longTarget, maxAllowedDim);
    const scale = cappedLong / Math.max(safeW, safeH);
    targetW = Math.max(64, Math.round(safeW * scale));
    targetH = Math.max(64, Math.round(safeH * scale));
  }

  targetW = Math.min(maxAllowedDim, targetW);
  targetH = Math.min(maxAllowedDim, targetH);
  if (requireEven) {
    targetW = targetW % 2 === 0 ? targetW : Math.max(64, targetW - 1);
    targetH = targetH % 2 === 0 ? targetH : Math.max(64, targetH - 1);
  }
  return { width: targetW, height: targetH };
}

function buildClarityVideoFilter(
  width: number,
  height: number,
  clarity: string,
  denoise: boolean,
  preserveAlpha: boolean
): string {
  const parts: string[] = [];
  if (denoise) {
    parts.push('hqdn3d=1.2:1.2:3:3');
  }
  if (preserveAlpha) {
    parts.push('format=rgba');
  }
  parts.push(`scale=${width}:${height}:flags=lanczos`);
  if (clarity === 'crisp') {
    parts.push('unsharp=5:5:0.55:3:3:0.0');
  } else if (clarity === 'ultra') {
    parts.push('unsharp=5:5:0.85:3:3:0.0');
    if (!preserveAlpha) {
      parts.push('eq=contrast=1.03:saturation=1.02');
    }
  }
  parts.push('setsar=1');
  return parts.join(',');
}

async function probeDurationOnly(filePath: string): Promise<number> {
  try {
    const parsed = await probeMedia(filePath, 10_000);
    const aStream = parsed.streams.find((s) => s.codec_type === 'audio');
    return parsePositiveDuration(aStream?.duration, parsed.format?.duration);
  } catch {
    return 0;
  }
}

async function renderSvgaFramesToDir(
  svgaPath: string,
  framesDir: string
): Promise<{ width: number; height: number; fps: number; frameCount: number; audioPath?: string }> {
  const buf = await fsp.readFile(svgaPath);
  const movie = parseSvgaBinary(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
  await fsp.mkdir(framesDir, { recursive: true });

  // Build lookup of sprite frame sequence (best-effort fast PNG extraction for frame-by-frame SVGA)
  const imageKeys = Array.from(movie.images.entries()).filter(
    ([k]) => !movie.audioKeys.includes(k) && !movie.assetMetadata.find((m) => m.key === k)?.isAudio
  );
  if (imageKeys.length === 0) {
    throw new Error('This SVGA file contains only vector paths without embedded bitmap frames.');
  }

  // Save each sprite's bitmap keyed safely inside framesDir
  const assetFiles = new Map<string, string>();
  for (let i = 0; i < imageKeys.length; i += 1) {
    const [k, bytes] = imageKeys[i];
    const meta = movie.assetMetadata.find((m) => m.key === k);
    const ext = meta?.format === 'JPEG' ? 'jpg' : meta?.format === 'WebP' ? 'webp' : meta?.format === 'GIF' ? 'gif' : 'png';
    const out = assertInsideDir(framesDir, path.join(framesDir, `asset_${i}.${ext}`));
    await fsp.writeFile(out, bytes);
    assetFiles.set(k, out);
  }

  // Export sequential visible frames (picks highest-alpha sprite bitmap per frame, ideal for frame-based SVGAs)
  const outFramesDir = assertInsideDir(framesDir, path.join(framesDir, 'seq'));
  await fsp.mkdir(outFramesDir, { recursive: true });
  const totalFrames = Math.max(1, Math.min(180, movie.frameCount));
  for (let f = 0; f < totalFrames; f += 1) {
    let chosenKey: string | null = null;
    for (let s = movie.sprites.length - 1; s >= 0; s -= 1) {
      const sp = movie.sprites[s];
      const fr = sp.frames[f];
      if (fr && fr.alpha > 0.05 && sp.imageKey && assetFiles.has(sp.imageKey)) {
        chosenKey = sp.imageKey;
        break;
      }
    }
    const targetFramePath = assertInsideDir(outFramesDir, path.join(outFramesDir, `f_${String(f + 1).padStart(4, '0')}.png`));
    if (chosenKey) {
      const srcAsset = assetFiles.get(chosenKey)!;
      if (srcAsset.endsWith('.png')) {
        await fsp.copyFile(srcAsset, targetFramePath);
      } else {
        await execFileAsync(
          getFfmpegBin(),
          ['-y', '-hide_banner', '-loglevel', 'error', '-i', srcAsset, targetFramePath],
          { timeout: 10_000, windowsHide: true }
        );
      }
    } else {
      const fallbackAsset = assetFiles.values().next().value;
      if (fallbackAsset) {
        await execFileAsync(
          getFfmpegBin(),
          ['-y', '-hide_banner', '-loglevel', 'error', '-i', fallbackAsset, targetFramePath],
          { timeout: 10_000, windowsHide: true }
        );
      }
    }
  }

  let audioPath: string | undefined;
  const firstAudioKey = movie.audioKeys[0];
  if (firstAudioKey) {
    const audioBytes = movie.images.get(firstAudioKey);
    if (audioBytes && audioBytes.byteLength >= 64) {
      audioPath = assertInsideDir(framesDir, path.join(framesDir, 'svga_orig.mp3'));
      await fsp.writeFile(audioPath, audioBytes);
    }
  }

  return {
    width: movie.width,
    height: movie.height,
    fps: movie.fps,
    frameCount: totalFrames,
    audioPath,
  };
}

const MAX_SHARP_UNPACK_FRAMES = 120;

interface UnpackedSharpResult {
  inputKind: 'file' | 'sequence';
  effectiveInput: string;
  width: number;
  height: number;
  fps: number;
  durationSec: number;
  frameCount: number;
  hasAlpha: boolean;
}

async function unpackImageWithSharp(
  filePath: string,
  outDir: string,
  isAnimatedHint: boolean
): Promise<UnpackedSharpResult> {
  await fsp.mkdir(outDir, { recursive: true });
  const meta = await sharp(filePath, {
    animated: isAnimatedHint,
    failOn: 'none',
    limitInputPixels: 268402689,
  }).metadata();

  const totalPages = Math.max(1, meta.pages || 1);
  const width = Math.max(2, meta.width || 512);
  const height = Math.max(
    2,
    meta.pageHeight || (totalPages > 1 && meta.height ? Math.round(meta.height / totalPages) : meta.height) || 512
  );
  const hasAlpha = Boolean(meta.hasAlpha);

  if (totalPages <= 1) {
    const singlePath = assertInsideDir(outDir, path.join(outDir, 'single.png'));
    const pipeline = sharp(filePath, { failOn: 'none', limitInputPixels: 268402689 });
    if (hasAlpha) {
      await pipeline.ensureAlpha().png({ compressionLevel: 2 }).toFile(singlePath);
    } else {
      await pipeline.png({ compressionLevel: 2 }).toFile(singlePath);
    }
    return {
      inputKind: 'file',
      effectiveInput: singlePath,
      width,
      height,
      fps: 1,
      durationSec: 0,
      frameCount: 1,
      hasAlpha,
    };
  }

  const delays = Array.isArray(meta.delay) ? meta.delay : [];
  const totalDelayMs =
    delays.length > 0
      ? delays.reduce((sum, d) => sum + (Number.isFinite(d) && d > 0 ? d : 80), 0)
      : totalPages * 100;
  const durationSec = Math.max(0.2, Math.min(MAX_DURATION_SEC, totalDelayMs / 1000));

  const targetCount = Math.min(totalPages, MAX_SHARP_UNPACK_FRAMES);
  const seqDir = assertInsideDir(outDir, path.join(outDir, 'seq'));
  await fsp.mkdir(seqDir, { recursive: true });

  // Build composite full-canvas frame sequence preserving WebP/GIF disposal & transparency via sharp
  for (let i = 0; i < targetCount; i += 1) {
    const pageIdx =
      targetCount === totalPages
        ? i
        : Math.min(totalPages - 1, Math.round((i * (totalPages - 1)) / Math.max(1, targetCount - 1)));
    const framePath = assertInsideDir(seqDir, path.join(seqDir, `f_${String(i + 1).padStart(4, '0')}.png`));
    await sharp(filePath, {
      animated: false,
      page: pageIdx,
      failOn: 'none',
      limitInputPixels: 268402689,
    })
      .ensureAlpha()
      .png({ compressionLevel: 2 })
      .toFile(framePath);
  }

  const fps = Math.max(1, Math.min(30, Math.round(targetCount / durationSec)));
  return {
    inputKind: 'sequence',
    effectiveInput: assertInsideDir(seqDir, path.join(seqDir, 'f_%04d.png')),
    width,
    height,
    fps,
    durationSec: Number(durationSec.toFixed(2)),
    frameCount: targetCount,
    hasAlpha: true,
  };
}

function sanitizeProcessingError(err: unknown): string {
  const e = err as Error & { stderr?: string };
  const raw = String(e?.stderr || e?.message || '').trim();
  // Strip raw FFmpeg memory-address prefixes like "[webp @ 0x6882a40]" or "[vist#0:0/webp @ 0x...]"
  const cleaned = raw
    .replace(/\[[^\]]+@\s*0x[0-9a-f]+\]/gi, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (/image data not found|decode error rate|invalid data found when processing input/i.test(raw)) {
    return 'This media file contains damaged or unsupported frame data. Please try re-saving the file or converting it to PNG/MP4/GIF first.';
  }
  if (/enoent/i.test(raw)) {
    return 'Media encoder is temporarily unavailable. Please try again in a moment.';
  }
  if (/timeout|timed out|etimedout/i.test(raw)) {
    return 'Processing took too long for this resolution. Please try a lower resolution (1080p or 2K) or shorter clip.';
  }
  if (cleaned.length > 0 && cleaned.length <= 220) {
    return cleaned;
  }
  if (cleaned.length > 220) {
    return cleaned.slice(0, 220) + '…';
  }
  return 'Could not process this file. Please try a different output format or resolution.';
}

async function prepareMixedAudioTrack(params: {
  workDir: string;
  origAudioPath: string | null;
  customAudioPath: string | null;
  audioMode: string;
  audioVolume: number; // 0..2
  originalVolume: number; // 0..2
  trimStartSec: number;
  loopAudio: boolean;
  fadeOut: boolean;
  targetDurationSec: number;
  codec: 'aac' | 'opus' | 'mp3';
  bitrateKbps: number;
}): Promise<string | null> {
  const {
    workDir,
    origAudioPath,
    customAudioPath,
    audioMode,
    audioVolume,
    originalVolume,
    trimStartSec,
    loopAudio,
    fadeOut,
    targetDurationSec,
    codec,
    bitrateKbps,
  } = params;

  if (audioMode === 'mute') return null;

  const hasOrig = Boolean(origAudioPath && fs.existsSync(origAudioPath));
  const hasCustom = Boolean(customAudioPath && fs.existsSync(customAudioPath));

  let useOrig = false;
  let useCustom = false;
  if (audioMode === 'keep') {
    useOrig = hasOrig;
    if (!hasOrig && hasCustom) useCustom = true;
  } else if (audioMode === 'replace') {
    useCustom = hasCustom;
    if (!hasCustom && hasOrig) useOrig = true;
  } else if (audioMode === 'mix') {
    useOrig = hasOrig;
    useCustom = hasCustom;
  }

  if (!useOrig && !useCustom) return null;

  const safeDur = Math.max(0.2, Math.min(MAX_DURATION_SEC, targetDurationSec));
  const targetSampleRate = codec === 'opus' ? 48000 : 44100;
  const outExt = codec === 'mp3' ? 'mp3' : codec === 'opus' ? 'ogg' : 'm4a';
  const outAudioPath = assertInsideDir(workDir, path.join(workDir, `mixed_${crypto.randomBytes(4).toString('hex')}.${outExt}`));

  const args: string[] = ['-y', '-hide_banner', '-loglevel', 'error', '-threads', '0'];
  const filters: string[] = [];

  if (useOrig && useCustom) {
    args.push('-i', origAudioPath!);
    if (loopAudio) args.push('-stream_loop', '-1');
    if (trimStartSec > 0) args.push('-ss', trimStartSec.toFixed(3));
    args.push('-i', customAudioPath!);

    // Pad original audio to safeDur so a short original track never cuts off the added music early.
    // Use normalize=0 + alimiter so FFmpeg doesn't halve the volume (-6 dB) when mixing two tracks.
    filters.push(`[0:a:0]volume=${originalVolume.toFixed(2)},aresample=${targetSampleRate},apad=whole_dur=${safeDur.toFixed(3)}[a0]`);
    filters.push(`[1:a:0]volume=${audioVolume.toFixed(2)},aresample=${targetSampleRate}[a1]`);
    let mixChain = `[a0][a1]amix=inputs=2:duration=first:dropout_transition=2:normalize=0,alimiter=limit=0.95`;
    if (fadeOut && safeDur > 0.35) {
      const fadeLen = Math.min(0.4, safeDur * 0.12);
      mixChain += `,afade=t=out:st=${Math.max(0, safeDur - fadeLen).toFixed(3)}:d=${fadeLen.toFixed(3)}`;
    }
    mixChain += '[aout]';
    filters.push(mixChain);
    args.push('-filter_complex', filters.join(';'), '-map', '[aout]');
  } else if (useCustom) {
    if (loopAudio) args.push('-stream_loop', '-1');
    if (trimStartSec > 0) args.push('-ss', trimStartSec.toFixed(3));
    args.push('-i', customAudioPath!);
    const af: string[] = [`volume=${audioVolume.toFixed(2)}`];
    if (audioVolume > 1.0) af.push('alimiter=limit=0.95');
    if (fadeOut && safeDur > 0.35) {
      const fadeLen = Math.min(0.4, safeDur * 0.12);
      af.push(`afade=t=out:st=${Math.max(0, safeDur - fadeLen).toFixed(3)}:d=${fadeLen.toFixed(3)}`);
    }
    args.push('-map', '0:a:0', '-af', af.join(','));
  } else {
    args.push('-i', origAudioPath!);
    const af: string[] = [`volume=${originalVolume.toFixed(2)}`];
    if (originalVolume > 1.0) af.push('alimiter=limit=0.95');
    if (fadeOut && safeDur > 0.35) {
      const fadeLen = Math.min(0.3, safeDur * 0.1);
      af.push(`afade=t=out:st=${Math.max(0, safeDur - fadeLen).toFixed(3)}:d=${fadeLen.toFixed(3)}`);
    }
    args.push('-map', '0:a:0', '-af', af.join(','));
  }

  args.push('-vn', '-sn', '-dn', '-ac', '2', '-ar', String(targetSampleRate), '-t', safeDur.toFixed(3));
  if (codec === 'mp3') {
    args.push('-c:a', 'libmp3lame', '-b:a', `${bitrateKbps}k`, '-write_id3v1', '0', '-id3v2_version', '0', '-f', 'mp3');
  } else if (codec === 'opus') {
    args.push('-c:a', 'libopus', '-b:a', `${bitrateKbps}k`);
  } else {
    args.push('-c:a', 'aac', '-b:a', `${bitrateKbps}k`);
  }
  args.push(outAudioPath);

  await execFileAsync(getFfmpegBin(), args, {
    timeout: 45_000,
    maxBuffer: 4 * 1024 * 1024,
    windowsHide: true,
  });

  const stat = await fsp.stat(outAudioPath).catch(() => null);
  if (!stat || stat.size < 64) {
    console.warn('[hd-studio/audio] Encoded audio track was empty or missing:', { audioMode, codec, hasOrig, hasCustom });
    return null;
  }
  if (codec === 'mp3') {
    const buf = await fsp.readFile(outAudioPath);
    if (!hasValidMp3Sync(buf)) {
      console.warn('[hd-studio/audio] Encoded MP3 failed sync check:', { size: buf.length, head: buf.subarray(0, 8).toString('hex') });
      return null;
    }
  }
  return outAudioPath;
}

export function registerHdEnhanceRoutes(app: Express): void {
  ensureRoot();
  startSessionGarbageCollector();

  app.get('/api/hd-studio/capabilities', async (_req: Request, res: Response) => {
    const caps = await probeCapabilities();
    res.json({
      ...caps,
      maxImageDim: MAX_IMAGE_DIM,
      maxVideoDim: MAX_VIDEO_DIM,
      maxSourceMb: Math.round(MAX_SOURCE_BYTES / (1024 * 1024)),
      maxAudioMb: Math.round(MAX_AUDIO_BYTES / (1024 * 1024)),
      supportedOutputFormats: Array.from(ALLOWED_OUTPUT_FORMATS),
    });
  });

  app.post('/api/hd-studio/sessions', (_req: Request, res: Response) => {
    ensureRoot();
    const id = `hd_${crypto.randomBytes(8).toString('hex')}`;
    const dir = fs.mkdtempSync(path.join(HD_SESSIONS_ROOT, `${id}-`));
    sessions.set(id, {
      id,
      dir,
      sourceSize: 0,
      audioSize: 0,
      createdAt: Date.now(),
      lastTouchedAt: Date.now(),
    });
    res.json({ ok: true, id });
  });

  app.post(
    '/api/hd-studio/sessions/:id/chunk',
    express.raw({ type: '*/*', limit: MAX_CHUNK_BYTES }),
    async (req: Request, res: Response) => {
      const id = String(req.params.id || '');
      if (!SAFE_SESSION_RE.test(id)) {
        return res.status(400).json({ error: 'Invalid upload session ID.' });
      }
      const session = sessions.get(id);
      if (!session) {
        return res.status(404).json({ error: 'Upload session expired or not found.' });
      }
      if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
        return res.status(400).json({ error: 'Empty chunk payload.' });
      }

      const role = req.query.role === 'audio' ? 'audio' : 'source';
      const offset = Math.max(0, Math.floor(Number(req.query.offset) || 0));
      const rawExt = String(req.query.ext || '');
      const rawName = typeof req.query.name === 'string' ? req.query.name : undefined;

      try {
        session.lastTouchedAt = Date.now();
        if (role === 'audio') {
          const ext = cleanExt(rawExt, ALLOWED_AUDIO_EXTS, 'mp3');
          if (offset + req.body.length > MAX_AUDIO_BYTES) {
            return res.status(413).json({ error: 'Audio file exceeds 40 MB limit.' });
          }
          const target = assertInsideDir(session.dir, path.join(session.dir, `audio.${ext}`));
          if (offset === 0) {
            if (session.audioPath && session.audioPath !== target) {
              await fsp.rm(session.audioPath, { force: true }).catch(() => {});
            }
            await fsp.writeFile(target, req.body);
            session.audioSize = req.body.length;
          } else {
            await fsp.appendFile(target, req.body);
            session.audioSize += req.body.length;
          }
          session.audioPath = target;
          session.audioExt = ext;
          if (rawName) session.audioName = rawName;
          return res.json({ ok: true, role, bytes: session.audioSize });
        }

        const ext = cleanExt(rawExt, ALLOWED_SOURCE_EXTS, 'mp4');
        if (offset + req.body.length > MAX_SOURCE_BYTES) {
          return res.status(413).json({ error: 'Source file exceeds 100 MB limit.' });
        }
        const target = assertInsideDir(session.dir, path.join(session.dir, `source.${ext}`));
        if (offset === 0) {
          if (session.sourcePath && session.sourcePath !== target) {
            await fsp.rm(session.sourcePath, { force: true }).catch(() => {});
          }
          await fsp.writeFile(target, req.body);
          session.sourceSize = req.body.length;
        } else {
          await fsp.appendFile(target, req.body);
          session.sourceSize += req.body.length;
        }
        session.sourcePath = target;
        session.sourceExt = ext;
        if (rawName) session.sourceName = rawName;
        return res.json({ ok: true, role, bytes: session.sourceSize });
      } catch (err) {
        return res.status(500).json({ error: err instanceof Error ? err.message : 'Failed writing upload chunk.' });
      }
    }
  );

  app.delete('/api/hd-studio/sessions/:id/audio', async (req: Request, res: Response) => {
    const id = String(req.params.id || '');
    const session = SAFE_SESSION_RE.test(id) ? sessions.get(id) : undefined;
    if (!session) return res.status(404).json({ error: 'Session not found.' });
    if (session.audioPath) {
      await fsp.rm(session.audioPath, { force: true }).catch(() => {});
      session.audioPath = undefined;
      session.audioExt = undefined;
      session.audioSize = 0;
      session.audioName = undefined;
    }
    res.json({ ok: true });
  });

  app.post('/api/hd-studio/sessions/:id/inspect', async (req: Request, res: Response) => {
    const id = String(req.params.id || '');
    const session = SAFE_SESSION_RE.test(id) ? sessions.get(id) : undefined;
    if (!session || !session.sourcePath || !session.sourceExt) {
      return res.status(404).json({ error: 'No source file uploaded for this session.' });
    }
    try {
      session.lastTouchedAt = Date.now();
      const info = await inspectSourceFile(session.sourcePath, session.sourceExt);
      res.json({ ok: true, info });
    } catch (err) {
      res.status(422).json({ error: err instanceof Error ? err.message : 'Unable to inspect uploaded file.' });
    }
  });

  app.delete('/api/hd-studio/sessions/:id', (req: Request, res: Response) => {
    const id = String(req.params.id || '');
    if (SAFE_SESSION_RE.test(id)) cleanupSession(id);
    res.json({ ok: true });
  });

  app.post(
    '/api/hd-studio/sessions/:id/process',
    express.json({ limit: '64kb' }),
    async (req: Request, res: Response) => {
      const id = String(req.params.id || '');
      const session = SAFE_SESSION_RE.test(id) ? sessions.get(id) : undefined;
      if (!session || !session.sourcePath || !session.sourceExt) {
        return res.status(404).json({ error: 'Upload a source file first.' });
      }
      session.lastTouchedAt = Date.now();

      const body = (req.body || {}) as Record<string, unknown>;
      const rawOutFmt = String(body.outputFormat || 'original').toLowerCase();
      const outputFormatReq = ALLOWED_OUTPUT_FORMATS.has(rawOutFmt) ? rawOutFmt : 'original';
      const resolution = ALLOWED_RESOLUTIONS.has(String(body.resolution || '1080p'))
        ? String(body.resolution || '1080p')
        : '1080p';
      const clarity = ALLOWED_CLARITY.has(String(body.clarity || 'crisp'))
        ? String(body.clarity || 'crisp')
        : 'crisp';
      const denoise = Boolean(body.denoise);
      const customWidth = Number(body.customWidth) || undefined;
      const customHeight = Number(body.customHeight) || undefined;
      const requestedFps = Number(body.fps) || 0;
      const audioMode = ALLOWED_AUDIO_MODES.has(String(body.audioMode || 'keep'))
        ? String(body.audioMode || 'keep')
        : 'keep';
      const audioVolume = Math.max(0, Math.min(2, (Number(body.audioVolume ?? 100)) / 100));
      const originalVolume = Math.max(0, Math.min(2, (Number(body.originalVolume ?? 100)) / 100));
      const trimStartSec = Math.max(0, Math.min(600, Number(body.audioTrimStartSec) || 0));
      const loopAudio = body.loopAudio !== false;
      const fadeOut = body.fadeOut !== false;
      const bgHex =
        typeof body.backgroundColor === 'string' && /^#[0-9a-fA-F]{6}$/.test(body.backgroundColor)
          ? body.backgroundColor
          : '#0f172a';
      const outBaseName = sanitizeBaseName(body.filename || session.sourceName || 'enhanced');

      const workDir = await fsp.mkdtemp(path.join(session.dir, 'job-'));
      try {
        const info = await inspectSourceFile(session.sourcePath, session.sourceExt);
        const targetFormat =
          outputFormatReq === 'original'
            ? info.format === 'jpeg'
              ? 'jpg'
              : info.format
            : outputFormatReq;

        // Pass through crisp SVG vector untouched when original SVG is requested
        if (info.mediaType === 'svg' && targetFormat === 'svg') {
          const svgBuf = await fsp.readFile(session.sourcePath);
          res.setHeader('Content-Type', 'image/svg+xml');
          res.setHeader('Content-Disposition', `attachment; filename="${outBaseName}.svg"`);
          res.setHeader('X-Output-Format', 'svg');
          res.setHeader('X-Output-Width', String(info.width));
          res.setHeader('X-Output-Height', String(info.height));
          res.setHeader('X-Output-Has-Audio', 'false');
          res.setHeader('X-Output-Has-Alpha', 'true');
          res.setHeader('X-Output-Summary', encodeURIComponent('Lossless scalable SVG vector preserved'));
          res.setHeader('Cache-Control', 'no-store');
          return res.send(svgBuf);
        }

        // Unpack SVGA source into sequential PNG frames + optional original MP3
        let inputKind: 'file' | 'sequence' = 'file';
        let effectiveInput = session.sourcePath;
        let origAudioPath: string | null = info.hasAudio ? session.sourcePath : null;
        let effectiveFps = requestedFps > 0 ? Math.max(1, Math.min(60, Math.round(requestedFps))) : info.fps;
        let effectiveDuration = info.durationSec;

        if (info.mediaType === 'svga') {
          const svgaDir = assertInsideDir(workDir, path.join(workDir, 'svga_in'));
          const unpacked = await renderSvgaFramesToDir(session.sourcePath, svgaDir);
          inputKind = 'sequence';
          effectiveInput = assertInsideDir(svgaDir, path.join(svgaDir, 'seq', 'f_%04d.png'));
          effectiveFps = requestedFps > 0 ? Math.max(1, Math.min(60, Math.round(requestedFps))) : unpacked.fps;
          effectiveDuration = Math.max(0.2, unpacked.frameCount / Math.max(1, effectiveFps));
          origAudioPath = unpacked.audioPath || null;
        } else if (info.format === 'webp') {
          // FFmpeg's built-in WebP decoder crashes on ANIM/ANMF animated WebP frames.
          // Decode via native libwebp (sharp) into clean RGBA PNG frame(s) first.
          const webpDir = assertInsideDir(workDir, path.join(workDir, 'webp_in'));
          const unpacked = await unpackImageWithSharp(session.sourcePath, webpDir, true);
          inputKind = unpacked.inputKind;
          effectiveInput = unpacked.effectiveInput;
          effectiveFps =
            unpacked.frameCount > 1
              ? requestedFps > 0
                ? Math.max(1, Math.min(60, Math.round(requestedFps)))
                : unpacked.fps
              : effectiveFps;
          effectiveDuration =
            unpacked.frameCount > 1
              ? Math.max(0.2, unpacked.frameCount / Math.max(1, effectiveFps))
              : info.durationSec;
          info.hasAlpha = info.hasAlpha || unpacked.hasAlpha;
          info.width = unpacked.width;
          info.height = unpacked.height;
          if (unpacked.frameCount > 1) {
            info.mediaType = 'animated-image';
            info.frameCount = unpacked.frameCount;
          } else {
            info.mediaType = 'image';
            info.frameCount = 1;
          }
          origAudioPath = null;
        } else if (info.format === 'gif' || info.format === 'png' || info.format === 'jpg') {
          // Pre-check GIF/PNG/JPG cleanly via sharp if it's an animated GIF or exotic PNG/APNG
          if (info.mediaType === 'animated-image') {
            try {
              const imgDir = assertInsideDir(workDir, path.join(workDir, 'img_in'));
              const unpacked = await unpackImageWithSharp(session.sourcePath, imgDir, true);
              if (unpacked.frameCount > 1) {
                inputKind = unpacked.inputKind;
                effectiveInput = unpacked.effectiveInput;
                effectiveFps =
                  requestedFps > 0
                    ? Math.max(1, Math.min(60, Math.round(requestedFps)))
                    : unpacked.fps;
                effectiveDuration = Math.max(0.2, unpacked.frameCount / Math.max(1, effectiveFps));
                info.hasAlpha = info.hasAlpha || unpacked.hasAlpha;
                info.width = unpacked.width;
                info.height = unpacked.height;
                origAudioPath = null;
              }
            } catch {
              // Keep original input for FFmpeg if sharp cannot unpack this specific file
            }
          }
        }

        const customAudioPath = session.audioPath && fs.existsSync(session.audioPath) ? session.audioPath : null;
        const customAudioDur = customAudioPath ? await probeDurationOnly(customAudioPath) : 0;

        // If converting a static image to MP4/WebM, use music duration (max 60s) or default 5s
        if (info.mediaType === 'image' && (targetFormat === 'mp4' || targetFormat === 'webm')) {
          effectiveDuration = customAudioDur > 0 && audioMode !== 'mute'
            ? Math.min(MAX_DURATION_SEC, Math.max(1, customAudioDur))
            : 5;
          effectiveFps = requestedFps > 0 ? Math.max(1, Math.min(30, Math.round(requestedFps))) : 24;
        } else if (info.mediaType === 'svg' && (targetFormat === 'mp4' || targetFormat === 'webm')) {
          effectiveDuration = customAudioDur > 0 && audioMode !== 'mute'
            ? Math.min(MAX_DURATION_SEC, Math.max(1, customAudioDur))
            : 4;
          effectiveFps = requestedFps > 0 ? Math.max(1, Math.min(30, Math.round(requestedFps))) : 24;
        }

        const safeDur = Math.max(0.2, Math.min(MAX_DURATION_SEC, effectiveDuration || 3));
        const maxDimForTarget =
          targetFormat === 'gif'
            ? 1440
            : targetFormat === 'svga'
              ? 1440
              : targetFormat === 'webp' && info.mediaType !== 'image'
                ? 1920
                : MAX_VIDEO_DIM;
        const requireEven = targetFormat === 'mp4' || targetFormat === 'webm' || targetFormat === 'svga';
        const dims = resolveTargetResolution(
          info.width,
          info.height,
          resolution,
          customWidth,
          customHeight,
          maxDimForTarget,
          requireEven
        );

        const preserveAlpha =
          info.hasAlpha && ['png', 'webp', 'gif', 'webm', 'svga'].includes(targetFormat);
        const vfChain = buildClarityVideoFilter(dims.width, dims.height, clarity, denoise, preserveAlpha);

        const sendResult = (
          buf: Buffer,
          mime: string,
          ext: string,
          meta: { hasAudio: boolean; hasAlpha: boolean; summary: string; svgaValid?: boolean; durationSec?: number }
        ) => {
          res.setHeader('Content-Type', mime);
          res.setHeader('Content-Disposition', `attachment; filename="${outBaseName}.${ext}"`);
          res.setHeader('X-Content-Type-Options', 'nosniff');
          res.setHeader('Cache-Control', 'no-store');
          res.setHeader('X-Output-Format', ext);
          res.setHeader('X-Output-Width', String(dims.width));
          res.setHeader('X-Output-Height', String(dims.height));
          res.setHeader('X-Output-Has-Audio', String(meta.hasAudio));
          res.setHeader('X-Output-Has-Alpha', String(meta.hasAlpha));
          res.setHeader('X-Output-Duration-Sec', String((meta.durationSec ?? safeDur).toFixed(2)));
          res.setHeader('X-Output-Summary', encodeURIComponent(meta.summary));
          if (meta.svgaValid !== undefined) {
            res.setHeader('X-Svga-Integrity', String(meta.svgaValid));
          }
          res.send(buf);
        };

        // ---------- 1. Static Image Outputs (PNG / JPG / static WebP) up to TRUE 8K ----------
        if (targetFormat === 'png' || targetFormat === 'jpg' || (targetFormat === 'webp' && (info.mediaType === 'image' || info.mediaType === 'svg'))) {
          const outPath = assertInsideDir(workDir, path.join(workDir, `out.${targetFormat}`));
          const args = ['-y', '-hide_banner', '-loglevel', 'error', '-threads', '0'];
          if (inputKind === 'sequence') args.push('-framerate', String(effectiveFps));
          args.push('-i', effectiveInput);

          if (targetFormat === 'jpg' && info.hasAlpha) {
            const bg0x = bgHex.replace('#', '0x');
            args.push(
              '-filter_complex',
              `color=c=${bg0x}:s=${dims.width}x${dims.height}:d=1[bg];[0:v]${vfChain}[fg];[bg][fg]overlay=0:0:shortest=1[out]`
            );
            args.push('-map', '[out]');
          } else {
            args.push('-vf', vfChain);
          }

          args.push('-frames:v', '1');
          if (targetFormat === 'png') {
            args.push('-compression_level', '3');
          } else if (targetFormat === 'jpg') {
            args.push('-q:v', '2');
          } else {
            args.push('-c:v', 'libwebp', '-lossless', '0', '-q:v', '92');
          }
          args.push(outPath);

          await execFileAsync(getFfmpegBin(), args, { timeout: 90_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true });
          const outBuf = await fsp.readFile(outPath);
          const mime = targetFormat === 'png' ? 'image/png' : targetFormat === 'jpg' ? 'image/jpeg' : 'image/webp';
          return sendResult(outBuf, mime, targetFormat, {
            hasAudio: false,
            hasAlpha: preserveAlpha,
            durationSec: 0,
            summary: `HD ${targetFormat.toUpperCase()} (${dims.width}×${dims.height}, ${clarity})`,
          });
        }

        // ---------- 2. Animated WebP ----------
        if (targetFormat === 'webp') {
          const outPath = assertInsideDir(workDir, path.join(workDir, 'out.webp'));
          const outFps = Math.min(30, Math.max(1, effectiveFps));
          const webpDur = Math.min(MAX_DURATION_SEC, Math.max(0.2, safeDur || 20));
          const args = ['-y', '-hide_banner', '-loglevel', 'error', '-threads', '0'];
          if (inputKind === 'sequence') {
            args.push('-framerate', String(effectiveFps));
          }
          args.push(
            '-t', webpDur.toFixed(3),
            '-i', effectiveInput,
            '-vf', `fps=${outFps},${vfChain}`,
            '-c:v', 'libwebp_anim',
            '-lossless', '0',
            '-q:v', '88',
            '-loop', '0',
            '-an',
            outPath
          );
          await execFileAsync(getFfmpegBin(), args, { timeout: 120_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true });
          const outBuf = await fsp.readFile(outPath);
          return sendResult(outBuf, 'image/webp', 'webp', {
            hasAudio: false,
            hasAlpha: preserveAlpha,
            durationSec: webpDur,
            summary: `Animated HD WebP (${dims.width}×${dims.height} @ ${outFps} FPS, ${clarity})`,
          });
        }

        // ---------- 3. Animated GIF (2-pass high-fidelity palette preserving alpha) ----------
        if (targetFormat === 'gif') {
          const outPath = assertInsideDir(workDir, path.join(workDir, 'out.gif'));
          const palettePath = assertInsideDir(workDir, path.join(workDir, 'palette.png'));
          const gifFps = Math.min(20, Math.max(1, effectiveFps));
          const gifDur = Math.min(MAX_DURATION_SEC, Math.max(0.2, Math.min(20, safeDur)));
          const inputArgs =
            inputKind === 'sequence'
              ? ['-framerate', String(effectiveFps), '-t', String(gifDur), '-i', effectiveInput]
              : ['-t', String(gifDur), '-i', effectiveInput];
          const palOpts = preserveAlpha ? 'max_colors=256:stats_mode=diff:reserve_transparent=1' : 'max_colors=256:stats_mode=diff';
          const useOpts = preserveAlpha
            ? 'paletteuse=alpha_threshold=128:dither=sierra2_4a'
            : 'paletteuse=dither=sierra2_4a';

          await execFileAsync(
            getFfmpegBin(),
            ['-y', '-hide_banner', '-loglevel', 'error', '-threads', '0', ...inputArgs, '-vf', `fps=${gifFps},${vfChain},palettegen=${palOpts}`, palettePath],
            { timeout: 120_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true }
          );
          await execFileAsync(
            getFfmpegBin(),
            [
              '-y', '-hide_banner', '-loglevel', 'error', '-threads', '0',
              ...inputArgs,
              '-i', palettePath,
              '-lavfi', `fps=${gifFps},${vfChain}[v];[v][1:v]${useOpts}`,
              '-loop', '0',
              outPath,
            ],
            { timeout: 120_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true }
          );
          const outBuf = await fsp.readFile(outPath);
          return sendResult(outBuf, 'image/gif', 'gif', {
            hasAudio: false,
            hasAlpha: preserveAlpha,
            durationSec: gifDur,
            summary: `HD GIF (${dims.width}×${dims.height} @ ${gifFps} FPS, ${clarity})`,
          });
        }

        // ---------- 4. HD / 2K / 4K / 8K MP4 (H.264 + AAC Audio) ----------
        if (targetFormat === 'mp4') {
          const outPath = assertInsideDir(workDir, path.join(workDir, 'out.mp4'));
          const mixedAudio = await prepareMixedAudioTrack({
            workDir,
            origAudioPath,
            customAudioPath,
            audioMode,
            audioVolume,
            originalVolume,
            trimStartSec,
            loopAudio,
            fadeOut,
            targetDurationSec: safeDur,
            codec: 'aac',
            bitrateKbps: 192,
          });

          const isStillSource = info.mediaType === 'image' || info.mediaType === 'svg';
          const bg0x = bgHex.replace('#', '0x');
          const args = ['-y', '-hide_banner', '-loglevel', 'error', '-threads', '0'];

          if (isStillSource) {
            args.push('-loop', '1', '-framerate', String(effectiveFps), '-t', safeDur.toFixed(3), '-i', effectiveInput);
          } else if (inputKind === 'sequence') {
            args.push('-framerate', String(effectiveFps), '-t', safeDur.toFixed(3), '-i', effectiveInput);
          } else {
            args.push('-t', safeDur.toFixed(3), '-i', effectiveInput);
          }

          if (mixedAudio) {
            args.push('-i', mixedAudio);
          }

          if (info.hasAlpha) {
            args.push(
              '-filter_complex',
              `color=c=${bg0x}:s=${dims.width}x${dims.height}:r=${Math.max(1, effectiveFps)}[bg];[0:v]${vfChain}[fg];[bg][fg]overlay=0:0:shortest=1[vout]`,
              '-map',
              '[vout]'
            );
          } else {
            args.push('-vf', vfChain, '-map', '0:v:0');
          }

          if (mixedAudio) {
            args.push('-map', '1:a:0', '-c:a', 'aac', '-b:a', '192k', '-shortest');
          } else {
            args.push('-an');
          }

          args.push(
            '-c:v', 'libx264',
            '-crf', dims.width >= 3840 ? '19' : '17',
            '-preset', 'veryfast',
            '-pix_fmt', 'yuv420p',
            '-movflags', '+faststart',
            outPath
          );

          await execFileAsync(getFfmpegBin(), args, { timeout: 180_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true });
          const outBuf = await fsp.readFile(outPath);
          return sendResult(outBuf, 'video/mp4', 'mp4', {
            hasAudio: Boolean(mixedAudio),
            hasAlpha: false,
            summary: `HD MP4 H.264 (${dims.width}×${dims.height}, ${clarity}${mixedAudio ? ' + AAC Audio' : ''})`,
          });
        }

        // ---------- 5. Transparent HD WebM (VP9 + Opus Audio) ----------
        if (targetFormat === 'webm') {
          const outPath = assertInsideDir(workDir, path.join(workDir, 'out.webm'));
          const mixedAudio = await prepareMixedAudioTrack({
            workDir,
            origAudioPath,
            customAudioPath,
            audioMode,
            audioVolume,
            originalVolume,
            trimStartSec,
            loopAudio,
            fadeOut,
            targetDurationSec: safeDur,
            codec: 'opus',
            bitrateKbps: 160,
          });

          const isStillSource = info.mediaType === 'image' || info.mediaType === 'svg';
          const args = ['-y', '-hide_banner', '-loglevel', 'error', '-threads', '0'];
          if (isStillSource) {
            args.push('-loop', '1', '-framerate', String(effectiveFps), '-t', safeDur.toFixed(3), '-i', effectiveInput);
          } else if (inputKind === 'sequence') {
            args.push('-framerate', String(effectiveFps), '-t', safeDur.toFixed(3), '-i', effectiveInput);
          } else {
            args.push('-t', safeDur.toFixed(3), '-i', effectiveInput);
          }
          if (mixedAudio) {
            args.push('-i', mixedAudio);
          }
          args.push(
            '-vf', vfChain,
            '-map', '0:v:0',
            '-c:v', 'libvpx-vp9',
            '-crf', '22',
            '-b:v', '0',
            '-row-mt', '1',
            '-deadline', 'good',
            '-cpu-used', '4',
            '-pix_fmt', preserveAlpha ? 'yuva420p' : 'yuv420p'
          );
          if (preserveAlpha) args.push('-auto-alt-ref', '0');
          if (mixedAudio) {
            args.push('-map', '1:a:0', '-c:a', 'libopus', '-b:a', '160k', '-shortest');
          } else {
            args.push('-an');
          }
          args.push(outPath);

          await execFileAsync(getFfmpegBin(), args, { timeout: 180_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true });
          const outBuf = await fsp.readFile(outPath);
          return sendResult(outBuf, 'video/webm', 'webm', {
            hasAudio: Boolean(mixedAudio),
            hasAlpha: preserveAlpha,
            summary: `HD WebM VP9 (${dims.width}×${dims.height}${preserveAlpha ? ', Alpha' : ''}${mixedAudio ? ' + Opus Audio' : ''})`,
          });
        }

        // ---------- 6. Genuine SVGA 2.0 (Lanczos + Clarity PNG frames + raw-MPEG MP3 audio) ----------
        if (targetFormat === 'svga') {
          const framesDir = assertInsideDir(workDir, path.join(workDir, 'svga_frames'));
          await fsp.mkdir(framesDir, { recursive: true });
          const maxSvgaFrames = 45;
          const isStillSource = info.mediaType === 'image' || info.mediaType === 'svg';
          const targetSvgaFps = isStillSource
            ? 15
            : Math.max(1, Math.min(24, Math.floor(maxSvgaFrames / Math.max(0.5, safeDur))));
          const framePattern = assertInsideDir(framesDir, path.join(framesDir, 'f_%04d.png'));

          const args = ['-y', '-hide_banner', '-loglevel', 'error', '-threads', '0'];
          if (inputKind === 'sequence') {
            args.push('-framerate', String(effectiveFps), '-t', safeDur.toFixed(3), '-i', effectiveInput);
          } else {
            args.push('-t', safeDur.toFixed(3), '-i', effectiveInput);
          }
          if (isStillSource) {
            args.push('-vf', vfChain, '-frames:v', '1', framePattern);
          } else {
            args.push(
              '-vf',
              `fps=${targetSvgaFps},${vfChain},split[s0][s1];[s0]scale=min(160\\,iw):-2:flags=fast_bilinear,palettegen=max_colors=256:stats_mode=diff${preserveAlpha ? ':reserve_transparent=1' : ''}[p];[s1][p]paletteuse=dither=none`,
              '-frames:v',
              String(maxSvgaFrames),
              '-compression_level',
              '2',
              framePattern
            );
          }

          await execFileAsync(getFfmpegBin(), args, { timeout: 120_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true });

          const names = (await fsp.readdir(framesDir)).filter((f) => f.endsWith('.png')).sort();
          if (names.length === 0) throw new Error('No frames generated for SVGA export.');
          const frames: Uint8Array[] = [];
          for (const n of names) {
            const b = await fsp.readFile(assertInsideDir(framesDir, path.join(framesDir, n)));
            if (b.length >= 16) frames.push(new Uint8Array(b.buffer, b.byteOffset, b.byteLength));
          }

          const finalFps = isStillSource
            ? 15
            : Math.max(1, Math.min(30, Math.round(frames.length / Math.max(0.2, safeDur))));
          const svgaDurationMs = isStillSource
            ? Math.max(1000, Math.min(MAX_DURATION_SEC * 1000, Math.round((customAudioDur || 1) * 1000)))
            : Math.max(100, Math.round((frames.length / finalFps) * 1000));

          const mixedMp3Path = await prepareMixedAudioTrack({
            workDir,
            origAudioPath,
            customAudioPath,
            audioMode,
            audioVolume,
            originalVolume,
            trimStartSec,
            loopAudio,
            fadeOut,
            targetDurationSec: svgaDurationMs / 1000,
            codec: 'mp3',
            bitrateKbps: 96,
          });

          const audios: SvgaEncodeAudioInput[] = [];
          if (mixedMp3Path) {
            const mp3Buf = await fsp.readFile(mixedMp3Path);
            if (hasValidMp3Sync(mp3Buf)) {
              const totalFramesForAudio = isStillSource ? Math.max(15, frames.length) : frames.length;
              audios.push({
                key: 'audio_0',
                mp3Bytes: new Uint8Array(mp3Buf.buffer, mp3Buf.byteOffset, mp3Buf.byteLength),
                startFrame: 0,
                endFrame: totalFramesForAudio,
                startTime: 0,
                totalTime: svgaDurationMs,
              });
            } else if (customAudioPath && audioMode !== 'mute') {
              throw new Error('Could not encode a valid MP3 stream from the selected audio file. Please try an MP3, WAV, or M4A track.');
            }
          } else if (customAudioPath && (audioMode === 'replace' || audioMode === 'mix')) {
            throw new Error('The attached sound could not be embedded into the SVGA file. Please verify the audio file plays properly and try again.');
          }

          const { svgaBytes } = encodeSvga20Binary({
            width: dims.width,
            height: dims.height,
            fps: finalFps,
            frames,
            minStaticFrames: isStillSource ? 15 : 1,
            audios,
            skipVerifyParse: true,
            compressFn: (proto) => {
              const c = zlib.deflateSync(proto, { level: 6 });
              return new Uint8Array(c.buffer, c.byteOffset, c.byteLength);
            },
          });

          const integrity = verifySvgaIntegrity(svgaBytes);
          if (!integrity.valid) {
            throw new Error(`SVGA integrity failed: ${integrity.errors.slice(0, 3).join('; ')}`);
          }

          return sendResult(
            Buffer.from(svgaBytes.buffer, svgaBytes.byteOffset, svgaBytes.byteLength),
            'application/x-svga',
            'svga',
            {
              hasAudio: audios.length > 0,
              hasAlpha: preserveAlpha,
              svgaValid: true,
              durationSec: svgaDurationMs / 1000,
              summary: `Verified SVGA 2.0 (${dims.width}×${dims.height} · ${frames.length}f @ ${finalFps} FPS${audios.length > 0 ? ' + Raw MP3' : ''})`,
            }
          );
        }

        return res.status(400).json({ error: `Unsupported output format: ${targetFormat}` });
      } catch (err) {
        const error = err as Error & { stderr?: string };
        console.error('[hd-studio/process] failed:', error.message || error);
        return res.status(500).json({
          error: sanitizeProcessingError(err),
        });
      } finally {
        await fsp.rm(workDir, { recursive: true, force: true }).catch(() => {});
      }
    }
  );
}

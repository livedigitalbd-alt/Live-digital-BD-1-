import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import express, { type Express, type Request, type Response } from 'express';
import { findSystemFfprobe, getFfmpegBin, probeMedia } from './ffmpegBin.ts';

const execFileAsync = promisify(execFile);

const STORAGE_ROOT = path.resolve(process.cwd(), 'data', 'studio-storage');
const PROJECTS_DIR = path.join(STORAGE_ROOT, 'projects');
const ASSETS_DIR = path.join(STORAGE_ROOT, 'assets');
const META_DIR = path.join(STORAGE_ROOT, 'meta');
const SESSIONS_ROOT = path.join(os.tmpdir(), 'ldbd-studio-exports');

const MAX_EXPORT_FRAMES = 300;
const MAX_VIDEO_UPLOAD_BYTES = 100 * 1024 * 1024;
const MAX_ASSET_UPLOAD_BYTES = 40 * 1024 * 1024;
const SAFE_ID_RE = /^[a-zA-Z0-9_-]{3,90}$/;

const ALLOWED_ASSET_MIME_TO_EXT: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/svg+xml': 'svg',
  'application/x-svga': 'svga',
  'application/svga': 'svga',
  'application/octet-stream': 'svga',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'video/quicktime': 'mov',
  'video/x-matroska': 'mkv',
  'video/ogg': 'ogv',
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/wave': 'wav',
  'audio/mp4': 'm4a',
  'audio/x-m4a': 'm4a',
  'audio/aac': 'aac',
  'audio/ogg': 'ogg',
  'audio/webm': 'webm',
};

const EXT_TO_MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  svg: 'image/svg+xml',
  svga: 'application/x-svga',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  mkv: 'video/x-matroska',
  ogv: 'video/ogg',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  ogg: 'audio/ogg',
};

function ensureDir(dir: string): void {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

function resolveConfined(baseDir: string, filename: string): string | null {
  const safeBase = path.resolve(baseDir);
  const resolved = path.resolve(safeBase, filename);
  if (!resolved.startsWith(safeBase + path.sep)) {
    return null;
  }
  return resolved;
}

function sanitizeDownloadName(raw: string, fallbackExt: string): string {
  const cleaned = raw
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .replace(/^\.+/, '')
    .slice(0, 80);
  const base = cleaned || 'animation';
  if (base.toLowerCase().endsWith(`.${fallbackExt}`)) return base;
  const withoutExt = base.replace(/\.[a-z0-9]{1,8}$/i, '');
  return `${withoutExt || 'animation'}.${fallbackExt}`;
}

function isSafeId(value: string): boolean {
  return SAFE_ID_RE.test(value);
}

interface ExportSession {
  id: string;
  dir: string;
  width: number;
  height: number;
  fps: number;
  loop: boolean;
  transparent: boolean;
  backgroundColor: string;
  quality: number;
  frameCount: number;
  audioPath?: string;
  createdAt: number;
}

const activeSessions = new Map<string, ExportSession>();

function cleanupSession(sessionId: string): void {
  const session = activeSessions.get(sessionId);
  if (!session) return;
  activeSessions.delete(sessionId);
  try {
    fs.rmSync(session.dir, { recursive: true, force: true });
  } catch {
    // ignore cleanup error
  }
}

function pruneExpiredSessions(): void {
  const now = Date.now();
  for (const [id, session] of activeSessions.entries()) {
    if (now - session.createdAt > 15 * 60 * 1000) {
      cleanupSession(id);
    }
  }
}

let cachedCapabilities: {
  checkedAt: number;
  data: {
    ffmpegAvailable: boolean;
    ffprobeAvailable: boolean;
    formats: Record<string, boolean>;
    notes: string[];
  };
} | null = null;

async function detectCapabilities() {
  if (cachedCapabilities && Date.now() - cachedCapabilities.checkedAt < 60_000) {
    return cachedCapabilities.data;
  }

  let ffmpegAvailable = false;
  let ffprobeAvailable = false;
  let encodersText = '';

  try {
    const res = await execFileAsync(getFfmpegBin(), ['-hide_banner', '-encoders'], {
      timeout: 8000,
      maxBuffer: 4 * 1024 * 1024,
    });
    ffmpegAvailable = true;
    encodersText = `${res.stdout || ''}\n${res.stderr || ''}`;
  } catch {
    ffmpegAvailable = false;
  }

  ffprobeAvailable = Boolean(findSystemFfprobe()) || ffmpegAvailable;

  const hasEncoder = (name: string) => new RegExp(`\\b${name}\\b`).test(encodersText);
  const formats: Record<string, boolean> = {
    svg: true,
    png: true,
    webp: true,
    gif: ffmpegAvailable && hasEncoder('gif'),
    apng: ffmpegAvailable && hasEncoder('apng'),
    webmAlpha: ffmpegAvailable && (hasEncoder('libvpx-vp9') || hasEncoder('libvpx')),
    mp4: ffmpegAvailable && hasEncoder('libx264'),
    wav: ffmpegAvailable && hasEncoder('pcm_s16le'),
    mp3: ffmpegAvailable && hasEncoder('libmp3lame'),
    m4a: ffmpegAvailable && hasEncoder('aac'),
    ogg: ffmpegAvailable && (hasEncoder('libvorbis') || hasEncoder('libopus')),
  };

  const notes: string[] = [];
  if (!ffmpegAvailable) {
    notes.push('Server ffmpeg is unavailable; GIF, APNG, WebM, MP4, MP3 and server audio extraction are disabled.');
  } else {
    notes.push('Transparent GIF, 32-bit RGBA APNG, and VP9 alpha WebM encoders are active on the server.');
    notes.push('Standard MP4 (H.264) does not preserve alpha transparency; use WebM or APNG for transparent animations.');
  }

  const data = { ffmpegAvailable, ffprobeAvailable, formats, notes };
  cachedCapabilities = { checkedAt: Date.now(), data };
  return data;
}

async function probeMediaHasAudio(filePath: string): Promise<{
  hasAudio: boolean;
  durationMs: number;
  codec?: string;
}> {
  try {
    const parsed = await probeMedia(filePath, 12_000);
    const audioStream = parsed.streams.find((s) => s.codec_type === 'audio');
    const durSec = Number(audioStream?.duration || parsed.format?.duration || 0);
    return {
      hasAudio: Boolean(audioStream),
      durationMs: Number.isFinite(durSec) && durSec > 0 ? Math.round(durSec * 1000) : 0,
      codec: audioStream?.codec_name,
    };
  } catch {
    return { hasAudio: false, durationMs: 0 };
  }
}

export function registerStudioRoutes(app: Express): void {
  ensureDir(PROJECTS_DIR);
  ensureDir(ASSETS_DIR);
  ensureDir(META_DIR);
  ensureDir(SESSIONS_ROOT);

  // Real encoder capability probe
  app.get('/api/studio/capabilities', async (_req: Request, res: Response) => {
    const caps = await detectCapabilities();
    res.setHeader('Cache-Control', 'no-store');
    res.json(caps);
  });

  // ---- Projects CRUD (JSON metadata only; large binaries stored in /assets) ----
  app.get('/api/studio/projects', (_req: Request, res: Response) => {
    try {
      ensureDir(PROJECTS_DIR);
      const files = fs.readdirSync(PROJECTS_DIR).filter((f) => f.endsWith('.json'));
      const projects: unknown[] = [];
      for (const file of files) {
        const full = resolveConfined(PROJECTS_DIR, file);
        if (!full) continue;
        try {
          projects.push(JSON.parse(fs.readFileSync(full, 'utf8')));
        } catch {
          // Skip unreadable project file
        }
      }
      res.setHeader('Cache-Control', 'no-store');
      res.json({ projects });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message || 'Failed to list projects.' });
    }
  });

  app.post(
    '/api/studio/projects',
    express.json({ limit: '5mb' }),
    (req: Request, res: Response) => {
      try {
        const project = req.body as Record<string, unknown> | undefined;
        const id = typeof project?.id === 'string' ? project.id.trim() : '';
        if (!project || !isSafeId(id)) {
          return res.status(400).json({ error: 'Invalid project ID.' });
        }
        if (typeof project.name !== 'string' || !Array.isArray(project.layers)) {
          return res.status(400).json({ error: 'Invalid project payload.' });
        }
        const target = resolveConfined(PROJECTS_DIR, `${id}.json`);
        if (!target) {
          return res.status(400).json({ error: 'Invalid project path.' });
        }
        fs.writeFileSync(target, JSON.stringify({ ...project, updatedAt: Date.now() }), 'utf8');
        res.json({ ok: true, id });
      } catch (err) {
        res.status(500).json({ error: (err as Error).message || 'Failed to save project.' });
      }
    }
  );

  app.delete('/api/studio/projects/:id', (req: Request, res: Response) => {
    const id = String(req.params.id || '').trim();
    if (!isSafeId(id)) {
      return res.status(400).json({ error: 'Invalid project ID.' });
    }
    const target = resolveConfined(PROJECTS_DIR, `${id}.json`);
    if (target && fs.existsSync(target)) {
      fs.unlinkSync(target);
    }
    res.json({ ok: true });
  });

  // ---- Media Asset Object Storage (validated, size-limited, path-confined) ----
  app.post(
    '/api/studio/assets',
    express.raw({ type: '*/*', limit: MAX_ASSET_UPLOAD_BYTES }),
    (req: Request, res: Response) => {
      try {
        if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
          return res.status(400).json({ error: 'Empty asset upload.' });
        }
        const requestedId = typeof req.query.id === 'string' ? req.query.id.trim() : '';
        const id = isSafeId(requestedId) ? requestedId : `asset_${crypto.randomBytes(8).toString('hex')}`;
        const rawMime = String(req.headers['content-type'] || '')
          .split(';')[0]
          .trim()
          .toLowerCase();
        const ext = ALLOWED_ASSET_MIME_TO_EXT[rawMime];
        if (!ext) {
          return res.status(415).json({ error: `Unsupported asset MIME type: ${rawMime || 'unknown'}` });
        }
        const originalName = typeof req.query.name === 'string' ? req.query.name.slice(0, 120) : id;
        const assetPath = resolveConfined(ASSETS_DIR, `${id}.${ext}`);
        const metaPath = resolveConfined(META_DIR, `${id}.json`);
        if (!assetPath || !metaPath) {
          return res.status(400).json({ error: 'Invalid asset path.' });
        }
        fs.writeFileSync(assetPath, req.body);
        fs.writeFileSync(
          metaPath,
          JSON.stringify({
            id,
            name: originalName,
            mimeType: rawMime,
            ext,
            sizeBytes: req.body.length,
            createdAt: Date.now(),
          }),
          'utf8'
        );
        res.json({
          ok: true,
          id,
          url: `/api/studio/assets/${encodeURIComponent(id)}`,
          sizeBytes: req.body.length,
          mimeType: rawMime,
        });
      } catch (err) {
        res.status(500).json({ error: (err as Error).message || 'Asset upload failed.' });
      }
    }
  );

  app.get('/api/studio/assets/:id', (req: Request, res: Response) => {
    const id = String(req.params.id || '').trim();
    if (!isSafeId(id)) {
      return res.status(400).json({ error: 'Invalid asset ID.' });
    }
    const metaPath = resolveConfined(META_DIR, `${id}.json`);
    if (!metaPath || !fs.existsSync(metaPath)) {
      return res.status(404).json({ error: 'Asset not found.' });
    }
    try {
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as {
        ext: string;
        mimeType?: string;
        name?: string;
      };
      const assetPath = resolveConfined(ASSETS_DIR, `${id}.${meta.ext}`);
      if (!assetPath || !fs.existsSync(assetPath)) {
        return res.status(404).json({ error: 'Asset binary missing.' });
      }
      const mime = meta.mimeType || EXT_TO_MIME[meta.ext] || 'application/octet-stream';
      res.setHeader('Content-Type', mime);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      if (mime === 'image/svg+xml' || meta.ext === 'svg') {
        res.setHeader('Content-Security-Policy', "default-src 'none'; img-src data:; style-src 'unsafe-inline'; sandbox");
      }
      res.setHeader('Cache-Control', 'private, max-age=86400');
      res.sendFile(assetPath);
    } catch {
      res.status(500).json({ error: 'Unable to read asset.' });
    }
  });

  app.delete('/api/studio/assets/:id', (req: Request, res: Response) => {
    const id = String(req.params.id || '').trim();
    if (!isSafeId(id)) {
      return res.status(400).json({ error: 'Invalid asset ID.' });
    }
    const metaPath = resolveConfined(META_DIR, `${id}.json`);
    if (metaPath && fs.existsSync(metaPath)) {
      try {
        const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as { ext?: string };
        if (meta.ext) {
          const assetPath = resolveConfined(ASSETS_DIR, `${id}.${meta.ext}`);
          if (assetPath && fs.existsSync(assetPath)) fs.unlinkSync(assetPath);
        }
      } catch {
        // ignore
      }
      fs.unlinkSync(metaPath);
    }
    res.json({ ok: true });
  });

  // ---- Real Video-to-Audio Extractor (supports trim + MP3 / WAV / M4A / OGG) ----
  app.post(
    '/api/studio/extract-audio',
    express.raw({ type: '*/*', limit: MAX_VIDEO_UPLOAD_BYTES }),
    async (req: Request, res: Response) => {
      let tempDir = '';
      try {
        if (!Buffer.isBuffer(req.body) || req.body.length < 32) {
          return res.status(400).json({ error: 'Upload a valid video or audio file first.' });
        }
        const caps = await detectCapabilities();
        if (!caps.ffmpegAvailable) {
          return res.status(503).json({
            error: 'Server audio processor (ffmpeg) is unavailable in this environment.',
          });
        }

        const rawFormat = String(req.query.format || 'mp3').trim().toLowerCase();
        const format = ['mp3', 'wav', 'm4a', 'ogg'].includes(rawFormat) ? rawFormat : 'mp3';
        if (!caps.formats[format]) {
          return res.status(415).json({
            error: `Output audio format "${format.toUpperCase()}" is not supported by the installed encoder.`,
          });
        }

        const rawExt = String(req.query.ext || 'mp4')
          .replace(/[^a-z0-9]/gi, '')
          .toLowerCase()
          .slice(0, 8) || 'mp4';
        const trimStartSec = Math.max(0, Number(req.query.trimStart || 0) || 0);
        const trimEndSec = Math.max(0, Number(req.query.trimEnd || 0) || 0);

        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ldbd-v2a-'));
        const inputPath = path.join(tempDir, `input.${rawExt}`);
        const outputPath = path.join(tempDir, `output.${format}`);
        fs.writeFileSync(inputPath, req.body);

        const info = await probeMediaHasAudio(inputPath);
        if (!info.hasAudio) {
          return res.status(422).json({
            error: 'No audio track was detected in this file. Import a video that contains audio.',
          });
        }

        const args: string[] = ['-y', '-hide_banner', '-loglevel', 'error'];
        if (trimStartSec > 0) {
          args.push('-ss', trimStartSec.toFixed(3));
        }
        args.push('-i', inputPath);
        if (trimEndSec > trimStartSec) {
          args.push('-t', (trimEndSec - trimStartSec).toFixed(3));
        }
        args.push('-vn');

        let mimeType = 'audio/mpeg';
        if (format === 'mp3') {
          args.push('-ac', '2', '-ar', '44100', '-c:a', 'libmp3lame', '-b:a', '128k');
          mimeType = 'audio/mpeg';
        } else if (format === 'wav') {
          args.push('-ac', '2', '-ar', '44100', '-c:a', 'pcm_s16le');
          mimeType = 'audio/wav';
        } else if (format === 'm4a') {
          args.push('-ac', '2', '-ar', '44100', '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart');
          mimeType = 'audio/mp4';
        } else if (format === 'ogg') {
          args.push('-ac', '2', '-ar', '44100', '-c:a', 'libvorbis', '-q:a', '4');
          mimeType = 'audio/ogg';
        }
        args.push(outputPath);

        await execFileAsync(getFfmpegBin(), args, { timeout: 60_000, maxBuffer: 4 * 1024 * 1024 });
        const outBytes = fs.readFileSync(outputPath);
        const outInfo = await probeMediaHasAudio(outputPath);
        const safeName = sanitizeDownloadName(
          typeof req.query.name === 'string' ? req.query.name : 'extracted-audio',
          format
        );

        res.setHeader('Content-Type', mimeType);
        res.setHeader('Content-Disposition', `attachment; filename="${safeName}"`);
        res.setHeader('X-Audio-Duration-Ms', String(outInfo.durationMs || info.durationMs));
        res.setHeader('X-Audio-Codec', String(info.codec || 'unknown'));
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Cache-Control', 'no-store');
        res.send(outBytes);
      } catch (err) {
        const error = err as Error & { stderr?: string };
        res.status(500).json({
          error: error.stderr?.trim().slice(0, 260) || error.message || 'Audio extraction failed.',
        });
      } finally {
        if (tempDir) {
          fs.rmSync(tempDir, { recursive: true, force: true });
        }
      }
    }
  );

  // ---- Real Transcode Audio (WAV mixdown -> MP3 / M4A / OGG / WAV) ----
  app.post(
    '/api/studio/convert-audio',
    express.raw({ type: '*/*', limit: 60 * 1024 * 1024 }),
    async (req: Request, res: Response) => {
      let tempDir = '';
      try {
        if (!Buffer.isBuffer(req.body) || req.body.length < 44) {
          return res.status(400).json({ error: 'Empty audio payload.' });
        }
        const rawFormat = String(req.query.format || 'mp3').trim().toLowerCase();
        if (!['mp3', 'wav', 'm4a', 'ogg'].includes(rawFormat)) {
          return res.status(400).json({ error: `Unsupported output audio format: ${rawFormat}` });
        }
        const format = rawFormat;
        const caps = await detectCapabilities();
        if (!caps.ffmpegAvailable || !caps.formats[format]) {
          return res.status(415).json({ error: `Encoder for ${format.toUpperCase()} is unavailable.` });
        }
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ldbd-aud-'));
        const inputPath = path.join(tempDir, 'mix.wav');
        const outputPath = path.join(tempDir, `out.${format}`);
        fs.writeFileSync(inputPath, req.body);

        const args = ['-y', '-hide_banner', '-loglevel', 'error', '-i', inputPath];
        let mime = 'audio/mpeg';
        if (format === 'mp3') {
          args.push('-c:a', 'libmp3lame', '-b:a', '192k');
          mime = 'audio/mpeg';
        } else if (format === 'wav') {
          args.push('-c:a', 'pcm_s16le');
          mime = 'audio/wav';
        } else if (format === 'm4a') {
          args.push('-c:a', 'aac', '-b:a', '192k');
          mime = 'audio/mp4';
        } else if (format === 'ogg') {
          args.push('-c:a', 'libvorbis', '-q:a', '5');
          mime = 'audio/ogg';
        }
        args.push(outputPath);

        await execFileAsync(getFfmpegBin(), args, { timeout: 60_000, maxBuffer: 4 * 1024 * 1024 });
        const bytes = fs.readFileSync(outputPath);
        const safeName = sanitizeDownloadName(
          typeof req.query.name === 'string' ? req.query.name : 'studio-audio',
          format
        );
        res.setHeader('Content-Type', mime);
        res.setHeader('Content-Disposition', `attachment; filename="${safeName}"`);
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.send(bytes);
      } catch (err) {
        res.status(500).json({ error: (err as Error).message || 'Audio conversion failed.' });
      } finally {
        if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
      }
    }
  );

  // ---- Real Multi-Frame Animation Export Sessions (GIF / APNG / WebM Alpha / MP4) ----
  app.post(
    '/api/studio/export-sessions',
    express.json({ limit: '64kb' }),
    async (req: Request, res: Response) => {
      pruneExpiredSessions();
      const caps = await detectCapabilities();
      if (!caps.ffmpegAvailable) {
        return res.status(503).json({ error: 'Server video/animation encoder (ffmpeg) is unavailable.' });
      }

      const width = Math.min(4096, Math.max(16, Math.round(Number(req.body?.width) || 512)));
      const height = Math.min(4096, Math.max(16, Math.round(Number(req.body?.height) || 512)));
      const fps = Math.min(60, Math.max(1, Math.round(Number(req.body?.fps) || 24)));
      const loop = req.body?.loop !== false;
      const transparent = req.body?.transparent !== false;
      const backgroundColor =
        typeof req.body?.backgroundColor === 'string' && /^#[0-9a-fA-F]{6}$/.test(req.body.backgroundColor)
          ? req.body.backgroundColor
          : '#0f172a';
      const quality = Math.min(100, Math.max(10, Math.round(Number(req.body?.quality) || 85)));

      const id = `exp_${crypto.randomBytes(8).toString('hex')}`;
      const dir = fs.mkdtempSync(path.join(SESSIONS_ROOT, `${id}-`));
      const session: ExportSession = {
        id,
        dir,
        width,
        height,
        fps,
        loop,
        transparent,
        backgroundColor,
        quality,
        frameCount: 0,
        createdAt: Date.now(),
      };
      activeSessions.set(id, session);
      res.json({ ok: true, id });
    }
  );

  app.post(
    '/api/studio/export-sessions/:id/frame/:index',
    express.raw({ type: ['image/png', 'application/octet-stream'], limit: 15 * 1024 * 1024 }),
    (req: Request, res: Response) => {
      const id = String(req.params.id || '');
      const idx = Math.floor(Number(req.params.index));
      const session = activeSessions.get(id);
      if (!session) return res.status(404).json({ error: 'Export session expired or not found.' });
      if (!Number.isInteger(idx) || idx < 0 || idx >= MAX_EXPORT_FRAMES) {
        return res.status(400).json({ error: `Frame index out of range (max ${MAX_EXPORT_FRAMES}).` });
      }
      if (!Buffer.isBuffer(req.body) || req.body.length < 24) {
        return res.status(400).json({ error: 'Invalid PNG frame payload.' });
      }
      const framePath = resolveConfined(session.dir, `frame_${String(idx).padStart(5, '0')}.png`);
      if (!framePath) return res.status(400).json({ error: 'Invalid frame path.' });
      fs.writeFileSync(framePath, req.body);
      if (idx + 1 > session.frameCount) session.frameCount = idx + 1;
      res.json({ ok: true, index: idx, frameCount: session.frameCount });
    }
  );

  app.post(
    '/api/studio/export-sessions/:id/audio',
    express.raw({ type: '*/*', limit: 40 * 1024 * 1024 }),
    (req: Request, res: Response) => {
      const id = String(req.params.id || '');
      const session = activeSessions.get(id);
      if (!session) return res.status(404).json({ error: 'Export session not found.' });
      if (!Buffer.isBuffer(req.body) || req.body.length < 44) {
        return res.status(400).json({ error: 'Invalid audio track bytes.' });
      }
      const audioPath = resolveConfined(session.dir, 'audio_mix.wav');
      if (!audioPath) return res.status(400).json({ error: 'Invalid audio path.' });
      fs.writeFileSync(audioPath, req.body);
      session.audioPath = audioPath;
      res.json({ ok: true, bytes: req.body.length });
    }
  );

  app.post(
    '/api/studio/export-sessions/:id/finish',
    express.json({ limit: '32kb' }),
    async (req: Request, res: Response) => {
      const id = String(req.params.id || '');
      const session = activeSessions.get(id);
      if (!session) return res.status(404).json({ error: 'Export session expired or not found.' });

      try {
        if (session.frameCount < 1) {
          return res.status(400).json({ error: 'No frames uploaded for export.' });
        }
        const format = String(req.body?.format || 'gif').trim().toLowerCase();
        const filename = sanitizeDownloadName(
          typeof req.body?.filename === 'string' ? req.body.filename : 'animation',
          format
        );
        const inputPattern = path.join(session.dir, 'frame_%05d.png');
        const outPath = path.join(session.dir, `output.${format}`);
        const loopArg = session.loop ? '0' : '1';
        let mime = 'application/octet-stream';

        if (format === 'gif') {
          const palettePath = path.join(session.dir, 'palette.png');
          const colors = Math.min(256, Math.max(32, Math.round((session.quality / 100) * 256)));
          const alphaFilter = session.transparent ? ':reserve_transparent=1' : '';
          await execFileAsync(
            getFfmpegBin(),
            [
              '-y',
              '-hide_banner',
              '-loglevel',
              'error',
              '-framerate',
              String(session.fps),
              '-i',
              inputPattern,
              '-vf',
              `palettegen=max_colors=${colors}:stats_mode=diff${alphaFilter}`,
              palettePath,
            ],
            { timeout: 90_000, maxBuffer: 4 * 1024 * 1024 }
          );
          const useArgs = session.transparent
            ? 'paletteuse=alpha_threshold=128:dither=bayer:bayer_scale=3'
            : 'paletteuse=dither=bayer:bayer_scale=3';
          await execFileAsync(
            getFfmpegBin(),
            [
              '-y',
              '-hide_banner',
              '-loglevel',
              'error',
              '-framerate',
              String(session.fps),
              '-i',
              inputPattern,
              '-i',
              palettePath,
              '-lavfi',
              useArgs,
              '-loop',
              session.loop ? '0' : '-1',
              outPath,
            ],
            { timeout: 90_000, maxBuffer: 4 * 1024 * 1024 }
          );
          mime = 'image/gif';
        } else if (format === 'apng') {
          await execFileAsync(
            getFfmpegBin(),
            [
              '-y',
              '-hide_banner',
              '-loglevel',
              'error',
              '-framerate',
              String(session.fps),
              '-i',
              inputPattern,
              '-f',
              'apng',
              '-plays',
              loopArg,
              outPath,
            ],
            { timeout: 120_000, maxBuffer: 4 * 1024 * 1024 }
          );
          mime = 'image/apng';
        } else if (format === 'webm') {
          // Real VP9 alpha-channel WebM (yuva420p) when transparent
          const crf = Math.min(48, Math.max(14, Math.round(50 - (session.quality / 100) * 34)));
          const args = [
            '-y',
            '-hide_banner',
            '-loglevel',
            'error',
            '-framerate',
            String(session.fps),
            '-i',
            inputPattern,
          ];
          if (session.audioPath && fs.existsSync(session.audioPath)) {
            args.push('-i', session.audioPath);
          }
          args.push(
            '-c:v',
            'libvpx-vp9',
            '-crf',
            String(crf),
            '-b:v',
            '0',
            '-row-mt',
            '1',
            '-deadline',
            'realtime',
            '-cpu-used',
            '4'
          );
          if (session.transparent) {
            args.push('-pix_fmt', 'yuva420p', '-auto-alt-ref', '0');
          } else {
            args.push('-pix_fmt', 'yuv420p');
          }
          if (session.audioPath && fs.existsSync(session.audioPath)) {
            args.push('-c:a', 'libopus', '-b:a', '128k', '-shortest');
          }
          args.push(outPath);
          await execFileAsync(getFfmpegBin(), args, { timeout: 180_000, maxBuffer: 4 * 1024 * 1024 });
          mime = 'video/webm';
        } else if (format === 'mp4') {
          // H.264 requires even dimensions and opaque background
          const crf = Math.min(34, Math.max(16, Math.round(35 - (session.quality / 100) * 18)));
          const evenW = Math.max(2, Math.floor(session.width / 2) * 2);
          const evenH = Math.max(2, Math.floor(session.height / 2) * 2);
          const bgHex = session.backgroundColor.replace('#', '0x');
          const args = [
            '-y',
            '-hide_banner',
            '-loglevel',
            'error',
            '-f',
            'lavfi',
            '-i',
            `color=c=${bgHex}:s=${evenW}x${evenH}:r=${session.fps}`,
            '-framerate',
            String(session.fps),
            '-i',
            inputPattern,
          ];
          if (session.audioPath && fs.existsSync(session.audioPath)) {
            args.push('-i', session.audioPath);
          }
          args.push(
            '-filter_complex',
            `[1:v]scale=${evenW}:${evenH}:force_original_aspect_ratio=decrease[fg];[0:v][fg]overlay=(W-w)/2:(H-h)/2:shortest=1[out]`,
            '-map',
            '[out]'
          );
          if (session.audioPath && fs.existsSync(session.audioPath)) {
            args.push('-map', '2:a', '-c:a', 'aac', '-b:a', '128k', '-shortest');
          }
          args.push(
            '-c:v',
            'libx264',
            '-crf',
            String(crf),
            '-preset',
            'veryfast',
            '-pix_fmt',
            'yuv420p',
            '-movflags',
            '+faststart',
            outPath
          );
          await execFileAsync(getFfmpegBin(), args, { timeout: 150_000, maxBuffer: 4 * 1024 * 1024 });
          mime = 'video/mp4';
        } else {
          return res.status(400).json({ error: `Unsupported server export format: ${format}` });
        }

        const outBytes = fs.readFileSync(outPath);
        if (outBytes.length === 0) {
          throw new Error('Encoder produced an empty file.');
        }

        res.setHeader('Content-Type', mime);
        res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
        res.setHeader('X-Export-Alpha', String(session.transparent && format !== 'mp4'));
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Cache-Control', 'no-store');
        res.send(outBytes);
      } catch (err) {
        const error = err as Error & { stderr?: string };
        res.status(500).json({
          error: error.stderr?.trim().slice(0, 300) || error.message || 'Export encoding failed.',
        });
      } finally {
        cleanupSession(id);
      }
    }
  );
}

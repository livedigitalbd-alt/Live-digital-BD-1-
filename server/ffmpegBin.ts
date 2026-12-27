import fs from 'node:fs';
import { execFile, execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const require = createRequire(import.meta.url);

export interface ProbedStream {
  codec_type: 'video' | 'audio';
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
}

export interface ProbedMedia {
  streams: ProbedStream[];
  format: {
    duration?: string;
    format_name?: string;
  };
}

function ensureExecutable(binPath: string): boolean {
  try {
    if (!binPath || !fs.existsSync(binPath)) return false;
    try {
      fs.accessSync(binPath, fs.constants.X_OK);
    } catch {
      fs.chmodSync(binPath, 0o755);
    }
    return true;
  } catch {
    return false;
  }
}

function canRunBinary(cmd: string): boolean {
  try {
    execFileSync(cmd, ['-version'], {
      stdio: 'ignore',
      timeout: 5000,
      windowsHide: true,
    });
    return true;
  } catch {
    return false;
  }
}

function resolveBundledFfmpeg(): string | null {
  try {
    const p = require('ffmpeg-static') as string | null;
    if (p && ensureExecutable(p) && canRunBinary(p)) return p;
  } catch {
    // Package unavailable
  }
  return null;
}

let cachedFfmpegBin: string | null = null;
let cachedFfprobeBin: string | null | undefined = undefined;

export function getFfmpegBin(): string {
  if (cachedFfmpegBin && ensureExecutable(cachedFfmpegBin)) return cachedFfmpegBin;
  const override = process.env.FFMPEG_PATH?.trim();
  if (override && ensureExecutable(override) && canRunBinary(override)) {
    cachedFfmpegBin = override;
    return cachedFfmpegBin;
  }
  const bundled = resolveBundledFfmpeg();
  if (bundled) {
    cachedFfmpegBin = bundled;
    return cachedFfmpegBin;
  }
  if (canRunBinary('ffmpeg')) {
    cachedFfmpegBin = 'ffmpeg';
    return cachedFfmpegBin;
  }
  for (const candidate of ['/usr/bin/ffmpeg', '/usr/local/bin/ffmpeg']) {
    if (ensureExecutable(candidate) && canRunBinary(candidate)) {
      cachedFfmpegBin = candidate;
      return cachedFfmpegBin;
    }
  }
  cachedFfmpegBin = 'ffmpeg';
  return cachedFfmpegBin;
}

/**
 * Returns a real system ffprobe path if installed, or null if absent.
 * Callers should prefer `probeMedia()` so probing works identically on hosts without ffprobe.
 */
export function findSystemFfprobe(): string | null {
  if (process.env.FORCE_FFMPEG_PROBE === '1') return null;
  if (cachedFfprobeBin !== undefined) {
    if (cachedFfprobeBin && (cachedFfprobeBin === 'ffprobe' || ensureExecutable(cachedFfprobeBin))) {
      return cachedFfprobeBin;
    }
    return null;
  }
  const override = process.env.FFPROBE_PATH?.trim();
  if (override && ensureExecutable(override) && canRunBinary(override)) {
    cachedFfprobeBin = override;
    return cachedFfprobeBin;
  }
  if (canRunBinary('ffprobe')) {
    cachedFfprobeBin = 'ffprobe';
    return cachedFfprobeBin;
  }
  for (const candidate of ['/usr/bin/ffprobe', '/usr/local/bin/ffprobe']) {
    if (ensureExecutable(candidate) && canRunBinary(candidate)) {
      cachedFfprobeBin = candidate;
      return cachedFfprobeBin;
    }
  }
  cachedFfprobeBin = null;
  return null;
}

export function getFfprobeBin(): string {
  return findSystemFfprobe() || 'ffprobe';
}

function parseClockDurationSec(raw: string): number {
  const m = raw.match(/(\d+):(\d{2}):(\d{2}(?:\.\d+)?)/);
  if (!m) return 0;
  const hrs = Number(m[1]);
  const mins = Number(m[2]);
  const secs = Number(m[3]);
  const total = hrs * 3600 + mins * 60 + secs;
  return Number.isFinite(total) && total > 0 ? total : 0;
}

function parseFfmpegProbeStderr(stderr: string): ProbedMedia {
  const streams: ProbedStream[] = [];
  const durMatch = stderr.match(/Duration:\s*([0-9:.]+)/i);
  const durationSec = durMatch ? parseClockDurationSec(durMatch[1]) : 0;
  const durStr = durationSec > 0 ? durationSec.toFixed(3) : undefined;
  const fmtMatch = stderr.match(/Input #\d+,\s*([^,\s]+(?:,[^,\s]+)*),\s*from/i);
  const formatName = fmtMatch?.[1];

  const lines = stderr.split(/\r?\n/);
  let lastVideoStream: ProbedStream | null = null;

  for (const line of lines) {
    // Video stream line (matches e.g. "Stream #0:0[0x1](und): Video: h264 ...")
    const vMatch = line.match(/Stream #\d+:\d+(?:\[[^\]]*\])?(?:\([^)]*\))?:\s*Video:\s*([a-zA-Z0-9_.-]+)(.*)$/i);
    if (vMatch) {
      const codecName = vMatch[1].toLowerCase();
      const rest = vMatch[2] || '';
      const dimMatch = rest.match(/,\s*(\d{2,5})x(\d{2,5})(?:[\s,\[]|$)/);
      const pixMatch = rest.match(/,\s*((?:yuv|yuva|rgb|rgba|argb|bgra|abgr|gbra|pal8|gray|ya8|ya16|nv12|nv21)[a-zA-Z0-9]*)/i);
      const fpsMatch = rest.match(/(\d+(?:\.\d+)?)\s*(?:fps|tbr)\b/i);
      const stream: ProbedStream = {
        codec_type: 'video',
        codec_name: codecName,
        width: dimMatch ? Number(dimMatch[1]) : undefined,
        height: dimMatch ? Number(dimMatch[2]) : undefined,
        pix_fmt: pixMatch ? pixMatch[1].toLowerCase() : undefined,
        r_frame_rate: fpsMatch ? `${fpsMatch[1]}/1` : undefined,
        avg_frame_rate: fpsMatch ? `${fpsMatch[1]}/1` : undefined,
        duration: durStr,
      };
      streams.push(stream);
      lastVideoStream = stream;
      continue;
    }

    // Audio stream line (matches e.g. "Stream #0:1[0x2](und): Audio: aac ...")
    const aMatch = line.match(/Stream #\d+:\d+(?:\[[^\]]*\])?(?:\([^)]*\))?:\s*Audio:\s*([a-zA-Z0-9_.-]+)/i);
    if (aMatch) {
      streams.push({
        codec_type: 'audio',
        codec_name: aMatch[1].toLowerCase(),
        duration: durStr,
      });
      continue;
    }

    // Rotation metadata belonging to the most recent video stream
    if (lastVideoStream) {
      const rotTag = line.match(/^\s*rotate\s*:\s*(-?\d+(?:\.\d+)?)/i);
      if (rotTag) {
        lastVideoStream.tags = { ...(lastVideoStream.tags || {}), rotate: Number(rotTag[1]) };
        continue;
      }
      const dmRot = line.match(/displaymatrix:\s*rotation of\s*(-?\d+(?:\.\d+)?)\s*degrees/i);
      if (dmRot) {
        lastVideoStream.side_data_list = [
          ...(lastVideoStream.side_data_list || []),
          { rotation: Number(dmRot[1]) },
        ];
      }
    }
  }

  return {
    streams,
    format: {
      duration: durStr,
      format_name: formatName,
    },
  };
}

/**
 * Probes a local media file's streams and duration without requiring a separate 336 MB ffprobe-static package.
 * Uses system `ffprobe` if installed; otherwise parses `ffmpeg -hide_banner -i` output via bundled `ffmpeg-static`.
 */
export async function probeMedia(filePath: string, timeoutMs = 15_000): Promise<ProbedMedia> {
  const ffprobe = findSystemFfprobe();
  if (ffprobe) {
    try {
      const { stdout } = await execFileAsync(
        ffprobe,
        ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', filePath],
        { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, windowsHide: true }
      );
      const parsed = JSON.parse(stdout || '{}') as Partial<ProbedMedia>;
      return {
        streams: Array.isArray(parsed.streams) ? parsed.streams : [],
        format: parsed.format || {},
      };
    } catch {
      // Fall back to ffmpeg -i below
    }
  }

  let stderr = '';
  try {
    const res = await execFileAsync(getFfmpegBin(), ['-hide_banner', '-i', filePath], {
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
    });
    stderr = `${res.stderr || ''}\n${res.stdout || ''}`;
  } catch (err) {
    const e = err as { stderr?: string; stdout?: string; code?: string };
    stderr = `${e?.stderr || ''}\n${e?.stdout || ''}`;
    if (!stderr.trim() && e?.code === 'ENOENT') {
      throw new Error('FFmpeg binary is not available on this server.');
    }
  }
  return parseFfmpegProbeStderr(stderr);
}

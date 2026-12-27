import { Mp3Encoder } from '@breezystack/lamejs';

export interface ClientMp3Result {
  mp3Bytes: Uint8Array;
  durationMs: number;
  sampleRate: number;
  channels: number;
}

/**
 * Decodes audio from any browser-readable video or audio Blob/File (MP4, WebM, MOV, MP3, WAV, M4A, OGG)
 * and encodes pure raw MPEG Layer-3 frames (no ID3v2 header) entirely in JavaScript using @breezystack/lamejs.
 *
 * Used automatically when server-side ffmpeg is unavailable (e.g. offline APK or restricted published runtime)
 * or when a user attaches a custom audio track inside SVGA Studio.
 */
export async function extractAndEncodeMp3InBrowser(
  mediaBlob: Blob,
  options: {
    maxDurationSec?: number;
    bitrateKbps?: number;
    volume?: number;
    fadeOut?: boolean;
    trimStartSec?: number;
  } = {}
): Promise<ClientMp3Result | null> {
  if (!mediaBlob || mediaBlob.size < 32) return null;

  const AudioCtx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtx) return null;

  const maxDurationSec = Math.max(0.2, Math.min(60, options.maxDurationSec ?? 60));
  const bitrateKbps = Math.max(48, Math.min(192, Math.round(options.bitrateKbps ?? 96)));
  const volume = Math.max(0, Math.min(2, options.volume ?? 1));
  const fadeOut = options.fadeOut !== false;
  const trimStartSec = Math.max(0, options.trimStartSec ?? 0);

  let decoded: AudioBuffer;
  const ctx = new AudioCtx();
  try {
    const rawBuffer = await mediaBlob.arrayBuffer();
    if (rawBuffer.byteLength < 32) return null;
    // Clone slice because decodeAudioData detaches the passed ArrayBuffer in some browsers
    decoded = await ctx.decodeAudioData(rawBuffer.slice(0));
  } catch {
    return null;
  } finally {
    try {
      await ctx.close();
    } catch {
      // Ignore close errors
    }
  }

  if (!decoded || decoded.length === 0 || decoded.duration <= 0.05) {
    return null;
  }

  const startOffset = Math.min(trimStartSec, Math.max(0, decoded.duration - 0.1));
  const targetDurationSec = Math.max(0.1, Math.min(maxDurationSec, decoded.duration - startOffset));
  const targetSampleRate = 44100;
  const targetChannels = decoded.numberOfChannels >= 2 ? 2 : 1;
  const totalSamples = Math.max(1152, Math.ceil(targetDurationSec * targetSampleRate));

  let rendered: AudioBuffer;
  if (typeof OfflineAudioContext !== 'undefined') {
    const offline = new OfflineAudioContext(targetChannels, totalSamples, targetSampleRate);
    const src = offline.createBufferSource();
    src.buffer = decoded;
    const gain = offline.createGain();
    gain.gain.setValueAtTime(volume, 0);
    if (fadeOut && targetDurationSec > 0.25) {
      const fadeStart = Math.max(0, targetDurationSec - 0.05);
      gain.gain.setValueAtTime(volume, fadeStart);
      gain.gain.linearRampToValueAtTime(0.001, targetDurationSec);
    }
    src.connect(gain);
    gain.connect(offline.destination);
    src.start(0, startOffset, targetDurationSec);
    rendered = await offline.startRendering();
  } else {
    rendered = decoded;
  }

  const numChannels = rendered.numberOfChannels >= 2 ? 2 : 1;
  const sampleRate = rendered.sampleRate || targetSampleRate;
  const encoder = new Mp3Encoder(numChannels, sampleRate, bitrateKbps);

  const floatToInt16 = (input: Float32Array): Int16Array => {
    const out = new Int16Array(input.length);
    for (let i = 0; i < input.length; i += 1) {
      const s = Math.max(-1, Math.min(1, input[i] * (typeof OfflineAudioContext === 'undefined' ? volume : 1)));
      out[i] = s < 0 ? Math.round(s * 32768) : Math.round(s * 32767);
    }
    return out;
  };

  const left = floatToInt16(rendered.getChannelData(0));
  const right = numChannels === 2 ? floatToInt16(rendered.getChannelData(1)) : null;

  const chunks: Uint8Array[] = [];
  const blockSize = 1152;
  for (let i = 0; i < left.length; i += blockSize) {
    const leftChunk = left.subarray(i, i + blockSize);
    const mp3buf =
      right !== null
        ? encoder.encodeBuffer(leftChunk, right.subarray(i, i + blockSize))
        : encoder.encodeBuffer(leftChunk);
    if (mp3buf && mp3buf.length > 0) {
      chunks.push(new Uint8Array(mp3buf));
    }
  }
  const flushed = encoder.flush();
  if (flushed && flushed.length > 0) {
    chunks.push(new Uint8Array(flushed));
  }

  const totalBytes = chunks.reduce((sum, c) => sum + c.byteLength, 0);
  if (totalBytes < 64) return null;

  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }

  // Verify raw MPEG sync header (0xFF 0xEx)
  if (!(merged[0] === 0xff && (merged[1] & 0xe0) === 0xe0)) {
    return null;
  }

  return {
    mp3Bytes: merged,
    durationMs: Math.max(100, Math.round(targetDurationSec * 1000)),
    sampleRate,
    channels: numChannels,
  };
}

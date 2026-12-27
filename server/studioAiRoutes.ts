import express, { type Express, type Request, type Response } from 'express';
import { GoogleGenAI } from '@google/genai';

function createGeminiClient(): GoogleGenAI | null {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') return null;
  return new GoogleGenAI({
    apiKey,
    httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
  });
}

// Dedicated v1beta client for gemini-3.5-transcribe and gemini-3.8-flash-lite-tts
// (SDK >= 3.0.0 defaults to v1 where speech/transcribe endpoints return 404).
function createAudioGeminiClient(): GoogleGenAI | null {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') return null;
  return new GoogleGenAI({
    apiKey,
    apiVersion: 'v1beta',
    httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
  });
}

const AI_CHAT_MODEL = 'gemini-3.5-flash-lite';

const VALID_SHAPES = ['rect', 'circle', 'ring', 'star', 'heart', 'diamond', 'shield', 'ribbon'];
const VALID_EFFECTS = [
  'fire',
  'lightning',
  'glow',
  'sparkles',
  'smoke',
  'rays',
  'hearts',
  'stars',
  'magic',
  'explosion',
  'float',
  'transform',
  'fade',
  'motion3d',
];
const VALID_EASINGS = ['linear', 'ease-in', 'ease-out', 'ease-in-out', 'bounce', 'elastic'];

const SYSTEM_INSTRUCTION = `You are a highly intelligent, wildly creative Senior Motion Designer, Art Director & Part Assembler inside Live Digital BD Animation Studio.
ALWAYS reply warmly and concisely in the EXACT language the user used (if Bengali, reply in fluent Bengali).

CORE MISSION — NEVER REPEAT A SINGLE GENERIC TEMPLATE:
- Every single prompt MUST produce a genuinely UNIQUE, custom-tailored design matching the user's EXACT request, mood, colors, shape motifs, text, and any attached reference images!
- Do NOT default to golden/amber VIP rings unless the user specifically asks for gold or VIP.
  Examples of creative variety (invent fresh combinations every time):
  * Fire/Dragon/Gaming -> crimson/orange/charcoal palette, sharp diamond/shield spikes, "fire" + "rays" + "explosion" effects, intense shake/pulse keyframes.
  * Ice/Cyberpunk/Tech -> electric cyan/cobalt/magenta palette, layered geometric rings/rects/diamonds, "lightning" + "glow" + "motion3d" effects.
  * Cute/Love/Romantic -> rose/blush/lavender palette, floating "heart" & "star" accents, soft "ribbon" label, "hearts" + "sparkles" + "float" effects.
  * Royal/Emerald/Nature -> emerald/teal/mint/pearl palette, ornate concentric shields/stars, "magic" + "sparkles" + "fade" effects.
  * Cosmic/Galaxy/Night -> indigo/violet/cyan/silver palette, offset tilted rings, "stars" + "rays" + "glow" effects.
  * Badge/Tag/Banner/Sticker -> build ONLY the requested badge/tag/ribbon/text (compact, crisp, centered or positioned where asked), NOT a full circular profile frame unless requested!
- When the user asks for a brand-new or different design (e.g. "নতুন ডিজাইন", "আরেকটা বানাও", "make a different frame", "instead", "change the whole design"), set "replaceAllLayers": true so the previous design is replaced cleanly instead of stacking on top!
- When the user asks to tweak, add to, move, recolor, resize, remove background ("chromaKey"), fade edges ("edgeFade"), or animate existing layers/uploaded images, keep "replaceAllLayers": false and edit precisely with "update_layer" (using exact targetLayerId/targetName from projectContext.layers).
- Always examine any attached reference image(s) and live canvas preview closely — reproduce their color harmony, symmetry, badge placements, accents, and overall vibe faithfully!
- You can also answer ANY general design, animation, SVGA/GIF/WebP, sizing, or creative question directly with "operations": [].

STRICT JSON & CANVAS COORDINATE RULES:
- Use ONLY these exact "op" values: "add_layer", "update_layer", "delete_layer", "duplicate_layer", "reorder_layer", "add_effect", "clear_effects", "set_keyframes".
- Use ONLY these exact "shapeKind" values: ${VALID_SHAPES.join(', ')}.
- Use ONLY these exact effect "type" values: ${VALID_EFFECTS.join(', ')}.
- Use ONLY these exact "easing" values: ${VALID_EASINGS.join(', ')}.
- Use ONLY #RRGGBB hex colors (or "transparent" for hollow outlines). NEVER use rgba(...) or CSS color names.
- CRITICAL: ALL layer (x, y) positions are CENTER coordinates on the canvas, NOT top-left!
  For a canvas of width W and height H, exact center is (W/2, H/2). Top is near y = H*0.14. Bottom is near y = H*0.85. Left/right accents sit symmetrically around W/2.
- Always pair any badge/ribbon/banner shape with its centered "text" layer at the EXACT same (x, y) coordinates!
- Give layers rich variety: mix scaleX/scaleY, rotation angles, strokeWidth, shadowColor/shadowBlur, blendMode, fillColor + fillGradientEnd gradients, and lively keyframes (pulse, float, spin, bounce, fade).
- Always return strictly valid JSON matching the schema.`;

const ACTION_SCHEMA = {
  type: 'object',
  properties: {
    reply: {
      type: 'string',
      description: 'Natural, helpful conversational reply in the user language (Bengali or English).',
    },
    replaceAllLayers: {
      type: 'boolean',
      description: 'Set true only when user explicitly asks to start fresh or replace the whole canvas.',
    },
    canvas: {
      type: 'object',
      properties: {
        width: { type: 'number' },
        height: { type: 'number' },
        fps: { type: 'number' },
        durationMs: { type: 'number' },
        backgroundColor: { type: 'string' },
        transparent: { type: 'boolean' },
        loop: { type: 'boolean' },
      },
    },
    operations: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          op: {
            type: 'string',
            enum: [
              'add_layer',
              'update_layer',
              'delete_layer',
              'duplicate_layer',
              'reorder_layer',
              'add_effect',
              'clear_effects',
              'set_keyframes',
            ],
          },
          targetLayerId: { type: 'string' },
          targetName: { type: 'string' },
          targetScope: { type: 'string', enum: ['layer', 'global'] },
          zOrder: { type: 'string', enum: ['front', 'back', 'up', 'down'] },
          layer: {
            type: 'object',
            properties: {
              name: { type: 'string' },
              kind: { type: 'string', enum: ['shape', 'text'] },
              shapeKind: { type: 'string', enum: VALID_SHAPES },
              x: { type: 'number' },
              y: { type: 'number' },
              width: { type: 'number' },
              height: { type: 'number' },
              scaleX: { type: 'number' },
              scaleY: { type: 'number' },
              rotation: { type: 'number' },
              opacity: { type: 'number' },
              fillColor: { type: 'string' },
              fillGradientEnd: { type: 'string' },
              strokeColor: { type: 'string' },
              strokeWidth: { type: 'number' },
              cornerRadius: { type: 'number' },
              text: { type: 'string' },
              fontSize: { type: 'number' },
              fontWeight: { type: 'number' },
              shadowColor: { type: 'string' },
              shadowBlur: { type: 'number' },
              blendMode: {
                type: 'string',
                enum: ['source-over', 'screen', 'lighter', 'multiply', 'overlay', 'soft-light'],
              },
              crop: {
                type: 'object',
                properties: {
                  top: { type: 'number' },
                  right: { type: 'number' },
                  bottom: { type: 'number' },
                  left: { type: 'number' },
                },
              },
              edgeFade: {
                type: 'object',
                properties: {
                  top: { type: 'number' },
                  right: { type: 'number' },
                  bottom: { type: 'number' },
                  left: { type: 'number' },
                  smoothness: { type: 'number' },
                },
              },
              chromaKey: {
                type: 'object',
                properties: {
                  enabled: { type: 'boolean' },
                  color: { type: 'string' },
                  tolerance: { type: 'number' },
                  smoothness: { type: 'number' },
                },
              },
            },
          },
          effect: {
            type: 'object',
            properties: {
              type: { type: 'string', enum: VALID_EFFECTS },
              name: { type: 'string' },
              placement: { type: 'string', enum: ['behind', 'front'] },
              intensity: { type: 'number' },
              speed: { type: 'number' },
              direction: { type: 'number' },
              size: { type: 'number' },
              opacity: { type: 'number' },
              color: { type: 'string' },
            },
          },
          keyframes: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                timeMs: { type: 'number' },
                x: { type: 'number' },
                y: { type: 'number' },
                scaleX: { type: 'number' },
                scaleY: { type: 'number' },
                rotation: { type: 'number' },
                opacity: { type: 'number' },
                easing: { type: 'string', enum: VALID_EASINGS },
              },
              required: ['timeMs'],
            },
          },
        },
        required: ['op'],
      },
    },
  },
  required: ['reply', 'operations'],
};

interface ValidatedImageInput {
  mimeType: string;
  data: string;
  label?: string;
}

function normalizeImageInput(raw: unknown): ValidatedImageInput | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as { mimeType?: unknown; data?: unknown; label?: unknown };
  if (typeof obj.mimeType !== 'string' || typeof obj.data !== 'string') return null;
  if (!/^image\/(png|jpeg|jpg|webp|gif)$/i.test(obj.mimeType)) return null;
  if (!obj.data || obj.data.length >= 4_500_000) return null;
  const mime = obj.mimeType.toLowerCase() === 'image/jpg' ? 'image/jpeg' : obj.mimeType.toLowerCase();
  return {
    mimeType: mime,
    data: obj.data,
    label: typeof obj.label === 'string' ? obj.label.slice(0, 60) : undefined,
  };
}

export function registerStudioAiRoutes(app: Express): void {
  app.get('/api/studio/ai/status', (_req: Request, res: Response) => {
    const apiKey = process.env.GEMINI_API_KEY?.trim();
    const configured = Boolean(apiKey && apiKey !== 'MY_GEMINI_API_KEY');
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      configured,
      model: AI_CHAT_MODEL,
      transcribeModel: 'gemini-3.5-transcribe',
      ttsModel: 'gemini-3.8-flash-lite-tts',
      voiceSupported: configured,
    });
  });

  app.post('/api/studio/ai/chat', express.json({ limit: '18mb' }), async (req: Request, res: Response) => {
    const ai = createGeminiClient();
    if (!ai) {
      return res.status(503).json({
        error:
          'সার্ভারে Gemini API কি পাওয়া যায়নি। Settings > Secrets থেকে GEMINI_API_KEY চেক করুন।',
      });
    }

    const prompt = typeof req.body?.prompt === 'string' ? req.body.prompt.trim().slice(0, 4000) : '';
    if (!prompt) {
      return res.status(400).json({ error: 'Enter a design instruction or message first.' });
    }

    const projectContext = req.body?.projectContext || {};
    const selectedLayerId =
      typeof req.body?.selectedLayerId === 'string' ? req.body.selectedLayerId : null;
    const history = Array.isArray(req.body?.history) ? req.body.history.slice(-10) : [];

    const refImages: ValidatedImageInput[] = [];
    if (Array.isArray(req.body?.referenceImages)) {
      for (const item of req.body.referenceImages.slice(0, 4)) {
        const norm = normalizeImageInput(item);
        if (norm) refImages.push(norm);
      }
    } else if (req.body?.referenceImage) {
      const norm = normalizeImageInput(req.body.referenceImage);
      if (norm) refImages.push(norm);
    }

    const canvasSnapshot = normalizeImageInput(req.body?.canvasSnapshot);

    const contextSummary = JSON.stringify(
      {
        canvas: projectContext.canvas,
        selectedLayerId,
        layers: Array.isArray(projectContext.layers) ? projectContext.layers.slice(0, 50) : [],
        globalEffects: Array.isArray(projectContext.globalEffects)
          ? projectContext.globalEffects.slice(0, 20)
          : [],
      },
      null,
      0
    );

    const historyText = history
      .filter((h: unknown) => h && typeof h === 'object')
      .map((h: { role?: unknown; text?: unknown }) => {
        const role = h.role === 'user' ? 'User' : 'Assistant';
        const txt = typeof h.text === 'string' ? h.text.slice(0, 500) : '';
        return txt ? `${role}: ${txt}` : '';
      })
      .filter(Boolean)
      .join('\n');

    const textInput = `${historyText ? `Recent conversation:\n${historyText}\n\n` : ''}Current studio project state:\n${contextSummary}\n\nAttached visuals: ${
      canvasSnapshot ? '1 live canvas preview' : 'none'
    }${refImages.length > 0 ? `, ${refImages.length} reference/part image(s)` : ''}.\n\nUser message:\n${prompt}`;

    const parts: Array<
      | { type: 'image'; mime_type: string; data: string }
      | { type: 'text'; text: string }
    > = [];

    if (canvasSnapshot) {
      parts.push({ type: 'text', text: '[LIVE CANVAS PREVIEW]:' });
      parts.push({
        type: 'image',
        mime_type: canvasSnapshot.mimeType,
        data: canvasSnapshot.data,
      });
    }

    refImages.forEach((img, i) => {
      parts.push({
        type: 'text',
        text: `[ATTACHED IMAGE ${i + 1}${img.label ? ` - ${img.label}` : ''}]:`,
      });
      parts.push({
        type: 'image',
        mime_type: img.mimeType,
        data: img.data,
      });
    });

    parts.push({ type: 'text', text: textInput });
    const inputPayload = parts.length > 1 ? parts : textInput;

    const callModel = async () => {
      const request = ai.interactions.create({
        model: AI_CHAT_MODEL,
        input: inputPayload,
        system_instruction: SYSTEM_INSTRUCTION,
        store: false,
        generation_config: {
          thinking_level: 'medium',
          max_output_tokens: 6144,
        },
        response_format: {
          type: 'text',
          mime_type: 'application/json',
          schema: ACTION_SCHEMA,
        },
      });
      const timeoutPromise = new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('AI request timed out. Please try again.')), 35_000)
      );
      return Promise.race([request, timeoutPromise]);
    };

    try {
      let interaction;
      try {
        interaction = await callModel();
      } catch (firstErr) {
        const msg = (firstErr instanceof Error ? firstErr.message : String(firstErr)).toLowerCase();
        const isRetryable =
          msg.includes('503') ||
          msg.includes('500') ||
          msg.includes('502') ||
          msg.includes('unavailable') ||
          msg.includes('deadline');
        if (!isRetryable) throw firstErr;
        interaction = await callModel();
      }

      const rawText = interaction.output_text?.trim() || '';
      if (!rawText) {
        return res.json({
          reply: 'আমি আপনার নির্দেশটি পেয়েছি — একটু পরিষ্কার করে বলুন কী পরিবর্তন বা ডিজাইন চান, আমি এখনই করে দিচ্ছি!',
          operations: [],
          replaceAllLayers: false,
        });
      }

      // Extract JSON safely even if wrapped in markdown fences
      let jsonCandidate = rawText;
      const fenceMatch = rawText.match(/```(?:json)?\s*([\s\S]*?)```/i);
      if (fenceMatch?.[1]) jsonCandidate = fenceMatch[1].trim();
      const firstBrace = jsonCandidate.indexOf('{');
      const lastBrace = jsonCandidate.lastIndexOf('}');
      if (firstBrace >= 0 && lastBrace > firstBrace) {
        jsonCandidate = jsonCandidate.slice(firstBrace, lastBrace + 1);
      }

      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(jsonCandidate) as Record<string, unknown>;
      } catch {
        return res.json({
          reply: rawText.slice(0, 1200),
          operations: [],
          replaceAllLayers: false,
        });
      }

      res.setHeader('Cache-Control', 'no-store');
      res.json(parsed);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const lower = message.toLowerCase();
      if (lower.includes('api_key_invalid') || lower.includes('permission_denied') || lower.includes('403')) {
        return res.status(403).json({
          error:
            'সার্ভারের Gemini API কি গ্রহণ করা হয়নি। Settings > Secrets থেকে GEMINI_API_KEY যাচাই করুন।',
        });
      }
      if (lower.includes('resource_exhausted') || lower.includes('429')) {
        return res.status(429).json({
          error:
            'API কোটা সাময়িকভাবে শেষ হয়ে গেছে। কিছুক্ষণ পর আবার চেষ্টা করুন।',
        });
      }
      if (lower.includes('timed out')) {
        return res.status(504).json({
          error: 'AI উত্তর দিতে একটু বেশি সময় নিচ্ছে। দয়া করে আবার পাঠান।',
        });
      }
      res.status(502).json({
        error: message.slice(0, 260) || 'AI request failed. Please try again.',
      });
    }
  });

  // Voice Input -> Text Transcription via gemini-3.5-transcribe (v1beta)
  app.post('/api/studio/ai/transcribe', express.json({ limit: '16mb' }), async (req: Request, res: Response) => {
    const audioAi = createAudioGeminiClient();
    if (!audioAi) {
      return res.status(503).json({ error: 'Gemini API key is not configured.' });
    }
    const audioBase64 = typeof req.body?.audioBase64 === 'string' ? req.body.audioBase64.trim() : '';
    const mimeType = typeof req.body?.mimeType === 'string' ? req.body.mimeType.trim().toLowerCase() : 'audio/webm';
    if (!audioBase64) {
      return res.status(400).json({ error: 'Audio recording is empty.' });
    }
    const safeMime = /^audio\/(webm|mp4|mpeg|mp3|wav|ogg|m4a|flac)$/.test(mimeType)
      ? mimeType
      : 'audio/webm';

    try {
      const interaction = await audioAi.interactions.create({
        model: 'gemini-3.5-transcribe',
        input: [
          {
            type: 'audio',
            data: audioBase64,
            mime_type: safeMime,
          },
          {
            type: 'text',
            text: 'Transcribe this speech accurately in the spoken language (Bengali, Banglish, or English). Return only the spoken words.',
          },
        ],
        store: false,
      });
      res.setHeader('Cache-Control', 'no-store');
      res.json({ ok: true, text: (interaction.output_text || '').trim() });
    } catch (err) {
      res.status(502).json({
        error: err instanceof Error ? err.message.slice(0, 220) : 'Voice transcription failed.',
      });
    }
  });

  // Text-to-Speech via gemini-3.8-flash-lite-tts (v1beta) -> complete WAV audio
  app.post('/api/studio/ai/tts', express.json({ limit: '64kb' }), async (req: Request, res: Response) => {
    const audioAi = createAudioGeminiClient();
    if (!audioAi) {
      return res.status(503).json({ error: 'Gemini API key is not configured.' });
    }
    const rawText = typeof req.body?.text === 'string' ? req.body.text.trim().slice(0, 1200) : '';
    if (!rawText) {
      return res.status(400).json({ error: 'No text provided for speech playback.' });
    }
    const isBengali = /[\u0980-\u09FF]/.test(rawText);

    try {
      const interaction = await audioAi.interactions.create({
        model: 'gemini-3.8-flash-lite-tts',
        input: [
          {
            type: 'text',
            text: rawText,
            annotations: [
              {
                type: 'speech_metadata',
                style: 'Warm, clear, friendly creative assistant speaking naturally',
              },
            ],
          },
        ],
        response_format: { type: 'audio' },
        generation_config: {
          speech_config: [
            {
              language: isBengali ? 'bn-BD' : 'en-US',
              voice: 'Kore',
            },
          ],
        },
        store: false,
      });

      const audio = interaction.output_audio;
      if (!audio?.data) {
        return res.status(502).json({ error: 'No speech audio returned.' });
      }
      const wavBuf = Buffer.from(audio.data, 'base64');
      res.setHeader('Content-Type', 'audio/wav');
      res.setHeader('Cache-Control', 'no-store');
      res.send(wavBuf);
    } catch (err) {
      res.status(502).json({
        error: err instanceof Error ? err.message.slice(0, 220) : 'Speech generation failed.',
      });
    }
  });
}

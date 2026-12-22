import { logger } from '../utils/logger.js';

const DEFAULT_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';

export const DEFAULT_CHAT_MODELS = [
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
  'gemini-3.8-flash',
  'gemini-3.6-flash',
  'gemini-3-flash-preview',
  'gemini-2.5-flash-lite',
  'gemini-2.5-flash',
  'gemma-4-31b-it',
  'gemma-4-26b-a4b-it',
];

export const DEFAULT_DOCUMENT_MODELS = [
  'gemini-3.8-flash',
  'gemini-3.6-flash',
  'gemini-3-flash-preview',
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
  'gemini-2.5-flash',
  'gemini-2.5-flash-lite',
];

function isGemmaModel(modelId = '') {
  return modelId.toLowerCase().startsWith('gemma-');
}

function classifyFailure(status, bodyText = '', isTimeout = false) {
  if (isTimeout) {
    return { kind: 'TIMEOUT', cooldownMs: 90_000, retryable: true };
  }

  const lower = String(bodyText || '').toLowerCase();

  if (status === 429) {
    const looksDaily =
      lower.includes('perday') ||
      lower.includes('per_day') ||
      lower.includes('daily') ||
      lower.includes('rpd') ||
      lower.includes('requestsperday') ||
      lower.includes('quota exceeded for metric') && lower.includes('day');
    return {
      kind: looksDaily ? 'QUOTA_DAILY' : 'RATE_LIMIT_RPM',
      cooldownMs: looksDaily ? 30 * 60_000 : 65_000,
      retryable: true,
    };
  }

  if (status === 500 || status === 502 || status === 503 || status === 504 || status === 529) {
    return { kind: `SERVER_${status}`, cooldownMs: 2 * 60_000, retryable: true };
  }

  if (status === 404) {
    return { kind: 'NOT_FOUND', cooldownMs: 60 * 60_000, retryable: true };
  }

  if (status === 403 && lower.includes('quota')) {
    return { kind: 'QUOTA_FORBIDDEN', cooldownMs: 30 * 60_000, retryable: true };
  }

  if (status === 400) {
    // Beberapa model tidak mendukung fitur tertentu (mis. PDF multimodal / JSON schema pada Gemma)
    const unsupportedFeature =
      lower.includes('not supported') ||
      lower.includes('developer instruction') ||
      lower.includes('json mode') ||
      lower.includes('mime');
    return {
      kind: unsupportedFeature ? 'UNSUPPORTED_FEATURE' : 'BAD_REQUEST',
      cooldownMs: unsupportedFeature ? 10 * 60_000 : 15_000,
      retryable: true,
    };
  }

  if (status === 401 || status === 403) {
    return { kind: 'AUTH_ERROR', cooldownMs: 0, retryable: false };
  }

  return { kind: `HTTP_${status || 'NET'}`, cooldownMs: 60_000, retryable: true };
}

function extractTextFromResponse(data) {
  const candidates = data?.candidates || [];
  for (const cand of candidates) {
    const parts = cand?.content?.parts || [];
    const textParts = parts
      .filter((p) => typeof p?.text === 'string' && !p?.thought)
      .map((p) => p.text);
    const joined = textParts.join('').trim();
    if (joined) return joined;
  }
  return '';
}

function buildRequestBody({
  modelId,
  systemInstruction,
  contents,
  temperature = 0.4,
  maxOutputTokens = 2048,
  responseMimeType = null,
}) {
  const gemma = isGemmaModel(modelId);
  const normalizedContents = contents.map((c) => ({
    role: c.role || 'user',
    parts: Array.isArray(c.parts) ? c.parts.map((p) => ({ ...p })) : [{ text: String(c.parts || '') }],
  }));

  const body = {
    contents: normalizedContents,
    generationConfig: {
      temperature,
      maxOutputTokens,
    },
  };

  if (responseMimeType && !gemma) {
    body.generationConfig.responseMimeType = responseMimeType;
  }

  if (systemInstruction) {
    if (gemma) {
      // Model Gemma di Gemini API tidak selalu mendukung field systemInstruction -> sisipkan di awal pesan user
      const sysBlock = `[INSTRUKSI SISTEM]\n${systemInstruction}\n[/INSTRUKSI SISTEM]\n\n`;
      if (normalizedContents.length > 0 && normalizedContents[0].role === 'user') {
        normalizedContents[0].parts.unshift({ text: sysBlock });
      } else {
        normalizedContents.unshift({ role: 'user', parts: [{ text: sysBlock }] });
      }
    } else {
      body.systemInstruction = {
        parts: [{ text: systemInstruction }],
      };
    }
  }

  return body;
}

export class GeminiRouter {
  constructor(options = {}) {
    this.apiKey = options.apiKey || process.env.GEMINI_API_KEY || '';
    this.baseUrl = (options.baseUrl || DEFAULT_BASE_URL).replace(/\/$/, '');
    this.chatModels =
      Array.isArray(options.chatModels) && options.chatModels.length > 0
        ? options.chatModels
        : DEFAULT_CHAT_MODELS;
    this.documentModels =
      Array.isArray(options.documentModels) && options.documentModels.length > 0
        ? options.documentModels
        : DEFAULT_DOCUMENT_MODELS;
    this.chatTimeoutMs = options.chatTimeoutMs ?? 15_000;
    this.documentTimeoutMs = options.documentTimeoutMs ?? 60_000;
    this.cooldownOverrides = options.cooldownMs || {};
    this.fetchImpl = options.fetchImpl || globalThis.fetch;

    // Map<modelId, { until: number, reason: string, failures: number, lastError: string }>
    this.cooldowns = new Map();
    this.stats = new Map(); // Map<modelId, { ok: number, fail: number, lastLatencyMs: number }>
  }

  isConfigured() {
    return Boolean(this.apiKey && this.apiKey !== 'your_gemini_api_key_here');
  }

  getCooldown(modelId) {
    const entry = this.cooldowns.get(modelId);
    if (!entry) return null;
    if (Date.now() >= entry.until) {
      this.cooldowns.delete(modelId);
      return null;
    }
    return entry;
  }

  markCooldown(modelId, reason, cooldownMs, lastError = '') {
    const finalMs = this.cooldownOverrides[reason] ?? cooldownMs;
    const prev = this.cooldowns.get(modelId);
    const failures = (prev?.failures || 0) + 1;
    if (finalMs > 0) {
      this.cooldowns.set(modelId, {
        until: Date.now() + finalMs,
        reason,
        failures,
        lastError: String(lastError || '').slice(0, 200),
      });
    }
    const st = this.stats.get(modelId) || { ok: 0, fail: 0, lastLatencyMs: 0 };
    st.fail += 1;
    this.stats.set(modelId, st);
  }

  markSuccess(modelId, latencyMs) {
    this.cooldowns.delete(modelId);
    const st = this.stats.get(modelId) || { ok: 0, fail: 0, lastLatencyMs: 0 };
    st.ok += 1;
    st.lastLatencyMs = latencyMs;
    this.stats.set(modelId, st);
  }

  getStatusSummary() {
    const allModels = Array.from(new Set([...this.chatModels, ...this.documentModels]));
    return allModels.map((modelId) => {
      const cd = this.getCooldown(modelId);
      const st = this.stats.get(modelId) || { ok: 0, fail: 0, lastLatencyMs: 0 };
      return {
        modelId,
        available: !cd,
        cooldownRemainingSec: cd ? Math.ceil((cd.until - Date.now()) / 1000) : 0,
        cooldownReason: cd?.reason || null,
        ok: st.ok,
        fail: st.fail,
        lastLatencyMs: st.lastLatencyMs,
      };
    });
  }

  async generate({
    task = 'chat',
    systemInstruction = '',
    contents = [],
    prompt = '',
    temperature = 0.4,
    maxOutputTokens = 2048,
    responseMimeType = null,
    timeoutMs = null,
    modelsOverride = null,
  }) {
    if (!this.isConfigured()) {
      throw new Error('GEMINI_API_KEY belum diatur di file .env.');
    }

    const baseList =
      modelsOverride ||
      (task === 'document' ? this.documentModels : this.chatModels);

    const hasBinaryPart = contents.some((c) =>
      (c.parts || []).some((p) => Boolean(p?.inlineData || p?.fileData))
    );

    const candidateModels = baseList.filter((m) => !(hasBinaryPart && isGemmaModel(m)));
    if (candidateModels.length === 0) {
      throw new Error('Tidak ada model kandidat yang tersedia untuk tugas ini.');
    }

    const normalizedContents =
      contents.length > 0
        ? contents
        : [{ role: 'user', parts: [{ text: String(prompt || '') }] }];

    const effectiveTimeout =
      timeoutMs ?? (task === 'document' ? this.documentTimeoutMs : this.chatTimeoutMs);

    // Urutkan: model yang tidak sedang cooldown dicoba dulu; jika semua sedang cooldown,
    // coba yang sisa cooldown-nya paling sedikit sebagai usaha terakhir.
    const ready = [];
    const cooling = [];
    for (const m of candidateModels) {
      const cd = this.getCooldown(m);
      if (!cd) ready.push(m);
      else cooling.push({ m, until: cd.until });
    }
    cooling.sort((a, b) => a.until - b.until);
    const attemptOrder = ready.length > 0 ? ready : cooling.map((c) => c.m);

    const errors = [];

    for (const modelId of attemptOrder) {
      const started = Date.now();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), effectiveTimeout);

      try {
        const url = `${this.baseUrl}/models/${encodeURIComponent(modelId)}:generateContent`;
        const body = buildRequestBody({
          modelId,
          systemInstruction,
          contents: normalizedContents,
          temperature,
          maxOutputTokens,
          responseMimeType,
        });

        const res = await this.fetchImpl(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': this.apiKey,
          },
          body: JSON.stringify(body),
          signal: controller.signal,
        });

        const latencyMs = Date.now() - started;
        const rawText = await res.text();

        if (!res.ok) {
          const info = classifyFailure(res.status, rawText, false);
          this.markCooldown(modelId, info.kind, info.cooldownMs, rawText);
          errors.push(`${modelId}: ${info.kind} (${res.status})`);
          logger.warn(`Model AI gagal, beralih ke fallback berikutnya`, {
            modelId,
            kind: info.kind,
            status: res.status,
            latencyMs,
          });
          if (!info.retryable) {
            throw new Error(`Autentikasi API Gemini gagal (${res.status}): ${rawText.slice(0, 200)}`);
          }
          continue;
        }

        let parsed;
        try {
          parsed = JSON.parse(rawText);
        } catch {
          this.markCooldown(modelId, 'INVALID_JSON', 60_000, rawText);
          errors.push(`${modelId}: INVALID_JSON`);
          continue;
        }

        const text = extractTextFromResponse(parsed);
        if (!text) {
          const finishReason = parsed?.candidates?.[0]?.finishReason || 'EMPTY';
          this.markCooldown(modelId, `EMPTY_${finishReason}`, 30_000, rawText);
          errors.push(`${modelId}: EMPTY (${finishReason})`);
          logger.warn(`Model AI mengembalikan teks kosong, mencoba model berikutnya`, {
            modelId,
            finishReason,
          });
          continue;
        }

        this.markSuccess(modelId, latencyMs);
        return {
          text,
          modelId,
          latencyMs,
          usage: parsed.usageMetadata || null,
          attemptedCount: errors.length + 1,
        };
      } catch (err) {
        const latencyMs = Date.now() - started;
        const isTimeout = err?.name === 'AbortError' || String(err?.message || '').includes('aborted');
        if (String(err?.message || '').startsWith('Autentikasi API Gemini gagal')) {
          throw err;
        }
        const info = classifyFailure(0, err?.message || '', isTimeout);
        this.markCooldown(modelId, info.kind, info.cooldownMs, err?.message || '');
        errors.push(`${modelId}: ${info.kind} (${latencyMs}ms)`);
        logger.warn(`Model AI ${isTimeout ? 'timeout/lambat' : 'network error'}, beralih model`, {
          modelId,
          kind: info.kind,
          latencyMs,
          err: err?.message || String(err),
        });
      } finally {
        clearTimeout(timer);
      }
    }

    throw new Error(`Semua model AI gagal/sedang limit: ${errors.join(' | ')}`);
  }
}

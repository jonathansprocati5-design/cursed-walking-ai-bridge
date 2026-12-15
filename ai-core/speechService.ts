import {
  StreamingPcmUpsampler,
  parseSampleRateFromMime,
  stripWavHeader,
  upsampleTo48kStereo,
} from './audioUtils.js';
import { assertGeminiConfig, normalizeGeminiModelName } from './config.js';
import { GeminiRequestError, resolveFastThinkingConfig } from './geminiClient.js';
import type { AppConfig, SpeechStreamStats, SpeechSynthesisResult } from './types.js';

interface GeminiAudioPart {
  text?: string;
  thought?: boolean;
  inlineData?: {
    mimeType?: string;
    data?: string;
  };
}

interface GeminiAudioResponse {
  candidates?: Array<{
    finishReason?: string;
    content?: {
      parts?: GeminiAudioPart[];
    };
  }>;
}

const TTS_FALLBACK_ORDER = [
  'gemini-3.8-flash-lite-tts',
  'gemini-3.8-flash-tts',
  'gemini-2.5-flash-preview-tts',
];

function sanitizeTextForTts(text: string): string {
  return String(text || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/[*_`#>]/g, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 900);
}

export class SpeechService {
  private readonly config: AppConfig;
  private activeTtsModel: string;

  constructor(config: AppConfig) {
    this.config = config;
    this.activeTtsModel = normalizeGeminiModelName(config.geminiTtsModel, 'gemini-3.8-flash-lite-tts');
  }

  private getCandidateTtsModels(): string[] {
    const ordered = [this.activeTtsModel, this.config.geminiTtsModel, ...TTS_FALLBACK_ORDER]
      .map((m) => normalizeGeminiModelName(m, ''))
      .filter(Boolean);
    return [...new Set(ordered)];
  }

  async transcribeAudio(wav16kBuffer: Buffer, wakeWords: string[] = []): Promise<string> {
    assertGeminiConfig(this.config);

    const endpoint = `${this.config.geminiApiBaseUrl}/models/${encodeURIComponent(normalizeGeminiModelName(this.config.geminiSttModel, ''))}:generateContent`;

    const hintLine =
      wakeWords.length > 0
        ? ` Palavras-chave comuns na call: ${wakeWords.join(', ')}.`
        : '';

    const generationConfig: Record<string, unknown> = {
      maxOutputTokens: 160,
    };
    if (/^gemini-2\./i.test(normalizeGeminiModelName(this.config.geminiSttModel, ''))) {
      generationConfig.temperature = 0.1;
    }
    const thinkingConfig = resolveFastThinkingConfig(this.config.geminiSttModel);
    if (thinkingConfig) {
      generationConfig.thinkingConfig = thinkingConfig;
    }

    const payload = {
      contents: [
        {
          role: 'user',
          parts: [
            {
              text:
                'Transcreva fielmente em portugues (ou no idioma falado) apenas o que o jogador disse neste audio. ' +
                'Nao explique nem responda a pergunta, apenas transcreva.' +
                hintLine +
                ' Se houver apenas ruido, respiracao, teclado ou silencio, responda exatamente: VAZIO',
            },
            {
              inlineData: {
                mimeType: 'audio/wav',
                data: wav16kBuffer.toString('base64'),
              },
            },
          ],
        },
      ],
      generationConfig,
    };

    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': this.config.geminiApiKey,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(12_000),
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      const retryable = res.status === 408 || res.status === 429 || res.status >= 500;
      throw new GeminiRequestError(
        `Gemini STT HTTP ${res.status}: ${errText.slice(0, 240)}`,
        retryable
      );
    }

    const data = (await res.json()) as GeminiAudioResponse;
    const candidate = data.candidates?.[0];
    const parts = candidate?.content?.parts || [];
    const transcript = parts
      .filter((p) => typeof p.text === 'string' && !p.thought)
      .map((p) => p.text)
      .join(' ')
      .trim();

    if (!transcript && candidate?.finishReason === 'MAX_TOKENS') {
      console.warn('[SpeechService] STT atingiu MAX_TOKENS sem texto util.');
    }

    if (!transcript || /^v\s*a\s*z\s*i\s*o\.?$/i.test(transcript)) {
      return '';
    }
    return transcript;
  }

  /**
   * Sintese TTS em streaming SSE em tempo real (:streamGenerateContent?alt=sse),
   * emitindo chunks PCM 48kHz stereo imediatamente conforme chegam da API.
   */
  async streamSpeech(
    text: string,
    options: {
      voice?: string;
      signal?: AbortSignal;
      onPcm48kChunk: (chunk: Buffer) => void;
    }
  ): Promise<SpeechStreamStats> {
    assertGeminiConfig(this.config);

    const cleanText = sanitizeTextForTts(text);
    if (!cleanText) {
      throw new Error('Texto vazio para sintese TTS.');
    }

    const voice = (options.voice || this.config.geminiTtsVoice || 'Kore').trim();

    if (!this.config.ttsStreaming) {
      const t0 = Date.now();
      const synth = await this.synthesizeSpeech(cleanText, { voice });
      if (synth.pcm48kStereo.length > 0) {
        options.onPcm48kChunk(synth.pcm48kStereo);
      }
      const totalMs = Date.now() - t0;
      return {
        model: synth.model,
        voice: synth.voice,
        streamed: false,
        firstChunkMs: totalMs,
        totalMs,
        totalPcmBytes: synth.pcm48kStereo.length,
      };
    }

    const candidates = this.getCandidateTtsModels();
    let lastError: Error | null = null;

    for (let i = 0; i < candidates.length; i++) {
      const model = candidates[i];
      try {
        const stats = await this.callStreamTtsModel(
          model,
          cleanText,
          voice,
          options.signal,
          options.onPcm48kChunk
        );
        if (model !== this.activeTtsModel) {
          this.activeTtsModel = model;
        }
        return stats;
      } catch (err) {
        if (options.signal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
          throw err;
        }
        const errorObj = err instanceof Error ? err : new Error(String(err));
        lastError = errorObj;

        if ((errorObj as Error & { emittedAudio?: boolean }).emittedAudio) {
          throw errorObj;
        }

        const allowModelFallback =
          /HTTP (?:400|403|404|429|5\d\d)|nao retornou dados de audio|ReadableStream/i.test(
            errorObj.message
          );
        if (!allowModelFallback) {
          throw errorObj;
        }

        if (i + 1 < candidates.length) {
          console.warn(
            `[SpeechService] Streaming TTS em '${model}' falhou (${errorObj.message}). Tentando '${candidates[i + 1]}'...`
          );
        }
      }
    }

    // Fallback final para sintese unaria caso SSE nao esteja disponivel no proxy/endpoint
    console.warn(
      `[SpeechService] Streaming TTS indisponivel (${lastError?.message}). Usando modo unario...`
    );
    const t0 = Date.now();
    const synth = await this.synthesizeSpeech(cleanText, { voice });
    if (synth.pcm48kStereo.length > 0) {
      options.onPcm48kChunk(synth.pcm48kStereo);
    }
    const totalMs = Date.now() - t0;
    return {
      model: synth.model,
      voice: synth.voice,
      streamed: false,
      firstChunkMs: totalMs,
      totalMs,
      totalPcmBytes: synth.pcm48kStereo.length,
    };
  }

  private async callStreamTtsModel(
    model: string,
    cleanText: string,
    voice: string,
    externalSignal: AbortSignal | undefined,
    onPcm48kChunk: (chunk: Buffer) => void
  ): Promise<SpeechStreamStats> {
    const t0 = Date.now();
    const endpoint = `${this.config.geminiApiBaseUrl}/models/${encodeURIComponent(
      model
    )}:streamGenerateContent?alt=sse`;

    const timeoutSignal = AbortSignal.timeout(18_000);
    const signal = externalSignal
      ? AbortSignal.any([externalSignal, timeoutSignal])
      : timeoutSignal;

    const payload = {
      contents: [
        {
          role: 'user',
          parts: [{ text: cleanText }],
        },
      ],
      generationConfig: {
        responseModalities: ['AUDIO'],
        speechConfig: {
          voiceConfig: {
            prebuiltVoiceConfig: {
              voiceName: voice,
            },
          },
        },
      },
    };

    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
        'x-goog-api-key': this.config.geminiApiKey,
      },
      body: JSON.stringify(payload),
      signal,
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`Gemini TTS stream (${model}) HTTP ${res.status}: ${errText.slice(0, 240)}`);
    }

    if (!res.body || typeof res.body.getReader !== 'function') {
      throw new Error(`Gemini TTS stream (${model}) sem ReadableStream na resposta.`);
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder('utf-8');
    const upsampler = new StreamingPcmUpsampler(24000, 1);

    let lineBuffer = '';
    let firstChunkMs = -1;
    let totalPcmBytes = 0;
    let firstAudioChunk = true;

    const emitRawPcm = (pcm48k: Buffer) => {
      if (pcm48k.length === 0) return;
      if (firstChunkMs === -1) {
        firstChunkMs = Date.now() - t0;
      }
      totalPcmBytes += pcm48k.length;
      onPcm48kChunk(pcm48k);
    };

    const handleJsonEvent = (jsonStr: string) => {
      if (!jsonStr || jsonStr === '[DONE]') return;
      let parsed: GeminiAudioResponse;
      try {
        parsed = JSON.parse(jsonStr) as GeminiAudioResponse;
      } catch {
        return;
      }

      const candidates = parsed.candidates || [];
      for (const cand of candidates) {
        const parts = cand.content?.parts || [];
        for (const part of parts) {
          const inline = part.inlineData;
          if (!inline?.data) continue;

          const rawBytes = Buffer.from(inline.data, 'base64');
          if (rawBytes.length === 0) continue;

          let pcmChunk: Buffer = rawBytes;
          if (firstAudioChunk) {
            firstAudioChunk = false;
            const mimeRate = parseSampleRateFromMime(inline.mimeType || '', 24000);
            const stripped = stripWavHeader(rawBytes, mimeRate, 1);
            pcmChunk = stripped.pcmData;
            upsampler.configure(stripped.sampleRate, stripped.channels);
          }

          if (pcmChunk.length > 0) {
            const pcm48k = upsampler.push(pcmChunk);
            emitRawPcm(pcm48k);
          }
        }
      }
    };

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        lineBuffer += decoder.decode(value, { stream: true });

        let newlineIdx: number;
        while ((newlineIdx = lineBuffer.indexOf('\n')) !== -1) {
          const line = lineBuffer.slice(0, newlineIdx).trim();
          lineBuffer = lineBuffer.slice(newlineIdx + 1);
          if (line.startsWith('data:')) {
            handleJsonEvent(line.slice(5).trim());
          }
        }
      }

      const trailing = (lineBuffer + decoder.decode()).trim();
      if (trailing.startsWith('data:')) {
        handleJsonEvent(trailing.slice(5).trim());
      }

      const tail = upsampler.flush();
      emitRawPcm(tail);
    } catch (err) {
      const errorObj = (err instanceof Error ? err : new Error(String(err))) as Error & {
        emittedAudio?: boolean;
      };
      if (totalPcmBytes > 0) {
        errorObj.emittedAudio = true;
      }
      throw errorObj;
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // ignore
      }
    }

    if (totalPcmBytes === 0) {
      throw new Error(`Gemini TTS stream (${model}) nao retornou dados de audio.`);
    }

    return {
      model,
      voice,
      streamed: true,
      firstChunkMs: firstChunkMs === -1 ? Date.now() - t0 : firstChunkMs,
      totalMs: Date.now() - t0,
      totalPcmBytes,
    };
  }

  async synthesizeSpeech(
    text: string,
    options?: { voice?: string }
  ): Promise<SpeechSynthesisResult> {
    assertGeminiConfig(this.config);

    const cleanText = sanitizeTextForTts(text);
    if (!cleanText) {
      throw new Error('Texto vazio para sintese TTS.');
    }

    const voice = (options?.voice || this.config.geminiTtsVoice || 'Kore').trim();
    const candidateModels = this.getCandidateTtsModels();
    let lastError: Error | null = null;

    for (const model of candidateModels) {
      try {
        const endpoint = `${this.config.geminiApiBaseUrl}/models/${encodeURIComponent(
          model
        )}:generateContent`;

        const payload = {
          contents: [
            {
              role: 'user',
              parts: [{ text: cleanText }],
            },
          ],
          generationConfig: {
            responseModalities: ['AUDIO'],
            speechConfig: {
              voiceConfig: {
                prebuiltVoiceConfig: {
                  voiceName: voice,
                },
              },
            },
          },
        };

        const res = await fetch(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': this.config.geminiApiKey,
          },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(15_000),
        });

        if (!res.ok) {
          const errText = await res.text().catch(() => '');
          throw new Error(`Gemini TTS (${model}) HTTP ${res.status}: ${errText.slice(0, 240)}`);
        }

        const data = (await res.json()) as GeminiAudioResponse;
        const parts = data.candidates?.[0]?.content?.parts || [];
        const audioPart = parts.find((p) => p.inlineData?.data);

        if (!audioPart?.inlineData?.data) {
          throw new Error(`Modelo TTS ${model} nao retornou faixa de audio.`);
        }

        const rawBytes = Buffer.from(audioPart.inlineData.data, 'base64');
        const mimeType = audioPart.inlineData.mimeType || 'audio/L16;rate=24000';
        const mimeRate = parseSampleRateFromMime(mimeType, 24000);
        const { pcmData, sampleRate, channels } = stripWavHeader(rawBytes, mimeRate, 1);
        const pcm48kStereo = upsampleTo48kStereo(pcmData, sampleRate, channels);
        const durationMs = Math.round((pcm48kStereo.length / (48000 * 4)) * 1000);

        if (model !== this.activeTtsModel) {
          this.activeTtsModel = model;
        }

        return {
          pcm48kStereo,
          model,
          voice,
          durationMs,
        };
      } catch (err) {
        lastError = err instanceof Error ? err : new Error(String(err));
      }
    }

    throw lastError || new Error('Falha ao sintetizar audio TTS.');
  }
}

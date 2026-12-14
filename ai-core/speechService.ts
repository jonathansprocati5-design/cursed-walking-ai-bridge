import {
  parseSampleRateFromMime,
  stripWavHeader,
  upsampleTo48kStereo,
} from './audioUtils.js';
import { assertGeminiConfig } from './config.js';
import type { AppConfig, SpeechSynthesisResult } from './types.js';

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
    content?: {
      parts?: GeminiAudioPart[];
    };
  }>;
}

const FALLBACK_TTS_MODEL = 'gemini-2.5-flash-preview-tts';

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

  constructor(config: AppConfig) {
    this.config = config;
  }

  async transcribeAudio(wav16kBuffer: Buffer, wakeWords: string[] = []): Promise<string> {
    assertGeminiConfig(this.config);

    const endpoint = `${this.config.geminiApiBaseUrl}/models/${encodeURIComponent(
      this.config.geminiSttModel
    )}:generateContent`;

    const hintLine =
      wakeWords.length > 0
        ? ` Palavras-chave ou apelidos comuns na call: ${wakeWords.join(', ')}.`
        : '';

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
      generationConfig: {
        maxOutputTokens: 160,
        temperature: 0.1,
      },
    };

    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': this.config.geminiApiKey,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(25_000),
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`Gemini STT HTTP ${res.status}: ${errText.slice(0, 240)}`);
    }

    const data = (await res.json()) as GeminiAudioResponse;
    const parts = data.candidates?.[0]?.content?.parts || [];
    const transcript = parts
      .filter((p) => typeof p.text === 'string' && !p.thought)
      .map((p) => p.text)
      .join(' ')
      .trim();

    if (!transcript || /^v\s*a\s*z\s*i\s*o\.?$/i.test(transcript)) {
      return '';
    }
    return transcript;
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
    const candidateModels = [...new Set([this.config.geminiTtsModel, FALLBACK_TTS_MODEL])];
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
          signal: AbortSignal.timeout(35_000),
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

import { assertGeminiConfig } from './config.js';
import type { KnowledgeBase } from './knowledgeBase.js';
import { buildCursedWalkingSystemPrompt, buildVisionAnalysisPrompt } from './prompts.js';
import type {
  AppConfig,
  ChatTurn,
  PromptMode,
  VisionAnalysisRequest,
  VisionAnalysisResult,
} from './types.js';

interface GeminiPart {
  text?: string;
  thought?: boolean;
  inlineData?: {
    mimeType?: string;
    data?: string;
  };
}

interface GeminiResponse {
  candidates?: Array<{
    content?: {
      parts?: GeminiPart[];
    };
  }>;
  error?: {
    message?: string;
    code?: number;
  };
}

const MAX_HISTORY_TURNS = 20;

export class GeminiClient {
  private readonly config: AppConfig;
  private readonly knowledgeBase: KnowledgeBase;
  private readonly histories = new Map<string, ChatTurn[]>();

  constructor(config: AppConfig, knowledgeBase: KnowledgeBase) {
    this.config = config;
    this.knowledgeBase = knowledgeBase;
  }

  clearHistory(sessionId: string): boolean {
    return this.histories.delete(sessionId);
  }

  getHistory(sessionId: string): ChatTurn[] {
    return [...(this.histories.get(sessionId) || [])];
  }

  async chat(
    sessionId: string,
    userMessage: string,
    options?: { mode?: PromptMode; telemetryContext?: string }
  ): Promise<{ reply: string; ragSources: string[] }> {
    assertGeminiConfig(this.config);

    const mode = options?.mode || 'text';
    const { contextText, sources } = await this.knowledgeBase.retrieveContext(
      userMessage,
      this.config.ragTopK
    );

    const systemPrompt = buildCursedWalkingSystemPrompt(
      contextText,
      mode,
      options?.telemetryContext
    );

    const history = this.histories.get(sessionId) || [];
    const contents = [
      ...history.map((turn) => ({
        role: turn.role,
        parts: [{ text: turn.text }],
      })),
      {
        role: 'user' as const,
        parts: [{ text: userMessage }],
      },
    ];

    const payload = {
      systemInstruction: {
        parts: [{ text: systemPrompt }],
      },
      contents,
      generationConfig: {
        temperature: mode === 'voice' ? 0.55 : 0.65,
        maxOutputTokens: mode === 'voice' ? 300 : 1400,
      },
    };

    const reply = await this.callGenerateContent(this.config.geminiModel, payload);

    const updatedHistory: ChatTurn[] = [
      ...history,
      { role: 'user' as const, text: userMessage, timestamp: Date.now() },
      { role: 'model' as const, text: reply, timestamp: Date.now() },
    ].slice(-MAX_HISTORY_TURNS);

    this.histories.set(sessionId, updatedHistory);
    return { reply, ragSources: sources };
  }

  async analyzeScreenshot(request: VisionAnalysisRequest): Promise<VisionAnalysisResult> {
    assertGeminiConfig(this.config);

    const ragQuery = `${request.userQuestion || ''} bug erro craft horda infeccao tacz depths`;
    const { contextText, sources } = await this.knowledgeBase.retrieveContext(
      ragQuery,
      this.config.ragTopK
    );

    const visionPrompt = buildVisionAnalysisPrompt(
      contextText,
      request.userQuestion,
      request.telemetryContext
    );

    const payload = {
      contents: [
        {
          role: 'user',
          parts: [
            { text: visionPrompt },
            {
              inlineData: {
                mimeType: request.mimeType || 'image/png',
                data: request.imageBuffer.toString('base64'),
              },
            },
          ],
        },
      ],
      generationConfig: {
        temperature: 0.4,
        maxOutputTokens: 1200,
      },
    };

    const rawText = await this.callGenerateContent(this.config.geminiModel, payload);
    const { summary, spokenSummary } = splitVisionSummary(rawText);

    return {
      summary,
      spokenSummary,
      model: this.config.geminiModel,
      ragSources: sources,
    };
  }

  private async callGenerateContent(model: string, payload: unknown, retries = 2): Promise<string> {
    const url = `${this.config.geminiApiBaseUrl}/models/${encodeURIComponent(model)}:generateContent`;

    let lastError: Error | null = null;
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': this.config.geminiApiKey,
          },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(45_000),
        });

        if (!res.ok) {
          const errBody = await res.text().catch(() => '');
          const retryable = res.status === 429 || res.status >= 500;
          const err = new Error(`Gemini HTTP ${res.status}: ${errBody.slice(0, 300)}`);
          if (retryable && attempt < retries) {
            lastError = err;
            await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
            continue;
          }
          throw err;
        }

        const data = (await res.json()) as GeminiResponse;
        const parts = data.candidates?.[0]?.content?.parts || [];
        const text = parts
          .filter((p) => typeof p.text === 'string' && !p.thought)
          .map((p) => p.text)
          .join('\n')
          .trim();

        if (!text) {
          throw new Error('A API Gemini retornou uma resposta vazia.');
        }
        return text;
      } catch (err) {
        lastError = err instanceof Error ? err : new Error(String(err));
        if (attempt < retries) {
          await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
          continue;
        }
      }
    }

    throw lastError || new Error('Falha ao consultar a API Gemini.');
  }
}

function splitVisionSummary(rawText: string): { summary: string; spokenSummary: string } {
  const lines = rawText.split(/\r?\n/);
  const spokenIndex = lines.findIndex((l) => /^RESUMO_VOZ\s*:/i.test(l.trim()));

  if (spokenIndex === -1) {
    const clean = rawText
      .replace(/[*_`#]/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 220);
    return { summary: rawText.trim(), spokenSummary: clean };
  }

  const spokenLine = lines[spokenIndex].replace(/^RESUMO_VOZ\s*:\s*/i, '').trim();
  const remaining = [...lines.slice(0, spokenIndex), ...lines.slice(spokenIndex + 1)]
    .join('\n')
    .trim();

  return {
    summary: remaining || rawText.trim(),
    spokenSummary: spokenLine.slice(0, 260),
  };
}

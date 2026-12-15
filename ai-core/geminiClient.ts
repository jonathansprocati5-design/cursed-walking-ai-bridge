import { assertGeminiConfig, normalizeGeminiModelName } from './config.js';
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
    finishReason?: string;
    content?: {
      parts?: GeminiPart[];
    };
  }>;
  promptFeedback?: {
    blockReason?: string;
  };
  error?: {
    message?: string;
    code?: number;
  };
}

interface SessionHistory {
  turns: ChatTurn[];
  updatedAt: number;
}

export type ThinkingConfig = { thinkingBudget: number } | { thinkingLevel: 'MINIMAL' | 'LOW' };

const MAX_SESSIONS = 100;
const SESSION_TTL_MS = 30 * 60_000;
const MAX_STORED_TURN_CHARS = 900;

export class GeminiRequestError extends Error {
  readonly retryable: boolean;

  constructor(message: string, retryable: boolean) {
    super(message);
    this.name = 'GeminiRequestError';
    this.retryable = retryable;
  }
}

/**
 * Configura thinking minimo/desligado compativel com cada geracao Gemini:
 * - gemini-2.5*: usa thinkingBudget: 0 (thinkingLevel gera HTTP 400).
 * - gemini-3.5-flash-lite / 3.6-flash / 3.1-flash-lite / 3-flash: thinkingLevel: 'MINIMAL'
 *   (thinkingBudget: 0 gera HTTP 400 nestes modelos).
 * - gemini-3.8-flash / gemini-4*: thinkingLevel: 'LOW' (nao suportam MINIMAL).
 */
export function resolveFastThinkingConfig(modelName: string): ThinkingConfig | undefined {
  const m = normalizeGeminiModelName(modelName, '').toLowerCase();
  if (!m) return undefined;

  if (/^gemini-2\.5/.test(m)) {
    // O 2.5 Pro nao permite desligar thinking (minimo 128); budget 0 gera HTTP 400.
    return { thinkingBudget: m.includes('-pro') ? 128 : 0 };
  }

  if (/^gemini-[34]/.test(m)) {
    const supportsMinimal =
      m.includes('flash-lite') || /^gemini-3(?:\.1|\.5|\.6)?-flash/.test(m);
    return { thinkingLevel: supportsMinimal ? 'MINIMAL' : 'LOW' };
  }

  return undefined;
}

function buildGenerationConfig(
  modelName: string,
  maxOutputTokens: number,
  legacyTemperature?: number
): Record<string, unknown> {
  const cfg: Record<string, unknown> = {
    maxOutputTokens,
  };

  if (/^gemini-2\./i.test(normalizeGeminiModelName(modelName, '')) && typeof legacyTemperature === 'number') {
    cfg.temperature = legacyTemperature;
  }

  const thinkingConfig = resolveFastThinkingConfig(modelName);
  if (thinkingConfig) {
    cfg.thinkingConfig = thinkingConfig;
  }

  return cfg;
}

export class GeminiClient {
  private readonly config: AppConfig;
  private readonly knowledgeBase: KnowledgeBase;
  private readonly histories = new Map<string, SessionHistory>();
  private readonly sessionChains = new Map<string, Promise<unknown>>();
  private readonly sessionGenerations = new Map<string, number>();

  constructor(config: AppConfig, knowledgeBase: KnowledgeBase) {
    this.config = config;
    this.knowledgeBase = knowledgeBase;
  }

  clearHistory(sessionId: string): boolean {
    // Incrementa a geracao: chamadas em voo/na fila nao podem regravar o historico limpo.
    this.sessionGenerations.set(sessionId, (this.sessionGenerations.get(sessionId) ?? 0) + 1);
    return this.histories.delete(sessionId);
  }

  getHistory(sessionId: string): ChatTurn[] {
    const entry = this.histories.get(sessionId);
    if (!entry) return [];
    if (Date.now() - entry.updatedAt > SESSION_TTL_MS) {
      this.histories.delete(sessionId);
      return [];
    }
    return [...entry.turns];
  }

  private pruneHistories(now = Date.now()): void {
    for (const [key, session] of this.histories.entries()) {
      if (now - session.updatedAt > SESSION_TTL_MS) {
        this.histories.delete(key);
      }
    }
    while (this.histories.size >= MAX_SESSIONS) {
      const oldestKey = this.histories.keys().next().value;
      if (!oldestKey) break;
      this.histories.delete(oldestKey);
    }
  }

  async chat(
    sessionId: string,
    userMessage: string,
    options?: { mode?: PromptMode; telemetryContext?: string }
  ): Promise<{ reply: string; ragSources: string[] }> {
    // Serializa por sessao: mensagens simultaneas no mesmo canal nao se sobrescrevem.
    const generation = this.sessionGenerations.get(sessionId) ?? 0;
    const previous = this.sessionChains.get(sessionId) ?? Promise.resolve();
    const run = previous.then(
      () => this.chatInternal(sessionId, userMessage, options, generation),
      () => this.chatInternal(sessionId, userMessage, options, generation)
    );
    const tracked = run.catch(() => {});
    this.sessionChains.set(sessionId, tracked);
    tracked.then(() => {
      if (this.sessionChains.get(sessionId) === tracked) {
        this.sessionChains.delete(sessionId);
      }
    });
    return run;
  }

  private async chatInternal(
    sessionId: string,
    userMessage: string,
    options: { mode?: PromptMode; telemetryContext?: string } | undefined,
    generation: number
  ): Promise<{ reply: string; ragSources: string[] }> {
    assertGeminiConfig(this.config);

    const mode = options?.mode || 'text';
    const { contextText, sources } = await this.knowledgeBase.retrieveContext(
      userMessage,
      this.config.ragTopK,
      {
        fastLocalOnly: mode === 'voice',
        maxChars: mode === 'voice' ? 1200 : 2800,
      }
    );

    const systemPrompt = buildCursedWalkingSystemPrompt(
      contextText,
      mode,
      options?.telemetryContext
    );

    const maxTurns =
      mode === 'voice'
        ? Math.min(6, this.config.chatMaxHistoryTurns)
        : this.config.chatMaxHistoryTurns;

    const existingTurns = this.getHistory(sessionId).slice(-Math.max(0, maxTurns - 2));
    // Garante que o ultimo turno anterior seja valido (nao termine com prefill pendente)
    const sanitizedHistory =
      existingTurns.length > 0 && existingTurns[existingTurns.length - 1].role === 'user'
        ? existingTurns.slice(0, -1)
        : existingTurns;

    const contents = [
      ...sanitizedHistory.map((turn) => ({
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
      generationConfig: buildGenerationConfig(
        this.config.geminiModel,
        mode === 'voice' ? 300 : 1200,
        mode === 'voice' ? 0.55 : 0.65
      ),
    };

    const reply = await this.callGenerateContent(this.config.geminiModel, payload, {
      retries: 1,
      timeoutMs: mode === 'voice' ? 12_000 : 20_000,
    });

    const now = Date.now();
    this.pruneHistories(now);
    const updatedTurns: ChatTurn[] = [
      ...sanitizedHistory,
      {
        role: 'user' as const,
        text: userMessage.slice(0, MAX_STORED_TURN_CHARS),
        timestamp: now,
      },
      {
        role: 'model' as const,
        text: reply.slice(0, MAX_STORED_TURN_CHARS),
        timestamp: now,
      },
    ].slice(-maxTurns);

    // Se /clear rodou durante a chamada, nao ressuscita o historico.
    if ((this.sessionGenerations.get(sessionId) ?? 0) === generation) {
      this.histories.delete(sessionId);
      this.histories.set(sessionId, { turns: updatedTurns, updatedAt: now });
    }
    return { reply, ragSources: sources };
  }

  async analyzeScreenshot(request: VisionAnalysisRequest): Promise<VisionAnalysisResult> {
    assertGeminiConfig(this.config);

    const ragQuery = request.userQuestion?.trim()
      ? request.userQuestion.trim()
      : 'bug erro craft horda infeccao tacz depths';
    const { contextText, sources } = await this.knowledgeBase.retrieveContext(
      ragQuery,
      this.config.ragTopK,
      { maxChars: 2000 }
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
                mimeType: request.mimeType || 'image/jpeg',
                data: request.imageBuffer.toString('base64'),
              },
            },
          ],
        },
      ],
      generationConfig: buildGenerationConfig(this.config.geminiModel, 950, 0.4),
    };

    const rawText = await this.callGenerateContent(this.config.geminiModel, payload, {
      retries: 1,
      timeoutMs: 22_000,
    });
    const { summary, spokenSummary } = splitVisionSummary(rawText);

    return {
      summary,
      spokenSummary,
      model: this.config.geminiModel,
      ragSources: sources,
    };
  }

  private async callGenerateContent(
    model: string,
    payload: unknown,
    options?: { retries?: number; timeoutMs?: number }
  ): Promise<string> {
    const url = `${this.config.geminiApiBaseUrl}/models/${encodeURIComponent(normalizeGeminiModelName(model, ''))}:generateContent`;
    const retries = options?.retries ?? 1;
    const timeoutMs = options?.timeoutMs ?? 20_000;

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
          signal: AbortSignal.timeout(timeoutMs),
        });

        if (!res.ok) {
          const errBody = await res.text().catch(() => '');
          const retryable = res.status === 408 || res.status === 429 || res.status >= 500;
          throw new GeminiRequestError(
            `Gemini HTTP ${res.status}: ${errBody.slice(0, 300)}`,
            retryable
          );
        }

        const data = (await res.json()) as GeminiResponse;
        const candidate = data.candidates?.[0];
        const parts = candidate?.content?.parts || [];
        const text = parts
          .filter((p) => typeof p.text === 'string' && !p.thought)
          .map((p) => p.text)
          .join('\n')
          .trim();

        if (!text) {
          const reason = candidate?.finishReason || data.promptFeedback?.blockReason;
          const suffix = reason ? ` (finishReason=${reason})` : '';
          throw new GeminiRequestError(
            `A API Gemini retornou uma resposta vazia${suffix}.`,
            false
          );
        }
        return text;
      } catch (err) {
        const errorObj = err instanceof Error ? err : new Error(String(err));
        lastError = errorObj;

        if (errorObj instanceof GeminiRequestError && !errorObj.retryable) {
          throw errorObj;
        }
        if (attempt < retries) {
          await new Promise((r) => setTimeout(r, 350 * (attempt + 1)));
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

import fs from 'node:fs/promises';
import path from 'node:path';
import { normalizeGeminiModelName } from './config.js';
import type { RagChunk, RagSearchResult } from './types.js';

const STOP_WORDS = new Set([
  'a', 'o', 'os', 'as', 'um', 'uma', 'de', 'do', 'da', 'dos', 'das', 'em', 'no', 'na', 'nos', 'nas',
  'para', 'por', 'com', 'sem', 'que', 'qual', 'quais', 'como', 'onde', 'quando', 'porque', 'e', 'ou',
  'the', 'is', 'are', 'in', 'on', 'at', 'to', 'for', 'of', 'with', 'how', 'what', 'where', 'when',
  'eu', 'vc', 'voce', 'meu', 'minha', 'tem', 'ter', 'fazer', 'faz', 'isso', 'essa', 'esse', 'esta',
  'oi', 'ola', 'bom', 'dia', 'boa', 'tarde', 'noite', 'tudo', 'bem', 'obrigado', 'obrigada', 'valeu',
]);

const SYNONYMS: Record<string, string[]> = {
  vacina: ['vaccine', 'foxweed', 'infeccao', 'infection', 'curar', 'cure'],
  vaccine: ['vacina', 'foxweed', 'infection', 'infeccao', 'cure'],
  infeccao: ['infection', 'vaccine', 'vacina', 'foxweed', 'estagio', 'mordida'],
  infection: ['infeccao', 'vaccine', 'vacina', 'foxweed', 'stages'],
  horda: ['horde', 'hordes', 'blood', 'moon', 'lua', 'sangue', '10'],
  horde: ['horda', 'hordes', 'blood', 'moon', '10'],
  arma: ['armas', 'gun', 'guns', 'tacz', 'municao', 'ammo', 'rifle', 'pistola'],
  gun: ['guns', 'tacz', 'arma', 'armas', 'ammo', 'smith'],
  armadura: ['armor', 'armour', 'marbled', 'juggernaut', 'gas', 'mask', 'mascara'],
  armor: ['armadura', 'marbled', 'juggernaut', 'gas', 'mask'],
  depths: ['profundezas', 'bedrock', 'broca', 'drill', 'tungsten', 'rhenium', 'rutile', 'titanium', 'pressao', 'pressure'],
  profundezas: ['depths', 'bedrock', 'drill', 'tungstenio', 'renio', 'titanio', 'pressao'],
  nether: ['blaze', 'create', 'netherite', 'portal', 'end', 'shulker', 'backpack'],
  blaze: ['create', 'nether', 'powder', 'rod'],
  bug: ['erro', 'crash', 'optifine', 'oculus', 'chunk', 'fps', 'ram', 'tps'],
  erro: ['bug', 'crash', 'optifine', 'oculus', 'chunk', 'registry', 'mismatch'],
  zumbi: ['zombie', 'zombies', 'runner', 'crawler', 'brute', 'mutant', 'fase', 'phase'],
  zombie: ['zumbi', 'zombies', 'runner', 'crawler', 'brute', 'mutant', 'phase'],
};

const LOCAL_VEC_DIM = 256;
const MAX_QUERY_EMBEDDING_CACHE = 150;

export function normalizeText(input: string): string {
  return String(input || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

export function tokenize(input: string): string[] {
  const normalized = normalizeText(input);
  const rawTokens = normalized.split(/[^a-z0-9_]+/g).filter((t) => t.length >= 2);
  return rawTokens.filter((t) => !STOP_WORDS.has(t));
}

function expandQueryTokens(tokens: string[]): Set<string> {
  const expanded = new Set<string>(tokens);
  for (const token of tokens) {
    const syns = SYNONYMS[token];
    if (syns) {
      for (const s of syns) {
        expanded.add(normalizeText(s));
      }
    }
  }
  return expanded;
}

function fnv1aHash(str: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

function normalizeVector(vec: Float32Array): Float32Array {
  let sumSq = 0;
  for (let i = 0; i < vec.length; i++) {
    sumSq += vec[i] * vec[i];
  }
  const norm = Math.sqrt(sumSq);
  if (norm > 0) {
    for (let i = 0; i < vec.length; i++) {
      vec[i] /= norm;
    }
  }
  return vec;
}

export function computeLocalEmbedding(text: string): Float32Array {
  const vec = new Float32Array(LOCAL_VEC_DIM);
  const tokens = tokenize(text);
  const expanded = expandQueryTokens(tokens);

  for (const token of expanded) {
    const isDirect = tokens.includes(token);
    const weight = isDirect ? 2.0 : 0.9;
    const idx = fnv1aHash(token) % LOCAL_VEC_DIM;
    vec[idx] += weight;

    if (token.length >= 3) {
      for (let i = 0; i <= token.length - 3; i++) {
        const tri = token.slice(i, i + 3);
        const triIdx = fnv1aHash(`#${tri}`) % LOCAL_VEC_DIM;
        vec[triIdx] += weight * 0.45;
      }
    }
  }

  return normalizeVector(vec);
}

export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  const len = Math.min(a.length, b.length);
  let dot = 0;
  for (let i = 0; i < len; i++) {
    dot += a[i] * b[i];
  }
  return dot;
}

function isValidEmbeddingVector(vals: unknown): vals is number[] {
  return (
    Array.isArray(vals) &&
    vals.length === LOCAL_VEC_DIM &&
    vals.every((v) => typeof v === 'number' && Number.isFinite(v))
  );
}

const EMBEDDING_BATCH_SIZE = 50;

export class KnowledgeBase {
  private readonly dirPath: string;
  private chunks: RagChunk[] = [];
  private loaded = false;
  private idf = new Map<string, number>();
  private avgDl = 1;

  private embeddingConfig: {
    apiKey: string;
    apiBaseUrl: string;
    model: string;
    enabled: boolean;
  } | null = null;
  private geminiEmbeddingsReady = false;
  private readonly queryEmbeddingCache = new Map<string, Float32Array>();

  constructor(dirPath: string) {
    this.dirPath = path.resolve(dirPath);
  }

  configureEmbeddings(options: {
    apiKey: string;
    apiBaseUrl: string;
    model?: string;
    enabled?: boolean;
  }): void {
    this.embeddingConfig = {
      apiKey: options.apiKey.trim(),
      apiBaseUrl: options.apiBaseUrl.trim().replace(/\/+$/, ''),
      model: normalizeGeminiModelName(options.model, 'gemini-embedding-2'),
      enabled: options.enabled !== false && Boolean(options.apiKey.trim()),
    };
    this.geminiEmbeddingsReady = false;
    this.queryEmbeddingCache.clear();
  }

  getChunkCount(): number {
    return this.chunks.length;
  }

  getSourceFiles(): string[] {
    return [...new Set(this.chunks.map((c) => c.sourceFile))];
  }

  async load(): Promise<number> {
    this.chunks = [];
    this.idf.clear();
    this.geminiEmbeddingsReady = false;

    const entries = await fs.readdir(this.dirPath, { withFileTypes: true }).catch(() => []);
    const files = entries
      .filter((e) => e.isFile() && (e.name.endsWith('.md') || e.name.endsWith('.json')))
      .map((e) => e.name)
      .sort();

    for (const fileName of files) {
      const fullPath = path.join(this.dirPath, fileName);
      const raw = await fs.readFile(fullPath, 'utf8');
      if (fileName.endsWith('.md')) {
        this.chunks.push(...this.parseMarkdownChunks(fileName, raw));
      } else {
        this.chunks.push(...this.parseJsonChunks(fileName, raw));
      }
    }

    this.buildBm25AndLocalVectors();
    this.loaded = true;

    if (this.chunks.length === 0) {
      console.warn(
        `[KnowledgeBase] AVISO: 0 trechos carregados de "${this.dirPath}". Verifique se KNOWLEDGE_BASE_DIR existe e contem arquivos .md ou .json.`
      );
    }

    return this.chunks.length;
  }

  /**
   * Pre-calcula embeddings semanticos na API Gemini em background para elevar a precisao da busca
   * sem bloquear a inicializacao do bot.
   */
  async warmupEmbeddings(): Promise<boolean> {
    if (!this.loaded) {
      await this.load();
    }
    if (!this.embeddingConfig?.enabled || this.chunks.length === 0) {
      return false;
    }

    const endpoint = `${this.embeddingConfig.apiBaseUrl}/models/${encodeURIComponent(
      this.embeddingConfig.model
    )}:batchEmbedContents`;
    const modelPath = `models/${this.embeddingConfig.model}`;
    const chunksSnapshot = [...this.chunks];
    const vectors: Float32Array[] = [];

    try {
      // Envia em lotes para nao estourar o limite do provedor conforme a KB cresce.
      for (let offset = 0; offset < chunksSnapshot.length; offset += EMBEDDING_BATCH_SIZE) {
        const batch = chunksSnapshot.slice(offset, offset + EMBEDDING_BATCH_SIZE);
        const requests = batch.map((chunk) => ({
          model: modelPath,
          outputDimensionality: LOCAL_VEC_DIM,
          content: {
            parts: [{ text: `${chunk.title}\n${chunk.content.slice(0, 1800)}` }],
          },
        }));

        const res = await fetch(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': this.embeddingConfig.apiKey,
          },
          body: JSON.stringify({ requests }),
          signal: AbortSignal.timeout(8_000),
        });

        if (!res.ok) {
          const detail = await res.text().catch(() => '');
          console.warn(
            `[KnowledgeBase] Embeddings indisponiveis (HTTP ${res.status}) no lote ${offset / EMBEDDING_BATCH_SIZE + 1}; usando apenas busca local BM25. ${detail.slice(0, 200)}`
          );
          return false;
        }

        const data = (await res.json()) as { embeddings?: Array<{ values?: number[] }> };
        const batchVectors = data.embeddings || [];
        if (batchVectors.length !== batch.length) {
          console.warn(
            `[KnowledgeBase] Embeddings retornaram ${batchVectors.length} vetores para ${batch.length} trechos; usando apenas busca local BM25.`
          );
          return false;
        }
        for (const entry of batchVectors) {
          if (!isValidEmbeddingVector(entry?.values)) {
            console.warn(
              '[KnowledgeBase] Vetor de embedding invalido (dimensao/valor); usando apenas busca local BM25.'
            );
            return false;
          }
          vectors.push(normalizeVector(Float32Array.from(entry.values)));
        }
      }
    } catch (err) {
      console.warn(
        `[KnowledgeBase] Falha ao aquecer embeddings (${err instanceof Error ? err.message : String(err)}); usando apenas busca local BM25.`
      );
      return false;
    }

    // So publica se a base nao mudou durante o warmup.
    if (this.chunks.length !== chunksSnapshot.length || this.chunks.some((c, i) => c !== chunksSnapshot[i])) {
      console.warn('[KnowledgeBase] Base alterada durante warmup de embeddings; resultado descartado.');
      return false;
    }
    for (let i = 0; i < chunksSnapshot.length; i++) {
      chunksSnapshot[i].embedding = vectors[i];
    }

    this.geminiEmbeddingsReady = true;
    this.queryEmbeddingCache.clear();
    console.log(
      `[KnowledgeBase] Embeddings semanticos (${this.embeddingConfig.model}) aquecidos para ${chunksSnapshot.length} trechos.`
    );
    return true;
  }

  private async getQueryEmbedding(query: string): Promise<Float32Array | null> {
    if (!this.geminiEmbeddingsReady || !this.embeddingConfig?.enabled) {
      return null;
    }

    const cacheKey = normalizeText(query).trim();
    const cached = this.queryEmbeddingCache.get(cacheKey);
    if (cached) {
      this.queryEmbeddingCache.delete(cacheKey);
      this.queryEmbeddingCache.set(cacheKey, cached);
      return cached;
    }

    const endpoint = `${this.embeddingConfig.apiBaseUrl}/models/${encodeURIComponent(
      this.embeddingConfig.model
    )}:embedContent`;

    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': this.embeddingConfig.apiKey,
        },
        body: JSON.stringify({
          outputDimensionality: LOCAL_VEC_DIM,
          content: {
            parts: [{ text: query }],
          },
        }),
        signal: AbortSignal.timeout(1_200),
      });
      if (!res.ok) {
        console.warn(`[KnowledgeBase] Embedding de consulta falhou (HTTP ${res.status}); usando busca local.`);
        return null;
      }

      const data = (await res.json()) as { embedding?: { values?: number[] } };
      const vals = data.embedding?.values;
      if (!isValidEmbeddingVector(vals)) {
        console.warn('[KnowledgeBase] Vetor de consulta invalido (dimensao/valor); usando busca local.');
        return null;
      }

      const vec = normalizeVector(Float32Array.from(vals));
      if (this.queryEmbeddingCache.size >= MAX_QUERY_EMBEDDING_CACHE) {
        const oldestKey = this.queryEmbeddingCache.keys().next().value;
        if (oldestKey) this.queryEmbeddingCache.delete(oldestKey);
      }
      this.queryEmbeddingCache.set(cacheKey, vec);
      return vec;
    } catch (err) {
      console.warn(
        `[KnowledgeBase] Embedding de consulta falhou (${err instanceof Error ? err.message : String(err)}); usando busca local.`
      );
      return null;
    }
  }

  private buildBm25AndLocalVectors(): void {
    const n = this.chunks.length;
    if (n === 0) {
      this.avgDl = 1;
      return;
    }

    const df = new Map<string, number>();
    let totalLen = 0;

    for (const chunk of this.chunks) {
      totalLen += chunk.tokens.length;
      const seen = new Set(chunk.tokens);
      for (const tok of seen) {
        df.set(tok, (df.get(tok) || 0) + 1);
      }
      chunk.localVector = computeLocalEmbedding(`${chunk.title}\n${chunk.content}`);
    }

    this.avgDl = Math.max(1, totalLen / n);
    for (const [tok, docFreq] of df.entries()) {
      this.idf.set(tok, Math.log(1 + (n - docFreq + 0.5) / (docFreq + 0.5)));
    }
  }

  private parseMarkdownChunks(sourceFile: string, markdown: string): RagChunk[] {
    const lines = markdown.split(/\r?\n/);
    const chunks: RagChunk[] = [];
    let currentTitle = sourceFile;
    let buffer: string[] = [];
    let index = 0;

    const flush = () => {
      const content = buffer.join('\n').trim();
      if (!content) return;
      index += 1;
      chunks.push({
        id: `${sourceFile}#${index}`,
        sourceFile,
        title: currentTitle,
        content,
        tokens: tokenize(`${currentTitle} ${content}`),
      });
      buffer = [];
    };

    for (const line of lines) {
      const headingMatch = /^#{1,3}\s+(.+)$/.exec(line.trim());
      if (headingMatch) {
        flush();
        currentTitle = headingMatch[1].trim();
        buffer.push(line);
      } else {
        buffer.push(line);
      }
    }
    flush();
    return chunks;
  }

  private parseJsonChunks(sourceFile: string, rawJson: string): RagChunk[] {
    try {
      const data = JSON.parse(rawJson) as Record<string, unknown>;
      const chunks: RagChunk[] = [];

      for (const [sectionKey, sectionValue] of Object.entries(data)) {
        if (Array.isArray(sectionValue)) {
          // Divide arrays extensos em blocos compactos para manter contexto enxuto
          const groupSize = sectionValue.length > 8 ? 3 : 1;
          for (let i = 0; i < sectionValue.length; i += groupSize) {
            const slice = sectionValue.slice(i, i + groupSize);
            const pretty = JSON.stringify(slice.length === 1 ? slice[0] : slice, null, 2);
            const title = `${sourceFile} :: ${sectionKey}[${i + 1}]`;
            chunks.push({
              id: `${sourceFile}#${sectionKey}-${i}`,
              sourceFile,
              title,
              content: `${title}\n${pretty}`,
              tokens: tokenize(`${sectionKey} ${pretty}`),
            });
          }
          continue;
        }

        const pretty =
          typeof sectionValue === 'string' ? sectionValue : JSON.stringify(sectionValue, null, 2);
        const title = `${sourceFile} :: ${sectionKey}`;
        chunks.push({
          id: `${sourceFile}#${sectionKey}`,
          sourceFile,
          title,
          content: `${title}\n${pretty}`,
          tokens: tokenize(`${sectionKey} ${pretty}`),
        });
      }
      return chunks;
    } catch {
      return [
        {
          id: `${sourceFile}#raw`,
          sourceFile,
          title: sourceFile,
          content: rawJson,
          tokens: tokenize(rawJson),
        },
      ];
    }
  }

  async search(
    query: string,
    topK = 3,
    options?: { fastLocalOnly?: boolean }
  ): Promise<RagSearchResult[]> {
    if (!this.loaded) {
      await this.load();
    }

    if (this.chunks.length === 0) {
      return [];
    }

    const baseTokens = tokenize(query);
    if (baseTokens.length === 0) {
      return [];
    }

    const expanded = expandQueryTokens(baseTokens);
    const localQueryVec = computeLocalEmbedding(query);

    let apiQueryVec: Float32Array | null = null;
    if (this.geminiEmbeddingsReady) {
      const cacheKey = normalizeText(query).trim();
      if (this.queryEmbeddingCache.has(cacheKey) || !options?.fastLocalOnly) {
        apiQueryVec = await this.getQueryEmbedding(query);
      }
    }

    const k1 = 1.2;
    const b = 0.75;
    const scored: RagSearchResult[] = [];

    for (const chunk of this.chunks) {
      const normalizedTitle = normalizeText(chunk.title);
      const tokenCounts = new Map<string, number>();
      for (const t of chunk.tokens) {
        tokenCounts.set(t, (tokenCounts.get(t) || 0) + 1);
      }

      let bm25Score = 0;
      const dl = Math.max(1, chunk.tokens.length);

      for (const qToken of expanded) {
        const isExact = baseTokens.includes(qToken);
        const qWeight = isExact ? 1.0 : 0.45;
        const idfVal = this.idf.get(qToken) ?? 1.0;

        if (normalizedTitle.includes(qToken)) {
          bm25Score += qWeight * idfVal * 2.4;
        }

        const tf = tokenCounts.get(qToken) || 0;
        if (tf > 0) {
          const tfNorm = (tf * (k1 + 1)) / (tf + k1 * (1 - b + b * (dl / this.avgDl)));
          bm25Score += qWeight * idfVal * tfNorm;
        }
      }

      const localSim = chunk.localVector ? cosineSimilarity(localQueryVec, chunk.localVector) : 0;
      const apiSim =
        apiQueryVec && chunk.embedding ? cosineSimilarity(apiQueryVec, chunk.embedding) : 0;

      // Só pontua trechos com alguma aderencia real (BM25 positivo ou similaridade semantica relevante)
      const semanticBoost = Math.max(0, localSim) * 2.5 + Math.max(0, apiSim) * 5.0;
      const totalScore = bm25Score + (bm25Score > 0 || semanticBoost > 0.85 ? semanticBoost : 0);

      if (totalScore > 0.35) {
        scored.push({ chunk, score: totalScore });
      }
    }

    if (scored.length === 0) {
      return [];
    }

    scored.sort((a, b) => b.score - a.score);
    const minCutoff = scored[0].score * 0.35;
    return scored.filter((r) => r.score >= minCutoff).slice(0, topK);
  }

  async retrieveContext(
    query: string,
    topK = 3,
    options?: { fastLocalOnly?: boolean; maxChars?: number }
  ): Promise<{ contextText: string; sources: string[] }> {
    const maxChars = options?.maxChars ?? 2800;
    const results = await this.search(query, topK, {
      fastLocalOnly: options?.fastLocalOnly,
    });

    if (results.length === 0) {
      return { contextText: '', sources: [] };
    }

    const parts: string[] = [];
    const usedSources: string[] = [];
    let currentLen = 0;

    for (let i = 0; i < results.length; i++) {
      const r = results[i];
      const block = `[Trecho ${i + 1} | Fonte: ${r.chunk.sourceFile} | Seção: ${r.chunk.title}]\n${r.chunk.content}`;
      const addedLen = block.length + (parts.length > 0 ? 7 : 0);

      if (currentLen + addedLen > maxChars) {
        if (parts.length === 0) {
          parts.push(block.slice(0, maxChars));
          usedSources.push(r.chunk.sourceFile);
        }
        break;
      }

      parts.push(block);
      usedSources.push(r.chunk.sourceFile);
      currentLen += addedLen;
    }

    return {
      contextText: parts.join('\n\n---\n\n'),
      sources: [...new Set(usedSources)],
    };
  }
}

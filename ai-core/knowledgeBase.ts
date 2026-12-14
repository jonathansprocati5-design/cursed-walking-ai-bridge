import fs from 'node:fs/promises';
import path from 'node:path';
import type { RagChunk, RagSearchResult } from './types.js';

const STOP_WORDS = new Set([
  'a', 'o', 'os', 'as', 'um', 'uma', 'de', 'do', 'da', 'dos', 'das', 'em', 'no', 'na', 'nos', 'nas',
  'para', 'por', 'com', 'sem', 'que', 'qual', 'quais', 'como', 'onde', 'quando', 'porque', 'e', 'ou',
  'the', 'is', 'are', 'in', 'on', 'at', 'to', 'for', 'of', 'with', 'how', 'what', 'where', 'when',
  'eu', 'vc', 'voce', 'meu', 'minha', 'tem', 'ter', 'fazer', 'faz', 'isso', 'essa', 'esse', 'esta',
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

export class KnowledgeBase {
  private readonly dirPath: string;
  private chunks: RagChunk[] = [];
  private loaded = false;

  constructor(dirPath: string) {
    this.dirPath = path.resolve(dirPath);
  }

  getChunkCount(): number {
    return this.chunks.length;
  }

  getSourceFiles(): string[] {
    return [...new Set(this.chunks.map((c) => c.sourceFile))];
  }

  async load(): Promise<number> {
    this.chunks = [];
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

    this.loaded = true;
    return this.chunks.length;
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
      const headingMatch = /^#{1,2}\s+(.+)$/.exec(line.trim());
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

  async search(query: string, topK = 4): Promise<RagSearchResult[]> {
    if (!this.loaded) {
      await this.load();
    }

    const baseTokens = tokenize(query);
    if (baseTokens.length === 0) {
      return this.chunks.slice(0, topK).map((chunk) => ({ chunk, score: 1 }));
    }

    const expanded = expandQueryTokens(baseTokens);
    const scored: RagSearchResult[] = [];

    for (const chunk of this.chunks) {
      const normalizedTitle = normalizeText(chunk.title);
      const tokenCounts = new Map<string, number>();
      for (const t of chunk.tokens) {
        tokenCounts.set(t, (tokenCounts.get(t) || 0) + 1);
      }

      let score = 0;
      for (const qToken of expanded) {
        const isExactQuery = baseTokens.includes(qToken);
        const weight = isExactQuery ? 3 : 1.4;

        if (normalizedTitle.includes(qToken)) {
          score += weight * 2.2;
        }
        const tf = tokenCounts.get(qToken) || 0;
        if (tf > 0) {
          score += weight * Math.min(4, 1 + Math.log(tf));
        }
      }

      if (score > 0) {
        scored.push({ chunk, score });
      }
    }

    scored.sort((a, b) => b.score - a.score);
    if (scored.length === 0) {
      return this.chunks.slice(0, topK).map((chunk) => ({ chunk, score: 0.1 }));
    }
    return scored.slice(0, topK);
  }

  async retrieveContext(
    query: string,
    topK = 4
  ): Promise<{ contextText: string; sources: string[] }> {
    const results = await this.search(query, topK);
    const sources = [...new Set(results.map((r) => r.chunk.sourceFile))];
    const contextText = results
      .map(
        (r, i) =>
          `[Trecho ${i + 1} | Fonte: ${r.chunk.sourceFile} | Seção: ${r.chunk.title}]\n${r.chunk.content}`
      )
      .join('\n\n---\n\n');

    return { contextText, sources };
  }
}

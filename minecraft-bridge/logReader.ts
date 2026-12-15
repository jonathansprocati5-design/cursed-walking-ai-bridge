import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import type { GameTelemetrySnapshot } from './protocol.js';

export interface MinecraftLogReaderOptions {
  logPath?: string;
  screenshotsDir?: string;
  pollIntervalMs?: number;
}

const CHUNK_READ_BYTES = 64 * 1024;

// Filtra linhas de carregamento inicial de mods do Forge/FML (ex: "Loading mod thehordes")
const MODLOADING_NOISE_RE =
  /\[(main|modloading-worker[^\]]*|pool-\d+-thread-\d+|Worker-Main[^\]]*)\]|Loading mod|Mod file|\.jar\b|Mixin|ForgeMod|Registry|TextureAtlas|SoundEngine|jei\b|Compiling/i;

const HORDE_GAMEPLAY_RE =
  /\b(blood moon|super blood moon|lua de sangue|a horde|the horde is|horde incoming|horde has|infected are gathering|horda)\b/i;

const SEVERE_RUNTIME_RE = /\b(OutOfMemoryError|CrashReport|ReportedException)\b|\/FATAL\]/i;

export class MinecraftLogReader extends EventEmitter {
  private readonly resolvedLogPath: string;
  private readonly pollIntervalMs: number;
  private pollTimer: NodeJS.Timeout | null = null;
  private initialized = false;
  private lastLogSize = 0;
  private partialLine = '';
  private polling = false;
  private recentLogLines: string[] = [];

  constructor(options: MinecraftLogReaderOptions) {
    super();
    if (options.logPath && options.logPath.trim()) {
      this.resolvedLogPath = path.resolve(options.logPath.trim());
    } else if (options.screenshotsDir && options.screenshotsDir.trim()) {
      // Auto-deteccao padrao do CurseForge/Minecraft: <instancia>/logs/latest.log
      this.resolvedLogPath = path.resolve(options.screenshotsDir.trim(), '..', 'logs', 'latest.log');
    } else {
      this.resolvedLogPath = '';
    }
    this.pollIntervalMs = Math.max(200, options.pollIntervalMs ?? 1_000);
  }

  getLogPath(): string {
    return this.resolvedLogPath;
  }

  async start(): Promise<void> {
    if (!this.resolvedLogPath || this.pollTimer) return;

    // Inicializa cursor no final atual do log (nao reprocessa historico antigo ao iniciar)
    await this.pollOnce().catch(() => {});

    this.pollTimer = setInterval(() => {
      this.pollOnce().catch(() => {});
    }, this.pollIntervalMs);
    this.pollTimer.unref();
  }

  async stop(): Promise<void> {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  getTelemetrySnapshot(): GameTelemetrySnapshot | undefined {
    if (this.recentLogLines.length === 0) {
      return undefined;
    }
    return {
      recentLogLines: this.recentLogLines.slice(-6),
    };
  }

  async pollOnce(): Promise<void> {
    if (!this.resolvedLogPath || this.polling) return;
    this.polling = true;

    try {
      const stat = await fs.stat(this.resolvedLogPath);

      if (!this.initialized) {
        this.initialized = true;
        this.lastLogSize = stat.size;
        return;
      }

      if (stat.size < this.lastLogSize) {
        // Arquivo foi rotacionado ou truncado pelo Minecraft -> volta ao inicio
        this.lastLogSize = 0;
        this.partialLine = '';
      }

      if (stat.size === this.lastLogSize) {
        return;
      }

      const handle = await fs.open(this.resolvedLogPath, 'r');
      const decoder = new StringDecoder('utf8');
      let accumulated = this.partialLine;

      try {
        // Le todo o conteudo novo em blocos de 64KB ate alcancar stat.size (sem pular linhas)
        const buf = Buffer.allocUnsafe(CHUNK_READ_BYTES);
        while (this.lastLogSize < stat.size) {
          const toRead = Math.min(CHUNK_READ_BYTES, stat.size - this.lastLogSize);
          const { bytesRead } = await handle.read(buf, 0, toRead, this.lastLogSize);
          if (bytesRead <= 0) break;
          this.lastLogSize += bytesRead;
          accumulated += decoder.write(buf.subarray(0, bytesRead));
        }
        accumulated += decoder.end();
      } finally {
        await handle.close();
      }

      const endsWithNewline = accumulated.endsWith('\n') || accumulated.endsWith('\r');
      const splitLines = accumulated.split(/\r?\n/);
      this.partialLine = endsWithNewline ? '' : (splitLines.pop() ?? '');

      for (const rawLine of splitLines) {
        const line = rawLine.trim();
        if (line) {
          this.processLine(line);
        }
      }
    } catch {
      // Arquivo latest.log pode nao existir ainda nesta instancia
    } finally {
      this.polling = false;
    }
  }

  private processLine(line: string): void {
    // 1) Ignora linhas de bootstrap/carregamento de mods (evita falsos positivos com "thehordes")
    if (MODLOADING_NOISE_RE.test(line)) {
      return;
    }

    // 2) Extrai mensagens de [CHAT] do cliente Forge
    const chatMatch = /\[CHAT\]\s*(.+)$/i.exec(line);
    if (chatMatch) {
      const chatText = chatMatch[1].trim();
      this.pushRecentLine(`[CHAT] ${chatText}`);

      const cmdMatch = /^(?:<([^>]+)>\s*|\[[^\]]+\]\s*)?!(print|ia|analisar)\b(.*)$/i.exec(chatText);
      if (cmdMatch) {
        const player = cmdMatch[1]?.trim();
        const command = `!${cmdMatch[2].toLowerCase()}${(cmdMatch[3] || '').trimEnd()}`;
        this.emit('gameEvent', {
          eventType: 'chat_command',
          player,
          message: command,
          telemetry: this.getTelemetrySnapshot(),
        });
        return;
      }

      if (HORDE_GAMEPLAY_RE.test(chatText)) {
        this.emit('gameEvent', {
          eventType: 'horde_warning',
          message: chatText.slice(0, 300),
          telemetry: this.getTelemetrySnapshot(),
        });
      }
      return;
    }

    // 3) Alertas reais de horda / Lua de Sangue fora do [CHAT] (ex: mensagens de servidor)
    if (HORDE_GAMEPLAY_RE.test(line)) {
      this.pushRecentLine(line);
      this.emit('gameEvent', {
        eventType: 'horde_warning',
        message: line.slice(0, 300),
        telemetry: this.getTelemetrySnapshot(),
      });
      return;
    }

    // 4) Erros graves de runtime
    if (SEVERE_RUNTIME_RE.test(line)) {
      this.pushRecentLine(line);
      this.emit('gameEvent', {
        eventType: 'log_alert',
        message: line.slice(0, 300),
        telemetry: this.getTelemetrySnapshot(),
      });
    }
  }

  private pushRecentLine(line: string): void {
    this.recentLogLines = [...this.recentLogLines.slice(-11), line.slice(0, 220)];
  }
}

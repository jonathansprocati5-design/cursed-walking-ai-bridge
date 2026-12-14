import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import mineflayer, { type Bot } from 'mineflayer';
import type { GameTelemetrySnapshot } from './protocol.js';

export interface MineflayerOptions {
  enabled: boolean;
  host: string;
  port: number;
  username: string;
  version: string;
  logPath?: string;
}

export class MineflayerConnector extends EventEmitter {
  private readonly options: MineflayerOptions;
  private bot: Bot | null = null;
  private stopped = false;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private reconnectAttempts = 0;
  private logPollTimer: NodeJS.Timeout | null = null;
  private lastLogSize = 0;
  private recentLogLines: string[] = [];

  constructor(options: MineflayerOptions) {
    super();
    this.options = options;
  }

  async start(): Promise<void> {
    this.stopped = false;
    if (this.options.logPath) {
      this.startLogTailer(this.options.logPath);
    }
    if (this.options.enabled) {
      this.connectMineflayer();
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.logPollTimer) {
      clearInterval(this.logPollTimer);
      this.logPollTimer = null;
    }
    if (this.bot) {
      try {
        this.bot.quit('Bridge shutting down');
      } catch {
        // ignore
      }
      this.bot = null;
    }
  }

  getTelemetrySnapshot(): GameTelemetrySnapshot | undefined {
    if (!this.bot && this.recentLogLines.length === 0) {
      return undefined;
    }

    const threats = this.bot
      ? Object.values(this.bot.entities)
          .filter((e) => e !== this.bot?.entity && (e.type === 'mob' || e.type === 'hostile'))
          .slice(0, 6)
          .map((e) => e.name || 'mob')
      : [];

    const worldAge = this.bot?.time?.age ?? 0;
    const worldDay = worldAge > 0 ? Math.floor(worldAge / 24000) : undefined;

    return {
      player: this.bot?.username,
      worldDay,
      timeOfDay: this.bot?.time?.timeOfDay,
      health: this.bot?.health,
      food: this.bot?.food,
      position: this.bot?.entity?.position
        ? {
            x: this.bot.entity.position.x,
            y: this.bot.entity.position.y,
            z: this.bot.entity.position.z,
          }
        : undefined,
      dimension: this.bot?.game?.dimension,
      nearbyThreats: threats,
      recentLogLines: this.recentLogLines.slice(-6),
    };
  }

  private connectMineflayer(): void {
    if (this.stopped) return;

    try {
      const bot = mineflayer.createBot({
        host: this.options.host,
        port: this.options.port,
        username: this.options.username,
        version: this.options.version,
        auth: 'offline',
      });

      this.bot = bot;

      bot.once('spawn', () => {
        this.reconnectAttempts = 0;
        console.log(
          `[Mineflayer] Bot observador conectado em ${this.options.host}:${this.options.port}`
        );
        this.emit('gameEvent', {
          eventType: 'telemetry',
          message: `Bot observador ${bot.username} conectado no servidor.`,
          telemetry: this.getTelemetrySnapshot(),
        });
      });

      bot.on('chat', (username, message) => {
        if (username === bot.username) return;
        const trimmed = message.trim();
        if (/^!(print|ia|analisar)\b/i.test(trimmed)) {
          this.emit('gameEvent', {
            eventType: 'chat_command',
            player: username,
            message: trimmed,
            telemetry: this.getTelemetrySnapshot(),
          });
        }
      });

      bot.on('error', (err) => {
        console.error('[Mineflayer] Erro:', err.message);
      });

      bot.on('end', () => {
        this.bot = null;
        if (!this.stopped) {
          this.scheduleReconnect();
        }
      });
    } catch (err) {
      console.error('[Mineflayer] Falha ao iniciar:', err);
      this.scheduleReconnect();
    }
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    this.reconnectAttempts += 1;
    const delayMs = Math.min(30_000, 2_000 * Math.pow(2, Math.min(this.reconnectAttempts - 1, 4)));
    console.log(`[Mineflayer] Reconectando em ${Math.round(delayMs / 1000)}s...`);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connectMineflayer();
    }, delayMs);
    this.reconnectTimer.unref();
  }

  private startLogTailer(logPath: string): void {
    const resolved = path.resolve(logPath);
    this.logPollTimer = setInterval(async () => {
      try {
        const stat = await fs.stat(resolved);
        if (this.lastLogSize === 0 || stat.size < this.lastLogSize) {
          this.lastLogSize = stat.size;
          return;
        }
        if (stat.size === this.lastLogSize) return;

        const handle = await fs.open(resolved, 'r');
        try {
          const length = stat.size - this.lastLogSize;
          const buf = Buffer.alloc(Math.min(length, 64 * 1024));
          await handle.read(buf, 0, buf.length, this.lastLogSize);
          this.lastLogSize = stat.size;

          const lines = buf
            .toString('utf8')
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter(Boolean);

          for (const line of lines) {
            this.recentLogLines = [...this.recentLogLines.slice(-15), line];
            if (/(horde|blood moon|error|exception|fatal)/i.test(line)) {
              this.emit('gameEvent', {
                eventType: /horde|blood moon/i.test(line) ? 'horde_warning' : 'log_alert',
                message: line.slice(0, 300),
                telemetry: this.getTelemetrySnapshot(),
              });
            }
          }
        } finally {
          await handle.close();
        }
      } catch {
        // Arquivo de log pode nao existir ainda
      }
    }, 2_000);
    this.logPollTimer.unref();
  }
}

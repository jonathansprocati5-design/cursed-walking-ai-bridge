import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import chokidar, { type FSWatcher } from 'chokidar';

export interface WatchedScreenshot {
  filePath: string;
  filename: string;
  mimeType: string;
  imageBuffer: Buffer;
}

const DEDUPE_TTL_MS = 2_000;
const CACHE_ENTRY_MAX_AGE_MS = 60_000;

export class ScreenshotWatcher extends EventEmitter {
  private readonly screenshotsDir: string;
  private watcher: FSWatcher | null = null;
  private cleanupTimer: NodeJS.Timeout | null = null;
  private readonly recentlyProcessed = new Map<string, number>();

  constructor(screenshotsDir: string) {
    super();
    this.screenshotsDir = path.resolve(screenshotsDir);
  }

  getCacheSize(): number {
    return this.recentlyProcessed.size;
  }

  pruneRecentlyProcessed(now = Date.now()): void {
    for (const [filePath, ts] of this.recentlyProcessed.entries()) {
      if (now - ts > CACHE_ENTRY_MAX_AGE_MS) {
        this.recentlyProcessed.delete(filePath);
      }
    }
  }

  async start(): Promise<void> {
    if (this.watcher) return;

    await fs.mkdir(this.screenshotsDir, { recursive: true }).catch(() => {});

    this.watcher = chokidar.watch(this.screenshotsDir, {
      ignoreInitial: true,
      depth: 0,
      awaitWriteFinish: {
        stabilityThreshold: 250,
        pollInterval: 80,
      },
    });

    this.watcher.on('add', (filePath) => {
      this.handleFile(filePath).catch((err) => {
        console.error('[ScreenshotWatcher] Erro ao processar print:', err);
      });
    });

    this.watcher.on('error', (err) => {
      console.error('[ScreenshotWatcher] Erro no observador de arquivos:', err);
    });

    this.cleanupTimer = setInterval(() => {
      this.pruneRecentlyProcessed();
    }, 60_000);
    this.cleanupTimer.unref();

    console.log(`[ScreenshotWatcher] Monitorando pasta: ${this.screenshotsDir}`);
  }

  async stop(): Promise<void> {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = null;
    }
    this.recentlyProcessed.clear();
    if (!this.watcher) return;
    await this.watcher.close();
    this.watcher = null;
  }

  private async handleFile(filePath: string): Promise<void> {
    const ext = path.extname(filePath).toLowerCase();
    if (!['.png', '.jpg', '.jpeg', '.webp'].includes(ext)) {
      return;
    }

    const now = Date.now();
    if (this.recentlyProcessed.size > 200) {
      this.pruneRecentlyProcessed(now);
    }

    const last = this.recentlyProcessed.get(filePath) || 0;
    if (now - last < DEDUPE_TTL_MS) {
      return;
    }
    this.recentlyProcessed.set(filePath, now);

    const imageBuffer = await fs.readFile(filePath);
    if (imageBuffer.length < 64) {
      return;
    }

    const mimeType =
      ext === '.jpg' || ext === '.jpeg'
        ? 'image/jpeg'
        : ext === '.webp'
          ? 'image/webp'
          : 'image/png';

    const event: WatchedScreenshot = {
      filePath,
      filename: path.basename(filePath),
      mimeType,
      imageBuffer,
    };

    this.emit('screenshot', event);
  }
}

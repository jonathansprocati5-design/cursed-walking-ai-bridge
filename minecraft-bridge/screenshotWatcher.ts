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

export class ScreenshotWatcher extends EventEmitter {
  private readonly screenshotsDir: string;
  private watcher: FSWatcher | null = null;
  private readonly recentlyProcessed = new Map<string, number>();

  constructor(screenshotsDir: string) {
    super();
    this.screenshotsDir = path.resolve(screenshotsDir);
  }

  async start(): Promise<void> {
    if (this.watcher) return;

    await fs.mkdir(this.screenshotsDir, { recursive: true }).catch(() => {});

    this.watcher = chokidar.watch(this.screenshotsDir, {
      ignoreInitial: true,
      depth: 0,
      awaitWriteFinish: {
        stabilityThreshold: 400,
        pollInterval: 100,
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

    console.log(`[ScreenshotWatcher] Monitorando pasta: ${this.screenshotsDir}`);
  }

  async stop(): Promise<void> {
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
    const last = this.recentlyProcessed.get(filePath) || 0;
    if (now - last < 2_000) {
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

import { EventEmitter } from 'node:events';
import http from 'node:http';
import { WebSocket } from 'ws';
import { optimizeImageForVision } from '../ai-core/imageOptimizer.js';
import type { CaptureMode } from '../ai-core/types.js';
import { captureMinecraftScreen } from './desktopCapture.js';
import { MinecraftLogReader } from './logReader.js';
import { parseBridgeMessage, type BridgeMessage } from './protocol.js';
import { ScreenshotWatcher, type WatchedScreenshot } from './screenshotWatcher.js';

export interface BridgeAgentOptions {
  wsUrl: string;
  authToken: string;
  screenshotsDir: string;
  captureMode: CaptureMode;
  watchAutoAnalyze: boolean;
  hotkeyPort?: number;
  reconnectBaseMs?: number;
  clientName?: string;
  logPath?: string;
  maxImageWidth?: number;
  maxImageHeight?: number;
  imageQuality?: number;
}

export class BridgeAgent extends EventEmitter {
  private readonly options: BridgeAgentOptions;
  private ws: WebSocket | null = null;
  private authenticated = false;
  private stopped = false;
  private reconnectAttempts = 0;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private watcher: ScreenshotWatcher | null = null;
  private logReader: MinecraftLogReader | null = null;
  private hotkeyServer: http.Server | null = null;

  constructor(options: BridgeAgentOptions) {
    super();
    this.options = options;
  }

  isConnected(): boolean {
    return this.authenticated && this.ws?.readyState === WebSocket.OPEN;
  }

  async start(): Promise<void> {
    this.stopped = false;

    if (this.options.watchAutoAnalyze) {
      this.watcher = new ScreenshotWatcher(this.options.screenshotsDir);
      this.watcher.on('screenshot', (shot: WatchedScreenshot) => {
        this.prepareAndSendScreenshot({
          filename: shot.filename,
          mimeType: shot.mimeType,
          imageBuffer: shot.imageBuffer,
          source: 'watcher',
        }).catch((err) => {
          console.error('[BridgeAgent] Erro ao otimizar/enviar screenshot:', err);
        });
      });
      await this.watcher.start();
    }

    this.logReader = new MinecraftLogReader({
      logPath: this.options.logPath,
      screenshotsDir: this.options.screenshotsDir,
    });
    if (this.logReader.getLogPath()) {
      this.logReader.on('gameEvent', (evt) => {
        this.sendMessage({
          type: 'game_event',
          eventType: evt.eventType,
          message: evt.message,
          player: evt.player,
          telemetry: evt.telemetry,
        });
      });
      await this.logReader.start();
    }

    if (this.options.hotkeyPort && this.options.hotkeyPort > 0) {
      await this.startHotkeyEndpoint(this.options.hotkeyPort);
    }

    this.connectWebSocket();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    if (this.watcher) {
      await this.watcher.stop();
      this.watcher = null;
    }

    if (this.logReader) {
      await this.logReader.stop();
      this.logReader = null;
    }

    if (this.hotkeyServer) {
      await new Promise<void>((resolve) => {
        this.hotkeyServer!.close(() => resolve());
      });
      this.hotkeyServer = null;
    }

    if (this.ws) {
      try {
        if (this.ws.readyState === WebSocket.OPEN) {
          this.ws.close(1000, 'Agent stopping');
        } else if (this.ws.readyState === WebSocket.CONNECTING) {
          this.ws.terminate();
        }
      } catch {
        // ignore
      }
      this.ws = null;
    }
    this.authenticated = false;
  }

  async triggerCapture(options?: {
    requestId?: string;
    prompt?: string;
    speakInCall?: boolean;
    source?: 'command' | 'hotkey';
  }): Promise<boolean> {
    const captured = await captureMinecraftScreen(
      this.options.screenshotsDir,
      this.options.captureMode
    );

    return this.prepareAndSendScreenshot({
      requestId: options?.requestId,
      filename: captured.filename,
      mimeType: captured.mimeType,
      imageBuffer: captured.buffer,
      prompt: options?.prompt,
      speakInCall: options?.speakInCall,
      source: options?.source || 'command',
    });
  }

  async prepareAndSendScreenshot(params: {
    requestId?: string;
    filename: string;
    mimeType: string;
    imageBuffer: Buffer;
    prompt?: string;
    speakInCall?: boolean;
    source: 'watcher' | 'command' | 'hotkey';
  }): Promise<boolean> {
    const optimized = await optimizeImageForVision(params.imageBuffer, {
      filename: params.filename,
      mimeType: params.mimeType,
      maxWidth: this.options.maxImageWidth,
      maxHeight: this.options.maxImageHeight,
      quality: this.options.imageQuality,
    });

    return this.sendScreenshot({
      ...params,
      filename: optimized.filename,
      mimeType: optimized.mimeType,
      imageBuffer: optimized.buffer,
    });
  }

  sendScreenshot(params: {
    requestId?: string;
    filename: string;
    mimeType: string;
    imageBuffer: Buffer;
    prompt?: string;
    speakInCall?: boolean;
    source: 'watcher' | 'command' | 'hotkey';
  }): boolean {
    return this.sendMessage({
      type: 'screenshot',
      requestId: params.requestId,
      filename: params.filename,
      mimeType: params.mimeType,
      imageBase64: params.imageBuffer.toString('base64'),
      prompt: params.prompt,
      speakInCall: params.speakInCall,
      source: params.source,
      telemetry: this.logReader?.getTelemetrySnapshot(),
    });
  }

  private connectWebSocket(): void {
    if (this.stopped) return;

    const ws = new WebSocket(this.options.wsUrl, {
      headers: {
        Authorization: `Bearer ${this.options.authToken}`,
      },
    });
    this.ws = ws;
    this.authenticated = false;

    ws.on('open', () => {
      this.sendMessage({
        type: 'auth',
        token: this.options.authToken,
        clientName: this.options.clientName || 'cursed-walking-agent',
        platform: process.platform,
      });
    });

    ws.on('message', (raw) => {
      const msg = parseBridgeMessage(raw as Buffer);
      if (!msg) return;

      if (msg.type === 'auth_ok') {
        this.authenticated = true;
        this.reconnectAttempts = 0;
        console.log(`[BridgeAgent] Conectado e autenticado no servidor (${this.options.wsUrl})`);
        this.emit('connected', msg);
        return;
      }

      if (msg.type === 'ping') {
        this.sendMessage({ type: 'pong', ts: Date.now() });
        return;
      }

      if (msg.type === 'request_screenshot') {
        this.triggerCapture({
          requestId: msg.requestId,
          prompt: msg.prompt,
          speakInCall: msg.speakInCall,
          source: 'command',
        }).catch((err) => {
          this.sendMessage({
            type: 'error',
            requestId: msg.requestId,
            message: err instanceof Error ? err.message : 'Screenshot capture failed',
          });
        });
      }
    });

    ws.on('close', (code) => {
      this.authenticated = false;
      this.ws = null;
      this.emit('disconnected', code);
      if (!this.stopped && code !== 4003) {
        this.scheduleReconnect();
      }
    });

    ws.on('error', (err) => {
      console.error(`[BridgeAgent] Erro WebSocket: ${err.message}`);
    });
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    this.reconnectAttempts += 1;
    const baseMs = this.options.reconnectBaseMs ?? 1_000;
    const delayMs = Math.min(30_000, baseMs * Math.pow(2, Math.min(this.reconnectAttempts - 1, 5)));
    console.log(`[BridgeAgent] Tentando reconectar em ${Math.round(delayMs / 1000)}s...`);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connectWebSocket();
    }, delayMs);
    this.reconnectTimer.unref();
  }

  private sendMessage(message: BridgeMessage): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return false;
    }
    this.ws.send(JSON.stringify(message));
    return true;
  }

  private async startHotkeyEndpoint(port: number): Promise<void> {
    this.hotkeyServer = http.createServer((req, res) => {
      if (req.url?.startsWith('/hotkey/capture')) {
        this.triggerCapture({
          source: 'hotkey',
          speakInCall: true,
        })
          .then((sent) => {
            if (!sent) {
              res.writeHead(503, { 'Content-Type': 'application/json' });
              res.end(
                JSON.stringify({ ok: false, error: 'Bridge desconectada: captura nao enviada' })
              );
              return;
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, triggered: true }));
          })
          .catch((err) => {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({ error: err instanceof Error ? err.message : 'Capture error' })
            );
          });
        return;
      }

      if (req.url?.startsWith('/hotkey/ptt')) {
        const sent = this.sendMessage({
          type: 'game_event',
          eventType: 'ptt_trigger',
          message: 'Hotkey F9 Push-to-Talk acionado',
        });
        this.emit('pttTrigger');
        res.writeHead(sent ? 200 : 503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: sent, ptt: true }));
        return;
      }

      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not found' }));
    });

    await new Promise<void>((resolve) => {
      this.hotkeyServer!.once('error', (err) => {
        console.warn(`[BridgeAgent] Porta de atalho ${port} indisponivel: ${err.message}`);
        this.hotkeyServer = null;
        resolve();
      });
      this.hotkeyServer!.listen(port, '127.0.0.1', () => {
        console.log(
          `[BridgeAgent] Endpoint de atalho local ativo em http://127.0.0.1:${port}/hotkey/capture`
        );
        resolve();
      });
    });
  }
}

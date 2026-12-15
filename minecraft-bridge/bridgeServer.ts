import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import {
  parseBridgeMessage,
  sanitizeScreenshotPayload,
  type BridgeMessage,
  type GameTelemetrySnapshot,
  type ScreenshotPayload,
} from './protocol.js';

interface ConnectedAgent {
  id: string;
  ws: WebSocket;
  authenticated: boolean;
  clientName: string;
  platform: string;
  isAlive: boolean;
  connectedAt: number;
}

interface PendingCaptureRequest {
  agentId: string;
  resolve: (payload: ScreenshotPayload) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export interface BridgeServerOptions {
  host: string;
  port: number;
  authToken: string;
  heartbeatMs?: number;
}

export class BridgeServer extends EventEmitter {
  private readonly options: BridgeServerOptions;
  private httpServer: http.Server | null = null;
  private wss: WebSocketServer | null = null;
  private readonly agents = new Map<string, ConnectedAgent>();
  private readonly pendingCaptures = new Map<string, PendingCaptureRequest>();
  // requestIds expirados: resposta tardia nao deve virar screenshot espontaneo.
  private readonly expiredCaptureIds = new Map<string, number>();
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private latestTelemetry: GameTelemetrySnapshot | undefined;

  constructor(options: BridgeServerOptions) {
    super();
    this.options = options;
  }

  getPort(): number {
    const addr = this.httpServer?.address();
    if (addr && typeof addr === 'object') {
      return addr.port;
    }
    return this.options.port;
  }

  getConnectedAgentCount(): number {
    let count = 0;
    for (const agent of this.agents.values()) {
      if (agent.authenticated && agent.ws.readyState === WebSocket.OPEN) {
        count += 1;
      }
    }
    return count;
  }

  getLatestTelemetry(): GameTelemetrySnapshot | undefined {
    return this.latestTelemetry;
  }

  async start(): Promise<number> {
    if (this.httpServer) {
      return this.getPort();
    }

    this.httpServer = http.createServer((req, res) => {
      this.handleHttpRequest(req, res).catch((err) => {
        console.error('[BridgeServer] Erro HTTP:', err);
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Internal server error' }));
        }
      });
    });

    this.wss = new WebSocketServer({
      server: this.httpServer,
      maxPayload: 25 * 1024 * 1024,
    });

    this.wss.on('connection', (ws, req) => {
      this.handleWebSocketConnection(ws, req);
    });

    const heartbeatInterval = this.options.heartbeatMs ?? 15_000;
    this.heartbeatTimer = setInterval(() => {
      for (const [id, agent] of this.agents.entries()) {
        if (!agent.isAlive) {
          agent.ws.terminate();
          this.agents.delete(id);
          continue;
        }
        agent.isAlive = false;
        if (agent.ws.readyState === WebSocket.OPEN) {
          this.sendJson(agent.ws, { type: 'ping', ts: Date.now() });
        }
      }
    }, heartbeatInterval);
    this.heartbeatTimer.unref();

    await new Promise<void>((resolve, reject) => {
      this.httpServer!.once('error', reject);
      this.httpServer!.listen(this.options.port, this.options.host, () => {
        this.httpServer!.off('error', reject);
        resolve();
      });
    });

    const boundPort = this.getPort();
    console.log(
      `[BridgeServer] WebSocket & HTTP ativos em ws://${this.options.host}:${boundPort}`
    );
    return boundPort;
  }

  async stop(): Promise<void> {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }

    for (const pending of this.pendingCaptures.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error('BridgeServer encerrado.'));
    }
    this.pendingCaptures.clear();
    this.expiredCaptureIds.clear();

    for (const agent of this.agents.values()) {
      try {
        agent.ws.close(1000, 'Server shutting down');
      } catch {
        // ignore
      }
    }
    this.agents.clear();

    if (this.wss) {
      await new Promise<void>((resolve) => {
        this.wss!.close(() => resolve());
      });
      this.wss = null;
    }

    if (this.httpServer) {
      await new Promise<void>((resolve) => {
        this.httpServer!.close(() => resolve());
      });
      this.httpServer = null;
    }
  }

  private getOrderedCaptureCandidates(): ConnectedAgent[] {
    return [...this.agents.values()]
      .filter((a) => a.authenticated && a.ws.readyState === WebSocket.OPEN)
      .sort((a, b) => {
        // Prioriza agente remoto do PC do jogador sobre o agente embutido local
        const aLocal = a.clientName === 'local-embedded-agent' ? 1 : 0;
        const bLocal = b.clientName === 'local-embedded-agent' ? 1 : 0;
        if (aLocal !== bLocal) return aLocal - bLocal;
        // Em empate, escolhe a conexao mais recente
        return b.connectedAt - a.connectedAt;
      });
  }

  private rememberExpiredCapture(requestId: string): void {
    const now = Date.now();
    for (const [id, expiresAt] of this.expiredCaptureIds.entries()) {
      if (expiresAt <= now) this.expiredCaptureIds.delete(id);
    }
    this.expiredCaptureIds.set(requestId, now + 60_000);
  }

  private isExpiredCapture(requestId: string): boolean {
    const expiresAt = this.expiredCaptureIds.get(requestId);
    if (expiresAt === undefined) return false;
    if (expiresAt <= Date.now()) {
      this.expiredCaptureIds.delete(requestId);
      return false;
    }
    return true;
  }

  private requestCaptureFromAgent(
    agent: ConnectedAgent,
    options?: { prompt?: string; speakInCall?: boolean; timeoutMs?: number }
  ): Promise<ScreenshotPayload> {
    const requestId = crypto.randomUUID();
    const timeoutMs = options?.timeoutMs ?? 6_000;

    return new Promise<ScreenshotPayload>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingCaptures.delete(requestId);
        this.rememberExpiredCapture(requestId);
        reject(
          new Error(
            `Tempo esgotado aguardando captura do agente "${agent.clientName}".`
          )
        );
      }, timeoutMs);
      timer.unref();

      this.pendingCaptures.set(requestId, {
        agentId: agent.id,
        resolve,
        reject,
        timer,
      });

      this.sendJson(agent.ws, {
        type: 'request_screenshot',
        requestId,
        prompt: options?.prompt,
        speakInCall: options?.speakInCall,
      });
    });
  }

  async requestCapture(options?: {
    prompt?: string;
    speakInCall?: boolean;
    timeoutMs?: number;
  }): Promise<ScreenshotPayload> {
    const candidates = this.getOrderedCaptureCandidates();

    if (candidates.length === 0) {
      throw new Error(
        'Nenhum agente do Minecraft conectado na ponte WebSocket. Inicie o agente ou envie uma imagem diretamente.'
      );
    }

    let lastError: Error | null = null;
    for (const candidate of candidates) {
      if (candidate.ws.readyState !== WebSocket.OPEN) continue;
      try {
        return await this.requestCaptureFromAgent(candidate, options);
      } catch (err) {
        lastError = err instanceof Error ? err : new Error(String(err));
      }
    }

    throw lastError || new Error('Falha ao capturar tela pelos agentes conectados.');
  }

  private handleWebSocketConnection(ws: WebSocket, req: http.IncomingMessage): void {
    const id = crypto.randomUUID();
    const headerToken = this.extractTokenFromRequest(req);
    const preAuthenticated = this.isValidToken(headerToken);

    const agent: ConnectedAgent = {
      id,
      ws,
      authenticated: preAuthenticated,
      clientName: 'minecraft-agent',
      platform: 'unknown',
      isAlive: true,
      connectedAt: Date.now(),
    };

    this.agents.set(id, agent);

    if (preAuthenticated) {
      this.sendJson(ws, { type: 'auth_ok', clientId: id, serverTime: Date.now() });
      this.emit('agentConnected', { clientId: id, clientName: agent.clientName });
    }

    const authTimeout = setTimeout(() => {
      if (!agent.authenticated) {
        this.sendJson(ws, { type: 'error', message: 'Authentication timeout' });
        ws.close(4001, 'Authentication timeout');
      }
    }, 5_000);
    authTimeout.unref();

    ws.on('message', (data) => {
      agent.isAlive = true;
      const msg = parseBridgeMessage(data as Buffer);
      if (!msg) {
        this.sendJson(ws, { type: 'error', message: 'Invalid JSON protocol frame' });
        return;
      }

      if (msg.type === 'ping') {
        this.sendJson(ws, { type: 'pong', ts: Date.now() });
        return;
      }

      if (msg.type === 'pong') {
        return;
      }

      if (msg.type === 'auth') {
        if (!this.isValidToken(msg.token)) {
          this.sendJson(ws, { type: 'error', message: 'Invalid bridge auth token' });
          ws.close(4003, 'Invalid auth token');
          return;
        }
        clearTimeout(authTimeout);
        const wasAuthenticated = agent.authenticated;
        agent.authenticated = true;
        agent.clientName = msg.clientName || 'minecraft-agent';
        agent.platform = msg.platform || 'unknown';
        agent.connectedAt = Date.now();
        if (!wasAuthenticated) {
          this.sendJson(ws, { type: 'auth_ok', clientId: id, serverTime: Date.now() });
          this.emit('agentConnected', { clientId: id, clientName: agent.clientName });
        }
        return;
      }

      if (!agent.authenticated) {
        this.sendJson(ws, { type: 'error', message: 'Authenticate first' });
        ws.close(4003, 'Unauthenticated');
        return;
      }

      if (msg.type === 'screenshot') {
        if (msg.telemetry) {
          this.latestTelemetry = msg.telemetry;
        }
        if (msg.requestId && this.pendingCaptures.has(msg.requestId)) {
          const pending = this.pendingCaptures.get(msg.requestId)!;
          // So o agente esperado pode resolver a captura pendente.
          if (pending.agentId !== id) return;
          clearTimeout(pending.timer);
          this.pendingCaptures.delete(msg.requestId);
          pending.resolve(msg);
          return;
        }
        if (msg.requestId && this.isExpiredCapture(msg.requestId)) {
          return; // resposta tardia apos timeout/fallback: descarta
        }
        this.emit('screenshot', msg);
        return;
      }

      if (msg.type === 'game_event') {
        if (msg.telemetry) {
          this.latestTelemetry = msg.telemetry;
        }
        this.emit('gameEvent', msg);
        return;
      }

      if (msg.type === 'error' && msg.requestId && this.pendingCaptures.has(msg.requestId)) {
        const pending = this.pendingCaptures.get(msg.requestId)!;
        if (pending.agentId !== id) return;
        clearTimeout(pending.timer);
        this.pendingCaptures.delete(msg.requestId);
        pending.reject(new Error(msg.message));
      }
    });

    ws.on('close', () => {
      clearTimeout(authTimeout);
      const removed = this.agents.get(id);
      this.agents.delete(id);

      // Falha rapida em capturas pendentes desse agente para tentar fallback imediatamente
      for (const [reqId, pending] of this.pendingCaptures.entries()) {
        if (pending.agentId === id) {
          clearTimeout(pending.timer);
          this.pendingCaptures.delete(reqId);
          pending.reject(
            new Error(`Agente "${removed?.clientName || id}" desconectou durante a captura.`)
          );
        }
      }

      if (removed?.authenticated) {
        this.emit('agentDisconnected', { clientId: id, clientName: removed.clientName });
      }
    });

    ws.on('error', (err) => {
      console.error(`[BridgeServer] Erro no socket ${id}:`, err.message);
    });
  }

  private async handleHttpRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): Promise<void> {
    const url = req.url || '/';

    if (req.method === 'GET' && url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          port: this.getPort(),
          connectedAgents: this.getConnectedAgentCount(),
          hasTelemetry: Boolean(this.latestTelemetry),
        })
      );
      return;
    }

    const token = this.extractTokenFromRequest(req);
    if (!this.isValidToken(token)) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Unauthorized bridge token' }));
      return;
    }

    if (req.method === 'POST' && url === '/api/screenshot') {
      const body = await readJsonBody(req);
      const payload = sanitizeScreenshotPayload({ ...body, source: 'http' });
      if (!payload) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            error: 'Invalid screenshot payload: imageBase64 (string) and image mimeType are required',
          })
        );
        return;
      }
      if (!payload.telemetry) {
        payload.telemetry = this.latestTelemetry;
      }

      this.emit('screenshot', payload);
      res.writeHead(202, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ accepted: true, filename: payload.filename }));
      return;
    }

    if (req.method === 'POST' && url === '/api/trigger-capture') {
      const body = await readJsonBody(req);
      try {
        const captured = await this.requestCapture({
          prompt: typeof body.prompt === 'string' ? body.prompt : undefined,
          speakInCall: Boolean(body.speakInCall),
        });
        this.emit('screenshot', captured);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, filename: captured.filename }));
      } catch (err) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({ error: err instanceof Error ? err.message : 'Capture failed' })
        );
      }
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
  }

  private extractTokenFromRequest(req: http.IncomingMessage): string {
    const authHeader = req.headers.authorization || '';
    if (authHeader.startsWith('Bearer ')) {
      return authHeader.slice(7).trim();
    }
    const headerToken = req.headers['x-bridge-token'];
    if (typeof headerToken === 'string') {
      return headerToken.trim();
    }
    return '';
  }

  private isValidToken(candidate: string): boolean {
    if (!this.options.authToken) return true;
    return Boolean(candidate) && candidate === this.options.authToken;
  }

  private sendJson(ws: WebSocket, message: BridgeMessage): void {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(message));
    }
  }
}

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  const maxBytes = 25 * 1024 * 1024;

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buf.length;
    if (totalBytes > maxBytes) {
      throw new Error('Payload too large');
    }
    chunks.push(buf);
  }

  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {};
  return JSON.parse(text) as Record<string, unknown>;
}

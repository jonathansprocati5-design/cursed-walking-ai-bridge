export interface GameTelemetrySnapshot {
  player?: string;
  worldDay?: number;
  timeOfDay?: number;
  health?: number;
  food?: number;
  position?: { x: number; y: number; z: number };
  dimension?: string;
  nearbyThreats?: string[];
  recentLogLines?: string[];
}

export interface ScreenshotPayload {
  requestId?: string;
  filename: string;
  mimeType: string;
  imageBase64: string;
  prompt?: string;
  speakInCall?: boolean;
  source: 'watcher' | 'command' | 'hotkey' | 'http';
  telemetry?: GameTelemetrySnapshot;
}

export type BridgeMessage =
  | {
      type: 'auth';
      token: string;
      clientName?: string;
      platform?: string;
    }
  | {
      type: 'auth_ok';
      clientId: string;
      serverTime: number;
    }
  | ({
      type: 'screenshot';
    } & ScreenshotPayload)
  | {
      type: 'request_screenshot';
      requestId: string;
      prompt?: string;
      speakInCall?: boolean;
    }
  | {
      type: 'game_event';
      eventType:
        | 'chat_command'
        | 'player_death'
        | 'horde_warning'
        | 'log_alert'
        | 'telemetry'
        | 'ptt_trigger';
      message: string;
      player?: string;
      telemetry?: GameTelemetrySnapshot;
    }
  | {
      type: 'ping';
      ts: number;
    }
  | {
      type: 'pong';
      ts: number;
    }
  | {
      type: 'error';
      message: string;
      requestId?: string;
    };

const MAX_IMAGE_BASE64_CHARS = 24 * 1024 * 1024;
const ALLOWED_SCREENSHOT_MIME = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const SCREENSHOT_SOURCES = new Set(['watcher', 'command', 'hotkey', 'http']);
const GAME_EVENT_TYPES = new Set([
  'chat_command',
  'player_death',
  'horde_warning',
  'log_alert',
  'telemetry',
  'ptt_trigger',
]);

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function boundedString(value: unknown, maxChars: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.slice(0, maxChars);
  return trimmed.length > 0 ? trimmed : undefined;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function boundedStringArray(
  value: unknown,
  maxItems: number,
  maxChars: number
): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items = value
    .filter((item): item is string => typeof item === 'string')
    .slice(0, maxItems)
    .map((item) => item.slice(0, maxChars));
  return items.length > 0 ? items : undefined;
}

/** Normaliza telemetria de origem nao confiavel; tipos errados sao descartados. */
export function sanitizeTelemetry(value: unknown): GameTelemetrySnapshot | undefined {
  const raw = asRecord(value);
  if (!raw) return undefined;

  const telemetry: GameTelemetrySnapshot = {};
  const player = boundedString(raw.player, 64);
  if (player) telemetry.player = player;
  const worldDay = finiteNumber(raw.worldDay);
  if (worldDay !== undefined) telemetry.worldDay = worldDay;
  const timeOfDay = finiteNumber(raw.timeOfDay);
  if (timeOfDay !== undefined) telemetry.timeOfDay = timeOfDay;
  const health = finiteNumber(raw.health);
  if (health !== undefined) telemetry.health = health;
  const food = finiteNumber(raw.food);
  if (food !== undefined) telemetry.food = food;
  const dimension = boundedString(raw.dimension, 128);
  if (dimension) telemetry.dimension = dimension;

  const position = asRecord(raw.position);
  if (position) {
    const x = finiteNumber(position.x);
    const y = finiteNumber(position.y);
    const z = finiteNumber(position.z);
    if (x !== undefined && y !== undefined && z !== undefined) {
      telemetry.position = { x, y, z };
    }
  }

  const nearbyThreats = boundedStringArray(raw.nearbyThreats, 20, 200);
  if (nearbyThreats) telemetry.nearbyThreats = nearbyThreats;
  const recentLogLines = boundedStringArray(raw.recentLogLines, 20, 500);
  if (recentLogLines) telemetry.recentLogLines = recentLogLines;

  return Object.keys(telemetry).length > 0 ? telemetry : undefined;
}

/** Valida um payload de screenshot; retorna null se invalido. */
export function sanitizeScreenshotPayload(value: unknown): ScreenshotPayload | null {
  const raw = asRecord(value);
  if (!raw) return null;

  const imageBase64 = typeof raw.imageBase64 === 'string' ? raw.imageBase64.trim() : '';
  if (!imageBase64 || imageBase64.length > MAX_IMAGE_BASE64_CHARS) return null;
  if (!/^[A-Za-z0-9+/=_-]+$/.test(imageBase64.slice(0, 4096))) return null;

  let mimeType = String(raw.mimeType || 'image/png')
    .split(';')[0]
    .trim()
    .toLowerCase();
  if (mimeType === 'image/jpg') mimeType = 'image/jpeg';
  if (!ALLOWED_SCREENSHOT_MIME.has(mimeType)) return null;

  const source = SCREENSHOT_SOURCES.has(String(raw.source))
    ? (raw.source as ScreenshotPayload['source'])
    : 'watcher';

  return {
    requestId: boundedString(raw.requestId, 128),
    filename: boundedString(raw.filename, 255) || `screenshot-${Date.now()}.png`,
    mimeType,
    imageBase64,
    prompt: boundedString(raw.prompt, 2_000),
    speakInCall: typeof raw.speakInCall === 'boolean' ? raw.speakInCall : undefined,
    source,
    telemetry: sanitizeTelemetry(raw.telemetry),
  };
}

export function parseBridgeMessage(raw: string | Buffer): BridgeMessage | null {
  try {
    const text = typeof raw === 'string' ? raw : raw.toString('utf8');
    const parsed = asRecord(JSON.parse(text));
    if (!parsed || typeof parsed.type !== 'string') {
      return null;
    }

    switch (parsed.type) {
      case 'auth': {
        if (typeof parsed.token !== 'string' || parsed.token.length > 512) return null;
        return {
          type: 'auth',
          token: parsed.token,
          clientName: boundedString(parsed.clientName, 128),
          platform: boundedString(parsed.platform, 128),
        };
      }
      case 'auth_ok': {
        const clientId = boundedString(parsed.clientId, 128);
        if (!clientId) return null;
        return { type: 'auth_ok', clientId, serverTime: finiteNumber(parsed.serverTime) ?? 0 };
      }
      case 'screenshot': {
        const payload = sanitizeScreenshotPayload(parsed);
        return payload ? { type: 'screenshot', ...payload } : null;
      }
      case 'request_screenshot': {
        const requestId = boundedString(parsed.requestId, 128);
        if (!requestId) return null;
        return {
          type: 'request_screenshot',
          requestId,
          prompt: boundedString(parsed.prompt, 2_000),
          speakInCall: typeof parsed.speakInCall === 'boolean' ? parsed.speakInCall : undefined,
        };
      }
      case 'game_event': {
        if (!GAME_EVENT_TYPES.has(String(parsed.eventType))) return null;
        const message = boundedString(parsed.message, 2_000);
        if (!message) return null;
        return {
          type: 'game_event',
          eventType: parsed.eventType as Extract<BridgeMessage, { type: 'game_event' }>['eventType'],
          message,
          player: boundedString(parsed.player, 64),
          telemetry: sanitizeTelemetry(parsed.telemetry),
        };
      }
      case 'ping':
        return { type: 'ping', ts: finiteNumber(parsed.ts) ?? Date.now() };
      case 'pong':
        return { type: 'pong', ts: finiteNumber(parsed.ts) ?? Date.now() };
      case 'error': {
        const message = boundedString(parsed.message, 1_000);
        if (!message) return null;
        return { type: 'error', message, requestId: boundedString(parsed.requestId, 128) };
      }
      default:
        return null;
    }
  } catch {
    return null;
  }
}

export function formatTelemetrySummary(telemetry?: GameTelemetrySnapshot): string {
  const safe = sanitizeTelemetry(telemetry);
  if (!safe) return '';
  const parts: string[] = [];
  if (safe.player) parts.push(`Jogador: ${safe.player}`);
  if (typeof safe.worldDay === 'number') parts.push(`Dia do Mundo: ${safe.worldDay}`);
  if (typeof safe.health === 'number') parts.push(`Vida: ${safe.health.toFixed(1)}/20`);
  if (typeof safe.food === 'number') parts.push(`Fome: ${safe.food}/20`);
  if (safe.dimension) parts.push(`Dimensao: ${safe.dimension}`);
  if (safe.position) {
    parts.push(
      `Posicao: X=${Math.round(safe.position.x)}, Y=${Math.round(
        safe.position.y
      )}, Z=${Math.round(safe.position.z)}`
    );
  }
  if (safe.nearbyThreats && safe.nearbyThreats.length > 0) {
    parts.push(`Entidades proximas: ${safe.nearbyThreats.join(', ')}`);
  }
  if (safe.recentLogLines && safe.recentLogLines.length > 0) {
    parts.push(`Logs recentes:\n${safe.recentLogLines.join('\n')}`);
  }
  return parts.join(' | ');
}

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

export function parseBridgeMessage(raw: string | Buffer): BridgeMessage | null {
  try {
    const text = typeof raw === 'string' ? raw : raw.toString('utf8');
    const parsed = JSON.parse(text) as Partial<BridgeMessage>;
    if (!parsed || typeof parsed.type !== 'string') {
      return null;
    }
    return parsed as BridgeMessage;
  } catch {
    return null;
  }
}

export function formatTelemetrySummary(telemetry?: GameTelemetrySnapshot): string {
  if (!telemetry) return '';
  const parts: string[] = [];
  if (telemetry.player) parts.push(`Jogador: ${telemetry.player}`);
  if (typeof telemetry.worldDay === 'number') parts.push(`Dia do Mundo: ${telemetry.worldDay}`);
  if (typeof telemetry.health === 'number') parts.push(`Vida: ${telemetry.health.toFixed(1)}/20`);
  if (typeof telemetry.food === 'number') parts.push(`Fome: ${telemetry.food}/20`);
  if (telemetry.dimension) parts.push(`Dimensao: ${telemetry.dimension}`);
  if (telemetry.position) {
    parts.push(
      `Posicao: X=${Math.round(telemetry.position.x)}, Y=${Math.round(
        telemetry.position.y
      )}, Z=${Math.round(telemetry.position.z)}`
    );
  }
  if (telemetry.nearbyThreats && telemetry.nearbyThreats.length > 0) {
    parts.push(`Entidades proximas: ${telemetry.nearbyThreats.join(', ')}`);
  }
  if (telemetry.recentLogLines && telemetry.recentLogLines.length > 0) {
    parts.push(`Logs recentes:\n${telemetry.recentLogLines.join('\n')}`);
  }
  return parts.join(' | ');
}

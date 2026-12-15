import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AudioPlayerStatus, type AudioResource } from '@discordjs/voice';
import { WebSocket } from 'ws';
import { loadConfig, normalizeGeminiModelName } from '../ai-core/config.js';
import { GeminiClient, resolveFastThinkingConfig } from '../ai-core/geminiClient.js';
import { optimizeImageForVision } from '../ai-core/imageOptimizer.js';
import { KnowledgeBase } from '../ai-core/knowledgeBase.js';
import {
  AudioCoordinator,
  type SimpleAudioPlayer,
  type SubscriptionConnection,
} from '../discord-bot/audioCoordinator.js';
import { downloadDiscordImage } from '../discord-bot/bot.js';
import { MusicManager, isBlockedMusicUrl } from '../discord-bot/musicManager.js';
import { BridgeServer } from '../minecraft-bridge/bridgeServer.js';
import {
  formatTelemetrySummary,
  parseBridgeMessage,
  type GameTelemetrySnapshot,
} from '../minecraft-bridge/protocol.js';

const MINIMAL_PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

class MockPlayer extends EventEmitter implements SimpleAudioPlayer {
  public playedCount = 0;
  play(_resource: AudioResource<unknown>): void {
    this.playedCount += 1;
  }
  pause(): boolean {
    return true;
  }
  unpause(): boolean {
    return true;
  }
  stop(): boolean {
    return true;
  }
}

test('protocol validation rejects bad types and telemetry formatting never throws', () => {
  assert.equal(parseBridgeMessage('{"type":"screenshot","imageBase64":123,"mimeType":"image/png"}'), null);
  assert.equal(
    parseBridgeMessage(
      JSON.stringify({ type: 'screenshot', imageBase64: MINIMAL_PNG_B64, mimeType: 'image/svg+xml' })
    ),
    null
  );
  assert.equal(parseBridgeMessage('{"type":"desconhecido"}'), null);
  assert.equal(parseBridgeMessage('nao-json'), null);

  const ok = parseBridgeMessage(
    JSON.stringify({
      type: 'screenshot',
      imageBase64: MINIMAL_PNG_B64,
      mimeType: 'image/jpg',
      filename: 42,
      prompt: 'x'.repeat(5_000),
      telemetry: { health: 'cheia', nearbyThreats: 'zumbi', position: { x: 1, y: 'a', z: 3 } },
    })
  );
  assert.equal(ok?.type, 'screenshot');
  if (ok?.type === 'screenshot') {
    assert.equal(ok.mimeType, 'image/jpeg');
    assert.equal(ok.prompt?.length, 2_000);
    assert.equal(ok.telemetry, undefined);
  }

  const summary = formatTelemetrySummary({
    health: '10',
    nearbyThreats: 'zumbi',
    recentLogLines: [42, 'linha ok'],
  } as unknown as GameTelemetrySnapshot);
  assert.ok(summary.includes('linha ok'));
  assert.ok(!summary.includes('Vida'));
});

test('model name normalization and gemini-2.5-pro thinking budget', () => {
  assert.equal(normalizeGeminiModelName('models/gemini-2.5-pro', 'x'), 'gemini-2.5-pro');
  assert.deepEqual(resolveFastThinkingConfig('models/gemini-2.5-pro'), { thinkingBudget: 128 });
  assert.deepEqual(resolveFastThinkingConfig('gemini-2.5-flash'), { thinkingBudget: 0 });

  const previous = process.env.GEMINI_MODEL;
  process.env.GEMINI_MODEL = 'models/gemini-2.5-pro';
  try {
    assert.equal(loadConfig().geminiModel, 'gemini-2.5-pro');
  } finally {
    if (previous === undefined) delete process.env.GEMINI_MODEL;
    else process.env.GEMINI_MODEL = previous;
  }
});

test('imageOptimizer rasterizes SVG and rejects corrupt buffers', async () => {
  const svg = Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="20"><rect width="40" height="20" fill="red"/></svg>'
  );
  const optimized = await optimizeImageForVision(svg, { filename: 'print.svg', mimeType: 'image/svg+xml' });
  assert.equal(optimized.mimeType, 'image/jpeg');
  assert.ok(optimized.filename.endsWith('.jpg'));

  await assert.rejects(
    () => optimizeImageForVision(Buffer.alloc(1024, 7), { filename: 'x.png', mimeType: 'image/png' }),
    /invalida ou corrompida/
  );
});

test('downloadDiscordImage enforces mime and size limits', async () => {
  await assert.rejects(
    () =>
      downloadDiscordImage(
        { url: 'https://cdn.example/x.svg', size: 10, contentType: 'image/svg+xml' },
        (async () => new Response('x')) as typeof fetch
      ),
    /nao suportado/
  );
  await assert.rejects(
    () =>
      downloadDiscordImage(
        { url: 'https://cdn.example/x.png', size: 50 * 1024 * 1024, contentType: 'image/png' },
        (async () => new Response('x')) as typeof fetch
      ),
    /grande demais/
  );
  const buf = await downloadDiscordImage(
    { url: 'https://cdn.example/x.png', size: 4, contentType: 'image/png' },
    (async () => new Response(Buffer.from([1, 2, 3, 4]))) as typeof fetch
  );
  assert.equal(buf.length, 4);
});

test('isBlockedMusicUrl blocks local/private IPs but allows public sites', () => {
  assert.equal(isBlockedMusicUrl('http://127.0.0.1:8765/x'), true);
  assert.equal(isBlockedMusicUrl('http://192.168.0.10/x'), true);
  assert.equal(isBlockedMusicUrl('http://169.254.169.254/latest/meta-data'), true);
  assert.equal(isBlockedMusicUrl('http://[::1]/x'), true);
  assert.equal(isBlockedMusicUrl('http://[fe80::1]/x'), true);
  assert.equal(isBlockedMusicUrl('http://localhost:3000/x'), true);
  assert.equal(isBlockedMusicUrl('https://www.youtube.com/watch?v=abc'), false);
  assert.equal(isBlockedMusicUrl('https://example.com/musica.mp3'), false);
  assert.equal(isBlockedMusicUrl('https://8.8.8.8/x'), false);
});

test('stopTts cancels queued TTS, not only the active one', async () => {
  const player = new MockPlayer();
  const connection: SubscriptionConnection = { subscribe: () => ({}) };
  const coordinator = new AudioCoordinator({
    createPlayer: () => player,
    createRawResource: (buf) => ({ metadata: buf.length }) as unknown as AudioResource<unknown>,
  });
  coordinator.registerGuild('g1', connection);

  const p1 = coordinator.playTtsPcm('g1', connection, Buffer.alloc(48000 * 4));
  const p2 = coordinator.playTtsPcm('g1', connection, Buffer.alloc(48000 * 4));
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(player.playedCount, 1);

  coordinator.stopTts('g1');
  await assert.rejects(p1, /interrompido/);
  await p2; // enfileirada: cancelada sem tocar
  assert.equal(player.playedCount, 1);
});

test('MusicManager persists volume before play and skip during TTS does not stick the queue', async () => {
  const cfg = loadConfig();
  let hooks: { onPauseMusic: () => void; onResumeMusic: () => void } | null = null;
  const fakeCoordinator = {
    registerGuild: (
      _guildId: string,
      _connection: SubscriptionConnection,
      h?: { onPauseMusic: () => void; onResumeMusic: () => void }
    ) => {
      if (h) hooks = h;
    },
    isTtsSpeaking: () => false,
  };
  const music = new MusicManager(cfg, fakeCoordinator as never);
  const connection: SubscriptionConnection = { subscribe: () => ({}) };

  assert.equal(music.setVolume('guild-x', 33), 33);
  assert.equal(music.getQueueSnapshot('guild-x').volumePercent, 33);

  const state = (music as never as {
    getOrCreateState: (g: string, c: SubscriptionConnection) => {
      volumePercent: number;
      currentTrack: unknown;
      queue: unknown[];
      pausedForTts: boolean;
      player: EventEmitter;
    };
  }).getOrCreateState('guild-x', connection);
  assert.equal(state.volumePercent, 33);

  const track1 = { title: 'um', url: 'https://example.com/1', duration: 10, uploader: '', requestedBy: 't' };
  const track2 = { title: 'dois', url: 'https://example.com/2', duration: 10, uploader: '', requestedBy: 't' };
  state.currentTrack = track1;
  state.queue = [track2];
  state.pausedForTts = true;

  music.skip('guild-x');
  state.player.emit(AudioPlayerStatus.Idle);
  // Faixa pulada limpa mesmo com TTS falando; proxima continua na fila.
  assert.equal(state.currentTrack, null);
  assert.equal(state.queue.length, 1);

  hooks!.onResumeMusic();
  await new Promise((r) => setTimeout(r, 30));
  // Apos o TTS, a proxima faixa comeca (nao fica presa na faixa pulada).
  assert.equal((state.currentTrack as { title: string } | null)?.title, 'dois');
  music.cleanupGuild('guild-x');
});

test('GeminiClient serializes same-session chat and clear during flight does not resurrect history', async () => {
  const cfg = loadConfig();
  cfg.geminiApiKey = 'test-key';
  cfg.chatMaxHistoryTurns = 8;
  const kb = {
    retrieveContext: async () => ({ contextText: '', sources: [] as string[] }),
  } as never;
  const client = new GeminiClient(cfg, kb);

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: unknown, init?: { body?: string }) => {
    const body = JSON.parse(String(init?.body || '{}')) as {
      contents: Array<{ parts: Array<{ text: string }> }>;
    };
    const last = body.contents[body.contents.length - 1].parts[0].text;
    await new Promise((r) => setTimeout(r, 30));
    return new Response(
      JSON.stringify({
        candidates: [{ finishReason: 'STOP', content: { parts: [{ text: `resp:${last}` }] } }],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }) as typeof fetch;

  try {
    const [a, b] = await Promise.all([client.chat('s', 'pergunta-1'), client.chat('s', 'pergunta-2')]);
    assert.equal(a.reply, 'resp:pergunta-1');
    assert.equal(b.reply, 'resp:pergunta-2');
    const history = client.getHistory('s');
    assert.equal(history.length, 4);
    assert.equal(history[0].text, 'pergunta-1');
    assert.equal(history[2].text, 'pergunta-2');

    const pending = client.chat('s', 'pergunta-3');
    await new Promise((r) => setTimeout(r, 10));
    client.clearHistory('s');
    await pending;
    assert.deepEqual(client.getHistory('s'), []);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('KnowledgeBase warmup sends embedding batches of 50 and logs failures', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cw-kb-test-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }).catch(() => {}));
  const sections = Array.from(
    { length: 60 },
    (_, i) => `# Secao ${i}\nConteudo da secao ${i} sobre horda e vacina.`
  ).join('\n\n');
  await fs.writeFile(path.join(dir, 'base.md'), sections);

  const originalFetch = globalThis.fetch;
  const batchSizes: number[] = [];
  globalThis.fetch = (async (_url: unknown, init?: { body?: string }) => {
    const body = JSON.parse(String(init?.body || '{}')) as { requests: unknown[] };
    batchSizes.push(body.requests.length);
    return new Response(
      JSON.stringify({
        embeddings: body.requests.map(() => ({ values: Array(256).fill(0.1) })),
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }) as typeof fetch;

  try {
    const kb = new KnowledgeBase(dir);
    kb.configureEmbeddings({ apiKey: 'k', apiBaseUrl: 'https://example.invalid/v1beta', model: 'models/gemini-embedding-2' });
    assert.equal(await kb.warmupEmbeddings(), true);
    assert.deepEqual(batchSizes, [50, 10]);

    const kb2 = new KnowledgeBase(dir);
    kb2.configureEmbeddings({ apiKey: 'k', apiBaseUrl: 'https://example.invalid/v1beta' });
    globalThis.fetch = (async () => new Response('quota', { status: 429 })) as typeof fetch;
    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => warnings.push(args.join(' '));
    try {
      assert.equal(await kb2.warmupEmbeddings(), false);
    } finally {
      console.warn = originalWarn;
    }
    assert.ok(warnings.some((w) => w.includes('429')));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('BridgeServer only accepts capture from expected agent and drops late responses', async (t) => {
  const server = new BridgeServer({ host: '127.0.0.1', port: 0, authToken: 'tok', heartbeatMs: 30_000 });
  const port = await server.start();
  const clients: WebSocket[] = [];
  t.after(async () => {
    for (const c of clients) c.terminate();
    await server.stop().catch(() => {});
  });

  const connect = (clientName: string) =>
    new Promise<WebSocket>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}`);
      clients.push(ws);
      ws.on('error', reject);
      ws.on('open', () =>
        ws.send(JSON.stringify({ type: 'auth', token: 'tok', clientName, platform: 'test' }))
      );
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString()) as { type: string };
        if (msg.type === 'auth_ok') resolve(ws);
      });
    });

  const agentA = await connect('agent-a');
  const agentB = await connect('agent-b'); // mais recente: candidato preferido

  const screenshotMsg = (requestId: string, filename: string) =>
    JSON.stringify({
      type: 'screenshot',
      requestId,
      filename,
      mimeType: 'image/png',
      imageBase64: MINIMAL_PNG_B64,
      source: 'command',
    });

  // 1) Agente errado nao resolve a captura pendente.
  const capturePromise = server.requestCapture({ timeoutMs: 3_000 });
  const requestId = await new Promise<string>((resolve) => {
    agentB.once('message', (raw) => {
      const msg = JSON.parse(raw.toString()) as { type: string; requestId: string };
      if (msg.type === 'request_screenshot') resolve(msg.requestId);
    });
  });
  agentA.send(screenshotMsg(requestId, 'errado.png'));
  await new Promise((r) => setTimeout(r, 50));
  agentB.send(screenshotMsg(requestId, 'certo.png'));
  const captured = await capturePromise;
  assert.equal(captured.filename, 'certo.png');

  // 2) Resposta tardia apos timeout nao vira screenshot espontaneo.
  let spontaneous = 0;
  server.on('screenshot', () => {
    spontaneous += 1;
  });
  const lateIdPromise = new Promise<string>((resolve) => {
    agentB.once('message', (raw) => {
      const msg = JSON.parse(raw.toString()) as { type: string; requestId: string };
      if (msg.type === 'request_screenshot') resolve(msg.requestId);
    });
  });
  await assert.rejects(() => server.requestCapture({ timeoutMs: 200 }), /Tempo esgotado|desconectou/);
  const lateId = await lateIdPromise;
  agentB.send(screenshotMsg(lateId, 'tarde.png'));
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(spontaneous, 0);
});

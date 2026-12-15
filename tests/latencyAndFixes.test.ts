import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AudioPlayerStatus, type AudioResource } from '@discordjs/voice';
import sharp from 'sharp';
import { EventEmitter } from 'node:events';
import {
  StreamingPcmUpsampler,
  extractActiveSpeech16k,
  pcmToWav,
} from '../ai-core/audioUtils.js';
import { loadConfig } from '../ai-core/config.js';
import { GeminiClient, resolveFastThinkingConfig } from '../ai-core/geminiClient.js';
import {
  optimizeImageForVision,
  sanitizeAttachmentFilename,
} from '../ai-core/imageOptimizer.js';
import { KnowledgeBase } from '../ai-core/knowledgeBase.js';
import { SpeechService } from '../ai-core/speechService.js';
import {
  AudioCoordinator,
  type SimpleAudioPlayer,
  type SubscriptionConnection,
} from '../discord-bot/audioCoordinator.js';
import { splitDiscordMessage } from '../discord-bot/bot.js';
import { BridgeAgent } from '../minecraft-bridge/bridgeAgent.js';
import { BridgeServer } from '../minecraft-bridge/bridgeServer.js';
import { MinecraftLogReader } from '../minecraft-bridge/logReader.js';

class MockPlayer extends EventEmitter implements SimpleAudioPlayer {
  public playedCount = 0;
  public stoppedCount = 0;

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
    this.stoppedCount += 1;
    return true;
  }
}

test('resolveFastThinkingConfig adapts thinking parameter per Gemini generation', () => {
  assert.deepEqual(resolveFastThinkingConfig('gemini-2.5-flash'), { thinkingBudget: 0 });
  assert.deepEqual(resolveFastThinkingConfig('gemini-3.5-flash-lite'), { thinkingLevel: 'MINIMAL' });
  assert.deepEqual(resolveFastThinkingConfig('gemini-3.6-flash'), { thinkingLevel: 'MINIMAL' });
  assert.deepEqual(resolveFastThinkingConfig('gemini-3.8-flash'), { thinkingLevel: 'LOW' });
  assert.deepEqual(resolveFastThinkingConfig('gemini-4-neon'), { thinkingLevel: 'LOW' });
});

test('GeminiClient fails fast on 400/401/empty responses, retries 503 once, and caps history turns', async () => {
  const cfg = loadConfig();
  cfg.geminiApiKey = 'test-key';
  cfg.geminiModel = 'gemini-3.5-flash-lite';
  cfg.chatMaxHistoryTurns = 4;

  const kb = new KnowledgeBase(path.resolve(process.cwd(), 'knowledge-base'));
  await kb.load();
  const client = new GeminiClient(cfg, kb);

  const originalFetch = globalThis.fetch;
  let calls = 0;

  try {
    // 1) HTTP 400 nao deve repetir tentativa
    globalThis.fetch = (async () => {
      calls += 1;
      return new Response('bad request', { status: 400 });
    }) as typeof fetch;

    await assert.rejects(() => client.chat('s1', 'como fazer vacina'), /HTTP 400/);
    assert.equal(calls, 1);

    // 2) Resposta vazia nao deve repetir tentativa e inclui finishReason
    calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      return new Response(
        JSON.stringify({
          candidates: [{ finishReason: 'MAX_TOKENS', content: { parts: [{ text: 'pensando', thought: true }] } }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }) as typeof fetch;

    await assert.rejects(() => client.chat('s2', 'qual arma tacz'), /finishReason=MAX_TOKENS/);
    assert.equal(calls, 1);

    // 3) Verifica thinkingLevel=MINIMAL sem temperature no payload e retry em 503
    calls = 0;
    let capturedBody: Record<string, any> | null = null;
    globalThis.fetch = (async (_url, init) => {
      calls += 1;
      capturedBody = JSON.parse(String(init?.body || '{}'));
      if (calls === 1) {
        return new Response('unavailable', { status: 503 });
      }
      return new Response(
        JSON.stringify({
          candidates: [{ finishReason: 'STOP', content: { parts: [{ text: `resposta-${calls}` }] } }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }) as typeof fetch;

    const ok = await client.chat('s3', 'como funciona a horda');
    assert.equal(calls, 2);
    assert.equal(ok.reply, 'resposta-2');
    assert.deepEqual(capturedBody!.generationConfig.thinkingConfig, { thinkingLevel: 'MINIMAL' });
    assert.equal(capturedBody!.generationConfig.temperature, undefined);

    // 4) Historico limitado a chatMaxHistoryTurns (4 turnos)
    for (let i = 0; i < 4; i++) {
      await client.chat('s3', `pergunta ${i}`);
    }
    assert.equal(client.getHistory('s3').length, 4);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('StreamingPcmUpsampler, extractActiveSpeech16k VAD, and SpeechService.streamSpeech SSE work end-to-end', async () => {
  // 1) VAD descarta clique curto e preserva janela com fala real recortando silencio
  const silence = Buffer.alloc(16000 * 2 * 0.4); // 400ms silencio
  const toneSamples = 16000 * 0.4; // 400ms fala
  const tone = Buffer.alloc(toneSamples * 2);
  for (let i = 0; i < toneSamples; i++) {
    tone.writeInt16LE(Math.round(Math.sin(i * 0.08) * 3000), i * 2);
  }
  const combined = Buffer.concat([silence, tone, silence]);
  const vadSpeech = extractActiveSpeech16k(combined, { minRms: 140, minSpeechMs: 300 });
  assert.equal(vadSpeech.hasSpeech, true);
  assert.ok(vadSpeech.trimmedPcm.length < combined.length, 'Silencio das pontas deve ser cortado');

  const vadSilence = extractActiveSpeech16k(silence, { minRms: 140, minSpeechMs: 300 });
  assert.equal(vadSilence.hasSpeech, false);

  // 2) StreamingPcmUpsampler em chunks impares
  const upsampler = new StreamingPcmUpsampler(24000, 1);
  const srcPcm = Buffer.alloc(240 * 2);
  for (let i = 0; i < 240; i++) srcPcm.writeInt16LE(1000, i * 2);
  const p1 = upsampler.push(srcPcm.subarray(0, 101)); // byte impar de proposito
  const p2 = upsampler.push(srcPcm.subarray(101));
  const flush = upsampler.flush();
  assert.equal(p1.length + p2.length + flush.length, 240 * 2 * 4);

  // 3) SSE streamSpeech parse + fallback + AudioCoordinator.playTtsStream
  const cfg = loadConfig();
  cfg.geminiApiKey = 'test-key';
  cfg.ttsStreaming = true;
  const speech = new SpeechService(cfg);

  const originalFetch = globalThis.fetch;
  try {
    const chunkA = pcmToWav(Buffer.alloc(2400 * 2, 1), 24000, 1); // 100ms WAV
    const chunkB = Buffer.alloc(2400 * 2, 2); // 100ms PCM raw

    globalThis.fetch = (async () => {
      const encoder = new TextEncoder();
      const sseBody =
        `data: ${JSON.stringify({
          candidates: [
            {
              content: {
                parts: [{ inlineData: { mimeType: 'audio/L16;rate=24000', data: chunkA.toString('base64') } }],
              },
            },
          ],
        })}\n\n` +
        `data: ${JSON.stringify({
          candidates: [
            {
              content: {
                parts: [{ inlineData: { mimeType: 'audio/L16;rate=24000', data: chunkB.toString('base64') } }],
              },
            },
          ],
        })}\n\n` +
        `data: [DONE]\n\n`;

      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode(sseBody));
          controller.close();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    }) as typeof fetch;

    const events: string[] = [];
    const mockPlayer = new MockPlayer();
    const mockConn: SubscriptionConnection = {
      subscribe() {
        events.push('subscribe:tts');
        return {};
      },
    };
    const coordinator = new AudioCoordinator({
      createPlayer: () => mockPlayer,
      createStreamResource: (s) => ({ metadata: s }) as unknown as AudioResource<unknown>,
    });
    coordinator.registerGuild('g-stream', mockConn, {
      onPauseMusic: () => events.push('music:pause'),
      onResumeMusic: () => events.push('music:resume'),
    });

    const playPromise = coordinator.playTtsStream('g-stream', mockConn, async (writePcm48k, signal) => {
      const stats = await speech.streamSpeech('Ola sobrevivente, cuidado com a horda!', {
        signal,
        onPcm48kChunk: writePcm48k,
      });
      assert.equal(stats.streamed, true);
      assert.ok(stats.totalPcmBytes > 16000);
    });

    await new Promise((r) => setTimeout(r, 30));
    mockPlayer.emit(AudioPlayerStatus.Idle);
    await playPromise;

    assert.equal(mockPlayer.playedCount, 1);
    assert.deepEqual(events, ['music:pause', 'subscribe:tts', 'music:resume']);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('optimizeImageForVision compresses 4K PNG to <=1280x720 JPEG and sanitizes embed filenames', async () => {
  const largePng = await sharp({
    create: {
      width: 3840,
      height: 2160,
      channels: 3,
      background: { r: 24, g: 110, b: 64 },
    },
  })
    .png()
    .toBuffer();

  const optimized = await optimizeImageForVision(largePng, {
    filename: 'Minha Captura 4K (Final).png',
    mimeType: 'image/png',
    maxWidth: 1280,
    maxHeight: 720,
    quality: 80,
  });

  assert.equal(optimized.optimized, true);
  assert.equal(optimized.mimeType, 'image/jpeg');
  assert.equal(optimized.width, 1280);
  assert.equal(optimized.height, 720);
  assert.ok(optimized.buffer.length < largePng.length);

  const safeName = sanitizeAttachmentFilename(optimized.filename, optimized.mimeType);
  assert.equal(safeName, 'Minha_Captura_4K_Final.jpg');
  assert.ok(!safeName.includes(' '));
});

test('BridgeServer prefers remote PC agent and falls back to local agent on capture error', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cw-failover-'));
  const token = 'failover-secret';
  const server = new BridgeServer({ host: '127.0.0.1', port: 0, authToken: token, heartbeatMs: 30_000 });
  const port = await server.start();

  const localAgent = new BridgeAgent({
    wsUrl: `ws://127.0.0.1:${port}`,
    authToken: token,
    screenshotsDir: dir,
    captureMode: 'screenshots_only',
    watchAutoAnalyze: false,
    hotkeyPort: 0,
    clientName: 'local-embedded-agent',
  });

  const remoteAgent = new BridgeAgent({
    wsUrl: `ws://127.0.0.1:${port}`,
    authToken: token,
    screenshotsDir: path.join(dir, 'empty-dir'),
    captureMode: 'screenshots_only',
    watchAutoAnalyze: false,
    hotkeyPort: 0,
    clientName: 'player-pc-agent',
  });

  t.after(async () => {
    await remoteAgent.stop().catch(() => {});
    await localAgent.stop().catch(() => {});
    await server.stop().catch(() => {});
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  });

  // Coloca um arquivo valido apenas no agente local; o remoto vai falhar e disparar fallback
  const tinyPng = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64'
  );
  await fs.writeFile(path.join(dir, 'fallback-ok.png'), tinyPng);
  await fs.mkdir(path.join(dir, 'empty-dir'), { recursive: true });

  await Promise.all([
    new Promise<void>((r) => localAgent.once('connected', () => r())),
    localAgent.start(),
  ]);
  await Promise.all([
    new Promise<void>((r) => remoteAgent.once('connected', () => r())),
    remoteAgent.start(),
  ]);

  const result = await server.requestCapture({ prompt: 'teste failover', timeoutMs: 2_000 });
  assert.equal(result.filename, 'fallback-ok.png');
});

test('MinecraftLogReader ignores modloading "thehordes" noise, reads past 64KB bursts, and extracts [CHAT] events', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cw-log-'));
  const logFile = path.join(dir, 'latest.log');
  await fs.writeFile(logFile, '[00:00:00] [main/INFO]: Starting client\n');

  const reader = new MinecraftLogReader({ logPath: logFile, pollIntervalMs: 5000 });
  t.after(async () => {
    await reader.stop();
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  });

  await reader.start();

  const events: Array<{ eventType: string; message: string; player?: string }> = [];
  reader.on('gameEvent', (evt) => events.push(evt));

  // Gera > 90KB de linhas contendo carregamento do mod "thehordes" + comandos reais no final
  const noiseLine =
    '[00:01:00] [modloading-worker-0/INFO]: Loading mod thehordes-1.20.1.jar registry initialization complete\n';
  const filler = noiseLine.repeat(900); // ~95 KB (> 64KB)
  const realTail =
    '[00:01:05] [Render thread/INFO]: [CHAT] The Blood Moon is rising and a horde is incoming!\n' +
    '[00:01:06] [Render thread/INFO]: [CHAT] <Steve> !ia como curar infeccao\n';

  await fs.appendFile(logFile, filler + realTail);
  await reader.pollOnce();

  assert.equal(events.length, 2, `Esperava exatamente 2 eventos reais, obteve ${events.length}`);
  assert.equal(events[0].eventType, 'horde_warning');
  assert.equal(events[1].eventType, 'chat_command');
  assert.equal(events[1].player, 'Steve');
  assert.equal(events[1].message, '!ia como curar infeccao');
});

test('splitDiscordMessage splits long /ask replies without dropping text, and KnowledgeBase warns on empty dir / ignores off-topic queries', async (t) => {
  const longText = `${'Linha de teste sobre Cursed Walking e armas TaCZ.\n'.repeat(80)}`;
  const chunks = splitDiscordMessage(longText, 1950);
  assert.ok(chunks.length >= 2);
  assert.ok(chunks.every((c) => c.length <= 1950));
  assert.ok(chunks.join('\n').includes('armas TaCZ'));

  const emptyDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cw-empty-kb-'));
  t.after(async () => {
    await fs.rm(emptyDir, { recursive: true, force: true }).catch(() => {});
  });

  const warnings: string[] = [];
  const origWarn = console.warn;
  console.warn = (...args: unknown[]) => warnings.push(args.map(String).join(' '));
  try {
    const emptyKb = new KnowledgeBase(emptyDir);
    const loaded = await emptyKb.load();
    assert.equal(loaded, 0);
    assert.ok(warnings.some((w) => w.includes('0 trechos carregados')));
  } finally {
    console.warn = origWarn;
  }

  const realKb = new KnowledgeBase(path.resolve(process.cwd(), 'knowledge-base'));
  await realKb.load();
  const offTopic = await realKb.retrieveContext('oi tudo bem');
  assert.equal(offTopic.sources.length, 0);
  assert.equal(offTopic.contextText, '');
});

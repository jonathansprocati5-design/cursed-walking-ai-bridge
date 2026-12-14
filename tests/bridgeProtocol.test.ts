import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { WebSocket } from 'ws';
import { BridgeAgent } from '../minecraft-bridge/bridgeAgent.js';
import { BridgeServer } from '../minecraft-bridge/bridgeServer.js';
import type { ScreenshotPayload } from '../minecraft-bridge/protocol.js';

// PNG minimo valido 1x1 transparente
const MINIMAL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
);

test('BridgeServer and BridgeAgent authenticate, reject bad tokens, watch screenshots, and support requestCapture', async (t) => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cw-bridge-test-'));
  const token = 'secret-cursed-token';

  const server = new BridgeServer({
    host: '127.0.0.1',
    port: 0,
    authToken: token,
    heartbeatMs: 30_000,
  });

  const port = await server.start();
  const agent = new BridgeAgent({
    wsUrl: `ws://127.0.0.1:${port}`,
    authToken: token,
    screenshotsDir: tempDir,
    captureMode: 'screenshots_only',
    watchAutoAnalyze: true,
    hotkeyPort: 0,
    reconnectBaseMs: 120,
    clientName: 'test-agent',
  });

  let restartedServer: BridgeServer | null = null;
  t.after(async () => {
    await agent.stop().catch(() => {});
    await server.stop().catch(() => {});
    if (restartedServer) await restartedServer.stop().catch(() => {});
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  });

  const connectedPromise = Promise.all([
    new Promise<void>((resolve) => {
      server.once('agentConnected', () => resolve());
    }),
    new Promise<void>((resolve) => {
      agent.once('connected', () => resolve());
    }),
  ]);

  await agent.start();
  await connectedPromise;

  assert.equal(server.getConnectedAgentCount(), 1);
  assert.equal(agent.isConnected(), true);

  // 1) Verifica rejeicao de token invalido
  const badWs = new WebSocket(`ws://127.0.0.1:${port}`);
  const badCloseCode = await new Promise<number>((resolve) => {
    badWs.on('open', () => {
      badWs.send(JSON.stringify({ type: 'auth', token: 'wrong-token' }));
    });
    badWs.on('close', (code) => resolve(code));
  });
  assert.equal(badCloseCode, 4003);

  // 2) Verifica envio automatico via ScreenshotWatcher ao salvar novo .png
  const watchedPromise = new Promise<ScreenshotPayload>((resolve) => {
    server.once('screenshot', (payload: ScreenshotPayload) => resolve(payload));
  });

  const shotPath = path.join(tempDir, '2026-12-14_test_horde.png');
  await fs.writeFile(shotPath, MINIMAL_PNG);

  const watched = await watchedPromise;
  assert.equal(watched.filename, '2026-12-14_test_horde.png');
  assert.equal(watched.source, 'watcher');
  assert.deepEqual(Buffer.from(watched.imageBase64, 'base64'), MINIMAL_PNG);

  // 3) Verifica comando reverso /screenshot (requestCapture -> agent -> response)
  const captured = await server.requestCapture({
    prompt: 'Analisar horda na tela',
    speakInCall: true,
    timeoutMs: 5_000,
  });

  assert.equal(captured.filename, '2026-12-14_test_horde.png');
  assert.equal(captured.prompt, 'Analisar horda na tela');
  assert.equal(captured.speakInCall, true);

  // 4) Verifica endpoint HTTP /health e /api/screenshot
  const healthRes = await fetch(`http://127.0.0.1:${port}/health`);
  assert.equal(healthRes.status, 200);
  const healthJson = (await healthRes.json()) as { ok: boolean; connectedAgents: number };
  assert.equal(healthJson.ok, true);
  assert.equal(healthJson.connectedAgents, 1);

  const httpShotPromise = new Promise<ScreenshotPayload>((resolve) => {
    server.once('screenshot', (payload: ScreenshotPayload) => resolve(payload));
  });
  const postRes = await fetch(`http://127.0.0.1:${port}/api/screenshot`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      filename: 'http-hotkey.png',
      mimeType: 'image/png',
      imageBase64: MINIMAL_PNG.toString('base64'),
      prompt: 'Bug de craft',
      speakInCall: false,
    }),
  });
  assert.equal(postRes.status, 202);
  const httpShot = await httpShotPromise;
  assert.equal(httpShot.filename, 'http-hotkey.png');
  assert.equal(httpShot.source, 'http');

  // 5) Verifica reconexao automatica apos queda e retorno do servidor WebSocket
  const disconnectedPromise = new Promise<void>((resolve) => {
    agent.once('disconnected', () => resolve());
  });
  await server.stop();
  await disconnectedPromise;
  assert.equal(agent.isConnected(), false);

  restartedServer = new BridgeServer({
    host: '127.0.0.1',
    port,
    authToken: token,
    heartbeatMs: 30_000,
  });
  const reconnectedPromise = Promise.all([
    new Promise<void>((resolve) => {
      restartedServer!.once('agentConnected', () => resolve());
    }),
    new Promise<void>((resolve) => {
      agent.once('connected', () => resolve());
    }),
  ]);
  await restartedServer.start();
  await reconnectedPromise;
  assert.equal(restartedServer.getConnectedAgentCount(), 1);
  assert.equal(agent.isConnected(), true);
});

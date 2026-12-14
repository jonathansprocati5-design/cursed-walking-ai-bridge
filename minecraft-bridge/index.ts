import { fileURLToPath } from 'node:url';
import { loadConfig } from '../ai-core/config.js';
import { BridgeAgent } from './bridgeAgent.js';

export * from './protocol.js';
export * from './bridgeServer.js';
export * from './screenshotWatcher.js';
export * from './desktopCapture.js';
export * from './mineflayerConnector.js';
export * from './bridgeAgent.js';

const isDirectExecution =
  process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];

if (isDirectExecution) {
  const config = loadConfig();
  const agent = new BridgeAgent({
    wsUrl: config.bridgeWsUrl,
    authToken: config.bridgeAuthToken,
    screenshotsDir: config.minecraftScreenshotsPath,
    captureMode: config.captureMode,
    watchAutoAnalyze: config.watchScreenshotsAutoAnalyze,
    hotkeyPort: config.bridgeHotkeyPort,
    mineflayer: {
      enabled: config.mineflayerEnabled,
      host: config.mineflayerHost,
      port: config.mineflayerPort,
      username: config.mineflayerUsername,
      version: config.mineflayerVersion,
      logPath: config.minecraftLogPath || undefined,
    },
  });

  agent.start().catch((err) => {
    console.error('[MinecraftBridge] Falha fatal ao iniciar agente:', err);
    process.exit(1);
  });

  const shutdown = async () => {
    console.log('\n[MinecraftBridge] Encerrando agente...');
    await agent.stop();
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

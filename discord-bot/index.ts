import { loadConfig } from '../ai-core/config.js';
import { GeminiClient } from '../ai-core/geminiClient.js';
import { KnowledgeBase } from '../ai-core/knowledgeBase.js';
import { SpeechService } from '../ai-core/speechService.js';
import { BridgeAgent } from '../minecraft-bridge/bridgeAgent.js';
import { BridgeServer } from '../minecraft-bridge/bridgeServer.js';
import { formatTelemetrySummary } from '../minecraft-bridge/protocol.js';
import { AudioCoordinator } from './audioCoordinator.js';
import { DiscordBotApp } from './bot.js';
import { MusicManager } from './musicManager.js';
import { VisionHandler } from './visionHandler.js';
import { VoiceSessionManager } from './voiceSessionManager.js';

async function main(): Promise<void> {
  const config = loadConfig();

  const knowledgeBase = new KnowledgeBase(config.knowledgeBaseDir);
  const chunkCount = await knowledgeBase.load();
  console.log(
    `[KnowledgeBase] ${chunkCount} trechos carregados de ${knowledgeBase.getSourceFiles().length} arquivos.`
  );

  if (
    config.ragEmbeddingsEnabled &&
    config.geminiApiKey &&
    !config.geminiApiKey.includes('COLE_SUA_')
  ) {
    knowledgeBase.configureEmbeddings({
      apiKey: config.geminiApiKey,
      apiBaseUrl: config.geminiApiBaseUrl,
      model: config.geminiEmbeddingModel,
      enabled: true,
    });
    knowledgeBase.warmupEmbeddings().catch(() => {});
  }

  const gemini = new GeminiClient(config, knowledgeBase);
  const speech = new SpeechService(config);

  const bridgeServer = new BridgeServer({
    host: config.bridgeHost,
    port: config.bridgePort,
    authToken: config.bridgeAuthToken,
  });
  await bridgeServer.start();

  const coordinator = new AudioCoordinator();
  const musicManager = new MusicManager(config, coordinator);
  const voiceManager = new VoiceSessionManager({
    config,
    gemini,
    speech,
    coordinator,
    music: musicManager,
    getTelemetrySummary: () => formatTelemetrySummary(bridgeServer.getLatestTelemetry()),
  });

  const visionHandler = new VisionHandler(config, gemini, voiceManager);

  const bot = new DiscordBotApp({
    config,
    knowledgeBase,
    gemini,
    bridgeServer,
    coordinator,
    musicManager,
    voiceManager,
    visionHandler,
  });

  let localAgent: BridgeAgent | null = null;
  if (config.bridgeLocalAgent) {
    localAgent = new BridgeAgent({
      wsUrl: `ws://127.0.0.1:${bridgeServer.getPort()}`,
      authToken: config.bridgeAuthToken,
      screenshotsDir: config.minecraftScreenshotsPath,
      captureMode: config.captureMode,
      watchAutoAnalyze: config.watchScreenshotsAutoAnalyze,
      hotkeyPort: config.bridgeHotkeyPort,
      clientName: 'local-embedded-agent',
      logPath: config.minecraftLogPath || undefined,
      maxImageWidth: config.visionMaxWidth,
      maxImageHeight: config.visionMaxHeight,
      imageQuality: config.visionImageQuality,
    });
    await localAgent.start();
  }

  await bot.start();

  const shutdown = async () => {
    console.log('\n[App] Encerrando servicos com seguranca...');
    await bot.stop().catch(() => {});
    if (localAgent) await localAgent.stop().catch(() => {});
    await bridgeServer.stop().catch(() => {});
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

process.on('unhandledRejection', (reason) => {
  console.error('[App] UnhandledRejection:', reason);
});

process.on('uncaughtException', (err) => {
  console.error('[App] UncaughtException:', err);
});

main().catch((err) => {
  console.error('[App] Erro fatal na inicializacao:', err);
  process.exit(1);
});

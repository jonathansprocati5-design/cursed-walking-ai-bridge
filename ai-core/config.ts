import path from 'node:path';
import dotenv from 'dotenv';
import type { AppConfig, CaptureMode, VoiceMode } from './types.js';

function parseBool(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value.trim() === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(value.trim().toLowerCase());
}

function parseIntBounded(
  value: string | undefined,
  fallback: number,
  min: number,
  max: number
): number {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, parsed));
}

/** Remove o prefixo "models/" (formato comum na API) para nao gerar URL com %2F. */
export function normalizeGeminiModelName(value: string | undefined, fallback: string): string {
  let name = String(value || '').trim();
  while (/^models\//i.test(name)) {
    name = name.slice('models/'.length).trim();
  }
  return name || fallback;
}

function parseVoiceMode(value: string | undefined): VoiceMode {
  const normalized = String(value ?? 'ptt').trim().toLowerCase();
  if (normalized === 'always' || normalized === 'ptt' || normalized === 'wakeword') {
    return normalized;
  }
  return 'ptt';
}

function parseCaptureMode(value: string | undefined): CaptureMode {
  const normalized = String(value ?? 'auto').trim().toLowerCase();
  if (normalized === 'desktop' || normalized === 'screenshots_only' || normalized === 'auto') {
    return normalized;
  }
  return 'auto';
}

export function loadConfig(envPath?: string): AppConfig {
  if (envPath) {
    dotenv.config({ path: envPath });
  } else {
    dotenv.config();
  }

  const env = process.env;
  const wakeWordsRaw = env.WAKE_WORDS || 'gemini,cursed,bot,ia,assistente';
  const wakeWords = wakeWordsRaw
    .split(',')
    .map((w) => w.trim().toLowerCase())
    .filter(Boolean);

  return {
    discordToken: (env.DISCORD_TOKEN || '').trim(),
    discordClientId: (env.DISCORD_CLIENT_ID || '').trim(),
    discordGuildId: (env.DISCORD_GUILD_ID || '').trim(),
    discordVisionChannelId: (env.DISCORD_VISION_CHANNEL_ID || '').trim(),
    discordAutoChatChannelId: (env.DISCORD_AUTO_CHAT_CHANNEL_ID || '').trim(),

    geminiApiKey: (env.GEMINI_API_KEY || '').trim(),
    geminiApiBaseUrl: (env.GEMINI_API_BASE_URL || 'https://generativelanguage.googleapis.com/v1beta')
      .trim()
      .replace(/\/+$/, ''),
    geminiModel: normalizeGeminiModelName(env.GEMINI_MODEL, 'gemini-3.5-flash-lite'),
    geminiSttModel: normalizeGeminiModelName(env.GEMINI_STT_MODEL, 'gemini-3.5-flash-lite'),
    geminiTtsModel: normalizeGeminiModelName(env.GEMINI_TTS_MODEL, 'gemini-3.8-flash-lite-tts'),
    geminiTtsVoice: (env.GEMINI_TTS_VOICE || 'Kore').trim(),
    geminiEmbeddingModel: normalizeGeminiModelName(env.GEMINI_EMBEDDING_MODEL, 'gemini-embedding-2'),
    ttsEnabled: parseBool(env.TTS_ENABLED, true),
    ttsStreaming: parseBool(env.TTS_STREAMING, true),

    knowledgeBaseDir: path.resolve(env.KNOWLEDGE_BASE_DIR || './knowledge-base'),
    ragTopK: parseIntBounded(env.RAG_TOP_K, 3, 1, 10),
    ragEmbeddingsEnabled: parseBool(env.RAG_EMBEDDINGS_ENABLED, true),
    chatMaxHistoryTurns: parseIntBounded(env.CHAT_MAX_HISTORY_TURNS, 8, 2, 30),

    bridgeHost: (env.BRIDGE_HOST || '0.0.0.0').trim(),
    bridgePort: parseIntBounded(env.BRIDGE_PORT, 8765, 1, 65535),
    bridgeAuthToken: (env.BRIDGE_AUTH_TOKEN || 'cursed-walking-dev-token').trim(),
    bridgeWsUrl: (env.BRIDGE_WS_URL || 'ws://127.0.0.1:8765').trim(),
    bridgeLocalAgent: parseBool(env.BRIDGE_LOCAL_AGENT, true),
    bridgeHotkeyPort: parseIntBounded(env.BRIDGE_HOTKEY_PORT, 8766, 1, 65535),

    minecraftScreenshotsPath: path.resolve(env.MINECRAFT_SCREENSHOTS_PATH || './screenshots-sample'),
    captureMode: parseCaptureMode(env.CAPTURE_MODE),
    watchScreenshotsAutoAnalyze: parseBool(env.WATCH_SCREENSHOTS_AUTO_ANALYZE, true),
    visionAutoSpeakInCall: parseBool(env.VISION_AUTO_SPEAK_IN_CALL, false),
    visionMaxWidth: parseIntBounded(env.VISION_MAX_WIDTH, 1280, 480, 3840),
    visionMaxHeight: parseIntBounded(env.VISION_MAX_HEIGHT, 720, 360, 2160),
    visionImageQuality: parseIntBounded(env.VISION_IMAGE_QUALITY, 80, 40, 95),

    voiceMode: parseVoiceMode(env.VOICE_MODE),
    wakeWords: wakeWords.length > 0 ? wakeWords : ['gemini', 'cursed'],
    voiceSilenceMs: parseIntBounded(env.VOICE_SILENCE_MS, 550, 250, 5000),
    voiceMinSpeechMs: parseIntBounded(env.VOICE_MIN_SPEECH_MS, 320, 150, 5000),
    voiceMaxSpeechMs: parseIntBounded(env.VOICE_MAX_SPEECH_MS, 20000, 2000, 60000),
    voiceMinRms: parseIntBounded(env.VOICE_MIN_RMS, 140, 10, 5000),

    ffmpegPath: (env.FFMPEG_PATH || 'ffmpeg').trim(),
    ytdlpPath: (env.YTDLP_PATH || 'yt-dlp').trim(),
    musicDefaultVolume: parseIntBounded(env.MUSIC_DEFAULT_VOLUME, 50, 0, 150),

    minecraftLogPath: (env.MINECRAFT_LOG_PATH || '').trim(),
  };
}

export function assertGeminiConfig(config: AppConfig): void {
  if (!config.geminiApiKey || config.geminiApiKey.includes('COLE_SUA_')) {
    throw new Error(
      'GEMINI_API_KEY nao configurada. Defina uma chave valida do Google AI Studio no arquivo .env.'
    );
  }
}

export function assertDiscordConfig(config: AppConfig): void {
  if (!config.discordToken || config.discordToken.includes('COLE_SEU_')) {
    throw new Error(
      'DISCORD_TOKEN nao configurado. Defina o token do bot do Discord Developer Portal no arquivo .env.'
    );
  }
}

export type VoiceMode = 'wakeword' | 'always' | 'ptt';
export type CaptureMode = 'auto' | 'desktop' | 'screenshots_only';
export type PromptMode = 'text' | 'voice';

export interface AppConfig {
  discordToken: string;
  discordClientId: string;
  discordGuildId: string;
  discordVisionChannelId: string;
  discordAutoChatChannelId: string;

  geminiApiKey: string;
  geminiApiBaseUrl: string;
  geminiModel: string;
  geminiSttModel: string;
  geminiTtsModel: string;
  geminiTtsVoice: string;
  ttsEnabled: boolean;

  knowledgeBaseDir: string;
  ragTopK: number;

  bridgeHost: string;
  bridgePort: number;
  bridgeAuthToken: string;
  bridgeWsUrl: string;
  bridgeLocalAgent: boolean;
  bridgeHotkeyPort: number;

  minecraftScreenshotsPath: string;
  captureMode: CaptureMode;
  watchScreenshotsAutoAnalyze: boolean;
  visionAutoSpeakInCall: boolean;

  voiceMode: VoiceMode;
  wakeWords: string[];
  voiceSilenceMs: number;
  voiceMinSpeechMs: number;
  voiceMaxSpeechMs: number;
  voiceMinRms: number;

  ffmpegPath: string;
  ytdlpPath: string;
  musicDefaultVolume: number;

  mineflayerEnabled: boolean;
  mineflayerHost: string;
  mineflayerPort: number;
  mineflayerUsername: string;
  mineflayerVersion: string;
  minecraftLogPath: string;
}

export interface ChatTurn {
  role: 'user' | 'model';
  text: string;
  timestamp: number;
}

export interface RagChunk {
  id: string;
  sourceFile: string;
  title: string;
  content: string;
  tokens: string[];
}

export interface RagSearchResult {
  chunk: RagChunk;
  score: number;
}

export interface VisionAnalysisRequest {
  imageBuffer: Buffer;
  mimeType: string;
  userQuestion?: string;
  source?: string;
  filename?: string;
  telemetryContext?: string;
}

export interface VisionAnalysisResult {
  summary: string;
  spokenSummary: string;
  model: string;
  ragSources: string[];
}

export interface SpeechSynthesisResult {
  pcm48kStereo: Buffer;
  model: string;
  voice: string;
  durationMs: number;
}

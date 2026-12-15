import { AttachmentBuilder, EmbedBuilder, type TextBasedChannel } from 'discord.js';
import type { GeminiClient } from '../ai-core/geminiClient.js';
import { optimizeImageForVision, sanitizeAttachmentFilename } from '../ai-core/imageOptimizer.js';
import type { AppConfig } from '../ai-core/types.js';
import { formatTelemetrySummary, type ScreenshotPayload } from '../minecraft-bridge/protocol.js';
import type { VoiceSessionManager } from './voiceSessionManager.js';

export class VisionHandler {
  private readonly config: AppConfig;
  private readonly gemini: GeminiClient;
  private readonly voiceManager: VoiceSessionManager;

  constructor(config: AppConfig, gemini: GeminiClient, voiceManager: VoiceSessionManager) {
    this.config = config;
    this.gemini = gemini;
    this.voiceManager = voiceManager;
  }

  async analyzeAndPublish(params: {
    imageBuffer: Buffer;
    mimeType: string;
    filename: string;
    userQuestion?: string;
    sourceLabel: string;
    channel: TextBasedChannel;
    guildId?: string | null;
    speakInCall?: boolean;
    telemetrySummary?: string;
  }): Promise<void> {
    const optimized = await optimizeImageForVision(params.imageBuffer, {
      filename: params.filename,
      mimeType: params.mimeType,
      maxWidth: this.config.visionMaxWidth,
      maxHeight: this.config.visionMaxHeight,
      quality: this.config.visionImageQuality,
    });

    const safeFilename = sanitizeAttachmentFilename(optimized.filename, optimized.mimeType);

    const result = await this.gemini.analyzeScreenshot({
      imageBuffer: optimized.buffer,
      mimeType: optimized.mimeType,
      filename: safeFilename,
      userQuestion: params.userQuestion,
      source: params.sourceLabel,
      telemetryContext: params.telemetrySummary,
    });

    const attachment = new AttachmentBuilder(optimized.buffer, {
      name: safeFilename,
    });

    const description =
      result.summary.length > 3900
        ? `${result.summary.slice(0, 3900)}\n\n...*(analise truncada)*`
        : result.summary;

    const embed = new EmbedBuilder()
      .setColor(0xb91c1c)
      .setTitle('🧟 Analise Tatica — Cursed Walking Vision')
      .setDescription(description)
      .setImage(`attachment://${safeFilename}`)
      .addFields(
        { name: 'Origem', value: params.sourceLabel, inline: true },
        { name: 'Modelo', value: result.model, inline: true },
        {
          name: 'Fontes RAG',
          value: result.ragSources.length > 0 ? result.ragSources.join(', ') : 'Regras Base',
          inline: false,
        }
      )
      .setTimestamp();

    const sendPromise =
      'send' in params.channel
        ? params.channel.send({
            embeds: [embed],
            files: [attachment],
          })
        : Promise.resolve();

    const shouldSpeak =
      Boolean(params.speakInCall) &&
      Boolean(params.guildId) &&
      this.voiceManager.hasActiveSession(params.guildId!);

    const speakPromise =
      shouldSpeak && params.guildId && result.spokenSummary
        ? this.voiceManager.speakText(params.guildId, result.spokenSummary).catch((err) => {
            console.error('[VisionHandler] Falha ao falar analise na call:', err);
          })
        : Promise.resolve();

    await Promise.allSettled([sendPromise, speakPromise]);
  }

  async handleBridgeScreenshot(
    payload: ScreenshotPayload,
    resolveDefaultChannel: () => Promise<TextBasedChannel | null>
  ): Promise<void> {
    const channel = await resolveDefaultChannel();
    if (!channel) {
      console.warn(
        '[VisionHandler] Print recebido via Bridge, mas DISCORD_VISION_CHANNEL_ID nao esta configurado ou acessivel.'
      );
      return;
    }

    const imageBuffer = Buffer.from(payload.imageBase64, 'base64');
    const sourceNames: Record<ScreenshotPayload['source'], string> = {
      watcher: 'Minecraft F2 (Watcher)',
      command: 'Comando /screenshot',
      hotkey: 'Atalho Local PC',
      http: 'Webhook HTTP Bridge',
    };

    const guildId = 'guildId' in channel ? channel.guildId : null;
    const speakInCall =
      payload.speakInCall !== undefined
        ? payload.speakInCall
        : this.config.visionAutoSpeakInCall;

    await this.analyzeAndPublish({
      imageBuffer,
      mimeType: payload.mimeType || 'image/png',
      filename: payload.filename || 'cursed-walking-screen.png',
      userQuestion: payload.prompt,
      sourceLabel: sourceNames[payload.source] || payload.source,
      channel,
      guildId,
      speakInCall,
      telemetrySummary: formatTelemetrySummary(payload.telemetry),
    });
  }
}

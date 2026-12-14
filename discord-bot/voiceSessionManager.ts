import {
  EndBehaviorType,
  VoiceConnectionStatus,
  entersState,
  joinVoiceChannel,
  type VoiceConnection,
} from '@discordjs/voice';
import type { TextBasedChannel, VoiceBasedChannel } from 'discord.js';
import prism from 'prism-media';
import {
  computeRms16,
  downsample48kStereoTo16kMono,
  pcmToWav,
} from '../ai-core/audioUtils.js';
import type { GeminiClient } from '../ai-core/geminiClient.js';
import { normalizeText } from '../ai-core/knowledgeBase.js';
import type { SpeechService } from '../ai-core/speechService.js';
import type { AppConfig } from '../ai-core/types.js';
import type { AudioCoordinator } from './audioCoordinator.js';
import type { MusicManager } from './musicManager.js';

interface VoiceSession {
  guildId: string;
  channelId: string;
  connection: VoiceConnection;
  textChannel?: TextBasedChannel;
  ttsEnabled: boolean;
  activeReceivers: Set<string>;
  processingUsers: Set<string>;
}

export class VoiceSessionManager {
  private readonly config: AppConfig;
  private readonly gemini: GeminiClient;
  private readonly speech: SpeechService;
  private readonly coordinator: AudioCoordinator;
  private readonly music: MusicManager;
  private readonly getTelemetryFn: () => string;
  private readonly sessions = new Map<string, VoiceSession>();

  constructor(params: {
    config: AppConfig;
    gemini: GeminiClient;
    speech: SpeechService;
    coordinator: AudioCoordinator;
    music: MusicManager;
    getTelemetrySummary: () => string;
  }) {
    this.config = params.config;
    this.gemini = params.gemini;
    this.speech = params.speech;
    this.coordinator = params.coordinator;
    this.music = params.music;
    this.getTelemetryFn = params.getTelemetrySummary;
  }

  hasActiveSession(guildId: string): boolean {
    return this.sessions.has(guildId);
  }

  getActiveGuildIds(): string[] {
    return [...this.sessions.keys()];
  }

  getConnection(guildId: string): VoiceConnection | null {
    return this.sessions.get(guildId)?.connection || null;
  }

  setTtsEnabled(guildId: string, enabled: boolean): boolean {
    const session = this.sessions.get(guildId);
    if (!session) return false;
    session.ttsEnabled = enabled;
    return true;
  }

  isTtsEnabled(guildId: string): boolean {
    return this.sessions.get(guildId)?.ttsEnabled ?? this.config.ttsEnabled;
  }

  async joinChannel(
    voiceChannel: VoiceBasedChannel,
    textChannel?: TextBasedChannel
  ): Promise<VoiceConnection> {
    const guildId = voiceChannel.guild.id;
    const existing = this.sessions.get(guildId);

    if (existing && existing.channelId === voiceChannel.id) {
      if (textChannel) existing.textChannel = textChannel;
      return existing.connection;
    }

    if (existing) {
      this.leaveChannel(guildId);
    }

    const connection = joinVoiceChannel({
      channelId: voiceChannel.id,
      guildId,
      adapterCreator: voiceChannel.guild.voiceAdapterCreator,
      selfDeaf: false,
      selfMute: false,
    });

    const session: VoiceSession = {
      guildId,
      channelId: voiceChannel.id,
      connection,
      textChannel,
      ttsEnabled: this.config.ttsEnabled,
      activeReceivers: new Set(),
      processingUsers: new Set(),
    };
    this.sessions.set(guildId, session);
    this.coordinator.registerGuild(guildId, connection);

    // Tratamento resiliente de reconexao automatica de voz
    connection.on(VoiceConnectionStatus.Disconnected, async () => {
      try {
        await Promise.race([
          entersState(connection, VoiceConnectionStatus.Signalling, 5_000),
          entersState(connection, VoiceConnectionStatus.Connecting, 5_000),
        ]);
        // O Discord esta trocando de servidor/rota de voz automaticamente
      } catch {
        console.warn(`[VoiceSession] Desconectado permanentemente da call na guild ${guildId}.`);
        this.leaveChannel(guildId);
      }
    });

    connection.on('error', (err) => {
      console.error(`[VoiceSession] Erro na conexao de voz (${guildId}):`, err.message);
    });

    try {
      await entersState(connection, VoiceConnectionStatus.Ready, 15_000);
    } catch (err) {
      this.leaveChannel(guildId);
      throw new Error(
        `Nao foi possivel conectar ao canal de voz a tempo: ${
          err instanceof Error ? err.message : String(err)
        }`
      );
    }

    this.attachSpeakingListener(session);
    return connection;
  }

  leaveChannel(guildId: string): boolean {
    const session = this.sessions.get(guildId);
    if (!session) return false;

    this.sessions.delete(guildId);
    this.music.cleanupGuild(guildId);
    this.coordinator.cleanupGuild(guildId);

    try {
      session.connection.destroy();
    } catch {
      // ignore
    }
    return true;
  }

  async speakText(guildId: string, text: string): Promise<void> {
    const session = this.sessions.get(guildId);
    if (!session || !session.ttsEnabled) return;

    const synth = await this.speech.synthesizeSpeech(text);
    await this.coordinator.playTtsPcm(guildId, session.connection, synth.pcm48kStereo);
  }

  cleanupAll(): void {
    for (const guildId of [...this.sessions.keys()]) {
      this.leaveChannel(guildId);
    }
  }

  private attachSpeakingListener(session: VoiceSession): void {
    const { connection, guildId } = session;

    connection.receiver.speaking.on('start', (userId) => {
      if (this.config.voiceMode === 'ptt') return;
      if (session.activeReceivers.has(userId) || session.processingUsers.has(userId)) {
        return;
      }

      session.activeReceivers.add(userId);
      this.captureAndRespond(session, userId)
        .catch((err) => {
          console.error(`[VoiceSession] Erro processando audio de ${userId}:`, err);
        })
        .finally(() => {
          session.activeReceivers.delete(userId);
        });
    });

    console.log(`[VoiceSession] Escuta de voz ativa na guild ${guildId} (modo: ${this.config.voiceMode})`);
  }

  private async captureAndRespond(session: VoiceSession, userId: string): Promise<void> {
    const opusStream = session.connection.receiver.subscribe(userId, {
      end: {
        behavior: EndBehaviorType.AfterSilence,
        duration: this.config.voiceSilenceMs,
      },
    });

    const decoder = new prism.opus.Decoder({
      rate: 48000,
      channels: 2,
      frameSize: 960,
    });

    const pcmChunks: Buffer[] = [];
    let totalBytes = 0;
    const maxBytes = Math.floor((this.config.voiceMaxSpeechMs / 1000) * 48000 * 4);

    await new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        try {
          opusStream.destroy();
          decoder.destroy();
        } catch {
          // ignore
        }
        resolve();
      };

      const maxTimer = setTimeout(finish, this.config.voiceMaxSpeechMs + 500);
      maxTimer.unref();

      decoder.on('data', (chunk: Buffer) => {
        if (totalBytes < maxBytes) {
          pcmChunks.push(chunk);
          totalBytes += chunk.length;
        }
        if (totalBytes >= maxBytes) {
          clearTimeout(maxTimer);
          finish();
        }
      });

      decoder.on('end', () => {
        clearTimeout(maxTimer);
        finish();
      });

      decoder.on('error', () => {
        clearTimeout(maxTimer);
        finish();
      });

      opusStream.on('error', () => {
        clearTimeout(maxTimer);
        finish();
      });

      opusStream.pipe(decoder);
    });

    const pcm48kStereo = Buffer.concat(pcmChunks);
    const minBytes = Math.floor((this.config.voiceMinSpeechMs / 1000) * 48000 * 4);
    if (pcm48kStereo.length < minBytes) {
      return;
    }

    const pcm16kMono = downsample48kStereoTo16kMono(pcm48kStereo);
    const rms = computeRms16(pcm16kMono);
    if (rms < this.config.voiceMinRms) {
      return;
    }

    session.processingUsers.add(userId);
    try {
      const wavBuffer = pcmToWav(pcm16kMono, 16000, 1);
      const transcript = await this.speech.transcribeAudio(wavBuffer, this.config.wakeWords);
      if (!transcript) {
        return;
      }

      if (this.config.voiceMode === 'wakeword') {
        const normalized = normalizeText(transcript);
        const triggered = this.config.wakeWords.some((w) =>
          normalized.includes(normalizeText(w))
        );
        if (!triggered) {
          return;
        }
      }

      const telemetry = this.getTelemetryFn();
      const { reply } = await this.gemini.chat(
        `voice:${session.guildId}`,
        `[Usuario <@${userId}> na call disse]: ${transcript}`,
        { mode: 'voice', telemetryContext: telemetry }
      );

      if (session.textChannel && 'send' in session.textChannel) {
        await session.textChannel
          .send(`🎙️ **<@${userId}>:** ${transcript}\n🤖 **Cursed AI:** ${reply}`)
          .catch(() => {});
      }

      if (session.ttsEnabled) {
        await this.speakText(session.guildId, reply);
      }
    } finally {
      session.processingUsers.delete(userId);
    }
  }
}

import { createRequire } from 'node:module';
import { Readable } from 'node:stream';
import type * as OpusModuleTypes from '@discordjs/opus';
import {
  EndBehaviorType,
  StreamType,
  VoiceConnectionStatus,
  createAudioPlayer,
  createAudioResource,
  entersState,
  joinVoiceChannel,
  type VoiceConnection,
} from '@discordjs/voice';
import type { TextBasedChannel, VoiceBasedChannel, VoiceState } from 'discord.js';
import {
  downsample48kStereoTo16kMono,
  extractActiveSpeech16k,
  pcmToWav,
} from '../ai-core/audioUtils.js';
import type { GeminiClient } from '../ai-core/geminiClient.js';
import { normalizeText } from '../ai-core/knowledgeBase.js';
import type { SpeechService } from '../ai-core/speechService.js';
import type { AppConfig, VoiceMode } from '../ai-core/types.js';
import type { AudioCoordinator } from './audioCoordinator.js';
import type { MusicManager } from './musicManager.js';

const require = createRequire(import.meta.url);
const { OpusEncoder } = require('@discordjs/opus') as typeof OpusModuleTypes;

// 100ms de silencio PCM 48kHz stereo para ativar o recebimento UDP do Discord sem pausar musica
const PRIMING_SILENCE_PCM = Buffer.alloc(48000 * 4 * 0.1);
const EMPTY_CALL_LEAVE_DELAY_MS = 5_000;

interface ArmedPttEntry {
  timer: NodeJS.Timeout;
  expiresAt: number;
}

interface VoiceSession {
  guildId: string;
  channelId: string;
  voiceChannel: VoiceBasedChannel;
  connection: VoiceConnection;
  textChannel?: TextBasedChannel;
  ttsEnabled: boolean;
  activeReceivers: Set<string>;
  processingUsers: Set<string>;
  armedUsers: Map<string, ArmedPttEntry>;
  lastPttUserId?: string;
  emptyLeaveTimer?: NodeJS.Timeout;
}

export class VoiceSessionManager {
  private readonly config: AppConfig;
  private readonly gemini: GeminiClient;
  private readonly speech: SpeechService;
  private readonly coordinator: AudioCoordinator;
  private readonly music: MusicManager;
  private readonly getTelemetryFn: () => string;
  private readonly sessions = new Map<string, VoiceSession>();
  private voiceMode: VoiceMode;
  private lastActiveGuildId: string | null = null;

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
    this.voiceMode = params.config.voiceMode;
  }

  getVoiceMode(): VoiceMode {
    return this.voiceMode;
  }

  setVoiceMode(mode: VoiceMode): void {
    this.voiceMode = mode;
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

  stopSpeaking(guildId: string): void {
    this.coordinator.stopTts(guildId);
  }

  /**
   * Abre janela de escuta unica (Push-to-Talk) para um usuario especifico.
   */
  armUserForSingleUtterance(
    guildId: string,
    userId: string,
    timeoutMs = 15_000
  ): { armed: boolean; timeoutMs?: number; reason?: string } {
    const session = this.sessions.get(guildId);
    if (!session) {
      return { armed: false, reason: 'Nao estou conectado em nenhum canal de voz.' };
    }

    const previous = session.armedUsers.get(userId);
    if (previous) {
      clearTimeout(previous.timer);
      session.armedUsers.delete(userId);
    }

    session.lastPttUserId = userId;
    this.lastActiveGuildId = guildId;

    const safeTimeout = Math.max(5_000, timeoutMs);
    const timer = setTimeout(() => {
      const current = session.armedUsers.get(userId);
      if (current && current.timer === timer) {
        session.armedUsers.delete(userId);
      }
    }, safeTimeout);
    timer.unref();

    session.armedUsers.set(userId, {
      timer,
      expiresAt: Date.now() + safeTimeout,
    });

    // Se o usuario ja estiver com microfone aberto no Discord, inicia captura na hora
    const speakingUsers = session.connection.receiver.speaking.users;
    if (speakingUsers?.has(userId) && !session.activeReceivers.has(userId)) {
      this.startUserCapture(session, userId);
    }

    return { armed: true, timeoutMs: safeTimeout };
  }

  /**
   * Para atalho local (F9 no PC): seleciona o ultimo usuario PTT ou o unico humano na call.
   */
  armDefaultUser(guildId?: string): { armed: boolean; userId?: string; reason?: string } {
    const targetGuild = guildId || this.lastActiveGuildId || this.sessions.keys().next().value;
    if (!targetGuild) {
      return { armed: false, reason: 'Bot nao esta conectado em nenhuma call.' };
    }

    const session = this.sessions.get(targetGuild);
    if (!session) {
      return { armed: false, reason: 'Sessao de voz nao encontrada.' };
    }

    let targetUserId = session.lastPttUserId;
    if (!targetUserId) {
      const humans = [...session.voiceChannel.members.values()].filter((m) => !m.user.bot);
      if (humans.length === 1) {
        targetUserId = humans[0].id;
      }
    }

    if (!targetUserId) {
      return {
        armed: false,
        reason: 'Use /falar ou o botao Falar com IA uma vez para identificar o jogador na call.',
      };
    }

    const res = this.armUserForSingleUtterance(session.guildId, targetUserId);
    return res.armed
      ? { armed: true, userId: targetUserId }
      : { armed: false, reason: res.reason };
  }

  /**
   * Sai automaticamente da call se ficar vazia ou se o proprio bot for desconectado.
   */
  handleVoiceStateUpdate(
    botUserId: string | undefined,
    oldState: VoiceState,
    newState: VoiceState
  ): void {
    const guildId = newState.guild?.id || oldState.guild?.id;
    if (!guildId) return;

    if (botUserId && oldState.id === botUserId && !newState.channelId) {
      this.leaveChannel(guildId);
      return;
    }

    const session = this.sessions.get(guildId);
    if (!session) return;

    const currentVoiceChannel =
      session.voiceChannel.guild.channels.cache.get(session.channelId) || session.voiceChannel;
    if (!currentVoiceChannel.isVoiceBased()) return;

    const humanCount = [...currentVoiceChannel.members.values()].filter((m) => !m.user.bot).length;
    if (humanCount > 0) {
      if (session.emptyLeaveTimer) {
        clearTimeout(session.emptyLeaveTimer);
        session.emptyLeaveTimer = undefined;
      }
      return;
    }

    if (!session.emptyLeaveTimer) {
      session.emptyLeaveTimer = setTimeout(() => {
        session.emptyLeaveTimer = undefined;
        const activeSession = this.sessions.get(guildId);
        if (!activeSession) return;

        const refreshed =
          activeSession.voiceChannel.guild.channels.cache.get(activeSession.channelId) ||
          activeSession.voiceChannel;
        const humansNow = refreshed.isVoiceBased()
          ? [...refreshed.members.values()].filter((m) => !m.user.bot).length
          : 0;

        if (humansNow === 0) {
          console.log(`[VoiceSession] Call vazia na guild ${guildId}; saindo automaticamente.`);
          const ch = activeSession.textChannel;
          this.leaveChannel(guildId);
          if (ch && 'send' in ch) {
            ch.send('👋 Call ficou vazia — desconectado para economizar recursos.').catch(() => {});
          }
        }
      }, EMPTY_CALL_LEAVE_DELAY_MS);
      session.emptyLeaveTimer.unref();
    }
  }

  async joinChannel(
    voiceChannel: VoiceBasedChannel,
    textChannel?: TextBasedChannel,
    initiatedByUserId?: string
  ): Promise<VoiceConnection> {
    const guildId = voiceChannel.guild.id;
    const existing = this.sessions.get(guildId);

    if (existing && existing.channelId === voiceChannel.id) {
      existing.voiceChannel = voiceChannel;
      if (textChannel) existing.textChannel = textChannel;
      if (initiatedByUserId) existing.lastPttUserId = initiatedByUserId;
      this.lastActiveGuildId = guildId;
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
      voiceChannel,
      connection,
      textChannel,
      ttsEnabled: this.config.ttsEnabled,
      activeReceivers: new Set(),
      processingUsers: new Set(),
      armedUsers: new Map(),
      lastPttUserId: initiatedByUserId,
    };
    this.sessions.set(guildId, session);
    this.lastActiveGuildId = guildId;
    this.coordinator.registerGuild(guildId, connection);

    connection.on(VoiceConnectionStatus.Disconnected, async () => {
      try {
        await Promise.race([
          entersState(connection, VoiceConnectionStatus.Signalling, 5_000),
          entersState(connection, VoiceConnectionStatus.Connecting, 5_000),
        ]);
      } catch {
        console.warn(`[VoiceSession] Desconectado permanentemente da call na guild ${guildId}.`);
        this.leaveChannel(guildId);
      }
    });

    connection.on(VoiceConnectionStatus.Destroyed, () => {
      if (this.sessions.has(guildId)) {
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

    // Envia 100ms de silencio para ativar pipeline UDP receptor do Discord rapidamente
    try {
      const primingPlayer = createAudioPlayer();
      primingPlayer.on('error', () => {});
      connection.subscribe(primingPlayer);
      primingPlayer.play(
        createAudioResource(Readable.from([PRIMING_SILENCE_PCM]), {
          inputType: StreamType.Raw,
        })
      );
    } catch {
      // ignore priming errors
    }

    this.attachSpeakingListener(session);
    return connection;
  }

  leaveChannel(guildId: string): boolean {
    const session = this.sessions.get(guildId);
    if (!session) return false;

    this.sessions.delete(guildId);
    if (this.lastActiveGuildId === guildId) {
      this.lastActiveGuildId = this.sessions.keys().next().value || null;
    }

    if (session.emptyLeaveTimer) {
      clearTimeout(session.emptyLeaveTimer);
      session.emptyLeaveTimer = undefined;
    }
    for (const entry of session.armedUsers.values()) {
      clearTimeout(entry.timer);
    }
    session.armedUsers.clear();

    this.music.cleanupGuild(guildId);
    this.coordinator.cleanupGuild(guildId);

    try {
      if (session.connection.state.status !== VoiceConnectionStatus.Destroyed) {
        session.connection.destroy();
      }
    } catch {
      // ignore
    }
    return true;
  }

  async speakText(guildId: string, text: string): Promise<{ firstAudioMs: number }> {
    const session = this.sessions.get(guildId);
    if (!session || !session.ttsEnabled) return { firstAudioMs: 0 };

    return this.coordinator.playTtsStream(
      guildId,
      session.connection,
      async (writePcm48k, signal) => {
        const stats = await this.speech.streamSpeech(text, {
          signal,
          onPcm48kChunk: writePcm48k,
        });
        console.log(
          `[Voice TTS] 1o audio em ${stats.firstChunkMs}ms | total ${stats.totalMs}ms (modelo=${stats.model}, streaming=${stats.streamed ? 'ON' : 'OFF'})`
        );
      }
    );
  }

  cleanupAll(): void {
    for (const guildId of [...this.sessions.keys()]) {
      this.leaveChannel(guildId);
    }
  }

  private attachSpeakingListener(session: VoiceSession): void {
    const { connection, guildId } = session;

    connection.receiver.speaking.on('start', (userId) => {
      this.startUserCapture(session, userId);
    });

    console.log(
      `[VoiceSession] Escuta de voz ativa na guild ${guildId} (modo: ${this.voiceMode}, encoder: @discordjs/opus)`
    );
  }

  private startUserCapture(session: VoiceSession, userId: string): void {
    if (session.activeReceivers.has(userId) || session.processingUsers.has(userId)) {
      return;
    }

    const member = session.voiceChannel.guild.members.cache.get(userId);
    if (member?.user?.bot) return;

    const isArmed = session.armedUsers.has(userId);
    if (this.voiceMode === 'ptt' && !isArmed) {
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
  }

  private async captureAndRespond(session: VoiceSession, userId: string): Promise<void> {
    const opusStream = session.connection.receiver.subscribe(userId, {
      end: {
        behavior: EndBehaviorType.AfterSilence,
        duration: this.config.voiceSilenceMs,
      },
    });

    const decoder = new OpusEncoder(48000, 2);
    const pcmChunks: Buffer[] = [];
    let totalBytes = 0;
    const maxBytes = Math.floor((this.config.voiceMaxSpeechMs / 1000) * 48000 * 4);

    await new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(maxTimer);
        try {
          opusStream.destroy();
        } catch {
          // ignore
        }
        resolve();
      };

      const maxTimer = setTimeout(finish, this.config.voiceMaxSpeechMs + 500);
      maxTimer.unref();

      opusStream.on('data', (opusPacket: Buffer) => {
        try {
          const pcm = decoder.decode(opusPacket);
          if (!pcm || pcm.length === 0) return;
          if (totalBytes + pcm.length > maxBytes) {
            finish();
            return;
          }
          pcmChunks.push(pcm);
          totalBytes += pcm.length;
        } catch {
          // Ignora pacote Opus isolado corrompido ou de transicao DAVE
        }
      });

      opusStream.on('end', finish);
      opusStream.on('close', finish);
      opusStream.on('error', finish);
    });

    if (totalBytes === 0) {
      return;
    }

    const pcm48kStereo = Buffer.concat(pcmChunks, totalBytes);
    const pcm16kMono = downsample48kStereoTo16kMono(pcm48kStereo);
    const vad = extractActiveSpeech16k(pcm16kMono, {
      minRms: this.config.voiceMinRms,
      minSpeechMs: this.config.voiceMinSpeechMs,
    });

    if (!vad.hasSpeech) {
      return;
    }

    // Consome a janela PTT somente apos confirmar fala real no VAD local
    const armedEntry = session.armedUsers.get(userId);
    const wasArmed = Boolean(armedEntry);
    if (armedEntry) {
      clearTimeout(armedEntry.timer);
      session.armedUsers.delete(userId);
    }

    const t0 = Date.now();
    session.processingUsers.add(userId);
    try {
      const wavBuffer = pcmToWav(vad.trimmedPcm, 16000, 1);
      const hintWords = !wasArmed && this.voiceMode === 'wakeword' ? this.config.wakeWords : [];
      const transcript = await this.speech.transcribeAudio(wavBuffer, hintWords);
      if (!transcript) {
        return;
      }

      if (!wasArmed && this.voiceMode === 'wakeword') {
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

      // Envia texto e inicia streaming TTS em paralelo para derrubar a latencia percebida
      const textPromise =
        session.textChannel && 'send' in session.textChannel
          ? session.textChannel
              .send(`🎙️ **<@${userId}>:** ${transcript}\n🤖 **Cursed AI:** ${reply}`)
              .catch(() => {})
          : Promise.resolve();

      const ttsPromise = session.ttsEnabled
        ? this.speakText(session.guildId, reply)
        : Promise.resolve({ firstAudioMs: 0 });

      const [, ttsRes] = await Promise.allSettled([textPromise, ttsPromise]);
      const ttsMs = ttsRes.status === 'fulfilled' ? ttsRes.value.firstAudioMs : 0;
      console.log(
        `[VoiceSession] Turno completo em ${Date.now() - t0}ms (VAD=${vad.activeSpeechMs}ms, 1o_audio=${ttsMs}ms)`
      );
    } finally {
      session.processingUsers.delete(userId);
    }
  }
}

import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import {
  AudioPlayerStatus,
  StreamType,
  createAudioPlayer,
  createAudioResource,
  type AudioResource,
} from '@discordjs/voice';

export interface SimpleAudioPlayer extends EventEmitter {
  play(resource: AudioResource<unknown>): void;
  pause(interpolateSilence?: boolean): boolean;
  unpause(): boolean;
  stop(force?: boolean): boolean;
}

export interface SubscriptionConnection {
  subscribe(player: any): unknown;
}

export interface MusicCoordinationHooks {
  onPauseMusic: () => void;
  onResumeMusic: () => void;
}

interface GuildAudioState {
  guildId: string;
  connection: SubscriptionConnection;
  ttsPlayer: SimpleAudioPlayer;
  musicHooks?: MusicCoordinationHooks;
  isSpeaking: boolean;
  pendingCount: number;
  chain: Promise<void>;
  activeReject?: (err: Error) => void;
}

export interface AudioCoordinatorDeps {
  createPlayer?: () => SimpleAudioPlayer;
  createRawResource?: (pcmBuffer: Buffer) => AudioResource<unknown>;
}

export class AudioCoordinator {
  private readonly states = new Map<string, GuildAudioState>();
  private readonly createPlayerFn: () => SimpleAudioPlayer;
  private readonly createRawResourceFn: (pcmBuffer: Buffer) => AudioResource<unknown>;

  constructor(deps?: AudioCoordinatorDeps) {
    this.createPlayerFn = deps?.createPlayer || (() => createAudioPlayer() as unknown as SimpleAudioPlayer);
    this.createRawResourceFn =
      deps?.createRawResource ||
      ((pcmBuffer: Buffer) =>
        createAudioResource(Readable.from(pcmBuffer), {
          inputType: StreamType.Raw,
        }));
  }

  registerGuild(
    guildId: string,
    connection: SubscriptionConnection,
    musicHooks?: MusicCoordinationHooks
  ): void {
    const existing = this.states.get(guildId);
    if (existing) {
      existing.connection = connection;
      if (musicHooks) {
        existing.musicHooks = musicHooks;
      }
      return;
    }

    const ttsPlayer = this.createPlayerFn();
    ttsPlayer.on('error', (err: Error) => {
      console.error(`[AudioCoordinator] Erro no player TTS (guild ${guildId}):`, err.message);
    });

    this.states.set(guildId, {
      guildId,
      connection,
      ttsPlayer,
      musicHooks,
      isSpeaking: false,
      pendingCount: 0,
      chain: Promise.resolve(),
    });
  }

  setMusicHooks(guildId: string, hooks: MusicCoordinationHooks): void {
    const state = this.states.get(guildId);
    if (state) {
      state.musicHooks = hooks;
    }
  }

  isTtsSpeaking(guildId: string): boolean {
    const state = this.states.get(guildId);
    return Boolean(state?.isSpeaking);
  }

  /**
   * Reproduz audio PCM 48kHz stereo na call em fila sequencial.
   * Pausa automaticamente a musica ativa antes de falar e retoma sem conflito ao concluir.
   */
  playTtsPcm(
    guildId: string,
    connection: SubscriptionConnection,
    pcm48kStereo: Buffer
  ): Promise<void> {
    if (!this.states.has(guildId)) {
      this.registerGuild(guildId, connection);
    }

    const state = this.states.get(guildId)!;
    state.connection = connection;
    state.pendingCount += 1;

    const runTask = async () => {
      try {
        await this.executeSingleTts(state, pcm48kStereo);
      } finally {
        state.pendingCount = Math.max(0, state.pendingCount - 1);
        if (state.pendingCount === 0) {
          state.isSpeaking = false;
          state.musicHooks?.onResumeMusic();
        }
      }
    };

    state.chain = state.chain.then(runTask, runTask);
    return state.chain;
  }

  stopTts(guildId: string): void {
    const state = this.states.get(guildId);
    if (!state) return;
    try {
      state.ttsPlayer.stop(true);
    } catch {
      // ignore
    }
    state.isSpeaking = false;
    state.activeReject?.(new Error('TTS interrompido.'));
    state.activeReject = undefined;
  }

  cleanupGuild(guildId: string): void {
    const state = this.states.get(guildId);
    if (!state) return;
    this.stopTts(guildId);
    this.states.delete(guildId);
  }

  private async executeSingleTts(state: GuildAudioState, pcm48kStereo: Buffer): Promise<void> {
    if (pcm48kStereo.length === 0) return;

    if (!state.isSpeaking) {
      state.isSpeaking = true;
      state.musicHooks?.onPauseMusic();
    }

    state.connection.subscribe(state.ttsPlayer);

    const estimatedDurationMs = Math.max(
      1_500,
      Math.round((pcm48kStereo.length / (48000 * 4)) * 1000) + 6_000
    );

    const resource = this.createRawResourceFn(pcm48kStereo);

    await new Promise<void>((resolve, reject) => {
      let settled = false;

      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(safetyTimer);
        state.ttsPlayer.off(AudioPlayerStatus.Idle, onIdle);
        state.ttsPlayer.off('error', onError);
        state.activeReject = undefined;
        if (err) reject(err);
        else resolve();
      };

      const onIdle = () => finish();
      const onError = (err: Error) => finish(err);

      const safetyTimer = setTimeout(() => {
        try {
          state.ttsPlayer.stop(true);
        } catch {
          // ignore
        }
        finish();
      }, estimatedDurationMs);
      safetyTimer.unref();

      state.activeReject = (err: Error) => finish(err);
      state.ttsPlayer.once(AudioPlayerStatus.Idle, onIdle);
      state.ttsPlayer.once('error', onError);
      state.ttsPlayer.play(resource);
    });
  }
}

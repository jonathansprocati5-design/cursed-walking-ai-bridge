import { EventEmitter } from 'node:events';
import { PassThrough, Readable } from 'node:stream';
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

interface TtsTaskToken {
  cancelled: boolean;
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
  activeAbort?: () => void;
  tasks: Set<TtsTaskToken>;
  cleanedUp: boolean;
}

export interface AudioCoordinatorDeps {
  createPlayer?: () => SimpleAudioPlayer;
  createRawResource?: (pcmBuffer: Buffer) => AudioResource<unknown>;
  createStreamResource?: (pcmStream: Readable) => AudioResource<unknown>;
}

// ~100ms de pre-buffer em PCM 48kHz stereo 16-bit (19200 bytes) para tocar sem engasgos
const STREAM_PREBUFFER_BYTES = 48000 * 4 * 0.1;

export class AudioCoordinator {
  private readonly states = new Map<string, GuildAudioState>();
  private readonly createPlayerFn: () => SimpleAudioPlayer;
  private readonly createRawResourceFn: (pcmBuffer: Buffer) => AudioResource<unknown>;
  private readonly createStreamResourceFn: (pcmStream: Readable) => AudioResource<unknown>;

  constructor(deps?: AudioCoordinatorDeps) {
    this.createPlayerFn =
      deps?.createPlayer || (() => createAudioPlayer() as unknown as SimpleAudioPlayer);
    this.createRawResourceFn =
      deps?.createRawResource ||
      ((pcmBuffer: Buffer) =>
        createAudioResource(Readable.from(pcmBuffer), {
          inputType: StreamType.Raw,
        }));
    this.createStreamResourceFn =
      deps?.createStreamResource ||
      ((pcmStream: Readable) =>
        createAudioResource(pcmStream, {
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
      tasks: new Set(),
      cleanedUp: false,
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
   * Reproduz audio PCM 48kHz stereo completo na call em fila sequencial.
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
    const token: TtsTaskToken = { cancelled: false };
    state.tasks.add(token);

    const runTask = async () => {
      try {
        if (!token.cancelled && !state.cleanedUp) {
          await this.executeSingleTts(state, pcm48kStereo);
        }
      } finally {
        state.tasks.delete(token);
        state.pendingCount = Math.max(0, state.pendingCount - 1);
        if (state.pendingCount === 0) {
          state.isSpeaking = false;
          if (!state.cleanedUp && this.states.get(guildId) === state) {
            state.musicHooks?.onResumeMusic();
          }
        }
      }
    };

    state.chain = state.chain.then(runTask, runTask);
    return state.chain;
  }

  /**
   * Reproduz audio TTS em streaming em tempo real assim que o primeiro pre-buffer chega,
   * pausando a musica apenas no momento em que o audio comeca e retomando ao concluir a fila.
   */
  playTtsStream(
    guildId: string,
    connection: SubscriptionConnection,
    producer: (writePcm48k: (chunk: Buffer) => void, signal: AbortSignal) => Promise<void>
  ): Promise<{ firstAudioMs: number }> {
    if (!this.states.has(guildId)) {
      this.registerGuild(guildId, connection);
    }

    const state = this.states.get(guildId)!;
    state.connection = connection;
    state.pendingCount += 1;
    const token: TtsTaskToken = { cancelled: false };
    state.tasks.add(token);

    let metrics: { firstAudioMs: number } = { firstAudioMs: 0 };

    const runTask = async () => {
      try {
        if (!token.cancelled && !state.cleanedUp) {
          metrics = await this.executeStreamTts(state, producer);
        }
      } finally {
        state.tasks.delete(token);
        state.pendingCount = Math.max(0, state.pendingCount - 1);
        if (state.pendingCount === 0) {
          state.isSpeaking = false;
          if (!state.cleanedUp && this.states.get(guildId) === state) {
            state.musicHooks?.onResumeMusic();
          }
        }
      }
    };

    state.chain = state.chain.then(runTask, runTask);
    return state.chain.then(() => metrics);
  }

  stopTts(guildId: string): void {
    const state = this.states.get(guildId);
    if (!state) return;
    // Cancela tambem as falas ainda enfileiradas, nao so a atual.
    for (const task of state.tasks) {
      task.cancelled = true;
    }
    try {
      state.activeAbort?.();
    } catch {
      // ignore
    }
    state.activeAbort = undefined;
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
    state.cleanedUp = true;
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

  private async executeStreamTts(
    state: GuildAudioState,
    producer: (writePcm48k: (chunk: Buffer) => void, signal: AbortSignal) => Promise<void>
  ): Promise<{ firstAudioMs: number }> {
    const t0 = Date.now();
    const abortController = new AbortController();
    const passThrough = new PassThrough();

    let startedPlayback = false;
    let firstAudioMs = 0;
    const prebufferChunks: Buffer[] = [];
    let prebufferBytes = 0;
    let totalBytes = 0;

    let playbackPromise: Promise<void> | null = null;
    let settlePlayback: ((err?: Error) => void) | null = null;

    const cleanupPlayerListeners = (onIdle: () => void, onError: (e: Error) => void) => {
      state.ttsPlayer.off(AudioPlayerStatus.Idle, onIdle);
      state.ttsPlayer.off('error', onError);
    };

    const startPlayback = () => {
      if (startedPlayback || abortController.signal.aborted) return;
      startedPlayback = true;
      firstAudioMs = Date.now() - t0;

      if (!state.isSpeaking) {
        state.isSpeaking = true;
        state.musicHooks?.onPauseMusic();
      }

      state.connection.subscribe(state.ttsPlayer);

      for (const buf of prebufferChunks) {
        if (!passThrough.destroyed && !passThrough.writableEnded) {
          passThrough.write(buf);
        }
      }
      prebufferChunks.length = 0;

      const resource = this.createStreamResourceFn(passThrough);

      playbackPromise = new Promise<void>((resolve, reject) => {
        let settled = false;
        let safetyTimer: NodeJS.Timeout | undefined;

        const finish = (err?: Error) => {
          if (settled) return;
          settled = true;
          if (safetyTimer) clearTimeout(safetyTimer);
          cleanupPlayerListeners(onIdle, onError);
          state.activeReject = undefined;
          if (err) reject(err);
          else resolve();
        };

        const onIdle = () => finish();
        const onError = (err: Error) => finish(err);

        // Timeout de seguranca maximo (renova apenas se necessario, max 90s para falas TTS)
        safetyTimer = setTimeout(() => {
          try {
            state.ttsPlayer.stop(true);
          } catch {
            // ignore
          }
          finish();
        }, 90_000);
        safetyTimer.unref();

        settlePlayback = finish;
        state.activeReject = (err: Error) => finish(err);
        state.ttsPlayer.once(AudioPlayerStatus.Idle, onIdle);
        state.ttsPlayer.once('error', onError);
        state.ttsPlayer.play(resource);
      });
    };

    state.activeAbort = () => {
      abortController.abort();
      if (!passThrough.destroyed) {
        passThrough.destroy();
      }
    };

    try {
      await producer((chunk: Buffer) => {
        if (abortController.signal.aborted || chunk.length === 0) return;
        totalBytes += chunk.length;

        if (!startedPlayback) {
          prebufferChunks.push(chunk);
          prebufferBytes += chunk.length;
          if (prebufferBytes >= STREAM_PREBUFFER_BYTES) {
            startPlayback();
          }
        } else if (!passThrough.destroyed && !passThrough.writableEnded) {
          passThrough.write(chunk);
        }
      }, abortController.signal);

      if (abortController.signal.aborted) {
        if (!passThrough.destroyed) passThrough.destroy();
        return { firstAudioMs };
      }

      if (!startedPlayback && totalBytes > 0) {
        startPlayback();
      }

      if (!passThrough.destroyed && !passThrough.writableEnded) {
        passThrough.end();
      }

      if (playbackPromise) {
        await playbackPromise;
      }

      return { firstAudioMs };
    } catch (err) {
      if (!passThrough.destroyed) {
        passThrough.destroy();
      }
      if (settlePlayback) {
        (settlePlayback as (err?: Error) => void)(
          err instanceof Error ? err : new Error(String(err))
        );
      }
      throw err;
    } finally {
      state.activeAbort = undefined;
    }
  }
}

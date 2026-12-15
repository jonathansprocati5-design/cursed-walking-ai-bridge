import { spawn, type ChildProcess } from 'node:child_process';
import {
  AudioPlayerStatus,
  StreamType,
  createAudioPlayer,
  createAudioResource,
  type AudioPlayer,
  type AudioResource,
} from '@discordjs/voice';
import type { TextBasedChannel } from 'discord.js';
import type { AppConfig } from '../ai-core/types.js';
import type { AudioCoordinator, SubscriptionConnection } from './audioCoordinator.js';

export interface MusicTrack {
  title: string;
  url: string;
  duration: number;
  uploader: string;
  requestedBy: string;
}

interface GuildMusicState {
  guildId: string;
  connection: SubscriptionConnection;
  textChannel?: TextBasedChannel;
  player: AudioPlayer;
  queue: MusicTrack[];
  currentTrack: MusicTrack | null;
  currentResource: AudioResource<unknown> | null;
  activeProcesses: ChildProcess[];
  volumePercent: number;
  pausedByUser: boolean;
  pausedForTts: boolean;
}

const MAX_QUEUE_SIZE = 50;
const MAX_PLAYLIST_IMPORT = 15;

export function formatDuration(seconds: number): string {
  const total = Math.max(0, Math.floor(Number(seconds) || 0));
  if (!total) return 'ao vivo / desconhecida';
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return hrs > 0 ? `${hrs}:${pad(mins)}:${pad(secs)}` : `${mins}:${pad(secs)}`;
}

function isHttpUrl(input: string): boolean {
  return /^https?:\/\/\S+$/i.test(input.trim());
}

function isPrivateIpv4(host: string): boolean {
  const parts = host.split('.');
  if (parts.length !== 4 || parts.some((p) => !/^\d{1,3}$/.test(p))) return false;
  const [a, b] = parts.map(Number);
  if (parts.some((p) => Number(p) > 255)) return false;
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  );
}

/**
 * Bloqueia apenas destinos locais/privados (IP literal ou localhost).
 * Sites publicos arbitrarios continuam permitidos para facilitar testes.
 */
export function isBlockedMusicUrl(input: string): boolean {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    return false;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return true;
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return true;
  if (isPrivateIpv4(host)) return true;
  if (host.includes(':')) {
    if (host === '::1' || host === '::') return true;
    if (/^fe[89ab]/.test(host)) return true; // fe80::/10 link-local
    if (/^f[cd]/.test(host)) return true; // fc00::/7 unique-local
    const mapped = host.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped && isPrivateIpv4(mapped[1])) return true;
  }
  return false;
}

const MAX_RESOLVE_STDOUT_BYTES = 5 * 1024 * 1024;
const MAX_STDERR_TAIL_CHARS = 64 * 1024;

function appendTail(current: string, chunk: string, maxChars: number): string {
  const next = current + chunk;
  return next.length > maxChars ? next.slice(next.length - maxChars) : next;
}

export class MusicManager {
  private readonly config: AppConfig;
  private readonly coordinator: AudioCoordinator;
  private readonly states = new Map<string, GuildMusicState>();
  private readonly guildVolumes = new Map<string, number>();

  constructor(config: AppConfig, coordinator: AudioCoordinator) {
    this.config = config;
    this.coordinator = coordinator;
  }

  getQueueSnapshot(guildId: string): {
    currentTrack: MusicTrack | null;
    queue: MusicTrack[];
    volumePercent: number;
    paused: boolean;
  } {
    const state = this.states.get(guildId);
    if (!state) {
      return {
        currentTrack: null,
        queue: [],
        volumePercent: this.guildVolumes.get(guildId) ?? this.config.musicDefaultVolume,
        paused: false,
      };
    }
    return {
      currentTrack: state.currentTrack,
      queue: [...state.queue],
      volumePercent: state.volumePercent,
      paused: state.pausedByUser,
    };
  }

  async enqueue(params: {
    guildId: string;
    connection: SubscriptionConnection;
    textChannel?: TextBasedChannel;
    query: string;
    requestedBy: string;
  }): Promise<{
    added: MusicTrack[];
    startedImmediately: boolean;
    currentTrack: MusicTrack | null;
    queueLength: number;
  }> {
    const tracks = await this.resolveTracks(params.query, params.requestedBy);
    const state = this.getOrCreateState(params.guildId, params.connection, params.textChannel);

    const remainingSpace = Math.max(0, MAX_QUEUE_SIZE - state.queue.length);
    if (remainingSpace === 0) {
      throw new Error(`A fila esta cheia (maximo ${MAX_QUEUE_SIZE} musicas).`);
    }

    const added = tracks.slice(0, remainingSpace);
    state.queue.push(...added);

    const isTtsActive = this.coordinator.isTtsSpeaking(params.guildId);
    const startedImmediately = !state.currentTrack && !state.pausedForTts && !isTtsActive;

    if (startedImmediately) {
      await this.playNext(state);
    }

    return {
      added,
      startedImmediately,
      currentTrack: state.currentTrack,
      queueLength: state.queue.length,
    };
  }

  pause(guildId: string): boolean {
    const state = this.states.get(guildId);
    if (!state || !state.currentTrack) return false;
    state.pausedByUser = true;
    return state.player.pause(true);
  }

  resume(guildId: string): boolean {
    const state = this.states.get(guildId);
    if (!state || !state.currentTrack) return false;
    state.pausedByUser = false;
    if (!state.pausedForTts) {
      state.connection.subscribe(state.player);
      return state.player.unpause();
    }
    return true;
  }

  skip(guildId: string): MusicTrack | null {
    const state = this.states.get(guildId);
    if (!state || !state.currentTrack) return null;
    const skipped = state.currentTrack;
    state.pausedByUser = false;
    this.killActiveProcesses(state);
    state.player.stop(true);
    return skipped;
  }

  stop(guildId: string): boolean {
    const state = this.states.get(guildId);
    if (!state) return false;
    const hadAnything = Boolean(state.currentTrack) || state.queue.length > 0;
    state.queue = [];
    state.currentTrack = null;
    state.currentResource = null;
    state.pausedByUser = false;
    this.killActiveProcesses(state);
    state.player.stop(true);
    return hadAnything;
  }

  setVolume(guildId: string, percent: number): number {
    const clamped = Math.max(0, Math.min(150, Math.round(percent)));
    // Persiste mesmo antes do primeiro /play, para valer na proxima faixa.
    this.guildVolumes.set(guildId, clamped);
    const state = this.states.get(guildId);
    if (state) {
      state.volumePercent = clamped;
      state.currentResource?.volume?.setVolume(clamped / 100);
    }
    return clamped;
  }

  cleanupGuild(guildId: string): void {
    const state = this.states.get(guildId);
    if (!state) return;
    this.states.delete(guildId);
    state.queue = [];
    state.currentTrack = null;
    state.currentResource = null;
    this.killActiveProcesses(state);
    try {
      state.player.stop(true);
    } catch {
      // ignore
    }
  }

  cleanupAll(): void {
    for (const guildId of [...this.states.keys()]) {
      this.cleanupGuild(guildId);
    }
  }

  private getOrCreateState(
    guildId: string,
    connection: SubscriptionConnection,
    textChannel?: TextBasedChannel
  ): GuildMusicState {
    const existing = this.states.get(guildId);
    if (existing) {
      existing.connection = connection;
      if (textChannel) existing.textChannel = textChannel;
      this.registerHooks(existing);
      return existing;
    }

    const player = createAudioPlayer();
    const state: GuildMusicState = {
      guildId,
      connection,
      textChannel,
      player,
      queue: [],
      currentTrack: null,
      currentResource: null,
      activeProcesses: [],
      volumePercent: this.guildVolumes.get(guildId) ?? this.config.musicDefaultVolume,
      pausedByUser: false,
      pausedForTts: false,
    };

    player.on(AudioPlayerStatus.Idle, () => {
      // Sempre limpa a faixa encerrada (ex.: /skip durante o TTS); se o TTS
      // estiver falando, apenas adia o playNext para o onResumeMusic.
      this.killActiveProcesses(state);
      state.currentTrack = null;
      state.currentResource = null;
      state.pausedByUser = false;
      if (state.pausedForTts) return;
      this.playNext(state).catch((err) => {
        console.error('[MusicManager] Erro ao tocar proxima musica:', err);
      });
    });

    player.on('error', (err) => {
      console.error('[MusicManager] Erro no player de musica:', err.message);
      this.killActiveProcesses(state);
      const failedTitle = state.currentTrack?.title || 'faixa';
      state.currentTrack = null;
      state.currentResource = null;
      if (state.textChannel && 'send' in state.textChannel) {
        state.textChannel
          .send(`⚠️ Erro ao reproduzir **${failedTitle}**, avancando para a proxima...`)
          .catch(() => {});
      }
      if (state.pausedForTts) return;
      this.playNext(state).catch(() => {});
    });

    this.states.set(guildId, state);
    this.registerHooks(state);
    return state;
  }

  private registerHooks(state: GuildMusicState): void {
    this.coordinator.registerGuild(state.guildId, state.connection, {
      onPauseMusic: () => {
        state.pausedForTts = true;
        if (state.currentTrack && !state.pausedByUser) {
          state.player.pause(true);
        }
      },
      onResumeMusic: () => {
        state.pausedForTts = false;
        if (state.currentTrack) {
          state.connection.subscribe(state.player);
          if (!state.pausedByUser) {
            state.player.unpause();
          }
        } else if (state.queue.length > 0) {
          this.playNext(state).catch((err) => {
            console.error('[MusicManager] Erro ao retomar fila apos TTS:', err);
          });
        }
      },
    });
  }

  private async resolveTracks(rawQuery: string, requestedBy: string): Promise<MusicTrack[]> {
    const query = rawQuery.trim();
    if (!query) {
      throw new Error('Informe o nome da musica ou um link.');
    }

    if (isHttpUrl(query) && isBlockedMusicUrl(query)) {
      throw new Error('URL para endereco local/privado nao e permitida.');
    }
    const target = isHttpUrl(query) ? query : `ytsearch1:${query}`;
    const args = [
      '--dump-single-json',
      '--flat-playlist',
      '--no-warnings',
      '--skip-download',
      '--playlist-end',
      String(MAX_PLAYLIST_IMPORT),
      '--',
      target,
    ];

    const ytdlpBin = this.config.ytdlpPath || 'yt-dlp';

    return new Promise<MusicTrack[]>((resolve, reject) => {
      const proc = spawn(ytdlpBin, args, {
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      let stdout = '';
      let stdoutBytes = 0;
      let stderr = '';
      let settled = false;
      const failOnce = (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      };
      const timer = setTimeout(() => {
        try {
          proc.kill('SIGTERM');
          setTimeout(() => {
            try {
              proc.kill('SIGKILL');
            } catch {
              // ignore
            }
          }, 3_000).unref();
        } catch {
          // ignore
        }
        failOnce(new Error('Tempo esgotado buscando a musica via yt-dlp.'));
      }, 25_000);

      proc.stdout.on('data', (d: Buffer) => {
        stdoutBytes += d.length;
        if (stdoutBytes > MAX_RESOLVE_STDOUT_BYTES) {
          try {
            proc.kill('SIGTERM');
          } catch {
            // ignore
          }
          failOnce(new Error('Resposta do yt-dlp grande demais.'));
          return;
        }
        stdout += d.toString('utf8');
      });
      proc.stderr.on('data', (d: Buffer) => {
        stderr = appendTail(stderr, d.toString('utf8'), MAX_STDERR_TAIL_CHARS);
      });

      proc.on('error', (err: NodeJS.ErrnoException) => {
        if (err.code === 'ENOENT') {
          failOnce(
            new Error(
              `Executavel '${ytdlpBin}' nao encontrado! Instale o yt-dlp e o ffmpeg no sistema ou configure YTDLP_PATH no .env.`
            )
          );
          return;
        }
        failOnce(new Error(`Falha ao executar yt-dlp: ${err.message}`));
      });

      proc.on('close', (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (code !== 0 || !stdout.trim()) {
          const detail = stderr.trim().split(/\r?\n/).slice(-2).join(' ');
          reject(
            new Error(`Nao foi possivel localizar a faixa online${detail ? `: ${detail}` : '.'}`)
          );
          return;
        }

        try {
          const parsed = JSON.parse(stdout) as {
            entries?: Array<Record<string, unknown>>;
            title?: string;
            webpage_url?: string;
            url?: string;
            id?: string;
            duration?: number;
            uploader?: string;
            channel?: string;
          };

          const entries = Array.isArray(parsed.entries) ? parsed.entries : [parsed];
          const tracks: MusicTrack[] = entries
            .filter(Boolean)
            .slice(0, MAX_PLAYLIST_IMPORT)
            .map((entry) => {
              const rawUrl = String(entry.webpage_url || entry.url || '');
              const url = isHttpUrl(rawUrl)
                ? rawUrl
                : entry.id
                  ? `https://www.youtube.com/watch?v=${String(entry.id)}`
                  : '';
              return {
                title: String(entry.title || 'Musica sem titulo'),
                url,
                duration: Number(entry.duration) || 0,
                uploader: String(entry.uploader || entry.channel || ''),
                requestedBy,
              };
            })
            .filter((t) => Boolean(t.url) && !isBlockedMusicUrl(t.url));

          if (tracks.length === 0) {
            reject(new Error('Nenhuma musica encontrada para essa busca.'));
            return;
          }
          resolve(tracks);
        } catch (err) {
          reject(
            new Error(
              `Erro ao interpretar resposta do yt-dlp: ${
                err instanceof Error ? err.message : String(err)
              }`
            )
          );
        }
      });
    });
  }

  private async playNext(state: GuildMusicState): Promise<void> {
    if (state.pausedForTts) return;
    if (state.queue.length === 0) {
      state.currentTrack = null;
      state.currentResource = null;
      return;
    }

    const track = state.queue.shift()!;
    if (isBlockedMusicUrl(track.url)) {
      console.warn(`[MusicManager] Faixa com URL local/privada ignorada: ${track.title}`);
      return this.playNext(state);
    }
    state.currentTrack = track;
    state.pausedByUser = false;

    const ytdlpBin = this.config.ytdlpPath || 'yt-dlp';
    const ffmpegBin = this.config.ffmpegPath || 'ffmpeg';

    const ytdlp = spawn(
      ytdlpBin,
      ['-f', 'bestaudio/best', '--no-playlist', '--no-warnings', '--quiet', '-o', '-', '--', track.url],
      { shell: false, stdio: ['ignore', 'pipe', 'pipe'] }
    );

    const ffmpeg = spawn(
      ffmpegBin,
      ['-loglevel', 'error', '-i', 'pipe:0', '-vn', '-f', 's16le', '-ar', '48000', '-ac', '2', 'pipe:1'],
      { shell: false, stdio: ['pipe', 'pipe', 'pipe'] }
    );

    state.activeProcesses = [ytdlp, ffmpeg];

    // Drena stderr (senao o pipe enche e o processo trava), guardando so a cauda.
    let ytdlpStderr = '';
    let ffmpegStderr = '';
    ytdlp.stderr.on('data', (d: Buffer) => {
      ytdlpStderr = appendTail(ytdlpStderr, d.toString('utf8'), 4_096);
    });
    ffmpeg.stderr.on('data', (d: Buffer) => {
      ffmpegStderr = appendTail(ffmpegStderr, d.toString('utf8'), 4_096);
    });
    ytdlp.on('close', (code) => {
      if (code && code !== 0 && state.currentTrack === track && ytdlpStderr.trim()) {
        console.warn(`[MusicManager] yt-dlp saiu com codigo ${code}: ${ytdlpStderr.trim().slice(-500)}`);
      }
    });
    ffmpeg.on('close', (code) => {
      if (code && code !== 0 && state.currentTrack === track && ffmpegStderr.trim()) {
        console.warn(`[MusicManager] ffmpeg saiu com codigo ${code}: ${ffmpegStderr.trim().slice(-500)}`);
      }
    });

    ytdlp.on('error', (err) => {
      console.error('[MusicManager] Erro no yt-dlp:', err.message);
      ffmpeg.stdin.destroy();
    });

    ffmpeg.on('error', (err: NodeJS.ErrnoException) => {
      console.error('[MusicManager] Erro no ffmpeg:', err.message);
      if (err.code === 'ENOENT' && state.textChannel && 'send' in state.textChannel) {
        state.textChannel
          .send(
            `❌ Executavel \`${ffmpegBin}\` nao encontrado! Instale o **ffmpeg** e garanta que ele esteja no PATH (ou configure \`FFMPEG_PATH\` no \`.env\`).`
          )
          .catch(() => {});
      }
      ytdlp.kill('SIGTERM');
    });

    ffmpeg.stdin.on('error', () => {
      // Ignora EPIPE ao pular ou parar musica
    });
    ytdlp.stdout.on('error', () => {});
    ytdlp.stdout.pipe(ffmpeg.stdin);

    const resource = createAudioResource(ffmpeg.stdout, {
      inputType: StreamType.Raw,
      inlineVolume: true,
    });
    resource.volume?.setVolume(state.volumePercent / 100);
    state.currentResource = resource;

    state.connection.subscribe(state.player);
    state.player.play(resource);
  }

  private killActiveProcesses(state: GuildMusicState): void {
    for (const proc of state.activeProcesses) {
      try {
        if (!proc.killed) {
          proc.kill('SIGTERM');
        }
      } catch {
        // ignore
      }
    }
    state.activeProcesses = [];
  }
}

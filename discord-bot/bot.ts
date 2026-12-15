import {
  Client,
  EmbedBuilder,
  Events,
  GatewayIntentBits,
  MessageFlags,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type GuildMember,
  type Message,
  type TextBasedChannel,
} from 'discord.js';
import { assertDiscordConfig } from '../ai-core/config.js';
import type { GeminiClient } from '../ai-core/geminiClient.js';
import type { KnowledgeBase } from '../ai-core/knowledgeBase.js';
import type { AppConfig, VoiceMode } from '../ai-core/types.js';
import type { BridgeServer } from '../minecraft-bridge/bridgeServer.js';
import { formatTelemetrySummary } from '../minecraft-bridge/protocol.js';
import type { AudioCoordinator } from './audioCoordinator.js';
import { VOICE_BUTTON_IDS, buildVoiceControlRow, registerSlashCommands } from './commands.js';
import { formatDuration, type MusicManager } from './musicManager.js';
import type { VisionHandler } from './visionHandler.js';
import type { VoiceSessionManager } from './voiceSessionManager.js';

export function splitDiscordMessage(text: string, maxLen = 1950): string[] {
  const cleaned = String(text || '').trim();
  if (!cleaned) return [''];
  if (cleaned.length <= maxLen) return [cleaned];

  const chunks: string[] = [];
  let remaining = cleaned;

  while (remaining.length > 0) {
    if (remaining.length <= maxLen) {
      chunks.push(remaining);
      break;
    }

    let cut = remaining.lastIndexOf('\n\n', maxLen);
    if (cut < Math.floor(maxLen * 0.3)) {
      cut = remaining.lastIndexOf('\n', maxLen);
    }
    if (cut < Math.floor(maxLen * 0.25)) {
      cut = remaining.lastIndexOf(' ', maxLen);
    }
    if (cut <= 0) {
      cut = maxLen;
    }

    chunks.push(remaining.slice(0, cut).trimEnd());
    remaining = remaining.slice(cut).trimStart();
  }

  return chunks;
}


export const MAX_DISCORD_IMAGE_BYTES = 10 * 1024 * 1024;
const ALLOWED_IMAGE_MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

export interface DiscordImageAttachmentLike {
  url: string;
  size?: number;
  contentType?: string | null;
  name?: string | null;
}

/** Baixa anexo de imagem do Discord com limite de tamanho, timeout e formatos permitidos. */
export async function downloadDiscordImage(
  attachment: DiscordImageAttachmentLike,
  fetchFn: typeof fetch = fetch
): Promise<Buffer> {
  const mime = String(attachment.contentType || '').split(';')[0].trim().toLowerCase();
  if (!ALLOWED_IMAGE_MIME_TYPES.has(mime)) {
    throw new Error('Formato de imagem nao suportado. Envie PNG, JPEG, WebP ou GIF.');
  }
  if (typeof attachment.size === 'number' && attachment.size > MAX_DISCORD_IMAGE_BYTES) {
    throw new Error('Imagem grande demais (maximo 10 MB).');
  }
  const res = await fetchFn(attachment.url, { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) {
    throw new Error('Nao consegui baixar a imagem anexada.');
  }
  const declared = Number(res.headers.get('content-length') || 0);
  if (declared > MAX_DISCORD_IMAGE_BYTES) {
    throw new Error('Imagem grande demais (maximo 10 MB).');
  }
  if (!res.body) {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > MAX_DISCORD_IMAGE_BYTES) throw new Error('Imagem grande demais (maximo 10 MB).');
    return buf;
  }
  const reader = res.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_DISCORD_IMAGE_BYTES) {
      await reader.cancel().catch(() => {});
      throw new Error('Imagem grande demais (maximo 10 MB).');
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

export class DiscordBotApp {
  private readonly config: AppConfig;
  private readonly client: Client;
  private readonly knowledgeBase: KnowledgeBase;
  private readonly gemini: GeminiClient;
  private readonly bridgeServer: BridgeServer;
  private readonly coordinator: AudioCoordinator;
  private readonly musicManager: MusicManager;
  private readonly voiceManager: VoiceSessionManager;
  private readonly visionHandler: VisionHandler;
  private lastActiveTextChannel: TextBasedChannel | null = null;

  constructor(deps: {
    config: AppConfig;
    knowledgeBase: KnowledgeBase;
    gemini: GeminiClient;
    bridgeServer: BridgeServer;
    coordinator: AudioCoordinator;
    musicManager: MusicManager;
    voiceManager: VoiceSessionManager;
    visionHandler: VisionHandler;
  }) {
    this.config = deps.config;
    this.knowledgeBase = deps.knowledgeBase;
    this.gemini = deps.gemini;
    this.bridgeServer = deps.bridgeServer;
    this.coordinator = deps.coordinator;
    this.musicManager = deps.musicManager;
    this.voiceManager = deps.voiceManager;
    this.visionHandler = deps.visionHandler;

    this.client = new Client({
      // Texto de IA/titulos/transcricoes nunca deve pingar @everyone/cargos/usuarios.
      allowedMentions: { parse: [] },
      intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.GuildVoiceStates,
        GatewayIntentBits.MessageContent,
      ],
    });

    this.bindDiscordEvents();
    this.bindBridgeEvents();
  }

  async start(): Promise<void> {
    assertDiscordConfig(this.config);

    if (this.config.discordClientId) {
      await registerSlashCommands(this.config).catch((err) => {
        console.warn('[DiscordBot] Aviso ao registrar comandos:', err.message);
      });
    }

    await this.client.login(this.config.discordToken);
  }

  async stop(): Promise<void> {
    this.voiceManager.cleanupAll();
    this.musicManager.cleanupAll();
    await this.client.destroy();
  }

  private bindDiscordEvents(): void {
    this.client.once(Events.ClientReady, () => {
      console.log(`[DiscordBot] Conectado como ${this.client.user?.tag}`);
    });

    this.client.on(Events.Error, (err) => {
      console.error('[DiscordBot] Erro no cliente Discord:', err.message);
    });

    this.client.on(Events.VoiceStateUpdate, (oldState, newState) => {
      this.voiceManager.handleVoiceStateUpdate(this.client.user?.id, oldState, newState);
    });

    this.client.on(Events.InteractionCreate, async (interaction) => {
      if (interaction.isButton()) {
        try {
          await this.handleButtonInteraction(interaction);
        } catch (err) {
          console.error('[DiscordBot] Erro em botao:', err);
          const msg = `❌ ${err instanceof Error ? err.message.slice(0, 300) : 'Erro ao processar acao.'}`;
          if (!interaction.replied && !interaction.deferred) {
            await interaction.reply({ content: msg, flags: MessageFlags.Ephemeral }).catch(() => {});
          }
        }
        return;
      }

      if (!interaction.isChatInputCommand()) return;

      try {
        await this.handleSlashCommand(interaction);
      } catch (err) {
        console.error('[DiscordBot] Erro em slash command:', err);
        const errText = `❌ ${
          err instanceof Error ? err.message.slice(0, 350) : 'Erro inesperado ao consultar a IA.'
        }`;
        if (interaction.deferred || interaction.replied) {
          await interaction.editReply({ content: errText }).catch(async () => {
            await interaction
              .followUp({ content: errText, flags: MessageFlags.Ephemeral })
              .catch(() => {});
          });
        } else {
          await interaction
            .reply({ content: errText, flags: MessageFlags.Ephemeral })
            .catch(() => {});
        }
      }
    });

    this.client.on(Events.MessageCreate, async (message) => {
      try {
        await this.handleTextMessage(message);
      } catch (err) {
        console.error('[DiscordBot] Erro ao processar mensagem:', err);
        const errText = `❌ ${
          err instanceof Error ? err.message.slice(0, 350) : 'Erro ao consultar a IA Gemini.'
        }`;
        await message.reply(errText).catch(() => {});
      }
    });
  }

  private bindBridgeEvents(): void {
    this.bridgeServer.on('screenshot', (payload) => {
      this.visionHandler
        .handleBridgeScreenshot(payload, () => this.resolveVisionChannel())
        .catch((err) => {
          console.error('[DiscordBot] Falha ao processar print recebido do Bridge:', err);
        });
    });

    this.bridgeServer.on('gameEvent', async (evt) => {
      if (evt.eventType === 'ptt_trigger') {
        const armed = this.voiceManager.armDefaultUser();
        if (!armed.armed) {
          console.warn('[DiscordBot] Hotkey PTT recebido, mas nao foi possivel armar:', armed.reason);
        }
        return;
      }

      if (evt.eventType === 'horde_warning' || evt.eventType === 'chat_command') {
        const ch = await this.resolveVisionChannel();
        if (ch && 'send' in ch) {
          await ch
            .send(`📡 **Evento Minecraft (${evt.eventType}):** ${evt.message}`)
            .catch(() => {});
        }
      }
    });
  }

  private async resolveVisionChannel(): Promise<TextBasedChannel | null> {
    if (this.config.discordVisionChannelId) {
      const ch = await this.client.channels
        .fetch(this.config.discordVisionChannelId)
        .catch(() => null);
      if (ch && ch.isTextBased()) {
        return ch;
      }
    }
    return this.lastActiveTextChannel;
  }

  private async handleButtonInteraction(interaction: ButtonInteraction): Promise<void> {
    const guildId = interaction.guildId;
    if (!guildId) {
      await interaction.reply({
        content: 'Este comando so funciona em um servidor.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    if (interaction.customId === VOICE_BUTTON_IDS.PTT_TALK) {
      const member = interaction.member as GuildMember | null;
      if (!member?.voice.channel || !this.voiceManager.hasActiveSession(guildId)) {
        await interaction.reply({
          content: '⚠️ Entre na mesma call de voz do bot para usar Push-to-Talk.',
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

      const res = this.voiceManager.armUserForSingleUtterance(guildId, interaction.user.id);
      await interaction.reply({
        content: res.armed
          ? '🎙️ Microfone armado por 15s! Pode falar sua pergunta agora.'
          : `⚠️ ${res.reason || 'Nao foi possivel armar o microfone.'}`,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    if (interaction.customId === VOICE_BUTTON_IDS.TTS_STOP) {
      this.voiceManager.stopSpeaking(guildId);
      await interaction.reply({
        content: '⏹️ Fala da IA interrompida.',
        flags: MessageFlags.Ephemeral,
      });
    }
  }

  private async handleTextMessage(message: Message): Promise<void> {
    if (message.author.bot || !this.client.user) return;
    if (message.channel.isTextBased()) {
      this.lastActiveTextChannel = message.channel;
    }

    const isMention = message.mentions.has(this.client.user.id);
    const isAutoChannel =
      Boolean(this.config.discordAutoChatChannelId) &&
      message.channelId === this.config.discordAutoChatChannelId;

    if (!isMention && !isAutoChannel) return;

    const cleanPrompt = message.content
      .replace(new RegExp(`<@!?${this.client.user.id}>`, 'g'), '')
      .trim();

    const imageAttachment = message.attachments.find((att) =>
      att.contentType?.startsWith('image/')
    );

    if ('sendTyping' in message.channel) {
      await message.channel.sendTyping().catch(() => {});
    }

    if (imageAttachment) {
      let imageBuffer: Buffer;
      try {
        imageBuffer = await downloadDiscordImage(imageAttachment);
      } catch (err) {
        await message.reply(`❌ ${err instanceof Error ? err.message : 'Nao consegui baixar a imagem anexada.'}`);
        return;
      }
      await this.visionHandler.analyzeAndPublish({
        imageBuffer,
        mimeType: imageAttachment.contentType || 'image/png',
        filename: imageAttachment.name || 'discord-print.png',
        userQuestion: cleanPrompt || undefined,
        sourceLabel: `Upload Discord (@${message.author.username})`,
        channel: message.channel,
        guildId: message.guildId,
        speakInCall: false,
        telemetrySummary: formatTelemetrySummary(this.bridgeServer.getLatestTelemetry()),
      });
      return;
    }

    if (!cleanPrompt) {
      await message.reply(
        'Fala sobrevivente! Me pergunte algo sobre **Cursed Walking** ou envie um print do jogo.'
      );
      return;
    }

    const sessionId = `text:${message.guildId || message.channelId}:${message.channelId}`;
    const { reply } = await this.gemini.chat(sessionId, cleanPrompt, {
      mode: 'text',
      telemetryContext: formatTelemetrySummary(this.bridgeServer.getLatestTelemetry()),
    });

    await sendChunkedReply(message, reply);
  }

  private async handleSlashCommand(interaction: ChatInputCommandInteraction): Promise<void> {
    if (interaction.channel && interaction.channel.isTextBased()) {
      this.lastActiveTextChannel = interaction.channel;
    }

    const guildId = interaction.guildId;
    const member = interaction.member as GuildMember | null;

    switch (interaction.commandName) {
      case 'ask': {
        await interaction.deferReply();
        const pergunta = interaction.options.getString('pergunta', true);
        const imagem = interaction.options.getAttachment('imagem');
        const falarNaCall = interaction.options.getBoolean('falar_na_call') ?? false;

        if (imagem) {
          let buf: Buffer;
          try {
            buf = await downloadDiscordImage(imagem);
          } catch (err) {
            await interaction.editReply(
              `❌ ${err instanceof Error ? err.message : 'Nao consegui baixar a imagem enviada.'}`
            );
            return;
          }
          await interaction.editReply('🔍 Analisando captura de tela com Gemini Vision...');
          await this.visionHandler.analyzeAndPublish({
            imageBuffer: buf,
            mimeType: imagem.contentType || 'image/png',
            filename: imagem.name || 'ask-image.png',
            userQuestion: pergunta,
            sourceLabel: `/ask (@${interaction.user.username})`,
            channel: interaction.channel!,
            guildId,
            speakInCall: falarNaCall,
            telemetrySummary: formatTelemetrySummary(this.bridgeServer.getLatestTelemetry()),
          });
          return;
        }

        const sessionId = `text:${guildId || interaction.channelId}:${interaction.channelId}`;
        const { reply, ragSources } = await this.gemini.chat(sessionId, pergunta, {
          mode: 'text',
          telemetryContext: formatTelemetrySummary(this.bridgeServer.getLatestTelemetry()),
        });

        const formatted = `${reply}\n\n*Fontes KB: ${ragSources.join(', ') || 'base'}*`;
        const chunks = splitDiscordMessage(formatted, 1950);

        const ttsPromise =
          falarNaCall && guildId && this.voiceManager.hasActiveSession(guildId)
            ? this.voiceManager.speakText(guildId, reply).catch(() => {})
            : Promise.resolve();

        await interaction.editReply(chunks[0]);
        for (let i = 1; i < chunks.length; i++) {
          await interaction.followUp(chunks[i]);
        }
        await ttsPromise;
        return;
      }

      case 'clear': {
        const sessionId = `text:${guildId || interaction.channelId}:${interaction.channelId}`;
        this.gemini.clearHistory(sessionId);
        if (guildId) this.gemini.clearHistory(`voice:${guildId}`);
        await interaction.reply({
          content: '🧹 Memoria da conversa limpa para este canal.',
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

      case 'join': {
        if (!guildId || !member?.voice.channel) {
          await interaction.reply({
            content: '⚠️ Entre primeiro em um canal de voz antes de usar `/join`.',
            flags: MessageFlags.Ephemeral,
          });
          return;
        }
        await interaction.deferReply();
        await this.voiceManager.joinChannel(
          member.voice.channel,
          interaction.channel || undefined,
          interaction.user.id
        );
        await interaction.editReply({
          content: `🎙️ Conectado em **${member.voice.channel.name}**! Modo: \`${this.voiceManager.getVoiceMode()}\` | TTS: \`${this.voiceManager.isTtsEnabled(guildId) ? 'ON (streaming)' : 'OFF'}\`.\nUse o botao abaixo, \`/falar\` ou \`F9\` (no PC) para falar rapidamente sem capturar conversa normal.`,
          components: [buildVoiceControlRow()],
        });
        return;
      }

      case 'falar': {
        if (!guildId || !this.voiceManager.hasActiveSession(guildId)) {
          await interaction.reply({
            content: '⚠️ Entre em uma call com `/join` primeiro.',
            flags: MessageFlags.Ephemeral,
          });
          return;
        }
        if (!member?.voice.channel) {
          await interaction.reply({
            content: '⚠️ Voce precisa estar no canal de voz para falar com a IA.',
            flags: MessageFlags.Ephemeral,
          });
          return;
        }
        const armed = this.voiceManager.armUserForSingleUtterance(guildId, interaction.user.id);
        await interaction.reply({
          content: armed.armed
            ? '🎙️ Microfone armado por 15s! Pode fazer sua pergunta agora.'
            : `⚠️ ${armed.reason || 'Nao foi possivel abrir o microfone.'}`,
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

      case 'voice-mode': {
        const modo = interaction.options.getString('modo', true) as VoiceMode;
        this.voiceManager.setVoiceMode(modo);
        await interaction.reply({
          content: `🎛️ Modo de voz atualizado para **\`${modo}\`**${
            modo === 'ptt' ? ' (Push-to-Talk via botao / `/falar` / `F9`).' : '.'
          }`,
        });
        return;
      }

      case 'leave': {
        if (!guildId || !this.voiceManager.hasActiveSession(guildId)) {
          await interaction.reply({
            content: 'Nao estou conectado em nenhuma call.',
            flags: MessageFlags.Ephemeral,
          });
          return;
        }
        this.voiceManager.leaveChannel(guildId);
        await interaction.reply('👋 Desconectado da call e fila de audio encerrada.');
        return;
      }

      case 'tts': {
        if (!guildId) {
          await interaction.reply({
            content: 'Este comando so funciona em um servidor.',
            flags: MessageFlags.Ephemeral,
          });
          return;
        }
        const ativar = interaction.options.getBoolean('ativar', true);
        if (!this.voiceManager.hasActiveSession(guildId)) {
          await interaction.reply({
            content: 'Entre em uma call com `/join` primeiro.',
            flags: MessageFlags.Ephemeral,
          });
          return;
        }
        this.voiceManager.setTtsEnabled(guildId, ativar);
        await interaction.reply(`🔊 TTS na call definido para **${ativar ? 'ATIVADO' : 'DESATIVADO'}**.`);
        return;
      }

      case 'play': {
        if (!guildId || !member?.voice.channel) {
          await interaction.reply({
            content: '⚠️ Entre em um canal de voz primeiro para tocar musica.',
            flags: MessageFlags.Ephemeral,
          });
          return;
        }
        await interaction.deferReply();
        const query = interaction.options.getString('busca', true);
        const connection = await this.voiceManager.joinChannel(
          member.voice.channel,
          interaction.channel || undefined,
          interaction.user.id
        );
        try {
          const result = await this.musicManager.enqueue({
            guildId,
            connection,
            textChannel: interaction.channel || undefined,
            query,
            requestedBy: interaction.user.username,
          });
          const first = result.added[0];
          const extra = result.added.length > 1 ? ` (+${result.added.length - 1} na fila)` : '';
          await interaction.editReply(
            result.startedImmediately
              ? `🎵 Tocando agora: **${first.title}** (${formatDuration(first.duration)})${extra}`
              : `➕ Adicionado a fila: **${first.title}** (${formatDuration(first.duration)})${extra}`
          );
        } catch (err) {
          await interaction.editReply(
            `❌ ${err instanceof Error ? err.message : 'Erro ao buscar musica.'}`
          );
        }
        return;
      }

      case 'pause': {
        if (!guildId) {
          await interaction.reply({
            content: 'Este comando so funciona em um servidor.',
            flags: MessageFlags.Ephemeral,
          });
          return;
        }
        const ok = this.musicManager.pause(guildId);
        await interaction.reply(ok ? '⏸️ Musica pausada.' : 'Nenhuma musica tocando no momento.');
        return;
      }

      case 'resume': {
        if (!guildId) {
          await interaction.reply({
            content: 'Este comando so funciona em um servidor.',
            flags: MessageFlags.Ephemeral,
          });
          return;
        }
        const ok = this.musicManager.resume(guildId);
        await interaction.reply(ok ? '▶️ Musica retomada.' : 'Nenhuma musica pausada no momento.');
        return;
      }

      case 'skip': {
        if (!guildId) {
          await interaction.reply({
            content: 'Este comando so funciona em um servidor.',
            flags: MessageFlags.Ephemeral,
          });
          return;
        }
        const skipped = this.musicManager.skip(guildId);
        await interaction.reply(
          skipped ? `⏭️ Pulada: **${skipped.title}**.` : 'Nenhuma musica para pular.'
        );
        return;
      }

      case 'stop': {
        if (!guildId) {
          await interaction.reply({
            content: 'Este comando so funciona em um servidor.',
            flags: MessageFlags.Ephemeral,
          });
          return;
        }
        const ok = this.musicManager.stop(guildId);
        await interaction.reply(ok ? '⏹️ Musica parada e fila limpa.' : 'A fila ja esta vazia.');
        return;
      }

      case 'queue': {
        if (!guildId) {
          await interaction.reply({
            content: 'Este comando so funciona em um servidor.',
            flags: MessageFlags.Ephemeral,
          });
          return;
        }
        const snap = this.musicManager.getQueueSnapshot(guildId);
        if (!snap.currentTrack && snap.queue.length === 0) {
          await interaction.reply('📭 Nenhuma musica na fila no momento.');
          return;
        }
        const lines: string[] = [];
        if (snap.currentTrack) {
          lines.push(
            `**Tocando agora:** ${snap.currentTrack.title} (${formatDuration(
              snap.currentTrack.duration
            )}) ${snap.paused ? '*(Pausada)*' : ''}`
          );
        }
        snap.queue.slice(0, 10).forEach((t, i) => {
          lines.push(`\`${i + 1}.\` ${t.title} (${formatDuration(t.duration)})`);
        });
        lines.push(`\n🔊 Volume: **${snap.volumePercent}%**`);
        await interaction.reply(lines.join('\n'));
        return;
      }

      case 'volume': {
        if (!guildId) {
          await interaction.reply({
            content: 'Este comando so funciona em um servidor.',
            flags: MessageFlags.Ephemeral,
          });
          return;
        }
        const nivel = interaction.options.getInteger('nivel', true);
        const applied = this.musicManager.setVolume(guildId, nivel);
        await interaction.reply(`🔊 Volume ajustado para **${applied}%**.`);
        return;
      }

      case 'screenshot': {
        await interaction.deferReply();
        const pergunta = interaction.options.getString('pergunta') || undefined;
        const falarNaCall = interaction.options.getBoolean('falar_na_call') ?? false;

        try {
          const captured = await this.bridgeServer.requestCapture({
            prompt: pergunta,
            speakInCall: falarNaCall,
          });
          await interaction.editReply('📸 Captura recebida da ponte Minecraft! Analisando...');
          await this.visionHandler.analyzeAndPublish({
            imageBuffer: Buffer.from(captured.imageBase64, 'base64'),
            mimeType: captured.mimeType || 'image/jpeg',
            filename: captured.filename || 'bridge-capture.jpg',
            userQuestion: pergunta,
            sourceLabel: '/screenshot (Minecraft Bridge)',
            channel: interaction.channel!,
            guildId,
            speakInCall: falarNaCall,
            telemetrySummary: formatTelemetrySummary(
              captured.telemetry || this.bridgeServer.getLatestTelemetry()
            ),
          });
        } catch (err) {
          await interaction.editReply(
            `❌ ${err instanceof Error ? err.message : 'Falha na captura via ponte.'}`
          );
        }
        return;
      }

      case 'status': {
        const agents = this.bridgeServer.getConnectedAgentCount();
        const inCall = guildId ? this.voiceManager.hasActiveSession(guildId) : false;
        const speaking = guildId ? this.coordinator.isTtsSpeaking(guildId) : false;
        const musicSnap = guildId ? this.musicManager.getQueueSnapshot(guildId) : null;

        const embed = new EmbedBuilder()
          .setColor(0x16a34a)
          .setTitle('📊 Status — Cursed Walking AI Bridge')
          .addFields(
            { name: 'Modelo Gemini', value: this.config.geminiModel, inline: true },
            {
              name: 'Knowledge Base (RAG)',
              value: `${this.knowledgeBase.getChunkCount()} trechos (${this.knowledgeBase
                .getSourceFiles()
                .length} arquivos)`,
              inline: true,
            },
            {
              name: 'Minecraft Bridge (WS)',
              value: `${agents} agente(s) conectado(s) na porta ${this.bridgeServer.getPort()}`,
              inline: false,
            },
            {
              name: 'Voz na Call',
              value: inCall
                ? `Conectado (${this.voiceManager.getVoiceMode()}, TTS: ${speaking ? 'Falando' : 'Pronto'})`
                : `Desconectado (Modo: ${this.voiceManager.getVoiceMode()})`,
              inline: true,
            },
            {
              name: 'Musica',
              value: musicSnap?.currentTrack ? musicSnap.currentTrack.title : 'Parada',
              inline: true,
            }
          )
          .setTimestamp();

        await interaction.reply({ embeds: [embed] });
      }
    }
  }
}

async function sendChunkedReply(message: Message, text: string): Promise<void> {
  const chunks = splitDiscordMessage(text, 1950);
  for (let i = 0; i < chunks.length; i++) {
    if (i === 0) await message.reply(chunks[i]);
    else if ('send' in message.channel) await message.channel.send(chunks[i]);
  }
}

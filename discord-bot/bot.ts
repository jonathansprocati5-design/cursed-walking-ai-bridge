import {
  Client,
  EmbedBuilder,
  GatewayIntentBits,
  type ChatInputCommandInteraction,
  type GuildMember,
  type Message,
  type TextBasedChannel,
} from 'discord.js';
import { assertDiscordConfig } from '../ai-core/config.js';
import type { GeminiClient } from '../ai-core/geminiClient.js';
import type { KnowledgeBase } from '../ai-core/knowledgeBase.js';
import type { AppConfig } from '../ai-core/types.js';
import type { BridgeServer } from '../minecraft-bridge/bridgeServer.js';
import { formatTelemetrySummary } from '../minecraft-bridge/protocol.js';
import type { AudioCoordinator } from './audioCoordinator.js';
import { registerSlashCommands } from './commands.js';
import { formatDuration, type MusicManager } from './musicManager.js';
import type { VisionHandler } from './visionHandler.js';
import type { VoiceSessionManager } from './voiceSessionManager.js';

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
    this.client.once('ready', () => {
      console.log(`[DiscordBot] Conectado como ${this.client.user?.tag}`);
    });

    this.client.on('error', (err) => {
      console.error('[DiscordBot] Erro no cliente Discord:', err.message);
    });

    this.client.on('interactionCreate', (interaction) => {
      if (!interaction.isChatInputCommand()) return;
      this.handleSlashCommand(interaction).catch((err) => {
        console.error('[DiscordBot] Erro inesperado em slash command:', err);
      });
    });

    this.client.on('messageCreate', (message) => {
      this.handleTextMessage(message).catch((err) => {
        console.error('[DiscordBot] Erro ao processar mensagem:', err);
      });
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
      const res = await fetch(imageAttachment.url);
      if (!res.ok) {
        await message.reply('❌ Nao consegui baixar a imagem anexada.');
        return;
      }
      const imageBuffer = Buffer.from(await res.arrayBuffer());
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
          const res = await fetch(imagem.url);
          if (!res.ok) {
            await interaction.editReply('❌ Nao consegui baixar a imagem enviada.');
            return;
          }
          const buf = Buffer.from(await res.arrayBuffer());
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
        await interaction.editReply(formatted.slice(0, 1990));

        if (falarNaCall && guildId && this.voiceManager.hasActiveSession(guildId)) {
          this.voiceManager.speakText(guildId, reply).catch(() => {});
        }
        return;
      }

      case 'clear': {
        const sessionId = `text:${guildId || interaction.channelId}:${interaction.channelId}`;
        this.gemini.clearHistory(sessionId);
        if (guildId) this.gemini.clearHistory(`voice:${guildId}`);
        await interaction.reply({ content: '🧹 Memoria da conversa limpa para este canal.', ephemeral: true });
        return;
      }

      case 'join': {
        if (!guildId || !member?.voice.channel) {
          await interaction.reply({
            content: '⚠️ Entre primeiro em um canal de voz antes de usar `/join`.',
            ephemeral: true,
          });
          return;
        }
        await interaction.deferReply();
        await this.voiceManager.joinChannel(member.voice.channel, interaction.channel || undefined);
        await interaction.editReply(
          `🎙️ Conectado em **${member.voice.channel.name}**! Modo de voz: \`${this.config.voiceMode}\` | TTS: \`${this.voiceManager.isTtsEnabled(guildId) ? 'ON' : 'OFF'}\`.`
        );
        return;
      }

      case 'leave': {
        if (!guildId || !this.voiceManager.hasActiveSession(guildId)) {
          await interaction.reply({ content: 'Nao estou conectado em nenhuma call.', ephemeral: true });
          return;
        }
        this.voiceManager.leaveChannel(guildId);
        await interaction.reply('👋 Desconectado da call e fila de audio encerrada.');
        return;
      }

      case 'tts': {
        if (!guildId) return;
        const ativar = interaction.options.getBoolean('ativar', true);
        if (!this.voiceManager.hasActiveSession(guildId)) {
          await interaction.reply({ content: 'Entre em uma call com `/join` primeiro.', ephemeral: true });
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
            ephemeral: true,
          });
          return;
        }
        await interaction.deferReply();
        const query = interaction.options.getString('busca', true);
        const connection = await this.voiceManager.joinChannel(
          member.voice.channel,
          interaction.channel || undefined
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
        if (!guildId) return;
        const ok = this.musicManager.pause(guildId);
        await interaction.reply(ok ? '⏸️ Musica pausada.' : 'Nenhuma musica tocando no momento.');
        return;
      }

      case 'resume': {
        if (!guildId) return;
        const ok = this.musicManager.resume(guildId);
        await interaction.reply(ok ? '▶️ Musica retomada.' : 'Nenhuma musica pausada no momento.');
        return;
      }

      case 'skip': {
        if (!guildId) return;
        const skipped = this.musicManager.skip(guildId);
        await interaction.reply(
          skipped ? `⏭️ Pulada: **${skipped.title}**.` : 'Nenhuma musica para pular.'
        );
        return;
      }

      case 'stop': {
        if (!guildId) return;
        const ok = this.musicManager.stop(guildId);
        await interaction.reply(ok ? '⏹️ Musica parada e fila limpa.' : 'A fila ja esta vazia.');
        return;
      }

      case 'queue': {
        if (!guildId) return;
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
        if (!guildId) return;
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
            mimeType: captured.mimeType || 'image/png',
            filename: captured.filename || 'bridge-capture.png',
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
              value: inCall ? `Conectado (TTS falando: ${speaking ? 'Sim' : 'Nao'})` : 'Desconectado',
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
  const maxLen = 1950;
  if (text.length <= maxLen) {
    await message.reply(text);
    return;
  }

  const chunks: string[] = [];
  let remaining = text;
  while (remaining.length > 0) {
    if (remaining.length <= maxLen) {
      chunks.push(remaining);
      break;
    }
    let cut = remaining.lastIndexOf('\n', maxLen);
    if (cut < 400) cut = maxLen;
    chunks.push(remaining.slice(0, cut));
    remaining = remaining.slice(cut).trimStart();
  }

  for (let i = 0; i < chunks.length; i++) {
    if (i === 0) await message.reply(chunks[i]);
    else if ('send' in message.channel) await message.channel.send(chunks[i]);
  }
}

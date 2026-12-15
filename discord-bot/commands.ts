import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  REST,
  Routes,
  SlashCommandBuilder,
} from 'discord.js';
import { assertDiscordConfig } from '../ai-core/config.js';
import type { AppConfig } from '../ai-core/types.js';

export const VOICE_BUTTON_IDS = {
  PTT_TALK: 'cw_ptt_talk',
  TTS_STOP: 'cw_tts_stop',
};

export function buildVoiceControlRow(): ActionRowBuilder<ButtonBuilder> {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(VOICE_BUTTON_IDS.PTT_TALK)
      .setLabel('🎙️ Falar com IA')
      .setStyle(ButtonStyle.Primary),
    new ButtonBuilder()
      .setCustomId(VOICE_BUTTON_IDS.TTS_STOP)
      .setLabel('⏹️ Parar Fala')
      .setStyle(ButtonStyle.Danger)
  );
}

export const SLASH_COMMANDS = [
  new SlashCommandBuilder()
    .setName('ask')
    .setDescription('Pergunte ao especialista em Cursed Walking (com print opcional).')
    .addStringOption((opt) =>
      opt
        .setName('pergunta')
        .setDescription('Sua duvida sobre zumbis, vacinas, TaCZ, Create, The Depths ou erro.')
        .setRequired(true)
    )
    .addAttachmentOption((opt) =>
      opt
        .setName('imagem')
        .setDescription('Print opcional do Minecraft para analise multimodal.')
        .setRequired(false)
    )
    .addBooleanOption((opt) =>
      opt
        .setName('falar_na_call')
        .setDescription('Reproduzir a resposta por voz (TTS) se o bot estiver na call.')
        .setRequired(false)
    ),

  new SlashCommandBuilder()
    .setName('clear')
    .setDescription('Limpa o historico de conversa da IA neste canal.'),

  new SlashCommandBuilder()
    .setName('join')
    .setDescription('Conecta o bot ao seu canal de voz atual para conversa e musica.'),

  new SlashCommandBuilder()
    .setName('falar')
    .setDescription('Abre o microfone da IA por 15s para sua proxima pergunta na call (Push-to-Talk).'),

  new SlashCommandBuilder()
    .setName('voice-mode')
    .setDescription('Define como o bot escuta a call de voz (padrao: Push-to-Talk).')
    .addStringOption((opt) =>
      opt
        .setName('modo')
        .setDescription('Modo de captura de voz')
        .setRequired(true)
        .addChoices(
          { name: 'Push-to-Talk (Botao / /falar / F9 — mais rapido e sem custo ocioso)', value: 'ptt' },
          { name: 'Palavra-chave (Wake Word apos VAD local)', value: 'wakeword' },
          { name: 'Sempre ouvindo (VAD local)', value: 'always' }
        )
    ),

  new SlashCommandBuilder()
    .setName('leave')
    .setDescription('Desconecta o bot do canal de voz e encerra musica/TTS.'),

  new SlashCommandBuilder()
    .setName('tts')
    .setDescription('Liga ou desliga as respostas faladas (TTS) do bot na call.')
    .addBooleanOption((opt) =>
      opt.setName('ativar').setDescription('true para falar na call, false apenas texto.').setRequired(true)
    ),

  new SlashCommandBuilder()
    .setName('play')
    .setDescription('Busca e toca musica online na call sem conflitar com o TTS da IA.')
    .addStringOption((opt) =>
      opt.setName('busca').setDescription('Nome da musica ou URL (YouTube, SoundCloud...).').setRequired(true)
    ),

  new SlashCommandBuilder().setName('pause').setDescription('Pausa a musica atual.'),
  new SlashCommandBuilder().setName('resume').setDescription('Retoma a musica pausada.'),
  new SlashCommandBuilder().setName('skip').setDescription('Pula para a proxima musica da fila.'),
  new SlashCommandBuilder().setName('stop').setDescription('Para a musica e limpa a fila.'),
  new SlashCommandBuilder().setName('queue').setDescription('Exibe a fila de musicas atual.'),

  new SlashCommandBuilder()
    .setName('volume')
    .setDescription('Ajusta o volume da musica na call (0 a 150).')
    .addIntegerOption((opt) =>
      opt
        .setName('nivel')
        .setDescription('Porcentagem de volume (padrao 50)')
        .setMinValue(0)
        .setMaxValue(150)
        .setRequired(true)
    ),

  new SlashCommandBuilder()
    .setName('screenshot')
    .setDescription('Aciona a ponte Minecraft para capturar e analisar a tela do jogo agora.')
    .addStringOption((opt) =>
      opt
        .setName('pergunta')
        .setDescription('Foco opcional da analise (ex: erro de craft, invasao, status).')
        .setRequired(false)
    )
    .addBooleanOption((opt) =>
      opt
        .setName('falar_na_call')
        .setDescription('Ler o resumo do diagnostico na call via TTS.')
        .setRequired(false)
    ),

  new SlashCommandBuilder()
    .setName('status')
    .setDescription('Mostra status do Gemini, Knowledge Base, ponte WebSocket Minecraft e call.'),
].map((cmd) => cmd.toJSON());

export async function registerSlashCommands(config: AppConfig): Promise<void> {
  assertDiscordConfig(config);
  if (!config.discordClientId) {
    throw new Error('DISCORD_CLIENT_ID nao configurado no .env para registrar Slash Commands.');
  }

  const rest = new REST({ version: '10' }).setToken(config.discordToken);

  if (config.discordGuildId) {
    await rest.put(Routes.applicationGuildCommands(config.discordClientId, config.discordGuildId), {
      body: SLASH_COMMANDS,
    });
    console.log(
      `[Commands] ${SLASH_COMMANDS.length} comandos registrados na guild ${config.discordGuildId}.`
    );
  } else {
    await rest.put(Routes.applicationCommands(config.discordClientId), {
      body: SLASH_COMMANDS,
    });
    console.log(`[Commands] ${SLASH_COMMANDS.length} comandos registrados globalmente.`);
  }
}

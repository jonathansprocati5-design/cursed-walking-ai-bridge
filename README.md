# Cursed Walking AI Bridge — Bot Multimodal de Discord + Ponte Minecraft (Forge 1.20.1)

Sistema modular em **Node.js + TypeScript** que integra um **Assistente de IA Multimodal no Discord** (chat especialista via RAG, conversa por voz em call com STT/TTS e player de música sem conflito) a uma **ponte WebSocket/HTTP para Minecraft**, focado no modpack **Cursed Walking - A Modern Zombie Apocalypse (Forge 1.20.1)**.

---

## Visão Geral da Arquitetura

```mermaid
flowchart LR
    subgraph Minecraft["PC / Servidor Minecraft (Cursed Walking 1.20.1)"]
        MC_F2["Pasta screenshots/ (Tecla F2)"]
        MC_CAP["Captura Ativa (OS / Hotkey F10)"]
        MC_BOT["Mineflayer / latest.log (Opcional)"]
    end

    subgraph Bridge["/minecraft-bridge"]
        AGENT["BridgeAgent (WS Client + Backoff Reconnect)"]
        SERVER["BridgeServer (WebSocket + HTTP REST)"]
    end

    subgraph Discord["/discord-bot"]
        BOT["DiscordBotApp (Slash Commands & Chat)"]
        VOICE["VoiceSessionManager (@discordjs/voice + VAD)"]
        MUSIC["MusicManager (yt-dlp + ffmpeg)"]
        COORD["AudioCoordinator (Pausa Música no TTS)"]
        VISION["VisionHandler (Embeds + TTS Opcional)"]
    end

    subgraph AI["/ai-core & /knowledge-base"]
        KB["KnowledgeBase RAG (.md / .json)"]
        GEMINI["GeminiClient (Chat + Visão)"]
        SPEECH["SpeechService (STT 16kHz + TTS 48kHz)"]
    end

    MC_F2 --> AGENT
    MC_CAP --> AGENT
    MC_BOT --> AGENT
    AGENT <-->|"WebSocket Autenticado (ws)"| SERVER
    SERVER --> VISION
    BOT <--> GEMINI
    VOICE <--> SPEECH
    VOICE <--> GEMINI
    VOICE --> COORD
    MUSIC --> COORD
    VISION --> GEMINI
    VISION --> VOICE
    KB --> GEMINI
```

### Principais Funcionalidades
1. **Especialista em *Cursed Walking* com RAG (`/knowledge-base` + `/ai-core`):**
   - Indexação local de guias `.md` e catálogo `.json` cobrindo fases de zumbis por dia (*In Control*), hordas a cada 10 dias (*The Hordes*), Luas de Sangue, chance de infecção (25%/hit) e vacina de *Foxweed*, armas *TaCZ*, armaduras *Marbled's Arsenal*, substituição do Nether/End por *Create* e a dimensão endgame *The Depths*.
2. **Conversa por Voz na Call (STT + LLM + TTS):**
   - Decodificação Opus (`@discordjs/voice` + `prism-media`), filtro de ruído por energia RMS (VAD), transcrição via Gemini Multimodal (STT), resposta contextual e síntese de voz reproduzida de volta na call (TTS) com reconexão automática de voz.
3. **Sistema de Música sem Conflito com TTS (`AudioCoordinator`):**
   - Busca e streaming de músicas via `yt-dlp` + `ffmpeg` (`/play`, `/pause`, `/resume`, `/skip`, `/stop`, `/queue`, `/volume`).
   - Quando a IA precisa falar na call (resposta de voz ou resumo de print), o `AudioCoordinator` pausa a música preservando a posição exata, reproduz a fila de falas TTS sequencialmente e retoma a música automaticamente ao final.
4. **Ponte Minecraft + Visão Computacional (`/minecraft-bridge`):**
   - **Automático (`F2`):** Monitora a pasta `screenshots/` do Minecraft e envia novos prints automaticamente ao canal do Discord.
   - **Sob Demanda (`/screenshot`):** O bot solicita via WebSocket ao `BridgeAgent` uma captura instantânea da tela (ou do último `F2`) para diagnosticar erros de craft, invasões, status de HUD/pressão ou bugs visuais (como OptiFine vs Oculus).
   - **Atalho no Windows (`F10`):** Script PowerShell sem dependências externas (`minecraft-bridge/scripts/hotkey-capture.ps1`) para analisar a tela sem dar Alt+Tab.

---

## Estrutura de Diretórios

```text
cursed-walking-ai-bridge/
├── .env.example                      # Template completo de variáveis de ambiente
├── .gitignore
├── LICENSE
├── README.md
├── package.json
├── tsconfig.json
├── types/
│   └── ambient.d.ts                  # Tipagens para prism-media e opusscript
├── knowledge-base/                   # Contexto RAG especialista em Cursed Walking 1.20.1
│   ├── 01-overview-and-world.md
│   ├── 02-zombies-phases-hordes.md
│   ├── 03-infection-and-survival.md
│   ├── 04-weapons-armor-create.md
│   ├── 05-the-depths-endgame.md
│   └── mods-and-troubleshooting.json
├── ai-core/                          # Núcleo Gemini (RAG, Chat, Visão, STT, TTS, Áudio PCM/WAV)
│   ├── audioUtils.ts
│   ├── config.ts
│   ├── geminiClient.ts
│   ├── index.ts
│   ├── knowledgeBase.ts
│   ├── prompts.ts
│   ├── speechService.ts
│   └── types.ts
├── minecraft-bridge/                 # Ponte WebSocket/HTTP, Watchers, Captura e Mineflayer
│   ├── bridgeAgent.ts
│   ├── bridgeServer.ts
│   ├── desktopCapture.ts
│   ├── index.ts
│   ├── mineflayerConnector.ts
│   ├── protocol.ts
│   ├── screenshotWatcher.ts
│   └── scripts/
│       └── hotkey-capture.ps1
├── discord-bot/                      # Bot Discord, Voz, Música, Visão e AudioCoordinator
│   ├── audioCoordinator.ts
│   ├── bot.ts
│   ├── commands.ts
│   ├── index.ts
│   ├── musicManager.ts
│   ├── visionHandler.ts
│   └── voiceSessionManager.ts
└── tests/                            # Testes automatizados (node:test via tsx)
    ├── audioCoordinator.test.ts
    ├── bridgeProtocol.test.ts
    └── knowledgeBase.test.ts
```

---

## Pré-requisitos e Instalação de Dependências

### 1. Node.js (v20 LTS ou v22 LTS)
Verifique se possui Node.js 20+:
```bash
node -v
npm -v
```

### 2. `ffmpeg` e `yt-dlp` (Obrigatórios para o Sistema de Música)

- **Windows (PowerShell):**
  ```powershell
  winget install Gyan.FFmpeg yt-dlp.yt-dlp
  ```
  *(Reinicie o terminal após instalar para atualizar o `PATH`, ou informe os caminhos completos em `FFMPEG_PATH` e `YTDLP_PATH` no `.env`.)*

- **Linux (Ubuntu / Debian):**
  ```bash
  sudo apt-get update
  sudo apt-get install -y ffmpeg python3-pip
  pip3 install -U yt-dlp
  ```

- **macOS (Homebrew):**
  ```bash
  brew install ffmpeg yt-dlp
  ```

Confirme a instalação:
```bash
ffmpeg -version
yt-dlp --version
```

### 3. Instalar Dependências do Projeto
```bash
git clone https://github.com/jonathansprocati5-design/cursed-walking-ai-bridge.git
cd cursed-walking-ai-bridge
npm install
```

---

## Configuração das Chaves e `.env`

1. Copie o template:
   ```bash
   cp .env.example .env
   ```

2. **Configurar Bot do Discord:**
   - Acesse o [Discord Developer Portal](https://discord.com/developers/applications) e crie uma aplicação.
   - Em **Bot → Privileged Gateway Intents**, ative **Message Content Intent**.
   - Copie o **Token** para `DISCORD_TOKEN` e o **Application ID** para `DISCORD_CLIENT_ID`.
   - Em **OAuth2 → URL Generator**, selecione os escopos `bot` e `applications.commands` com permissões:
     - *Send Messages*, *Embed Links*, *Attach Files*, *Read Message History*
     - *Connect*, *Speak*, *Use Voice Activity*
   - *(Opcional)* Copie o ID do seu servidor em `DISCORD_GUILD_ID` e o ID do canal de texto de prints em `DISCORD_VISION_CHANNEL_ID`.

3. **Configurar API do Google Gemini:**
   - Gere uma chave gratuita ou paga no [Google AI Studio](https://aistudio.google.com/apikey).
   - Preencha `GEMINI_API_KEY` no `.env`.

4. **Configurar Ponte WebSocket e Pasta de Screenshots:**
   - Defina um segredo forte em `BRIDGE_AUTH_TOKEN`.
   - Em `MINECRAFT_SCREENSHOTS_PATH`, aponte para a pasta `screenshots` da instância do *Cursed Walking*:
     - **Windows (CurseForge):**
       `C:\Users\SeuUsuario\curseforge\minecraft\Instances\Cursed Walking - A Modern Zombie Apocalypse\screenshots`
     - **Linux:**
       `/home/seuusuario/.minecraft/screenshots`

---

## Como Rodar Localmente

### 1. Compilar TypeScript e Rodar Testes
```bash
npm run build
npm test
```

### 2. Registrar os Slash Commands no Discord
```bash
npm run register-commands
```

### 3. Modo Tudo-em-Um (Bot + Ponte na mesma máquina)
Garanta `BRIDGE_LOCAL_AGENT=true` no `.env` e inicie:
```bash
npm start
# ou em modo desenvolvimento sem build prévio:
npm run dev
```

### 4. Modo Distribuído (Bot em VPS + Agente no PC do Jogador)
- **Na VPS / Host do Bot:** defina `BRIDGE_LOCAL_AGENT=false` no `.env` e rode `npm start`.
- **No PC com Minecraft:** configure `BRIDGE_WS_URL=ws://IP_DA_VPS:8765`, o mesmo `BRIDGE_AUTH_TOKEN` e `MINECRAFT_SCREENSHOTS_PATH`, e rode:
  ```bash
  npm run build
  npm run start:bridge
  ```
- **Opcional — Atalho Global `F10` no Windows:**
  Com o agente rodando no PC, abra outro PowerShell e execute:
  ```powershell
  powershell -ExecutionPolicy Bypass -File minecraft-bridge/scripts/hotkey-capture.ps1
  ```
  Sempre que apertar **`F10`** dentro do Minecraft, a tela é capturada, enviada ao Discord e resumida na call!

---

## Comandos Disponíveis no Discord

| Comando / Ação | Descrição |
| --- | --- |
| `/ask <pergunta> [imagem] [falar_na_call]` | Pergunta ao especialista em *Cursed Walking* (com print opcional) |
| `@Bot <pergunta>` *(ou enviar print + menção)* | Conversa ou analisa imagens diretamente no chat de texto |
| `/clear` | Limpa o histórico de memória da IA no canal atual |
| `/join` / `/leave` | Entra ou sai da sua call de voz atual |
| `/tts <true\|false>` | Liga ou desliga respostas faladas (TTS) na call |
| `/play <busca ou link>` | Toca música online na call (`yt-dlp` + `ffmpeg`) |
| `/pause` / `/resume` / `/skip` / `/stop` | Controla a reprodução de música sem interferir no TTS |
| `/queue` / `/volume <0-150>` | Exibe a fila de músicas ou ajusta o volume |
| `/screenshot [pergunta] [falar_na_call]` | Captura a tela do Minecraft via WebSocket Bridge e analisa |
| `/status` | Exibe status da IA, Knowledge Base, ponte WebSocket, voz e música |

---

## Licença
MIT — consulte [LICENSE](LICENSE).

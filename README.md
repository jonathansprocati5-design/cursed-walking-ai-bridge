# Cursed Walking AI Bridge — Bot Multimodal de Discord + Ponte Minecraft (Forge 1.20.1)

Sistema modular em **Node.js + TypeScript** que integra um **Assistente de IA Multimodal no Discord** (chat especialista via RAG, conversa por voz em call com STT/TTS e player de música sem conflito) a uma **ponte WebSocket/HTTP para Minecraft**, focado no modpack **Cursed Walking - A Modern Zombie Apocalypse (Forge 1.20.1)**.

---

## Visão Geral da Arquitetura

```mermaid
flowchart LR
    subgraph Minecraft["PC / Servidor Minecraft (Cursed Walking 1.20.1)"]
        MC_F2["Pasta screenshots/ (Tecla F2)"]
        MC_CAP["Captura Ativa (OS / Hotkey F10 & PTT F9)"]
        MC_LOG["Leitor latest.log (Auto / [CHAT])"]
    end

    subgraph Bridge["/minecraft-bridge"]
        AGENT["BridgeAgent (WS Client + Compressão Sharp)"]
        SERVER["BridgeServer (WebSocket + Failover)"]
    end

    subgraph Discord["/discord-bot"]
        BOT["DiscordBotApp (Slash Commands & Botão PTT)"]
        VOICE["VoiceSessionManager (@discordjs/opus + VAD)"]
        MUSIC["MusicManager (yt-dlp + ffmpeg)"]
        COORD["AudioCoordinator (TTS Streaming + Música)"]
        VISION["VisionHandler (Embeds + TTS Paralelo)"]
    end

    subgraph AI["/ai-core & /knowledge-base"]
        KB["KnowledgeBase RAG Híbrido (BM25 + Embeddings)"]
        GEMINI["GeminiClient (3.5 Flash-Lite Fail-Fast)"]
        SPEECH["SpeechService (STT + TTS Streaming 3.8)"]
    end

    MC_F2 --> AGENT
    MC_CAP --> AGENT
    MC_LOG --> AGENT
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
1. **Especialista em *Cursed Walking* com RAG Híbrido (`/knowledge-base` + `/ai-core`):**
   - Busca híbrida enxuta (BM25 + embeddings vetoriais `gemini-embedding-2` + histórico limitado) cobrindo *In Control*, *The Hordes*, infecção/vacina *Foxweed*, armas *TaCZ*, *Marbled's Arsenal*, *Create* e *The Depths*.
2. **Conversa por Voz Ultra-Rápida na Call (`@discordjs/opus` + SSE Streaming TTS):**
   - Modo padrão **Push-to-Talk (`ptt`)** via botão na call, `/falar` ou tecla `F9` no PC (também suporta `wakeword` e `always` com VAD local de 20 ms), decodificador nativo `@discordjs/opus`, *thinking* mínimo/desativado e streaming de TTS em tempo real (`gemini-3.8-flash-lite-tts`), além de desconexão automática quando a call esvazia.
3. **Sistema de Música sem Conflito com TTS (`AudioCoordinator`):**
   - Busca e streaming via `yt-dlp` + `ffmpeg` (`/play`, `/pause`, `/resume`, `/skip`, `/stop`, `/queue`, `/volume`). Quando a IA fala na call, o `AudioCoordinator` pausa a música, reproduz o streaming TTS e retoma automaticamente ao fim.
4. **Ponte Minecraft + Otimização de Imagem (`sharp` + `/minecraft-bridge`):**
   - Redimensionamento/compressão JPEG automática com `sharp` (1280×720) antes de trafegar na ponte WebSocket e enviar ao Gemini, leitor direto de `logs/latest.log` (`[CHAT]` e alertas reais de horda), captura DPI-aware no Windows e atalho `F10` (print) / `F9` (voz PTT) via [hotkey-capture.ps1](minecraft-bridge/scripts/hotkey-capture.ps1).

---

## Estrutura de Diretórios

```text
cursed-walking-ai-bridge/
├── .env.example                      # Template completo de variáveis de ambiente
├── .gitattributes                    # Normalização CRLF para scripts .bat/.ps1 no Windows
├── .gitignore
├── LICENSE
├── README.md
├── package.json
├── tsconfig.json
├── types/
│   └── ambient.d.ts
├── knowledge-base/                   # Contexto RAG especialista em Cursed Walking 1.20.1
├── ai-core/                          # Núcleo Gemini (RAG, Chat, Visão, ImageOptimizer, STT/TTS Streaming)
│   ├── audioUtils.ts
│   ├── config.ts
│   ├── geminiClient.ts
│   ├── imageOptimizer.ts
│   ├── index.ts
│   ├── knowledgeBase.ts
│   ├── prompts.ts
│   ├── speechService.ts
│   └── types.ts
├── minecraft-bridge/                 # Ponte WebSocket/HTTP, Watchers, Captura e Leitor de Log
│   ├── bridgeAgent.ts
│   ├── bridgeServer.ts
│   ├── desktopCapture.ts
│   ├── index.ts
│   ├── logReader.ts
│   ├── protocol.ts
│   ├── screenshotWatcher.ts
│   └── scripts/
│       └── hotkey-capture.ps1
├── discord-bot/                      # Bot Discord, Voz (@discordjs/opus), Música, Visão e AudioCoordinator
│   ├── audioCoordinator.ts
│   ├── bot.ts
│   ├── commands.ts
│   ├── index.ts
│   ├── musicManager.ts
│   ├── visionHandler.ts
│   └── voiceSessionManager.ts
└── tests/                            # Testes automatizados (node:test via tsx)
```

---

## Pré-requisitos e Instalação de Dependências

### 1. Node.js (v22 LTS recomendado)
Verifique se possui Node.js 22+:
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

### 2. Modo Tudo-em-Um (Bot + Ponte na mesma máquina)
*(Os Slash Commands são registrados automaticamente ao iniciar o bot.)*

Garanta `BRIDGE_LOCAL_AGENT=true` no `.env` e inicie:
```bash
npm start
# ou em modo desenvolvimento sem build prévio:
npm run dev
```

### 3. Modo Distribuído (Bot em VPS + Agente no PC do Jogador)
- **Na VPS / Host do Bot:** defina `BRIDGE_LOCAL_AGENT=false` no `.env` e rode `npm start`.
- **No PC com Minecraft:** configure `BRIDGE_WS_URL=ws://IP_DA_VPS:8765`, o mesmo `BRIDGE_AUTH_TOKEN` e `MINECRAFT_SCREENSHOTS_PATH`, e rode:
  ```bash
  npm run build
  npm run start:bridge
  ```
- **Opcional — Atalhos Globais `F10` (Print) e `F9` (Voz PTT) no Windows:**
  Com o agente rodando no PC, abra `atalho-f10.bat` ou execute:
  ```powershell
  powershell -ExecutionPolicy Bypass -File minecraft-bridge/scripts/hotkey-capture.ps1
  ```
  - **`F10`**: captura a tela do Minecraft, comprime com `sharp`, envia ao Discord e resume na call!
  - **`F9`**: abre o microfone Push-to-Talk por 15s na call para perguntar sem dar Alt+Tab!

---

## Comandos Disponíveis no Discord

| Comando / Ação | Descrição |
| --- | --- |
| `/ask <pergunta> [imagem] [falar_na_call]` | Pergunta ao especialista em *Cursed Walking* (com print opcional) |
| `@Bot <pergunta>` *(ou enviar print + menção)* | Conversa ou analisa imagens diretamente no chat de texto |
| `/clear` | Limpa o histórico de memória da IA no canal atual |
| `/join` / `/leave` | Entra na call (com botões Push-to-Talk) ou sai da call (sai sozinho se ficar vazia) |
| `/falar` | Abre o microfone da IA por 15s na call (modo Push-to-Talk) |
| `/voice-mode <ptt\|wakeword\|always>` | Altera o modo de captura de voz na call |
| `/tts <true\|false>` | Liga ou desliga respostas faladas (TTS em streaming) na call |
| `/play <busca ou link>` | Toca música online na call (`yt-dlp` + `ffmpeg`) |
| `/pause` / `/resume` / `/skip` / `/stop` | Controla a reprodução de música sem interferir no TTS |
| `/queue` / `/volume <0-150>` | Exibe a fila de músicas ou ajusta o volume |
| `/screenshot [pergunta] [falar_na_call]` | Captura a tela do Minecraft via WebSocket Bridge e analisa |
| `/status` | Exibe status da IA, Knowledge Base, ponte WebSocket, voz e música |

---

## Licença
MIT — consulte [LICENSE](LICENSE).

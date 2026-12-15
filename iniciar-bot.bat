@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"

echo ======================================================================
echo  Cursed Walking AI Bridge - Inicializacao Rapida (Windows)
echo ======================================================================

where node >nul 2>&1
if errorlevel 1 (
    echo [ERRO] Node.js nao encontrado! Instale o Node.js 20+ em https://nodejs.org
    pause
    exit /b 1
)

if not exist ".env" (
    copy /Y ".env.example" ".env" >nul
    echo [AVISO] Arquivo .env criado a partir de .env.example!
    echo Preencha DISCORD_TOKEN, DISCORD_CLIENT_ID e GEMINI_API_KEY no arquivo .env e rode novamente.
    notepad ".env"
    pause
    exit /b 0
)

if not exist "node_modules" (
    echo [1/3] Instalando dependencias Node.js...
    call npm install
    if errorlevel 1 (
        echo [ERRO] Falha ao executar npm install.
        pause
        exit /b 1
    )
)

if not exist "dist\discord-bot\index.js" (
    echo [2/3] Compilando TypeScript...
    call npm run build
    if errorlevel 1 (
        echo [ERRO] Falha ao compilar TypeScript.
        pause
        exit /b 1
    )
)

echo [3/3] Iniciando Bot do Discord + Ponte Minecraft...
node dist\discord-bot\index.js
echo.
pause

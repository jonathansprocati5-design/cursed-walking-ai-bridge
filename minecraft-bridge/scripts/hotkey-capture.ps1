# ==============================================================================
# Atalho Global de Teclado no Windows (F10 = Print | F9 = Push-to-Talk)
# Uso: powershell -ExecutionPolicy Bypass -File minecraft-bridge/scripts/hotkey-capture.ps1
# ==============================================================================

param(
  [string]$Endpoint = "http://127.0.0.1:8766/hotkey/capture",
  [int]$VirtualKey = 0x79, # 0x79 = Tecla F10
  [string]$PttEndpoint = "http://127.0.0.1:8766/hotkey/ptt",
  [int]$PttVirtualKey = 0x78 # 0x78 = Tecla F9
)

Add-Type @"
using System;
using System.Runtime.InteropServices;

public class HotkeyNative {
    [DllImport("user32.dll")]
    public static extern short GetAsyncKeyState(int vKey);
}
"@

Write-Host "======================================================================" -ForegroundColor Cyan
Write-Host " Cursed Walking AI Bridge - Atalho Global Ativo" -ForegroundColor Green
Write-Host " Pressione [F10] para capturar e analisar a tela do Minecraft!" -ForegroundColor Yellow
Write-Host " Pressione [F9] para abrir o microfone Push-to-Talk na call!" -ForegroundColor Yellow
Write-Host " Endpoint Print: $Endpoint" -ForegroundColor DarkGray
Write-Host " Endpoint PTT:   $PttEndpoint" -ForegroundColor DarkGray
Write-Host " Pressione Ctrl+C nesta janela para encerrar." -ForegroundColor DarkGray
Write-Host "======================================================================" -ForegroundColor Cyan

$wasPressed = $false
$wasPttPressed = $false

while ($true) {
    $state = [HotkeyNative]::GetAsyncKeyState($VirtualKey)
    $isPressed = ($state -band 0x8000) -ne 0

    if ($isPressed -and -not $wasPressed) {
        $wasPressed = $true
        Write-Host "[$(Get-Date -Format 'HH:mm:ss')] F10 detectado! Solicitando captura e analise..." -ForegroundColor Cyan
        try {
            $resp = Invoke-RestMethod -Uri $Endpoint -Method Post -TimeoutSec 10
            Write-Host " -> Captura enviada com sucesso para o Discord!" -ForegroundColor Green
        } catch {
            Write-Host " -> Erro ao contatar o BridgeAgent: $($_.Exception.Message)" -ForegroundColor Red
        }
    } elseif (-not $isPressed) {
        $wasPressed = $false
    }

    $pttState = [HotkeyNative]::GetAsyncKeyState($PttVirtualKey)
    $isPttPressed = ($pttState -band 0x8000) -ne 0

    if ($isPttPressed -and -not $wasPttPressed) {
        $wasPttPressed = $true
        Write-Host "[$(Get-Date -Format 'HH:mm:ss')] F9 detectado! Abrindo microfone Push-to-Talk..." -ForegroundColor Cyan
        try {
            $respPtt = Invoke-RestMethod -Uri $PttEndpoint -Method Post -TimeoutSec 5
            Write-Host " -> Microfone armado! Pode falar sua pergunta." -ForegroundColor Green
        } catch {
            Write-Host " -> Erro ao armar PTT no BridgeAgent: $($_.Exception.Message)" -ForegroundColor Red
        }
    } elseif (-not $isPttPressed) {
        $wasPttPressed = $false
    }

    Start-Sleep -Milliseconds 60
}

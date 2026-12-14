# ==============================================================================
# Atalho Global de Teclado no Windows (F10) para Analise de Tela no Discord
# Uso: powershell -ExecutionPolicy Bypass -File minecraft-bridge/scripts/hotkey-capture.ps1
# ==============================================================================

param(
  [string]$Endpoint = "http://127.0.0.1:8766/hotkey/capture",
  [int]$VirtualKey = 0x79 # 0x79 = Tecla F10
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
Write-Host " Cursed Walking AI Bridge — Atalho Global Ativo" -ForegroundColor Green
Write-Host " Pressione [F10] a qualquer momento no Minecraft para analisar a tela!" -ForegroundColor Yellow
Write-Host " Endpoint: $Endpoint" -ForegroundColor DarkGray
Write-Host " Pressione Ctrl+C nesta janela para encerrar." -ForegroundColor DarkGray
Write-Host "======================================================================" -ForegroundColor Cyan

$wasPressed = $false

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

    Start-Sleep -Milliseconds 60
}

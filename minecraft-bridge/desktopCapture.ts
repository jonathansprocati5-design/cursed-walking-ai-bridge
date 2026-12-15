import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { CaptureMode } from '../ai-core/types.js';

export interface CapturedImage {
  buffer: Buffer;
  filename: string;
  mimeType: string;
  method: 'desktop' | 'latest_file';
}

function runCommand(cmd: string, args: string[], timeoutMs = 8000): Promise<void> {
  return new Promise((resolve, reject) => {
    const proc = spawn(cmd, args, { shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    const timer = setTimeout(() => {
      try {
        proc.kill('SIGTERM');
      } catch {
        // ignore
      }
      reject(new Error(`Timeout ao executar ${cmd}`));
    }, timeoutMs);

    proc.stderr.on('data', (d) => {
      stderr += d.toString('utf8');
    });
    proc.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    proc.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`${cmd} saiu com codigo ${code}: ${stderr.slice(0, 200)}`));
      }
    });
  });
}

async function captureDesktopNative(): Promise<{ buffer: Buffer; mimeType: string; ext: string }> {
  const isWin = process.platform === 'win32';
  const ext = isWin ? '.jpg' : '.png';
  const mimeType = isWin ? 'image/jpeg' : 'image/png';
  const outFile = path.join(os.tmpdir(), `cw-capture-${Date.now()}${ext}`);

  try {
    if (isWin) {
      const escaped = outFile.replace(/'/g, "''");
      // Captura DPI-aware (escala Windows 125%/150%) + PrintWindow PW_RENDERFULLCONTENT para janela do Minecraft
      const psScript = [
        'Add-Type -AssemblyName System.Drawing',
        'Add-Type -AssemblyName System.Windows.Forms',
        'Add-Type @"',
        'using System;',
        'using System.Runtime.InteropServices;',
        'public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }',
        'public class CwWinCapture {',
        '  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();',
        '  [DllImport("user32.dll")] public static extern IntPtr SetProcessDpiAwarenessContext(IntPtr value);',
        '  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();',
        '  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);',
        '  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);',
        '  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr hWnd, IntPtr hdcBlt, uint nFlags);',
        '  [DllImport("user32.dll")] public static extern int GetSystemMetrics(int nIndex);',
        '  public static void InitDpi() { try { SetProcessDpiAwarenessContext(new IntPtr(-4)); } catch { try { SetProcessDPIAware(); } catch {} } }',
        '}',
        '"@',
        '[CwWinCapture]::InitDpi()',
        '$bmp = $null',
        '$hwnd = [CwWinCapture]::GetForegroundWindow()',
        '$rect = New-Object RECT',
        'if ($hwnd -ne [IntPtr]::Zero -and -not [CwWinCapture]::IsIconic($hwnd) -and [CwWinCapture]::GetWindowRect($hwnd, [ref]$rect)) {',
        '  $w = $rect.Right - $rect.Left; $h = $rect.Bottom - $rect.Top',
        '  if ($w -ge 320 -and $h -ge 240) {',
        '    $cand = New-Object System.Drawing.Bitmap($w, $h)',
        '    $g = [System.Drawing.Graphics]::FromImage($cand)',
        '    $hdc = $g.GetHdc()',
        '    $ok = [CwWinCapture]::PrintWindow($hwnd, $hdc, 2)',
        '    $g.ReleaseHdc($hdc)',
        '    if ($ok) { $bmp = $cand } else { $g.Dispose(); $cand.Dispose() }',
        '    if ($bmp -ne $null) { $g.Dispose() }',
        '  }',
        '}',
        'if ($bmp -eq $null) {',
        '  $sw = [CwWinCapture]::GetSystemMetrics(0); $sh = [CwWinCapture]::GetSystemMetrics(1)',
        '  if ($sw -le 0 -or $sh -le 0) { $b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds; $sw = $b.Width; $sh = $b.Height }',
        '  $bmp = New-Object System.Drawing.Bitmap($sw, $sh)',
        '  $g = [System.Drawing.Graphics]::FromImage($bmp)',
        '  $g.CopyFromScreen(0, 0, 0, 0, (New-Object System.Drawing.Size($sw, $sh)))',
        '  $g.Dispose()',
        '}',
        `$bmp.Save('${escaped}', [System.Drawing.Imaging.ImageFormat]::Jpeg)`,
        '$bmp.Dispose()',
      ].join('\n');

      await runCommand('powershell', ['-NoProfile', '-NonInteractive', '-Command', psScript]);
      return { buffer: await fs.readFile(outFile), mimeType, ext };
    }

    if (process.platform === 'darwin') {
      await runCommand('screencapture', ['-x', outFile]);
      return { buffer: await fs.readFile(outFile), mimeType, ext };
    }

    // Linux: tenta Wayland (grim) e X11 (scrot / import)
    const candidates: Array<[string, string[]]> = [
      ['grim', [outFile]],
      ['scrot', [outFile]],
      ['import', ['-window', 'root', outFile]],
    ];

    let lastErr: Error | null = null;
    for (const [cmd, args] of candidates) {
      try {
        await runCommand(cmd, args);
        return { buffer: await fs.readFile(outFile), mimeType, ext };
      } catch (err) {
        lastErr = err instanceof Error ? err : new Error(String(err));
      }
    }
    throw lastErr || new Error('Nenhuma ferramenta de captura nativa encontrada no Linux.');
  } finally {
    await fs.unlink(outFile).catch(() => {});
  }
}

export async function findLatestScreenshot(
  screenshotsDir: string
): Promise<{ filePath: string; filename: string; mimeType: string; buffer: Buffer } | null> {
  const resolved = path.resolve(screenshotsDir);
  const entries = await fs.readdir(resolved, { withFileTypes: true }).catch(() => []);
  const imageFiles = entries.filter(
    (e) => e.isFile() && /\.(png|jpe?g|webp)$/i.test(e.name)
  );

  if (imageFiles.length === 0) {
    return null;
  }

  const withStats = await Promise.all(
    imageFiles.map(async (entry) => {
      const fullPath = path.join(resolved, entry.name);
      const stat = await fs.stat(fullPath);
      return { name: entry.name, fullPath, mtimeMs: stat.mtimeMs };
    })
  );

  withStats.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const newest = withStats[0];
  const buffer = await fs.readFile(newest.fullPath);
  const ext = path.extname(newest.name).toLowerCase();
  const mimeType =
    ext === '.jpg' || ext === '.jpeg'
      ? 'image/jpeg'
      : ext === '.webp'
        ? 'image/webp'
        : 'image/png';

  return {
    filePath: newest.fullPath,
    filename: newest.name,
    mimeType,
    buffer,
  };
}

export async function captureMinecraftScreen(
  screenshotsDir: string,
  mode: CaptureMode = 'auto'
): Promise<CapturedImage> {
  if (mode === 'desktop' || mode === 'auto') {
    try {
      const captured = await captureDesktopNative();
      return {
        buffer: captured.buffer,
        filename: `desktop-${Date.now()}${captured.ext}`,
        mimeType: captured.mimeType,
        method: 'desktop',
      };
    } catch (err) {
      if (mode === 'desktop') {
        throw err;
      }
    }
  }

  const latest = await findLatestScreenshot(screenshotsDir);
  if (!latest) {
    throw new Error(
      `Nenhuma captura encontrada em ${path.resolve(
        screenshotsDir
      )} e captura de desktop indisponivel neste ambiente.`
    );
  }

  return {
    buffer: latest.buffer,
    filename: latest.filename,
    mimeType: latest.mimeType,
    method: 'latest_file',
  };
}

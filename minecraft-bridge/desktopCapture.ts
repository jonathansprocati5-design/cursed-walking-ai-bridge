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

async function captureDesktopNative(): Promise<Buffer> {
  const outFile = path.join(os.tmpdir(), `cw-capture-${Date.now()}.png`);
  try {
    if (process.platform === 'win32') {
      const escaped = outFile.replace(/'/g, "''");
      const psScript = [
        'Add-Type -AssemblyName System.Windows.Forms',
        'Add-Type -AssemblyName System.Drawing',
        '$bounds = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds',
        '$bmp = New-Object System.Drawing.Bitmap($bounds.Width, $bounds.Height)',
        '$graphics = [System.Drawing.Graphics]::FromImage($bmp)',
        '$graphics.CopyFromScreen($bounds.Location, [System.Drawing.Point]::Empty, $bounds.Size)',
        `$bmp.Save('${escaped}', [System.Drawing.Imaging.ImageFormat]::Png)`,
        '$graphics.Dispose()',
        '$bmp.Dispose()',
      ].join('; ');
      await runCommand('powershell', ['-NoProfile', '-NonInteractive', '-Command', psScript]);
      return await fs.readFile(outFile);
    }

    if (process.platform === 'darwin') {
      await runCommand('screencapture', ['-x', outFile]);
      return await fs.readFile(outFile);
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
        return await fs.readFile(outFile);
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
      const buffer = await captureDesktopNative();
      return {
        buffer,
        filename: `desktop-${Date.now()}.png`,
        mimeType: 'image/png',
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

import path from 'node:path';
import sharp from 'sharp';

export interface OptimizedImageResult {
  buffer: Buffer;
  mimeType: string;
  filename: string;
  width?: number;
  height?: number;
  optimized: boolean;
}

function defaultExtForMime(mimeType?: string): string {
  const m = String(mimeType || '').toLowerCase();
  if (m.includes('jpeg') || m.includes('jpg')) return '.jpg';
  if (m.includes('webp')) return '.webp';
  return '.png';
}

/**
 * Sanitiza nomes de arquivo (removendo espacos e caracteres invalidos para attachment:// em embeds).
 */
export function sanitizeAttachmentFilename(filename: string, mimeType?: string): string {
  const rawBase = path.basename(String(filename || '').trim() || 'minecraft-screenshot.png');
  const parsed = path.parse(rawBase);
  const ext = mimeType ? defaultExtForMime(mimeType) : parsed.ext.toLowerCase() || '.png';
  const safeStem = parsed.name
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 80);

  return `${safeStem || 'minecraft-screenshot'}${ext}`;
}

function swapExtension(filename: string, targetExt: string): string {
  const parsed = path.parse(path.basename(filename || 'screenshot.png'));
  return `${parsed.name || 'screenshot'}${targetExt}`;
}

/**
 * Redimensiona e comprime imagens pesadas (ex: prints 4K) para resolucao leve (padrao 1280x720 JPEG)
 * com sharp antes de trafegar pela ponte WebSocket, Discord ou API Gemini.
 */
export async function optimizeImageForVision(
  inputBuffer: Buffer,
  options?: {
    filename?: string;
    mimeType?: string;
    maxWidth?: number;
    maxHeight?: number;
    quality?: number;
  }
): Promise<OptimizedImageResult> {
  const maxWidth = options?.maxWidth ?? 1280;
  const maxHeight = options?.maxHeight ?? 720;
  const quality = options?.quality ?? 80;
  const origFilename = options?.filename || 'screenshot.png';
  const origMime = options?.mimeType || 'image/png';

  try {
    const meta = await sharp(inputBuffer, { failOn: 'none' }).metadata();
    const width = meta.width ?? 0;
    const height = meta.height ?? 0;
    const withinBounds = width > 0 && height > 0 && width <= maxWidth && height <= maxHeight;

    // Preserva imagens minusculas (ex: testes 1x1) sem recompressao
    if (inputBuffer.length <= 64 * 1024 && (withinBounds || (width <= maxWidth && height <= maxHeight))) {
      return {
        buffer: inputBuffer,
        mimeType: origMime,
        filename: origFilename,
        width: meta.width,
        height: meta.height,
        optimized: false,
      };
    }

    // Evita trabalho duplicado se ja veio comprimida (ex: JPEG do agente ou Windows capture)
    const isAlreadyCompactFormat = /image\/(jpeg|webp)/i.test(origMime);
    if (isAlreadyCompactFormat && withinBounds && inputBuffer.length <= 220 * 1024) {
      return {
        buffer: inputBuffer,
        mimeType: origMime,
        filename: origFilename,
        width: meta.width,
        height: meta.height,
        optimized: false,
      };
    }

    const out = await sharp(inputBuffer, { failOn: 'none' })
      .resize({
        width: maxWidth,
        height: maxHeight,
        fit: 'inside',
        withoutEnlargement: true,
      })
      .jpeg({ quality, mozjpeg: false })
      .toBuffer({ resolveWithObject: true });

    if (out.data.length >= inputBuffer.length && withinBounds) {
      return {
        buffer: inputBuffer,
        mimeType: origMime,
        filename: origFilename,
        width: meta.width,
        height: meta.height,
        optimized: false,
      };
    }

    return {
      buffer: out.data,
      mimeType: 'image/jpeg',
      filename: swapExtension(origFilename, '.jpg'),
      width: out.info.width,
      height: out.info.height,
      optimized: true,
    };
  } catch {
    return {
      buffer: inputBuffer,
      mimeType: origMime,
      filename: origFilename,
      optimized: false,
    };
  }
}

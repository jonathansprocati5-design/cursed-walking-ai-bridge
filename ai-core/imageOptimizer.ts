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
 * Formatos nao suportados pelo Gemini (ex.: SVG) sao rasterizados para JPEG;
 * buffer corrompido/nao-imagem gera erro claro em vez de ser repassado como valido.
 */
const FORMAT_TO_MIME: Record<string, string> = {
  png: 'image/png',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
};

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
  const maxWidth = Math.max(16, Math.floor(options?.maxWidth ?? 1280) || 1280);
  const maxHeight = Math.max(16, Math.floor(options?.maxHeight ?? 720) || 720);
  const quality = Math.max(1, Math.min(100, Math.floor(options?.quality ?? 80) || 80));
  const origFilename = options?.filename || 'screenshot.png';

  if (!inputBuffer || inputBuffer.length === 0) {
    throw new Error('Imagem vazia ou invalida.');
  }

  let meta: Awaited<ReturnType<ReturnType<typeof sharp>['metadata']>>;
  try {
    meta = await sharp(inputBuffer, { failOn: 'error', limitInputPixels: 100_000_000 }).metadata();
  } catch {
    throw new Error('Imagem invalida ou corrompida (nao foi possivel decodificar).');
  }

  const format = String(meta.format || '').toLowerCase();
  const width = meta.width ?? 0;
  const height = meta.height ?? 0;
  if (!format || width <= 0 || height <= 0) {
    throw new Error('Imagem invalida ou corrompida (formato/dimensoes nao reconhecidos).');
  }

  const actualMime = FORMAT_TO_MIME[format];
  const withinBounds = width <= maxWidth && height <= maxHeight;

  // Preserva imagens pequenas ja em formato suportado, com MIME real detectado.
  if (actualMime && withinBounds && inputBuffer.length <= 64 * 1024) {
    return {
      buffer: inputBuffer,
      mimeType: actualMime,
      filename: origFilename,
      width: meta.width,
      height: meta.height,
      optimized: false,
    };
  }

  if (
    (format === 'jpeg' || format === 'webp') &&
    withinBounds &&
    inputBuffer.length <= 220 * 1024
  ) {
    return {
      buffer: inputBuffer,
      mimeType: actualMime,
      filename: origFilename,
      width: meta.width,
      height: meta.height,
      optimized: false,
    };
  }

  try {
    const out = await sharp(inputBuffer, { failOn: 'error', limitInputPixels: 100_000_000 })
      .rotate()
      .resize({
        width: maxWidth,
        height: maxHeight,
        fit: 'inside',
        withoutEnlargement: true,
      })
      .jpeg({ quality, mozjpeg: false })
      .toBuffer({ resolveWithObject: true });

    if (actualMime && out.data.length >= inputBuffer.length && withinBounds) {
      return {
        buffer: inputBuffer,
        mimeType: actualMime,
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
    throw new Error('Imagem invalida ou corrompida (falha ao converter).');
  }
}

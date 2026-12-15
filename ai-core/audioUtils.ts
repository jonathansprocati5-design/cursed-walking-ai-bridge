/**
 * Utilitarios de audio PCM/WAV em TypeScript puro para integracao entre
 * @discordjs/voice (48kHz 16-bit LE stereo) e Gemini STT/TTS (16kHz / 24kHz mono).
 */

export function downsample48kStereoTo16kMono(pcm48kStereo: Buffer): Buffer {
  const inputStereoFrames = Math.floor(pcm48kStereo.length / 4);
  const outputSamples = Math.floor(inputStereoFrames / 3);
  const out = Buffer.allocUnsafe(outputSamples * 2);

  for (let i = 0; i < outputSamples; i++) {
    let sum = 0;
    const baseFrame = i * 3;
    for (let k = 0; k < 3; k++) {
      const offset = (baseFrame + k) * 4;
      const left = pcm48kStereo.readInt16LE(offset);
      const right = pcm48kStereo.readInt16LE(offset + 2);
      sum += (left + right) * 0.5;
    }
    const avg = Math.max(-32768, Math.min(32767, Math.round(sum / 3)));
    out.writeInt16LE(avg, i * 2);
  }

  return out;
}

export function upsampleTo48kStereo(
  pcmInput: Buffer,
  inputSampleRate = 24000,
  inputChannels = 1
): Buffer {
  const bytesPerFrame = 2 * Math.max(1, inputChannels);
  const inputFrames = Math.floor(pcmInput.length / bytesPerFrame);
  if (inputFrames === 0) return Buffer.alloc(0);

  if (inputSampleRate === 48000 && inputChannels === 2) {
    return pcmInput.subarray(0, inputFrames * 4);
  }

  const ratio = 48000 / Math.max(8000, inputSampleRate);
  const outputFrames = Math.max(1, Math.round(inputFrames * ratio));
  const out = Buffer.allocUnsafe(outputFrames * 4);

  const readMonoFrame = (frameIdx: number): number => {
    const clamped = Math.max(0, Math.min(inputFrames - 1, frameIdx));
    if (inputChannels === 1) {
      return pcmInput.readInt16LE(clamped * 2);
    }
    const left = pcmInput.readInt16LE(clamped * bytesPerFrame);
    const right = pcmInput.readInt16LE(clamped * bytesPerFrame + 2);
    return Math.round((left + right) * 0.5);
  };

  for (let i = 0; i < outputFrames; i++) {
    const srcPos = i / ratio;
    const idx0 = Math.floor(srcPos);
    const idx1 = Math.min(inputFrames - 1, idx0 + 1);
    const frac = srcPos - idx0;

    if (inputChannels === 2) {
      const l0 = pcmInput.readInt16LE(idx0 * 4);
      const r0 = pcmInput.readInt16LE(idx0 * 4 + 2);
      const l1 = pcmInput.readInt16LE(idx1 * 4);
      const r1 = pcmInput.readInt16LE(idx1 * 4 + 2);
      const left = Math.max(-32768, Math.min(32767, Math.round(l0 + (l1 - l0) * frac)));
      const right = Math.max(-32768, Math.min(32767, Math.round(r0 + (r1 - r0) * frac)));
      out.writeInt16LE(left, i * 4);
      out.writeInt16LE(right, i * 4 + 2);
    } else {
      const s0 = readMonoFrame(idx0);
      const s1 = readMonoFrame(idx1);
      const sample = Math.max(-32768, Math.min(32767, Math.round(s0 + (s1 - s0) * frac)));
      out.writeInt16LE(sample, i * 4);
      out.writeInt16LE(sample, i * 4 + 2);
    }
  }

  return out;
}

export function computeRms16(pcm16: Buffer): number {
  const sampleCount = Math.floor(pcm16.length / 2);
  if (sampleCount === 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < sampleCount; i++) {
    const sample = pcm16.readInt16LE(i * 2);
    sumSq += sample * sample;
  }
  return Math.sqrt(sumSq / sampleCount);
}

export function pcmToWav(pcmData: Buffer, sampleRate = 16000, channels = 1): Buffer {
  const bitsPerSample = 16;
  const byteRate = sampleRate * channels * (bitsPerSample / 8);
  const blockAlign = channels * (bitsPerSample / 8);
  const header = Buffer.alloc(44);

  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + pcmData.length, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(pcmData.length, 40);

  return Buffer.concat([header, pcmData]);
}

export function isWavBuffer(buf: Buffer): boolean {
  return (
    Buffer.isBuffer(buf) &&
    buf.length >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WAVE'
  );
}

export function parseSampleRateFromMime(mimeType: string, fallback = 24000): number {
  const match = /rate=(\d+)/i.exec(String(mimeType || ''));
  const parsed = match ? Number.parseInt(match[1], 10) : fallback;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function stripWavHeader(
  buf: Buffer,
  defaultSampleRate = 24000,
  defaultChannels = 1
): { pcmData: Buffer; sampleRate: number; channels: number; hadWavHeader: boolean } {
  if (!isWavBuffer(buf)) {
    return {
      pcmData: buf,
      sampleRate: defaultSampleRate,
      channels: defaultChannels,
      hadWavHeader: false,
    };
  }

  let sampleRate = defaultSampleRate;
  let channels = defaultChannels;
  let pcmData = buf;
  let offset = 12;

  while (offset + 8 <= buf.length) {
    const chunkId = buf.subarray(offset, offset + 4).toString('ascii');
    const chunkSize = buf.readUInt32LE(offset + 4);
    const dataStart = offset + 8;
    const dataEnd = Math.min(buf.length, dataStart + chunkSize);

    if (chunkId === 'fmt ' && dataEnd - dataStart >= 16) {
      channels = buf.readUInt16LE(dataStart + 2);
      sampleRate = buf.readUInt32LE(dataStart + 4);
    } else if (chunkId === 'data') {
      pcmData = buf.subarray(dataStart, dataEnd > dataStart ? dataEnd : buf.length);
      break;
    }

    offset = dataStart + chunkSize + (chunkSize % 2);
  }

  return { pcmData, sampleRate, channels, hadWavHeader: true };
}

/**
 * Upsampler em streaming (chunk a chunk) de PCM 16-bit LE (ex: 24kHz mono do Gemini SSE)
 * para 48kHz stereo PCM compativel com @discordjs/voice sem estalos nas bordas.
 */
export class StreamingPcmUpsampler {
  private sampleRate: number;
  private channels: number;
  private prevSample = 0;
  private hasPrev = false;
  private carryByte: Buffer | null = null;

  constructor(sampleRate = 24000, channels = 1) {
    this.sampleRate = sampleRate;
    this.channels = channels;
  }

  configure(sampleRate: number, channels: number): void {
    if (sampleRate > 0) this.sampleRate = sampleRate;
    if (channels === 1 || channels === 2) this.channels = channels;
  }

  push(rawChunk: Buffer): Buffer {
    if (!rawChunk || rawChunk.length === 0) {
      return Buffer.alloc(0);
    }

    let pcm = rawChunk;
    if (this.carryByte !== null) {
      pcm = Buffer.concat([this.carryByte, rawChunk]);
      this.carryByte = null;
    }

    const bytesPerFrame = Math.max(1, this.channels) * 2;
    const remainder = pcm.length % bytesPerFrame;
    if (remainder !== 0) {
      this.carryByte = Buffer.from(pcm.subarray(pcm.length - remainder));
      pcm = pcm.subarray(0, pcm.length - remainder);
    }

    const srcFrames = Math.floor(pcm.length / bytesPerFrame);
    if (srcFrames === 0) {
      return Buffer.alloc(0);
    }

    // Caminho rapido 24kHz mono -> 48kHz stereo (padrao Gemini TTS streaming)
    if (this.sampleRate === 24000 && this.channels === 1) {
      if (!this.hasPrev) {
        const out = Buffer.allocUnsafe((srcFrames * 2 - 1) * 4);
        let prev = pcm.readInt16LE(0);
        out.writeInt16LE(prev, 0);
        out.writeInt16LE(prev, 2);
        let outOffset = 4;
        for (let i = 1; i < srcFrames; i++) {
          const curr = pcm.readInt16LE(i * 2);
          const mid = Math.round((prev + curr) * 0.5);
          out.writeInt16LE(mid, outOffset);
          out.writeInt16LE(mid, outOffset + 2);
          out.writeInt16LE(curr, outOffset + 4);
          out.writeInt16LE(curr, outOffset + 6);
          outOffset += 8;
          prev = curr;
        }
        this.prevSample = prev;
        this.hasPrev = true;
        return out;
      }

      const out = Buffer.allocUnsafe(srcFrames * 2 * 4);
      let prev = this.prevSample;
      for (let i = 0; i < srcFrames; i++) {
        const curr = pcm.readInt16LE(i * 2);
        const mid = Math.round((prev + curr) * 0.5);
        const base = i * 8;
        out.writeInt16LE(mid, base);
        out.writeInt16LE(mid, base + 2);
        out.writeInt16LE(curr, base + 4);
        out.writeInt16LE(curr, base + 6);
        prev = curr;
      }
      this.prevSample = prev;
      return out;
    }

    return upsampleTo48kStereo(pcm, this.sampleRate, this.channels);
  }

  flush(): Buffer {
    if (this.sampleRate === 24000 && this.channels === 1 && this.hasPrev) {
      const out = Buffer.allocUnsafe(4);
      out.writeInt16LE(this.prevSample, 0);
      out.writeInt16LE(this.prevSample, 2);
      this.hasPrev = false;
      return out;
    }
    return Buffer.alloc(0);
  }
}

export interface VadSpeechResult {
  hasSpeech: boolean;
  trimmedPcm: Buffer;
  activeSpeechMs: number;
  peakRms: number;
}

/**
 * VAD local por janela de 20ms em PCM 16kHz mono.
 * Filtra cliques/picos digitais e silencio, mantendo apenas a faixa ativa com margem curta.
 */
export function extractActiveSpeech16k(
  pcm16kMono: Buffer,
  options: { minRms: number; minSpeechMs: number; frameMs?: number; padMs?: number }
): VadSpeechResult {
  const frameMs = Math.max(10, options.frameMs ?? 20);
  const padMs = Math.max(0, options.padMs ?? 120);
  const samplesPerFrame = Math.floor((16000 * frameMs) / 1000);
  const bytesPerFrame = samplesPerFrame * 2;
  const totalFrames = Math.floor(pcm16kMono.length / bytesPerFrame);

  if (totalFrames === 0) {
    return { hasSpeech: false, trimmedPcm: Buffer.alloc(0), activeSpeechMs: 0, peakRms: 0 };
  }

  let firstActive = -1;
  let lastActive = -1;
  let activeFrames = 0;
  let peakRms = 0;

  for (let f = 0; f < totalFrames; f++) {
    const startByte = f * bytesPerFrame;
    let sumSq = 0;
    let zeroCrossings = 0;
    let prevSign = 0;

    for (let s = 0; s < samplesPerFrame; s++) {
      const sample = pcm16kMono.readInt16LE(startByte + s * 2);
      sumSq += sample * sample;
      const sign = sample >= 0 ? 1 : -1;
      if (s > 0 && sign !== prevSign) {
        zeroCrossings += 1;
      }
      prevSign = sign;
    }

    const frameRms = Math.sqrt(sumSq / samplesPerFrame);
    if (frameRms > peakRms) peakRms = frameRms;
    const zcr = zeroCrossings / Math.max(1, samplesPerFrame - 1);

    if (frameRms >= options.minRms && zcr < 0.85) {
      activeFrames += 1;
      if (firstActive === -1) firstActive = f;
      lastActive = f;
    }
  }

  const activeSpeechMs = activeFrames * frameMs;
  if (firstActive === -1 || activeSpeechMs < options.minSpeechMs) {
    return {
      hasSpeech: false,
      trimmedPcm: Buffer.alloc(0),
      activeSpeechMs,
      peakRms: Math.round(peakRms),
    };
  }

  const padFrames = Math.ceil(padMs / frameMs);
  const sliceStartFrame = Math.max(0, firstActive - padFrames);
  const sliceEndFrame = Math.min(totalFrames, lastActive + 1 + padFrames);

  return {
    hasSpeech: true,
    trimmedPcm: pcm16kMono.subarray(sliceStartFrame * bytesPerFrame, sliceEndFrame * bytesPerFrame),
    activeSpeechMs,
    peakRms: Math.round(peakRms),
  };
}


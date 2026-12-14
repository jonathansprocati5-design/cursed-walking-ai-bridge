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

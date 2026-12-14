import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { AudioPlayerStatus, type AudioResource } from '@discordjs/voice';
import {
  computeRms16,
  downsample48kStereoTo16kMono,
  pcmToWav,
  stripWavHeader,
  upsampleTo48kStereo,
} from '../ai-core/audioUtils.js';
import {
  AudioCoordinator,
  type SimpleAudioPlayer,
  type SubscriptionConnection,
} from '../discord-bot/audioCoordinator.js';

class MockPlayer extends EventEmitter implements SimpleAudioPlayer {
  public playedCount = 0;
  public pausedCount = 0;
  public unpausedCount = 0;
  public stoppedCount = 0;

  play(_resource: AudioResource<unknown>): void {
    this.playedCount += 1;
  }

  pause(): boolean {
    this.pausedCount += 1;
    return true;
  }

  unpause(): boolean {
    this.unpausedCount += 1;
    return true;
  }

  stop(): boolean {
    this.stoppedCount += 1;
    return true;
  }
}

test('Audio utils convert 48kHz stereo <-> 16kHz/24kHz mono PCM and WAV headers cleanly', () => {
  const frames48k = 480; // 10ms
  const stereo48k = Buffer.alloc(frames48k * 4);
  for (let i = 0; i < frames48k; i++) {
    stereo48k.writeInt16LE(1500, i * 4);
    stereo48k.writeInt16LE(1500, i * 4 + 2);
  }

  const mono16k = downsample48kStereoTo16kMono(stereo48k);
  assert.equal(mono16k.length, (frames48k / 3) * 2);
  assert.ok(computeRms16(mono16k) >= 1490);

  const wav = pcmToWav(mono16k, 16000, 1);
  assert.equal(wav.subarray(0, 4).toString('ascii'), 'RIFF');
  const stripped = stripWavHeader(wav);
  assert.equal(stripped.hadWavHeader, true);
  assert.equal(stripped.sampleRate, 16000);
  assert.equal(stripped.channels, 1);
  assert.equal(stripped.pcmData.length, mono16k.length);

  const upsampled = upsampleTo48kStereo(mono16k, 16000, 1);
  assert.equal(upsampled.length, stereo48k.length);
});

test('AudioCoordinator pauses music during queued TTS playback and resumes only after all TTS finish', async () => {
  const events: string[] = [];
  const mockTtsPlayer = new MockPlayer();
  const mockConnection: SubscriptionConnection = {
    subscribe(player) {
      events.push(player === mockTtsPlayer ? 'subscribe:tts' : 'subscribe:music');
      return {};
    },
  };

  const coordinator = new AudioCoordinator({
    createPlayer: () => mockTtsPlayer,
    createRawResource: (buf) => ({ metadata: buf.length }) as unknown as AudioResource<unknown>,
  });

  coordinator.registerGuild('guild-1', mockConnection, {
    onPauseMusic: () => events.push('music:pause'),
    onResumeMusic: () => events.push('music:resume'),
  });

  const clip1 = Buffer.alloc(48000 * 4); // 1s
  const clip2 = Buffer.alloc(24000 * 4); // 0.5s

  const p1 = coordinator.playTtsPcm('guild-1', mockConnection, clip1);
  const p2 = coordinator.playTtsPcm('guild-1', mockConnection, clip2);

  await new Promise((r) => setTimeout(r, 20));
  assert.equal(coordinator.isTtsSpeaking('guild-1'), true);
  assert.equal(mockTtsPlayer.playedCount, 1);

  // Finaliza primeira fala -> musica NAO deve retomar ainda porque ha segunda fala na fila
  mockTtsPlayer.emit(AudioPlayerStatus.Idle);
  await p1;
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(mockTtsPlayer.playedCount, 2);
  assert.ok(!events.includes('music:resume'), 'Musica nao deve retomar entre duas falas TTS');

  // Finaliza segunda fala -> agora sim musica retoma
  mockTtsPlayer.emit(AudioPlayerStatus.Idle);
  await p2;

  assert.equal(coordinator.isTtsSpeaking('guild-1'), false);
  assert.deepEqual(events, [
    'music:pause',
    'subscribe:tts',
    'subscribe:tts',
    'music:resume',
  ]);
});

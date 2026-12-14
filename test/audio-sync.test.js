// 合成したクリック音で解析結果を確かめる。実行: node --test test/
const test = require('node:test');
const assert = require('node:assert');
const AudioSync = require('../audio-sync.js');
const { clickTrack } = require('./signals.js');

const RATE = 44100;
const MS = RATE / 1000;

test('BPM一定の曲で、BPMと拍0の位置を1ms以内で推定できる', () => {
  const analyzer = AudioSync.createAnalyzer();
  analyzer.setData(clickTrack({ offsetSec: 0.3, bpm: 120 }), RATE);
  assert.strictEqual(analyzer.analyzeBpm()[0].bpm, 120);
  const result = analyzer.estimateOffset(120, [], 50);
  assert.ok(Math.abs(result.spectral.candidates[0].offsetSamples - 0.3 * RATE) < MS);
});

test('BPM変化がある曲でも、拍0の位置を1ms以内で推定できる', () => {
  const changes = [{ beat: 32, bpm: 150 }];
  const analyzer = AudioSync.createAnalyzer();
  analyzer.setData(clickTrack({ offsetSec: 0.47, bpm: 128, changes, seconds: 32, seed: 7 }), RATE);
  const result = analyzer.estimateOffset(128, changes, 50);
  assert.ok(Math.abs(result.spectral.candidates[0].offsetSamples - 0.47 * RATE) < MS);
  assert.strictEqual(result.spectral.segments.length, 2);
});

test('テンポ表で拍と秒を行き来できる', () => {
  const tl = AudioSync.makeTimeline(120, [{ beat: 8, bpm: 60 }]);
  assert.strictEqual(tl.secondsAt(8), 4);
  assert.strictEqual(tl.secondsAt(10), 6);
  assert.strictEqual(tl.beatAt(6), 10);
});

test('WAVのヘッダから標本化周波数とチャンネル数を読める', () => {
  const buf = new ArrayBuffer(44), v = new DataView(buf);
  const w = (o, s) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  w(0, 'RIFF'); v.setUint32(4, 36, true); w(8, 'WAVE'); w(12, 'fmt '); v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); v.setUint16(22, 2, true); v.setUint32(24, 48000, true); w(36, 'data');
  assert.deepStrictEqual(AudioSync.readAudioInfo(buf), { sampleRate: 48000, channels: 2, format: 'WAV' });
});

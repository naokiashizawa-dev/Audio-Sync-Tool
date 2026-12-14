/*!
 * audio-sync.js — 音源から BPM と拍0の位置（オフセット）を推定する解析部
 * https://github.com/naokiashizawa-dev/Audio-Sync-Tool
 *
 * DOM には触らないので、ほかのアプリにもこのファイルだけで組み込める。
 * ・ブラウザ:  <script src="audio-sync.js"></script> で window.AudioSync
 * ・Node.js:   const AudioSync = require('./audio-sync.js')
 * ・ES モジュール: 読み込み側で globalThis.AudioSync を使う
 * 使い方は README.md の「ほかのアプリに組み込む」を参照。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.AudioSync = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // ---- 解析器 ----
  // 音源を1つ持つ。音源ごとに createAnalyzer() で作る。
  // Worker へはこの関数のソースを文字列で渡すので、関数の外の変数を参照しないこと。
  function createAnalyzer() {

    let channels = [], rate = 0, envelopeCache = null;
    function setData(chs, r) { channels = chs; rate = r; envelopeCache = null; }

    // ---- BPM（ArrowVortex と同じ考え方） ----
    const ENVELOPE_HZ = 200, PHASE_BINS = 128, WINDOW_HALF = 8, ABS_WINDOW_FRAMES = 6;
    const HAMMING_CACHE = new Map();
    function hammingWindow(half) {
      let w = HAMMING_CACHE.get(half);
      if (w) return w;
      const n = 2 * half + 1; w = new Float64Array(n);
      for (let i = 0; i < n; i++) w[i] = 0.54 - 0.46 * Math.cos(i * 2 * Math.PI / (n - 1));
      HAMMING_CACHE.set(half, w);
      return w;
    }
    function buildOnsetEnvelope() {
      if (envelopeCache) return envelopeCache;
      const ch0 = channels[0], ch1 = channels.length > 1 ? channels[1] : null, n = ch0.length;
      const hop = Math.max(1, Math.floor(rate / ENVELOPE_HZ)), frames = Math.floor(n / hop);
      const energy = new Float32Array(frames);
      for (let f = 0; f < frames; f++) {
        const start = f * hop, end = start + hop;
        let sum = 0;
        if (ch1) for (let i = start; i < end; i++) { const s = 0.5 * (ch0[i] + ch1[i]); sum += s * s; }
        else for (let i = start; i < end; i++) sum += ch0[i] * ch0[i];
        energy[f] = Math.sqrt(sum / hop);
      }
      const flux = new Float32Array(frames);
      for (let f = 1; f < frames; f++) { const d = energy[f] - energy[f - 1]; flux[f] = d > 0 ? d : 0; }
      const env = new Float32Array(frames);
      for (let f = 0; f < frames; f++) env[f] = 0.25 * (f > 0 ? flux[f - 1] : 0) + 0.5 * flux[f] + 0.25 * (f < frames - 1 ? flux[f + 1] : 0);
      let mean = 0;
      for (let f = 0; f < frames; f++) mean += env[f];
      mean /= Math.max(1, frames);
      const onsets = [];
      for (let f = 0; f < frames; f++) { const s = env[f] - mean; if (s > 0) onsets.push({ pos: f, strength: s }); }
      return envelopeCache = { onsets, envRate: rate / hop, hop };
    }
    function windowedSumAt(hist, g, bins, half, w) {
      let area = 0;
      for (let k = -half; k <= half; k++) { let idx = (g + k) % bins; if (idx < 0) idx += bins; area += hist[idx] * w[k + half]; }
      return area;
    }
    function phaseFitness(onsets, interval, bins) {
      const hist = new Float64Array(bins), inv = 1 / interval;
      for (let i = 0; i < onsets.length; i++) {
        let phase = onsets[i].pos * inv; phase -= Math.floor(phase);
        let bin = (phase * bins) | 0; if (bin >= bins) bin = bins - 1;
        hist[bin] += onsets[i].strength;
      }
      let wHalf = Math.round(ABS_WINDOW_FRAMES * bins / interval);
      if (wHalf < 2) wHalf = 2;
      if (wHalf > bins >> 2) wHalf = bins >> 2;
      const w = hammingWindow(wHalf);
      let energy = 0, weightSum = 0;
      for (let i = 0; i < bins; i++) energy += hist[i];
      for (let i = 0; i < w.length; i++) weightSum += w[i];
      const baseline = 1.5 * weightSum * (energy / bins);
      let best = 0;
      const half = bins >> 1;
      for (let g = 0; g < bins; g++) {
        const total = windowedSumAt(hist, g, bins, wHalf, w) + 0.5 * windowedSumAt(hist, (g + half) % bins, bins, wHalf, w);
        if (total > best) best = total;
      }
      return Math.max(0, best - baseline);
    }
    function analyzeBpm(minBpm = 60, maxBpm = 240, topCount = 5) {
      const { onsets, envRate } = buildOnsetEnvelope();
      if (onsets.length < 8) return [];
      const intervalAt = bpm => 60 * envRate / bpm;
      const coarseStep = 0.5, fineStep = 0.02, coarse = [];
      for (let bpm = minBpm; bpm <= maxBpm + 1e-9; bpm += coarseStep) coarse.push({ bpm, fitness: phaseFitness(onsets, intervalAt(bpm), PHASE_BINS) });
      const peak = coarse.reduce((m, c) => Math.max(m, c.fitness), 0) || 1;
      const refined = [];
      for (let i = 0; i < coarse.length; i++) {
        if (coarse[i].fitness < 0.4 * peak) continue;
        const prev = i > 0 ? coarse[i - 1].fitness : 0, next = i < coarse.length - 1 ? coarse[i + 1].fitness : 0;
        if (coarse[i].fitness < prev || coarse[i].fitness < next) continue;
        let bestBpm = coarse[i].bpm, bestFit = coarse[i].fitness;
        const lo = Math.max(minBpm, coarse[i].bpm - coarseStep), hi = Math.min(maxBpm, coarse[i].bpm + coarseStep);
        for (let bpm = lo; bpm <= hi + 1e-9; bpm += fineStep) { const f = phaseFitness(onsets, intervalAt(bpm), PHASE_BINS); if (f > bestFit) { bestFit = f; bestBpm = bpm; } }
        refined.push({ bpm: Math.round(bestBpm * 100) / 100, fitness: bestFit });
      }
      if (refined.length === 0) { const b = coarse.reduce((a, c) => c.fitness > a.fitness ? c : a); refined.push({ bpm: Math.round(b.bpm * 100) / 100, fitness: b.fitness }); }
      refined.sort((a, b) => b.fitness - a.fitness);
      const accepted = [];
      for (const cand of refined) {
        const dup = accepted.some(a => { if (Math.abs(a.bpm - cand.bpm) < 0.1) return true; const r = a.bpm / cand.bpm; return Math.abs(r - 2) < 0.02 || Math.abs(r - 0.5) < 0.005; });
        if (!dup) accepted.push(cand);
        if (accepted.length >= topCount) break;
      }
      for (const a of accepted) { const r = Math.round(a.bpm); if (Math.abs(a.bpm - r) < 0.05) a.bpm = r; }
      const maxFit = accepted.reduce((m, a) => Math.max(m, a.fitness), 0) || 1;
      return accepted.map(a => ({ bpm: a.bpm, score: a.fitness / maxFit }));
    }

    // 拍の位置の大まかな推定。結果は 0〜1拍未満のサンプル数
    function analyzeOffsetPhase(bpm, topCount = 3) {
      if (!(bpm > 0)) return [];
      const { onsets, envRate, hop } = buildOnsetEnvelope();
      if (onsets.length < 4) return [];
      const interval = 60 * envRate / bpm, beatSamples = Math.round(60 / bpm * rate), bins = PHASE_BINS;
      const hist = new Float64Array(bins), inv = 1 / interval;
      for (let i = 0; i < onsets.length; i++) {
        let phase = onsets[i].pos * inv; phase -= Math.floor(phase);
        const x = phase * bins, low = Math.floor(x), frac = x - low;
        hist[low % bins] += onsets[i].strength * (1 - frac);
        hist[(low + 1) % bins] += onsets[i].strength * frac;
      }
      const w = hammingWindow(WINDOW_HALF), conf = new Float64Array(bins);
      for (let g = 0; g < bins; g++) conf[g] = windowedSumAt(hist, g, bins, WINDOW_HALF, w);
      const peaks = [];
      for (let g = 0; g < bins; g++) { const l = conf[(g - 1 + bins) % bins], r = conf[(g + 1) % bins]; if (conf[g] >= l && conf[g] >= r && conf[g] > 0) peaks.push({ bin: g, value: conf[g] }); }
      peaks.sort((a, b) => b.value - a.value);
      const out = [], used = [];
      for (const p of peaks) {
        const frac = p.bin / bins;
        if (used.some(u => { let d = Math.abs(u - frac); d = Math.min(d, 1 - d); return d < 1 / 16; })) continue;
        used.push(frac);
        const yL = conf[(p.bin - 1 + bins) % bins], yC = p.value, yR = conf[(p.bin + 1) % bins], den = yL - 2 * yC + yR;
        const shift = den !== 0 ? Math.max(-1, Math.min(1, 0.5 * (yL - yR) / den)) : 0;
        const phaseFrames = (p.bin + shift) / bins * interval;
        let offsetSamples = Math.round((phaseFrames + 0.5) * hop);
        offsetSamples = ((offsetSamples % beatSamples) + beatSamples) % beatSamples;
        out.push({ offsetSamples, score: yC });
        if (out.length >= topCount) break;
      }
      const maxScore = out.reduce((m, c) => Math.max(m, c.score), 0) || 1;
      for (const c of out) c.score /= maxScore;
      return out.sort((a, b) => b.score - a.score);
    }

    // ---- 細かい補正（nine-or-null と同じ流れ。BPM一定） ----
    function fft(re, im) {
      const n = re.length;
      im.fill(0);
      for (let i = 1, j = 0; i < n; i++) {
        let bit = n >> 1;
        while (j & bit) { j ^= bit; bit >>= 1; }
        j ^= bit;
        if (i < j) { const t = re[i]; re[i] = re[j]; re[j] = t; }
      }
      for (let len = 2; len <= n; len *= 2) {
        const ang = -2 * Math.PI / len, sr = Math.cos(ang), si = Math.sin(ang);
        for (let s = 0; s < n; s += len) {
          let wr = 1, wi = 0;
          for (let j = 0; j < len / 2; j++) {
            const a = s + j, b = a + len / 2;
            const r = wr * re[b] - wi * im[b], m = wr * im[b] + wi * re[b];
            re[b] = re[a] - r; im[b] = im[a] - m; re[a] += r; im[a] += m;
            const nx = wr * sr - wi * si; wi = wr * si + wi * sr; wr = nx;
          }
        }
      }
    }
    function makeSpectralReader() {
      const windowSize = Math.max(8, Math.round(rate * 0.01));
      const size = 2 ** Math.ceil(Math.log2(windowSize));
      const re = new Float64Array(size), im = new Float64Array(size), power = new Float64Array(size / 2);
      // 窓は10ms。山を後ろ寄りに置く（過去9ms・先1ms）。時刻は山の位置
      const ahead = Math.max(1, Math.round(rate * 0.001)), behind = windowSize - ahead;
      const win = Float64Array.from({ length: windowSize }, (_, i) => i < behind ? 0.5 - 0.5 * Math.cos(Math.PI * i / behind) : 0.5 + 0.5 * Math.cos(Math.PI * (i - behind) / ahead));
      const weights = Float64Array.from({ length: size / 2 }, (_, bin) => { const hz = bin * rate / size; return hz >= 80 && hz <= Math.min(10000, rate / 2) ? hz / 3000 * Math.exp(-hz / 3000) : 0; });
      const norm = windowSize * windowSize * channels.length;
      return (expected, rangeMs) => {
        const bins = rangeMs * 2 + 1, digest = new Float64Array(bins + 4);
        for (let frame = 0; frame < digest.length; frame++) {
          const start = Math.round((expected + (frame - rangeMs - 2) / 1000) * rate - behind);
          power.fill(0);
          for (const ch of channels) {
            re.fill(0);
            for (let i = 0; i < windowSize; i++) { const k = start + i; if (k >= 0 && k < ch.length) re[i] = ch[k] * win[i]; }
            fft(re, im);
            for (let bin = 1; bin < power.length; bin++) power[bin] += (re[bin] * re[bin] + im[bin] * im[bin]) / norm;
          }
          for (let bin = 1; bin < power.length; bin++) digest[frame] += weights[bin] * Math.log1p(power[bin] / 1e-8);
        }
        return Float32Array.from({ length: bins }, (_, i) => Math.max(0, (digest[i + 3] + digest[i + 4] - digest[i] - digest[i + 1]) / 2));
      };
    }
    // ---- テンポ表。拍0は最初のBPMで決まり、changes は拍0から数えた位置で変わる ----
    function makeTimeline(bpm, changes) {
      const b = [{ beat: 0, bpm }];
      for (const c of [...(changes || [])].sort((x, y) => x.beat - y.beat)) {
        if (!(c.beat > 0 && c.bpm > 0)) continue;
        if (Math.abs(c.beat - b[b.length - 1].beat) < 1e-9) b[b.length - 1].bpm = c.bpm;
        else b.push({ beat: c.beat, bpm: c.bpm });
      }
      const sec = [0];
      for (let i = 1; i < b.length; i++) sec.push(sec[i - 1] + (b[i].beat - b[i - 1].beat) * 60 / b[i - 1].bpm);
      const find = (arr, v) => { let lo = 0, hi = arr.length - 1; while (lo < hi) { const m = (lo + hi + 1) >> 1; if (v >= arr[m]) lo = m; else hi = m - 1; } return lo; };
      const beats = b.map(x => x.beat);
      const segAtBeat = beat => find(beats, beat), segAtSec = s => find(sec, s);
      const secondsAt = beat => { const i = segAtBeat(beat); return sec[i] + (beat - b[i].beat) * 60 / b[i].bpm; };
      const beatAt = s => { const i = segAtSec(s); return b[i].beat + (s - sec[i]) * b[i].bpm / 60; };
      return { boundaries: b, sec, secondsAt, beatAt, segAtBeat, segAtSec };
    }

    // BPM変化があるときの大まかな拍0。拍の線に鳴り始めが最もよく重なる位置を、時刻で直接探す
    function analyzeOffsetTimeline(tl) {
      const { onsets, hop } = buildOnsetEnvelope();
      if (onsets.length < 4) return [];
      const strong = [...onsets].sort((a, b) => b.strength - a.strength).slice(0, 4000);
      const times = strong.map(o => (o.pos + 0.5) * hop / rate), weights = strong.map(o => o.strength);
      const W = 0.03, spb0 = 60 / tl.boundaries[0].bpm;
      const maxStrength = weights[0];
      let first = Infinity;
      for (let i = 0; i < strong.length; i++) if (weights[i] > maxStrength * 0.1) first = Math.min(first, times[i]);
      const score = o => {
        let total = 0;
        for (let i = 0; i < times.length; i++) {
          const t = times[i] - o, n = Math.round(tl.beatAt(t)), dt = t - tl.secondsAt(n);
          if (dt > -W && dt < W) total += weights[i] * (0.5 + 0.5 * Math.cos(Math.PI * dt / W));
        }
        return total;
      };
      const lo = -4 * spb0, hi = Math.max(lo + spb0, Math.min(channels[0].length / rate, first + 8 * spb0));
      const coarse = [];
      for (let o = lo; o <= hi; o += 0.002) coarse.push({ o, s: score(o) });
      coarse.sort((a, b) => b.s - a.s);
      const out = [];
      for (const c of coarse) {
        if (out.some(p => Math.abs(p.o - c.o) < spb0 / 16)) continue;
        let best = c;
        for (let o = c.o - 0.002; o <= c.o + 0.002; o += 0.00025) { const s = score(o); if (s > best.s) best = { o, s }; }
        out.push(best);
        if (out.length >= 3) break;
      }
      const top = out[0].s || 1;
      return out.map(p => ({ offsetSamples: Math.round(p.o * rate), score: p.s / top }));
    }

    // 正のbiasは音が拍の線より早いという意味。補正後のオフセットは offset − bias
    function analyzeChartOffset(bpm, changes, offsetSamples, rangeMs, progress) {
      rangeMs = Math.min(1000, Math.round(rangeMs));
      const tl = makeTimeline(bpm, changes);
      const length = channels[0].length, reference = offsetSamples / rate, duration = length / rate;
      const firstBeat = Math.max(0, Math.ceil(tl.beatAt(-reference + rangeMs / 1000)));
      const lastBeat = Math.floor(tl.beatAt(duration - reference - rangeMs / 1000));
      const maxColumns = Math.min(4096, Math.max(1, Math.floor(200000 / (rangeMs * 2 + 5))));
      const stride = Math.max(1, Math.ceil((lastBeat - firstBeat + 1) / maxColumns));
      const bins = rangeMs * 2 + 1;
      const result = { biasMs: null, agreement: 0, candidates: [], beats: 0, stride, segments: [] };
      if (lastBeat < firstBeat) return result;
      const read = makeSpectralReader(), columns = [], peaks = [];
      const total = Math.floor((lastBeat - firstBeat) / stride) + 1;
      let globalPeak = 0, done = 0;
      for (let beat = firstBeat; beat <= lastBeat; beat += stride) {
        done++;
        if (progress && done % 16 === 0) progress(done / total);
        const expected = reference + tl.secondsAt(beat);
        if (expected - rangeMs / 1000 < 0 || expected + rangeMs / 1000 >= duration) continue;
        const values = read(expected, rangeMs);
        let peak = 0;
        for (let row = 0; row < bins; row++) peak = Math.max(peak, values[row]);
        globalPeak = Math.max(globalPeak, peak);
        peaks.push(peak);
        columns.push({ beat, values });
      }
      columns.forEach((c, i) => { const scale = peaks[i] > Math.max(1e-7, globalPeak * 0.02) ? peaks[i] : 0; for (let r = 0; r < bins; r++) c.values[r] = scale ? c.values[r] / scale : 0; });

      function estimate(group) {
        const profile = new Float64Array(bins), active = group.filter(c => c.values.some(v => v > 0));
        for (const c of active) for (let i = 0; i < bins; i++) profile[i] += c.values[i];
        const maxScore = profile.reduce((a, b) => Math.max(a, b), 0);
        const rank = s => Math.round(s / Math.max(maxScore, 1e-12) * 1e6);
        const ranked = Array.from(profile, (score, row) => ({ score, row }))
          .filter(p => p.score > 0 && p.row > 0 && p.row < bins - 1 && p.score >= profile[p.row - 1] && p.score >= profile[p.row + 1])
          .sort((a, b) => rank(b.score) - rank(a.score) || Math.abs(rangeMs - a.row) - Math.abs(rangeMs - b.row));
        const selected = [];
        if (active.length >= 4) for (const p of ranked) {
          if (selected.some(s => Math.abs(s.bias - (rangeMs - p.row)) < 8)) continue;
          const l = profile[p.row - 1], r = profile[p.row + 1], den = l - 2 * p.score + r;
          const shift = den ? Math.max(-0.5, Math.min(0.5, 0.5 * (l - r) / den)) : 0;
          selected.push({ bias: rangeMs - p.row - shift, score: p.score });
          if (selected.length === 3) break;
        }
        const bias = selected.length ? selected[0].bias : null;
        let aligned = 0;
        if (bias !== null) for (const c of active) {
          let maximum = 0, nearby = 0;
          c.values.forEach((v, i) => { maximum = Math.max(maximum, v); if (Math.abs(rangeMs - i - bias) <= 3) nearby = Math.max(nearby, v); });
          if (nearby >= maximum * 0.95) aligned++;
        }
        return { selected, bias, agreement: group.length ? aligned / group.length : 0 };
      }

      const overall = estimate(columns);
      result.biasMs = overall.bias;
      result.agreement = overall.agreement;
      result.beats = columns.length;
      result.candidates = overall.selected.map(p => ({ offsetSamples: offsetSamples - p.bias * rate / 1000, score: Math.min(1, p.score / overall.selected[0].score) }));
      Object.assign(result, { columns, rangeMs, referenceOffsetSamples: offsetSamples, sampleRate: rate });
      const b = tl.boundaries;
      for (let i = 0; i < b.length; i++) {
        const group = columns.filter(c => c.beat >= b[i].beat && (i + 1 === b.length || c.beat < b[i + 1].beat));
        const e = group.length ? estimate(group) : { bias: null, agreement: 0 };
        result.segments.push({ startBeat: b[i].beat, bpm: b[i].bpm, biasMs: e.bias, agreement: e.agreement, beats: group.length });
      }
      return result;
    }

    function estimateOffset(bpm, changes, rangeMs, progress) {
      const tl = makeTimeline(bpm, changes);
      const coarse = tl.boundaries.length > 1 ? analyzeOffsetTimeline(tl) : analyzeOffsetPhase(bpm);
      if (!coarse.length) return { coarse, spectral: null };
      return { coarse, spectral: analyzeChartOffset(bpm, changes, coarse[0].offsetSamples, rangeMs, progress) };
    }
    return { setData, makeTimeline, analyzeBpm, analyzeOffsetPhase, analyzeOffsetTimeline, analyzeChartOffset, estimateOffset };
  }

  // ---- 音源ヘッダから本来の標本化周波数を読む ----
  // decodeAudioData は AudioContext のレートへ変換してしまうため、先にファイルの値を読んでおく。
  // 戻り値は { sampleRate, channels, format }。読めない形式なら null。

  function readAudioInfo(bytes) {
    if (bytes.byteLength < 16) return null;
    const v = new DataView(bytes);
    const ascii = (o, n) => { let s = ''; for (let i = 0; i < n; i++) s += String.fromCharCode(v.getUint8(o + i)); return s; };
    try {
      if (ascii(0, 4) === 'RIFF' && ascii(8, 4) === 'WAVE') {
        let o = 12;
        while (o + 8 <= v.byteLength) { const id = ascii(o, 4), size = v.getUint32(o + 4, true); if (id === 'fmt ' && o + 16 <= v.byteLength) return { channels: v.getUint16(o + 10, true), sampleRate: v.getUint32(o + 12, true), format: 'WAV' }; o += 8 + size + (size % 2); }
        return null;
      }
      if (ascii(0, 4) === 'fLaC') { const p = v.getUint32(18); return { sampleRate: p >>> 12, channels: ((p >>> 9) & 7) + 1, format: 'FLAC' }; }
      if (ascii(0, 4) === 'OggS') {
        const body = 27 + v.getUint8(26);
        if (ascii(body + 1, 6) === 'vorbis' && v.getUint8(body) === 1) return { channels: v.getUint8(body + 11), sampleRate: v.getUint32(body + 12, true), format: 'OGG Vorbis' };
        if (ascii(body, 8) === 'OpusHead') { const orig = v.getUint32(body + 12, true); return { channels: v.getUint8(body + 9), sampleRate: orig > 0 ? orig : 48000, format: 'OGG Opus' }; }
        return null;
      }
      if (ascii(4, 4) === 'ftyp') {
        const limit = Math.min(v.byteLength - 32, 512 * 1024);
        for (let i = 8; i < limit; i++) if (ascii(i, 4) === 'mp4a') return { channels: v.getUint16(i + 20), sampleRate: v.getUint32(i + 28) >>> 16, format: 'MP4 / AAC' };
        return null;
      }
      const RATES = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] };
      let start = 0;
      if (ascii(0, 3) === 'ID3') start = 10 + ((v.getUint8(6) << 21) | (v.getUint8(7) << 14) | (v.getUint8(8) << 7) | v.getUint8(9));
      const limit = Math.min(v.byteLength - 4, start + 256 * 1024);
      for (let i = start; i < limit; i++) {
        if (v.getUint8(i) !== 0xff || (v.getUint8(i + 1) & 0xe0) !== 0xe0) continue;
        const rates = RATES[(v.getUint8(i + 1) >> 3) & 3], idx = (v.getUint8(i + 2) >> 2) & 3;
        if (!rates || idx === 3) continue;
        return { sampleRate: rates[idx], channels: ((v.getUint8(i + 3) >> 6) & 3) === 3 ? 1 : 2, format: 'MP3' };
      }
    } catch { return null; }
    return null;
  }

  // ---- 音源ファイルを解析できる形にする（ブラウザ専用） ----
  // 元の標本化周波数のまま展開するので、サンプル数が元のファイルとそろう。
  // 標本化周波数を読めなかったときは 44100Hz で展開し、info は null になる。
  async function decodeAudio(bytes) {
    const info = readAudioInfo(bytes);
    const rate = info && info.sampleRate >= 3000 && info.sampleRate <= 768000 ? info.sampleRate : 44100;
    const buffer = await new OfflineAudioContext(1, 1, rate).decodeAudioData(bytes.slice(0));
    const channels = Array.from({ length: buffer.numberOfChannels }, (_, c) => buffer.getChannelData(c));
    return { channels, sampleRate: buffer.sampleRate, length: buffer.length, info, buffer };
  }

  // ---- Worker で動く解析器（ブラウザ専用） ----
  // createAnalyzer() と同じ関数を Promise で返す。画面を止めずに解析できる。
  // Worker が使えない・途中で落ちたときは、メインスレッドで続ける。
  function workerMain(analyzer) {
    self.onmessage = e => {
      const m = e.data;
      try {
        if (m.cmd === 'load') { analyzer.setData(m.channels, m.sampleRate); self.postMessage({ id: m.id, result: true }); }
        else if (m.cmd === 'bpm') self.postMessage({ id: m.id, result: analyzer.analyzeBpm() });
        else if (m.cmd === 'offset') self.postMessage({ id: m.id, result: analyzer.estimateOffset(m.bpm, m.changes, m.rangeMs, p => self.postMessage({ id: m.id, progress: p })) });
      } catch (err) { self.postMessage({ id: m.id, error: String(err && err.message || err) }); }
    };
  }
  function createWorkerAnalyzer() {
    const pending = new Map();
    let worker = null, local = null, loaded = null, reqId = 0;

    function runLocal(m, onProgress) {
      if (!local) { local = createAnalyzer(); if (loaded) local.setData(loaded.channels, loaded.sampleRate); }
      if (m.cmd === 'load') { local.setData(m.channels, m.sampleRate); return true; }
      if (m.cmd === 'bpm') return local.analyzeBpm();
      return local.estimateOffset(m.bpm, m.changes, m.rangeMs, onProgress);
    }
    // 画面が「解析中」を描けるよう、少し待ってから動かす
    function callLocal(m, onProgress) {
      return new Promise((resolve, reject) => setTimeout(() => {
        try { resolve(runLocal(m, onProgress)); } catch (err) { reject(err); }
      }, 30));
    }
    function fallBack() {
      if (worker) worker.terminate();
      worker = null;
      for (const [id, p] of pending) { pending.delete(id); callLocal(p.message, p.onProgress).then(p.resolve, p.reject); }
    }
    try {
      const source = "'use strict';\nconst createAnalyzer = " + createAnalyzer + ';\n(' + workerMain + ')(createAnalyzer());';
      worker = new Worker(URL.createObjectURL(new Blob([source], { type: 'text/javascript' })));
      worker.onmessage = e => {
        const m = e.data, p = pending.get(m.id);
        if (!p) return;
        if ('progress' in m) { if (p.onProgress) p.onProgress(m.progress); return; }
        pending.delete(m.id);
        if (m.error) p.reject(new Error(m.error)); else p.resolve(m.result);
      };
      worker.onerror = fallBack;
    } catch { worker = null; }

    function call(message, onProgress) {
      if (message.cmd === 'load') loaded = { channels: message.channels, sampleRate: message.sampleRate };
      if (!worker) return callLocal(message, onProgress);
      return new Promise((resolve, reject) => {
        const id = ++reqId;
        pending.set(id, { resolve, reject, onProgress, message });
        worker.postMessage({ id, ...message });
      });
    }
    return {
      setData: (channels, sampleRate) => call({ cmd: 'load', channels, sampleRate }),
      analyzeBpm: () => call({ cmd: 'bpm' }),
      estimateOffset: (bpm, changes, rangeMs = 50, onProgress) => call({ cmd: 'offset', bpm, changes, rangeMs }, onProgress),
      terminate: () => { if (worker) worker.terminate(); worker = null; },
    };
  }

  // テンポ表は音源を使わないので、解析器を作らずに使えるよう出しておく
  const { makeTimeline } = createAnalyzer();
  return { createAnalyzer, createWorkerAnalyzer, readAudioInfo, decodeAudio, makeTimeline };
});

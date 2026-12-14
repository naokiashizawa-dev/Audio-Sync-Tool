// テスト用の合成音源（決まった乱数で毎回同じ波形）
function rng(seed) { return () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296); }
function clickTrack({ rate = 44100, seconds = 30, offsetSec = 0.3, bpm = 120, changes = [], seed = 1 }) {
  const n = Math.floor(rate * seconds), ch = new Float32Array(n), r = rng(seed);
  for (let i = 0; i < n; i++) ch[i] = (r() - 0.5) * 0.01;
  const seg = [{ beat: 0, bpm, sec: 0 }];
  for (const c of changes) { const p = seg[seg.length - 1]; seg.push({ beat: c.beat, bpm: c.bpm, sec: p.sec + (c.beat - p.beat) * 60 / p.bpm }); }
  for (let k = 0; ; k++) {
    let s = seg[0]; for (const x of seg) if (x.beat <= k) s = x;
    const t = offsetSec + s.sec + (k - s.beat) * 60 / s.bpm;
    if (t * rate + rate * 0.05 >= n) break;
    const start = Math.round(t * rate), amp = k % 4 === 0 ? 0.9 : 0.6;
    for (let i = 0; i < rate * 0.04; i++) ch[start + i] += amp * Math.exp(-i / (rate * 0.006)) * Math.sin(2 * Math.PI * 1500 * i / rate) + amp * 0.3 * (r() - 0.5) * Math.exp(-i / (rate * 0.003));
  }
  return [ch, ch.map(v => v * 0.8)];
}
module.exports = { clickTrack };

# Audio Sync Tool

音楽ゲームの譜面制作で、楽曲の BPM と拍0の位置（オフセット）を音源から推定するツールです。`index.html` と解析部の `audio-sync.js` の2ファイルで動き、インストールは要りません。解析はブラウザの中だけで行うので、音源はどこにも送られません。

## 使い方

1. `index.html` をブラウザで開きます。
2. 音源ファイルをページにドラッグするか、枠をクリックしてファイルを選びます（WAV・OGG・MP3・FLAC・M4A など、ブラウザが再生できる形式）。
3. BPM の候補が出て、一番上の候補でオフセットまで自動で推定します。別の候補を押すか BPM を入力すれば、そのテンポで推定し直します。
4. 途中でテンポが変わる曲は、「BPM変化」の表に、変わる拍の位置（拍0から数える）とそこからのBPMを入れて、「この設定でオフセットを推定」を押します。波形を再生して止め、「再生位置の拍で足す」を押すと、その位置の拍で行を足せます。
5. オフセットは秒・サンプル数・ミリ秒で出ます。それぞれ直接書き換えることもできます。推定結果のスペクトログラム（各拍の鳴り始めがどれだけずれているかの図）も出るので、拍がそろっているかを目で確かめられます。BPM変化があるときは、区間ごとのずれも出ます。
6. 推定で分かるのは拍の位置までです。波形の太い線（小節の頭）が曲の1拍目に重なるように、「−1拍」「−0.5拍」「+0.5拍」「+1拍」でずらしてください。クリック音つきで再生して確かめられます。

サンプル数は、音源ファイルに書かれている標本化周波数で数えます。ブラウザの出力デバイスの周波数には変換しません。

## しくみ

- BPM：5ms ごとの音量の増え方を、候補テンポの1拍の長さで区切って重ね合わせます。鳴り始めが拍の中の同じ位置に最もよく集まるテンポを選びます（[ArrowVortex](https://arrowvortex.ddrnl.com/) と同じ考え方）。
- オフセット：同じ重ね合わせで拍の位置を大まかに決めたあと、各拍の前後 ±50ms を 1ms 刻みで短時間 FFT します。周波数成分が立ち上がる位置を全拍で比べて、1ms 未満まで補正します。BPM変化があるときは、入力したテンポで引いた拍の線に、鳴り始めが最もよく重なる拍0の位置を探してから補正します（[nine-or-null](https://github.com/telperion/nine-or-null) と同じ流れを独自に実装）。

FFT の使い方や窓関数の選び方は、ページ後半で動く図を使って説明しています。

## ほかのアプリに組み込む

解析部は `audio-sync.js` 1ファイルにまとめてあり、画面（DOM）には触りません。このファイルをコピーすれば、ほかの Web アプリや Node.js からも使えます。

```html
<script src="audio-sync.js"></script>
<script>
  const analyzer = AudioSync.createWorkerAnalyzer();   // 解析を Worker で動かす

  async function analyze(file) {
    const { channels, sampleRate } = await AudioSync.decodeAudio(await file.arrayBuffer());
    await analyzer.setData(channels, sampleRate);
    const [best] = await analyzer.analyzeBpm();         // 例：{ bpm: 120, score: 1 }
    const result = await analyzer.estimateOffset(best.bpm, [], 50, p => console.log(p));
    const offset = result.spectral && result.spectral.candidates.length
      ? result.spectral.candidates[0].offsetSamples     // 細かく補正した拍0の位置
      : result.coarse[0] && result.coarse[0].offsetSamples;  // 補正できなかったときの大まかな位置
    console.log(best.bpm, offset / sampleRate, '秒');
  }
</script>
```

Node.js では `const AudioSync = require('./audio-sync.js')` で読み込みます。音源の展開（`decodeAudio`）と Worker はブラウザ専用です。Node.js では、各チャンネルを `Float32Array` にした配列を `createAnalyzer()` に渡します。

| 関数 | 内容 |
|---|---|
| `createAnalyzer()` | 解析器を作ります。音源を1つ持ち、結果をその場で返します。 |
| `createWorkerAnalyzer()` | Worker で動く解析器を作ります。関数は `createAnalyzer()` と同じで、結果を Promise で返します。Worker が使えない環境では、メインスレッドで動きます。 |
| `decodeAudio(arrayBuffer)` | 音源ファイルを、ファイルに書かれた標本化周波数のまま展開します。戻り値は `{ channels, sampleRate, length, info, buffer }` です。 |
| `readAudioInfo(arrayBuffer)` | WAV・FLAC・OGG・MP4・MP3 のヘッダから `{ sampleRate, channels, format }` を読みます。読めないときは `null` です。 |
| `makeTimeline(bpm, changes)` | テンポ表を作ります。`secondsAt(拍)` と `beatAt(秒)` で、拍と秒を行き来できます。 |

解析器の関数は次の3つです。

- `setData(channels, sampleRate)`：音源を渡します。`channels` は各チャンネルの `Float32Array` の配列です。
- `analyzeBpm()`：BPM の候補を、よく合う順に `{ bpm, score }` の配列で返します。拍がはっきりしない音源では空の配列です。
- `estimateOffset(bpm, changes, rangeMs, onProgress)`：拍0の位置を推定します。`changes` は BPM 変化の配列で、`{ beat: 拍0から数えた位置, bpm }` の形です。BPM が一定なら空の配列を渡します。`rangeMs` は各拍の前後を何 ms まで調べるかで、普段は 50 です。戻り値の `coarse` は大まかな位置の候補、`spectral` は細かく補正した結果です。`spectral` には、候補（`candidates`）、一致度（`agreement`）、区間ごとのずれ（`segments`）、スペクトログラムの値（`columns`）が入ります。位置はどれも先頭からのサンプル数です。

テストは Node.js で `node --test "test/*.test.js"` を実行します。合成したクリック音で、BPM と拍0の位置を確かめます。

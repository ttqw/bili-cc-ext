/* vad.js — 轻量语音活动检测(VAD) + 智能分段，用于长视频转录提速
 *
 * 核心策略：在把音频送进 Whisper 之前，先用能量(RMS)做一层廉价预过滤，
 *   1) 检测"语音段"（剔除静音/近静音、无意义的杂声低能段）；
 *   2) 只把语音区间切成处理块送模型 —— 处理时长 ≈ 实际语音时长，而非视频总时长；
 *   3) 段级门控：某段语音占比过低（≈纯静音）直接跳过模型推理，既不浪费算力，
 *      也避免 Whisper 在静音段产生 "((((("、"啊啊啊" 之类的静音幻觉乱码。
 *
 * 非中文语言片段：本模块不内置语言识别模型（需额外轻量 LID）。
 *   现有方案已通过 aiParams.language="zh" 强制中文，避免 Whisper 切语言产生乱码；
 *   残留非中文由 lexicon.js 的 isGibberish/isHallucination 后处理拦截。
 *   （真实"预跳过非中文"可在此接入 Silero VAD 附属 LID 或 Whisper 首帧语言 logits。）
 *
 * 纯函数实现：输入 16k 单声道 PCM(Float32Array)。
 *   浏览器(offscreen)：挂全局 LC_VAD；Node(module.exports)：用于单元测试。
 */
(function (root, factory) {
  if (typeof module !== "undefined" && module.exports) module.exports = factory();
  else root.LC_VAD = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  /* 帧级 RMS 能量（逐帧均方根） */
  function frameRms(f32, frameLen) {
    const n = Math.floor(f32.length / frameLen);
    const out = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      let s = 0;
      const b = i * frameLen;
      for (let j = 0; j < frameLen; j++) { const v = f32[b + j]; s += v * v; }
      out[i] = Math.sqrt(s / frameLen);
    }
    return out;
  }

  /* 分位数（升序取第 p 分位，p∈[0,1]） */
  function percentile(arr, p) {
    if (!arr.length) return 0;
    const a = Array.prototype.slice.call(arr).sort((x, y) => x - y);
    const idx = Math.min(a.length - 1, Math.max(0, Math.floor(p * a.length)));
    return a[idx];
  }

  /* 检测语音段。返回 [{start, end}]（秒，相对整段音频起点）。
   * opts:
   *   frameMs        帧长(ms)，默认 20 → 16k 下帧样本 320
   *   silenceThreshold 绝对能量下限，低于此必判静音，默认 0.0015（防纯静音误判）
   *   noiseMul       本底噪声(10分位)的倍数，默认 3
   *   medianMul      整体中位数能量的倍数，默认 0.15
   *   mergeGapMs     相邻语音段合并间隙(ms)，默认 400（短停顿视为同一句）
   *   minSpeechSec   最小语音段时长(s)，默认 0.5（去掉瞬间爆音/点击）
   */
  function detectSpeech(f32, sampleRate, opts) {
    opts = opts || {};
    if (!f32 || f32.length < 1 || !(sampleRate > 0)) return [];
    const frameMs = opts.frameMs || 20;
    const frameLen = Math.max(1, Math.floor(sampleRate * frameMs / 1000));
    const rms = frameRms(f32, frameLen);
    if (!rms.length) return [];
    const noiseFloor = percentile(rms, 0.10);   // 本底噪声（最安静 10% 帧的能量）
    const median = percentile(rms, 0.50);
    /* 自适应阈值：取"绝对下限 / 本底噪声倍数 / 中位数倍数"三者最大，
       对"整体很轻的语音"也能自适应提升灵敏度，不会把轻声人声全当静音。 */
    const threshold = Math.max(
      opts.silenceThreshold || 0.0015,
      noiseFloor * (opts.noiseMul || 3),
      median * (opts.medianMul || 0.15)
    );
    const isSpeech = new Uint8Array(rms.length);
    for (let i = 0; i < rms.length; i++) isSpeech[i] = rms[i] > threshold ? 1 : 0;
    /* 原始连续区间 */
    const raw = [];
    let s = -1;
    for (let i = 0; i < isSpeech.length; i++) {
      if (isSpeech[i] && s < 0) s = i;
      if (!isSpeech[i] && s >= 0) { raw.push([s, i]); s = -1; }
    }
    if (s >= 0) raw.push([s, isSpeech.length]);
    /* 合并短间隙（相邻语音段间隔 ≤ mergeGapMs 视为同一句） */
    const mergeFrames = Math.ceil((opts.mergeGapMs || 400) / frameMs);
    const merged = [];
    for (const seg of raw) {
      if (merged.length && (seg[0] - merged[merged.length - 1][1]) <= mergeFrames) {
        merged[merged.length - 1][1] = seg[1];
      } else merged.push(seg.slice());
    }
    const fsec = frameMs / 1000;
    let segs = merged.map(function (x) { return { start: x[0] * fsec, end: x[1] * fsec }; });
    const minSec = opts.minSpeechSec || 0.5;
    segs = segs.filter(function (x) { return (x.end - x.start) >= minSec; });
    return segs;
  }

  /* 把语音段切成 ≤ maxChunkSec 的处理块（避免单段过长卡死；约束：远小于视频总长）。
   * 返回 [{start, end, durationSec}]（绝对时间）。静音间隔已被自然剔除。
   * R280：同一语音段内「末块短于 maxChunkSec」时并入前一块——对齐固定分段路径的 R237
   * （末段并入防补零幻觉）：短尾块独立送模型会被补零成整窗 → 静音段产出多余/错位字幕。
   * 只并同一语音段内的相邻块（中间无静音间隙，并入无损）；跨语音段不并
   * （中间是静音，并入会把静音带回模型，破坏 VAD 跳过静音的意义）。
   * ⚠️ R287 修复：并入后总长【不得超过 maxChunkSec】——否则块 > chunk_length_s 时
   * 模型 pad 成 2+ 窗一次前向，onnxruntime-web 多线程长输入死锁（R283 实证）。
   * 实证：80s/chunk20 → [20,20,20,20] 末段并入成 [20,20,40] → 40s 块死锁，
   * 日志显示「第 1/3 段」后第 3 段 138s+ 卡死。并入超窗 → 放弃并入，末块独立
   * （末块独立仍 ≤ maxChunkSec，不超窗不死锁，仅少量补零，可接受）。 */
  function buildPlan(speechSegs, opts) {
    opts = opts || {};
    const maxChunkSec = opts.maxChunkSec || 120;
    const plan = [];
    for (const seg of speechSegs) {
      const blocks = [];
      let t = seg.start;
      while (t < seg.end - 1e-3) {
        const e = Math.min(t + maxChunkSec, seg.end);
        blocks.push({ start: t, end: e, durationSec: e - t });
        t = e;
      }
      if (blocks.length >= 2 && blocks[blocks.length - 1].durationSec < maxChunkSec) {
        const last = blocks[blocks.length - 1];
        const prev = blocks[blocks.length - 2];
        /* 并入前提：前块 + 末块 ≤ maxChunkSec（不超窗）。超窗则放弃并入，末块独立。 */
        if (prev.durationSec + last.durationSec <= maxChunkSec + 1e-3) {
          blocks.pop();
          prev.end = last.end;
          prev.durationSec = prev.end - prev.start;
        }
      }
      for (const b of blocks) plan.push(b);
    }
    return plan;
  }

  /* 计算 [s,e] 区间内语音占比（0~1），用于段级门控 */
  function speechFraction(speechSegs, s, e) {
    if (!speechSegs || !speechSegs.length || !(e > s)) return 0;
    let sp = 0;
    for (const seg of speechSegs) {
      const a = Math.max(seg.start, s), b = Math.min(seg.end, e);
      if (b > a) sp += (b - a);
    }
    return sp / (e - s);
  }

  /* 段级门控决策：该段语音占比 < minFrac → 无实质语音，跳过模型推理 */
  function shouldSkipSegment(speechSegs, s, e, minFrac) {
    minFrac = (minFrac == null) ? 0.2 : minFrac;
    return speechFraction(speechSegs, s, e) < minFrac;
  }

  /* 语音总时长（用于"处理时长 ≈ 实际语音时长"的展示与覆盖度判定） */
  function speechDuration(speechSegs) {
    let t = 0;
    for (const seg of speechSegs) t += (seg.end - seg.start);
    return t;
  }

  return {
    frameRms: frameRms,
    percentile: percentile,
    detectSpeech: detectSpeech,
    buildPlan: buildPlan,
    speechFraction: speechFraction,
    shouldSkipSegment: shouldSkipSegment,
    speechDuration: speechDuration
  };
});

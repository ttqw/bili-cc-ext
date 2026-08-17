/*
 * LiveCaption · AudioWorklet 采集处理器
 *
 * 跑在音频渲染线程，不占主线程。
 * 每 2048 帧（16kHz 下 =128ms）打包一次回传，降低 postMessage 频率。
 */
class LCCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buf = new Float32Array(2048);
    this.n = 0;
  }

  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (!ch) return true;
    for (let i = 0; i < ch.length; i++) {
      this.buf[this.n++] = ch[i];
      if (this.n === this.buf.length) {
        const out = this.buf.slice(0);
        this.port.postMessage(out, [out.buffer]);
        this.n = 0;
      }
    }
    return true;
  }
}

registerProcessor("lc-capture", LCCapture);

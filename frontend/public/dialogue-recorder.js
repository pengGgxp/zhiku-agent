// 直接采集麦克风单声道 PCM，按约十分之一秒一块交给录音页。
class DialogueRecorder extends AudioWorkletProcessor {
  buffer = new Int16Array(4096);
  offset = 0;
  process(inputs) {
    const channel = inputs[0]?.[0];
    if (!channel) return true;
    for (const value of channel) {
      this.buffer[this.offset++] = Math.round(Math.max(-1, Math.min(1, value)) * 32767);
      if (this.offset === this.buffer.length) {
        this.port.postMessage(this.buffer);
        this.offset = 0;
      }
    }
    return true;
  }
}
registerProcessor("dialogue-recorder", DialogueRecorder);

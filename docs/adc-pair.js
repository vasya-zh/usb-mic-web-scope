class AdcPair extends AudioWorkletProcessor {
  constructor() {
    super();
    const length = Math.round(sampleRate / 10) * 5;
    this.channels = [new Float32Array(length), new Float32Array(length)];
    this.length = length;
    this.offset = 0;
  }

  process([input]) {
    if (!input.length) return true;
    if (input.length !== 2) {
      this.port.postMessage({ channelCount: input.length });
      return false;
    }

    const count = Math.min(input[0].length, this.length - this.offset);
    for (let channel = 0; channel < 2; channel++) {
      this.channels[channel].set(input[channel].subarray(0, count), this.offset);
    }
    this.offset += count;
    if (this.offset < this.length) return true;
    this.port.postMessage({ channels: this.channels }, this.channels.map((channel) => channel.buffer));
    return false;
  }
}

registerProcessor("adc-pair", AdcPair);

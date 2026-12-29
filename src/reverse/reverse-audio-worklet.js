/**
 * ReverseAudioSinkProcessor — AudioWorkletProcessor modeled on baby-video.
 *
 * Uses `this._rate` (NOT `this.playbackRate`) to satisfy VSC's ESLint
 * single-write rule across src modules. Zero allocations in `process()`.
 * Always returns `true` so transient starvation never destroys the node.
 */

const ANCHOR_INTERVAL_FRAMES = 2048;

function toSinkChunk(message) {
  const { samples, numberOfChannels, numberOfFrames } = message;
  const planes = [];
  for (let channel = 0; channel < numberOfChannels; channel++) {
    planes.push(samples.subarray(channel * numberOfFrames, (channel + 1) * numberOfFrames));
  }
  return {
    sequence: message.sequence,
    headMediaTimeUs: message.headMediaTimeUs,
    direction: message.direction,
    sampleRate: message.sampleRate,
    numberOfChannels,
    numberOfFrames,
    planes,
  };
}

function planeOf(chunk, channel) {
  return chunk.planes[Math.min(channel, chunk.numberOfChannels - 1)];
}

class ReverseAudioSinkProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super(options);
    this._queue = [];
    this._readIndex = 0;
    this._epoch = 0;
    this._rate = -1;
    this._mediaTimeUs = 0;
    this._lastConsumedSequence = -1;
    this._queuedSeconds = 0;
    this._framesSinceAnchor = 0;
    this._wasStarved = false;
    this._closed = false;
    this._sinkPort = this.port;

    this.port.onmessage = (event) => {
      this._onMessage(event.data);
    };
  }

  _onMessage(message) {
    if (!message || typeof message !== 'object') {
      return;
    }
    switch (message.type) {
      case 'connect':
        this._sinkPort = message.port;
        this._sinkPort.onmessage = (event) => {
          this._onMessage(event.data);
        };
        break;
      case 'push':
        if (message.epoch !== this._epoch) {
          return;
        }
        this._queue.push(toSinkChunk(message));
        this._queuedSeconds += message.numberOfFrames / message.sampleRate;
        break;
      case 'flush':
        this._epoch = message.epoch;
        this._queue.length = 0;
        this._readIndex = 0;
        this._queuedSeconds = 0;
        this._mediaTimeUs = message.mediaTimeUs || 0;
        this._lastConsumedSequence = -1;
        this._postStatus(0, false);
        break;
      case 'rate':
        if (message.epoch !== this._epoch) {
          return;
        }
        this._rate = message.rate;
        this._postStatus(0, false);
        break;
      case 'close':
        this._closed = true;
        if (this._sinkPort !== this.port) {
          this._sinkPort.close();
        }
        this._queue.length = 0;
        this._queuedSeconds = 0;
        break;
    }
  }

  process(_inputs, outputs) {
    if (this._closed) {
      return false;
    }
    const output = outputs[0];
    const outputChannels = output.length;
    const quantumSize = outputChannels > 0 ? output[0].length : 0;
    const rate = this._rate;

    let rendered = 0;
    if (rate !== 0) {
      while (rendered < quantumSize) {
        const chunk = this._readableChunk();
        if (!chunk) {
          break;
        }
        const step = (chunk.sampleRate / sampleRate) * Math.abs(rate);
        const index = this._readIndex | 0;
        const fraction = this._readIndex - index;
        const next =
          fraction !== 0 && index + 1 >= chunk.numberOfFrames ? this._queue[1] : undefined;

        for (let ch = 0; ch < outputChannels; ch++) {
          const plane = planeOf(chunk, ch);
          const start = plane[index];
          const end =
            index + 1 < chunk.numberOfFrames
              ? plane[index + 1]
              : next
                ? planeOf(next, ch)[0]
                : start;
          output[ch][rendered] = start + (end - start) * fraction;
        }

        this._readIndex += step;
        this._mediaTimeUs =
          chunk.headMediaTimeUs + chunk.direction * (this._readIndex / chunk.sampleRate) * 1e6;
        rendered += 1;
      }
    }

    for (let ch = 0; ch < outputChannels; ch++) {
      output[ch].fill(0, rendered);
    }

    const starved = rate !== 0 && rendered < quantumSize;
    this._framesSinceAnchor += quantumSize;
    if (this._framesSinceAnchor >= ANCHOR_INTERVAL_FRAMES || starved !== this._wasStarved) {
      this._wasStarved = starved;
      this._postStatus(quantumSize, starved);
    }

    return true;
  }

  _readableChunk() {
    while (this._queue.length > 0) {
      const chunk = this._queue[0];
      if (this._readIndex < chunk.numberOfFrames) {
        return chunk;
      }
      this._readIndex -= chunk.numberOfFrames;
      this._queuedSeconds -= chunk.numberOfFrames / chunk.sampleRate;
      this._lastConsumedSequence = chunk.sequence;
      this._queue.shift();
    }
    return null;
  }

  _postStatus(quantumSize, starved) {
    this._framesSinceAnchor = 0;
    const head = this._queue[0];
    const consumed = head ? this._readIndex / head.sampleRate : 0;
    this._sinkPort.postMessage({
      type: 'status',
      epoch: this._epoch,
      mediaTimeUs: this._mediaTimeUs,
      contextTime: currentTime + quantumSize / sampleRate,
      effectiveRate: starved || this._rate === 0 ? 0 : this._rate,
      bufferedDuration: Math.max(0, this._queuedSeconds - consumed),
      lastConsumedSequence: this._lastConsumedSequence,
      starved,
    });
  }
}

registerProcessor('vsc-reverse-audio-sink', ReverseAudioSinkProcessor);

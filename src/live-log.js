import { StringDecoder } from 'node:string_decoder';

/**
 * A bounded, incrementally-readable log used for active runs. The final run
 * record still comes from runner.js; this buffer exists so clients can read
 * partial output while the command is still alive.
 */
export class LiveLog {
  constructor(maxBytes = 64 * 1024) {
    this.maxBytes = maxBytes;
    this.text = '';
    this.bytes = 0;
    this.truncated = false;
    this.decoder = new StringDecoder('utf8');
  }

  push(chunk) {
    if (this.truncated) return { chunk: '', truncatedNow: false };

    const text = this.decoder.write(chunk);
    if (!text) return { chunk: '', truncatedNow: false };

    const encoded = Buffer.from(text, 'utf8');
    const remaining = this.maxBytes - this.bytes;

    if (encoded.length <= remaining) {
      this.text += text;
      this.bytes += encoded.length;
      return { chunk: text, truncatedNow: false };
    }

    // Cut on a complete UTF-8 code point when the output limit is reached.
    let cut = Math.max(0, remaining);
    while (cut > 0 && (encoded[cut] & 0xc0) === 0x80) cut -= 1;
    const accepted = encoded.subarray(0, cut).toString('utf8');
    this.text += accepted;
    this.bytes += cut;
    this.truncated = true;
    return { chunk: accepted, truncatedNow: true };
  }

  snapshot() {
    return this.truncated ? `${this.text}\n[输出已截断]` : this.text;
  }
}

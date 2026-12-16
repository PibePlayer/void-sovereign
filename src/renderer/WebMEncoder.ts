import { ArrayBufferTarget, Muxer } from 'webm-muxer';

export interface UltraVideoEncodeOptions {
  width: number;
  height: number;
  fps: number;
  bitrate?: number;
}

/**
 * Deterministic WebCodecs VP9/VP8 video encoder backed by webm-muxer.
 * Guarantees exact per-frame timestamps and zero dropped frames regardless of render time per frame.
 */
export class DeterministicWebMEncoder {
  private readonly width: number;
  private readonly height: number;
  private readonly fps: number;
  private readonly bitrate: number;

  private muxer: Muxer<ArrayBufferTarget> | null = null;
  private encoder: VideoEncoder | null = null;
  private codecName: 'V_VP9' | 'V_VP8' = 'V_VP9';
  private frameIndex = 0;
  private encodeError: Error | null = null;

  constructor(options: UltraVideoEncodeOptions) {
    // Ensure even dimensions required by VP9/VP8 encoders
    this.width = options.width - (options.width % 2);
    this.height = options.height - (options.height % 2);
    this.fps = Math.max(15, Math.min(60, Math.round(options.fps)));
    this.bitrate = options.bitrate ?? (this.width >= 2560 ? 22_000_000 : 14_000_000);
  }

  public static isSupported(): boolean {
    return typeof VideoEncoder !== 'undefined' && typeof VideoFrame !== 'undefined';
  }

  public async init(): Promise<void> {
    if (!DeterministicWebMEncoder.isSupported()) {
      throw new Error('WebCodecs VideoEncoder is not available in this runtime.');
    }

    const candidates: Array<{
      muxCodec: 'V_VP9' | 'V_VP8';
      config: VideoEncoderConfig;
    }> = [
      {
        muxCodec: 'V_VP9',
        config: {
          codec: 'vp09.00.41.08',
          width: this.width,
          height: this.height,
          bitrate: this.bitrate,
          framerate: this.fps,
          latencyMode: 'quality',
          hardwareAcceleration: 'no-preference',
        },
      },
      {
        muxCodec: 'V_VP9',
        config: {
          codec: 'vp09.00.41.08',
          width: this.width,
          height: this.height,
          bitrate: this.bitrate,
          framerate: this.fps,
          latencyMode: 'quality',
          hardwareAcceleration: 'prefer-software',
        },
      },
      {
        muxCodec: 'V_VP8',
        config: {
          codec: 'vp8',
          width: this.width,
          height: this.height,
          bitrate: this.bitrate,
          framerate: this.fps,
          latencyMode: 'quality',
        },
      },
    ];

    let chosen: { muxCodec: 'V_VP9' | 'V_VP8'; config: VideoEncoderConfig } | null = null;
    for (const cand of candidates) {
      try {
        const support = await VideoEncoder.isConfigSupported(cand.config);
        if (support.supported) {
          chosen = cand;
          break;
        }
      } catch {
        // Try next codec candidate
      }
    }

    if (!chosen) {
      throw new Error('No supported VP9/VP8 WebCodecs configuration found.');
    }

    this.codecName = chosen.muxCodec;
    const target = new ArrayBufferTarget();
    this.muxer = new Muxer({
      target,
      video: {
        codec: this.codecName,
        width: this.width,
        height: this.height,
        frameRate: this.fps,
      },
      firstTimestampBehavior: 'offset',
    });

    this.encoder = new VideoEncoder({
      output: (chunk, meta) => {
        if (this.muxer) {
          this.muxer.addVideoChunk(chunk, meta);
        }
      },
      error: (err) => {
        this.encodeError = err instanceof Error ? err : new Error(String(err));
      },
    });

    this.encoder.configure(chosen.config);
    this.frameIndex = 0;
  }

  public async addCanvasFrame(canvas: HTMLCanvasElement): Promise<void> {
    if (this.encodeError) throw this.encodeError;
    if (!this.encoder) throw new Error('Encoder not initialized');

    const timestamp = Math.round((this.frameIndex * 1_000_000) / this.fps);
    const duration = Math.round(1_000_000 / this.fps);
    const frame = new VideoFrame(canvas, { timestamp, duration });

    const keyFrame = this.frameIndex % (this.fps * 2) === 0;
    try {
      this.encoder.encode(frame, { keyFrame });
    } finally {
      frame.close();
    }
    this.frameIndex++;

    // Backpressure to prevent GPU VRAM exhaustion during long high-res renders
    while (this.encoder.encodeQueueSize > 8) {
      if (this.encodeError) throw this.encodeError;
      await new Promise((r) => setTimeout(r, 4));
    }
  }

  public async finalize(): Promise<Blob> {
    if (this.encodeError) throw this.encodeError;
    if (!this.encoder || !this.muxer) {
      throw new Error('Encoder not initialized');
    }

    await this.encoder.flush();
    this.encoder.close();
    this.encoder = null;

    this.muxer.finalize();
    const { buffer } = this.muxer.target;
    this.muxer = null;
    return new Blob([buffer], { type: 'video/webm' });
  }

  public abort(): void {
    try {
      if (this.encoder && this.encoder.state !== 'closed') {
        this.encoder.close();
      }
    } catch {
      // Ignore close error on abort
    }
    this.encoder = null;
    this.muxer = null;
  }
}

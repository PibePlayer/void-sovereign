import type { BattleEvent, WeaponId } from '../core/types';

export type MusicIntensity = 'menu' | 'strategy' | 'battle';

export interface SoundVolumes {
  master: number;
  music: number;
  sfx: number;
  muted: boolean;
}

interface AudioContextConstructor {
  new (): AudioContext;
}

const MAX_ACTIVE_VOICES = 24;

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

export class SoundEngine {
  private ctx: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private musicGain: GainNode | null = null;
  private sfxGain: GainNode | null = null;
  private noiseBuffer: AudioBuffer | null = null;

  private masterVolume = 0.8;
  private musicVolume = 0.45;
  private sfxVolume = 0.85;
  private muted = false;

  private musicPlaying = false;
  private musicIntensity: MusicIntensity = 'menu';
  private musicTimerId: number | null = null;
  private musicStep = 0;

  private activeVoices = 0;
  private lastPlayedMs = new Map<string, number>();

  /**
   * Lazily initialize or resume Web Audio context on first user gesture.
   * Safe in headless browsers, SSR, and environments without audio hardware.
   */
  public unlock(): void {
    this.ensureContext();
  }

  private ensureContext(): AudioContext | null {
    if (typeof window === 'undefined') return null;

    if (!this.ctx) {
      const win = window as unknown as {
        AudioContext?: AudioContextConstructor;
        webkitAudioContext?: AudioContextConstructor;
      };
      const AudioCtor = win.AudioContext ?? win.webkitAudioContext;
      if (!AudioCtor) return null;

      try {
        const ctx = new AudioCtor();
        const compressor = ctx.createDynamicsCompressor();
        compressor.threshold.setValueAtTime(-14, ctx.currentTime);
        compressor.knee.setValueAtTime(18, ctx.currentTime);
        compressor.ratio.setValueAtTime(6, ctx.currentTime);
        compressor.attack.setValueAtTime(0.004, ctx.currentTime);
        compressor.release.setValueAtTime(0.14, ctx.currentTime);

        const masterGain = ctx.createGain();
        const musicGain = ctx.createGain();
        const sfxGain = ctx.createGain();

        musicGain.connect(masterGain);
        sfxGain.connect(masterGain);
        masterGain.connect(compressor);
        compressor.connect(ctx.destination);

        this.ctx = ctx;
        this.masterGain = masterGain;
        this.musicGain = musicGain;
        this.sfxGain = sfxGain;
        this.noiseBuffer = this.createNoiseBuffer(ctx);

        this.syncGainNodes();
      } catch {
        return null;
      }
    }

    if (this.ctx.state === 'suspended') {
      this.ctx.resume().catch(() => {
        // Ignore autoplay rejection until next user gesture
      });
    }

    return this.ctx;
  }

  private createNoiseBuffer(ctx: AudioContext): AudioBuffer {
    const length = Math.floor(ctx.sampleRate * 1.5);
    const buffer = ctx.createBuffer(1, length, ctx.sampleRate);
    const data = buffer.getChannelData(0);
    let b0 = 0;
    let b1 = 0;
    let b2 = 0;
    for (let i = 0; i < length; i++) {
      const white = Math.random() * 2 - 1;
      // Soft pink-tinted noise sounds much richer for space explosions
      b0 = 0.99765 * b0 + white * 0.099046;
      b1 = 0.963 * b1 + white * 0.2965164;
      b2 = 0.57 * b2 + white * 1.0526913;
      data[i] = Math.max(-1, Math.min(1, (b0 + b1 + b2 + white * 0.1848) * 0.22));
    }
    return buffer;
  }

  private syncGainNodes(): void {
    if (!this.ctx || !this.masterGain || !this.musicGain || !this.sfxGain) return;
    const now = this.ctx.currentTime;
    const effectiveMaster = this.muted ? 0 : this.masterVolume;
    this.masterGain.gain.setTargetAtTime(effectiveMaster, now, 0.025);
    this.musicGain.gain.setTargetAtTime(this.musicVolume, now, 0.03);
    this.sfxGain.gain.setTargetAtTime(this.sfxVolume, now, 0.02);
  }

  public setMasterVolume(v: number): void {
    this.masterVolume = clamp01(v);
    this.syncGainNodes();
  }

  public setMusicVolume(v: number): void {
    this.musicVolume = clamp01(v);
    this.syncGainNodes();
  }

  public setSfxVolume(v: number): void {
    this.sfxVolume = clamp01(v);
    this.syncGainNodes();
  }

  public applySettings(settings: {
    masterVolume: number;
    musicVolume: number;
    sfxVolume: number;
  }): void {
    this.masterVolume = clamp01(settings.masterVolume);
    this.musicVolume = clamp01(settings.musicVolume);
    this.sfxVolume = clamp01(settings.sfxVolume);
    this.syncGainNodes();
  }

  public muteAll(): void {
    this.muted = true;
    this.syncGainNodes();
  }

  public unmuteAll(): void {
    this.muted = false;
    this.syncGainNodes();
  }

  public setMuted(muted: boolean): void {
    this.muted = muted;
    this.syncGainNodes();
  }

  public isMuted(): boolean {
    return this.muted;
  }

  public getVolumes(): SoundVolumes {
    return {
      master: this.masterVolume,
      music: this.musicVolume,
      sfx: this.sfxVolume,
      muted: this.muted,
    };
  }

  // ---------------------------------------------------------------------------
  // Atmospheric Space Ambient Synth Soundtrack
  // ---------------------------------------------------------------------------

  public startMusic(intensity?: MusicIntensity): void {
    if (intensity) {
      this.musicIntensity = intensity;
    }
    if (this.musicPlaying) return;

    const ctx = this.ensureContext();
    if (!ctx) return;

    this.musicPlaying = true;
    this.musicStep = 0;
    this.scheduleMusicBeat();

    if (typeof window !== 'undefined') {
      this.musicTimerId = window.setInterval(() => {
        this.scheduleMusicBeat();
      }, 600);
    }
  }

  public stopMusic(): void {
    this.musicPlaying = false;
    if (this.musicTimerId !== null && typeof window !== 'undefined') {
      window.clearInterval(this.musicTimerId);
      this.musicTimerId = null;
    }
  }

  public setMusicIntensity(intensity: MusicIntensity): void {
    this.musicIntensity = intensity;
  }

  private scheduleMusicBeat(): void {
    if (!this.musicPlaying) return;
    const ctx = this.ensureContext();
    if (!ctx || !this.musicGain || ctx.state !== 'running') return;
    if (this.muted || this.masterVolume <= 0.001 || this.musicVolume <= 0.001) {
      this.musicStep++;
      return;
    }

    const now = ctx.currentTime + 0.04;
    const step = this.musicStep++;

    // Space-opera progression in D minor / Dorian: Dm9 -> Bbmaj7 -> Csus2 -> Am7
    const padChords: number[][] = [
      [146.83, 220.0, 261.63, 329.63], // Dm9
      [116.54, 174.61, 220.0, 293.66], // Bbmaj7
      [130.81, 196.0, 293.66, 392.0], // Csus2
      [110.0, 164.81, 220.0, 261.63], // Am7
    ];
    const bassRoots = [73.42, 58.27, 65.41, 55.0];

    const chordIndex = Math.floor(step / 8) % padChords.length;
    const chord = padChords[chordIndex];
    const bassRoot = bassRoots[chordIndex];

    // Trigger lush slow-attack pad every 8 steps (4.8s)
    if (step % 8 === 0) {
      const padDuration = 5.4;
      const filterCutoff =
        this.musicIntensity === 'battle'
          ? 1450
          : this.musicIntensity === 'strategy'
            ? 880
            : 680;
      const padLevel =
        this.musicIntensity === 'battle'
          ? 0.062
          : this.musicIntensity === 'strategy'
            ? 0.05
            : 0.06;

      if (this.musicIntensity === 'battle') {
        // Dramatic Mass Effect / BSG-inspired cinematic synth strings
        for (let i = 0; i < chord.length; i++) {
          this.playCinematicStrings(
            ctx,
            chord[i],
            now,
            padDuration,
            filterCutoff,
            padLevel / chord.length,
          );
        }
        // High emotional string counter-voice on alternating chords
        const highVoice = chord[chord.length - 1] * 2;
        this.playCinematicStrings(ctx, highVoice, now + 0.35, padDuration - 0.35, 2100, 0.018);
      } else {
        for (let i = 0; i < chord.length; i++) {
          this.playPadVoice(ctx, chord[i], now, padDuration, filterCutoff, padLevel / chord.length);
        }
      }
      // Deep sub drone
      this.playSubDrone(ctx, bassRoot, now, padDuration, this.musicIntensity === 'battle' ? 0.085 : 0.055);
    }

    // Subtle arpeggio / pulse depending on intensity
    if (this.musicIntensity === 'menu') {
      if (step % 4 === 2) {
        const note = chord[(step / 2) % chord.length | 0] * 2;
        this.playArpPluck(ctx, note, now, 0.9, 0.025, 1100);
      }
    } else if (this.musicIntensity === 'strategy') {
      if (step % 2 === 0) {
        const note = chord[(step / 2) % chord.length | 0] * (step % 8 === 6 ? 2 : 1);
        this.playArpPluck(ctx, note, now, 0.45, 0.032, 1400);
      }
    } else {
      // Battle intensity: dramatic synth ostinato, pulsing low brass/bass, and taiko-like pulse
      const arpNote = chord[step % chord.length] * (step % 4 === 3 ? 2 : 1);
      this.playArpPluck(ctx, arpNote, now, 0.26, 0.038, 2400);

      // Driving brass/bass ostinato (16th/8th feel inside 600ms step)
      const ostinatoPattern = [1, 1, 1.5, 1, 1, 1.333, 1.5, 1.125];
      const mult = ostinatoPattern[step % ostinatoPattern.length];
      const accent = step % 4 === 0 ? 1.2 : 0.88;
      this.playBattleBrassOstinato(ctx, bassRoot * mult, now, 0.34, 0.068 * accent);
      // Secondary off-beat pulse for relentless space-opera momentum
      this.playBattlePulseBass(ctx, bassRoot, now + 0.3, 0.22, 0.042);

      // Low cinematic war-drum pulse on downbeats and syncopated pickup
      if (step % 4 === 0 || step % 8 === 6) {
        this.playBattlePercPulse(ctx, now, step % 4 === 0 ? 0.09 : 0.06);
      }
    }
  }

  private playPadVoice(
    ctx: AudioContext,
    freq: number,
    startTime: number,
    duration: number,
    cutoff: number,
    gainLevel: number,
  ): void {
    if (!this.musicGain) return;
    const osc = ctx.createOscillator();
    const filter = ctx.createBiquadFilter();
    const gain = ctx.createGain();

    osc.type = 'sawtooth';
    osc.frequency.setValueAtTime(freq, startTime);
    osc.detune.setValueAtTime((Math.random() - 0.5) * 10, startTime);

    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(cutoff * 0.65, startTime);
    filter.frequency.linearRampToValueAtTime(cutoff, startTime + duration * 0.45);
    filter.frequency.linearRampToValueAtTime(cutoff * 0.55, startTime + duration);
    filter.Q.setValueAtTime(1.4, startTime);

    gain.gain.setValueAtTime(0.0001, startTime);
    gain.gain.linearRampToValueAtTime(gainLevel, startTime + 1.3);
    gain.gain.setValueAtTime(gainLevel, startTime + duration - 1.5);
    gain.gain.exponentialRampToValueAtTime(0.0001, startTime + duration);

    osc.connect(filter);
    filter.connect(gain);
    gain.connect(this.musicGain);

    osc.start(startTime);
    osc.stop(startTime + duration + 0.05);
  }

  private playCinematicStrings(
    ctx: AudioContext,
    freq: number,
    startTime: number,
    duration: number,
    cutoff: number,
    gainLevel: number,
  ): void {
    if (!this.musicGain) return;
    const oscA = ctx.createOscillator();
    const oscB = ctx.createOscillator();
    const filter = ctx.createBiquadFilter();
    const gain = ctx.createGain();

    oscA.type = 'sawtooth';
    oscB.type = 'sawtooth';
    oscA.frequency.setValueAtTime(freq, startTime);
    oscB.frequency.setValueAtTime(freq, startTime);
    oscA.detune.setValueAtTime(-7, startTime);
    oscB.detune.setValueAtTime(7, startTime);

    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(cutoff * 0.55, startTime);
    filter.frequency.linearRampToValueAtTime(cutoff * 1.15, startTime + duration * 0.42);
    filter.frequency.linearRampToValueAtTime(cutoff * 0.6, startTime + duration);
    filter.Q.setValueAtTime(1.8, startTime);

    gain.gain.setValueAtTime(0.0001, startTime);
    gain.gain.linearRampToValueAtTime(gainLevel, startTime + 0.95);
    gain.gain.setValueAtTime(gainLevel * 0.92, startTime + duration - 1.35);
    gain.gain.exponentialRampToValueAtTime(0.0001, startTime + duration);

    oscA.connect(filter);
    oscB.connect(filter);
    filter.connect(gain);
    gain.connect(this.musicGain);

    oscA.start(startTime);
    oscB.start(startTime);
    oscA.stop(startTime + duration + 0.05);
    oscB.stop(startTime + duration + 0.05);
  }

  private playBattleBrassOstinato(
    ctx: AudioContext,
    freq: number,
    startTime: number,
    duration: number,
    gainLevel: number,
  ): void {
    if (!this.musicGain) return;
    const saw = ctx.createOscillator();
    const subSq = ctx.createOscillator();
    const filter = ctx.createBiquadFilter();
    const gain = ctx.createGain();

    saw.type = 'sawtooth';
    saw.frequency.setValueAtTime(freq, startTime);
    saw.detune.setValueAtTime(4, startTime);

    subSq.type = 'triangle';
    subSq.frequency.setValueAtTime(freq * 0.5, startTime);

    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(860, startTime);
    filter.frequency.exponentialRampToValueAtTime(145, startTime + duration);
    filter.Q.setValueAtTime(2.4, startTime);

    gain.gain.setValueAtTime(0.0001, startTime);
    gain.gain.linearRampToValueAtTime(gainLevel, startTime + 0.018);
    gain.gain.exponentialRampToValueAtTime(0.0001, startTime + duration);

    saw.connect(filter);
    subSq.connect(filter);
    filter.connect(gain);
    gain.connect(this.musicGain);

    saw.start(startTime);
    subSq.start(startTime);
    saw.stop(startTime + duration + 0.03);
    subSq.stop(startTime + duration + 0.03);
  }

  private playBattlePercPulse(ctx: AudioContext, startTime: number, gainLevel: number): void {
    if (!this.musicGain) return;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();

    osc.type = 'sine';
    osc.frequency.setValueAtTime(105, startTime);
    osc.frequency.exponentialRampToValueAtTime(38, startTime + 0.16);

    gain.gain.setValueAtTime(0.0001, startTime);
    gain.gain.linearRampToValueAtTime(gainLevel, startTime + 0.006);
    gain.gain.exponentialRampToValueAtTime(0.0001, startTime + 0.2);

    osc.connect(gain);
    gain.connect(this.musicGain);

    osc.start(startTime);
    osc.stop(startTime + 0.22);
  }

  private playSubDrone(
    ctx: AudioContext,
    freq: number,
    startTime: number,
    duration: number,
    gainLevel: number,
  ): void {
    if (!this.musicGain) return;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();

    osc.type = 'sine';
    osc.frequency.setValueAtTime(freq, startTime);

    gain.gain.setValueAtTime(0.0001, startTime);
    gain.gain.linearRampToValueAtTime(gainLevel, startTime + 0.9);
    gain.gain.setValueAtTime(gainLevel, startTime + duration - 1.2);
    gain.gain.exponentialRampToValueAtTime(0.0001, startTime + duration);

    osc.connect(gain);
    gain.connect(this.musicGain);

    osc.start(startTime);
    osc.stop(startTime + duration + 0.05);
  }

  private playArpPluck(
    ctx: AudioContext,
    freq: number,
    startTime: number,
    duration: number,
    gainLevel: number,
    cutoff: number,
  ): void {
    if (!this.musicGain) return;
    const osc = ctx.createOscillator();
    const filter = ctx.createBiquadFilter();
    const gain = ctx.createGain();

    osc.type = 'triangle';
    osc.frequency.setValueAtTime(freq, startTime);

    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(cutoff, startTime);
    filter.frequency.exponentialRampToValueAtTime(320, startTime + duration);

    gain.gain.setValueAtTime(0.0001, startTime);
    gain.gain.linearRampToValueAtTime(gainLevel, startTime + 0.015);
    gain.gain.exponentialRampToValueAtTime(0.0001, startTime + duration);

    osc.connect(filter);
    filter.connect(gain);
    gain.connect(this.musicGain);

    osc.start(startTime);
    osc.stop(startTime + duration + 0.04);
  }

  private playBattlePulseBass(
    ctx: AudioContext,
    freq: number,
    startTime: number,
    duration: number,
    gainLevel: number,
  ): void {
    if (!this.musicGain) return;
    const osc = ctx.createOscillator();
    const filter = ctx.createBiquadFilter();
    const gain = ctx.createGain();

    osc.type = 'sawtooth';
    osc.frequency.setValueAtTime(freq, startTime);

    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(420, startTime);
    filter.frequency.exponentialRampToValueAtTime(115, startTime + duration);

    gain.gain.setValueAtTime(0.0001, startTime);
    gain.gain.linearRampToValueAtTime(gainLevel, startTime + 0.012);
    gain.gain.exponentialRampToValueAtTime(0.0001, startTime + duration);

    osc.connect(filter);
    filter.connect(gain);
    gain.connect(this.musicGain);

    osc.start(startTime);
    osc.stop(startTime + duration + 0.03);
  }

  // ---------------------------------------------------------------------------
  // Polyphony Throttling & Voice Allocation for Procedural SFX
  // ---------------------------------------------------------------------------

  private canTriggerSfx(key: string, minIntervalMs: number, priority = false): AudioContext | null {
    if (this.muted || this.masterVolume <= 0.001 || this.sfxVolume <= 0.001) {
      return null;
    }

    const nowMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const prev = this.lastPlayedMs.get(key) ?? -Infinity;
    if (nowMs - prev < minIntervalMs) {
      return null;
    }

    if (!priority && this.activeVoices >= MAX_ACTIVE_VOICES) {
      return null;
    }
    if (priority && this.activeVoices >= MAX_ACTIVE_VOICES + 8) {
      return null;
    }

    const ctx = this.ensureContext();
    if (!ctx || !this.sfxGain) return null;

    this.lastPlayedMs.set(key, nowMs);
    return ctx;
  }

  private trackVoice(node: AudioScheduledSourceNode): void {
    this.activeVoices++;
    node.onended = () => {
      this.activeVoices = Math.max(0, this.activeVoices - 1);
    };
  }

  // ---------------------------------------------------------------------------
  // Battle Event Dispatcher
  // ---------------------------------------------------------------------------

  public playBattleEvent(event: BattleEvent): void {
    switch (event.type) {
      case 'warp_in':
        this.playWarpIn();
        break;
      case 'drone_launch':
        this.playDroneLaunch();
        break;
      case 'first_contact':
        this.playScannerToggle(true);
        break;
      case 'cloak_reveal':
        this.playHackPulse();
        break;
      case 'hack_pulse':
        this.playHackPulse();
        break;
      case 'flak_burst':
        this.playFlak();
        break;
      case 'weapon_fire':
        this.playWeaponById(event.weaponId);
        break;
      case 'shield_hit':
        this.playShieldHit();
        break;
      case 'ship_destroyed':
        this.playExplosion();
        break;
      case 'capital_destroyed':
        this.playCapitalExplosion();
        break;
      case 'battle_end':
        this.playTurnSubmit();
        break;
    }
  }

  private playWeaponById(weaponId?: WeaponId): void {
    switch (weaponId) {
      case 'pulse_laser':
        this.playLaser();
        break;
      case 'beam_lance':
        this.playBeam();
        break;
      case 'flak_battery':
        this.playFlak();
        break;
      case 'heavy_torpedo':
        this.playTorpedo();
        break;
      case 'rail_artillery':
        this.playRail();
        break;
      case 'plasma_cannon':
        this.playPlasma();
        break;
      case 'disruptor_arc':
        this.playArc();
        break;
      case 'drone_bay':
        this.playDroneLaunch();
        break;
      default:
        this.playLaser();
        break;
    }
  }

  // ---------------------------------------------------------------------------
  // Individual Procedural SFX Methods
  // ---------------------------------------------------------------------------

  public playLaser(): void {
    const ctx = this.canTriggerSfx('laser', 45);
    if (!ctx || !this.sfxGain) return;

    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    const pitchJitter = 0.92 + Math.random() * 0.16;

    osc.type = 'sawtooth';
    osc.frequency.setValueAtTime(1180 * pitchJitter, now);
    osc.frequency.exponentialRampToValueAtTime(210 * pitchJitter, now + 0.085);

    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.linearRampToValueAtTime(0.11, now + 0.005);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.095);

    osc.connect(gain);
    gain.connect(this.sfxGain);

    this.trackVoice(osc);
    osc.start(now);
    osc.stop(now + 0.1);
  }

  public playBeam(): void {
    const ctx = this.canTriggerSfx('beam', 120);
    if (!ctx || !this.sfxGain) return;

    const now = ctx.currentTime;
    const jitter = 0.96 + Math.random() * 0.08;
    const osc1 = ctx.createOscillator();
    const osc2 = ctx.createOscillator();
    const subOsc = ctx.createOscillator();
    const filter = ctx.createBiquadFilter();
    const gain = ctx.createGain();

    // Warm resonant harmonic laser hum: sawtooth + detuned triangle through resonant lowpass
    osc1.type = 'sawtooth';
    osc2.type = 'triangle';
    subOsc.type = 'sine';

    osc1.frequency.setValueAtTime(228 * jitter, now);
    osc1.frequency.linearRampToValueAtTime(196 * jitter, now + 0.4);
    osc2.frequency.setValueAtTime(456 * jitter, now);
    osc2.frequency.linearRampToValueAtTime(392 * jitter, now + 0.4);
    osc2.detune.setValueAtTime(8, now);
    subOsc.frequency.setValueAtTime(114 * jitter, now);
    subOsc.frequency.linearRampToValueAtTime(98 * jitter, now + 0.4);

    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(1950, now);
    filter.frequency.exponentialRampToValueAtTime(880, now + 0.4);
    filter.Q.setValueAtTime(4.2, now);

    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.linearRampToValueAtTime(0.16, now + 0.028);
    gain.gain.setValueAtTime(0.145, now + 0.28);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.42);

    osc1.connect(filter);
    osc2.connect(filter);
    subOsc.connect(filter);
    filter.connect(gain);
    gain.connect(this.sfxGain);

    this.trackVoice(osc1);
    osc1.start(now);
    osc2.start(now);
    subOsc.start(now);
    osc1.stop(now + 0.44);
    osc2.stop(now + 0.44);
    subOsc.stop(now + 0.44);
  }

  public playFlak(): void {
    const ctx = this.canTriggerSfx('flak', 65);
    if (!ctx || !this.sfxGain || !this.noiseBuffer) return;

    const now = ctx.currentTime;
    // Crisp percussive twin-crack airburst pop (BSG-style flak bursts)
    const crackOffsets = [0, 0.044 + Math.random() * 0.016];

    for (let i = 0; i < crackOffsets.length; i++) {
      const t = now + crackOffsets[i];
      const noise = ctx.createBufferSource();
      noise.buffer = this.noiseBuffer;

      const filter = ctx.createBiquadFilter();
      filter.type = 'bandpass';
      filter.frequency.setValueAtTime((i === 0 ? 1550 : 1950) + Math.random() * 350, t);
      filter.Q.setValueAtTime(1.85, t);

      const gain = ctx.createGain();
      const peak = i === 0 ? 0.24 : 0.17;
      gain.gain.setValueAtTime(0.0001, t);
      gain.gain.linearRampToValueAtTime(peak, t + 0.003);
      gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.075);

      noise.connect(filter);
      filter.connect(gain);
      gain.connect(this.sfxGain);

      if (i === 1) {
        this.trackVoice(noise);
      }
      noise.start(t, Math.random() * 0.5, 0.09);
    }

    // Tight airburst pop transient
    const pop = ctx.createOscillator();
    const popGain = ctx.createGain();
    pop.type = 'triangle';
    pop.frequency.setValueAtTime(240 + Math.random() * 50, now);
    pop.frequency.exponentialRampToValueAtTime(72, now + 0.055);
    popGain.gain.setValueAtTime(0.0001, now);
    popGain.gain.linearRampToValueAtTime(0.14, now + 0.003);
    popGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.06);

    pop.connect(popGain);
    popGain.connect(this.sfxGain);
    pop.start(now);
    pop.stop(now + 0.065);
  }

  public playTorpedo(): void {
    const ctx = this.canTriggerSfx('torpedo', 110);
    if (!ctx || !this.sfxGain || !this.noiseBuffer) return;

    const now = ctx.currentTime;
    const noise = ctx.createBufferSource();
    noise.buffer = this.noiseBuffer;

    const filter = ctx.createBiquadFilter();
    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(600, now);
    filter.frequency.exponentialRampToValueAtTime(160, now + 0.34);

    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.linearRampToValueAtTime(0.18, now + 0.03);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.35);

    const sub = ctx.createOscillator();
    const subGain = ctx.createGain();
    sub.type = 'sine';
    sub.frequency.setValueAtTime(135, now);
    sub.frequency.exponentialRampToValueAtTime(52, now + 0.25);
    subGain.gain.setValueAtTime(0.12, now);
    subGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.26);

    noise.connect(filter);
    filter.connect(gain);
    gain.connect(this.sfxGain);

    sub.connect(subGain);
    subGain.connect(this.sfxGain);

    this.trackVoice(noise);
    noise.start(now, Math.random() * 0.3, 0.36);
    sub.start(now);
    sub.stop(now + 0.27);
  }

  public playRail(): void {
    const ctx = this.canTriggerSfx('rail', 120);
    if (!ctx || !this.sfxGain) return;

    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();

    osc.type = 'sawtooth';
    osc.frequency.setValueAtTime(2400, now);
    osc.frequency.exponentialRampToValueAtTime(75, now + 0.22);

    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.linearRampToValueAtTime(0.24, now + 0.004);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.24);

    osc.connect(gain);
    gain.connect(this.sfxGain);

    this.trackVoice(osc);
    osc.start(now);
    osc.stop(now + 0.25);
  }

  public playPlasma(): void {
    const ctx = this.canTriggerSfx('plasma', 70);
    if (!ctx || !this.sfxGain) return;

    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const filter = ctx.createBiquadFilter();
    const gain = ctx.createGain();

    osc.type = 'sawtooth';
    osc.frequency.setValueAtTime(420, now);
    osc.frequency.exponentialRampToValueAtTime(95, now + 0.16);

    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(1400, now);
    filter.frequency.exponentialRampToValueAtTime(240, now + 0.16);

    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.linearRampToValueAtTime(0.15, now + 0.01);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.17);

    osc.connect(filter);
    filter.connect(gain);
    gain.connect(this.sfxGain);

    this.trackVoice(osc);
    osc.start(now);
    osc.stop(now + 0.18);
  }

  public playArc(): void {
    const ctx = this.canTriggerSfx('arc', 85);
    if (!ctx || !this.sfxGain) return;

    const now = ctx.currentTime;
    const carrier = ctx.createOscillator();
    const mod = ctx.createOscillator();
    const modGain = ctx.createGain();
    const gain = ctx.createGain();

    carrier.type = 'square';
    carrier.frequency.setValueAtTime(640, now);
    carrier.frequency.exponentialRampToValueAtTime(280, now + 0.18);

    mod.type = 'sine';
    mod.frequency.setValueAtTime(58, now);
    modGain.gain.setValueAtTime(220, now);

    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.linearRampToValueAtTime(0.11, now + 0.008);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.19);

    mod.connect(modGain);
    modGain.connect(carrier.frequency);
    carrier.connect(gain);
    gain.connect(this.sfxGain);

    this.trackVoice(carrier);
    carrier.start(now);
    mod.start(now);
    carrier.stop(now + 0.2);
    mod.stop(now + 0.2);
  }

  public playExplosion(): void {
    const ctx = this.canTriggerSfx('explosion', 75);
    if (!ctx || !this.sfxGain || !this.noiseBuffer) return;

    const now = ctx.currentTime;
    const noise = ctx.createBufferSource();
    noise.buffer = this.noiseBuffer;

    const filter = ctx.createBiquadFilter();
    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(780, now);
    filter.frequency.exponentialRampToValueAtTime(95, now + 0.42);

    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.linearRampToValueAtTime(0.28, now + 0.012);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.44);

    const sub = ctx.createOscillator();
    const subGain = ctx.createGain();
    sub.type = 'sine';
    sub.frequency.setValueAtTime(110, now);
    sub.frequency.exponentialRampToValueAtTime(30, now + 0.32);
    subGain.gain.setValueAtTime(0.2, now);
    subGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.34);

    noise.connect(filter);
    filter.connect(gain);
    gain.connect(this.sfxGain);

    sub.connect(subGain);
    subGain.connect(this.sfxGain);

    this.trackVoice(noise);
    noise.start(now, Math.random() * 0.2, 0.46);
    sub.start(now);
    sub.stop(now + 0.35);
  }

  public playCapitalExplosion(): void {
    const ctx = this.canTriggerSfx('capital_explosion', 280, true);
    if (!ctx || !this.sfxGain || !this.noiseBuffer) return;

    const now = ctx.currentTime;

    // Layer 1: Deep sub-bass drop (85Hz -> 24Hz) + warm octave harmonic for speaker translation
    const sub = ctx.createOscillator();
    const subHarmonic = ctx.createOscillator();
    const subGain = ctx.createGain();
    sub.type = 'sine';
    sub.frequency.setValueAtTime(85, now);
    sub.frequency.exponentialRampToValueAtTime(24, now + 1.32);

    subHarmonic.type = 'triangle';
    subHarmonic.frequency.setValueAtTime(170, now);
    subHarmonic.frequency.exponentialRampToValueAtTime(48, now + 0.72);

    subGain.gain.setValueAtTime(0.0001, now);
    subGain.gain.linearRampToValueAtTime(0.48, now + 0.018);
    subGain.gain.setValueAtTime(0.36, now + 0.25);
    subGain.gain.exponentialRampToValueAtTime(0.0001, now + 1.42);

    const harmGain = ctx.createGain();
    harmGain.gain.setValueAtTime(0.0001, now);
    harmGain.gain.linearRampToValueAtTime(0.14, now + 0.014);
    harmGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.76);

    sub.connect(subGain);
    subGain.connect(this.sfxGain);
    subHarmonic.connect(harmGain);
    harmGain.connect(this.sfxGain);

    // Layer 2: Crunchy bandpass mid-blast (hull rupture & reactor shockwave)
    const midBlast = ctx.createBufferSource();
    midBlast.buffer = this.noiseBuffer;

    const midFilter = ctx.createBiquadFilter();
    midFilter.type = 'bandpass';
    midFilter.frequency.setValueAtTime(760, now);
    midFilter.frequency.exponentialRampToValueAtTime(135, now + 1.2);
    midFilter.Q.setValueAtTime(1.65, now);

    const midGain = ctx.createGain();
    midGain.gain.setValueAtTime(0.0001, now);
    midGain.gain.linearRampToValueAtTime(0.46, now + 0.012);
    midGain.gain.setValueAtTime(0.34, now + 0.22);
    midGain.gain.exponentialRampToValueAtTime(0.0001, now + 1.32);

    midBlast.connect(midFilter);
    midFilter.connect(midGain);
    midGain.connect(this.sfxGain);

    // Layer 3: Shimmering metallic debris tail (high-mid filtered shimmer + resonant metallic core)
    const debris = ctx.createBufferSource();
    debris.buffer = this.noiseBuffer;

    const debrisFilter = ctx.createBiquadFilter();
    debrisFilter.type = 'bandpass';
    debrisFilter.frequency.setValueAtTime(2400, now + 0.08);
    debrisFilter.frequency.exponentialRampToValueAtTime(920, now + 1.48);
    debrisFilter.Q.setValueAtTime(2.8, now + 0.08);

    const debrisGain = ctx.createGain();
    debrisGain.gain.setValueAtTime(0.0001, now + 0.06);
    debrisGain.gain.linearRampToValueAtTime(0.22, now + 0.14);
    debrisGain.gain.exponentialRampToValueAtTime(0.0001, now + 1.5);

    debris.connect(debrisFilter);
    debrisFilter.connect(debrisGain);
    debrisGain.connect(this.sfxGain);

    const coreA = ctx.createOscillator();
    const coreB = ctx.createOscillator();
    const coreGain = ctx.createGain();
    coreA.type = 'triangle';
    coreB.type = 'sawtooth';
    coreA.frequency.setValueAtTime(510, now + 0.05);
    coreA.frequency.exponentialRampToValueAtTime(140, now + 0.85);
    coreB.frequency.setValueAtTime(765, now + 0.05);
    coreB.frequency.exponentialRampToValueAtTime(210, now + 0.85);
    coreB.detune.setValueAtTime(14, now + 0.05);

    const coreFilter = ctx.createBiquadFilter();
    coreFilter.type = 'bandpass';
    coreFilter.frequency.setValueAtTime(1100, now + 0.05);
    coreFilter.Q.setValueAtTime(3.2, now + 0.05);

    coreGain.gain.setValueAtTime(0.0001, now + 0.05);
    coreGain.gain.linearRampToValueAtTime(0.18, now + 0.08);
    coreGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.92);

    coreA.connect(coreFilter);
    coreB.connect(coreFilter);
    coreFilter.connect(coreGain);
    coreGain.connect(this.sfxGain);

    this.trackVoice(debris);
    sub.start(now);
    sub.stop(now + 1.45);
    subHarmonic.start(now);
    subHarmonic.stop(now + 0.8);
    midBlast.start(now, 0, 1.35);
    debris.start(now + 0.06, 0.12, 1.46);
    coreA.start(now + 0.05);
    coreB.start(now + 0.05);
    coreA.stop(now + 0.95);
    coreB.stop(now + 0.95);
  }

  public playWarpIn(): void {
    const ctx = this.canTriggerSfx('warp_in', 180, true);
    if (!ctx || !this.sfxGain) return;

    const now = ctx.currentTime;

    // Layer 1: Hyperspace arrival bandpass whoosh sweep
    if (this.noiseBuffer) {
      const whoosh = ctx.createBufferSource();
      whoosh.buffer = this.noiseBuffer;

      const bp = ctx.createBiquadFilter();
      bp.type = 'bandpass';
      bp.frequency.setValueAtTime(240, now);
      bp.frequency.exponentialRampToValueAtTime(2600, now + 0.19);
      bp.frequency.exponentialRampToValueAtTime(280, now + 0.44);
      bp.Q.setValueAtTime(2.6, now);

      const whooshGain = ctx.createGain();
      whooshGain.gain.setValueAtTime(0.0001, now);
      whooshGain.gain.linearRampToValueAtTime(0.28, now + 0.16);
      whooshGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.46);

      whoosh.connect(bp);
      bp.connect(whooshGain);
      whooshGain.connect(this.sfxGain);

      whoosh.start(now, Math.random() * 0.25, 0.48);
    }

    // Layer 2: Harmonic FTL spatial fold shimmer
    const osc = ctx.createOscillator();
    const oscGain = ctx.createGain();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(165, now);
    osc.frequency.exponentialRampToValueAtTime(720, now + 0.19);
    osc.frequency.exponentialRampToValueAtTime(130, now + 0.44);

    oscGain.gain.setValueAtTime(0.0001, now);
    oscGain.gain.linearRampToValueAtTime(0.16, now + 0.14);
    oscGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.46);

    osc.connect(oscGain);
    oscGain.connect(this.sfxGain);

    // Layer 3: Tight low realspace snap-in thump
    const thump = ctx.createOscillator();
    const thumpGain = ctx.createGain();
    thump.type = 'sine';
    thump.frequency.setValueAtTime(118, now + 0.17);
    thump.frequency.exponentialRampToValueAtTime(34, now + 0.42);

    thumpGain.gain.setValueAtTime(0.0001, now + 0.17);
    thumpGain.gain.linearRampToValueAtTime(0.32, now + 0.185);
    thumpGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.45);

    thump.connect(thumpGain);
    thumpGain.connect(this.sfxGain);

    this.trackVoice(osc);
    osc.start(now);
    osc.stop(now + 0.48);
    thump.start(now + 0.17);
    thump.stop(now + 0.47);
  }

  public playHackPulse(): void {
    const ctx = this.canTriggerSfx('hack_pulse', 140);
    if (!ctx || !this.sfxGain) return;

    const now = ctx.currentTime;
    const freqs = [920, 620, 1180, 460];
    for (let i = 0; i < freqs.length; i++) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      const t = now + i * 0.045;

      osc.type = 'square';
      osc.frequency.setValueAtTime(freqs[i], t);

      gain.gain.setValueAtTime(0.0001, t);
      gain.gain.linearRampToValueAtTime(0.08, t + 0.005);
      gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.042);

      osc.connect(gain);
      gain.connect(this.sfxGain);

      if (i === 0) this.trackVoice(osc);
      osc.start(t);
      osc.stop(t + 0.045);
    }
  }

  public playScannerToggle(active: boolean): void {
    const ctx = this.canTriggerSfx('scanner', 90, true);
    if (!ctx || !this.sfxGain) return;

    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();

    osc.type = 'sine';
    if (active) {
      osc.frequency.setValueAtTime(440, now);
      osc.frequency.exponentialRampToValueAtTime(880, now + 0.14);
    } else {
      osc.frequency.setValueAtTime(760, now);
      osc.frequency.exponentialRampToValueAtTime(360, now + 0.12);
    }

    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.linearRampToValueAtTime(0.14, now + 0.015);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.16);

    osc.connect(gain);
    gain.connect(this.sfxGain);

    this.trackVoice(osc);
    osc.start(now);
    osc.stop(now + 0.17);
  }

  public playShipSelect(): void {
    const ctx = this.canTriggerSfx('ship_select', 55, true);
    if (!ctx || !this.sfxGain) return;

    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();

    osc.type = 'triangle';
    osc.frequency.setValueAtTime(660, now);
    osc.frequency.setValueAtTime(990, now + 0.04);

    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.linearRampToValueAtTime(0.12, now + 0.008);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.1);

    osc.connect(gain);
    gain.connect(this.sfxGain);

    this.trackVoice(osc);
    osc.start(now);
    osc.stop(now + 0.11);
  }

  public playUiClick(): void {
    const ctx = this.canTriggerSfx('ui_click', 35, true);
    if (!ctx || !this.sfxGain) return;

    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();

    osc.type = 'sine';
    osc.frequency.setValueAtTime(720, now);
    osc.frequency.exponentialRampToValueAtTime(420, now + 0.04);

    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.linearRampToValueAtTime(0.09, now + 0.004);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.045);

    osc.connect(gain);
    gain.connect(this.sfxGain);

    this.trackVoice(osc);
    osc.start(now);
    osc.stop(now + 0.05);
  }

  public playTurnSubmit(): void {
    const ctx = this.canTriggerSfx('turn_submit', 160, true);
    if (!ctx || !this.sfxGain) return;

    const now = ctx.currentTime;
    const notes = [293.66, 440.0, 587.33]; // D4 - A4 - D5 power chord
    for (let i = 0; i < notes.length; i++) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      const t = now + i * 0.05;

      osc.type = 'triangle';
      osc.frequency.setValueAtTime(notes[i], t);

      gain.gain.setValueAtTime(0.0001, t);
      gain.gain.linearRampToValueAtTime(0.11, t + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.34);

      osc.connect(gain);
      gain.connect(this.sfxGain);

      if (i === 0) this.trackVoice(osc);
      osc.start(t);
      osc.stop(t + 0.36);
    }
  }

  private playDroneLaunch(): void {
    const ctx = this.canTriggerSfx('drone_launch', 140);
    if (!ctx || !this.sfxGain) return;

    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();

    osc.type = 'sine';
    osc.frequency.setValueAtTime(340, now);
    osc.frequency.exponentialRampToValueAtTime(860, now + 0.09);

    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.linearRampToValueAtTime(0.075, now + 0.01);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.1);

    osc.connect(gain);
    gain.connect(this.sfxGain);

    this.trackVoice(osc);
    osc.start(now);
    osc.stop(now + 0.11);
  }

  private playShieldHit(): void {
    const ctx = this.canTriggerSfx('shield_hit', 90);
    if (!ctx || !this.sfxGain) return;

    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();

    osc.type = 'sine';
    osc.frequency.setValueAtTime(1450, now);
    osc.frequency.exponentialRampToValueAtTime(680, now + 0.075);

    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.linearRampToValueAtTime(0.055, now + 0.005);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.08);

    osc.connect(gain);
    gain.connect(this.sfxGain);

    this.trackVoice(osc);
    osc.start(now);
    osc.stop(now + 0.085);
  }

  public dispose(): void {
    this.stopMusic();
    if (this.ctx) {
      this.ctx.close().catch(() => {});
      this.ctx = null;
      this.masterGain = null;
      this.musicGain = null;
      this.sfxGain = null;
      this.noiseBuffer = null;
    }
  }
}

export const soundEngine = new SoundEngine();

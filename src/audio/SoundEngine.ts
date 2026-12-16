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
          ? 1250
          : this.musicIntensity === 'strategy'
            ? 880
            : 680;
      const padLevel =
        this.musicIntensity === 'battle'
          ? 0.055
          : this.musicIntensity === 'strategy'
            ? 0.05
            : 0.06;

      for (let i = 0; i < chord.length; i++) {
        this.playPadVoice(ctx, chord[i], now, padDuration, filterCutoff, padLevel / chord.length);
      }
      // Deep sub drone
      this.playSubDrone(ctx, bassRoot, now, padDuration, this.musicIntensity === 'battle' ? 0.075 : 0.055);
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
      // Battle intensity: rhythmic driving pulse + higher octave arpeggio
      const arpNote = chord[step % chord.length] * (step % 4 === 3 ? 2 : 1);
      this.playArpPluck(ctx, arpNote, now, 0.28, 0.042, 2200);

      if (step % 2 === 0) {
        this.playBattlePulseBass(ctx, bassRoot * (step % 4 === 2 ? 1.5 : 1), now, 0.32, 0.065);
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
    filter.frequency.setValueAtTime(360, startTime);
    filter.frequency.exponentialRampToValueAtTime(110, startTime + duration);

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
      case 'hull_breach':
        this.playHullBreach();
        break;
      case 'module_damaged':
        this.playModuleDamaged();
        break;
      case 'module_destroyed':
        this.playModuleDestroyed();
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
    const osc1 = ctx.createOscillator();
    const osc2 = ctx.createOscillator();
    const filter = ctx.createBiquadFilter();
    const gain = ctx.createGain();

    osc1.type = 'sawtooth';
    osc2.type = 'triangle';
    osc1.frequency.setValueAtTime(260, now);
    osc1.frequency.linearRampToValueAtTime(220, now + 0.36);
    osc2.frequency.setValueAtTime(524, now);
    osc2.frequency.linearRampToValueAtTime(440, now + 0.36);

    filter.type = 'bandpass';
    filter.frequency.setValueAtTime(1100, now);
    filter.Q.setValueAtTime(2.5, now);

    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.linearRampToValueAtTime(0.16, now + 0.025);
    gain.gain.setValueAtTime(0.14, now + 0.24);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.38);

    osc1.connect(filter);
    osc2.connect(filter);
    filter.connect(gain);
    gain.connect(this.sfxGain);

    this.trackVoice(osc1);
    osc1.start(now);
    osc2.start(now);
    osc1.stop(now + 0.4);
    osc2.stop(now + 0.4);
  }

  public playFlak(): void {
    const ctx = this.canTriggerSfx('flak', 65);
    if (!ctx || !this.sfxGain || !this.noiseBuffer) return;

    const now = ctx.currentTime;
    const noise = ctx.createBufferSource();
    noise.buffer = this.noiseBuffer;

    const filter = ctx.createBiquadFilter();
    filter.type = 'bandpass';
    filter.frequency.setValueAtTime(950 + Math.random() * 450, now);
    filter.Q.setValueAtTime(1.1, now);

    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.linearRampToValueAtTime(0.22, now + 0.006);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.16);

    noise.connect(filter);
    filter.connect(gain);
    gain.connect(this.sfxGain);

    this.trackVoice(noise);
    noise.start(now, Math.random() * 0.4, 0.18);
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

  public playHullBreach(): void {
    const ctx = this.canTriggerSfx('hull_breach', 110);
    if (!ctx || !this.sfxGain) return;

    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const filter = ctx.createBiquadFilter();
    const gain = ctx.createGain();

    osc.type = 'sawtooth';
    osc.frequency.setValueAtTime(165, now);
    osc.frequency.exponentialRampToValueAtTime(42, now + 0.2);

    filter.type = 'bandpass';
    filter.frequency.setValueAtTime(520, now);
    filter.Q.setValueAtTime(2.4, now);

    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.linearRampToValueAtTime(0.16, now + 0.008);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.22);

    osc.connect(filter);
    filter.connect(gain);
    gain.connect(this.sfxGain);

    this.trackVoice(osc);
    osc.start(now);
    osc.stop(now + 0.23);
  }

  public playModuleDamaged(): void {
    const ctx = this.canTriggerSfx('module_damaged', 180);
    if (!ctx || !this.sfxGain) return;

    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();

    osc.type = 'triangle';
    osc.frequency.setValueAtTime(860, now);
    osc.frequency.exponentialRampToValueAtTime(310, now + 0.16);

    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.linearRampToValueAtTime(0.14, now + 0.01);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.18);

    osc.connect(gain);
    gain.connect(this.sfxGain);

    this.trackVoice(osc);
    osc.start(now);
    osc.stop(now + 0.19);
  }

  public playModuleDestroyed(): void {
    const ctx = this.canTriggerSfx('module_destroyed', 160);
    if (!ctx || !this.sfxGain) return;

    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const sub = ctx.createOscillator();
    const gain = ctx.createGain();

    osc.type = 'sawtooth';
    osc.frequency.setValueAtTime(620, now);
    osc.frequency.exponentialRampToValueAtTime(95, now + 0.34);

    sub.type = 'sine';
    sub.frequency.setValueAtTime(115, now);
    sub.frequency.exponentialRampToValueAtTime(34, now + 0.36);

    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.linearRampToValueAtTime(0.22, now + 0.012);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.38);

    osc.connect(gain);
    sub.connect(gain);
    gain.connect(this.sfxGain);

    this.trackVoice(osc);
    this.trackVoice(sub);
    osc.start(now);
    sub.start(now);
    osc.stop(now + 0.4);
    sub.stop(now + 0.4);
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

    // Stage 1: Deep cinematic sub-bass shockwave
    const sub = ctx.createOscillator();
    const subGain = ctx.createGain();
    sub.type = 'sine';
    sub.frequency.setValueAtTime(95, now);
    sub.frequency.exponentialRampToValueAtTime(22, now + 1.25);

    subGain.gain.setValueAtTime(0.0001, now);
    subGain.gain.linearRampToValueAtTime(0.45, now + 0.02);
    subGain.gain.exponentialRampToValueAtTime(0.0001, now + 1.35);

    sub.connect(subGain);
    subGain.connect(this.sfxGain);

    // Stage 2: Roaring filtered debris rumble
    const noise = ctx.createBufferSource();
    noise.buffer = this.noiseBuffer;

    const filter = ctx.createBiquadFilter();
    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(1400, now);
    filter.frequency.exponentialRampToValueAtTime(110, now + 1.45);

    const noiseGain = ctx.createGain();
    noiseGain.gain.setValueAtTime(0.0001, now);
    noiseGain.gain.linearRampToValueAtTime(0.42, now + 0.03);
    noiseGain.gain.setValueAtTime(0.32, now + 0.3);
    noiseGain.gain.exponentialRampToValueAtTime(0.0001, now + 1.5);

    noise.connect(filter);
    filter.connect(noiseGain);
    noiseGain.connect(this.sfxGain);

    // Stage 3: Metallic reactor core detonation shimmer
    const core = ctx.createOscillator();
    const coreGain = ctx.createGain();
    core.type = 'triangle';
    core.frequency.setValueAtTime(340, now + 0.06);
    core.frequency.exponentialRampToValueAtTime(65, now + 0.65);
    coreGain.gain.setValueAtTime(0.18, now + 0.06);
    coreGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.68);
    core.connect(coreGain);
    coreGain.connect(this.sfxGain);

    this.trackVoice(noise);
    sub.start(now);
    sub.stop(now + 1.4);
    noise.start(now, 0, 1.5);
    core.start(now + 0.06);
    core.stop(now + 0.7);
  }

  public playWarpIn(): void {
    const ctx = this.canTriggerSfx('warp_in', 180, true);
    if (!ctx || !this.sfxGain) return;

    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();

    osc.type = 'sine';
    osc.frequency.setValueAtTime(140, now);
    osc.frequency.exponentialRampToValueAtTime(680, now + 0.24);
    osc.frequency.exponentialRampToValueAtTime(190, now + 0.45);

    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.linearRampToValueAtTime(0.22, now + 0.14);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.48);

    osc.connect(gain);
    gain.connect(this.sfxGain);

    this.trackVoice(osc);
    osc.start(now);
    osc.stop(now + 0.5);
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

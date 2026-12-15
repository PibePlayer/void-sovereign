import * as THREE from 'three';
import { hashStringSeed, Mulberry32 } from '../core/prng';
import { BattleEvent, BattleEventType, GraphicsQuality, WeaponId } from '../core/types';

export type EntityPositionLookup = (entityId: string, out: THREE.Vector3) => boolean;

interface TimedEventEntry {
  event: BattleEvent;
  duration: number;
  seed: number;
}

const MAX_EVENT_DURATION = 4.6;

function getEventDuration(event: BattleEvent): number {
  switch (event.type) {
    case 'capital_destroyed':
      return 4.5;
    case 'ship_destroyed':
      return 2.4;
    case 'warp_in':
      return 1.25;
    case 'hack_pulse':
      return 1.45;
    case 'cloak_reveal':
      return 0.9;
    case 'flak_burst':
      return 0.85;
    case 'shield_hit':
      return 0.38;
    case 'drone_launch':
      return 0.95;
    case 'weapon_fire':
      return getWeaponDuration(event.weaponId);
    default:
      return 0;
  }
}

function getWeaponDuration(weaponId?: WeaponId): number {
  switch (weaponId) {
    case 'heavy_torpedo':
      return 1.15;
    case 'beam_lance':
      return 0.68;
    case 'rail_artillery':
      return 0.62;
    case 'disruptor_arc':
      return 0.62;
    case 'flak_battery':
      return 0.58;
    case 'plasma_cannon':
      return 0.48;
    case 'pulse_laser':
    case 'drone_bay':
    default:
      return 0.3;
  }
}

const VISUAL_EVENT_TYPES = new Set<BattleEventType>([
  'weapon_fire',
  'flak_burst',
  'shield_hit',
  'hack_pulse',
  'cloak_reveal',
  'warp_in',
  'drone_launch',
  'ship_destroyed',
  'capital_destroyed',
]);

export class VfxManager {
  public readonly group = new THREE.Group();

  private readonly boltPool: THREE.InstancedMesh;
  private readonly beamPool: THREE.InstancedMesh;
  private readonly spherePool: THREE.InstancedMesh;
  private readonly ringPool: THREE.InstancedMesh;
  private readonly debrisPool: THREE.InstancedMesh;

  private readonly maxBolts = 480;
  private readonly maxBeams = 140;
  private readonly maxSpheres = 240;
  private readonly maxRings = 160;
  private readonly maxDebris = 300;

  private boltCount = 0;
  private beamCount = 0;
  private sphereCount = 0;
  private ringCount = 0;
  private debrisCount = 0;

  private qualityScale = 1.0;
  private entries: TimedEventEntry[] = [];

  // Reusable scratch objects (zero per-frame allocations)
  private readonly tmpMat = new THREE.Matrix4();
  private readonly tmpQuat = new THREE.Quaternion();
  private readonly tmpPos = new THREE.Vector3();
  private readonly tmpStart = new THREE.Vector3();
  private readonly tmpEnd = new THREE.Vector3();
  private readonly tmpDir = new THREE.Vector3();
  private readonly tmpScale = new THREE.Vector3();
  private readonly tmpColor = new THREE.Color();
  private readonly tmpUp = new THREE.Vector3(0, 1, 0);
  private readonly tmpZ = new THREE.Vector3(0, 0, 1);
  private readonly tmpEuler = new THREE.Euler();
  private readonly tmpPerpA = new THREE.Vector3();
  private readonly tmpPerpB = new THREE.Vector3();
  private readonly tmpMid = new THREE.Vector3();
  private readonly tmpPrev = new THREE.Vector3();
  private readonly tmpNext = new THREE.Vector3();

  private readonly disposables: Array<{ dispose: () => void }> = [];

  constructor() {
    this.group.name = 'battle_vfx';

    // 1. Bolt pool (elongated energy bolt along +Z)
    const boltGeo = new THREE.CylinderGeometry(0.18, 0.24, 1.0, 6);
    boltGeo.rotateX(Math.PI / 2);
    const boltMat = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      transparent: true,
      opacity: 0.95,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      toneMapped: false,
    });
    this.boltPool = this.makePool(boltGeo, boltMat, this.maxBolts);

    // 2. Beam pool (unit cylinder along +Z for beams, rail tracers, lightning arcs)
    const beamGeo = new THREE.CylinderGeometry(0.5, 0.5, 1.0, 8, 1, true);
    beamGeo.rotateX(Math.PI / 2);
    const beamMat = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      transparent: true,
      opacity: 0.88,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      side: THREE.DoubleSide,
      toneMapped: false,
    });
    this.beamPool = this.makePool(beamGeo, beamMat, this.maxBeams);

    // 3. Sphere pool (flashes, fireballs, flak clouds, shield hits)
    const sphereGeo = new THREE.IcosahedronGeometry(1.0, 2);
    const sphereMat = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      transparent: true,
      opacity: 0.85,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      toneMapped: false,
    });
    this.spherePool = this.makePool(sphereGeo, sphereMat, this.maxSpheres);

    // 4. Ring pool (shockwaves, EMP rings, warp rings)
    const ringGeo = new THREE.TorusGeometry(1.0, 0.085, 8, 28);
    const ringMat = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      transparent: true,
      opacity: 0.9,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      toneMapped: false,
    });
    this.ringPool = this.makePool(ringGeo, ringMat, this.maxRings);

    // 5. Tumbling glowing hull debris pool
    const debrisGeo = new THREE.DodecahedronGeometry(0.55, 0);
    const debrisMat = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      emissive: 0xff6b22,
      emissiveIntensity: 0.85,
      metalness: 0.65,
      roughness: 0.4,
      flatShading: true,
    });
    this.debrisPool = this.makePool(debrisGeo, debrisMat, this.maxDebris);

    this.group.add(
      this.boltPool,
      this.beamPool,
      this.spherePool,
      this.ringPool,
      this.debrisPool,
    );
  }

  private makePool(
    geo: THREE.BufferGeometry,
    mat: THREE.Material,
    maxCount: number,
  ): THREE.InstancedMesh {
    this.disposables.push(geo, mat);
    const mesh = new THREE.InstancedMesh(geo, mat, maxCount);
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    mesh.frustumCulled = false;
    mesh.count = 0;

    const c = new THREE.Color(1, 1, 1);
    for (let i = 0; i < maxCount; i++) {
      mesh.setColorAt(i, c);
    }
    if (mesh.instanceColor) {
      mesh.instanceColor.setUsage(THREE.DynamicDrawUsage);
      mesh.instanceColor.needsUpdate = true;
    }
    return mesh;
  }

  public setQuality(quality: GraphicsQuality): void {
    this.qualityScale = quality === 'low' ? 0.5 : quality === 'medium' ? 0.8 : 1.0;
  }

  public loadEvents(events: BattleEvent[]): void {
    this.entries = [];
    for (const ev of events) {
      if (!VISUAL_EVENT_TYPES.has(ev.type)) continue;
      const duration = getEventDuration(ev);
      if (duration <= 0) continue;
      this.entries.push({
        event: ev,
        duration,
        seed: hashStringSeed(ev.id),
      });
    }
    this.entries.sort((a, b) => a.event.time - b.event.time);
    this.reset();
  }

  public reset(): void {
    this.boltPool.count = 0;
    this.beamPool.count = 0;
    this.spherePool.count = 0;
    this.ringPool.count = 0;
    this.debrisPool.count = 0;
  }

  public update(timeSec: number, getEntityPos?: EntityPositionLookup): void {
    this.boltCount = 0;
    this.beamCount = 0;
    this.sphereCount = 0;
    this.ringCount = 0;
    this.debrisCount = 0;

    if (this.entries.length === 0) {
      this.flushPools();
      return;
    }

    // Binary search for first event whose time >= timeSec - MAX_EVENT_DURATION
    const windowStart = timeSec - MAX_EVENT_DURATION;
    let lo = 0;
    let hi = this.entries.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.entries[mid].event.time < windowStart) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }

    for (let i = lo; i < this.entries.length; i++) {
      const entry = this.entries[i];
      const ev = entry.event;
      if (ev.time > timeSec) break;
      const age = timeSec - ev.time;
      if (age < 0 || age > entry.duration) continue;

      const u = age / entry.duration;
      this.renderEvent(entry, age, u, getEntityPos);
    }

    this.flushPools();
  }

  private flushPools(): void {
    this.commitPool(this.boltPool, this.boltCount);
    this.commitPool(this.beamPool, this.beamCount);
    this.commitPool(this.spherePool, this.sphereCount);
    this.commitPool(this.ringPool, this.ringCount);
    this.commitPool(this.debrisPool, this.debrisCount);
  }

  private commitPool(mesh: THREE.InstancedMesh, count: number): void {
    mesh.count = count;
    if (count > 0) {
      mesh.instanceMatrix.needsUpdate = true;
      if (mesh.instanceColor) {
        mesh.instanceColor.needsUpdate = true;
      }
    }
  }

  private pushBolt(
    pos: THREE.Vector3,
    dir: THREE.Vector3,
    thickness: number,
    length: number,
    r: number,
    g: number,
    b: number,
  ): void {
    const cap = Math.floor(this.maxBolts * this.qualityScale);
    if (this.boltCount >= cap) return;
    this.tmpDir.copy(dir);
    if (this.tmpDir.lengthSq() < 1e-6) {
      this.tmpDir.set(0, 0, 1);
    } else {
      this.tmpDir.normalize();
    }
    this.tmpQuat.setFromUnitVectors(this.tmpZ, this.tmpDir);
    this.tmpScale.set(thickness, thickness, length);
    this.tmpMat.compose(pos, this.tmpQuat, this.tmpScale);
    this.boltPool.setMatrixAt(this.boltCount, this.tmpMat);
    this.tmpColor.setRGB(r, g, b);
    this.boltPool.setColorAt(this.boltCount, this.tmpColor);
    this.boltCount++;
  }

  private pushBeamSegment(
    start: THREE.Vector3,
    end: THREE.Vector3,
    radius: number,
    r: number,
    g: number,
    b: number,
  ): void {
    const cap = Math.floor(this.maxBeams * this.qualityScale);
    if (this.beamCount >= cap) return;
    this.tmpDir.subVectors(end, start);
    const len = this.tmpDir.length();
    if (len < 0.05) return;
    this.tmpDir.multiplyScalar(1 / len);
    this.tmpMid.addVectors(start, end).multiplyScalar(0.5);
    this.tmpQuat.setFromUnitVectors(this.tmpZ, this.tmpDir);
    this.tmpScale.set(radius, radius, len);
    this.tmpMat.compose(this.tmpMid, this.tmpQuat, this.tmpScale);
    this.beamPool.setMatrixAt(this.beamCount, this.tmpMat);
    this.tmpColor.setRGB(r, g, b);
    this.beamPool.setColorAt(this.beamCount, this.tmpColor);
    this.beamCount++;
  }

  private pushSphere(
    pos: THREE.Vector3,
    radius: number,
    r: number,
    g: number,
    b: number,
    stretchZ = 1.0,
  ): void {
    const cap = Math.floor(this.maxSpheres * this.qualityScale);
    if (this.sphereCount >= cap || radius <= 0.01) return;
    this.tmpQuat.identity();
    this.tmpScale.set(radius, radius, radius * stretchZ);
    this.tmpMat.compose(pos, this.tmpQuat, this.tmpScale);
    this.spherePool.setMatrixAt(this.sphereCount, this.tmpMat);
    this.tmpColor.setRGB(r, g, b);
    this.spherePool.setColorAt(this.sphereCount, this.tmpColor);
    this.sphereCount++;
  }

  private pushRing(
    pos: THREE.Vector3,
    quat: THREE.Quaternion,
    radius: number,
    thicknessScale: number,
    r: number,
    g: number,
    b: number,
  ): void {
    const cap = Math.floor(this.maxRings * this.qualityScale);
    if (this.ringCount >= cap || radius <= 0.01) return;
    this.tmpScale.set(radius, radius, radius * thicknessScale);
    this.tmpMat.compose(pos, quat, this.tmpScale);
    this.ringPool.setMatrixAt(this.ringCount, this.tmpMat);
    this.tmpColor.setRGB(r, g, b);
    this.ringPool.setColorAt(this.ringCount, this.tmpColor);
    this.ringCount++;
  }

  private pushDebris(
    pos: THREE.Vector3,
    rotX: number,
    rotY: number,
    rotZ: number,
    scaleX: number,
    scaleY: number,
    scaleZ: number,
    r: number,
    g: number,
    b: number,
  ): void {
    const cap = Math.floor(this.maxDebris * this.qualityScale);
    if (this.debrisCount >= cap) return;
    this.tmpEuler.set(rotX, rotY, rotZ);
    this.tmpQuat.setFromEuler(this.tmpEuler);
    this.tmpScale.set(scaleX, scaleY, scaleZ);
    this.tmpMat.compose(pos, this.tmpQuat, this.tmpScale);
    this.debrisPool.setMatrixAt(this.debrisCount, this.tmpMat);
    this.tmpColor.setRGB(r, g, b);
    this.debrisPool.setColorAt(this.debrisCount, this.tmpColor);
    this.debrisCount++;
  }

  private resolveEndpoints(
    ev: BattleEvent,
    liveTrack: boolean,
    getEntityPos?: EntityPositionLookup,
  ): boolean {
    let hasStart = false;
    if (liveTrack && ev.actorId && getEntityPos) {
      hasStart = getEntityPos(ev.actorId, this.tmpStart);
    }
    if (!hasStart) {
      this.tmpStart.set(ev.position[0], ev.position[1], ev.position[2]);
    }

    let hasEnd = false;
    if (liveTrack && ev.targetId && getEntityPos) {
      hasEnd = getEntityPos(ev.targetId, this.tmpEnd);
    }
    if (!hasEnd && ev.targetPosition) {
      this.tmpEnd.set(ev.targetPosition[0], ev.targetPosition[1], ev.targetPosition[2]);
      hasEnd = true;
    }
    return hasEnd;
  }

  private renderEvent(
    entry: TimedEventEntry,
    age: number,
    u: number,
    getEntityPos?: EntityPositionLookup,
  ): void {
    const ev = entry.event;

    switch (ev.type) {
      case 'weapon_fire':
        this.renderWeaponFire(entry, age, u, getEntityPos);
        break;
      case 'flak_burst':
        this.renderFlakBurst(entry, u);
        break;
      case 'hack_pulse':
        this.renderHackPulse(entry, age, u, getEntityPos);
        break;
      case 'shield_hit':
        this.renderShieldHit(ev, u);
        break;
      case 'ship_destroyed':
        this.renderShipExplosion(entry, age, u, false);
        break;
      case 'capital_destroyed':
        this.renderShipExplosion(entry, age, u, true);
        break;
      case 'warp_in':
        this.renderWarpIn(entry, u);
        break;
      case 'cloak_reveal':
        this.renderCloakReveal(ev, u);
        break;
      case 'drone_launch':
        this.renderDroneLaunch(ev, u);
        break;
      default:
        break;
    }
  }

  private renderWeaponFire(
    entry: TimedEventEntry,
    age: number,
    u: number,
    getEntityPos?: EntityPositionLookup,
  ): void {
    const ev = entry.event;
    const weapon = ev.weaponId ?? 'pulse_laser';
    const isAttacker = ev.side !== 'defender';

    switch (weapon) {
      case 'beam_lance': {
        if (!this.resolveEndpoints(ev, true, getEntityPos)) return;
        const envelope = u < 0.14 ? u / 0.14 : Math.pow(1 - (u - 0.14) / 0.86, 1.35);
        const pulse = 0.88 + 0.12 * Math.sin(age * 45);
        const outerR = (0.75 + 0.35 * envelope) * pulse * envelope;
        const innerR = outerR * 0.38;

        // Outer volumetric glow sheath + white-hot core
        if (isAttacker) {
          this.pushBeamSegment(this.tmpStart, this.tmpEnd, outerR, 0.25 * envelope, 1.45 * envelope, 2.4 * envelope);
        } else {
          this.pushBeamSegment(this.tmpStart, this.tmpEnd, outerR, 2.35 * envelope, 0.95 * envelope, 0.2 * envelope);
        }
        this.pushBeamSegment(this.tmpStart, this.tmpEnd, innerR, 2.5 * envelope, 2.5 * envelope, 2.5 * envelope);

        // Muzzle glow & impact flare
        this.pushSphere(this.tmpStart, 1.15 * envelope, 1.6 * envelope, 2.0 * envelope, 2.4 * envelope);
        this.pushSphere(this.tmpEnd, (1.9 + 0.9 * Math.sin(age * 30)) * envelope, 2.5 * envelope, 2.1 * envelope, 1.6 * envelope);
        break;
      }

      case 'rail_artillery': {
        if (!this.resolveEndpoints(ev, false)) return;
        this.tmpDir.subVectors(this.tmpEnd, this.tmpStart);
        const dist = this.tmpDir.length();
        if (dist < 0.1) return;
        this.tmpDir.multiplyScalar(1 / dist);

        // Hyper-velocity slug travels in first 22% of duration
        if (u < 0.24) {
          const slugU = Math.min(1, u / 0.22);
          this.tmpPos.lerpVectors(this.tmpStart, this.tmpEnd, slugU);
          this.pushBolt(this.tmpPos, this.tmpDir, 0.9, Math.min(14, dist * 0.28), 2.5, 2.6, 2.9);
        }

        // Crisp bright cyan/white lingering ionization tracer line
        const fade = Math.pow(1 - u, 1.6);
        this.pushBeamSegment(this.tmpStart, this.tmpEnd, 0.38 * fade, 0.65 * fade, 1.9 * fade, 2.6 * fade);
        this.pushBeamSegment(this.tmpStart, this.tmpEnd, 0.14 * fade, 2.4 * fade, 2.5 * fade, 2.6 * fade);

        // Muzzle shock ring
        if (u < 0.45) {
          const mu = u / 0.45;
          this.tmpQuat.setFromUnitVectors(this.tmpZ, this.tmpDir);
          this.pushRing(this.tmpStart, this.tmpQuat, 1.2 + mu * 4.5, 1.2, 0.7 * (1 - mu), 2.1 * (1 - mu), 2.5 * (1 - mu));
        }

        // Kinetic impact burst after slug arrives
        if (u >= 0.2) {
          const iu = (u - 0.2) / 0.8;
          const ifx = Math.pow(1 - iu, 1.5);
          this.pushSphere(this.tmpEnd, 2.6 * (0.4 + iu * 1.1) * ifx, 2.5 * ifx, 2.2 * ifx, 1.8 * ifx);
        }
        break;
      }

      case 'heavy_torpedo': {
        if (!this.resolveEndpoints(ev, false)) return;
        this.tmpDir.subVectors(this.tmpEnd, this.tmpStart);
        const dist = this.tmpDir.length();
        if (dist < 0.1) return;
        this.tmpDir.multiplyScalar(1 / dist);

        // Subtle curved arc for dramatic torpedo flight
        const rng = new Mulberry32(entry.seed);
        const arcSide = rng.range(-1, 1) * Math.min(10, dist * 0.08);
        const arcUp = rng.range(-0.6, 0.8) * Math.min(8, dist * 0.06);
        this.tmpPerpA.crossVectors(this.tmpDir, this.tmpUp);
        if (this.tmpPerpA.lengthSq() < 0.01) this.tmpPerpA.set(1, 0, 0);
        this.tmpPerpA.normalize();

        if (u < 0.86) {
          const flightU = u / 0.86;
          // Accelerate smoothly like a rocket motor
          const eased = flightU * flightU * 0.35 + flightU * 0.65;
          const arcFactor = Math.sin(eased * Math.PI);
          this.tmpPos.lerpVectors(this.tmpStart, this.tmpEnd, eased);
          this.tmpPos.addScaledVector(this.tmpPerpA, arcSide * arcFactor);
          this.tmpPos.y += arcUp * arcFactor;

          // Bright warhead glow + thruster cone
          this.pushBolt(this.tmpPos, this.tmpDir, 1.15, 3.6, 2.6, 1.45, 0.45);
          this.pushSphere(this.tmpPos, 0.95, 2.6, 2.0, 1.1);

          // Segmented ion/smoke trail behind torpedo
          const trailSteps = 5;
          for (let s = 1; s <= trailSteps; s++) {
            const tu = Math.max(0, eased - s * 0.042);
            const tArc = Math.sin(tu * Math.PI);
            this.tmpPrev.lerpVectors(this.tmpStart, this.tmpEnd, tu);
            this.tmpPrev.addScaledVector(this.tmpPerpA, arcSide * tArc);
            this.tmpPrev.y += arcUp * tArc;
            const tf = (1 - s / (trailSteps + 1)) * 0.72;
            this.pushSphere(this.tmpPrev, 0.65 + s * 0.22, 1.3 * tf, 0.72 * tf, 0.32 * tf);
          }
        } else {
          // Torpedo detonation flash at impact
          const du = (u - 0.86) / 0.14;
          const fade = 1 - du;
          this.pushSphere(this.tmpEnd, 2.2 + du * 4.5, 2.6 * fade, 1.55 * fade, 0.45 * fade);
          this.tmpQuat.setFromUnitVectors(this.tmpZ, this.tmpDir);
          this.pushRing(this.tmpEnd, this.tmpQuat, 1.4 + du * 5.2, 1.0, 2.4 * fade, 1.3 * fade, 0.35 * fade);
        }
        break;
      }

      case 'disruptor_arc': {
        if (!this.resolveEndpoints(ev, true, getEntityPos)) return;
        this.renderLightningArc(entry.seed, age, u, this.tmpStart, this.tmpEnd, 1.0);
        // Crackling EMP ring around target hull
        const fade = 1 - u;
        this.tmpEuler.set(age * 4.5 + entry.seed, age * 3.1, 0);
        this.tmpQuat.setFromEuler(this.tmpEuler);
        this.pushRing(this.tmpEnd, this.tmpQuat, 2.0 + u * 4.2, 1.3, 0.25 * fade, 2.1 * fade, 2.3 * fade);
        break;
      }

      case 'flak_battery': {
        if (!this.resolveEndpoints(ev, false)) return;
        this.tmpDir.subVectors(this.tmpEnd, this.tmpStart);
        if (this.tmpDir.lengthSq() < 0.01) return;
        this.tmpDir.normalize();
        if (u < 0.55) {
          const fu = u / 0.55;
          this.tmpPos.lerpVectors(this.tmpStart, this.tmpEnd, fu);
          this.pushBolt(this.tmpPos, this.tmpDir, 0.7, 3.5, 2.5, 1.45, 0.35);
        } else {
          const bu = (u - 0.55) / 0.45;
          const fade = 1 - bu;
          this.pushSphere(this.tmpEnd, 1.8 + bu * 4.8, 2.2 * fade, 1.15 * fade, 0.25 * fade);
        }
        break;
      }

      case 'plasma_cannon': {
        if (!this.resolveEndpoints(ev, false)) return;
        this.tmpDir.subVectors(this.tmpEnd, this.tmpStart);
        if (this.tmpDir.lengthSq() < 0.01) return;
        this.tmpDir.normalize();
        if (u < 0.82) {
          const fu = u / 0.82;
          this.tmpPos.lerpVectors(this.tmpStart, this.tmpEnd, fu);
          if (isAttacker) {
            this.pushBolt(this.tmpPos, this.tmpDir, 0.95, 4.2, 0.5, 2.2, 2.5);
            this.pushSphere(this.tmpPos, 0.72, 1.6, 2.4, 2.6);
          } else {
            this.pushBolt(this.tmpPos, this.tmpDir, 0.95, 4.2, 2.5, 1.05, 0.25);
            this.pushSphere(this.tmpPos, 0.72, 2.6, 1.65, 0.6);
          }
        } else {
          const iu = (u - 0.82) / 0.18;
          const fade = 1 - iu;
          this.pushSphere(this.tmpEnd, 1.4 + iu * 2.4, 2.2 * fade, 1.45 * fade, 0.65 * fade);
        }
        break;
      }

      case 'pulse_laser':
      case 'drone_bay':
      default: {
        if (!this.resolveEndpoints(ev, false)) return;
        this.tmpDir.subVectors(this.tmpEnd, this.tmpStart);
        const dist = this.tmpDir.length();
        if (dist < 0.1) return;
        this.tmpDir.multiplyScalar(1 / dist);

        this.tmpPos.lerpVectors(this.tmpStart, this.tmpEnd, u);
        const boltLen = Math.min(7.5, Math.max(2.6, dist * 0.14));
        const fade = u > 0.85 ? (1 - u) / 0.15 : 1.0;

        if (isAttacker) {
          this.pushBolt(this.tmpPos, this.tmpDir, 0.44, boltLen, 0.45 * fade, 1.95 * fade, 2.55 * fade);
        } else {
          this.pushBolt(this.tmpPos, this.tmpDir, 0.44, boltLen, 2.5 * fade, 1.15 * fade, 0.25 * fade);
        }
        break;
      }
    }
  }

  private renderLightningArc(
    seed: number,
    age: number,
    u: number,
    start: THREE.Vector3,
    end: THREE.Vector3,
    intensity: number,
  ): void {
    const jitterTick = Math.floor(age / 0.055);
    const rng = new Mulberry32(seed ^ (jitterTick * 2654435761));
    const segments = 6;
    const fade = (1 - u * 0.85) * intensity;

    this.tmpDir.subVectors(end, start);
    const dist = this.tmpDir.length();
    if (dist < 0.2) return;
    this.tmpDir.multiplyScalar(1 / dist);

    this.tmpPerpA.crossVectors(this.tmpDir, this.tmpUp);
    if (this.tmpPerpA.lengthSq() < 0.01) this.tmpPerpA.set(1, 0, 0);
    this.tmpPerpA.normalize();
    this.tmpPerpB.crossVectors(this.tmpDir, this.tmpPerpA).normalize();

    const jitterAmp = Math.min(4.2, dist * 0.075);
    this.tmpPrev.copy(start);

    for (let s = 1; s <= segments; s++) {
      const t = s / segments;
      this.tmpNext.lerpVectors(start, end, t);
      if (s < segments) {
        const taper = Math.sin(t * Math.PI);
        this.tmpNext.addScaledVector(this.tmpPerpA, rng.range(-1, 1) * jitterAmp * taper);
        this.tmpNext.addScaledVector(this.tmpPerpB, rng.range(-1, 1) * jitterAmp * taper);
      }
      this.pushBeamSegment(this.tmpPrev, this.tmpNext, 0.34 * fade, 0.25 * fade, 2.2 * fade, 2.35 * fade);
      this.tmpPrev.copy(this.tmpNext);
    }
  }

  private renderFlakBurst(entry: TimedEventEntry, u: number): void {
    const ev = entry.event;
    this.tmpStart.set(ev.position[0], ev.position[1], ev.position[2]);
    const fade = Math.pow(1 - u, 1.35);

    // Expanding fiery orange/amber airburst shock sphere + hot flash core
    const radius = 2.8 + Math.pow(u, 0.55) * 14.5;
    this.pushSphere(this.tmpStart, radius, 1.65 * fade, 0.72 * fade, 0.14 * fade);
    if (u < 0.35) {
      const cu = 1 - u / 0.35;
      this.pushSphere(this.tmpStart, 2.6 * cu, 2.6 * cu, 2.1 * cu, 1.2 * cu);
    }

    // Crisp flak shockwave ring
    const rng = new Mulberry32(entry.seed);
    this.tmpEuler.set(rng.range(0, Math.PI), rng.range(0, Math.PI), 0);
    this.tmpQuat.setFromEuler(this.tmpEuler);
    this.pushRing(this.tmpStart, this.tmpQuat, 3.0 + u * 16.5, 1.15, 2.2 * fade, 1.1 * fade, 0.22 * fade);

    // Outward-flying shrapnel sparks
    const sparkCount = this.qualityScale < 0.7 ? 5 : 9;
    for (let i = 0; i < sparkCount; i++) {
      const theta = rng.range(0, Math.PI * 2);
      const phi = Math.acos(rng.range(-1, 1));
      this.tmpDir.set(
        Math.sin(phi) * Math.cos(theta),
        Math.cos(phi),
        Math.sin(phi) * Math.sin(theta),
      );
      const speed = rng.range(10, 22);
      this.tmpPos.copy(this.tmpStart).addScaledVector(this.tmpDir, u * speed);
      this.pushBolt(this.tmpPos, this.tmpDir, 0.38, 2.8 * fade, 2.5 * fade, 1.45 * fade, 0.35 * fade);
    }
  }

  private renderHackPulse(
    entry: TimedEventEntry,
    age: number,
    u: number,
    getEntityPos?: EntityPositionLookup,
  ): void {
    const ev = entry.event;
    const hasEnd = this.resolveEndpoints(ev, true, getEntityPos);
    const center = hasEnd ? this.tmpEnd : this.tmpStart;

    if (hasEnd && u < 0.65) {
      this.renderLightningArc(entry.seed, age, u / 0.65, this.tmpStart, this.tmpEnd, 1.25);
    }

    // Dual crackling EMP rings orbiting the hacked target hull
    const fade = Math.pow(1 - u, 1.1);
    for (let r = 0; r < 2; r++) {
      this.tmpEuler.set(
        age * (3.2 + r * 2.4) + r * 1.2,
        age * (2.6 - r * 1.5),
        r * Math.PI * 0.5,
      );
      this.tmpQuat.setFromEuler(this.tmpEuler);
      const radius = 3.2 + u * 7.5 + r * 1.4;
      this.pushRing(center, this.tmpQuat, radius, 1.4, 0.15 * fade, 2.35 * fade, 2.15 * fade);
    }
  }

  private renderShieldHit(ev: BattleEvent, u: number): void {
    this.tmpStart.set(ev.position[0], ev.position[1], ev.position[2]);
    const fade = 1 - u;
    this.pushSphere(this.tmpStart, 1.6 + u * 2.2, 0.35 * fade, 1.55 * fade, 2.45 * fade);
  }

  private renderShipExplosion(
    entry: TimedEventEntry,
    age: number,
    u: number,
    isCapital: boolean,
  ): void {
    const ev = entry.event;
    this.tmpStart.set(ev.position[0], ev.position[1], ev.position[2]);
    const rng = new Mulberry32(entry.seed);
    const scale = isCapital ? 2.85 : 1.0;

    // Stage 1: Blinding white-hot reactor core flash
    const coreEnd = isCapital ? 0.24 : 0.2;
    if (u < coreEnd) {
      const cu = u / coreEnd;
      const flashR = (isCapital ? 15.0 : 4.2) * Math.sin(cu * Math.PI);
      const brightness = 1 - cu * 0.35;
      this.pushSphere(
        this.tmpStart,
        Math.max(0.5, flashR),
        2.8 * brightness,
        2.65 * brightness,
        2.45 * brightness,
      );
    }

    // Capital-ship pre-rupture & secondary chained explosions along the hull
    if (isCapital && u < 0.55) {
      const subCount = 5;
      for (let s = 0; s < subCount; s++) {
        const subStart = s * 0.065;
        const subU = (u - subStart) / 0.28;
        if (subU < 0 || subU > 1) continue;
        const ox = rng.range(-10, 10);
        const oy = rng.range(-4, 4);
        const oz = rng.range(-10, 10);
        this.tmpPos.set(this.tmpStart.x + ox, this.tmpStart.y + oy, this.tmpStart.z + oz);
        const sf = Math.sin(subU * Math.PI);
        this.pushSphere(this.tmpPos, 4.8 * sf, 2.7 * sf, 1.7 * sf, 0.55 * sf);
      }
    }

    // Stage 2: Billowing golden-amber plasma fireball
    if (u < 0.72) {
      const fu = u / 0.72;
      const fireFade = Math.pow(1 - fu, 1.45);
      const fireR = (2.4 + Math.pow(fu, 0.45) * 6.5) * scale;
      this.pushSphere(
        this.tmpStart,
        fireR,
        2.35 * fireFade,
        1.15 * fireFade,
        0.24 * fireFade,
      );
      if (isCapital) {
        // Inner incandescent core inside the capital fireball
        this.pushSphere(
          this.tmpStart,
          fireR * 0.58,
          2.6 * fireFade,
          2.1 * fireFade,
          1.2 * fireFade,
        );
      }
    }

    // Expanding shockwave torus ring(s)
    if (u < 0.85) {
      const ru = u / 0.85;
      const rf = Math.pow(1 - ru, 1.35);
      const baseEulerX = rng.range(-0.6, 0.6) + Math.PI * 0.42;
      const baseEulerY = rng.range(0, Math.PI);
      this.tmpEuler.set(baseEulerX, baseEulerY, 0);
      this.tmpQuat.setFromEuler(this.tmpEuler);
      this.pushRing(
        this.tmpStart,
        this.tmpQuat,
        (2.0 + Math.pow(ru, 0.65) * 14.5) * scale,
        isCapital ? 1.1 : 0.9,
        (isCapital ? 1.4 : 2.4) * rf,
        (isCapital ? 2.15 : 1.4) * rf,
        (isCapital ? 2.7 : 0.45) * rf,
      );

      if (isCapital) {
        // Second perpendicular golden shockwave ring for epic silhouette from every angle
        this.tmpEuler.set(baseEulerX + Math.PI * 0.48, baseEulerY + 0.8, 0.4);
        this.tmpQuat.setFromEuler(this.tmpEuler);
        this.pushRing(
          this.tmpStart,
          this.tmpQuat,
          (1.6 + Math.pow(ru, 0.58) * 11.2) * scale,
          1.2,
          2.5 * rf,
          1.35 * rf,
          0.35 * rf,
        );
      }
    }

    // Stage 3: Tumbling molten hull debris & radial spark streaks
    const debrisRng = new Mulberry32(entry.seed ^ 0xa5a5a5a5);
    const debrisTotal = isCapital
      ? Math.round(24 * this.qualityScale)
      : Math.round(7 * this.qualityScale);

    const cool = Math.max(0.15, 1 - u * 0.92);
    const dragDist = age * (1 - 0.18 * u);

    for (let i = 0; i < debrisTotal; i++) {
      const theta = debrisRng.range(0, Math.PI * 2);
      const phi = Math.acos(debrisRng.range(-1, 1));
      const speed = debrisRng.range(isCapital ? 9 : 6, isCapital ? 28 : 16);
      this.tmpDir.set(
        Math.sin(phi) * Math.cos(theta),
        Math.cos(phi),
        Math.sin(phi) * Math.sin(theta),
      );
      this.tmpPos.copy(this.tmpStart).addScaledVector(this.tmpDir, dragDist * speed);

      const sizeBase = debrisRng.range(0.45, isCapital ? 2.2 : 0.95) * (1 - u * 0.65);
      const spin = debrisRng.range(1.5, 5.5);
      this.pushDebris(
        this.tmpPos,
        age * spin + i,
        age * spin * 0.7 + i * 2,
        age * spin * 0.5,
        sizeBase * 1.4,
        sizeBase * 0.45,
        sizeBase,
        1.6 * cool,
        0.75 * cool * cool,
        0.22 * cool * cool,
      );

      // Early glowing radial spark streaks
      if (u < 0.45 && i < (isCapital ? 12 : 4)) {
        const sf = 1 - u / 0.45;
        this.pushBolt(
          this.tmpPos,
          this.tmpDir,
          isCapital ? 0.65 : 0.32,
          (isCapital ? 7.5 : 3.2) * sf,
          2.6 * sf,
          1.7 * sf,
          0.6 * sf,
        );
      }
    }
  }

  private renderWarpIn(entry: TimedEventEntry, u: number): void {
    const ev = entry.event;
    this.tmpStart.set(ev.position[0], ev.position[1], ev.position[2]);
    const fade = Math.sin(u * Math.PI);

    // Bright blue-white FTL jump flash streak along X battle approach axis
    this.tmpDir.set(ev.side === 'defender' ? -1 : 1, 0, 0);
    this.pushBolt(
      this.tmpStart,
      this.tmpDir,
      1.35 * (1 - u * 0.5),
      26 * fade,
      1.35 * fade,
      2.15 * fade,
      2.9 * fade,
    );
    this.pushSphere(this.tmpStart, 3.8 * fade, 1.5 * fade, 2.2 * fade, 2.8 * fade);

    // Expanding/collapsing FTL ring perpendicular to approach vector
    this.tmpQuat.setFromUnitVectors(this.tmpZ, this.tmpDir);
    const ringR = 1.5 + Math.sin(u * Math.PI) * 7.2;
    this.pushRing(this.tmpStart, this.tmpQuat, ringR, 1.15, 0.9 * fade, 1.9 * fade, 2.8 * fade);
  }

  private renderCloakReveal(ev: BattleEvent, u: number): void {
    this.tmpStart.set(ev.position[0], ev.position[1], ev.position[2]);
    const fade = 1 - u;
    this.pushSphere(this.tmpStart, 2.5 + u * 5.2, 0.35 * fade, 1.85 * fade, 2.5 * fade);
    this.tmpEuler.set(Math.PI * 0.5, u * 3.0, 0);
    this.tmpQuat.setFromEuler(this.tmpEuler);
    this.pushRing(this.tmpStart, this.tmpQuat, 2.0 + u * 6.0, 1.0, 0.45 * fade, 2.1 * fade, 2.6 * fade);
  }

  private renderDroneLaunch(ev: BattleEvent, u: number): void {
    this.tmpStart.set(ev.position[0], ev.position[1], ev.position[2]);
    const fade = Math.sin(u * Math.PI);
    this.tmpEuler.set(0, Math.PI * 0.5, 0);
    this.tmpQuat.setFromEuler(this.tmpEuler);
    this.pushRing(this.tmpStart, this.tmpQuat, 4.0 + u * 7.5, 1.1, 0.2 * fade, 2.2 * fade, 1.75 * fade);
  }

  public dispose(): void {
    this.entries = [];
    for (const d of this.disposables) {
      d.dispose();
    }
    this.disposables.length = 0;
  }
}

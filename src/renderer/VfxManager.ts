import * as THREE from 'three';
import { hashStringSeed, Mulberry32 } from '../core/prng';
import { BattleEvent, BattleEventType, GraphicsQuality, WeaponId } from '../core/types';
import {
  createExplosionFireballMaterial,
  createVfxSpriteTextures,
  createVolumetricBeamMaterial,
  VfxSpriteTextures,
} from './ProceduralTextureFactory';

export type EntityPositionLookup = (entityId: string, out: THREE.Vector3) => boolean;

export interface VfxSpatialLookups {
  getEntityPos?: EntityPositionLookup;
  getMuzzlePos?: (entityId: string, seed: number, out: THREE.Vector3) => boolean;
  getSurfaceHitPos?: (
    targetId: string,
    localOffset: [number, number, number] | undefined,
    fromWorld: THREE.Vector3,
    out: THREE.Vector3,
  ) => boolean;
}

export interface ExplosionFlashInfo {
  active: boolean;
  position: THREE.Vector3;
  intensity: number;
  color: THREE.Color;
}

interface TimedEventEntry {
  event: BattleEvent;
  duration: number;
  seed: number;
}

interface ShaderBeamSlot {
  mesh: THREE.Mesh;
  material: THREE.ShaderMaterial;
}

interface FireballSlot {
  mesh: THREE.Mesh;
  material: THREE.ShaderMaterial;
}

const MAX_EVENT_DURATION = 5.2;

function getEventDuration(event: BattleEvent): number {
  switch (event.type) {
    case 'capital_destroyed':
      return 5.0;
    case 'ship_destroyed':
      return 2.6;
    case 'module_destroyed':
      return 1.85;
    case 'module_damaged':
      return 1.15;
    case 'hull_breach':
      return 1.05;
    case 'warp_in':
      return 1.25;
    case 'hack_pulse':
      return 1.45;
    case 'cloak_reveal':
      return 0.9;
    case 'flak_burst':
      return 0.9;
    case 'shield_hit':
      return 0.42;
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
      return 1.2;
    case 'beam_lance':
      return 0.78;
    case 'rail_artillery':
      return 0.7;
    case 'disruptor_arc':
      return 0.65;
    case 'flak_battery':
      return 0.58;
    case 'plasma_cannon':
      return 0.5;
    case 'pulse_laser':
    case 'drone_bay':
    default:
      return 0.32;
  }
}

const VISUAL_EVENT_TYPES = new Set<BattleEventType>([
  'weapon_fire',
  'flak_burst',
  'shield_hit',
  'hull_breach',
  'module_damaged',
  'module_destroyed',
  'hack_pulse',
  'cloak_reveal',
  'warp_in',
  'drone_launch',
  'ship_destroyed',
  'capital_destroyed',
]);

export class VfxManager {
  public readonly group = new THREE.Group();
  public readonly lastExplosionFlash: ExplosionFlashInfo = {
    active: false,
    position: new THREE.Vector3(),
    intensity: 0,
    color: new THREE.Color('#ffaa55'),
  };

  private readonly sprites: VfxSpriteTextures;

  private readonly boltPool: THREE.InstancedMesh;
  private readonly beamPool: THREE.InstancedMesh;
  private readonly spherePool: THREE.InstancedMesh;
  private readonly ringPool: THREE.InstancedMesh;
  private readonly debrisPool: THREE.InstancedMesh;
  private readonly flarePool: THREE.InstancedMesh;
  private readonly smokePool: THREE.InstancedMesh;

  private readonly shaderBeamSlots: ShaderBeamSlot[] = [];
  private readonly fireballSlots: FireballSlot[] = [];

  private readonly maxBolts = 760;
  private readonly maxBeams = 280;
  private readonly maxSpheres = 360;
  private readonly maxRings = 260;
  private readonly maxDebris = 460;
  private readonly maxFlares = 180;
  private readonly maxSmoke = 320;
  private readonly maxShaderBeams = 28;
  private readonly maxFireballs = 16;

  private boltCount = 0;
  private beamCount = 0;
  private sphereCount = 0;
  private ringCount = 0;
  private debrisCount = 0;
  private flareCount = 0;
  private smokeCount = 0;
  private shaderBeamCount = 0;
  private fireballCount = 0;

  private qualityScale = 1.0;
  private preRenderBoost = false;
  private entries: TimedEventEntry[] = [];

  private readonly cameraQuat = new THREE.Quaternion();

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
  private readonly tmpY = new THREE.Vector3(0, 1, 0);
  private readonly tmpZ = new THREE.Vector3(0, 0, 1);
  private readonly tmpEuler = new THREE.Euler();
  private readonly tmpPerpA = new THREE.Vector3();
  private readonly tmpPerpB = new THREE.Vector3();
  private readonly tmpMid = new THREE.Vector3();
  private readonly tmpPrev = new THREE.Vector3();
  private readonly tmpNext = new THREE.Vector3();
  private readonly tmpFork = new THREE.Vector3();
  private readonly tmpRotQuat = new THREE.Quaternion();

  private readonly disposables: Array<{ dispose: () => void }> = [];

  constructor() {
    this.group.name = 'battle_vfx';
    this.sprites = createVfxSpriteTextures();
    this.disposables.push(this.sprites);

    // 1. Bolt pool (elongated glowing projectile along +Z)
    const boltGeo = new THREE.CylinderGeometry(0.16, 0.24, 1.0, 8);
    boltGeo.rotateX(Math.PI / 2);
    const boltMat = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      transparent: true,
      opacity: 0.96,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      toneMapped: false,
    });
    this.boltPool = this.makePool(boltGeo, boltMat, this.maxBolts);

    // 2. Beam pool (unit cylinder along +Z for rail tracers, lightning forks, secondary rays)
    const beamGeo = new THREE.CylinderGeometry(0.5, 0.5, 1.0, 10, 1, true);
    beamGeo.rotateX(Math.PI / 2);
    const beamMat = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      transparent: true,
      opacity: 0.9,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      side: THREE.DoubleSide,
      toneMapped: false,
    });
    this.beamPool = this.makePool(beamGeo, beamMat, this.maxBeams);

    // 3. Sphere pool (flashes, plasma cores, flak puffs)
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

    // 4. Ring pool (shockwaves, railgun Mach cones, EMP rings, warp rings)
    const ringGeo = new THREE.TorusGeometry(1.0, 0.08, 10, 32);
    const ringMat = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      transparent: true,
      opacity: 0.92,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      toneMapped: false,
    });
    this.ringPool = this.makePool(ringGeo, ringMat, this.maxRings);

    // 5. Tumbling glowing hull armor debris pool
    const debrisGeo = new THREE.DodecahedronGeometry(0.55, 0);
    const debrisMat = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      emissive: 0xff6b22,
      emissiveIntensity: 1.05,
      metalness: 0.72,
      roughness: 0.38,
      flatShading: true,
    });
    this.debrisPool = this.makePool(debrisGeo, debrisMat, this.maxDebris);

    // 6. Camera-facing anamorphic lens flare / muzzle flash billboard pool
    const quadGeo = new THREE.PlaneGeometry(1.0, 1.0);
    const flareMat = new THREE.MeshBasicMaterial({
      map: this.sprites.flare,
      color: 0xffffff,
      transparent: true,
      opacity: 0.95,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      toneMapped: false,
    });
    this.flarePool = this.makePool(quadGeo, flareMat, this.maxFlares);

    // 7. Camera-facing soft billowing smoke & ionized venting pool
    const smokeGeo = new THREE.PlaneGeometry(1.0, 1.0);
    const smokeMat = new THREE.MeshBasicMaterial({
      map: this.sprites.smokePuff,
      color: 0xffffff,
      transparent: true,
      opacity: 0.58,
      blending: THREE.NormalBlending,
      depthWrite: false,
    });
    this.smokePool = this.makePool(smokeGeo, smokeMat, this.maxSmoke);

    // 8. Volumetric GLSL Plasma Beam slots (for hyper-realistic Beam Lances)
    const volBeamGeo = new THREE.CylinderGeometry(1.0, 1.0, 1.0, 16, 1, true);
    this.disposables.push(volBeamGeo);
    for (let i = 0; i < this.maxShaderBeams; i++) {
      const mat = createVolumetricBeamMaterial();
      this.disposables.push(mat);
      const mesh = new THREE.Mesh(volBeamGeo, mat);
      mesh.visible = false;
      mesh.frustumCulled = false;
      this.group.add(mesh);
      this.shaderBeamSlots.push({ mesh, material: mat });
    }

    // 9. Volumetric FBM Blackbody Fireball slots (for capital & heavy detonations)
    const fbGeo = new THREE.IcosahedronGeometry(1.0, 3);
    this.disposables.push(fbGeo);
    for (let i = 0; i < this.maxFireballs; i++) {
      const mat = createExplosionFireballMaterial();
      this.disposables.push(mat);
      const mesh = new THREE.Mesh(fbGeo, mat);
      mesh.visible = false;
      mesh.frustumCulled = false;
      this.group.add(mesh);
      this.fireballSlots.push({ mesh, material: mat });
    }

    this.group.add(
      this.smokePool,
      this.boltPool,
      this.beamPool,
      this.spherePool,
      this.ringPool,
      this.debrisPool,
      this.flarePool,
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

  public setPreRenderBoost(enabled: boolean): void {
    this.preRenderBoost = enabled;
  }

  private getEffectiveScale(): number {
    return this.preRenderBoost ? 1.0 : this.qualityScale;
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
    this.flarePool.count = 0;
    this.smokePool.count = 0;
    for (const s of this.shaderBeamSlots) s.mesh.visible = false;
    for (const f of this.fireballSlots) f.mesh.visible = false;
    this.lastExplosionFlash.active = false;
    this.lastExplosionFlash.intensity = 0;
  }

  /**
   * Begins a new deterministic VFX frame. Call before update() and any emitDamageVent() calls.
   */
  public beginFrame(cameraQuat?: THREE.Quaternion): void {
    this.boltCount = 0;
    this.beamCount = 0;
    this.sphereCount = 0;
    this.ringCount = 0;
    this.debrisCount = 0;
    this.flareCount = 0;
    this.smokeCount = 0;
    this.shaderBeamCount = 0;
    this.fireballCount = 0;
    this.lastExplosionFlash.active = false;
    this.lastExplosionFlash.intensity = 0;

    if (cameraQuat) {
      this.cameraQuat.copy(cameraQuat);
    } else {
      this.cameraQuat.identity();
    }
  }

  /**
   * Deterministic persistent fire/spark/smoke venting attached to damaged hull breaches or broken subsystems.
   */
  public emitDamageVent(
    worldPos: THREE.Vector3,
    worldNormal: THREE.Vector3,
    timeSec: number,
    seed: number,
    severity: number, // 0.3..1.4
    includeFire = true,
  ): void {
    const scale = this.getEffectiveScale();
    if (scale < 0.55 && (seed & 1) === 1) return;

    // 2-3 deterministically cycling smoke puffs drifting outward along surface normal
    const puffCount = this.preRenderBoost ? 3 : scale >= 0.8 ? 2 : 1;
    const cycle = 1.65;
    for (let i = 0; i < puffCount; i++) {
      const phase = ((timeSec * 0.85 + seed * 0.37 + i / puffCount) % cycle) / cycle;
      const dist = phase * (2.6 + severity * 2.4);
      const lateral = Math.sin(timeSec * 2.2 + seed + i * 3.1) * 0.45 * phase;
      this.tmpPos
        .copy(worldPos)
        .addScaledVector(worldNormal, dist)
        .add(this.tmpPerpA.set(lateral, phase * 0.55, -lateral * 0.7));

      const puffSize = (0.75 + phase * 2.35) * severity;
      const fade = Math.sin(phase * Math.PI);
      const shade = 0.14 + 0.18 * (1 - phase);
      this.pushSmoke(
        this.tmpPos,
        puffSize,
        timeSec * 0.6 + seed + i,
        shade + (includeFire && phase < 0.25 ? 0.35 : 0),
        shade * 0.92 + (includeFire && phase < 0.25 ? 0.12 : 0),
        shade * 0.88,
      );

      // Flickering flame/spark tongue at vent root
      if (includeFire && i === 0) {
        const flicker = 0.65 + 0.35 * Math.sin(timeSec * 28.0 + seed * 7.1);
        this.tmpPos.copy(worldPos).addScaledVector(worldNormal, 0.25 * severity);
        this.pushFlare(
          this.tmpPos,
          (0.9 + 0.65 * severity) * flicker,
          2.6 * flicker * fade + 1.1,
          1.15 * flicker,
          0.28 * flicker,
        );
      }
    }

    // Periodic bright electrical/molten spark burst shooting out of the damaged module
    const sparkCycle = 0.75;
    const sPhase = ((timeSec + seed * 0.19) % sparkCycle) / sparkCycle;
    if (sPhase < 0.55) {
      const su = sPhase / 0.55;
      const rng = new Mulberry32(seed ^ Math.floor((timeSec + seed * 0.19) / sparkCycle));
      const sparkCount = this.preRenderBoost ? 3 : 2;
      for (let k = 0; k < sparkCount; k++) {
        this.tmpDir
          .copy(worldNormal)
          .add(this.tmpPerpB.set(rng.range(-0.65, 0.65), rng.range(-0.65, 0.65), rng.range(-0.65, 0.65)))
          .normalize();
        const speed = rng.range(3.5, 8.5) * severity;
        this.tmpPos.copy(worldPos).addScaledVector(this.tmpDir, su * speed);
        const sf = 1 - su;
        this.pushBolt(
          this.tmpPos,
          this.tmpDir,
          0.16 * severity,
          (0.95 + severity * 0.75) * sf,
          2.8 * sf,
          1.85 * sf,
          0.55 * sf,
        );
      }
    }
  }

  public update(
    timeSec: number,
    lookups?: VfxSpatialLookups | EntityPositionLookup,
    cameraQuat?: THREE.Quaternion,
    autoBeginAndFlush = true,
  ): void {
    const resolvedLookups: VfxSpatialLookups =
      typeof lookups === 'function' ? { getEntityPos: lookups } : (lookups ?? {});

    if (autoBeginAndFlush) {
      this.beginFrame(cameraQuat);
    }

    if (this.entries.length > 0) {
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
        this.renderEvent(entry, timeSec, age, u, resolvedLookups);
      }
    }

    if (autoBeginAndFlush) {
      this.flushPools();
    }
  }

  public flushPools(): void {
    this.commitPool(this.boltPool, this.boltCount);
    this.commitPool(this.beamPool, this.beamCount);
    this.commitPool(this.spherePool, this.sphereCount);
    this.commitPool(this.ringPool, this.ringCount);
    this.commitPool(this.debrisPool, this.debrisCount);
    this.commitPool(this.flarePool, this.flareCount);
    this.commitPool(this.smokePool, this.smokeCount);

    for (let i = this.shaderBeamCount; i < this.shaderBeamSlots.length; i++) {
      this.shaderBeamSlots[i].mesh.visible = false;
    }
    for (let i = this.fireballCount; i < this.fireballSlots.length; i++) {
      this.fireballSlots[i].mesh.visible = false;
    }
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

  private pushVolumetricBeam(
    start: THREE.Vector3,
    end: THREE.Vector3,
    radius: number,
    timeSec: number,
    intensity: number,
    outerR: number,
    outerG: number,
    outerB: number,
  ): boolean {
    if (this.shaderBeamCount >= this.shaderBeamSlots.length) return false;
    this.tmpDir.subVectors(end, start);
    const len = this.tmpDir.length();
    if (len < 0.08) return true;
    this.tmpDir.multiplyScalar(1 / len);
    this.tmpMid.addVectors(start, end).multiplyScalar(0.5);

    const slot = this.shaderBeamSlots[this.shaderBeamCount++];
    slot.mesh.visible = true;
    slot.mesh.position.copy(this.tmpMid);
    slot.mesh.quaternion.setFromUnitVectors(this.tmpY, this.tmpDir);
    slot.mesh.scale.set(radius, len, radius);
    slot.material.uniforms.uTime.value = timeSec;
    slot.material.uniforms.uIntensity.value = intensity;
    slot.material.uniforms.uOuterColor.value.setRGB(outerR, outerG, outerB);
    return true;
  }

  private pushFireball(
    pos: THREE.Vector3,
    radius: number,
    timeSec: number,
    progress: number,
    seed: number,
  ): boolean {
    if (this.fireballCount >= this.fireballSlots.length || radius <= 0.05) return false;
    const slot = this.fireballSlots[this.fireballCount++];
    slot.mesh.visible = true;
    slot.mesh.position.copy(pos);
    slot.mesh.scale.setScalar(radius);
    slot.material.uniforms.uTime.value = timeSec;
    slot.material.uniforms.uProgress.value = progress;
    slot.material.uniforms.uSeed.value = (seed % 997) * 0.13;
    return true;
  }

  private pushFlare(
    pos: THREE.Vector3,
    size: number,
    r: number,
    g: number,
    b: number,
    aspectX = 1.65,
  ): void {
    const cap = Math.floor(this.maxFlares * this.getEffectiveScale());
    if (this.flareCount >= cap || size <= 0.02) return;
    this.tmpScale.set(size * aspectX, size, 1);
    this.tmpMat.compose(pos, this.cameraQuat, this.tmpScale);
    this.flarePool.setMatrixAt(this.flareCount, this.tmpMat);
    this.tmpColor.setRGB(r, g, b);
    this.flarePool.setColorAt(this.flareCount, this.tmpColor);
    this.flareCount++;
  }

  private pushSmoke(
    pos: THREE.Vector3,
    size: number,
    rollRad: number,
    r: number,
    g: number,
    b: number,
  ): void {
    const cap = Math.floor(this.maxSmoke * this.getEffectiveScale());
    if (this.smokeCount >= cap || size <= 0.02) return;
    this.tmpRotQuat.setFromAxisAngle(this.tmpZ, rollRad);
    this.tmpQuat.copy(this.cameraQuat).multiply(this.tmpRotQuat);
    this.tmpScale.set(size, size, 1);
    this.tmpMat.compose(pos, this.tmpQuat, this.tmpScale);
    this.smokePool.setMatrixAt(this.smokeCount, this.tmpMat);
    this.tmpColor.setRGB(r, g, b);
    this.smokePool.setColorAt(this.smokeCount, this.tmpColor);
    this.smokeCount++;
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
    const cap = Math.floor(this.maxBolts * this.getEffectiveScale());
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
    const cap = Math.floor(this.maxBeams * this.getEffectiveScale());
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
    const cap = Math.floor(this.maxSpheres * this.getEffectiveScale());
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
    const cap = Math.floor(this.maxRings * this.getEffectiveScale());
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
    const cap = Math.floor(this.maxDebris * this.getEffectiveScale());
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
    seed: number,
    liveTrack: boolean,
    lookups: VfxSpatialLookups,
  ): boolean {
    let hasStart = false;
    if (liveTrack && ev.actorId) {
      if (lookups.getMuzzlePos) {
        hasStart = lookups.getMuzzlePos(ev.actorId, seed, this.tmpStart);
      }
      if (!hasStart && lookups.getEntityPos) {
        hasStart = lookups.getEntityPos(ev.actorId, this.tmpStart);
      }
    }
    if (!hasStart) {
      this.tmpStart.set(ev.position[0], ev.position[1], ev.position[2]);
    }

    let hasEnd = false;
    if (liveTrack && ev.targetId) {
      if (lookups.getSurfaceHitPos) {
        hasEnd = lookups.getSurfaceHitPos(ev.targetId, ev.localHitOffset, this.tmpStart, this.tmpEnd);
      }
      if (!hasEnd && lookups.getEntityPos) {
        hasEnd = lookups.getEntityPos(ev.targetId, this.tmpEnd);
      }
    }
    if (!hasEnd && ev.targetPosition) {
      this.tmpEnd.set(ev.targetPosition[0], ev.targetPosition[1], ev.targetPosition[2]);
      hasEnd = true;
    }
    return hasEnd;
  }

  private renderEvent(
    entry: TimedEventEntry,
    timeSec: number,
    age: number,
    u: number,
    lookups: VfxSpatialLookups,
  ): void {
    const ev = entry.event;

    switch (ev.type) {
      case 'weapon_fire':
        this.renderWeaponFire(entry, timeSec, age, u, lookups);
        break;
      case 'flak_burst':
        this.renderFlakBurst(entry, u);
        break;
      case 'hack_pulse':
        this.renderHackPulse(entry, age, u, lookups);
        break;
      case 'shield_hit':
        this.renderShieldHit(ev, u, lookups);
        break;
      case 'hull_breach':
        this.renderHullBreach(entry, age, u, lookups);
        break;
      case 'module_damaged':
        this.renderModuleHit(entry, age, u, false, lookups);
        break;
      case 'module_destroyed':
        this.renderModuleHit(entry, age, u, true, lookups);
        break;
      case 'ship_destroyed':
        this.renderShipExplosion(entry, timeSec, age, u, false);
        break;
      case 'capital_destroyed':
        this.renderShipExplosion(entry, timeSec, age, u, true);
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
    timeSec: number,
    age: number,
    u: number,
    lookups: VfxSpatialLookups,
  ): void {
    const ev = entry.event;
    const weapon = ev.weaponId ?? 'pulse_laser';
    const isAttacker = ev.side !== 'defender';

    switch (weapon) {
      case 'beam_lance': {
        if (!this.resolveEndpoints(ev, entry.seed, true, lookups)) return;
        const charge = u < 0.12 ? u / 0.12 : 1.0;
        const envelope = u < 0.14 ? u / 0.14 : Math.pow(1 - (u - 0.14) / 0.86, 1.25);
        const pulse = 0.88 + 0.12 * Math.sin(age * 48);
        const outerR = (1.05 + 0.45 * envelope) * pulse * Math.max(0.25, envelope);

        // Volumetric GLSL plasma beam (falls back to instanced cylinders if >28 concurrent beams)
        const usedVol = this.pushVolumetricBeam(
          this.tmpStart,
          this.tmpEnd,
          outerR,
          timeSec,
          envelope * 1.15,
          isAttacker ? 0.22 : 2.1,
          isAttacker ? 1.25 : 0.78,
          isAttacker ? 2.55 : 0.18,
        );
        if (!usedVol) {
          if (isAttacker) {
            this.pushBeamSegment(this.tmpStart, this.tmpEnd, outerR * 0.75, 0.25 * envelope, 1.45 * envelope, 2.5 * envelope);
          } else {
            this.pushBeamSegment(this.tmpStart, this.tmpEnd, outerR * 0.75, 2.4 * envelope, 0.92 * envelope, 0.18 * envelope);
          }
          this.pushBeamSegment(this.tmpStart, this.tmpEnd, outerR * 0.3, 2.8 * envelope, 2.8 * envelope, 2.8 * envelope);
        }

        // Intense anamorphic muzzle charge flare + blazing molten impact flare on hull
        this.pushFlare(
          this.tmpStart,
          (3.2 + 2.2 * charge) * envelope,
          isAttacker ? 1.1 * envelope : 2.6 * envelope,
          isAttacker ? 2.1 * envelope : 1.55 * envelope,
          isAttacker ? 2.9 * envelope : 0.75 * envelope,
          1.9,
        );
        this.pushFlare(
          this.tmpEnd,
          (5.2 + 2.6 * Math.sin(age * 36)) * envelope,
          3.2 * envelope,
          2.2 * envelope,
          1.3 * envelope,
          1.75,
        );
        this.pushSphere(this.tmpEnd, (1.45 + 0.65 * Math.sin(age * 30)) * envelope, 2.9 * envelope, 2.1 * envelope, 1.2 * envelope);

        // Continuous molten slag sparks spraying off target surface during beam contact
        const rng = new Mulberry32(entry.seed ^ Math.floor(age * 16));
        const sparkCount = this.preRenderBoost ? 6 : 4;
        this.tmpDir.subVectors(this.tmpStart, this.tmpEnd).normalize();
        for (let k = 0; k < sparkCount; k++) {
          this.tmpPerpA
            .copy(this.tmpDir)
            .add(this.tmpPerpB.set(rng.range(-0.9, 0.9), rng.range(-0.9, 0.9), rng.range(-0.9, 0.9)))
            .normalize();
          const dist = rng.range(1.2, 6.8) * envelope;
          this.tmpPos.copy(this.tmpEnd).addScaledVector(this.tmpPerpA, dist);
          this.pushBolt(
            this.tmpPos,
            this.tmpPerpA,
            0.22 * envelope,
            2.1 * envelope,
            3.0 * envelope,
            1.95 * envelope,
            0.75 * envelope,
          );
        }
        break;
      }

      case 'rail_artillery': {
        if (!this.resolveEndpoints(ev, entry.seed, false, lookups)) return;
        this.tmpDir.subVectors(this.tmpEnd, this.tmpStart);
        const dist = this.tmpDir.length();
        if (dist < 0.1) return;
        this.tmpDir.multiplyScalar(1 / dist);
        this.tmpQuat.setFromUnitVectors(this.tmpZ, this.tmpDir);

        // Hyper-velocity incandescent kinetic slug
        if (u < 0.24) {
          const slugU = Math.min(1, u / 0.22);
          this.tmpPos.lerpVectors(this.tmpStart, this.tmpEnd, slugU);
          this.pushBolt(this.tmpPos, this.tmpDir, 1.05, Math.min(16, dist * 0.3), 3.1, 3.15, 3.5);
          this.pushFlare(this.tmpPos, 4.6, 1.8, 2.5, 3.4, 2.2);
        }

        // Lingering ionized plasma wake + bright filament core
        const fade = Math.pow(1 - u, 1.55);
        this.pushBeamSegment(this.tmpStart, this.tmpEnd, 0.48 * fade, 0.65 * fade, 1.95 * fade, 2.9 * fade);
        this.pushBeamSegment(this.tmpStart, this.tmpEnd, 0.16 * fade, 2.8 * fade, 2.9 * fade, 3.1 * fade);

        // 5 staggered expanding Mach/ionization shockwave rings along the shot path
        const ringCount = this.preRenderBoost ? 6 : 4;
        for (let r = 0; r < ringCount; r++) {
          const frac = (r / ringCount) * 0.85;
          const arriveU = frac * 0.22;
          if (u < arriveU) continue;
          const ru = Math.min(1, (u - arriveU) / 0.55);
          if (ru >= 1) continue;
          const rf = Math.pow(1 - ru, 1.4);
          this.tmpPos.lerpVectors(this.tmpStart, this.tmpEnd, frac);
          this.pushRing(
            this.tmpPos,
            this.tmpQuat,
            (0.9 + ru * (r === 0 ? 5.8 : 3.4)),
            1.15,
            0.85 * rf,
            2.25 * rf,
            3.0 * rf,
          );
        }

        // Blinding barrel muzzle flare
        if (u < 0.28) {
          const mf = 1 - u / 0.28;
          this.pushFlare(this.tmpStart, 6.2 * mf, 1.6 * mf, 2.4 * mf, 3.2 * mf, 2.3);
        }

        // Violent kinetic impact + armor-piercing exit spall debris
        if (u >= 0.2) {
          const iu = (u - 0.2) / 0.8;
          const ifx = Math.pow(1 - iu, 1.45);
          this.pushFlare(this.tmpEnd, 7.2 * ifx, 3.1 * ifx, 2.4 * ifx, 1.6 * ifx, 2.0);
          this.pushSphere(this.tmpEnd, 2.8 * (0.4 + iu * 1.15) * ifx, 2.8 * ifx, 2.3 * ifx, 1.8 * ifx);
          const spallRng = new Mulberry32(entry.seed ^ 0x55aa);
          for (let s = 0; s < 5; s++) {
            this.tmpPerpA
              .copy(this.tmpDir)
              .add(this.tmpPerpB.set(spallRng.range(-0.6, 0.6), spallRng.range(-0.6, 0.6), spallRng.range(-0.6, 0.6)))
              .normalize();
            this.tmpPos.copy(this.tmpEnd).addScaledVector(this.tmpPerpA, iu * spallRng.range(8, 18));
            this.pushBolt(this.tmpPos, this.tmpPerpA, 0.28, 3.2 * ifx, 3.0 * ifx, 2.0 * ifx, 0.8 * ifx);
          }
        }
        break;
      }

      case 'heavy_torpedo': {
        if (!this.resolveEndpoints(ev, entry.seed, false, lookups)) return;
        this.tmpDir.subVectors(this.tmpEnd, this.tmpStart);
        const dist = this.tmpDir.length();
        if (dist < 0.1) return;
        this.tmpDir.multiplyScalar(1 / dist);

        // Corkscrew + curved arc trajectory for unmistakable cinematic missile salvos
        const rng = new Mulberry32(entry.seed);
        const arcSide = rng.range(-1, 1) * Math.min(11, dist * 0.085);
        const arcUp = rng.range(-0.6, 0.85) * Math.min(9, dist * 0.065);
        const helixAmp = Math.min(2.6, dist * 0.022);
        const helixPhase = rng.range(0, Math.PI * 2);
        const helixTurns = rng.range(2.2, 3.6) * Math.PI * 2;

        this.tmpPerpA.crossVectors(this.tmpDir, this.tmpUp);
        if (this.tmpPerpA.lengthSq() < 0.01) this.tmpPerpA.set(1, 0, 0);
        this.tmpPerpA.normalize();
        this.tmpPerpB.crossVectors(this.tmpDir, this.tmpPerpA).normalize();

        const evalPos = (tNorm: number, out: THREE.Vector3) => {
          const arcF = Math.sin(tNorm * Math.PI);
          const spiralF = Math.sin(tNorm * Math.PI);
          out.lerpVectors(this.tmpStart, this.tmpEnd, tNorm);
          out.addScaledVector(this.tmpPerpA, arcSide * arcF + Math.cos(tNorm * helixTurns + helixPhase) * helixAmp * spiralF);
          out.addScaledVector(this.tmpPerpB, arcUp * arcF + Math.sin(tNorm * helixTurns + helixPhase) * helixAmp * spiralF);
        };

        if (u < 0.84) {
          const flightU = u / 0.84;
          const eased = flightU * flightU * 0.35 + flightU * 0.65;
          evalPos(eased, this.tmpPos);
          evalPos(Math.max(0, eased - 0.02), this.tmpPrev);
          this.tmpFork.subVectors(this.tmpPos, this.tmpPrev).normalize();

          // Glowing warhead + thruster flare
          this.pushBolt(this.tmpPos, this.tmpFork, 1.2, 3.9, 2.9, 1.55, 0.45);
          this.pushFlare(this.tmpPos, 3.8, 3.0, 1.85, 0.7, 1.4);

          // Billowing soft smoke + glowing ion exhaust ribbon behind torpedo
          const trailSteps = this.preRenderBoost ? 9 : 6;
          for (let s = 1; s <= trailSteps; s++) {
            const tu = Math.max(0, eased - s * 0.036);
            evalPos(tu, this.tmpPrev);
            const tf = 1 - s / (trailSteps + 1);
            this.pushSmoke(
              this.tmpPrev,
              1.1 + s * 0.48,
              s * 0.7 + entry.seed,
              0.42 * tf + 0.16,
              0.26 * tf + 0.14,
              0.2 * tf + 0.15,
            );
            if (s <= 3) {
              this.pushSphere(this.tmpPrev, 0.55 + s * 0.16, 1.9 * tf, 0.95 * tf, 0.3 * tf);
            }
          }
        } else {
          // Massive torpedo plasma detonation + dual shockwave rings + smoke plume
          const du = (u - 0.84) / 0.16;
          const fade = 1 - du;
          this.pushFireball(this.tmpEnd, 2.8 + du * 6.2, timeSec, du, entry.seed);
          this.pushFlare(this.tmpEnd, 9.5 * fade, 3.2 * fade, 1.8 * fade, 0.65 * fade, 1.9);
          this.tmpQuat.setFromUnitVectors(this.tmpZ, this.tmpDir);
          this.pushRing(this.tmpEnd, this.tmpQuat, 1.8 + du * 6.8, 1.15, 2.8 * fade, 1.45 * fade, 0.35 * fade);
        }
        break;
      }

      case 'disruptor_arc': {
        if (!this.resolveEndpoints(ev, entry.seed, true, lookups)) return;
        this.renderLightningArc(entry.seed, age, u, this.tmpStart, this.tmpEnd, 1.15, true);
        const fade = 1 - u;
        this.pushFlare(this.tmpEnd, 4.4 * fade, 0.35 * fade, 2.6 * fade, 2.8 * fade, 1.6);
        this.tmpEuler.set(age * 4.5 + entry.seed, age * 3.1, 0);
        this.tmpQuat.setFromEuler(this.tmpEuler);
        this.pushRing(this.tmpEnd, this.tmpQuat, 2.2 + u * 4.6, 1.3, 0.25 * fade, 2.35 * fade, 2.6 * fade);
        break;
      }

      case 'flak_battery': {
        if (!this.resolveEndpoints(ev, entry.seed, false, lookups)) return;
        this.tmpDir.subVectors(this.tmpEnd, this.tmpStart);
        if (this.tmpDir.lengthSq() < 0.01) return;
        this.tmpDir.normalize();
        if (u < 0.55) {
          const fu = u / 0.55;
          this.tmpPos.lerpVectors(this.tmpStart, this.tmpEnd, fu);
          this.pushBolt(this.tmpPos, this.tmpDir, 0.68, 3.8, 2.8, 1.55, 0.35);
          if (u < 0.14) {
            this.pushFlare(this.tmpStart, 2.4 * (1 - u / 0.14), 2.8, 1.6, 0.5, 1.4);
          }
        } else {
          const bu = (u - 0.55) / 0.45;
          const fade = 1 - bu;
          this.pushSphere(this.tmpEnd, 1.9 + bu * 5.0, 2.4 * fade, 1.2 * fade, 0.25 * fade);
          this.pushSmoke(this.tmpEnd, 3.2 + bu * 6.5, entry.seed + bu, 0.22, 0.2, 0.2);
        }
        break;
      }

      case 'plasma_cannon': {
        if (!this.resolveEndpoints(ev, entry.seed, false, lookups)) return;
        this.tmpDir.subVectors(this.tmpEnd, this.tmpStart);
        if (this.tmpDir.lengthSq() < 0.01) return;
        this.tmpDir.normalize();
        if (u < 0.82) {
          const fu = u / 0.82;
          this.tmpPos.lerpVectors(this.tmpStart, this.tmpEnd, fu);
          if (isAttacker) {
            this.pushBolt(this.tmpPos, this.tmpDir, 0.98, 4.6, 0.55, 2.35, 2.85);
            this.pushFlare(this.tmpPos, 3.0, 1.1, 2.5, 3.0, 1.5);
          } else {
            this.pushBolt(this.tmpPos, this.tmpDir, 0.98, 4.6, 2.8, 1.1, 0.28);
            this.pushFlare(this.tmpPos, 3.0, 3.0, 1.55, 0.55, 1.5);
          }
        } else {
          const iu = (u - 0.82) / 0.18;
          const fade = 1 - iu;
          this.pushFlare(this.tmpEnd, 4.8 * fade, 2.8 * fade, 1.85 * fade, 0.85 * fade, 1.6);
          this.pushSphere(this.tmpEnd, 1.5 + iu * 2.6, 2.4 * fade, 1.5 * fade, 0.65 * fade);
        }
        break;
      }

      case 'pulse_laser':
      case 'drone_bay':
      default: {
        if (!this.resolveEndpoints(ev, entry.seed, false, lookups)) return;
        this.tmpDir.subVectors(this.tmpEnd, this.tmpStart);
        const dist = this.tmpDir.length();
        if (dist < 0.1) return;
        this.tmpDir.multiplyScalar(1 / dist);

        this.tmpPos.lerpVectors(this.tmpStart, this.tmpEnd, u);
        const boltLen = Math.min(8.4, Math.max(2.8, dist * 0.15));
        const fade = u > 0.85 ? (1 - u) / 0.15 : 1.0;

        if (isAttacker) {
          this.pushBolt(this.tmpPos, this.tmpDir, 0.44, boltLen, 0.5 * fade, 2.15 * fade, 2.9 * fade);
        } else {
          this.pushBolt(this.tmpPos, this.tmpDir, 0.44, boltLen, 2.85 * fade, 1.2 * fade, 0.28 * fade);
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
    withBranches = false,
  ): void {
    const jitterTick = Math.floor(age / 0.048);
    const rng = new Mulberry32(seed ^ (jitterTick * 2654435761));
    const segments = 7;
    const fade = (1 - u * 0.82) * intensity;

    this.tmpDir.subVectors(end, start);
    const dist = this.tmpDir.length();
    if (dist < 0.2) return;
    this.tmpDir.multiplyScalar(1 / dist);

    this.tmpPerpA.crossVectors(this.tmpDir, this.tmpUp);
    if (this.tmpPerpA.lengthSq() < 0.01) this.tmpPerpA.set(1, 0, 0);
    this.tmpPerpA.normalize();
    this.tmpPerpB.crossVectors(this.tmpDir, this.tmpPerpA).normalize();

    const jitterAmp = Math.min(4.8, dist * 0.085);
    this.tmpPrev.copy(start);

    for (let s = 1; s <= segments; s++) {
      const t = s / segments;
      this.tmpNext.lerpVectors(start, end, t);
      if (s < segments) {
        const taper = Math.sin(t * Math.PI);
        this.tmpNext.addScaledVector(this.tmpPerpA, rng.range(-1, 1) * jitterAmp * taper);
        this.tmpNext.addScaledVector(this.tmpPerpB, rng.range(-1, 1) * jitterAmp * taper);
      }
      // Hot inner white filament + outer cyan-emerald plasma jacket
      this.pushBeamSegment(this.tmpPrev, this.tmpNext, 0.42 * fade, 0.22 * fade, 2.35 * fade, 2.65 * fade);
      this.pushBeamSegment(this.tmpPrev, this.tmpNext, 0.14 * fade, 2.6 * fade, 2.9 * fade, 3.0 * fade);

      // Forked secondary branches crackling off main bolt
      if (withBranches && s >= 2 && s <= segments - 2 && rng.chance(0.55)) {
        this.tmpFork
          .copy(this.tmpNext)
          .addScaledVector(this.tmpDir, dist * 0.1)
          .addScaledVector(this.tmpPerpA, rng.range(-1, 1) * jitterAmp * 1.4)
          .addScaledVector(this.tmpPerpB, rng.range(-1, 1) * jitterAmp * 1.4);
        this.pushBeamSegment(this.tmpNext, this.tmpFork, 0.18 * fade, 0.35 * fade, 2.1 * fade, 2.5 * fade);
      }

      this.tmpPrev.copy(this.tmpNext);
    }
  }

  private renderFlakBurst(entry: TimedEventEntry, u: number): void {
    const ev = entry.event;
    this.tmpStart.set(ev.position[0], ev.position[1], ev.position[2]);
    const fade = Math.pow(1 - u, 1.3);

    const radius = 2.8 + Math.pow(u, 0.52) * 15.0;
    this.pushSphere(this.tmpStart, radius, 1.85 * fade, 0.78 * fade, 0.15 * fade);
    this.pushSmoke(this.tmpStart, radius * 1.6, entry.seed + u * 2.0, 0.24, 0.21, 0.2);

    if (u < 0.32) {
      const cu = 1 - u / 0.32;
      this.pushFlare(this.tmpStart, 8.2 * cu, 3.0 * cu, 2.2 * cu, 1.1 * cu, 1.6);
      this.pushSphere(this.tmpStart, 2.8 * cu, 2.9 * cu, 2.3 * cu, 1.3 * cu);
    }

    const rng = new Mulberry32(entry.seed);
    this.tmpEuler.set(rng.range(0, Math.PI), rng.range(0, Math.PI), 0);
    this.tmpQuat.setFromEuler(this.tmpEuler);
    this.pushRing(this.tmpStart, this.tmpQuat, 3.2 + u * 17.5, 1.15, 2.4 * fade, 1.15 * fade, 0.24 * fade);

    const sparkCount = this.preRenderBoost ? 14 : this.qualityScale < 0.7 ? 6 : 11;
    for (let i = 0; i < sparkCount; i++) {
      const theta = rng.range(0, Math.PI * 2);
      const phi = Math.acos(rng.range(-1, 1));
      this.tmpDir.set(
        Math.sin(phi) * Math.cos(theta),
        Math.cos(phi),
        Math.sin(phi) * Math.sin(theta),
      );
      const speed = rng.range(11, 24);
      this.tmpPos.copy(this.tmpStart).addScaledVector(this.tmpDir, u * speed);
      this.pushBolt(this.tmpPos, this.tmpDir, 0.36, 3.1 * fade, 2.8 * fade, 1.55 * fade, 0.38 * fade);
    }
  }

  private renderHackPulse(
    entry: TimedEventEntry,
    age: number,
    u: number,
    lookups: VfxSpatialLookups,
  ): void {
    const ev = entry.event;
    const hasEnd = this.resolveEndpoints(ev, entry.seed, true, lookups);
    const center = hasEnd ? this.tmpEnd : this.tmpStart;

    if (hasEnd && u < 0.65) {
      this.renderLightningArc(entry.seed, age, u / 0.65, this.tmpStart, this.tmpEnd, 1.3, true);
    }

    const fade = Math.pow(1 - u, 1.1);
    for (let r = 0; r < 2; r++) {
      this.tmpEuler.set(
        age * (3.2 + r * 2.4) + r * 1.2,
        age * (2.6 - r * 1.5),
        r * Math.PI * 0.5,
      );
      this.tmpQuat.setFromEuler(this.tmpEuler);
      const radius = 3.2 + u * 7.8 + r * 1.5;
      this.pushRing(center, this.tmpQuat, radius, 1.4, 0.15 * fade, 2.55 * fade, 2.35 * fade);
    }
  }

  private renderShieldHit(ev: BattleEvent, u: number, lookups: VfxSpatialLookups): void {
    let ok = false;
    if (ev.targetId && lookups.getSurfaceHitPos) {
      this.tmpStart.set(ev.position[0], ev.position[1], ev.position[2]);
      ok = lookups.getSurfaceHitPos(ev.targetId, ev.localHitOffset, this.tmpStart, this.tmpEnd);
    }
    if (!ok) {
      this.tmpEnd.set(ev.position[0], ev.position[1], ev.position[2]);
    }
    const fade = 1 - u;
    const isAtk = ev.side !== 'defender';
    this.pushFlare(
      this.tmpEnd,
      (2.4 + u * 3.0) * fade,
      isAtk ? 0.55 * fade : 2.6 * fade,
      isAtk ? 2.1 * fade : 1.55 * fade,
      isAtk ? 3.1 * fade : 0.65 * fade,
      1.5,
    );
  }

  private renderHullBreach(
    entry: TimedEventEntry,
    age: number,
    u: number,
    lookups: VfxSpatialLookups,
  ): void {
    const ev = entry.event;
    this.tmpStart.set(ev.position[0], ev.position[1], ev.position[2]);
    let ok = false;
    if (ev.targetId && lookups.getSurfaceHitPos) {
      ok = lookups.getSurfaceHitPos(ev.targetId, ev.localHitOffset, this.tmpStart, this.tmpEnd);
    }
    if (!ok) {
      this.tmpEnd.copy(this.tmpStart);
    }

    const fade = Math.pow(1 - u, 1.25);
    if (u < 0.35) {
      const fu = 1 - u / 0.35;
      this.pushFlare(this.tmpEnd, 4.8 * fu, 3.2 * fu, 1.9 * fu, 0.65 * fu, 1.7);
    }
    this.pushSmoke(this.tmpEnd, 1.8 + u * 4.5, entry.seed + age, 0.28 * fade + 0.1, 0.19 * fade + 0.09, 0.16 * fade + 0.09);

    // Molten armor spall sparks erupting from hull breach
    const rng = new Mulberry32(entry.seed ^ 0x33cc);
    const count = this.preRenderBoost ? 7 : 5;
    for (let i = 0; i < count; i++) {
      this.tmpDir
        .set(rng.range(-1, 1), rng.range(-1, 1), rng.range(-1, 1))
        .normalize();
      const speed = rng.range(5, 14);
      this.tmpPos.copy(this.tmpEnd).addScaledVector(this.tmpDir, u * speed);
      this.pushBolt(this.tmpPos, this.tmpDir, 0.24, 2.2 * fade, 3.0 * fade, 1.7 * fade, 0.45 * fade);
    }
  }

  private renderModuleHit(
    entry: TimedEventEntry,
    age: number,
    u: number,
    destroyed: boolean,
    lookups: VfxSpatialLookups,
  ): void {
    const ev = entry.event;
    this.tmpStart.set(ev.position[0], ev.position[1], ev.position[2]);
    let ok = false;
    // Note: on module_damaged/module_destroyed, actorId is the ship whose module was hit
    if (ev.actorId && lookups.getSurfaceHitPos) {
      ok = lookups.getSurfaceHitPos(ev.actorId, ev.localHitOffset, this.tmpStart, this.tmpEnd);
    }
    if (!ok && ev.actorId && lookups.getEntityPos) {
      ok = lookups.getEntityPos(ev.actorId, this.tmpEnd);
    }
    if (!ok) {
      this.tmpEnd.copy(this.tmpStart);
    }

    const fade = Math.pow(1 - u, 1.2);
    const scale = destroyed ? 1.55 : 0.9;

    if (u < 0.35) {
      const cu = 1 - u / 0.35;
      this.pushFlare(this.tmpEnd, 6.8 * scale * cu, 3.4 * cu, 2.1 * cu, 0.75 * cu, 2.1);
      this.pushSphere(this.tmpEnd, 2.2 * scale * cu, 3.0 * cu, 1.7 * cu, 0.55 * cu);
    }

    if (destroyed) {
      // Secondary internal module detonation ring + blown-off module debris chunks
      const rng = new Mulberry32(entry.seed);
      this.tmpEuler.set(rng.range(0, Math.PI), rng.range(0, Math.PI), 0);
      this.tmpQuat.setFromEuler(this.tmpEuler);
      this.pushRing(this.tmpEnd, this.tmpQuat, 1.6 + u * 8.2, 1.1, 2.9 * fade, 1.45 * fade, 0.35 * fade);

      for (let i = 0; i < 6; i++) {
        this.tmpDir.set(rng.range(-1, 1), rng.range(-1, 1), rng.range(-1, 1)).normalize();
        const spd = rng.range(6, 16);
        this.tmpPos.copy(this.tmpEnd).addScaledVector(this.tmpDir, age * spd);
        this.pushDebris(
          this.tmpPos,
          age * 4 + i,
          age * 3 + i,
          age * 2,
          0.95 * fade,
          0.42 * fade,
          0.75 * fade,
          1.8 * fade,
          0.8 * fade,
          0.25 * fade,
        );
      }
    }

    // Smoke plume + spark fountain
    this.pushSmoke(this.tmpEnd, (2.4 + u * 6.0) * scale, entry.seed + age * 1.4, 0.25, 0.21, 0.2);
    const sparkRng = new Mulberry32(entry.seed ^ 0x7711);
    const sparks = destroyed ? 10 : 5;
    for (let i = 0; i < sparks; i++) {
      this.tmpDir.set(sparkRng.range(-1, 1), sparkRng.range(-1, 1), sparkRng.range(-1, 1)).normalize();
      const spd = sparkRng.range(7, 19);
      this.tmpPos.copy(this.tmpEnd).addScaledVector(this.tmpDir, u * spd);
      this.pushBolt(this.tmpPos, this.tmpDir, 0.26 * scale, 2.8 * fade, 3.0 * fade, 1.85 * fade, 0.55 * fade);
    }
  }

  private renderShipExplosion(
    entry: TimedEventEntry,
    timeSec: number,
    age: number,
    u: number,
    isCapital: boolean,
  ): void {
    const ev = entry.event;
    this.tmpStart.set(ev.position[0], ev.position[1], ev.position[2]);
    const rng = new Mulberry32(entry.seed);
    const scale = isCapital ? 3.1 : 1.1;

    // Report brightest active explosion to Viewport for dynamic PointLight illumination & chromatic kick
    const flashStrength = isCapital
      ? u < 0.45
        ? Math.sin((u / 0.45) * Math.PI) * 1.0
        : 0
      : u < 0.22
        ? Math.sin((u / 0.22) * Math.PI) * 0.35
        : 0;
    if (flashStrength > this.lastExplosionFlash.intensity) {
      this.lastExplosionFlash.active = true;
      this.lastExplosionFlash.intensity = flashStrength;
      this.lastExplosionFlash.position.copy(this.tmpStart);
      this.lastExplosionFlash.color.setHex(isCapital ? 0xffb86c : 0xff8c42);
    }

    // Stage 1: Blinding HDR reactor core flash + anamorphic cinematic flare
    const coreEnd = isCapital ? 0.26 : 0.22;
    if (u < coreEnd) {
      const cu = u / coreEnd;
      const flashR = (isCapital ? 17.5 : 4.6) * Math.sin(cu * Math.PI);
      const brightness = 1 - cu * 0.3;
      this.pushFlare(
        this.tmpStart,
        flashR * 3.4,
        3.6 * brightness,
        3.1 * brightness,
        2.6 * brightness,
        2.5,
      );
      this.pushSphere(
        this.tmpStart,
        Math.max(0.6, flashR * 0.72),
        3.2 * brightness,
        2.95 * brightness,
        2.65 * brightness,
      );
    }

    // Capital-ship pre-rupture chained deck detonations along spine
    if (isCapital && u < 0.6) {
      const subCount = 7;
      for (let s = 0; s < subCount; s++) {
        const subStart = s * 0.055;
        const subU = (u - subStart) / 0.26;
        if (subU < 0 || subU > 1) continue;
        const ox = rng.range(-12, 12);
        const oy = rng.range(-5, 5);
        const oz = rng.range(-12, 12);
        this.tmpPos.set(this.tmpStart.x + ox, this.tmpStart.y + oy, this.tmpStart.z + oz);
        const sf = Math.sin(subU * Math.PI);
        this.pushFlare(this.tmpPos, 9.5 * sf, 3.2 * sf, 2.0 * sf, 0.8 * sf, 1.8);
        this.pushSphere(this.tmpPos, 4.4 * sf, 2.9 * sf, 1.75 * sf, 0.55 * sf);
      }
    }

    // Stage 2: Volumetric FBM blackbody plasma fireball + billowing smoke aftermath
    if (u < 0.78) {
      const fu = u / 0.78;
      const fireR = (2.8 + Math.pow(fu, 0.42) * 7.8) * scale;
      const usedFb = this.pushFireball(this.tmpStart, fireR, timeSec, fu, entry.seed);
      if (!usedFb) {
        const fireFade = Math.pow(1 - fu, 1.45);
        this.pushSphere(this.tmpStart, fireR, 2.4 * fireFade, 1.15 * fireFade, 0.24 * fireFade);
      }
    }

    // Dark billowing smoke cloud expanding behind fireball
    if (u > 0.12) {
      const su = (u - 0.12) / 0.88;
      const smokeR = (4.5 + su * 14.0) * scale;
      this.pushSmoke(this.tmpStart, smokeR, entry.seed + age * 0.4, 0.2, 0.16, 0.15);
    }

    // Dual perpendicular shockwave rings
    if (u < 0.88) {
      const ru = u / 0.88;
      const rf = Math.pow(1 - ru, 1.3);
      const baseEulerX = rng.range(-0.6, 0.6) + Math.PI * 0.42;
      const baseEulerY = rng.range(0, Math.PI);
      this.tmpEuler.set(baseEulerX, baseEulerY, 0);
      this.tmpQuat.setFromEuler(this.tmpEuler);
      this.pushRing(
        this.tmpStart,
        this.tmpQuat,
        (2.4 + Math.pow(ru, 0.62) * 16.5) * scale,
        isCapital ? 1.15 : 0.9,
        (isCapital ? 1.5 : 2.6) * rf,
        (isCapital ? 2.25 : 1.45) * rf,
        (isCapital ? 3.1 : 0.45) * rf,
      );

      if (isCapital) {
        this.tmpEuler.set(baseEulerX + Math.PI * 0.48, baseEulerY + 0.8, 0.4);
        this.tmpQuat.setFromEuler(this.tmpEuler);
        this.pushRing(
          this.tmpStart,
          this.tmpQuat,
          (1.8 + Math.pow(ru, 0.56) * 12.8) * scale,
          1.25,
          2.9 * rf,
          1.45 * rf,
          0.35 * rf,
        );
      }
    }

    // Stage 3: Tumbling molten armor chunks & high-velocity spark rays
    const debrisRng = new Mulberry32(entry.seed ^ 0xa5a5a5a5);
    const debrisMult = this.preRenderBoost ? 1.35 : this.qualityScale;
    const debrisTotal = isCapital ? Math.round(32 * debrisMult) : Math.round(9 * debrisMult);

    const cool = Math.max(0.15, 1 - u * 0.9);
    const dragDist = age * (1 - 0.16 * u);

    for (let i = 0; i < debrisTotal; i++) {
      const theta = debrisRng.range(0, Math.PI * 2);
      const phi = Math.acos(debrisRng.range(-1, 1));
      const speed = debrisRng.range(isCapital ? 9 : 6, isCapital ? 30 : 18);
      this.tmpDir.set(
        Math.sin(phi) * Math.cos(theta),
        Math.cos(phi),
        Math.sin(phi) * Math.sin(theta),
      );
      this.tmpPos.copy(this.tmpStart).addScaledVector(this.tmpDir, dragDist * speed);

      const sizeBase = debrisRng.range(0.5, isCapital ? 2.5 : 1.0) * (1 - u * 0.6);
      const spin = debrisRng.range(1.5, 5.8);
      this.pushDebris(
        this.tmpPos,
        age * spin + i,
        age * spin * 0.7 + i * 2,
        age * spin * 0.5,
        sizeBase * 1.5,
        sizeBase * 0.42,
        sizeBase,
        1.9 * cool,
        0.85 * cool * cool,
        0.24 * cool * cool,
      );

      if (u < 0.48 && i < (isCapital ? 16 : 5)) {
        const sf = 1 - u / 0.48;
        this.pushBolt(
          this.tmpPos,
          this.tmpDir,
          isCapital ? 0.68 : 0.34,
          (isCapital ? 8.5 : 3.5) * sf,
          3.0 * sf,
          1.85 * sf,
          0.65 * sf,
        );
      }
    }
  }

  private renderWarpIn(entry: TimedEventEntry, u: number): void {
    const ev = entry.event;
    this.tmpStart.set(ev.position[0], ev.position[1], ev.position[2]);
    const fade = Math.sin(u * Math.PI);

    this.tmpDir.set(ev.side === 'defender' ? -1 : 1, 0, 0);
    this.pushBolt(
      this.tmpStart,
      this.tmpDir,
      1.45 * (1 - u * 0.5),
      28 * fade,
      1.4 * fade,
      2.25 * fade,
      3.2 * fade,
    );
    this.pushFlare(this.tmpStart, 11.5 * fade, 1.6 * fade, 2.35 * fade, 3.2 * fade, 2.4);

    this.tmpQuat.setFromUnitVectors(this.tmpZ, this.tmpDir);
    const ringR = 1.6 + Math.sin(u * Math.PI) * 7.8;
    this.pushRing(this.tmpStart, this.tmpQuat, ringR, 1.15, 0.9 * fade, 2.0 * fade, 3.1 * fade);
  }

  private renderCloakReveal(ev: BattleEvent, u: number): void {
    this.tmpStart.set(ev.position[0], ev.position[1], ev.position[2]);
    const fade = 1 - u;
    this.pushFlare(this.tmpStart, (4.2 + u * 4.0) * fade, 0.45 * fade, 2.1 * fade, 2.9 * fade, 1.6);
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
    this.pushRing(this.tmpStart, this.tmpQuat, 4.0 + u * 8.2, 1.1, 0.2 * fade, 2.4 * fade, 1.95 * fade);
  }

  public dispose(): void {
    this.entries = [];
    for (const d of this.disposables) {
      d.dispose();
    }
    this.disposables.length = 0;
  }
}

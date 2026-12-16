import * as THREE from 'three';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { ShaderPass } from 'three/examples/jsm/postprocessing/ShaderPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
import { hashStringSeed } from '../core/prng';
import {
  BattleEntityMeta,
  BattleEvent,
  BattleLog,
  BattleSide,
  CameraScript,
  CameraShot,
  EntityFrameState,
  FactionId,
  GraphicsQuality,
  ProjectedShipMarker,
  SubsystemId,
} from '../core/types';
import { MAX_SHIELD_HITS } from './ProceduralTextureFactory';
import {
  getShipBoundingRadius,
  HeroShipRig,
  ShipGeometryFactory,
  ShipMaterialSet,
} from './ShipGeometryFactory';
import { SpaceEnvironment } from './SpaceEnvironment';
import { VfxManager } from './VfxManager';
import { DeterministicWebMEncoder } from './WebMEncoder';

export interface UltraPreRenderOptions {
  width: number;
  height: number;
  fps: number;
  bitrate?: number;
  /** Render sub-steps per frame for ultra-crisp temporal camera smoothness (1 = standard, 2 = cinema). */
  supersampleFactor?: number;
}

export interface UltraPreRenderProgress {
  frame: number;
  totalFrames: number;
  pct: number;
  elapsedSec: number;
  etaSec: number;
  simTimeSec: number;
}

export interface UltraPreRenderResult {
  blob: Blob;
  durationSec: number;
  width: number;
  height: number;
  fps: number;
  /** Maps rendered video second (index = Math.floor(videoSec * 10)) -> simulation timeSec for Battle Scan sync */
  videoToSimTimeline: Float32Array;
}

const CinematicGradeShader = {
  uniforms: {
    tDiffuse: { value: null as THREE.Texture | null },
    uTime: { value: 0 },
    uChromatic: { value: 0.0008 },
    uVignette: { value: 0.24 },
    uGrain: { value: 0.014 },
  },
  vertexShader: /* glsl */ `
    varying vec2 vUv;
    void main() {
      vUv = uv;
      gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    }
  `,
  fragmentShader: /* glsl */ `
    uniform sampler2D tDiffuse;
    uniform float uTime;
    uniform float uChromatic;
    uniform float uVignette;
    uniform float uGrain;
    varying vec2 vUv;

    float rand(vec2 co) {
      return fract(sin(dot(co, vec2(12.9898, 78.233))) * 43758.5453);
    }

    void main() {
      vec2 centered = vUv - 0.5;
      float dist2 = dot(centered, centered);
      vec2 offset = centered * (uChromatic * (0.5 + dist2 * 4.5));

      float r = texture2D(tDiffuse, vUv + offset).r;
      float g = texture2D(tDiffuse, vUv).g;
      float b = texture2D(tDiffuse, vUv - offset).b;
      vec3 col = vec3(r, g, b);

      // Subtle cinema vignette
      float vig = 1.0 - dist2 * uVignette * 2.2;
      col *= clamp(vig, 0.55, 1.0);

      // Subtle film grain eliminates 8-bit dark nebula banding
      float grain = (rand(vUv * 512.0 + vec2(fract(uTime * 7.13), fract(uTime * 13.37))) - 0.5) * uGrain;
      col += vec3(grain);

      gl_FragColor = vec4(max(col, vec3(0.0)), 1.0);
    }
  `,
};

export interface BattleViewportCallbacks {
  onFrameUpdate?: (
    timeSec: number,
    playing: boolean,
    currentShot: CameraShot | null,
    markers: ProjectedShipMarker[],
  ) => void;
  onBattleEvents?: (events: BattleEvent[]) => void;
}

interface HeroEntityBinding {
  entityIndex: number;
  rig: HeroShipRig;
  materials: ShipMaterialSet;
  lastMode: 'normal' | 'cloaked' | 'hacked';
  isCapital: boolean;
}

interface IndexedHitRecord {
  time: number;
  localOffset: THREE.Vector3;
  damage: number;
}

interface InstancedBatchBinding {
  mesh: THREE.InstancedMesh;
  entityIndices: number[];
  factionId: FactionId;
  side: BattleSide;
}

interface LiveEntityState {
  pos: THREE.Vector3;
  lastAlivePos: THREE.Vector3;
  quat: THREE.Quaternion;
  hp: number;
  shield: number;
  subsystems: [number, number, number, number];
  alive: boolean;
  visible: boolean;
  cloaked: boolean;
  hacked: boolean;
  targetId: string | null;
  hasSeenAlive: boolean;
}

interface ExportJob {
  recorder: MediaRecorder;
  chunks: BlobPart[];
  mimeType: string;
  resolve: (blob: Blob) => void;
  reject: (err: Error) => void;
  onProgress?: (pct: number) => void;
  prevPlaying: boolean;
  prevTime: number;
  prevSpeed: number;
  prevMode: 'cinematic' | 'free';
}

const MAX_PROJECTED_MARKERS = 120;
const RECENT_DEATH_MARKER_WINDOW = 4.0;
const PICK_SNAP_RADIUS_PX = 30;

function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

export class BattleViewport3D {
  private readonly container: HTMLElement;
  private readonly callbacks: BattleViewportCallbacks;

  private readonly renderer: THREE.WebGLRenderer;
  private readonly scene: THREE.Scene;
  private readonly camera: THREE.PerspectiveCamera;
  private readonly shipFactory: ShipGeometryFactory;
  private readonly environment: SpaceEnvironment;
  private readonly vfx: VfxManager;
  private readonly fleetGroup = new THREE.Group();

  private composer: EffectComposer | null = null;
  private composerTarget: THREE.WebGLRenderTarget | null = null;
  private bloomPass: UnrealBloomPass | null = null;
  private gradePass: ShaderPass | null = null;
  private postProcessingBroken = false;
  private readonly explosionLight: THREE.PointLight;

  private readonly resizeObserver: ResizeObserver;
  private width = 1;
  private height = 1;

  // Selection 3D holographic reticle
  private readonly selectionReticle: THREE.Group;
  private readonly selectionReticleDisposables: Array<{ dispose: () => void }> = [];

  // Loaded battle data
  private log: BattleLog | null = null;
  private script: CameraScript | null = null;
  private entityIdToIndex = new Map<string, number>();
  private entityIndexToHero = new Map<number, HeroEntityBinding>();
  private shieldHitsByEntity = new Map<string, IndexedHitRecord[]>();
  private breachHitsByEntity = new Map<string, IndexedHitRecord[]>();
  private capitalDeathTimes: number[] = [];

  private heroBindings: HeroEntityBinding[] = [];
  private instancedBatches: InstancedBatchBinding[] = [];
  private liveStates: LiveEntityState[] = [];

  // Offline Ultra Pre-Render state
  private isPreRendering = false;
  private preRenderAbortController: AbortController | null = null;

  // Playback state
  private timeSec = 0;
  private playing = false;
  private speed = 1.0;
  private quality: GraphicsQuality = 'ultra';
  private cameraMode: 'cinematic' | 'free' = 'cinematic';
  private focusEntityId: string | null = null;
  private selectedEntityId: string | null = null;
  private lastEventCursorTime = -0.001;
  private lastShotId: string | null = null;

  // Camera state
  private readonly camCurrentPos = new THREE.Vector3(0, 95, 250);
  private readonly camCurrentTarget = new THREE.Vector3(0, 0, 0);
  private readonly camDesiredPos = new THREE.Vector3(0, 95, 250);
  private readonly camDesiredTarget = new THREE.Vector3(0, 0, 0);

  // Free camera orbit/pan state
  private readonly freeTarget = new THREE.Vector3(0, 0, 0);
  private freeYaw = 0;
  private freePitch = 0.36;
  private freeDistance = 260;
  private dragMode: 'none' | 'orbit' | 'pan' = 'none';
  private lastPointerX = 0;
  private lastPointerY = 0;

  // Export WebM state
  private activeExport: ExportJob | null = null;

  // RAF loop
  private rafId: number | null = null;
  private lastRafTimestamp = 0;
  private disposed = false;

  // Scratch vectors & matrices (zero per-frame heap churn)
  private readonly tmpPosA = new THREE.Vector3();
  private readonly tmpPosB = new THREE.Vector3();
  private readonly tmpQuatA = new THREE.Quaternion();
  private readonly tmpQuatB = new THREE.Quaternion();
  private readonly tmpMat = new THREE.Matrix4();
  private readonly tmpScale = new THREE.Vector3();
  private readonly tmpColor = new THREE.Color();
  private readonly tmpVec = new THREE.Vector3();
  private readonly tmpVec2 = new THREE.Vector3();
  private readonly tmpVec3 = new THREE.Vector3();
  private readonly tmpInvQuat = new THREE.Quaternion();
  private readonly tmpCamForward = new THREE.Vector3();
  private readonly tmpCamRight = new THREE.Vector3();
  private readonly tmpCamUp = new THREE.Vector3();
  private readonly tmpRaycaster = new THREE.Raycaster();
  private readonly tmpNdc = new THREE.Vector2();
  private readonly tmpSphere = new THREE.Sphere();
  private readonly tmpHitPoint = new THREE.Vector3();
  private readonly zeroMatrix = new THREE.Matrix4().makeScale(0, 0, 0);

  // Bound DOM listeners for clean removal
  private readonly handlePointerDownBound: (e: PointerEvent) => void;
  private readonly handlePointerMoveBound: (e: PointerEvent) => void;
  private readonly handlePointerUpBound: (e: PointerEvent) => void;
  private readonly handleWheelBound: (e: WheelEvent) => void;
  private readonly handleContextMenuBound: (e: MouseEvent) => void;

  constructor(container: HTMLElement, callbacks?: BattleViewportCallbacks) {
    this.container = container;
    this.callbacks = callbacks ?? {};

    this.width = Math.max(1, container.clientWidth || 1280);
    this.height = Math.max(1, container.clientHeight || 720);

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color('#04070e');

    this.camera = new THREE.PerspectiveCamera(50, this.width / this.height, 0.8, 4200);
    this.camera.position.copy(this.camCurrentPos);
    this.camera.lookAt(this.camCurrentTarget);

    this.renderer = new THREE.WebGLRenderer({
      antialias: true,
      powerPreference: 'high-performance',
      preserveDrawingBuffer: true,
    });
    this.renderer.setSize(this.width, this.height, false);
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.toneMapping = THREE.AgXToneMapping;
    this.renderer.toneMappingExposure = 1.12;
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.shadowMap.enabled = this.quality === 'ultra';
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;

    const canvas = this.renderer.domElement;
    canvas.style.width = '100%';
    canvas.style.height = '100%';
    canvas.style.display = 'block';
    canvas.style.touchAction = 'none';
    container.appendChild(canvas);

    this.shipFactory = new ShipGeometryFactory(
      Math.min(8, this.renderer.capabilities.getMaxAnisotropy()),
      this.quality === 'ultra' ? 1024 : 512,
    );
    this.environment = new SpaceEnvironment();
    this.vfx = new VfxManager();

    this.explosionLight = new THREE.PointLight(0xffb86c, 0, 260, 1.4);
    this.scene.add(this.explosionLight);

    this.fleetGroup.name = 'battle_fleets';
    this.scene.add(this.fleetGroup);
    this.scene.add(this.vfx.group);

    this.selectionReticle = this.createSelectionReticle();
    this.selectionReticle.visible = false;
    this.scene.add(this.selectionReticle);

    this.initPostProcessing();

    this.resizeObserver = new ResizeObserver(() => {
      this.handleResize();
    });
    this.resizeObserver.observe(container);

    this.handlePointerDownBound = (e) => this.onPointerDown(e);
    this.handlePointerMoveBound = (e) => this.onPointerMove(e);
    this.handlePointerUpBound = (e) => this.onPointerUp(e);
    this.handleWheelBound = (e) => this.onWheel(e);
    this.handleContextMenuBound = (e) => {
      if (this.cameraMode === 'free') {
        e.preventDefault();
      }
    };

    canvas.addEventListener('pointerdown', this.handlePointerDownBound);
    window.addEventListener('pointermove', this.handlePointerMoveBound);
    window.addEventListener('pointerup', this.handlePointerUpBound);
    canvas.addEventListener('wheel', this.handleWheelBound, { passive: false });
    canvas.addEventListener('contextmenu', this.handleContextMenuBound);

    this.lastRafTimestamp = performance.now();
    this.rafId = requestAnimationFrame((ts) => this.tickLoop(ts));
  }

  private createSelectionReticle(): THREE.Group {
    const g = new THREE.Group();
    g.name = 'selection_reticle';

    const outerGeo = new THREE.RingGeometry(1.18, 1.32, 40);
    const outerMat = new THREE.MeshBasicMaterial({
      color: 0x38bdf8,
      transparent: true,
      opacity: 0.9,
      side: THREE.DoubleSide,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      toneMapped: false,
    });
    const ringA = new THREE.Mesh(outerGeo, outerMat);
    ringA.rotation.x = Math.PI / 2;

    const innerGeo = new THREE.TorusGeometry(1.45, 0.04, 8, 36);
    const innerMat = new THREE.MeshBasicMaterial({
      color: 0xfde047,
      transparent: true,
      opacity: 0.72,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      toneMapped: false,
    });
    const ringB = new THREE.Mesh(innerGeo, innerMat);

    g.add(ringA, ringB);
    this.selectionReticleDisposables.push(outerGeo, outerMat, innerGeo, innerMat);
    return g;
  }

  private initPostProcessing(overrideWidth?: number, overrideHeight?: number, msaaSamples?: number): void {
    this.disposeComposer();
    if (this.postProcessingBroken || this.quality === 'low') {
      return;
    }

    const w = Math.max(1, overrideWidth ?? this.width);
    const h = Math.max(1, overrideHeight ?? this.height);

    try {
      const maxSamples = this.renderer.capabilities.isWebGL2
        ? this.renderer.capabilities.maxSamples
        : 0;
      const desiredSamples = msaaSamples ?? (this.quality === 'ultra' ? 4 : 2);
      const samples = this.renderer.capabilities.isWebGL2 ? Math.min(desiredSamples, maxSamples) : 0;

      const rt = new THREE.WebGLRenderTarget(w, h, {
        type: THREE.HalfFloatType,
        format: THREE.RGBAFormat,
        samples,
      });

      const composer = new EffectComposer(this.renderer, rt);
      const renderPass = new RenderPass(this.scene, this.camera);
      const bloomStrength = this.quality === 'ultra' ? 0.6 : 0.4;
      const bloomPass = new UnrealBloomPass(
        new THREE.Vector2(w, h),
        bloomStrength,
        0.54,
        0.92,
      );
      const gradePass = new ShaderPass(CinematicGradeShader);
      const outputPass = new OutputPass();

      composer.addPass(renderPass);
      composer.addPass(bloomPass);
      composer.addPass(gradePass);
      composer.addPass(outputPass);
      composer.setPixelRatio(this.renderer.getPixelRatio());
      composer.setSize(w, h);

      this.composerTarget = rt;
      this.composer = composer;
      this.bloomPass = bloomPass;
      this.gradePass = gradePass;
    } catch {
      this.postProcessingBroken = true;
      this.disposeComposer();
    }
  }

  private disposeComposer(): void {
    if (this.bloomPass) {
      this.bloomPass.dispose();
      this.bloomPass = null;
    }
    if (this.gradePass) {
      this.gradePass.dispose();
      this.gradePass = null;
    }
    if (this.composer) {
      this.composer.dispose();
      this.composer = null;
    }
    if (this.composerTarget) {
      this.composerTarget.dispose();
      this.composerTarget = null;
    }
  }

  private handleResize(): void {
    if (this.disposed || this.isPreRendering) return;
    const w = Math.max(1, this.container.clientWidth);
    const h = Math.max(1, this.container.clientHeight);
    if (w === this.width && h === this.height) return;

    this.width = w;
    this.height = h;
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h, false);
    if (this.composer) {
      this.composer.setPixelRatio(this.renderer.getPixelRatio());
      this.composer.setSize(w, h);
    }
    if (this.bloomPass) {
      this.bloomPass.setSize(w, h);
    }
  }

  public loadBattle(log: BattleLog, script: CameraScript): void {
    this.clearBattleScene();

    this.log = log;
    this.script = script;
    this.timeSec = 0;
    this.playing = false;
    this.lastEventCursorTime = -0.001;
    this.lastShotId = null;
    this.focusEntityId = null;
    this.selectedEntityId = null;
    this.selectionReticle.visible = false;

    // Build environment & VFX
    this.environment.build(this.scene, this.renderer, log.setup, this.quality);
    this.vfx.setQuality(this.quality);
    this.vfx.loadEvents(log.events);

    // Index localized shield hits, hull breaches, module hits & capital death timestamps
    this.entityIdToIndex.clear();
    this.entityIndexToHero.clear();
    this.shieldHitsByEntity.clear();
    this.breachHitsByEntity.clear();
    this.capitalDeathTimes = [];

    for (let i = 0; i < log.entities.length; i++) {
      this.entityIdToIndex.set(log.entities[i].id, i);
    }

    const pushIndexedHit = (
      map: Map<string, IndexedHitRecord[]>,
      entityId: string,
      ev: BattleEvent,
    ) => {
      let list = map.get(entityId);
      if (!list) {
        list = [];
        map.set(entityId, list);
      }
      const off = ev.localHitOffset;
      const vec = off
        ? new THREE.Vector3(off[0], off[1], off[2]).normalize()
        : new THREE.Vector3(
            ((hashStringSeed(ev.id) % 200) - 100) / 100,
            (((hashStringSeed(ev.id) >> 8) % 200) - 100) / 100,
            (((hashStringSeed(ev.id) >> 16) % 200) - 100) / 100,
          ).normalize();
      list.push({ time: ev.time, localOffset: vec, damage: ev.damage ?? 20 });
    };

    for (const ev of log.events) {
      if (ev.type === 'shield_hit' && ev.targetId) {
        pushIndexedHit(this.shieldHitsByEntity, ev.targetId, ev);
      } else if (ev.type === 'hull_breach' && ev.targetId) {
        pushIndexedHit(this.breachHitsByEntity, ev.targetId, ev);
      } else if ((ev.type === 'module_damaged' || ev.type === 'module_destroyed') && ev.actorId) {
        pushIndexedHit(this.breachHitsByEntity, ev.actorId, ev);
      } else if (ev.type === 'capital_destroyed') {
        this.capitalDeathTimes.push(ev.time);
      }
    }

    // Allocate live state array
    this.liveStates = log.entities.map(() => ({
      pos: new THREE.Vector3(),
      lastAlivePos: new THREE.Vector3(),
      quat: new THREE.Quaternion(),
      hp: 0,
      shield: 0,
      subsystems: [100, 100, 100, 100],
      alive: false,
      visible: false,
      cloaked: false,
      hacked: false,
      targetId: null,
      hasSeenAlive: false,
    }));

    // Partition entities: InstancedMesh batches for drones & strikers (< 60 draw calls!),
    // individual Hero Ship rigs for gunships, cruisers, artillery, battleships, dreadnaughts, factories.
    const instancedBuckets = new Map<
      string,
      { factionId: FactionId; side: BattleSide; kind: 'drone' | 'striker'; indices: number[] }
    >();

    let cloakingStrikerCount = 0;
    for (const meta of log.entities) {
      if (!meta.isDrone && meta.hullId === 'striker' && meta.specialId === 'cloaking_device') {
        cloakingStrikerCount++;
      }
    }
    const useHeroForCloakedStrikers = cloakingStrikerCount <= 28;

    for (let i = 0; i < log.entities.length; i++) {
      const meta = log.entities[i];
      const shouldInstance =
        meta.isDrone ||
        (meta.hullId === 'striker' &&
          !(useHeroForCloakedStrikers && meta.specialId === 'cloaking_device'));

      if (shouldInstance) {
        const kind: 'drone' | 'striker' = meta.isDrone ? 'drone' : 'striker';
        const key = `${meta.factionId}:${meta.side}:${kind}`;
        let bucket = instancedBuckets.get(key);
        if (!bucket) {
          bucket = { factionId: meta.factionId, side: meta.side, kind, indices: [] };
          instancedBuckets.set(key, bucket);
        }
        bucket.indices.push(i);
      } else {
        const rig = this.shipFactory.createHeroShipRig(
          meta.factionId,
          meta.hullId,
          meta.side,
          meta.weaponId,
          meta.specialId,
          hashStringSeed(meta.id),
        );
        const materials = this.shipFactory.getMaterials(meta.factionId, meta.side);
        rig.group.visible = false;
        this.fleetGroup.add(rig.group);
        const binding: HeroEntityBinding = {
          entityIndex: i,
          rig,
          materials,
          lastMode: 'normal',
          isCapital:
            meta.hullId === 'battleship' ||
            meta.hullId === 'dreadnaught' ||
            meta.hullId === 'factory' ||
            meta.hullId === 'cruiser',
        };
        this.heroBindings.push(binding);
        this.entityIndexToHero.set(i, binding);
      }
    }

    for (const bucket of instancedBuckets.values()) {
      const mesh = this.shipFactory.createInstancedBatch(
        bucket.factionId,
        bucket.kind,
        bucket.side,
        bucket.indices.length,
      );
      this.fleetGroup.add(mesh);
      this.instancedBatches.push({
        mesh,
        entityIndices: bucket.indices,
        factionId: bucket.factionId,
        side: bucket.side,
      });
    }

    // Evaluate frame 0 immediately so the battle renders crisp on load
    this.evaluateAtTime(0, 0, true);
    this.renderScene();
    this.emitFrameUpdate();
  }

  private clearBattleScene(): void {
    for (const h of this.heroBindings) {
      this.fleetGroup.remove(h.rig.group);
      for (const d of h.rig.disposables) {
        d.dispose();
      }
    }
    this.heroBindings = [];
    this.entityIndexToHero.clear();

    for (const b of this.instancedBatches) {
      this.fleetGroup.remove(b.mesh);
      b.mesh.dispose();
    }
    this.instancedBatches = [];

    this.liveStates = [];
    this.vfx.reset();
    this.explosionLight.intensity = 0;
  }

  public play(): void {
    if (!this.log) return;
    if (this.timeSec >= this.log.duration - 0.05) {
      this.timeSec = 0;
      this.lastEventCursorTime = -0.001;
      this.lastShotId = null;
    }
    this.playing = true;
    this.emitFrameUpdate();
  }

  public pause(): void {
    this.playing = false;
    this.emitFrameUpdate();
  }

  public seek(timeSec: number): void {
    if (!this.log) return;
    const clamped = clamp(timeSec, 0, this.log.duration);
    this.timeSec = clamped;
    this.lastEventCursorTime = clamped;
    this.lastShotId = null;
    this.evaluateAtTime(clamped, 0, true);
    this.renderScene();
    this.emitFrameUpdate();
  }

  public setSpeed(mult: number): void {
    this.speed = clamp(mult, 0.1, 8.0);
  }

  public setCameraMode(mode: 'cinematic' | 'free'): void {
    if (this.cameraMode === mode) return;
    this.cameraMode = mode;

    if (mode === 'free') {
      // Seamlessly initialize free orbit parameters from current cinematic camera pose
      this.freeTarget.copy(this.camCurrentTarget);
      const offset = this.tmpVec.subVectors(this.camera.position, this.freeTarget);
      this.freeDistance = clamp(offset.length(), 14, 950);
      this.freeYaw = Math.atan2(offset.x, offset.z);
      this.freePitch = clamp(
        Math.asin(clamp(offset.y / Math.max(0.01, this.freeDistance), -0.99, 0.99)),
        -1.42,
        1.42,
      );
    } else {
      this.lastShotId = null;
    }
  }

  public setQuality(q: GraphicsQuality): void {
    if (this.quality === q) return;
    this.quality = q;

    const dprCap = q === 'low' ? 1 : q === 'medium' ? 1.5 : 2;
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, dprCap));
    this.renderer.shadowMap.enabled = q === 'ultra';
    this.shipFactory.configureRendererCapabilities(
      Math.min(8, this.renderer.capabilities.getMaxAnisotropy()),
      q === 'ultra',
    );
    this.vfx.setQuality(q);
    this.initPostProcessing();

    if (this.log) {
      this.environment.build(this.scene, this.renderer, this.log.setup, this.quality);
    }
  }

  public focusEntity(entityId: string | null): void {
    this.focusEntityId = entityId;
    if (entityId && this.cameraMode === 'free') {
      const idx = this.entityIdToIndex.get(entityId);
      if (idx !== undefined && this.liveStates[idx]) {
        const st = this.liveStates[idx];
        this.freeTarget.copy(st.alive ? st.pos : st.lastAlivePos);
        const meta = this.log?.entities[idx];
        if (meta) {
          this.freeDistance = clamp(Math.max(24, meta.radius * 5.2), 18, 280);
        }
      }
    }
  }

  public setSelectedEntity(entityId: string | null): void {
    this.selectedEntityId = entityId;
    this.updateSelectionReticle(this.timeSec);
    if (!this.playing && this.log) {
      this.renderScene();
      this.emitFrameUpdate();
    }
  }

  public pickShipAt(clientX: number, clientY: number): string | null {
    if (!this.log || this.liveStates.length === 0) return null;

    const rect = this.renderer.domElement.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;

    const localX = clientX - rect.left;
    const localY = clientY - rect.top;
    if (localX < 0 || localY < 0 || localX > rect.width || localY > rect.height) {
      return null;
    }

    // 1. Bounding-sphere raycasting in 3D world space
    this.tmpNdc.set((localX / rect.width) * 2 - 1, -(localY / rect.height) * 2 + 1);
    this.tmpRaycaster.setFromCamera(this.tmpNdc, this.camera);
    const ray = this.tmpRaycaster.ray;

    let rayBestNonDroneId: string | null = null;
    let rayBestNonDroneDist = Infinity;
    let rayBestDroneId: string | null = null;
    let rayBestDroneDist = Infinity;

    // 2. Nearest projected screen-space marker snap within 30px
    let snapBestId: string | null = null;
    let snapBestScore = Infinity;

    this.camera.getWorldDirection(this.tmpCamForward);

    for (let i = 0; i < this.log.entities.length; i++) {
      const meta = this.log.entities[i];
      const st = this.liveStates[i];
      const selectable =
        st.alive ||
        (meta.deathTime !== null &&
          this.timeSec >= meta.deathTime &&
          this.timeSec - meta.deathTime <= RECENT_DEATH_MARKER_WINDOW);
      if (!selectable) continue;

      const worldPos = st.alive ? st.pos : st.lastAlivePos;

      // Check in front of camera
      this.tmpVec.subVectors(worldPos, this.camera.position);
      const forwardDot = this.tmpVec.dot(this.tmpCamForward);
      if (forwardDot <= 0.5) continue;

      // Bounding sphere ray test
      const pickRadius = Math.max(
        getShipBoundingRadius(meta.hullId, meta.isDrone) * 1.45,
        meta.isDrone ? 2.8 : 4.6,
      );
      this.tmpSphere.set(worldPos, pickRadius);
      if (ray.intersectSphere(this.tmpSphere, this.tmpHitPoint)) {
        const hitDist = this.camera.position.distanceTo(this.tmpHitPoint);
        if (!meta.isDrone) {
          if (hitDist < rayBestNonDroneDist) {
            rayBestNonDroneDist = hitDist;
            rayBestNonDroneId = meta.id;
          }
        } else if (hitDist < rayBestDroneDist) {
          rayBestDroneDist = hitDist;
          rayBestDroneId = meta.id;
        }
      }

      // Projected screen-space distance test (30px snap radius)
      this.tmpVec2.copy(worldPos).project(this.camera);
      if (this.tmpVec2.z >= -1 && this.tmpVec2.z <= 1) {
        const sx = (this.tmpVec2.x * 0.5 + 0.5) * rect.width;
        const sy = (-this.tmpVec2.y * 0.5 + 0.5) * rect.height;
        const pxDist = Math.hypot(sx - localX, sy - localY);
        if (pxDist <= PICK_SNAP_RADIUS_PX) {
          // Slight preference for non-drone capital/line ships when clustered with drones
          const score = pxDist + (meta.isDrone ? 6.0 : 0);
          if (score < snapBestScore) {
            snapBestScore = score;
            snapBestId = meta.id;
          }
        }
      }
    }

    if (rayBestNonDroneId) return rayBestNonDroneId;
    if (snapBestId) return snapBestId;
    return rayBestDroneId;
  }

  public exportClipWebM(onProgress?: (pct: number) => void): Promise<Blob> {
    if (!this.log) {
      return Promise.reject(new Error('No battle loaded to export.'));
    }
    if (this.activeExport) {
      return Promise.reject(new Error('A video export is already in progress.'));
    }
    if (typeof MediaRecorder === 'undefined') {
      return Promise.reject(new Error('MediaRecorder is not supported in this browser.'));
    }
    const canvas = this.renderer.domElement;
    if (typeof canvas.captureStream !== 'function') {
      return Promise.reject(new Error('canvas.captureStream is not supported in this browser.'));
    }

    const mimeCandidates = [
      'video/webm;codecs=vp9',
      'video/webm;codecs=vp8',
      'video/webm',
    ];
    const mimeType =
      mimeCandidates.find((m) => MediaRecorder.isTypeSupported(m)) ?? 'video/webm';

    return new Promise<Blob>((resolve, reject) => {
      try {
        const stream = canvas.captureStream(30);
        const recorder = new MediaRecorder(stream, {
          mimeType,
          videoBitsPerSecond: 6_000_000,
        });

        const job: ExportJob = {
          recorder,
          chunks: [],
          mimeType,
          resolve,
          reject,
          onProgress,
          prevPlaying: this.playing,
          prevTime: this.timeSec,
          prevSpeed: this.speed,
          prevMode: this.cameraMode,
        };

        recorder.ondataavailable = (ev: BlobEvent) => {
          if (ev.data && ev.data.size > 0) {
            job.chunks.push(ev.data);
          }
        };

        recorder.onerror = () => {
          this.finishExport(new Error('WebM MediaRecorder encountered an error.'));
        };

        recorder.onstop = () => {
          const blob = new Blob(job.chunks, { type: job.mimeType });
          const currentJob = this.activeExport;
          this.activeExport = null;
          if (currentJob) {
            this.cameraMode = currentJob.prevMode;
            this.speed = currentJob.prevSpeed;
            this.playing = currentJob.prevPlaying;
            this.seek(currentJob.prevTime);
            currentJob.onProgress?.(100);
            currentJob.resolve(blob);
          }
        };

        this.activeExport = job;
        this.cameraMode = 'cinematic';
        this.focusEntityId = null;
        this.speed = 1.0;
        this.timeSec = 0;
        this.lastEventCursorTime = -0.001;
        this.lastShotId = null;
        this.playing = true;

        this.evaluateAtTime(0, 0, true);
        this.renderScene();
        onProgress?.(0);
        recorder.start(250);
      } catch (err) {
        this.activeExport = null;
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private finishExport(error?: Error): void {
    const job = this.activeExport;
    if (!job) return;
    if (error) {
      this.activeExport = null;
      try {
        if (job.recorder.state !== 'inactive') {
          job.recorder.stop();
        }
      } catch {
        // Ignore stop errors during abort
      }
      this.cameraMode = job.prevMode;
      this.speed = job.prevSpeed;
      this.playing = job.prevPlaying;
      this.seek(job.prevTime);
      job.reject(error);
      return;
    }

    if (job.recorder.state !== 'inactive') {
      job.recorder.stop();
    }
  }

  /**
   * Cancels an active offline Ultra Pre-Render job cleanly.
   */
  public cancelPreRender(): void {
    if (this.preRenderAbortController) {
      this.preRenderAbortController.abort();
    }
  }

  /**
   * Deterministic offline frame-by-frame Ultra Pre-Render pipeline.
   * Renders every frame at exact fixed timestep (zero dropped frames regardless of GPU speed)
   * with 8x MSAA HalfFloat HDR, directional shadows, maximum VFX density, and WebCodecs VP9 encoding.
   */
  public async preRenderUltraClip(
    options: UltraPreRenderOptions,
    onProgress?: (p: UltraPreRenderProgress) => void,
  ): Promise<UltraPreRenderResult> {
    if (!this.log || !this.script) {
      throw new Error('No hay batalla cargada para pre-renderizar.');
    }
    if (this.isPreRendering || this.activeExport) {
      throw new Error('Ya hay un pre-render o exportación en curso.');
    }

    const outW = options.width - (options.width % 2);
    const outH = options.height - (options.height % 2);
    const fps = clamp(Math.round(options.fps), 24, 60);
    const frameDt = 1 / fps;

    // Fallback gracefully to realtime WebM if WebCodecs is unavailable
    if (!DeterministicWebMEncoder.isSupported()) {
      const blob = await this.exportClipWebM((pct) => {
        onProgress?.({
          frame: pct,
          totalFrames: 100,
          pct,
          elapsedSec: 0,
          etaSec: 0,
          simTimeSec: (pct / 100) * (this.log?.duration ?? 0),
        });
      });
      const dur = this.log.duration;
      const samples = Math.max(2, Math.ceil(dur * 10) + 1);
      const timeline = new Float32Array(samples);
      for (let i = 0; i < samples; i++) {
        timeline[i] = Math.min(dur, i / 10);
      }
      return { blob, durationSec: dur, width: this.width, height: this.height, fps: 30, videoToSimTimeline: timeline };
    }

    const abortCtrl = new AbortController();
    this.preRenderAbortController = abortCtrl;
    this.isPreRendering = true;

    // Save current viewport state
    const prevPlaying = this.playing;
    const prevTime = this.timeSec;
    const prevSpeed = this.speed;
    const prevMode = this.cameraMode;
    const prevQuality = this.quality;
    const prevFocus = this.focusEntityId;
    const prevSelected = this.selectedEntityId;
    const prevWidth = this.width;
    const prevHeight = this.height;
    const prevPixelRatio = this.renderer.getPixelRatio();

    const encoder = new DeterministicWebMEncoder({
      width: outW,
      height: outH,
      fps,
      bitrate: options.bitrate,
    });

    try {
      await encoder.init();

      // Switch into dedicated offline Ultra master configuration
      this.playing = false;
      this.cameraMode = 'cinematic';
      this.focusEntityId = null;
      this.selectedEntityId = null;
      this.selectionReticle.visible = false;
      this.speed = 1.0;
      this.lastShotId = null;
      this.quality = 'ultra';
      this.vfx.setQuality('ultra');
      this.vfx.setPreRenderBoost(true);
      this.renderer.shadowMap.enabled = true;
      this.renderer.setPixelRatio(1);
      this.width = outW;
      this.height = outH;
      this.camera.aspect = outW / outH;
      this.camera.updateProjectionMatrix();
      this.renderer.setSize(outW, outH, false);
      this.initPostProcessing(outW, outH, 8);
      if (prevQuality !== 'ultra') {
        this.environment.build(this.scene, this.renderer, this.log.setup, 'ultra');
      }

      // Pre-compute exact deterministic simTime per video frame (accounting for slow-mo shots!)
      const simTimes: number[] = [];
      let simT = 0;
      const maxDuration = this.log.duration;
      const safetyCapFrames = Math.ceil(maxDuration * fps * 3.2) + fps * 2;
      while (simT < maxDuration - 1e-4 && simTimes.length < safetyCapFrames) {
        simTimes.push(simT);
        const shot = this.getActiveShot(simT);
        const slowMo =
          shot && shot.slowMoFactor < 1.0 ? clamp(shot.slowMoFactor, 0.22, 1.0) : 1.0;
        simT = Math.min(maxDuration, simT + frameDt * slowMo);
      }
      simTimes.push(maxDuration);

      const totalFrames = simTimes.length;
      const renderedDurationSec = totalFrames / fps;
      const timelineBins = Math.max(2, Math.ceil(renderedDurationSec * 10) + 1);
      const videoToSimTimeline = new Float32Array(timelineBins);
      for (let b = 0; b < timelineBins; b++) {
        const fIdx = Math.min(totalFrames - 1, Math.floor((b / 10) * fps));
        videoToSimTimeline[b] = simTimes[fIdx];
      }

      const startWall = performance.now();
      for (let i = 0; i < totalFrames; i++) {
        if (abortCtrl.signal.aborted || this.disposed) {
          throw new Error('Pre-renderizado cancelado por el usuario.');
        }

        const t = simTimes[i];
        this.timeSec = t;
        this.evaluateAtTime(t, frameDt, i === 0);
        this.renderScene();

        await encoder.addCanvasFrame(this.renderer.domElement);

        if (i % 3 === 0 || i === totalFrames - 1) {
          const elapsedSec = (performance.now() - startWall) / 1000;
          const framesDone = i + 1;
          const avgPerFrame = elapsedSec / framesDone;
          const etaSec = Math.max(0, (totalFrames - framesDone) * avgPerFrame);
          onProgress?.({
            frame: framesDone,
            totalFrames,
            pct: Math.min(99, Math.round((framesDone / totalFrames) * 100)),
            elapsedSec,
            etaSec,
            simTimeSec: t,
          });
          await new Promise((r) => setTimeout(r, 0));
        }
      }

      const blob = await encoder.finalize();
      onProgress?.({
        frame: totalFrames,
        totalFrames,
        pct: 100,
        elapsedSec: (performance.now() - startWall) / 1000,
        etaSec: 0,
        simTimeSec: maxDuration,
      });

      return {
        blob,
        durationSec: renderedDurationSec,
        width: outW,
        height: outH,
        fps,
        videoToSimTimeline,
      };
    } catch (err) {
      encoder.abort();
      throw err;
    } finally {
      this.isPreRendering = false;
      this.preRenderAbortController = null;
      this.vfx.setPreRenderBoost(false);

      if (!this.disposed) {
        this.quality = prevQuality;
        this.vfx.setQuality(prevQuality);
        this.renderer.shadowMap.enabled = prevQuality === 'ultra';
        this.renderer.setPixelRatio(prevPixelRatio);
        this.width = Math.max(1, this.container.clientWidth || prevWidth);
        this.height = Math.max(1, this.container.clientHeight || prevHeight);
        this.camera.aspect = this.width / this.height;
        this.camera.updateProjectionMatrix();
        this.renderer.setSize(this.width, this.height, false);
        this.initPostProcessing();
        if (prevQuality !== 'ultra' && this.log) {
          this.environment.build(this.scene, this.renderer, this.log.setup, prevQuality);
        }

        this.cameraMode = prevMode;
        this.focusEntityId = prevFocus;
        this.selectedEntityId = prevSelected;
        this.speed = prevSpeed;
        this.playing = prevPlaying;
        this.lastShotId = null;
        this.seek(prevTime);
      }
    }
  }

  /**
   * Computes Battle Scan projected markers and active shot at a given simulation time
   * without advancing live playback — enables interactive Battle Scan over pre-rendered video!
   */
  public syncExternalPlaybackTime(simTimeSec: number): {
    shot: CameraShot | null;
    markers: ProjectedShipMarker[];
  } {
    if (!this.log) return { shot: null, markers: [] };
    const clamped = clamp(simTimeSec, 0, this.log.duration);
    this.timeSec = clamped;
    this.interpolateSnapshots(clamped);
    this.updateCamera(clamped, 1 / 60, true);
    const shot = this.getActiveShot(clamped);
    const markers = this.buildProjectedMarkers();
    return { shot, markers };
  }

  private tickLoop(timestamp: number): void {
    if (this.disposed) return;

    const rawDt = Math.min(0.06, Math.max(0.001, (timestamp - this.lastRafTimestamp) / 1000));
    this.lastRafTimestamp = timestamp;

    if (this.isPreRendering) {
      this.rafId = requestAnimationFrame((ts) => this.tickLoop(ts));
      return;
    }

    if (this.log) {
      const currentShot = this.getActiveShot(this.timeSec);

      if (this.playing) {
        const prevTime = this.timeSec;
        // Apply cinematic slow-mo automatically when playing at 1x speed in cinematic mode
        const slowMo =
          this.cameraMode === 'cinematic' &&
          Math.abs(this.speed - 1.0) < 0.01 &&
          currentShot &&
          currentShot.slowMoFactor < 1.0
            ? clamp(currentShot.slowMoFactor, 0.18, 1.0)
            : 1.0;

        this.timeSec = Math.min(this.log.duration, this.timeSec + rawDt * this.speed * slowMo);

        this.emitNewBattleEvents(prevTime, this.timeSec);

        if (this.activeExport) {
          const pct =
            this.log.duration > 0
              ? Math.min(99, Math.round((this.timeSec / this.log.duration) * 100))
              : 100;
          this.activeExport.onProgress?.(pct);
        }

        if (this.timeSec >= this.log.duration) {
          this.playing = false;
          if (this.activeExport) {
            this.evaluateAtTime(this.timeSec, rawDt, false);
            this.renderScene();
            this.emitFrameUpdate();
            this.finishExport();
            this.rafId = requestAnimationFrame((ts) => this.tickLoop(ts));
            return;
          }
        }
      }

      this.evaluateAtTime(this.timeSec, rawDt, false);
      this.renderScene();
      this.emitFrameUpdate();
    } else {
      this.renderScene();
    }

    this.rafId = requestAnimationFrame((ts) => this.tickLoop(ts));
  }

  private emitNewBattleEvents(prevTime: number, nextTime: number): void {
    if (!this.log || !this.callbacks.onBattleEvents) return;
    if (nextTime <= this.lastEventCursorTime) return;

    const fromTime = Math.max(prevTime, this.lastEventCursorTime);
    const events = this.log.events;
    const triggered: BattleEvent[] = [];

    // Binary search for first event > fromTime
    let lo = 0;
    let hi = events.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (events[mid].time <= fromTime) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }

    for (let i = lo; i < events.length; i++) {
      if (events[i].time > nextTime) break;
      triggered.push(events[i]);
    }

    this.lastEventCursorTime = nextTime;
    if (triggered.length > 0) {
      this.callbacks.onBattleEvents(triggered);
    }
  }

  private evaluateAtTime(t: number, dt: number, snapCamera: boolean): void {
    if (!this.log) return;

    this.interpolateSnapshots(t);
    this.updateCamera(t, dt, snapCamera);

    // Begin VFX frame with live camera orientation for crisp billboards (flares & smoke)
    this.vfx.beginFrame(this.camera.quaternion);
    this.syncShipVisuals(t);
    this.updateSelectionReticle(t);
    this.environment.update(t);

    this.vfx.update(
      t,
      {
        getEntityPos: (entityId, out) => {
          const idx = this.entityIdToIndex.get(entityId);
          if (idx === undefined) return false;
          const st = this.liveStates[idx];
          if (!st || !st.hasSeenAlive) return false;
          out.copy(st.alive ? st.pos : st.lastAlivePos);
          return true;
        },
        getMuzzlePos: (entityId, seed, out) => {
          const idx = this.entityIdToIndex.get(entityId);
          if (idx === undefined) return false;
          const st = this.liveStates[idx];
          if (!st || !st.hasSeenAlive) return false;
          const hero = this.entityIndexToHero.get(idx);
          if (hero && hero.rig.muzzleLocalPositions.length > 0 && st.alive) {
            const muzzles = hero.rig.muzzleLocalPositions;
            const localMuzzle = muzzles[Math.abs(seed) % muzzles.length];
            out.copy(localMuzzle).applyQuaternion(st.quat).add(st.pos);
            return true;
          }
          out.copy(st.alive ? st.pos : st.lastAlivePos);
          return true;
        },
        getSurfaceHitPos: (targetId, localOffset, fromWorld, out) => {
          const idx = this.entityIdToIndex.get(targetId);
          if (idx === undefined) return false;
          const st = this.liveStates[idx];
          if (!st || !st.hasSeenAlive) return false;
          const center = st.alive ? st.pos : st.lastAlivePos;
          const hero = this.entityIndexToHero.get(idx);
          if (hero) {
            const ext = hero.rig.halfExtents;
            if (localOffset) {
              this.tmpVec3.set(
                localOffset[0] * ext.x * 0.92,
                localOffset[1] * ext.y * 0.92,
                localOffset[2] * ext.z * 0.92,
              );
              out.copy(this.tmpVec3).applyQuaternion(st.quat).add(center);
              return true;
            }
            // Project incoming ray from shooter onto target hull ellipsoid
            this.tmpVec3.subVectors(fromWorld, center);
            if (this.tmpVec3.lengthSq() > 1e-4) {
              this.tmpVec3.normalize();
              this.tmpInvQuat.copy(st.quat).invert();
              this.tmpVec3.applyQuaternion(this.tmpInvQuat);
              this.tmpVec3.set(
                this.tmpVec3.x * ext.x * 0.92,
                this.tmpVec3.y * ext.y * 0.92,
                this.tmpVec3.z * ext.z * 0.92,
              );
              out.copy(this.tmpVec3).applyQuaternion(st.quat).add(center);
              return true;
            }
          }
          out.copy(center);
          return true;
        },
      },
      this.camera.quaternion,
      false,
    );
    this.vfx.flushPools();

    // Update transient dynamic explosion PointLight & cinematic chromatic kick
    const flash = this.vfx.lastExplosionFlash;
    if (flash.active && flash.intensity > 0.01) {
      this.explosionLight.position.copy(flash.position);
      this.explosionLight.color.copy(flash.color);
      this.explosionLight.intensity = flash.intensity * 180;
    } else {
      this.explosionLight.intensity = 0;
    }

    if (this.gradePass) {
      this.gradePass.uniforms.uTime.value = t;
      this.gradePass.uniforms.uChromatic.value = 0.0007 + (flash.active ? flash.intensity * 0.0045 : 0);
    }
  }

  private interpolateSnapshots(t: number): void {
    const log = this.log;
    if (!log || log.snapshots.length === 0) return;

    const snaps = log.snapshots;
    let idxA = 0;
    let idxB = 0;

    if (t <= snaps[0].time) {
      idxA = 0;
      idxB = 0;
    } else if (t >= snaps[snaps.length - 1].time) {
      idxA = snaps.length - 1;
      idxB = snaps.length - 1;
    } else {
      let lo = 0;
      let hi = snaps.length - 1;
      while (lo + 1 < hi) {
        const mid = (lo + hi) >>> 1;
        if (snaps[mid].time <= t) {
          lo = mid;
        } else {
          hi = mid;
        }
      }
      idxA = lo;
      idxB = hi;
    }

    const snapA = snaps[idxA];
    const snapB = snaps[idxB];
    const span = snapB.time - snapA.time;
    const alpha = span > 1e-5 ? clamp((t - snapA.time) / span, 0, 1) : 0;

    const count = log.entities.length;
    for (let i = 0; i < count; i++) {
      const meta = log.entities[i];
      const live = this.liveStates[i];
      const fA = this.getFrameForEntity(snapA.entities, i);
      const fB = this.getFrameForEntity(snapB.entities, i);

      if (!fA && !fB) {
        live.alive = false;
        live.visible = false;
        continue;
      }

      const a = fA ?? fB!;
      const b = fB ?? fA!;

      const spawned = t >= meta.spawnTime;
      const dead = meta.deathTime !== null && t >= meta.deathTime;
      const isAlive = spawned && !dead && (alpha < 0.5 ? a.alive : b.alive);

      this.tmpPosA.set(a.x, a.y, a.z);
      this.tmpPosB.set(b.x, b.y, b.z);
      live.pos.lerpVectors(this.tmpPosA, this.tmpPosB, alpha);

      // Interpolate orientation quaternion (or orient along velocity if quaternion is degenerate)
      this.tmpQuatA.set(a.qx, a.qy, a.qz, a.qw);
      this.tmpQuatB.set(b.qx, b.qy, b.qz, b.qw);
      if (this.tmpQuatA.lengthSq() > 1e-4 && this.tmpQuatB.lengthSq() > 1e-4) {
        this.tmpQuatA.normalize();
        this.tmpQuatB.normalize();
        live.quat.slerpQuaternions(this.tmpQuatA, this.tmpQuatB, alpha);
      } else {
        this.tmpVec.subVectors(this.tmpPosB, this.tmpPosA);
        if (this.tmpVec.lengthSq() > 1e-4) {
          this.tmpVec.normalize();
          live.quat.setFromUnitVectors(new THREE.Vector3(0, 0, 1), this.tmpVec);
        }
      }

      live.hp = a.hp + (b.hp - a.hp) * alpha;
      live.shield = a.shield + (b.shield - a.shield) * alpha;
      if (a.subsystems && b.subsystems) {
        live.subsystems[0] = Math.round(a.subsystems[0] + (b.subsystems[0] - a.subsystems[0]) * alpha);
        live.subsystems[1] = Math.round(a.subsystems[1] + (b.subsystems[1] - a.subsystems[1]) * alpha);
        live.subsystems[2] = Math.round(a.subsystems[2] + (b.subsystems[2] - a.subsystems[2]) * alpha);
        live.subsystems[3] = Math.round(a.subsystems[3] + (b.subsystems[3] - a.subsystems[3]) * alpha);
      } else if (a.subsystems) {
        live.subsystems[0] = a.subsystems[0];
        live.subsystems[1] = a.subsystems[1];
        live.subsystems[2] = a.subsystems[2];
        live.subsystems[3] = a.subsystems[3];
      } else {
        live.subsystems[0] = 100;
        live.subsystems[1] = 100;
        live.subsystems[2] = 100;
        live.subsystems[3] = 100;
      }
      live.targetId = alpha < 0.5 ? a.targetId : b.targetId;
      live.cloaked = alpha < 0.5 ? a.cloaked : b.cloaked;
      live.hacked = alpha < 0.5 ? a.hacked : b.hacked;
      live.alive = isAlive;

      if (isAlive) {
        live.lastAlivePos.copy(live.pos);
        live.hasSeenAlive = true;
      } else if (!live.hasSeenAlive) {
        live.lastAlivePos.copy(live.pos);
      }

      // Keep hero ships visible during their 4.8s multi-stage breakup animation; instanced drones fade in 0.22s
      const isHero = this.entityIndexToHero.has(i);
      const deathWindow = isHero ? 4.8 : 0.22;
      const inDeathFade =
        meta.deathTime !== null && t >= meta.deathTime && t <= meta.deathTime + deathWindow;
      live.visible = isAlive || inDeathFade;
    }
  }

  private getFrameForEntity(
    frames: EntityFrameState[],
    entityIndex: number,
  ): EntityFrameState | undefined {
    const direct = frames[entityIndex];
    if (direct && direct.entityIndex === entityIndex) {
      return direct;
    }
    for (let i = 0; i < frames.length; i++) {
      if (frames[i].entityIndex === entityIndex) {
        return frames[i];
      }
    }
    return undefined;
  }

  private syncShipVisuals(t: number): void {
    const log = this.log;
    if (!log) return;

    const SUB_ORDER: readonly SubsystemId[] = ['engines', 'weapons', 'shields', 'special'];

    // 1. Update Modular Hero Ships (turrets, plumes, localized hull breaches, subsystems, hex shields, capital breakup)
    for (const h of this.heroBindings) {
      const meta = log.entities[h.entityIndex];
      const live = this.liveStates[h.entityIndex];
      const rig = h.rig;

      if (!live.visible) {
        rig.group.visible = false;
        continue;
      }

      rig.group.visible = true;
      const anchorPos = live.alive ? live.pos : live.lastAlivePos;
      rig.group.position.copy(anchorPos);
      rig.group.quaternion.copy(live.quat);

      // Multi-stage destruction breakup vs alive warp-in
      const deathAge = meta.deathTime !== null && t >= meta.deathTime ? t - meta.deathTime : -1;
      if (deathAge >= 0) {
        const preRuptureDur = h.isCapital ? 0.55 : 0.2;
        rig.shieldMesh.visible = false;
        for (const p of rig.thrusterPlumes) p.mesh.visible = false;

        if (deathAge < preRuptureDur) {
          // Stage 1: Violent pre-rupture shudder & molten internal glow
          rig.hullGroup.visible = true;
          rig.breakupGroup.visible = false;
          const shake = Math.sin(deathAge * 75 + h.entityIndex) * 0.45 * (h.isCapital ? 1.5 : 0.6);
          rig.group.position.x += shake;
          rig.group.position.y += Math.cos(deathAge * 63) * 0.3;
          rig.group.scale.setScalar(1.0);
        } else {
          // Stage 2: Structural hull fracture — intact hull splits into 4 drifting tumbling hulk sections!
          rig.hullGroup.visible = false;
          rig.breakupGroup.visible = true;
          rig.group.scale.setScalar(1.0);
          const driftAge = deathAge - preRuptureDur;
          const fadeOut = clamp(1 - (driftAge - 3.0) / 1.25, 0.01, 1.0);
          const spreadSpeed = Math.max(2.6, meta.radius * 0.72);
          for (let c = 0; c < rig.breakupMeshes.length; c++) {
            const chunk = rig.breakupMeshes[c];
            chunk.mesh.position.copy(chunk.driftDir).multiplyScalar(driftAge * spreadSpeed * (1 - 0.1 * Math.min(driftAge, 3.5)));
            chunk.mesh.quaternion.setFromAxisAngle(chunk.rotAxis, driftAge * chunk.rotSpeed);
            chunk.mesh.scale.setScalar(fadeOut);

            // Emit burning smoke/embers from drifting capital hull chunks
            if (h.isCapital && driftAge < 3.4) {
              this.tmpVec.copy(chunk.mesh.position).applyQuaternion(live.quat).add(anchorPos);
              this.tmpVec2.copy(chunk.driftDir).applyQuaternion(live.quat).normalize();
              this.vfx.emitDamageVent(this.tmpVec, this.tmpVec2, t, h.entityIndex * 31 + c * 17, 1.05 * fadeOut, driftAge < 2.2);
            }
          }
        }
        continue;
      }

      // Ship is alive: ensure intact hull visible & breakup hidden
      rig.hullGroup.visible = true;
      rig.breakupGroup.visible = false;

      const warpAge = t - meta.spawnTime;
      if (warpAge >= 0 && warpAge < 0.45) {
        const wu = warpAge / 0.45;
        const ease = 1 - Math.pow(1 - wu, 3);
        rig.group.scale.set(0.45 + 0.55 * ease, 0.45 + 0.55 * ease, 3.0 - 2.0 * ease);
      } else {
        rig.group.scale.setScalar(1);
      }

      // Cloaked / Hacked material mode on core hull
      const hackFlicker = live.hacked && Math.sin(t * 38 + h.entityIndex) > 0;
      const desiredMode: 'normal' | 'cloaked' | 'hacked' = live.cloaked
        ? 'cloaked'
        : hackFlicker
          ? 'hacked'
          : 'normal';

      if (desiredMode !== h.lastMode) {
        h.lastMode = desiredMode;
        if (desiredMode === 'cloaked') {
          rig.primaryMesh.material = h.materials.cloaked;
          rig.secondaryMesh.material = h.materials.cloaked;
          rig.emissiveMesh.material = h.materials.cloaked;
        } else if (desiredMode === 'hacked') {
          rig.primaryMesh.material = h.materials.hacked;
          rig.secondaryMesh.material = h.materials.secondary;
          rig.emissiveMesh.material = h.materials.hacked;
        } else {
          rig.primaryMesh.material = h.materials.primary;
          rig.secondaryMesh.material = h.materials.secondary;
          rig.emissiveMesh.material = h.materials.emissive;
        }
      }

      // Animated GLSL Engine Thruster Plumes (dim/flicker/extinguish as engines subsystem degrades)
      const engPct = live.subsystems[0];
      const engRatio = engPct / 100;
      for (let pIdx = 0; pIdx < rig.thrusterPlumes.length; pIdx++) {
        const plume = rig.thrusterPlumes[pIdx];
        if (live.cloaked || engPct <= 0) {
          plume.mesh.visible = false;
        } else {
          plume.mesh.visible = true;
          const damageFlicker =
            engPct <= 50 ? (Math.sin(t * 27 + h.entityIndex + pIdx * 3) > -0.35 ? 0.55 : 0.12) : 1.0;
          const intensity = (0.35 + 0.65 * engRatio) * damageFlicker;
          plume.material.uniforms.uTime.value = t + h.entityIndex * 0.7;
          plume.material.uniforms.uIntensity.value = intensity;
          plume.mesh.scale.z = plume.baseScaleZ * (0.45 + 0.65 * engRatio) * (0.9 + 0.1 * Math.sin(t * 20 + pIdx));
        }
      }

      // Articulated Weapon Turret Tracking toward current target
      const wepPct = live.subsystems[1];
      if (rig.turretPivots.length > 0) {
        let targetWorld: THREE.Vector3 | null = null;
        if (live.targetId && wepPct > 0) {
          const tIdx = this.entityIdToIndex.get(live.targetId);
          if (tIdx !== undefined && this.liveStates[tIdx]?.alive) {
            targetWorld = this.liveStates[tIdx].pos;
          }
        }
        if (targetWorld) {
          this.tmpInvQuat.copy(live.quat).invert();
          this.tmpVec.subVectors(targetWorld, live.pos).applyQuaternion(this.tmpInvQuat);
          const yaw = Math.atan2(this.tmpVec.x, Math.max(0.1, this.tmpVec.z));
          const pitch = clamp(-Math.atan2(this.tmpVec.y, Math.hypot(this.tmpVec.x, this.tmpVec.z)), -0.45, 0.45);
          for (const pivot of rig.turretPivots) {
            pivot.rotation.set(pitch, clamp(yaw, -1.6, 1.6), 0);
          }
        } else if (wepPct <= 0) {
          // Destroyed turrets sag at a broken angle
          for (let ti = 0; ti < rig.turretPivots.length; ti++) {
            rig.turretPivots[ti].rotation.set(0.32, (ti % 2 === 0 ? 1 : -1) * 0.55, 0.24);
          }
        }
      }

      // Subsystem Visual Damage & Localized Spark/Smoke Venting
      for (let sIdx = 0; sIdx < 4; sIdx++) {
        const subId = SUB_ORDER[sIdx];
        const subMod = rig.subsystems[subId];
        const pct = live.subsystems[sIdx];
        const nextState: 'intact' | 'damaged' | 'destroyed' =
          pct <= 0 ? 'destroyed' : pct <= 50 ? 'damaged' : 'intact';

        if (nextState !== subMod.state) {
          subMod.state = nextState;
          const isCharred = nextState === 'destroyed';
          for (const m of subMod.meshes) {
            m.material = isCharred ? h.materials.charred : h.materials.secondary;
          }
          for (const em of subMod.emissiveMeshes) {
            em.material = isCharred ? h.materials.charred : h.materials.emissive;
          }
        }

        // Emit continuous deterministic smoke & sparks from damaged/destroyed subsystem hardpoints
        if (nextState !== 'intact' && !live.cloaked) {
          this.tmpVec.copy(subMod.localAnchor).applyQuaternion(live.quat).add(live.pos);
          this.tmpVec2.copy(subMod.localAnchor).normalize().applyQuaternion(live.quat);
          this.vfx.emitDamageVent(
            this.tmpVec,
            this.tmpVec2,
            t,
            h.entityIndex * 43 + sIdx * 11,
            nextState === 'destroyed' ? 1.1 : 0.65,
            nextState === 'destroyed',
          );
        }
      }

      // Localized Molten Hull Breach / Scorch Crater Decals + Persistent Fire/Smoke Venting
      this.syncHeroBreachDecals(h, meta, live, t);

      // Triplanar Hex-Ripple Energy Shield Shader
      this.syncHeroHexShield(h, meta, live, t);
    }

    // 2. Update InstancedMesh Batches (Drones & Strikers)
    for (const batch of this.instancedBatches) {
      const indices = batch.entityIndices;
      for (let slot = 0; slot < indices.length; slot++) {
        const entityIndex = indices[slot];
        const meta = log.entities[entityIndex];
        const live = this.liveStates[entityIndex];

        if (!live.visible) {
          batch.mesh.setMatrixAt(slot, this.zeroMatrix);
          continue;
        }

        const warpAge = t - meta.spawnTime;
        if (warpAge >= 0 && warpAge < 0.4) {
          const wu = warpAge / 0.4;
          const ease = 1 - Math.pow(1 - wu, 3);
          this.tmpScale.set(0.5 + 0.5 * ease, 0.5 + 0.5 * ease, 2.8 - 1.8 * ease);
        } else if (meta.deathTime !== null && t >= meta.deathTime) {
          const s = Math.max(0.01, 1 - clamp((t - meta.deathTime) / 0.22, 0, 1));
          this.tmpScale.setScalar(s);
        } else {
          this.tmpScale.set(1, 1, 1);
        }

        this.tmpMat.compose(live.pos, live.quat, this.tmpScale);
        batch.mesh.setMatrixAt(slot, this.tmpMat);

        if (live.cloaked) {
          this.tmpColor.setRGB(0.28, 0.65, 0.85);
        } else if (live.hacked && Math.sin(t * 42 + entityIndex) > 0) {
          this.tmpColor.setRGB(0.25, 1.8, 1.6);
        } else {
          this.tmpColor.setRGB(1, 1, 1);
        }
        batch.mesh.setColorAt(slot, this.tmpColor);
      }

      batch.mesh.instanceMatrix.needsUpdate = true;
      if (batch.mesh.instanceColor) {
        batch.mesh.instanceColor.needsUpdate = true;
      }
    }
  }

  private syncHeroBreachDecals(
    h: HeroEntityBinding,
    meta: BattleEntityMeta,
    live: LiveEntityState,
    t: number,
  ): void {
    const hits = this.breachHitsByEntity.get(meta.id);
    const decals = h.rig.breachDecals;
    if (!hits || hits.length === 0 || live.cloaked) {
      for (let i = 0; i < decals.length; i++) decals[i].mesh.visible = false;
      return;
    }

    // Count how many breaches have occurred up to time t
    let activeCount = 0;
    while (activeCount < hits.length && hits[activeCount].time <= t) {
      activeCount++;
    }

    const startIdx = Math.max(0, activeCount - decals.length);
    const ext = h.rig.halfExtents;
    let slotIdx = 0;

    for (let i = startIdx; i < activeCount && slotIdx < decals.length; i++, slotIdx++) {
      const hit = hits[i];
      const slot = decals[slotIdx];
      const age = t - hit.time;

      // Project unit localOffset onto hull surface ellipsoid
      slot.localNormal.copy(hit.localOffset).normalize();
      slot.localPos.set(
        slot.localNormal.x * ext.x * 0.94,
        slot.localNormal.y * ext.y * 0.94,
        slot.localNormal.z * ext.z * 0.94,
      );

      const decalScale = clamp(meta.radius * (0.24 + Math.min(0.22, hit.damage / Math.max(40, meta.maxHp) * 1.4)), 0.8, meta.radius * 0.52);
      slot.mesh.visible = true;
      slot.mesh.position.copy(slot.localPos);
      slot.mesh.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1), slot.localNormal);
      slot.mesh.scale.set(decalScale, decalScale, 1);
      slot.material.uniforms.uAge.value = age;
      slot.material.uniforms.uTime.value = t;

      // Persistent smoke & molten fire venting from the 3 most recent/severe hull breaches
      if (i >= activeCount - 3 && age < 22) {
        this.tmpVec.copy(slot.localPos).applyQuaternion(live.quat).add(live.pos);
        this.tmpVec2.copy(slot.localNormal).applyQuaternion(live.quat).normalize();
        const cool = clamp(1 - age / 24, 0.35, 1.0);
        this.vfx.emitDamageVent(this.tmpVec, this.tmpVec2, t, h.entityIndex * 97 + i * 13, 0.85 * cool, age < 10);
      }
    }

    for (let i = slotIdx; i < decals.length; i++) {
      decals[i].mesh.visible = false;
    }
  }

  private syncHeroHexShield(
    h: HeroEntityBinding,
    meta: BattleEntityMeta,
    live: LiveEntityState,
    t: number,
  ): void {
    const rig = h.rig;
    const hits = this.shieldHitsByEntity.get(meta.id);
    if (!hits || hits.length === 0 || live.shield <= 0.1 || live.cloaked) {
      rig.shieldMesh.visible = false;
      return;
    }

    // Binary search last hit <= t
    let lo = 0;
    let hi = hits.length - 1;
    let best = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      if (hits[mid].time <= t) {
        best = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }

    if (best < 0 || t - hits[best].time > 1.35) {
      rig.shieldMesh.visible = false;
      return;
    }

    const posArr = rig.shieldMaterial.uniforms.uHitPos.value as THREE.Vector3[];
    const ageArr = rig.shieldMaterial.uniforms.uHitAge.value as number[];
    let activeHits = 0;

    for (let k = 0; k < MAX_SHIELD_HITS; k++) {
      const idx = best - k;
      if (idx >= 0) {
        const age = t - hits[idx].time;
        if (age >= 0 && age <= 1.35) {
          posArr[k].copy(hits[idx].localOffset);
          ageArr[k] = age;
          activeHits++;
          continue;
        }
      }
      ageArr[k] = -1;
    }

    if (activeHits > 0) {
      rig.shieldMesh.visible = true;
      rig.shieldMaterial.uniforms.uTime.value = t;
      rig.shieldMaterial.uniforms.uShieldRatio.value =
        meta.maxShield > 0 ? clamp(live.shield / meta.maxShield, 0, 1) : 1;
    } else {
      rig.shieldMesh.visible = false;
    }
  }

  private updateSelectionReticle(t: number): void {
    if (!this.log || !this.selectedEntityId) {
      this.selectionReticle.visible = false;
      return;
    }

    const idx = this.entityIdToIndex.get(this.selectedEntityId);
    if (idx === undefined) {
      this.selectionReticle.visible = false;
      return;
    }

    const meta = this.log.entities[idx];
    const st = this.liveStates[idx];
    if (!st.hasSeenAlive) {
      this.selectionReticle.visible = false;
      return;
    }

    this.selectionReticle.visible = true;
    this.selectionReticle.position.copy(st.alive ? st.pos : st.lastAlivePos);
    const baseR = Math.max(2.2, getShipBoundingRadius(meta.hullId, meta.isDrone) * 1.32);
    const pulse = 1 + 0.06 * Math.sin(t * 5.2);
    this.selectionReticle.scale.setScalar(baseR * pulse);
    this.selectionReticle.rotation.y = t * 0.9;
    this.selectionReticle.rotation.z = Math.sin(t * 0.7) * 0.28;
  }

  private getActiveShot(t: number): CameraShot | null {
    if (!this.script || this.script.shots.length === 0) return null;
    const shots = this.script.shots;
    for (let i = 0; i < shots.length; i++) {
      const s = shots[i];
      if (t >= s.startTime && t <= s.endTime) {
        return s;
      }
    }
    return t < shots[0].startTime ? shots[0] : shots[shots.length - 1];
  }

  private updateCamera(t: number, dt: number, forceSnap: boolean): void {
    if (this.cameraMode === 'free') {
      this.updateFreeCamera(dt);
      return;
    }

    // Focused ship override in cinematic mode (when user clicks Focus in Battle Scan)
    if (this.focusEntityId && this.log) {
      const idx = this.entityIdToIndex.get(this.focusEntityId);
      if (idx !== undefined) {
        const meta = this.log.entities[idx];
        const st = this.liveStates[idx];
        const pos = st.alive ? st.pos : st.lastAlivePos;
        const dist = Math.max(20, meta.radius * 4.6);
        const angle = t * 0.28;
        this.camDesiredTarget.copy(pos);
        this.camDesiredPos.set(
          pos.x + Math.cos(angle) * dist,
          pos.y + dist * 0.36,
          pos.z + Math.sin(angle) * dist,
        );
        const damp = forceSnap || dt <= 0 ? 1 : 1 - Math.exp(-5.0 * dt);
        this.camCurrentTarget.lerp(this.camDesiredTarget, damp);
        this.camCurrentPos.lerp(this.camDesiredPos, damp);
        this.camera.position.copy(this.camCurrentPos);
        this.camera.lookAt(this.camCurrentTarget);
        return;
      }
    }

    const shot = this.getActiveShot(t);
    if (!shot) return;

    const isCut = forceSnap || shot.id !== this.lastShotId;
    this.lastShotId = shot.id;

    // Resolve primary focus target
    let hasFocus = false;
    if (shot.focusEntityId) {
      const idx = this.entityIdToIndex.get(shot.focusEntityId);
      if (idx !== undefined && this.liveStates[idx]?.hasSeenAlive) {
        const st = this.liveStates[idx];
        this.camDesiredTarget.copy(st.alive ? st.pos : st.lastAlivePos);
        hasFocus = true;
      }
    }
    if (!hasFocus) {
      if (shot.anchorPos) {
        this.camDesiredTarget.set(shot.anchorPos[0], shot.anchorPos[1], shot.anchorPos[2]);
      } else {
        this.camDesiredTarget.set(0, 0, 0);
      }
    }

    // Subtle framing pull toward secondary target (e.g., duel framing)
    if (shot.secondaryEntityId) {
      const secIdx = this.entityIdToIndex.get(shot.secondaryEntityId);
      if (secIdx !== undefined && this.liveStates[secIdx]?.hasSeenAlive) {
        const secSt = this.liveStates[secIdx];
        this.tmpVec.copy(secSt.alive ? secSt.pos : secSt.lastAlivePos);
        if (this.tmpVec.distanceTo(this.camDesiredTarget) < 190) {
          this.camDesiredTarget.lerp(this.tmpVec, 0.24);
        }
      }
    }

    // Shot progress [0..1] for organic Hollywood camera choreography
    const shotDur = Math.max(0.25, shot.endTime - shot.startTime);
    const u = clamp((t - shot.startTime) / shotDur, 0, 1);

    let ox = shot.offset[0];
    let oy = shot.offset[1];
    let oz = shot.offset[2];

    switch (shot.shotType) {
      case 'establishing': {
        const sweep = (u - 0.5) * 0.34;
        const cos = Math.cos(sweep);
        const sin = Math.sin(sweep);
        const rx = ox * cos - oz * sin;
        const rz = ox * sin + oz * cos;
        ox = rx * (1 - u * 0.12);
        oy = oy * (1 - u * 0.14);
        oz = rz * (1 - u * 0.12);
        break;
      }
      case 'aftermath_orbit': {
        const orbit = u * Math.PI * 0.72;
        const cos = Math.cos(orbit);
        const sin = Math.sin(orbit);
        const rx = ox * cos - oz * sin;
        const rz = ox * sin + oz * cos;
        ox = rx;
        oz = rz;
        oy = oy * (0.9 + 0.15 * Math.sin(u * Math.PI));
        break;
      }
      case 'slowmo_kill': {
        const orbit = (u - 0.5) * 0.42;
        const cos = Math.cos(orbit);
        const sin = Math.sin(orbit);
        const zoom = 1.08 - u * 0.22;
        const rx = (ox * cos - oz * sin) * zoom;
        const rz = (ox * sin + oz * cos) * zoom;
        ox = rx;
        oy = oy * (0.95 - u * 0.12);
        oz = rz;
        break;
      }
      case 'hero_dreadnaught': {
        const arc = (u - 0.5) * 0.38;
        const cos = Math.cos(arc);
        const sin = Math.sin(arc);
        const rx = ox * cos - oz * sin;
        const rz = ox * sin + oz * cos;
        ox = rx;
        oz = rz;
        oy = oy + Math.sin(u * Math.PI) * 5.0;
        break;
      }
      case 'dogfight_chase': {
        const drift = Math.sin(u * Math.PI * 1.2) * 0.26;
        const cos = Math.cos(drift);
        const sin = Math.sin(drift);
        const rx = ox * cos - oz * sin;
        const rz = ox * sin + oz * cos;
        ox = rx;
        oz = rz;
        break;
      }
      case 'tracking':
      default: {
        const pan = (u - 0.5) * 0.22;
        const cos = Math.cos(pan);
        const sin = Math.sin(pan);
        const rx = ox * cos - oz * sin;
        const rz = ox * sin + oz * cos;
        ox = rx;
        oz = rz;
        break;
      }
    }

    this.camDesiredPos.set(
      this.camDesiredTarget.x + ox,
      this.camDesiredTarget.y + oy,
      this.camDesiredTarget.z + oz,
    );

    // Subtle cinematic shockwave camera shake when a capital ship explodes
    const shakeAmp = this.getCapitalExplosionShake(t);
    if (shakeAmp > 0.001) {
      this.camDesiredPos.x += Math.sin(t * 53) * shakeAmp;
      this.camDesiredPos.y += Math.cos(t * 47) * shakeAmp * 0.8;
      this.camDesiredPos.z += Math.sin(t * 61) * shakeAmp * 0.6;
    }

    const desiredFov = clamp(shot.fov || 50, 32, 75);

    if (isCut || dt <= 0) {
      this.camCurrentPos.copy(this.camDesiredPos);
      this.camCurrentTarget.copy(this.camDesiredTarget);
      if (Math.abs(this.camera.fov - desiredFov) > 0.05) {
        this.camera.fov = desiredFov;
        this.camera.updateProjectionMatrix();
      }
    } else {
      const damp = 1 - Math.exp(-5.5 * dt);
      this.camCurrentPos.lerp(this.camDesiredPos, damp);
      this.camCurrentTarget.lerp(this.camDesiredTarget, damp);
      if (Math.abs(this.camera.fov - desiredFov) > 0.05) {
        this.camera.fov += (desiredFov - this.camera.fov) * damp;
        this.camera.updateProjectionMatrix();
      }
    }

    this.camera.position.copy(this.camCurrentPos);
    this.camera.lookAt(this.camCurrentTarget);
  }

  private getCapitalExplosionShake(t: number): number {
    let amp = 0;
    for (let i = 0; i < this.capitalDeathTimes.length; i++) {
      const age = t - this.capitalDeathTimes[i];
      if (age >= 0 && age < 0.85) {
        const s = (1 - age / 0.85) * 1.45;
        if (s > amp) amp = s;
      }
    }
    return amp;
  }

  private updateFreeCamera(dt: number): void {
    if (this.focusEntityId && this.log) {
      const idx = this.entityIdToIndex.get(this.focusEntityId);
      if (idx !== undefined && this.liveStates[idx]?.hasSeenAlive) {
        const st = this.liveStates[idx];
        const target = st.alive ? st.pos : st.lastAlivePos;
        const damp = dt > 0 ? 1 - Math.exp(-8 * dt) : 1;
        this.freeTarget.lerp(target, damp);
      }
    }

    const cosPitch = Math.cos(this.freePitch);
    this.camCurrentTarget.copy(this.freeTarget);
    this.camCurrentPos.set(
      this.freeTarget.x + this.freeDistance * cosPitch * Math.sin(this.freeYaw),
      this.freeTarget.y + this.freeDistance * Math.sin(this.freePitch),
      this.freeTarget.z + this.freeDistance * cosPitch * Math.cos(this.freeYaw),
    );

    if (Math.abs(this.camera.fov - 50) > 0.1) {
      this.camera.fov += (50 - this.camera.fov) * 0.12;
      this.camera.updateProjectionMatrix();
    }

    this.camera.position.copy(this.camCurrentPos);
    this.camera.lookAt(this.camCurrentTarget);
  }

  private onPointerDown(e: PointerEvent): void {
    if (this.cameraMode !== 'free') return;
    this.lastPointerX = e.clientX;
    this.lastPointerY = e.clientY;

    if (e.button === 2 || e.button === 1 || (e.button === 0 && e.shiftKey)) {
      this.dragMode = 'pan';
      // Panning detaches from focused entity so user can roam freely
      this.focusEntityId = null;
    } else if (e.button === 0) {
      this.dragMode = 'orbit';
    }
  }

  private onPointerMove(e: PointerEvent): void {
    if (this.cameraMode !== 'free' || this.dragMode === 'none') return;

    const dx = e.clientX - this.lastPointerX;
    const dy = e.clientY - this.lastPointerY;
    this.lastPointerX = e.clientX;
    this.lastPointerY = e.clientY;

    if (this.dragMode === 'orbit') {
      this.freeYaw -= dx * 0.0055;
      this.freePitch = clamp(this.freePitch + dy * 0.0055, -1.42, 1.42);
    } else if (this.dragMode === 'pan') {
      const panScale = this.freeDistance * 0.0014;
      this.camera.getWorldDirection(this.tmpCamForward);
      this.tmpCamRight.crossVectors(this.tmpCamForward, this.camera.up).normalize();
      this.tmpCamUp.crossVectors(this.tmpCamRight, this.tmpCamForward).normalize();
      this.freeTarget.addScaledVector(this.tmpCamRight, -dx * panScale);
      this.freeTarget.addScaledVector(this.tmpCamUp, dy * panScale);
    }
  }

  private onPointerUp(_e: PointerEvent): void {
    this.dragMode = 'none';
  }

  private onWheel(e: WheelEvent): void {
    if (this.cameraMode !== 'free') return;
    e.preventDefault();
    const zoomFactor = Math.exp(e.deltaY * 0.0012);
    this.freeDistance = clamp(this.freeDistance * zoomFactor, 12, 950);
  }

  private buildProjectedMarkers(): ProjectedShipMarker[] {
    if (!this.log || this.liveStates.length === 0) return [];

    this.camera.updateMatrixWorld();
    this.camera.getWorldDirection(this.tmpCamForward);

    const w = this.width;
    const h = this.height;
    const focalPx = (h * 0.5) / Math.tan(THREE.MathUtils.degToRad(this.camera.fov * 0.5));

    const markers: ProjectedShipMarker[] = [];
    const droneCandidates: Array<{ index: number; distSq: number }> = [];

    const entities = this.log.entities;
    for (let i = 0; i < entities.length; i++) {
      const meta = entities[i];
      const st = this.liveStates[i];
      const isSelected = meta.id === this.selectedEntityId;
      const recentlyDead =
        meta.deathTime !== null &&
        this.timeSec >= meta.deathTime &&
        this.timeSec - meta.deathTime <= RECENT_DEATH_MARKER_WINDOW;

      if (!st.alive && !recentlyDead && !isSelected) continue;
      if (!st.hasSeenAlive && !isSelected) continue;

      if (meta.isDrone && !isSelected) {
        if (!st.alive) continue;
        const dSq = this.camera.position.distanceToSquared(st.pos);
        droneCandidates.push({ index: i, distSq: dSq });
        continue;
      }

      markers.push(this.projectEntityMarker(meta, st, w, h, focalPx));
    }

    // Gracefully fill remaining budget up to MAX_PROJECTED_MARKERS with nearest alive drones
    const remainingSlots = Math.max(0, MAX_PROJECTED_MARKERS - markers.length);
    if (remainingSlots > 0 && droneCandidates.length > 0) {
      if (droneCandidates.length > remainingSlots) {
        droneCandidates.sort((a, b) => a.distSq - b.distSq);
      }
      const limit = Math.min(remainingSlots, droneCandidates.length);
      for (let i = 0; i < limit; i++) {
        const idx = droneCandidates[i].index;
        markers.push(
          this.projectEntityMarker(entities[idx], this.liveStates[idx], w, h, focalPx),
        );
      }
    }

    return markers;
  }

  private projectEntityMarker(
    meta: BattleEntityMeta,
    st: LiveEntityState,
    width: number,
    height: number,
    focalPx: number,
  ): ProjectedShipMarker {
    const worldPos = st.alive ? st.pos : st.lastAlivePos;

    this.tmpVec.subVectors(worldPos, this.camera.position);
    const dist = this.tmpVec.length();
    const inFront = this.tmpVec.dot(this.tmpCamForward) > 0.5;

    this.tmpVec2.copy(worldPos).project(this.camera);
    const inClip =
      inFront &&
      this.tmpVec2.z >= -1 &&
      this.tmpVec2.z <= 1 &&
      this.tmpVec2.x >= -1.15 &&
      this.tmpVec2.x <= 1.15 &&
      this.tmpVec2.y >= -1.15 &&
      this.tmpVec2.y <= 1.15;

    const screenX = (this.tmpVec2.x * 0.5 + 0.5) * width;
    const screenY = (-this.tmpVec2.y * 0.5 + 0.5) * height;

    const radius = getShipBoundingRadius(meta.hullId, meta.isDrone);
    const boxSize = clamp(
      (radius / Math.max(1, dist)) * focalPx * 2.2,
      meta.isDrone ? 12 : 20,
      138,
    );

    let targetScreenX: number | undefined;
    let targetScreenY: number | undefined;
    let targetEntityId: string | undefined;

    if (st.alive && st.targetId) {
      const tIdx = this.entityIdToIndex.get(st.targetId);
      if (tIdx !== undefined && this.liveStates[tIdx]?.alive) {
        const tPos = this.liveStates[tIdx].pos;
        this.tmpVec.subVectors(tPos, this.camera.position);
        if (this.tmpVec.dot(this.tmpCamForward) > 0.5) {
          this.tmpVec2.copy(tPos).project(this.camera);
          if (this.tmpVec2.z >= -1 && this.tmpVec2.z <= 1) {
            targetScreenX = (this.tmpVec2.x * 0.5 + 0.5) * width;
            targetScreenY = (-this.tmpVec2.y * 0.5 + 0.5) * height;
            targetEntityId = st.targetId;
          }
        }
      }
    }

    return {
      entityId: meta.id,
      side: meta.side,
      blueprintName: meta.blueprintName,
      hullId: meta.hullId,
      isDrone: meta.isDrone,
      screenX,
      screenY,
      boxSize,
      visible: inClip,
      alive: st.alive,
      hpPct: meta.maxHp > 0 ? clamp(st.hp / meta.maxHp, 0, 1) : 0,
      shieldPct: meta.maxShield > 0 ? clamp(st.shield / meta.maxShield, 0, 1) : 0,
      cloaked: st.cloaked,
      hacked: st.hacked,
      targetScreenX,
      targetScreenY,
      targetEntityId,
      damageDealt: meta.totalDamageDealt,
      kills: meta.kills,
      subsystems: meta.isDrone
        ? undefined
        : [st.subsystems[0], st.subsystems[1], st.subsystems[2], st.subsystems[3]],
    };
  }

  private emitFrameUpdate(): void {
    if (!this.callbacks.onFrameUpdate) return;
    const shot = this.getActiveShot(this.timeSec);
    const markers = this.buildProjectedMarkers();
    this.callbacks.onFrameUpdate(this.timeSec, this.playing, shot, markers);
  }

  private renderScene(): void {
    if (this.composer && !this.postProcessingBroken && this.quality !== 'low') {
      try {
        this.composer.render();
        return;
      } catch {
        this.postProcessingBroken = true;
        this.disposeComposer();
      }
    }
    this.renderer.render(this.scene, this.camera);
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;

    if (this.activeExport) {
      this.finishExport(new Error('Viewport disposed during video export.'));
    }
    this.cancelPreRender();

    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }

    this.resizeObserver.disconnect();

    const canvas = this.renderer.domElement;
    canvas.removeEventListener('pointerdown', this.handlePointerDownBound);
    window.removeEventListener('pointermove', this.handlePointerMoveBound);
    window.removeEventListener('pointerup', this.handlePointerUpBound);
    canvas.removeEventListener('wheel', this.handleWheelBound);
    canvas.removeEventListener('contextmenu', this.handleContextMenuBound);

    this.clearBattleScene();
    this.environment.dispose();
    this.vfx.dispose();
    this.shipFactory.dispose();
    this.disposeComposer();

    for (const d of this.selectionReticleDisposables) {
      d.dispose();
    }
    this.selectionReticleDisposables.length = 0;

    this.renderer.dispose();
    if (canvas.parentElement === this.container) {
      this.container.removeChild(canvas);
    }
  }
}

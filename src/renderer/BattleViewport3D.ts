import * as THREE from 'three';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { ShaderPass } from 'three/examples/jsm/postprocessing/ShaderPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
import { getRecommendedPixelRatioCap, isMobileOrTouchDevice } from '../core/mobile';
import {
  BattleEntityMeta,
  BattleEvent,
  BattleLog,
  BattleSide,
  CameraScript,
  CameraShot,
  CameraShotType,
  EntityFrameState,
  FactionId,
  GraphicsQuality,
  HullId,
  ProjectedShipMarker,
} from '../core/types';
import { DynamicLightPulse, HullDamageSystem, LiveHeroPose } from './HullDamageSystem';
import {
  getShipBoundingRadius,
  ShipGeometryFactory,
  ShipMaterialSet,
} from './ShipGeometryFactory';
import { SpaceEnvironment } from './SpaceEnvironment';
import { VfxLightPulse, VfxLiveShipState, VfxManager } from './VfxManager';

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
  group: THREE.Group;
  primaryMesh: THREE.Mesh;
  secondaryMesh: THREE.Mesh;
  emissiveMesh: THREE.Mesh;
  shieldMesh: THREE.Mesh;
  materials: ShipMaterialSet;
  lastMode: 'normal' | 'cloaked' | 'hacked';
}

interface InstancedBatchBinding {
  mesh: THREE.InstancedMesh;
  entityIndices: number[];
  factionId: FactionId;
  side: BattleSide;
}

export interface SubjectScreenStatus {
  timeSec: number;
  shotId: string;
  shotType: string;
  focusEntityId: string | null;
  effectiveSubjectId: string | null;
  subjectAlive: boolean;
  hasFocus: boolean;
  onScreen: boolean;
  ndcX: number;
  ndcY: number;
  ndcZ: number;
  distance: number;
}

interface MergedLightCandidate {
  x: number;
  y: number;
  z: number;
  r: number;
  g: number;
  b: number;
  intensity: number;
  distance: number;
}

interface LiveEntityState extends VfxLiveShipState, LiveHeroPose {
  pos: THREE.Vector3;
  lastAlivePos: THREE.Vector3;
  quat: THREE.Quaternion;
  hp: number;
  shield: number;
  speed: number;
  alive: boolean;
  visible: boolean;
  cloaked: boolean;
  hacked: boolean;
  targetId: string | null;
  hasSeenAlive: boolean;
}

interface ShockwaveImpulseEvent {
  time: number;
  x: number;
  y: number;
  z: number;
  strength: number;
  duration: number;
  refDist: number;
  isCapital: boolean;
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
const SPEED_DUST_MAX_COUNT = 160;
const SPEED_DUST_BOX_SIZE = 56;
const SPEED_DUST_HALF_BOX = SPEED_DUST_BOX_SIZE * 0.5;
const DYNAMIC_LIGHT_POOL_SIZE = 6;
const DYNAMIC_LIGHT_DECAY = 1.2;
const DYNAMIC_LIGHT_MERGE_RADIUS = 14.0;
const DYNAMIC_LIGHT_MERGE_RADIUS_SQ = DYNAMIC_LIGHT_MERGE_RADIUS * DYNAMIC_LIGHT_MERGE_RADIUS;
const WORLD_UP = new THREE.Vector3(0, 1, 0);
const WORLD_FORWARD = new THREE.Vector3(0, 0, 1);
const WORLD_RIGHT = new THREE.Vector3(1, 0, 0);

const CinematicGradeShader = {
  name: 'VoidSovereignCinematicGrade',
  uniforms: {
    tDiffuse: { value: null as THREE.Texture | null },
    uTime: { value: 0 },
    uVignette: { value: 0.22 },
    uChromaticAberration: { value: 0.0012 },
    uImpactAberration: { value: 0.0 },
    uGrain: { value: 0.018 },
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
    uniform float uVignette;
    uniform float uChromaticAberration;
    uniform float uImpactAberration;
    uniform float uGrain;
    varying vec2 vUv;

    float hash12(vec2 p) {
      vec3 p3 = fract(vec3(p.xyx) * 0.1031);
      p3 += dot(p3, p3.yzx + 33.33);
      return fract((p3.x + p3.y) * p3.z);
    }

    void main() {
      vec2 centered = vUv - 0.5;
      float r2 = dot(centered, centered);
      float r = sqrt(r2);

      // Subtle optical edge chromatic aberration + brief capital-explosion shockwave spike
      float caAmt = (uChromaticAberration + uImpactAberration) * (0.25 + 1.85 * r2);
      vec2 caOffset = centered * caAmt;

      float cr = texture2D(tDiffuse, clamp(vUv + caOffset, 0.001, 0.999)).r;
      float cg = texture2D(tDiffuse, vUv).g;
      float cb = texture2D(tDiffuse, clamp(vUv - caOffset, 0.001, 0.999)).b;
      float ca = texture2D(tDiffuse, vUv).a;
      vec3 color = vec3(cr, cg, cb);

      // Filmic optical lens vignette keeping center luminous
      float vig = 1.0 - smoothstep(0.32, 0.94, r) * uVignette;
      color *= vig;

      // Fine organic 24fps film grain to unify 3D surfaces into a cinematic frame
      float grainSeed = floor(uTime * 24.0);
      float n = (hash12(gl_FragCoord.xy + vec2(grainSeed * 17.3, grainSeed * 31.7)) - 0.5) * 2.0;
      float luma = dot(color, vec3(0.2126, 0.7152, 0.0722));
      float grainWeight = mix(0.65, 0.35, clamp(luma, 0.0, 1.0));
      color += n * uGrain * grainWeight;

      gl_FragColor = vec4(max(color, vec3(0.0)), ca);
    }
  `,
};

function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

function smoothstep01(u: number): number {
  const c = clamp(u, 0, 1);
  return c * c * (3 - 2 * c);
}

function cubicEaseInOut(u: number): number {
  const c = clamp(u, 0, 1);
  return c < 0.5 ? 4 * c * c * c : 1 - Math.pow(-2 * c + 2, 3) * 0.5;
}

function wrapMod(value: number, span: number): number {
  const m = value % span;
  return m < 0 ? m + span : m;
}

function getExpectedHullSpeed(hullId: HullId): number {
  switch (hullId) {
    case 'striker':
      return 32;
    case 'gunship':
      return 24;
    case 'cruiser':
      return 15;
    case 'artillery':
      return 12;
    case 'battleship':
      return 11;
    case 'dreadnaught':
      return 9;
    case 'factory':
    default:
      return 8;
  }
}

function isFastChaseShot(shotType: CameraShotType | undefined): boolean {
  return (
    shotType === 'dogfight_chase' ||
    shotType === 'swarm_dive' ||
    shotType === 'bow_flyby'
  );
}

/** Matches HullDamageSystem's fracture-capable hero ships (all non-drone, non-striker hulls). */
function isHeroFracturableMeta(meta: BattleEntityMeta): boolean {
  return !meta.isDrone && meta.hullId !== 'striker';
}

export class BattleViewport3D {
  private readonly container: HTMLElement;
  private readonly callbacks: BattleViewportCallbacks;

  private readonly renderer: THREE.WebGLRenderer;
  private readonly scene: THREE.Scene;
  private readonly camera: THREE.PerspectiveCamera;
  private readonly shipFactory: ShipGeometryFactory;
  private readonly environment: SpaceEnvironment;
  private readonly hullDamage: HullDamageSystem;
  private readonly vfx: VfxManager;
  private readonly fleetGroup = new THREE.Group();
  private readonly combatLights: THREE.PointLight[] = [];
  private readonly mergedLightCandidates: MergedLightCandidate[] = [];

  private composer: EffectComposer | null = null;
  private bloomPass: UnrealBloomPass | null = null;
  private outputPass: OutputPass | null = null;
  private cinematicPass: ShaderPass | null = null;
  private postProcessingBroken = false;

  private readonly resizeObserver: ResizeObserver;
  private width = 1;
  private height = 1;

  // Local 3D speed-dust streak field for high-speed chase/flyby shots
  private readonly speedDustLines: THREE.LineSegments;
  private readonly speedDustBasePositions = new Float32Array(SPEED_DUST_MAX_COUNT * 3);
  private readonly speedDustPositions = new Float32Array(SPEED_DUST_MAX_COUNT * 2 * 3);
  private readonly speedDustGeo: THREE.BufferGeometry;
  private readonly speedDustMat: THREE.LineBasicMaterial;
  private speedDustAlpha = 0;

  // Loaded battle data
  private log: BattleLog | null = null;
  private script: CameraScript | null = null;
  private entityIdToIndex = new Map<string, number>();
  private shieldHitTimes = new Map<string, number[]>();
  private shockwaveEvents: ShockwaveImpulseEvent[] = [];

  private heroBindings: HeroEntityBinding[] = [];
  private instancedBatches: InstancedBatchBinding[] = [];
  private liveStates: LiveEntityState[] = [];
  private entityFirstAlivePos: THREE.Vector3[] = [];
  private entityLastAlivePos: THREE.Vector3[] = [];

  // Playback state
  private timeSec = 0;
  private lastEvaluatedTimeSec = -1;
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
  private readonly camRenderPos = new THREE.Vector3(0, 95, 250);
  private readonly camRenderTarget = new THREE.Vector3(0, 0, 0);
  private readonly prevCamPos = new THREE.Vector3(0, 95, 250);
  private readonly camVelocity = new THREE.Vector3(0, 0, 0);
  private hasPrevCamPos = false;
  private camCurrentRollDeg = 0;
  private impactAberration = 0;

  // Free camera orbit/pan/multi-touch state
  private readonly freeTarget = new THREE.Vector3(0, 0, 0);
  private freeYaw = 0;
  private freePitch = 0.36;
  private freeDistance = 260;
  private dragMode: 'none' | 'orbit' | 'pan' | 'pinch' = 'none';
  private lastPointerX = 0;
  private lastPointerY = 0;
  private readonly activePointers = new Map<number, { x: number; y: number }>();
  private pinchPrevDist = 0;
  private pinchPrevMidX = 0;
  private pinchPrevMidY = 0;
  private readonly isMobileDevice: boolean;
  private contextLost = false;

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
  private readonly tmpVec4 = new THREE.Vector3();
  private readonly tmpCamForward = new THREE.Vector3();
  private readonly tmpCamRight = new THREE.Vector3();
  private readonly tmpCamUp = new THREE.Vector3();
  private readonly tmpShipFwd = new THREE.Vector3();
  private readonly tmpShipUp = new THREE.Vector3();
  private readonly tmpHorizRight = new THREE.Vector3();
  private readonly tmpHorizUp = new THREE.Vector3();
  private readonly tmpShakeOffset = new THREE.Vector3();
  private readonly tmpBasisRight = new THREE.Vector3();
  private readonly tmpBasisUp = new THREE.Vector3();
  private readonly tmpBiasDirSubj = new THREE.Vector3();
  private readonly tmpBiasDirSec = new THREE.Vector3();
  private readonly tmpBiasDirCur = new THREE.Vector3();
  private readonly tmpSubjectPos = new THREE.Vector3();
  private readonly tmpWhipFromDir = new THREE.Vector3();
  private readonly tmpWhipToDir = new THREE.Vector3();
  private readonly tmpWhipQuat = new THREE.Quaternion();
  private readonly tmpProjCam = new THREE.Vector3();
  private readonly tmpProjNdc = new THREE.Vector3();
  private readonly tmpLightColorA = new THREE.Color();
  private readonly tmpRaycaster = new THREE.Raycaster();
  private readonly tmpNdc = new THREE.Vector2();
  private readonly tmpSphere = new THREE.Sphere();
  private readonly tmpHitPoint = new THREE.Vector3();
  private readonly zeroMatrix = new THREE.Matrix4().makeScale(0, 0, 0);

  // Pre-bound VFX & HullDamage lookups (zero per-frame closure allocations)
  private readonly getVfxEntityPosBound: (entityId: string, out: THREE.Vector3) => boolean;
  private readonly getLiveVfxStateBound: (entityIndex: number) => VfxLiveShipState | undefined;
  private readonly getLiveHeroPoseBound: (entityIndex: number) => LiveHeroPose | undefined;

  // Bound DOM listeners for clean removal
  private readonly handlePointerDownBound: (e: PointerEvent) => void;
  private readonly handlePointerMoveBound: (e: PointerEvent) => void;
  private readonly handlePointerUpBound: (e: PointerEvent) => void;
  private readonly handleWheelBound: (e: WheelEvent) => void;
  private readonly handleContextMenuBound: (e: MouseEvent) => void;
  private readonly handleOrientationResizeBound: () => void;
  private readonly handleContextLostBound: (e: Event) => void;
  private readonly handleContextRestoredBound: () => void;

  constructor(container: HTMLElement, callbacks?: BattleViewportCallbacks) {
    this.container = container;
    this.callbacks = callbacks ?? {};
    this.isMobileDevice = isMobileOrTouchDevice();

    this.width = Math.max(1, container.clientWidth || window.innerWidth || 1280);
    this.height = Math.max(1, container.clientHeight || window.innerHeight || 720);

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color('#04070e');

    this.camera = new THREE.PerspectiveCamera(50, this.width / this.height, 0.8, 4200);
    this.camera.position.copy(this.camCurrentPos);
    this.camera.lookAt(this.camCurrentTarget);

    this.renderer = new THREE.WebGLRenderer({
      antialias: !this.isMobileDevice,
      powerPreference: 'high-performance',
      preserveDrawingBuffer: true,
    });
    this.renderer.setSize(this.width, this.height, false);
    const initialDprCap = getRecommendedPixelRatioCap(this.quality, this.isMobileDevice);
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, initialDprCap));
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.04;
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;

    const canvas = this.renderer.domElement;
    canvas.style.width = '100%';
    canvas.style.height = '100%';
    canvas.style.display = 'block';
    canvas.style.touchAction = 'none';
    container.appendChild(canvas);

    this.shipFactory = new ShipGeometryFactory();
    this.environment = new SpaceEnvironment();
    this.hullDamage = new HullDamageSystem(this.shipFactory);
    this.vfx = new VfxManager();

    this.fleetGroup.name = 'battle_fleets';
    this.scene.add(this.fleetGroup);
    this.scene.add(this.hullDamage.group);
    this.scene.add(this.vfx.group);

    // Pooled dynamic combat PointLights (driven by VfxManager + HullDamageSystem pulses)
    for (let i = 0; i < DYNAMIC_LIGHT_POOL_SIZE; i++) {
      const light = new THREE.PointLight(0xffffff, 0, 80, DYNAMIC_LIGHT_DECAY);
      light.castShadow = false;
      light.visible = false;
      light.name = `combat_point_light_${i}`;
      this.scene.add(light);
      this.combatLights.push(light);
    }

    const dust = this.createSpeedDustField();
    this.speedDustLines = dust.lines;
    this.speedDustGeo = dust.geometry;
    this.speedDustMat = dust.material;
    this.speedDustLines.visible = false;
    this.scene.add(this.speedDustLines);

    this.getVfxEntityPosBound = (entityId: string, out: THREE.Vector3): boolean =>
      this.resolveEntityPosition(entityId, this.timeSec, out);
    this.getLiveVfxStateBound = (entityIndex: number): VfxLiveShipState | undefined =>
      this.liveStates[entityIndex];
    this.getLiveHeroPoseBound = (entityIndex: number): LiveHeroPose | undefined =>
      this.liveStates[entityIndex];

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
    this.handleOrientationResizeBound = () => {
      this.handleResize();
    };
    this.handleContextLostBound = (e: Event) => {
      e.preventDefault();
      this.contextLost = true;
    };
    this.handleContextRestoredBound = () => {
      this.contextLost = false;
      this.postProcessingBroken = false;
      this.initPostProcessing();
      this.handleResize();
      if (this.log) {
        this.renderScene();
      }
    };

    canvas.addEventListener('pointerdown', this.handlePointerDownBound);
    window.addEventListener('pointermove', this.handlePointerMoveBound);
    window.addEventListener('pointerup', this.handlePointerUpBound);
    window.addEventListener('pointercancel', this.handlePointerUpBound);
    canvas.addEventListener('wheel', this.handleWheelBound, { passive: false });
    canvas.addEventListener('contextmenu', this.handleContextMenuBound);
    window.addEventListener('orientationchange', this.handleOrientationResizeBound);
    window.addEventListener('resize', this.handleOrientationResizeBound);
    canvas.addEventListener('webglcontextlost', this.handleContextLostBound, false);
    canvas.addEventListener('webglcontextrestored', this.handleContextRestoredBound, false);

    if (typeof window !== 'undefined') {
      (window as unknown as { __voidSovereignViewport?: BattleViewport3D }).__voidSovereignViewport =
        this;
    }

    this.lastRafTimestamp = performance.now();
    this.rafId = requestAnimationFrame((ts) => this.tickLoop(ts));
  }

  private createSpeedDustField(): {
    lines: THREE.LineSegments;
    geometry: THREE.BufferGeometry;
    material: THREE.LineBasicMaterial;
  } {
    // Deterministic Halton-like distribution inside [-28..28]^3 around the camera
    const colors = new Float32Array(SPEED_DUST_MAX_COUNT * 2 * 3);
    for (let i = 0; i < SPEED_DUST_MAX_COUNT; i++) {
      const rx = ((i * 0.61803398875) % 1) * SPEED_DUST_BOX_SIZE;
      const ry = ((i * 0.75487766625 + 0.31) % 1) * SPEED_DUST_BOX_SIZE;
      const rz = ((i * 0.56984029099 + 0.67) % 1) * SPEED_DUST_BOX_SIZE;
      this.speedDustBasePositions[i * 3] = rx;
      this.speedDustBasePositions[i * 3 + 1] = ry;
      this.speedDustBasePositions[i * 3 + 2] = rz;

      // Head vertex: subtle icy starlight; tail vertex: faded dark blue for clean directional taper
      const bright = 0.55 + ((i * 37) % 100) * 0.0045;
      const headIdx = i * 6;
      colors[headIdx] = 0.72 * bright;
      colors[headIdx + 1] = 0.86 * bright;
      colors[headIdx + 2] = 1.0 * bright;
      colors[headIdx + 3] = 0.05;
      colors[headIdx + 4] = 0.09;
      colors[headIdx + 5] = 0.14;
    }

    const geometry = new THREE.BufferGeometry();
    const posAttr = new THREE.BufferAttribute(this.speedDustPositions, 3);
    posAttr.setUsage(THREE.DynamicDrawUsage);
    geometry.setAttribute('position', posAttr);
    geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));

    const material = new THREE.LineBasicMaterial({
      vertexColors: true,
      transparent: true,
      opacity: 0.0,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      toneMapped: false,
    });

    const lines = new THREE.LineSegments(geometry, material);
    lines.name = 'camera_speed_dust';
    lines.frustumCulled = false;
    lines.renderOrder = 3;
    return { lines, geometry, material };
  }

  private initPostProcessing(): void {
    this.disposeComposer();
    if (this.postProcessingBroken || this.quality === 'low') {
      return;
    }

    try {
      const composer = new EffectComposer(this.renderer);
      const renderPass = new RenderPass(this.scene, this.camera);
      const isUltra = this.quality === 'ultra';
      const bloomPass = new UnrealBloomPass(
        new THREE.Vector2(this.width, this.height),
        isUltra ? 0.44 : 0.3,
        isUltra ? 0.4 : 0.34,
        isUltra ? 0.82 : 0.85,
      );
      const outputPass = new OutputPass();
      const cinematicPass = new ShaderPass(CinematicGradeShader);
      cinematicPass.uniforms.uVignette.value = 0.22;
      cinematicPass.uniforms.uChromaticAberration.value = isUltra ? 0.0012 : 0.0008;
      cinematicPass.uniforms.uImpactAberration.value = 0.0;
      cinematicPass.uniforms.uGrain.value = isUltra ? 0.018 : 0.012;

      composer.addPass(renderPass);
      composer.addPass(bloomPass);
      composer.addPass(outputPass);
      composer.addPass(cinematicPass);
      composer.setSize(this.width, this.height);

      this.composer = composer;
      this.bloomPass = bloomPass;
      this.outputPass = outputPass;
      this.cinematicPass = cinematicPass;
    } catch {
      this.postProcessingBroken = true;
      this.disposeComposer();
    }
  }

  private disposeComposer(): void {
    if (this.cinematicPass) {
      this.cinematicPass.dispose();
      this.cinematicPass = null;
    }
    if (this.outputPass) {
      this.outputPass.dispose();
      this.outputPass = null;
    }
    if (this.bloomPass) {
      this.bloomPass.dispose();
      this.bloomPass = null;
    }
    if (this.composer) {
      this.composer.dispose();
      this.composer = null;
    }
  }

  private handleResize(): void {
    if (this.disposed) return;
    const w = Math.max(1, this.container.clientWidth);
    const h = Math.max(1, this.container.clientHeight);
    if (w === this.width && h === this.height) return;

    this.width = w;
    this.height = h;
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h, false);
    if (this.composer) {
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
    this.lastEvaluatedTimeSec = -1;
    this.playing = false;
    this.lastEventCursorTime = -0.001;
    this.lastShotId = null;
    this.focusEntityId = null;
    this.selectedEntityId = null;
    this.hasPrevCamPos = false;
    this.camCurrentRollDeg = 0;
    this.speedDustAlpha = 0;
    this.impactAberration = 0;

    // Build environment, localized hull-damage/fracture system, & full snapshot-aware VFX pipeline
    this.environment.build(this.scene, this.renderer, log.setup, this.quality);
    this.hullDamage.setQuality(this.quality);
    this.hullDamage.loadBattle(log);
    this.vfx.setQuality(this.quality);
    this.vfx.loadBattle(log);

    // Index shield hits & distance-attenuated shockwave impulses for camera shake & impact CA
    this.entityIdToIndex.clear();
    this.shieldHitTimes.clear();
    this.shockwaveEvents = [];

    for (let i = 0; i < log.entities.length; i++) {
      this.entityIdToIndex.set(log.entities[i].id, i);
    }

    // Precompute deterministic first-alive & last-alive positions so seek(t) to any timestamp never falls back to (0,0,0)
    this.precomputeEntityAnchorPositions(log);

    for (const ev of log.events) {
      if (ev.type === 'shield_hit' && ev.targetId) {
        let list = this.shieldHitTimes.get(ev.targetId);
        if (!list) {
          list = [];
          this.shieldHitTimes.set(ev.targetId, list);
        }
        list.push(ev.time);
      } else if (ev.type === 'capital_destroyed') {
        this.shockwaveEvents.push({
          time: ev.time,
          x: ev.position[0],
          y: ev.position[1],
          z: ev.position[2],
          strength: 2.35,
          duration: 1.15,
          refDist: 145,
          isCapital: true,
        });
      } else if (ev.type === 'ship_destroyed') {
        this.shockwaveEvents.push({
          time: ev.time,
          x: ev.position[0],
          y: ev.position[1],
          z: ev.position[2],
          strength: 0.72,
          duration: 0.46,
          refDist: 62,
          isCapital: false,
        });
      } else if (ev.type === 'flak_burst') {
        this.shockwaveEvents.push({
          time: ev.time,
          x: ev.position[0],
          y: ev.position[1],
          z: ev.position[2],
          strength: 0.44,
          duration: 0.34,
          refDist: 54,
          isCapital: false,
        });
      }
    }
    this.shockwaveEvents.sort((a, b) => a.time - b.time);

    // Allocate live state array
    this.liveStates = log.entities.map((_, i) => ({
      pos: this.entityFirstAlivePos[i] ? this.entityFirstAlivePos[i].clone() : new THREE.Vector3(),
      lastAlivePos: this.entityFirstAlivePos[i]
        ? this.entityFirstAlivePos[i].clone()
        : new THREE.Vector3(),
      quat: new THREE.Quaternion(),
      hp: 0,
      shield: 0,
      speed: 0,
      alive: false,
      visible: false,
      cloaked: false,
      hacked: false,
      targetId: null,
      hasSeenAlive: false,
    }));

    // Partition entities: InstancedMesh batches for drones & strikers (< 60 draw calls!),
    // individual Hero Ship groups for gunships, cruisers, artillery, battleships, dreadnaughts, factories.
    const instancedBuckets = new Map<
      string,
      { factionId: FactionId; side: BattleSide; kind: 'drone' | 'striker'; indices: number[] }
    >();

    // Count cloaking strikers to keep draw calls bounded even in extreme custom fleets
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
        const group = this.shipFactory.createHeroShip(meta.factionId, meta.hullId, meta.side);
        const materials = this.shipFactory.getMaterials(meta.factionId, meta.side);
        const primaryMesh = group.getObjectByName('hull_primary') as THREE.Mesh;
        const secondaryMesh = group.getObjectByName('hull_secondary') as THREE.Mesh;
        const emissiveMesh = group.getObjectByName('hull_emissive') as THREE.Mesh;
        const shieldMesh = group.getObjectByName('shield_bubble') as THREE.Mesh;
        group.visible = false;
        this.fleetGroup.add(group);
        this.heroBindings.push({
          entityIndex: i,
          group,
          primaryMesh,
          secondaryMesh,
          emissiveMesh,
          shieldMesh,
          materials,
          lastMode: 'normal',
        });
      }
    }

    for (const bucket of instancedBuckets.values()) {
      const assets = this.shipFactory.getInstancedAssets(
        bucket.factionId,
        bucket.kind,
        bucket.side,
      );
      const count = Math.max(1, bucket.indices.length);
      const mesh = new THREE.InstancedMesh(assets.geometry, assets.materials, count);
      mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      mesh.frustumCulled = false;
      this.tmpColor.setRGB(1, 1, 1);
      for (let slot = 0; slot < count; slot++) {
        mesh.setColorAt(slot, this.tmpColor);
      }
      if (mesh.instanceColor) {
        mesh.instanceColor.needsUpdate = true;
      }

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

  private precomputeEntityAnchorPositions(log: BattleLog): void {
    const count = log.entities.length;
    this.entityFirstAlivePos = new Array<THREE.Vector3>(count);
    this.entityLastAlivePos = new Array<THREE.Vector3>(count);

    for (let i = 0; i < count; i++) {
      const meta = log.entities[i];
      const firstPos = new THREE.Vector3();
      if (!this.sampleSnapshotPosition(i, meta.spawnTime, firstPos)) {
        this.sampleSnapshotPosition(i, 0, firstPos);
      }
      this.entityFirstAlivePos[i] = firstPos;

      const lastPos = new THREE.Vector3();
      const lastT =
        meta.deathTime !== null ? Math.max(meta.spawnTime, meta.deathTime - 0.02) : log.duration;
      if (!this.sampleSnapshotPosition(i, lastT, lastPos)) {
        lastPos.copy(firstPos);
      }
      this.entityLastAlivePos[i] = lastPos;
    }
  }

  private clearBattleScene(): void {
    for (const h of this.heroBindings) {
      this.fleetGroup.remove(h.group);
      // Dispose cloned per-ship shield material (shared geometries/materials live in ShipGeometryFactory)
      (h.shieldMesh.material as THREE.Material).dispose();
    }
    this.heroBindings = [];

    for (const b of this.instancedBatches) {
      this.fleetGroup.remove(b.mesh);
      b.mesh.dispose();
    }
    this.instancedBatches = [];

    this.liveStates = [];
    this.entityFirstAlivePos = [];
    this.entityLastAlivePos = [];
    this.lastEvaluatedTimeSec = -1;
    this.hullDamage.reset();
    this.vfx.reset();
    this.disableAllCombatLights();
  }

  public play(): void {
    if (!this.log) return;
    if (this.timeSec >= this.log.duration - 0.05) {
      this.timeSec = 0;
      this.lastEventCursorTime = -0.001;
      this.lastShotId = null;
      this.lastEvaluatedTimeSec = -1;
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
    this.lastEvaluatedTimeSec = -1;
    this.evaluateAtTime(clamped, 0, true);
    this.renderScene();
    this.emitFrameUpdate();
  }

  public getBattleLog(): BattleLog | null {
    return this.log;
  }

  public getCurrentTime(): number {
    return this.timeSec;
  }

  public getDuration(): number {
    return this.log?.duration ?? 0;
  }

  public getCurrentShot(): CameraShot | null {
    return this.getActiveShot(this.timeSec);
  }

  public getSubjectScreenStatus(): SubjectScreenStatus {
    const shot = this.getActiveShot(this.timeSec);
    const shotId = shot?.id ?? '';
    const shotType = shot?.shotType ?? 'none';
    const focusEntityId = this.focusEntityId ?? shot?.focusEntityId ?? null;

    if (!this.log) {
      return {
        timeSec: this.timeSec,
        shotId,
        shotType,
        focusEntityId,
        effectiveSubjectId: null,
        subjectAlive: false,
        hasFocus: false,
        onScreen: false,
        ndcX: 0,
        ndcY: 0,
        ndcZ: 0,
        distance: 0,
      };
    }

    const resolved = this.resolveEffectiveSubject(shot, this.timeSec, this.tmpSubjectPos);
    if (!resolved.hasSubject || !resolved.effectiveSubjectId) {
      return {
        timeSec: this.timeSec,
        shotId,
        shotType,
        focusEntityId,
        effectiveSubjectId: null,
        subjectAlive: false,
        hasFocus: false,
        onScreen: false,
        ndcX: 0,
        ndcY: 0,
        ndcZ: 0,
        distance: 0,
      };
    }

    this.camera.updateMatrixWorld();
    this.camera.matrixWorldInverse.copy(this.camera.matrixWorld).invert();

    this.tmpProjCam.copy(this.tmpSubjectPos).applyMatrix4(this.camera.matrixWorldInverse);
    const depth = -this.tmpProjCam.z;
    const distance = this.camera.position.distanceTo(this.tmpSubjectPos);

    this.tmpProjNdc.copy(this.tmpSubjectPos).project(this.camera);
    const ndcX = this.tmpProjNdc.x;
    const ndcY = this.tmpProjNdc.y;
    const ndcZ = this.tmpProjNdc.z;

    const onScreen =
      depth > 0 &&
      ndcZ >= -1 &&
      ndcZ <= 1 &&
      Math.abs(ndcX) <= 1.0 &&
      Math.abs(ndcY) <= 1.0;

    return {
      timeSec: this.timeSec,
      shotId,
      shotType,
      focusEntityId,
      effectiveSubjectId: resolved.effectiveSubjectId,
      subjectAlive: resolved.alive,
      hasFocus: true,
      onScreen,
      ndcX,
      ndcY,
      ndcZ,
      distance,
    };
  }

  public setSpeed(mult: number): void {
    this.speed = clamp(mult, 0.1, 8.0);
  }

  public setCameraMode(mode: 'cinematic' | 'free'): void {
    if (this.cameraMode === mode) return;
    this.cameraMode = mode;

    if (mode === 'free') {
      // Seamlessly initialize free orbit parameters from current cinematic camera pose
      this.camera.up.copy(WORLD_UP);
      this.camCurrentRollDeg = 0;
      this.freeTarget.copy(this.camCurrentTarget);
      const offset = this.tmpVec.subVectors(this.camera.position, this.freeTarget);
      this.freeDistance = clamp(offset.length(), 14, 950);
      this.freeYaw = Math.atan2(offset.x, offset.z);
      this.freePitch = clamp(
        Math.asin(clamp(offset.y / Math.max(0.01, this.freeDistance), -0.99, 0.99)),
        -1.42,
        1.42,
      );
      this.speedDustLines.visible = false;
      this.speedDustAlpha = 0;
    } else {
      this.lastShotId = null;
      this.lastEvaluatedTimeSec = -1;
    }
  }

  public setQuality(q: GraphicsQuality): void {
    if (this.quality === q) return;
    this.quality = q;

    const dprCap = getRecommendedPixelRatioCap(q, this.isMobileDevice);
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, dprCap));
    this.hullDamage.setQuality(q);
    this.vfx.setQuality(q);
    this.initPostProcessing();

    if (q === 'low') {
      this.speedDustLines.visible = false;
      this.speedDustAlpha = 0;
      this.disableAllCombatLights();
    } else if (this.log) {
      this.updateDynamicCombatLights(this.timeSec);
    }

    if (this.log) {
      this.environment.build(this.scene, this.renderer, this.log.setup, this.quality);
    }
  }

  public focusEntity(entityId: string | null): void {
    this.focusEntityId = entityId;
    if (entityId && this.cameraMode === 'free') {
      const idx = this.entityIdToIndex.get(entityId);
      if (idx !== undefined && this.resolveEntityPosition(entityId, this.timeSec, this.tmpPosA)) {
        this.freeTarget.copy(this.tmpPosA);
        const meta = this.log?.entities[idx];
        if (meta) {
          this.freeDistance = clamp(Math.max(24, meta.radius * 5.2), 18, 280);
        }
      }
    }
  }

  public setSelectedEntity(entityId: string | null): void {
    this.selectedEntityId = entityId;
    if (!this.playing && this.log) {
      this.renderScene();
      this.emitFrameUpdate();
    }
  }

  public pickShipAt(clientX: number, clientY: number, extraTolerancePx = 0): string | null {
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

    // 2. Nearest projected screen-space marker snap (wider tolerance on touch screens)
    const snapRadiusPx = PICK_SNAP_RADIUS_PX + Math.max(0, extraTolerancePx);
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

      const worldPos = this.tmpPosA;
      if (st.alive) {
        worldPos.copy(st.pos);
      } else if (!this.resolveEntityPosition(meta.id, this.timeSec, worldPos)) {
        worldPos.copy(st.lastAlivePos);
      }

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

      // Projected screen-space distance test
      this.tmpVec2.copy(worldPos).project(this.camera);
      if (this.tmpVec2.z >= -1 && this.tmpVec2.z <= 1) {
        const sx = (this.tmpVec2.x * 0.5 + 0.5) * rect.width;
        const sy = (-this.tmpVec2.y * 0.5 + 0.5) * rect.height;
        const pxDist = Math.hypot(sx - localX, sy - localY);
        if (pxDist <= snapRadiusPx) {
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
        this.lastEvaluatedTimeSec = -1;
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

  private tickLoop(timestamp: number): void {
    if (this.disposed) return;

    const rawDt = Math.min(0.06, Math.max(0.001, (timestamp - this.lastRafTimestamp) / 1000));
    this.lastRafTimestamp = timestamp;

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
    this.syncShipVisuals(t);

    // Update localized hull damage, craters, directional breaches & 3D rigid-body fracture chunks
    this.hullDamage.update(t, this.log.entities, this.getLiveHeroPoseBound);

    this.vfx.update(t, this.getVfxEntityPosBound);
    this.vfx.updateDynamicShipFx(t, this.log.entities, this.getLiveVfxStateBound);

    // Drive pooled dynamic PointLights from VfxManager + HullDamageSystem flashes
    this.updateDynamicCombatLights(t);

    this.updateCamera(t, dt, snapCamera);
    this.camera.updateMatrixWorld();

    // Update SpaceEnvironment AFTER camera pose so sun anamorphic flares & iris ghosts track the exact frame
    this.environment.update(t, this.camera);

    this.updateSpeedDust(t, dt, snapCamera);

    if (this.cinematicPass) {
      this.cinematicPass.uniforms.uTime.value = t;
      this.cinematicPass.uniforms.uImpactAberration.value = this.impactAberration;
    }
  }

  private getDynamicLightBudget(): number {
    if (this.quality === 'ultra') return 6;
    if (this.quality === 'medium') return 3;
    return 0;
  }

  private disableAllCombatLights(): void {
    for (let i = 0; i < this.combatLights.length; i++) {
      const light = this.combatLights[i];
      light.intensity = 0;
      light.visible = false;
    }
  }

  private updateDynamicCombatLights(t: number): void {
    const budget = this.getDynamicLightBudget();
    if (budget <= 0) {
      this.disableAllCombatLights();
      return;
    }

    const vfxPulses: VfxLightPulse[] = this.vfx.getActiveLightPulses(t);
    const hullPulses: DynamicLightPulse[] = this.hullDamage.getActiveDynamicLights(t);

    // Spatially merge overlapping pulses from VfxManager & HullDamageSystem so simultaneous
    // capital explosions + hull fractures illuminate armor vividly without clipping to flat white.
    this.mergedLightCandidates.length = 0;

    const ingestPulse = (p: VfxLightPulse | DynamicLightPulse): void => {
      if (
        !Number.isFinite(p.intensity) ||
        p.intensity <= 0.15 ||
        !Number.isFinite(p.distance) ||
        p.distance <= 1
      ) {
        return;
      }
      this.tmpLightColorA.setHex(p.color);
      for (let i = 0; i < this.mergedLightCandidates.length; i++) {
        const c = this.mergedLightCandidates[i];
        const dx = c.x - p.x;
        const dy = c.y - p.y;
        const dz = c.z - p.z;
        if (dx * dx + dy * dy + dz * dz <= DYNAMIC_LIGHT_MERGE_RADIUS_SQ) {
          const hi = Math.max(c.intensity, p.intensity);
          const lo = Math.min(c.intensity, p.intensity);
          const total = c.intensity + p.intensity;
          const wP = p.intensity / Math.max(1e-4, total);
          c.x += (p.x - c.x) * wP;
          c.y += (p.y - c.y) * wP;
          c.z += (p.z - c.z) * wP;
          c.r += (this.tmpLightColorA.r - c.r) * wP;
          c.g += (this.tmpLightColorA.g - c.g) * wP;
          c.b += (this.tmpLightColorA.b - c.b) * wP;
          c.intensity = hi + lo * 0.25;
          c.distance = Math.max(c.distance, p.distance);
          return;
        }
      }
      this.mergedLightCandidates.push({
        x: p.x,
        y: p.y,
        z: p.z,
        r: this.tmpLightColorA.r,
        g: this.tmpLightColorA.g,
        b: this.tmpLightColorA.b,
        intensity: p.intensity,
        distance: p.distance,
      });
    };

    for (let i = 0; i < hullPulses.length; i++) {
      ingestPulse(hullPulses[i]);
    }
    for (let i = 0; i < vfxPulses.length; i++) {
      ingestPulse(vfxPulses[i]);
    }

    if (this.mergedLightCandidates.length > 1) {
      this.mergedLightCandidates.sort((a, b) => b.intensity - a.intensity);
    }

    const activeCount = Math.min(budget, this.mergedLightCandidates.length);
    for (let i = 0; i < this.combatLights.length; i++) {
      const light = this.combatLights[i];
      if (i < activeCount) {
        const c = this.mergedLightCandidates[i];
        // Soft-knee headroom compression calibrated for ACES Filmic + UnrealBloomPass (threshold 0.82)
        const balancedIntensity =
          c.intensity <= 32 ? c.intensity : 32 + 14 * (1 - Math.exp(-(c.intensity - 32) / 26));
        light.position.set(c.x, c.y, c.z);
        light.color.setRGB(c.r, c.g, c.b);
        light.intensity = balancedIntensity;
        light.distance = clamp(c.distance, 20, 210);
        light.visible = true;
      } else {
        light.intensity = 0;
        light.visible = false;
      }
    }
  }

  private sampleSnapshotPosition(
    entityIndex: number,
    targetTime: number,
    out: THREE.Vector3,
  ): boolean {
    const log = this.log;
    if (!log || log.snapshots.length === 0) return false;

    const snaps = log.snapshots;
    let idxA = 0;
    let idxB = 0;

    if (targetTime <= snaps[0].time) {
      idxA = 0;
      idxB = 0;
    } else if (targetTime >= snaps[snaps.length - 1].time) {
      idxA = snaps.length - 1;
      idxB = snaps.length - 1;
    } else {
      let lo = 0;
      let hi = snaps.length - 1;
      while (lo + 1 < hi) {
        const mid = (lo + hi) >>> 1;
        if (snaps[mid].time <= targetTime) {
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
    const fA = this.getFrameForEntity(snapA.entities, entityIndex);
    const fB = this.getFrameForEntity(snapB.entities, entityIndex);
    if (!fA && !fB) return false;

    const a = fA ?? fB!;
    const b = fB ?? fA!;
    const span = snapB.time - snapA.time;
    const alpha = span > 1e-5 ? clamp((targetTime - snapA.time) / span, 0, 1) : 0;

    out.set(
      a.x + (b.x - a.x) * alpha,
      a.y + (b.y - a.y) * alpha,
      a.z + (b.z - a.z) * alpha,
    );
    return Number.isFinite(out.x) && Number.isFinite(out.y) && Number.isFinite(out.z);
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
        live.speed = 0;
        continue;
      }

      const a = fA ?? fB!;
      const b = fB ?? fA!;

      const spawned = t >= meta.spawnTime;
      const dead = meta.deathTime !== null && t >= meta.deathTime;
      // Match HullDamageSystem's exact deathTime boundary for zero-gap / zero-overlap handoff
      const isAlive = spawned && !dead;

      this.tmpPosA.set(a.x, a.y, a.z);
      this.tmpPosB.set(b.x, b.y, b.z);
      live.pos.lerpVectors(this.tmpPosA, this.tmpPosB, alpha);

      if (isAlive) {
        live.speed =
          span > 1e-4
            ? this.tmpPosA.distanceTo(this.tmpPosB) / span
            : getExpectedHullSpeed(meta.hullId) * 0.85;
      } else {
        live.speed = 0;
      }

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
          live.quat.setFromUnitVectors(WORLD_FORWARD, this.tmpVec);
        }
      }

      live.hp = a.hp + (b.hp - a.hp) * alpha;
      live.shield = a.shield + (b.shield - a.shield) * alpha;
      live.targetId = alpha < 0.5 ? a.targetId : b.targetId;
      live.cloaked = alpha < 0.5 ? a.cloaked : b.cloaked;
      live.hacked = alpha < 0.5 ? a.hacked : b.hacked;
      live.alive = isAlive;

      // Keep lastAlivePos scrub-deterministic even on direct seek(t) jumps
      if (isAlive) {
        live.lastAlivePos.copy(live.pos);
        live.hasSeenAlive = true;
      } else if (dead && this.entityLastAlivePos[i]) {
        live.lastAlivePos.copy(this.entityLastAlivePos[i]);
        live.hasSeenAlive = true;
      } else if (this.entityFirstAlivePos[i]) {
        live.lastAlivePos.copy(this.entityFirstAlivePos[i]);
      } else {
        live.lastAlivePos.copy(live.pos);
      }

      // Hero ships hand off instantaneously to HullDamageSystem 3D fracture chunks at deathTime;
      // only instanced fighters/drones and cloaking strikers keep the quick 0.16s vanish flash.
      const isHeroFracturable = isHeroFracturableMeta(meta);
      const inDeathFade =
        !isHeroFracturable &&
        meta.deathTime !== null &&
        t >= meta.deathTime &&
        t <= meta.deathTime + 0.16;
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

    // 1. Update Hero Ships
    for (const h of this.heroBindings) {
      const meta = log.entities[h.entityIndex];
      const live = this.liveStates[h.entityIndex];
      const isHeroFracturable = isHeroFracturableMeta(meta);

      // Seamless handoff: immediately hide intact hero ship on the exact frame of destruction
      // so HullDamageSystem's matching 3D fractured hull sections take over with zero shrink-out!
      if (
        !live.visible ||
        (isHeroFracturable && (!live.alive || (meta.deathTime !== null && t >= meta.deathTime)))
      ) {
        h.group.visible = false;
        continue;
      }

      h.group.visible = true;
      h.group.position.copy(live.pos);
      h.group.quaternion.copy(live.quat);

      // Warp-in stretch (and quick vanish only for non-fracturable cloaking strikers)
      const warpAge = t - meta.spawnTime;
      if (warpAge >= 0 && warpAge < 0.45) {
        const wu = warpAge / 0.45;
        const ease = 1 - Math.pow(1 - wu, 3);
        h.group.scale.set(0.45 + 0.55 * ease, 0.45 + 0.55 * ease, 3.0 - 2.0 * ease);
      } else if (!isHeroFracturable && meta.deathTime !== null && t >= meta.deathTime) {
        const du = clamp((t - meta.deathTime) / 0.16, 0, 1);
        const s = Math.max(0.01, 1 - du);
        h.group.scale.setScalar(s);
      } else {
        h.group.scale.setScalar(1);
      }

      // Dynamic engine thruster plumes & strobing navigation beacons
      const expectedSpeed = getExpectedHullSpeed(meta.hullId);
      let throttle = clamp(0.42 + (live.speed / expectedSpeed) * 0.78, 0.35, 1.55);
      if (warpAge >= 0 && warpAge < 0.65) {
        const warpBoost = 1 - warpAge / 0.65;
        throttle = Math.max(throttle, 1.05 + warpBoost * 0.75);
      } else if (meta.maxHp > 0 && live.hp / meta.maxHp < 0.22) {
        const sputter = 0.5 + 0.5 * Math.sin(t * 27 + h.entityIndex * 3.1);
        throttle *= 0.35 + sputter * 0.4;
      }
      this.shipFactory.updateHeroShipThrusters(
        h.group,
        t,
        throttle,
        live.cloaked || !live.alive,
      );

      // Cloaked / Hacked material mode
      const hackFlicker = live.hacked && Math.sin(t * 38 + h.entityIndex) > 0;
      const desiredMode: 'normal' | 'cloaked' | 'hacked' = live.cloaked
        ? 'cloaked'
        : hackFlicker
          ? 'hacked'
          : 'normal';

      if (desiredMode !== h.lastMode) {
        h.lastMode = desiredMode;
        if (desiredMode === 'cloaked') {
          h.primaryMesh.material = h.materials.cloaked;
          h.secondaryMesh.material = h.materials.cloaked;
          h.emissiveMesh.material = h.materials.cloaked;
        } else if (desiredMode === 'hacked') {
          h.primaryMesh.material = h.materials.hacked;
          h.secondaryMesh.material = h.materials.secondary;
          h.emissiveMesh.material = h.materials.hacked;
        } else {
          h.primaryMesh.material = h.materials.primary;
          h.secondaryMesh.material = h.materials.secondary;
          h.emissiveMesh.material = h.materials.emissive;
        }
      }

      // Shield hit bubble flash (suppressed while cloaked so stealth ships stay dark/camouflaged)
      const shieldGlow = live.cloaked ? 0 : this.getRecentShieldFlash(meta.id, t);
      const shieldMat = h.shieldMesh.material as THREE.MeshBasicMaterial;
      if (shieldGlow > 0.01 && live.shield > 0) {
        h.shieldMesh.visible = true;
        shieldMat.opacity = shieldGlow * 0.42;
      } else {
        h.shieldMesh.visible = false;
      }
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
          const s = Math.max(0.01, 1 - clamp((t - meta.deathTime) / 0.16, 0, 1));
          this.tmpScale.setScalar(s);
        } else {
          this.tmpScale.set(1, 1, 1);
        }

        this.tmpMat.compose(live.pos, live.quat, this.tmpScale);
        batch.mesh.setMatrixAt(slot, this.tmpMat);

        if (live.cloaked) {
          // Subtle dark ghostly stealth shimmer blending into deep space (never bright solid blue)
          const shimmer = 0.055 + 0.035 * Math.sin(t * 7.5 + entityIndex * 1.9);
          this.tmpColor.setRGB(shimmer * 0.45, shimmer * 1.1, shimmer * 1.55);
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

  private getRecentShieldFlash(entityId: string, t: number): number {
    const times = this.shieldHitTimes.get(entityId);
    if (!times || times.length === 0) return 0;

    // Binary search last hit <= t
    let lo = 0;
    let hi = times.length - 1;
    let best = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      if (times[mid] <= t) {
        best = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    if (best < 0) return 0;
    const age = t - times[best];
    if (age < 0 || age > 0.36) return 0;
    return 1 - age / 0.36;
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

  private resolveEntityPosition(
    entityId: string | undefined,
    timeSec: number,
    out: THREE.Vector3,
  ): boolean {
    if (!entityId || !this.log) return false;
    const idx = this.entityIdToIndex.get(entityId);
    if (idx === undefined) return false;

    const meta = this.log.entities[idx];
    const live = this.liveStates[idx];

    // 1. Destroyed entity: lock onto live 3D tumbling wreckage centroid from HullDamageSystem first;
    //    fall back to exact pre-death snapshot interpolation (never (0,0,0)).
    if (meta.deathTime !== null && timeSec >= meta.deathTime) {
      if (this.hullDamage.getWreckageCentroid(entityId, timeSec, out)) {
        return true;
      }
      if (this.sampleSnapshotPosition(idx, Math.max(meta.spawnTime, meta.deathTime - 0.02), out)) {
        return true;
      }
      const cachedLast = this.entityLastAlivePos[idx];
      if (cachedLast) {
        out.copy(cachedLast);
        return true;
      }
      if (live) {
        out.copy(live.lastAlivePos);
        return true;
      }
      return false;
    }

    // 2. Staggered warp-in (pre-spawn): resolve first alive / warp-entry snapshot position
    if (timeSec < meta.spawnTime) {
      if (this.sampleSnapshotPosition(idx, meta.spawnTime, out)) {
        return true;
      }
      const cachedFirst = this.entityFirstAlivePos[idx];
      if (cachedFirst) {
        out.copy(cachedFirst);
        return true;
      }
      if (live) {
        out.copy(live.pos);
        return true;
      }
      return false;
    }

    // 3. Alive at timeSec: O(1) read from current live state if matching timeSec, else direct snapshot interpolation
    if (live && live.alive && Math.abs(timeSec - this.timeSec) < 1e-4) {
      out.copy(live.pos);
      return true;
    }
    if (this.sampleSnapshotPosition(idx, timeSec, out)) {
      return true;
    }
    if (live) {
      out.copy(live.pos);
      return true;
    }
    return false;
  }

  private computeWhipPanTiming(
    shot: CameraShot,
    timeSec: number,
  ): { u: number; whipProgress: number; whipEase: number; whipImpulse: number } {
    const shotDur = Math.max(0.01, shot.endTime - shot.startTime);
    const u = clamp((timeSec - shot.startTime) / shotDur, 0, 1);
    const whipTime = shot.whipTime ?? shot.startTime + shotDur * 0.45;
    const minStart = shot.startTime + shotDur * 0.35;
    const maxEnd = shot.startTime + shotDur * 0.65;
    const whipStart = clamp(whipTime - 0.18, minStart, Math.max(minStart, maxEnd - 0.08));
    const whipEnd = clamp(whipTime + 0.28, Math.min(maxEnd, whipStart + 0.08), maxEnd);
    const whipProgress = clamp(
      (timeSec - whipStart) / Math.max(0.05, whipEnd - whipStart),
      0,
      1,
    );
    const whipEase = cubicEaseInOut(whipProgress);
    const whipImpulse = Math.sin(whipProgress * Math.PI);
    return { u, whipProgress, whipEase, whipImpulse };
  }

  private resolveEffectiveSubject(
    shot: CameraShot | null,
    timeSec: number,
    outPos: THREE.Vector3,
  ): {
    effectiveSubjectId: string | null;
    meta: BattleEntityMeta | null;
    alive: boolean;
    radius: number;
    hasSubject: boolean;
    enforce: boolean;
  } {
    if (!this.log) {
      return {
        effectiveSubjectId: null,
        meta: null,
        alive: false,
        radius: 6,
        hasSubject: false,
        enforce: false,
      };
    }

    // Manual Battle Scan focus override
    if (this.focusEntityId) {
      const idx = this.entityIdToIndex.get(this.focusEntityId);
      if (idx !== undefined && this.resolveEntityPosition(this.focusEntityId, timeSec, outPos)) {
        const meta = this.log.entities[idx];
        const alive =
          timeSec >= meta.spawnTime && (meta.deathTime === null || timeSec < meta.deathTime);
        const radius = Math.max(meta.radius, getShipBoundingRadius(meta.hullId, meta.isDrone));
        return {
          effectiveSubjectId: meta.id,
          meta,
          alive,
          radius,
          hasSubject: true,
          enforce: true,
        };
      }
    }

    if (!shot || !shot.focusEntityId) {
      return {
        effectiveSubjectId: null,
        meta: null,
        alive: false,
        radius: 6,
        hasSubject: false,
        enforce: false,
      };
    }

    let targetEntityId = shot.focusEntityId;
    let enforce = true;

    if (shot.shotType === 'whip_pan') {
      const { u, whipProgress, whipEase } = this.computeWhipPanTiming(shot, timeSec);
      const whipTargetId = shot.whipToEntityId ?? shot.secondaryEntityId;
      if (whipTargetId && this.entityIdToIndex.has(whipTargetId)) {
        if (u < 0.35 || whipProgress <= 0.05) {
          targetEntityId = shot.focusEntityId;
          enforce = true;
        } else if (u > 0.65 || whipProgress >= 0.95) {
          targetEntityId = whipTargetId;
          enforce = true;
        } else {
          // Mid-whip rapid pan: report closer endpoint without interrupting the smooth whip sweep
          targetEntityId = whipEase < 0.5 ? shot.focusEntityId : whipTargetId;
          enforce = false;
        }
      }
    }

    const idx = this.entityIdToIndex.get(targetEntityId);
    if (idx === undefined || !this.resolveEntityPosition(targetEntityId, timeSec, outPos)) {
      return {
        effectiveSubjectId: null,
        meta: null,
        alive: false,
        radius: 6,
        hasSubject: false,
        enforce: false,
      };
    }

    const meta = this.log.entities[idx];
    const alive =
      timeSec >= meta.spawnTime && (meta.deathTime === null || timeSec < meta.deathTime);
    const radius = Math.max(meta.radius, getShipBoundingRadius(meta.hullId, meta.isDrone));

    return {
      effectiveSubjectId: meta.id,
      meta,
      alive,
      radius,
      hasSubject: true,
      enforce,
    };
  }

  /**
   * Applies shot.lookOffset clamped angularly & spatially relative to camera distance and FOV
   * so rule-of-thirds composition never pushes a focused subject outside the central safe box.
   */
  private applyClampedLookOffset(
    camPos: THREE.Vector3,
    subjectPos: THREE.Vector3,
    lx: number,
    ly: number,
    lz: number,
    fovDeg: number,
    maxFractionOfHalfFov: number,
    outTarget: THREE.Vector3,
  ): void {
    if (Math.abs(lx) < 1e-5 && Math.abs(ly) < 1e-5 && Math.abs(lz) < 1e-5) {
      outTarget.copy(subjectPos);
      return;
    }

    this.tmpBiasDirSubj.subVectors(subjectPos, camPos);
    const distSubj = this.tmpBiasDirSubj.length();
    if (distSubj < 1e-4) {
      outTarget.copy(subjectPos);
      return;
    }
    this.tmpBiasDirSubj.multiplyScalar(1 / distSubj);

    const refUp = Math.abs(this.tmpBiasDirSubj.y) > 0.992 ? WORLD_FORWARD : WORLD_UP;
    this.tmpBasisRight.crossVectors(this.tmpBiasDirSubj, refUp).normalize();
    this.tmpBasisUp.crossVectors(this.tmpBasisRight, this.tmpBiasDirSubj).normalize();

    const maxFrac = clamp(maxFractionOfHalfFov, 0, 0.28);
    const halfVRad = THREE.MathUtils.degToRad(clamp(fovDeg, 18, 85) * 0.5);
    const aspect = Math.max(0.5, this.camera.aspect || this.width / Math.max(1, this.height));
    const halfHRad = Math.atan(Math.tan(halfVRad) * aspect);
    const maxAngH = maxFrac * halfHRad;
    const maxAngV = maxFrac * halfVRad;

    // Cap raw Euclidean offset magnitude relative to distance so depth offsets never invert view ray
    const rawLen = Math.hypot(lx, ly, lz);
    const maxSpatial = distSubj * 0.28;
    const s = rawLen > maxSpatial && rawLen > 1e-5 ? maxSpatial / rawLen : 1;

    this.tmpBiasDirCur.set(
      subjectPos.x + lx * s - camPos.x,
      subjectPos.y + ly * s - camPos.y,
      subjectPos.z + lz * s - camPos.z,
    );
    if (this.tmpBiasDirCur.lengthSq() < 1e-6) {
      outTarget.copy(subjectPos);
      return;
    }
    this.tmpBiasDirCur.normalize();

    const curFwd = Math.max(0.15, this.tmpBiasDirCur.dot(this.tmpBiasDirSubj));
    let angH = Math.atan2(this.tmpBiasDirCur.dot(this.tmpBasisRight), curFwd);
    let angV = Math.atan2(this.tmpBiasDirCur.dot(this.tmpBasisUp), curFwd);

    const normH = maxAngH > 1e-5 ? angH / maxAngH : 0;
    const normV = maxAngV > 1e-5 ? angV / maxAngV : 0;
    const normR = Math.hypot(normH, normV);
    if (normR > 1) {
      angH /= normR;
      angV /= normR;
    }

    outTarget
      .copy(subjectPos)
      .addScaledVector(this.tmpBasisRight, Math.tan(angH) * distSubj)
      .addScaledVector(this.tmpBasisUp, Math.tan(angV) * distSubj);
  }

  /**
   * Angularly biases outTarget from subjectPos toward secondaryPos while limiting total angular
   * deviation to at most maxFractionOfHalfFov (<= 0.28) of the camera's half-FOV (respecting aspect).
   */
  private biasLookTargetSafely(
    camPos: THREE.Vector3,
    subjectPos: THREE.Vector3,
    secondaryPos: THREE.Vector3,
    maxFractionOfHalfFov: number,
    fovDeg: number,
    outTarget: THREE.Vector3,
  ): void {
    this.tmpBiasDirSubj.subVectors(subjectPos, camPos);
    const distSubj = this.tmpBiasDirSubj.length();
    if (distSubj < 1e-4) {
      outTarget.copy(subjectPos);
      return;
    }
    this.tmpBiasDirSubj.multiplyScalar(1 / distSubj);

    this.tmpBiasDirSec.subVectors(secondaryPos, camPos);
    const distSec = this.tmpBiasDirSec.length();
    if (distSec < 1e-4) return;
    this.tmpBiasDirSec.multiplyScalar(1 / distSec);

    const refUp = Math.abs(this.tmpBiasDirSubj.y) > 0.992 ? WORLD_FORWARD : WORLD_UP;
    this.tmpBasisRight.crossVectors(this.tmpBiasDirSubj, refUp).normalize();
    this.tmpBasisUp.crossVectors(this.tmpBasisRight, this.tmpBiasDirSubj).normalize();

    const maxFrac = clamp(maxFractionOfHalfFov, 0, 0.28);
    const halfVRad = THREE.MathUtils.degToRad(clamp(fovDeg, 18, 85) * 0.5);
    const aspect = Math.max(0.5, this.camera.aspect || this.width / Math.max(1, this.height));
    const halfHRad = Math.atan(Math.tan(halfVRad) * aspect);
    const maxAngH = maxFrac * halfHRad;
    const maxAngV = maxFrac * halfVRad;

    // Measure current angular offset of outTarget relative to subjectPos
    this.tmpBiasDirCur.subVectors(outTarget, camPos);
    let curAngH = 0;
    let curAngV = 0;
    if (this.tmpBiasDirCur.lengthSq() > 1e-6) {
      this.tmpBiasDirCur.normalize();
      const curFwd = Math.max(0.15, this.tmpBiasDirCur.dot(this.tmpBiasDirSubj));
      curAngH = Math.atan2(this.tmpBiasDirCur.dot(this.tmpBasisRight), curFwd);
      curAngV = Math.atan2(this.tmpBiasDirCur.dot(this.tmpBasisUp), curFwd);
    }

    // Measure secondary target angular offset relative to subjectPos
    const secFwd = this.tmpBiasDirSec.dot(this.tmpBiasDirSubj);
    if (secFwd <= -0.35) {
      return;
    }
    const pullFactor = secFwd > 0 ? 0.34 : 0.34 * clamp((secFwd + 0.35) / 0.35, 0, 1);
    const secAngH = Math.atan2(this.tmpBiasDirSec.dot(this.tmpBasisRight), Math.max(0.15, secFwd));
    const secAngV = Math.atan2(this.tmpBiasDirSec.dot(this.tmpBasisUp), Math.max(0.15, secFwd));

    let finalAngH = clamp(curAngH + secAngH * pullFactor, -maxAngH, maxAngH);
    let finalAngV = clamp(curAngV + secAngV * pullFactor, -maxAngV, maxAngV);

    // Elliptical clamp so diagonal combinations never exceed maxFrac of half-FOV
    const normH = maxAngH > 1e-5 ? finalAngH / maxAngH : 0;
    const normV = maxAngV > 1e-5 ? finalAngV / maxAngV : 0;
    const normR = Math.hypot(normH, normV);
    if (normR > 1) {
      finalAngH /= normR;
      finalAngV /= normR;
    }

    outTarget
      .copy(subjectPos)
      .addScaledVector(this.tmpBasisRight, Math.tan(finalAngH) * distSubj)
      .addScaledVector(this.tmpBasisUp, Math.tan(finalAngV) * distSubj);
  }

  /**
   * Mathematical NDC frustum guarantee: ensures the active focus subject is strictly in front of
   * the camera, outside the ship's bounding sphere (> radius * 1.4), and inside the safe central
   * framing box (|ndcX| <= 0.58, |ndcY| <= 0.50) after smoothing, sway, and shockwaves.
   */
  private enforceSubjectInFrame(subjectPos: THREE.Vector3, subjectRadius: number): void {
    const minClearance = Math.max(4.0, subjectRadius * 1.65);
    this.tmpVec.subVectors(this.camRenderPos, subjectPos);
    const camDist = this.tmpVec.length();
    if (camDist < minClearance) {
      if (camDist < 1e-4) {
        this.tmpVec.set(0, 0.35, 1).normalize();
      } else {
        this.tmpVec.multiplyScalar(1 / camDist);
      }
      this.camRenderPos.copy(subjectPos).addScaledVector(this.tmpVec, minClearance);
      if (this.camCurrentPos.distanceTo(subjectPos) < minClearance) {
        this.camCurrentPos.copy(this.camRenderPos);
      }
    }

    for (let iter = 0; iter < 3; iter++) {
      this.applyCameraPoseWithRoll(this.camRenderPos, this.camRenderTarget, this.camCurrentRollDeg);
      this.camera.updateMatrixWorld();
      this.camera.matrixWorldInverse.copy(this.camera.matrixWorld).invert();

      this.tmpProjCam.copy(subjectPos).applyMatrix4(this.camera.matrixWorldInverse);
      const depth = -this.tmpProjCam.z;
      this.tmpProjNdc.copy(subjectPos).project(this.camera);

      const behind =
        depth <= this.camera.near + 0.1 ||
        depth >= this.camera.far - 1.0 ||
        this.tmpProjNdc.z > 0.9999 ||
        this.tmpProjNdc.z < -1.0;

      if (!behind && Math.abs(this.tmpProjNdc.x) <= 0.58 && Math.abs(this.tmpProjNdc.y) <= 0.50) {
        return;
      }

      if (behind || iter === 2) {
        this.camRenderTarget.copy(subjectPos);
        this.camCurrentTarget.copy(subjectPos);
        this.applyCameraPoseWithRoll(
          this.camRenderPos,
          this.camRenderTarget,
          this.camCurrentRollDeg,
        );
        this.camera.updateMatrixWorld();
        return;
      }

      const ratioX = Math.abs(this.tmpProjNdc.x) / 0.54;
      const ratioY = Math.abs(this.tmpProjNdc.y) / 0.46;
      const excess = Math.max(ratioX, ratioY);
      const steerAlpha = clamp(1 - 0.92 / Math.max(1.01, excess), 0.25, 1.0);
      this.camRenderTarget.lerp(subjectPos, steerAlpha);
      this.camCurrentTarget.lerp(subjectPos, steerAlpha);
    }
  }

  private extractShipBankDeg(quat: THREE.Quaternion, camFwd: THREE.Vector3): number {
    this.tmpShipFwd.copy(WORLD_FORWARD).applyQuaternion(quat).normalize();
    if (Math.abs(this.tmpShipFwd.y) > 0.95) return 0;

    this.tmpShipUp.copy(WORLD_UP).applyQuaternion(quat).normalize();
    this.tmpHorizRight.crossVectors(this.tmpShipFwd, WORLD_UP).normalize();
    this.tmpHorizUp.crossVectors(this.tmpHorizRight, this.tmpShipFwd).normalize();

    const sinB = this.tmpShipUp.dot(this.tmpHorizRight);
    const cosB = this.tmpShipUp.dot(this.tmpHorizUp);
    const bankRad = Math.atan2(sinB, cosB);

    // Smooth sinusoidal saturation prevents sudden 180-deg flips during 360-deg evasive barrel rolls
    const smoothBankDeg = Math.sin(bankRad) * 58;
    const alignSign = camFwd.dot(this.tmpShipFwd) >= 0 ? 1 : -1;
    return smoothBankDeg * alignSign;
  }

  private applyCameraPoseWithRoll(
    pos: THREE.Vector3,
    target: THREE.Vector3,
    rollDeg: number,
  ): void {
    this.tmpCamForward.subVectors(target, pos);
    if (this.tmpCamForward.lengthSq() < 1e-6) {
      this.tmpCamForward.set(0, 0, -1);
    } else {
      this.tmpCamForward.normalize();
    }

    const refUp = Math.abs(this.tmpCamForward.y) > 0.992 ? WORLD_FORWARD : WORLD_UP;
    this.tmpCamRight.crossVectors(this.tmpCamForward, refUp).normalize();
    this.tmpCamUp.crossVectors(this.tmpCamRight, this.tmpCamForward).normalize();

    if (Math.abs(rollDeg) > 1e-3) {
      const rad = THREE.MathUtils.degToRad(rollDeg);
      const c = Math.cos(rad);
      const s = Math.sin(rad);
      this.camera.up
        .copy(this.tmpCamUp)
        .multiplyScalar(c)
        .addScaledVector(this.tmpCamRight, s)
        .normalize();
    } else {
      this.camera.up.copy(this.tmpCamUp);
    }

    this.camera.position.copy(pos);
    this.camera.lookAt(target);
  }

  private accumulateShockwaves(
    t: number,
    camPos: THREE.Vector3,
    camRight: THREE.Vector3,
    camUp: THREE.Vector3,
    camFwd: THREE.Vector3,
    outOffset: THREE.Vector3,
  ): number {
    outOffset.set(0, 0, 0);
    let impactCA = 0;

    const events = this.shockwaveEvents;
    if (events.length === 0) return 0;

    // Binary search first shockwave event within [t - 1.25, t]
    const minTime = t - 1.25;
    let lo = 0;
    let hi = events.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (events[mid].time < minTime) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }

    let joltRight = 0;
    let joltUp = 0;
    let joltFwd = 0;

    for (let i = lo; i < events.length; i++) {
      const ev = events[i];
      if (ev.time > t) break;
      const age = t - ev.time;
      if (age < 0 || age > ev.duration) continue;

      const dx = camPos.x - ev.x;
      const dy = camPos.y - ev.y;
      const dz = camPos.z - ev.z;
      const dist = Math.hypot(dx, dy, dz);
      const ratio = dist / ev.refDist;
      const rawAtten = 1 / (1 + ratio * ratio);
      const atten = ev.isCapital ? Math.max(0.24, rawAtten) : rawAtten;
      if (atten < 0.04) continue;

      const env = Math.pow(1 - age / ev.duration, 1.85);
      const amp = ev.strength * atten * env;
      const phase = i * 2.17;

      joltRight += (Math.sin(age * 48 + phase) + 0.45 * Math.cos(age * 83 + phase * 1.3)) * amp;
      joltUp += (Math.cos(age * 43 + phase * 0.7) + 0.4 * Math.sin(age * 77 + phase)) * amp * 0.85;
      joltFwd += Math.sin(age * 59 + phase * 1.9) * amp * 0.45;

      if (ev.isCapital && age <= 0.55) {
        const caEnv = Math.pow(1 - age / 0.55, 1.65);
        const ca = atten * caEnv * 0.0068;
        if (ca > impactCA) impactCA = ca;
      }
    }

    // Cap total shockwave displacement so nearby explosions hit hard without clipping off-subject
    const totalLen = Math.hypot(joltRight, joltUp, joltFwd);
    const maxShake = 3.2;
    const scale = totalLen > maxShake ? maxShake / totalLen : 1;

    outOffset
      .addScaledVector(camRight, joltRight * scale)
      .addScaledVector(camUp, joltUp * scale)
      .addScaledVector(camFwd, joltFwd * scale);

    return impactCA;
  }

  private updateCamera(t: number, dt: number, forceSnap: boolean): void {
    this.impactAberration = 0;

    const isTimeJump =
      this.lastEvaluatedTimeSec < 0 || Math.abs(t - this.lastEvaluatedTimeSec) > 0.35;
    this.lastEvaluatedTimeSec = t;

    if (this.cameraMode === 'free') {
      this.updateFreeCamera(dt);
      return;
    }

    // Focused ship override in cinematic mode (when user clicks Focus in Battle Scan)
    if (this.focusEntityId && this.log) {
      const idx = this.entityIdToIndex.get(this.focusEntityId);
      if (idx !== undefined && this.resolveEntityPosition(this.focusEntityId, t, this.tmpVec3)) {
        const meta = this.log.entities[idx];
        const pos = this.tmpVec3;
        const radius = Math.max(meta.radius, getShipBoundingRadius(meta.hullId, meta.isDrone));
        const dist = Math.max(20, radius * 4.6);
        const angle = t * 0.28;
        this.camDesiredTarget.copy(pos);
        this.camDesiredPos.set(
          pos.x + Math.cos(angle) * dist,
          pos.y + dist * 0.36,
          pos.z + Math.sin(angle) * dist,
        );
        const damp = forceSnap || isTimeJump || dt <= 0 ? 1 : 1 - Math.exp(-5.5 * dt);
        this.camCurrentTarget.lerp(this.camDesiredTarget, damp);
        this.camCurrentPos.lerp(this.camDesiredPos, damp);
        this.camCurrentRollDeg += (0 - this.camCurrentRollDeg) * damp;
        this.camRenderPos.copy(this.camCurrentPos);
        this.camRenderTarget.copy(this.camCurrentTarget);
        this.enforceSubjectInFrame(pos, radius);
        return;
      }
    }

    const shot = this.getActiveShot(t);
    if (!shot) return;

    const isCut = forceSnap || isTimeJump || shot.id !== this.lastShotId;
    this.lastShotId = shot.id;

    // Resolve primary focus entity & position directly (never relies on live.hasSeenAlive!)
    let focusState: LiveEntityState | null = null;
    let focusMeta: BattleEntityMeta | null = null;
    const primaryPos = this.tmpVec3;
    let hasFocus = false;
    if (shot.focusEntityId) {
      const idx = this.entityIdToIndex.get(shot.focusEntityId);
      if (idx !== undefined && this.resolveEntityPosition(shot.focusEntityId, t, primaryPos)) {
        focusState = this.liveStates[idx] ?? null;
        focusMeta = this.log?.entities[idx] ?? null;
        hasFocus = true;
      }
    }
    if (!hasFocus) {
      if (shot.anchorPos) {
        primaryPos.set(shot.anchorPos[0], shot.anchorPos[1], shot.anchorPos[2]);
      } else {
        primaryPos.set(0, 0, 0);
      }
    }

    // Resolve optional secondary entity position
    const secondaryPos = this.tmpVec4;
    const hasSecondary = this.resolveEntityPosition(shot.secondaryEntityId, t, secondaryPos);

    // Shot progress [0..1] with eased progression
    const shotDur = Math.max(0.01, shot.endTime - shot.startTime);
    const u = clamp((t - shot.startTime) / shotDur, 0, 1);
    const smoothU = smoothstep01(u);

    // Base offset interpolation (offset -> endOffset when provided)
    const hasEndOffset = shot.endOffset !== undefined;
    const sx = shot.offset[0];
    const sy = shot.offset[1];
    const sz = shot.offset[2];
    const ex = shot.endOffset ? shot.endOffset[0] : sx;
    const ey = shot.endOffset ? shot.endOffset[1] : sy;
    const ez = shot.endOffset ? shot.endOffset[2] : sz;

    // Rule-of-thirds lookOffset
    const lx = shot.lookOffset ? shot.lookOffset[0] : 0;
    const ly = shot.lookOffset ? shot.lookOffset[1] : 0;
    const lz = shot.lookOffset ? shot.lookOffset[2] : 0;

    let ox = THREE.MathUtils.lerp(sx, ex, smoothU);
    let oy = THREE.MathUtils.lerp(sy, ey, smoothU);
    let oz = THREE.MathUtils.lerp(sz, ez, smoothU);

    let useCustomPos = false;
    let useCustomTarget = false;
    let secondaryBiasMaxFrac = 0;
    let trackStiffness = 6.2;

    // Default FOV & Roll progression
    const startFov = clamp(shot.fov || 50, 22, 78);
    const endFov = clamp(shot.endFov ?? startFov, 22, 78);
    let desiredFov = THREE.MathUtils.lerp(startFov, endFov, smoothU);

    const startRoll = shot.rollDeg ?? 0;
    const endRoll = shot.endRollDeg ?? startRoll;
    let desiredRollDeg = THREE.MathUtils.lerp(startRoll, endRoll, smoothU);

    switch (shot.shotType) {
      case 'warp_arrival': {
        if (!hasEndOffset) {
          ox = sx * (1 - smoothU * 0.22);
          oy = sy * (1 - smoothU * 0.18);
          oz = sz * (1 - smoothU * 0.22);
        }
        oy += Math.sin(u * Math.PI) * 2.2;
        break;
      }

      case 'bow_flyby': {
        // Constant heroic telephoto skim across the flagship's bow
        const flyU = 0.65 * u + 0.35 * smoothU;
        ox = THREE.MathUtils.lerp(sx, ex, flyU);
        oy = THREE.MathUtils.lerp(sy, ey, flyU);
        oz = THREE.MathUtils.lerp(sz, ez, flyU);
        secondaryBiasMaxFrac = 0.2;
        trackStiffness = 7.5;
        break;
      }

      case 'over_shoulder': {
        // Orient camera behind shooter looking past its flank toward secondaryEntityId (or live target)
        // while analytically keeping the foreground hero ship cleanly inside the lower/side third
        // (ndcX within [-0.52, 0.52], ndcY within [-0.45, 0.45]).
        const targetVec = this.tmpVec;
        let hasLiveAim = false;
        if (hasSecondary) {
          targetVec.copy(secondaryPos);
          hasLiveAim = true;
        } else if (focusState?.targetId) {
          hasLiveAim = this.resolveEntityPosition(focusState.targetId, t, targetVec);
        }

        const aimDir = this.tmpVec2;
        if (hasLiveAim && targetVec.distanceToSquared(primaryPos) > 16) {
          aimDir.subVectors(targetVec, primaryPos).normalize();
        } else if (focusState) {
          aimDir.copy(WORLD_FORWARD).applyQuaternion(focusState.quat).normalize();
        } else {
          aimDir.set(lx || 1, ly * 0.1, lz).normalize();
        }

        // Compute horizontal flank right vector and preserve director's chosen flank side
        this.tmpHorizRight.crossVectors(aimDir, WORLD_UP);
        if (this.tmpHorizRight.lengthSq() < 1e-4) {
          this.tmpHorizRight.copy(WORLD_RIGHT);
        } else {
          this.tmpHorizRight.normalize();
        }
        const offsetDotFlank = sx * this.tmpHorizRight.x + sz * this.tmpHorizRight.z;
        const flankSign = offsetDotFlank < 0 ? -1 : 1;

        const shipRadius = focusMeta
          ? Math.max(focusMeta.radius, getShipBoundingRadius(focusMeta.hullId, focusMeta.isDrone))
          : 8;
        const startHoriz = Math.max(shipRadius * 2.8, Math.hypot(sx, sz));
        const endHoriz = Math.max(shipRadius * 2.5, Math.hypot(ex, ez));
        const behindDist = THREE.MathUtils.lerp(startHoriz * 0.92, endHoriz * 0.82, smoothU);
        const lateralDist =
          THREE.MathUtils.lerp(startHoriz * 0.34, endHoriz * 0.4, smoothU) * flankSign;
        const aboveDist = clamp(
          THREE.MathUtils.lerp(sy, ey, smoothU),
          shipRadius * 0.45,
          behindDist * 0.42,
        );

        this.camDesiredPos
          .copy(primaryPos)
          .addScaledVector(aimDir, -behindDist)
          .addScaledVector(this.tmpHorizRight, lateralDist)
          .addScaledVector(WORLD_UP, aboveDist);

        // Enforce close-up hull clearance before projective framing computation
        const shoulderMinClear = shipRadius * 2.4;
        this.tmpBiasDirSubj.subVectors(this.camDesiredPos, primaryPos);
        const rawCamDist = this.tmpBiasDirSubj.length();
        if (rawCamDist < shoulderMinClear) {
          if (rawCamDist < 1e-4) {
            this.tmpBiasDirSubj.set(0, 0.35, 1).normalize();
          } else {
            this.tmpBiasDirSubj.multiplyScalar(1 / rawCamDist);
          }
          this.camDesiredPos.copy(primaryPos).addScaledVector(this.tmpBiasDirSubj, shoulderMinClear);
        }

        // Projective rule-of-thirds target: place foreground hero ship at (~ -flankSign*0.32, -0.18) NDC
        // while aiming past its flank toward the enemy engagement (strictly bounded within [-0.44, 0.44] x [-0.36, 0.36]).
        this.tmpBiasDirSubj.subVectors(primaryPos, this.camDesiredPos);
        const distToSubj = Math.max(1, this.tmpBiasDirSubj.length());
        this.tmpBiasDirSubj.multiplyScalar(1 / distToSubj);

        const shoulderRefUp = Math.abs(this.tmpBiasDirSubj.y) > 0.992 ? WORLD_FORWARD : WORLD_UP;
        this.tmpBasisRight.crossVectors(this.tmpBiasDirSubj, shoulderRefUp).normalize();
        this.tmpBasisUp.crossVectors(this.tmpBasisRight, this.tmpBiasDirSubj).normalize();

        const halfVRad = THREE.MathUtils.degToRad(desiredFov * 0.5);
        const tanHalfV = Math.tan(halfVRad);
        const aspect = Math.max(0.5, this.camera.aspect || this.width / Math.max(1, this.height));
        const tanHalfH = tanHalfV * aspect;

        // Base shoulder look-past shifts (+flankSign puts ship in -flankSign third; +up puts ship in lower third)
        let normShiftX = flankSign * 0.32;
        let normShiftY = 0.18;

        if (hasLiveAim) {
          this.tmpBiasDirSec.subVectors(targetVec, this.camDesiredPos).normalize();
          const secFwd = this.tmpBiasDirSec.dot(this.tmpBiasDirSubj);
          if (secFwd > 0.1) {
            const secNdcX =
              this.tmpBiasDirSec.dot(this.tmpBasisRight) / Math.max(0.15, secFwd * tanHalfH);
            const secNdcY =
              this.tmpBiasDirSec.dot(this.tmpBasisUp) / Math.max(0.15, secFwd * tanHalfV);
            normShiftX = clamp(normShiftX + clamp(secNdcX, -1, 1) * 0.14, -0.44, 0.44);
            normShiftY = clamp(normShiftY + clamp(secNdcY, -1, 1) * 0.12, -0.34, 0.36);
          }
        }

        this.camDesiredTarget
          .copy(primaryPos)
          .addScaledVector(this.tmpBasisRight, normShiftX * tanHalfH * distToSubj)
          .addScaledVector(this.tmpBasisUp, normShiftY * tanHalfV * distToSubj);

        useCustomPos = true;
        useCustomTarget = true;
        trackStiffness = 7.2;
        break;
      }

      case 'whip_pan': {
        // Battlestar Galactica rapid telephoto whip pan bounded cleanly inside u in [0.35, 0.65]
        const { whipProgress, whipEase, whipImpulse } = this.computeWhipPanTiming(shot, t);

        const whipDest = this.tmpVec;
        const hasWhipDest =
          this.resolveEntityPosition(shot.whipToEntityId, t, whipDest) ||
          (hasSecondary && (whipDest.copy(secondaryPos), true));

        // Camera stays near the firing ship's vantage while rapidly panning & snapping zoom onto target
        this.camDesiredPos.set(primaryPos.x + ox, primaryPos.y + oy, primaryPos.z + oz);
        if (whipImpulse > 0.001) {
          this.camDesiredPos.y += whipImpulse * 1.4;
        }

        desiredFov = THREE.MathUtils.lerp(startFov, endFov, whipEase);
        desiredRollDeg =
          THREE.MathUtils.lerp(startRoll, endRoll, whipEase) + whipImpulse * 3.4;

        this.applyClampedLookOffset(
          this.camDesiredPos,
          primaryPos,
          lx,
          ly,
          lz,
          startFov,
          0.22,
          this.tmpVec2,
        );

        if (hasWhipDest) {
          if (whipEase <= 0.001) {
            this.camDesiredTarget.copy(this.tmpVec2);
          } else if (whipEase >= 0.999) {
            this.camDesiredTarget.copy(whipDest);
          } else {
            // Spherical angular interpolation so near-to-far whips sweep at natural telephoto angular speed
            this.tmpWhipFromDir.subVectors(this.tmpVec2, this.camDesiredPos);
            const dA = Math.max(1, this.tmpWhipFromDir.length());
            this.tmpWhipFromDir.multiplyScalar(1 / dA);

            this.tmpWhipToDir.subVectors(whipDest, this.camDesiredPos);
            const dB = Math.max(1, this.tmpWhipToDir.length());
            this.tmpWhipToDir.multiplyScalar(1 / dB);

            const dot = clamp(this.tmpWhipFromDir.dot(this.tmpWhipToDir), -1, 1);
            const omega = Math.acos(dot);
            const distLerp = THREE.MathUtils.lerp(dA, dB, whipEase);

            if (omega < 1e-4) {
              this.camDesiredTarget
                .copy(this.camDesiredPos)
                .addScaledVector(this.tmpWhipToDir, distLerp);
            } else if (omega > Math.PI - 1e-3) {
              this.tmpWhipQuat.setFromAxisAngle(WORLD_UP, omega * whipEase);
              this.tmpWhipFromDir.applyQuaternion(this.tmpWhipQuat);
              this.camDesiredTarget
                .copy(this.camDesiredPos)
                .addScaledVector(this.tmpWhipFromDir, distLerp);
            } else {
              const sinO = Math.sin(omega);
              const wA = Math.sin((1 - whipEase) * omega) / sinO;
              const wB = Math.sin(whipEase * omega) / sinO;
              this.tmpWhipFromDir
                .multiplyScalar(wA)
                .addScaledVector(this.tmpWhipToDir, wB)
                .normalize();
              this.camDesiredTarget
                .copy(this.camDesiredPos)
                .addScaledVector(this.tmpWhipFromDir, distLerp);
            }
          }
        } else {
          this.camDesiredTarget.copy(this.tmpVec2);
        }

        useCustomPos = true;
        useCustomTarget = true;
        trackStiffness = whipProgress > 0.001 && whipProgress < 0.999 ? 24.0 : 9.5;
        break;
      }

      case 'swarm_dive': {
        const diveWeave = Math.sin(u * Math.PI * 1.15) * 0.16;
        const cos = Math.cos(diveWeave);
        const sin = Math.sin(diveWeave);
        const rx = ox * cos - oz * sin;
        const rz = ox * sin + oz * cos;
        ox = rx;
        oz = rz;
        secondaryBiasMaxFrac = 0.22;
        trackStiffness = 8.5;
        break;
      }

      case 'dogfight_chase': {
        const weave = Math.sin(u * Math.PI * 1.35) * (hasEndOffset ? 0.14 : 0.26);
        const cos = Math.cos(weave);
        const sin = Math.sin(weave);
        const rx = ox * cos - oz * sin;
        const rz = ox * sin + oz * cos;
        ox = rx;
        oz = rz;
        secondaryBiasMaxFrac = 0.26;
        trackStiffness = 9.0;
        break;
      }

      case 'capital_broadside': {
        const arc = (u - 0.5) * 0.12;
        const cos = Math.cos(arc);
        const sin = Math.sin(arc);
        const rx = ox * cos - oz * sin;
        const rz = ox * sin + oz * cos;
        ox = rx;
        oz = rz;
        secondaryBiasMaxFrac = 0.24;
        break;
      }

      case 'slowmo_kill': {
        if (hasEndOffset) {
          const pullU = 0.4 * u + 0.6 * smoothU;
          const baseOx = THREE.MathUtils.lerp(sx, ex, pullU);
          const baseOy = THREE.MathUtils.lerp(sy, ey, pullU);
          const baseOz = THREE.MathUtils.lerp(sz, ez, pullU);
          const orbit = (u - 0.5) * 0.24;
          const cos = Math.cos(orbit);
          const sin = Math.sin(orbit);
          ox = baseOx * cos - baseOz * sin;
          oy = baseOy;
          oz = baseOx * sin + baseOz * cos;
        } else {
          const orbit = (u - 0.5) * 0.42;
          const cos = Math.cos(orbit);
          const sin = Math.sin(orbit);
          const zoom = 1.08 - u * 0.22;
          ox = (sx * cos - sz * sin) * zoom;
          oy = sy * (0.95 - u * 0.12);
          oz = (sx * sin + sz * cos) * zoom;
        }
        // Keep focus cleanly locked onto the dying ship / 3D fracturing wreckage centroid
        secondaryBiasMaxFrac = 0;
        trackStiffness = 7.5;
        break;
      }

      case 'aftermath_orbit': {
        if (hasEndOffset) {
          // Cylindrical orbital sweep so distance stays dignified instead of cutting a chord
          const rStart = Math.max(10, Math.hypot(sx, sz));
          const rEnd = Math.max(10, Math.hypot(ex, ez));
          const angStart = Math.atan2(sx, sz);
          const angEnd = Math.atan2(ex, ez);
          const dAng = Math.atan2(Math.sin(angEnd - angStart), Math.cos(angEnd - angStart));
          const ang = angStart + dAng * smoothU;
          const rad = THREE.MathUtils.lerp(rStart, rEnd, smoothU);
          ox = Math.sin(ang) * rad;
          oz = Math.cos(ang) * rad;
          oy = THREE.MathUtils.lerp(sy, ey, smoothU) + Math.sin(u * Math.PI) * 2.4;
        } else {
          const orbit = u * Math.PI * 0.72;
          const cos = Math.cos(orbit);
          const sin = Math.sin(orbit);
          ox = sx * cos - sz * sin;
          oz = sx * sin + sz * cos;
          oy = sy * (0.9 + 0.15 * Math.sin(u * Math.PI));
        }
        trackStiffness = 4.8;
        break;
      }

      case 'establishing': {
        const sweep = (u - 0.5) * (hasEndOffset ? 0.14 : 0.34);
        const cos = Math.cos(sweep);
        const sin = Math.sin(sweep);
        const rx = ox * cos - oz * sin;
        const rz = ox * sin + oz * cos;
        ox = hasEndOffset ? rx : rx * (1 - u * 0.12);
        oy = hasEndOffset ? oy : oy * (1 - u * 0.14);
        oz = hasEndOffset ? rz : rz * (1 - u * 0.12);
        break;
      }

      case 'hero_dreadnaught': {
        const arc = (u - 0.5) * (hasEndOffset ? 0.16 : 0.38);
        const cos = Math.cos(arc);
        const sin = Math.sin(arc);
        const rx = ox * cos - oz * sin;
        const rz = ox * sin + oz * cos;
        ox = rx;
        oz = rz;
        oy += Math.sin(u * Math.PI) * 4.5;
        secondaryBiasMaxFrac = 0.22;
        break;
      }

      case 'tracking':
      default: {
        const pan = (u - 0.5) * (hasEndOffset ? 0.1 : 0.22);
        const cos = Math.cos(pan);
        const sin = Math.sin(pan);
        const rx = ox * cos - oz * sin;
        const rz = ox * sin + oz * cos;
        ox = rx;
        oz = rz;
        secondaryBiasMaxFrac = 0.24;
        break;
      }
    }

    if (!useCustomPos) {
      this.camDesiredPos.set(primaryPos.x + ox, primaryPos.y + oy, primaryPos.z + oz);
    }

    // Enforce safe hull clearance (>= radius * 2.4 on close-up bow_flyby & over_shoulder; >= radius * 1.65 on all focused shots)
    let minCloseClearance = 0;
    if (focusMeta) {
      const shipRadius = Math.max(
        focusMeta.radius,
        getShipBoundingRadius(focusMeta.hullId, focusMeta.isDrone),
      );
      minCloseClearance =
        shot.shotType === 'bow_flyby' || shot.shotType === 'over_shoulder'
          ? shipRadius * 2.4
          : Math.max(4.0, shipRadius * 1.65);
      this.tmpVec.subVectors(this.camDesiredPos, primaryPos);
      const dist = this.tmpVec.length();
      if (dist < minCloseClearance) {
        if (dist < 1e-4) {
          this.tmpVec.set(0, 0.35, 1).normalize();
        } else {
          this.tmpVec.multiplyScalar(1 / dist);
        }
        this.camDesiredPos.copy(primaryPos).addScaledVector(this.tmpVec, minCloseClearance);
      }
    }

    // Compute look target safely using angular clamping relative to actual camera distance & FOV
    if (!useCustomTarget) {
      if (hasFocus) {
        this.applyClampedLookOffset(
          this.camDesiredPos,
          primaryPos,
          lx,
          ly,
          lz,
          desiredFov,
          0.24,
          this.camDesiredTarget,
        );
        if (hasSecondary && secondaryBiasMaxFrac > 0) {
          this.biasLookTargetSafely(
            this.camDesiredPos,
            primaryPos,
            secondaryPos,
            secondaryBiasMaxFrac,
            desiredFov,
            this.camDesiredTarget,
          );
        }
      } else {
        this.camDesiredTarget.set(primaryPos.x + lx, primaryPos.y + ly, primaryPos.z + lz);
      }
    }

    // Blend ~22% of the focused fighter's real 3D bank roll in dogfight_chase & swarm_dive
    if (
      (shot.shotType === 'dogfight_chase' || shot.shotType === 'swarm_dive') &&
      focusState &&
      focusState.alive
    ) {
      this.tmpVec.subVectors(this.camDesiredTarget, this.camDesiredPos).normalize();
      desiredRollDeg += this.extractShipBankDeg(focusState.quat, this.tmpVec) * 0.22;
    }

    // Snap immediately on shot cut or seek(t) time jump; otherwise smooth damped tracking
    if (isCut || dt <= 0) {
      this.camCurrentPos.copy(this.camDesiredPos);
      this.camCurrentTarget.copy(this.camDesiredTarget);
      this.camCurrentRollDeg = desiredRollDeg;
      if (Math.abs(this.camera.fov - desiredFov) > 0.01) {
        this.camera.fov = desiredFov;
        this.camera.updateProjectionMatrix();
      }
    } else {
      const damp = 1 - Math.exp(-trackStiffness * dt);
      const fovDamp = shot.shotType === 'whip_pan' ? 1 - Math.exp(-20 * dt) : damp;
      this.camCurrentPos.lerp(this.camDesiredPos, damp);
      this.camCurrentTarget.lerp(this.camDesiredTarget, damp);
      this.camCurrentRollDeg += (desiredRollDeg - this.camCurrentRollDeg) * damp;
      if (minCloseClearance > 0) {
        this.tmpVec.subVectors(this.camCurrentPos, primaryPos);
        const curDist = this.tmpVec.length();
        if (curDist < minCloseClearance) {
          if (curDist < 1e-4) {
            this.tmpVec.set(0, 0.35, 1).normalize();
          } else {
            this.tmpVec.multiplyScalar(1 / curDist);
          }
          this.camCurrentPos.copy(primaryPos).addScaledVector(this.tmpVec, minCloseClearance);
        }
      }
      if (Math.abs(this.camera.fov - desiredFov) > 0.01) {
        this.camera.fov += (desiredFov - this.camera.fov) * fovDamp;
        this.camera.updateProjectionMatrix();
      }
    }

    // Build orthonormal camera basis for organic handheld micro-sway & shockwave impulses
    this.tmpCamForward.subVectors(this.camCurrentTarget, this.camCurrentPos);
    const targetDist = Math.max(10, this.tmpCamForward.length());
    if (this.tmpCamForward.lengthSq() < 1e-6) {
      this.tmpCamForward.set(0, 0, -1);
    } else {
      this.tmpCamForward.normalize();
    }
    const refUp = Math.abs(this.tmpCamForward.y) > 0.992 ? WORLD_FORWARD : WORLD_UP;
    this.tmpCamRight.crossVectors(this.tmpCamForward, refUp).normalize();
    this.tmpCamUp.crossVectors(this.tmpCamRight, this.tmpCamForward).normalize();

    this.camRenderPos.copy(this.camCurrentPos);
    this.camRenderTarget.copy(this.camCurrentTarget);

    // 1. Subtle multi-frequency documentary handheld micro-sway scaled by shakeIntensity
    const shakeIntensity = clamp(shot.shakeIntensity ?? 0.08, 0.0, 1.0);
    if (shakeIntensity > 0.005) {
      const distScale = clamp(targetDist / 55, 0.32, 1.65);
      const swayAmp = shakeIntensity * 0.58 * distScale;
      const swayRight =
        (Math.sin(t * 1.9 + 0.4) * 0.55 +
          Math.sin(t * 4.3 + 1.7) * 0.3 +
          Math.cos(t * 8.9 + 2.3) * 0.15) *
        swayAmp;
      const swayUp =
        (Math.cos(t * 1.6 + 1.1) * 0.55 +
          Math.sin(t * 3.7 + 2.9) * 0.3 +
          Math.sin(t * 7.8 + 0.6) * 0.15) *
        swayAmp *
        0.82;

      this.camRenderPos
        .addScaledVector(this.tmpCamRight, swayRight)
        .addScaledVector(this.tmpCamUp, swayUp);
      this.camRenderTarget
        .addScaledVector(this.tmpCamRight, swayRight * 0.42)
        .addScaledVector(this.tmpCamUp, swayUp * 0.42);
    }

    // 2. Distance-attenuated shockwave impulses (capital_destroyed, ship_destroyed, flak_burst)
    this.impactAberration = this.accumulateShockwaves(
      t,
      this.camCurrentPos,
      this.tmpCamRight,
      this.tmpCamUp,
      this.tmpCamForward,
      this.tmpShakeOffset,
    );
    if (this.tmpShakeOffset.lengthSq() > 1e-6) {
      this.camRenderPos.add(this.tmpShakeOffset);
      this.camRenderTarget.addScaledVector(this.tmpShakeOffset, 0.35);
    }

    // 3. Final mathematical NDC frustum guarantee for focused shots
    const resolvedSubject = this.resolveEffectiveSubject(shot, t, this.tmpSubjectPos);
    if (resolvedSubject.hasSubject && resolvedSubject.enforce) {
      this.enforceSubjectInFrame(this.tmpSubjectPos, resolvedSubject.radius);
    } else {
      this.applyCameraPoseWithRoll(this.camRenderPos, this.camRenderTarget, this.camCurrentRollDeg);
    }
  }

  private updateSpeedDust(t: number, dt: number, snapCamera: boolean): void {
    if (this.quality === 'low' || this.cameraMode === 'free') {
      this.speedDustLines.visible = false;
      this.speedDustAlpha = 0;
      this.prevCamPos.copy(this.camera.position);
      this.hasPrevCamPos = true;
      return;
    }

    const shot = this.getActiveShot(t);
    const fastShot = isFastChaseShot(shot?.shotType);

    if (!this.hasPrevCamPos || snapCamera || dt <= 1e-4) {
      this.prevCamPos.copy(this.camera.position);
      this.hasPrevCamPos = true;
      // Give fast shots an immediate crisp velocity streak even on a paused seek frame
      if (fastShot) {
        this.camera.getWorldDirection(this.camVelocity);
        this.camVelocity.multiplyScalar(shot?.shotType === 'bow_flyby' ? 28 : 44);
      } else {
        this.camVelocity.set(0, 0, 0);
      }
    } else {
      this.tmpVec.subVectors(this.camera.position, this.prevCamPos).divideScalar(dt);
      const vLen = this.tmpVec.length();
      if (vLen > 180) {
        this.tmpVec.multiplyScalar(180 / vLen);
      }
      this.camVelocity.lerp(this.tmpVec, 1 - Math.exp(-10 * dt));
      this.prevCamPos.copy(this.camera.position);
    }

    const speed = this.camVelocity.length();
    const targetAlpha = fastShot
      ? shot?.shotType === 'bow_flyby'
        ? 0.18
        : 0.28
      : speed > 38
        ? clamp(((speed - 38) / 80) * 0.16, 0, 0.16)
        : 0;

    if (snapCamera || dt <= 0) {
      this.speedDustAlpha = targetAlpha;
    } else {
      this.speedDustAlpha += (targetAlpha - this.speedDustAlpha) * (1 - Math.exp(-8 * dt));
    }

    if (this.speedDustAlpha < 0.008) {
      this.speedDustLines.visible = false;
      return;
    }

    this.speedDustLines.visible = true;
    this.speedDustMat.opacity = this.speedDustAlpha;

    // Direction & streak length for translucent 3D parallax speed dust
    if (speed > 1.5) {
      this.tmpVec.copy(this.camVelocity).divideScalar(speed);
    } else {
      this.camera.getWorldDirection(this.tmpVec);
    }
    const streakLen = clamp(0.45 + speed * 0.042, 0.55, 3.2);
    const activeCount = this.quality === 'ultra' ? SPEED_DUST_MAX_COUNT : 92;

    const camX = this.camera.position.x;
    const camY = this.camera.position.y;
    const camZ = this.camera.position.z;
    const tx = -this.tmpVec.x * streakLen;
    const ty = -this.tmpVec.y * streakLen;
    const tz = -this.tmpVec.z * streakLen;

    // Subtle forward drift so motes feel alive even during slow chase arcs
    const drift = t * (fastShot ? 16 : 6);
    const driftX = this.tmpVec.x * drift;
    const driftY = this.tmpVec.y * drift;
    const driftZ = this.tmpVec.z * drift;

    const base = this.speedDustBasePositions;
    const pos = this.speedDustPositions;

    for (let i = 0; i < activeCount; i++) {
      const bi = i * 3;
      const lx =
        wrapMod(base[bi] - (camX + driftX), SPEED_DUST_BOX_SIZE) - SPEED_DUST_HALF_BOX;
      const ly =
        wrapMod(base[bi + 1] - (camY + driftY), SPEED_DUST_BOX_SIZE) - SPEED_DUST_HALF_BOX;
      const lz =
        wrapMod(base[bi + 2] - (camZ + driftZ), SPEED_DUST_BOX_SIZE) - SPEED_DUST_HALF_BOX;

      const wx = camX + lx;
      const wy = camY + ly;
      const wz = camZ + lz;

      const pi = i * 6;
      pos[pi] = wx;
      pos[pi + 1] = wy;
      pos[pi + 2] = wz;
      pos[pi + 3] = wx + tx;
      pos[pi + 4] = wy + ty;
      pos[pi + 5] = wz + tz;
    }

    this.speedDustGeo.setDrawRange(0, activeCount * 2);
    (this.speedDustGeo.attributes.position as THREE.BufferAttribute).needsUpdate = true;
  }

  private updateFreeCamera(dt: number): void {
    if (this.focusEntityId && this.log) {
      if (this.resolveEntityPosition(this.focusEntityId, this.timeSec, this.tmpPosA)) {
        const damp = dt > 0 ? 1 - Math.exp(-8 * dt) : 1;
        this.freeTarget.lerp(this.tmpPosA, damp);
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

    this.camera.up.copy(WORLD_UP);
    this.camera.position.copy(this.camCurrentPos);
    this.camera.lookAt(this.camCurrentTarget);
  }

  private onPointerDown(e: PointerEvent): void {
    if (this.cameraMode !== 'free') return;
    this.activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

    if (this.activePointers.size >= 2) {
      const pts = Array.from(this.activePointers.values());
      this.dragMode = 'pinch';
      this.pinchPrevDist = Math.max(8, Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y));
      this.pinchPrevMidX = (pts[0].x + pts[1].x) * 0.5;
      this.pinchPrevMidY = (pts[0].y + pts[1].y) * 0.5;
      return;
    }

    this.lastPointerX = e.clientX;
    this.lastPointerY = e.clientY;

    if (e.button === 2 || e.button === 1 || (e.button === 0 && e.shiftKey)) {
      this.dragMode = 'pan';
      // Panning detaches from focused entity so user can roam freely
      this.focusEntityId = null;
    } else if (e.button === 0 || e.pointerType === 'touch') {
      this.dragMode = 'orbit';
    }
  }

  private onPointerMove(e: PointerEvent): void {
    if (this.cameraMode !== 'free') return;

    if (this.activePointers.has(e.pointerId)) {
      this.activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    }

    if (this.dragMode === 'pinch' && this.activePointers.size >= 2) {
      const pts = Array.from(this.activePointers.values());
      const currDist = Math.max(8, Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y));
      const midX = (pts[0].x + pts[1].x) * 0.5;
      const midY = (pts[0].y + pts[1].y) * 0.5;

      // Two-finger pinch to zoom
      const ratio = this.pinchPrevDist / currDist;
      this.freeDistance = clamp(this.freeDistance * ratio, 12, 950);

      // Two-finger drag to pan
      const panDx = midX - this.pinchPrevMidX;
      const panDy = midY - this.pinchPrevMidY;
      if (Math.hypot(panDx, panDy) > 0.5) {
        this.focusEntityId = null;
        const panScale = this.freeDistance * 0.0015;
        this.camera.getWorldDirection(this.tmpCamForward);
        this.tmpCamRight.crossVectors(this.tmpCamForward, this.camera.up).normalize();
        this.tmpCamUp.crossVectors(this.tmpCamRight, this.tmpCamForward).normalize();
        this.freeTarget.addScaledVector(this.tmpCamRight, -panDx * panScale);
        this.freeTarget.addScaledVector(this.tmpCamUp, panDy * panScale);
      }

      this.pinchPrevDist = currDist;
      this.pinchPrevMidX = midX;
      this.pinchPrevMidY = midY;
      return;
    }

    if (this.dragMode === 'none') return;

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

  private onPointerUp(e: PointerEvent): void {
    this.activePointers.delete(e.pointerId);
    if (this.activePointers.size === 1 && this.cameraMode === 'free') {
      const remaining = Array.from(this.activePointers.values())[0];
      this.lastPointerX = remaining.x;
      this.lastPointerY = remaining.y;
      this.dragMode = 'orbit';
      return;
    }
    if (this.activePointers.size === 0) {
      this.dragMode = 'none';
    }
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
      if (this.timeSec < meta.spawnTime && !isSelected) continue;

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
    const worldPos = this.tmpPosA;
    if (st.alive) {
      worldPos.copy(st.pos);
    } else if (!this.resolveEntityPosition(meta.id, this.timeSec, worldPos)) {
      worldPos.copy(st.lastAlivePos);
    }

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
    };
  }

  private emitFrameUpdate(): void {
    if (!this.callbacks.onFrameUpdate) return;
    const shot = this.getActiveShot(this.timeSec);
    const markers = this.buildProjectedMarkers();
    this.callbacks.onFrameUpdate(this.timeSec, this.playing, shot, markers);
  }

  private renderScene(): void {
    if (this.contextLost) return;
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

    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }

    this.resizeObserver.disconnect();

    const canvas = this.renderer.domElement;
    canvas.removeEventListener('pointerdown', this.handlePointerDownBound);
    window.removeEventListener('pointermove', this.handlePointerMoveBound);
    window.removeEventListener('pointerup', this.handlePointerUpBound);
    window.removeEventListener('pointercancel', this.handlePointerUpBound);
    canvas.removeEventListener('wheel', this.handleWheelBound);
    canvas.removeEventListener('contextmenu', this.handleContextMenuBound);
    window.removeEventListener('orientationchange', this.handleOrientationResizeBound);
    window.removeEventListener('resize', this.handleOrientationResizeBound);
    canvas.removeEventListener('webglcontextlost', this.handleContextLostBound);
    canvas.removeEventListener('webglcontextrestored', this.handleContextRestoredBound);
    this.activePointers.clear();

    this.clearBattleScene();
    this.scene.remove(this.hullDamage.group);
    this.hullDamage.dispose();
    this.environment.dispose();
    this.vfx.dispose();
    this.shipFactory.dispose();
    this.disposeComposer();

    for (let i = 0; i < this.combatLights.length; i++) {
      this.scene.remove(this.combatLights[i]);
      this.combatLights[i].dispose();
    }
    this.combatLights.length = 0;

    this.scene.remove(this.speedDustLines);
    this.speedDustGeo.dispose();
    this.speedDustMat.dispose();

    if (typeof window !== 'undefined') {
      const win = window as unknown as { __voidSovereignViewport?: BattleViewport3D };
      if (win.__voidSovereignViewport === this) {
        delete win.__voidSovereignViewport;
      }
    }

    this.renderer.dispose();
    if (canvas.parentElement === this.container) {
      this.container.removeChild(canvas);
    }
  }
}

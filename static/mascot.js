import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';

const CANVAS_SIZE = 340;
const BLEND_DURATION = 0.275; // 275 ms pose blend (250–300 ms)
const INACTIVITY_RESET_MS = 3000;
const SILENCE_THRESHOLD = 0.05;
const SILENCE_TIMEOUT = 1.0;

// Camera defaults: at fov=34° and r=4.2, visible height ≈ 2.57 units (1 px ≈ 0.0099 units).
// Keeping max vertical motion ≤ 0.038 units guarantees ≤ 4 px translation.
const DEFAULT_RADIUS = 4.2;
const DEFAULT_PHI = THREE.MathUtils.degToRad(84);
const DEFAULT_THETA = 0;
const TARGET_Y = 0.06;

const COLORS = {
  body: 0xedf1f7,
  accent: 0x4f8cff,
  darkVisor: 0x0b101b,
  bezel: 0x263147,
  joint: 0x9aa7bd,
  irisIdle: new THREE.Color(0x4f8cff),
  irisListen: new THREE.Color(0x70b2ff),
  irisProcess: new THREE.Color(0x669dff),
  irisSpeak: new THREE.Color(0x5fa4ff),
  irisSaved: new THREE.Color(0x5eead4),
  irisError: new THREE.Color(0xffb020),
};

const VALID_STATES = new Set([
  'idle',
  'listening',
  'processing',
  'speaking',
  'saved',
  'error',
]);

function getBasePose(state) {
  switch (state) {
    case 'listening':
      return {
        headPitch: THREE.MathUtils.degToRad(5), // lean slightly forward (≤6°)
        headYaw: 0,
        headRoll: 0,
        antennaTilt: THREE.MathUtils.degToRad(6), // tilt toward viewer (≤6°)
        eyeScale: 1.12, // slightly wider
        eyeLookY: 0,
        irisGlow: 0.45,
        antennaGlow: 0.4,
        stripeSweep: 0,
        irisColor: COLORS.irisListen,
      };
    case 'processing':
      return {
        headPitch: THREE.MathUtils.degToRad(-3.5),
        headYaw: 0,
        headRoll: 0,
        antennaTilt: 0,
        eyeScale: 1.0,
        eyeLookY: 0.015, // eyes glance up
        irisGlow: 0.5,
        antennaGlow: 0.35,
        stripeSweep: 1,
        irisColor: COLORS.irisProcess,
      };
    case 'speaking':
      return {
        headPitch: 0,
        headYaw: 0,
        headRoll: 0,
        antennaTilt: 0,
        eyeScale: 1.0,
        eyeLookY: 0,
        irisGlow: 0.55,
        antennaGlow: 0.25,
        stripeSweep: 0,
        irisColor: COLORS.irisSpeak,
      };
    case 'saved':
      return {
        headPitch: THREE.MathUtils.degToRad(-2.5),
        headYaw: 0,
        headRoll: 0,
        antennaTilt: THREE.MathUtils.degToRad(-3),
        eyeScale: 1.08,
        eyeLookY: 0.005,
        irisGlow: 0.85,
        antennaGlow: 0.75,
        stripeSweep: 0,
        irisColor: COLORS.irisSaved,
      };
    case 'error':
      return {
        headPitch: THREE.MathUtils.degToRad(2),
        headYaw: 0,
        headRoll: 0,
        antennaTilt: THREE.MathUtils.degToRad(-4),
        eyeScale: 0.94,
        eyeLookY: 0,
        irisGlow: 0.9,
        antennaGlow: 0.6,
        stripeSweep: 0,
        irisColor: COLORS.irisError,
      };
    case 'idle':
    default:
      return {
        headPitch: 0,
        headYaw: 0,
        headRoll: 0,
        antennaTilt: 0,
        eyeScale: 1.0,
        eyeLookY: 0,
        irisGlow: 0.35,
        antennaGlow: 0.18,
        stripeSweep: 0,
        irisColor: COLORS.irisIdle,
      };
  }
}

function clonePose(pose) {
  return {
    ...pose,
    irisColor: pose.irisColor.clone(),
  };
}

function smoothstep(t) {
  const c = Math.max(0, Math.min(1, t));
  return c * c * (3 - 2 * c);
}

function createChestStripeMaterial() {
  return new THREE.ShaderMaterial({
    transparent: false,
    uniforms: {
      uBaseColor: { value: new THREE.Color(COLORS.accent) },
      uBaseGlow: { value: 0.45 },
      uSweepActive: { value: 0.0 },
      uSweepPos: { value: 0.0 },
      uSpeakPulse: { value: 0.0 },
    },
    vertexShader: `
      varying vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: `
      uniform vec3 uBaseColor;
      uniform float uBaseGlow;
      uniform float uSweepActive;
      uniform float uSweepPos;
      uniform float uSpeakPulse;
      varying vec2 vUv;

      void main() {
        // Subtle matte depth on top/bottom edges
        float edgeShade = 0.88 + 0.12 * (1.0 - abs(vUv.y - 0.5) * 2.0);
        vec3 col = uBaseColor * (0.55 + uBaseGlow * 0.45) * edgeShade;

        // Single slow light sweep along chest stripe during processing
        float dist = abs(vUv.x - uSweepPos);
        float sweep = exp(-pow(dist / 0.11, 2.0)) * uSweepActive;
        col += vec3(0.75, 0.9, 1.0) * sweep * 0.95;

        // Brief brightening on real speech synthesis word boundary
        col += vec3(0.55, 0.78, 1.0) * uSpeakPulse * 0.85;

        gl_FragColor = vec4(col, 1.0);
      }
    `,
  });
}

function createGroundShadowMaterial() {
  return new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    uniforms: {
      uColor: { value: new THREE.Color(COLORS.accent) },
      uOpacity: { value: 0.42 },
    },
    vertexShader: `
      varying vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: `
      uniform vec3 uColor;
      uniform float uOpacity;
      varying vec2 vUv;

      void main() {
        float d = distance(vUv, vec2(0.5)) * 2.0;
        float core = exp(-d * d * 3.8);
        float halo = smoothstep(1.0, 0.15, d) * 0.45;
        float alpha = clamp((core * 0.75 + halo) * uOpacity, 0.0, 1.0);
        vec3 darkCenter = mix(uColor, vec3(0.03, 0.05, 0.1), smoothstep(0.65, 0.0, d) * 0.45);
        gl_FragColor = vec4(darkCenter, alpha);
      }
    `,
  });
}

/**
 * Creates the Bolt 3D mascot inside `container`.
 * @param {HTMLElement} container
 * @returns {{ setState: (name: string) => void, setLevel: (level: number) => void, onWord: () => void, resetView: () => void, destroy: () => void }}
 */
export function createMascot(container) {
  if (!container) {
    throw new Error('createMascot requires a valid DOM container');
  }

  let disposed = false;

  // Motion preference tracking
  const motionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
  let reducedMotion = motionQuery.matches;
  const onMotionChange = (e) => {
    reducedMotion = e.matches;
  };
  motionQuery.addEventListener('change', onMotionChange);

  // Renderer (transparent, 260×260, DPR capped at 2)
  const renderer = new THREE.WebGLRenderer({
    antialias: true,
    alpha: true,
    powerPreference: 'high-performance',
  });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.setSize(CANVAS_SIZE, CANVAS_SIZE, false);
  renderer.setClearColor(0x000000, 0);
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.04;

  const canvas = renderer.domElement;
  canvas.className = 'mascot-canvas';
  canvas.width = CANVAS_SIZE * Math.min(window.devicePixelRatio || 1, 2);
  canvas.height = CANVAS_SIZE * Math.min(window.devicePixelRatio || 1, 2);
  canvas.setAttribute('role', 'img');
  canvas.setAttribute('aria-label', 'Bolt, interactive 3D speech assistant mascot');
  container.appendChild(canvas);

  // Instant reset chip ("↺")
  const resetChip = document.createElement('button');
  resetChip.type = 'button';
  resetChip.className = 'mascot-reset-chip';
  resetChip.textContent = '↺';
  resetChip.title = 'Reset mascot view';
  resetChip.setAttribute('aria-label', 'Reset mascot view');
  container.appendChild(resetChip);

  // Scene & Camera
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(34, 1, 0.1, 25);

  const defaultSpherical = new THREE.Spherical(
    DEFAULT_RADIUS,
    DEFAULT_PHI,
    DEFAULT_THETA
  );
  const defaultCamPos = new THREE.Vector3()
    .setFromSpherical(defaultSpherical)
    .add(new THREE.Vector3(0, TARGET_Y, 0));
  camera.position.copy(defaultCamPos);

  // OrbitControls (drag-to-rotate, clamped polar angle 60°–100°, damping on)
  const controls = new OrbitControls(camera, canvas);
  controls.target.set(0, TARGET_Y, 0);
  controls.enableZoom = false;
  controls.enablePan = false;
  controls.enableDamping = true;
  controls.dampingFactor = 0.08;
  controls.minPolarAngle = THREE.MathUtils.degToRad(60);
  controls.maxPolarAngle = THREE.MathUtils.degToRad(100);
  controls.rotateSpeed = 0.72;
  controls.update();

  // Studio lights
  const hemiLight = new THREE.HemisphereLight(0xe4eeff, 0x182235, 1.35);
  scene.add(hemiLight);

  const keyLight = new THREE.DirectionalLight(0xffffff, 1.55);
  keyLight.position.set(2.4, 3.6, 3.2);
  scene.add(keyLight);

  const rimLight = new THREE.DirectionalLight(COLORS.accent, 0.9);
  rimLight.position.set(-2.6, 1.4, -2.5);
  scene.add(rimLight);

  // Shared materials
  const bodyMat = new THREE.MeshStandardMaterial({
    color: COLORS.body,
    roughness: 0.72,
    metalness: 0.06,
  });

  const jointMat = new THREE.MeshStandardMaterial({
    color: COLORS.joint,
    roughness: 0.52,
    metalness: 0.22,
  });

  const bezelMat = new THREE.MeshStandardMaterial({
    color: COLORS.bezel,
    roughness: 0.35,
    metalness: 0.35,
  });

  const visorMat = new THREE.MeshStandardMaterial({
    color: COLORS.darkVisor,
    roughness: 0.22,
    metalness: 0.18,
  });

  const irisMat = new THREE.MeshBasicMaterial({
    color: COLORS.irisIdle.clone(),
  });

  const pupilMat = new THREE.MeshBasicMaterial({
    color: 0x050811,
  });

  const hoverRingMat = new THREE.MeshStandardMaterial({
    color: 0x2a3650,
    roughness: 0.38,
    metalness: 0.45,
  });

  const hoverGlowMat = new THREE.MeshBasicMaterial({
    color: COLORS.accent,
    transparent: true,
    opacity: 0.78,
  });

  const antennaTipMat = new THREE.MeshStandardMaterial({
    color: COLORS.accent,
    emissive: new THREE.Color(COLORS.accent),
    emissiveIntensity: 0.3,
    roughness: 0.25,
    metalness: 0.1,
  });

  const chestStripeMat = createChestStripeMaterial();
  const groundShadowMat = createGroundShadowMaterial();

  // Soft glowing ground shadow (stays on the ground plane, scales with hover height)
  const groundShadow = new THREE.Mesh(
    new THREE.CircleGeometry(0.68, 40),
    groundShadowMat
  );
  groundShadow.rotation.x = -Math.PI / 2;
  groundShadow.position.set(0, -0.78, 0);
  scene.add(groundShadow);

  // Root group for Bolt (hovers & hops)
  const robotRoot = new THREE.Group();
  robotRoot.position.set(0, 0.04, 0);
  scene.add(robotRoot);

  // Hover base ring (replaces treads)
  const hoverBaseGroup = new THREE.Group();
  hoverBaseGroup.position.set(0, -0.56, 0);
  robotRoot.add(hoverBaseGroup);

  const outerHoverRing = new THREE.Mesh(
    new THREE.TorusGeometry(0.32, 0.048, 16, 40),
    hoverRingMat
  );
  outerHoverRing.rotation.x = Math.PI / 2;
  hoverBaseGroup.add(outerHoverRing);

  const innerHoverGlow = new THREE.Mesh(
    new THREE.TorusGeometry(0.24, 0.018, 12, 36),
    hoverGlowMat
  );
  innerHoverGlow.rotation.x = Math.PI / 2;
  innerHoverGlow.position.y = -0.01;
  hoverBaseGroup.add(innerHoverGlow);

  // Rounded cube body (matte off-white)
  const bodyMesh = new THREE.Mesh(
    new RoundedBoxGeometry(0.76, 0.68, 0.58, 5, 0.13),
    bodyMat
  );
  bodyMesh.position.set(0, -0.1, 0);
  robotRoot.add(bodyMesh);

  // Blue accent stripe on chest
  const chestStripe = new THREE.Mesh(
    new RoundedBoxGeometry(0.56, 0.075, 0.03, 3, 0.014),
    chestStripeMat
  );
  chestStripe.position.set(0, -0.03, 0.282);
  robotRoot.add(chestStripe);

  // Paddle arms (left & right)
  const armGeom = new RoundedBoxGeometry(0.11, 0.42, 0.16, 4, 0.045);
  const shoulderGeom = new THREE.SphereGeometry(0.068, 16, 12);

  const leftArmPivot = new THREE.Group();
  leftArmPivot.position.set(-0.44, -0.01, 0);
  robotRoot.add(leftArmPivot);
  leftArmPivot.add(new THREE.Mesh(shoulderGeom, jointMat));
  const leftPaddle = new THREE.Mesh(armGeom, bodyMat);
  leftPaddle.position.set(-0.045, -0.18, 0.02);
  leftPaddle.rotation.z = THREE.MathUtils.degToRad(5);
  leftArmPivot.add(leftPaddle);

  const rightArmPivot = new THREE.Group();
  rightArmPivot.position.set(0.44, -0.01, 0);
  robotRoot.add(rightArmPivot);
  rightArmPivot.add(new THREE.Mesh(shoulderGeom, jointMat));
  const rightPaddle = new THREE.Mesh(armGeom, bodyMat);
  rightPaddle.position.set(0.045, -0.18, 0.02);
  rightPaddle.rotation.z = THREE.MathUtils.degToRad(-5);
  rightArmPivot.add(rightPaddle);

  // Short neck
  const neckMesh = new THREE.Mesh(
    new THREE.CylinderGeometry(0.11, 0.135, 0.14, 24),
    jointMat
  );
  neckMesh.position.set(0, 0.29, 0);
  robotRoot.add(neckMesh);

  // Head pivot
  const headGroup = new THREE.Group();
  headGroup.position.set(0, 0.35, 0);
  robotRoot.add(headGroup);

  const headMesh = new THREE.Mesh(
    new RoundedBoxGeometry(0.7, 0.48, 0.54, 5, 0.12),
    bodyMat
  );
  headMesh.position.set(0, 0.24, 0);
  headGroup.add(headMesh);

  // Recessed faceplate for crisp round lens eyes (toy-like, non-binocular)
  const visorMesh = new THREE.Mesh(
    new RoundedBoxGeometry(0.54, 0.28, 0.05, 4, 0.05),
    visorMat
  );
  visorMesh.position.set(0, 0.24, 0.255);
  headGroup.add(visorMesh);

  // Two round lens eyes with glowing irises
  const eyeBezelGeom = new THREE.TorusGeometry(0.088, 0.015, 12, 32);
  const eyeLensGeom = new THREE.CircleGeometry(0.082, 28);
  const irisGeom = new THREE.RingGeometry(0.036, 0.068, 32);
  const pupilGeom = new THREE.CircleGeometry(0.035, 24);
  const glintGeom = new THREE.CircleGeometry(0.013, 14);
  const glintMat = new THREE.MeshBasicMaterial({ color: 0xffffff });

  const eyeGroups = [];
  const irisHolders = [];
  [-0.135, 0.135].forEach((xOffset) => {
    const eyeGroup = new THREE.Group();
    eyeGroup.position.set(xOffset, 0.24, 0.282);
    headGroup.add(eyeGroup);

    const bezel = new THREE.Mesh(eyeBezelGeom, bezelMat);
    eyeGroup.add(bezel);

    const lens = new THREE.Mesh(eyeLensGeom, visorMat);
    lens.position.z = -0.002;
    eyeGroup.add(lens);

    const irisHolder = new THREE.Group();
    irisHolder.position.z = 0.003;
    eyeGroup.add(irisHolder);

    const iris = new THREE.Mesh(irisGeom, irisMat);
    irisHolder.add(iris);

    const pupil = new THREE.Mesh(pupilGeom, pupilMat);
    pupil.position.z = 0.001;
    irisHolder.add(pupil);

    const glint = new THREE.Mesh(glintGeom, glintMat);
    glint.position.set(0.022, 0.022, 0.002);
    irisHolder.add(glint);

    eyeGroups.push(eyeGroup);
    irisHolders.push(irisHolder);
  });

  // Small antenna pivoting from top of head
  const antennaPivot = new THREE.Group();
  antennaPivot.position.set(0, 0.48, -0.02);
  headGroup.add(antennaPivot);

  const antennaCollar = new THREE.Mesh(
    new THREE.CylinderGeometry(0.048, 0.06, 0.035, 18),
    jointMat
  );
  antennaCollar.position.y = 0.012;
  antennaPivot.add(antennaCollar);

  const antennaStem = new THREE.Mesh(
    new THREE.CylinderGeometry(0.015, 0.02, 0.19, 14),
    jointMat
  );
  antennaStem.position.y = 0.115;
  antennaPivot.add(antennaStem);

  const antennaTip = new THREE.Mesh(
    new THREE.SphereGeometry(0.045, 20, 16),
    antennaTipMat
  );
  antennaTip.position.y = 0.225;
  antennaPivot.add(antennaTip);

  // OrbitControls auto-return after 3 s without user input
  let isDragging = false;
  let isReturning = false;
  let returnTimer = null;
  const currentSpherical = new THREE.Spherical();
  const offsetVec = new THREE.Vector3();

  const onControlsStart = () => {
    isDragging = true;
    isReturning = false;
    if (returnTimer !== null) {
      clearTimeout(returnTimer);
      returnTimer = null;
    }
  };

  const onControlsEnd = () => {
    isDragging = false;
    if (returnTimer !== null) clearTimeout(returnTimer);
    returnTimer = setTimeout(() => {
      returnTimer = null;
      if (!isDragging && !disposed) {
        isReturning = true;
      }
    }, INACTIVITY_RESET_MS);
  };

  controls.addEventListener('start', onControlsStart);
  controls.addEventListener('end', onControlsEnd);

  function resetView() {
    if (returnTimer !== null) {
      clearTimeout(returnTimer);
      returnTimer = null;
    }
    isReturning = false;
    controls.target.set(0, TARGET_Y, 0);
    camera.position.copy(defaultCamPos);
    controls.update();
  }

  resetChip.addEventListener('click', resetView);

  // State machine & smooth pose blending
  let currentState = 'idle';
  let fromPose = clonePose(getBasePose('idle'));
  let targetPose = clonePose(getBasePose('idle'));
  let currentPose = clonePose(getBasePose('idle'));
  let blendElapsed = BLEND_DURATION;

  // Real-event signals
  let rawMicLevel = 0;
  let smoothMicLevel = 0;
  let silenceElapsed = 0;

  // Event-driven micro-animations
  let nodTimer = -1; // listening onWord(): 2° nod over 150 ms
  const NOD_DURATION = 0.15;

  let speakPulse = 0; // speaking onWord(): brief chest stripe pulse

  let savedTimer = -1; // saved: 200 ms squash-and-hop -> idle
  const SAVED_DURATION = 0.2;

  let errorTimer = -1; // error: short head shake + 1.5 s amber irises -> idle
  const ERROR_DURATION = 1.5;
  const ERROR_SHAKE_DURATION = 0.42;

  // Idle random blink (every 4–7 s)
  let nextBlinkIn = 4 + Math.random() * 3;
  let blinkProgress = -1;
  const BLINK_DURATION = 0.15;

  let elapsed = 0;
  let sweepPhase = 0;
  let speakingSwayPhase = 0;

  function setState(name) {
    const next = VALID_STATES.has(name) ? name : 'idle';
    if (next === currentState && next !== 'saved' && next !== 'error') {
      return;
    }

    currentState = next;
    fromPose = clonePose(currentPose);
    targetPose = clonePose(getBasePose(next));
    blendElapsed = 0;

    if (next === 'listening') {
      silenceElapsed = 0;
    } else {
      rawMicLevel = 0;
    }

    if (next === 'saved') {
      savedTimer = 0;
    } else {
      savedTimer = -1;
    }

    if (next === 'error') {
      errorTimer = 0;
    } else {
      errorTimer = -1;
    }

    if (next === 'speaking') {
      speakingSwayPhase = 0;
      speakPulse = 0;
    }

    if (next === 'processing') {
      sweepPhase = 0;
    }
  }

  function setLevel(level) {
    const clamped = Number.isFinite(level) ? Math.max(0, Math.min(1, level)) : 0;
    rawMicLevel = clamped;
    if (clamped >= SILENCE_THRESHOLD) {
      silenceElapsed = 0;
    }
  }

  function onWord() {
    if (currentState === 'listening') {
      nodTimer = 0;
    } else if (currentState === 'speaking') {
      speakPulse = 1.0;
    }
  }

  // Temp colors to avoid per-frame allocations
  const tmpColor = new THREE.Color();
  const whiteColor = new THREE.Color(0xffffff);

  // Render loop (pauses when tab is hidden)
  let rafId = null;
  let lastTime = performance.now();

  function step(now) {
    if (disposed || document.visibilityState === 'hidden') {
      rafId = null;
      return;
    }

    const dt = Math.min((now - lastTime) / 1000, 0.05);
    lastTime = now;
    elapsed += dt;

    // 1. Auto-return camera after 3 s idle
    if (isReturning && !isDragging) {
      offsetVec.copy(camera.position).sub(controls.target);
      currentSpherical.setFromVector3(offsetVec);
      const damp = 1 - Math.exp(-5.5 * dt);
      currentSpherical.theta = THREE.MathUtils.lerp(
        currentSpherical.theta,
        DEFAULT_THETA,
        damp
      );
      currentSpherical.phi = THREE.MathUtils.lerp(
        currentSpherical.phi,
        DEFAULT_PHI,
        damp
      );
      currentSpherical.radius = DEFAULT_RADIUS;

      offsetVec.setFromSpherical(currentSpherical);
      camera.position.copy(controls.target).add(offsetVec);
      camera.lookAt(controls.target);

      if (
        Math.abs(currentSpherical.theta - DEFAULT_THETA) < 0.002 &&
        Math.abs(currentSpherical.phi - DEFAULT_PHI) < 0.002
      ) {
        camera.position.copy(defaultCamPos);
        camera.lookAt(controls.target);
        isReturning = false;
      }
    }
    controls.update();

    // 2. Smooth 275 ms pose blend
    blendElapsed = Math.min(BLEND_DURATION, blendElapsed + dt);
    const k = smoothstep(blendElapsed / BLEND_DURATION);

    currentPose.headPitch = THREE.MathUtils.lerp(fromPose.headPitch, targetPose.headPitch, k);
    currentPose.headYaw = THREE.MathUtils.lerp(fromPose.headYaw, targetPose.headYaw, k);
    currentPose.headRoll = THREE.MathUtils.lerp(fromPose.headRoll, targetPose.headRoll, k);
    currentPose.antennaTilt = THREE.MathUtils.lerp(fromPose.antennaTilt, targetPose.antennaTilt, k);
    currentPose.eyeScale = THREE.MathUtils.lerp(fromPose.eyeScale, targetPose.eyeScale, k);
    currentPose.eyeLookY = THREE.MathUtils.lerp(fromPose.eyeLookY, targetPose.eyeLookY, k);
    currentPose.irisGlow = THREE.MathUtils.lerp(fromPose.irisGlow, targetPose.irisGlow, k);
    currentPose.antennaGlow = THREE.MathUtils.lerp(fromPose.antennaGlow, targetPose.antennaGlow, k);
    currentPose.stripeSweep = THREE.MathUtils.lerp(fromPose.stripeSweep, targetPose.stripeSweep, k);
    currentPose.irisColor.lerpColors(fromPose.irisColor, targetPose.irisColor, k);

    // 3. Real mic level smoothing & 1 s silence dimming in listening
    if (currentState === 'listening') {
      if (rawMicLevel < SILENCE_THRESHOLD) {
        silenceElapsed += dt;
      } else {
        silenceElapsed = 0;
      }
      const effectiveLevel = silenceElapsed > SILENCE_TIMEOUT ? 0 : rawMicLevel;
      const rate = effectiveLevel > smoothMicLevel ? 14 : 6;
      smoothMicLevel += (effectiveLevel - smoothMicLevel) * (1 - Math.exp(-rate * dt));
    } else {
      smoothMicLevel += (0 - smoothMicLevel) * (1 - Math.exp(-8 * dt));
    }

    // 4. Advance one-shot event timers (saved -> idle, error -> idle)
    let hopY = 0;
    let squashY = 1;
    let squashXZ = 1;
    let headYawOffset = 0;
    let headPitchOffset = 0;
    let headRollOffset = 0;
    let hoverY = 0;
    let blinkFactor = 1;

    if (currentState === 'saved' && savedTimer >= 0) {
      savedTimer += dt;
      const p = Math.min(1, savedTimer / SAVED_DURATION);
      if (!reducedMotion) {
        // One small squash-and-hop (200 ms, ≤ 4 px)
        hopY = Math.sin(p * Math.PI) * 0.036;
        const squashWave = Math.sin(p * Math.PI * 2);
        squashY = 1 + squashWave * 0.045;
        squashXZ = 1 - squashWave * 0.025;
      }
      if (savedTimer >= SAVED_DURATION) {
        savedTimer = -1;
        setState('idle');
      }
    }

    if (currentState === 'error' && errorTimer >= 0) {
      errorTimer += dt;
      if (!reducedMotion && errorTimer < ERROR_SHAKE_DURATION) {
        const p = errorTimer / ERROR_SHAKE_DURATION;
        // Short head shake (≤ 5.5°)
        headYawOffset =
          Math.sin(p * Math.PI * 4) * (1 - p) * THREE.MathUtils.degToRad(5.5);
      }
      if (errorTimer >= ERROR_DURATION) {
        errorTimer = -1;
        setState('idle');
      }
    }

    // 5. Event-driven micro-motions & state behaviors
    if (nodTimer >= 0) {
      nodTimer += dt;
      if (nodTimer >= NOD_DURATION) {
        nodTimer = -1;
      } else if (!reducedMotion) {
        const p = nodTimer / NOD_DURATION;
        // Tiny 2° nod over 150 ms
        headPitchOffset += Math.sin(p * Math.PI) * THREE.MathUtils.degToRad(2);
      }
    }

    // Speaking word-boundary pulse decays smoothly
    if (speakPulse > 0.001) {
      speakPulse *= Math.exp(-9.5 * dt);
    } else {
      speakPulse = 0;
    }

    // Processing chest stripe sweep
    if (currentPose.stripeSweep > 0.01) {
      sweepPhase = (sweepPhase + dt * 0.55) % 1.0;
    }

    if (!reducedMotion) {
      if (currentState === 'idle') {
        // Slow hover bob (±1.6 px) + random blink every 4–7 s
        hoverY = Math.sin(elapsed * 1.85) * 0.016;
        nextBlinkIn -= dt;
        if (nextBlinkIn <= 0 && blinkProgress < 0) {
          blinkProgress = 0;
        }
        if (blinkProgress >= 0) {
          blinkProgress += dt;
          if (blinkProgress >= BLINK_DURATION) {
            blinkProgress = -1;
            nextBlinkIn = 4 + Math.random() * 3;
          } else {
            const bp = blinkProgress / BLINK_DURATION;
            blinkFactor = 1 - Math.sin(bp * Math.PI) * 0.92;
          }
        }
      } else if (currentState === 'listening') {
        hoverY = Math.sin(elapsed * 2.1) * 0.012;
      } else if (currentState === 'processing') {
        hoverY = Math.sin(elapsed * 1.5) * 0.01;
      } else if (currentState === 'speaking') {
        // Speaking: minimal — slight head sway (±2°) + chest pulse; nothing else moves
        speakingSwayPhase += dt * 2.3;
        headRollOffset = Math.sin(speakingSwayPhase) * THREE.MathUtils.degToRad(2);
        hoverY = 0;
      }
    }

    // 6. Apply transforms (respecting prefers-reduced-motion: drop body/idle motion, keep eye-glow cues)
    const totalYOffset = reducedMotion ? 0 : hoverY + hopY;
    robotRoot.position.y = 0.04 + totalYOffset;
    robotRoot.scale.set(
      reducedMotion ? 1 : squashXZ,
      reducedMotion ? 1 : squashY,
      reducedMotion ? 1 : squashXZ
    );

    if (reducedMotion) {
      headGroup.rotation.set(0, 0, 0);
      antennaPivot.rotation.set(0, 0, 0);
    } else {
      headGroup.rotation.set(
        currentPose.headPitch + headPitchOffset,
        currentPose.headYaw + headYawOffset,
        currentPose.headRoll + headRollOffset
      );
      antennaPivot.rotation.set(currentPose.antennaTilt, 0, 0);
    }

    // Eyes (keep eye-glow cues even with reduced motion)
    const eyeScaleY = (reducedMotion ? 1 : currentPose.eyeScale) * blinkFactor;
    const eyeScaleX = reducedMotion ? 1 : currentPose.eyeScale;
    for (let i = 0; i < eyeGroups.length; i++) {
      eyeGroups[i].scale.set(eyeScaleX, eyeScaleY, 1);
      irisHolders[i].position.y = reducedMotion ? 0 : currentPose.eyeLookY;
    }

    // Iris & antenna glow driven by state + real mic level
    const isCalmSilence =
      currentState === 'listening' && silenceElapsed > SILENCE_TIMEOUT;
    const baseIrisGlow = isCalmSilence ? 0.24 : currentPose.irisGlow;
    const finalIrisGlow = Math.min(1, baseIrisGlow + smoothMicLevel * 0.65);

    tmpColor.copy(currentPose.irisColor).lerp(whiteColor, finalIrisGlow * 0.42);
    irisMat.color.copy(tmpColor);

    const baseAntGlow = isCalmSilence ? 0.14 : currentPose.antennaGlow;
    const finalAntGlow = Math.min(1, baseAntGlow + smoothMicLevel * 0.85);
    antennaTipMat.color.copy(currentPose.irisColor);
    antennaTipMat.emissive.copy(currentPose.irisColor);
    antennaTipMat.emissiveIntensity = 0.2 + finalAntGlow * 1.4;

    // Hover base glow & ground shadow synced to hover height
    hoverGlowMat.color.copy(currentPose.irisColor);
    hoverGlowMat.opacity = 0.52 + finalIrisGlow * 0.35;

    const shadowScale = 1.0 - totalYOffset * 4.2;
    groundShadow.scale.set(shadowScale, shadowScale, 1);
    groundShadowMat.uniforms.uColor.value.copy(currentPose.irisColor);
    groundShadowMat.uniforms.uOpacity.value = Math.max(
      0.22,
      Math.min(0.65, 0.44 - totalYOffset * 3.5 + smoothMicLevel * 0.14)
    );

    // Chest stripe shader uniforms
    chestStripeMat.uniforms.uBaseGlow.value =
      0.42 + smoothMicLevel * 0.35 + (currentState === 'speaking' ? 0.15 : 0);
    chestStripeMat.uniforms.uSweepActive.value = reducedMotion
      ? 0
      : currentPose.stripeSweep;
    chestStripeMat.uniforms.uSweepPos.value = sweepPhase;
    chestStripeMat.uniforms.uSpeakPulse.value = speakPulse;

    renderer.render(scene, camera);
    rafId = requestAnimationFrame(step);
  }

  function startLoop() {
    if (disposed || rafId !== null || document.visibilityState === 'hidden') return;
    lastTime = performance.now();
    rafId = requestAnimationFrame(step);
  }

  function stopLoop() {
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
  }

  const onVisibilityChange = () => {
    if (document.visibilityState === 'hidden') {
      stopLoop();
    } else {
      startLoop();
    }
  };
  document.addEventListener('visibilitychange', onVisibilityChange);

  startLoop();

  function destroy() {
    if (disposed) return;
    disposed = true;
    stopLoop();

    if (returnTimer !== null) {
      clearTimeout(returnTimer);
      returnTimer = null;
    }

    document.removeEventListener('visibilitychange', onVisibilityChange);
    motionQuery.removeEventListener('change', onMotionChange);
    controls.removeEventListener('start', onControlsStart);
    controls.removeEventListener('end', onControlsEnd);
    resetChip.removeEventListener('click', resetView);

    controls.dispose();

    scene.traverse((obj) => {
      if (obj.geometry) {
        obj.geometry.dispose();
      }
      if (obj.material) {
        if (Array.isArray(obj.material)) {
          obj.material.forEach((m) => m.dispose());
        } else {
          obj.material.dispose();
        }
      }
    });

    renderer.dispose();
    canvas.remove();
    resetChip.remove();
  }

  return {
    setState,
    setLevel,
    onWord,
    resetView,
    destroy,
  };
}

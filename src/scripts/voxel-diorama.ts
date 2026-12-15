import { onPageLoad } from "./page-lifecycle";

interface VoxelSceneMeta {
  nx: number;
  ny: number;
  nz: number;
  quads: number;
  faces: number;
  texW: number;
  texH: number;
  sun: [number, number, number];
  skyZenith: [number, number, number];
  skyHorizon: [number, number, number];
  center: [number, number, number];
  model: string;
  atlas: string;
}

const FACE_POINT_GLSL = `
vec3 facePoint(uint q, vec2 local) {
  uint ori = (q >> 24u) & 7u;
  vec2 ab = vec2(float(q & 255u), float((q >> 8u) & 255u)) + local;
  float plane = float((q >> 16u) & 255u);
  if (ori <= 1u) return vec3(plane, ab.x, ab.y);
  if (ori <= 3u) return vec3(ab.x, plane, ab.y);
  return vec3(ab.x, ab.y, plane);
}

vec3 faceNormal(uint ori) {
  if (ori == 0u) return vec3(1.0, 0.0, 0.0);
  if (ori == 1u) return vec3(-1.0, 0.0, 0.0);
  if (ori == 2u) return vec3(0.0, 1.0, 0.0);
  if (ori == 3u) return vec3(0.0, -1.0, 0.0);
  if (ori == 4u) return vec3(0.0, 0.0, 1.0);
  return vec3(0.0, 0.0, -1.0);
}
`;

const VOXEL_VS = `#version 300 es
precision highp float;
precision highp int;

layout(location = 0) in uvec3 aQ;

uniform mat4 uVP;
uniform vec2 uJitter;

flat out uvec3 vQ;
out vec2 vL;
out vec3 vWorld;

${FACE_POINT_GLSL}

void main() {
  uint ori = (aQ.x >> 24u) & 7u;
  vec2 wh = vec2(float((aQ.y & 255u) + 1u), float(((aQ.y >> 8u) & 255u) + 1u));
  vec2 cr = vec2(float(gl_VertexID & 1), float(gl_VertexID >> 1));
  // Match CCW outward winding for all 6 face orientations:
  //   0 (+X): u=Y, v=Z -> u x v = +X (keep)
  //   1 (-X): u=Y, v=Z -> u x v = +X (flip)
  //   2 (+Y): u=X, v=Z -> u x v = -Y (flip)
  //   3 (-Y): u=X, v=Z -> u x v = -Y (keep)
  //   4 (+Z): u=X, v=Y -> u x v = +Z (keep)
  //   5 (-Z): u=X, v=Y -> u x v = +Z (flip)
  if (ori == 1u || ori == 2u || ori == 5u) {
    cr.x = 1.0 - cr.x;
  }
  vL = cr * wh;
  vec3 P = facePoint(aQ.x, vL);
  vQ = aQ;
  vWorld = P;
  gl_Position = uVP * vec4(P, 1.0);
  gl_Position.xy += uJitter * gl_Position.w;
}
`;

const VOXEL_FS = `#version 300 es
precision highp float;
precision highp int;

flat in uvec3 vQ;
in vec2 vL;
in vec3 vWorld;

uniform sampler2D uAtlas;
uniform int uTexW;
uniform vec3 uEyePos;
uniform vec3 uSun;
uniform vec3 uSkyZ;
uniform vec3 uSkyH;
uniform float uTime;

out vec4 o;

${FACE_POINT_GLSL}

float hash(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

float noise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(hash(i), hash(i + vec2(1.0, 0.0)), f.x),
    mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), f.x),
    f.y
  );
}

float ripple(vec2 p, float t) {
  // Stream flows toward -Y
  return noise(p * 0.24 + vec2(t * 0.22, t * 0.85))
       + 0.55 * noise(p * 0.52 - vec2(t * 0.31, -t * 1.35));
}

void main() {
  uint w = (vQ.y & 255u) + 1u;
  uint h = ((vQ.y >> 8u) & 255u) + 1u;
  uvec2 f = uvec2(clamp(floor(vL), vec2(0.0), vec2(float(w - 1u), float(h - 1u))));
  uint idx = vQ.z + f.y * w + f.x;
  ivec2 tc = ivec2(int(idx) % uTexW, int(idx) / uTexW);

  vec4 texel = texelFetch(uAtlas, tc, 0);
  vec3 col = texel.rgb;
  int mat = int(round((1.0 - texel.a) * 255.0));

  uint ori = (vQ.x >> 24u) & 7u;
  vec3 N = faceNormal(ori);
  vec3 V = normalize(uEyePos - vWorld);

  // Local UV inside the individual voxel [0..1] for crisp micro-bevel shading
  vec2 cellUV = fract(vL);
  float edgeDist = min(min(cellUV.x, 1.0 - cellUV.x), min(cellUV.y, 1.0 - cellUV.y));
  float bevel = smoothstep(0.0, 0.14, edgeDist);

  if (mat == 1 && ori == 4u) {
    // Rippling alpine stream surface: Fresnel sky reflection + sun glint
    float h0 = ripple(vWorld.xy, uTime);
    vec2 g = vec2(
      ripple(vWorld.xy + vec2(0.45, 0.0), uTime) - h0,
      ripple(vWorld.xy + vec2(0.0, 0.45), uTime) - h0
    ) / 0.45;
    vec3 wN = normalize(vec3(-g * 1.15, 1.0));
    float fr = 0.04 + 0.96 * pow(1.0 - max(dot(wN, V), 0.0), 4.5);
    vec3 R = reflect(-V, wN);
    vec3 sky = mix(uSkyH, uSkyZ, clamp(R.z * 1.5, 0.0, 1.0));
    col = mix(col * (0.9 + 0.2 * h0), sky, fr * 0.58);
    float spec = pow(max(dot(R, uSun), 0.0), 140.0);
    col += vec3(0.95, 0.97, 1.0) * spec * 1.15;
  } else if (mat == 1) {
    // Cutaway side of water column
    float caust = noise(vWorld.xy * 0.3 + vec2(0.0, uTime * 0.9));
    col *= 0.88 + 0.16 * caust;
  } else if (mat == 2) {
    // Cascading waterfall / rapids: animated streaks running down
    float lat = (ori <= 1u) ? vWorld.y : vWorld.x;
    float s = noise(vec2(lat * 0.65, vWorld.z * 0.14 + uTime * 3.2))
            * noise(vec2(lat * 1.35 + 5.0, vWorld.z * 0.22 + uTime * 4.4));
    col = mix(col, col * 1.28 + vec3(0.16, 0.21, 0.24), smoothstep(0.18, 0.56, s));
  } else if (mat == 3) {
    // Whitewater foam: lively shimmering froth
    float shimmer = noise(vWorld.xy * 0.85 + vec2(uTime * 1.4, uTime * 2.1));
    col *= 0.92 + 0.16 * shimmer;
  } else if (mat == 4) {
    // Wet river boulders: subtle glossy sheen + chiseled bevel
    vec3 H = normalize(uSun + V);
    float spec = pow(max(dot(N, H), 0.0), 48.0) * 0.24;
    float fr = pow(1.0 - max(dot(N, V), 0.0), 4.0) * 0.12;
    col = col * (0.93 + 0.07 * bevel) + vec3(0.75, 0.86, 0.94) * (spec + fr);
  } else if (mat == 5) {
    // Conifer foliage / ferns: gentle organic micro-bevel
    col *= 0.95 + 0.05 * bevel;
  } else if (mat == 6) {
    // Glowing pale-blue #9dc7df forest wisps
    float pulse = 0.85 + 0.25 * sin(uTime * 2.6 + vWorld.x * 0.2 + vWorld.y * 0.2);
    col = vec3(0.62, 0.78, 0.88) * 1.25 * pulse;
  } else {
    // Matte stone, bark, moss, earth: crisp voxel micro-bevel
    col *= 0.92 + 0.08 * bevel;
  }

  // Subtle depth haze so distant trees recede softly in mountain mist
  float dist = length(uEyePos - vWorld);
  float haze = smoothstep(140.0, 460.0, dist) * 0.26;
  vec3 mistCol = vec3(0.11, 0.15, 0.19);
  col = mix(col, mistCol, haze);

  o = vec4(col, 1.0);
}
`;

// Secondary lightweight pass: subtle floating mist motes & #9dc7df fireflies
const PARTICLE_VS = `#version 300 es
precision highp float;

layout(location = 0) in vec4 aSeed; // xyz base pos, w phase

uniform mat4 uVP;
uniform float uTime;
uniform float uScale;

out float vAlpha;

void main() {
  float t = uTime * 0.45 + aSeed.w * 6.2831;
  vec3 pos = aSeed.xyz + vec3(
    sin(t * 0.8 + aSeed.w * 11.0) * 3.8,
    cos(t * 0.65 + aSeed.w * 7.0) * 3.8,
    sin(t * 1.15) * 2.4
  );
  gl_Position = uVP * vec4(pos, 1.0);
  gl_PointSize = clamp((135.0 / max(gl_Position.w, 1.0)) * uScale, 1.5, 6.0);
  vAlpha = 0.28 + 0.48 * (0.5 + 0.5 * sin(uTime * 1.9 + aSeed.w * 17.0));
}
`;

const PARTICLE_FS = `#version 300 es
precision highp float;

in float vAlpha;
out vec4 o;

void main() {
  vec2 c = gl_PointCoord - 0.5;
  float r = dot(c, c) * 4.0;
  if (r > 1.0) discard;
  float glow = pow(1.0 - r, 2.2);
  o = vec4(vec3(0.62, 0.78, 0.88) * glow, glow * vAlpha);
}
`;

function compileShader(
  gl: WebGL2RenderingContext,
  type: number,
  source: string,
): WebGLShader {
  const shader = gl.createShader(type);
  if (!shader) throw new Error("Failed to create shader");
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(shader);
    gl.deleteShader(shader);
    throw new Error(`Shader compile error: ${log}`);
  }
  return shader;
}

function linkProgram(
  gl: WebGL2RenderingContext,
  vsSrc: string,
  fsSrc: string,
): WebGLProgram {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vsSrc);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fsSrc);
  const prog = gl.createProgram();
  if (!prog) throw new Error("Failed to create program");
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(prog);
    gl.deleteProgram(prog);
    throw new Error(`Program link error: ${log}`);
  }
  return prog;
}

// Column-major 4x4 matrix math (no dependencies)
function mat4Perspective(
  fovyRad: number,
  aspect: number,
  near: number,
  far: number,
): Float32Array {
  const f = 1 / Math.tan(fovyRad / 2);
  const nf = 1 / (near - far);
  const out = new Float32Array(16);
  out[0] = f / aspect;
  out[5] = f;
  out[10] = (far + near) * nf;
  out[11] = -1;
  out[14] = 2 * far * near * nf;
  return out;
}

function mat4LookAt(
  eye: [number, number, number],
  target: [number, number, number],
  up: [number, number, number],
): Float32Array {
  let zx = eye[0] - target[0];
  let zy = eye[1] - target[1];
  let zz = eye[2] - target[2];
  let len = Math.hypot(zx, zy, zz) || 1;
  zx /= len;
  zy /= len;
  zz /= len;

  let xx = up[1] * zz - up[2] * zy;
  let xy = up[2] * zx - up[0] * zz;
  let xz = up[0] * zy - up[1] * zx;
  len = Math.hypot(xx, xy, xz) || 1;
  xx /= len;
  xy /= len;
  xz /= len;

  const yx = zy * xz - zz * xy;
  const yy = zz * xx - zx * xz;
  const yz = zx * xy - zy * xx;

  const out = new Float32Array(16);
  out[0] = xx;
  out[1] = yx;
  out[2] = zx;
  out[3] = 0;
  out[4] = xy;
  out[5] = yy;
  out[6] = zy;
  out[7] = 0;
  out[8] = xz;
  out[9] = yz;
  out[10] = zz;
  out[11] = 0;
  out[12] = -(xx * eye[0] + xy * eye[1] + xz * eye[2]);
  out[13] = -(yx * eye[0] + yy * eye[1] + yz * eye[2]);
  out[14] = -(zx * eye[0] + zy * eye[1] + zz * eye[2]);
  out[15] = 1;
  return out;
}

function mat4Multiply(a: Float32Array, b: Float32Array): Float32Array {
  const out = new Float32Array(16);
  for (let col = 0; col < 4; col++) {
    const b0 = b[col * 4];
    const b1 = b[col * 4 + 1];
    const b2 = b[col * 4 + 2];
    const b3 = b[col * 4 + 3];
    out[col * 4] = a[0] * b0 + a[4] * b1 + a[8] * b2 + a[12] * b3;
    out[col * 4 + 1] = a[1] * b0 + a[5] * b1 + a[9] * b2 + a[13] * b3;
    out[col * 4 + 2] = a[2] * b0 + a[6] * b1 + a[10] * b2 + a[14] * b3;
    out[col * 4 + 3] = a[3] * b0 + a[7] * b1 + a[11] * b2 + a[15] * b3;
  }
  return out;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

onPageLoad((signal) => {
  const root = document.querySelector<HTMLElement>("[data-voxel-diorama]");
  if (!root) return;

  const stage = root.querySelector<HTMLElement>("[data-voxel-stage]") ?? root;
  const canvas = stage.querySelector<HTMLCanvasElement>("[data-voxel-canvas]");
  const toggleModeBtn = stage.querySelector<HTMLButtonElement>(
    "[data-voxel-toggle-mode]",
  );
  const expandBtn = stage.querySelector<HTMLButtonElement>(
    "[data-voxel-expand]",
  );
  const resetBtn = stage.querySelector<HTMLButtonElement>("[data-voxel-reset]");
  const statsEl = stage.querySelector<HTMLElement>("[data-voxel-stats]");
  if (!canvas) return;

  const setVoxelState = (state: string): void => {
    root.dataset.voxelState = state;
    stage.dataset.voxelState = state;
  };

  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");

  let gl: WebGL2RenderingContext | null = null;
  let initialized = false;
  let loading = false;
  let failed = false;
  let photoMode = false;
  let isExpanded = false;
  let isVisible = false;
  let showStats = false;
  let rafId = 0;

  let sceneMeta: VoxelSceneMeta | null = null;
  let voxelProg: WebGLProgram | null = null;
  let voxelVao: WebGLVertexArrayObject | null = null;
  let voxelBuf: WebGLBuffer | null = null;
  let atlasTex: WebGLTexture | null = null;
  let particleProg: WebGLProgram | null = null;
  let particleVao: WebGLVertexArrayObject | null = null;
  let particleBuf: WebGLBuffer | null = null;
  const PARTICLE_COUNT = 38;

  // Uniform locations
  let uVP: WebGLUniformLocation | null = null;
  let uJitter: WebGLUniformLocation | null = null;
  let uAtlas: WebGLUniformLocation | null = null;
  let uTexW: WebGLUniformLocation | null = null;
  let uEyePos: WebGLUniformLocation | null = null;
  let uSun: WebGLUniformLocation | null = null;
  let uSkyZ: WebGLUniformLocation | null = null;
  let uSkyH: WebGLUniformLocation | null = null;
  let uTime: WebGLUniformLocation | null = null;

  let pVP: WebGLUniformLocation | null = null;
  let pTime: WebGLUniformLocation | null = null;
  let pScale: WebGLUniformLocation | null = null;

  // Camera state (spherical orbit around the floating island center)
  const DEFAULT_AZ = (-32 * Math.PI) / 180; // looking up the valley & front cliff waterfall
  const DEFAULT_EL = (26 * Math.PI) / 180;
  const DEFAULT_DIST = 265;
  const DEFAULT_TARGET: [number, number, number] = [80, 80, 44];

  let az = DEFAULT_AZ;
  let el = DEFAULT_EL;
  let dist = DEFAULT_DIST;
  const target: [number, number, number] = [...DEFAULT_TARGET];

  let targetAz = az;
  let targetEl = el;
  let targetDist = dist;
  let goalTarget: [number, number, number] = [...DEFAULT_TARGET];

  // Subtle cursor hover-lean (degrees)
  let hoverAz = 0;
  let hoverEl = 0;
  let smoothHoverAz = 0;
  let smoothHoverEl = 0;

  // Drag / pointer / keyboard state
  const activePointers = new Map<number, { x: number; y: number }>();
  let dragButton = -1;
  let lastPointerX = 0;
  let lastPointerY = 0;
  let lastPinchDist = 0;
  let hasInteracted = false;
  const keysDown = new Set<string>();

  const computeFitDistance = (): number => {
    const rect = canvas.getBoundingClientRect();
    const aspect = rect.width / Math.max(1, rect.height);
    // Pull back gracefully in portrait frames so the full floating island never clips horizontally
    const portraitBoost = aspect < 1 ? 1 / Math.max(0.68, aspect) : 1;
    return DEFAULT_DIST * portraitBoost * (isExpanded ? 0.88 : 1.02);
  };

  const resetCamera = (): void => {
    const c = sceneMeta?.center ?? DEFAULT_TARGET;
    targetAz = DEFAULT_AZ;
    targetEl = DEFAULT_EL;
    targetDist = computeFitDistance();
    goalTarget = [c[0], c[1], c[2]];
  };

  const setExpanded = (next: boolean): void => {
    if (isExpanded === next) return;
    isExpanded = next;
    root.classList.toggle("is-expanded", isExpanded);
    stage.classList.toggle("is-expanded", isExpanded);
    document.documentElement.classList.toggle("voxel-modal-open", isExpanded);

    if (isExpanded) {
      // Portal to <body> so fullscreen escapes section isolation, header z-index,
      // and keeps the <figure> untouched in the grid layout.
      if (stage !== root && stage.parentElement !== document.body) {
        document.body.appendChild(stage);
      }
      stage.setAttribute("role", "dialog");
      stage.setAttribute("aria-modal", "true");
      stage.setAttribute(
        "aria-label",
        canvas.getAttribute("aria-label") ?? "3D Voxel Diorama",
      );
    } else {
      if (stage !== root && stage.parentElement !== root) {
        root.appendChild(stage);
      }
      stage.removeAttribute("role");
      stage.removeAttribute("aria-modal");
      stage.removeAttribute("aria-label");
    }

    if (expandBtn) {
      expandBtn.setAttribute("aria-pressed", String(isExpanded));
      const labelExpand = expandBtn.dataset.labelExpand ?? "Expand";
      const labelClose = expandBtn.dataset.labelClose ?? "Close";
      expandBtn.setAttribute(
        "aria-label",
        isExpanded ? labelClose : labelExpand,
      );
      const textSpan =
        expandBtn.querySelector<HTMLElement>("[data-expand-text]");
      if (textSpan)
        textSpan.textContent = isExpanded ? labelClose : labelExpand;
    }

    resizeCanvas();
    if (isExpanded) {
      targetDist = clamp(computeFitDistance(), 110, 440);
      canvas.focus({ preventScroll: true });
    } else {
      keysDown.clear();
      showStats = false;
      if (statsEl) statsEl.hidden = true;
      targetDist = computeFitDistance();
      expandBtn?.focus({ preventScroll: true });
    }
    syncLoop();
  };

  const setPhotoMode = (next: boolean): void => {
    photoMode = next;
    root.classList.toggle("is-photo-mode", photoMode);
    stage.classList.toggle("is-photo-mode", photoMode);
    if (toggleModeBtn) {
      toggleModeBtn.setAttribute("aria-pressed", String(photoMode));
      const labelPhoto = toggleModeBtn.dataset.labelPhoto ?? "Photo";
      const labelVoxel = toggleModeBtn.dataset.labelVoxel ?? "3D";
      const textSpan =
        toggleModeBtn.querySelector<HTMLElement>("[data-mode-text]");
      if (textSpan) textSpan.textContent = photoMode ? labelVoxel : labelPhoto;
    }
    if (!photoMode && !initialized && !loading && !failed) {
      void initWebGL();
    }
    syncLoop();
  };

  const resizeCanvas = (): void => {
    if (!gl || !canvas) return;
    const rect = canvas.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.max(1, Math.round(rect.width * dpr));
    const h = Math.max(1, Math.round(rect.height * dpr));
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
      gl.viewport(0, 0, w, h);
    }
  };

  const initWebGL = async (): Promise<void> => {
    if (initialized || loading || failed || signal.aborted) return;
    loading = true;
    setVoxelState("loading");

    try {
      const context = canvas.getContext("webgl2", {
        alpha: true,
        antialias: true,
        depth: true,
        powerPreference: "high-performance",
      });
      if (!context) {
        throw new Error("WebGL2 unavailable");
      }
      gl = context;

      // Fetch metadata, binary quad buffer, and baked RGBA atlas in parallel
      const metaRes = await fetch("/voxel/forest-stream.json", {
        cache: "no-cache",
        signal,
      });
      if (!metaRes.ok) throw new Error("Failed to load voxel metadata");
      const meta = (await metaRes.json()) as VoxelSceneMeta;
      sceneMeta = meta;

      const cacheBust = `?v=${meta.faces}-${meta.quads}`;
      const [binRes, atlasRes] = await Promise.all([
        fetch(`${meta.model}${cacheBust}`, { signal }),
        fetch(`${meta.atlas}${cacheBust}`, { signal }),
      ]);
      if (!binRes.ok || !atlasRes.ok) {
        throw new Error("Failed to load voxel scene assets");
      }

      const [binBuf, atlasBlob] = await Promise.all([
        binRes.arrayBuffer(),
        atlasRes.blob(),
      ]);
      if (signal.aborted) return;

      const bitmap = await createImageBitmap(atlasBlob, {
        premultiplyAlpha: "none",
        colorSpaceConversion: "none",
      });
      if (signal.aborted) {
        bitmap.close();
        return;
      }

      // Build voxel shader program & instanced quad VAO
      voxelProg = linkProgram(gl, VOXEL_VS, VOXEL_FS);
      uVP = gl.getUniformLocation(voxelProg, "uVP");
      uJitter = gl.getUniformLocation(voxelProg, "uJitter");
      uAtlas = gl.getUniformLocation(voxelProg, "uAtlas");
      uTexW = gl.getUniformLocation(voxelProg, "uTexW");
      uEyePos = gl.getUniformLocation(voxelProg, "uEyePos");
      uSun = gl.getUniformLocation(voxelProg, "uSun");
      uSkyZ = gl.getUniformLocation(voxelProg, "uSkyZ");
      uSkyH = gl.getUniformLocation(voxelProg, "uSkyH");
      uTime = gl.getUniformLocation(voxelProg, "uTime");

      voxelVao = gl.createVertexArray();
      gl.bindVertexArray(voxelVao);
      voxelBuf = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, voxelBuf);
      gl.bufferData(gl.ARRAY_BUFFER, new Uint32Array(binBuf), gl.STATIC_DRAW);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribIPointer(0, 3, gl.UNSIGNED_INT, 12, 0);
      gl.vertexAttribDivisor(0, 1);
      gl.bindVertexArray(null);

      // Upload baked RGBA lighting + material atlas without premultiplication
      atlasTex = gl.createTexture();
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, atlasTex);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, 0);
      gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texImage2D(
        gl.TEXTURE_2D,
        0,
        gl.RGBA8,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
        bitmap,
      );
      bitmap.close();

      // Build floating mist / firefly particle pass
      particleProg = linkProgram(gl, PARTICLE_VS, PARTICLE_FS);
      pVP = gl.getUniformLocation(particleProg, "uVP");
      pTime = gl.getUniformLocation(particleProg, "uTime");
      pScale = gl.getUniformLocation(particleProg, "uScale");

      const seeds = new Float32Array(PARTICLE_COUNT * 4);
      for (let i = 0; i < PARTICLE_COUNT; i++) {
        // Deterministic spread over the stream valley
        const s1 = Math.sin(i * 12.9898 + 1.23) * 43758.5453;
        const s2 = Math.sin(i * 78.233 + 4.56) * 43758.5453;
        const s3 = Math.sin(i * 39.425 + 7.89) * 43758.5453;
        const r1 = s1 - Math.floor(s1);
        const r2 = s2 - Math.floor(s2);
        const r3 = s3 - Math.floor(s3);
        seeds[i * 4] = 36 + r1 * 88;
        seeds[i * 4 + 1] = 26 + r2 * 104;
        seeds[i * 4 + 2] = 36 + r3 * 48;
        seeds[i * 4 + 3] = i / PARTICLE_COUNT;
      }
      particleVao = gl.createVertexArray();
      gl.bindVertexArray(particleVao);
      particleBuf = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, particleBuf);
      gl.bufferData(gl.ARRAY_BUFFER, seeds, gl.STATIC_DRAW);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 16, 0);
      gl.bindVertexArray(null);

      // Static GL state (transparent clear so subtle CSS mist backdrop shines through)
      gl.enable(gl.DEPTH_TEST);
      gl.depthFunc(gl.LESS);
      gl.enable(gl.CULL_FACE);
      gl.cullFace(gl.BACK);
      gl.clearColor(0.0, 0.0, 0.0, 0.0);

      // Fit camera to current frame aspect ratio immediately without initial zoom snap
      const fitDist = computeFitDistance();
      const c = meta.center ?? DEFAULT_TARGET;
      dist = fitDist;
      targetDist = fitDist;
      target[0] = c[0];
      target[1] = c[1];
      target[2] = c[2];
      goalTarget = [c[0], c[1], c[2]];

      initialized = true;
      loading = false;
      setVoxelState("ready");
      resizeCanvas();
      syncLoop();
    } catch {
      failed = true;
      loading = false;
      setVoxelState("fallback");
    }
  };

  let lastFrameMs = 0;
  let elapsedSec = 0;
  let fpsAccum = 0;
  let fpsFrames = 0;
  let currentFps = 60;

  const renderFrame = (nowMs: number): void => {
    rafId = 0;
    if (signal.aborted || !gl || !sceneMeta || !initialized || photoMode)
      return;
    if (!isVisible && !isExpanded) return;

    const dt =
      lastFrameMs > 0 ? Math.min(0.05, (nowMs - lastFrameMs) / 1000) : 0.016;
    lastFrameMs = nowMs;

    if (!reducedMotion.matches) {
      elapsedSec += dt;
    }

    // FPS tracking for stats overlay
    fpsAccum += dt;
    fpsFrames++;
    if (fpsAccum >= 0.5) {
      currentFps = Math.round(fpsFrames / fpsAccum);
      fpsAccum = 0;
      fpsFrames = 0;
      if (showStats && statsEl) {
        statsEl.textContent = `${sceneMeta.nx}×${sceneMeta.ny}×${sceneMeta.nz} · ${sceneMeta.faces.toLocaleString()} faces · ${sceneMeta.quads.toLocaleString()} quads · ${currentFps} fps`;
      }
    }

    // Keyboard WASD/ZQSD panning in expanded mode (physical key codes support QWERTY & AZERTY)
    if (isExpanded && keysDown.size > 0) {
      const speed = dist * 0.42 * dt;
      const forwardX = -Math.sin(az);
      const forwardY = -Math.cos(az);
      const rightX = Math.cos(az);
      const rightY = -Math.sin(az);
      if (keysDown.has("KeyW") || keysDown.has("ArrowUp")) {
        goalTarget[0] += forwardX * speed;
        goalTarget[1] += forwardY * speed;
      }
      if (keysDown.has("KeyS") || keysDown.has("ArrowDown")) {
        goalTarget[0] -= forwardX * speed;
        goalTarget[1] -= forwardY * speed;
      }
      if (keysDown.has("KeyD") || keysDown.has("ArrowRight")) {
        goalTarget[0] += rightX * speed;
        goalTarget[1] += rightY * speed;
      }
      if (keysDown.has("KeyA") || keysDown.has("ArrowLeft")) {
        goalTarget[0] -= rightX * speed;
        goalTarget[1] -= rightY * speed;
      }
      if (keysDown.has("KeyE")) goalTarget[2] += speed * 0.7;
      if (keysDown.has("KeyQ")) goalTarget[2] -= speed * 0.7;
      goalTarget[0] = clamp(goalTarget[0], 16, sceneMeta.nx - 16);
      goalTarget[1] = clamp(goalTarget[1], 16, sceneMeta.ny - 16);
      goalTarget[2] = clamp(goalTarget[2], 10, sceneMeta.nz - 16);
    }

    // Gentle idle turntable drift before first drag (very subtle, atmospheric)
    const idleOffset =
      !hasInteracted && !reducedMotion.matches
        ? Math.sin(elapsedSec * 0.22) * 0.08
        : 0;

    // Smooth damped interpolation
    const damp = 1 - Math.exp(-9.5 * dt);
    az += (targetAz - az) * damp;
    el += (targetEl - el) * damp;
    dist += (targetDist - dist) * damp;
    target[0] += (goalTarget[0] - target[0]) * damp;
    target[1] += (goalTarget[1] - target[1]) * damp;
    target[2] += (goalTarget[2] - target[2]) * damp;

    const hoverDamp = 1 - Math.exp(-6.0 * dt);
    smoothHoverAz += (hoverAz - smoothHoverAz) * hoverDamp;
    smoothHoverEl += (hoverEl - smoothHoverEl) * hoverDamp;

    const effAz = az + smoothHoverAz + idleOffset;
    const effEl = clamp(el + smoothHoverEl, -0.4, 1.45);

    const cosEl = Math.cos(effEl);
    const eye: [number, number, number] = [
      target[0] + dist * cosEl * Math.sin(effAz),
      target[1] - dist * cosEl * Math.cos(effAz),
      target[2] + dist * Math.sin(effEl),
    ];

    resizeCanvas();
    const aspect = canvas.width / Math.max(1, canvas.height);
    const fov = isExpanded ? (34 * Math.PI) / 180 : (36 * Math.PI) / 180;
    const proj = mat4Perspective(fov, aspect, 2.0, 950.0);
    const view = mat4LookAt(eye, target, [0, 0, 1]);
    const vp = mat4Multiply(proj, view);

    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

    // 1. Voxel pass
    gl.useProgram(voxelProg);
    gl.bindVertexArray(voxelVao);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, atlasTex);
    gl.uniformMatrix4fv(uVP, false, vp);
    gl.uniform2f(uJitter, 0, 0);
    gl.uniform1i(uAtlas, 0);
    gl.uniform1i(uTexW, sceneMeta.texW);
    gl.uniform3f(uEyePos, eye[0], eye[1], eye[2]);
    gl.uniform3fv(uSun, sceneMeta.sun);
    gl.uniform3fv(uSkyZ, sceneMeta.skyZenith);
    gl.uniform3fv(uSkyH, sceneMeta.skyHorizon);
    gl.uniform1f(uTime, elapsedSec);

    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, sceneMeta.quads);

    // 2. Floating forest wisps / mist motes pass
    if (!reducedMotion.matches && particleProg && particleVao) {
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE);
      gl.depthMask(false);
      gl.useProgram(particleProg);
      gl.bindVertexArray(particleVao);
      gl.uniformMatrix4fv(pVP, false, vp);
      gl.uniform1f(pTime, elapsedSec);
      gl.uniform1f(pScale, Math.min(window.devicePixelRatio || 1, 2));
      gl.drawArrays(gl.POINTS, 0, PARTICLE_COUNT);
      gl.depthMask(true);
      gl.disable(gl.BLEND);
    }

    gl.bindVertexArray(null);

    if (!reducedMotion.matches || isExpanded) {
      rafId = requestAnimationFrame(renderFrame);
    }
  };

  const syncLoop = (): void => {
    const shouldRun = initialized && !photoMode && (isVisible || isExpanded);
    if (shouldRun && !rafId) {
      lastFrameMs = 0;
      rafId = requestAnimationFrame(renderFrame);
    } else if (!shouldRun && rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
  };

  // --- Pointer interactions ---
  canvas.addEventListener(
    "pointerdown",
    (e: PointerEvent) => {
      if (photoMode) return;
      canvas.setPointerCapture(e.pointerId);
      activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      hasInteracted = true;
      root.classList.add("has-interacted");
      stage.classList.add("has-interacted");

      if (activePointers.size === 1) {
        dragButton = e.button;
        lastPointerX = e.clientX;
        lastPointerY = e.clientY;
        canvas.classList.add("is-dragging");
      } else if (activePointers.size === 2) {
        const pts = [...activePointers.values()];
        lastPinchDist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
      }
      syncLoop();
    },
    { signal },
  );

  canvas.addEventListener(
    "pointermove",
    (e: PointerEvent) => {
      if (photoMode) return;

      // Update subtle hover-lean when not dragging
      if (activePointers.size === 0 && !reducedMotion.matches) {
        const rect = canvas.getBoundingClientRect();
        const nx = ((e.clientX - rect.left) / Math.max(1, rect.width)) * 2 - 1;
        const ny = ((e.clientY - rect.top) / Math.max(1, rect.height)) * 2 - 1;
        hoverAz = -nx * ((5.0 * Math.PI) / 180);
        hoverEl = ny * ((3.5 * Math.PI) / 180);
        return;
      }

      if (!activePointers.has(e.pointerId)) return;
      activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

      if (activePointers.size === 1) {
        const dx = e.clientX - lastPointerX;
        const dy = e.clientY - lastPointerY;
        lastPointerX = e.clientX;
        lastPointerY = e.clientY;

        if (dragButton === 2 || e.shiftKey) {
          // Right-drag or Shift+drag: pan target
          const panScale = dist * 0.0018;
          const rightX = Math.cos(az);
          const rightY = -Math.sin(az);
          goalTarget[0] = clamp(
            goalTarget[0] - rightX * dx * panScale,
            20,
            140,
          );
          goalTarget[1] = clamp(
            goalTarget[1] - rightY * dx * panScale,
            20,
            140,
          );
          goalTarget[2] = clamp(goalTarget[2] + dy * panScale, 12, 98);
        } else {
          // Left-drag: orbit
          targetAz -= dx * 0.0075;
          targetEl = clamp(targetEl + dy * 0.0065, -0.35, 1.42);
        }
      } else if (activePointers.size === 2) {
        const pts = [...activePointers.values()];
        const curDist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
        if (lastPinchDist > 0) {
          const ratio = lastPinchDist / Math.max(1, curDist);
          targetDist = clamp(targetDist * ratio, 100, 460);
        }
        lastPinchDist = curDist;
      }
      if (reducedMotion.matches) syncLoop();
    },
    { signal },
  );

  const releasePointer = (e: PointerEvent): void => {
    activePointers.delete(e.pointerId);
    if (activePointers.size === 0) {
      dragButton = -1;
      canvas.classList.remove("is-dragging");
    }
  };
  canvas.addEventListener("pointerup", releasePointer, { signal });
  canvas.addEventListener("pointercancel", releasePointer, { signal });
  canvas.addEventListener(
    "pointerleave",
    () => {
      hoverAz = 0;
      hoverEl = 0;
    },
    { signal },
  );

  canvas.addEventListener(
    "contextmenu",
    (e) => {
      if (isExpanded) e.preventDefault();
    },
    { signal },
  );

  // Wheel zoom: active in fullscreen mode (avoids hijacking page scroll inline)
  canvas.addEventListener(
    "wheel",
    (e: WheelEvent) => {
      if (!isExpanded || photoMode) return;
      e.preventDefault();
      hasInteracted = true;
      const factor = Math.exp(e.deltaY * 0.0012);
      targetDist = clamp(targetDist * factor, 95, 460);
      if (reducedMotion.matches) syncLoop();
    },
    { passive: false, signal },
  );

  // Double-click: fly in / reset view
  canvas.addEventListener(
    "dblclick",
    () => {
      if (photoMode) return;
      hasInteracted = true;
      if (targetDist < 190) {
        resetCamera();
      } else {
        targetDist = 155;
        goalTarget = [76, 54, 38];
      }
      if (reducedMotion.matches) syncLoop();
    },
    { signal },
  );

  // Keyboard shortcuts (Escape to exit fullscreen, R to reset, I for stats, WASD in fullscreen)
  window.addEventListener(
    "keydown",
    (e: KeyboardEvent) => {
      if (!isExpanded) return;
      const key = e.key.toLowerCase();
      if (key === "escape") {
        setExpanded(false);
        return;
      }
      if (key === "r") {
        resetCamera();
        return;
      }
      if (key === "i") {
        showStats = !showStats;
        if (statsEl) {
          statsEl.hidden = !showStats;
          if (showStats && sceneMeta) {
            statsEl.textContent = `${sceneMeta.nx}×${sceneMeta.ny}×${sceneMeta.nz} · ${sceneMeta.faces.toLocaleString()} faces · ${sceneMeta.quads.toLocaleString()} quads · ${currentFps} fps`;
          }
        }
        return;
      }
      if (
        [
          "KeyW",
          "KeyA",
          "KeyS",
          "KeyD",
          "KeyQ",
          "KeyE",
          "ArrowUp",
          "ArrowDown",
          "ArrowLeft",
          "ArrowRight",
        ].includes(e.code)
      ) {
        if (e.code.startsWith("Arrow")) e.preventDefault();
        keysDown.add(e.code);
        hasInteracted = true;
      }
    },
    { signal },
  );

  window.addEventListener(
    "keyup",
    (e: KeyboardEvent) => {
      keysDown.delete(e.code);
    },
    { signal },
  );

  // UI buttons
  toggleModeBtn?.addEventListener(
    "click",
    () => {
      if (isExpanded) setExpanded(false);
      setPhotoMode(!photoMode);
    },
    { signal },
  );

  expandBtn?.addEventListener(
    "click",
    () => {
      if (photoMode) setPhotoMode(false);
      setExpanded(!isExpanded);
    },
    { signal },
  );

  resetBtn?.addEventListener(
    "click",
    () => {
      resetCamera();
      if (reducedMotion.matches) syncLoop();
    },
    { signal },
  );

  // Lazy-load & pause when off-screen
  const observer =
    "IntersectionObserver" in window
      ? new IntersectionObserver(
          (entries) => {
            if (signal.aborted) return;
            for (const entry of entries) {
              isVisible = entry.isIntersecting;
              if (
                isVisible &&
                !initialized &&
                !loading &&
                !failed &&
                !photoMode
              ) {
                void initWebGL();
              }
              syncLoop();
            }
          },
          { rootMargin: "320px" },
        )
      : null;

  if (observer) {
    observer.observe(root);
  } else {
    isVisible = true;
    void initWebGL();
  }

  window.addEventListener("resize", resizeCanvas, { passive: true, signal });

  // Clean up GPU resources & modal state on Astro view transitions
  signal.addEventListener(
    "abort",
    () => {
      if (rafId) cancelAnimationFrame(rafId);
      rafId = 0;
      observer?.disconnect();
      document.documentElement.classList.remove("voxel-modal-open");
      if (stage !== root && stage.parentElement === document.body) {
        stage.remove();
      }
      if (gl) {
        if (voxelBuf) gl.deleteBuffer(voxelBuf);
        if (voxelVao) gl.deleteVertexArray(voxelVao);
        if (atlasTex) gl.deleteTexture(atlasTex);
        if (voxelProg) gl.deleteProgram(voxelProg);
        if (particleBuf) gl.deleteBuffer(particleBuf);
        if (particleVao) gl.deleteVertexArray(particleVao);
        if (particleProg) gl.deleteProgram(particleProg);
      }
    },
    { once: true },
  );
});

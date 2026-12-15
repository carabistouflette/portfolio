#!/usr/bin/env node
/**
 * Procedural high-detail alpine conifer forest stream floating-island voxel diorama
 * generator and raytraced light baker.
 *
 * Outputs:
 *   public/voxel/forest-stream.bin        — packed greedy-meshed quads (3 x uint32 / quad)
 *   public/voxel/forest-stream-atlas.png  — baked RGB lighting + (255 - matId) in alpha
 *   public/voxel/forest-stream.json       — scene metadata (dimensions, camera, lighting)
 */

import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

const NX = 160;
const NY = 160;
const NZ = 120;
const TOTAL = NX * NY * NZ;

// Material IDs stored in atlas alpha channel as (255 - mat)
const MAT_MATTE = 0; // granite, slate, soil, moss, bark
const MAT_WATER = 1; // animated rippling stream / pool
const MAT_FALLS = 2; // animated cascading waterfall / rapids
const MAT_FOAM = 3; // frothy whitewater
const MAT_WET_ROCK = 4; // wet glossy river boulders
const MAT_FOLIAGE = 5; // conifer needles / ferns
const MAT_GLOW = 6; // pale-blue #9dc7df forest wisps / butterflies

const solid = new Uint8Array(TOTAL);
const matGrid = new Uint8Array(TOTAL);
const rGrid = new Uint8Array(TOTAL);
const gGrid = new Uint8Array(TOTAL);
const bGrid = new Uint8Array(TOTAL);

function idx(x, y, z) {
  return x + y * NX + z * NX * NY;
}

function inBounds(x, y, z) {
  return x >= 0 && x < NX && y >= 0 && y < NY && z >= 0 && z < NZ;
}

function setVoxel(x, y, z, r, g, b, mat = MAT_MATTE) {
  x = Math.round(x);
  y = Math.round(y);
  z = Math.round(z);
  if (!inBounds(x, y, z)) return;
  const i = idx(x, y, z);
  solid[i] = 1;
  matGrid[i] = mat;
  rGrid[i] = Math.max(0, Math.min(255, Math.round(r)));
  gGrid[i] = Math.max(0, Math.min(255, Math.round(g)));
  bGrid[i] = Math.max(0, Math.min(255, Math.round(b)));
}

function isSolid(x, y, z) {
  if (!inBounds(x, y, z)) return false;
  return solid[idx(x, y, z)] === 1;
}

function isOpaqueForShadow(x, y, z) {
  if (!inBounds(x, y, z)) return false;
  const i = idx(x, y, z);
  if (solid[i] === 0) return false;
  return matGrid[i] !== MAT_GLOW;
}

// Deterministic PRNG (Mulberry32)
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hash2(x, y) {
  let n = Math.imul(x, 374761393) + Math.imul(y, 668265263);
  n = (n ^ (n >>> 13)) >>> 0;
  n = Math.imul(n, 1274126177) >>> 0;
  return ((n ^ (n >>> 16)) >>> 0) / 4294967296;
}

function hash3(x, y, z) {
  let n =
    Math.imul(x, 374761393) +
    Math.imul(y, 668265263) +
    Math.imul(z, 2147483647);
  n = (n ^ (n >>> 13)) >>> 0;
  n = Math.imul(n, 1274126177) >>> 0;
  return ((n ^ (n >>> 16)) >>> 0) / 4294967296;
}

function smoothstep(t) {
  return t * t * (3 - 2 * t);
}

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function lerp(a, b, t) {
  return a + (b - a) * t;
}

function noise2(x, y) {
  const xi = Math.floor(x);
  const yi = Math.floor(y);
  const xf = smoothstep(x - xi);
  const yf = smoothstep(y - yi);
  const v00 = hash2(xi, yi);
  const v10 = hash2(xi + 1, yi);
  const v01 = hash2(xi, yi + 1);
  const v11 = hash2(xi + 1, yi + 1);
  return lerp(lerp(v00, v10, xf), lerp(v01, v11, xf), yf);
}

function fbm2(x, y, octaves = 4) {
  let val = 0;
  let amp = 0.5;
  let freq = 1;
  let norm = 0;
  for (let i = 0; i < octaves; i++) {
    val += amp * noise2(x * freq, y * freq);
    norm += amp;
    amp *= 0.5;
    freq *= 2.04;
  }
  return val / norm;
}

function noise3(x, y, z) {
  const xi = Math.floor(x);
  const yi = Math.floor(y);
  const zi = Math.floor(z);
  const xf = smoothstep(x - xi);
  const yf = smoothstep(y - yi);
  const zf = smoothstep(z - zi);
  const c000 = hash3(xi, yi, zi);
  const c100 = hash3(xi + 1, yi, zi);
  const c010 = hash3(xi, yi + 1, zi);
  const c110 = hash3(xi + 1, yi + 1, zi);
  const c001 = hash3(xi, yi, zi + 1);
  const c101 = hash3(xi + 1, yi, zi + 1);
  const c011 = hash3(xi, yi + 1, zi + 1);
  const c111 = hash3(xi + 1, yi + 1, zi + 1);
  return lerp(
    lerp(lerp(c000, c100, xf), lerp(c010, c110, xf), yf),
    lerp(lerp(c001, c101, xf), lerp(c011, c111, xf), yf),
    zf,
  );
}

// Organic island boundary radius in XY: natural rocky mountain outcrop (no boxy cut edges!)
const CX = NX * 0.5;
const CY = NY * 0.5;
const ISLAND_BASE_R = 66;

function islandSignedDist(x, y) {
  const dx = x - CX;
  const dy = y - CY;
  const r = Math.hypot(dx, dy);
  const ang = Math.atan2(dy, dx);
  // Multi-harmonic organic rocky outline + fine craggy rock indentations
  const lobes =
    Math.sin(ang * 3 + 0.6) * 5.2 +
    Math.cos(ang * 5 - 1.1) * 3.4 +
    Math.sin(ang * 7 + 2.3) * 2.1;
  const crag = (fbm2(x * 0.055 + 7.2, y * 0.055 + 3.4, 3) - 0.5) * 14.0;
  const targetR = ISLAND_BASE_R + lobes + crag;
  // Positive inside the island, negative outside
  return targetR - r;
}

// Winding alpine stream centerline x(y) from upper back-right ridge down to front cliff lip
function streamCenterX(y) {
  const t = clamp((y - 16) / (NY - 32), 0, 1);
  return (
    CX -
    2 +
    Math.sin(t * Math.PI * 1.45 - 0.45) * 16 +
    Math.cos(t * Math.PI * 2.6) * 4.5 +
    (t - 0.5) * 12
  );
}

function streamHalfWidth(y) {
  const t = clamp((y - 16) / (NY - 32), 0, 1);
  const lowerPool = Math.exp(-Math.pow((t - 0.25) / 0.14, 2)) * 9.5;
  const midPool = Math.exp(-Math.pow((t - 0.68) / 0.11, 2)) * 4.5;
  return 7.5 + lowerPool + midPool + Math.sin(t * 14) * 1.2;
}

// Water height steps smoothly down two rocky cascades toward the front-left cliff waterfall
function waterSurfaceZ(y) {
  const t = clamp((y - 14) / (NY - 28), 0, 1);
  const drop1 = 1 / (1 + Math.exp(-(t - 0.74) * 30));
  const drop2 = 1 / (1 + Math.exp(-(t - 0.45) * 28));
  return 31 + drop2 * 7.5 + drop1 * 9.0 + t * 2.5;
}

console.log(
  `Generating ${NX}x${NY}x${NZ} organic floating alpine stream island...`,
);
const t0 = performance.now();
const rng = mulberry32(20260420);

const groundH = new Int16Array(NX * NY);
const bottomH = new Int16Array(NX * NY);
const waterH = new Int16Array(NX * NY);
const streamDistMap = new Float32Array(NX * NY);
const islandMask = new Uint8Array(NX * NY);

for (let y = 0; y < NY; y++) {
  const cx = streamCenterX(y);
  const hw = streamHalfWidth(y);
  const wz = waterSurfaceZ(y);

  for (let x = 0; x < NX; x++) {
    const cellIdx = x + y * NX;
    const edgeDist = islandSignedDist(x, y);
    if (edgeDist <= 0) {
      islandMask[cellIdx] = 0;
      groundH[cellIdx] = 0;
      bottomH[cellIdx] = NZ;
      waterH[cellIdx] = 0;
      streamDistMap[cellIdx] = 99;
      continue;
    }

    islandMask[cellIdx] = 1;
    const dx = x - cx;
    const normDist = Math.abs(dx) / hw;
    streamDistMap[cellIdx] = normDist;

    const backSlope = clamp((y - 20) / (NY - 40), 0, 1) * 15;
    const bankRise =
      Math.pow(clamp((normDist - 0.82) / 2.2, 0, 1.4), 1.32) * 22;
    const nLarge = fbm2(x * 0.028 + 11.3, y * 0.028 + 4.7, 4);
    const nFine = fbm2(x * 0.095 + 3.1, y * 0.095 + 8.9, 3);
    const rockyTerrace = Math.floor(nLarge * 6) * 0.7 + nLarge * 7.5;

    // Gentle rounded rocky cliff lip near the perimeter (no flat wall drop-off)
    const rimFactor = clamp(edgeDist / 11.0, 0, 1);
    const rimBevel = (1 - smoothstep(rimFactor)) * (5.5 + nFine * 3.5);

    let h;
    if (normDist < 1.0) {
      const bedDepth = (1 - normDist * normDist) * 4.8 + nFine * 1.6;
      h = wz - bedDepth;
    } else {
      const bankBlend = smoothstep(clamp((normDist - 1.0) / 0.45, 0, 1));
      const edgeH = wz - 0.5 + bankBlend * (2.2 + bankRise);
      h =
        edgeH +
        bankBlend * (backSlope * 0.58 + rockyTerrace + (nFine - 0.5) * 3.2) -
        rimBevel;
    }

    // Tapered craggy underside of the floating mountain island!
    // Deepest near the center (~z=6), curving organically upward toward the rocky rim (~z=top-3)
    const normFromEdge = clamp(edgeDist / (ISLAND_BASE_R * 0.92), 0, 1);
    const underNoise = fbm2(x * 0.065 + 41.2, y * 0.065 + 19.8, 4);
    const stalactiteNoise = fbm2(x * 0.14 + 5.5, y * 0.14 + 13.1, 3);
    const keelDepth =
      Math.pow(normFromEdge, 0.58) * 29 +
      (underNoise - 0.35) * 14 * Math.pow(normFromEdge, 0.4) +
      (stalactiteNoise > 0.64
        ? (stalactiteNoise - 0.64) * 22 * normFromEdge
        : 0);

    const ih = clamp(Math.round(h), 18, NZ - 54);
    const iwz = Math.round(wz);
    const bH = clamp(Math.round(ih - Math.max(3, keelDepth)), 4, ih - 2);

    groundH[cellIdx] = ih;
    bottomH[cellIdx] = bH;
    waterH[cellIdx] = iwz;

    // Fill sculpted rocky mountain crust from bH up to ih with overhangs/crevices on the rim
    for (let z = bH; z <= ih; z++) {
      const depth = ih - z;
      const n3 = noise3(x * 0.13, y * 0.13, z * 0.16);
      const nDetail = noise3(x * 0.28 + 12, y * 0.28 + 4, z * 0.28);

      // Carve organic horizontal rock fractures & stepped ledges around the outer cliff rim
      if (edgeDist < 10 && depth >= 2) {
        const overhangShift =
          Math.sin(z * 0.48 + nLarge * 6.0) * 1.9 + (n3 - 0.5) * 4.2;
        if (edgeDist + overhangShift < (depth / Math.max(1, ih - bH)) * 4.5) {
          continue;
        }
      }

      const strata =
        Math.sin(z * 0.38 + nLarge * 5.2 + nDetail * 1.1) * 0.5 + 0.5;

      if (depth >= 4) {
        // Weathered alpine granite & slate cliffs with warm lichen & mineral striations
        const base = 52 + strata * 24 + (n3 - 0.5) * 20;
        const lichen = edgeDist < 12 && nDetail > 0.72 && depth < 12;
        if (lichen) {
          // Pale sage-grey alpine lichen on cliff faces
          setVoxel(x, y, z, base * 0.92, base * 1.06, base * 0.88, MAT_MATTE);
        } else {
          setVoxel(x, y, z, base * 0.95, base * 0.99, base * 1.06, MAT_MATTE);
        }
      } else if (depth >= 1) {
        if (normDist < 1.25) {
          const pebble = 56 + (n3 - 0.5) * 26;
          setVoxel(
            x,
            y,
            z,
            pebble * 0.95,
            pebble * 0.99,
            pebble * 1.05,
            MAT_WET_ROCK,
          );
        } else if (edgeDist < 6 && nDetail > 0.48) {
          // Cascading moss draping over rocky lip edges
          const m = 0.85 + n3 * 0.35;
          setVoxel(x, y, z, 64 * m, 96 * m, 56 * m, MAT_MATTE);
        } else {
          const soil = 60 + (n3 - 0.5) * 20;
          setVoxel(x, y, z, soil * 1.08, soil * 0.9, soil * 0.74, MAT_MATTE);
        }
      } else {
        // Surface layer: wet pebbles along stream, mossy turf & pine duff on slopes
        if (z <= iwz + 1 && normDist < 1.32) {
          const wet = 54 + (n3 - 0.5) * 28;
          setVoxel(x, y, z, wet * 0.92, wet * 0.97, wet * 1.04, MAT_WET_ROCK);
        } else {
          const mossFactor = fbm2(x * 0.085 + 21, y * 0.085 + 9, 3);
          if (mossFactor > 0.38 || edgeDist < 8) {
            const shade = 0.86 + n3 * 0.34;
            setVoxel(x, y, z, 68 * shade, 98 * shade, 58 * shade, MAT_MATTE);
          } else {
            const shade = 0.84 + n3 * 0.36;
            setVoxel(x, y, z, 84 * shade, 82 * shade, 72 * shade, MAT_MATTE);
          }
        }
      }
    }

    // Fill water column inside stream channel (only where inside island!)
    if (normDist < 1.05 && ih < iwz && edgeDist > 1.5) {
      const slopeNext =
        y + 1 < NY ? waterSurfaceZ(y + 1) - waterSurfaceZ(y) : 0;
      const isCascade = slopeNext > 0.32;

      for (let z = ih + 1; z <= iwz; z++) {
        const depth = iwz - ih;
        const isSurface = z === iwz;
        const n3 = noise3(x * 0.22, y * 0.22, z * 0.22);

        if (isCascade) {
          if (n3 > 0.55) {
            setVoxel(x, y, z, 206, 222, 232, MAT_FOAM);
          } else {
            setVoxel(x, y, z, 126, 164, 182, MAT_FALLS);
          }
        } else if (isSurface) {
          const shallow = clamp(1 - depth / 5.2, 0, 1);
          const r = lerp(58, 94, shallow) + (n3 - 0.5) * 10;
          const g = lerp(98, 130, shallow) + (n3 - 0.5) * 10;
          const b = lerp(118, 144, shallow) + (n3 - 0.5) * 12;
          setVoxel(x, y, z, r, g, b, MAT_WATER);
        } else {
          setVoxel(x, y, z, 46, 78, 98, MAT_WATER);
        }
      }
    }
  }
}

// Natural waterfall spilling gracefully off the front cliff edge where the stream exits!
for (let y = 10; y < 38; y++) {
  const cx = streamCenterX(y);
  const hw = streamHalfWidth(y);
  const wz = Math.round(waterSurfaceZ(y));
  for (let x = Math.floor(cx - hw); x <= Math.ceil(cx + hw); x++) {
    if (!inBounds(x, y, wz)) continue;
    const edgeDist = islandSignedDist(x, y);
    // Right at the front cliff lip (edgeDist between -1.5 and 3.5)
    if (edgeDist > -1.5 && edgeDist <= 3.5 && y < 34) {
      const normDist = Math.abs(x - cx) / hw;
      if (normDist < 0.85) {
        const fallLen = Math.round(
          14 + (1 - normDist) * 10 + noise2(x * 0.4, y * 0.4) * 5,
        );
        for (let dz = 0; dz < fallLen; dz++) {
          const z = wz - dz;
          if (z < 6) break;
          const n = noise3(x * 0.35, y * 0.35, z * 0.25);
          // Taper waterfall into fine mist droplets at bottom
          if (dz > fallLen - 4 && n < 0.45) continue;
          if (dz === 0 || dz > fallLen - 5 || n > 0.65) {
            setVoxel(x, y, z, 206, 224, 234, MAT_FOAM);
          } else {
            setVoxel(x, y, z, 122, 166, 188, MAT_FALLS);
          }
        }
      }
    }
  }
}

// Organic rock outcrop / boulder sculptor
function placeBoulder(cx, cy, cz, rx, ry, rz, wet = false, mossCap = true) {
  const pad = 2;
  const x0 = Math.max(1, Math.floor(cx - rx - pad));
  const x1 = Math.min(NX - 2, Math.ceil(cx + rx + pad));
  const y0 = Math.max(1, Math.floor(cy - ry - pad));
  const y1 = Math.min(NY - 2, Math.ceil(cy + ry + pad));
  const z0 = Math.max(4, Math.floor(cz - rz - pad));
  const z1 = Math.min(NZ - 2, Math.ceil(cz + rz + pad));
  const seed = rng() * 100;

  for (let z = z0; z <= z1; z++) {
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const nx = (x - cx) / rx;
        const ny = (y - cy) / ry;
        const nz = (z - cz) / rz;
        const d = nx * nx + ny * ny + nz * nz;
        const n = noise3(x * 0.22 + seed, y * 0.22 + seed, z * 0.22);
        if (d + (n - 0.5) * 0.48 < 1.0) {
          const isTop = nz > 0.38 && n > 0.34;
          const wz = waterH[x + y * NX];
          const isWet = wet || (wz > 0 && z <= wz + 1);
          if (mossCap && isTop && !isWet) {
            const m = 0.85 + n * 0.35;
            setVoxel(x, y, z, 64 * m, 94 * m, 56 * m, MAT_MATTE);
          } else {
            const shade = (isWet ? 58 : 88) + (n - 0.5) * 32 + nz * 12;
            setVoxel(
              x,
              y,
              z,
              shade * 0.95,
              shade * 0.99,
              shade * 1.05,
              isWet ? MAT_WET_ROCK : MAT_MATTE,
            );
          }
        }
      }
    }
  }
}

// 1. Perimeter cliff boulders & overhanging mossy ledges all around the island edge!
//    This completely eliminates any artificial cut edge and adds craggy silhouette detail.
for (let k = 0; k < 64; k++) {
  const ang = (k / 64) * Math.PI * 2 + (rng() - 0.5) * 0.08;
  // Walk outward from center to find exact island rim along angle
  let rimX = CX;
  let rimY = CY;
  for (let r = 20; r < 80; r += 0.8) {
    const px = CX + Math.cos(ang) * r;
    const py = CY + Math.sin(ang) * r;
    if (islandSignedDist(px, py) <= 2.5) {
      rimX = px;
      rimY = py;
      break;
    }
  }
  const ix = clamp(Math.round(rimX), 4, NX - 5);
  const iy = clamp(Math.round(rimY), 4, NY - 5);
  if (!islandMask[ix + iy * NX]) continue;
  // Don't block the front waterfall exit
  if (streamDistMap[ix + iy * NX] < 1.15 && iy < 45) continue;

  const gh = groundH[ix + iy * NX];
  const rx = 3.0 + rng() * 4.2;
  const ry = 3.0 + rng() * 4.2;
  const rz = 2.6 + rng() * 3.8;
  placeBoulder(rimX, rimY, gh - rz * 0.15, rx, ry, rz, false, true);

  // Add subtle hanging mossy vines / tree roots draping over rocky edge ledges
  if (rng() > 0.45) {
    const vineLen = 4 + Math.floor(rng() * 8);
    const vx = Math.round(rimX + Math.cos(ang) * (rx * 0.55));
    const vy = Math.round(rimY + Math.sin(ang) * (ry * 0.55));
    const isRoot = rng() > 0.55;
    for (let dz = 0; dz < vineLen; dz++) {
      const z = gh - dz;
      const swayX = Math.round(Math.sin(dz * 0.6 + k) * 0.6);
      const swayY = Math.round(Math.cos(dz * 0.5 + k) * 0.6);
      if (isRoot) {
        setVoxel(vx + swayX, vy + swayY, z, 72, 56, 44, MAT_MATTE);
      } else {
        setVoxel(vx + swayX, vy + swayY, z, 56, 88, 50, MAT_FOLIAGE);
      }
    }
  }
}

// 2. Hero stream boulders & stepping stones
const streamBoulders = [
  { y: 34, offset: -6, rx: 5.5, ry: 4.8, rz: 4.0, moss: true },
  { y: 40, offset: 7, rx: 4.8, ry: 4.2, rz: 3.5, moss: true },
  { y: 48, offset: -2, rx: 3.8, ry: 3.4, rz: 2.8, moss: false },
  { y: 56, offset: -10, rx: 6.5, ry: 5.5, rz: 4.8, moss: true },
  { y: 62, offset: 6, rx: 5.2, ry: 4.6, rz: 4.0, moss: true },
  { y: 74, offset: -5, rx: 4.2, ry: 3.8, rz: 3.0, moss: false },
  { y: 84, offset: 9, rx: 6.4, ry: 5.4, rz: 4.8, moss: true },
  { y: 92, offset: -8, rx: 5.8, ry: 5.0, rz: 4.4, moss: true },
  { y: 106, offset: 4, rx: 5.2, ry: 4.5, rz: 3.8, moss: true },
  { y: 118, offset: -6, rx: 6.0, ry: 5.2, rz: 4.6, moss: true },
];

for (const b of streamBoulders) {
  const cx = clamp(streamCenterX(b.y) + b.offset, 12, NX - 12);
  const cy = b.y;
  const ix = Math.round(cx);
  const iy = Math.round(cy);
  if (!islandMask[ix + iy * NX]) continue;
  const gh = groundH[ix + iy * NX];
  placeBoulder(cx, cy, gh + b.rz * 0.35, b.rx, b.ry, b.rz, false, b.moss);
}

// 3. Scatter ~75 smaller alpine stones across banks & stream bed
for (let k = 0; k < 75; k++) {
  const rx = 16 + rng() * (NX - 32);
  const ry = 16 + rng() * (NY - 32);
  const ix = Math.round(rx);
  const iy = Math.round(ry);
  if (!islandMask[ix + iy * NX]) continue;
  const sd = streamDistMap[ix + iy * NX];
  const gh = groundH[ix + iy * NX];
  const size = sd < 1.2 ? 1.5 + rng() * 2.4 : 1.8 + rng() * 3.4;
  placeBoulder(
    rx,
    ry,
    gh + size * 0.2,
    size * (0.85 + rng() * 0.35),
    size * (0.85 + rng() * 0.35),
    size * (0.55 + rng() * 0.3),
    sd < 1.15,
    sd > 0.9,
  );
}

// 4. Whitewater foam around boulders and cascade plunge pools
for (let y = 16; y < NY - 16; y++) {
  const wz = Math.round(waterSurfaceZ(y));
  for (let x = 16; x < NX - 16; x++) {
    const i = idx(x, y, wz);
    if (solid[i] && matGrid[i] === MAT_WATER) {
      let touchesRock = false;
      let touchesFalls = false;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          if (dx === 0 && dy === 0) continue;
          const ni = idx(x + dx, y + dy, wz);
          if (solid[ni] && matGrid[ni] === MAT_WET_ROCK) touchesRock = true;
          if (solid[ni] && matGrid[ni] === MAT_FALLS) touchesFalls = true;
          const ui = idx(x + dx, y + dy, wz + 1);
          if (
            solid[ui] &&
            (matGrid[ui] === MAT_FALLS || matGrid[ui] === MAT_FOAM)
          ) {
            touchesFalls = true;
          }
        }
      }
      const n = noise2(x * 0.35, y * 0.35);
      if ((touchesFalls && n > 0.25) || (touchesRock && n > 0.56)) {
        setVoxel(x, y, wz, 204, 220, 232, MAT_FOAM);
      }
    }
  }
}

// 5. Fallen mossy pine log bridging across the left bank toward the stream
{
  const x0 = 40;
  const y0 = 72;
  const x1 = 68;
  const y1 = 62;
  const z0 = groundH[x0 + y0 * NX] + 2.5;
  const z1 = groundH[x1 + y1 * NX] + 1.5;
  const steps = 42;
  for (let s = 0; s <= steps; s++) {
    const t = s / steps;
    const lx = lerp(x0, x1, t);
    const ly = lerp(y0, y1, t);
    const lz = lerp(z0, z1, t) + Math.sin(t * Math.PI) * 1.4;
    const rad = lerp(2.5, 1.7, t);
    for (let dz = -3; dz <= 3; dz++) {
      for (let dy = -3; dy <= 3; dy++) {
        for (let dx = -3; dx <= 3; dx++) {
          if (dx * dx + dy * dy + dz * dz <= rad * rad) {
            const vx = Math.round(lx + dx);
            const vy = Math.round(ly + dy);
            const vz = Math.round(lz + dz);
            const n = noise3(vx * 0.3, vy * 0.3, vz * 0.3);
            if (dz >= 1 && n > 0.35) {
              setVoxel(
                vx,
                vy,
                vz,
                64 + n * 24,
                102 + n * 28,
                56 + n * 16,
                MAT_MATTE,
              );
            } else {
              const b = 60 + n * 26;
              setVoxel(vx, vy, vz, b * 1.15, b * 0.88, b * 0.68, MAT_MATTE);
            }
          }
        }
      }
    }
  }
}

// 6. Small hiker's stacked stone cairn near the front-left bank
{
  const cx = 48;
  const cy = 44;
  if (islandMask[cx + cy * NX]) {
    let curZ = groundH[cx + cy * NX] + 1;
    for (const r of [2.4, 1.9, 1.4, 0.95, 0.55]) {
      for (let dy = -3; dy <= 3; dy++) {
        for (let dx = -3; dx <= 3; dx++) {
          if (dx * dx + dy * dy <= r * r) {
            const s = 102 + rng() * 26;
            setVoxel(
              cx + dx,
              cy + dy,
              curZ,
              s * 0.96,
              s * 0.99,
              s * 1.04,
              MAT_MATTE,
            );
          }
        }
      }
      curZ++;
    }
  }
}

// 7. Detailed, lush alpine spruce / larch conifer tree generator
function placeConifer(tx, ty, height, baseRadius, leanX = 0, leanY = 0) {
  const ix = clamp(Math.round(tx), 8, NX - 9);
  const iy = clamp(Math.round(ty), 8, NY - 9);
  if (!islandMask[ix + iy * NX]) return;
  const baseZ = groundH[ix + iy * NX];
  const treeSeed = rng() * 1000;

  // Exposed surface roots gripping the rocky slope
  for (let r = 0; r < 5; r++) {
    const ang = (r / 5) * Math.PI * 2 + rng() * 0.5;
    const len = 3.5 + rng() * 3.0;
    for (let step = 0; step <= len * 2; step++) {
      const f = step / (len * 2);
      const rx = tx + Math.cos(ang) * f * len;
      const ry = ty + Math.sin(ang) * f * len;
      const rix = clamp(Math.round(rx), 2, NX - 3);
      const riy = clamp(Math.round(ry), 2, NY - 3);
      if (!islandMask[rix + riy * NX]) continue;
      const rz = lerp(baseZ + 2, groundH[rix + riy * NX], f);
      setVoxel(rx, ry, rz, 72, 56, 44, MAT_MATTE);
      setVoxel(rx, ry, rz - 1, 60, 48, 38, MAT_MATTE);
    }
  }

  // Tapered bark trunk
  for (let z = 0; z < height; z++) {
    const t = z / height;
    const cx = tx + leanX * t * t;
    const cy = ty + leanY * t * t;
    const rad = Math.max(0.6, lerp(2.0, 0.45, Math.pow(t, 0.72)));
    const rCeil = Math.ceil(rad);
    for (let dy = -rCeil; dy <= rCeil; dy++) {
      for (let dx = -rCeil; dx <= rCeil; dx++) {
        if (dx * dx + dy * dy <= rad * rad) {
          const n = hash3(Math.round(cx + dx), Math.round(cy + dy), baseZ + z);
          const bark = 54 + n * 24;
          setVoxel(
            cx + dx,
            cy + dy,
            baseZ + z,
            bark * 1.16,
            bark * 0.9,
            bark * 0.72,
            MAT_MATTE,
          );
        }
      }
    }
  }

  // Fuller, feathery tiered drooping spruce branch whorls
  const startZ = Math.floor(height * 0.16);
  const numTiers = Math.floor((height - startZ) / 2.6);

  for (let tier = 0; tier <= numTiers; tier++) {
    const tf = tier / Math.max(1, numTiers);
    const zPos = baseZ + startZ + tf * (height - startZ - 2);
    const trunkT = (zPos - baseZ) / height;
    const cx = tx + leanX * trunkT * trunkT;
    const cy = ty + leanY * trunkT * trunkT;

    const tierRadius =
      baseRadius * Math.pow(1 - tf, 0.85) * (0.88 + 0.2 * Math.sin(tier * 2.1));
    const numBranches = Math.max(5, Math.round(lerp(10, 5, tf)));
    const angleOffset = tier * 1.15 + treeSeed;

    for (let b = 0; b < numBranches; b++) {
      const ang =
        angleOffset + (b / numBranches) * Math.PI * 2 + (rng() - 0.5) * 0.3;
      const bLen = tierRadius * (0.82 + rng() * 0.3);
      const droop = lerp(3.2, 0.45, tf);

      const steps = Math.max(4, Math.ceil(bLen * 1.9));
      for (let s = 1; s <= steps; s++) {
        const f = s / steps;
        const bx = cx + Math.cos(ang) * f * bLen;
        const by = cy + Math.sin(ang) * f * bLen;
        const bz = zPos - Math.pow(f, 1.45) * droop + (1 - f) * 0.7;

        if (f < 0.55) {
          setVoxel(bx, by, bz, 62, 50, 40, MAT_MATTE);
        }

        const sprayR = lerp(2.2, 1.05, f) * lerp(1.15, 0.75, tf);
        const sCeil = Math.ceil(sprayR);
        for (let dz = -1; dz <= 1; dz++) {
          for (let dy = -sCeil; dy <= sCeil; dy++) {
            for (let dx = -sCeil; dx <= sCeil; dx++) {
              const d2 = dx * dx + dy * dy + dz * dz * 2.0;
              const n = hash3(
                Math.round(bx + dx),
                Math.round(by + dy),
                Math.round(bz + dz),
              );
              if (d2 <= sprayR * sprayR && n > 0.16) {
                const tip = clamp(f * 0.65 + tf * 0.35, 0, 1);
                const v = 0.86 + n * 0.3;
                const r = lerp(42, 74, tip) * v;
                const g = lerp(70, 106, tip) * v;
                const bl = lerp(52, 80, tip) * v;
                setVoxel(bx + dx, by + dy, bz + dz, r, g, bl, MAT_FOLIAGE);
              }
            }
          }
        }
      }
    }
  }

  // Pointed conifer spire tip
  const topX = tx + leanX;
  const topY = ty + leanY;
  for (let z = height - 4; z <= height + 2; z++) {
    setVoxel(topX, topY, baseZ + z, 64, 94, 70, MAT_FOLIAGE);
    if (z < height) {
      setVoxel(topX + 1, topY, baseZ + z, 56, 84, 62, MAT_FOLIAGE);
      setVoxel(topX - 1, topY, baseZ + z, 56, 84, 62, MAT_FOLIAGE);
      setVoxel(topX, topY + 1, baseZ + z, 56, 84, 62, MAT_FOLIAGE);
      setVoxel(topX, topY - 1, baseZ + z, 56, 84, 62, MAT_FOLIAGE);
    }
  }
}

// Conifers well inside the organic island silhouette, framing the alpine stream valley
const trees = [
  // Tall hero spruce on left mid-ridge
  { x: 40, y: 92, h: 52, r: 11.5, lx: 1.2, ly: -0.6 },
  // Left background conifer
  { x: 42, y: 120, h: 46, r: 10.5, lx: 0.7, ly: 0.4 },
  // Left foreground smaller spruce
  { x: 34, y: 56, h: 34, r: 8.2, lx: -0.4, ly: 0.7 },
  // Right dense conifer ridge
  { x: 116, y: 108, h: 54, r: 12.0, lx: -1.4, ly: -0.4 },
  { x: 122, y: 78, h: 48, r: 11.0, lx: -1.5, ly: 0.3 },
  { x: 112, y: 48, h: 40, r: 9.5, lx: -0.8, ly: 0.6 },
  // Back valley ridge saplings
  { x: 64, y: 128, h: 36, r: 8.2, lx: 0.5, ly: -0.5 },
  { x: 96, y: 126, h: 42, r: 9.2, lx: -0.7, ly: -0.5 },
  { x: 96, y: 62, h: 24, r: 6.2, lx: -0.4, ly: 0.3 },
];

for (const tr of trees) {
  placeConifer(tr.x, tr.y, tr.h, tr.r, tr.lx, tr.ly);
}

// 8. Alpine ferns, mossy shrubs, and grass tufts
for (let k = 0; k < 260; k++) {
  const fx = Math.floor(14 + rng() * (NX - 28));
  const fy = Math.floor(14 + rng() * (NY - 28));
  if (!islandMask[fx + fy * NX]) continue;
  const sd = streamDistMap[fx + fy * NX];
  if (sd < 1.15) continue;
  const fz = groundH[fx + fy * NX] + 1;
  if (isSolid(fx, fy, fz)) continue;
  const fernH = 1 + Math.floor(rng() * 3);
  const fronds = 3 + Math.floor(rng() * 3);
  for (let fr = 0; fr < fronds; fr++) {
    const ang = (fr / fronds) * Math.PI * 2 + rng() * 0.7;
    for (let s = 0; s <= fernH; s++) {
      const gx = Math.round(fx + Math.cos(ang) * s * 0.8);
      const gy = Math.round(fy + Math.sin(ang) * s * 0.8);
      const gz = fz + Math.min(s, 2);
      setVoxel(
        gx,
        gy,
        gz,
        62 + rng() * 24,
        102 + rng() * 32,
        54 + rng() * 20,
        MAT_FOLIAGE,
      );
    }
  }
}

// 9. Pale-blue #9dc7df glowing forest butterflies / wisps hovering above the stream
const wispAnchors = [
  { x: 74, y: 42, dz: 6 },
  { x: 84, y: 60, dz: 9 },
  { x: 66, y: 80, dz: 11 },
  { x: 90, y: 96, dz: 7 },
  { x: 58, y: 54, dz: 8 },
];
for (const w of wispAnchors) {
  const wz = (waterH[w.x + w.y * NX] || 36) + w.dz;
  setVoxel(w.x, w.y, wz, 174, 218, 242, MAT_GLOW);
  setVoxel(w.x - 1, w.y, wz + 1, 152, 204, 232, MAT_GLOW);
  setVoxel(w.x + 1, w.y, wz + 1, 152, 204, 232, MAT_GLOW);
}

console.log(
  `  Voxel island sculpted in ${((performance.now() - t0) / 1000).toFixed(2)}s. Baking greedy mesh + raytraced lighting...`,
);

// --- Greedy Meshing across all 6 face orientations ---
//   0: +X (u=y, v=z)   1: -X (u=y, v=z)
//   2: +Y (u=x, v=z)   3: -Y (u=x, v=z)
//   4: +Z (u=x, v=y)   5: -Z (u=x, v=y)
const DIRS = [
  { ori: 0, dx: 1, dy: 0, dz: 0, uMax: NY, vMax: NZ, pMax: NX },
  { ori: 1, dx: -1, dy: 0, dz: 0, uMax: NY, vMax: NZ, pMax: NX },
  { ori: 2, dx: 0, dy: 1, dz: 0, uMax: NX, vMax: NZ, pMax: NY },
  { ori: 3, dx: 0, dy: -1, dz: 0, uMax: NX, vMax: NZ, pMax: NY },
  { ori: 4, dx: 0, dy: 0, dz: 1, uMax: NX, vMax: NY, pMax: NZ },
  { ori: 5, dx: 0, dy: 0, dz: -1, uMax: NX, vMax: NY, pMax: NZ },
];

function norm3(x, y, z) {
  const l = Math.hypot(x, y, z) || 1;
  return [x / l, y / l, z / l];
}
// Warm alpine sunlight angling from upper front-left so the hero view has dramatic relief & crisp highlights
const SUN = norm3(-0.42, -0.36, 0.83);

function traceRay(ox, oy, oz, dx, dy, dz, maxDist) {
  let x = Math.floor(ox);
  let y = Math.floor(oy);
  let z = Math.floor(oz);

  const stepX = dx >= 0 ? 1 : -1;
  const stepY = dy >= 0 ? 1 : -1;
  const stepZ = dz >= 0 ? 1 : -1;

  const tDeltaX = dx !== 0 ? Math.abs(1 / dx) : 1e9;
  const tDeltaY = dy !== 0 ? Math.abs(1 / dy) : 1e9;
  const tDeltaZ = dz !== 0 ? Math.abs(1 / dz) : 1e9;

  let tMaxX = dx !== 0 ? (dx > 0 ? x + 1 - ox : ox - x) * tDeltaX : 1e9;
  let tMaxY = dy !== 0 ? (dy > 0 ? y + 1 - oy : oy - y) * tDeltaY : 1e9;
  let tMaxZ = dz !== 0 ? (dz > 0 ? z + 1 - oz : oz - z) * tDeltaZ : 1e9;

  let dist = 0;
  while (dist < maxDist) {
    if (tMaxX < tMaxY) {
      if (tMaxX < tMaxZ) {
        x += stepX;
        dist = tMaxX;
        tMaxX += tDeltaX;
      } else {
        z += stepZ;
        dist = tMaxZ;
        tMaxZ += tDeltaZ;
      }
    } else if (tMaxY < tMaxZ) {
      y += stepY;
      dist = tMaxY;
      tMaxY += tDeltaY;
    } else {
      z += stepZ;
      dist = tMaxZ;
      tMaxZ += tDeltaZ;
    }

    if (x < 0 || x >= NX || y < 0 || y >= NY || z < 0 || z >= NZ) {
      return 0;
    }
    if (isOpaqueForShadow(x, y, z)) {
      return 1;
    }
  }
  return 0;
}

const AO_SAMPLES = DIRS.map((d) => {
  const samples = [];
  const nx = d.dx;
  const ny = d.dy;
  const nz = d.dz;
  let t1x, t1y, t1z;
  if (Math.abs(nz) < 0.9) {
    [t1x, t1y, t1z] = norm3(-ny, nx, 0);
  } else {
    [t1x, t1y, t1z] = [1, 0, 0];
  }
  const t2x = ny * t1z - nz * t1y;
  const t2y = nz * t1x - nx * t1z;
  const t2z = nx * t1y - ny * t1x;

  const N = 10;
  for (let i = 0; i < N; i++) {
    const r = Math.sqrt((i + 0.5) / N);
    const phi = i * 2.399963229728653;
    const lx = r * Math.cos(phi);
    const ly = r * Math.sin(phi);
    const lz = Math.sqrt(Math.max(0.04, 1 - r * r));
    samples.push([
      t1x * lx + t2x * ly + nx * lz,
      t1y * lx + t2y * ly + ny * lz,
      t1z * lx + t2z * ly + nz * lz,
    ]);
  }
  return samples;
});

const SUN_RAYS = [
  SUN,
  norm3(SUN[0] + 0.04, SUN[1] - 0.03, SUN[2] + 0.02),
  norm3(SUN[0] - 0.03, SUN[1] + 0.04, SUN[2] - 0.02),
];

function bakeFaceColor(vx, vy, vz, ori) {
  const i = idx(vx, vy, vz);
  const mat = matGrid[i];
  const baseR = rGrid[i] / 255;
  const baseG = gGrid[i] / 255;
  const baseB = bGrid[i] / 255;

  if (mat === MAT_GLOW) {
    return [
      Math.min(255, Math.round(rGrid[i] * 1.15)),
      Math.min(255, Math.round(gGrid[i] * 1.15)),
      Math.min(255, Math.round(bGrid[i] * 1.15)),
      mat,
    ];
  }

  const d = DIRS[ori];
  const ox = vx + 0.5 + d.dx * 0.52;
  const oy = vy + 0.5 + d.dy * 0.52;
  const oz = vz + 0.5 + d.dz * 0.52;

  const ndotl = Math.max(0, d.dx * SUN[0] + d.dy * SUN[1] + d.dz * SUN[2]);
  let sunVis = 0;
  if (ndotl > 0.001) {
    let hit = 0;
    for (let s = 0; s < SUN_RAYS.length; s++) {
      const sr = SUN_RAYS[s];
      hit += traceRay(ox, oy, oz, sr[0], sr[1], sr[2], 105);
    }
    sunVis = 1 - hit / SUN_RAYS.length;
  }

  const aoDirs = AO_SAMPLES[ori];
  let occ = 0;
  for (let s = 0; s < aoDirs.length; s++) {
    const ad = aoDirs[s];
    occ += traceRay(ox, oy, oz, ad[0], ad[1], ad[2], 14);
  }
  const ao = 1 - (occ / aoDirs.length) * 0.68;

  // Cool pale-blue sky dome + soft cool underside bounce so rocky undersides stay readable
  const skyFactor = d.dz * 0.5 + 0.5;
  const ambR = lerp(0.24, 0.46, skyFactor) * ao;
  const ambG = lerp(0.28, 0.54, skyFactor) * ao;
  const ambB = lerp(0.35, 0.64, skyFactor) * ao;

  const sunAmt = ndotl * sunVis * 0.94;
  let r = baseR * (ambR + sunAmt * 1.12);
  let g = baseG * (ambG + sunAmt * 1.07);
  let b = baseB * (ambB + sunAmt * 0.98);

  if (mat === MAT_FOLIAGE && sunVis > 0.2) {
    r += 0.028 * sunVis;
    g += 0.062 * sunVis;
    b += 0.032 * sunVis;
  }

  // Gentle misty mountain air depth tint toward back & upper treetops
  const mist = clamp(
    ((vy / NY) * 0.48 + (vz / NZ) * 0.34 - 0.18) * 0.2,
    0,
    0.16,
  );
  r = lerp(r, 0.62, mist);
  g = lerp(g, 0.7, mist);
  b = lerp(b, 0.76, mist);

  r = Math.pow(clamp(r * 1.22, 0, 1), 0.9);
  g = Math.pow(clamp(g * 1.22, 0, 1), 0.9);
  b = Math.pow(clamp(b * 1.22, 0, 1), 0.9);

  return [Math.round(r * 255), Math.round(g * 255), Math.round(b * 255), mat];
}

const quads = [];
const texelBytes = [];
let totalFaces = 0;

for (const dir of DIRS) {
  const { ori, dx, dy, dz, uMax, vMax, pMax } = dir;
  const mask = new Uint8Array(uMax * vMax);

  for (let p = 0; p < pMax; p++) {
    mask.fill(0);
    let anyVisible = false;
    for (let v = 0; v < vMax; v++) {
      for (let u = 0; u < uMax; u++) {
        let x, y, z;
        if (ori <= 1) {
          x = p;
          y = u;
          z = v;
        } else if (ori <= 3) {
          x = u;
          y = p;
          z = v;
        } else {
          x = u;
          y = v;
          z = p;
        }
        if (!isSolid(x, y, z)) continue;
        if (isSolid(x + dx, y + dy, z + dz)) continue;
        mask[u + v * uMax] = 1;
        anyVisible = true;
      }
    }
    if (!anyVisible) continue;

    const planeCoord = ori % 2 === 0 ? p + 1 : p;

    for (let v = 0; v < vMax; v++) {
      for (let u = 0; u < uMax; u++) {
        if (!mask[u + v * uMax]) continue;

        let w = 1;
        while (u + w < uMax && mask[u + w + v * uMax] && w < 255) {
          w++;
        }

        let h = 1;
        outer: while (v + h < vMax && h < 255) {
          for (let du = 0; du < w; du++) {
            if (!mask[u + du + (v + h) * uMax]) break outer;
          }
          h++;
        }

        const texStart = texelBytes.length / 4;
        for (let dv = 0; dv < h; dv++) {
          for (let du = 0; du < w; du++) {
            mask[u + du + (v + dv) * uMax] = 0;
            let x, y, z;
            if (ori <= 1) {
              x = p;
              y = u + du;
              z = v + dv;
            } else if (ori <= 3) {
              x = u + du;
              y = p;
              z = v + dv;
            } else {
              x = u + du;
              y = v + dv;
              z = p;
            }
            const [r, g, b, m] = bakeFaceColor(x, y, z, ori);
            texelBytes.push(r, g, b, 255 - m);
          }
        }
        totalFaces += w * h;

        const q0 =
          (u & 255) |
          ((v & 255) << 8) |
          ((planeCoord & 255) << 16) |
          ((ori & 7) << 24);
        const q1 = ((w - 1) & 255) | (((h - 1) & 255) << 8);
        const q2 = texStart >>> 0;
        quads.push(q0 >>> 0, q1 >>> 0, q2 >>> 0);
      }
    }
  }
}

const quadCount = quads.length / 3;
const texelCount = texelBytes.length / 4;
const texW = 1024;
const texH = Math.ceil(texelCount / texW);

console.log(
  `  Baked ${totalFaces.toLocaleString()} faces -> ${quadCount.toLocaleString()} greedy quads (${texW}x${texH} atlas) in ${((performance.now() - t0) / 1000).toFixed(2)}s`,
);

function encodePNG(width, height, rgba) {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    crcTable[n] = c >>> 0;
  }
  function crc32(buf) {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) {
      c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
  }
  function chunk(type, data) {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const typeBuf = Buffer.from(type, "ascii");
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
    return Buffer.concat([len, typeBuf, data, crcBuf]);
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const rowOff = y * (stride + 1);
    raw[rowOff] = 1;
    const srcOff = y * stride;
    for (let x = 0; x < stride; x++) {
      const cur = rgba[srcOff + x] ?? 0;
      const left = x >= 4 ? (rgba[srcOff + x - 4] ?? 0) : 0;
      raw[rowOff + 1 + x] = (cur - left) & 0xff;
    }
  }

  const compressed = zlib.deflateSync(raw, { level: 9 });
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    sig,
    chunk("IHDR", ihdr),
    chunk("IDAT", compressed),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

const outDir = path.resolve("public/voxel");
fs.mkdirSync(outDir, { recursive: true });

const quadArray = new Uint32Array(quads);
const binPath = path.join(outDir, "forest-stream.bin");
fs.writeFileSync(binPath, Buffer.from(quadArray.buffer));

const paddedRgba = new Uint8Array(texW * texH * 4);
paddedRgba.set(texelBytes);
const pngPath = path.join(outDir, "forest-stream-atlas.png");
const pngBuf = encodePNG(texW, texH, paddedRgba);
fs.writeFileSync(pngPath, pngBuf);

const meta = {
  nx: NX,
  ny: NY,
  nz: NZ,
  quads: quadCount,
  faces: totalFaces,
  texW,
  texH,
  sun: SUN,
  skyZenith: [0.16, 0.26, 0.38],
  skyHorizon: [0.54, 0.62, 0.68],
  center: [CX, CY, 44],
  model: "/voxel/forest-stream.bin",
  atlas: "/voxel/forest-stream-atlas.png",
};
const jsonPath = path.join(outDir, "forest-stream.json");
fs.writeFileSync(jsonPath, JSON.stringify(meta, null, 2) + "\n");

console.log(
  `Wrote:\n  ${binPath} (${(quadArray.byteLength / 1024).toFixed(1)} KB)\n  ${pngPath} (${(pngBuf.byteLength / 1024).toFixed(1)} KB)\n  ${jsonPath}`,
);

// ============================================================
// dxf-facade.js — orientation + façade-view math for DXF export
// ============================================================
// Pure functions, no THREE. Horizontal vectors are {x, z}; 3D are {x, y, z}.
// World is y-up. Plan drawing 2D = (worldX, -worldZ); façade 2D = (P·right, y).
// ============================================================

// 8-point compass, clockwise from North (angle measured North → East, deg).
export const FACADE_DIRS = [
  { key: "N", label: "N", alphaDeg: 0 },
  { key: "NE", label: "NE", alphaDeg: 45 },
  { key: "E", label: "E", alphaDeg: 90 },
  { key: "SE", label: "SE", alphaDeg: 135 },
  { key: "S", label: "S", alphaDeg: 180 },
  { key: "SW", label: "SW", alphaDeg: 225 },
  { key: "W", label: "W", alphaDeg: 270 },
  { key: "NW", label: "NW", alphaDeg: 315 },
];

export const DEFAULT_NORTH = { x: 0, z: -1 };   // world -Z

export function normalizeNorth(v) {
  if (!v) return { ...DEFAULT_NORTH };
  const x = Number(v.x) || 0, z = Number(v.z) || 0;
  const len = Math.hypot(x, z);
  if (len < 1e-9) return { ...DEFAULT_NORTH };
  return { x: x / len, z: z / len };
}

// East = cross(N, up), up = (0,1,0) → (-Nz, 0, Nx); horizontal {x, z}.
function east(n) { return { x: -n.z, z: n.x }; }

// Outward façade normal at compass angle alpha: D = N·cos a + E·sin a.
export function facadeOutward(north, alphaDeg) {
  const N = normalizeNorth(north), E = east(normalizeNorth(north));
  const a = (alphaDeg * Math.PI) / 180, c = Math.cos(a), s = Math.sin(a);
  return { x: N.x * c + E.x * s, z: N.z * c + E.z * s };
}

// Elevation view direction = look INTO the façade (opposite the outward normal).
export function facadeViewDir(north, alphaDeg) {
  const o = facadeOutward(north, alphaDeg);
  return { x: -o.x, y: 0, z: -o.z };
}

// Façade basis. right = normalize(cross(up, dir)); to2D(x,y,z) → [P·right, y].
// MIRROR CAVEAT: if an elevation renders left-right reversed, negate `right`.
export function buildFacadeBasis(dir) {
  const up = { x: 0, y: 1, z: 0 };
  let rx = up.y * dir.z - up.z * dir.y;
  let ry = up.z * dir.x - up.x * dir.z;
  let rz = up.x * dir.y - up.y * dir.x;
  const rl = Math.hypot(rx, ry, rz) || 1;
  const right = { x: rx / rl, y: ry / rl, z: rz / rl };
  const to2D = (x, y, z) => [x * right.x + y * right.y + z * right.z, y];
  return { right, up, dir, to2D };
}

// Plan rotation (deg, CCW in drawing space).
//   "north-up": rotate North to point up (+drawing-Y = 90°). φ = atan2(-Nz, Nx).
export function planRotationDeg(north, mode) {
  if (mode !== "north-up") return 0;
  const N = normalizeNorth(north);
  const phi = (Math.atan2(-N.z, N.x) * 180) / Math.PI;
  return 90 - phi;
}

// Depth window along the view dir. 3a returns null (±∞). 3b can clamp to e.g.
// 1000 m; near/far cull whole-AABB along the projection axis in the engine.
export function facadeNearFar(/* modelBox, dir, maxDepthM = 1000 */) {
  return null;
}

// ============================================================
// Self-test — _testFacade()
// ============================================================
export function _testFacade() {
  let pass = 0, fail = 0;
  const ok = (c, l) => {
    c ? (pass++, console.log(`[facade] ${l}: PASS`))
      : (fail++, console.log(`[facade] ${l}: FAIL`));
  };
  const ae = (a, b) => Math.abs(a - b) < 1e-6;

  // 1. default north
  { const n = normalizeNorth(null); ok(ae(n.x, 0) && ae(n.z, -1), "default north -Z"); }
  // 2. north elevation looks +Z
  { const d = facadeViewDir(DEFAULT_NORTH, 0); ok(ae(d.x, 0) && ae(d.z, 1), "N elev view +Z"); }
  // 3. east outward is +X
  { const o = facadeOutward(DEFAULT_NORTH, 90); ok(ae(o.x, 1) && ae(o.z, 0), "E outward +X"); }
  // 4. basis to2D for north: u=x, v=y
  {
    const b = buildFacadeBasis(facadeViewDir(DEFAULT_NORTH, 0));
    const p = b.to2D(5, 2, 7); ok(ae(p[0], 5) && ae(p[1], 2), "N basis to2D = (x,y)");
  }
  // 5. plan rotation defaults to 0
  {
    ok(planRotationDeg(DEFAULT_NORTH, "north-up") === 0, "default north-up = 0");
    ok(planRotationDeg(DEFAULT_NORTH, "original") === 0, "original = 0");
  }
  // 6. north = +X → north-up rotates 90
  { ok(ae(planRotationDeg({ x: 1, z: 0 }, "north-up"), 90), "north +X → 90"); }

  console.log(`[facade] ${pass}/${pass + fail} tests passed`);
  return { pass, fail };
}

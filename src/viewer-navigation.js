// AEC navigation conventions. IFC (x, y, z) maps to scene (x, z, -y).
// Keep the engine Y-up; labels, colors and endpoint signs expose IFC Z-up.
export function aecGizmoOptions() {
  const red = 0xff3653, green = 0x8adb00, blue = 0x2c8fff;
  const positive = (label, color) => ({
    label, color, line: true, scale: 0.7, hover: { scale: 0.7 },
  });
  const negative = (label, color) => ({
    label, color, line: false, scale: 0.45, hover: { scale: 0.5 },
  });
  return {
    type: "sphere",
    x: positive("X", red),
    nx: negative("-X", red),
    y: positive("Z", blue),
    ny: negative("-Z", blue),
    z: negative("-Y", green),
    nz: positive("Y", green),
  };
}

// Capture permission per model, instead of consulting a mutable queue flag
// after async work. Frame only the first usable box, never a later refinement.
export function createLoadCameraFramer({ enabled, isCurrent, fit }) {
  let framed = false;
  return (box) => {
    if (!enabled || framed || !isCurrent() || !box || box.isEmpty()) return false;
    const { min, max } = box;
    if (![min.x, min.y, min.z, max.x, max.y, max.z].every(Number.isFinite)) return false;
    if (min.x === max.x && min.y === max.y && min.z === max.z) return false;
    framed = true;
    fit(box);
    return true;
  };
}

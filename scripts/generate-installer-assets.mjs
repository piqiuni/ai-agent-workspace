#!/usr/bin/env node
/**
 * Zero-dependency 24-bit Windows BMP generator for Sovrel NSIS & WiX installers.
 *
 * Generates:
 *   - src-tauri/icons/nsis-header.bmp  (150x57)
 *   - src-tauri/icons/nsis-sidebar.bmp (164x314)
 *   - src-tauri/icons/wix-banner.bmp   (493x58)
 *   - src-tauri/icons/wix-dialog.bmp   (493x312)
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(fileURLToPath(import.meta.url), "..", "..");
const ICONS_DIR = path.join(REPO_ROOT, "src-tauri", "icons");

const COLORS = {
  bgDeep: [16, 17, 20],       // #101114
  bgSlate: [20, 24, 34],      // #141822
  bgSteel: [22, 34, 46],      // #16222e
  cobalt: [75, 155, 240],     // #4b9bf0
  cyan: [76, 212, 240],       // #4cd4f0
  ice: [188, 236, 250],       // #bcebfa
  white: [237, 237, 239],     // #ededef
  muted: [142, 154, 172],     // #8e9aac
  ok: [127, 189, 138],        // #7fbd8a
  warn: [216, 178, 106],      // #d8b26a
  lightTop: [248, 250, 252],  // #f8fafc
  lightBot: [238, 242, 247],  // #eef2f7
  lightGrid: [224, 232, 242], // #e0e8f2
};

// Crisp 5x7 uppercase pixel glyphs for SOVREL branding
const GLYPHS = {
  S: ["01110", "10001", "10000", "01110", "00001", "10001", "01110"],
  O: ["01110", "10001", "10001", "10001", "10001", "10001", "01110"],
  V: ["10001", "10001", "10001", "10001", "10001", "01010", "00100"],
  R: ["11110", "10001", "10001", "11110", "10100", "10010", "10001"],
  E: ["11111", "10000", "10000", "11110", "10000", "10000", "11111"],
  L: ["10000", "10000", "10000", "10000", "10000", "10000", "11111"],
};

function clamp(v, lo = 0, hi = 255) {
  return v < lo ? lo : v > hi ? hi : v;
}

function lerp(a, b, t) {
  return a + (b - a) * t;
}

function lerpColor(c1, c2, t) {
  const k = clamp(t, 0, 1);
  return [
    lerp(c1[0], c2[0], k),
    lerp(c1[1], c2[1], k),
    lerp(c1[2], c2[2], k),
  ];
}

function createCanvas(width, height) {
  const buf = new Uint8Array(width * height * 3);
  return { width, height, buf };
}

function blendPixel(canvas, x, y, rgb, alpha) {
  if (x < 0 || y < 0 || x >= canvas.width || y >= canvas.height || alpha <= 0) return;
  const a = alpha > 1 ? 1 : alpha;
  const idx = (y * canvas.width + x) * 3;
  canvas.buf[idx] = Math.round(canvas.buf[idx] * (1 - a) + rgb[0] * a);
  canvas.buf[idx + 1] = Math.round(canvas.buf[idx + 1] * (1 - a) + rgb[1] * a);
  canvas.buf[idx + 2] = Math.round(canvas.buf[idx + 2] * (1 - a) + rgb[2] * a);
}

function setPixel(canvas, x, y, rgb) {
  if (x < 0 || y < 0 || x >= canvas.width || y >= canvas.height) return;
  const idx = (y * canvas.width + x) * 3;
  canvas.buf[idx] = Math.round(clamp(rgb[0]));
  canvas.buf[idx + 1] = Math.round(clamp(rgb[1]));
  canvas.buf[idx + 2] = Math.round(clamp(rgb[2]));
}

function fillDarkIndustrialBackground(canvas, x0, y0, x1, y1, gridStep = 14) {
  const w = Math.max(1, x1 - x0);
  const h = Math.max(1, y1 - y0);
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const tx = (x - x0) / w;
      const ty = (y - y0) / h;
      const diag = tx * 0.42 + ty * 0.58;
      let rgb = lerpColor(COLORS.bgDeep, COLORS.bgSteel, diag);

      // Subtle cobalt radial highlight near upper-left
      const dx1 = (tx - 0.25) * 1.3;
      const dy1 = (ty - 0.2) * 1.1;
      const glow1 = Math.exp(-(dx1 * dx1 + dy1 * dy1) * 4.2) * 0.28;
      rgb = lerpColor(rgb, COLORS.cobalt, glow1);

      // Subtle ice-cyan radial glint near lower-right
      const dx2 = (tx - 0.8) * 1.3;
      const dy2 = (ty - 0.72) * 1.1;
      const glow2 = Math.exp(-(dx2 * dx2 + dy2 * dy2) * 5.0) * 0.22;
      rgb = lerpColor(rgb, COLORS.cyan, glow2);

      // Engineering blueprint grid
      const gx = (x - x0) % gridStep === 0;
      const gy = (y - y0) % gridStep === 0;
      if (gx || gy) {
        rgb = lerpColor(rgb, COLORS.cyan, gx && gy ? 0.14 : 0.055);
      }

      setPixel(canvas, x, y, rgb);
    }
  }
}

function fillLightSurface(canvas, x0, y0, x1, y1, gridStep = 18) {
  const h = Math.max(1, y1 - y0);
  for (let y = y0; y < y1; y++) {
    const ty = (y - y0) / h;
    const base = lerpColor(COLORS.lightTop, COLORS.lightBot, ty);
    for (let x = x0; x < x1; x++) {
      const onGrid = (x - x0) % gridStep === 0 || (y - y0) % gridStep === 0;
      setPixel(canvas, x, y, onGrid ? lerpColor(base, COLORS.lightGrid, 0.35) : base);
    }
  }
}

function sdfRoundedRect(px, py, cx, cy, hw, hh, r) {
  const qx = Math.abs(px - cx) - hw + r;
  const qy = Math.abs(py - cy) - hh + r;
  return (
    Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) +
    Math.min(Math.max(qx, qy), 0) -
    r
  );
}

function sdfSegment(px, py, ax, ay, bx, by) {
  const pax = px - ax;
  const pay = py - ay;
  const bax = bx - ax;
  const bay = by - ay;
  const denom = bax * bax + bay * bay || 1;
  const h = clamp((pax * bax + pay * bay) / denom, 0, 1);
  return Math.hypot(pax - bax * h, pay - bay * h);
}

function drawCapsule(canvas, ax, ay, bx, by, radius, colorA, colorB = colorA, alphaScale = 1) {
  const minX = Math.max(0, Math.floor(Math.min(ax, bx) - radius - 2));
  const maxX = Math.min(canvas.width - 1, Math.ceil(Math.max(ax, bx) + radius + 2));
  const minY = Math.max(0, Math.floor(Math.min(ay, by) - radius - 2));
  const maxY = Math.min(canvas.height - 1, Math.ceil(Math.max(ay, by) + radius + 2));
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy || 1;

  for (let y = minY; y <= maxY; y++) {
    for (let x = minX; x <= maxX; x++) {
      const dist = sdfSegment(x + 0.5, y + 0.5, ax, ay, bx, by) - radius;
      if (dist < 1) {
        const cov = clamp(0.5 - dist, 0, 1) * alphaScale;
        const t = clamp(((x + 0.5 - ax) * dx + (y + 0.5 - ay) * dy) / len2, 0, 1);
        blendPixel(canvas, x, y, lerpColor(colorA, colorB, t), cov);
      }
    }
  }
}

function drawCircle(canvas, cx, cy, radius, rgb, alphaScale = 1) {
  const minX = Math.max(0, Math.floor(cx - radius - 2));
  const maxX = Math.min(canvas.width - 1, Math.ceil(cx + radius + 2));
  const minY = Math.max(0, Math.floor(cy - radius - 2));
  const maxY = Math.min(canvas.height - 1, Math.ceil(cy + radius + 2));
  for (let y = minY; y <= maxY; y++) {
    for (let x = minX; x <= maxX; x++) {
      const dist = Math.hypot(x + 0.5 - cx, y + 0.5 - cy) - radius;
      if (dist < 1) {
        blendPixel(canvas, x, y, rgb, clamp(0.5 - dist, 0, 1) * alphaScale);
      }
    }
  }
}

/**
 * Draws the Sovrel geometric dual-track emblem: a dark chamfered industrial
 * housing with cobalt + ice-cyan parallel orchestration tracks and nodes.
 */
function drawSovrelEmblem(canvas, cx, cy, size) {
  const half = size * 0.5;
  const r = size * 0.22;
  const minX = Math.max(0, Math.floor(cx - half - 8));
  const maxX = Math.min(canvas.width - 1, Math.ceil(cx + half + 8));
  const minY = Math.max(0, Math.floor(cy - half - 8));
  const maxY = Math.min(canvas.height - 1, Math.ceil(cy + half + 8));

  for (let y = minY; y <= maxY; y++) {
    for (let x = minX; x <= maxX; x++) {
      const d = sdfRoundedRect(x + 0.5, y + 0.5, cx, cy, half, half, r);
      // Soft outer cyan-cobalt aura
      if (d > 0 && d < 7) {
        const glow = Math.exp(-d * 0.45) * 0.22;
        const t = clamp((x - (cx - half)) / size, 0, 1);
        blendPixel(canvas, x, y, lerpColor(COLORS.cobalt, COLORS.cyan, t), glow);
      }
      // Badge body fill
      if (d < 1) {
        const cov = clamp(0.5 - d, 0, 1);
        const ty = clamp((y - (cy - half)) / size, 0, 1);
        const fill = lerpColor([23, 30, 44], [15, 20, 30], ty);
        blendPixel(canvas, x, y, fill, cov * 0.96);
      }
      // Crisp 1.4px cobalt-cyan border
      const borderDist = Math.abs(d + 0.8) - 0.75;
      if (borderDist < 1) {
        const cov = clamp(0.5 - borderDist, 0, 1);
        const t = clamp(((x - (cx - half)) + (y - (cy - half))) / (size * 2), 0, 1);
        blendPixel(canvas, x, y, lerpColor(COLORS.cobalt, COLORS.cyan, t), cov * 0.92);
      }
    }
  }

  // Dual parallel slanted tracks inside badge (multi-agent parallel rails)
  const stroke = Math.max(1.8, size * 0.085);
  const s = size * 0.26;
  // Upper cobalt track
  drawCapsule(canvas, cx - s, cy - s * 0.45, cx + s * 0.35, cy - s * 0.45, stroke, COLORS.cobalt, COLORS.cyan);
  // Diagonal bridge link
  drawCapsule(canvas, cx - s * 0.25, cy - s * 0.45, cx + s * 0.25, cy + s * 0.45, stroke * 0.82, COLORS.cobalt, COLORS.cyan, 0.88);
  // Lower ice-cyan track
  drawCapsule(canvas, cx - s * 0.35, cy + s * 0.45, cx + s, cy + s * 0.45, stroke, COLORS.cyan, COLORS.ice);

  // Terminal signal nodes
  const nodeR = Math.max(2.0, size * 0.095);
  drawCircle(canvas, cx + s * 0.88, cy - s * 0.45, nodeR, COLORS.cyan);
  drawCircle(canvas, cx - s * 0.88, cy + s * 0.45, nodeR, COLORS.cobalt);
}

function drawWordmark(canvas, text, cx, yTop, scale, rgb, letterGap = 2) {
  const letters = text.toUpperCase().split("");
  const glyphW = 5 * scale;
  const totalW = letters.length * glyphW + Math.max(0, letters.length - 1) * letterGap * scale;
  let curX = Math.round(cx - totalW / 2);

  for (const ch of letters) {
    const rows = GLYPHS[ch];
    if (rows) {
      for (let ry = 0; ry < rows.length; ry++) {
        for (let rx = 0; rx < rows[ry].length; rx++) {
          if (rows[ry][rx] !== "1") continue;
          for (let sy = 0; sy < scale; sy++) {
            for (let sx = 0; sx < scale; sx++) {
              blendPixel(canvas, curX + rx * scale + sx, yTop + ry * scale + sy, rgb, 0.95);
            }
          }
        }
      }
    }
    curX += glyphW + letterGap * scale;
  }
}

function drawAccentRule(canvas, x0, y0, x1, y1, c1 = COLORS.cobalt, c2 = COLORS.cyan) {
  const horizontal = x1 - x0 >= y1 - y0;
  const span = Math.max(1, horizontal ? x1 - x0 : y1 - y0);
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const t = horizontal ? (x - x0) / span : (y - y0) / span;
      setPixel(canvas, x, y, lerpColor(c1, c2, t));
    }
  }
}

/** Draws 4 decorative telemetry/pillar cards inside the sidebar panel. */
function drawSidebarPillars(canvas, xLeft, width, startY) {
  const pillars = [
    { dot: COLORS.cobalt, fill: 0.78 },
    { dot: COLORS.cyan, fill: 0.64 },
    { dot: COLORS.ok, fill: 0.86 },
    { dot: COLORS.warn, fill: 0.56 },
  ];
  const cardH = 22;
  const gap = 8;
  for (let i = 0; i < pillars.length; i++) {
    const y0 = startY + i * (cardH + gap);
    const cx = xLeft + width / 2;
    const cy = y0 + cardH / 2;
    for (let y = y0; y < y0 + cardH; y++) {
      for (let x = xLeft; x < xLeft + width; x++) {
        const d = sdfRoundedRect(x + 0.5, y + 0.5, cx, cy, width / 2, cardH / 2, 4);
        if (d < 0.5) {
          blendPixel(canvas, x, y, [26, 36, 50], 0.72);
        }
        if (Math.abs(d + 0.5) < 0.7) {
          blendPixel(canvas, x, y, COLORS.cyan, 0.22);
        }
      }
    }
    drawCircle(canvas, xLeft + 11, cy, 3.2, pillars[i].dot, 0.95);
    const barStart = xLeft + 21;
    const barMax = width - 30;
    drawCapsule(canvas, barStart, cy - 3, barStart + barMax * pillars[i].fill, cy - 3, 1.5, COLORS.white, COLORS.ice, 0.78);
    drawCapsule(canvas, barStart, cy + 3.5, barStart + barMax * (pillars[i].fill * 0.62), cy + 3.5, 1.2, COLORS.muted, COLORS.muted, 0.45);
  }
}

function encodeBmp24(canvas) {
  const { width, height, buf } = canvas;
  const rowStride = Math.ceil((width * 3) / 4) * 4;
  const pixelBytes = rowStride * height;
  const fileSize = 54 + pixelBytes;
  const out = Buffer.alloc(fileSize);

  // BITMAPFILEHEADER (14 bytes)
  out.write("BM", 0, 2, "ascii");
  out.writeUInt32LE(fileSize, 2);
  out.writeUInt32LE(0, 6);
  out.writeUInt32LE(54, 10);

  // BITMAPINFOHEADER (40 bytes)
  out.writeUInt32LE(40, 14);
  out.writeInt32LE(width, 18);
  out.writeInt32LE(height, 22); // positive = bottom-up
  out.writeUInt16LE(1, 26);     // planes
  out.writeUInt16LE(24, 28);    // 24-bit BGR
  out.writeUInt32LE(0, 30);     // BI_RGB (uncompressed)
  out.writeUInt32LE(pixelBytes, 34);
  out.writeInt32LE(2835, 38);   // ~72 DPI X
  out.writeInt32LE(2835, 42);   // ~72 DPI Y
  out.writeUInt32LE(0, 46);
  out.writeUInt32LE(0, 50);

  for (let y = 0; y < height; y++) {
    const srcRow = (height - 1 - y) * width * 3;
    const dstRow = 54 + y * rowStride;
    for (let x = 0; x < width; x++) {
      const s = srcRow + x * 3;
      const d = dstRow + x * 3;
      out[d] = buf[s + 2];     // B
      out[d + 1] = buf[s + 1]; // G
      out[d + 2] = buf[s];     // R
    }
  }
  return out;
}

function buildNsisHeader() {
  const c = createCanvas(150, 57);
  fillDarkIndustrialBackground(c, 0, 0, 150, 57, 12);
  drawAccentRule(c, 0, 54, 150, 57, COLORS.cobalt, COLORS.cyan);
  drawWordmark(c, "SOVREL", 48, 22, 2, COLORS.white, 1);
  drawSovrelEmblem(c, 122, 27, 34);
  return c;
}

function buildNsisSidebar() {
  const c = createCanvas(164, 314);
  fillDarkIndustrialBackground(c, 0, 0, 164, 314, 14);
  drawAccentRule(c, 0, 0, 164, 3, COLORS.cobalt, COLORS.cyan);
  drawAccentRule(c, 162, 0, 164, 314, COLORS.cobalt, COLORS.cyan);
  drawSovrelEmblem(c, 82, 74, 62);
  drawWordmark(c, "SOVREL", 82, 122, 2, COLORS.white, 2);
  drawAccentRule(c, 42, 144, 122, 146, COLORS.cobalt, COLORS.cyan);
  drawSidebarPillars(c, 18, 128, 164);
  return c;
}

function buildWixBanner() {
  const c = createCanvas(493, 58);
  fillLightSurface(c, 0, 0, 355, 58, 16);
  fillDarkIndustrialBackground(c, 355, 0, 493, 58, 12);
  drawAccentRule(c, 354, 0, 356, 58, COLORS.cobalt, COLORS.cyan);
  drawAccentRule(c, 0, 55, 493, 58, COLORS.cobalt, COLORS.cyan);
  drawWordmark(c, "SOVREL", 404, 22, 2, COLORS.white, 1);
  drawSovrelEmblem(c, 466, 28, 34);
  return c;
}

function buildWixDialog() {
  const c = createCanvas(493, 312);
  fillDarkIndustrialBackground(c, 0, 0, 164, 312, 14);
  fillLightSurface(c, 164, 0, 493, 312, 18);
  drawAccentRule(c, 0, 0, 164, 3, COLORS.cobalt, COLORS.cyan);
  drawAccentRule(c, 163, 0, 166, 312, COLORS.cobalt, COLORS.cyan);
  drawAccentRule(c, 166, 0, 493, 2, COLORS.cobalt, COLORS.cyan);
  drawSovrelEmblem(c, 82, 74, 62);
  drawWordmark(c, "SOVREL", 82, 122, 2, COLORS.white, 2);
  drawAccentRule(c, 42, 144, 122, 146, COLORS.cobalt, COLORS.cyan);
  drawSidebarPillars(c, 18, 128, 164);
  return c;
}

export function generateInstallerAssets(outputDir = ICONS_DIR) {
  fs.mkdirSync(outputDir, { recursive: true });
  const specs = [
    { file: "nsis-header.bmp", canvas: buildNsisHeader() },
    { file: "nsis-sidebar.bmp", canvas: buildNsisSidebar() },
    { file: "wix-banner.bmp", canvas: buildWixBanner() },
    { file: "wix-dialog.bmp", canvas: buildWixDialog() },
  ];
  const written = [];
  for (const spec of specs) {
    const outPath = path.join(outputDir, spec.file);
    const bmp = encodeBmp24(spec.canvas);
    fs.writeFileSync(outPath, bmp);
    written.push({
      file: spec.file,
      width: spec.canvas.width,
      height: spec.canvas.height,
      bytes: bmp.length,
    });
  }
  return written;
}

const isMain =
  process.argv[1] &&
  path.resolve(fileURLToPath(import.meta.url)).toLowerCase() ===
    path.resolve(process.argv[1]).toLowerCase();

if (isMain) {
  const results = generateInstallerAssets();
  for (const item of results) {
    console.log(
      `[installer-assets] generated ${item.file} (${item.width}x${item.height}, 24-bit BMP, ${item.bytes} bytes)`,
    );
  }
}

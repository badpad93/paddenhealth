// Writes a short Y4M video of an EAN-13 barcode, used as Chromium's fake camera in the e2e scanning journey.
// Usage: node scripts/barcode-video.mjs <13 digits> <out.y4m>
import { writeFileSync } from 'node:fs';

const L = ['0001101', '0011001', '0010011', '0111101', '0100011', '0110001', '0101111', '0111011', '0110111', '0001011'];
const R = L.map((p) => p.replace(/./g, (b) => (b === '0' ? '1' : '0')));
const G = R.map((p) => [...p].reverse().join(''));
const PARITY = ['LLLLLL', 'LLGLGG', 'LLGGLG', 'LLGGGL', 'LGLLGG', 'LGGLLG', 'LGGGLL', 'LGLGLG', 'LGLGGL', 'LGGLGL'];

export function ean13Modules(code) {
  if (!/^\d{13}$/.test(code)) throw new Error('need 13 digits');
  const d = [...code].map(Number), par = PARITY[d[0]];
  let s = '101';
  for (let i = 1; i <= 6; i++) s += (par[i - 1] === 'L' ? L : G)[d[i]];
  s += '01010';
  for (let i = 7; i <= 12; i++) s += R[d[i]];
  return s + '101';
}

const [code, out] = process.argv.slice(2);
const W = 640, H = 480, MOD = 4, mods = ean13Modules(code);
const x0 = Math.floor((W - mods.length * MOD) / 2), y0 = 140, y1 = 340;
const Y = Buffer.alloc(W * H, 235);
for (let y = y0; y < y1; y++) for (let m = 0; m < mods.length; m++) if (mods[m] === '1') Y.fill(16, y * W + x0 + m * MOD, y * W + x0 + (m + 1) * MOD);
const UV = Buffer.alloc((W / 2) * (H / 2) * 2, 128);
const frames = [Buffer.from(`YUV4MPEG2 W${W} H${H} F10:1 Ip A1:1 C420jpeg\n`)];
for (let f = 0; f < 10; f++) frames.push(Buffer.from('FRAME\n'), Y, UV);
writeFileSync(out, Buffer.concat(frames));

/**
 * check-pdf-logo -- Inventory's logo (a PNG) on the WhatsApp PDF.
 *
 *     npx ts-node src/scripts/check-pdf-logo.ts
 *
 * PNGs are written by Pillow (a real encoder: real row filters, palettes, see-through), drawn into
 * a receipt PDF by our own code, and read back out of the PDF by pypdf. No database needed.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { renderPdf } from '../services/receipts';
import { pictureOf } from '../services/receipts/pdf';

let passed = 0, failed = 0;
const ok = (name: string, c: boolean, d = '') => { if (c) { passed++; console.log(`  ok  ${name}`); } else { failed++; console.log(`  FAIL  ${name} ${d}`); } };

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-logo-'));
const py = (code: string) => execFileSync('python', ['-c', code], { encoding: 'utf8' }).trim();

// Each: a 120x60 picture, left half red, right half fully see-through (must print WHITE).
py(`
from PIL import Image
d = r'${dir}'
im = Image.new('RGBA', (120, 60), (0, 0, 0, 0))
for x in range(60):
    for y in range(60): im.putpixel((x, y), (200, 0, 0, 255))
im.save(d + '/rgba.png')
im.convert('RGB').save(d + '/rgb.png')
pal = Image.new('P', (120, 60), 0)
pal.putpalette([255, 255, 255, 200, 0, 0])
for x in range(60):
    for y in range(60): pal.putpixel((x, y), 1)
pal.save(d + '/palette.png', transparency=0)
im.convert('LA').save(d + '/la.png')
im.convert('L').save(d + '/gray.png')
Image.new('RGB', (3000, 1000), (0, 0, 200)).save(d + '/huge.png')
Image.new('1', (40, 40)).save(d + '/onebit.png')
Image.new('I;16', (30, 10), 40000).save(d + '/deep.png')
`);

const read = (file: string) => JSON.parse(py(`
import json
from pypdf import PdfReader
p = PdfReader(r'${file}').pages[0]
ims = list(p.images)
if not ims: print(json.dumps(None))
else:
    im = ims[0].image.convert('RGB')
    w, h = im.size
    print(json.dumps({'w': w, 'h': h, 'left': im.getpixel((w // 4, h // 2)), 'right': im.getpixel((3 * w // 4, h // 2)), 'text': p.extract_text()}))
`));

for (const name of ['rgba', 'rgb', 'palette', 'la', 'gray']) {
  const bytes = fs.readFileSync(path.join(dir, `${name}.png`));
  const out = path.join(dir, `${name}.pdf`);
  fs.writeFileSync(out, renderPdf([{ kind: 'image', bytes }, { kind: 'text', text: 'SHOP', center: true }]));
  const got = read(out);
  ok(`${name}: the logo is in the PDF at its size`, got?.w === 120 && got?.h === 60, JSON.stringify(got));
  const [r, g, b] = got?.left ?? [255, 255, 255];
  const grey = name === 'gray' || name === 'la';
  ok(`${name}: the painted half is ${grey ? 'dark' : 'red'}`, grey ? r < 120 : r > 150 && g < 50 && b < 50, JSON.stringify(got?.left));
  if (name !== 'rgb' && name !== 'gray') ok(`${name}: the see-through half prints white`, JSON.stringify(got?.right) === '[255,255,255]', JSON.stringify(got?.right));
  ok(`${name}: the text is still there`, /SHOP/.test(got?.text ?? ''));
}

const huge = pictureOf(fs.readFileSync(path.join(dir, 'huge.png')));
ok('a 3000 x 1000 logo is shrunk to fit 400 x 200 dots', !!huge && huge.w <= 400 && huge.h <= 200, JSON.stringify(huge && { w: huge.w, h: huge.h }));
ok('and stays small', !!huge && huge.data.length < 20_000, String(huge?.data.length));
const inter = Buffer.from(fs.readFileSync(path.join(dir, 'rgba.png')));
inter[28] = 1; // IHDR's interlace byte
ok('an interlaced PNG: no logo, no crash', pictureOf(inter) === null);
const onebit = pictureOf(fs.readFileSync(path.join(dir, 'onebit.png')));
ok('a 1-bit black-and-white PNG is drawn', onebit?.w === 40 && onebit?.gray === true, JSON.stringify(onebit && { w: onebit.w, gray: onebit.gray }));
const big16 = pictureOf(fs.readFileSync(path.join(dir, 'deep.png')));
ok('a 16-bit PNG is drawn', big16?.w === 30, JSON.stringify(big16 && { w: big16.w }));
ok('rubbish bytes: no logo, no crash', pictureOf(Buffer.from('<html>not found</html>')) === null);
const cut = fs.readFileSync(path.join(dir, 'rgba.png')).subarray(0, 60);
ok('a PNG cut short: no logo, no crash', pictureOf(cut) === null);
fs.writeFileSync(path.join(dir, 'cut.pdf'), renderPdf([{ kind: 'image', bytes: cut }, { kind: 'text', text: 'SHOP' }]));
ok('and the bill still renders, without a picture', read(path.join(dir, 'cut.pdf')) === null);

fs.rmSync(dir, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);

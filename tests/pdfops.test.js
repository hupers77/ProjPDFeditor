// 실행: node --test
const test = require('node:test');
const assert = require('node:assert/strict');
const L = require('../lib/pdf-lib.min.js');
const fflate = require('../lib/fflate.min.js');
const Ops = require('../js/pdfops.js');
const { PDFDocument, PDFName, PDFString, PDFDict, PDFRawStream, degrees } = L;

const SIZE = 60000;
// 페이지마다 너비가 다르고(순서 확인용) 압축되지 않는 그림이 하나씩 든 PDF
async function sample(n, width, { shared = false } = {}) {
  const doc = await PDFDocument.create();
  let x = width;
  const image = () => {
    const a = new Uint8Array(SIZE);
    for (let i = 0; i < SIZE; i++) { x = (x * 1103515245 + 12345) & 0x7fffffff; a[i] = x >> 16; }
    return doc.context.register(doc.context.stream(a, { Type: 'XObject', Subtype: 'Image', Width: 200, Height: 100, ColorSpace: 'DeviceRGB', BitsPerComponent: 8 }));
  };
  const one = shared && image();
  for (let i = 0; i < n; i++) {
    const p = doc.addPage([width + i, 500]);
    p.pushOperators(L.drawObject(p.node.newXObject('Im', one || image())));
  }
  return doc;
}
const all = (docs) => docs.flatMap((n, src) => Array.from({ length: n }, (_, i) => ({ src, n: i + 1 })));
const widths = async (b) => (await PDFDocument.load(b)).getPages().map((p) => p.getWidth());
const annotCount = (p) => (p.node.Annots() ? p.node.Annots().size() : 0);

test('범위 해석', () => {
  assert.deepEqual(Ops.parseRanges('1-3, 5,8~10', 10), [[1, 2, 3], [5], [8, 9, 10]]);
  assert.deepEqual(Ops.parseRanges(' 2 - 3 ,', 3), [[2, 3]]);
  for (const bad of ['', ' , ', '5-2', '0', '0-2', '11', '9-11', 'a', '1-', '-3', '1-2-3', '1.5']) {
    assert.throws(() => Ops.parseRanges(bad, 10), Error, bad);
  }
});

test('N장씩, 이름', () => {
  assert.deepEqual(Ops.chunkPages(5, 2), [[1, 2], [3, 4], [5]]);
  assert.throws(() => Ops.chunkPages(5, 0));
  assert.throws(() => Ops.chunkPages(5, NaN));
  assert.equal(Ops.pageLabel([1, 2, 3, 5, 7, 8]), '1-3,5,7-8');
  assert.deepEqual(Ops.partNames('계약서.PDF', [[1, 2, 3], [5], [5]]), ['계약서_1-3.pdf', '계약서_5.pdf', '계약서_5 (2).pdf']);
});

test('병합: 쪽수, 순서, 회전 유지', async () => {
  const a = await sample(3, 300);
  a.getPage(1).setRotation(degrees(90));
  const b = await sample(2, 400);
  const { bytes, lostFields } = await Ops.buildPdf([await b.save(), await a.save()], all([2, 3]));
  assert.deepEqual(await widths(bytes), [400, 401, 300, 301, 302]);
  assert.equal((await PDFDocument.load(bytes)).getPage(3).getRotation().angle, 90);
  assert.equal(lostFields, 0);
});

test('같이 쓰는 그림은 한 번만 들어감', async () => {
  const { bytes } = await Ops.buildPdf([await (await sample(4, 300, { shared: true })).save()], all([4]));
  assert.ok(bytes.length < SIZE * 1.3, String(bytes.length));
});

test('분할: 묶음마다 맞는 페이지, 용량도 그만큼만', async () => {
  const { files } = await Ops.splitPdf(await (await sample(6, 300)).save(), [[1, 2, 3], [5], [2, 6]]);
  assert.deepEqual(await Promise.all(files.map(widths)), [[300, 301, 302], [304], [301, 305]]);
  assert.ok(files[1].length < SIZE * 1.3);
});

test('분할: 링크와 주석이 가리키는 다른 페이지가 숨어 따라오지 않음', async () => {
  const doc = await sample(5, 300);
  const add = (o) => doc.getPage(0).node.addAnnot(doc.context.register(doc.context.obj(o)));
  const rect = [0, 0, 10, 10];
  add({ Type: 'Annot', Subtype: 'Link', Rect: rect, Dest: [doc.getPage(3).ref, 'Fit'] });
  add({ Type: 'Annot', Subtype: 'Link', Rect: rect, A: { S: 'GoTo', D: [doc.getPage(4).ref, 'Fit'] } });
  add({ Type: 'Annot', Subtype: 'Link', Rect: rect, P: doc.getPage(0).ref, A: { S: 'URI', URI: PDFString.of('https://example.com') } });
  add({ Type: 'Annot', Subtype: 'Square', Rect: rect, P: doc.getPage(0).ref });
  const { files } = await Ops.splitPdf(await doc.save(), [[1]]);
  assert.ok(files[0].length < SIZE * 1.3, String(files[0].length));
  assert.equal(annotCount((await PDFDocument.load(files[0])).getPage(0)), 2); // 웹 링크와 도형은 남음
});

test('양식: 한글 모양은 그대로 그려 넣고, 숨긴 칸은 빼고, 모양 없는 서명 칸에서 멈추지 않음', async () => {
  const doc = await sample(1, 300);
  const page = doc.getPage(0);
  const form = doc.getForm();
  ['name', 'hidden'].forEach((n) => {
    const f = form.createTextField(n);
    f.setText('abc');
    f.addToPage(page, { x: 10, y: 10, width: 80, height: 20 });
  });
  form.createCheckBox('ok').addToPage(page, { x: 10, y: 40, width: 10, height: 10 });
  form.updateFieldAppearances();
  form.getTextField('name').acroField.dict.set(PDFName.of('V'), L.PDFHexString.fromText('홍길동')); // pdf-lib 기본 글꼴로는 못 그림
  form.getTextField('hidden').acroField.getWidgets()[0].dict.set(PDFName.of('F'), doc.context.obj(2));
  const sig = doc.context.register(doc.context.obj({ Type: 'Annot', Subtype: 'Widget', FT: 'Sig', T: PDFString.of('s'), Rect: [0, 0, 0, 0] }));
  page.node.addAnnot(sig);
  form.acroForm.addField(sig);
  const { bytes, lostFields } = await Ops.buildPdf([await doc.save({ updateFieldAppearances: false })], all([1]));
  const p = (await PDFDocument.load(bytes)).getPage(0);
  const x = p.node.Resources().lookup(PDFName.of('XObject'), PDFDict);
  assert.equal(x.keys().filter((k) => /Field/.test(String(k))).length, 2); // name, 체크박스
  assert.equal(annotCount(p), 0);
  assert.equal(lostFields, 0);
});

test('양식: 모양이 없는 한글 값은 잃어버린 칸으로 알림', async () => {
  const doc = await sample(1, 300);
  const w = doc.context.register(doc.context.obj({ Type: 'Annot', Subtype: 'Widget', FT: 'Tx', T: PDFString.of('n'), Rect: [0, 0, 50, 20], V: L.PDFHexString.fromText('홍길동') }));
  doc.getPage(0).node.addAnnot(w);
  doc.getForm().acroForm.addField(w);
  const { lostFields } = await Ops.buildPdf([await doc.save({ updateFieldAppearances: false })], all([1]));
  assert.equal(lostFields, 1);
});

test('편집 제한 PDF 는 거절', async () => {
  const doc = await sample(1, 300);
  doc.context.trailerInfo.Encrypt = doc.context.register(doc.context.obj({ Filter: 'Standard' }));
  const bytes = await doc.save({ useObjectStreams: false });
  await assert.rejects(Ops.buildPdf([bytes], all([1])), { name: 'LockedPdfError' });
  await assert.rejects(Ops.splitPdf(bytes, [[1]]), { name: 'LockedPdfError' });
});

test('ZIP: 한글 이름과 내용', () => {
  const z = fflate.unzipSync(Ops.makeZip([{ name: '계약서_1-3.pdf', bytes: new Uint8Array([1, 2]) }]));
  assert.deepEqual(Object.keys(z), ['계약서_1-3.pdf']);
  assert.deepEqual([...z['계약서_1-3.pdf']], [1, 2]);
});

test('페이지 섞기: 파일 사이에 끼우고, 빼고, 돌리기', async () => {
  const a = await sample(3, 300, { shared: true });
  a.getPage(2).setRotation(degrees(270));
  const { bytes } = await Ops.buildPdf([await a.save(), await (await sample(2, 400)).save()],
    [{ src: 0, n: 3, rot: 180 }, { src: 1, n: 2, rot: 90 }, { src: 0, n: 1, rot: 0 }]);
  assert.deepEqual(await widths(bytes), [302, 401, 300]);
  assert.deepEqual((await PDFDocument.load(bytes)).getPages().map((p) => p.getRotation().angle), [90, 90, 0]);
  assert.ok(bytes.length < SIZE * 2.3, String(bytes.length)); // 같이 쓰는 그림 1벌 + 다른 파일 1벌
});

test('분할: 돌린 페이지', async () => {
  const { files } = await Ops.splitPdf(await (await sample(2, 300)).save(), [[1], [2]], { 2: 90 });
  const rot = await Promise.all(files.map(async (f) => (await PDFDocument.load(f)).getPage(0).getRotation().angle));
  assert.deepEqual(rot, [0, 90]);
});

// 압축 확인용: 받은 그림을 기록하고 정해진 JPEG 흉내를 돌려줌
async function shrunk(extra, contents) {
  const doc = await PDFDocument.create();
  const put = (o, c) => doc.context.register(PDFRawStream.of(doc.context.obj(Object.assign({ Type: 'XObject', Subtype: 'Image', Width: 200, Height: 100, ColorSpace: 'DeviceRGB', BitsPerComponent: 8 }, o)), c));
  const o = typeof extra === 'function' ? extra(put) : extra;
  const ref = put(o, contents);
  const seen = [];
  await Ops.shrinkImages(doc, { level: 'strong', encode: async (img, opt) => { seen.push({ img, opt }); return { bytes: new Uint8Array(50), w: 20, h: 10 }; } });
  return { seen, img: doc.context.lookup(ref) };
}
const noise = (n) => Uint8Array.from({ length: n }, (_, i) => (i * 7919 + (i >> 3) * 31) & 255);

test('용량: PNG 예측을 풀어 원래 색으로 넘기고 JPEG 로 바꿈', async () => {
  const px = noise(200 * 100 * 3), row = 600;
  const enc = new Uint8Array((row + 1) * 100);
  for (let y = 0; y < 100; y++) { // 줄마다 0~4 방식을 돌아가며 씀
    const t = y % 5;
    enc[y * (row + 1)] = t;
    for (let x = 0; x < row; x++) {
      const a = x >= 3 ? px[y * row + x - 3] : 0, b = y ? px[(y - 1) * row + x] : 0, c = x >= 3 && y ? px[(y - 1) * row + x - 3] : 0;
      const p = a + b - c, d = [a, b, c].map((v) => Math.abs(p - v));
      const paeth = d[0] <= d[1] && d[0] <= d[2] ? a : d[1] <= d[2] ? b : c;
      enc[y * (row + 1) + 1 + x] = px[y * row + x] - [0, a, b, (a + b) >> 1, paeth][t];
    }
  }
  const { seen, img } = await shrunk({ Filter: 'FlateDecode', DecodeParms: { Predictor: 15, Colors: 3, Columns: 200 } }, fflate.zlibSync(enc));
  const { rgba } = seen[0].img;
  assert.ok(px.every((v, i) => rgba[Math.floor(i / 3) * 4 + (i % 3)] === v));
  assert.equal(String(img.dict.get(PDFName.of('Filter'))), '/DCTDecode');
  assert.equal(img.dict.has(PDFName.of('DecodeParms')), false);
  assert.equal(img.dict.get(PDFName.of('Width')).asNumber(), 20);
});

test('용량: JPEG 의 촬영 방향 정보는 빼고 넘김', async () => {
  const jpg = [0xff, 0xd8, 0xff, 0xe1, 0, 4, 1, 1, 0xff, 0xee, 0, 4, 2, 2, 0xff, 0xda, 0, 2, ...noise(5000)];
  const { seen } = await shrunk({ Filter: 'DCTDecode' }, Uint8Array.from(jpg));
  assert.deepEqual([...seen[0].img.jpeg], [0xff, 0xd8, ...jpg.slice(8)]);
});

test('용량: 투명한 그림, CMYK, 알 수 없는 형식은 그대로', async () => {
  const z = fflate.zlibSync(noise(60000));
  const cases = [
    { Filter: 'DCTDecode', ColorSpace: 'DeviceCMYK' }, { Filter: 'JPXDecode' }, { Filter: 'FlateDecode', BitsPerComponent: 1 },
    (put) => ({ Filter: 'FlateDecode', SMask: put({ Filter: 'FlateDecode', ColorSpace: 'DeviceGray' }, z) }),
  ];
  for (const c of cases) {
    const { seen, img } = await shrunk(c, z);
    assert.equal(seen.length, 0);
    assert.equal(img.contents, z);
  }
});

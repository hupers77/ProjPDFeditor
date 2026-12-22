// 실행: node --test
const test = require('node:test');
const assert = require('node:assert/strict');
const L = require('../lib/pdf-lib.min.js');
const fflate = require('../lib/fflate.min.js');
const Ops = require('../js/pdfops.js');
const { PDFDocument, PDFName, PDFString, PDFDict, degrees } = L;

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
  const { bytes, lostFields } = await Ops.mergePdfs([await b.save(), await a.save()]);
  assert.deepEqual(await widths(bytes), [400, 401, 300, 301, 302]);
  assert.equal((await PDFDocument.load(bytes)).getPage(3).getRotation().angle, 90);
  assert.equal(lostFields, 0);
});

test('같이 쓰는 그림은 한 번만 들어감', async () => {
  const { bytes } = await Ops.mergePdfs([await (await sample(4, 300, { shared: true })).save()]);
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
  const { bytes, lostFields } = await Ops.mergePdfs([await doc.save({ updateFieldAppearances: false })]);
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
  const { lostFields } = await Ops.mergePdfs([await doc.save({ updateFieldAppearances: false })]);
  assert.equal(lostFields, 1);
});

test('편집 제한 PDF 는 거절', async () => {
  const doc = await sample(1, 300);
  doc.context.trailerInfo.Encrypt = doc.context.register(doc.context.obj({ Filter: 'Standard' }));
  const bytes = await doc.save({ useObjectStreams: false });
  await assert.rejects(Ops.mergePdfs([bytes]), { name: 'LockedPdfError' });
  await assert.rejects(Ops.splitPdf(bytes, [[1]]), { name: 'LockedPdfError' });
});

test('ZIP: 한글 이름과 내용', () => {
  const z = fflate.unzipSync(Ops.makeZip([{ name: '계약서_1-3.pdf', bytes: new Uint8Array([1, 2]) }]));
  assert.deepEqual(Object.keys(z), ['계약서_1-3.pdf']);
  assert.deepEqual([...z['계약서_1-3.pdf']], [1, 2]);
});

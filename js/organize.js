// 편집·병합·분할 탭과 병합·분할 화면
(function () {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const W = window.PdfWorks;
  const WARN_BYTES = (W.isMobile ? 80 : 200) * 1024 * 1024;
  const WARN_TEXT = '파일이 커서 처리하는 동안 브라우저가 느려지거나 멈출 수 있습니다.';
  const LOST_TEXT = '입력 양식 중 일부 칸의 글자를 옮기지 못했습니다. 결과를 확인해 주세요.';

  const mb = W.sizeText;
  const radio = (name) => document.querySelector('input[name=' + name + ']:checked').value;
  const make = (tag, cls, text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  };
  const nextPaint = () => new Promise((r) => setTimeout(r, 30)); // "처리 중" 이 먼저 보이도록

  async function work(msg, fn) {
    W.busy(true, msg);
    try {
      await nextPaint();
      return await fn();
    } catch (e) {
      console.error(e);
      const locked = e && (e.name === 'LockedPdfError' || e.name === 'PasswordException');
      W.toast(locked ? W.openErrorMessage(e) : '처리하지 못했습니다. ' + (e && e.message ? e.message : ''), 5000);
      return null;
    } finally {
      W.busy(false);
    }
  }

  async function drawThumb(pdf, n, w, h, rot) {
    const page = await pdf.getPage(n);
    const rotation = (page.rotate + (rot || 0)) % 360;
    const base = page.getViewport({ scale: 1, rotation });
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const vp = page.getViewport({ scale: Math.min(w / base.width, h / base.height) * dpr, rotation });
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.floor(vp.width));
    c.height = Math.max(1, Math.floor(vp.height));
    c.style.width = c.width / dpr + 'px';
    await page.render({ canvasContext: c.getContext('2d'), viewport: vp }).promise;
    return c;
  }

  // 페이지 미리보기 한 칸: 누르는 버튼과 오른쪽 위 회전 버튼. 그림은 화면에 들어올 때 그림
  function watcherFor(box) {
    return new IntersectionObserver((entries, watcher) => entries.forEach((en) => {
      if (!en.isIntersecting) return;
      watcher.unobserve(en.target);
      en.target.redraw();
    }), { root: box, rootMargin: '200px' });
  }
  function pageCard(label, getPdf, n, getRot, onTurn) {
    const card = make('div', 'page-card');
    const b = make('button', 'page-thumb');
    b.type = 'button';
    b.append(make('span', 'pic'), make('span', 'cap'));
    const turn = make('button', 'turn', '↻');
    turn.type = 'button';
    turn.title = '오른쪽으로 90도 돌리기';
    turn.setAttribute('aria-label', label + ' 돌리기');
    turn.addEventListener('click', onTurn);
    card.append(b, turn);
    let last = 0;
    card.redraw = async () => {
      const mine = ++last;
      const pdf = getPdf();
      try {
        const c = await drawThumb(pdf, n, 110, 130, getRot());
        if (mine === last) b.firstChild.replaceChildren(c);
      } catch (e) {
        if (pdf === getPdf()) console.warn(e); // 다른 PDF 로 바뀌어 멈춘 것은 무시
      }
    };
    return card;
  }

  // ---------- 탭 ----------
  async function setMode(mode) {
    W.setMode(mode);
    document.querySelectorAll('[data-mode]').forEach((e) => { e.hidden = e.dataset.mode !== mode; });
    document.querySelectorAll('.modes button').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.to === mode)));
    if (mode === 'edit') await W.renderPage();
    if (mode === 'split') await enterSplit();
  }
  document.querySelectorAll('.modes button').forEach((b) => b.addEventListener('click', () => {
    if (W.getMode() !== b.dataset.to) setMode(b.dataset.to);
  }));

  function bindDrop(zone, input, onFiles) {
    zone.addEventListener('click', () => input.click());
    zone.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); input.click(); } });
    input.addEventListener('change', () => { const fs = [...input.files]; input.value = ''; onFiles(fs); });
  }
  window.addEventListener('drop', (e) => {
    const mode = W.getMode();
    if (mode === 'edit') return;
    const all = [...((e.dataTransfer && e.dataTransfer.files) || [])];
    const pdfs = all.filter((f) => W.isPdf(f) || (mode === 'merge' && isPhoto(f)));
    if (!pdfs.length) { if (all.length) W.toast(mode === 'merge' ? 'PDF와 사진만 넣을 수 있습니다.' : 'PDF 파일만 넣을 수 있습니다.'); return; }
    if (mode === 'merge') addMergeFiles(pdfs);
    else openSplitFile(pdfs[0]);
  });

  // ---------- 병합 ----------
  let items = []; // {id, name, bytes, pdf, pages, thumb}
  let sheets = []; // 페이지 단위로 섞을 때의 순서 {item, n, rot, on, card}
  let nextId = 1;
  const byPage = () => radio('mergeBy') === 'page';
  const isPhoto = (f) => /^image\//.test(f.type) || /\.(jpe?g|png|webp|gif|bmp|heic|heif)$/i.test(f.name);

  async function addMergeFiles(files) {
    if (!files.length) return;
    const failed = [];
    await work('파일 여는 중...', async () => {
      for (const f of files) {
        const photo = !W.isPdf(f) && isPhoto(f);
        try {
          const bytes = photo ? await W.photoToPdf(f) : new Uint8Array(await f.arrayBuffer());
          const pdf = await W.readPdf(bytes);
          const item = { id: nextId++, name: f.name, photo, bytes, pdf, pages: pdf.numPages, thumb: '' };
          try { item.thumb = (await drawThumb(pdf, 1, 44, 56)).toDataURL(); } catch (e) { console.warn(e); }
          items.push(item);
          if (byPage()) sheets.push(...sheetsOf(item));
        } catch (e) {
          console.error(e);
          failed.push(f.name + ': ' + (photo ? '열 수 없는 사진입니다. JPG나 PNG로 바꿔 넣어 주세요.' : W.openErrorMessage(e)));
        }
      }
    });
    renderMerge();
    if (failed.length) W.toast(failed.slice(0, 3).join(' / ') + (failed.length > 3 ? ' 외 ' + (failed.length - 3) + '개' : ''), 7000);
  }

  function sheetsOf(item) {
    return Array.from({ length: item.pages }, (_, i) => {
      const s = { item, n: i + 1, rot: 0, on: false };
      s.card = pageCard(item.name + ' ' + s.n + '쪽', () => item.pdf, s.n, () => s.rot, () => turnSheets([s]));
      s.card.firstChild.addEventListener('click', () => { if (!cardMoved) { s.on = !s.on; renderMerge(); } });
      s.card.sheet = s;
      mergeWatcher.observe(s.card);
      return s;
    });
  }
  const mergeWatcher = watcherFor($('mergeThumbs'));

  function turnSheets(list) {
    list.forEach((s) => { s.rot = (s.rot + 90) % 360; s.card.redraw(); });
  }

  function renderSheets() {
    const box = $('mergeThumbs');
    const top = box.scrollTop;
    sheets.forEach((s, i) => {
      if (box.children[i] !== s.card) box.insertBefore(s.card, box.children[i] || null);
      const b = s.card.firstChild;
      b.classList.toggle('on', s.on);
      b.setAttribute('aria-pressed', String(s.on));
      b.setAttribute('aria-label', (i + 1) + '번째, ' + s.item.name + ' ' + s.n + '쪽');
      b.title = s.item.name + ' ' + s.n + '쪽';
      b.lastChild.replaceChildren(make('b', '', String(i + 1)), ' · ' + PdfOps.baseName(s.item.name) + (s.item.pages > 1 ? ' ' + s.n + '쪽' : ''));
    });
    while (box.children.length > sheets.length) box.lastChild.remove();
    box.scrollTop = top;
    const on = sheets.filter((s) => s.on).length;
    $('pickInfo').textContent = on ? on + '쪽을 골랐습니다' : '옮기거나 뺄 페이지를 누르세요';
    ['btnMoveBack', 'btnMoveFwd', 'moveTo', 'btnMoveTo', 'btnPagesDel'].forEach((id) => { $(id).disabled = !on; });
    $('moveTo').max = sheets.length;
  }

  // 고른 페이지를 한 묶음으로 at 번째 자리(0부터)에 놓음
  function placePicked(at) {
    const on = sheets.filter((s) => s.on);
    const rest = sheets.filter((s) => !s.on);
    at = Math.max(0, Math.min(rest.length, at));
    sheets = [...rest.slice(0, at), ...on, ...rest.slice(at)];
    renderMerge();
    on[0].card.scrollIntoView({ block: 'nearest' });
  }
  const firstPicked = () => sheets.findIndex((s) => s.on);
  $('btnMoveBack').addEventListener('click', () => placePicked(firstPicked() - 1));
  $('btnMoveFwd').addEventListener('click', () => placePicked(firstPicked() + 1));
  const moveTo = () => {
    const n = Number($('moveTo').value);
    if (!Number.isInteger(n) || n < 1) { W.toast('몇 번째로 옮길지 숫자로 적어 주세요.'); return; }
    placePicked(n - 1);
  };
  $('btnMoveTo').addEventListener('click', moveTo);
  $('moveTo').addEventListener('keydown', (e) => { if (e.key === 'Enter') moveTo(); });
  $('btnTurnAll').addEventListener('click', () => turnSheets(sheets));
  $('btnPagesDel').addEventListener('click', () => {
    sheets = sheets.filter((s) => !s.on);
    items = items.filter((it) => { // 페이지가 하나도 안 남은 파일은 목록에서도 뺌
      const used = sheets.some((s) => s.item === it);
      if (!used) it.pdf.destroy();
      return used;
    });
    renderMerge();
  });

  // 마우스로 끌어서 옮기기. 손가락은 화면을 넘기는 데 쓰므로 버튼으로 옮김
  let cardDrag = null;
  let cardMoved = false;
  $('mergeThumbs').addEventListener('pointerdown', (e) => {
    cardMoved = false;
    const card = e.target.closest('.page-card');
    if (!card || e.pointerType !== 'mouse' || e.button !== 0 || e.target.closest('.turn')) return;
    cardDrag = { sheet: card.sheet, x: e.clientX, y: e.clientY };
  });
  window.addEventListener('pointermove', (e) => {
    if (!cardDrag) return;
    if (!cardMoved && Math.hypot(e.clientX - cardDrag.x, e.clientY - cardDrag.y) < 6) return;
    cardMoved = true;
    cardDrag.sheet.card.classList.add('drag');
    const box = $('mergeThumbs');
    const r = box.getBoundingClientRect();
    if (e.clientY < r.top + 30) box.scrollTop -= 12;
    else if (e.clientY > r.bottom - 30) box.scrollTop += 12;
    const under = document.elementFromPoint(e.clientX, e.clientY);
    const over = under && under.closest('#mergeThumbs .page-card');
    if (!over || over === cardDrag.sheet.card) return;
    const o = over.getBoundingClientRect();
    const from = sheets.indexOf(cardDrag.sheet), to = sheets.indexOf(over.sheet);
    // 옆 칸의 절반을 넘었을 때만 바꿔서 두 칸이 번갈아 떨리지 않게 함
    const sameRow = Math.abs(o.top - cardDrag.sheet.card.getBoundingClientRect().top) < 5;
    if (sameRow && (to > from ? e.clientX < o.left + o.width / 2 : e.clientX > o.left + o.width / 2)) return;
    sheets.splice(from, 1);
    sheets.splice(to, 0, cardDrag.sheet);
    renderMerge();
  });
  ['pointerup', 'pointercancel'].forEach((t) => window.addEventListener(t, () => {
    if (!cardDrag) return;
    cardDrag.sheet.card.classList.remove('drag');
    cardDrag = null;
  }));

  document.querySelectorAll('input[name=mergeBy]').forEach((r) => r.addEventListener('change', () => {
    if (byPage()) {
      sheets = items.flatMap(sheetsOf);
    } else {
      const same = sheets.map((s) => s.item.id + ':' + s.n + ':' + s.rot).join()
        === items.flatMap((it) => Array.from({ length: it.pages }, (_, i) => it.id + ':' + (i + 1) + ':0')).join();
      if (!same && !confirm('페이지에서 바꾼 순서, 회전, 뺀 페이지가 원래대로 돌아갑니다. 계속할까요?')) {
        document.querySelector('input[name=mergeBy][value=page]').checked = true;
        return;
      }
      sheets = [];
      mergeWatcher.disconnect();
    }
    renderMerge();
  }));

  function renderMerge() {
    const paged = byPage();
    document.querySelectorAll('[data-by]').forEach((e) => { e.hidden = e.dataset.by !== radio('mergeBy'); });
    $('mergeList').hidden = paged;
    $('mergePages').hidden = !paged || !items.length;
    if (paged) renderSheets(); else renderFiles();
    const pages = paged ? sheets.length : items.reduce((s, x) => s + x.pages, 0);
    const size = items.reduce((s, x) => s + x.bytes.length, 0);
    $('mergeSummary').textContent = !items.length ? '합칠 PDF나 사진을 넣어 주세요.'
      : '파일 ' + items.length + '개, 모두 ' + pages + '쪽 (' + mb(size) + ')';
    $('mergeWarn').hidden = size <= WARN_BYTES;
    $('mergeWarn').textContent = WARN_TEXT;
    $('btnMergeSave').disabled = $('btnMergeEdit').disabled = !pages;
  }

  function renderFiles() {
    const list = $('mergeList');
    list.textContent = '';
    items.forEach((it, i) => {
      const li = make('li', 'merge-item');
      li.dataset.id = it.id;
      const grip = make('span', 'grip', '☰');
      grip.title = '끌어서 순서 바꾸기';
      grip.setAttribute('aria-hidden', 'true');
      const img = make('img', 'thumb');
      img.alt = '';
      if (it.thumb) img.src = it.thumb;
      const info = make('div', 'info');
      const nm = make('span', 'nm', (i + 1) + '. ' + it.name);
      nm.title = it.name;
      info.append(nm, make('span', 'sub', (it.photo ? '사진' : it.pages + '쪽') + ' · ' + mb(it.bytes.length)));
      const btns = make('div', 'btns');
      const btn = (act, label, title, disabled) => {
        const b = make('button', 'ghost' + (act === 'del' ? ' danger' : ''), label);
        b.type = 'button';
        b.dataset.act = act;
        b.title = title;
        b.setAttribute('aria-label', it.name + ' ' + title);
        b.disabled = disabled;
        btns.append(b);
      };
      btn('up', '▲', '위로', i === 0);
      btn('down', '▼', '아래로', i === items.length - 1);
      btn('del', '✕', '빼기', false);
      li.append(grip, img, info, btns);
      list.append(li);
    });
  }

  $('mergeList').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-act]');
    if (!b) return;
    const id = +b.closest('li').dataset.id;
    const i = items.findIndex((x) => x.id === id);
    const act = b.dataset.act;
    const [it] = items.splice(i, 1);
    if (act === 'del') it.pdf.destroy();
    else items.splice(act === 'up' ? i - 1 : i + 1, 0, it);
    renderMerge();
    if (act !== 'del') { // 키보드로 계속 옮길 수 있게 초점 유지
      const li = $('mergeList').querySelector('li[data-id="' + id + '"]');
      const same = li.querySelector('[data-act=' + act + ']');
      (same.disabled ? li.querySelector('[data-act=' + (act === 'up' ? 'down' : 'up') + ']') : same).focus();
    }
  });

  // 끌어서 순서 바꾸기 (마우스, 손가락 공통)
  let drag = null;
  $('mergeList').addEventListener('pointerdown', (e) => {
    const grip = e.target.closest('.grip');
    if (!grip || drag) return;
    e.preventDefault();
    drag = { li: grip.closest('li'), pointer: e.pointerId };
    drag.li.classList.add('drag');
  });
  window.addEventListener('pointermove', (e) => {
    if (!drag || e.pointerId !== drag.pointer) return;
    const list = $('mergeList');
    const after = [...list.children].filter((x) => x !== drag.li)
      .find((x) => { const r = x.getBoundingClientRect(); return e.clientY < r.top + r.height / 2; }) || null;
    if (drag.li.nextElementSibling !== after) list.insertBefore(drag.li, after);
  });
  const endDrag = (e) => {
    if (!drag || e.pointerId !== drag.pointer) return;
    drag = null;
    const order = [...$('mergeList').children].map((x) => +x.dataset.id);
    items.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
    renderMerge();
  };
  window.addEventListener('pointerup', endDrag);
  window.addEventListener('pointercancel', endDrag);

  // 지금 화면의 순서 그대로. 파일 단위면 파일마다 모든 페이지
  const mergePlan = () => (byPage() ? sheets.map((s) => ({ src: items.indexOf(s.item), n: s.n, rot: s.rot }))
    : items.flatMap((it, src) => Array.from({ length: it.pages }, (_, i) => ({ src, n: i + 1, rot: 0 }))));
  const mergeName = (plan) => items[plan[0].src].name.replace(/\.[^.]+$/, '') + '_병합.pdf';
  const runMerge = (plan, shrink) => PdfOps.buildPdf(items.map((x) => x.bytes), plan, shrink);

  $('btnMergeSave').addEventListener('click', () => work('PDF 합치는 중...', async () => {
    const plan = mergePlan();
    const name = mergeName(plan);
    const { bytes, lostFields } = await runMerge(plan, W.shrinkOption());
    W.saveFile(bytes, name);
    const note = W.shrinkMessage(items.reduce((s, x) => s + x.bytes.length, 0), bytes.length);
    W.toast('다운로드했습니다: ' + name + note + (lostFields ? '. ' + LOST_TEXT : ''), lostFields ? 6000 : 3000);
  }));
  $('btnMergeEdit').addEventListener('click', () => {
    if (!W.confirmDiscard()) return;
    work('PDF 합치는 중...', async () => {
      const plan = mergePlan();
      const { bytes, lostFields } = await runMerge(plan);
      await W.showPdf(bytes, mergeName(plan));
      W.state.unsaved = true;
      await setMode('edit');
      W.toast(lostFields ? LOST_TEXT : '합친 PDF를 열었습니다. 편집한 뒤 PDF 저장을 눌러 주세요.', lostFields ? 6000 : 3500);
    });
  });
  bindDrop($('mergeDrop'), $('mergeFiles'), addMergeFiles);

  // ---------- 분할 ----------
  const split = { pdf: null, bytes: null, name: '', from: null, picked: new Set(), rot: {}, stamp: null };
  let thumbWatcher = null;

  // 편집 내용이 그대로면 다시 만들지 않음
  const editorStamp = () => ({ bytes: W.state.bytes, objects: JSON.stringify([W.state.objects, W.state.rot]) });

  function setSplitSource(pdf, bytes, name, from, stamp) {
    const sameDoc = from === 'editor' && split.from === 'editor' && split.stamp.bytes === stamp.bytes;
    if (split.pdf) split.pdf.destroy();
    Object.assign(split, { pdf, bytes, name, from, stamp });
    if (!sameDoc) { split.picked.clear(); split.rot = {}; } // 같은 PDF 에 글자만 더 넣었으면 고른 페이지를 유지
    $('splitDrop').hidden = true;
    $('splitCard').hidden = false;
    $('splitName').textContent = $('splitName').title = name + ' (' + pdf.numPages + '쪽)' + (from === 'editor' ? ' · 편집 내용 포함' : '');
    $('splitChunk').max = pdf.numPages;
    $('splitWarn').hidden = bytes.length <= WARN_BYTES;
    $('splitWarn').textContent = WARN_TEXT;
    buildThumbs();
    updateSplit();
  }

  async function useEditorPdf() {
    const stamp = editorStamp();
    await work('PDF 준비 중...', async () => {
      const { bytes, fallbackNames } = await W.buildEditedPdf();
      setSplitSource(await W.readPdf(bytes), bytes, W.state.fileName, 'editor', stamp);
      if (fallbackNames.size) W.toast(W.fallbackMessage(fallbackNames), 6000);
    });
  }

  async function enterSplit() {
    $('btnSplitEditor').hidden = !(W.state.pdf && split.from === 'file');
    if (!W.state.pdf || split.from === 'file') return;
    const now = editorStamp();
    if (split.stamp && split.stamp.bytes === now.bytes && split.stamp.objects === now.objects) return;
    await useEditorPdf();
  }

  async function openSplitFile(file) {
    if (!file) return;
    W.busy(true, 'PDF 여는 중...');
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      setSplitSource(await W.readPdf(bytes), bytes, file.name, 'file', null);
      $('btnSplitEditor').hidden = !W.state.pdf;
    } catch (e) {
      console.error(e);
      W.toast(W.openErrorMessage(e), 4000);
    } finally {
      W.busy(false);
    }
  }
  bindDrop($('splitDrop'), $('splitFile'), (fs) => openSplitFile(fs[0]));
  $('btnSplitOpen').addEventListener('click', () => $('splitFile').click());
  $('btnSplitEditor').addEventListener('click', async () => {
    await useEditorPdf();
    $('btnSplitEditor').hidden = split.from !== 'file';
  });

  function turnSplit(cards) {
    cards.forEach((c) => {
      split.rot[c.dataset.page] = ((split.rot[c.dataset.page] || 0) + 90) % 360;
      c.redraw();
    });
    clearResults();
  }
  $('btnSplitTurnAll').addEventListener('click', () => turnSplit([...$('thumbs').children]));

  function buildThumbs() {
    const box = $('thumbs');
    box.textContent = '';
    box.scrollTop = 0;
    if (thumbWatcher) thumbWatcher.disconnect();
    thumbWatcher = watcherFor(box);
    for (let n = 1; n <= split.pdf.numPages; n++) {
      const card = pageCard(n + '쪽', () => split.pdf, n, () => split.rot[n], () => turnSplit([card]));
      card.dataset.page = card.firstChild.dataset.page = n;
      box.append(card);
      thumbWatcher.observe(card);
    }
  }
  $('thumbs').addEventListener('click', (e) => {
    const b = e.target.closest('.page-thumb');
    if (!b || radio('splitHow') !== 'pick') return;
    const n = +b.dataset.page;
    if (!split.picked.delete(n)) split.picked.add(n);
    updateSplit();
  });
  $('btnPickAll').addEventListener('click', () => { for (let n = 1; n <= split.pdf.numPages; n++) split.picked.add(n); updateSplit(); });
  $('btnPickNone').addEventListener('click', () => { split.picked.clear(); updateSplit(); });

  // 지금 설정대로면 나올 묶음. 아직 정하지 않았으면 빈 목록, 잘못 적었으면 Error
  function currentGroups() {
    const how = radio('splitHow');
    const count = split.pdf.numPages;
    if (how === 'pick') return split.picked.size ? [[...split.picked].sort((a, b) => a - b)] : [];
    if (how === 'chunk') return PdfOps.chunkPages(count, Number($('splitChunk').value));
    return $('splitRanges').value.trim() ? PdfOps.parseRanges($('splitRanges').value, count) : [];
  }

  function updateSplit() {
    const how = radio('splitHow');
    document.querySelectorAll('[data-how]').forEach((e) => { e.hidden = e.dataset.how !== how; });
    $('btnPickAll').hidden = $('btnPickNone').hidden = how !== 'pick';
    clearResults();
    let groups = [];
    let error = '';
    if (split.pdf) { try { groups = currentGroups(); } catch (e) { error = e.message; } }
    $('splitSummary').classList.toggle('err', !!error);
    $('splitSummary').textContent = error || (!split.pdf ? '나눌 PDF를 먼저 열어 주세요.'
      : !groups.length ? (how === 'pick' ? '뽑을 페이지를 골라 주세요.' : '나눌 범위를 적어 주세요.')
        : how === 'pick' ? '고른 ' + groups[0].length + '쪽을 PDF 1개로 저장합니다.'
          : 'PDF ' + groups.length + '개로 나눕니다.');
    $('splitOut').hidden = groups.length < 2;
    $('btnSplitSave').disabled = !groups.length;
    $('btnSplitSave').textContent = how === 'pick' ? '뽑아서 저장' : '나눠서 저장';

    const partOf = new Map(); // 페이지 → 들어가는 파일 번호들
    groups.forEach((g, i) => g.forEach((n) => partOf.set(n, (partOf.get(n) || []).concat(i + 1))));
    $('thumbs').querySelectorAll('.page-thumb').forEach((b) => {
      const n = +b.dataset.page;
      const parts = partOf.get(n);
      b.classList.toggle('on', !!parts);
      b.disabled = how !== 'pick';
      if (how === 'pick') b.setAttribute('aria-pressed', String(!!parts)); else b.removeAttribute('aria-pressed');
      b.setAttribute('aria-label', n + '쪽');
      const cap = b.querySelector('.cap');
      cap.textContent = n;
      if (parts && how !== 'pick') cap.append(' · ', make('b', '', '파일 ' + parts.join(', ')));
    });
  }
  document.querySelectorAll('input[name=splitHow]').forEach((r) => r.addEventListener('change', updateSplit));
  $('splitRanges').addEventListener('input', updateSplit);
  $('splitChunk').addEventListener('input', updateSplit);

  const savedWay = document.querySelector('input[name=splitSave][value="' + (W.store.get('pe.splitSave', 'zip') === 'each' ? 'each' : 'zip') + '"]');
  savedWay.checked = true;
  document.querySelectorAll('input[name=splitSave]').forEach((r) => r.addEventListener('change', () => {
    W.store.set('pe.splitSave', radio('splitSave'));
    clearResults();
  }));

  function clearResults() {
    $('splitResults').hidden = true;
    $('splitResultList').textContent = '';
  }
  function showResults(files) {
    const list = $('splitResultList');
    list.textContent = '';
    files.forEach((f) => {
      const li = make('li');
      const nm = make('span', '', f.name);
      nm.title = f.name;
      const b = make('button', 'ghost small', '받기');
      b.type = 'button';
      b.setAttribute('aria-label', f.name + ' 받기');
      b.addEventListener('click', () => W.saveFile(f.bytes, f.name));
      li.append(nm, b);
      list.append(li);
    });
    $('splitResults').hidden = false;
  }

  $('btnSplitSave').addEventListener('click', () => work('PDF 나누는 중...', async () => {
    const groups = currentGroups();
    const names = PdfOps.partNames(split.name, groups);
    const { files, lostFields } = await PdfOps.splitPdf(split.bytes, groups, split.rot, W.shrinkOption());
    const parts = files.map((bytes, i) => ({ name: names[i], bytes }));
    let done;
    if (parts.length === 1) {
      W.saveFile(parts[0].bytes, parts[0].name);
      done = '다운로드했습니다: ' + parts[0].name;
    } else if (radio('splitSave') === 'zip') {
      const name = PdfOps.baseName(split.name) + '_분할.zip';
      W.saveFile(PdfOps.makeZip(parts), name, 'application/zip');
      done = '다운로드했습니다: ' + name + ' (PDF ' + parts.length + '개)';
    } else {
      showResults(parts);
      for (const p of parts) { // 한꺼번에 시작하면 일부가 무시되므로 간격을 둠
        W.saveFile(p.bytes, p.name);
        await new Promise((r) => setTimeout(r, 350));
      }
      done = 'PDF ' + parts.length + '개를 다운로드했습니다.';
    }
    if (W.shrinkOption()) done += ' 모두 ' + mb(files.reduce((s, f) => s + f.length, 0)) + '입니다.';
    W.toast(done + (lostFields ? ' ' + LOST_TEXT : ''), lostFields ? 6000 : 3000);
  }));

  renderMerge();
  updateSplit();
})();

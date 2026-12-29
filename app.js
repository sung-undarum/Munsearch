import * as db from './store.js';
import { parseLinks, listLink, fetchImage, fetchJson, pageUrl, RESULT_NAME, getKey, setKey, hasBuiltInKey } from './drive.js';
import { index, search, norm } from './search.js';
import { makePreview } from './preview.js';
import { MODELS, claudeKey, claudeModel, claudeAuto, claudeSpent, setClaude, readWithClaude } from './claude.js';

// 옛 화면(index.html)에 새 코드가 얹혔으면 화면을 새로 받아 다시 연다
const V = '1.2.0';
if (document.documentElement.dataset.v !== V && navigator.onLine && sessionStorage.getItem('renewed') !== V) {
  sessionStorage.setItem('renewed', V);
  await Promise.allSettled(['./', 'index.html', 'styles.css'].map((f) => fetch(f, { cache: 'reload' })));
  location.reload();
  await new Promise(() => {});
}

const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...kids) => { const e = Object.assign(document.createElement(tag), props); e.append(...kids); return e; };
const PAGE = 60;

const sources = new Map();
const images = new Map(); // id → { im, ix }
let results = [], shown = 0, picking = null, paused = false;

/* ---------- 알림 ---------- */
let toastTimer;
function toast(text) {
  const t = $('toast');
  t.textContent = text;
  if (t.matches(':popover-open')) t.hidePopover();
  t.showPopover(); // 열려 있는 대화상자보다 위에 보이도록
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.hidePopover(), 3500);
}
const say = (id, text, bad = false) => { $(id).textContent = text; $(id).classList.toggle('bad', bad); };

/* ---------- 글자 인식 대기열 ---------- */
const phone = navigator.maxTouchPoints > 0 && Math.min(screen.width, screen.height) < 700;
const POOL = phone ? 1 : Math.max(1, Math.min(3, Math.floor((navigator.hardwareConcurrency || 4) / 3)));
const workers = [];
const busy = new Set();
let round = { total: 0, done: 0 }, failures = 0, wake = null, retry = 0, waits = 0;

const CLAUDE_POOL = phone ? 4 : 8;
const again = new Set(); // Claude로 다시 읽을 이미지. 새 결과가 나올 때까지 지금 결과로 계속 찾을 수 있다
const local = new Set(); // Claude가 못 읽어서 이 기기에서 읽을 이미지

const queued = (im) => im.status === 'wait' || again.has(im.id);
const byClaude = (im) => again.has(im.id) || (claudeAuto() && !local.has(im.id));
const waiting = () => [...images.values()].filter(({ im }) => queued(im) && !busy.has(im.id));
const later = new Map(); // 받지 못한 이미지는 뒤로 미뤄 다른 이미지를 막지 않게 한다
const next = (claude) => waiting().filter(({ im }) => byClaude(im) === claude).reduce((a, b) => (a && (later.get(a.im.id) || 0) <= (later.get(b.im.id) || 0) ? a : b), undefined);

function ask(slot, blob) {
  const w = (workers[slot] ??= new Worker('ocr-worker.js', { type: 'module' }));
  return new Promise((ok, no) => {
    w.onmessage = ({ data }) => (data.error ? no(new Error(data.error)) : ok(data));
    w.onerror = () => { w.terminate(); workers[slot] = null; no(new Error('글자 인식기를 시작하지 못했습니다.')); };
    w.postMessage({ n: 0, blob });
  });
}

const running = new Set();
function pump() {
  if (!paused && getKey()) for (const [claude, n] of [[false, POOL], [true, CLAUDE_POOL]]) for (let s = 0; s < n; s++) if (!running.has(`${claude}${s}`) && next(claude)) loop(claude, s);
  showWork();
}

async function claudeRead(blob) {
  let img;
  try { img = await createImageBitmap(blob); } catch { throw new Error('브라우저가 열 수 없는 이미지 형식입니다.'); }
  return { result: await readWithClaude(img), preview: await makePreview(img) };
}

// 줄이 바뀌면 화면에 있는 결과의 줄 번호도 다시 맞춘다
function rehit(im, ix) {
  const r = results.find((x) => x.im === im);
  if (!r) return;
  r.hit = search([{ im, ix }], $('q').value).results[0]?.hit || new Set();
  if ($('viewer').open && results[at]?.im === im) openViewer(at);
}

async function loop(claude, slot) {
  const me = `${claude}${slot}`;
  running.add(me);
  wake ??= navigator.wakeLock?.request('screen').catch(() => null);
  while (!paused) {
    const item = next(claude);
    if (!item) break;
    const { im } = item;
    busy.add(im.id);
    showWork();
    try {
      const blob = await fetchImage(im);
      const { result, preview } = await (claude ? claudeRead(blob) : ask(slot, blob));
      if (images.get(im.id)?.im === im) { // 그사이 폴더를 지웠으면 저장하지 않는다
        Object.assign(im, { status: 'done', error: '', w: result.width, h: result.height, lines: result.lines, by: claude ? 'claude' : '' });
        again.delete(im.id);
        await db.saveResult(im, preview);
        item.ix = index(im);
        dropPreview(im.id);
        rehit(im, item.ix);
      }
      failures = waits = 0;
    } catch (e) {
      if (e.kind === 'busy') later.set(im.id, (later.get(im.id) || 0) + 1);
      if (e.kind === 'key' || e.kind === 'account' || (e.kind === 'busy' && ++failures >= 3)) {
        // 계속 보내면 제한만 길어지므로 멈춘다. 남은 이미지는 대기 상태로 둔다.
        paused = true;
        toast(e.message);
        // 붐비거나 막힌 것이면 간격을 늘려 가며 알아서 다시 해 본다
        if (e.kind === 'busy' && !retry) retry = setTimeout(() => { retry = 0; if (paused) { paused = false; failures = 0; pump(); } }, Math.min(15, 2 ** waits++) * 60000);
      } else if (again.has(im.id)) { // 다시 읽기에 실패해도 있던 결과는 그대로 둔다
        if (e.kind !== 'busy') { again.delete(im.id); toast(`${im.name}: ${e.message}`); }
      } else if (e.kind === 'unread') {
        local.add(im.id);
        pump();
      } else if (e.kind !== 'busy' && images.has(im.id)) {
        im.status = 'error';
        im.error = e.message;
        await db.put('images', im);
      }
    }
    busy.delete(im.id);
    if (claude && $('viewer').open && results[at]?.im === im && !again.has(im.id)) { $('vClaude').disabled = false; $('vClaude').textContent = 'Claude로 다시 읽기'; }
    if (!queued(im)) { round.done++; refreshSoon(); }
    showWork();
  }
  running.delete(me);
  if (!running.size) { (await wake)?.release?.(); wake = null; }
  showWork();
}

function showWork() {
  if (!paused && retry) { clearTimeout(retry); retry = 0; }
  const left = waiting().length + busy.size;
  if (!left) round = { total: 0, done: 0 };
  round.total = Math.max(round.total, round.done + left);
  $('work').hidden = !left;
  $('workBar').max = round.total || 1;
  $('workBar').value = round.done;
  $('workText').textContent = paused ? `${retry ? '잠시 뒤 이어서 읽습니다' : '멈춤'}. ${left}장 남음` : `글자 읽는 중 ${round.done}/${round.total}`;
  $('workClaude').hidden = !claudeKey() || claudeAuto() || !waiting().some(({ im }) => !byClaude(im));
  $('workBtn').textContent = paused ? '이어서 하기' : '잠시 멈춤';
}
$('workBtn').onclick = () => {
  if (paused && !getKey()) return openSettings('이어서 하려면 API 키가 필요합니다.');
  paused = !paused;
  failures = 0;
  pump();
};

const cost = (n) => { const c = n * MODELS[claudeModel()].each; return c < 0.01 ? '1센트 미만' : `약 $${c.toFixed(2)}`; };
const agree = (n) => confirm(`${n}장을 Claude ${MODELS[claudeModel()].name}로 읽을까요?\n\n예상 비용은 ${cost(n)}이고, 이미지가 Anthropic 서버로 전송됩니다.`);
$('workClaude').onclick = () => {
  if (!agree(waiting().length)) return;
  setClaude({ auto: true });
  paused = false;
  failures = 0;
  toast('이제 새 이미지는 Claude로 읽습니다. 설정에서 끌 수 있습니다.');
  pump();
};
function reread(ims) {
  ims.forEach((im) => again.add(im.id));
  paused = false;
  failures = 0;
  pump();
}

/* ---------- 폴더 ---------- */
async function syncSource(link, onProgress) {
  const found = await listLink(link, onProgress);
  const keep = new Set(found.images.map((f) => f.id));
  const changed = [];
  // 같은 내용의 이미지는 파일이 달라도(복사본, 다른 폴더) 이미 읽은 결과를 그대로 쓴다
  const known = new Map([...images.values()].filter(({ im }) => im.status === 'done').map(({ im }) => [im.stamp, im]));
  // Drive 폴더에 인식 결과 파일이 있으면 그것부터 쓴다. 내용(md5)이 같은 이미지에만 적용된다.
  if (found.images.some((f) => !known.has(f.stamp))) for (const file of found.saved) {
    try {
      for (const i of checked(await fetchJson(file)).images) if (i.status === 'done' && i.stamp && !known.has(i.stamp)) known.set(i.stamp, i);
    } catch (e) { if (e.kind === 'key') throw e; /* 손상된 파일이면 직접 읽으면 된다 */ }
  }
  let reused = 0;
  for (const f of found.images) {
    const old = images.get(f.id)?.im, twin = known.get(f.stamp);
    const from = [...new Set([...(old?.sources || []), link.id])];
    const im = old && old.stamp === f.stamp ? Object.assign(old, f, { sources: from }) 
      : twin ? { ...f, sources: from, status: 'done', w: twin.w, h: twin.h, lines: twin.lines, by: twin.by || '' }
      : { ...f, sources: from, status: 'wait', lines: [] };
    if (im !== old) { dropPreview(im.id); if (twin) reused++; }
    images.set(im.id, { im, ix: index(im) });
    changed.push(im);
  }
  await db.put('images', ...changed);
  await detach(link.id, keep);
  const s = { id: link.id, rk: link.rk, name: found.name, folder: found.folder, skipped: found.skipped };
  sources.set(s.id, s);
  await db.put('sources', s);
  return { ...found, reused };
}

async function detach(sid, keep = new Set()) {
  const gone = [], changed = [];
  for (const { im } of images.values()) {
    if (!im.sources.includes(sid) || keep.has(im.id)) continue;
    im.sources = im.sources.filter((x) => x !== sid);
    (im.sources.length ? changed : gone).push(im);
  }
  gone.forEach((im) => { images.delete(im.id); again.delete(im.id); dropPreview(im.id); });
  await db.removeImages(gone.map((im) => im.id));
  await db.put('images', ...changed);
}

$('addForm').onsubmit = async (e) => {
  e.preventDefault();
  const links = parseLinks($('links').value);
  if (!links.length) return say('addMsg', 'Google Drive 폴더나 파일 링크를 넣어 주세요.', true);
  if (!getKey()) return openSettings('링크를 읽으려면 먼저 API 키를 넣어 주세요.');
  $('addBtn').disabled = true;
  const notes = [], failed = [];
  for (const l of links) {
    try {
      say('addMsg', '이미지 찾는 중…');
      const r = await syncSource(l, (n) => say('addMsg', `이미지 찾는 중… ${n}장`));
      notes.push(`${r.name}: 이미지 ${r.images.length}장${r.reused ? ` (${r.reused}장은 이미 읽은 결과 사용)` : ''}${r.skipped ? `, 다른 파일 ${r.skipped}개는 건너뜀` : ''}`);
    } catch (err) {
      failed.push({ l, err });
    }
  }
  $('addBtn').disabled = false;
  $('links').value = failed.map(({ l }) => `https://drive.google.com/open?id=${l.id}${l.rk ? `&resourcekey=${l.rk}` : ''}`).join('\n');
  say('addMsg', [...notes, ...new Set(failed.map(({ err }) => err.message))].join('\n'), failed.length > 0);
  navigator.storage?.persist?.();
  paused = false;
  render();
  pump();
  if (!failed.length) { $('sources').close(); toast(notes.join(' / ')); }
};

function drawSources() {
  $('sourceList').replaceChildren(...[...sources.values()].map((s) => {
    const mine = [...images.values()].filter(({ im }) => im.sources.includes(s.id));
    const n = (st) => mine.filter(({ im }) => im.status === st).length;
    const info = `이미지 ${mine.length}장${n('wait') ? `, ${n('wait')}장 대기` : ''}${n('error') ? `, ${n('error')}장 실패` : ''}`;
    const again = el('button', { type: 'button', textContent: '새로고침' });
    again.onclick = async () => {
      again.disabled = true;
      again.textContent = '확인 중…';
      try {
        const before = new Set(images.keys());
        const r = await syncSource(s);
        for (const { im } of images.values()) if (im.sources.includes(s.id) && im.status === 'error') im.status = 'wait';
        toast(`새 이미지 ${r.images.filter((f) => !before.has(f.id)).length}장`);
        paused = false;
      } catch (e) { toast(e.message); }
      render();
      pump();
    };
    const out = el('button', { type: 'button', textContent: '결과 파일 저장', disabled: !n('done') });
    out.onclick = () => { exportResults([s], mine.map(({ im }) => im)); toast('이 파일을 Drive 폴더에 넣어 두면 다른 기기는 다시 읽지 않습니다.'); };
    const go = el('a', { href: s.folder ? `https://drive.google.com/drive/folders/${s.id}${s.rk ? `?resourcekey=${s.rk}` : ''}` : pageUrl(s), target: '_blank', rel: 'noopener', textContent: 'Drive에서 열기' });
    const del = el('button', { type: 'button', textContent: '목록에서 빼기' });
    del.onclick = async () => {
      if (!confirm(`'${s.name}'의 인식 결과를 이 기기에서 지울까요? Drive의 파일은 그대로 남습니다.`)) return;
      sources.delete(s.id);
      await db.removeSource(s.id);
      await detach(s.id);
      render();
      showWork();
    };
    const reason = mine.find(({ im }) => im.status === 'error')?.im.error;
    return el('li', {}, el('div', {}, el('b', { textContent: s.name }), el('span', { className: 'hint', textContent: info + (reason ? ` (${reason})` : '') }), go), again, ...(s.folder ? [out] : []), del);
  }));
}

/* ---------- 미리보기 ---------- */
const previews = new Map();
const previewUrl = (id) => {
  if (!previews.has(id)) previews.set(id, db.preview(id).then((b) => b || remake(id)).then((b) => (b ? URL.createObjectURL(b) : '')));
  return previews.get(id);
};
// 결과만 가져온 이미지는 미리보기가 없다. 글자는 다시 읽지 않고 그림만 한 장씩 받아 만든다.
let remaking = Promise.resolve();
const remake = (id) => (remaking = remaking.then(async () => {
  const im = images.get(id)?.im;
  if (!im || !getKey()) { previews.delete(id); return null; }
  try {
    const b = await makePreview(await createImageBitmap(await fetchImage(im)));
    if (images.get(id)?.im === im) await db.savePreview(id, b);
    return b;
  } catch { previews.delete(id); return null; }
}));
function dropPreview(id) {
  previews.get(id)?.then((u) => u && URL.revokeObjectURL(u));
  previews.delete(id);
  originals.delete(id);
}
const lazy = new IntersectionObserver((es) => es.forEach(async (e) => {
  if (!e.isIntersecting) return;
  lazy.unobserve(e.target);
  const url = await previewUrl(e.target.dataset.id);
  if (url) e.target.src = url;
}), { rootMargin: '400px' });

const hitBox = (l, im) => {
  const [a, b, c, d] = l.box, h = el('span', { className: 'hit' });
  h.style.cssText = `left:${(a / im.w) * 100}%;top:${(b / im.h) * 100}%;width:${((c - a) / im.w) * 100}%;height:${((d - b) / im.h) * 100}%`;
  return h;
};

// 어두운 캡처에서는 형광펜을 곱하기로 칠하면 보이지 않는다
function markTone(img, box) {
  const c = el('canvas', { width: 8, height: 8 }), x = c.getContext('2d');
  x.drawImage(img, 0, 0, 8, 8);
  const d = x.getImageData(0, 0, 8, 8).data;
  let s = 0;
  for (let i = 0; i < d.length; i += 4) s += d[i] + d[i + 1] + d[i + 2];
  box.classList.toggle('dark', s / 192 < 110);
}

/* ---------- 보는 방법 ---------- */
const look = { order: 'new', view: 'image', cols: '' };
for (const k of Object.keys(look)) {
  const s = $(k);
  s.value = localStorage.getItem(`look.${k}`) ?? look[k];
  if (s.selectedIndex < 0) s.value = look[k];
  look[k] = s.value;
  s.onchange = () => { look[k] = s.value; localStorage.setItem(`look.${k}`, s.value); render(); };
}
const monthOf = (t) => { const d = new Date(t); return t ? `${d.getFullYear()}-${d.getMonth()}` : ''; };
const timeText = (t, opt) => new Date(t).toLocaleString('ko-KR', opt);

/* ---------- 검색 결과 ---------- */
const terms = () => $('q').value.trim().split(/\s+/).map(norm).filter(Boolean);

// 띄어쓰기를 무시하고 찾은 자리를 원래 문장에서 표시한다
function marked(text) {
  const map = [];
  let key = '';
  [...text].forEach((ch, i) => { for (const c of norm(ch).replace(/[^\p{L}\p{N}]/gu, '')) { key += c; map.push(i); } });
  const chars = [...text], on = new Set();
  for (const t of terms()) for (let p = key.indexOf(t); p >= 0; p = key.indexOf(t, p + 1)) for (let i = map[p]; i <= map[p + t.length - 1]; i++) on.add(i);
  const out = [];
  for (let i = 0; i < chars.length;) {
    let j = i;
    while (j < chars.length && on.has(j) === on.has(i)) j++;
    const part = chars.slice(i, j).join('');
    out.push(on.has(i) ? el('mark', { textContent: part }) : part);
    i = j;
  }
  return out;
}

function card({ im, hit, t }, i) {
  const [first] = hit, only = look.view === 'text';
  const img = el('img', { alt: '', decoding: 'async' });
  img.dataset.id = im.id;
  const strip = el('span', { className: 'strip' }, img, ...[...hit].map((n) => hitBox(im.lines[n], im)));
  img.width = im.w; img.height = im.h;
  img.onload = () => markTone(img, strip);
  const tall = (im.h / im.w) * 100; // 카드 너비를 100으로 본 이미지 높이
  const mid = first === undefined ? 0 : ((im.lines[first].box[1] + im.lines[first].box[3]) / 2 / im.w) * 100;
  strip.style.setProperty('--y', tall <= 100 ? (100 - tall) / 2 : -Math.min(tall - 100, Math.max(0, mid - 50)));
  const many = only ? 8 : 3;
  const text = first === undefined ? im.lines.slice(0, many).map((l) => l.text).join(' ') : [...hit].slice(0, many).map((n) => im.lines[n].text).join(' … ');
  const b = el('button', { type: 'button', className: 'card' },
    ...(only ? [] : [el('span', { className: 'shot' }, strip)]),
    el('span', { className: 'cap' }, el('span', {}, ...(text ? marked(text) : ['읽은 글자 없음'])), ...(t ? [el('time', { textContent: timeText(t, { month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit' }) })] : []), el('small', { textContent: im.name })));
  if (picking) b.setAttribute('aria-pressed', picking.has(im.id));
  b.onclick = () => {
    if (!picking) return openViewer(i);
    picking.has(im.id) ? picking.delete(im.id) : picking.add(im.id);
    b.setAttribute('aria-pressed', picking.has(im.id));
    drawTray();
  };
  if (!only) lazy.observe(img);
  return b;
}

let months = null, last; // 달마다 몇 장인지. 비슷한 글자로 찾았을 때는 비슷한 순서가 중요하므로 나누지 않는다
function heading(t) {
  const d = new Date(t), y = t ? d.getFullYear() : 0, out = [];
  if (t && (last === undefined || !last || new Date(last).getFullYear() !== y)) out.push(el('h2', { className: 'year', textContent: `${y}년` }));
  out.push(el('h3', { className: 'month' }, t ? `${d.getMonth() + 1}월` : '날짜 모름', el('span', { textContent: `${months.get(monthOf(t))}장` })));
  return out;
}
function addPage() {
  $('grid').append(...results.slice(shown, shown + PAGE).flatMap((r, k) => {
    const head = months && (last === undefined || monthOf(last) !== monthOf(r.t)) ? heading(r.t) : [];
    last = r.t;
    return [...head, card(r, shown + k)];
  }));
  shown = Math.min(results.length, shown + PAGE);
}
new IntersectionObserver((e) => { if (e[0].isIntersecting && shown < results.length) addPage(); }, { rootMargin: '800px' }).observe($('more'));

function render(keep = 0) {
  const none = !sources.size;
  $('start').hidden = !none;
  $('summary').hidden = none;
  $('q').disabled = none;
  (none ? $('startSlot') : $('sourcesSlot')).append($('addForm')); // 첫 화면과 폴더 관리가 같은 입력칸을 쓴다
  const f = $('filter'), now = f.value;
  f.hidden = sources.size < 2;
  f.replaceChildren(el('option', { value: '', textContent: '모든 폴더' }), ...[...sources.values()].map((s) => el('option', { value: s.id, textContent: s.name })));
  f.value = sources.has(now) ? now : '';
  const pool = [...images.values()].filter(({ im }) => im.status === 'done' && (!f.value || im.sources.includes(f.value)));
  const r = search(pool, $('q').value);
  results = r.results;
  for (const x of results) x.t = images.get(x.im.id).ix.t;
  months = null;
  last = undefined;
  if (!r.fuzzy) {
    const way = look.order === 'old' ? 1 : -1;
    results.sort((a, b) => !a.t - !b.t || (a.t - b.t) * way || a.im.name.localeCompare(b.im.name, 'ko', { numeric: true }) * way);
    months = new Map();
    for (const x of results) months.set(monthOf(x.t), (months.get(monthOf(x.t)) || 0) + 1);
  }
  $('grid').className = `grid ${look.view}`;
  $('grid').style.gridTemplateColumns = look.cols ? `repeat(${+look.cols}, minmax(0, 1fr))` : '';
  const asked = terms().length > 0;
  $('count').textContent = !asked ? `이미지 ${results.length}장`
    : r.fuzzy ? (results.length ? `똑같은 글자는 없고, 비슷한 글자가 있는 이미지 ${results.length}장` : '찾는 글자가 있는 이미지가 없습니다.')
    : results.length ? `${results.length}장 찾음` : '찾는 글자가 있는 이미지가 없습니다.';
  $('selectBtn').hidden = !results.length || !!picking;
  $('grid').replaceChildren();
  shown = 0;
  do addPage(); while (shown < Math.min(keep, results.length));
  if ($('sources').open) drawSources();
}

let soon;
function refreshSoon() { // 인식이 끝날 때마다 다시 그리면 화면이 흔들리므로 모아서 한다
  soon ??= setTimeout(() => {
    soon = null;
    if ($('viewer').open || picking) return refreshSoon();
    const y = scrollY;
    render(shown);
    scrollTo(0, y);
  }, 1200);
}
let typing;
$('q').oninput = () => { clearTimeout(typing); typing = setTimeout(() => { scrollTo(0, 0); render(); }, 120); };
$('q').onkeydown = (e) => { if (e.key === 'Enter' && !e.isComposing) $('q').blur(); };
$('filter').onchange = () => render();

/* ---------- 이미지 파일 ---------- */
const originals = new Map();
function original(im) {
  if (!originals.has(im.id)) {
    const p = fetchImage(im, true);
    originals.set(im.id, p);
    p.catch(() => originals.delete(im.id));
    if (originals.size > 12) originals.delete(originals.keys().next().value);
  }
  return originals.get(im.id);
}
const asFile = async (im) => { const b = await original(im); return new File([b], im.name, { type: b.type }); };

function save(blob, name) {
  const a = el('a', { href: URL.createObjectURL(blob), download: name });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}

async function share(files, ims) {
  if (navigator.canShare?.({ files })) {
    try { await navigator.share({ files }); } catch (e) {
      if (e.name === 'NotAllowedError') toast('이미지를 준비했습니다. 공유를 한 번 더 눌러 주세요.');
      else if (e.name !== 'AbortError') toast('공유하지 못했습니다.');
    }
    return;
  }
  await navigator.clipboard.writeText(ims.map(pageUrl).join('\n'));
  toast('이 브라우저는 이미지 공유를 지원하지 않아 Drive 링크를 복사했습니다.');
}

async function toPng(blob) {
  if (blob.type === 'image/png') return blob;
  const b = await createImageBitmap(blob), c = new OffscreenCanvas(b.width, b.height);
  c.getContext('2d').drawImage(b, 0, 0);
  return c.convertToBlob({ type: 'image/png' });
}

const guard = (btn, fn) => { btn.onclick = async () => { btn.disabled = true; try { await fn(); } catch (e) { toast(e.message || '실패했습니다.'); } btn.disabled = false; }; };

/* ---------- 크게 보기 ---------- */
let at = -1;
const meter = document.createElement('canvas').getContext('2d');
meter.font = '100px "Malgun Gothic",sans-serif';

function openViewer(i) {
  at = i;
  const { im, hit } = results[i];
  $('vName').textContent = im.name;
  $('vWhen').textContent = results[i].t ? timeText(results[i].t, { dateStyle: 'long', timeStyle: 'short' }) : '';
  $('vPrev').disabled = i === 0;
  $('vNext').disabled = i === results.length - 1;
  $('vDrive').href = pageUrl(im);
  $('vText').disabled = !im.lines.length;
  $('vClaude').hidden = !claudeKey();
  $('vClaude').disabled = again.has(im.id);
  $('vClaude').textContent = again.has(im.id) ? 'Claude로 읽는 중…' : 'Claude로 다시 읽기';
  say('vState', '원본 불러오는 중…');
  const img = el('img', { alt: im.name });
  img.width = im.w; img.height = im.h;
  img.onload = () => markTone(img, $('page'));
  $('page').className = im.w > im.h ? 'page wide' : 'page';
  $('page').replaceChildren(img, ...[...hit].map((n) => hitBox(im.lines[n], im)), ...im.lines.map((l) => {
    // 이미지 위에 투명한 글자를 겹쳐, 끌어서 선택하고 복사할 수 있게 한다
    const [a, b, c, d] = l.box, size = (d - b) * 0.8;
    const t = el('div', { className: 't', textContent: l.text });
    t.style.cssText = `left:${(a / im.w) * 100}%;top:${((b + (d - b) * 0.1) / im.h) * 100}%;font:${(size / im.w) * 100}cqw/1 "Malgun Gothic",sans-serif;transform:scaleX(${(c - a) / ((meter.measureText(l.text).width * size) / 100 || 1)})`;
    return t;
  }));
  $('vBy').hidden = im.by !== 'claude';
  $('vLines').replaceChildren(...(im.lines.length ? im.lines.map((l, n) => el('div', {}, ...(hit.has(n) ? marked(l.text) : [l.text]))) : [el('p', { className: 'hint', textContent: '읽은 글자가 없습니다.' })]));
  if (!$('viewer').open) { $('viewer').showModal(); history.pushState({ viewer: 1 }, ''); }
  $('page').querySelector('.hit')?.scrollIntoView({ block: 'center' });
  if (!hit.size) document.querySelector('.stage').scrollTop = 0;
  let full = false;
  previewUrl(im.id).then((u) => { if (u && !full) img.src = u; });
  original(im).then((b) => {
    if (results[at]?.im !== im) return;
    full = true;
    const u = URL.createObjectURL(b);
    img.addEventListener('load', () => URL.revokeObjectURL(u), { once: true });
    img.src = u;
    say('vState', '');
  }).catch((e) => { if (results[at]?.im === im) say('vState', `원본을 불러오지 못했습니다. ${e.message}`, true); });
}
$('vPrev').onclick = () => openViewer(at - 1);
$('vNext').onclick = () => openViewer(at + 1);
$('viewer').onkeydown = (e) => {
  if (e.key === 'ArrowLeft' && at > 0) openViewer(at - 1);
  if (e.key === 'ArrowRight' && at < results.length - 1) openViewer(at + 1);
};
$('viewer').onclose = () => { at = -1; if (history.state?.viewer) history.back(); };
addEventListener('popstate', () => { if ($('viewer').open) $('viewer').close(); }); // 폰의 뒤로 가기로 닫기

guard($('vDown'), async () => { const { im } = results[at]; save(await original(im), im.name); });
guard($('vShare'), async () => { const { im } = results[at]; await share([await asFile(im)], [im]); });
guard($('vCopy'), async () => {
  const { im } = results[at];
  if (!window.ClipboardItem) throw new Error('이 브라우저는 이미지 복사를 지원하지 않습니다.');
  await navigator.clipboard.write([new ClipboardItem({ 'image/png': original(im).then(toPng) })]);
  toast('이미지를 복사했습니다.');
});
$('vClaude').onclick = () => { reread([results[at].im]); $('vClaude').disabled = true; $('vClaude').textContent = 'Claude로 읽는 중…'; };
guard($('vText'), async () => { await navigator.clipboard.writeText(results[at].im.lines.map((l) => l.text).join('\n')); toast('글자를 복사했습니다.'); });

/* ---------- 여러 장 선택 ---------- */
function drawTray() {
  $('tray').hidden = !picking;
  if (!picking) return;
  $('trayCount').textContent = `${picking.size}장 선택`;
  $('trayDown').disabled = $('trayShare').disabled = $('trayClaude').disabled = !picking.size;
  $('trayClaude').hidden = !claudeKey();
}
const setPicking = (v) => { picking = v; drawTray(); render(shown); };
$('selectBtn').onclick = () => setPicking(new Set());
$('trayDone').onclick = () => setPicking(null);
const picked = () => [...picking].map((id) => images.get(id)?.im).filter(Boolean);
guard($('trayDown'), async () => {
  const ims = picked();
  let ok = 0;
  for (const im of ims) {
    try { save(await original(im), im.name); ok++; } catch { continue; }
    await new Promise((r) => setTimeout(r, 300)); // 한꺼번에 내려받으면 브라우저가 일부를 버린다
  }
  toast(ok === ims.length ? `${ok}장을 내려받았습니다.` : `${ims.length}장 중 ${ok}장만 내려받았습니다.`);
});
$('trayClaude').onclick = () => { const ims = picked(); if (agree(ims.length)) { setPicking(null); reread(ims); } };
guard($('trayShare'), async () => {
  const ims = picked();
  if (ims.length > 10) throw new Error('공유는 한 번에 10장까지 됩니다.');
  await share(await Promise.all(ims.map(asFile)), ims);
});

/* ---------- 설정 ---------- */
document.querySelectorAll('[data-close]').forEach((b) => { b.onclick = () => b.closest('dialog').close(); });
$('openSources').onclick = () => {
  if (!sources.size) return $('links').focus();
  say('addMsg', '');
  drawSources();
  $('sources').showModal();
};
function openSettings(why = '') {
  $('key').value = localStorage.getItem('driveKey') || '';
  $('key').placeholder = hasBuiltInKey ? '이미 설정되어 있어 비워 둬도 됩니다' : 'AIza…';
  $('site').textContent = `${location.origin}/*`;
  $('keyHelp').open = !getKey();
  $('cKey').value = claudeKey();
  $('cModel').value = claudeModel();
  $('cAuto').checked = claudeAuto();
  $('cSpent').textContent = claudeSpent() ? `이 기기에서 지금까지 약 $${claudeSpent().toFixed(3)} 썼습니다. 정확한 금액은 Claude Console에서 볼 수 있습니다.` : '';
  say('cMsg', '');
  say('keyMsg', why, !!why);
  say('moveMsg', '');
  if (!$('settings').open) $('settings').showModal();
}
$('openSettings').onclick = () => openSettings();
$('keyForm').onsubmit = (e) => {
  e.preventDefault();
  setKey($('key').value.trim());
  $('settings').close();
  toast(getKey() ? '저장했습니다.' : 'API 키를 지웠습니다.');
  paused = false;
  pump();
};

$('claudeForm').onsubmit = (e) => {
  e.preventDefault();
  const key = $('cKey').value.trim();
  if (key && !key.startsWith('sk-ant-')) return say('cMsg', 'Claude API 키는 sk-ant-로 시작합니다.', true);
  setClaude({ key, model: $('cModel').value, auto: $('cAuto').checked });
  if (!key) again.clear();
  $('settings').close();
  toast(key ? 'Claude 설정을 저장했습니다.' : 'Claude 키를 지웠습니다.');
  paused = false;
  failures = 0;
  drawTray();
  pump();
};

// 폴더 하나의 결과에는 그 폴더의 이미지만 담는다. 공유 폴더에 올려도 다른 폴더의 글자가 새지 않게.
function exportResults(srcs, ims) {
  const ids = new Set(srcs.map((s) => s.id));
  const data = { app: 'capture-search', version: 1, sources: srcs, images: ims.map((im) => ({ ...im, sources: im.sources.filter((x) => ids.has(x)) })) };
  save(new Blob([JSON.stringify(data)], { type: 'application/json' }), srcs.length === 1 ? RESULT_NAME : '캡처 글자 찾기 전체 결과.json');
}
$('exportBtn').onclick = () => exportResults([...sources.values()], [...images.values()].map(({ im }) => im));
$('importBtn').onclick = () => $('importFile').click();
const isLine = (l) => typeof l?.text === 'string' && Array.isArray(l.box) && l.box.length === 4 && l.box.every(Number.isFinite);
const isId = (x) => typeof x === 'string' && /^[\w-]{10,}$/.test(x);
function checked(d) {
  if (d?.app !== 'capture-search' || !Array.isArray(d.sources) || !Array.isArray(d.images)) throw new Error('형식');
  if (!d.sources.every((s) => isId(s.id) && typeof s.name === 'string') || !d.images.every((i) => isId(i.id) && typeof i.name === 'string' && Array.isArray(i.sources) && i.lines?.every(isLine) && (i.status !== 'done' || (i.w > 0 && i.h > 0)))) throw new Error('형식');
  return d;
}
$('importFile').onchange = async () => {
  const file = $('importFile').files[0];
  $('importFile').value = '';
  if (!file) return;
  try {
    const d = checked(JSON.parse(await file.text()));
    const fresh = d.images.filter((i) => images.get(i.id)?.im.status !== 'done');
    d.sources.forEach((s) => sources.set(s.id, s));
    fresh.forEach((im) => images.set(im.id, { im, ix: index(im) }));
    await db.put('sources', ...d.sources);
    await db.put('images', ...fresh);
    say('moveMsg', `이미지 ${fresh.length}장의 결과를 가져왔습니다.`);
    render();
    pump();
  } catch { say('moveMsg', '이 앱에서 내보낸 파일이 아니거나 내용이 손상됐습니다.', true); }
};

/* ---------- 시작 ---------- */
for (const s of await db.all('sources')) sources.set(s.id, s);
for (const im of await db.all('images')) images.set(im.id, { im, ix: index(im) });
render();
pump();
// 예전 버전에서 읽은 이미지에는 날짜가 없다. 글자는 다시 읽지 않고 목록만 한 번 새로 받는다
if (getKey() && navigator.onLine) (async () => {
  let changed = false;
  for (const s of [...sources.values()]) {
    if (![...images.values()].some(({ im }) => im.sources.includes(s.id) && im.time === undefined)) continue;
    try { await syncSource(s); changed = true; } catch { /* 다음에 열 때 다시 해 본다 */ }
  }
  if (changed) { refreshSoon(); pump(); }
})();
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
document.documentElement.dataset.ready = '1';

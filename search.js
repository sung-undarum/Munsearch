import { when } from './when.js';

// OCR 결과는 띄어쓰기와 문장부호가 자주 어긋나므로 둘 다 빼고 비교한다.
export const norm = (s) => {
  const n = s.normalize('NFKC').toLowerCase();
  return n.replace(/[^\p{L}\p{N}]+/gu, '') || n.replace(/\s+/g, '');
};

export function index(im) { // t: 캡처한 때
  let key = '';
  const starts = [], keys = [];
  for (const l of im.lines || []) {
    const k = norm(l.text);
    starts.push(key.length);
    keys.push(k);
    key += k;
  }
  return { key, starts, keys, name: norm(im.name), t: when(im) };
}

// 낱말마다 이어 붙인 전체 글자에서 찾는다. 줄이 바뀌며 끊긴 말도 찾을 수 있다.
function exact(ix, terms) {
  const hit = new Set();
  let score = 0;
  for (const t of terms) {
    let found = false, inLine = false;
    for (let p = ix.key.indexOf(t); p >= 0; p = ix.key.indexOf(t, p + 1)) {
      found = true;
      const a = ix.starts.findLastIndex((s) => s <= p), b = ix.starts.findLastIndex((s) => s < p + t.length);
      if (a === b) inLine = true;
      for (let i = a; i <= b; i++) if (ix.keys[i]) hit.add(i);
    }
    const named = ix.name.includes(t);
    if (!found && !named) return null;
    score += inLine || named ? 2 : 1;
  }
  // 찾는 말이 가장 많이 든 줄을 앞에 둔다. 카드와 크게 보기가 첫 줄에 맞춰 열린다.
  const count = (i) => terms.filter((t) => ix.keys[i].includes(t)).length;
  return { hit: new Set([...hit].sort((a, b) => count(b) - count(a) || a - b)), score };
}

// p가 t의 어느 부분과 가장 비슷한지, 다른 글자 수로 돌려준다
function distance(p, t) {
  let a = new Uint16Array(t.length + 1), b = new Uint16Array(t.length + 1);
  for (let i = 1; i <= p.length; i++) {
    b[0] = i;
    for (let j = 1; j <= t.length; j++) b[j] = Math.min(a[j] + 1, b[j - 1] + 1, a[j - 1] + (p[i - 1] === t[j - 1] ? 0 : 1));
    [a, b] = [b, a];
  }
  return a.reduce((m, v) => Math.min(m, v), Infinity);
}

function similar(ix, terms) {
  const hit = new Set();
  let score = 0;
  for (const t of terms) {
    const p = t.normalize('NFD'), limit = Math.floor(p.length * 0.2);
    let best = Infinity;
    ix.keys.forEach((k, i) => {
      if (!k) return;
      const d = distance(p, k.normalize('NFD'));
      if (d <= limit) { hit.add(i); best = Math.min(best, d); }
    });
    if (best > limit) return null;
    score -= best;
  }
  return { hit, score };
}

// items: [{ im, ix }] → { fuzzy, results: [{ im, hit }] }
export function search(items, query) {
  const terms = query.trim().split(/\s+/).map(norm).filter(Boolean);
  if (!terms.length) return { fuzzy: false, results: items.map(({ im }) => ({ im, hit: new Set() })) };
  const run = (fn) => items.map(({ im, ix }) => ({ im, ...fn(ix, terms) })).filter((r) => r.hit).sort((a, b) => b.score - a.score);
  const results = run(exact);
  // 짧은 말은 비슷한 것이 너무 많이 걸리므로 세 글자부터만
  if (results.length || terms.join('').length < 3) return { fuzzy: false, results };
  return { fuzzy: true, results: run(similar) };
}

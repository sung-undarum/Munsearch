// 글자 위치 찾기(DBNet) + 글자 읽기(CTC). onnxruntime-web 위에서 돌고, 워커 안에서 쓴다.
// 캡처 화면이 대상이라 글자 줄은 수평이라고 본다(기울어진 사진은 다루지 않는다).

const REC_H = 48;
const REC_MAX_W = 2400;
const REC_BATCH_PIXELS = 48 * 2400; // 한 번에 읽을 양. 메모리 상한 역할도 한다.

const canvasOf = (w, h) => new OffscreenCanvas(Math.max(1, w), Math.max(1, h));
const ctxOf = (c) => c.getContext('2d', { willReadFrequently: true });

export function createOcr(ort, det, rec, dict, opt = {}) {
  const chars = ['', ...dict, ' ']; // 0번은 CTC 공백, 마지막은 띄어쓰기
  const cfg = { maxWidth: 960, tileH: 1280, overlap: 160, thresh: 0.3, boxThresh: 0.5, unclip: 1.6, minScore: 0.5, ...opt };

  function toTensor(ctx, w, h, mean, std) {
    const { data } = ctx.getImageData(0, 0, w, h);
    const n = w * h;
    const out = new Float32Array(n * 3);
    for (let i = 0, p = 0; i < n; i++, p += 4) {
      // 모델은 BGR 순서로 학습됐다
      out[i] = (data[p + 2] / 255 - mean[0]) / std[0];
      out[i + n] = (data[p + 1] / 255 - mean[1]) / std[1];
      out[i + 2 * n] = (data[p] / 255 - mean[2]) / std[2];
    }
    return out;
  }

  // 확률 지도에서 이어진 덩어리를 찾아 줄 상자로 만든다
  function components(prob, w, h) {
    const seen = new Uint8Array(w * h);
    const stack = new Int32Array(w * h);
    const boxes = [];
    for (let s = 0; s < prob.length; s++) {
      if (seen[s] || prob[s] <= cfg.thresh) continue;
      let top = 0, x0 = w, y0 = h, x1 = 0, y1 = 0, sum = 0, count = 0;
      stack[top++] = s;
      seen[s] = 1;
      while (top) {
        const i = stack[--top];
        const x = i % w, y = (i / w) | 0;
        sum += prob[i];
        count++;
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
        if (x > 0 && !seen[i - 1] && prob[i - 1] > cfg.thresh) { seen[i - 1] = 1; stack[top++] = i - 1; }
        if (x < w - 1 && !seen[i + 1] && prob[i + 1] > cfg.thresh) { seen[i + 1] = 1; stack[top++] = i + 1; }
        if (y > 0 && !seen[i - w] && prob[i - w] > cfg.thresh) { seen[i - w] = 1; stack[top++] = i - w; }
        if (y < h - 1 && !seen[i + w] && prob[i + w] > cfg.thresh) { seen[i + w] = 1; stack[top++] = i + w; }
      }
      const bw = x1 - x0 + 1, bh = y1 - y0 + 1;
      if (count < 10 || bh < 3 || sum / count < cfg.boxThresh) continue;
      const d = (bw * bh * cfg.unclip) / (2 * (bw + bh));
      boxes.push([Math.max(0, x0 - d), Math.max(0, y0 - d), Math.min(w, x1 + 1 + d), Math.min(h, y1 + 1 + d)]);
    }
    return boxes;
  }

  async function detect(img, W, H) {
    const scale = Math.min(1, cfg.maxWidth / Math.min(W, H * 2));
    const sw = Math.round(W * scale), sh = Math.round(H * scale);
    const step = cfg.tileH - cfg.overlap;
    const boxes = [];
    for (let top = 0; ; top += step) {
      const th = Math.min(cfg.tileH, sh - top);
      const last = top + cfg.tileH >= sh;
      const pw = Math.ceil(sw / 32) * 32, ph = Math.ceil(th / 32) * 32;
      const c = canvasOf(pw, ph), x = ctxOf(c);
      x.imageSmoothingQuality = 'high';
      x.drawImage(img, 0, top / scale, W, th / scale, 0, 0, sw, th);
      const input = new ort.Tensor('float32', toTensor(x, pw, ph, [0.485, 0.456, 0.406], [0.229, 0.224, 0.225]), [1, 3, ph, pw]);
      const res = await det.run({ [det.inputNames[0]]: input });
      const prob = res[det.outputNames[0]].data;
      // 긴 캡처는 겹쳐 자르고, 겹친 부분의 가운데를 경계로 한쪽 조각의 상자만 쓴다
      const lo = top === 0 ? -1 : cfg.overlap / 2;
      const hi = last ? Infinity : cfg.tileH - cfg.overlap / 2;
      for (const b of components(prob, pw, ph)) {
        const mid = (b[1] + b[3]) / 2;
        if (mid <= lo || mid > hi) continue;
        const box = [b[0] / scale, (b[1] + top) / scale, Math.min(W, b[2] / scale), Math.min(H, (b[3] + top) / scale)];
        if (box[2] - box[0] > 4 && box[3] - box[1] > 4) boxes.push(box);
      }
      if (last) break;
    }
    return boxes;
  }

  async function recognize(img, boxes) {
    const items = boxes.map((b, i) => ({
      i, b,
      w: Math.min(REC_MAX_W, Math.max(16, Math.ceil(((b[2] - b[0]) / (b[3] - b[1])) * REC_H))),
    })).sort((a, z) => a.w - z.w);
    const out = new Array(boxes.length);
    for (let s = 0; s < items.length;) {
      let e = s + 1;
      while (e < items.length && e - s < 8 && items[e].w * (e - s + 1) * REC_H <= REC_BATCH_PIXELS && items[e].w < items[s].w * 1.4) e++;
      const group = items.slice(s, e);
      s = e;
      const w = Math.max(320, Math.ceil(group[group.length - 1].w / 8) * 8);
      const size = 3 * REC_H * w;
      const data = new Float32Array(size * group.length);
      group.forEach((it, k) => {
        const c = canvasOf(it.w, REC_H), x = ctxOf(c);
        x.imageSmoothingQuality = 'high';
        x.drawImage(img, it.b[0], it.b[1], it.b[2] - it.b[0], it.b[3] - it.b[1], 0, 0, it.w, REC_H);
        const t = toTensor(x, it.w, REC_H, [0.5, 0.5, 0.5], [0.5, 0.5, 0.5]);
        for (let ch = 0; ch < 3; ch++) for (let y = 0; y < REC_H; y++) {
          const from = (ch * REC_H + y) * it.w;
          data.set(t.subarray(from, from + it.w), k * size + (ch * REC_H + y) * w);
        }
      });
      const res = await rec.run({ [rec.inputNames[0]]: new ort.Tensor('float32', data, [group.length, 3, REC_H, w]) });
      const o = res[rec.outputNames[0]];
      const [, T, C] = o.dims;
      if (C !== chars.length) throw new Error(`글자 사전 크기가 모델과 다릅니다 (${C} / ${chars.length})`);
      group.forEach((it, k) => {
        let text = '', score = 0, n = 0, prev = 0;
        for (let t = 0; t < T; t++) {
          const base = (k * T + t) * C;
          let best = 0, bv = o.data[base];
          for (let c = 1; c < C; c++) if (o.data[base + c] > bv) { bv = o.data[base + c]; best = c; }
          if (best && best !== prev) { text += chars[best]; score += bv; n++; }
          prev = best;
        }
        out[it.i] = { text: text.normalize('NFC').trim(), score: n ? score / n : 0 };
      });
    }
    return out;
  }

  // 같은 높이에 있는 상자를 한 줄로 묶어 위→아래, 왼→오른쪽 순서로 놓는다
  function order(lines) {
    lines.sort((a, b) => a.box[1] + a.box[3] - b.box[1] - b.box[3]);
    const rows = [];
    for (const l of lines) {
      const mid = (l.box[1] + l.box[3]) / 2, h = l.box[3] - l.box[1];
      const row = rows[rows.length - 1];
      if (row && Math.abs(row.mid - mid) < Math.min(row.h, h) * 0.5) row.items.push(l);
      else rows.push({ mid, h, items: [l] });
    }
    return rows.flatMap((r) => r.items.sort((a, b) => a.box[0] - b.box[0]));
  }

  return async function run(img) {
    const W = img.width, H = img.height;
    const boxes = await detect(img, W, H);
    const texts = await recognize(img, boxes);
    const lines = boxes
      .map((box, i) => ({ box: box.map(Math.round), text: texts[i].text, score: +texts[i].score.toFixed(3) }))
      .filter((l) => l.text && l.score >= cfg.minScore);
    return { width: W, height: H, lines: order(lines) };
  };
}

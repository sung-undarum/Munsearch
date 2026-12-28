import * as ort from './vendor/ort.wasm.min.mjs';
import { createOcr } from './ocr-core.js';
import { makePreview } from './preview.js';

ort.env.wasm.wasmPaths = new URL('./vendor/', import.meta.url).href;
ort.env.wasm.numThreads = 1; // 여러 장을 워커 여러 개로 나눠 돌린다

const load = async (path) => {
  const r = await fetch(new URL(path, import.meta.url));
  if (!r.ok) throw new Error('OCR 모델을 내려받지 못했습니다.');
  return r;
};
const model = async (path) => ort.InferenceSession.create(new Uint8Array(await (await load(path)).arrayBuffer()), { logSeverityLevel: 3 });

let engine;
const ready = () => (engine ??= Promise.all([model('./models/det.onnx'), model('./models/rec-ko.onnx'), load('./models/dict-ko.json').then((r) => r.json())])
  .then(([det, rec, dict]) => createOcr(ort, det, rec, dict, { thresh: 0.2, boxThresh: 0.45, unclip: 1.4 }))
  .catch((e) => { engine = null; throw e; }));

onmessage = async ({ data: { n, blob } }) => {
  try {
    const run = await ready();
    let img;
    try { img = await createImageBitmap(blob); } catch { throw new Error('브라우저가 열 수 없는 이미지 형식입니다.'); }
    const result = await run(img);
    postMessage({ n, result, preview: await makePreview(img) });
  } catch (e) {
    postMessage({ n, error: e.message || String(e) });
  }
};

// 링크 공개 상태인 Google Drive 폴더·파일을 읽는다. 읽기만 하고, Drive를 바꾸지 않는다.
import { API_KEY } from './config.js';

const API = 'https://www.googleapis.com/drive/v3/files';
const FOLDER = 'application/vnd.google-apps.folder';
const SHORTCUT = 'application/vnd.google-apps.shortcut';
const FIELDS = 'id,name,mimeType,size,modifiedTime,md5Checksum,resourceKey,shortcutDetails,thumbnailLink,createdTime,imageMediaMetadata(width,height,time)';

export const getKey = () => localStorage.getItem('driveKey') || API_KEY;
export const setKey = (k) => (k ? localStorage.setItem('driveKey', k) : localStorage.removeItem('driveKey'));
export const hasBuiltInKey = !!API_KEY;

export class DriveError extends Error {
  constructor(message, kind) { super(message); this.kind = kind; }
}

export function parseLinks(text) {
  const found = new Map();
  for (const raw of text.split(/\s+/)) {
    if (!/^(https?:\/\/)?(drive|docs)\.google\.com\//.test(raw)) continue;
    let u;
    try { u = new URL(raw.startsWith('http') ? raw : 'https://' + raw); } catch { continue; }
    const id = u.pathname.match(/\/(?:folders|d)\/([\w-]{10,})/)?.[1] || u.searchParams.get('id');
    if (id && /^[\w-]{10,}$/.test(id)) found.set(id, { id, rk: u.searchParams.get('resourcekey') || '' });
  }
  return [...found.values()];
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function call(url, { id, rk, tries = 3 } = {}) {
  const key = getKey();
  if (!key) throw new DriveError('Google Drive API 키가 필요합니다.', 'key');
  const full = `${url}${url.includes('?') ? '&' : '?'}key=${encodeURIComponent(key)}`;
  const headers = rk ? { 'X-Goog-Drive-Resource-Keys': `${id}/${rk}` } : {};
  for (let n = 1; ; n++) {
    let res = null;
    try { res = await fetch(full, { headers }); } catch { /* 연결 끊김, 또는 Google이 잠시 막은 경우 */ }
    if (res?.ok) return res;
    let reason = '', message = '';
    if (res) {
      const e = (await res.json().catch(() => null))?.error;
      reason = [e?.errors?.[0]?.reason, ...(e?.details || []).map((d) => d.reason)].filter(Boolean).join(' ');
      message = e?.message || '';
    }
    const busy = !res || res.status === 429 || res.status >= 500 || /rateLimit/i.test(reason);
    if (busy && n < tries) { await sleep(800 * 2 ** n + Math.random() * 400); continue; }
    if (!res) throw new DriveError(navigator.onLine ? 'Google이 이 네트워크의 요청을 잠시 막은 것 같습니다. 조금 뒤 다시 시도해 주세요.' : '인터넷 연결이 끊겼습니다.', 'busy');
    if (busy) throw new DriveError('Google Drive 사용량 제한에 걸렸습니다. 잠시 뒤 다시 시도해 주세요.', 'busy');
    if (/API_KEY_INVALID|keyInvalid/.test(reason) || /API key not valid/.test(message)) throw new DriveError('API 키가 올바르지 않습니다.', 'key');
    if (/SERVICE_DISABLED|accessNotConfigured/.test(reason)) throw new DriveError('이 키의 프로젝트에서 Google Drive API가 꺼져 있습니다.', 'key');
    if (/REFERRER|API_KEY_SERVICE_BLOCKED|ipRefererBlocked/i.test(reason)) throw new DriveError('API 키의 제한 설정이 이 웹사이트 또는 Drive API를 막고 있습니다.', 'key');
    if (res.status === 404 || res.status === 403) throw new DriveError("파일을 읽을 수 없습니다. 공유 설정이 '링크가 있는 모든 사용자'인지 확인해 주세요.", 'access');
    throw new DriveError(`Google Drive 오류 (${res.status})`, 'other');
  }
}

const getMeta = async (id, rk) =>
  (await call(`${API}/${id}?supportsAllDrives=true&fields=${FIELDS}`, { id, rk })).json();

// 사용자가 폴더에 넣어 둔 인식 결과 파일. 같은 이름이 겹치면 Drive나 브라우저가 (1)을 붙인다.
export const RESULT_NAME = '캡처 글자 찾기 결과.json';
const isResult = (f) => f.name.normalize('NFC').startsWith('캡처 글자 찾기 결과') && f.name.endsWith('.json');

const isImage = (m) => m.startsWith('image/') && m !== 'image/svg+xml';
const thumbs = new Map(); // 이미지 서버 주소. 몇 시간 뒤 만료되므로 저장하지 않는다
// 촬영 정보가 없으면 올린 날과 고친 날 중 이른 쪽. 올릴 때 원래 파일 날짜가 고친 날로 남는 경우가 많다
const timeOf = (f) => f.imageMediaMetadata?.time?.replace(/^(\d+):(\d+):(\d+) /, '$1-$2-$3T') || [f.createdTime, f.modifiedTime].filter(Boolean).sort()[0] || '';
const toImage = (f, rk) => (thumbs.set(f.id, f.thumbnailLink || ''), { id: f.id, rk: f.resourceKey || rk || '', name: f.name, mime: f.mimeType, size: +f.size || 0, pw: f.imageMediaMetadata?.width || 0, ph: f.imageMediaMetadata?.height || 0, time: timeOf(f), stamp: f.md5Checksum || f.modifiedTime });

// 링크 하나가 가리키는 이미지를 모두 찾는다. 하위 폴더와 바로가기까지 따라간다.
export async function listLink({ id, rk }, onProgress = () => {}) {
  let root = await getMeta(id, rk);
  if (root.mimeType === SHORTCUT) root = await getMeta(root.shortcutDetails.targetId, root.shortcutDetails.targetResourceKey);
  const images = new Map();
  const saved = [];
  let skipped = 0;
  if (root.mimeType !== FOLDER) {
    if (isImage(root.mimeType)) images.set(root.id, toImage(root, rk));
    else skipped++;
    return { name: root.name, folder: false, images: [...images.values()], saved, skipped };
  }
  const queue = [{ id: root.id, rk: root.resourceKey || rk }];
  const seen = new Set([root.id]);
  const enter = (fid, frk) => { if (!seen.has(fid)) { seen.add(fid); queue.push({ id: fid, rk: frk }); } };
  while (queue.length) {
    const dir = queue.shift();
    let page = '';
    do {
      const q = encodeURIComponent(`'${dir.id}' in parents and trashed = false`);
      const url = `${API}?q=${q}&pageSize=1000&orderBy=name_natural&supportsAllDrives=true&includeItemsFromAllDrives=true&fields=nextPageToken,files(${FIELDS})${page ? `&pageToken=${encodeURIComponent(page)}` : ''}`;
      const data = await (await call(url, dir)).json();
      for (const f of data.files || []) {
        const s = f.shortcutDetails;
        if (f.mimeType === FOLDER) enter(f.id, f.resourceKey);
        else if (isImage(f.mimeType)) images.set(f.id, toImage(f));
        else if (isResult(f)) saved.push({ id: f.id, rk: f.resourceKey || '' });
        else if (s?.targetMimeType === FOLDER) enter(s.targetId, s.targetResourceKey);
        else if (s && isImage(s.targetMimeType)) {
          try { images.set(s.targetId, toImage(await getMeta(s.targetId, s.targetResourceKey), s.targetResourceKey)); }
          catch (e) { if (e.kind !== 'access') throw e; skipped++; }
        } else skipped++;
      }
      page = data.nextPageToken || '';
      onProgress(images.size);
    } while (page);
  }
  return { name: root.name, folder: true, images: [...images.values()], saved, skipped };
}

export const fetchJson = async (f) => (await call(`${API}/${f.id}?alt=media&supportsAllDrives=true`, f)).json();

// 여러 장을 API(alt=media)로 받으면 Google이 자동화 요청으로 보고 네트워크째 막는다(2026-12-29 확인).
// 이미지 서버의 =s0은 원본 파일을 그대로 주고 막히지 않으므로 먼저 쓴다. 바이트 수가 다르면 원본으로 치지 않는다.
async function fromImageServer(im, exact) {
  for (let n = 0; n < 3; n++) {
    if (!thumbs.has(im.id)) { const { size, pw, ph } = toImage(await getMeta(im.id, im.rk), im.rk); Object.assign(im, { size, pw, ph }); }
    const link = thumbs.get(im.id);
    if (!/^https:\/\/lh3\.googleusercontent\.com\/.+=s\d+$/.test(link)) return null;
    let res = null;
    try { res = await fetch(link.replace(/=s\d+$/, '=s0'), { referrerPolicy: 'no-referrer' }); } catch { /* 연결 끊김 */ }
    if (res?.ok) {
      const blob = await res.blob();
      if (blob.size === im.size) return blob;
      if (exact) return null;
      try { // 다시 압축된 파일이라도 크기(화소)가 같으면 글자를 읽는 데는 쓸 수 있다
        const b = await createImageBitmap(blob), same = !im.pw || Math.max(b.width, b.height) >= Math.max(im.pw, im.ph);
        b.close();
        return same ? blob : null;
      } catch { return null; }
    }
    if (res && res.status < 500 && res.status !== 429) thumbs.delete(im.id); // 주소가 만료됨
    else await sleep(1000 * 2 ** n + Math.random() * 500);
  }
  return null;
}

// exact: 다운로드·공유·복사처럼 원본 파일이어야 할 때
export async function fetchImage(im, exact = false) {
  const quick = await fromImageServer(im, exact);
  if (quick) return quick.type.startsWith('image/') ? quick : new Blob([quick], { type: im.mime });
  const res = await call(`${API}/${im.id}?alt=media&supportsAllDrives=true`, { ...im, tries: 1 });
  const blob = await res.blob();
  return blob.type.startsWith('image/') ? blob : new Blob([blob], { type: im.mime });
}

export const pageUrl = (im) => `https://drive.google.com/file/d/${im.id}/view${im.rk ? `?resourcekey=${im.rk}` : ''}`;

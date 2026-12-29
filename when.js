// 캡처한 때. 파일 이름의 날짜가 가장 믿을 만하고, 없으면 촬영 정보나 Drive의 파일 날짜(im.time)를 쓴다. 모르면 0.
const DATE = /(?<!\d)(20[0-4]\d)([-_.년]?) ?(0[1-9]|1[0-2]|[1-9](?!\d))([-_.월]?) ?(0[1-9]|[12]\d|3[01]|[1-9](?!\d))일?(?:(?:[-_.,T ]|at)*(오전|오후|AM|PM)? ?([01]?\d|2[0-3])[-_.:시]? ?([0-5]\d)(?:[-_.:분]? ?([0-5]\d))?(?:\d{3})?[ \u202f]?(AM|PM)?)?(?!\d)/i;

export function fromName(name, now = Date.now()) {
  const s = name.normalize('NFC'), ok = (t) => (t > 0 && t < now + 864e5 ? t : 0);
  const m = s.match(DATE);
  // 구분 기호가 없으면 월·일이 두 자리여야 한다(20240512)
  if (m && (m[2] || m[3].length === 2) && (m[4] || m[5].length === 2)) {
    const [y, mo, d] = [m[1], m[3], m[5]].map(Number), half = (m[6] || m[10] || '').toUpperCase();
    let h = +(m[7] || 0);
    if (/오후|PM/.test(half) && h < 12) h += 12;
    if (/오전|AM/.test(half) && h === 12) h = 0;
    const t = new Date(y, mo - 1, d, h, +(m[8] || 0), +(m[9] || 0));
    if (t.getDate() === d) { const v = ok(+t); if (v) return v; }
  }
  const e = s.match(/(?<!\d)(1[1-9]\d{8})(\d{3})?(?!\d)/); // 1715500000000 같은 이름
  return e ? ok(+e[1] * 1000) : 0;
}
export const when = (im) => fromName(im.name) || Date.parse(im.time) || 0;

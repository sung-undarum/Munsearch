// 목록에서 쓸 작은 그림. 찾은 글자가 읽힐 만큼만 남긴다. 다운로드·공유·복사에는 쓰지 않는다.
export function makePreview(img) {
  const s = Math.min(1, 600 / img.width, 8000 / img.height);
  const c = new OffscreenCanvas(Math.max(1, Math.round(img.width * s)), Math.max(1, Math.round(img.height * s)));
  const x = c.getContext('2d');
  x.fillStyle = '#fff';
  x.fillRect(0, 0, c.width, c.height);
  x.imageSmoothingQuality = 'high';
  x.drawImage(img, 0, 0, c.width, c.height);
  img.close();
  return c.convertToBlob({ type: 'image/webp', quality: 0.7 });
}

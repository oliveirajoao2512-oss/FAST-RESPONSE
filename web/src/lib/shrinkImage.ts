/**
 * Photos from phone cameras come at 3–8 MB. Before uploading, a photo is resized to at most 1600 px on its longest
 * side and saved as JPEG (quality 0.8): it stays sharp on any screen and is usually 80–90% smaller, which saves the
 * free storage and the bandwidth. Anything that is not a photo (videos, PDFs, GIFs) or that the browser cannot read
 * goes up untouched, and so does a photo that would not get smaller.
 */
const MAX_SIDE = 1600;
const QUALITY = 0.8;
const MIN_BYTES = 300 * 1024;

export async function shrinkImage(file: File): Promise<File> {
  if (!/^image\/(jpeg|png|webp|heic|heif)$/i.test(file.type) || file.size < MIN_BYTES) return file;
  try {
    const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
    const scale = Math.min(1, MAX_SIDE / Math.max(bmp.width, bmp.height));
    const w = Math.round(bmp.width * scale), h = Math.round(bmp.height * scale);
    const canvas = document.createElement('canvas');
    canvas.width = w; canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) return file;
    ctx.fillStyle = '#fff'; // transparent PNG areas turn white instead of black
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(bmp, 0, 0, w, h);
    bmp.close();
    const blob = await new Promise<Blob | null>((ok) => canvas.toBlob(ok, 'image/jpeg', QUALITY));
    if (!blob || blob.size >= file.size) return file;
    const name = file.name.replace(/\.[^.]+$/, '') + '.jpg';
    return new File([blob], name, { type: 'image/jpeg', lastModified: file.lastModified });
  } catch {
    return file;
  }
}

export const shrinkAll = (files: File[]) => Promise.all(files.map(shrinkImage));

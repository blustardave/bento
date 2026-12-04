/** Pictures read from files, the clipboard or a drop (sheets and Words documents). */

export const IMAGE_TYPES = "image/png,image/jpeg,image/gif,image/webp,image/bmp,image/svg+xml";

/** Read a picture, shrinking very large ones so files stay small. */
export async function loadImage(file: Blob): Promise<{ url: string; w: number; h: number }> {
  const url = await new Promise<string>((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(r.result as string);
    r.onerror = () => rej(r.error);
    r.readAsDataURL(file);
  });
  const img = new Image();
  await new Promise<void>((res, rej) => { img.onload = () => res(); img.onerror = () => rej(new Error("bad image")); img.src = url; });
  let w = img.naturalWidth || 300, h = img.naturalHeight || 200;
  const MAX = 1600;
  if ((w > MAX || h > MAX || file.size > 1_500_000) && file.type !== "image/svg+xml" && file.type !== "image/gif") {
    const k = Math.min(1, MAX / Math.max(w, h));
    w = Math.round(w * k); h = Math.round(h * k);
    const cv = document.createElement("canvas");
    cv.width = w; cv.height = h;
    cv.getContext("2d")!.drawImage(img, 0, 0, w, h);
    const png = file.type === "image/png";
    return { url: cv.toDataURL(png ? "image/png" : "image/jpeg", 0.88), w, h };
  }
  return { url, w, h };
}

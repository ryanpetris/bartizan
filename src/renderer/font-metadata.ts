import { create } from 'fontkit';

/** A collection can contain both fixed and proportional faces. */
export function isMonospace(bytes: ArrayBuffer, postscriptName: string): boolean {
  try {
    const font = create(new Uint8Array(bytes));
    const face = 'fonts' in font ? font.getFont(postscriptName) : font;
    return Boolean(face?.post?.isFixedPitch);
  } catch {
    return false;
  }
}

declare module 'fontkit' {
  type Face = { post?: { isFixedPitch: number } };
  type Collection = { fonts: Face[]; getFont(name: string): Face | null };
  export function create(bytes: Uint8Array): Face | Collection;
}

// Public capability names only. No keys, crypto implementation, or Node APIs.
export const PROTECTED_FORMATS = [
  "pdf",
  "docx",
  "pptx",
  "xlsx",
  "png",
  "jpg",
  "jpeg",
  "webp",
  "txt",
  "md",
  "csv",
  "zip",
] as const;
export type ProtectedFormatName = (typeof PROTECTED_FORMATS)[number];
export function supportsProtectedFilename(filename: string) {
  const suffix = filename.split(".").at(-1)?.toLowerCase();
  return PROTECTED_FORMATS.some((format) => format === suffix);
}

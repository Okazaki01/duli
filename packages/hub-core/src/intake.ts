/** Same bounded binary protocol for local chunks and remote S3 multipart. */
export function expectedPartSize(
  total: number,
  part: number,
  chunk: number,
): number | null {
  if (
    !Number.isSafeInteger(total) ||
    !Number.isSafeInteger(part) ||
    !Number.isSafeInteger(chunk) ||
    chunk <= 0 ||
    total < 1 ||
    part < 1 ||
    part > Math.ceil(total / chunk)
  )
    return null;
  return Math.min(chunk, total - (part - 1) * chunk);
}
/** Receipt expiry blocks new bytes; a durable completion intent must remain recoverable. */
export function canFinalize(state: string, expired: boolean) {
  return (
    state === "METADATA_PENDING" || (state === "UPLOAD_PENDING" && !expired)
  );
}

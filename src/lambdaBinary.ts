/**
 * Response content types that API Gateway must receive base64-encoded from the Lambda. Without this, serverless-http
 * returns a PDF or image body as a UTF-8 string, which replaces every byte above 0x7F and corrupts the file
 * (the local Express server is not affected). JSON and text responses stay as they are.
 */
export const LAMBDA_BINARY_CONTENT_TYPES = [
  'application/pdf',
  'image/*',
  'application/octet-stream',
  'application/zip',
];

/** serverless-http `binary` option: true for the content types above (parameters such as `; charset=` are ignored). */
export function isBinaryResponse(headers: Record<string, unknown>): boolean {
  const raw = headers['content-type'] ?? headers['Content-Type'];
  const type = (Array.isArray(raw) ? String(raw[0] ?? '') : String(raw ?? '')).split(';')[0].trim().toLowerCase();
  if (!type) return false;
  return LAMBDA_BINARY_CONTENT_TYPES.some((t) => (t.endsWith('/*') ? type.startsWith(t.slice(0, -1)) : type === t));
}

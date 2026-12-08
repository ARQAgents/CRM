// Minimal multipart/form-data reader for the fake Telegram: fields as strings, the file part reduced to its name and byte length.
export function parseMultipart(body, contentType) {
  const boundary = /boundary=(.+)$/.exec(contentType ?? "")?.[1];
  const out = {};
  if (!boundary) return out;
  for (const part of body.split(`--${boundary}`)) {
    const m = /^\r\n[Cc]ontent-[Dd]isposition: form-data; name="([^"]+)"(?:; filename="([^"]*)")?\r\n(?:[^\r\n]+\r\n)*\r\n([\s\S]*)\r\n$/.exec(part);
    if (!m) continue;
    out[m[1]] = m[2] != null ? { filename: m[2], bytes: Buffer.byteLength(m[3]) } : m[3];
  }
  return out;
}

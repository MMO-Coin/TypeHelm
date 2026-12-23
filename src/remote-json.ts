// Count bytes after fetch decompresses the body. Content-Length can be
// missing or refer to the compressed payload.
export async function readRemoteJson(response: Response, maxBytes: number): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Missing response body");
  const decoder = new TextDecoder();
  let size = 0,
    text = "";
  try {
    if (Number(response.headers.get("content-length")) > maxBytes) throw new Error("Response exceeds size limit");
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) throw new Error("Response exceeds size limit");
      text += decoder.decode(value, { stream: true });
    }
  } catch (error) {
    void reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
  try {
    return JSON.parse(text + decoder.decode());
  } catch {
    throw new Error("Invalid JSON response");
  }
}

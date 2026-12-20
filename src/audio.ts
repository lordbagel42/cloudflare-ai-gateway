import type { StoredAudio } from "./analytics";
import type { Env } from "./env";

/** One audio body to keep, before it is written to R2. */
export interface AudioBlob {
  bytes: Uint8Array;
  contentType: string;
  /** Uploaded file name, when the client sent one. */
  name?: string;
}

const MAX_AUDIO_PER_REQUEST = 8;

const EXTENSIONS: Record<string, string> = {
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/wave": "wav",
  "audio/mpeg": "mp3",
  "audio/mp3": "mp3",
  "audio/ogg": "ogg",
  "audio/opus": "opus",
  "audio/flac": "flac",
  "audio/aac": "aac",
  "audio/webm": "webm",
  "audio/mp4": "m4a",
  "audio/x-m4a": "m4a",
  "audio/pcm": "pcm",
  "audio/l16": "pcm",
};

const FORMATS: Record<string, string> = {
  wav: "audio/wav",
  mp3: "audio/mpeg",
  ogg: "audio/ogg",
  opus: "audio/opus",
  flac: "audio/flac",
  aac: "audio/aac",
  webm: "audio/webm",
  m4a: "audio/mp4",
  pcm: "audio/pcm",
  pcm16: "audio/pcm",
};

function audioBinding(env: Env): R2Bucket | undefined {
  const bucket = env.AUDIO as R2Bucket | undefined;
  return bucket && typeof bucket.put === "function" ? bucket : undefined;
}

/** Only plain audio/* types are stored or served; anything else is bytes. */
function audioType(type: string | undefined | null): string | null {
  const base = type?.split(";")[0]?.trim().toLowerCase() ?? "";
  return /^audio\/[\w.+-]+$/.test(base) ? base : null;
}

const nativeBase64 = (
  Uint8Array as unknown as { fromBase64?: (data: string) => Uint8Array }
).fromBase64;

function decodeBase64(data: string): Uint8Array | null {
  try {
    // The native decoder is far cheaper than a JS loop on large clips.
    if (nativeBase64) return nativeBase64(data);
    const binary = atob(/\s/.test(data) ? data.replace(/\s+/g, "") : data);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

/**
 * Finds base64 audio in a JSON request: OpenAI `input_audio` parts and
 * `data:audio/...;base64,` URIs anywhere in the body.
 */
export function audioFromJson(text: string, body: unknown): AudioBlob[] {
  if (!text.includes("input_audio") && !text.includes("data:audio/")) {
    return [];
  }
  const found: AudioBlob[] = [];
  const visit = (value: unknown, depth: number) => {
    if (found.length >= MAX_AUDIO_PER_REQUEST || depth > 12) return;
    if (typeof value === "string") {
      const match = /^data:(audio\/[\w.+-]+);base64,/.exec(value);
      if (match?.[1]) {
        const bytes = decodeBase64(value.slice(match[0].length));
        if (bytes) found.push({ bytes, contentType: match[1] });
      }
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1);
      return;
    }
    if (!value || typeof value !== "object") return;
    const object = value as Record<string, unknown>;
    const input = object.input_audio as Record<string, unknown> | undefined;
    if (input && typeof input === "object" && typeof input.data === "string") {
      const bytes = decodeBase64(input.data);
      const format = typeof input.format === "string" ? input.format : "wav";
      if (bytes) {
        found.push({
          bytes,
          contentType: FORMATS[format] ?? "application/octet-stream",
        });
      }
      return;
    }
    for (const child of Object.values(object)) visit(child, depth + 1);
  };
  visit(body, 0);
  return found;
}

/** Audio files in a multipart upload. */
export async function audioFromForm(form: FormData): Promise<AudioBlob[]> {
  const found: AudioBlob[] = [];
  for (const [, value] of form.entries()) {
    if (found.length >= MAX_AUDIO_PER_REQUEST) break;
    if (typeof value === "string") continue;
    const file = value as File;
    found.push({
      bytes: new Uint8Array(await file.arrayBuffer()),
      contentType:
        audioType(file.type) ??
        FORMATS[file.name.split(".").pop()?.toLowerCase() ?? ""] ??
        "application/octet-stream",
      name: file.name,
    });
  }
  return found;
}

/**
 * Writes audio to R2 in the background and returns what the request record
 * should point to. Without an AUDIO binding nothing is stored.
 */
export function storeAudio(
  env: Env,
  waitUntil: (promise: Promise<unknown>) => void,
  requestId: string,
  part: "request" | "response",
  blobs: AudioBlob[],
): StoredAudio[] {
  const bucket = audioBinding(env);
  if (!bucket || blobs.length === 0) return [];
  const day = new Date().toISOString().slice(0, 10);
  return blobs.map((blob, index) => {
    const contentType =
      audioType(blob.contentType) ?? "application/octet-stream";
    const ext = EXTENSIONS[contentType] ?? "bin";
    const label = blobs.length > 1 ? `${part}-${index + 1}` : part;
    const key = `${day}/${requestId}/${label}.${ext}`;
    waitUntil(
      bucket.put(key, blob.bytes, {
        httpMetadata: { contentType },
        customMetadata: {
          requestId,
          part,
          ...(blob.name ? { name: blob.name } : {}),
        },
      }),
    );
    return {
      part: label,
      key,
      contentType,
      bytes: blob.bytes.byteLength,
    };
  });
}

/** Streams one stored audio part back. */
export async function readAudio(
  env: Env,
  key: string,
): Promise<Response | null> {
  const bucket = audioBinding(env);
  const object = await bucket?.get(key);
  if (!object) return null;
  return new Response(object.body, {
    headers: {
      // Clients chose these bytes, so never let a browser run them as a page.
      "content-type":
        audioType(object.httpMetadata?.contentType) ??
        "application/octet-stream",
      "x-content-type-options": "nosniff",
      "content-security-policy": "sandbox; default-src 'none'",
      "content-length": String(object.size),
      "cache-control": "private, max-age=3600",
    },
  });
}

/** Deletes every stored audio object, for an analytics reset. */
export async function clearAudio(env: Env): Promise<number> {
  const bucket = audioBinding(env);
  if (!bucket) return 0;
  let removed = 0;
  let cursor: string | undefined;
  do {
    const page = await bucket.list({ cursor, limit: 1000 });
    if (page.objects.length) {
      await bucket.delete(page.objects.map((object) => object.key));
      removed += page.objects.length;
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return removed;
}

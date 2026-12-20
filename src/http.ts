/** Error thrown by route handlers; rendered as `{ error: { message, code } }`. */
export class HttpError extends Error {
  status: number;
  code: string;
  headers?: Record<string, string>;

  constructor(
    status: number,
    message: string,
    options: { code?: string; headers?: Record<string, string> } = {},
  ) {
    super(message);
    this.name = "HttpError";
    this.status = status;
    this.code = options.code ?? "error";
    this.headers = options.headers;
  }
}

export function jsonResponse(
  value: unknown,
  status = 200,
  headers: HeadersInit = {},
): Response {
  const merged = new Headers(headers);
  if (!merged.has("content-type")) {
    merged.set("content-type", "application/json; charset=utf-8");
  }
  return new Response(JSON.stringify(value), { status, headers: merged });
}

/** Parses a JSON object body, throwing a 400 HttpError on failure. */
export async function readJsonObject(
  request: Request,
): Promise<Record<string, unknown>> {
  let parsed: unknown;
  try {
    const text = await request.text();
    parsed = text.trim() ? JSON.parse(text) : {};
  } catch {
    throw new HttpError(400, "Request body must be valid JSON", {
      code: "invalid_json",
    });
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new HttpError(400, "Request body must be a JSON object", {
      code: "invalid_json",
    });
  }
  return parsed as Record<string, unknown>;
}

export interface StringFieldOptions {
  required?: boolean;
  minLength?: number;
  maxLength?: number;
  pattern?: RegExp;
  patternMessage?: string;
}

/** Reads and trims a string field from a JSON object body. */
export function stringField(
  body: Record<string, unknown>,
  field: string,
  options: StringFieldOptions = {},
): string | undefined {
  const raw = body[field];
  if (raw === undefined || raw === null) {
    if (options.required) {
      throw new HttpError(400, `${field} is required`, {
        code: "invalid_field",
      });
    }
    return undefined;
  }
  if (typeof raw !== "string") {
    throw new HttpError(400, `${field} must be a string`, {
      code: "invalid_field",
    });
  }
  const value = raw.trim();
  if (!value) {
    if (options.required) {
      throw new HttpError(400, `${field} is required`, {
        code: "invalid_field",
      });
    }
    return undefined;
  }
  if (options.minLength !== undefined && value.length < options.minLength) {
    throw new HttpError(
      400,
      `${field} must be at least ${options.minLength} characters`,
      { code: "invalid_field" },
    );
  }
  if (options.maxLength !== undefined && value.length > options.maxLength) {
    throw new HttpError(
      400,
      `${field} must be at most ${options.maxLength} characters`,
      { code: "invalid_field" },
    );
  }
  if (options.pattern && !options.pattern.test(value)) {
    throw new HttpError(400, options.patternMessage ?? `${field} is invalid`, {
      code: "invalid_field",
    });
  }
  return value;
}

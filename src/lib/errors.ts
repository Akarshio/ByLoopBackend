export class HttpError extends Error {
  constructor(public status: number, message: string, public code = "REQUEST_FAILED", public details?: unknown) {
    super(message);
    this.name = "HttpError";
  }
}

export const fail = (status: number, message: string, code?: string, details?: unknown): never => {
  throw new HttpError(status, message, code, details);
};

export const asObjectId = (value: unknown, label = "id"): string => {
  const text = String(value ?? "").trim();
  if (!/^[a-f\d]{24}$/i.test(text)) fail(400, `Invalid ${label}`, "INVALID_ID");
  return text;
};

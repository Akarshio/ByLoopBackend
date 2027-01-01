import type { Request, Response, NextFunction, RequestHandler } from "express";
import { ZodError } from "zod";
import { HttpError } from "./errors.js";

export const asyncHandler = (fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown>): RequestHandler =>
  (req, res, next) => { void fn(req, res, next).catch(next); };

export const ok = (res: Response, data: unknown, status = 200) =>
  res.status(status).json({ success: true, data });


/** Bind long-running work to the lifetime of the HTTP caller. A normal response
 * close is not cancellation; only a close before writableEnded aborts work. */
export function createRequestAbortSignal(req: Request, res: Response): { signal: AbortSignal; dispose: () => void } {
  const controller = new AbortController();
  const abort = () => {
    if (controller.signal.aborted) return;
    const error = new Error("HTTP caller disconnected before the operation completed");
    error.name = "AbortError";
    Object.assign(error, { code: "FOOD_ROUTE_REQUEST_ABORTED" });
    controller.abort(error);
  };
  const onResponseClose = () => { if (!res.writableEnded) abort(); };
  if (req.aborted || res.destroyed) abort();
  req.once("aborted", abort);
  res.once("close", onResponseClose);
  return {
    signal: controller.signal,
    dispose: () => {
      req.removeListener("aborted", abort);
      res.removeListener("close", onResponseClose);
    },
  };
}

export const routeParam = (req: Request, name: string): string => {
  const value = req.params?.[name];
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new HttpError(400, `Invalid ${name}`, "INVALID_ROUTE_PARAM");
  }
  return value;
};

export const errorHandler = (error: unknown, req: Request, res: Response, _next: NextFunction) => {
  if (res.destroyed || req.aborted) return;
  if (error instanceof ZodError) {
    res.status(400).json({ success: false, code: "VALIDATION_ERROR", message: "The request is invalid", details: error.flatten() });
    return;
  }
  if (error instanceof HttpError) {
    if (["FOOD_ROUTE_CAPACITY_EXCEEDED", "FOOD_ROUTE_QUEUE_TIMEOUT", "FOOD_ROUTE_OPERATION_TIMEOUT"].includes(error.code)) {
      res.setHeader("Retry-After", "1");
    }
    res.status(error.status).json({ success: false, code: error.code, message: error.message, ...(error.details ? { details: error.details } : {}) });
    return;
  }
  const candidate = error as { name?: string; code?: number; message?: string };
  if (candidate?.name === "CastError" || candidate?.name === "ValidationError") {
    res.status(400).json({ success: false, code: "DATA_VALIDATION_ERROR", message: candidate.message ?? "Invalid data" });
    return;
  }
  if (candidate?.code === 11000) {
    res.status(409).json({ success: false, code: "DUPLICATE_RESOURCE", message: "This operation has already been processed" });
    return;
  }
  console.error("[API ERROR]", error);
  res.status(500).json({ success: false, code: "INTERNAL_ERROR", message: "An unexpected server error occurred" });
};

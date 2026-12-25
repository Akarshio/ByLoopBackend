import type { Request, Response, NextFunction, RequestHandler } from "express";
import { ZodError } from "zod";
import { HttpError } from "./errors.js";

export const asyncHandler = (fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown>): RequestHandler =>
  (req, res, next) => { void fn(req, res, next).catch(next); };

export const ok = (res: Response, data: unknown, status = 200) =>
  res.status(status).json({ success: true, data });

export const routeParam = (req: Request, name: string): string => {
  const value = req.params?.[name];
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new HttpError(400, `Invalid ${name}`, "INVALID_ROUTE_PARAM");
  }
  return value;
};

export const errorHandler = (error: unknown, _req: Request, res: Response, _next: NextFunction) => {
  if (error instanceof ZodError) {
    res.status(400).json({ success: false, code: "VALIDATION_ERROR", message: "The request is invalid", details: error.flatten() });
    return;
  }
  if (error instanceof HttpError) {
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

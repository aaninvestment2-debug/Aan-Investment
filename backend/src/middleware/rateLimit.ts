import rateLimit, { ipKeyGenerator } from "express-rate-limit";
import { config } from "../config";
import { TooManyRequestsError } from "../common/errors";

/**
 * Global API rate limiter — one bucket per client IP.
 *
 * - Emits standard `RateLimit-*` headers (draft-7) so clients can self-throttle.
 * - Exempts /health and /health/db so platform probes are never throttled.
 * - On breach, forwards a 429 through our error funnel for a consistent shape
 *   (instead of express-rate-limit's default plaintext body).
 */
export const apiRateLimiter = rateLimit({
    windowMs: config.rateLimit.windowMs,
    limit: config.rateLimit.max,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    skip: (req) => req.path === "/health" || req.path === "/health/db",
    handler: (_req, _res, next) =>
        next(new TooManyRequestsError("Too many requests, please try again later.")),
});

/**
 * Brute-force guard for POST /auth/login. Counts only FAILED attempts, per
 * IP + email: one person mistyping can't lock out the rest of the office
 * behind the same IP, and a successful login never uses up the budget.
 */
export const loginRateLimiter = rateLimit({
    windowMs: config.rateLimit.windowMs,
    limit: config.rateLimit.loginMaxFailures,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    skipSuccessfulRequests: true,
    keyGenerator: (req) =>
        `${ipKeyGenerator(req.ip ?? "")}|${String(req.body?.email ?? "").trim().toLowerCase()}`,
    handler: (_req, _res, next) =>
        next(new TooManyRequestsError("Too many failed login attempts. Please wait 15 minutes and try again.")),
});

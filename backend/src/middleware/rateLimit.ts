import { NextFunction, Request, Response } from 'express';
import { clientKey } from '../utils/clientIp';

// Minimal fixed-window, per-IP rate limiter (in memory, single instance).
// Protects endpoints that spend money (Gemini calls) or storage (uploads).
export function rateLimit(opts: { windowMs: number; max: number }) {
    const hits = new Map<string, { count: number; resetAt: number }>();

    return (req: Request, res: Response, next: NextFunction): void => {
        const now = Date.now();
        const key = clientKey(req.ip);
        let entry = hits.get(key);

        if (!entry || entry.resetAt <= now) {
            entry = { count: 0, resetAt: now + opts.windowMs };
            hits.set(key, entry);
        }
        entry.count++;

        if (hits.size > 10_000) {
            for (const [k, v] of hits) if (v.resetAt <= now) hits.delete(k);
        }

        if (entry.count > opts.max) {
            res.setHeader('Retry-After', Math.ceil((entry.resetAt - now) / 1000).toString());
            res.status(429).json({ success: false, error: 'Too many requests, try again shortly' });
            return;
        }
        next();
    };
}

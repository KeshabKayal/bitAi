import { NextFunction, Request, Response } from 'express';
import { timingSafeEqual } from 'crypto';
import { config } from '../config';

// Protects admin-only routes with a bearer token from the ADMIN_TOKEN env var.
// If ADMIN_TOKEN is unset, admin routes are disabled entirely.
export function requireAdmin(req: Request, res: Response, next: NextFunction): void {
    if (!config.adminToken) {
        res.status(503).json({ success: false, error: 'Admin API disabled: ADMIN_TOKEN is not configured' });
        return;
    }

    const header = req.header('authorization') || '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : '';
    const expected = Buffer.from(config.adminToken);
    const given = Buffer.from(token);

    if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
        res.status(401).json({ success: false, error: 'Unauthorized' });
        return;
    }
    next();
}

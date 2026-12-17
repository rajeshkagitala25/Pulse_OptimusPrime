import type { NextFunction, Request, Response } from 'express';
import type { DecodedIdToken } from 'firebase-admin/auth';
import { adminAuth } from '../lib/firebase-admin.ts';

export const OWNER_EMAIL = 'rajeshkagitala@gmail.com';

export interface AuthRequest extends Request {
  user?: DecodedIdToken;
}

export function isOwnerToken(user: DecodedIdToken | undefined): boolean {
  if (!user?.email) return false;
  return Boolean(user.email_verified && user.email.toLowerCase() === OWNER_EMAIL);
}

export const requireAuth = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction
): Promise<void> => {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    res.status(401).json({ ok: false, error: 'Unauthorized: Missing Firebase ID token.' });
    return;
  }

  const token = authHeader.slice('Bearer '.length).trim();
  if (!token || token.length > 4096) {
    res.status(401).json({ ok: false, error: 'Unauthorized: Invalid token format.' });
    return;
  }

  try {
    req.user = await adminAuth.verifyIdToken(token);
    next();
    return;
  } catch (error) {
    console.error('Error verifying Firebase ID token:', error);
    res.status(401).json({ ok: false, error: 'Unauthorized: Invalid or expired Firebase ID token.' });
    return;
  }
};

export const requireOwnerAuth = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction
): Promise<void> => {
  await requireAuth(req, res, () => {
    if (!isOwnerToken(req.user)) {
      res.status(403).json({
        ok: false,
        error: 'Forbidden: Owner Google SSO session required for this operation.',
      });
      return;
    }
    next();
  });
};

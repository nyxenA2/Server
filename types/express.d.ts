// What lib/auth.js requireAuth puts on the request. Type-check only.
import 'express';

declare global {
  /** Our JWT payload (lib/auth.js, routes/auth.js). */
  interface NovaJwt {
    email: string;
    /** 'web' = website session (no device actions). */
    scope?: string;
    /** Device id: sha256 of the launcher's sealed secret. */
    did?: string;
    /** Legacy MachineGuid binding. */
    hwid?: string;
    /** token_version at issue time (admin revoke). */
    tv?: number;
  }
  namespace Express {
    interface Request {
      _jwt?: NovaJwt;
    }
  }
}

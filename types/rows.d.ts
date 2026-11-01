// Row shapes for typed statements (JSDoc: /** @type {Stmt<[string], PayoutRow>} */ (db.prepare(...))).
// Type-check only (tsconfig.json): Node never loads this file.

/** A prepared statement whose rows have type R. */
type Stmt<P extends unknown[], R = unknown> = import('better-sqlite3').Statement<P, R>;

interface UserRow {
  email: string;
  password: string;
  hwid: string;
  tier: string;
  last_cycle_start: number;
  activations_this_cycle: number;
  extra_activations: number;
  exp_date: number | null;
  referral_code: string | null;
  referred_by: string | null;
  secret_word_hash: string | null;
  email_verified: number;
  verify_code: string | null;
  verify_code_exp: number | null;
  reset_code: string | null;
  reset_code_exp: number | null;
  contact_email: string | null;
  pending_email: string | null;
  token_version: number;
  sapphires: number;
  login_streak: number;
  last_login_ymd: string | null;
  is_promoter: number;
}

interface ActivationRow { game_id: string; game_name: string; activated_at: number }
interface TopGameRow { game_id: string; game_name: string; count: number }
interface PayoutRow { referred_email: string; sapphires: number; commission: number; key_code: string | null; item: string | null; created_at: number }
interface PaidRow { amount: number; created_at: number }
interface RentalRow { email: string; game_id: string; game_name: string; section: string; expires_at: number }
interface ActiveRentalRow { game_id: string; game_name: string; section: string; expires_at: number }
interface EarnerRow { email: string; referral_code: string; earned: number; balance: number; referred: number }

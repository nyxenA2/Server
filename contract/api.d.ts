// Response shapes of the Nova API: the one source for every client.
// Edit HERE only, then `node scripts/sync-contract.mjs` copies it to NovaLauncher/src/contract,
// NovaWebsite/lib/contract and DiscordBot/contract (deploy.mjs fails while a copy differs).
// The server checks its own handlers against it (JSDoc @returns, `npm run typecheck`).

/** GET /api/user-status (launcher, website). */
export interface AccountStatus {
  tier: string;
  activations: number;
  extra: number;
  /** Tier quota per 3 days. */
  base_limit: number;
  /** Ultra/Max only: permanent slots per cycle and how many are used. */
  permanent_limit?: number;
  permanent_activations?: number;
  unlimited: boolean;
  limit_reset_at: string | null;
  tier_expiry: string | null;
  referral_code: string | null;
  referral_used_by: number;
  /** Always true: launchers <= 0.1.41 show the payout ledger only when it is set. */
  is_promoter?: boolean;
  email_verified: boolean;
  contact_email: string | null;
  login_email: string;
  sapphires: number;
  login_streak: number;
  discord: { id: string; linked_at: string } | null;
}

/** Account as the Discord bot sees it (/api/discord/lookup, whoami): lib/auth.js discordAccountPayload. */
export interface BotAccount {
  tier: string;
  activations: number;
  extra: number;
  limit_reset_at: string;
  tier_expiry: string | null;
  sapphires: number;
  email_verified: boolean;
  contact_email: string | null;
  login_email: string;
  referral_code: string | null;
  referral_used_by: number;
  login_streak: number;
}

export type RoomNetState = 'off' | 'starting' | 'ready' | 'adapter' | 'error';

/** A lobby (GET /api/rooms, /api/rooms/me, SSE `room`, /api/discord/rooms): rooms.js view(). */
export interface RoomView {
  id: string;
  appId: string;
  game: string;
  name: string;
  host: string;
  players: number;
  max: number;
  members: string[];
  /** nickname -> slot (last octet of 10.77.0.<slot>) */
  slots: Record<string, number>;
  /** nickname -> avatar URL (null = none) */
  avatars: Record<string, string | null>;
  /** Host-set: off | game; 'net' = old launchers' virtual LAN, treated as game. */
  mode: 'off' | 'net' | 'game';
  /** 'photon_cloud': players meet by `code`. */
  network: 'photon_cloud' | 'addon' | null;
  /** Catalog launch options with {code}; null = none. */
  joinArgs: string | null;
  /** In-game room code a member shared ('' = none). */
  code: string;
  /** Each member's network state as reported; missing = older launcher. */
  net?: Record<string, RoomNetState>;
}

export type FriendStatus = 'offline' | 'online' | 'in-game' | 'dnd';

/** One account in GET /api/friends: friends.js card(). */
export interface FriendCard {
  /** Public profile id, shown as #id; the handle for accounts without a nickname. */
  id: number;
  nickname: string | null;
  avatar: string | null;
  status?: FriendStatus;
  /** What they are playing right now. */
  game?: string | null;
}

/** GET /api/notifications, SSE `notification`. */
export interface ApiNotification {
  id: number;
  kind: string;
  title: string;
  body: string;
  created_at: number;
}

/** GET /api/latest-version. */
export interface LatestVersion {
  version: string;
  notes: string;
  url: string;
}

/** GET /api/shop: rubles by days per tier, activations per 3 days per tier, sapphire packs; rentals in sapphires by section and days (0 = forever). */
export interface Shop {
  prices: { tiers: Record<string, Record<string, number>>; limits: Record<string, number>; sapphire_packs?: number[] };
  rentals: Record<string, Record<string, number>>;
}

// ---- Discord admin panel: /api/bot-admin/* (routes/botAdmin.js, x-bot-admin-secret). Game-catalog routes (botGames.js) stay untyped. ----

/** Answer of /api/bot-admin/user and every /user/* action (botAdminCard). */
export interface BotUserCard extends BotAccount {
  referred_by: string | null;
  hwid_bound: boolean;
  /** Device names. */
  devices: string[];
  discord_id: string | null;
  rentals: number;
  beta: boolean;
  referral_earned: number;
  referral_balance: number;
}

/** GET /api/bot-admin/earners: referrers with unpaid commission. */
export interface BotEarner {
  email: string;
  referral_code: string;
  earned: number;
  balance: number;
  referred: number;
  shared_ip_buyers: number;
}

/** GET /api/bot-admin/payouts, POST /payouts/mark (payoutsView). */
export interface BotPayouts {
  email: string;
  total: number;
  paid: number;
  balance: number;
  payouts: { referred_email: string; sapphires: number; commission: number; key_code: string | null; item: string | null; created_at: number; shared_ip: boolean }[];
  paid_list: { amount: number; created_at: number }[];
  payout_settings: { bank: string; account: string; payout_day: number; day_changed_at: number } | null;
}

/** POST /api/bot-admin/user/delete. */
export interface BotDeleted { success: true; email: string; backup: string }

/** POST /api/bot-admin/promo: `key` is the stored key row. */
export interface BotPromo { success: true; key: { code: string; type: string; reward_type: string | null; tier: string | null; cycles: number; used: boolean; used_by: string[]; source: string } }

/** POST /api/bot-admin/games/reload. */
export interface BotCatalogCounts { success: true; counts: { standard: number; unique: number; adult: number; exclusive: number } }

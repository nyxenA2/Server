// Cloudflare Worker: the VPS (RU) can't reach discord.com, so it asks this relay to swap an OAuth code for the profile.
// Secrets (wrangler secret put): DISCORD_CLIENT_ID, DISCORD_CLIENT_SECRET, RELAY_KEY (same as DISCORD_RELAY_KEY on the server).
export default {
  async fetch(req, env) {
    if (req.method !== 'POST' || req.headers.get('x-relay-key') !== env.RELAY_KEY) return new Response('forbidden', { status: 403 });
    const { code, redirect_uri } = await req.json().catch(() => ({}));
    if (typeof code !== 'string' || typeof redirect_uri !== 'string') return new Response('bad request', { status: 400 });
    const tok = await fetch('https://discord.com/api/oauth2/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: env.DISCORD_CLIENT_ID, client_secret: env.DISCORD_CLIENT_SECRET, grant_type: 'authorization_code', code, redirect_uri,
      }),
    }).then((r) => r.json());
    if (!tok.access_token) return new Response('token', { status: 502 });
    const me = await fetch('https://discord.com/api/users/@me', { headers: { authorization: `Bearer ${tok.access_token}` } }).then((r) => r.json());
    if (!me.id) return new Response('profile', { status: 502 });
    return Response.json({ id: me.id, email: me.email ?? null, verified: me.verified === true });
  },
};

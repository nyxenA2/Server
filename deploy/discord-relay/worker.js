// Cloudflare Worker: the VPS (RU) can't reach discord.com, so it asks this relay to swap an OAuth code for the profile.
// Secrets (wrangler secret put): DISCORD_CLIENT_ID, DISCORD_CLIENT_SECRET, RELAY_KEY (same as DISCORD_RELAY_KEY on the server).
export default {
  async fetch(req, env) {
    if (req.method !== 'POST' || req.headers.get('x-relay-key') !== env.RELAY_KEY) return new Response('forbidden', { status: 403 });
    const { code, redirect_uri, guild_id } = await req.json().catch(() => ({}));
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
    // Member of our server? 200 with scope guilds.members.read, 404/403 otherwise. No e-mail is requested or returned.
    const inGuild = typeof guild_id === 'string' && /^\d+$/.test(guild_id)
      && (await fetch(`https://discord.com/api/users/@me/guilds/${guild_id}/member`, { headers: { authorization: `Bearer ${tok.access_token}` } })).status === 200;
    return Response.json({ id: me.id, username: me.global_name || me.username || '', in_guild: inGuild });
  },
};

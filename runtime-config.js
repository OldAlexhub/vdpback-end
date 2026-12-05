export function runtimeConfig(env = process.env) {
  const production = env.NODE_ENV === 'production' || env.RENDER === 'true';
  const port = Number(env.PORT || (production ? 10000 : 4000));
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT must be a valid TCP port.');
  if (production && !/^mongodb(?:\+srv)?:\/\//.test(env.MONGO_URL_PROJECT_DATABASE || '')) throw new Error('Production requires MONGO_URL_PROJECT_DATABASE for the dedicated project MongoDB database; demo file storage is local only.');
  if (!env.SESSION_SECRET || env.SESSION_SECRET.length < 32 || /replace-with|change-me/i.test(env.SESSION_SECRET)) throw new Error('Set SESSION_SECRET to a random secret of at least 32 characters.');
  const raw = [env.PUBLIC_API_URL || env.RENDER_EXTERNAL_URL, ...(env.ALLOWED_ORIGINS || '').split(',')].filter(Boolean);
  if (!production) raw.push('http://localhost:3000', 'http://127.0.0.1:3000');
  const allowedOrigins = [...new Set(raw.map(value => {
    try {
      const url = new URL(value.trim());
      if (!['https:', ...(production ? [] : ['http:'])].includes(url.protocol) || url.username || url.password || url.search || url.hash || url.pathname !== '/') throw new Error();
      return url.origin;
    } catch { throw new Error('PUBLIC_API_URL and ALLOWED_ORIGINS must contain exact website origins, using HTTPS in production.'); }
  }))];
  if (production && !allowedOrigins.length) throw new Error('Set PUBLIC_API_URL or ALLOWED_ORIGINS to the HTTPS application origin.');
  return { production, port, host: production ? '0.0.0.0' : '127.0.0.1', allowedOrigins };
}

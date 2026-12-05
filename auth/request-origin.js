export const untrustedCrossSite = request => request.get('Sec-Fetch-Site') === 'cross-site' && !request.compassTrustedOrigin;

export function originPolicy(allowedOrigins = [], production = false) {
  const allowed = new Set(allowedOrigins);
  return (request, response, next) => {
    const origin = request.get('Origin');
    const sameOrigin = !production && origin === `${request.protocol}://${request.get('host')}`;
    request.compassTrustedOrigin = !!origin && (allowed.has(origin) || sameOrigin);
    if (origin && !request.compassTrustedOrigin) return response.status(403).json({ message: 'This website is not allowed to access Compass Finance.' });
    if (request.compassTrustedOrigin) {
      response.set('Access-Control-Allow-Origin', origin); response.vary('Origin');
      response.set('Access-Control-Allow-Credentials', 'true');
    }
    // PDF links and iframe navigations do not send an Origin header. Read
    // requests still enforce session/ownership; unknown script origins above
    // and untrusted cross-site writes remain blocked.
    if (untrustedCrossSite(request) && !['GET', 'HEAD'].includes(request.method)) return response.status(403).json({ message: 'Use the Compass Finance website.' });
    if (request.method === 'OPTIONS') {
      if (!request.compassTrustedOrigin) return response.status(403).end();
      response.set('Access-Control-Allow-Methods', 'GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS');
      response.set('Access-Control-Allow-Headers', 'Content-Type');
      response.set('Access-Control-Max-Age', '600');
      return response.status(204).end();
    }
    next();
  };
}

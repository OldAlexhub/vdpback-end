export function loginThrottle({ now = () => Date.now(), limit = 30, windowMs = 15 * 60000 } = {}) {
  const attempts = new Map();
  return (request, response, next) => {
    if (request.method !== 'POST') return next();
    const time = now(), key = request.ip;
    for (const [address, row] of attempts) if (row.until <= time) attempts.delete(address);
    let row = attempts.get(key);
    if (!row) {
      if (attempts.size >= 10000) attempts.delete(attempts.keys().next().value);
      row = { count: 0, until: time + windowMs }; attempts.set(key, row);
    }
    if (++row.count > limit) {
      response.set('Retry-After', String(Math.ceil((row.until - time) / 1000)));
      return response.status(429).json({ message: 'Too many sign-in attempts. Please try again later.' });
    }
    next();
  };
}

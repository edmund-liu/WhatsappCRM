// Read a JSON body and keep the exact bytes, which Meta's signature covers.
//
// This listens to the request itself instead of using body-parser: a host that
// has already read the body and replays it (Vercel's request helpers do) makes
// body-parser skip it, and the bytes would be lost.
const LIMIT = 3 * 1024 * 1024;

export function readJsonBody(req, res, next) {
  if (req.method !== 'POST') return next();
  const chunks = [];
  let size = 0;
  req.on('data', (chunk) => {
    size += chunk.length;
    if (size <= LIMIT) chunks.push(Buffer.from(chunk));
  });
  req.on('error', next);
  req.on('end', () => {
    if (size > LIMIT) return res.sendStatus(413);
    req.rawBody = Buffer.concat(chunks);
    try {
      req.body = req.rawBody.length ? JSON.parse(req.rawBody.toString('utf8')) : {};
    } catch {
      return res.sendStatus(400);
    }
    next();
  });
}

// Proxies the public Google Doc export so the browser never hits Google CORS/redirects.
const DOC_ID = '1wyqrgNmWsAuQvwmqUBDHZ1ZvgmkDLCXBBRU9XQSZxjc';
const EXPORT_URL = `https://docs.google.com/document/d/${DOC_ID}/export?format=txt`;

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') {
    res.statusCode = 204;
    return res.end();
  }
  if (req.method !== 'GET') {
    res.statusCode = 405;
    return res.end('Method not allowed');
  }

  try {
    const upstream = await fetch(EXPORT_URL, {
      redirect: 'follow',
      headers: { 'User-Agent': 'create-site-config-proxy/1.0' },
    });
    if (!upstream.ok) {
      res.statusCode = 502;
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      return res.end(`Upstream HTTP ${upstream.status}`);
    }
    const text = await upstream.text();
    const trimmed = text.trim();
    if (trimmed.startsWith('<!') || trimmed.toLowerCase().startsWith('<html')) {
      res.statusCode = 502;
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      return res.end('Google Doc export returned HTML (doc may be private)');
    }
    // Short CDN cache; clients also cache-bust with ?t=
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Cache-Control', 'public, s-maxage=60, stale-while-revalidate=300');
    res.statusCode = 200;
    return res.end(text);
  } catch (err) {
    res.statusCode = 502;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    return res.end(`Proxy error: ${err && err.message ? err.message : String(err)}`);
  }
};

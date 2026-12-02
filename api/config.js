// Proxies the public Google Doc export so the browser never hits Google CORS/redirects.
const DOC_ID = '1wyqrgNmWsAuQvwmqUBDHZ1ZvgmkDLCXBBRU9XQSZxjc';
const EXPORT_URL = `https://docs.google.com/document/d/${DOC_ID}/export?format=txt`;

// Map legacy create-found.org (old PHP site) URLs to their new equivalents so
// stale values in the Google Doc keep working.
function mapLegacyUrl(url, label) {
  const m = /^https?:\/\/(?:www\.)?create-found\.org(\/[^?#]*)?([?#].*)?$/i.exec(String(url || '').trim());
  if (!m) return url;
  const raw = m[1] || '/';
  const path = raw.toLowerCase();
  const lbl = String(label || '').toLowerCase();
  const table = {
    '/': '/', '/index.php': '/', '/contact.php': '/contact', '/legalnotice.php': '/legal',
    '/board_of_directors.php': '/board', '/donate.php': '/donate', '/mission.php': '/#mission',
    '/aboutus.php': '/#about', '/programs.php': '/#programs', '/volunteers.php': '/#volunteers',
    '/sponsors.php': '/#sponsors', '/team.php': '/#programs', '/links.php': '/'
  };
  if (table[path]) return table[path];
  if (/^\/(documents|images)\//.test(path)) return raw + (m[2] || '');
  if (path.endsWith('.php')) {
    if (/award/.test(lbl)) return '/usopen-documents#awards';
    if (/nominat/.test(lbl)) return '/usopen-documents#nominations';
    if (/polic|guideline/.test(lbl)) return '/usopen-documents#policies';
    if (/conduct|waiver/.test(lbl)) return '/usopen-documents#code-of-conduct';
    if (/result/.test(lbl)) return '/usopen-documents#results';
    if (/createu\.s\.open|championship|^\/2026\.php|pegperfect|uso-program/.test(path)) return '/usopen';
    return '/';
  }
  return url;
}

function rewriteLegacyLinks(text) {
  const labels = {};
  text.split(/\r?\n/).forEach(line => {
    const m = /^\s*((?:USOPEN_DOC|RESOURCE)_\d+)_LABEL\s*:\s*(.*)$/i.exec(line);
    if (m) labels[m[1].toUpperCase()] = m[2].trim();
  });
  return text.split(/\r?\n/).map(line => {
    const m = /^(\s*([A-Za-z0-9_]+)\s*:\s*)(https?:\/\/(?:www\.)?create-found\.org\S*)\s*$/i.exec(line);
    if (!m) return line;
    const k = /^((?:USOPEN_DOC|RESOURCE)_\d+)_URL$/i.exec(m[2]);
    return m[1] + mapLegacyUrl(m[3], k ? labels[k[1].toUpperCase()] : '');
  }).join('\n');
}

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
    const text = rewriteLegacyLinks(await upstream.text());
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

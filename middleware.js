// Vercel Routing Middleware: optional password on the unlinked /admin page.
// Set ADMIN_PASSWORD (and optionally ADMIN_USER, default "create") in the Vercel
// project's environment variables to require a browser sign-in for /admin.
// When ADMIN_PASSWORD is not set, /admin is reachable by anyone who knows the URL
// (it is unlinked and noindex, and only shows what /api/config already makes public).
export const config = { matcher: ['/admin', '/admin.html'] };

export default function middleware(request) {
  const password = process.env.ADMIN_PASSWORD;
  if (!password) return; // continue to the static page
  const user = process.env.ADMIN_USER || 'create';
  const header = request.headers.get('authorization') || '';
  if (header.startsWith('Basic ')) {
    try {
      const [u, ...rest] = atob(header.slice(6)).split(':');
      if (u === user && rest.join(':') === password) return;
    } catch (e) { /* fall through */ }
  }
  return new Response('Authentication required', {
    status: 401,
    headers: { 'WWW-Authenticate': 'Basic realm="CREATE site admin", charset="UTF-8"', 'Cache-Control': 'no-store' },
  });
}

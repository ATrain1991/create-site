// Vercel Routing Middleware: sign-in gate for the unlinked /admin request portal.
// FAILS CLOSED: if ADMIN_PASSWORD or SESSION_SECRET is missing, /admin returns 503.
// Session: httpOnly signed cookie set by /api/portal/login (same signing as api/_lib/portal.js).
export const config = { matcher: ['/admin', '/admin.html', '/admin/:path*'] };

const COOKIE = '__Host-cp_session';
const enc = new TextEncoder();

function b64u(bytes) {
  let s = '';
  bytes.forEach((b) => { s += String.fromCharCode(b); });
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
async function sha256hex(s) {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(s)));
  return Array.from(d).map((b) => b.toString(16).padStart(2, '0')).join('');
}
async function hmac(keyStr, msg) {
  const key = await crypto.subtle.importKey('raw', enc.encode(keyStr), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64u(new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(msg))));
}
function eq(a, b) {
  if (a.length !== b.length) return false;
  let r = 0; for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}
async function validSession(request, password, secret) {
  const m = new RegExp('(?:^|;\\s*)' + COOKIE.replace(/[-]/g, '\\-') + '=([^;]+)').exec(request.headers.get('cookie') || '');
  if (!m) return false;
  const [payload, sig] = m[1].split('.');
  if (!payload || !sig) return false;
  const want = await hmac(secret + '|' + (await sha256hex(password)), payload);
  if (!eq(sig, want)) return false;
  try {
    const data = JSON.parse(atob(payload.replace(/-/g, '+').replace(/_/g, '/')));
    return data.exp && data.exp > Date.now() / 1000;
  } catch (e) { return false; }
}

const HEADERS = { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow' };

function page(body) {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1.0"/><meta name="robots" content="noindex, nofollow"/>
<title>Sign in | CREATE Foundation</title>
<link rel="preconnect" href="https://fonts.googleapis.com"/><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin/>
<link href="https://fonts.googleapis.com/css2?family=Barlow+Condensed:wght@500;600;700&family=Barlow:wght@400;500;600&display=swap" rel="stylesheet"/>
<style>
*,*::before,*::after{box-sizing:border-box;margin:0;padding:0}
body{font-family:'Barlow',system-ui,sans-serif;background:#000;color:#fff;min-height:100vh;display:flex;flex-direction:column}
nav{height:56px;display:flex;align-items:center;padding:0 28px;border-bottom:1px solid #1c1c1c}
nav a{font-size:20px;font-weight:600;letter-spacing:4px;color:#fff;text-decoration:none}
main{flex:1;display:flex;align-items:center;justify-content:center;padding:40px 20px}
.card{width:100%;max-width:420px;background:#0b0b0b;border:1px solid #1f1f1f;border-top:3px solid #e31937;padding:36px 30px}
h1{font-family:'Barlow Condensed',sans-serif;font-size:34px;font-weight:700;letter-spacing:.5px;margin-bottom:6px}
p{font-size:15px;color:rgba(255,255,255,.7);line-height:1.6;margin-bottom:22px}
label{display:block;font-size:13px;letter-spacing:1px;text-transform:uppercase;color:rgba(255,255,255,.6);margin-bottom:8px}
input{width:100%;background:#111;border:1px solid #333;padding:14px;color:#fff;font-size:17px;font-family:inherit}
input:focus{outline:none;border-color:#e31937}
button{margin-top:18px;width:100%;background:#e31937;color:#fff;border:none;padding:14px;font-size:16px;font-weight:600;font-family:inherit;cursor:pointer}
button:disabled{opacity:.6;cursor:wait}
.err{display:none;margin-top:14px;padding:12px 14px;border-left:3px solid #e31937;background:#160a0c;font-size:14px;color:#ffd5db}
.err.show{display:block}
</style></head><body><nav><a href="/">CREATE</a></nav><main>${body}</main></body></html>`;
}

function loginPage(failed) {
  return page(`<form class="card" id="f" method="post" action="/api/portal/login">
<h1>Website requests</h1>
<p>Sign in to send changes for the CREATE website and approve them.</p>
<label for="nm">Your name</label>
<input id="nm" name="name" type="text" maxlength="60" autocomplete="name" required autofocus/>
<label for="pw" style="margin-top:16px">Password</label>
<input id="pw" name="password" type="password" autocomplete="current-password" required/>
<button id="b" type="submit">Sign in</button>
<div class="err${failed ? ' show' : ''}" id="e" role="alert">${failed ? 'That password didn’t work. Please try again.' : ''}</div>
</form>
<script>
document.getElementById('f').addEventListener('submit',async function(ev){
  ev.preventDefault();var b=document.getElementById('b'),e=document.getElementById('e');
  b.disabled=true;b.textContent='Signing in…';e.className='err';
  try{var r=await fetch('/api/portal/login',{method:'POST',headers:{'Content-Type':'application/json','X-Portal':'1'},
    body:JSON.stringify({name:document.getElementById('nm').value,password:document.getElementById('pw').value})});
    if(r.ok){location.replace('/admin');return;}
    var j={};try{j=await r.json();}catch(x){}
    e.textContent=j.error||'Sign-in failed. Please try again.';e.className='err show';
  }catch(x){e.textContent='Network problem. Please try again.';e.className='err show';}
  b.disabled=false;b.textContent='Sign in';
});
</script>`);
}

export default async function middleware(request) {
  const password = process.env.ADMIN_PASSWORD;
  const secret = process.env.SESSION_SECRET;
  if (!password || !secret) {
    return new Response(page('<div class="card"><h1>Not available</h1><p>This page isn’t set up yet. Please contact Alex.</p></div>'),
      { status: 503, headers: HEADERS });
  }
  if (await validSession(request, password, secret)) return; // continue to admin.html
  const failed = new URL(request.url).searchParams.get('login') === 'failed';
  return new Response(loginPage(failed), { status: 401, headers: HEADERS });
}

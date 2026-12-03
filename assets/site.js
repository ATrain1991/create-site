/* Shared helpers for every page (design review round 2). */
(function () {
  var CREATE = window.CREATE = window.CREATE || {};

  // Footer copyright year comes from today's date, never from the season year.
  CREATE.setYear = function () {
    var y = String(new Date().getFullYear());
    document.querySelectorAll('.js-year').forEach(function (el) { el.textContent = y; });
  };

  CREATE.isHttpUrl = function (v) { return /^https?:\/\/\S+$/i.test(String(v || '').trim()); };
  CREATE.isInternal = function (href) {
    if (!href || /^(mailto:|tel:|#)/i.test(href)) return false;
    try { return new URL(href, location.href).origin === location.origin; } catch (e) { return false; }
  };
  // Internal pages open in the same tab. Documents (PDF/DOC) may still open in a new tab.
  CREATE.fixLinkTargets = function (root) {
    (root || document).querySelectorAll('a[href]').forEach(function (a) {
      var href = a.getAttribute('href');
      var doc = /\.(pdf|docx?)(?:[?#].*)?$/i.test(href || '');
      if (CREATE.isInternal(href)) { if (!doc) a.removeAttribute('target'); }
      else if (CREATE.isHttpUrl(href)) { a.setAttribute('target', '_blank'); a.setAttribute('rel', 'noopener noreferrer'); }
    });
  };

  // Google Docs/Drive "edit" share links -> read-only view of the same document.
  CREATE.viewUrl = function (url) {
    var s = String(url || '').trim();
    var m = /^https:\/\/docs\.google\.com\/(document|spreadsheets|presentation)\/d\/([A-Za-z0-9_-]+)\/edit\b.*$/i.exec(s);
    if (m) return 'https://docs.google.com/' + m[1] + '/d/' + m[2] + '/preview';
    return s;
  };

  // The U.S. Open event window, parsed from a value like "March 15–24, 2027"
  // (USOPEN_META_DATES in the config Doc). Times are US Central.
  var MONTHS = ['january','february','march','april','may','june','july','august','september','october','november','december'];
  CREATE.eventWindow = function (text) {
    var m = /([A-Za-z]+)\s+(\d{1,2})\s*[–—-]\s*(?:([A-Za-z]+)\s+)?(\d{1,2}),?\s*(\d{4})/.exec(String(text || ''));
    if (!m) return null;
    var m1 = MONTHS.indexOf(m[1].toLowerCase()), m2 = m[3] ? MONTHS.indexOf(m[3].toLowerCase()) : m1, y = +m[5];
    if (m1 < 0 || m2 < 0) return null;
    // Midnight Central (UTC-6 in March before DST, UTC-5 after; use -6 for the start, -5 for the end to be generous).
    return { start: Date.UTC(y, m1, +m[2], 6), end: Date.UTC(y, m2, +m[4] + 1, 5) };
  };
  CREATE.isEventLive = function (text) {
    if (/[?&]preview-live=1\b/.test(location.search)) return true; // manual preview only
    var w = CREATE.eventWindow(text);
    var now = Date.now();
    return !!w && now >= w.start && now < w.end;
  };
  CREATE.isWebcastItem = function (badge, title, url) {
    return /\blive\b/i.test(badge || '') || /webcast/i.test(title || '') || /webcast/i.test(url || '');
  };

  // Mobile menu
  CREATE.initMenu = function () {
    var ham = document.getElementById('hamburger');
    var mm = document.getElementById('mobile-menu');
    var cls = document.getElementById('close-menu');
    if (!ham || !mm || !cls || ham.dataset.ready) return;
    ham.dataset.ready = '1';
    var close = function () { mm.classList.remove('open'); document.body.style.overflow = ''; ham.setAttribute('aria-expanded', 'false'); };
    ham.addEventListener('click', function () { mm.classList.add('open'); document.body.style.overflow = 'hidden'; ham.setAttribute('aria-expanded', 'true'); });
    cls.addEventListener('click', close);
    mm.querySelectorAll('a').forEach(function (l) { l.addEventListener('click', close); });
    document.addEventListener('keydown', function (e) { if (e.key === 'Escape') close(); });
  };

  function ready() { CREATE.setYear(); CREATE.fixLinkTargets(); CREATE.initMenu(); }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', ready); else ready();
})();

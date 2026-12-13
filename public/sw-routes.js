/* eslint-disable no-restricted-globals */
// Route helpers for public/sw.js (C13 item 1), plain script so the worker can importScripts it
// and node tests can require it.
(function (root) {
  var OFFLINE_URL = '/offline.html';

  // The screens a till needs while offline. Visited pages are cached too; these are fetched up
  // front so a route the cashier has not opened yet still paints offline.
  var SHELL_SECTIONS = ['', 'pin-login', 'sell', 'orders', 'returns', 'drawer', 'tables', 'sync-monitor'];

  function shellRoutes(slug) {
    if (!slug || !/^[a-z0-9][a-z0-9-]*$/i.test(slug)) return [];
    return SHELL_SECTIONS.map(function (s) { return s ? '/' + slug + '/' + s : '/' + slug; });
  }

  // The cached document to serve for an offline navigation: the exact page, else a cached page
  // of the same tenant section (/slug/orders/123 for /slug/orders/999), else the offline page.
  // Never another section: its HTML carries that screen's data and would paint the wrong page.
  function pickFallback(path, cachedPaths) {
    var clean = (path || '').replace(/\/+$/, '') || '/';
    if (cachedPaths.indexOf(clean) !== -1) return clean;
    var parts = clean.split('/').filter(Boolean);
    if (parts.length >= 2) {
      var section = '/' + parts[0] + '/' + parts[1];
      if (cachedPaths.indexOf(section) !== -1) return section;
      for (var i = 0; i < cachedPaths.length; i++) {
        if (cachedPaths[i].indexOf(section + '/') === 0) return cachedPaths[i];
      }
    }
    return OFFLINE_URL;
  }

  // Same-origin script and stylesheet urls a page loads.
  function extractAssetUrls(html) {
    var out = [];
    var re = /(?:src|href)="(\/_next\/static\/[^"]+)"/g;
    var m;
    while ((m = re.exec(html || '')) !== null) {
      if (out.indexOf(m[1]) === -1) out.push(m[1]);
    }
    return out;
  }

  var api = { OFFLINE_URL: OFFLINE_URL, shellRoutes: shellRoutes, pickFallback: pickFallback, extractAssetUrls: extractAssetUrls };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.swRoutes = api;
})(typeof self !== 'undefined' ? self : this);

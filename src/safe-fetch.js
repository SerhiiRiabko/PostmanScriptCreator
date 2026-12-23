'use strict';
/*
 * Downloads a page whose address was typed by a user, without letting that user reach
 * anything private through this server (SSRF):
 *  - only http/https, and only public IP addresses. The check happens inside the DNS
 *    lookup of the connection itself, so a name cannot resolve to one address for the
 *    check and to another for the connection;
 *  - this server's own addresses are reachable on ports 80/443 only (what nginx publishes);
 *  - every redirect is checked again; the token is dropped when the redirect leaves the site;
 *  - size and time are limited.
 */
const http  = require('http');
const https = require('https');
const net   = require('net');
const dns   = require('dns');
const os    = require('os');
const zlib  = require('zlib');

const MAX_BYTES = 10 * 1024 * 1024;
const MAX_REDIRECTS = 5;

/* message is safe to show to the user; status is the HTTP status, if there was one. */
class FetchError extends Error {
  constructor(message, status) { super(message); this.status = status; }
}

function blockList(family, nets) {
  const list = new net.BlockList();
  for (const n of nets) { const [ip, bits] = n.split('/'); list.addSubnet(ip, Number(bits), family); }
  return list;
}
const PRIVATE4 = blockList('ipv4', [
  '0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16', '172.16.0.0/12',
  '192.0.0.0/24', '192.0.2.0/24', '192.88.99.0/24', '192.168.0.0/16', '198.18.0.0/15',
  '198.51.100.0/24', '203.0.113.0/24', '224.0.0.0/4', '240.0.0.0/4',
]);
// IPv6: only global unicast, minus ranges that embed or tunnel other addresses.
const GLOBAL6  = blockList('ipv6', ['2000::/3']);
const SPECIAL6 = blockList('ipv6', ['2001::/23', '2001:db8::/32', '2002::/16', '3fff::/20']);

function isPublicIp(ip) {
  if (net.isIPv4(ip)) return !PRIVATE4.check(ip, 'ipv4');
  if (net.isIPv6(ip)) return GLOBAL6.check(ip, 'ipv6') && !SPECIAL6.check(ip, 'ipv6');
  return false;
}
function isOwnIp(ip) {
  return Object.values(os.networkInterfaces()).flat().some(a => a && a.address === ip);
}
const policy = {
  isAllowed(ip, port) {
    return isPublicIp(ip) && (port === 80 || port === 443 || !isOwnIp(ip));
  },
};

const PRIVATE_MSG = 'Ця адреса внутрішня або локальна, сайт не може її відкрити. '
  + 'Потрібне посилання, доступне з інтернету, або завантаж файл Swagger (JSON) кнопкою «Import».';

function guardedLookup(port) {
  return (hostname, opts, cb) => {
    dns.lookup(hostname, { all: true }, (err, found) => {
      if (err) return cb(new FetchError('Не знайшов такої адреси: ' + hostname));
      const ok = found.filter(a => policy.isAllowed(a.address, port));
      if (!ok.length) return cb(new FetchError(PRIVATE_MSG));
      if (opts && opts.all) return cb(null, ok);
      cb(null, ok[0].address, ok[0].family);
    });
  };
}

function decoder(encoding) {
  switch (String(encoding || '').toLowerCase()) {
    case '': case 'identity': return null;
    case 'gzip': case 'x-gzip': return zlib.createGunzip();
    case 'deflate': return zlib.createInflate();
    case 'br': return zlib.createBrotliDecompress();
    default: throw new FetchError('Сервер відповів у невідомому стисненні');
  }
}

function requestOnce(url, headers, deadline) {
  return new Promise((resolve, reject) => {
    const port = Number(url.port) || (url.protocol === 'https:' ? 443 : 80);
    const host = url.hostname.replace(/^\[|\]$/g, '');
    // For a literal IP the socket never calls lookup, so it is checked here.
    if (net.isIP(host) && !policy.isAllowed(host, port)) return reject(new FetchError(PRIVATE_MSG));

    const left = deadline - Date.now();
    let timer = null;
    let req = null;
    const done = (fn, value) => { clearTimeout(timer); fn(value); if (req) req.destroy(); };
    const fail = e => done(reject, e instanceof FetchError ? e
      : new FetchError('Не вдалося відкрити ' + url.host + (e && e.code ? ' (' + e.code + ')' : '')));
    if (left <= 0) return reject(new FetchError('Сайт відповідає надто довго'));
    timer = setTimeout(() => fail(new FetchError('Сайт ' + url.host + ' відповідає надто довго')), left);

    req = (url.protocol === 'https:' ? https : http).request(url, {
      method: 'GET', agent: false, lookup: guardedLookup(port),
      headers: {
        'User-Agent': 'PostmanScriptCreator', 'Accept-Encoding': 'gzip, identity',
        Accept: 'application/json, application/yaml, text/yaml, text/html;q=0.9, */*;q=0.8', ...headers,
      },
    }, res => {
      const location = res.headers.location;
      if (res.statusCode >= 300 && res.statusCode < 400 && location) {
        return done(resolve, { redirect: location });
      }
      let stream = res;
      try {
        const d = decoder(res.headers['content-encoding']);
        if (d) { stream = res.pipe(d); res.on('error', fail); }
      } catch (e) { return fail(e); }
      const chunks = [];
      let size = 0;
      stream.on('data', c => {
        size += c.length;      // counted after decompression
        if (size > MAX_BYTES) return fail(new FetchError('Файл завеликий (понад 10 МБ)'));
        chunks.push(c);
      });
      stream.on('error', fail);
      stream.on('end', () => done(resolve, {
        status: res.statusCode,
        type: String(res.headers['content-type'] || '').toLowerCase(),
        text: Buffer.concat(chunks).toString('utf8').replace(/^﻿/, ''),
      }));
    });
    req.on('error', fail);
    req.end();
  });
}

/* Same site for the token: same origin, or the usual http -> https upgrade of one host. */
function sameSite(from, to) {
  return from.origin === to.origin
    || (from.hostname === to.hostname && from.protocol === 'http:' && to.protocol === 'https:' && !from.port && !to.port);
}

/* Returns { status, type, text, url }. secretHeaders go only to the site of the first address. */
async function fetchPublic(address, { secretHeaders = {}, deadline = Date.now() + 20000 } = {}) {
  let url = new URL(address);
  let secret = secretHeaders;
  for (let i = 0; i <= MAX_REDIRECTS; i++) {
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new FetchError('Підтримуються лише посилання http і https');
    const r = await requestOnce(url, secret, deadline);
    if (!r.redirect) return { ...r, url };
    let next;
    try { next = new URL(r.redirect, url); } catch { throw new FetchError('Сайт переадресовує на неправильну адресу'); }
    if (!sameSite(url, next)) secret = {};
    url = next;
  }
  throw new FetchError('Забагато переадресацій');
}

module.exports = { fetchPublic, FetchError, isPublicIp, policy, sameSite };

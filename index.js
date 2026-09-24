const crypto = require('node:crypto');
const dns = require('node:dns').promises;
const net = require('node:net');
const express = require('express');

const app = express();
app.disable('x-powered-by');
app.use(express.urlencoded({ extended: false, limit: '16kb' }));
app.use((req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    if (req.method === 'OPTIONS') return res.sendStatus(200);
    next();
});

const PORT = process.env.PORT || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const ADDON_ID = 'org.xtremio.addon';
const CATEGORY_TIMEOUT_MS = Math.max(15000, Number(process.env.UPSTREAM_CATEGORY_TIMEOUT_MS) || 30000);
const LIST_TIMEOUT_MS = Math.max(30000, Number(process.env.UPSTREAM_LIST_TIMEOUT_MS) || 120000);
const LIST_CONCURRENCY = Math.max(1, Math.min(4, Number(process.env.UPSTREAM_LIST_CONCURRENCY) || 1));
const LIST_CACHE_TTL_MS = Math.max(1000, Number(process.env.UPSTREAM_LIST_TTL_MS) || 20 * 60 * 1000);
const BACKGROUND_REFRESH_MS = Math.max(1000, Number(process.env.UPSTREAM_BACKGROUND_REFRESH_MS) || 2 * 60 * 60 * 1000);
const CATEGORY_REFRESH_MS = Math.max(1000, Number(process.env.UPSTREAM_CATEGORY_REFRESH_MS) || 6 * 60 * 60 * 1000);
const SERIES_INFO_REFRESH_MS = Math.max(1000, Number(process.env.UPSTREAM_SERIES_INFO_REFRESH_MS) || 6 * 60 * 60 * 1000);
const configuredListStale = process.env.UPSTREAM_LIST_STALE_MS;
const FULL_LIST_STALE_MS = !configuredListStale || configuredListStale.toLowerCase() === 'infinite'
    ? Infinity
    : Math.max(LIST_CACHE_TTL_MS, 2 * 60 * 60 * 1000, Number(configuredListStale) || 7 * 24 * 60 * 60 * 1000);

const DEFAULT_SETTINGS = Object.freeze({
    addonName: 'xTremio',
    liveCategoryName: 'Live TV',
    moviesCategoryName: 'XT-Movies',
    seriesCategoryName: 'XT-Series',
    enableLiveSearch: false,
    homeCatalogs: []
});

function settingName(value, fallback) {
    const name = String(value || '').trim();
    return (name || fallback).slice(0, 80);
}

function settingBoolean(value) {
    return value === true || /^(1|true|yes|on)$/i.test(String(value || ''));
}

// Picked "home" categories are stored in the config URL as compact `kind:id`
// pairs (m = movies, s = series, l = live) so the install link stays short.
// Each pick becomes its own Stremio catalog the user can pin and reorder on
// the home board.
const MAX_HOME_CATALOGS = 60;
const HOME_CATALOG_RE = /^[msl]:[A-Za-z0-9_.-]{1,40}$/;

function parseHomeCatalogs(value) {
    const list = Array.isArray(value) ? value : value == null ? [] : [value];
    const out = [];
    const seen = new Set();
    for (const raw of list) {
        const item = String(raw || '').trim();
        if (!HOME_CATALOG_RE.test(item) || seen.has(item)) continue;
        seen.add(item);
        out.push(item);
        if (out.length >= MAX_HOME_CATALOGS) break;
    }
    return out;
}

function getSettings(cfg) {
    const settings = cfg?.settings && typeof cfg.settings === 'object' ? cfg.settings : cfg || {};
    return {
        addonName: settingName(settings.addonName, DEFAULT_SETTINGS.addonName),
        liveCategoryName: settingName(settings.liveCategoryName, DEFAULT_SETTINGS.liveCategoryName),
        moviesCategoryName: settingName(settings.moviesCategoryName, DEFAULT_SETTINGS.moviesCategoryName),
        seriesCategoryName: settingName(settings.seriesCategoryName, DEFAULT_SETTINGS.seriesCategoryName),
        enableLiveSearch: settingBoolean(settings.enableLiveSearch),
        homeCatalogs: parseHomeCatalogs(settings.homeCatalogs)
    };
}

function settingsFromForm(body, fallback = getSettings()) {
    return {
        addonName: settingName(body?.addonName, fallback.addonName),
        liveCategoryName: settingName(body?.liveCategoryName, fallback.liveCategoryName),
        moviesCategoryName: settingName(body?.moviesCategoryName, fallback.moviesCategoryName),
        seriesCategoryName: settingName(body?.seriesCategoryName, fallback.seriesCategoryName),
        enableLiveSearch: settingBoolean(body?.enableLiveSearch),
        homeCatalogs: parseHomeCatalogs(body?.picks)
    };
}

function safeGenreName(name) {
    return String(name || '').replace(/\//g, '∕').replace(/&/g, '＆');
}

function matchSafeCategory(categories, selected) {
    if (!selected) return null;
    return categories.find(c => c.category_name === selected || safeGenreName(c.category_name) === selected) || null;
}

// These are the ONLY searchable catalogs (a `search` extra is what makes
// Stremio query a catalog from the global search page). They are placed first
// in the manifest so their results lead the search page - browsing and picked
// category catalogs are not searched.
function buildSearchCatalogs(settings) {
    const searchCatalogs = [
        {
            type: settings.moviesCategoryName,
            id: 'xtremio_search_movies',
            name: 'Search Movies',
            extra: [{ name: 'search', isRequired: true }, { name: 'skip' }],
            searchProperties: ['name']
        },
        {
            type: settings.seriesCategoryName,
            id: 'xtremio_search_series',
            name: 'Search Series',
            extra: [{ name: 'search', isRequired: true }, { name: 'skip' }],
            searchProperties: ['name']
        }
    ];
    if (settings.enableLiveSearch) {
        searchCatalogs.push({
            type: settings.liveCategoryName,
            id: 'xtremio_search_live',
            name: 'Search Live TV',
            extra: [{ name: 'search', isRequired: true }, { name: 'skip' }],
            searchProperties: ['name']
        });
    }
    return searchCatalogs;
}

function getBaseUrl(req) {
    const proto = req.headers['x-forwarded-proto'] || req.protocol || 'http';
    const host = req.headers['x-forwarded-host'] || req.headers.host || `localhost:${PORT}`;
    return `${proto}://${host}`;
}

function escapeHtml(str) {
    return String(str || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#039;');
}

function withCacheHints(res, cacheMaxAge, staleRevalidate) {
    const directives = ['private', `max-age=${cacheMaxAge}`];
    if (staleRevalidate) directives.push(`stale-while-revalidate=${staleRevalidate}`);
    res.set('Cache-Control', directives.join(', '));
    return staleRevalidate === undefined ? { cacheMaxAge } : { cacheMaxAge, staleRevalidate };
}

const CONFIG_TOKEN_VERSION = 'e1';
const CONFIG_SECRET_MIN_BYTES = 32;
const RAW_CONFIG_SECRET = process.env.CONFIG_SECRET || process.env.XTREMIO_CONFIG_SECRET || '';
const RAW_CONFIG_SECRET_PREVIOUS = process.env.CONFIG_SECRET_PREVIOUS || '';
const SCRYPT_PARAMS = { N: 32768, r: 8, p: 1, maxmem: 96 * 1024 * 1024 };
const GCM_IV_BYTES = 12;
const GCM_TAG_BYTES = 16;
const CONFIG_MAC_BYTES = 32;

function deriveConfigKeys(secret) {
    const material = Buffer.from(String(secret), 'utf8');
    return {
        enc: crypto.scryptSync(material, `xtremio-config-enc-${CONFIG_TOKEN_VERSION}`, 32, SCRYPT_PARAMS),
        mac: crypto.scryptSync(material, `xtremio-config-mac-${CONFIG_TOKEN_VERSION}`, 32, SCRYPT_PARAMS)
    };
}

const CONFIG_KEYS = RAW_CONFIG_SECRET ? deriveConfigKeys(RAW_CONFIG_SECRET) : null;
const PREVIOUS_CONFIG_KEYS = RAW_CONFIG_SECRET_PREVIOUS && RAW_CONFIG_SECRET_PREVIOUS !== RAW_CONFIG_SECRET
    ? deriveConfigKeys(RAW_CONFIG_SECRET_PREVIOUS)
    : null;

if (!RAW_CONFIG_SECRET) {
    console.warn('[security] CONFIG_SECRET is not set; install links stay unencrypted and anyone who sees one can read the provider password.');
} else if (Buffer.byteLength(RAW_CONFIG_SECRET, 'utf8') < CONFIG_SECRET_MIN_BYTES) {
    console.warn(`[security] CONFIG_SECRET is shorter than ${CONFIG_SECRET_MIN_BYTES} bytes; a leaked install link can be brute-forced offline.`);
}
if (RAW_CONFIG_SECRET_PREVIOUS && !PREVIOUS_CONFIG_KEYS) {
    console.warn('[security] CONFIG_SECRET_PREVIOUS is the same as CONFIG_SECRET, so it has no effect.');
}

const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;

function decodeTokenPart(part, bytes) {
    if (typeof part !== 'string' || !BASE64URL_RE.test(part)) return null;
    const buf = Buffer.from(part, 'base64url');
    if (bytes === undefined) return buf.length ? buf : null;
    return buf.length === bytes ? buf : null;
}

function signConfigBody(body, key) {
    return crypto.createHmac('sha256', key).update(body).digest('base64url');
}

function timingSafeEqualString(a, b) {
    const ab = Buffer.from(a);
    const bb = Buffer.from(b);
    return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

function validConfig(cfg) {
    if (!cfg || typeof cfg !== 'object') return null;
    if (typeof cfg.serverUrl !== 'string' || typeof cfg.username !== 'string' || typeof cfg.password !== 'string') return null;
    if (!cfg.serverUrl || !cfg.username || !cfg.password) return null;
    return cfg;
}

function encodeConfig(cfg, settings = getSettings(cfg)) {
    const payload = JSON.stringify({
        serverUrl: cfg.serverUrl,
        username: cfg.username,
        password: cfg.password,
        settings: getSettings(settings)
    });

    if (!CONFIG_KEYS) return Buffer.from(payload).toString('base64url');

    const iv = crypto.randomBytes(GCM_IV_BYTES);
    const cipher = crypto.createCipheriv('aes-256-gcm', CONFIG_KEYS.enc, iv);
    const ciphertext = Buffer.concat([cipher.update(payload, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    const body = [
        CONFIG_TOKEN_VERSION,
        iv.toString('base64url'),
        tag.toString('base64url'),
        ciphertext.toString('base64url')
    ].join('.');
    return `${body}.${signConfigBody(body, CONFIG_KEYS.mac)}`;
}

function decodeConfig(encoded) {
    if (!encoded || typeof encoded !== 'string' || encoded.length > 4096) return null;

    if (!encoded.includes('.')) {
        try {
            return validConfig(JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')));
        } catch {
            return null;
        }
    }

    try {
        const parts = encoded.split('.');
        if (parts.length !== 5) return null;
        const [version, ivPart, tagPart, ciphertextPart, macPart] = parts;
        if (version !== CONFIG_TOKEN_VERSION) return null;

        const iv = decodeTokenPart(ivPart, GCM_IV_BYTES);
        const tag = decodeTokenPart(tagPart, GCM_TAG_BYTES);
        const ciphertext = decodeTokenPart(ciphertextPart);
        const mac = decodeTokenPart(macPart, CONFIG_MAC_BYTES);
        if (!iv || !tag || !ciphertext || !mac) return null;

        const body = [version, ivPart, tagPart, ciphertextPart].join('.');
        const keys = CONFIG_KEYS && timingSafeEqualString(signConfigBody(body, CONFIG_KEYS.mac), macPart)
            ? CONFIG_KEYS
            : (PREVIOUS_CONFIG_KEYS && timingSafeEqualString(signConfigBody(body, PREVIOUS_CONFIG_KEYS.mac), macPart)
                ? PREVIOUS_CONFIG_KEYS
                : null);
        if (!keys) return null;

        const decipher = crypto.createDecipheriv('aes-256-gcm', keys.enc, iv, { authTagLength: GCM_TAG_BYTES });
        decipher.setAuthTag(tag);
        const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
        return validConfig(JSON.parse(plaintext));
    } catch {
        return null;
    }
}

async function getManifest(baseUrl = `http://localhost:${PORT}`, cfg = null) {
    const catalogs = [];
    const settings = getSettings(cfg);

    if (cfg) {
        try {
            const cats = await getCategories(cfg);
            const movieGenres = [...new Set(cats.movies.map(c => safeGenreName(c.category_name)).filter(Boolean))];
            const seriesGenres = [...new Set(cats.series.map(c => safeGenreName(c.category_name)).filter(Boolean))];
            const liveGenres = [...new Set(cats.live.map(c => safeGenreName(c.category_name)).filter(Boolean))];

            const genreExtra = (genres) => genres.length
                ? [{ name: 'genre', options: genres, isRequired: true }, { name: 'skip' }]
                : [{ name: 'skip' }];

            // Search catalogs first: their results lead Stremio's search page.
            catalogs.push(...buildSearchCatalogs(settings));

            catalogs.push(
                {
                    type: settings.liveCategoryName,
                    id: 'xtremio_live',
                    name: settings.liveCategoryName,
                    extra: genreExtra(liveGenres)
                },
                {
                    type: settings.moviesCategoryName,
                    id: 'xtremio_movies_popular',
                    name: 'Popular',
                    extra: genreExtra(movieGenres)
                },
                {
                    type: settings.moviesCategoryName,
                    id: 'xtremio_movies_new',
                    name: 'New',
                    extra: genreExtra(movieGenres)
                },
                {
                    type: settings.moviesCategoryName,
                    id: 'xtremio_movies_featured',
                    name: 'Featured',
                    extra: genreExtra(movieGenres)
                },
                {
                    type: settings.seriesCategoryName,
                    id: 'xtremio_series_popular',
                    name: 'Popular',
                    extra: genreExtra(seriesGenres)
                },
                {
                    type: settings.seriesCategoryName,
                    id: 'xtremio_series_new',
                    name: 'New',
                    extra: genreExtra(seriesGenres)
                },
                {
                    type: settings.seriesCategoryName,
                    id: 'xtremio_series_featured',
                    name: 'Featured',
                    extra: genreExtra(seriesGenres)
                }
            );

            // Categories picked in the config page become individual catalogs
            // ("home rails") the user can pin and reorder on the Stremio board.
            for (const pick of settings.homeCatalogs) {
                const sep = pick.indexOf(':');
                const kindCode = pick.slice(0, sep);
                const catId = pick.slice(sep + 1);
                const list = kindCode === 'm' ? cats.movies : kindCode === 's' ? cats.series : cats.live;
                const cat = list.find(c => String(c.category_id == null ? '' : c.category_id) === catId);
                if (!cat) continue; // category renamed/removed upstream — skip it
                const name = String(cat.category_name || '').trim();
                if (!name) continue;
                const type = kindCode === 'm' ? settings.moviesCategoryName
                    : kindCode === 's' ? settings.seriesCategoryName
                        : settings.liveCategoryName;
                catalogs.push({
                    type,
                    id: `xtremio_pick_${kindCode}_${catId}`,
                    name,
                    extra: [
                        { name: 'skip' }
                    ]
                });
            }

        } catch (e) {
            catalogs.push(...buildSearchCatalogs(settings));
            catalogs.push(
                { type: settings.liveCategoryName, id: 'xtremio_live', name: settings.liveCategoryName },
                { type: settings.moviesCategoryName, id: 'xtremio_movies_popular', name: 'Popular' },
                { type: settings.moviesCategoryName, id: 'xtremio_movies_new', name: 'New' },
                { type: settings.moviesCategoryName, id: 'xtremio_movies_featured', name: 'Featured' },
                { type: settings.seriesCategoryName, id: 'xtremio_series_popular', name: 'Popular' },
                { type: settings.seriesCategoryName, id: 'xtremio_series_new', name: 'New' },
                { type: settings.seriesCategoryName, id: 'xtremio_series_featured', name: 'Featured' }
            );
        }
    }

    return {
        id: ADDON_ID,
        version: '1.6.0',
        name: settings.addonName,
        description: `${settings.addonName} addon for Stremio`,
        resources: ['catalog', 'meta', 'stream'],
        types: [...new Set([settings.liveCategoryName, settings.moviesCategoryName, settings.seriesCategoryName, 'series'])],
        catalogs,
        idPrefixes: ['xtremio_live_', 'xtremio_movie_', 'xtremio_series_', 'xtremio_episode_'],
        behaviorHints: {
            configurable: true,
            configurationRequired: !cfg
        },
        config: { url: `${baseUrl}/configure` }
    };
}

app.get('/manifest.json', async (req, res) => {
    res.json(await getManifest(getBaseUrl(req), null));
});

app.get('/:config/manifest.json', async (req, res) => {
    const cfg = decodeConfig(req.params.config);
    res.json(await getManifest(getBaseUrl(req), cfg));
});

function normalizeUrl(url) {
    url = url.trim().replace(/\/+$/, '');
    if (!/^https?:\/\//i.test(url)) url = 'http://' + url;
    return url;
}

const ALLOW_PRIVATE_NETWORKS = process.env.ALLOW_PRIVATE_NETWORKS === 'true';
const DNS_LOOKUP_TIMEOUT_MS = Math.max(500, Number(process.env.DNS_TIMEOUT_MS) || 5000);

const IPV4_PRIVATE_CIDRS = [
    ['0.0.0.0', 8],
    ['10.0.0.0', 8],
    ['100.64.0.0', 10],
    ['127.0.0.0', 8],
    ['169.254.0.0', 16],
    ['172.16.0.0', 12],
    ['192.0.0.0', 24],
    ['192.168.0.0', 16],
    ['198.18.0.0', 15],
    ['224.0.0.0', 3]
].map(([address, bits]) => {
    const network = address.split('.').reduce((acc, part) => ((acc << 8) + Number(part)) >>> 0, 0);
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    return { network, mask };
});

function ipv4ToLong(ip) {
    return ip.split('.').reduce((acc, part) => ((acc << 8) + Number(part)) >>> 0, 0);
}

function ipv6ToBytes(input) {
    const ip = String(input || '').split('%')[0];
    if (net.isIP(ip) !== 6) return null;

    const halves = ip.split('::');
    const toGroups = (part) => {
        if (!part) return [];
        const groups = [];
        for (const chunk of part.split(':')) {
            if (chunk.includes('.')) {
                const quad = chunk.split('.').map(Number);
                groups.push((quad[0] << 8) | quad[1], (quad[2] << 8) | quad[3]);
            } else {
                groups.push(parseInt(chunk, 16));
            }
        }
        return groups;
    };

    const head = toGroups(halves[0]);
    const tail = halves.length === 2 ? toGroups(halves[1]) : [];
    const groups = halves.length === 2
        ? [...head, ...Array(8 - head.length - tail.length).fill(0), ...tail]
        : head;
    if (groups.length !== 8) return null;

    const bytes = Buffer.alloc(16);
    groups.forEach((group, i) => bytes.writeUInt16BE(group & 0xffff, i * 2));
    return bytes;
}

function ipv6MatchesPrefix(bytes, prefix, bits) {
    const whole = bits >> 3;
    for (let i = 0; i < whole; i++) {
        if (bytes[i] !== prefix[i]) return false;
    }
    const spare = bits & 7;
    if (spare === 0) return true;
    const mask = (0xff << (8 - spare)) & 0xff;
    return (bytes[whole] & mask) === (prefix[whole] & mask);
}

const IPV6_PRIVATE_PREFIXES = [
    ['::', 96],
    ['64:ff9b:1::', 48],
    ['2001::', 32],
    ['fc00::', 7],
    ['fe80::', 10],
    ['fec0::', 10],
    ['ff00::', 8]
].map(([prefix, bits]) => ({ bytes: ipv6ToBytes(prefix), bits }));

const IPV6_EMBEDDED_IPV4 = [
    ['::ffff:0:0', 96, 12],
    ['::ffff:0:0:0', 96, 12],
    ['64:ff9b::', 96, 12],
    ['2002::', 16, 2]
].map(([prefix, bits, offset]) => ({ prefix, bytes: ipv6ToBytes(prefix), bits, offset }));

function isPrivateIp(ip) {
    if (net.isIP(ip) === 4) {
        const n = ipv4ToLong(ip);
        return IPV4_PRIVATE_CIDRS.some(({ network, mask }) => ((n & mask) >>> 0) === network);
    }

    const bytes = ipv6ToBytes(ip);
    if (!bytes) return true;

    for (const { bytes: prefix, bits, offset } of IPV6_EMBEDDED_IPV4) {
        if (ipv6MatchesPrefix(bytes, prefix, bits)) {
            return isPrivateIp(Array.from(bytes.subarray(offset, offset + 4)).join('.'));
        }
    }
    return IPV6_PRIVATE_PREFIXES.some(({ bytes: prefix, bits }) => ipv6MatchesPrefix(bytes, prefix, bits));
}

async function assertSafeOutboundUrl(url) {
    if (ALLOW_PRIVATE_NETWORKS) return;

    let parsed;
    try {
        parsed = new URL(url);
    } catch {
        throw new Error('Invalid URL');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error('Only http and https URLs are allowed');
    }

    const host = parsed.hostname.replace(/^\[|\]$/g, '');
    if (net.isIP(host)) {
        if (isPrivateIp(host)) throw new Error('Refusing to connect to a private address');
        return;
    }

    let addresses;
    try {
        addresses = await Promise.race([
            dns.lookup(host, { all: true, verbatim: true }),
            new Promise((_, reject) => setTimeout(() => reject(new Error('DNS lookup timed out')), DNS_LOOKUP_TIMEOUT_MS))
        ]);
    } catch {
        throw new Error(`Cannot resolve ${host}`);
    }
    if (!addresses.length) throw new Error(`Cannot resolve ${host}`);
    if (addresses.some(a => isPrivateIp(a.address))) {
        throw new Error('Refusing to connect to a private address');
    }
}

// Per Stremio SDK: notWebReady must be true when the URL is http:// or
// the file is not an MP4 container. Without this, the player may stop
// after a short period (e.g. ~1 min) and Stremio treats it as "ended",
// returning to details (movies) or auto-advancing (series episodes).
function isNotWebReady(url, ext) {
    const isHttps = /^https:\/\//i.test(url);
    const isMp4 = String(ext || '').toLowerCase() === 'mp4';
    return !(isHttps && isMp4);
}

async function xtremioGet(cfg, action, extraParams = '', { timeoutMs = 15000 } = {}) {
    const base = normalizeUrl(cfg.serverUrl);
    const url = `${base}/player_api.php?username=${encodeURIComponent(cfg.username)}&password=${encodeURIComponent(cfg.password)}&action=${action}${extraParams}`;
    await assertSafeOutboundUrl(url);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const res = await fetch(url, { signal: controller.signal, redirect: 'follow' });
        if (!res.ok) throw new Error(`xtremio ${action} failed: HTTP ${res.status}`);
        const data = await res.json();
        return data;
    } catch (e) {
        if (e.name === 'AbortError') {
            throw new Error(`xtremio ${action} timed out after ${timeoutMs}ms`, { cause: e });
        }
        throw e;
    } finally {
        clearTimeout(timer);
    }
}

function toIsoDate(s) {
    if (!s) return undefined;
    const d = new Date(s);
    return isNaN(d.getTime()) ? undefined : d.toISOString();
}

// Xtream providers return `cast`/`genre` as either a comma-separated string or an array.
function splitList(value) {
    if (!value) return [];
    if (Array.isArray(value)) return value.map(v => String(v).trim()).filter(Boolean);
    return String(value).split(',').map(v => v.trim()).filter(Boolean);
}

const YOUTUBE_ID_RE = /^[A-Za-z0-9_-]{11}$/;

function youtubeTrailers(value) {
    const raw = String(value || '').trim();
    if (!raw) return undefined;
    let id = raw;
    if (raw.includes('/')) {
        id = '';
        for (const candidate of [raw, `https://${raw}`]) {
            try {
                const url = new URL(candidate);
                id = url.searchParams.get('v') || url.pathname.split('/').filter(Boolean).pop() || '';
                break;
            } catch {}
        }
    }
    return YOUTUBE_ID_RE.test(id) ? [{ source: id, type: 'Trailer' }] : undefined;
}

function titleOf(value) {
    if (typeof value === 'string') return value;
    return typeof value === 'number' && Number.isFinite(value) ? String(value) : '';
}

function ratingOf(value) {
    if (typeof value !== 'string' && typeof value !== 'number') return undefined;
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? String(n) : undefined;
}

// `backdrop_path` can be an array of URLs or a single URL string.
function pickBackdrop(value) {
    if (!value) return undefined;
    if (Array.isArray(value)) return value[0] || undefined;
    return String(value) || undefined;
}

// ---------------------------------------------------------------------------
// High-performance in-memory caching
// ---------------------------------------------------------------------------
// The addon is intentionally stateless: no DB/Redis is needed.  Caches are
// per Xtream account and use stale-while-revalidate so an expired entry can
// still be served immediately while a single background refresh runs.
//
// TTLs are deliberately different:
//   categories      6h fresh / 24h stale
//   catalog lists   20m fresh / 2h stale
//   series info      10m fresh / 1h stale (keeps new episodes reasonably fresh)
//   movie info       6h fresh / 24h stale
//
// Full VOD/series/live lists are only cached when needed (global search or
// a fallback). Normal category browsing uses category-specific snapshots,
// which dramatically reduces RAM for large providers.

const TTL = Object.freeze({
    categories: 6 * 60 * 60 * 1000,
    catalog: LIST_CACHE_TTL_MS,
    seriesInfo: 10 * 60 * 1000,
    movieInfo: 6 * 60 * 60 * 1000
});

const SERIES_INFO_NEGATIVE_TTL_MS = 5 * 60 * 1000;

const STALE = Object.freeze({
    categories: 24 * 60 * 60 * 1000,
    catalog: 2 * 60 * 60 * 1000,
    seriesInfo: 60 * 60 * 1000,
    movieInfo: 24 * 60 * 60 * 1000
});

const MAX_ACCOUNTS = Math.max(1, Number(process.env.CACHE_MAX_ACCOUNTS) || 2);
const MAX_METADATA = Math.max(32, Number(process.env.CACHE_MAX_METADATA) || 128);

function accountCacheKey(cfg) {
    return `${cfg.serverUrl}\n${cfg.username}\n${cfg.password}`;
}

class AsyncCache {
    constructor(ttl, stale, maxEntries = Infinity, shouldCache = () => true, ttlFor = null) {
        this.ttl = ttl;
        this.stale = stale;
        this.maxEntries = maxEntries;
        this.shouldCache = shouldCache;
        this.ttlFor = ttlFor;
        this.map = new Map();
        this.inflight = new Map();
    }

    getEntry(key) {
        const entry = this.map.get(key);
        if (!entry) return null;
        // Map insertion order becomes LRU order.
        this.map.delete(key);
        this.map.set(key, entry);
        return entry;
    }

    getFresh(key) {
        const entry = this.getEntry(key);
        if (!entry) return null;
        const age = Date.now() - entry.ts;
        return age < this.ttl ? entry.data : null;
    }

    async get(key, loader) {
        const now = Date.now();
        const entry = this.getEntry(key);

        if (entry) {
            entry.loader = loader;
            const age = now - entry.ts;
            if (age < (entry.ttl ?? this.ttl)) return entry.data;

            // Stale-while-revalidate: never make the user wait for a normal
            // refresh. Only one refresh is allowed for each cache key.
            if (age < this.stale) {
                this.refresh(key, loader).catch(() => {});
                return entry.data;
            }
        }

        return this.refresh(key, loader);
    }

    refresh(key, loader) {
        const running = this.inflight.get(key);
        if (running) return running;

        const promise = Promise.resolve()
            .then(loader)
            .then(data => {
                if (!this.shouldCache(data)) return data;

                const entry = { data, ts: Date.now(), loader };
                if (this.ttlFor) entry.ttl = Math.min(this.ttl, this.ttlFor(data));

                this.map.delete(key);
                this.map.set(key, entry);

                while (this.map.size > this.maxEntries) {
                    this.map.delete(this.map.keys().next().value);
                }
                return data;
            })
            .finally(() => this.inflight.delete(key));

        this.inflight.set(key, promise);
        return promise;
    }

    refreshAll(concurrency = Infinity) {
        const entries = [...this.map.entries()].filter(([, entry]) => entry.loader);
        if (!entries.length) return Promise.resolve();

        let next = 0;
        const worker = async () => {
            while (next < entries.length) {
                const [key, entry] = entries[next++];
                if (this.map.get(key) !== entry) continue;
                await this.refresh(key, entry.loader).catch(() => {});
            }
        };

        const workers = concurrency === Infinity
            ? entries.length
            : Math.max(1, Math.min(entries.length, concurrency));
        return Promise.all(Array.from({ length: workers }, worker));
    }

    delete(key) {
        this.map.delete(key);
    }

    clear() {
        this.map.clear();
        this.inflight.clear();
    }

    sweep() {
        const cutoff = Date.now() - this.stale;
        for (const [key, entry] of this.map) {
            if (entry.ts < cutoff) this.map.delete(key);
        }
    }
}

class Semaphore {
    constructor(limit) {
        this.limit = limit;
        this.active = 0;
        this.queue = [];
    }

    async run(task) {
        if (this.active >= this.limit) {
            await new Promise(resolve => this.queue.push(resolve));
        }

        this.active++;
        try {
            return await task();
        } finally {
            this.active--;
            this.queue.shift()?.();
        }
    }
}

const hasListItems = data => Array.isArray(data) && data.length > 0;

const catCache = new AsyncCache(
    TTL.categories,
    STALE.categories,
    MAX_ACCOUNTS,
    data => data?.complete !== false
);
// A previously successful full snapshot remains usable after long idle
// periods. The next request gets it immediately while refreshing in the
// background, avoiding a cold search after the normal stale window.
const liveStreamsCache = new AsyncCache(TTL.catalog, FULL_LIST_STALE_MS, MAX_ACCOUNTS, hasListItems);
const vodStreamsCache = new AsyncCache(TTL.catalog, FULL_LIST_STALE_MS, MAX_ACCOUNTS, hasListItems);
const seriesStreamsCache = new AsyncCache(TTL.catalog, FULL_LIST_STALE_MS, MAX_ACCOUNTS, hasListItems);

// Category-specific caches are the main RAM optimization for large providers.
const liveCategoryCache = new AsyncCache(TTL.catalog, STALE.catalog, MAX_ACCOUNTS * 64, hasListItems);
const vodCategoryCache = new AsyncCache(TTL.catalog, STALE.catalog, MAX_ACCOUNTS * 256, hasListItems);
const seriesCategoryCache = new AsyncCache(TTL.catalog, STALE.catalog, MAX_ACCOUNTS * 256, hasListItems);
const streamListSemaphore = new Semaphore(LIST_CONCURRENCY);

const seriesInfoCache = new AsyncCache(
    TTL.seriesInfo,
    STALE.seriesInfo,
    MAX_METADATA,
    isUsableSeriesInfo,
    info => (hasSeriesEpisodes(info) ? TTL.seriesInfo : SERIES_INFO_NEGATIVE_TTL_MS)
);
const movieInfoCache = new AsyncCache(
    TTL.movieInfo,
    STALE.movieInfo,
    MAX_METADATA,
    isUsableMovieInfo
);

// Refresh only caches that have already been used. This keeps the service
// stateless and avoids downloading every provider's catalog unnecessarily.
const backgroundRefreshTimer = setInterval(() => {
    liveStreamsCache.refreshAll();
    vodStreamsCache.refreshAll();
    seriesStreamsCache.refreshAll();
}, BACKGROUND_REFRESH_MS);
backgroundRefreshTimer.unref();

const categoryRefreshTimer = setInterval(() => {
    catCache.refreshAll();
}, CATEGORY_REFRESH_MS);
categoryRefreshTimer.unref();

const seriesInfoRefreshTimer = setInterval(() => {
    // Series metadata is refreshed one at a time so a large watch history
    // cannot create a burst of provider requests or JSON allocations.
    seriesInfoCache.refreshAll(1);
}, SERIES_INFO_REFRESH_MS);
seriesInfoRefreshTimer.unref();

async function getCategories(cfg) {
    const key = accountCacheKey(cfg);
    return catCache.get(key, async () => {
        const results = await Promise.allSettled([
            xtremioGet(cfg, 'get_live_categories', '', { timeoutMs: CATEGORY_TIMEOUT_MS }),
            xtremioGet(cfg, 'get_vod_categories', '', { timeoutMs: CATEGORY_TIMEOUT_MS }),
            xtremioGet(cfg, 'get_series_categories', '', { timeoutMs: CATEGORY_TIMEOUT_MS })
        ]);

        const pick = r => (r.status === 'fulfilled' && Array.isArray(r.value)) ? r.value : [];

        results.forEach((r, i) => {
            if (r.status === 'rejected') {
                console.error(`[getCategories] source ${i} failed:`, r.reason?.message || r.reason);
            }
        });

        return {
            live: pick(results[0]),
            movies: pick(results[1]),
            series: pick(results[2]),
            complete: results.every(r => r.status === 'fulfilled' && Array.isArray(r.value))
        };
    });
}

// Loads the provider's categories for the configure page. Returns three
// lists of { id, name } in provider order, or null when nothing could be
// loaded (the page then keeps the saved selection instead of showing an
// empty picker).
async function loadSelectableCategories(cfg) {
    try {
        const cats = await getCategories(cfg);
        const toItems = list => (Array.isArray(list) ? list : [])
            .map(c => ({
                id: c && c.category_id != null ? String(c.category_id) : '',
                name: String((c && c.category_name) || '').trim()
            }))
            .filter(c => c.id && c.name);
        const movies = toItems(cats.movies);
        const series = toItems(cats.series);
        const live = toItems(cats.live);
        if (!movies.length && !series.length && !live.length) return null;
        return { movies, series, live };
    } catch {
        return null;
    }
}

async function getAllVodStreams(cfg) {
    return vodStreamsCache.get(accountCacheKey(cfg), async () =>
        getStreams(cfg, 'get_vod_streams', '', 'movie'));
}

async function getAllSeriesStreams(cfg) {
    return seriesStreamsCache.get(accountCacheKey(cfg), async () =>
        getStreams(cfg, 'get_series', '', 'series'));
}

async function getAllLiveStreams(cfg) {
    return liveStreamsCache.get(accountCacheKey(cfg), async () =>
        getStreams(cfg, 'get_live_streams', '', 'live'));
}

async function getCategoryStreams(cfg, kind, categoryId) {
    const id = String(categoryId);
    const key = `${accountCacheKey(cfg)}\n${id}`;

    let cache, action;
    if (kind === 'live') {
        cache = liveCategoryCache;
        action = 'get_live_streams';
    } else if (kind === 'movie') {
        cache = vodCategoryCache;
        action = 'get_vod_streams';
    } else {
        cache = seriesCategoryCache;
        action = 'get_series';
    }

    return cache.get(key, async () =>
        getStreams(cfg, action, `&category_id=${encodeURIComponent(id)}`, kind));
}

function filterCategoryItems(items, categoryId, categoryName) {
    // Some providers omit category fields when the API is already scoped to
    // one category. In that case, preserve the provider's scoped response.
    const hasCategoryFields = items.some(item => item.category_id || item.category_name);
    if (!hasCategoryFields) return items;

    const id = String(categoryId);
    const name = String(categoryName || '').toLowerCase();
    const matches = item => {
        if (item.category_id) return item.category_id === id;
        return Boolean(name) && item.category_name.toLowerCase() === name;
    };

    // Keep the cached array when the provider already returned the requested
    // category. This avoids an allocation on every paginated request.
    if (!items.some(item => !matches(item))) return items;
    return items.filter(matches);
}

const sortedCatalogCache = new WeakMap();
const MAX_SORT_CACHE_ITEMS = 5000;
const FEATURED_PERIOD_MS = 7 * 86400000;

function featuredEpoch(now) {
    return Math.floor(now / FEATURED_PERIOD_MS);
}

function sortCatalogItems(items, sort, idField) {
    if (!sort) return items;

    const periodSeed = sort === 'featured' ? featuredEpoch(Date.now()) : 0;
    const cacheKey = `${sort}:${periodSeed}`;
    const cached = sortedCatalogCache.get(items);
    if (cached?.key === cacheKey) return cached.items;

    const byId = (a, b) => (Number.parseInt(a[idField], 10) || 0) - (Number.parseInt(b[idField], 10) || 0);

    const sorted = [...items].sort((a, b) => {
        if (sort === 'new') return (b.added - a.added) || byId(a, b);
        if (sort === 'popular') return (b.rating - a.rating) || byId(a, b);

        const dayKey = Math.imul(periodSeed, 0x9e3779b1);
        const hash = item => (Math.imul((Number.parseInt(item[idField], 10) || 0) ^ dayKey, 2654435761) & 0x7fffffff);
        return (hash(a) - hash(b)) || byId(a, b);
    });

    // Keep one derived order per category. Large categories are deliberately
    // not retained twice, so sorting cannot become a memory spike.
    if (items.length <= MAX_SORT_CACHE_ITEMS) {
        sortedCatalogCache.set(items, { key: cacheKey, items: sorted });
    }
    return sorted;
}

// Periodically remove old snapshots without requiring a request to trigger GC.
// Unref means this timer never keeps the process alive.
const sweepTimer = setInterval(() => {
    catCache.sweep();
    liveStreamsCache.sweep();
    vodStreamsCache.sweep();
    seriesStreamsCache.sweep();
    liveCategoryCache.sweep();
    vodCategoryCache.sweep();
    seriesCategoryCache.sweep();
    seriesInfoCache.sweep();
    movieInfoCache.sweep();
}, 15 * 60 * 1000);
sweepTimer.unref();

function parseExtra(extra) {
    const params = Object.create(null);
    if (!extra) return params;
    const raw = String(extra);
    // Stremio's ktor-client can send genres like "24/7 ACTION & ADVENTURE VIP"
    // without encoding "/" and "&". The "&" would be mistaken for a param
    // separator by URLSearchParams, so handle continuations manually.
    const parts = raw.split('&');
    let currentKey = null;
    for (const part of parts) {
        if (!part) continue;
        const eq = part.indexOf('=');
        if (eq !== -1) {
            const k = part.slice(0, eq);
            const v = part.slice(eq + 1);
            try {
                const dk = decodeURIComponent(k.replace(/\+/g, ' '));
                const dv = decodeURIComponent(v.replace(/\+/g, ' '));
                params[dk] = dv;
                currentKey = dk;
            } catch {
                params[k] = v;
                currentKey = k;
            }
        } else if (currentKey) {
            try {
                params[currentKey] += '&' + decodeURIComponent(part.replace(/\+/g, ' '));
            } catch {
                params[currentKey] += '&' + part;
            }
        }
    }
    if (Object.keys(params).length === 0) {
        try {
            for (const [k, v] of new URLSearchParams(raw)) params[k] = v;
        } catch {}
    }
    return params;
}

// ---------------------------------------------------------------------------
// Search matching
// ---------------------------------------------------------------------------
// Xtream catalogs and users spell Arabic inconsistently (أخي vs اخي,
// مصطفى vs مصطفي, قصة vs قصه, optional diacritics, tatweel, Arabic-Indic
// digits). A plain lowercase substring check misses those variants, so both
// the catalog names and the query are normalized before comparing:
//   - compatibility-decompose, then drop combining marks (tashkeel, accents)
//   - fold common letter variants (hamza forms, taa marbuta, alef maqsura)
//   - collapse Arabic-Indic digits to ASCII and drop tatweel
// A query then matches when each of its words is found somewhere in the name
// (tolerant of word order and punctuation) without becoming fuzzy matching.
// Names are normalized once in compactStream (`search_name`) so global search
// stays a cheap in-memory scan.

const SEARCH_MARKS_RE = /[\p{M}\u200B-\u200F\u2060-\u2064\uFEFF]/gu;

function normalizeSearchText(value) {
    return String(value || '')
        .toLowerCase()
        .normalize('NFKD')
        .replace(SEARCH_MARKS_RE, '')
        .replace(/[\u0622\u0623\u0625\u0671\u0672\u0673]/g, '\u0627') // آ أ إ ٱ ٲ ٳ -> ا
        .replace(/[\u0626\u0649\u06CC\u06D2]/g, '\u064A')            // ئ ى ی ے -> ي
        .replace(/\u0624/g, '\u0648')                                 // ؤ -> و
        .replace(/\u0629/g, '\u0647')                                 // ة -> ه
        .replace(/\u06A9/g, '\u0643')                                 // ک -> ك
        .replace(/[\u06BE\u06C1]/g, '\u0647')                         // ھ ہ -> ه
        .replace(/\u0640/g, '')                                       // tatweel
        .replace(/[\u0660-\u0669]/g, d => String(d.charCodeAt(0) - 0x0660)) // ٠-٩
        .replace(/[\u06F0-\u06F9]/g, d => String(d.charCodeAt(0) - 0x06F0)); // ۰-۹
}

function searchTokens(query) {
    const normalized = normalizeSearchText(query);
    if (!normalized) return [];
    // Split into words; every word must appear somewhere in the name.
    return [...new Set(normalized.split(/[^\p{L}\p{N}]+/u).filter(Boolean))];
}

// Live lists are peppered with section separators wrapped in hashes, added by
// the provider so its own app can group channels ("##### BEIN SPORTS FHD #####").
// They are not real channels: exclude them from every live list and search.
const LIVE_SECTION_HEADER_RE = /#{3,}/;
function isLiveSectionHeader(name) {
    return LIVE_SECTION_HEADER_RE.test(String(name || ''));
}

// A name also gets a compacted form (letters and digits only) so that queries
// typed without separators still match: "beinsports" -> "BEIN SPORTS 1".
function compactSearchText(value) {
    return normalizeSearchText(value).replace(/[^\p{L}\p{N}]+/gu, '');
}

const WORD_CHAR_RE = /[\p{L}\p{N}]/u;

// True when `token` occurs at the start of any word in `haystack`.
function hasWordStart(haystack, token) {
    let idx = haystack.indexOf(token);
    while (idx !== -1) {
        if (idx === 0 || !WORD_CHAR_RE.test(haystack[idx - 1])) return true;
        idx = haystack.indexOf(token, idx + 1);
    }
    return false;
}

// Results are ordered by relevance so the obvious channels come first:
//   1. every query word starts a word in the name  ("bein" -> "BEIN SPORTS 1")
//   2. other word matches                          ("bein" -> "Otterbein TV")
//   3. compact matches, query and name with spaces and punctuation removed
//      ("beinsports" -> "BEIN SPORTS 1")
// Matching stays exact (no fuzzy or typo matching) - ordering just makes the
// closest hits show up first. Provider order is kept inside each group.
function filterBySearch(items, query) {
    const tokens = searchTokens(query);
    if (!tokens.length) return [];
    const compactQuery = compactSearchText(query);
    const strong = [];
    const weak = [];
    const loose = [];
    for (const item of items) {
        const haystack = item.search_name ?? normalizeSearchText(item.name);
        if (tokens.every(token => haystack.includes(token))) {
            const wordStart = tokens.every(token => hasWordStart(haystack, token));
            (wordStart ? strong : weak).push(item);
        } else if (compactQuery.length >= 3 && item.search_compact && item.search_compact.includes(compactQuery)) {
            loose.push(item);
        }
    }
    return strong.concat(weak, loose);
}

const PAGE_SIZE = 100;

// Catalog responses contain many provider-specific fields that are never
// returned to Stremio. Keep only the fields needed for filtering, sorting,
// catalog pages, and live metadata lookups.
function compactStream(item, kind) {
    item = item && typeof item === 'object' ? item : {};
    const categoryId = item.category_id == null ? '' : String(item.category_id);
    const categoryName = item.category_name == null ? '' : String(item.category_name);
    const id = item.stream_id == null ? '' : String(item.stream_id);

    if (kind === 'live') {
        return {
            stream_id: id,
            name: String(item.name || ''),
            search_name: normalizeSearchText(item.name),
            search_compact: compactSearchText(item.name),
            stream_icon: item.stream_icon || '',
            category_id: categoryId,
            category_name: categoryName
        };
    }

    if (kind === 'movie') {
        return {
            stream_id: id,
            name: String(item.name || ''),
            search_name: normalizeSearchText(item.name),
            search_compact: compactSearchText(item.name),
            stream_icon: item.stream_icon || '',
            category_id: categoryId,
            category_name: categoryName,
            rating: Number.parseFloat(item.rating) || 0,
            added: Number.parseInt(item.added, 10) || 0
        };
    }

    return {
        series_id: item.series_id == null ? '' : String(item.series_id),
        name: String(item.name || ''),
        search_name: normalizeSearchText(item.name),
        search_compact: compactSearchText(item.name),
        cover: item.cover || '',
        category_id: categoryId,
        category_name: categoryName,
        rating: Number.parseFloat(item.rating) || 0,
        added: Number.parseInt(item.last_modified, 10) || 0
    };
}

async function getStreams(cfg, action, catParam = '', kind) {
    return streamListSemaphore.run(async () => {
        const data = await xtremioGet(cfg, action, catParam, { timeoutMs: LIST_TIMEOUT_MS });
        let items = Array.isArray(data) ? data.map(item => compactStream(item, kind)) : [];
        // Drop the provider's hash-wrapped section separators so they never
        // show up in browsing, search results, or picked categories.
        if (kind === 'live') items = items.filter(item => !isLiveSectionHeader(item.name));
        return items;
    });
}

function parseYear(s) {
    if (!s) return undefined;
    const m = String(s).match(/\d{4}/);
    return m ? parseInt(m[0]) : undefined;
}

const SERIES_INFO_MAX_ATTEMPTS = 3;
const SERIES_INFO_BACKOFF_MS = 350;

function isUsableSeriesInfo(info) {
    if (!info || typeof info !== 'object') return false;
    const hasInfo = info.info && typeof info.info === 'object'
        && (info.info.name || info.info.plot || info.info.genre || info.info.cover);
    const eps = info.episodes;
    const hasEpisodes = eps && typeof eps === 'object' && Object.keys(eps).length > 0;
    return Boolean(hasInfo || hasEpisodes);
}

function hasSeriesEpisodes(info) {
    if (!info || typeof info !== 'object') return false;
    const eps = info.episodes;
    if (!eps || typeof eps !== 'object') return false;
    return Object.values(eps).some(list => Array.isArray(list) && list.length > 0);
}

function isUsableMovieInfo(info) {
    if (!info || typeof info !== 'object') return false;
    const movie = info.info && typeof info.info === 'object' ? info.info : info;
    return Boolean(
        info.movie_data ||
        movie.name ||
        movie.cover_big ||
        movie.movie_image ||
        movie.plot ||
        movie.releasedate
    );
}

async function getSeriesInfo(cfg, seriesId) {
    const key = `${accountCacheKey(cfg)}\n${seriesId}`;

    return seriesInfoCache.get(key, async () => {
        let lastInfo = null;
        let lastError = null;

        for (let attempt = 1; attempt <= SERIES_INFO_MAX_ATTEMPTS; attempt++) {
            try {
                const info = await xtremioGet(
                    cfg,
                    'get_series_info',
                    `&series_id=${encodeURIComponent(seriesId)}`,
                    { timeoutMs: 8000 }
                );

                if (hasSeriesEpisodes(info)) return info;
                lastInfo = info;
            } catch (e) {
                lastError = e;
            }

            if (attempt < SERIES_INFO_MAX_ATTEMPTS) {
                await new Promise(r => setTimeout(r, SERIES_INFO_BACKOFF_MS * attempt));
            }
        }

        if (lastInfo !== null) return lastInfo;
        throw lastError || new Error(`get_series_info failed for series ${seriesId}`);
    });
}

async function getMovieInfo(cfg, movieId) {
    const key = `${accountCacheKey(cfg)}\n${movieId}`;

    return movieInfoCache.get(key, async () => {
        let lastInfo = null;
        let lastError = null;

        for (let attempt = 1; attempt <= SERIES_INFO_MAX_ATTEMPTS; attempt++) {
            try {
                const info = await xtremioGet(
                    cfg,
                    'get_vod_info',
                    `&vod_id=${encodeURIComponent(movieId)}`,
                    { timeoutMs: 8000 }
                );

                if (isUsableMovieInfo(info)) return info;
                lastInfo = info;
            } catch (e) {
                lastError = e;
            }

            if (attempt < SERIES_INFO_MAX_ATTEMPTS) {
                await new Promise(r => setTimeout(r, SERIES_INFO_BACKOFF_MS * attempt));
            }
        }

        if (lastInfo !== null) return lastInfo;
        throw lastError || new Error(`get_vod_info failed for movie ${movieId}`);
    });
}

async function validateXtremioCredentials(serverUrl, username, password) {
    const base = normalizeUrl(serverUrl);
    const path = `/player_api.php?username=${encodeURIComponent(username)}&password=${encodeURIComponent(password)}`;
    const urls = [base, base.replace(/^https?/, m => m === 'https' ? 'http' : 'https')];

    for (const url of urls) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 15000);
        try {
            await assertSafeOutboundUrl(url + path);
            const res = await fetch(url + path, { signal: controller.signal, redirect: 'follow' });
            const json = await res.json();

            if (!json.user_info) return { valid: false, error: 'Not a valid xTremio server' };
            if (json.user_info.auth !== 1) return { valid: false, error: 'Invalid username or password' };
            if (json.user_info.status !== 'Active') return { valid: false, error: `Account is ${json.user_info.status || 'inactive'}` };

            const expDate = parseInt(json.user_info.exp_date, 10);
            if (expDate && expDate < Math.floor(Date.now() / 1000)) {
                return { valid: false, error: 'Account has expired' };
            }

            let resolvedUrl;
            const si = json.server_info;
            if (si && si.url) {
                const proto = si.server_protocol || 'http';
                const port = (proto === 'https' ? si.https_port : si.port) || si.port;
                resolvedUrl = port ? `${proto}://${si.url}:${port}` : `${proto}://${si.url}`;
            }

            return {
                valid: true,
                userInfo: json.user_info,
                resolvedUrl: resolvedUrl || url
            };
        } catch (e) {
            if (url === urls[0] && urls.length > 1) continue;
            const msg = e.name === 'AbortError' ? 'Connection timed out'
                : e.cause?.code === 'ECONNREFUSED' ? 'Connection refused — check server URL and port'
                    : e.cause?.code === 'ENOTFOUND' ? 'Server not found — check the URL'
                        : e.cause?.code === 'ECONNRESET' ? 'Connection reset by server'
                            : e.message || 'Cannot connect to server';
            return { valid: false, error: msg };
        } finally {
            clearTimeout(timer);
        }
    }
    return { valid: false, error: 'Cannot connect to server' };
}

function renderCategoryPicker(categories, selected) {
    const kinds = [
        ['Movies', 'm', categories.movies],
        ['Series', 's', categories.series],
        ['Live', 'l', categories.live]
    ];
    return kinds.map(([label, code, list]) => {
        if (!list || !list.length) return '';
        const listId = `cat-${code}`;
        const items = list.map(c => {
            const value = `${code}:${c.id}`;
            const checked = selected.has(value) ? ' checked' : '';
            return `<label><input type="checkbox" name="picks" value="${escapeHtml(value)}"${checked} /> <span>${escapeHtml(c.name)}</span></label>`;
        }).join('');
        return `
                    <details>
                        <summary>${label} <span class="cat-count">(${list.length})</span></summary>
                        <div class="cat-tools">
                            <input type="text" placeholder="Filter ${label.toLowerCase()}…" oninput="catFilter(this, '${listId}')" />
                            <button type="button" onclick="catAll('${listId}', true)">All</button>
                            <button type="button" onclick="catAll('${listId}', false)">None</button>
                        </div>
                        <div class="cat-list" id="${listId}">${items}</div>
                    </details>`;
    }).join('');
}

function renderConfigPage({ serverUrl = '', username = '', password = '', status = null, baseUrl = `http://localhost:${PORT}`, settings = DEFAULT_SETTINGS, categories = null }) {
    const currentSettings = getSettings(settings);
    const safeAddonName = escapeHtml(currentSettings.addonName);
    const safeServerUrl = escapeHtml(serverUrl);
    const safeUsername = escapeHtml(username);
    const safePassword = escapeHtml(password);
    const safeLiveCategoryName = escapeHtml(currentSettings.liveCategoryName);
    const safeMoviesCategoryName = escapeHtml(currentSettings.moviesCategoryName);
    const safeSeriesCategoryName = escapeHtml(currentSettings.seriesCategoryName);
    const liveSearchChecked = currentSettings.enableLiveSearch ? ' checked' : '';
    const selectedPicks = new Set(currentSettings.homeCatalogs);
    const catalogsHtml = categories
        ? `
                    <div class="catalog-picker">
                        <h2>Home screen catalogs</h2>
                        <p class="cat-hint">Pick provider categories to expose as separate catalogs. Each selected category shows up on the Stremio / Nuvio board, where you can pin and reorder it. Selected: <b>${currentSettings.homeCatalogs.length}</b>.</p>
                        ${renderCategoryPicker(categories, selectedPicks)}
                    </div>`
        : `
                    <div class="catalog-picker">
                        <h2>Home screen catalogs</h2>
                        <p class="cat-hint">${(serverUrl && username && password)
                            ? `Categories couldn't be loaded right now — save again to retry.${currentSettings.homeCatalogs.length ? ` Current selection is kept (${currentSettings.homeCatalogs.length}).` : ''}`
                            : 'Want categories as separate home catalogs? Save your credentials first — the category list loads after a successful save.'}</p>
                        ${currentSettings.homeCatalogs.map(v => `<input type="hidden" name="picks" value="${escapeHtml(v)}" />`).join('')}
                    </div>`;
    let statusHtml = '';
    if (status) {
        if (status.valid) {
            const encoded = encodeConfig({ serverUrl, username, password }, currentSettings);
            const installUrl = `stremio://${baseUrl.replace(/^https?:\/\//, '')}/${encoded}/manifest.json`;
            const httpUrl = `${baseUrl}/${encoded}/manifest.json`;
            const safeInstallUrl = escapeHtml(installUrl);
            const safeHttpUrl = escapeHtml(httpUrl);
            statusHtml = `
                <div class="status-section">
                    <div class="status-banner status-success">
                        <svg fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="3" d="M5 13l4 4L19 7"/></svg>
                        <span class="status-text">Connected! Welcome, ${escapeHtml(status.userInfo.username || username)}</span>
                    </div>
                    <a href="${safeInstallUrl}" class="btn full install-link">
                        <svg fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4"/></svg>
                        Install in Stremio
                    </a>
                    <div style="margin-top: 16px;">
                        <p style="font-size: 13px; color: #555; margin-bottom: 8px; font-weight: 600; text-align: left;">Or copy this link to install:</p>
                        <input type="text" value="${safeHttpUrl}" readonly onclick="this.select(); document.execCommand('copy'); const p = this.previousElementSibling; const orig = p.innerText; p.innerText = '✓ Copied to clipboard!'; p.style.color = '#2e7d32'; setTimeout(() => { p.innerText = orig; p.style.color = '#555'; }, 2000);" style="width: 100%; padding: 12px; border: 2px solid #e0e0e0; border-radius: 10px; font-size: 14px; color: #333; background: #f9f9f9; cursor: pointer; text-align: center; transition: border-color 0.2s;" title="Click to copy install link" onmouseover="this.style.borderColor='#7c4dff'" onmouseout="this.style.borderColor='#e0e0e0'" />
                    </div>
                </div>`;
        } else {
            statusHtml = `
                <div class="status-section">
                    <div class="status-banner status-error">
                        <svg fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="3" d="M6 18L18 6M6 6l12 12"/></svg>
                        <span class="status-text">${escapeHtml(status.error)}</span>
                    </div>
                </div>`;
        }
    }

    return `<!DOCTYPE html>
    <html><head>
        <title>${safeAddonName} Configuration</title>
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <style>
            * { box-sizing: border-box; margin: 0; padding: 0; }
            body {
                font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Oxygen, Ubuntu, sans-serif;
                min-height: 100vh; display: flex; align-items: center; justify-content: center;
                background: linear-gradient(135deg, #1a1a2e 0%, #16213e 50%, #0f3460 100%);
                padding: 20px;
            }
            .card {
                background: #fff; border-radius: 16px;
                box-shadow: 0 20px 60px rgba(0,0,0,0.3);
                max-width: 420px; width: 100%; overflow: hidden;
            }
            .header {
                background: linear-gradient(135deg, #7c4dff 0%, #5c6bc0 100%);
                padding: 30px; text-align: center;
            }
            .header h1 { color: #fff; font-size: 24px; font-weight: 600; }
            .header p { color: rgba(255,255,255,0.8); font-size: 14px; margin-top: 8px; }
            .btn {
                display: inline-flex; align-items: center; gap: 10px;
                padding: 14px 32px;
                background: linear-gradient(135deg, #7c4dff 0%, #5c6bc0 100%);
                color: #fff; text-decoration: none; border: none;
                border-radius: 10px; font-size: 16px; font-weight: 600; cursor: pointer;
                transition: transform 0.2s, box-shadow 0.2s;
            }
            .btn:hover { transform: translateY(-2px); box-shadow: 0 8px 25px rgba(124,77,255,0.4); }
            .btn:active { transform: translateY(0); }
            .btn svg { width: 20px; height: 20px; }
            .form-container { padding: 30px; }
            .input-group { margin-bottom: 20px; }
            .input-group label { display: block; font-size: 13px; font-weight: 600; color: #333; margin-bottom: 8px; }
            .input-wrapper { position: relative; }
            .input-wrapper svg { position: absolute; left: 14px; top: 50%; transform: translateY(-50%); width: 18px; height: 18px; color: #999; }
            .input-wrapper input { width: 100%; padding: 14px 14px 14px 44px; border: 2px solid #e0e0e0; border-radius: 10px; font-size: 15px; transition: border-color 0.2s, box-shadow 0.2s; }
            .input-wrapper input:focus { outline: none; border-color: #7c4dff; box-shadow: 0 0 0 3px rgba(124,77,255,0.1); }
            .input-wrapper input::placeholder { color: #aaa; }
             .btn.full { width: 100%; justify-content: center; }
             .customization { border-top: 1px solid #eee; margin-top: 8px; padding-top: 20px; }
             .customization h2 { color: #333; font-size: 15px; margin-bottom: 14px; }
             .customization .input-group { margin-bottom: 14px; }
             .customization input[type="text"] { width: 100%; padding: 11px 12px; border: 2px solid #e0e0e0; border-radius: 8px; font-size: 14px; }
             .customization input[type="text"]:focus { outline: none; border-color: #7c4dff; }
             .checkbox-label { display: flex; align-items: center; gap: 9px; color: #444; font-size: 13px; cursor: pointer; }
             .checkbox-label input { width: 16px; height: 16px; accent-color: #7c4dff; }
             .status-section { padding: 0 30px 30px; text-align: center; }
            .status-banner { padding: 16px; border-radius: 10px; display: flex; align-items: center; gap: 12px; margin-bottom: 16px; }
            .status-banner svg { width: 22px; height: 22px; flex-shrink: 0; }
            .status-banner .status-text { font-size: 14px; font-weight: 500; text-align: left; }
            .status-success { background: #e8f5e9; color: #2e7d32; }
            .status-error { background: #ffebee; color: #c62828; }
            .install-link { margin-top: 4px; }
            .disclaimer {
                background: #fff8e1;
                border: 1px solid #ffe082;
                color: #5d4037;
                border-radius: 10px;
                padding: 12px 14px;
                font-size: 12px;
                line-height: 1.5;
                margin-bottom: 22px;
            }
            .disclaimer strong { color: #ef6c00; display: block; margin-bottom: 4px; font-size: 13px; }
            .disclaimer ul { margin: 6px 0 0 18px; padding: 0; }
            .disclaimer li { margin-bottom: 3px; }
            .catalog-picker { border-top: 1px solid #eee; margin-top: 18px; padding-top: 20px; }
            .catalog-picker h2 { color: #333; font-size: 15px; margin-bottom: 6px; }
            .catalog-picker .cat-hint { font-size: 12px; color: #777; line-height: 1.5; margin-bottom: 12px; }
            .catalog-picker details { border: 1px solid #eee; border-radius: 8px; margin-bottom: 8px; padding: 8px 10px; }
            .catalog-picker summary { cursor: pointer; font-size: 13px; font-weight: 600; color: #444; }
            .catalog-picker .cat-count { color: #999; font-weight: 400; }
            .catalog-picker .cat-tools { display: flex; gap: 6px; margin: 8px 0; }
            .catalog-picker .cat-tools input { flex: 1; min-width: 0; padding: 7px 9px; border: 1px solid #e0e0e0; border-radius: 6px; font-size: 12px; }
            .catalog-picker .cat-tools button { padding: 6px 10px; border: 1px solid #ddd; background: #fafafa; border-radius: 6px; font-size: 12px; cursor: pointer; }
            .catalog-picker .cat-list { max-height: 220px; overflow: auto; border-top: 1px dashed #eee; }
            .catalog-picker .cat-list label { display: flex; align-items: center; gap: 8px; padding: 5px 2px; border-bottom: 1px solid #f6f6f6; font-size: 12.5px; color: #333; cursor: pointer; }
            .catalog-picker .cat-list label:hover { background: #faf8ff; }
            .catalog-picker .cat-list input { width: 15px; height: 15px; accent-color: #7c4dff; flex: none; }
        </style>
    </head><body>
        <div class="card">
            <div class="header">
                <h1>${safeAddonName} Addon</h1>
                <p>Configure your credentials</p>
            </div>
            <div class="form-container">
                <div class="disclaimer">
                    <strong>⚠ Disclaimer</strong>
                    This addon is a technical gateway only. It does <b>not</b> host, store, or provide any media content.
                    <ul>
                        <li>You must have a valid, legally obtained Xtream Codes account.</li>
                        <li>You are solely responsible for the content accessed through your provider.</li>
                        <li>Credentials are encoded into your install URL &mdash; keep it private, do not share it.</li>
                    </ul>
                </div>
                <form method="POST">
                    <div class="input-group">
                        <label>Server URL</label>
                        <div class="input-wrapper">
                            <svg fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M21 12a9 9 0 01-9 9m9-9a9 9 0 00-9-9m9 9H3m9 9a9 9 0 01-9-9m9 9c1.657 0 3-4.03 3-9s-1.343-9-3-9m0 18c-1.657 0-3-4.03-3-9s1.343-9 3-9m-9 9a9 9 0 019-9"/></svg>
                            <input type="url" name="serverUrl" value="${safeServerUrl}" placeholder="http://example.com:port" required />
                        </div>
                    </div>
                    <div class="input-group">
                        <label>Username</label>
                        <div class="input-wrapper">
                            <svg fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M16 7a4 4 0 11-8 0 4 4 0 018 0zM12 14a7 7 0 00-7 7h14a7 7 0 00-7-7z"/></svg>
                            <input type="text" name="username" value="${safeUsername}" placeholder="Enter username" required />
                        </div>
                    </div>
                     <div class="input-group">
                         <label>Password</label>
                        <div class="input-wrapper">
                            <svg fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 15v2m-6 4h12a2 2 0 002-2v-6a2 2 0 00-2-2H6a2 2 0 00-2 2v6a2 2 0 002 2zm10-10V7a4 4 0 00-8 0v4h8z"/></svg>
                            <input type="password" name="password" value="${safePassword}" placeholder="Enter password" required />
                         </div>
                     </div>
                     <div class="customization">
                         <h2>Customize this addon</h2>
                         <div class="input-group">
                             <label>Addon name</label>
                             <input type="text" name="addonName" value="${escapeHtml(currentSettings.addonName)}" maxlength="80" placeholder="xTremio" />
                         </div>
                         <div class="input-group">
                             <label>Live TV category name</label>
                             <input type="text" name="liveCategoryName" value="${safeLiveCategoryName}" maxlength="80" placeholder="Live TV" />
                         </div>
                         <div class="input-group">
                             <label>Movies category name</label>
                             <input type="text" name="moviesCategoryName" value="${safeMoviesCategoryName}" maxlength="80" placeholder="XT-Movies" />
                         </div>
                         <div class="input-group">
                             <label>Series category name</label>
                             <input type="text" name="seriesCategoryName" value="${safeSeriesCategoryName}" maxlength="80" placeholder="XT-Series" />
                         </div>
                         <label class="checkbox-label">
                             <input type="checkbox" name="enableLiveSearch" value="true"${liveSearchChecked} />
                             Include Live TV in global search
                         </label>
                         ${catalogsHtml}
                     </div>
                     <button type="submit" class="btn full">Save & Install</button>
                </form>
            </div>
            ${statusHtml}
        </div>
        <script>
            function catFilter(input, listId) {
                const q = input.value.trim().toLowerCase();
                for (const el of document.getElementById(listId).children) {
                    el.style.display = (!q || el.textContent.toLowerCase().includes(q)) ? '' : 'none';
                }
            }
            function catAll(listId, checked) {
                for (const el of document.getElementById(listId).children) {
                    if (el.style.display !== 'none') el.querySelector('input').checked = checked;
                }
            }
        </script>
    </body></html>`;
}

const CONFIGURE_RATE_LIMIT = Math.max(1, Number(process.env.CONFIGURE_RATE_LIMIT) || 10);
const CONFIGURE_RATE_WINDOW_MS = Math.max(1000, Number(process.env.CONFIGURE_RATE_WINDOW_MS) || 60000);
const TRUST_FORWARDED = process.env.TRUST_PROXY === 'true' || Boolean(process.env.VERCEL);
const configureAttempts = new Map();

function clientAddress(req) {
    if (TRUST_FORWARDED) {
        const entries = String(req.headers['x-forwarded-for'] || '')
            .split(',').map(v => v.trim()).filter(Boolean);
        if (entries.length) return entries[entries.length - 1];
    }
    return req.socket?.remoteAddress || 'unknown';
}

function configureRateLimited(req) {
    const now = Date.now();
    if (configureAttempts.size > 1000) {
        for (const [key, entry] of configureAttempts) {
            if (now - entry.start >= CONFIGURE_RATE_WINDOW_MS) configureAttempts.delete(key);
        }
    }

    const key = clientAddress(req);
    const entry = configureAttempts.get(key);
    if (!entry || now - entry.start >= CONFIGURE_RATE_WINDOW_MS) {
        configureAttempts.set(key, { start: now, count: 1 });
        return false;
    }
    entry.count++;
    return entry.count > CONFIGURE_RATE_LIMIT;
}

app.get('/configure', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const existing = decodeConfig(req.query.config) || {};
    const serverUrl = req.query.serverUrl || existing.serverUrl || '';
    const username = req.query.username || existing.username || '';
    const password = req.query.password || existing.password || '';
    const categories = (existing.serverUrl && existing.username && existing.password)
        ? await loadSelectableCategories(existing)
        : null;
    res.send(renderConfigPage({
        serverUrl,
        username,
        password,
        settings: getSettings(existing),
        categories,
        baseUrl: getBaseUrl(req)
    }));
});

app.post('/configure', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (configureRateLimited(req)) {
        return res.status(429).send('Too many attempts. Please wait a minute and try again.');
    }
    const rawServerUrl = (req.body.serverUrl || '').trim().replace(/\/+$/, '');
    const username = req.body.username || '';
    const password = req.body.password || '';
    const settings = settingsFromForm(req.body);

    try {
        const validation = await validateXtremioCredentials(rawServerUrl, username, password);
        const finalServerUrl = validation.valid
            ? (validation.resolvedUrl || normalizeUrl(rawServerUrl))
            : rawServerUrl;
        const categories = validation.valid
            ? await loadSelectableCategories({ serverUrl: finalServerUrl, username, password })
            : null;

        res.send(renderConfigPage({
            serverUrl: finalServerUrl,
            username,
            password,
            settings,
            categories,
            status: validation,
            baseUrl: getBaseUrl(req)
        }));
    } catch (e) {
        res.send(renderConfigPage({
            serverUrl: rawServerUrl,
            username,
            password,
            settings,
            status: { valid: false, error: 'Something went wrong. Please try again.' },
            baseUrl: getBaseUrl(req)
        }));
    }
});

app.get('/:config/configure', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const cfg = decodeConfig(req.params.config);
    if (!cfg) return res.redirect('/configure');
    const categories = await loadSelectableCategories(cfg);
    res.send(renderConfigPage({
        serverUrl: cfg.serverUrl || '',
        username: cfg.username || '',
        password: cfg.password || '',
        settings: getSettings(cfg),
        categories,
        baseUrl: getBaseUrl(req)
    }));
});

app.post('/:config/configure', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (configureRateLimited(req)) {
        return res.status(429).send('Too many attempts. Please wait a minute and try again.');
    }
    const existing = decodeConfig(req.params.config) || {};
    const settings = settingsFromForm(req.body, getSettings(existing));
    const rawServerUrl = (req.body.serverUrl || '').trim().replace(/\/+$/, '');
    const username = req.body.username || '';
    const password = req.body.password || '';
    try {
        const validation = await validateXtremioCredentials(rawServerUrl, username, password);
        const finalServerUrl = validation.valid
            ? (validation.resolvedUrl || normalizeUrl(rawServerUrl))
            : rawServerUrl;
        const categories = validation.valid
            ? await loadSelectableCategories({ serverUrl: finalServerUrl, username, password })
            : null;
        res.send(renderConfigPage({
            serverUrl: finalServerUrl,
            username,
            password,
            settings,
            categories,
            status: validation,
            baseUrl: getBaseUrl(req)
        }));
    } catch (e) {
        res.send(renderConfigPage({
            serverUrl: rawServerUrl,
            username,
            password,
            settings,
            status: { valid: false, error: 'Something went wrong. Please try again.' },
            baseUrl: getBaseUrl(req)
        }));
    }
});

app.get(['/:config/catalog/:type/:id.json', '/:config/catalog/:type/:id/:extra.json'], async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const cfg = decodeConfig(req.params.config);
    if (!cfg) return res.json({ metas: [] });
    const settings = getSettings(cfg);
    const sendMetas = (metas) => metas.length
        ? res.json({ metas, ...withCacheHints(res, 300, 600) })
        : res.json({ metas });

    const { id } = req.params;
    const extra = parseExtra(req.params.extra);
    const skip = Math.max(0, Number.parseInt(extra.skip, 10) || 0);
    const genre = extra.genre;

    try {
        if (id === 'xtremio_live') {
            const cats = await getCategories(cfg);
            const selectedGenre = genre || safeGenreName(cats.live[0] && cats.live[0].category_name);
            const cat = matchSafeCategory(cats.live, selectedGenre);
            const categoryId = cat && cat.category_id;

            // No genre selected and none resolvable -> nothing to show.
            if (!categoryId) return res.json({ metas: [] });

            // Fetch only the selected category. This avoids retaining the entire
            // live-TV library in RAM just to render one page.
            let items = await getCategoryStreams(cfg, 'live', categoryId);
            items = filterCategoryItems(items, categoryId, cat.category_name);

            if (extra.search) {
                items = filterBySearch(items, extra.search);
            }

            const page = items.slice(skip, skip + PAGE_SIZE);
            const metas = page.map(s => ({
                id: `xtremio_live_${s.stream_id}`,
                type: settings.liveCategoryName,
                name: s.name,
                poster: s.stream_icon || undefined,
                posterShape: 'square'
            }));

            return sendMetas(metas);
        }

        if (id.startsWith('xtremio_movies_')) {
            const cats = await getCategories(cfg);
            const selectedGenre = genre || safeGenreName(cats.movies[0] && cats.movies[0].category_name);
            const cat = matchSafeCategory(cats.movies, selectedGenre);
            if (!cat) return res.json({ metas: [] });

            // Category browsing uses a small per-category snapshot. The full
            // library is fetched only when global search actually needs it.
            let items = await getCategoryStreams(cfg, 'movie', cat.category_id);
            items = filterCategoryItems(items, cat.category_id, cat.category_name);

            if (extra.search) {
                items = filterBySearch(items, extra.search);
            }

            const sort = id === 'xtremio_movies_new' ? 'new'
                : id === 'xtremio_movies_popular' ? 'popular'
                    : 'featured';
            items = sortCatalogItems(items, sort, 'stream_id');

            const page = items.slice(skip, skip + PAGE_SIZE);
            const metas = page.map(s => ({
                id: `xtremio_movie_${s.stream_id}`,
                type: settings.moviesCategoryName,
                name: s.name,
                poster: s.stream_icon || undefined,
                posterShape: 'poster'
            }));

            return sendMetas(metas);
        }

        if (id.startsWith('xtremio_series_')) {
            const cats = await getCategories(cfg);
            const selectedGenre = genre || safeGenreName(cats.series[0] && cats.series[0].category_name);
            const cat = matchSafeCategory(cats.series, selectedGenre);
            if (!cat) return res.json({ metas: [] });

            // Category browsing uses a small per-category snapshot. The full
            // library is fetched only when global search actually needs it.
            let items = await getCategoryStreams(cfg, 'series', cat.category_id);
            items = filterCategoryItems(items, cat.category_id, cat.category_name);

            if (extra.search) {
                items = filterBySearch(items, extra.search);
            }

            const sort = id === 'xtremio_series_new' ? 'new'
                : id === 'xtremio_series_popular' ? 'popular'
                    : 'featured';
            items = sortCatalogItems(items, sort, 'series_id');

            const page = items.slice(skip, skip + PAGE_SIZE);
            const metas = page.map(s => ({
                id: `xtremio_series_${s.series_id}`,
                type: 'series',
                name: s.name,
                poster: s.cover || undefined,
                posterShape: 'poster'
            }));

            return sendMetas(metas);
        }

        // User-picked category catalogs (one catalog per selected category)
        if (id.startsWith('xtremio_pick_')) {
            const match = /^xtremio_pick_([msl])_(.+)$/.exec(id);
            if (!match) return res.json({ metas: [] });
            const kindCode = match[1];
            const categoryId = match[2];
            const kind = kindCode === 'm' ? 'movie' : kindCode === 's' ? 'series' : 'live';

            let items = await getCategoryStreams(cfg, kind, categoryId);

            // Resolve the category name (cached) so providers that omit
            // category fields in scoped responses still filter correctly.
            const cats = await getCategories(cfg);
            const source = kind === 'movie' ? cats.movies : kind === 'series' ? cats.series : cats.live;
            const cat = source.find(c => String(c.category_id == null ? '' : c.category_id) === categoryId);
            items = filterCategoryItems(items, categoryId, cat && cat.category_name);

            if (extra.search) {
                items = filterBySearch(items, extra.search);
            }

            const page = items.slice(skip, skip + PAGE_SIZE);
            const metas = page.map(s => (kind === 'live'
                ? {
                    id: `xtremio_live_${s.stream_id}`,
                    type: settings.liveCategoryName,
                    name: s.name,
                    poster: s.stream_icon || undefined,
                    posterShape: 'square'
                }
                : kind === 'movie'
                    ? {
                        id: `xtremio_movie_${s.stream_id}`,
                        type: settings.moviesCategoryName,
                        name: s.name,
                        poster: s.stream_icon || undefined,
                        posterShape: 'poster'
                    }
                    : {
                        id: `xtremio_series_${s.series_id}`,
                        type: 'series',
                        name: s.name,
                        poster: s.cover || undefined,
                        posterShape: 'poster'
                    }
            ));
            return sendMetas(metas);
        }

        // Global search catalogs - fetch all streams once, filter in memory
        if (id === 'xtremio_search_live' && extra.search) {
            const allLive = await getAllLiveStreams(cfg);
            const filtered = filterBySearch(allLive, extra.search);
            const page = filtered.slice(skip, skip + PAGE_SIZE);
            const metas = page.map(s => ({
                id: `xtremio_live_${s.stream_id}`,
                type: settings.liveCategoryName,
                name: s.name,
                poster: s.stream_icon || undefined,
                posterShape: 'square'
            }));
            return sendMetas(metas);
        }

        if (id === 'xtremio_search_movies' && extra.search) {
            const allMovies = await getAllVodStreams(cfg);
            const filtered = filterBySearch(allMovies, extra.search);
            const page = filtered.slice(skip, skip + PAGE_SIZE);
            const metas = page.map(s => ({
                id: `xtremio_movie_${s.stream_id}`,
                type: settings.moviesCategoryName,
                name: s.name,
                poster: s.stream_icon || undefined,
                posterShape: 'poster'
            }));
            return sendMetas(metas);
        }

        if (id === 'xtremio_search_series' && extra.search) {
            const allSeries = await getAllSeriesStreams(cfg);
            const filtered = filterBySearch(allSeries, extra.search);
            const page = filtered.slice(skip, skip + PAGE_SIZE);
            const metas = page.map(s => ({
                id: `xtremio_series_${s.series_id}`,
                type: 'series',
                name: s.name,
                poster: s.cover || undefined,
                posterShape: 'poster'
            }));
            return sendMetas(metas);
        }

        res.json({ metas: [] });
    } catch (e) {
        console.error('[catalog] Error:', e.message);
        res.json({ metas: [] });
    }
});

app.get('/:config/meta/:type/:id.json', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const cfg = decodeConfig(req.params.config);
    if (!cfg) return res.json({ meta: null });
    const settings = getSettings(cfg);
    const { id, type } = req.params;

    try {
        if (id.startsWith('xtremio_live_')) {
            const streamId = id.replace('xtremio_live_', '');
            const allLive = await getAllLiveStreams(cfg);
            let s = allLive.find(i => String(i.stream_id) === streamId);

            if (!s) return res.json({ meta: null });
            const meta = {
                id: `xtremio_live_${s.stream_id}`,
                type: settings.liveCategoryName,
                name: titleOf(s.name) || undefined,
                poster: s.stream_icon || undefined,
                posterShape: 'square',
                genres: s.category_name ? [s.category_name] : [],
                description: titleOf(s.name) || undefined
            };
            return res.json({ meta, ...withCacheHints(res, 300) });
        }

        if (id.startsWith('xtremio_movie_')) {
            const streamId = id.replace('xtremio_movie_', '');
            const info = await getMovieInfo(cfg, streamId);
            const movie = info?.info ?? info ?? {};
            const cast = splitList(movie.cast);
            const backdrop = pickBackdrop(movie.backdrop_path);

            const meta = {
                id: `xtremio_movie_${streamId}`,
                type: settings.moviesCategoryName,
                name: titleOf(movie.name || movie.o_name) || 'Unknown',
                poster: movie.cover_big || movie.movie_image || undefined,
                posterShape: 'poster',
                background: backdrop,
                description: movie.plot || movie.description || undefined,
                releaseInfo: movie.releasedate ? String(movie.releasedate) : undefined,
                genres: splitList(movie.genre),
                runtime: movie.duration ? String(movie.duration) + ' min' : (movie.episode_run_time ? String(movie.episode_run_time) + ' min' : undefined),
                director: splitList(movie.director),
                cast,
                imdbRating: ratingOf(movie.rating),
                year: parseYear(movie.releasedate),
                country: movie.country || undefined,
                trailers: youtubeTrailers(movie.youtube_trailer)
            };
            return res.json({ meta, ...withCacheHints(res, 21600, 43200) });
        }

        if (id.startsWith('xtremio_series_')) {
            const seriesId = id.replace('xtremio_series_', '');
            let info = null;
            try {
                info = await getSeriesInfo(cfg, seriesId);
            } catch (e) {
                const causeMsg = e.cause ? ` (cause: ${e.cause.code || e.cause.message || e.cause})` : '';
                console.warn(`[meta] getSeriesInfo(${seriesId}) failed after retries: ${e.message}${causeMsg}`);
            }
            const series = info?.info ?? info ?? {};

            const videos = [];
            const episodes = info?.episodes ?? {};
            for (const [seasonNum, eps] of Object.entries(episodes)) {
                if (!Array.isArray(eps)) continue;
                for (const [index, ep] of eps.entries()) {
                    const episodeNum = parseInt(ep.episode_num, 10) || index + 1;
                    videos.push({
                        id: `xtremio_episode_${seriesId}:${seasonNum}:${ep.id}`,
                        title: titleOf(ep.title) || `Episode ${episodeNum}`,
                        season: parseInt(seasonNum),
                        episode: episodeNum,
                        released: toIsoDate(ep.info?.releasedate) || '1970-01-01T00:00:00.000Z',
                        overview: ep.info?.plot || undefined,
                        thumbnail: ep.info?.movie_image || undefined
                    });
                }
            }

            const hasContent = Boolean(series.name || videos.length);
            if (!hasContent) {
                console.warn(`[meta] no usable data for series ${seriesId}`);
                return res.json({ meta: null });
            }

            const cast = splitList(series.cast);
            const backdrop = pickBackdrop(series.backdrop_path);

            const meta = {
                id: `xtremio_series_${seriesId}`,
                type: 'series',
                name: titleOf(series.name) || 'Unknown',
                poster: series.cover || undefined,
                posterShape: 'poster',
                background: backdrop,
                description: series.plot || undefined,
                releaseInfo: series.releaseDate ? String(series.releaseDate) : undefined,
                genres: splitList(series.genre),
                runtime: series.episode_run_time ? String(series.episode_run_time) + ' min' : undefined,
                director: splitList(series.director),
                cast,
                imdbRating: ratingOf(series.rating),
                year: parseYear(series.releaseDate),
                videos
            };
            return res.json({ meta, ...withCacheHints(res, 600, 1200) });
        }

        res.json({ meta: null });
    } catch (e) {
        console.error('[meta] Error:', e.message);
        res.json({ meta: null });
    }
});

app.get('/:config/stream/:type/:id.json', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const cfg = decodeConfig(req.params.config);
    if (!cfg) return res.json({ streams: [] });
    const { id, type } = req.params;

    try {
        const { username, password } = cfg;
        const serverUrl = normalizeUrl(cfg.serverUrl);
        const encodedUsername = encodeURIComponent(username);
        const encodedPassword = encodeURIComponent(password);

        // --- Handle xTremio's own IDs ---
        if (id.startsWith('xtremio_live_')) {
            const streamId = id.replace('xtremio_live_', '');
            // Raw MPEG-TS first (the format the account officially allows and the
            // simplest path through the provider's redirect servers), HLS kept as
            // a second option. Both point at the same underlying stream. The TS
            // option goes through /play, which verifies the provider's stream node
            // assignment first and skips broken nodes; the HLS playlist is served
            // by the provider's main host directly.
            const tsUrl = `${getBaseUrl(req)}/${req.params.config}/play/live/${streamId}.ts`;
            const hlsUrl = `${serverUrl}/live/${encodedUsername}/${encodedPassword}/${streamId}.m3u8`;
            // Warm the verification in the background: by the time the user
            // clicks play, resolve+probe is done and playback starts instantly.
            warmPlayUrl(buildUpstreamStreamUrl(cfg, 'live', streamId, 'ts'), 5000);
            return res.json({
                streams: [
                    {
                        url: tsUrl,
                        title: 'MPEG-TS',
                        behaviorHints: { notWebReady: isNotWebReady(tsUrl, 'ts') }
                    },
                    {
                        url: hlsUrl,
                        title: 'HLS',
                        behaviorHints: { notWebReady: isNotWebReady(hlsUrl, 'm3u8') }
                    }
                ],
                ...withCacheHints(res, 3600)
            });
        }

        if (id.startsWith('xtremio_movie_')) {
            const streamId = id.replace('xtremio_movie_', '');
            const info = await getMovieInfo(cfg, streamId);
            const ext = info?.movie_data?.container_extension || 'mp4';
            const playUrl = `${getBaseUrl(req)}/${req.params.config}/play/movie/${encodeURIComponent(streamId)}.${ext}`;
            warmPlayUrl(buildUpstreamStreamUrl(cfg, 'movie', streamId, ext), 7000);
            return res.json({
                streams: [
                    {
                        url: playUrl,
                        title: '▶ Play',
                        behaviorHints: {
                            notWebReady: isNotWebReady(playUrl, ext),
                            bingeGroup: `xtremio-movie-${ext}`
                        }
                    }
                ]
            });
        }

        if (id.startsWith('xtremio_episode_')) {
            // Format: xtremio_episode_{seriesId}:{season}:{episodeId}
            const [seriesId, , episodeId] = id.replace('xtremio_episode_', '').split(':');

            const findExt = (data) => {
                const episodes = data?.episodes ?? {};
                for (const eps of Object.values(episodes)) {
                    if (!Array.isArray(eps)) continue;
                    const ep = eps.find(e => String(e.id) === episodeId);
                    if (ep) return ep.container_extension || 'mp4';
                }
                return null;
            };

            const info = await getSeriesInfo(cfg, seriesId);
            let ext = findExt(info);
            if (!ext) {
                console.warn(`[stream] episode ${episodeId} not found in series ${seriesId} info; defaulting to mp4`);
                ext = 'mp4';
            }

            const playUrl = `${getBaseUrl(req)}/${req.params.config}/play/episode/${encodeURIComponent(episodeId)}.${ext}`;
            warmPlayUrl(buildUpstreamStreamUrl(cfg, 'episode', episodeId, ext), 7000);
            return res.json({
                streams: [
                    {
                        url: playUrl,
                        title: '▶ Play',
                        behaviorHints: {
                            notWebReady: isNotWebReady(playUrl, ext),
                            bingeGroup: `xtremio-series-${seriesId}-${ext}`
                        }
                    }
                ]
            });
        }

        res.json({ streams: [] });
    } catch (e) {
        console.error('[stream] Error:', e.message);
        res.json({ streams: [] });
    }
});

// ---------------------------------------------------------------------------
// Stream node resolution (/play endpoint)
// ---------------------------------------------------------------------------
// The provider rotates each stream across a pool of stream nodes via the
// redirect it hands out. Occasionally a node is broken (observed: answering
// HTTP 500 "failed to redirect to stream origin", or hanging until timeout),
// which players surface as an HTTP 400/500 playback error and the user has to
// re-click until a working node is drawn. This endpoint resolves the provider
// redirect up front, probes the assigned node with a tiny read and re-rolls
// when it is broken, then redirects the player to a verified URL. Providers
// that serve streams directly (no redirect) are passed through as-is. The addon
// never relays media bytes; if anything unexpected happens it falls back to
// the plain provider URL so playback is never worse than before.

const BAD_NODE_TTL_MS = 30 * 60 * 1000;
const badStreamNodes = new Map(); // node host -> last failure timestamp

function streamNodeHost(url) {
    try {
        return new URL(url).host;
    } catch {
        return '';
    }
}

async function fetchWithTimeout(url, { timeoutMs = 8000, headers = {}, redirect = 'follow' } = {}) {
    await assertSafeOutboundUrl(url);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        return await fetch(url, { signal: controller.signal, redirect, headers });
    } finally {
        clearTimeout(timer);
    }
}

async function resolveStreamNode(streamUrl) {
    try {
        const res = await fetchWithTimeout(streamUrl, {
            timeoutMs: 8000,
            redirect: 'manual',
            headers: { 'User-Agent': 'VLC/3.0.20 LibVLC/3.0.20' }
        });
        try { await res.body?.cancel(); } catch {}
        if (res.status >= 300 && res.status < 400) {
            const location = res.headers.get('location');
            return location ? new URL(location, streamUrl).toString() : null;
        }
        // Providers that serve streams directly (no node rotation) answer with
        // 2xx here - hand the original URL back as the final target.
        if (res.status >= 200 && res.status < 300) return streamUrl;
        return null;
    } catch {
        return null;
    }
}

async function probeStreamNode(nodeUrl, timeoutMs) {
    try {
        const res = await fetchWithTimeout(nodeUrl, {
            timeoutMs,
            headers: { 'User-Agent': 'VLC/3.0.20 LibVLC/3.0.20' }
        });
        if (!res.ok && res.status !== 206) {
            try { await res.body?.cancel(); } catch {}
            return false;
        }
        const reader = res.body && res.body.getReader ? res.body.getReader() : null;
        if (!reader) return false;
        const { value, done } = await reader.read();
        try { await reader.cancel(); } catch {}
        return !done && Boolean(value && value.length);
    } catch {
        return false;
    }
}

async function resolveHealthyStreamUrl(streamUrl, probeTimeoutMs) {
    const upstreamHost = streamNodeHost(streamUrl);
    const deadline = Date.now() + 10000;
    let resolveMs = 0;
    let probeMs = 0;
    let attempts = 0;
    for (let attempt = 0; attempt < 4 && Date.now() < deadline; attempt++) {
        attempts++;
        const t0 = Date.now();
        const nodeUrl = await resolveStreamNode(streamUrl);
        resolveMs += Date.now() - t0;
        if (!nodeUrl) continue; // main host hiccup - try again
        if (nodeUrl === streamUrl) return { url: nodeUrl, resolveMs, probeMs, attempts }; // serves directly - nothing to verify
        const host = streamNodeHost(nodeUrl);
        if (host && host === upstreamHost) continue; // looped back to the main host - no node was assigned
        const lastFail = host ? badStreamNodes.get(host) : undefined;
        if (lastFail !== undefined && Date.now() - lastFail < BAD_NODE_TTL_MS) {
            continue; // recently broken node - re-roll without probing again
        }
        const t1 = Date.now();
        const ok = await probeStreamNode(nodeUrl, probeTimeoutMs);
        probeMs += Date.now() - t1;
        if (ok) return { url: nodeUrl, resolveMs, probeMs, attempts };
        if (host) {
            badStreamNodes.set(host, Date.now());
            for (const [h, ts] of badStreamNodes) {
                if (Date.now() - ts > BAD_NODE_TTL_MS) badStreamNodes.delete(h);
            }
        }
    }
    return null;
}

// Opening a stream costs a resolve + probe. Players commonly touch the same
// URL more than once (sniff then play, quick reconnects) and the source list
// is opened moments before the click - so a verified result is briefly reused
// and can be pre-warmed when the source list is fetched. The TTL is short: an
// expired entry simply resolves fresh, nothing here weakens the verification
// that makes first-click playback reliable.

const PLAY_CACHE_TTL_MS = 45 * 1000;
const playCache = new Map(); // upstream URL -> { url, at }
const playPending = new Map(); // upstream URL -> one in-flight verification

function rememberPlayUrl(streamUrl, url) {
    playCache.set(streamUrl, { url, at: Date.now() });
    if (playCache.size > 300) {
        const cutoff = Date.now() - PLAY_CACHE_TTL_MS;
        for (const [key, entry] of playCache) {
            if (entry.at < cutoff) playCache.delete(key);
        }
    }
}

async function getPlayUrl(streamUrl, probeTimeoutMs) {
    const now = Date.now();
    const hit = playCache.get(streamUrl);
    if (hit && now - hit.at < PLAY_CACHE_TTL_MS) {
        const host = streamNodeHost(hit.url);
        const badAt = host ? badStreamNodes.get(host) : undefined;
        const hostRecentlyBad = badAt !== undefined && now - badAt < BAD_NODE_TTL_MS;
        if (!hostRecentlyBad) return { url: hit.url, resolveMs: 0, probeMs: 0, attempts: 0, cached: true };
    }
    let pending = playPending.get(streamUrl);
    if (!pending) {
        pending = resolveHealthyStreamUrl(streamUrl, probeTimeoutMs).finally(() => {
            if (playPending.get(streamUrl) === pending) playPending.delete(streamUrl);
        });
        playPending.set(streamUrl, pending);
    }
    const result = await pending;
    if (result && result.url) rememberPlayUrl(streamUrl, result.url);
    return result ? { ...result, cached: false } : null;
}

function warmPlayUrl(streamUrl, probeTimeoutMs) {
    getPlayUrl(streamUrl, probeTimeoutMs).catch(() => {});
}

function buildUpstreamStreamUrl(cfg, kind, streamId, ext) {
    const serverUrl = normalizeUrl(cfg.serverUrl);
    const providerKind = kind === 'episode' ? 'series' : kind;
    return `${serverUrl}/${providerKind}/${encodeURIComponent(cfg.username)}/${encodeURIComponent(cfg.password)}/${encodeURIComponent(streamId)}.${ext}`;
}

app.get('/:config/play/:kind/:file', async (req, res) => {
    const cfg = decodeConfig(req.params.config);
    if (!cfg) return res.status(401).end('unauthorized');

    const { kind, file } = req.params;
    if (!['live', 'movie', 'episode'].includes(kind)) return res.status(400).end('bad kind');
    const match = /^([^./]+)\.([A-Za-z0-9]+)$/.exec(file);
    if (!match) return res.status(400).end('bad file');
    const [, streamId, ext] = match;

    const upstream = buildUpstreamStreamUrl(cfg, kind, streamId, ext);

    res.set('Cache-Control', 'no-store');
    try {
        const result = await getPlayUrl(upstream, kind === 'live' ? 5000 : 7000);
        const target = (result && result.url) || upstream;
        res.set('X-Xtremio-Cache', result ? (result.cached ? 'hit' : 'miss') : 'fallback');
        if (result && !result.cached) {
            res.set('X-Xtremio-Timing', `r=${Math.round(result.resolveMs)}ms p=${Math.round(result.probeMs)}ms a=${result.attempts}`);
        }
        return res.redirect(302, target);
    } catch {
        return res.redirect(302, upstream);
    }
});

// Legacy proxy URL — no byte relay, just redirect to the provider's
// direct stream. This keeps old cached stream responses (from before
// the proxy removal) working while ensuring the addon never proxies
// media bytes.
app.all('/:config/proxy/:kind/:file', (req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
        return res.status(405).end('method not allowed');
    }
    const cfg = decodeConfig(req.params.config);
    if (!cfg) return res.status(401).end('unauthorized');

    const { kind, file } = req.params;
    if (!['movie', 'series', 'live'].includes(kind)) {
        return res.status(400).end('bad kind');
    }
    const match = /^([^./]+)\.([A-Za-z0-9]+)$/.exec(file);
    if (!match) return res.status(400).end('bad file');
    const [, streamId, ext] = match;

    const serverUrl = normalizeUrl(cfg.serverUrl);
    const directUrl = `${serverUrl}/${kind}/${encodeURIComponent(cfg.username)}/${encodeURIComponent(cfg.password)}/${streamId}.${ext}`;
    return res.redirect(302, directUrl);
});

app.get('/', (req, res) => {
    const safeAddonName = escapeHtml(DEFAULT_SETTINGS.addonName);
    res.send(`<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <title>${safeAddonName} &mdash; Stremio Addon</title>
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <meta name="description" content="Stremio addon that exposes any Xtream Codes IPTV provider as Live TV, Movies and Series.">
    <style>
        * { box-sizing: border-box; margin: 0; padding: 0; }
        body {
            font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
            min-height: 100vh;
            display: flex;
            align-items: center;
            justify-content: center;
            background: linear-gradient(135deg, #1a1a2e 0%, #16213e 50%, #0f3460 100%);
            color: #fff;
            padding: 20px;
            text-align: center;
        }
        .wrap { max-width: 560px; width: 100%; }
        .logo {
            display: inline-flex;
            align-items: center;
            justify-content: center;
            width: 72px; height: 72px;
            background: linear-gradient(135deg, #7c4dff 0%, #5c6bc0 100%);
            border-radius: 20px;
            margin-bottom: 24px;
            box-shadow: 0 10px 30px rgba(124,77,255,0.4);
        }
        .logo svg { width: 38px; height: 38px; color: #fff; }
        h1 { font-size: 36px; font-weight: 700; margin-bottom: 12px; letter-spacing: -0.5px; }
        .tagline { font-size: 17px; color: rgba(255,255,255,0.75); margin-bottom: 36px; line-height: 1.5; }
        .features {
            display: grid;
            grid-template-columns: repeat(3, 1fr);
            gap: 12px;
            margin-bottom: 36px;
        }
        .feature {
            background: rgba(255,255,255,0.06);
            border: 1px solid rgba(255,255,255,0.1);
            border-radius: 12px;
            padding: 16px 10px;
            font-size: 13px;
            color: rgba(255,255,255,0.85);
        }
        .feature b { display: block; color: #fff; font-size: 14px; margin-bottom: 4px; }
        .btn {
            display: inline-flex; align-items: center; gap: 10px;
            padding: 16px 36px;
            background: linear-gradient(135deg, #7c4dff 0%, #5c6bc0 100%);
            color: #fff; text-decoration: none;
            border-radius: 12px;
            font-size: 16px; font-weight: 600;
            transition: transform 0.2s, box-shadow 0.2s;
            box-shadow: 0 8px 20px rgba(124,77,255,0.3);
        }
        .btn:hover { transform: translateY(-2px); box-shadow: 0 12px 30px rgba(124,77,255,0.5); }
        .btn svg { width: 20px; height: 20px; }
        .links {
            margin-top: 28px;
            font-size: 14px;
            color: rgba(255,255,255,0.6);
        }
        .links a {
            color: rgba(255,255,255,0.85);
            text-decoration: none;
            border-bottom: 1px solid rgba(255,255,255,0.3);
            padding-bottom: 1px;
        }
        .links a:hover { color: #fff; border-bottom-color: #fff; }
        .footer {
            margin-top: 40px;
            font-size: 12px;
            color: rgba(255,255,255,0.4);
            line-height: 1.6;
        }
        @media (max-width: 520px) {
            h1 { font-size: 28px; }
            .features { grid-template-columns: 1fr; }
        }
    </style>
</head>
<body>
    <div class="wrap">
        <div class="logo">
            <svg fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M15 10l4.553-2.276A1 1 0 0121 8.618v6.764a1 1 0 01-1.447.894L15 14M5 18h8a2 2 0 002-2V8a2 2 0 00-2-2H5a2 2 0 00-2 2v8a2 2 0 002 2z"/></svg>
        </div>
        <h1>${safeAddonName}</h1>
        <p class="tagline">A Stremio addon that turns your Xtream Codes IPTV provider into browseable Live TV, Movies, and Series catalogs.</p>

        <div class="features">
            <div class="feature"><b>Live TV</b>Watch your channels</div>
            <div class="feature"><b>Movies &amp; Series</b>Full VOD catalog</div>
            <div class="feature"><b>Global Search</b>Across everything</div>
        </div>

        <a href="/configure" class="btn">
            <svg fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M13 10V3L4 14h7v7l9-11h-7z"/></svg>
            Install Addon
        </a>

        <div class="links">
            <a href="https://github.com/izemhsn/xTremio-stremio-addon" target="_blank" rel="noopener">View on GitHub</a>
        </div>

        <div class="footer">
            This is a self-hosted technical gateway. No media is hosted here.<br>
            You must supply your own legally obtained Xtream Codes account.
        </div>
    </div>
</body>
</html>`);
});

app.get('/health', (req, res) => {
    res.json({ status: 'ok', uptime: process.uptime() });
});

// Keep HTTP connections reusable without retaining them for too long.
const server = app.listen(PORT, HOST, () => {
    console.log(`Addon running at http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}`);
    console.log(`Configure: http://localhost:${PORT}/configure`);
});

server.keepAliveTimeout = 30000;
server.headersTimeout = 35000;
server.requestTimeout = 30000;

server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
        console.error(`Port ${PORT} is already in use. Kill the existing process or use a different port: PORT=3001 npm start`);
    } else {
        console.error('Server error:', err.message);
    }
    process.exit(1);
});

process.on('SIGTERM', () => { console.log('SIGTERM received, shutting down...'); server.close(() => process.exit(0)); });
process.on('SIGINT', () => { console.log('SIGINT received, shutting down...'); server.close(() => process.exit(0)); });
process.on('uncaughtException', (err) => {
    // AbortErrors are expected when a client disconnects during a request.
    if (err && (err.name === 'AbortError' || err.code === 'ABORT_ERR')) return;
    console.error('Uncaught exception:', err);
});
process.on('unhandledRejection', (err) => {
    if (err && (err.name === 'AbortError' || err.code === 'ABORT_ERR')) return;
    console.error('Unhandled rejection:', err);
});

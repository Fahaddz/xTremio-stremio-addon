# xTremio

Optimized self-hosted Stremio addon for Xtream Codes.

## Optimizations

- Stateless: no database and no Redis required.
- Stale-while-revalidate caching: expired data is served immediately while refresh happens in the background.
- Per-category catalog caching avoids keeping entire provider libraries in RAM during normal browsing.
- Full VOD/series snapshots are loaded only for global search; live snapshots are loaded only when live metadata needs them.
- Cached catalog records are projected down to only the fields required by Stremio.
- Sorted category orders are reused across pagination without retaining unlimited sort copies.
- Large stream-list downloads are serialized to keep concurrent Stremio catalog requests from exhausting memory.
- Previously used full snapshots refresh every two hours in the background; categories refresh every six hours.
- Previously opened series metadata refreshes every six hours in the background so new episodes are ready before the next visit.
- Request de-duplication: concurrent cache misses for the same key share one upstream request.
- Separate cache lifetimes:
  - Categories: 6h fresh / 24h stale
  - Catalogs: 20m fresh / 2h stale
  - Series info/episodes: 10m fresh / 1h stale
  - Movie info: 6h fresh / 24h stale
- Bounded caches and periodic stale-entry cleanup.
- Movie metadata is cached.
- Production-only dependencies.
- Lightweight Node 22 Alpine container.
- Non-root, read-only container with dropped capabilities.
- Defensive category filtering when providers return mixed or incomplete category data.
- Optional addon name, category labels, a Live TV search toggle, and pickable home catalogs (one catalog per selected provider category).

## Run

```bash
docker compose up -d --build
```

The addon listens on port 3000 inside the container and is exposed as port 3005 by the included Compose file.

Configure at:

```text
http://YOUR_SERVER_IP:3005/configure
```

For a direct Node.js deployment, run `npm ci --omit=dev && npm start`.

## Vercel

The root `index.js` is supported by Vercel's zero-configuration Express runtime.
`vercel.json` allows catalog requests up to five minutes, which is useful for
large provider lists. Vercel instances and in-memory caches are ephemeral, so
the background refresh timers are best-effort there. Use an external scheduler
and persistent cache if guaranteed periodic refresh is required. Set
`CONFIG_SECRET` in the project's environment variables so install links are
encrypted and survive redeploys.
Movie, episode, and Live TV playback go through the addon's resolve endpoint,
which verifies the provider's stream server before the player opens it (see
Playback below). The addon never relays or stores media bytes. Any legacy
`/proxy/...` URL is only redirected (302) to the provider for backward
compatibility and does not proxy bytes.

## Cache configuration

| Variable | Default | Purpose |
|---|---:|---|
| `CACHE_MAX_ACCOUNTS` | `2` | Maximum account snapshots retained in the main caches |
| `CACHE_MAX_METADATA` | `128` | Maximum movie/series metadata entries retained |
| `UPSTREAM_CATEGORY_TIMEOUT_MS` | `30000` | Maximum time for category API calls |
| `UPSTREAM_LIST_TIMEOUT_MS` | `120000` | Maximum time for stream-list API calls |
| `UPSTREAM_LIST_TTL_MS` | `1200000` | Freshness period for stream-list caches |
| `UPSTREAM_LIST_CONCURRENCY` | `1` | Maximum simultaneous large stream-list downloads |
| `UPSTREAM_LIST_STALE_MS` | `infinite` | How long a successful full snapshot may be served while refreshing |
| `UPSTREAM_BACKGROUND_REFRESH_MS` | `7200000` | Refresh interval for used full snapshots |
| `UPSTREAM_CATEGORY_REFRESH_MS` | `21600000` | Refresh interval for used category snapshots |
| `UPSTREAM_SERIES_INFO_REFRESH_MS` | `21600000` | Refresh interval for cached series metadata |

## Security and configuration

| Variable | Default | Purpose |
|---|---:|---|
| `CONFIG_SECRET` | *(unset)* | Encrypts install links. Set it to a random string of at least 32 bytes and keep it stable; without it links stay readable base64. Changing it breaks existing links unless the old value is in `CONFIG_SECRET_PREVIOUS`. |
| `CONFIG_SECRET_PREVIOUS` | *(unset)* | The previous secret, so old install links keep working while new ones are sealed under `CONFIG_SECRET`. |
| `ALLOW_PRIVATE_NETWORKS` | `false` | Set to `true` to allow LAN/loopback Xtream servers. Off by default: outbound calls to private addresses (including cloud metadata) are refused. |
| `CONFIGURE_RATE_LIMIT` | `10` | Maximum `POST /configure` attempts per client per window. |
| `CONFIGURE_RATE_WINDOW_MS` | `60000` | Length of that window. |
| `TRUST_PROXY` | `false` | Set to `true` behind a reverse proxy so rate limiting reads the forwarded client address. Vercel is detected automatically. |
| `DNS_TIMEOUT_MS` | `5000` | Deadline for resolving a provider host before it is refused. |

Generate a secret once and store it with your host's environment variables:

```bash
openssl rand -hex 32
```

With `CONFIG_SECRET` set, new install links are encrypted (AES-256-GCM, scrypt-derived key) and
the provider password is not recoverable from the link. Install links created before are still
accepted, so nothing needs reinstalling.

No database or persistent storage is involved, so this works on Vercel's free Hobby plan:
`CONFIG_SECRET` is just a project environment variable (Project → Settings → Environment
Variables). The keys are derived from it at runtime, so encrypted install links keep working
across redeploys and cold starts as long as the value stays the same. Losing or changing it
makes existing encrypted links stop working unless the old value is in `CONFIG_SECRET_PREVIOUS`.

## Search behavior

- Matching is normalized: Arabic spelling variants (أ/إ/آ/ٱ → ا, ة → ه, ى → ي, diacritics, ٠-٩ digits), Latin accents, and word order all work. Every word of the query must appear in the name — matching stays exact (no fuzzy/typo matching).
- Global search only queries the dedicated Search Movies and Search Series catalogs (plus Search Live TV when the toggle is enabled) — they are listed first, so their results lead the search page. Browsing catalogs and picked home catalogs are never searched.
- Results are ordered by relevance: names where the query starts a word ("bein" → "BEIN SPORTS 1") come first, then other word matches, then names matched with separators removed ("beinsports" still finds "BEIN SPORTS 1").
- The provider's hash-wrapped section markers ("##### BEIN SPORTS FHD #####") are never shown — not while browsing, not in search results, not in picked categories.

## Playback

- Stream URLs are handed to the player through a resolve endpoint (`/<config>/play/...`): the addon resolves the provider's stream-server assignment up front, probes it with a tiny read and re-rolls when the server is broken (providers commonly rotate streams across several servers), so playback starts on the first click. Providers that serve streams directly (no redirect) are passed through as-is. If verification is impossible the endpoint falls back to the plain provider URL.
- Verification is cached briefly (~45s) and pre-warmed when a source list is opened, so the click itself starts instantly and the player's repeated opens (sniff + play, quick reconnects) never re-run the check.
- Every play resolves fresh, so providers adding, replacing, or rebalancing their stream servers are absorbed automatically — nothing is cached or hardcoded.
- The addon never relays media bytes — it resolves and redirects only.
- Functions deploy to Paris (cdg1), close to the provider, so every check and API call stays short.

## Provider compatibility

- Works with any Xtream Codes provider — the server URL, username, and password come from your install link, and every API call is built from them. There is nothing provider-specific hardcoded in the addon.
- Switching providers or moving to a new server address: open the configure page (swap `manifest.json` for `configure` in your install link to prefill everything), enter the new details, and use the new install link. Names, the Live TV search toggle, and picks are carried through the form.
- The connection check follows the provider's own advertised server (`server_info`) when one is offered, so moved API servers resolve during configuration.
- Stream servers that change over time need no action: see Playback.

## Customization

Open `/configure` and set the options directly in the web form:

- Addon name
- Live TV category name
- Movies category name
- Series category name
- Include or exclude Live TV from global search
- Pick provider categories to expose as separate home catalogs

After a successful connection check the page loads the provider's movie,
series, and live categories (filterable, with All/None per section). Every
picked category becomes its own catalog you can pin and reorder on the
Stremio / Nuvio board.

These settings are stored in the generated Stremio install URL, so different
users can choose different names and different picked categories. The
internal IDs and the original catalog structure remain unchanged. Live TV
search is off by default and adds only a search entry when enabled.

The caches use stale-while-revalidate. Complete responses can be served stale while
one background refresh runs; incomplete category and metadata responses are not retained.

## Updating

Pull the new code in your fork, then:

```bash
docker compose build --no-cache
docker compose up -d
```

## Cache behavior

There is intentionally no persistent database. Xtream API responses are snapshots, so cache refreshes replace the corresponding in-memory snapshot. New episodes are picked up through the 10-minute series-info freshness window without requiring a DB/Redis synchronization layer.

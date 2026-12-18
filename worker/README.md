# HackerTok Push Worker

Isolated Cloudflare Worker that delivers native OS push notifications when Hacker News stories reach 1,000+ points.

It uses D1, Cron Triggers (`*/15 * * * *`), Cloudflare Queues, and W3C Declarative Web Push (`"web_push": 8030`) with a stateless Service Worker fallback in [`public/sw.js`](../public/sw.js). When either `VITE_PUSH_API_URL` or `VITE_VAPID_PUBLIC_KEY` is unset, the PWA hides the Notifications section cleanly.

## One-Time Provisioning

1. **Install dependencies and log in to Cloudflare**:
   ```bash
   cd worker
   npm ci
   npx wrangler login
   ```
2. **Create the D1 database** and paste the generated `database_id` into `worker/wrangler.toml`:
   ```bash
   npx wrangler d1 create hackertok-push
   ```
3. **Create the delivery Queue**:
   ```bash
   npx wrangler queues create hackertok-push-queue
   ```
4. **Apply the D1 schema and run the initial deploy** (note the deployed `https://...` Worker origin printed by Wrangler), then commit `worker/wrangler.toml` to `main` to unblock [`.github/workflows/deploy-worker.yml`](../.github/workflows/deploy-worker.yml):
   ```bash
   npm run migrate:remote
   npm run deploy
   ```
5. **Generate an EC P-256 VAPID keypair** (JWK private key + 65-byte uncompressed base64url public key) and paste the private JWK JSON line into the Worker secret prompt:
   ```bash
   node -e "(async () => { const { privateKey, publicKey } = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']); const { kty, crv, x, y, d } = await crypto.subtle.exportKey('jwk', privateKey); console.log('VAPID_PRIVATE_KEY:\n' + JSON.stringify({ kty, crv, x, y, d })); console.log('\nVITE_VAPID_PUBLIC_KEY:\n' + Buffer.from(await crypto.subtle.exportKey('raw', publicKey)).toString('base64url')); })()"
   npx wrangler secret put VAPID_PRIVATE_KEY
   ```
6. **Configure GitHub Repository Variables** for [`.github/workflows/deploy.yml`](../.github/workflows/deploy.yml):
   - `VITE_PUSH_API_URL` — your deployed Worker `https://...` origin (also appended to the build-time CSP `connect-src`)
   - `VITE_VAPID_PUBLIC_KEY` — the base64url 65-byte uncompressed public key
7. **Configure the `cloudflare-worker` GitHub Environment** for [`.github/workflows/deploy-worker.yml`](../.github/workflows/deploy-worker.yml):
   - Secret `CLOUDFLARE_API_TOKEN` (`Workers Scripts Edit`, `D1 Edit`, `Queues Edit`)
   - Secret `CLOUDFLARE_ACCOUNT_ID`
   - Restrict **Deployment branches and tags** to `main` and release tags (and optionally require reviewers) so feature branches cannot access deployment secrets
8. **Publish a non-prerelease GitHub Release** so [`.github/workflows/deploy.yml`](../.github/workflows/deploy.yml) rebuilds GitHub Pages with the push variables and CSP origin (and [`.github/workflows/deploy-worker.yml`](../.github/workflows/deploy-worker.yml) runs on the same tag).

> **Note (`[[ratelimits]]` on Workers Free):** Per-client (`IPv4` / `IPv6 /64`) and per-location verify-on-subscribe rate limits are enabled in `worker/wrangler.toml`. If a Workers Free deploy ever rejects `[[ratelimits]]`, comment out both blocks — the Worker guards optional rate-limit bindings at runtime.

## Local Checks

```bash
cd worker
npm ci
npm run typecheck
npm run lint
npm run test:run
npx wrangler deploy --dry-run
```

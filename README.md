<div id="banner" align="center">
  <a href="https://hackertok.github.io" target="_blank" rel="noopener">
    <picture>
      <source media="(prefers-color-scheme: light)" srcset="public/icons/og-image-light.svg" />
      <img src="public/icons/og-image.svg" alt="HackerTok" />
    </picture>
  </a>
</div>

<br/>

<div align="center">
  <h2>An open-source, blazingly fast, progressive Hacker News client.</h2>
  <p>
    <a href="https://github.com/hackertok/hackertok.github.io/actions/workflows/ci.yml"><img src="https://github.com/hackertok/hackertok.github.io/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
    <a href="https://scorecard.dev/viewer/?uri=github.com/hackertok/hackertok.github.io"><img src="https://api.scorecard.dev/projects/github.com/hackertok/hackertok.github.io/badge" alt="OpenSSF Scorecard"></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-AGPL--3.0--only-blue?labelColor=333" alt="License: AGPL-3.0-only"></a>
    <a href="https://hackertok.github.io"><img src="https://img.shields.io/badge/-hackertok.github.io-f36303?labelColor=333&logo=data:image/svg%2bxml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAxNiAxNiIgZmlsbD0id2hpdGUiPjxwYXRoIGQ9Ik01IDJhLjc1Ljc1IDAgMCAwIDAgMS41aDYuNDRMMi43MiAxMi4yMmEuNzUuNzUgMCAxIDAgMS4wNiAxLjA2TDEyLjUgNC41NlYxMWEuNzUuNzUgMCAwIDAgMS41IDBWMi43NUEuNzUuNzUgMCAwIDAgMTMuMjUgMkg1eiIvPjwvc3ZnPg==" alt="HackerTok"></a>
  </p>
</div>

<br/>

## ✨ Features

| Feature                       | Description                                                    |
|-------------------------------|----------------------------------------------------------------|
| 🎨 **Modern and Adaptive UI** | Responds to your screen size, theme, and system preferences    |
| ⚡ **Blazingly Fast**          | Multi-layer caching and predictive prefetching                 |
| 🔒 **Secure and Private**     | No ads, no tracking, secure by default                         |
| ♾️ **Infinite Feed**          | Swipe or scroll endlessly — no job posts, no hiring threads    |
| 📲 **Installable PWA**        | Add to home screen for a native app experience                 |
| 🔔 **1,000+ Point Alerts**    | Optional native OS push notifications for standout HN stories  |
| ♿ **Accessible**              | WCAG-tested with keyboard navigation and screen reader support |

## 🚀 Deployment

The production site is published to GitHub Pages at [hackertok.github.io](https://hackertok.github.io).

Deployments are release-driven rather than branch-driven. This keeps production tied to explicit versioned releases.

### Optional 1,000+ Point Push Alerts (Cloudflare Worker)

Native OS push notifications are powered by an isolated Cloudflare Worker in [`worker/`](worker/) using D1, Cron Triggers (`*/15 * * * *`), Cloudflare Queues, and W3C Declarative Web Push (`"web_push": 8030`) with a stateless Service Worker fallback in `public/sw.js`. When `VITE_PUSH_API_URL` and `VITE_VAPID_PUBLIC_KEY` are unset, the PWA hides the Notifications toggle cleanly with zero runtime overhead.

One-time provisioning checklist:

1. **Create the D1 database** and paste the generated `database_id` into `worker/wrangler.toml`:
   ```bash
   cd worker && npx wrangler d1 create hackertok-push
   ```
2. **Create the delivery Queue**:
   ```bash
   npx wrangler queues create hackertok-push-delivery
   ```
3. **Generate an EC P-256 VAPID keypair** (JWK private key + 65-byte uncompressed base64url public key) and store the private JWK as a Worker secret:
   ```bash
   npx wrangler secret put VAPID_PRIVATE_KEY
   ```
   (A single P-256 JWK JSON object with `kty`, `crv`, `x`, `y`, `d` is accepted; e.g. from `npx @pushforge/builder vapid` or Web Crypto `crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])`.)
4. **Configure GitHub Repository Variables** for `.github/workflows/deploy.yml`:
   - `VITE_PUSH_API_URL` — your deployed Worker `https://...` origin (also appended to the build-time CSP `connect-src`)
   - `VITE_VAPID_PUBLIC_KEY` — the base64url 65-byte uncompressed public key
5. **Configure the `cloudflare-worker` GitHub Environment** for `.github/workflows/deploy-worker.yml`:
   - Secret `CLOUDFLARE_API_TOKEN` (Workers Scripts Edit, D1 Edit, Queues Edit)
   - Secret `CLOUDFLARE_ACCOUNT_ID`
6. *(Optional)* Uncomment `[[ratelimits]]` in `worker/wrangler.toml` to enable Cloudflare Workers native edge rate limiting on `POST /subscribe`.

## 🔐 Security

This project follows a defense-in-depth model with strong governance, tightly controlled maintainer access, automated
dependency updates, security scanning, and modern open-source security best practices.

Please report security vulnerabilities privately
through [GitHub Security Advisories](https://github.com/hackertok/hackertok.github.io/security/advisories/new), not
public issues. The full disclosure process is documented in [SECURITY.md](SECURITY.md).

## 🛠️ Tech Stack

HackerTok is built with React, TypeScript, and Vite, styled with Tailwind CSS and Radix UI, and tested and automated
with Vitest, Playwright, and GitHub Actions.

## 🤝 Contributing

Contributions are welcome, especially bug fixes and focused improvements to performance, accessibility, mobile
ergonomics, and reading flow.

For the full contribution workflow and review expectations, see [CONTRIBUTING.md](CONTRIBUTING.md).

## 📜 License

This project is licensed under the [GNU Affero General Public License v3.0](LICENSE) (AGPL-3.0-only).

You are free to use, modify, and distribute this software under the terms of the AGPL-3.0. If you run a modified version
of this software as a network service, you must make the complete source code available to users of that service.

---

<div align="center">

**[⬆ Back to Top](#banner)**

Made with ❤️ for the HN community

</div>

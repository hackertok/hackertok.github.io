# Security Policy

## Supported Versions

| Version | Supported          |
|---------|--------------------|
| Latest  | :white_check_mark: |

Only the latest released deployment of HackerTok receives security updates. Older releases are not maintained.

## Reporting a Vulnerability

**Please do not report security vulnerabilities through public GitHub issues.**

Instead, please report them using [GitHub Security Advisories](https://github.com/hackertok/hackertok.github.io/security/advisories/new).

You should receive an initial response within 72 hours. If the issue is confirmed, a fix will be released as soon as possible depending on complexity.

### What to Include

- Description of the vulnerability
- Steps to reproduce
- Potential impact
- Suggested fix (if any)

## Security Measures

This project employs the following security practices:

- All GitHub Actions are pinned to full-length commit SHAs
- Automated dependency updates via Dependabot (daily)
- Dependency review on all pull requests
- CodeQL static analysis on pushes and pull requests to `main`, plus weekly scheduled scans
- OpenSSF Scorecard monitoring
- HTML sanitization via DOMPurify
- A strict Content-Security-Policy delivered via `<meta http-equiv>`; inline scripts are allowed by SHA-256 hash rather than `'unsafe-inline'`, and `connect-src` is limited to the Hacker News APIs (plus the single validated `https://` push Worker origin when `VITE_PUSH_API_URL` is set at build time)

### Push Notification Security & Privacy

Optional 1,000+ point story alerts (`worker/`) are designed to minimize stored state and attack surface:

- **Zero PII / zero accounts:** D1 stores only the browser-issued push `endpoint` URL and Web Push encryption keys (`p256dh`, `auth`). No emails, usernames, cookies, user-agents, or IP addresses are stored.
- **Standard encrypted push:** Payloads use W3C Declarative Web Push (`"web_push": 8030`) encrypted with RFC 8291 (`aes128gcm`) and signed with RFC 8292 VAPID (`ES256`, single EC P-256 JWK secret `VAPID_PRIVATE_KEY`).
- **SSRF & abuse hardening:** Request bodies are stream-capped to 2 KB. `POST /subscribe` restricts push endpoints to known browser push service hosts over `https://` (rejecting IP literals, custom ports, credentials, and HTTP redirects via `redirect: 'manual'`), verifies each new endpoint with a real welcome push before persisting, enforces a bounded subscription cap (`MAX_SUBSCRIPTIONS`), and requires matching `auth` proof on `DELETE /unsubscribe`.
- **Same-origin deep links:** Service Worker `notificationclick` navigation validates same-origin URLs before focusing or opening a window, falling back to the app root on cross-origin input.

### Accepted GitHub Pages constraints

GitHub Pages serves static files and cannot set HTTP response headers, which limits a few defenses to what a `<meta>` CSP can express:

- No clickjacking protection. `frame-ancestors` is ignored when a CSP is delivered via `<meta>`, and `X-Frame-Options` cannot be sent, so the site can be embedded in a frame.
- No CSP violation reporting. `report-to`/`report-uri` require a response header and a collection endpoint, neither of which is available; the build instead fails if any executable inline script in the built HTML lacks a CSP hash, and the e2e suite asserts the deployed policy is violation-free.

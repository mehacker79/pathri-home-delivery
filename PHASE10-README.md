# Pathri Home Delivery — Phase 10 deployment notes

## Files
- `index.html` — complete single-page application.
- `manifest.webmanifest` — install metadata.
- `sw.js` — same-origin application-shell service worker.
- `icon.svg` — app icon.

The manifest and service worker are separate deployment files because browsers require a same-origin service-worker script URL; a Blob service worker is not a reliable substitute.

## Deployment
1. Upload all four files to the same directory on the web host, keeping the filenames unchanged.
2. Serve the site over HTTPS. `localhost` is acceptable for local development.
3. Open the site once while online so the service worker can install and cache the app shell.
4. On supported browsers, use the Install app button or browser menu. On iOS, open in Safari → Share → Add to Home Screen.
5. Test updates by reloading after deployment. The service worker cache name is `pathri-home-delivery-shell-v10`.

## Readiness and limitations
- The application remains a LocalStorage, single-browser demo. Role switching is development-only and is not authentication or authorization.
- Orders, products, riders, payment references and tracking records do not synchronize between phones. `PathriSyncAdapter` is an explicit unconfigured integration contract, not a live sync implementation.
- UPI intent/QR is a payment handoff only. A transaction reference is not proof of payment; manual verification remains necessary. No payment gateway is integrated.
- Live rider GPS requires HTTPS and explicit browser permission, and is foreground/browser-session dependent. No background tracking is provided.
- Leaflet/OpenStreetMap tiles, QR CDN, WhatsApp and UPI require network access. Third-party CDN assets and map tiles are not cached by this service worker.
- The service worker caches the same-origin app shell and supports navigation fallback. It does not make all remote features fully offline.
- Checkout details are saved as local drafts on this device. A matching-cart draft is restored when returning to checkout; drafts are not uploaded or automatically synchronized.
- Sample products, prices and partner shops are illustrative/unverified. Confirm real stock, prices and partner permissions before launch.
- No GST registration or GSTIN is claimed.

## Production requirements before public launch
1. Add a trusted backend (for example Firebase) with server-side validation and database rules.
2. Implement real user authentication and role-based authorization; never rely on a client-side role selector.
3. Move order totals, stock checks, rider assignment and payment status decisions to trusted server code.
4. Integrate a compliant payment gateway or verified payment provider webhooks.
5. Implement authenticated real-time rider/customer synchronization and retention/privacy controls.
6. Review privacy policy, consent, data retention, abuse controls, backups and operational support.
7. Confirm OpenStreetMap tile usage policy and select an appropriate tile provider for expected production traffic.

## Validation performed for this delivery
- Inline JavaScript syntax check with Node.js: passed.
- Service worker JavaScript syntax check with Node.js: passed.
- Manifest JSON parse: passed.
- Static feature-presence checks for Phases 1–9, tracking, PWA registration, offline status, draft storage and diagnostics: passed.
- Full interactive browser/end-to-end testing was not completed in this environment. Use the in-app `PathriDiagnostics.run()` helper and the manual checklist in the final response before production use.

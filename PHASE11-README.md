# Pathri Home Delivery — Phase 11 notes

Deploy exactly like Phase 10 (all four files in one folder, HTTPS). The service-worker cache is now `pathri-home-delivery-shell-v11`, so returning users get the update on next load.

## What changed
- **Fixed:** the customer *Orders* page crashed (typo `customerOrderVisibleByFilter`). It now loads.
- **Mobile:** 7-item bottom nav with short labels and a cart-count badge, bottom-sheet modals, 16px inputs (no iOS zoom), toasts above the nav, safe-area padding, scroll-to-top on page change. Checked for horizontal overflow at 320 / 360 / 414 / 768 px on every customer, rider and admin page.
- **Product images:** every product gets a packaging-style picture automatically. Real photos win when present:
  - Admin → Products → Add/Edit → *Upload or take photo* (resized to ~640 px and stored on the device), or paste a photo link.
  - Or hard-code photos for the shipped products in `PRODUCT_PHOTOS` (top of the Phase 11 block in `index.html`): `{'demo-product-001':'https://…/rice.jpg'}`. If a link fails to load, the automatic picture is shown.
- **Customer Profile (new):** personal details + photo, delivery address (pre-fills checkout, remembered after first order), appearance (Auto/Light/Dark + 4 accent colours), language (English / हिन्दी / मराठी), notification preferences, Help & support, FAQs, Privacy Policy, Terms & Conditions, Refund & Cancellation, Delivery Policy, About/Install, Data & storage (download, delete profile, erase all).
- **Admin → Settings:** new *Customer support contact* panel (phone, WhatsApp, email, hours) that powers Help & support and the policies.
- Small text fixes: "1 item" plurals, readable statuses (Pending verification), removed leftover "Phase 5" developer text.

## Before public launch — please confirm
1. Add real support contact details in Admin → Settings.
2. Policies are sensible defaults written for this app's actual behaviour (local storage, manual UPI verification, ₹20 / ₹25 / ₹10 fees, 25% advance). Have the owner/lawyer confirm refund timing (5–7 working days), the cancel-before-pickup rule and the governing-law line.
3. Notification toggles are preferences only; no push/SMS/WhatsApp alerts are sent without a backend.
4. Language coverage: shopping, cart, checkout, orders, tracking and profile screens. Admin/rider panels, product names, FAQs and legal documents stay in English.
5. Everything else from the Phase 10 limitations still applies (single-browser LocalStorage demo, no real authentication, no payment gateway).

## Update: 15 km delivery, Hinglish, hero, real product photos
- **Distance charges (up to 15 km):** checkout has a new *Delivery distance* step (Pathri town / 3–5 km / 5–10 km / 10–15 km). The charge is added to the bill, stored on the order (`fees.distance`) and shown on receipts. **The default amounts (₹0 / ₹30 / ₹60 / ₹100) are placeholders — set your real rates in Admin → Settings → Delivery distance charges.** Delivery Policy, Terms and FAQ read these rates automatically.
- **Hinglish** added to Profile → Language (English / Hinglish / हिन्दी / मराठी).
- **Hero:** calmer background, scooter no longer overlaps text on phones, dark-mode colours fixed.
- **Real product photos — three ways:**
  1. *Bulk:* Admin → Products → **Add photos in bulk**. Select many photos at once; name each file after the product (`rice.jpg`, `sugar.jpg`, `blue-ball-pen.jpg`). Names are matched automatically and unmatched files are listed. Photos are resized small (≈70 KB max), but browser storage is limited (~5 MB), so for the whole catalogue prefer option 2.
  2. *Photo folder (best for the full catalogue):* create `images/products/` next to `index.html`, put one photo per product named as in `PHOTO-FILENAMES.txt`, then set `const PHOTO_FOLDER='./images/products/';` in `index.html` (search for `PHOTO_FOLDER`). Missing photos fall back to the automatic picture.
  3. *Single:* Admin → Products → Edit → Upload or take photo.

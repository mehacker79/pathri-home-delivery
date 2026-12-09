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

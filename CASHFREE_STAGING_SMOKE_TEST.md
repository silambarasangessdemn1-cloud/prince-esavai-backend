# Cashfree Sandbox Staging Smoke Test Runbook

> **Preconditions:**
> - Isolated staging backend deployed (`CASHFREE_ENV=sandbox`, sandbox `CASHFREE_APP_ID` & `CASHFREE_SECRET_KEY`, `TEST_MONGO_URI` / staging replica-set DB).
> - Frontend pointing `VITE_API_URL` to the staging backend URL.
> - Cashfree **Sandbox** Merchant Dashboard webhook URL configured to `https://<staging-backend>/api/wallet/webhook` (API version `2023-08-01`).

---

## Part A: `WalletModal` Smoke Test (Normal Return Verification)

1. Sign in to the staging frontend as a test user and note initial `walletBalance`.
2. Click the Wallet Balance pill in the header to open `WalletModal`.
3. Enter `₹100` and click **Add Money via Cashfree**.
4. Confirm in browser Network tab:
   - `POST /api/wallet/topup/create-order` returns `201` with `checkoutMode: "sandbox"` and `paymentSessionId`.
   - Cashfree Sandbox Checkout modal opens (`sdk.cashfree.com/js/v3/cashfree.js`).
5. Complete payment using Cashfree sandbox test UPI / netbanking success.
6. Confirm `POST /api/wallet/topup/verify` returns `200`, balance increases by `₹100.00`, and one `CREDIT` (`SUCCESS`) row appears in `WalletPassbookView`.

---

## Part B: `WalletCheckoutModal` Smoke Test (Webhook-Only Credit, `/topup/verify` Blocked)

1. Open Chrome DevTools → **Network** tab → **Request blocking** → add pattern:
   `**/api/wallet/topup/verify`
2. Initiate any service application (e.g., Ration Service) with insufficient wallet balance so `WalletCheckoutModal` opens.
3. Note initial `User.walletBalance` and `orderId` returned by `POST /api/wallet/topup/create-order`.
4. Click **Add Money via Cashfree**, complete the Cashfree sandbox payment, and observe `POST /api/wallet/topup/verify` is **blocked** in DevTools.
5. Wait ~5–15 seconds for Cashfree's signed webhook to reach `POST /api/wallet/webhook` on staging.
6. Refresh the wallet balance in the header (or inspect staging MongoDB) and record:
   - **Webhook HTTP response:** (expected `200 { status: "OK", alreadyCredited: false }`)
   - **`CashfreeOrder`:** `orderStatus === "PAID"`, `walletCredited === true`, `webhookReceived === true`
   - **`User.walletBalance`:** increased by exact `orderAmount`
   - **`WalletTransaction` count for `cashfreeOrderId`:** `1` (`type: "CREDIT"`, `status: "SUCCESS"`)
7. Remove the `/topup/verify` block in DevTools before further testing.

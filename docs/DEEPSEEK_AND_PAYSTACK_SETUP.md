# HuntGrid — DeepSeek AI & Paystack ZAR Configuration Guide

This guide explains how to configure the optional server-side **DeepSeek Platform AI** provider, **Paystack ZAR Subscriptions & Employer Promotions**, **Admin RBAC**, and **Supabase Migration 004** without exposing any secrets to the browser or repository.

> **Security Rule:** Never commit `.env` files, API keys, or webhook secrets. Configure all credentials via your server environment or hosting secrets manager (`.env.example` contains placeholders only).

---

## 1. DeepSeek AI Provider Setup (Backend Only)

HuntGrid routes all platform-funded AI requests through a provider-independent backend layer (`server/ai/provider.mjs` + `server/ai/service.mjs`). The browser never receives `DEEPSEEK_API_KEY`.

Set the following server environment variables:

```bash
DEEPSEEK_API_KEY=<your-deepseek-secret-key>
DEEPSEEK_BASE_URL=https://api.deepseek.com/v1
DEEPSEEK_MODEL=deepseek-chat
DEEPSEEK_LIGHTWEIGHT_MODEL=deepseek-chat
DEEPSEEK_COMPLEX_MODEL=deepseek-chat
DEEPSEEK_TIMEOUT_MS=25000
```

### Verification after configuring
1. Start the backend (`npm run dev:server`).
2. Check `GET /api/health` → confirm `platformAi.configured === true` and `platformAi.enabled === true`.
3. Sign in as a test user and send a request to `POST /api/ai/chat` and `POST /api/ai/search`.
4. Confirm in the Admin Control Centre (`GET /api/admin/analytics`) that real `input_tokens`, `output_tokens`, and estimated ZAR spend increment accurately.

### Safety Controls
- **Emergency AI Kill Switch:** Toggle `aiEnabled: false` via `PUT /api/admin/ai-settings` or the Admin Control Centre UI to pause platform AI instantly while keeping manual job search 100% online.
- **Spend Caps:** Configure `dailySpendCapZar` and `monthlySpendCapZar` via `PUT /api/admin/ai-settings`.
- **BYOK Separation:** User-supplied browser BYOK keys (Gemini/OpenAI/OpenRouter) remain independent from platform DeepSeek quotas.

---

## 2. Paystack Billing & Webhooks Setup (ZAR, Backend Only)

HuntGrid activates subscriptions and employer promotions **exclusively after verified server-side Paystack webhook confirmation** (HMAC-SHA512 signature + idempotent event storage).

### Sandbox / Test Mode First
1. In the Paystack Dashboard (Test Mode), create two ZAR monthly plans if using recurring plan codes:
   - **HuntGrid Plus:** `R44.99/month` (`4499` cents)
   - **HuntGrid Student:** `R29.99/month` (`2999` cents)
2. Set the backend environment variables:

```bash
PAYSTACK_SECRET_KEY=sk_test_...
PAYSTACK_PUBLIC_KEY=pk_test_...
PAYSTACK_WEBHOOK_SECRET=sk_test_...   # Or dedicated webhook secret
PAYSTACK_PLAN_PLUS_CODE=PLN_...       # Optional Paystack recurring plan code
PAYSTACK_PLAN_STUDENT_CODE=PLN_...    # Optional Paystack recurring plan code
PAYSTACK_CALLBACK_URL=https://your-domain.co.za/?view=pricing
```

3. Configure your Paystack webhook URL to point to:
   - `POST https://<your-api-host>/api/billing/webhook/paystack`
   - Events handled idempotently: `charge.success`, `charge.failed`, `invoice.payment_failed`, `subscription.disable`, `subscription.not_renew`, `refund.processed`.

### Switching to Production
Replace `sk_test_...` / `pk_test_...` with live keys ONLY after verifying:
- `NODE_ENV=production`
- `HUNTGRID_VAULT_SECRET` (`>= 32` characters)
- `HUNTGRID_ALLOWED_ORIGINS` strictly allowlisted
- Sandbox webhook delivery, cancellation, renewal failure grace period, and refund tests pass.

---

## 3. Administrator RBAC & Supabase Migration 004

### Bootstrapping an Admin Account
Set `HUNTGRID_ADMIN_EMAILS=owner@yourdomain.co.za` on the server. Accounts matching this comma-separated allowlist receive the server-side `admin` role in `user_roles` on registration/login. Users can never self-assign `admin` or alter their own subscription plan.

### Applying Supabase PostgreSQL Migration 004
Apply `supabase/migrations/004_platform_monetization_ai.sql` to your Supabase project via the Supabase SQL Editor or CLI (`supabase db push`). It creates:
- All monetization, quota, AI telemetry, student verification, employer, partnership, payment, webhook, and audit tables with strict Row Level Security (`(select auth.uid())` + `huntgrid_private.is_admin()`).
- Foreign key indexes across all relations.
- Private `huntgrid-student-docs` storage bucket (5 MB PDF/JPG/PNG limit, owner + admin read only).

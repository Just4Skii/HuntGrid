# HuntGrid

**Global Opportunity & Career Intelligence Platform** — 100% free, zero-paywall job, internship, bursary, and freelance discovery with client-side Multi-CV matching, live public job board integrations, an optional zero-dependency Node 24 backend (`server/`), Daily Hunt morning briefings, and optional multi-provider BYOK AI assistance.

---

## Core Guarantees

- **Finding Employment Is Free — Zero Paywalls on Job Discovery:** Browsing jobs, manual search, filters, all 7 countries (`ZA`, `GB`, `US`, `CA`, `DE`, `AU`, `NL`), remote eligibility scopes, Daily Hunt briefings, Multi-CV Studio, Application Intelligence packs, and CSV/JSON exports remain 100% unlocked with or without a subscription.
- **Optional ZAR AI Subscriptions & Server-Enforced Daily Allowances (`Africa/Johannesburg`):**
  - **Free Plan (`R0/month`):** Unlimited manual job discovery + 10 daily AI career assistant messages (300/30d) + 5 daily AI job searches (150/30d).
  - **HuntGrid Student (`R29.99/month`, verified students only):** 20 daily AI messages (600/30d) + 10 daily AI searches (300/30d).
  - **HuntGrid Plus (`R44.99/month`):** 30 daily AI messages (900/30d) + 15 daily AI searches (450/30d).
  - Chat and AI search quotas are independent, reset at midnight SAST, never roll over, use atomic server-side reservation/commit/release so parallel requests cannot bypass limits, and never charge for failed requests.
- **Provider-Independent Server AI (DeepSeek) + Separate Browser BYOK:** Platform AI routes through `server/ai/` (`AIProvider`, `DeepSeekProvider`, `ModelRouter`, `UsageMeteringService`, `PromptBuilder`, `StructuredOutputValidator`) with backend-only keys, global kill switch, and ZAR spend caps. Browser-only BYOK (**Google Gemini**, **OpenAI**, **OpenRouter**) remains completely separate and unaffected by platform daily quotas.
- **Employer Monetization, Student Verification, Partnerships & Admin Control Centre:** Separate Employer Portal (independent company verification, single & bulk CSV posting with duplicate/quota/admin checks, Paystack-verified Featured & Urgent promotions clearly labelled `Sponsored`/`Urgent Recruitment`, consent-scoped applicants), POPIA-compliant private Student Verification, transparent Referral Partners, and an RBAC-protected Admin Control Centre tracking gross revenue vs refunds, AI spend, payment fees, and operating costs.
- **Privacy & Compliance First (POPIA / GDPR):** Zero hardcoded personal data in source code. Platform AI requests send only minimized prompts to DeepSeek (third-party processing applies when using Platform AI; full CVs and private student verification documents are never sent to DeepSeek). See [`docs/DEEPSEEK_AND_PAYSTACK_SETUP.md`](./docs/DEEPSEEK_AND_PAYSTACK_SETUP.md) for backend provider setup and `supabase/migrations/004_platform_monetization_ai.sql` for cloud PostgreSQL RLS.
- **Honest Source Access:** Integrates verified browser-direct CORS-open APIs (`Remotive`, `Arbeitnow`, `Jobicy`, `Hacker News Who is hiring?`, `Remote OK`, `Ashby`, `SmartRecruiters`), proxies 14 allowlisted non-CORS/RSS/ATS feeds via `server/proxy.mjs` with a 20-minute SQLite cache & staggered retries, and rejects prohibited platforms (`LinkedIn`, `Indeed`, `Facebook`, `PNet`, `CareerJunction`, `Careers24`) with HTTP 403—providing compliant outbound search links and manual URL import instead.
- **Human-in-the-Loop:** Generates evidence-tiered Application Intelligence (`Confirmed for vacancy`, `Confirmed for employer`, `Reported / Inferred`, `Unknown`) and editable cover notes, then opens the direct application URL. HuntGrid **never** auto-submits applications.

---

## Documentation

- [`docs/HUNTGRID_CURRENT_STATE.md`](./docs/HUNTGRID_CURRENT_STATE.md) — Phase 0 codebase audit & gap inventory
- [`docs/HUNTGRID_PRODUCT_REQUIREMENTS.md`](./docs/HUNTGRID_PRODUCT_REQUIREMENTS.md) — 5 core systems & NO PAYWALL mandate
- [`docs/HUNTGRID_SWARM_ARCHITECTURE.md`](./docs/HUNTGRID_SWARM_ARCHITECTURE.md) — Central Orchestrator, specialist agents (including Agent 01 Source Intelligence Scout), Daily Hunt 10-stage pipeline, BYOK routing
- [`docs/HUNTGRID_DATA_ACCESS_POLICY.md`](./docs/HUNTGRID_DATA_ACCESS_POLICY.md) — Platform ToS review, Schema.org `JobPosting` alignment, POPIA & GDPR policy
- [`docs/HUNTGRID_PRODUCTION_SECURITY.md`](./docs/HUNTGRID_PRODUCTION_SECURITY.md) — Deployment env vars, auth & RLS policies, AES-256-GCM vault, caching/retry rules, and cloud provisioning guide
- [`docs/HUNTGRID_SOURCE_COVERAGE.md`](./docs/HUNTGRID_SOURCE_COVERAGE.md) — Live, server-proxied, credentialed, directory, and restricted source coverage matrix
- [`docs/HUNTGRID_DISCOVERED_SOURCES_REPORT.md`](./docs/HUNTGRID_DISCOVERED_SOURCES_REPORT.md) — Rounds 1–2 long-tail source discovery & live HTTP verification report
- [`docs/HUNTGRID_ROUND3_SOURCE_DISCOVERY.md`](./docs/HUNTGRID_ROUND3_SOURCE_DISCOVERY.md) — Round-3 source discovery & payload content verification report
- [`docs/HUNTGRID_QA_PLAN.md`](./docs/HUNTGRID_QA_PLAN.md) — 10 test scenarios, 320px–1440px responsive matrix, and WCAG 2.2 AA checklist
- [`docs/HUNTGRID_FINAL_VALIDATION_REPORT.md`](./docs/HUNTGRID_FINAL_VALIDATION_REPORT.md) — Final integration, 26-endpoint live Daily Hunt, 5-profile synthetic E2E, security & Wilderness UI validation report

---

## Development Scripts & Environment

```bash
npm install        # Install dependencies
npm run dev        # Start local Vite dev server (proxies /api -> 127.0.0.1:8787)
npm run dev:server # Start zero-dependency Node 24 backend (SQLite + Vault + Auth + Scheduler + Proxy)
npm run lint       # Run oxlint checks
npm test           # Run Vitest unit & component tests
npm run build      # TypeScript check (tsc -b) + Vite production build
```

Production deployments of `server/index.mjs` require `NODE_ENV=production`, `HUNTGRID_VAULT_SECRET` (`>= 32` chars), and `HUNTGRID_ALLOWED_ORIGINS` (comma-separated origin allowlist). See [`docs/HUNTGRID_PRODUCTION_SECURITY.md`](./docs/HUNTGRID_PRODUCTION_SECURITY.md) for full details including optional Supabase Auth & PostgreSQL RLS setup.

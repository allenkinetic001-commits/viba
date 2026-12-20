# viba

Fintech app front end (`index.html`) + a small backend (`server/`) that connects it to the
[Nomba API](https://github.com/NombaOSS/openapi).

## What works

| In the app            | Nomba endpoint(s) used                                              |
| --------------------- | ------------------------------------------------------------------- |
| Balance               | `GET /v1/accounts/balance`                                          |
| To Bank (0 fee)       | `GET /v1/transfers/banks`, `POST /v1/transfers/bank/lookup`, `POST /v2/transfers/bank` |
| Airtime               | `POST /v2/bill/topup`                                               |
| Data                  | `GET /v1/bill/data-plan/{telco}`, `POST /v2/bill/data`              |
| Electricity           | discos, `GET /v2/bill/electricity/lookup`, `POST /v2/bill/electricity` |
| Betting               | providers, `GET /v1/bill/betting/lookup`, `POST /v2/bill/betting`   |
| Add Money             | `POST /v1/checkout/order` (opens Nomba's hosted checkout)           |
| Transaction History   | `GET /v1/transactions/accounts`                                     |

Savings, Loan, Insurance, Cards, Refer & Earn and "To Viba" have no Nomba equivalent and are unchanged.

## Run it

```bash
cd server
cp .env.example .env     # add your Nomba sandbox credentials
npm install
npm start                # http://localhost:3000 (also serves index.html)
```

In `index.html` change the line `<meta name="viba-api" content="demo">`:

- `demo` – fake data, nothing real happens (default)
- `same-origin` – the page and API are served by `server/` (as above)
- `https://your-api.example.com` – API hosted elsewhere (add the page's origin to `ALLOWED_ORIGIN`)

Start in the **sandbox**. Only switch `NOMBA_ENV=production` after the points below.

## Before real money

This is a working integration, **not** a finished banking backend:

1. **There is no user login.** Everything runs against ONE Nomba account, so anyone who can reach
   the API can spend from it. Add authentication (and a per-user wallet / sub-account model)
   before going live. Do not put this on the public internet in production as is.
2. Never commit `.env`. If a secret leaks, rotate it in the Nomba dashboard.
3. Transfers can come back `PENDING`. Check Transaction History before retrying; the app reuses
   one reference per attempt so a double tap cannot charge twice.
4. Add Nomba webhook handling to confirm Add Money payments server-side.
5. Per-transaction cap is `MAX_AMOUNT`; add daily limits and fraud checks as you grow.

# SparePool

A stock market for **Pog Pools**. Log in with Formbar, buy and sell shares of pools,
watch the price charts, and climb the leaderboard.

## Run it

Needs Node.js 18 or newer.

```bash
npm install
cp .env.example .env   # then edit .env
npm start
```

Open http://localhost:3000.

To test without a Formbar server, run `npm run dev` and go to http://localhost:3000/login?dev
to log in as any ID and permission level.

## Logging in with Formbar (formbeta / RC branch)

SparePool uses the Formbar Passport flow from the Formbar.js RC wiki:

1. `/login` sends you to `FORMBAR_CLIENT_URL/oauth?redirectURL=APP_URL/login`
2. You log in on Formbar
3. Formbar sends you back to `/login?token=<JWT>`
4. SparePool checks the token with `GET FORMBAR_API_URL/api/v1/user/me` (`Authorization: Bearer <JWT>`)
   and reads your `id`, `displayName` and `permissions` (or role).

Set `APP_URL` to the address people use to reach SparePool, or the redirect back will fail.

## Admins

You are an admin if your Formbar ID is in `ADMIN_IDS` (default `90`) or your Formbar
permission level is teacher (4) or higher. Admins can also make other users admins.

The admin panel (`/admin`) can:
- open/close the market, set volatility and price impact
- create pools, set prices, delist/relist pools
- set a user's cash, give or take shares, make admin, ban
- see all trades

## How prices move

- Buying raises the price by `impact × shares` (default 0.2% per share, max 15% per trade); selling lowers it the same way.
- Every 30 seconds each pool takes a small random step (`volatility`, default ±1%) while the market is open.

## Files

- `server.js` - Express server, Formbar login, market and admin API
- `db.js` - JSON file storage (`data/db.json`)
- `public/` - the HTML pages (market, stock, portfolio, leaderboard, admin), `style.css`, `app.js` (helpers + charts)

## Not done yet

- Cash is SparePool money, not real digipogs. Formbar RC uses Exchanges
  (`POST /api/v1/exchanges`, needs the user's PIN) for moving digipogs; that could be used
  later for deposits/withdrawals.

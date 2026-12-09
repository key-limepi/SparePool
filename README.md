# SparePool

A stock market for real **Formbar Pog Pools**, traded with real **digipogs**.
Pool owners put their pools on the market, and everyone else buys and sells shares.
Shareholders get a cut every time a pool pays out.

Built for Formbar's **formbeta (RC branch)** API.

## How it works

- Every Formbar pool has 100 **shares**. Shares are items in your Formbar inventory.
- SparePool has its own Formbar account (the **broker**). It holds shares that are for sale and digipogs for buying shares back.
- **Listing a pool ("giving it up"):** the owner picks how many shares to give SparePool and sets a starting price.
  The first time each of those shares sells, the owner earns the digipogs. They can send the earnings to their Formbar account at any time.
- **Buying:** SparePool makes a Formbar trade that gives you the shares and takes your digipogs.
- **Selling:** SparePool makes a Formbar trade that takes your shares and gives you digipogs.
- **Every trade waits until you accept it with your Formbar PIN**, either on SparePool or on Formbar.
  Formbar swaps the shares and digipogs at the same moment, so nobody can get cheated halfway. Trades nobody accepts are canceled after 10 minutes.
- **Prices:** every share bought raises the price by 1%, and every share sold lowers it by 1%. Admins can change this.
  A trade fills at the price after it moves, so buying and selling straight back always loses a little.
- **Tax:** Formbar keeps 10% of all digipogs that move. SparePool shows what you get after tax.

## Setup

Needs Node.js 18 or newer.

1. Make a normal Formbar account for SparePool on formbeta. Set its PIN, and get its user ID and API key.
2. Copy the settings file and fill it in:

```bash
cp .env.example .env
```

   Set `SPAREPOOL_FORMBAR_ID`, `SPAREPOOL_API_KEY`, `SPAREPOOL_PIN`, `APP_URL` and `SESSION_SECRET`.
3. Install and run:

```bash
npm install
```
```bash
npm start
```

4. To let people sell shares back, send some digipogs to SparePool's Formbar account.

### Adding pools

- **Owners list their own pools** on the **List a pool** page. It reads your pools from Formbar and makes a trade that hands the shares to SparePool.
- **Admins can add a pool by hand** in the admin panel, using the pool's share item ID. Use this if the shares are already in SparePool's inventory.

## Admins

You are an admin if your Formbar ID is in `ADMIN_IDS` (default `90`) or your Formbar permission level is teacher (4) or higher.
The admin panel shows the broker account and lets you:
- open/close the market and change price settings
- add pools, set prices, delist pools, and pay listers
- cancel trades
- make admins and ban users

## Testing without Formbar

`mock-formbar.js` is a pretend Formbar server that copies the parts of the RC API SparePool uses.
It has a teacher (ID 90, PIN 1234) who owns two pools, students 5 (PIN 1111) and 6 (PIN 2222),
and a broker account (ID 1000, key `mock-key`, PIN 4321).

```bash
npm run mock
```
```bash
FORMBAR_CLIENT_URL=http://localhost:4200 FORMBAR_API_URL=http://localhost:4200 SPAREPOOL_FORMBAR_ID=1000 SPAREPOOL_API_KEY=mock-key SPAREPOOL_PIN=4321 npm start
```

You can also see every trade and balance at http://localhost:4200/exchanges.

## Formbar API used (RC branch, `/api/v1`)

| What | Call | Auth |
|---|---|---|
| Log in | browser to `CLIENT/oauth?redirectURL=...`, comes back with `?token=` | - |
| Who is this | `GET /user/me` | user's token |
| Digipog balance | `GET /user/{id}` -> `digipogs` | broker API key |
| Inventory (shares) | `GET /user/{id}/inventory` | broker API key |
| User's pools | `GET /user/{id}/pools` -> `shareItem` | user's token |
| Make a trade | `POST /exchanges` | broker API key + PIN |
| Check / cancel trade | `GET /exchanges/{id}`, `POST /exchanges/{id}/cancel` | broker API key |
| Accept trade | `POST /exchanges/{id}/accept` | user's token + PIN |

## Things to check on real formbeta

These come from reading the RC source, but haven't been tried against formbeta yet:
- Formbar may not let a login token from `/oauth` accept trades or list pools. If so, people accept trades on Formbar itself,
  and admins add pools by hand.
- If Formbar won't make a listing trade that offers nothing, set `LIST_BONUS=1` so SparePool offers 1 digipog.
- `FORMBAR_API_URL` may need to be a different host from the website (the wiki also mentions `formbarapi.yorktechapps.com`).

## Files

- `server.js` - website, login, market, listing and admin
- `formbar.js` - Formbar API client
- `db.js` - SparePool's records in `data/db.json` (prices, trades, listings). Digipogs and shares always live in Formbar.
- `mock-formbar.js` - pretend Formbar for testing
- `public/` - the HTML pages, `style.css`, `app.js` (helpers and charts)

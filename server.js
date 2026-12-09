// SparePool - a stock market for Pog Pools.
// Run with: npm install && npm start
require('dotenv').config();
const path = require('path');
const express = require('express');
const session = require('express-session');
const jwt = require('jsonwebtoken');
const db = require('./db');

const PORT = Number(process.env.PORT) || 3000;
// Formbar now has two parts: the client (website, Formbar.ts-client) and the API server (Formbar.js).
const FORMBAR_CLIENT_URL = (process.env.FORMBAR_CLIENT_URL || 'https://formbeta.yorktechapps.com').replace(/\/$/, '');
const FORMBAR_API_URL = (process.env.FORMBAR_API_URL || FORMBAR_CLIENT_URL).replace(/\/$/, '');
const APP_URL = (process.env.APP_URL || `http://localhost:${PORT}`).replace(/\/$/, '');
const FORMBAR_PUBLIC_KEY = (process.env.FORMBAR_PUBLIC_KEY || '').replace(/\\n/g, '\n').trim();
const ADMIN_IDS = (process.env.ADMIN_IDS || '90').split(',').map(s => s.trim()).filter(Boolean);
const TEACHER_PERMS = Number(process.env.TEACHER_PERMS) || 4;
const STARTING_CASH = Number(process.env.STARTING_CASH) || 1000;
const DEV_LOGIN = process.env.DEV_LOGIN === 'true';
const TICK_MS = 30 * 1000; // how often prices drift on their own

const app = express();
app.use(express.json());
app.use(session({
    secret: process.env.SESSION_SECRET || 'change-me',
    resave: false,
    saveUninitialized: false,
    cookie: { httpOnly: true, sameSite: 'lax' }
}));

// ---------- helpers ----------
const round2 = n => Math.round(n * 100) / 100;

function isAdminUser(id, perms) {
    return ADMIN_IDS.includes(String(id)) || Number(perms) >= TEACHER_PERMS;
}

function currentUser(req) {
    if (!req.session.userId) return null;
    return db.data.users[req.session.userId] || null;
}

function requireLogin(req, res, next) {
    const user = currentUser(req);
    if (!user) return res.status(401).json({ error: 'Not logged in' });
    if (user.banned) return res.status(403).json({ error: 'You are banned from SparePool' });
    req.user = user;
    next();
}

function requireAdmin(req, res, next) {
    requireLogin(req, res, () => {
        if (!req.user.isAdmin) return res.status(403).json({ error: 'Admins only' });
        next();
    });
}

// Creates or updates the user record after a login.
function loginUser(req, { id, name, perms }) {
    id = String(id);
    let user = db.data.users[id];
    if (!user) {
        user = db.data.users[id] = {
            id, name, perms, cash: STARTING_CASH, holdings: {}, banned: false,
            isAdmin: false, joined: Date.now()
        };
    }
    user.name = name;
    user.perms = perms;
    // Teachers and ADMIN_IDS are always admins; admins can also promote others by hand.
    if (isAdminUser(id, perms)) user.isAdmin = true;
    db.save();
    req.session.userId = id;
}

function netWorth(user) {
    let total = user.cash;
    for (const [ticker, h] of Object.entries(user.holdings)) {
        const pool = db.data.pools[ticker];
        if (pool) total += pool.price * h.shares;
    }
    return round2(total);
}

function publicPool(pool, withHistory) {
    const hist = pool.history;
    const dayAgo = Date.now() - 24 * 60 * 60 * 1000;
    const open = (hist.find(p => p.t >= dayAgo) || hist[0] || { p: pool.price }).p;
    const out = {
        ticker: pool.ticker, name: pool.name, description: pool.description,
        price: pool.price, change: round2(pool.price - open),
        changePct: open ? round2((pool.price - open) / open * 100) : 0,
        sharesOut: pool.sharesOut, volume: pool.volume, delisted: !!pool.delisted
    };
    out.history = withHistory ? hist : hist.slice(-40);
    return out;
}

function addHistory(pool) {
    pool.history.push({ t: Date.now(), p: pool.price });
    if (pool.history.length > 1000) pool.history.splice(0, pool.history.length - 1000);
}

// ---------- auth (Formbar Passport / OAuth) ----------
// Flow (from the Formbar.js RC branch wiki, "Formbar Passport (Oauth Login)" - this is what formbeta runs):
// 1. Send the browser to FORMBAR_CLIENT_URL/oauth?redirectURL=<APP_URL>/login
// 2. The user logs in on Formbar
// 3. Formbar sends them back to <APP_URL>/login?token=<JWT>
// 4. We check the token by calling FORMBAR_API_URL/api/v1/user/me with "Authorization: Bearer <JWT>"
async function fetchFormbarUser(token) {
    for (const route of ['/api/v1/user/me', '/api/user/me']) {
        try {
            const r = await fetch(FORMBAR_API_URL + route, { headers: { Authorization: `Bearer ${token}` } });
            if (r.status === 404) continue;
            if (!r.ok) throw new Error(`Formbar said ${r.status}`);
            const body = await r.json();
            return body && body.data ? body.data : body;
        } catch (e) {
            if (route === '/api/user/me') throw e;
        }
    }
    throw new Error('Could not reach Formbar');
}

// Formbar RC (formbeta) is role-based but still returns numeric "permissions" for old apps.
// Use the number when there is one, otherwise work it out from role names.
function permsFromFormbar(data) {
    const n = Number(data.permissions ?? data.perms);
    if (Number.isFinite(n)) return n;
    const roles = [data.role, data.globalRole, ...(Array.isArray(data.roles) ? data.roles : [])]
        .filter(Boolean).map(r => String(typeof r === 'object' ? (r.name || r.role) : r).toLowerCase());
    if (roles.some(r => r.includes('manager') || r.includes('admin'))) return 5;
    if (roles.some(r => r.includes('teacher'))) return 4;
    if (roles.some(r => r.includes('mod'))) return 3;
    if (roles.some(r => r.includes('guest'))) return 1;
    if (roles.some(r => r.includes('ban'))) return 0;
    return 2;
}

app.get('/login', async (req, res) => {
    if (req.query.token) {
        const token = String(req.query.token);
        let data;
        try {
            data = await fetchFormbarUser(token);
        } catch (e) {
            // Fall back to the token's own contents. Only trusted if we can verify its signature.
            try {
                data = FORMBAR_PUBLIC_KEY
                    ? jwt.verify(token, FORMBAR_PUBLIC_KEY, { algorithms: ['RS256'] })
                    : (process.env.TRUST_UNVERIFIED_TOKENS === 'true' ? jwt.decode(token) : null);
            } catch (e2) { data = null; }
            if (!data) return res.status(401).send('Formbar login failed: ' + e.message + '. <a href="/">Back</a>');
        }
        if (!data || data.id === undefined) return res.status(401).send('Formbar login failed: bad token. <a href="/">Back</a>');
        req.session.formbarToken = token;
        loginUser(req, {
            id: data.id,
            name: data.displayName || data.username || data.email || `User ${data.id}`,
            perms: permsFromFormbar(data)
        });
        return res.redirect('/');
    }
    if (DEV_LOGIN && req.query.dev !== undefined) {
        return res.sendFile(path.join(__dirname, 'public', 'devlogin.html'));
    }
    res.redirect(`${FORMBAR_CLIENT_URL}/oauth?redirectURL=${encodeURIComponent(APP_URL + '/login')}`);
});

// Fake login for testing without a Formbar server (only when DEV_LOGIN=true)
app.post('/api/devlogin', (req, res) => {
    if (!DEV_LOGIN) return res.status(404).json({ error: 'Not found' });
    const { id, name, perms } = req.body || {};
    if (!/^\d{1,10}$/.test(String(id)) || !name) return res.status(400).json({ error: 'A number ID and a name are required' });
    loginUser(req, { id, name: String(name).slice(0, 40), perms: Number(perms) || 2 });
    res.json({ ok: true });
});

app.get('/logout', (req, res) => req.session.destroy(() => res.redirect('/')));

app.get('/api/config', (req, res) => res.json({ devLogin: DEV_LOGIN, formbarUrl: FORMBAR_CLIENT_URL }));

app.get('/api/me', (req, res) => {
    const user = currentUser(req);
    if (!user) return res.json({ loggedIn: false });
    res.json({
        loggedIn: true, id: user.id, name: user.name, isAdmin: user.isAdmin, banned: user.banned,
        cash: user.cash, netWorth: netWorth(user)
    });
});

// ---------- market ----------
app.get('/api/market', (req, res) => {
    const pools = Object.values(db.data.pools).filter(p => !p.delisted).map(p => publicPool(p, false));
    res.json({ open: db.data.settings.marketOpen, pools });
});

app.get('/api/pools/:ticker', (req, res) => {
    const pool = db.data.pools[String(req.params.ticker).toUpperCase()];
    if (!pool) return res.status(404).json({ error: 'No such pool' });
    const user = currentUser(req);
    const out = publicPool(pool, true);
    out.recentTrades = db.data.trades.filter(t => t.ticker === pool.ticker).slice(-15).reverse();
    if (user) out.yourShares = (user.holdings[pool.ticker] || { shares: 0 }).shares;
    res.json(out);
});

app.get('/api/portfolio', requireLogin, (req, res) => {
    const u = req.user;
    const holdings = Object.entries(u.holdings).map(([ticker, h]) => {
        const pool = db.data.pools[ticker];
        const price = pool ? pool.price : 0;
        return {
            ticker, name: pool ? pool.name : ticker, shares: h.shares, avgCost: round2(h.cost / h.shares),
            price, value: round2(price * h.shares), gain: round2(price * h.shares - h.cost)
        };
    });
    const trades = db.data.trades.filter(t => t.userId === u.id).slice(-30).reverse();
    res.json({ cash: u.cash, netWorth: netWorth(u), holdings, trades });
});

app.get('/api/leaderboard', (req, res) => {
    const rows = Object.values(db.data.users).filter(u => !u.banned)
        .map(u => ({ name: u.name, netWorth: netWorth(u) }))
        .sort((a, b) => b.netWorth - a.netWorth).slice(0, 25);
    res.json(rows);
});

// Buying pushes the price up a bit, selling pushes it down (simple supply and demand).
function trade(req, res, side) {
    const ticker = String(req.body.ticker || '').toUpperCase();
    const shares = Math.floor(Number(req.body.shares));
    const pool = db.data.pools[ticker];
    const u = req.user;
    if (!db.data.settings.marketOpen && !u.isAdmin) return res.status(400).json({ error: 'The market is closed' });
    if (!pool || pool.delisted) return res.status(404).json({ error: 'No such pool' });
    if (!Number.isFinite(shares) || shares < 1 || shares > 100000) return res.status(400).json({ error: 'Enter a whole number of shares' });

    const price = pool.price;
    const total = round2(price * shares);
    const holding = u.holdings[ticker] || { shares: 0, cost: 0 };

    if (side === 'buy') {
        if (u.cash < total) return res.status(400).json({ error: `Not enough cash. You need ${total.toFixed(2)}` });
        u.cash = round2(u.cash - total);
        holding.shares += shares;
        holding.cost = round2(holding.cost + total);
        u.holdings[ticker] = holding;
        pool.sharesOut += shares;
    } else {
        if (holding.shares < shares) return res.status(400).json({ error: `You only own ${holding.shares} shares` });
        const avg = holding.cost / holding.shares;
        holding.shares -= shares;
        holding.cost = round2(holding.cost - avg * shares);
        u.cash = round2(u.cash + total);
        if (holding.shares === 0) delete u.holdings[ticker];
        pool.sharesOut = Math.max(0, pool.sharesOut - shares);
    }

    const impact = Math.min(0.15, shares * (db.data.settings.impact || 0.002));
    pool.price = round2(Math.max(0.01, side === 'buy' ? price * (1 + impact) : price * (1 - impact)));
    pool.volume += shares;
    addHistory(pool);

    const record = { id: db.data.trades.length + 1, t: Date.now(), userId: u.id, user: u.name, ticker, side, shares, price, total };
    db.data.trades.push(record);
    if (db.data.trades.length > 5000) db.data.trades.splice(0, db.data.trades.length - 5000);
    db.save();
    res.json({ ok: true, trade: record, cash: u.cash, newPrice: pool.price });
}
app.post('/api/buy', requireLogin, (req, res) => trade(req, res, 'buy'));
app.post('/api/sell', requireLogin, (req, res) => trade(req, res, 'sell'));

// ---------- admin ----------
app.get('/api/admin/overview', requireAdmin, (req, res) => {
    res.json({
        settings: db.data.settings,
        users: Object.values(db.data.users).map(u => ({
            id: u.id, name: u.name, perms: u.perms, cash: u.cash, netWorth: netWorth(u),
            isAdmin: u.isAdmin, banned: u.banned, holdings: u.holdings
        })),
        pools: Object.values(db.data.pools).map(p => publicPool(p, false)),
        trades: db.data.trades.slice(-50).reverse()
    });
});

app.post('/api/admin/settings', requireAdmin, (req, res) => {
    const s = db.data.settings;
    if (typeof req.body.marketOpen === 'boolean') s.marketOpen = req.body.marketOpen;
    if (req.body.volatility !== undefined) s.volatility = Math.min(0.2, Math.max(0, Number(req.body.volatility) || 0));
    if (req.body.impact !== undefined) s.impact = Math.min(0.05, Math.max(0, Number(req.body.impact) || 0));
    db.save();
    res.json({ ok: true, settings: s });
});

app.post('/api/admin/pools', requireAdmin, (req, res) => {
    const ticker = String(req.body.ticker || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
    const name = String(req.body.name || '').trim().slice(0, 60);
    const price = round2(Number(req.body.price));
    if (!ticker || !name || !(price > 0)) return res.status(400).json({ error: 'Ticker, name and a price above 0 are required' });
    if (db.data.pools[ticker]) return res.status(400).json({ error: 'That ticker already exists' });
    const pool = db.data.pools[ticker] = {
        ticker, name, description: String(req.body.description || '').slice(0, 300),
        price, sharesOut: 0, volume: 0, history: [], delisted: false
    };
    addHistory(pool);
    db.save();
    res.json({ ok: true });
});

app.put('/api/admin/pools/:ticker', requireAdmin, (req, res) => {
    const pool = db.data.pools[String(req.params.ticker).toUpperCase()];
    if (!pool) return res.status(404).json({ error: 'No such pool' });
    if (req.body.name) pool.name = String(req.body.name).slice(0, 60);
    if (req.body.description !== undefined) pool.description = String(req.body.description).slice(0, 300);
    if (typeof req.body.delisted === 'boolean') pool.delisted = req.body.delisted;
    if (req.body.price !== undefined) {
        const p = round2(Number(req.body.price));
        if (!(p > 0)) return res.status(400).json({ error: 'Price must be above 0' });
        pool.price = p;
        addHistory(pool);
    }
    db.save();
    res.json({ ok: true });
});

app.post('/api/admin/users/:id', requireAdmin, (req, res) => {
    const u = db.data.users[req.params.id];
    if (!u) return res.status(404).json({ error: 'No such user' });
    if (req.body.cash !== undefined) {
        const c = round2(Number(req.body.cash));
        if (!(c >= 0)) return res.status(400).json({ error: 'Cash must be 0 or more' });
        u.cash = c;
    }
    if (typeof req.body.banned === 'boolean') {
        if (u.id === req.user.id) return res.status(400).json({ error: "You can't ban yourself" });
        u.banned = req.body.banned;
    }
    if (typeof req.body.isAdmin === 'boolean') {
        if (!req.body.isAdmin && isAdminUser(u.id, u.perms)) return res.status(400).json({ error: 'Teachers and built-in admins are always admins' });
        u.isAdmin = req.body.isAdmin;
    }
    if (req.body.grant) {
        const ticker = String(req.body.grant.ticker || '').toUpperCase();
        const shares = Math.floor(Number(req.body.grant.shares));
        const pool = db.data.pools[ticker];
        if (!pool || !Number.isFinite(shares) || shares === 0) return res.status(400).json({ error: 'Bad grant' });
        const h = u.holdings[ticker] || { shares: 0, cost: 0 };
        if (h.shares + shares < 0) return res.status(400).json({ error: 'User does not have that many shares' });
        // Granted shares count as costing 0; removed shares lower cost proportionally.
        if (shares < 0 && h.shares) h.cost = round2(h.cost * (h.shares + shares) / h.shares);
        h.shares += shares;
        pool.sharesOut = Math.max(0, pool.sharesOut + shares);
        if (h.shares === 0) delete u.holdings[ticker]; else u.holdings[ticker] = h;
    }
    db.save();
    res.json({ ok: true });
});

// ---------- price drift ----------
// Every tick, each listed pool takes a small random step so the charts move.
setInterval(() => {
    const vol = db.data.settings.volatility;
    for (const pool of Object.values(db.data.pools)) {
        if (pool.delisted || !db.data.settings.marketOpen) continue;
        const step = (Math.random() * 2 - 1) * vol;
        pool.price = round2(Math.max(0.01, pool.price * (1 + step)));
        addHistory(pool);
    }
    db.save();
}, TICK_MS);

app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'] }));

app.listen(PORT, () => {
    console.log(`SparePool running at ${APP_URL}`);
    console.log(`Logging in with Formbar at ${FORMBAR_CLIENT_URL} (API: ${FORMBAR_API_URL})${DEV_LOGIN ? ' (dev login ON at /login?dev)' : ''}`);
});

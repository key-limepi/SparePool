// SparePool - a stock market for real Formbar Pog Pools, paid in real digipogs.
//
// How it works:
// - SparePool has its own Formbar account (the "broker"), set up in .env with an API key and PIN.
// - A pool owner "lists" a pool by giving some of its shares (Formbar inventory items) to the broker.
// - Buying shares = a Formbar trade: the broker offers N share items, the buyer pays digipogs.
// - Selling shares = a Formbar trade: the broker offers digipogs, the seller gives N share items.
// - Each trade waits in Formbar until the user accepts it with their PIN, so shares and digipogs
//   always swap at the same moment. SparePool watches the trade and updates prices when it completes.
// - When the broker sells a listed pool's first shares, the money is owed to whoever listed the pool.
require('dotenv').config();
const path = require('path');
const express = require('express');
const session = require('express-session');
const jwt = require('jsonwebtoken');
const db = require('./db');
const formbar = require('./formbar');

const PORT = Number(process.env.PORT) || 3000;
const FORMBAR_CLIENT_URL = (process.env.FORMBAR_CLIENT_URL || 'https://formbeta.yorktechapps.com').replace(/\/$/, '');
const FORMBAR_PUBLIC_KEY = (process.env.FORMBAR_PUBLIC_KEY || '').replace(/\\n/g, '\n').trim();
const APP_URL = (process.env.APP_URL || `http://localhost:${PORT}`).replace(/\/$/, '');
const ADMIN_IDS = (process.env.ADMIN_IDS || '90').split(',').map(s => s.trim()).filter(Boolean);
const TEACHER_PERMS = Number(process.env.TEACHER_PERMS) || 4;
const LIST_BONUS = Math.max(0, Math.floor(Number(process.env.LIST_BONUS) || 0));
const TAX = 0.1; // Formbar keeps 10% of every digipog transfer
const POLL_MS = 10 * 1000;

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
const afterTax = n => (n > 0 ? Math.max(1, Math.floor(n * (1 - TAX))) : 0);
const S = () => db.data.settings;

class UserError extends Error { constructor(msg, status = 400) { super(msg); this.status = status; } }
// Wraps async routes so errors turn into { error } JSON.
const h = fn => (req, res) => Promise.resolve(fn(req, res)).catch(e => {
    const status = e.status && e.status < 600 ? e.status : 500;
    if (status >= 500) console.error(e);
    res.status(status).json({ error: e.message || 'Something went wrong' });
});

function isAdminUser(id, perms) {
    return ADMIN_IDS.includes(String(id)) || Number(perms) >= TEACHER_PERMS;
}
function currentUser(req) {
    return req.session.userId ? db.data.users[req.session.userId] || null : null;
}
function requireLogin(req, res, next) {
    const user = currentUser(req);
    if (!user) return res.status(401).json({ error: 'Not logged in' });
    if (user.banned) return res.status(403).json({ error: 'You are banned from SparePool' });
    req.user = user;
    next();
}
function requireAdmin(req, res, next) {
    requireLogin(req, res, () => (req.user.isAdmin ? next() : res.status(403).json({ error: 'Admins only' })));
}
function requireBroker() {
    if (!formbar.configured()) throw new UserError('SparePool is not connected to its Formbar account yet. An admin needs to set SPAREPOOL_FORMBAR_ID, SPAREPOOL_API_KEY and SPAREPOOL_PIN.', 503);
}

// Short caches so pages don't hammer Formbar.
const cache = new Map();
async function cached(key, ms, fn) {
    const hit = cache.get(key);
    if (hit && Date.now() - hit.t < ms) return hit.v;
    const v = await fn();
    cache.set(key, { t: Date.now(), v });
    return v;
}
const forget = (...keys) => keys.forEach(k => cache.delete(k));
const userPogs = id => cached('pogs:' + id, 10000, async () => Number((await formbar.getUser(id)).digipogs) || 0);
const userInv = id => cached('inv:' + id, 10000, () => formbar.getInventory(id));

// What the broker has that is not already promised to a pending trade.
async function brokerState() {
    requireBroker();
    const [pogs, inv] = await Promise.all([userPogs(formbar.BOT_ID), userInv(formbar.BOT_ID)]);
    const pending = db.data.orders.filter(o => o.status === 'pending');
    let reservedPogs = 0;
    const reservedShares = {};
    for (const o of pending) {
        if (o.side === 'sell') reservedPogs += o.total;
        if (o.side === 'list') reservedPogs += o.total;
        if (o.side === 'buy') reservedShares[o.shareItem] = (reservedShares[o.shareItem] || 0) + o.shares;
    }
    for (const p of Object.values(db.data.pools)) reservedPogs += p.listerOwed || 0;
    return {
        pogs, inv, reservedPogs,
        freePogs: pogs - reservedPogs,
        freeShares: item => (inv[String(item)] || 0) - (reservedShares[String(item)] || 0)
    };
}

function addHistory(pool) {
    pool.history.push({ t: Date.now(), p: pool.price });
    if (pool.history.length > 2000) pool.history.splice(0, pool.history.length - 2000);
}

// Prices move with every completed trade. Trades fill at the price AFTER their own impact,
// so buying and instantly selling back always loses a little (no free money).
const impactPrice = (price, shares, side) => {
    const f = Math.min(0.5, shares * S().impact);
    return round2(Math.max(0.01, side === 'buy' ? price * (1 + f) : price * (1 - f)));
};
function quote(pool, side, shares) {
    const fill = impactPrice(pool.price, shares, side);
    const total = side === 'buy' ? Math.ceil(fill * shares) : Math.floor(fill * shares);
    return { fill, total, youGet: side === 'buy' ? shares : afterTax(total) };
}

function publicPool(pool, full) {
    const hist = pool.history;
    const dayAgo = Date.now() - 86400000;
    const open = (hist.find(p => p.t >= dayAgo) || hist[0] || { p: pool.price }).p;
    return {
        ticker: pool.ticker, name: pool.name, description: pool.description, poolId: pool.poolId,
        shareItem: pool.shareItem, lister: pool.listerName || null, price: pool.price,
        change: round2(pool.price - open), changePct: open ? round2((pool.price - open) / open * 100) : 0,
        volume: pool.volume, delisted: !!pool.delisted, pending: !!pool.pendingListing,
        history: full ? hist : hist.slice(-40)
    };
}
const tradable = p => p && !p.delisted && !p.pendingListing;

function orderOut(o) {
    return {
        id: o.id, t: o.t, side: o.side, ticker: o.ticker, shares: o.shares, price: o.price, total: o.total,
        status: o.status, exchangeId: o.exchangeId, note: o.note || null, user: o.userName
    };
}

// ---------- auth (Formbar Passport, RC/formbeta) ----------
// 1. /login sends the browser to FORMBAR_CLIENT_URL/oauth?redirectURL=<APP_URL>/login
// 2. Formbar sends the user back to /login?token=<JWT>
// 3. We confirm who they are with GET /api/v1/user/me (Authorization: Bearer <JWT>)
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

app.get('/login', h(async (req, res) => {
    if (!req.query.token) {
        return res.redirect(`${FORMBAR_CLIENT_URL}/oauth?redirectURL=${encodeURIComponent(APP_URL + '/login')}`);
    }
    const token = String(req.query.token);
    let data;
    try {
        data = await formbar.me(token);
    } catch (e) {
        try {
            data = FORMBAR_PUBLIC_KEY ? jwt.verify(token, FORMBAR_PUBLIC_KEY, { algorithms: ['RS256'] }) : null;
        } catch (e2) { data = null; }
        if (!data) return res.status(401).send(`Formbar login failed: ${String(e.message).replace(/</g, '&lt;')}. <a href="/">Back</a>`);
    }
    if (!data || data.id === undefined) return res.status(401).send('Formbar login failed: bad token. <a href="/">Back</a>');
    const id = String(data.id);
    const perms = permsFromFormbar(data);
    const user = db.data.users[id] || (db.data.users[id] = { id, isAdmin: false, banned: false, joined: Date.now() });
    user.name = data.displayName || data.username || `User ${id}`;
    user.perms = perms;
    if (isAdminUser(id, perms)) user.isAdmin = true;
    db.save();
    req.session.userId = id;
    req.session.formbarToken = token;
    res.redirect('/');
}));

app.get('/logout', (req, res) => req.session.destroy(() => res.redirect('/')));

app.get('/api/me', h(async (req, res) => {
    const u = currentUser(req);
    const base = { formbarUrl: FORMBAR_CLIENT_URL, brokerId: formbar.BOT_ID, brokerReady: formbar.configured(), tax: TAX };
    if (!u) return res.json({ ...base, loggedIn: false });
    let digipogs = null;
    try { digipogs = await userPogs(u.id); } catch (e) { /* Formbar unreachable - show page anyway */ }
    res.json({ ...base, loggedIn: true, id: u.id, name: u.name, isAdmin: u.isAdmin, banned: u.banned, digipogs });
}));

// ---------- market ----------
app.get('/api/market', h(async (req, res) => {
    const pools = Object.values(db.data.pools).filter(tradable);
    let broker = null;
    try { broker = await brokerState(); } catch (e) { /* show prices even if Formbar is down */ }
    res.json({
        open: S().marketOpen,
        pools: pools.map(p => ({ ...publicPool(p, false), available: broker ? Math.max(0, broker.freeShares(p.shareItem)) : null }))
    });
}));

app.get('/api/pools/:ticker', h(async (req, res) => {
    const pool = db.data.pools[String(req.params.ticker).toUpperCase()];
    if (!pool) throw new UserError('No such pool', 404);
    const out = publicPool(pool, true);
    out.recentTrades = db.data.orders.filter(o => o.ticker === pool.ticker && o.status === 'completed' && (o.side === 'buy' || o.side === 'sell'))
        .slice(-15).reverse().map(orderOut);
    try { out.available = Math.max(0, (await brokerState()).freeShares(pool.shareItem)); } catch (e) { out.available = null; }
    const u = currentUser(req);
    if (u) { try { out.yourShares = (await userInv(u.id))[String(pool.shareItem)] || 0; } catch (e) { out.yourShares = null; } }
    res.json(out);
}));

app.get('/api/quote', (req, res) => {
    const pool = db.data.pools[String(req.query.ticker || '').toUpperCase()];
    const shares = Math.floor(Number(req.query.shares));
    if (!pool || !(shares > 0)) return res.json({});
    res.json({ buy: quote(pool, 'buy', shares), sell: quote(pool, 'sell', shares) });
});

// Creates a pending Formbar trade for a buy or sell. The user then accepts it with their PIN.
app.post('/api/order', requireLogin, h(async (req, res) => {
    const side = req.body.side;
    const ticker = String(req.body.ticker || '').toUpperCase();
    const shares = Math.floor(Number(req.body.shares));
    const pool = db.data.pools[ticker];
    const u = req.user;
    if (side !== 'buy' && side !== 'sell') throw new UserError('Pick buy or sell');
    if (!S().marketOpen) throw new UserError('The market is closed');
    if (!tradable(pool)) throw new UserError('That pool is not trading', 404);
    if (!(shares >= 1 && shares <= 1000)) throw new UserError('Enter a whole number of shares');
    if (db.data.orders.filter(o => o.userId === u.id && o.status === 'pending').length >= S().maxPending) {
        throw new UserError(`You already have ${S().maxPending} trades waiting. Accept or cancel them first.`);
    }
    const broker = await brokerState();
    const q = quote(pool, side, shares);
    if (q.total < 1) throw new UserError('That trade is worth less than 1 digipog');
    let offer, request;
    if (side === 'buy') {
        const free = Math.max(0, broker.freeShares(pool.shareItem));
        if (free < shares) throw new UserError(`Only ${free} shares are for sale right now`);
        const pogs = await userPogs(u.id);
        if (pogs < q.total) throw new UserError(`You need ${q.total} digipogs but have ${pogs}`);
        offer = { [String(pool.shareItem)]: shares };
        request = { [formbar.DIGIPOGS]: q.total };
    } else {
        const owned = (await userInv(u.id))[String(pool.shareItem)] || 0;
        if (owned < shares) throw new UserError(`You only own ${owned} shares of ${ticker}`);
        if (broker.freePogs < q.total) throw new UserError(`SparePool can only buy back ${Math.max(0, Math.floor(broker.freePogs))} digipogs worth right now`);
        offer = { [formbar.DIGIPOGS]: q.total };
        request = { [String(pool.shareItem)]: shares };
    }
    const order = {
        id: db.data.nextOrderId++, t: Date.now(), userId: u.id, userName: u.name, side, ticker,
        shareItem: String(pool.shareItem), shares, price: q.fill, total: q.total, status: 'pending', exchangeId: null
    };
    order.exchangeId = await formbar.createExchange(u.id, offer, request,
        `SparePool #${order.id}: ${side} ${shares} ${ticker} @ ${q.fill} for ${q.total} digipogs`);
    db.data.orders.push(order);
    db.save();
    forget('inv:' + formbar.BOT_ID, 'pogs:' + formbar.BOT_ID);
    res.json({ ok: true, order: orderOut(order) });
}));

app.get('/api/orders', requireLogin, h(async (req, res) => {
    await pollOrders();
    res.json(db.data.orders.filter(o => o.userId === req.user.id).slice(-40).reverse().map(orderOut));
}));

function ownPending(req) {
    const o = db.data.orders.find(x => x.id === Number(req.params.id));
    if (!o || (o.userId !== req.user.id && !req.user.isAdmin)) throw new UserError('No such trade', 404);
    if (o.status !== 'pending') throw new UserError('That trade is already ' + o.status);
    return o;
}

// Accept from SparePool with the user's own login + PIN. The PIN goes straight to Formbar and is never saved.
app.post('/api/orders/:id/accept', requireLogin, h(async (req, res) => {
    const o = ownPending(req);
    if (o.userId !== req.user.id) throw new UserError('Only the trader can accept');
    const pin = String(req.body.pin || '');
    if (!/^\d{4,6}$/.test(pin)) throw new UserError('Your PIN is 4 to 6 digits');
    try {
        await formbar.acceptExchange(o.exchangeId, req.session.formbarToken, pin);
    } catch (e) {
        if (e.status === 403) throw new UserError(`Formbar won't let SparePool accept for you (${e.message}). Accept trade #${o.exchangeId} on Formbar instead.`);
        throw e;
    }
    await pollOrders(true);
    res.json({ ok: true, order: orderOut(o) });
}));

app.post('/api/orders/:id/cancel', requireLogin, h(async (req, res) => {
    const o = ownPending(req);
    await cancelOrder(o, 'canceled');
    res.json({ ok: true, order: orderOut(o) });
}));

async function cancelOrder(o, status) {
    try { await formbar.cancelExchange(o.exchangeId); } catch (e) {
        // Maybe it was accepted at the same moment - re-check before giving up.
        const ex = await formbar.getExchange(o.exchangeId).catch(() => null);
        if (ex && ex.status === 'completed') return settle(o);
        if (!ex || ex.status === 'pending') throw e;
    }
    o.status = status;
    if (o.side === 'list') cleanupFailedListing(o);
    db.save();
}

// ---------- settling trades ----------
function settle(o) {
    if (o.status === 'completed') return;
    o.status = 'completed';
    o.done = Date.now();
    const pool = db.data.pools[o.ticker];
    forget('inv:' + o.userId, 'pogs:' + o.userId, 'inv:' + formbar.BOT_ID, 'pogs:' + formbar.BOT_ID, 'leaderboard');
    if (!pool) return db.save();
    if (o.side === 'list') {
        pool.pendingListing = false;
        pool.ipoRemaining = (pool.ipoRemaining || 0) + o.shares;
        pool.ipoTotal = (pool.ipoTotal || 0) + o.shares;
        addHistory(pool);
    } else {
        pool.price = o.price;
        pool.volume += o.shares;
        addHistory(pool);
        // The first sales of a listed pool's shares earn digipogs for whoever listed it.
        if (o.side === 'buy' && pool.listerId && pool.ipoRemaining > 0) {
            const k = Math.min(o.shares, pool.ipoRemaining);
            pool.ipoRemaining -= k;
            pool.listerOwed = (pool.listerOwed || 0) + Math.floor(afterTax(o.total) * k / o.shares);
        }
    }
    db.save();
}

function cleanupFailedListing(o) {
    const pool = db.data.pools[o.ticker];
    if (pool && pool.pendingListing && !(pool.ipoTotal > 0)) delete db.data.pools[o.ticker];
}

let polling = false;
async function pollOrders(force) {
    if (polling || !formbar.configured()) return;
    polling = true;
    try {
        const timeout = S().orderTimeoutMin * 60000;
        for (const o of db.data.orders.filter(x => x.status === 'pending')) {
            try {
                const ex = await formbar.getExchange(o.exchangeId);
                const st = String(ex.status || '').toLowerCase();
                if (st === 'completed') settle(o);
                else if (['rejected', 'canceled', 'cancelled', 'failed'].includes(st)) {
                    o.status = st === 'cancelled' ? 'canceled' : st;
                    o.note = ex.failure_reason || ex.failureReason || null;
                    if (o.side === 'list') cleanupFailedListing(o);
                    db.save();
                } else if (Date.now() - o.t > timeout) {
                    await cancelOrder(o, 'expired');
                }
            } catch (e) {
                if (force) console.warn(`Checking trade #${o.id}:`, e.message);
            }
        }
    } finally { polling = false; }
}
setInterval(() => pollOrders().catch(e => console.warn('poll:', e.message)), POLL_MS);

// ---------- portfolio / listing ----------
app.get('/api/portfolio', requireLogin, h(async (req, res) => {
    const u = req.user;
    await pollOrders();
    const [digipogs, inv] = await Promise.all([userPogs(u.id), userInv(u.id)]);
    const holdings = [];
    for (const p of Object.values(db.data.pools)) {
        const shares = inv[String(p.shareItem)] || 0;
        if (!shares) continue;
        holdings.push({
            ticker: p.ticker, name: p.name, shares, price: p.price, value: round2(p.price * shares),
            sellAllFor: quote(p, 'sell', shares).youGet, tradable: tradable(p)
        });
    }
    const listings = Object.values(db.data.pools).filter(p => p.listerId === u.id)
        .map(p => ({ ticker: p.ticker, name: p.name, ipoTotal: p.ipoTotal || 0, ipoRemaining: p.ipoRemaining || 0, owed: p.listerOwed || 0, paid: p.listerPaid || 0, pending: !!p.pendingListing }));
    const value = holdings.reduce((s, x) => s + x.value, 0);
    res.json({ digipogs, holdings, listings, netWorth: round2(digipogs + value) });
}));

// The user's own Formbar pools, so they can pick one to list.
app.get('/api/mypools', requireLogin, h(async (req, res) => {
    let pools;
    try {
        pools = await formbar.getUserPools(req.user.id, req.session.formbarToken);
    } catch (e) {
        throw new UserError(`Couldn't load your pools from Formbar (${e.message}). Try logging out and back in, or ask an admin to add the pool by hand.`, 502);
    }
    const inv = await userInv(req.user.id).catch(() => ({}));
    const listed = new Set(Object.values(db.data.pools).map(p => String(p.shareItem)));
    res.json(pools.map(p => ({
        id: p.id, name: p.name, description: p.description, shareItem: p.shareItem, amount: p.amount,
        yourShares: inv[String(p.shareItem)] || 0, listed: listed.has(String(p.shareItem))
    })));
}));

// "Give up" shares of your pool to the market. Creates a Formbar trade where you hand the shares to SparePool.
app.post('/api/list', requireLogin, h(async (req, res) => {
    requireBroker();
    const u = req.user;
    const poolId = Number(req.body.poolId);
    const shares = Math.floor(Number(req.body.shares));
    const price = round2(Number(req.body.price));
    if (!(shares >= 1)) throw new UserError('Enter how many shares to put on the market');
    const mine = await formbar.getUserPools(u.id, req.session.formbarToken);
    const fp = mine.find(p => Number(p.id) === poolId);
    if (!fp) throw new UserError("That isn't one of your pools");
    const shareItem = String(fp.shareItem);
    const owned = (await userInv(u.id))[shareItem] || 0;
    if (owned < shares) throw new UserError(`You only have ${owned} shares of that pool`);

    let pool = Object.values(db.data.pools).find(p => String(p.shareItem) === shareItem);
    if (pool && pool.listerId !== u.id) throw new UserError('Someone else already listed that pool');
    if (pool && pool.pendingListing) throw new UserError('That listing is still waiting for you to accept it');
    if (!pool) {
        const ticker = String(req.body.ticker || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
        if (ticker.length < 2) throw new UserError('Pick a ticker (2-6 letters or numbers)');
        if (db.data.pools[ticker]) throw new UserError('That ticker is taken');
        if (!(price >= 0.01 && price <= 100000)) throw new UserError('Pick a starting price per share');
        pool = db.data.pools[ticker] = {
            ticker, name: String(fp.name || ticker).slice(0, 60), description: String(fp.description || '').slice(0, 300),
            poolId, shareItem, listerId: u.id, listerName: u.name, price, history: [], volume: 0,
            delisted: false, pendingListing: true, ipoTotal: 0, ipoRemaining: 0, listerOwed: 0, listerPaid: 0
        };
    }
    const order = {
        id: db.data.nextOrderId++, t: Date.now(), userId: u.id, userName: u.name, side: 'list', ticker: pool.ticker,
        shareItem, shares, price: pool.price, total: LIST_BONUS, status: 'pending', exchangeId: null
    };
    try {
        order.exchangeId = await formbar.createExchange(u.id, LIST_BONUS ? { [formbar.DIGIPOGS]: LIST_BONUS } : {},
            { [shareItem]: shares }, `SparePool #${order.id}: list ${shares} shares of ${pool.name} as ${pool.ticker}`);
    } catch (e) {
        if (pool.pendingListing) delete db.data.pools[pool.ticker];
        throw e;
    }
    db.data.orders.push(order);
    db.save();
    res.json({ ok: true, order: orderOut(order) });
}));

async function payLister(pool) {
    const amt = pool.listerOwed || 0;
    if (amt < 1) throw new UserError('Nothing to pay out yet');
    const exId = await formbar.createExchange(pool.listerId, { [formbar.DIGIPOGS]: amt }, {}, `SparePool: earnings from ${pool.ticker} share sales`);
    pool.listerOwed = 0;
    pool.listerPaid = (pool.listerPaid || 0) + amt;
    db.data.orders.push({
        id: db.data.nextOrderId++, t: Date.now(), userId: pool.listerId, userName: pool.listerName, side: 'payout', ticker: pool.ticker,
        shareItem: String(pool.shareItem), shares: 0, price: 0, total: amt, status: 'completed', exchangeId: exId
    });
    forget('pogs:' + pool.listerId, 'pogs:' + formbar.BOT_ID);
    db.save();
    return amt;
}

app.post('/api/listings/:ticker/withdraw', requireLogin, h(async (req, res) => {
    requireBroker();
    const pool = db.data.pools[String(req.params.ticker).toUpperCase()];
    if (!pool || pool.listerId !== req.user.id) throw new UserError('Not your listing', 404);
    const amt = await payLister(pool);
    res.json({ ok: true, amount: amt, youGet: afterTax(amt) });
}));

app.get('/api/leaderboard', h(async (req, res) => {
    const rows = await cached('leaderboard', 60000, async () => {
        const out = [];
        for (const u of Object.values(db.data.users).filter(x => !x.banned).slice(0, 50)) {
            try {
                const [pogs, inv] = await Promise.all([userPogs(u.id), userInv(u.id)]);
                let shares = 0;
                for (const p of Object.values(db.data.pools)) shares += (inv[String(p.shareItem)] || 0) * p.price;
                out.push({ name: u.name, digipogs: pogs, shares: round2(shares), netWorth: round2(pogs + shares) });
            } catch (e) { /* skip users Formbar won't tell us about */ }
        }
        return out.sort((a, b) => b.netWorth - a.netWorth).slice(0, 25);
    });
    res.json(rows);
}));

// ---------- admin ----------
app.get('/api/admin/overview', requireAdmin, h(async (req, res) => {
    let broker = null, brokerError = null;
    try {
        const b = await brokerState();
        broker = { id: formbar.BOT_ID, digipogs: b.pogs, reservedPogs: b.reservedPogs, freePogs: b.freePogs, inventory: b.inv };
    } catch (e) { brokerError = e.message; }
    res.json({
        settings: S(), broker, brokerError, formbarApi: formbar.API_URL,
        users: Object.values(db.data.users).map(u => ({ id: u.id, name: u.name, perms: u.perms, isAdmin: u.isAdmin, banned: u.banned })),
        pools: Object.values(db.data.pools).map(p => ({
            ...publicPool(p, false), history: undefined, listerId: p.listerId || null, ipoTotal: p.ipoTotal || 0,
            ipoRemaining: p.ipoRemaining || 0, owed: p.listerOwed || 0, paid: p.listerPaid || 0,
            held: broker ? broker.inventory[String(p.shareItem)] || 0 : null
        })),
        orders: db.data.orders.slice(-60).reverse().map(orderOut)
    });
}));

app.post('/api/admin/settings', requireAdmin, (req, res) => {
    const s = S();
    if (typeof req.body.marketOpen === 'boolean') s.marketOpen = req.body.marketOpen;
    if (req.body.volatility !== undefined) s.volatility = Math.min(0.1, Math.max(0, Number(req.body.volatility) || 0));
    if (req.body.impact !== undefined) s.impact = Math.min(0.1, Math.max(0, Number(req.body.impact) || 0));
    if (req.body.orderTimeoutMin !== undefined) s.orderTimeoutMin = Math.min(1440, Math.max(1, Number(req.body.orderTimeoutMin) || 10));
    if (req.body.maxPending !== undefined) s.maxPending = Math.min(20, Math.max(1, Math.floor(Number(req.body.maxPending)) || 3));
    db.save();
    res.json({ ok: true, settings: s });
});

// Add a pool by hand (for example, shares already sitting in SparePool's Formbar inventory).
app.post('/api/admin/pools', requireAdmin, h(async (req, res) => {
    const b = req.body;
    const ticker = String(b.ticker || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
    const name = String(b.name || '').trim().slice(0, 60);
    const price = round2(Number(b.price));
    const shareItem = String(b.shareItem || '').trim();
    if (ticker.length < 2 || !name || !(price > 0) || !/^\d+$/.test(shareItem)) throw new UserError('Ticker, name, share item ID and a price above 0 are required');
    if (db.data.pools[ticker]) throw new UserError('That ticker already exists');
    if (Object.values(db.data.pools).some(p => String(p.shareItem) === shareItem)) throw new UserError('That share item is already listed');
    const lister = b.listerId ? db.data.users[String(b.listerId)] : null;
    if (b.listerId && !lister) throw new UserError('That lister has never logged in to SparePool');
    const ipo = Math.max(0, Math.floor(Number(b.ipoShares) || 0));
    const pool = db.data.pools[ticker] = {
        ticker, name, description: String(b.description || '').slice(0, 300), poolId: Number(b.poolId) || null, shareItem,
        listerId: lister ? lister.id : null, listerName: lister ? lister.name : null, price, history: [], volume: 0,
        delisted: false, pendingListing: false, ipoTotal: lister ? ipo : 0, ipoRemaining: lister ? ipo : 0, listerOwed: 0, listerPaid: 0
    };
    addHistory(pool);
    db.save();
    res.json({ ok: true });
}));

app.put('/api/admin/pools/:ticker', requireAdmin, h(async (req, res) => {
    const pool = db.data.pools[String(req.params.ticker).toUpperCase()];
    if (!pool) throw new UserError('No such pool', 404);
    if (req.body.name) pool.name = String(req.body.name).slice(0, 60);
    if (req.body.description !== undefined) pool.description = String(req.body.description).slice(0, 300);
    if (typeof req.body.delisted === 'boolean') pool.delisted = req.body.delisted;
    if (req.body.price !== undefined) {
        const p = round2(Number(req.body.price));
        if (!(p > 0)) throw new UserError('Price must be above 0');
        pool.price = p;
        addHistory(pool);
    }
    db.save();
    res.json({ ok: true });
}));

app.post('/api/admin/pools/:ticker/paylister', requireAdmin, h(async (req, res) => {
    requireBroker();
    const pool = db.data.pools[String(req.params.ticker).toUpperCase()];
    if (!pool || !pool.listerId) throw new UserError('That pool has no lister', 404);
    res.json({ ok: true, amount: await payLister(pool) });
}));

app.post('/api/admin/orders/:id/cancel', requireAdmin, h(async (req, res) => {
    const o = ownPending(req);
    await cancelOrder(o, 'canceled');
    res.json({ ok: true });
}));

app.post('/api/admin/users/:id', requireAdmin, (req, res) => {
    const u = db.data.users[req.params.id];
    if (!u) return res.status(404).json({ error: 'No such user' });
    if (typeof req.body.banned === 'boolean') {
        if (u.id === req.user.id) return res.status(400).json({ error: "You can't ban yourself" });
        u.banned = req.body.banned;
    }
    if (typeof req.body.isAdmin === 'boolean') {
        if (!req.body.isAdmin && isAdminUser(u.id, u.perms)) return res.status(400).json({ error: 'Teachers and built-in admins are always admins' });
        u.isAdmin = req.body.isAdmin;
    }
    db.save();
    res.json({ ok: true });
});

// ---------- optional price drift ----------
// Off by default (volatility 0). When on, listed pools wander a little every 30 seconds.
setInterval(() => {
    const vol = S().volatility;
    if (!vol || !S().marketOpen) return;
    for (const pool of Object.values(db.data.pools).filter(tradable)) {
        pool.price = round2(Math.max(0.01, pool.price * (1 + (Math.random() * 2 - 1) * vol)));
        addHistory(pool);
    }
    db.save();
}, 30000);

app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'] }));

app.listen(PORT, () => {
    console.log(`SparePool running at ${APP_URL}`);
    console.log(`Formbar login: ${FORMBAR_CLIENT_URL}  API: ${formbar.API_URL}`);
    if (!formbar.configured()) console.log('WARNING: SPAREPOOL_FORMBAR_ID / SPAREPOOL_API_KEY / SPAREPOOL_PIN not set - trading is off.');
});

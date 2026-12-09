// A pretend Formbar server for testing SparePool without formbeta.
// It copies the parts of the Formbar.js RC API that SparePool uses:
//   /oauth login redirect, /api/v1/user/me, /api/v1/user/:id, /api/v1/user/:id/pools,
//   /api/v1/user/:id/inventory, /api/v1/exchanges (create/get/accept/reject/cancel).
// Digipog transfers lose 10% like real Formbar. Everything resets when it restarts.
//
// Run: npm run mock   (listens on port 4200)
// Then start SparePool with:
//   FORMBAR_CLIENT_URL=http://localhost:4200 FORMBAR_API_URL=http://localhost:4200 \
//   SPAREPOOL_FORMBAR_ID=1000 SPAREPOOL_API_KEY=mock-key SPAREPOOL_PIN=4321 npm start
const express = require('express');
const jwt = require('jsonwebtoken');

const PORT = Number(process.env.MOCK_PORT) || 4200;
const SECRET = 'mock-formbar-secret';
const app = express();
app.use(express.json());
app.use(express.urlencoded({ extended: false }));

const users = {
    90: { id: 90, displayName: 'Mr Teacher', permissions: 4, digipogs: 500, pin: '1234', apiKey: null },
    5: { id: 5, displayName: 'Sam Student', permissions: 2, digipogs: 300, pin: '1111', apiKey: null },
    6: { id: 6, displayName: 'Alex Student', permissions: 2, digipogs: 300, pin: '2222', apiKey: null },
    1000: { id: 1000, displayName: 'SparePool', permissions: 2, digipogs: 200, pin: '4321', apiKey: 'mock-key' }
};
const items = { 101: { id: 101, name: 'Class Pool Share' }, 102: { id: 102, name: 'Lunch Pool Share' } };
const pools = {
    0: { id: 0, name: 'Formbar Developer Pool', description: 'Tax', amount: 0, shareItem: null },
    1: { id: 1, name: 'Class Pool', description: 'Our class pool', amount: 250, shareItem: 101 },
    2: { id: 2, name: 'Lunch Pool', description: 'Pizza fund', amount: 80, shareItem: 102 }
};
// inventory[userId][itemId] = quantity. Each pool's creator starts with 100 shares.
const inventory = { 90: { 101: 100, 102: 100 } };
const exchanges = [];

const ok = (res, data, status = 200) => res.status(status).json({ success: true, data });
const fail = (res, status, message) => res.status(status).json({ success: false, error: { message } });
const qty = (uid, item) => (inventory[uid] && inventory[uid][item]) || 0;
function addItem(uid, item, n) {
    inventory[uid] = inventory[uid] || {};
    inventory[uid][item] = qty(uid, item) + n;
    if (inventory[uid][item] <= 0) delete inventory[uid][item];
}

function auth(req, res, next) {
    const key = req.headers.api;
    if (key) {
        req.user = Object.values(users).find(u => u.apiKey && u.apiKey === key);
        req.oauth = false;
    } else {
        const m = /^Bearer (.+)$/.exec(req.headers.authorization || '');
        try { req.user = m && users[jwt.verify(m[1], SECRET).id]; req.oauth = true; } catch (e) { req.user = null; }
    }
    if (!req.user) return fail(res, 401, 'Not authenticated');
    next();
}

// ---- login ----
app.get('/oauth', (req, res) => {
    const to = String(req.query.redirectURL || '');
    res.send(`<body style="font-family:'Comic Sans MS',cursive"><h1>Mock Formbar login</h1><p>Pick who to log in as:</p>` +
        Object.values(users).filter(u => !u.apiKey).map(u => {
            const token = jwt.sign({ id: u.id, displayName: u.displayName, permissions: u.permissions, email: `user${u.id}@example.com` }, SECRET);
            return `<p><a id="u${u.id}" href="${to}?token=${token}">${u.displayName} (id ${u.id}, perms ${u.permissions})</a></p>`;
        }).join('') + '<p><a href="/exchanges">Mock exchanges page</a></p></body>');
});

// ---- users ----
const publicUser = u => ({ id: u.id, displayName: u.displayName, permissions: u.permissions, digipogs: u.digipogs, verified: 1 });
app.get('/api/v1/user/me', auth, (req, res) => ok(res, publicUser(req.user)));
app.get('/api/v1/user/:id', auth, (req, res) => {
    const u = users[req.params.id];
    return u ? ok(res, publicUser(u)) : fail(res, 404, 'User not found');
});
app.get('/api/v1/user/:id/pools', auth, (req, res) => {
    if (String(req.user.id) !== req.params.id) return fail(res, 403, 'Forbidden');
    const uid = req.params.id;
    const list = Object.values(pools).filter(p => p.shareItem && qty(uid, p.shareItem) > 0)
        .map(p => ({ id: p.id, name: p.name, description: p.description, shareItem: p.shareItem, amount: p.amount, topShareholders: [], members: [] }));
    ok(res, { pools: list, pagination: { total: list.length, limit: 100, offset: 0, hasMore: false } });
});
app.get('/api/v1/user/:id/inventory', auth, (req, res) => {
    if (req.oauth && String(req.user.id) !== req.params.id) return fail(res, 403, 'OAuth tokens cannot access this resource.');
    const inv = inventory[req.params.id] || {};
    ok(res, Object.entries(inv).map(([item, q], i) => ({ id: i + 1, item_id: Number(item), quantity: q, name: (items[item] || {}).name })));
});

// ---- exchanges ----
function canPay(uid, offer) {
    for (const [item, n] of Object.entries(offer)) {
        if (item === '0' ? users[uid].digipogs < n : qty(uid, item) < n) return false;
    }
    return true;
}
function move(from, to, bag) {
    for (const [item, n] of Object.entries(bag)) {
        if (item === '0') {
            users[from].digipogs -= n;
            const got = Math.max(1, Math.floor(n * 0.9));
            users[to].digipogs += got;
            pools[0].amount += n - got;
        } else {
            addItem(from, item, -n);
            addItem(to, item, n);
        }
    }
}
const clean = bag => Object.fromEntries(Object.entries(bag || {}).map(([k, v]) => [String(k), Math.floor(Number(v))]).filter(([, v]) => v > 0));

app.post('/api/v1/exchanges', auth, (req, res) => {
    const { from, to, reason } = req.body || {};
    if (!from || !to || !from.pin) return fail(res, 400, 'Missing PIN or parties');
    if (String(from.id) !== String(req.user.id)) return fail(res, 403, 'You can only send from yourself');
    if (String(from.pin) !== req.user.pin) return fail(res, 401, 'Invalid PIN');
    if (!users[to.id]) return fail(res, 404, 'Recipient not found');
    const offer = clean(from.offer), request = clean(to.request);
    if (!canPay(from.id, offer)) return fail(res, 403, 'Insufficient resources');
    if (Object.keys(request).length && !canPay(to.id, request)) return fail(res, 403, 'Recipient has insufficient resources');
    const ex = { id: exchanges.length + 1, from: { id: Number(from.id), offer }, to: { id: Number(to.id), request }, reason, status: 'pending', created: Date.now() };
    exchanges.push(ex);
    if (!Object.keys(request).length) {
        move(ex.from.id, ex.to.id, offer);
        ex.status = 'completed';
        return ok(res, { exchangeId: ex.id });
    }
    ok(res, { exchangeId: ex.id }, 201);
});

const findEx = (req, res) => {
    const ex = exchanges[Number(req.params.id) - 1];
    if (!ex) { fail(res, 404, 'Exchange not found'); return null; }
    if (![ex.from.id, ex.to.id].includes(req.user.id)) { fail(res, 403, 'Not a participant'); return null; }
    return ex;
};
app.get('/api/v1/exchanges/:id', auth, (req, res) => { const ex = findEx(req, res); if (ex) ok(res, ex); });

function accept(ex, user, pin) {
    if (ex.status !== 'pending') return [400, 'Exchange is not pending'];
    if (user.id !== ex.to.id) return [403, 'Only the recipient can accept'];
    if (String(pin) !== user.pin) return [401, 'Invalid PIN'];
    if (!canPay(ex.from.id, ex.from.offer) || !canPay(ex.to.id, ex.to.request)) {
        ex.status = 'failed'; ex.failure_reason = 'Insufficient resources';
        return [200, null, { accepted: false, reason: ex.failure_reason }];
    }
    move(ex.from.id, ex.to.id, ex.from.offer);
    move(ex.to.id, ex.from.id, ex.to.request);
    ex.status = 'completed';
    return [200, null, { accepted: true, reason: null }];
}
app.post('/api/v1/exchanges/:id/accept', auth, (req, res) => {
    const ex = findEx(req, res); if (!ex) return;
    const [st, err, data] = accept(ex, req.user, (req.body || {}).pin);
    return err ? fail(res, st, err) : ok(res, data);
});
app.post('/api/v1/exchanges/:id/cancel', auth, (req, res) => {
    const ex = findEx(req, res); if (!ex) return;
    if (ex.from.id !== req.user.id) return fail(res, 403, 'Only the creator can cancel');
    if (String((req.body || {}).pin) !== req.user.pin) return fail(res, 401, 'Invalid PIN');
    if (ex.status !== 'pending') return fail(res, 400, 'Exchange is not pending');
    ex.status = 'canceled'; ex.failure_reason = 'Creator initiated cancel';
    ok(res, {});
});
app.post('/api/v1/exchanges/:id/reject', auth, (req, res) => {
    const ex = findEx(req, res); if (!ex) return;
    if (ex.to.id !== req.user.id) return fail(res, 403, 'Only the recipient can reject');
    if (ex.status !== 'pending') return fail(res, 400, 'Exchange is not pending');
    ex.status = 'rejected'; ex.failure_reason = 'Recipient rejected the exchange';
    ok(res, {});
});

// A plain page standing in for Formbar's own "accept the trade" screen.
app.get('/exchanges', (req, res) => {
    res.send(`<body style="font-family:'Comic Sans MS',cursive"><h1>Mock Formbar exchanges</h1>
    <table border=1 cellpadding=4><tr><th>#</th><th>From</th><th>To</th><th>Offer</th><th>Request</th><th>Status</th><th>Reason</th><th>Accept as recipient</th></tr>` +
    exchanges.slice().reverse().map(e => `<tr><td>${e.id}</td><td>${e.from.id}</td><td>${e.to.id}</td><td>${JSON.stringify(e.from.offer)}</td>
        <td>${JSON.stringify(e.to.request)}</td><td>${e.status}</td><td>${String(e.reason || '').replace(/</g, '&lt;')}</td>
        <td>${e.status === 'pending' ? `<form method=post action="/exchanges/${e.id}/accept">PIN <input name=pin size=6><button>Accept</button></form>` : ''}</td></tr>`).join('') +
    `</table><h2>Balances</h2><pre>${Object.values(users).map(u => `${u.displayName} (${u.id}): ${u.digipogs} digipogs, items ${JSON.stringify(inventory[u.id] || {})}`).join('\n')}
Developer pool (tax): ${pools[0].amount}</pre></body>`);
});
app.post('/exchanges/:id/accept', (req, res) => {
    const ex = exchanges[Number(req.params.id) - 1];
    if (!ex) return res.status(404).send('No such exchange');
    const [, err] = accept(ex, users[ex.to.id], req.body.pin);
    res.send(err ? `Error: ${err} <a href="/exchanges">back</a>` : 'Accepted! <a href="/exchanges">back</a>');
});

app.listen(PORT, () => console.log(`Mock Formbar on http://localhost:${PORT}  (users: 90 teacher pin 1234, 5 student pin 1111, 6 student pin 2222; broker 1000 key mock-key pin 4321)`));

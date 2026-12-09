// Small client for the Formbar.js RC (formbeta) HTTP API.
// Based on the RC branch source: api/v1/controllers (exchange, user, pools).
const API_URL = (process.env.FORMBAR_API_URL || process.env.FORMBAR_CLIENT_URL || 'https://formbeta.yorktechapps.com').replace(/\/$/, '');
const BOT_API_KEY = process.env.SPAREPOOL_API_KEY || '';
const BOT_PIN = process.env.SPAREPOOL_PIN || '';
const BOT_ID = Number(process.env.SPAREPOOL_FORMBAR_ID) || 0;
const DIGIPOGS = '0'; // item id 0 = digipogs

class FormbarError extends Error {
    constructor(message, status) { super(message); this.status = status; }
}

// auth: { token } for a user's login token, or { bot: true } for SparePool's own API key.
async function call(method, path, { token, bot, body } = {}) {
    const headers = { Accept: 'application/json' };
    if (bot) headers.api = BOT_API_KEY;
    else if (token) headers.Authorization = `Bearer ${token}`;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    let r;
    try {
        r = await fetch(API_URL + '/api/v1' + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    } catch (e) {
        throw new FormbarError(`Could not reach Formbar (${e.message})`, 502);
    }
    const json = await r.json().catch(() => ({}));
    if (!r.ok || json.success === false) {
        const err = json.error;
        const msg = (err && (err.message || (typeof err === 'string' ? err : ''))) || json.message || `Formbar returned ${r.status}`;
        throw new FormbarError(msg, r.status);
    }
    return json.data !== undefined ? json.data : json;
}

// Turns whatever the inventory endpoint returns into { itemId: quantity }.
function parseInventory(data) {
    const rows = Array.isArray(data) ? data : (data && (data.inventory || data.items)) || [];
    const out = {};
    for (const row of rows) {
        const id = row.item_id ?? row.itemId ?? (row.item && row.item.id) ?? row.id;
        const qty = Number(row.quantity ?? row.count ?? row.amount ?? 1);
        if (id === undefined) continue;
        out[String(id)] = (out[String(id)] || 0) + qty;
    }
    return out;
}

const formbar = {
    API_URL, BOT_ID, DIGIPOGS, FormbarError,
    configured: () => Boolean(BOT_API_KEY && BOT_PIN && BOT_ID),

    me: token => call('GET', '/user/me', { token }),
    // { id, displayName, permissions, digipogs, ... }
    getUser: id => call('GET', `/user/${id}`, { bot: true }),
    async getInventory(id) { return parseInventory(await call('GET', `/user/${id}/inventory`, { bot: true })); },
    // A user's pools: [{ id, name, description, shareItem, amount, topShareholders, members }]
    async getUserPools(id, token) {
        const data = await call('GET', `/user/${id}/pools?limit=100`, { token });
        return data.pools || data || [];
    },

    // SparePool offers `offer` and asks the user for `request` ({ itemId: qty }).
    // With an empty request this is an instant one-way transfer.
    async createExchange(toUserId, offer, request, reason) {
        const data = await call('POST', '/exchanges', {
            bot: true,
            body: {
                from: { id: BOT_ID, type: 'user', offer, pin: BOT_PIN },
                to: { id: Number(toUserId), type: 'user', request },
                reason: String(reason).slice(0, 200)
            }
        });
        return data.exchangeId ?? data.id ?? null;
    },
    getExchange: id => call('GET', `/exchanges/${id}`, { bot: true }),
    cancelExchange: id => call('POST', `/exchanges/${id}/cancel`, { bot: true, body: { pin: BOT_PIN } }),
    // Done with the user's own login token and PIN (Formbar may refuse this for app tokens).
    acceptExchange: (id, token, pin) => call('POST', `/exchanges/${id}/accept`, { token, body: { pin: String(pin) } })
};

module.exports = formbar;

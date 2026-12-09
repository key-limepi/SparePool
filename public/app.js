// Shared helpers for every SparePool page.
const money = n => (Number(n) || 0).toFixed(2);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const cls = n => (n > 0 ? 'up' : n < 0 ? 'down' : '');
const sign = n => (n > 0 ? '+' : '') + money(n);
let ME = null;

async function api(url, method = 'GET', body) {
    const opts = { method, headers: {} };
    if (body !== undefined) { opts.headers['Content-Type'] = 'application/json'; opts.body = JSON.stringify(body); }
    const r = await fetch(url, opts);
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.error || `Error ${r.status}`);
    return data;
}

function showMsg(el, text, ok) {
    el.textContent = text;
    el.className = 'msg ' + (ok ? 'ok' : 'err');
}

// Draws the header bar and returns the logged-in user (or null).
async function setupHeader() {
    const me = ME = await api('/api/me');
    const old = document.querySelector('header');
    if (old) old.remove();
    const h = document.createElement('header');
    const right = me.loggedIn
        ? `${esc(me.name)} | Digipogs: <b>${me.digipogs === null ? '?' : me.digipogs}</b> | <a href="/logout">Log out</a>`
        : `<a href="/login">Log in with Formbar</a>`;
    h.innerHTML = `<a class="logo" href="/">SparePool</a>
        <nav><a href="/">Market</a><a href="/portfolio">Portfolio</a><a href="/list">List a pool</a><a href="/leaderboard">Leaderboard</a>
        ${me.isAdmin ? '<a href="/admin">Admin</a>' : ''}</nav>
        <span class="me">${right}</span>`;
    document.body.prepend(h);
    if (!me.brokerReady) {
        const warn = document.createElement('div');
        warn.className = 'closed';
        warn.style.margin = '0';
        warn.textContent = 'Trading is off: SparePool is not connected to its Formbar account yet.';
        h.after(warn);
    }
    return me.loggedIn ? me : null;
}

function describeOrder(o) {
    if (o.side === 'buy') return `Buy ${o.shares} ${o.ticker} for ${o.total} digipogs`;
    if (o.side === 'sell') return `Sell ${o.shares} ${o.ticker} for ${o.total} digipogs (you get ${Math.max(1, Math.floor(o.total * 0.9))} after Formbar's 10% tax)`;
    if (o.side === 'list') return `Give ${o.shares} shares of ${o.ticker} to the market`;
    if (o.side === 'payout') return `Earnings from ${o.ticker}: ${o.total} digipogs`;
    return o.side;
}

// Box for trades waiting on the user. A trade must be accepted with the user's Formbar PIN.
function renderPending(el, orders, onChange) {
    const pending = orders.filter(o => o.status === 'pending');
    if (!pending.length) { el.innerHTML = ''; return; }
    el.innerHTML = `<div class="box pending"><h3>Waiting for you to accept</h3>
        <p>Formbar trades need your PIN. Enter it here, or accept the trade on
        <a href="${esc(ME.formbarUrl)}" target="_blank">Formbar</a>. Trades you don't accept are canceled after a few minutes.</p>
        ${pending.map(o => `<p><b>#${o.id}</b> ${esc(describeOrder(o))} <small>(Formbar trade ${esc(o.exchangeId)})</small><br>
            PIN: <input type="password" inputmode="numeric" maxlength="6" size="6" id="pin_${o.id}">
            <button class="buy" data-accept="${o.id}">Accept</button>
            <button data-cancel="${o.id}">Cancel</button></p>`).join('')}
        <div class="msg" id="pendingMsg"></div></div>`;
    const msg = el.querySelector('#pendingMsg');
    el.querySelectorAll('[data-accept]').forEach(b => b.onclick = async () => {
        const id = b.dataset.accept;
        b.disabled = true;
        try {
            const r = await api(`/api/orders/${id}/accept`, 'POST', { pin: document.getElementById('pin_' + id).value });
            showMsg(msg, r.order.status === 'completed' ? 'Done! Trade completed.' : `Trade is ${r.order.status}.`, r.order.status === 'completed');
            setTimeout(onChange, 800);
        } catch (e) { showMsg(msg, e.message, false); b.disabled = false; }
    });
    el.querySelectorAll('[data-cancel]').forEach(b => b.onclick = async () => {
        try { await api(`/api/orders/${b.dataset.cancel}/cancel`, 'POST'); onChange(); }
        catch (e) { showMsg(msg, e.message, false); }
    });
}

function orderRows(orders) {
    return orders.map(o => `<tr><td>${o.id}</td><td>${new Date(o.t).toLocaleString()}</td><td>${esc(o.ticker)}</td>
        <td class="${o.side === 'buy' ? 'up' : o.side === 'sell' ? 'down' : ''}">${o.side.toUpperCase()}</td>
        <td class="num">${o.shares || ''}</td><td class="num">${o.side === 'buy' || o.side === 'sell' ? money(o.price) : ''}</td>
        <td class="num">${o.total}</td><td>${esc(o.status)}${o.note ? ' - ' + esc(o.note) : ''}</td></tr>`).join('');
}
const ORDER_HEAD = '<tr><th>#</th><th>Time</th><th>Ticker</th><th>Type</th><th class="num">Shares</th><th class="num">Price</th><th class="num">Digipogs</th><th>Status</th></tr>';

// Simple line chart on a <canvas>. points = [{t, p}]
function drawChart(canvas, points, opts = {}) {
    const dpr = window.devicePixelRatio || 1;
    const w = canvas.clientWidth, h = canvas.clientHeight || Number(canvas.getAttribute('height')) || 200;
    canvas.width = w * dpr; canvas.height = h * dpr;
    const ctx = canvas.getContext('2d');
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, w, h);
    ctx.font = '12px "Comic Sans MS", "Comic Sans", cursive';
    if (!points || points.length < 2) {
        if (!opts.small) ctx.fillText('Not enough trades yet for a chart', 10, 20);
        return;
    }
    const small = !!opts.small;
    const padL = small ? 2 : 60, padR = small ? 2 : 10, padT = small ? 2 : 10, padB = small ? 2 : 24;
    const prices = points.map(p => p.p);
    let min = Math.min(...prices), max = Math.max(...prices);
    if (min === max) { min -= 1; max += 1; }
    const t0 = points[0].t, t1 = points[points.length - 1].t;
    const x = t => padL + (t - t0) / ((t1 - t0) || 1) * (w - padL - padR);
    const y = p => padT + (1 - (p - min) / (max - min)) * (h - padT - padB);

    if (!small) {
        ctx.strokeStyle = '#ccc'; ctx.fillStyle = '#000'; ctx.lineWidth = 1;
        for (let i = 0; i <= 4; i++) {
            const v = min + (max - min) * i / 4, yy = Math.round(y(v)) + 0.5;
            ctx.beginPath(); ctx.moveTo(padL, yy); ctx.lineTo(w - padR, yy); ctx.stroke();
            ctx.fillText(money(v), 4, yy + 4);
        }
        const fmt = t => { const d = new Date(t); return (d.getMonth() + 1) + '/' + d.getDate() + ' ' + d.getHours() + ':' + String(d.getMinutes()).padStart(2, '0'); };
        ctx.fillText(fmt(t0), padL, h - 6);
        const last = fmt(t1); ctx.fillText(last, w - padR - ctx.measureText(last).width, h - 6);
    }
    ctx.strokeStyle = prices[prices.length - 1] >= prices[0] ? '#007700' : '#cc0000';
    ctx.lineWidth = small ? 1.5 : 2;
    ctx.beginPath();
    // Step line: a price holds until the next trade.
    points.forEach((pt, i) => {
        if (!i) return ctx.moveTo(x(pt.t), y(pt.p));
        ctx.lineTo(x(pt.t), y(points[i - 1].p));
        ctx.lineTo(x(pt.t), y(pt.p));
    });
    ctx.lineTo(w - padR, y(prices[prices.length - 1]));
    ctx.stroke();
}

// Shared helpers for every SparePool page.
const money = n => (Number(n) || 0).toFixed(2);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const cls = n => (n > 0 ? 'up' : n < 0 ? 'down' : '');
const sign = n => (n > 0 ? '+' : '') + money(n);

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
    const me = await api('/api/me');
    const cfg = await api('/api/config');
    const h = document.createElement('header');
    let right;
    if (me.loggedIn) {
        right = `${esc(me.name)} | Cash: <b>${money(me.cash)}</b> | Worth: <b>${money(me.netWorth)}</b> | <a href="/logout">Log out</a>`;
    } else {
        right = `<a href="/login">Log in with Formbar</a>` + (cfg.devLogin ? ` | <a href="/login?dev">Dev login</a>` : '');
    }
    h.innerHTML = `<a class="logo" href="/">SparePool</a>
        <nav><a href="/">Market</a><a href="/portfolio">Portfolio</a><a href="/leaderboard">Leaderboard</a>
        ${me.isAdmin ? '<a href="/admin">Admin</a>' : ''}</nav>
        <span class="me">${right}</span>`;
    document.body.prepend(h);
    return me.loggedIn ? me : null;
}

// Simple line chart on a <canvas>. points = [{t, p}]
function drawChart(canvas, points, opts = {}) {
    const dpr = window.devicePixelRatio || 1;
    const w = canvas.clientWidth, h = canvas.clientHeight || Number(canvas.getAttribute('height')) || 200;
    canvas.width = w * dpr; canvas.height = h * dpr;
    const ctx = canvas.getContext('2d');
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, w, h);
    if (!points || points.length < 2) {
        ctx.font = '14px "Comic Sans MS", cursive'; ctx.fillText('Not enough data yet', 10, 20); return;
    }
    const small = !!opts.small;
    const padL = small ? 2 : 60, padR = small ? 2 : 10, padT = small ? 2 : 10, padB = small ? 2 : 24;
    const prices = points.map(p => p.p);
    let min = Math.min(...prices), max = Math.max(...prices);
    if (min === max) { min -= 1; max += 1; }
    const t0 = points[0].t, t1 = points[points.length - 1].t || t0 + 1;
    const x = t => padL + (t - t0) / ((t1 - t0) || 1) * (w - padL - padR);
    const y = p => padT + (1 - (p - min) / (max - min)) * (h - padT - padB);

    if (!small) {
        ctx.strokeStyle = '#ccc'; ctx.fillStyle = '#000'; ctx.lineWidth = 1;
        ctx.font = '12px "Comic Sans MS", cursive';
        for (let i = 0; i <= 4; i++) {
            const v = min + (max - min) * i / 4, yy = Math.round(y(v)) + 0.5;
            ctx.beginPath(); ctx.moveTo(padL, yy); ctx.lineTo(w - padR, yy); ctx.stroke();
            ctx.fillText(money(v), 4, yy + 4);
        }
        const fmt = t => { const d = new Date(t); return (d.getMonth() + 1) + '/' + d.getDate() + ' ' + d.getHours() + ':' + String(d.getMinutes()).padStart(2, '0'); };
        ctx.fillText(fmt(t0), padL, h - 6);
        const last = fmt(t1); ctx.fillText(last, w - padR - ctx.measureText(last).width, h - 6);
    }
    const up = prices[prices.length - 1] >= prices[0];
    ctx.strokeStyle = up ? '#007700' : '#cc0000';
    ctx.lineWidth = small ? 1.5 : 2;
    ctx.beginPath();
    points.forEach((pt, i) => (i ? ctx.lineTo(x(pt.t), y(pt.p)) : ctx.moveTo(x(pt.t), y(pt.p))));
    ctx.stroke();
}

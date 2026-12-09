// Tiny JSON-file database. Everything lives in data/db.json.
const fs = require('fs');
const path = require('path');

const FILE = path.join(__dirname, 'data', 'db.json');

function seedPool(ticker, name, description, price) {
    // Give new pools some fake past prices so the charts aren't empty on day one.
    const history = [];
    let p = price;
    const now = Date.now();
    for (let i = 60; i > 0; i--) {
        p = Math.max(0.5, p * (1 + (Math.random() * 2 - 1) * 0.03));
        history.push({ t: now - i * 60 * 60 * 1000, p: Math.round(p * 100) / 100 });
    }
    history.push({ t: now, p: price });
    return { ticker, name, description, price, sharesOut: 0, volume: 0, history, delisted: false };
}

function defaults() {
    return {
        settings: { marketOpen: true, volatility: 0.01, impact: 0.002 },
        users: {},
        pools: {
            POG: seedPool('POG', 'Main Pog Pool', 'The class-wide pog pool.', 10),
            SPARE: seedPool('SPARE', 'Spare Change Pool', 'Small pool for leftover pogs.', 4.5),
            MEGA: seedPool('MEGA', 'Mega Pog Pool', 'Big risky pool. Moves a lot.', 25)
        },
        trades: []
    };
}

const db = {
    data: null,
    load() {
        fs.mkdirSync(path.dirname(FILE), { recursive: true });
        if (fs.existsSync(FILE)) {
            this.data = JSON.parse(fs.readFileSync(FILE, 'utf8'));
        } else {
            this.data = defaults();
            this.save();
        }
    },
    save() {
        // Write to a temp file then rename, so a crash can't leave half a file.
        const tmp = FILE + '.tmp';
        fs.writeFileSync(tmp, JSON.stringify(this.data));
        fs.renameSync(tmp, FILE);
    }
};

db.load();
module.exports = db;

// Tiny JSON-file database. Everything lives in data/db.json.
// Digipogs and shares are NOT stored here - they live in Formbar. This only keeps
// SparePool's own records: listed pools, prices/history, trades and users.
const fs = require('fs');
const path = require('path');

const FILE = path.join(__dirname, 'data', 'db.json');

function defaults() {
    return {
        version: 2,
        settings: { marketOpen: true, volatility: 0, impact: 0.01, orderTimeoutMin: 10, maxPending: 3 },
        users: {},
        pools: {},
        orders: [],
        nextOrderId: 1
    };
}

const db = {
    data: null,
    load() {
        fs.mkdirSync(path.dirname(FILE), { recursive: true });
        if (fs.existsSync(FILE)) this.data = JSON.parse(fs.readFileSync(FILE, 'utf8'));
        if (!this.data || this.data.version !== 2) {
            // Old fake-money data from the first version can't be used with real digipogs.
            if (this.data) fs.renameSync(FILE, FILE + '.old');
            this.data = defaults();
            this.save();
        }
        this.data.settings = { ...defaults().settings, ...this.data.settings };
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

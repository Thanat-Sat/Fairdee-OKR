// ---------------------------------------------------------------------------
// Metabase query shim — shared across the Fairdee data pipelines (2026-12-08).
//
// Direct Redshift from outside the VPC was cut off 2026-12-02, permanently.
// With METABASE_URL + METABASE_API_KEY (or METABASE_SESSION for a manual run)
// set, runQueryMetabase() runs the same SQL through Metabase instead:
//   POST /api/dataset/csv   (raw values, up to 1M rows)
//   POST /api/dataset       (fallback when a WAF blocks the csv endpoint;
//                            hard 2,000-row cap — refuses at the cap)
// METABASE_DB_ID defaults to 14 ("Redshift Fairdee CRM"), the database the
// 2026-12-08 API key is scoped to; it carries access_fairdee, mart_fairdee,
// th_datamart, th_datawarehouse and vouch_db.
//
// NOTE: csv values arrive as STRINGS (pg returned typed values). Rows pass
// through opts.numeric — 'auto' coerces plain numeric strings to Number
// (safe-integer guard: long digit runs like ids stay strings) — or a
// per-column list: runQueryMetabase(sql, { numeric: ['premium', 'n'] }).
// Timestamps arrive ISO ('2026-07-01T00:00:00Z'), pg gave '2026-07-01' —
// match on the first 10 chars if the consumer compares dates.
// ---------------------------------------------------------------------------
'use strict';

// Local convenience: manual runs on the Mac need no env setup — when no
// Metabase credentials are in the environment, pull METABASE_* from the
// shared key file ~/Documents/.metabase.env (chmod 600; see the brain note
// "Work General"). CI is untouched: secrets are already in the env there,
// and a missing file is silently ignored.
(function loadCentralEnv() {
    if (process.env.METABASE_API_KEY || process.env.METABASE_SESSION) return;
    try {
        const fs = require('fs');
        const path = require('path');
        const file = process.env.METABASE_ENV_FILE
            || path.join(process.env.HOME || process.env.USERPROFILE || '', 'Documents', '.metabase.env');
        for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
            const t = line.trim();
            if (!t || t.startsWith('#')) continue;
            const i = t.indexOf('=');
            if (i < 1) continue;
            const k = t.slice(0, i).trim();
            if (k.startsWith('METABASE_') && !(k in process.env)) process.env[k] = t.slice(i + 1).trim();
        }
    } catch { /* no central file — fine, env or .env must provide the values */ }
})();

function useMetabase() {
    return !!(process.env.METABASE_URL && (process.env.METABASE_API_KEY || process.env.METABASE_SESSION));
}

function authHeader() {
    if (process.env.METABASE_API_KEY) return { 'x-api-key': process.env.METABASE_API_KEY };
    if (process.env.METABASE_SESSION) return { 'X-Metabase-Session': process.env.METABASE_SESSION };
    throw new Error('missing METABASE_API_KEY (or METABASE_SESSION)');
}

function queryJson(sql) {
    return {
        database: parseInt(process.env.METABASE_DB_ID || '14', 10),
        type: 'native',
        native: { query: sql },
    };
}

/** Quote-aware CSV parse of the whole text (handles newlines inside quotes). */
function parseCsvText(text) {
    const rows = []; let row = [], cur = '', q = false;
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (q) {
            if (ch === '"') {
                if (text[i + 1] === '"') { cur += '"'; i++; }
                else q = false;
            } else cur += ch;
        } else if (ch === '"') q = true;
        else if (ch === ',') { row.push(cur); cur = ''; }
        else if (ch === '\n' || ch === '\r') {
            if (ch === '\r' && text[i + 1] === '\n') i++;
            row.push(cur); cur = '';
            rows.push(row); row = [];
        } else cur += ch;
    }
    if (cur !== '' || row.length) { row.push(cur); rows.push(row); }
    return rows.filter(r => r.length > 1 || (r.length === 1 && r[0] !== ''));
}

const NUMERIC_RE = /^-?\d{1,15}(\.\d+)?([eE][+-]?\d+)?$/;
function coerce(row, numeric) {
    if (!numeric) return row;
    for (const k of Object.keys(row)) {
        const v = row[k];
        if (typeof v !== 'string') continue;
        const wanted = numeric === 'auto' ? NUMERIC_RE.test(v) : numeric.includes(k);
        if (wanted && v !== '' && isFinite(Number(v))) row[k] = Number(v);
    }
    return row;
}

async function runDatasetJson(sql, base, numeric) {
    const res = await fetch(base + '/api/dataset', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeader() },
        body: JSON.stringify(queryJson(sql)),
    });
    const body = await res.json().catch(() => null);
    if (!res.ok || !body || body.status === 'failed') {
        throw new Error('metabase /api/dataset: ' + ((body && body.error) || `HTTP ${res.status}`).slice(0, 300));
    }
    const d = body.data || {};
    if (d.rows_truncated != null || (d.rows || []).length >= 2000) {
        throw new Error('result exceeds the 2,000-row cap of /api/dataset — needs the csv endpoint (WAF-blocked)');
    }
    if (!(d.rows || []).length) throw new Error('0 rows returned — refusing to publish empty data');
    const names = (d.cols || []).map(c => c.name);
    return d.rows.map(cells => {
        const row = {};
        names.forEach((n, i) => { row[n] = cells[i]; });
        return coerce(row, numeric);
    });
}

async function runQueryMetabase(sql, opts = {}) {
    const base = process.env.METABASE_URL.replace(/\/+$/, '');
    const body = 'query=' + encodeURIComponent(JSON.stringify(queryJson(sql))) + '&format_rows=false';
    const res = await fetch(base + '/api/dataset/csv', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...authHeader() },
        body,
    });
    const text = await res.text();
    if (res.status === 403 && text.trimStart().startsWith('<')) {
        // Edge WAF blocked the export endpoint (HTML error, not Metabase JSON).
        return runDatasetJson(sql, base, opts.numeric);
    }
    if (!res.ok) throw new Error(`metabase HTTP ${res.status}: ${text.slice(0, 300)}`);
    if (text[0] === '{') {
        let msg = text.slice(0, 300);
        try { msg = JSON.parse(text).error || msg; } catch {}
        throw new Error('metabase query error: ' + msg);
    }
    const grid = parseCsvText(text);
    if (grid.length < 2) throw new Error('0 rows returned — refusing to publish empty data');
    const header = grid[0];
    return grid.slice(1).map(cells => {
        const row = {};
        header.forEach((h, i) => { row[h] = cells[i] === '' ? null : cells[i]; });
        return coerce(row, opts.numeric);
    });
}

module.exports = { useMetabase, runQueryMetabase };

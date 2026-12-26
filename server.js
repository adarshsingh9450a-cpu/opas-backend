const express = require('express');
const { Pool } = require('pg');
const cors = require('cors');
const jwt = require('jsonwebtoken');
require('dotenv').config();

const SECRET_KEY = process.env.JWT_SECRET || 'OPAS_SUPER_SECRET_KEY_2026';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'Pass@1989';
const SETUP_KEY = process.env.SETUP_KEY || 'opas2026';

const app = express();

// CORS (Web, Vercel, Netlify & Android APK)
app.use(cors({
    origin: '*',
    methods: ['GET', 'POST', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization']
}));
app.use(express.json({ limit: '50mb' }));

// PostgreSQL Pool (Tuned for Neon DB Cold-Start & Free Tier Stability)
const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: false },
    max: 20,
    idleTimeoutMillis: 15000,
    connectionTimeoutMillis: 15000 // Neon wake-up ke liye 15s safe window
});

pool.on('error', (err) => {
    console.error('Neon DB Idle Connection Error Handled:', err.message);
});

// Retry helper for Neon DB wake-up / transient network hiccups
async function queryWithRetry(text, params = [], retries = 2) {
    for (let attempt = 0; attempt <= retries; attempt++) {
        try {
            return await pool.query(text, params);
        } catch (err) {
            const isTransient = err.code === '57P01' || err.code === 'ECONNRESET' || err.code === 'ETIMEDOUT' ||
                (err.message && /timeout|terminated|connection/i.test(err.message));
            if (isTransient && attempt < retries) {
                await new Promise(r => setTimeout(r, 1200));
                continue;
            }
            throw err;
        }
    }
}

// Auto-Ensure Tables Exist & Widen mobile Column Safely on Boot
async function ensureSchema() {
    try {
        await queryWithRetry(`
            CREATE TABLE IF NOT EXISTS clients (
                mobile VARCHAR(50) PRIMARY KEY,
                data JSONB
            );
            CREATE TABLE IF NOT EXISTS staff (
                username VARCHAR(50) PRIMARY KEY,
                password VARCHAR(100),
                name VARCHAR(100),
                branch VARCHAR(100),
                details JSONB
            );
            CREATE TABLE IF NOT EXISTS loan_plans (
                id VARCHAR(50) PRIMARY KEY,
                plan_data JSONB
            );
            CREATE TABLE IF NOT EXISTS branches_data (
                id VARCHAR(100) PRIMARY KEY,
                type VARCHAR(20),
                name VARCHAR(100),
                parent_branch VARCHAR(100),
                details JSONB
            );
        `);
        // Safe upgrade if old table had VARCHAR(15)
        await queryWithRetry(`ALTER TABLE clients ALTER COLUMN mobile TYPE VARCHAR(50)`).catch(() => {});
        await queryWithRetry(`ALTER TABLE branches_data ALTER COLUMN id TYPE VARCHAR(100)`).catch(() => {});
        console.log("✅ OPAS Schema Verified.");
    } catch (err) {
        console.error("⚠️ Schema Auto-Check Delayed:", err.message);
    }
}
ensureSchema();

// ==========================================
// 🔀 SERVER-SIDE ATOMIC MERGE HELPERS
// ==========================================
function mergeCashbook(existingCb, incomingCb, allowedBranch = null) {
    const merged = JSON.parse(JSON.stringify(existingCb || {}));
    if (!incomingCb || typeof incomingCb !== 'object') return merged;

    for (const [branch, datesObj] of Object.entries(incomingCb)) {
        if (!datesObj || typeof datesObj !== 'object') continue;
        if (allowedBranch && branch.trim().toLowerCase() !== allowedBranch.trim().toLowerCase()) continue;
        if (!merged[branch]) merged[branch] = {};

        for (const [dateKey, entry] of Object.entries(datesObj)) {
            if (!entry || typeof entry !== 'object') continue;
            const prev = merged[branch][dateKey];
            if (!prev || (Number(entry.updatedAt) || 0) >= (Number(prev.updatedAt) || 0)) {
                merged[branch][dateKey] = entry;
            }
        }
    }
    return merged;
}

function mergeBranchStats(existingStats, incomingStats, allowedBranch = null) {
    const merged = JSON.parse(JSON.stringify(existingStats || {}));
    if (!incomingStats || typeof incomingStats !== 'object') return merged;

    for (const [branch, days] of Object.entries(incomingStats)) {
        if (!days || typeof days !== 'object') continue;
        if (allowedBranch && branch.trim().toLowerCase() !== allowedBranch.trim().toLowerCase()) continue;
        merged[branch] = { ...(merged[branch] || {}), ...days };
    }
    return merged;
}

function mergeLeaves(existingLeaves, incomingLeaves, isHead, staffUsername) {
    const map = new Map();
    (Array.isArray(existingLeaves) ? existingLeaves : []).forEach(l => {
        if (l && l.id) map.set(l.id, l);
    });
    (Array.isArray(incomingLeaves) ? incomingLeaves : []).forEach(l => {
        if (!l || !l.id) return;
        if (isHead) {
            map.set(l.id, l);
        } else if (!map.has(l.id) && (l.staffId || '').toLowerCase() === (staffUsername || '').toLowerCase()) {
            // Staff can only append their own new Pending leave requests
            map.set(l.id, { ...l, status: 'Pending' });
        }
    });
    return Array.from(map.values());
}

function mergeSystemSettings(existing, incoming, user, staffBranch) {
    const base = existing && typeof existing === 'object' ? JSON.parse(JSON.stringify(existing)) : {};
    const inc = incoming && typeof incoming === 'object' ? incoming : {};
    const isHead = user.role === 'head';

    if (isHead) {
        // Head controls master config, but preserve concurrent staff attendance/cashbook/stats/leaves
        const mergedStaff = {};
        const incStaff = inc.staff || {};
        const oldStaff = base.staff || {};
        for (const [u, details] of Object.entries(incStaff)) {
            mergedStaff[u] = {
                ...details,
                attendance: { ...(oldStaff[u]?.attendance || {}), ...(details.attendance || {}) }
            };
        }

        const mergedCoords = { ...(base.branchCoords || {}), ...(inc.branchCoords || {}) };
        if (Array.isArray(inc.branches)) {
            // Clean coords for deleted branches
            Object.keys(mergedCoords).forEach(b => {
                if (!inc.branches.includes(b)) delete mergedCoords[b];
            });
        }

        const mergedGp = (inc.growthPlan && (!base.growthPlan || (inc.growthPlan.updatedAt || 0) >= (base.growthPlan.updatedAt || 0)))
            ? inc.growthPlan
            : (base.growthPlan || inc.growthPlan || null);

        return {
            ...base,
            ...inc,
            staff: mergedStaff,
            branchCoords: mergedCoords,
            branchStats: mergeBranchStats(base.branchStats, inc.branchStats, null),
            cashbook: mergeCashbook(base.cashbook, inc.cashbook, null),
            leaves: mergeLeaves(base.leaves, inc.leaves, true, user.username),
            targetHistory: mergeTargetHistory(base.targetHistory, inc.targetHistory, true, null),
            growthPlan: mergedGp,
            lastUpdated: Date.now()
        };
    }

    // STAFF ROLE: Strictly protect Head configs; only allow own branch cashbook/stats/GPS-init, own attendance/face-init & own leave requests
    const mergedStaff = JSON.parse(JSON.stringify(base.staff || {}));
    const uKey = Object.keys(mergedStaff).find(k => k.toLowerCase() === (user.username || '').toLowerCase());
    const incUKey = Object.keys(inc.staff || {}).find(k => k.toLowerCase() === (user.username || '').toLowerCase());

    if (uKey && incUKey && inc.staff[incUKey]) {
        const incMe = inc.staff[incUKey];
        mergedStaff[uKey].attendance = {
            ...(mergedStaff[uKey].attendance || {}),
            ...(incMe.attendance || {})
        };
        // First-time Face ID lock only (Staff cannot overwrite an already locked face)
        if (!mergedStaff[uKey].faceDescriptor && incMe.faceDescriptor) {
            mergedStaff[uKey].faceDescriptor = incMe.faceDescriptor;
        }
    }

    const mergedCoords = JSON.parse(JSON.stringify(base.branchCoords || {}));
    if (staffBranch && !mergedCoords[staffBranch] && inc.branchCoords && inc.branchCoords[staffBranch]) {
        mergedCoords[staffBranch] = inc.branchCoords[staffBranch];
    }

    return {
        ...base,
        staff: mergedStaff,
        branchCoords: mergedCoords,
        branchStats: mergeBranchStats(base.branchStats, inc.branchStats, staffBranch || null),
        cashbook: mergeCashbook(base.cashbook, inc.cashbook, staffBranch || null),
        leaves: mergeLeaves(base.leaves, inc.leaves, false, user.username),
        targetHistory: mergeTargetHistory(base.targetHistory, inc.targetHistory, false, staffBranch || null),
        lastUpdated: Date.now()
    };
}

function mergeTargetHistory(existingArr, incomingArr, isHead, allowedBranch) {
    const map = new Map();
    (Array.isArray(existingArr) ? existingArr : []).forEach(h => { if (h && h.id) map.set(h.id, h); });
    (Array.isArray(incomingArr) ? incomingArr : []).forEach(h => {
        if (!h || !h.id) return;
        if (!isHead && allowedBranch && (h.branch || '').trim().toLowerCase() !== allowedBranch.trim().toLowerCase()) return;
        const prev = map.get(h.id);
        if (!prev || (Number(h.updatedAt) || 0) >= (Number(prev.updatedAt) || 0)) map.set(h.id, h);
    });
    return Array.from(map.values()).sort((a, b) => (b.completedTimestamp || 0) - (a.completedTimestamp || 0));
}

async function resolveStaffBranch(clientOrPool, username) {
    try {
        const r = await clientOrPool.query("SELECT branch FROM staff WHERE username ILIKE $1 LIMIT 1", [username]);
        if (r.rows.length > 0 && r.rows[0].branch) return r.rows[0].branch;
    } catch (e) {}
    try {
        const s = await clientOrPool.query("SELECT data FROM clients WHERE mobile = 'SYSTEM_SETTINGS'");
        const staffMap = s.rows[0]?.data?.staff || {};
        const k = Object.keys(staffMap).find(x => x.toLowerCase() === (username || '').toLowerCase());
        if (k && staffMap[k]?.branch) return staffMap[k].branch;
    } catch (e) {}
    return '';
}

// ==========================================
// 🔒 SECURE JWT AUTHENTICATION MIDDLEWARE
// ==========================================
const verifyToken = (req, res, next) => {
    const authHeader = req.headers['authorization'];
    if (!authHeader) return res.status(403).json({ success: false, message: "Token required for authentication." });

    const token = authHeader.split(" ")[1];
    if (!token) return res.status(403).json({ success: false, message: "Token missing." });

    try {
        const decoded = jwt.verify(token, SECRET_KEY);
        req.user = decoded;
        next();
    } catch (err) {
        return res.status(401).json({ success: false, message: "Invalid Token or Session Expired." });
    }
};

// ==========================================
// 🔑 SECURE STAFF / HEAD LOGIN ROUTE
// ==========================================
app.post('/api/login', async (req, res) => {
    const { username, password } = req.body || {};
    const u = String(username || '').trim().toLowerCase();
    const p = String(password ?? '').trim();

    if (!u || !p) {
        return res.status(400).json({ success: false, message: "Username aur Password dono zaroori hain." });
    }

    // 1. Admin (Head) Check
    if (u === 'head01' || u === 'admin') {
        if (p === String(ADMIN_PASSWORD).trim()) {
            const token = jwt.sign({ role: 'head', username: 'head01' }, SECRET_KEY, { expiresIn: '48h' });
            return res.json({ success: true, role: 'head', username: 'head01', token });
        }
        return res.status(401).json({ success: false, message: "Galat Admin Password!" });
    }

    // 2. Staff Check (SQL Table + Always-Safe JSON Fallback)
    try {
        try {
            const result = await queryWithRetry("SELECT username, password FROM staff WHERE username ILIKE $1", [u]);
            if (result.rows.length > 0 && String(result.rows[0].password ?? '').trim() === p) {
                const token = jwt.sign({ role: 'staff', username: result.rows[0].username }, SECRET_KEY, { expiresIn: '48h' });
                return res.json({ success: true, role: 'staff', username: result.rows[0].username, token });
            }
        } catch (sqlErr) {
            // If `staff` table doesn't exist yet, fall through cleanly to SYSTEM_SETTINGS JSON
            console.warn("SQL staff lookup skipped, checking JSON fallback:", sqlErr.message);
        }

        // JSON Source of Truth Fallback (handles updated passwords or pre-migration DB)
        const sysRes = await queryWithRetry("SELECT data FROM clients WHERE mobile = 'SYSTEM_SETTINGS'");
        if (sysRes.rows.length > 0 && sysRes.rows[0].data) {
            const sysData = sysRes.rows[0].data;
            const realKey = Object.keys(sysData.staff || {}).find(k => k.toLowerCase() === u);
            if (realKey && String(sysData.staff[realKey].pass ?? '').trim() === p) {
                // Auto-sync password & details into SQL staff table
                await queryWithRetry(
                    `INSERT INTO staff (username, password, name, branch, details)
                     VALUES ($1, $2, $3, $4, $5)
                     ON CONFLICT (username) DO UPDATE SET password = EXCLUDED.password, name = EXCLUDED.name, branch = EXCLUDED.branch, details = EXCLUDED.details`,
                    [realKey, p, sysData.staff[realKey].name || realKey, sysData.staff[realKey].branch || 'Unknown', sysData.staff[realKey]]
                ).catch(() => {});

                const token = jwt.sign({ role: 'staff', username: realKey }, SECRET_KEY, { expiresIn: '48h' });
                return res.json({ success: true, role: 'staff', username: realKey, token });
            }
        }

        return res.status(401).json({ success: false, message: "Galat Username ya Password!" });
    } catch (err) {
        console.error("Login Error:", err);
        return res.status(500).json({ success: false, message: "Database Error — 5 sec baad dobara try karein." });
    }
});

// ==========================================
// 👤 CUSTOMER PORTAL LOGIN ROUTE (Scoped JWT)
// ==========================================
app.post('/api/customer-login', async (req, res) => {
    const { mobile, otp } = req.body || {};
    const m = String(mobile || '').trim();
    if (!/^\d{10}$/.test(m)) {
        return res.status(400).json({ success: false, message: "Valid 10-digit mobile number required." });
    }
    if (String(otp || '').trim() !== '1234') {
        return res.status(401).json({ success: false, message: "Galat OTP!" });
    }
    const token = jwt.sign({ role: 'customer', mobile: m }, SECRET_KEY, { expiresIn: '48h' });
    return res.json({ success: true, role: 'customer', mobile: m, token });
});

// 1. Health / Wake-up Ping Route (for cron-job.org)
app.get('/', async (req, res) => {
    try {
        await queryWithRetry('SELECT 1');
        res.send("Database connection SUCCESSFUL! OPAS Micro Finance Pvt Ltd Backend zinda hai. 🚀");
    } catch (err) {
        console.error(err);
        res.status(500).send("Database connection Error: " + err.message);
    }
});

// 2. Database Setup Route (Secret Key Protected)
app.get('/setup', async (req, res) => {
    const { key } = req.query;
    if (key !== SETUP_KEY) {
        return res.status(403).send("Access Denied! Galat Secret Key.");
    }
    try {
        await ensureSchema();
        res.send("Phase 2 Step 1 Complete! ✅ Saari tables database me verified/ready hain.");
    } catch (err) {
        console.error(err);
        res.status(500).send("Table banane mein error aaya: " + err.message);
    }
});

// 2B. Data Migration Script (Secret Key Protected)
app.get('/migrate', async (req, res) => {
    const { key } = req.query;
    if (key !== SETUP_KEY) return res.status(403).send("Access Denied! Galat Secret Key.");

    let client;
    try {
        client = await pool.connect();
        await client.query('BEGIN');

        const result = await client.query("SELECT data FROM clients WHERE mobile = 'SYSTEM_SETTINGS'");
        const sysData = result.rows[0]?.data;

        if (!sysData) {
            await client.query('ROLLBACK');
            return res.send("SYSTEM_SETTINGS nahi mila. DB khali hai.");
        }

        if (sysData.staff) {
            for (const [username, details] of Object.entries(sysData.staff)) {
                await client.query(
                    `INSERT INTO staff (username, password, name, branch, details)
                     VALUES ($1, $2, $3, $4, $5)
                     ON CONFLICT (username) DO UPDATE SET password = EXCLUDED.password, name = EXCLUDED.name, branch = EXCLUDED.branch, details = EXCLUDED.details`,
                    [username, String(details.pass || '1234').trim(), details.name || username, details.branch || 'Unknown', details]
                );
            }
        }

        if (sysData.loanPlans) {
            for (const plan of sysData.loanPlans) {
                await client.query(
                    `INSERT INTO loan_plans (id, plan_data) VALUES ($1, $2) ON CONFLICT (id) DO UPDATE SET plan_data = EXCLUDED.plan_data`,
                    [plan.id, plan]
                );
            }
        }

        if (sysData.branches) {
            for (const branch of sysData.branches) {
                const bId = ('b_' + branch.replace(/\s+/g, '_').toLowerCase()).slice(0, 95);
                await client.query(
                    `INSERT INTO branches_data (id, type, name, parent_branch, details) VALUES ($1, 'branch', $2, NULL, '{}') ON CONFLICT (id) DO NOTHING`,
                    [bId, branch]
                );
            }
        }

        if (sysData.centres) {
            for (const centre of sysData.centres) {
                await client.query(
                    `INSERT INTO branches_data (id, type, name, parent_branch, details) VALUES ($1, 'centre', $2, $3, '{}') ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, parent_branch = EXCLUDED.parent_branch`,
                    [centre.id, centre.name, centre.branch]
                );
            }
        }

        await client.query('COMMIT');
        res.send("Phase 2 Step 2 Complete! ✅ Purana JSON data safely SQL tables me sync ho gaya hai.");
    } catch (err) {
        if (client) await client.query('ROLLBACK');
        console.error(err);
        res.status(500).send("Migration Error: " + err.message);
    } finally {
        if (client) client.release();
    }
});

// 3. GET /api/clients — Cursor Paginated, Role-Scoped & Bandwidth Optimized
app.get('/api/clients', verifyToken, async (req, res) => {
    try {
        const limit = Math.min(10000, Math.max(1, parseInt(req.query.limit) || 5000));
        const lastMobile = String(req.query.lastMobile || '');
        const dbObj = {};

        // Customer can ONLY read their own record + public loanPlans/companyUpi
        if (req.user.role === 'customer') {
            const r = await queryWithRetry(
                `SELECT mobile, data FROM clients WHERE mobile IN ($1, 'SYSTEM_SETTINGS') AND mobile > $2 ORDER BY mobile ASC`,
                [req.user.mobile, lastMobile]
            );
            r.rows.forEach(row => {
                if (!row.data || row.data === "null") return;
                if (row.mobile === 'SYSTEM_SETTINGS') {
                    dbObj['SYSTEM_SETTINGS'] = {
                        loanPlans: row.data.loanPlans || [],
                        companyUpi: row.data.companyUpi || ''
                    };
                } else {
                    dbObj[row.mobile] = row.data;
                }
            });
            return res.json(dbObj);
        }

        // Staff gets ONLY their assigned branch's clients + unassigned Requested loans + SYSTEM_SETTINGS (other staff passwords stripped)
        if (req.user.role === 'staff') {
            const staffBranch = await resolveStaffBranch(pool, req.user.username);
            let result;
            if (staffBranch) {
                result = await queryWithRetry(
                    `SELECT mobile, data FROM clients
                     WHERE mobile > $1
                       AND (
                           mobile = 'SYSTEM_SETTINGS'
                           OR TRIM(LOWER(COALESCE(data->>'branch', ''))) = TRIM(LOWER($3))
                           OR (data->>'status' = 'Requested' AND COALESCE(TRIM(data->>'branch'), '') = '')
                       )
                     ORDER BY mobile ASC LIMIT $2`,
                    [lastMobile, limit, staffBranch]
                );
            } else {
                result = await queryWithRetry(
                    `SELECT mobile, data FROM clients WHERE mobile > $1 AND mobile = 'SYSTEM_SETTINGS' ORDER BY mobile ASC LIMIT $2`,
                    [lastMobile, limit]
                );
            }

            result.rows.forEach(row => {
                if (!row.data || row.data === "null") return;
                if (row.mobile === 'SYSTEM_SETTINGS') {
                    const sanitized = JSON.parse(JSON.stringify(row.data));
                    if (sanitized.staff) {
                        Object.keys(sanitized.staff).forEach(u => {
                            if (u.toLowerCase() !== (req.user.username || '').toLowerCase()) {
                                delete sanitized.staff[u].pass;
                            }
                        });
                    }
                    dbObj['SYSTEM_SETTINGS'] = sanitized;
                } else {
                    dbObj[row.mobile] = row.data;
                }
            });
            return res.json(dbObj);
        }

        // Head gets full paginated dataset
        const result = await queryWithRetry(
            'SELECT mobile, data FROM clients WHERE mobile > $1 ORDER BY mobile ASC LIMIT $2',
            [lastMobile, limit]
        );
        result.rows.forEach(row => {
            if (row.data && row.data !== "null") {
                dbObj[row.mobile] = row.data;
            }
        });
        return res.json(dbObj);
    } catch (err) {
        console.error("GET /api/clients Error:", err);
        return res.status(500).send("Error fetching paginated data");
    }
});

// 4. POST /api/clients — Atomic Locked Merge, Role-Secured & Crash-Free
app.post('/api/clients', verifyToken, async (req, res) => {
    let client;
    try {
        const { mobile, data } = req.body || {};
        const mobileKey = String(mobile || '').trim();

        if (!mobileKey) {
            return res.status(400).send("Mobile number is required!");
        }

        // Customer security: can only edit their own record (never SYSTEM_SETTINGS or others)
        if (req.user.role === 'customer' && mobileKey !== req.user.mobile) {
            return res.status(403).send("Forbidden: Cannot modify other records.");
        }

        client = await pool.connect();
        await client.query('BEGIN');

        // Hard Delete — strictly Head only (fixed double-release crash!)
        if (data === null || data === "null") {
            if (req.user.role !== 'head') {
                await client.query('ROLLBACK');
                return res.status(403).send("Forbidden: Only Admin can delete records.");
            }
            await client.query('DELETE FROM clients WHERE mobile = $1', [mobileKey]);
            await client.query('COMMIT');
            return res.send("Client permanently wiped from Database!");
        }

        // SYSTEM_SETTINGS — Atomic Row Lock + Role-Safe Deep Merge (Zero Cashbook/Attendance Overwrites)
        if (mobileKey === 'SYSTEM_SETTINGS') {
            if (req.user.role === 'customer') {
                await client.query('ROLLBACK');
                return res.status(403).send("Forbidden");
            }

            const existingRes = await client.query(
                "SELECT data FROM clients WHERE mobile = 'SYSTEM_SETTINGS' FOR UPDATE"
            );
            const existingData = existingRes.rows[0]?.data || null;
            const staffBranch = req.user.role === 'staff' ? await resolveStaffBranch(client, req.user.username) : '';
            const finalSettings = mergeSystemSettings(existingData, data, req.user, staffBranch);

            // Sync relational SQL tables safely
            if (finalSettings.staff) {
                const activeStaff = Object.keys(finalSettings.staff);
                for (const [username, details] of Object.entries(finalSettings.staff)) {
                    await client.query(
                        `INSERT INTO staff (username, password, name, branch, details)
                         VALUES ($1, $2, $3, $4, $5)
                         ON CONFLICT (username) DO UPDATE SET password = EXCLUDED.password, name = EXCLUDED.name, branch = EXCLUDED.branch, details = EXCLUDED.details`,
                        [username, String(details.pass || '1234').trim(), details.name || username, details.branch || 'Unknown', details]
                    );
                }
                if (req.user.role === 'head') {
                    if (activeStaff.length > 0) {
                        await client.query(`DELETE FROM staff WHERE username != ALL($1::varchar[]) AND username != 'head01'`, [activeStaff]);
                    } else {
                        await client.query(`DELETE FROM staff WHERE username != 'head01'`);
                    }
                }
            }

            if (req.user.role === 'head' && Array.isArray(finalSettings.loanPlans)) {
                const activePlans = finalSettings.loanPlans.map(p => p.id);
                for (const plan of finalSettings.loanPlans) {
                    await client.query(
                        `INSERT INTO loan_plans (id, plan_data) VALUES ($1, $2) ON CONFLICT (id) DO UPDATE SET plan_data = EXCLUDED.plan_data`,
                        [plan.id, plan]
                    );
                }
                if (activePlans.length > 0) {
                    await client.query(`DELETE FROM loan_plans WHERE id != ALL($1::varchar[])`, [activePlans]);
                } else {
                    await client.query(`DELETE FROM loan_plans`);
                }
            }

            if (req.user.role === 'head' && Array.isArray(finalSettings.branches) && Array.isArray(finalSettings.centres)) {
                const activeIds = [];
                for (const branch of finalSettings.branches) {
                    const bId = ('b_' + branch.replace(/\s+/g, '_').toLowerCase()).slice(0, 95);
                    activeIds.push(bId);
                    await client.query(
                        `INSERT INTO branches_data (id, type, name, parent_branch, details) VALUES ($1, 'branch', $2, NULL, '{}') ON CONFLICT (id) DO NOTHING`,
                        [bId, branch]
                    );
                }
                for (const centre of finalSettings.centres) {
                    activeIds.push(centre.id);
                    await client.query(
                        `INSERT INTO branches_data (id, type, name, parent_branch, details) VALUES ($1, 'centre', $2, $3, '{}') ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, parent_branch = EXCLUDED.parent_branch`,
                        [centre.id, centre.name, centre.branch]
                    );
                }
                if (activeIds.length > 0) {
                    await client.query(`DELETE FROM branches_data WHERE id != ALL($1::varchar[])`, [activeIds]);
                } else {
                    await client.query(`DELETE FROM branches_data`);
                }
            }

            await client.query(
                `INSERT INTO clients (mobile, data) VALUES ('SYSTEM_SETTINGS', $1::jsonb)
                 ON CONFLICT (mobile) DO UPDATE SET data = EXCLUDED.data`,
                [JSON.stringify(finalSettings)]
            );
            await client.query('COMMIT');
            return res.send("Data Successfully Saved!");
        }

        // Cross-branch duplicate overwrite guard for Staff
        if (req.user.role === 'staff') {
            const staffBranch = await resolveStaffBranch(client, req.user.username);
            const curRow = await client.query('SELECT data FROM clients WHERE mobile = $1 FOR UPDATE', [mobileKey]);
            if (curRow.rows.length > 0 && curRow.rows[0].data) {
                const ex = curRow.rows[0].data;
                const exBranch = (ex.branch || '').trim().toLowerCase();
                if (staffBranch && exBranch && exBranch !== staffBranch.trim().toLowerCase() &&
                    ['Active', 'Pending Approval', 'Pending NEFT'].includes(ex.status)) {
                    await client.query('ROLLBACK');
                    return res.status(409).send("Conflict: Mobile already active in another branch.");
                }
            }
        }

        // Normal Client Upsert
        await client.query(
            `INSERT INTO clients (mobile, data) VALUES ($1, $2::jsonb)
             ON CONFLICT (mobile) DO UPDATE SET data = EXCLUDED.data`,
            [mobileKey, JSON.stringify(data)]
        );

        await client.query('COMMIT');
        return res.send("Data Successfully Saved!");
    } catch (err) {
        if (client) await client.query('ROLLBACK').catch(() => {});
        console.error("POST /api/clients Error:", err);
        return res.status(500).send("Error saving data");
    } finally {
        if (client) client.release();
    }
});

// 5. POST /api/clients/bulk — Deduplicated, Timestamp-Protected & Lightning Fast
app.post('/api/clients/bulk', verifyToken, async (req, res) => {
    if (req.user.role === 'customer') {
        return res.status(403).send("Forbidden");
    }

    let client;
    try {
        const { clients } = req.body || {};
        if (!clients || !Array.isArray(clients)) {
            return res.status(400).send("Invalid bulk payload format!");
        }

        client = await pool.connect();
        await client.query('BEGIN');

        const staffBranch = req.user.role === 'staff' ? await resolveStaffBranch(client, req.user.username) : '';

        // 1. Separate Deletes (Head only), SYSTEM_SETTINGS, and Deduplicated Client Upserts
        const toDelete = [];
        const upsertMap = new Map();
        let sysSettingsPayload = null;

        for (const item of clients) {
            if (!item || !item.mobile) continue;
            const mKey = String(item.mobile).trim();

            if (mKey === 'SYSTEM_SETTINGS') {
                if (item.data && item.data !== "null") sysSettingsPayload = item.data;
                continue;
            }
            if (item.data === null || item.data === "null") {
                if (req.user.role === 'head') toDelete.push(mKey);
                continue;
            }
            // Branch firewall for staff bulk pushes
            if (req.user.role === 'staff' && staffBranch && item.data.branch &&
                item.data.branch.trim().toLowerCase() !== staffBranch.trim().toLowerCase()) {
                continue;
            }

            const prev = upsertMap.get(mKey);
            if (!prev || (Number(item.data.lastUpdated) || 0) >= (Number(prev.lastUpdated) || 0)) {
                upsertMap.set(mKey, item.data);
            }
        }

        // 2. Head-Only Deletes
        if (toDelete.length > 0) {
            await client.query('DELETE FROM clients WHERE mobile = ANY($1::varchar[])', [toDelete]);
        }

        // 3. Batch Upsert with Timestamp Guard (prevents stale offline device overwriting newer cloud edits)
        if (upsertMap.size > 0) {
            const mobiles = Array.from(upsertMap.keys());
            const dataJsons = mobiles.map(m => JSON.stringify(upsertMap.get(m)));

            const bulkQuery = `
                INSERT INTO clients (mobile, data)
                SELECT * FROM UNNEST($1::varchar[], $2::jsonb[])
                ON CONFLICT (mobile)
                DO UPDATE SET data = EXCLUDED.data
                WHERE (
                    CASE WHEN (clients.data->>'lastUpdated') ~ '^[0-9]+$'
                         THEN (clients.data->>'lastUpdated')::bigint ELSE 0 END
                ) <= (
                    CASE WHEN (EXCLUDED.data->>'lastUpdated') ~ '^[0-9]+$'
                         THEN (EXCLUDED.data->>'lastUpdated')::bigint ELSE 0 END
                )
            `;
            await client.query(bulkQuery, [mobiles, dataJsons]);
        }

        // 4. Safely Merge SYSTEM_SETTINGS if ever included in bulk
        if (sysSettingsPayload) {
            const existingRes = await client.query("SELECT data FROM clients WHERE mobile = 'SYSTEM_SETTINGS' FOR UPDATE");
            const finalSettings = mergeSystemSettings(existingRes.rows[0]?.data || null, sysSettingsPayload, req.user, staffBranch);
            await client.query(
                `INSERT INTO clients (mobile, data) VALUES ('SYSTEM_SETTINGS', $1::jsonb)
                 ON CONFLICT (mobile) DO UPDATE SET data = EXCLUDED.data`,
                [JSON.stringify(finalSettings)]
            );
        }

        await client.query('COMMIT');
        return res.send("Bulk Data Successfully Saved in Lightning Speed!");
    } catch (err) {
        if (client) await client.query('ROLLBACK').catch(() => {});
        console.error("Bulk sync error:", err);
        return res.status(500).send("Error saving bulk data");
    } finally {
        if (client) client.release();
    }
});

const PORT = process.env.PORT || 10000;
app.listen(PORT, () => {
    console.log(`OPAS Micro Finance Pvt Ltd Server running on port ${PORT}`);
});

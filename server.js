const express = require('express');
const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');

function loadEnvFile(name) {
  const file = path.join(__dirname, name);
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    if (!key || process.env[key] !== undefined) continue;
    let val = trimmed.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    process.env[key] = val;
  }
}

loadEnvFile('.env.local');
loadEnvFile('.env');

const { DATABASE_URL, PORT = 3000 } = process.env;
if (!DATABASE_URL && process.env.RENDER) throw Error('Set DATABASE_URL');

const needsSSL =
  DATABASE_URL &&
  /neon\.tech/i.test(DATABASE_URL) &&
  !/[?&]sslmode=/i.test(DATABASE_URL);
const pool = DATABASE_URL
  ? new Pool({
      connectionString: DATABASE_URL,
      ...(needsSSL ? { ssl: { rejectUnauthorized: true } } : {}),
    })
  : null;

const mem = new Map();
let ver = Date.now();
const pubDir = path.join(__dirname, 'public');
const indexFile = fs.existsSync(path.join(pubDir, 'index.html'))
  ? path.join(pubDir, 'index.html')
  : path.join(__dirname, 'index.html');

const app = express();
app.disable('x-powered-by');
app.use(express.static(pubDir));
app.get('/', (req, res) => res.sendFile(indexFile));

app.use('/api', (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
}, express.json({ limit: '5mb' }));

const wrap = f => (req, res, next) => f(req, res).catch(next);

app.get('/api/health', (req, res) => {
  res.json({ ok: true, db: Boolean(pool), v: String(ver) });
});

app.get('/api/items', wrap(async (req, res) => {
  const v = String(ver);
  if (req.query.v === v) return res.sendStatus(204);
  const rows = pool
    ? (await pool.query('select id,data from items')).rows
    : [...mem].map(([id, data]) => ({ id, data }));
  res.json({ v, items: Object.fromEntries(rows.map(r => [r.id, r.data])) });
}));

app.param('id', (req, res, next, id) =>
  /^[\w\p{Extended_Pictographic}-]{1,100}$/u.test(id) &&
  id !== '__proto__' &&
  id !== 'constructor' &&
  id !== 'prototype'
    ? next()
    : res.sendStatus(400)
);

const saveItem = wrap(async (req, res) => {
  const d = req.body;
  if (!d || typeof d !== 'object' || typeof d.t !== 'string' || typeof d.d !== 'string') {
    return res.sendStatus(400);
  }
  if (pool) {
    await pool.query(
      'insert into items values($1,$2) on conflict(id) do update set data=$2',
      [req.params.id, d]
    );
  } else {
    mem.set(req.params.id, d);
  }
  ver++;
  res.json({ ok: true, v: String(ver) });
});

const deleteItem = wrap(async (req, res) => {
  if (pool) {
    await pool.query('delete from items where id=$1', [req.params.id]);
  } else {
    mem.delete(req.params.id);
  }
  ver++;
  res.json({ ok: true, v: String(ver) });
});

app.put('/api/items/:id', saveItem);
app.post('/api/items/:id', saveItem);
app.delete('/api/items/:id', deleteItem);
app.post('/api/items/:id/delete', deleteItem);

app.use((err, _req, res, _next) => {
  if (err && err.type === 'entity.too.large') return res.status(413).json({ error: 'Payload too large' });
  console.error(err);
  res.sendStatus(500);
});

async function initDb(retries = 10) {
  if (!pool) return;
  for (let i = 1; i <= retries; i++) {
    try {
      await pool.query('create table if not exists items(id text primary key,data jsonb not null)');
      return;
    } catch (err) {
      console.error(`DB init attempt ${i}/${retries} failed:`, err.message);
      if (i === retries) throw err;
      await new Promise(r => setTimeout(r, 3000));
    }
  }
}

initDb()
  .then(() => app.listen(PORT, '0.0.0.0', () => console.log('up ' + PORT)))
  .catch(err => {
    console.error('Fatal startup error:', err);
    process.exit(1);
  });

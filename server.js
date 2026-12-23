const express = require('express');
const multer = require('multer');
const QRCode = require('qrcode');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const PORT = process.env.PORT || 3000;
const ADMIN_PASSWORD = (process.env.ADMIN_PASSWORD || '').trim() || 'admin123';
const STORAGE_DIR = process.env.STORAGE_DIR || path.join(__dirname, 'data');
const UPLOAD_DIR = path.join(STORAGE_DIR, 'uploads');
const STATE_FILE = path.join(STORAGE_DIR, 'state.json');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

// ---------- state ----------
const DEFAULT_NAMES = ['Ягаан матар', 'Неон муур', 'Эрдэнийн хатан', 'Шар шувуу', 'Толин морь'];
const defaultState = () => ({
  contestants: [1, 2, 3, 4, 5].map((n) => ({ id: n, name: DEFAULT_NAMES[n - 1], photo: `/img/mask${n}.jpg` })),
  phase: 'idle', // idle | voting | closed | results
  duration: 60,
  endsAt: null,
  round: 1,
  votes: {},
  voters: {},
  voteUrl: '',
});

let state;
try {
  state = { ...defaultState(), ...JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) };
} catch {
  state = defaultState();
}
// names that were never edited follow the current defaults
state.contestants.forEach((c) => {
  if (c.name === `Маск №${c.id}`) c.name = DEFAULT_NAMES[c.id - 1] || c.name;
});

let saveTimer = null;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    fs.writeFile(STATE_FILE + '.tmp', JSON.stringify(state), (err) => {
      if (!err) fs.rename(STATE_FILE + '.tmp', STATE_FILE, () => {});
    });
  }, 150);
}

function counts() {
  const c = {};
  state.contestants.forEach((k) => (c[k.id] = state.votes[k.id] || 0));
  return c;
}
const totalVotes = () => Object.values(counts()).reduce((a, b) => a + b, 0);

function publicState() {
  return {
    phase: state.phase,
    endsAt: state.endsAt,
    duration: state.duration,
    round: state.round,
    serverNow: Date.now(),
    contestants: state.contestants,
    total: totalVotes(),
    results: state.phase === 'results' ? counts() : null,
  };
}
function adminState() {
  return { ...publicState(), results: counts(), voteUrl: state.voteUrl };
}

// ---------- server-sent events ----------
const clients = new Set();
function broadcast() {
  const pub = `data: ${JSON.stringify(publicState())}\n\n`;
  const adm = `data: ${JSON.stringify(adminState())}\n\n`;
  for (const c of clients) c.res.write(c.admin ? adm : pub);
}
setInterval(() => {
  for (const c of clients) c.res.write(': ping\n\n');
}, 20000);

// vote updates are frequent: throttle broadcasts
let bcTimer = null;
function broadcastSoon() {
  if (bcTimer) return;
  bcTimer = setTimeout(() => {
    bcTimer = null;
    broadcast();
  }, 400);
}

// ---------- timer ----------
let closeTimer = null;
function scheduleClose() {
  clearTimeout(closeTimer);
  if (state.phase !== 'voting' || !state.endsAt) return;
  const ms = state.endsAt - Date.now();
  if (ms <= 0) return closeVoting();
  closeTimer = setTimeout(closeVoting, Math.min(ms, 2 ** 31 - 1));
}
function closeVoting() {
  if (state.phase !== 'voting') return;
  state.phase = 'closed';
  save();
  broadcast();
}
scheduleClose();

// ---------- helpers ----------
function lanIp() {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const i of list || []) {
      if (i.family === 'IPv4' && !i.internal && !i.address.startsWith('169.254')) return i.address;
    }
  }
  return 'localhost';
}
function voteUrlFor(req) {
  if (state.voteUrl) return state.voteUrl;
  if (process.env.PUBLIC_URL) return process.env.PUBLIC_URL.replace(/\/$/, '') + '/vote';
  const host = req.get('host') || `localhost:${PORT}`;
  const proto = req.get('x-forwarded-proto') || req.protocol;
  if (/^(localhost|127\.|\[::1\])/.test(host)) {
    const port = host.split(':')[1];
    return `http://${lanIp()}${port ? ':' + port : ''}/vote`;
  }
  return `${proto}://${host}/vote`;
}
function requireAdmin(req, res, next) {
  let pw = req.get('x-admin-password') || '';
  try { pw = decodeURIComponent(pw); } catch {}
  pw = pw.trim();
  const a = Buffer.from(pw);
  const b = Buffer.from(ADMIN_PASSWORD);
  if (a.length === b.length && crypto.timingSafeEqual(a, b)) return next();
  res.status(401).json({ error: 'Нууц үг буруу' });
}

// ---------- app ----------
const app = express();
app.set('trust proxy', true);
app.use(express.json());

const pub = path.join(__dirname, 'public');
app.get('/', (req, res) => res.sendFile(path.join(pub, 'display.html')));
app.get('/vote', (req, res) => res.sendFile(path.join(pub, 'vote.html')));
app.get('/admin', (req, res) => res.sendFile(path.join(pub, 'admin.html')));
app.use(express.static(pub, { maxAge: 0 }));
app.use('/uploads', express.static(UPLOAD_DIR, { maxAge: '1h' }));
for (const f of ['cinzel', 'cormorant-garamond', 'montserrat', 'great-vibes']) {
  app.use(`/fs/${f}`, express.static(path.join(__dirname, 'node_modules/@fontsource', f), { maxAge: '7d' }));
}

app.get('/api/state', (req, res) => res.json(publicState()));

app.get('/api/events', (req, res) => {
  const admin = String(req.query.pw || '').trim() === ADMIN_PASSWORD;
  res.set({
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders();
  res.write(`retry: 2000\ndata: ${JSON.stringify(admin ? adminState() : publicState())}\n\n`);
  const client = { res, admin };
  clients.add(client);
  req.on('close', () => clients.delete(client));
});

app.get('/api/qr', async (req, res) => {
  const url = voteUrlFor(req);
  const svg = await QRCode.toString(url, {
    type: 'svg',
    margin: 1,
    errorCorrectionLevel: 'M',
    color: { dark: '#1a0005', light: '#fffaf0' },
  });
  res.set('Cache-Control', 'no-store').json({ url, svg });
});

app.post('/api/vote', (req, res) => {
  const { contestantId, voterId } = req.body || {};
  if (state.phase !== 'voting' || !state.endsAt || Date.now() > state.endsAt + 500) {
    return res.status(409).json({ error: 'Санал хураалт хаалттай байна' });
  }
  if (typeof voterId !== 'string' || voterId.length < 8 || voterId.length > 64) {
    return res.status(400).json({ error: 'Буруу хүсэлт' });
  }
  const id = Number(contestantId);
  if (!state.contestants.some((c) => c.id === id)) return res.status(400).json({ error: 'Оролцогч олдсонгүй' });
  const key = `${state.round}:${voterId}`;
  if (state.voters[key]) return res.status(409).json({ error: 'Та аль хэдийн санал өгсөн байна', votedFor: state.voters[key] });
  state.voters[key] = id;
  state.votes[id] = (state.votes[id] || 0) + 1;
  save();
  broadcastSoon();
  res.json({ ok: true, votedFor: id, round: state.round });
});

// ----- admin -----
app.post('/api/admin/login', requireAdmin, (req, res) => res.json(adminState()));
app.get('/api/admin/state', requireAdmin, (req, res) => res.json(adminState()));

app.post('/api/admin/start', requireAdmin, (req, res) => {
  const d = Math.round(Number(req.body?.duration) || state.duration);
  state.duration = Math.max(5, Math.min(3600, d));
  if (state.phase === 'results' || state.phase === 'closed') {
    // new round
    state.round += 1;
    state.votes = {};
    state.voters = {};
  }
  state.phase = 'voting';
  state.endsAt = Date.now() + state.duration * 1000;
  scheduleClose();
  save();
  broadcast();
  res.json(adminState());
});

app.post('/api/admin/stop', requireAdmin, (req, res) => {
  if (state.phase === 'voting') {
    state.endsAt = Date.now();
    closeVoting();
  }
  res.json(adminState());
});

app.post('/api/admin/results', requireAdmin, (req, res) => {
  if (state.phase === 'voting') {
    state.endsAt = Date.now();
    clearTimeout(closeTimer);
  }
  state.phase = 'results';
  save();
  broadcast();
  res.json(adminState());
});

app.post('/api/admin/reset', requireAdmin, (req, res) => {
  clearTimeout(closeTimer);
  state.phase = 'idle';
  state.endsAt = null;
  state.round += 1;
  state.votes = {};
  state.voters = {};
  save();
  broadcast();
  res.json(adminState());
});

app.post('/api/admin/settings', requireAdmin, (req, res) => {
  const { voteUrl, duration } = req.body || {};
  if (typeof voteUrl === 'string') state.voteUrl = voteUrl.trim();
  if (duration) state.duration = Math.max(5, Math.min(3600, Math.round(Number(duration)) || 60));
  save();
  broadcast();
  res.json(adminState());
});

const upload = multer({
  storage: multer.diskStorage({
    destination: UPLOAD_DIR,
    filename: (req, file, cb) =>
      cb(null, `c${req.params.id}-${Date.now()}${(path.extname(file.originalname) || '.jpg').toLowerCase()}`),
  }),
  limits: { fileSize: 15 * 1024 * 1024 },
  fileFilter: (req, file, cb) => cb(null, /^image\//.test(file.mimetype)),
});

app.post('/api/admin/contestant/:id', requireAdmin, upload.single('photo'), (req, res) => {
  const c = state.contestants.find((x) => x.id === Number(req.params.id));
  if (!c) return res.status(404).json({ error: 'Олдсонгүй' });
  if (typeof req.body.name === 'string' && req.body.name.trim()) c.name = req.body.name.trim().slice(0, 40);
  if (req.file) {
    if (c.photo.startsWith('/uploads/')) fs.unlink(path.join(UPLOAD_DIR, path.basename(c.photo)), () => {});
    c.photo = `/uploads/${req.file.filename}`;
  }
  if (req.body.resetPhoto === '1') c.photo = `/img/mask${c.id}.jpg`;
  save();
  broadcast();
  res.json(adminState());
});

app.listen(PORT, () => {
  console.log(`\n  Дэлгэц:      http://localhost:${PORT}/`);
  console.log(`  Удирдлага:   http://localhost:${PORT}/admin   (нууц үг: ${process.env.ADMIN_PASSWORD ? '*****' : ADMIN_PASSWORD})`);
  console.log(`  Санал өгөх:  http://${lanIp()}:${PORT}/vote\n`);
});

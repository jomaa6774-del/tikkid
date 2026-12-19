import fs from 'node:fs';
import path from 'node:path';

const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.resolve('data');
const DB_FILE = path.join(DATA_DIR, 'db.json');
export const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');

const SEED_CHALLENGES = [
  { emoji: '🕺', title: 'Silly Dance Battle', description: 'Show us your funniest dance moves in 15 seconds.' },
  { emoji: '🎨', title: 'Draw a Monster', description: 'Draw the silliest monster you can imagine and show it off.' },
  { emoji: '🐸', title: 'Try Not To Laugh', description: 'Pull your best funny face and see who cracks up first.' },
  { emoji: '🎤', title: 'Sing It Loud', description: 'Sing your favourite song like a superstar.' },
  { emoji: '🏰', title: 'Pillow Fort Build', description: 'Build the cosiest pillow fort and give us a tour.' },
  { emoji: '🤖', title: 'Robot Voice', description: 'Say something nice in the funniest robot voice.' },
  { emoji: '🍎', title: 'Mystery Fruit', description: 'Describe a fruit without saying its name.' },
  { emoji: '💖', title: 'Kindness Challenge', description: 'Do one kind thing today and tell us about it.' },
];

function emptyDb() {
  return {
    seq: 0,
    users: [],
    videos: [],
    likes: [],
    follows: [],
    challenges: [],
    comments: [],
    rooms: [],
    sessions: {},
  };
}

let db = emptyDb();
let dirty = false;
let timer = null;

export function load() {
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
  let loaded = null;
  if (fs.existsSync(DB_FILE)) {
    try {
      loaded = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
    } catch (err) {
      console.error('[store] could not read db.json:', err.message);
    }
  }
  db = Object.assign(emptyDb(), loaded || {});
  if (!Array.isArray(db.challenges) || db.challenges.length === 0) {
    if (!Array.isArray(db.challenges)) db.challenges = [];
    for (const c of SEED_CHALLENGES) {
      db.challenges.push({ id: nextId(), emoji: c.emoji, title: c.title, description: c.description, createdAt: Date.now() });
    }
    dirty = true;
    flush();
  }
  return db;
}

export function data() {
  return db;
}

export function nextId() {
  db.seq += 1;
  return 'id' + db.seq;
}

export function touch() {
  dirty = true;
  if (timer) return;
  timer = setTimeout(() => {
    timer = null;
    flush();
  }, 120);
  if (timer.unref) timer.unref();
}

export function flush() {
  if (!dirty) return;
  dirty = false;
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = DB_FILE + '.' + process.pid + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(db));
    fs.renameSync(tmp, DB_FILE);
  } catch (err) {
    dirty = true;
    console.error('[store] could not save db.json:', err.message);
  }
}

process.on('exit', flush);
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    flush();
    process.exit(0);
  });
}

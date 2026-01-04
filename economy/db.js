const path = require('path');
const fs = require('fs');

const dataDir = path.join(__dirname, '..', 'data');
if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });

// Try to use better-sqlite3, but if it's not installed or fails to build, fall back to a JSON store.
let db = null;
try {
  const Database = require('better-sqlite3');
  const DB_PATH = path.join(__dirname, '..', 'data', 'economy.sqlite');
  db = new Database(DB_PATH);

  // Initialize tables
  db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    balance REAL DEFAULT 0,
    daily_last INTEGER DEFAULT 0,
    work_last INTEGER DEFAULT 0,
    job TEXT,
    inventory TEXT DEFAULT '[]',
    house TEXT
  );

  CREATE TABLE IF NOT EXISTS transactions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    from_id TEXT,
    to_id TEXT,
    amount REAL,
    tax REAL,
    reason TEXT,
    created_at INTEGER DEFAULT (strftime('%s','now'))
  );

  CREATE TABLE IF NOT EXISTS shop_items (
    id TEXT PRIMARY KEY,
    name TEXT,
    price REAL,
    description TEXT,
    stock INTEGER
  );

  CREATE TABLE IF NOT EXISTS jobs (
    id TEXT PRIMARY KEY,
    name TEXT,
    pay_min REAL,
    pay_max REAL,
    description TEXT
  );

  CREATE TABLE IF NOT EXISTS lotto_tickets (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    group_id TEXT,
    user_id TEXT,
    numbers TEXT,
    created_at INTEGER DEFAULT (strftime('%s','now'))
  );
  `);

  // Seed shop and jobs if empty
  const row = db.prepare('SELECT COUNT(1) as c FROM shop_items').get();
  if (row.c === 0) {
    const insert = db.prepare('INSERT INTO shop_items (id, name, price, description, stock) VALUES (?, ?, ?, ?, ?)');
    insert.run('potion_small', 'Kleiner Trank', 50, 'Heilt 10 HP (demo item)', 100);
    insert.run('potion_big', 'Großer Trank', 200, 'Heilt 50 HP', 50);
    insert.run('potion_super', 'Mega Trank', 500, 'Heilt 200 HP', 10);
    insert.run('lucky_charm', 'Glücksbringer', 150, 'Erhöht leicht das Glück bei Spielen', 30);
    insert.run('backpack', 'Rucksack', 300, 'Erhöht das Inventar (kosmetisch)', 20);
    insert.run('ticket_lotto', 'Lottoschein', 10, 'Ein Lottoschein für die nächste Ziehung', null);
    insert.run('house_blue', 'Kleines Haus', 1000, 'Ein kleines Haus', 10);
    insert.run('house_tiny', 'Tiny House', 800, 'Kompaktes Tiny House', 5);
    insert.run('house_small', 'Starter Haus', 1500, 'Gutes Starter-Haus', 5);
    insert.run('house_medium', 'Mittelgroßes Haus', 5000, 'Familienhaus', 3);
    insert.run('house_villa', 'Villa', 20000, 'Luxuriöse Villa', 2);
    insert.run('house_mansion', 'Mansion', 75000, 'Prunkvolle Residenz', 1);
    
    // Premium Items
    insert.run('premium_potion', '👑 Premium Elixir', 1000, 'Exklusiver Premium-Trank mit magischen Eigenschaften', 5);
    insert.run('premium_sword', '👑 Goldenes Schwert', 2500, 'Legendäres Schwert nur für Premium-Mitglieder', 3);
    insert.run('premium_armor', '👑 Diamant Rüstung', 5000, 'Unzerstörbare Premium-Rüstung', 2);
    insert.run('premium_ring', '👑 Ring der Macht', 10000, 'Mystischer Ring mit besonderen Kräften', 1);
    insert.run('premium_car', '👑 Luxus Sportwagen', 50000, 'Exklusiver Sportwagen für Premium-VIPs', 1);
    insert.run('premium_yacht', '👑 Private Yacht', 100000, 'Luxuriöse Yacht für die Elite', 1);
  }

  const jr = db.prepare('SELECT COUNT(1) as c FROM jobs').get();
  if (jr.c === 0) {
    const insertJob = db.prepare('INSERT INTO jobs (id, name, pay_min, pay_max, description) VALUES (?, ?, ?, ?, ?)');
    insertJob.run('janitor', 'Hausmeister', 20, 50, 'Saubere Arbeiten und kleine Aufgaben');
    insertJob.run('driver', 'Fahrer', 50, 120, 'Fährst Leute oder Lieferungen');
    insertJob.run('coder', 'Programmierer', 200, 400, 'Schreibe Code und Automatisierungen');
    
    // Premium Jobs
    insertJob.run('premium_consultant', '👑 Premium Berater', 500, 800, 'Exklusiver Beraterjob nur für Premium-Mitglieder');
    insertJob.run('premium_ceo', '👑 CEO', 800, 1200, 'Führe ein Unternehmen als Premium-CEO');
    insertJob.run('premium_investor', '👑 Investor', 1000, 1500, 'Investiere in Premium-Projekte');
    insertJob.run('premium_celebrity', '👑 Celebrity', 1200, 2000, 'Verdiene als Premium-Prominenter');
  }

  // Ensure any missing default shop items or jobs are present (helpful when upgrading existing DBs)
  try {
    const defaultShop = [
      ['potion_super','Mega Trank',500,'Heilt 200 HP',10],
      ['lucky_charm','Glücksbringer',150,'Erhöht leicht das Glück bei Spielen',30],
      ['backpack','Rucksack',300,'Erhöht das Inventar (kosmetisch)',20],
      ['ticket_lotto','Lottoschein',10,'Ein Lottoschein für die nächste Ziehung',null],
      ['house_tiny','Tiny House',800,'Kompaktes Tiny House',5],
      ['house_small','Starter Haus',1500,'Gutes Starter-Haus',5],
      ['house_medium','Mittelgroßes Haus',5000,'Familienhaus',3],
      ['house_villa','Villa',20000,'Luxuriöse Villa',2],
      ['house_mansion','Mansion',75000,'Prunkvolle Residenz',1],
      // Premium Items
      ['premium_potion','👑 Premium Elixir',1000,'Exklusiver Premium-Trank mit magischen Eigenschaften',5],
      ['premium_sword','👑 Goldenes Schwert',2500,'Legendäres Schwert nur für Premium-Mitglieder',3],
      ['premium_armor','👑 Diamant Rüstung',5000,'Unzerstörbare Premium-Rüstung',2],
      ['premium_ring','👑 Ring der Macht',10000,'Mystischer Ring mit besonderen Kräften',1],
      ['premium_car','👑 Luxus Sportwagen',50000,'Exklusiver Sportwagen für Premium-VIPs',1],
      ['premium_yacht','👑 Private Yacht',100000,'Luxuriöse Yacht für die Elite',1]
    ];
    const checkItem = db.prepare('SELECT COUNT(1) as c FROM shop_items WHERE id = ?');
    const insert = db.prepare('INSERT INTO shop_items (id, name, price, description, stock) VALUES (?, ?, ?, ?, ?)');
    for (const it of defaultShop) {
      const r = checkItem.get(it[0]);
      if (!r || Number(r.c) === 0) {
        insert.run(it[0], it[1], it[2], it[3], it[4]);
        console.log('[info] seeded missing shop item', it[0]);
      }
    }

    const defaultJobs = [
      ['driver','Fahrer',50,120,'Fährst Leute oder Lieferungen'],
      ['janitor','Hausmeister',20,50,'Saubere Arbeiten und kleine Aufgaben'],
      ['coder','Programmierer',200,400,'Schreibe Code und Automatisierungen'],
      // Premium Jobs
      ['premium_consultant','👑 Premium Berater',500,800,'Exklusiver Beraterjob nur für Premium-Mitglieder'],
      ['premium_ceo','👑 CEO',800,1200,'Führe ein Unternehmen als Premium-CEO'],
      ['premium_investor','👑 Investor',1000,1500,'Investiere in Premium-Projekte'],
      ['premium_celebrity','👑 Celebrity',1200,2000,'Verdiene als Premium-Prominenter']
    ];
    const checkJob = db.prepare('SELECT COUNT(1) as c FROM jobs WHERE id = ?');
    const insertJob2 = db.prepare('INSERT INTO jobs (id, name, pay_min, pay_max, description) VALUES (?, ?, ?, ?, ?)');
    for (const j of defaultJobs) {
      const r = checkJob.get(j[0]);
      if (!r || Number(r.c) === 0) { insertJob2.run(j[0], j[1], j[2], j[3], j[4]); console.log('[info] seeded missing job', j[0]); }
    }
  } catch (e) {
    console.error('[warn] failed to ensure default shop/jobs in sqlite:', e && (e.message || e));
  }

  // Ensure work_last column exists for older DBs
  try {
    db.prepare("ALTER TABLE users ADD COLUMN work_last INTEGER DEFAULT 0").run();
    console.log('[info] added work_last column to users table');
  } catch (e) {
    // ignore if column exists or other errors
  }

  // Ensure is_premium column exists for premium system
  try {
    db.prepare("ALTER TABLE users ADD COLUMN is_premium INTEGER DEFAULT 0").run();
    console.log('[info] added is_premium column to users table');
  } catch (e) {
    // ignore if column exists or other errors
  }

  // Ensure premium_frame column exists for premium frame system
  try {
    db.prepare("ALTER TABLE users ADD COLUMN premium_frame INTEGER DEFAULT 1").run();
    console.log('[info] added premium_frame column to users table');
  } catch (e) {
    // ignore if column exists or other errors
  }

  // Ensure XP/Level system columns exist
  try {
    db.prepare("ALTER TABLE users ADD COLUMN xp INTEGER DEFAULT 0").run();
    console.log('[info] added xp column to users table');
  } catch (e) {
    // ignore if column exists or other errors
  }

  try {
    db.prepare("ALTER TABLE users ADD COLUMN level INTEGER DEFAULT 1").run();
    console.log('[info] added level column to users table');
  } catch (e) {
    // ignore if column exists or other errors
  }

  try {
    db.prepare("ALTER TABLE users ADD COLUMN achievements TEXT DEFAULT '[]'").run();
    console.log('[info] added achievements column to users table');
  } catch (e) {
    // ignore if column exists or other errors
  }

  try {
    db.prepare("ALTER TABLE users ADD COLUMN last_message INTEGER DEFAULT 0").run();
    console.log('[info] added last_message column to users table');
  } catch (e) {
    // ignore if column exists or other errors
  }

  console.log('[info] using better-sqlite3 for economy DB');
} catch (e) {
  console.warn('[warn] better-sqlite3 not available, using JSON fallback for economy DB:', e && (e.message || e));

  // Simple JSON-backed store that exposes a minimal .prepare(sql).get/run/all interface used by economy.js
  const STORE_PATH = path.join(dataDir, 'economy.json');
  let store = {
    users: {},
    transactions: [],
    shop_items: [],
    jobs: [],
    lotto_tickets: []
  };

  const save = () => fs.writeFileSync(STORE_PATH, JSON.stringify(store, null, 2));
  const load = () => {
    const defaultShop = [
      { id: 'potion_small', name: 'Kleiner Trank', price: 50, description: 'Heilt 10 HP (demo item)', stock: 100 },
      { id: 'potion_big', name: 'Großer Trank', price: 200, description: 'Heilt 50 HP', stock: 50 },
      { id: 'potion_super', name: 'Mega Trank', price: 500, description: 'Heilt 200 HP', stock: 10 },
      { id: 'lucky_charm', name: 'Glücksbringer', price: 150, description: 'Erhöht leicht das Glück bei Spielen', stock: 30 },
      { id: 'backpack', name: 'Rucksack', price: 300, description: 'Erhöht das Inventar (kosmetisch)', stock: 20 },
      { id: 'ticket_lotto', name: 'Lottoschein', price: 10, description: 'Ein Lottoschein für die nächste Ziehung', stock: null },
      { id: 'house_blue', name: 'Kleines Haus', price: 1000, description: 'Ein kleines Haus', stock: 10 },
      { id: 'house_tiny', name: 'Tiny House', price: 800, description: 'Kompaktes Tiny House', stock: 5 },
      { id: 'house_small', name: 'Starter Haus', price: 1500, description: 'Gutes Starter-Haus', stock: 5 },
      { id: 'house_medium', name: 'Mittelgroßes Haus', price: 5000, description: 'Familienhaus', stock: 3 },
      { id: 'house_villa', name: 'Villa', price: 20000, description: 'Luxuriöse Villa', stock: 2 },
      { id: 'house_mansion', name: 'Mansion', price: 75000, description: 'Prunkvolle Residenz', stock: 1 },
      // Premium Items
      { id: 'premium_potion', name: '👑 Premium Elixir', price: 1000, description: 'Exklusiver Premium-Trank mit magischen Eigenschaften', stock: 5 },
      { id: 'premium_sword', name: '👑 Goldenes Schwert', price: 2500, description: 'Legendäres Schwert nur für Premium-Mitglieder', stock: 3 },
      { id: 'premium_armor', name: '👑 Diamant Rüstung', price: 5000, description: 'Unzerstörbare Premium-Rüstung', stock: 2 },
      { id: 'premium_ring', name: '👑 Ring der Macht', price: 10000, description: 'Mystischer Ring mit besonderen Kräften', stock: 1 },
      { id: 'premium_car', name: '👑 Luxus Sportwagen', price: 50000, description: 'Exklusiver Sportwagen für Premium-VIPs', stock: 1 },
      { id: 'premium_yacht', name: '👑 Private Yacht', price: 100000, description: 'Luxuriöse Yacht für die Elite', stock: 1 }
    ];

    const defaultJobs = [
      { id: 'janitor', name: 'Hausmeister', pay_min: 20, pay_max: 50, description: 'Saubere Arbeiten und kleine Aufgaben' },
      { id: 'driver', name: 'Fahrer', pay_min: 50, pay_max: 120, description: 'Fährst Leute oder Lieferungen' },
      { id: 'coder', name: 'Programmierer', pay_min: 200, pay_max: 400, description: 'Schreibe Code und Automatisierungen' },
      // Premium Jobs
      { id: 'premium_consultant', name: '👑 Premium Berater', pay_min: 500, pay_max: 800, description: 'Exklusiver Beraterjob nur für Premium-Mitglieder' },
      { id: 'premium_ceo', name: '👑 CEO', pay_min: 800, pay_max: 1200, description: 'Führe ein Unternehmen als Premium-CEO' },
      { id: 'premium_investor', name: '👑 Investor', pay_min: 1000, pay_max: 1500, description: 'Investiere in Premium-Projekte' },
      { id: 'premium_celebrity', name: '👑 Celebrity', pay_min: 1200, pay_max: 2000, description: 'Verdiene als Premium-Prominenter' }
    ];

    if (fs.existsSync(STORE_PATH)) {
      try {
        store = JSON.parse(fs.readFileSync(STORE_PATH, 'utf8'));
        // ensure defaults present (merge missing entries)
        let added = false;
        for (const it of defaultShop) {
          if (!store.shop_items.find(s => s && s.id === it.id)) { store.shop_items.push(it); added = true; console.log('[info] added missing shop item to JSON store', it.id); }
        }
        for (const j of defaultJobs) {
          if (!store.jobs.find(x => x && x.id === j.id)) { store.jobs.push(j); added = true; console.log('[info] added missing job to JSON store', j.id); }
        }
        if (added) save();
      } catch (err) { console.error('[error] failed to parse economy.json, resetting', err); save(); }
    } else {
      // seed defaults
      for (const it of defaultShop) store.shop_items.push(it);
      for (const j of defaultJobs) store.jobs.push(j);
      save();
    }
  };
  load();

  const normalizeKey = (id) => {
    if (!id && id !== 0) return id;
    if (typeof id !== 'string') id = String(id);
    id = id.trim();
    if (id.endsWith('@c.us')) return id;
    if (/^\d+$/.test(id)) return id + '@c.us';
    return id;
  };

  const q = (sql) => {
    // Return an object with get/run/all depending on the SQL pattern we expect
    const s = sql.trim().toLowerCase();

    if (s.startsWith('select count(1) as c from shop_items')) {
      return { get: () => ({ c: store.shop_items.length }) };
    }
    if (s.startsWith('select count(1) as c from jobs')) {
      return { get: () => ({ c: store.jobs.length }) };
    }
    if (s.startsWith('insert into shop_items')) {
      return {
        run: (...vals) => { const [id,name,price,desc,stock] = vals; store.shop_items.push({ id, name, price, description: desc, stock }); save(); }
      };
    }
    if (s.startsWith('insert into jobs')) {
      return { run: (...vals) => { const [id,name,pmin,pmax,desc] = vals; store.jobs.push({ id, name, pay_min: pmin, pay_max: pmax, description: desc }); save(); } };
    }

    if (s.startsWith('select * from shop_items')) {
      return { all: () => store.shop_items.slice() };
    }

    if (s.startsWith('select * from jobs')) {
      return { all: () => store.jobs.slice() };
    }

    // users
    if (s.startsWith("select * from users where id =")) {
      return {
        get: (id) => {
          const key = normalizeKey(id);
          const u = store.users[key];
          if (!u) return null;
          return { id: key, balance: u.balance || 0, daily_last: u.daily_last || 0, work_last: u.work_last || 0, job: u.job || null, inventory: JSON.stringify(u.inventory || []), house: u.house || null, is_premium: u.is_premium || 0, premium_frame: u.premium_frame || 1, xp: u.xp || 0, level: u.level || 1, achievements: JSON.stringify(u.achievements || []), last_message: u.last_message || 0 };
        }
      };
    }

    if (s.startsWith('insert into users')) {
      return { run: (id, balance) => { const key = normalizeKey(id); store.users[key] = store.users[key] || { balance: balance || 0, daily_last: 0, work_last: 0, inventory: [], job: null, house: null, is_premium: 0, premium_frame: 1, xp: 0, level: 1, achievements: [], last_message: 0 }; save(); } };
    }

    if (s.startsWith('update users set balance =')) {
      return { run: (amount, id) => { const key = normalizeKey(id); store.users[key] = store.users[key] || { balance: 0, inventory: [] }; store.users[key].balance = Number(amount); save(); } };
    }

    if (s.startsWith('update users set daily_last =')) {
      return { run: (val, id) => { const key = normalizeKey(id); store.users[key] = store.users[key] || { balance: 0, inventory: [] }; store.users[key].daily_last = val; save(); } };
    }

    if (s.startsWith('update users set work_last =')) {
      return { run: (val, id) => { const key = normalizeKey(id); store.users[key] = store.users[key] || { balance: 0, inventory: [] }; store.users[key].work_last = val; save(); } };
    }

    if (s.startsWith('update users set job =')) {
      return { run: (...vals) => {
        // Accept both forms:
        // - parameterized: run(jobId, id)
        // - NULL literal in SQL: run(id)  (i.e. 'UPDATE users SET job = NULL WHERE id = ?')
        let jobId, id;
        if (vals.length === 1) { id = vals[0]; jobId = null; }
        else { [jobId, id] = vals; }
        const key = normalizeKey(id);
        store.users[key] = store.users[key] || { balance: 0, inventory: [] };
        store.users[key].job = jobId;
        save();
      } };
    }
    if (s.startsWith('update users set inventory =')) {
      return { run: (invJson, id) => { const key = normalizeKey(id); store.users[key] = store.users[key] || { balance: 0, inventory: [] }; try { store.users[key].inventory = JSON.parse(invJson); } catch(e) { store.users[key].inventory = []; } save(); } };
    }

    if (s.startsWith('update users set is_premium =')) {
      return { run: (isPremium, id) => { const key = normalizeKey(id); store.users[key] = store.users[key] || { balance: 0, inventory: [], is_premium: 0, premium_frame: 1 }; store.users[key].is_premium = isPremium ? 1 : 0; save(); } };
    }

    if (s.startsWith('update users set premium_frame =')) {
      return { run: (frameId, id) => { const key = normalizeKey(id); store.users[key] = store.users[key] || { balance: 0, inventory: [], is_premium: 0, premium_frame: 1, xp: 0, level: 1, achievements: [], last_message: 0 }; store.users[key].premium_frame = frameId; save(); } };
    }

    if (s.startsWith('update users set xp =')) {
      return { run: (xp, id) => { const key = normalizeKey(id); store.users[key] = store.users[key] || { balance: 0, inventory: [], is_premium: 0, premium_frame: 1, xp: 0, level: 1, achievements: [], last_message: 0 }; store.users[key].xp = xp; save(); } };
    }

    if (s.startsWith('update users set level =')) {
      return { run: (level, id) => { const key = normalizeKey(id); store.users[key] = store.users[key] || { balance: 0, inventory: [], is_premium: 0, premium_frame: 1, xp: 0, level: 1, achievements: [], last_message: 0 }; store.users[key].level = level; save(); } };
    }

    if (s.startsWith('update users set achievements =')) {
      return { run: (achievementsJson, id) => { const key = normalizeKey(id); store.users[key] = store.users[key] || { balance: 0, inventory: [], is_premium: 0, premium_frame: 1, xp: 0, level: 1, achievements: [], last_message: 0 }; try { store.users[key].achievements = JSON.parse(achievementsJson); } catch(e) { store.users[key].achievements = []; } save(); } };
    }

    if (s.startsWith('update users set last_message =')) {
      return { run: (timestamp, id) => { const key = normalizeKey(id); store.users[key] = store.users[key] || { balance: 0, inventory: [], is_premium: 0, premium_frame: 1, xp: 0, level: 1, achievements: [], last_message: 0 }; store.users[key].last_message = timestamp; save(); } };
    }

    // XP/Level leaderboard
    if (s.startsWith('select id, xp, level from users order by')) {
      return { all: (limit) => {
        const arr = Object.keys(store.users).map(k => ({ id: k, xp: Number(store.users[k].xp || 0), level: Number(store.users[k].level || 1) }));
        if (s.includes('order by xp desc')) {
          return arr.sort((a,b) => b.xp - a.xp).slice(0, Number(limit || 10));
        } else if (s.includes('order by level desc')) {
          return arr.sort((a,b) => b.level - a.level).slice(0, Number(limit || 10));
        }
        return arr.slice(0, Number(limit || 10));
      } };
    }

    // transactions insert
    if (s.startsWith('insert into transactions')) {
      return { run: (from_id, to_id, amount, tax, reason) => { store.transactions.push({ id: Date.now(), from_id, to_id, amount, tax, reason, created_at: Math.floor(Date.now()/1000) }); save(); } };
    }

    // leaderboard
    if (s.startsWith('select id, balance from users order by balance')) {
      return { all: (limit) => {
        const arr = Object.keys(store.users).map(k => ({ id: k, balance: Number(store.users[k].balance || 0) }));
        return arr.sort((a,b) => b.balance - a.balance).slice(0, Number(limit || 10));
      } };
    }

    // shop stock updates
    if (s.startsWith('update shop_items set stock = stock - 1 where id =')) {
      return { run: (id) => { const it = store.shop_items.find(i => i.id === id); if (it && typeof it.stock === 'number') it.stock = Math.max(0, it.stock - 1); save(); } };
    }
    if (s.startsWith('update shop_items set stock = stock + 1 where id =')) {
      return { run: (id) => { const it = store.shop_items.find(i => i.id === id); if (it && typeof it.stock === 'number') it.stock += 1; save(); } };
    }

    // lotto tickets
    if (s.startsWith('insert into lotto_tickets')) {
      return { run: (groupId, userId, numbersJson) => { store.lotto_tickets.push({ id: Date.now(), group_id: groupId, user_id: userId, numbers: numbersJson, created_at: Math.floor(Date.now()/1000) }); save(); } };
    }

    if (s.startsWith('select * from lotto_tickets where group_id =')) {
      return { all: (groupId) => store.lotto_tickets.filter(t => t.group_id === groupId).map(t => ({ ...t })) };
    }

    if (s.startsWith('delete from lotto_tickets where group_id =')) {
      return { run: (groupId) => { store.lotto_tickets = store.lotto_tickets.filter(t => t.group_id !== groupId); save(); } };
    }

    // fallback: basic handlers for generic "SELECT * FROM shop_items WHERE id = ?" and "SELECT * FROM jobs WHERE id = ?"
    if (s.startsWith('select * from shop_items where id =')) {
      return { get: (id) => store.shop_items.find(i => i.id === id) || null };
    }
    if (s.startsWith('select * from jobs where id =')) {
      return { get: (id) => store.jobs.find(j => j.id === id) || null };
    }

    // default noop
    return { get: () => null, run: () => {}, all: () => [] };
  };

  db = {
    prepare: (sql) => q(sql)
  };
}

module.exports = db;
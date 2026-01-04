const db = require('./db');
const { randomInt } = require('crypto');

// Safe db helpers to support both better-sqlite3 and JSON fallback
function stmtGet(sql, ...params) {
  try {
    const stmt = db.prepare(sql);
    if (!stmt) return null;
    if (typeof stmt.get === 'function') return stmt.get(...params);
    if (typeof stmt.all === 'function') {
      const a = stmt.all(...params);
      return Array.isArray(a) ? (a[0] || null) : a;
    }
    // last resort: if run exists, sometimes fallback returns single value
    if (typeof stmt.run === 'function') return stmt.run(...params);
    return null;
  } catch (e) {
    console.error('[error] stmtGet failed for', sql, e && (e.message || e));
    return null;
  }
}

// Normalize id for DB storage: ensure string and append '@c.us' for bare numbers
function normalizeIdForDb(id) {
  if (!id && id !== 0) return id;
  if (typeof id !== 'string') id = String(id);
  id = id.trim();
  // Already a c.us jid
  if (id.endsWith('@c.us')) return id;
  // If it's only digits, assume c.us
  if (/^\d+$/.test(id)) return id + '@c.us';
  // If it's a lid like ...@lid, we cannot resolve here; return as-is
  return id;
}
function stmtAll(sql, ...params) {
  try {
    const stmt = db.prepare(sql);
    if (!stmt) return [];
    if (typeof stmt.all === 'function') return stmt.all(...params);
    if (typeof stmt.get === 'function') {
      const r = stmt.get(...params);
      return r ? [r] : [];
    }
    if (typeof stmt.run === 'function') return [];
    return [];
  } catch (e) {
    console.error('[error] stmtAll failed for', sql, e && (e.message || e));
    return [];
  }
}
function stmtRun(sql, ...params) {
  try {
    // Debug: if this updates the users table, capture before/after
    const isUserUpdate = /update users set/i.test(sql) && /where id =/i.test(sql);
    let targetId = null;
    if (isUserUpdate && params && params.length) {
      targetId = params[params.length - 1];
      try {
        const before = stmtGet('SELECT * FROM users WHERE id = ?', targetId);
        console.debug('[debug] stmtRun about to update users; before=', { sql, params, before });
      } catch (e) {
        console.debug('[debug] stmtRun before lookup failed', e && (e.message || e));
      }
    }

    const stmt = db.prepare(sql);
    if (!stmt) throw new Error('no stmt');
    let res;
    if (typeof stmt.run === 'function') res = stmt.run(...params);
    else if (typeof stmt.get === 'function') res = stmt.get(...params);
    else if (typeof stmt.all === 'function') res = stmt.all(...params);
    else throw new Error('db driver does not support run');

    if (isUserUpdate && targetId) {
      try {
        const after = stmtGet('SELECT * FROM users WHERE id = ?', targetId);
        console.debug('[debug] stmtRun updated users; after=', { sql, params, after });
      } catch (e) {
        console.debug('[debug] stmtRun after lookup failed', e && (e.message || e));
      }
    }

    return res;
  } catch (e) {
    console.error('[error] stmtRun failed for', sql, e && (e.message || e));
    throw e;
  }
}

// tax percent between 5 and 10
function calcTax(amount) {
  const taxPercent = 5 + Math.floor(Math.random() * 6); // 5..10
  const tax = Math.round((amount * taxPercent) / 100 * 100) / 100;
  return { tax, taxPercent };
}

function ensureUser(id) {
  const uid = normalizeIdForDb(id);
  let user = stmtGet('SELECT * FROM users WHERE id = ?', uid);
  console.debug('[debug] ensureUser lookup', { rawId: id, uid, user });
  if (user) return user;

  // Try matching by bare phone number (handle @lid vs @c.us mismatch)
  try {
    const digits = (uid || '').replace(/\D/g, '');
    if (digits) {
      const candidates = stmtAll('SELECT id, balance FROM users ORDER BY balance DESC LIMIT ?', 1000);
      const matched = (candidates || []).find(c => c && c.id && ('' + (c.id || '').replace(/\D/g, '') === digits));
      if (matched && matched.id) {
        const alt = stmtGet('SELECT * FROM users WHERE id = ?', matched.id);
        if (alt) {
          console.debug('[debug] ensureUser matched existing user by bare number', { rawId: id, uid, matchedId: matched.id, alt });
          return alt;
        }
      }
    }
  } catch (e) {
    console.debug('[debug] ensureUser bare-number match attempt failed:', e && (e.message || e));
  }

  // create user
  console.debug('[debug] ensureUser creating user', { uid });
  stmtRun('INSERT INTO users (id, balance) VALUES (?, ?)', uid, 0);
  user = stmtGet('SELECT * FROM users WHERE id = ?', uid);
  console.debug('[debug] ensureUser after create', { uid, user });
  // ensure consistent shape
  if (!user) return { id: uid, balance: 0 };
  return user;
}

function getBalance(id) {
  const u = ensureUser(id);
  return Number((u && u.balance) || 0);
}

function getUser(id){
  const uid = normalizeIdForDb(id);
  return stmtGet('SELECT * FROM users WHERE id = ?', uid);
}

function setBalance(id, amount) {
  const uid = normalizeIdForDb(id);
  ensureUser(uid);
  stmtRun('UPDATE users SET balance = ? WHERE id = ?', amount, uid);
}

function addBalance(id, amount) {
  const u = ensureUser(id);
  const newBal = Number(u.balance || 0) + amount;
  setBalance(id, Math.round(newBal * 100) / 100);
}

function transfer(fromId, toId, amount, reason = 'transfer') {
  if (amount <= 0) throw new Error('Invalid amount');
  ensureUser(fromId); ensureUser(toId);
  const fromBal = getBalance(fromId);
  if (fromBal < amount) throw new Error('Insufficient funds');
  const { tax, taxPercent } = calcTax(amount);
  const net = Math.round((amount - tax) * 100) / 100;
  setBalance(fromId, Math.round((fromBal - amount) * 100) / 100);
  addBalance(toId, net);
  stmtRun('INSERT INTO transactions (from_id, to_id, amount, tax, reason) VALUES (?, ?, ?, ?, ?)', fromId, toId, amount, tax, reason);
  return { tax, taxPercent, net };
}

function give(fromId, toId, amount, reason='grant'){
  ensureUser(toId); addBalance(toId, amount);
  stmtRun('INSERT INTO transactions (from_id, to_id, amount, tax, reason) VALUES (?, ?, ?, ?, ?)', fromId, toId, amount, 0, reason);
}

// daily: once per 24h
function claimDaily(id) {
  const u = ensureUser(id);
  const last = Number(u.daily_last || 0) * 1000;
  const now = Date.now();
  if (now - last < 24 * 60 * 60 * 1000) {
    const remaining = Math.ceil((24*60*60*1000 - (now - last)) / 1000);
    return { ok: false, remaining };
  }
  const amount = 100 + randomInt(0, 100); // 100-199
  addBalance(id, amount);
  stmtRun('UPDATE users SET daily_last = ? WHERE id = ?', Math.floor(now/1000), u.id);
  return { ok: true, amount };
}

// work: earn based on job
function work(id) {
  const uid = normalizeIdForDb(id);
  const u = ensureUser(uid);
  console.debug('[debug] work user row', { rawId: id, uid, user: u });
  if (!u.job) return { ok: false, error: 'no job' };

  // cooldown: 15 minutes (900 seconds)
  try {
    const now = Date.now();
    const last = Number(u.work_last || 0) * 1000;
    const cooldownMs = 15 * 60 * 1000;
    if (now - last < cooldownMs) {
      const remainingSec = Math.ceil((cooldownMs - (now - last)) / 1000);
      return { ok: false, error: 'cooldown', remaining: remainingSec };
    }
  } catch (e) {
    console.error('[error] checking work cooldown failed:', e && (e.message || e));
  }

  let job;
  try {
    job = stmtGet('SELECT * FROM jobs WHERE id = ?', u.job);
  } catch (e) {
    console.error('[error] work job lookup failed for', u.job, e && (e.message || e));
    return { ok: false, error: 'invalid job' };
  }
  if (!job) return { ok: false, error: 'invalid job' };
  const pay = job.pay_min + Math.floor(Math.random() * (job.pay_max - job.pay_min + 1));
  addBalance(uid, pay);
  // set last work time
  try { stmtRun('UPDATE users SET work_last = ? WHERE id = ?', Math.floor(Date.now()/1000), uid); } catch (e) { console.error('[error] failed to update work_last for', uid, e && (e.message || e)); }
  return { ok: true, pay };
}

// coinflip
function coinflip(id, bet, choice) {
  bet = Number(bet);
  if (bet <= 0) throw new Error('Invalid bet');
  const bal = getBalance(id);
  if (bal < bet) throw new Error('Insufficient funds');
  const flip = Math.random() < 0.5 ? 'kopf' : 'zahl';
  if (flip === choice) {
    const payout = bet * 2;
    addBalance(id, payout);
    return { win: true, flip, payout };
  } else {
    // lost - we take the bet as paid (remove bet amount)
    setBalance(id, Math.round((bal - bet)*100)/100);
    return { win: false, flip };
  }
}

// dice: bet and guess 1-6
function dice(id, bet, guess) {
  bet = Number(bet);
  guess = Number(guess);
  if (bet <= 0) throw new Error('Invalid bet');
  if (guess < 1 || guess > 6) throw new Error('Invalid guess');
  const bal = getBalance(id);
  if (bal < bet) throw new Error('Insufficient funds');
  const roll = randomInt(1, 7);
  if (roll === guess) {
    const payout = bet * 2;
    addBalance(id, payout);
    return { win: true, roll, payout };
  } else {
    setBalance(id, Math.round((bal - bet)*100)/100);
    return { win: false, roll };
  }
}

// simple slots: 3 symbols, triple match pays 5x
function slots(id, bet) {
  bet = Number(bet);
  if (bet <= 0) throw new Error('Invalid bet');
  const bal = getBalance(id);
  if (bal < bet) throw new Error('Insufficient funds');
  const symbols = ['🍒','🍋','🔔','7️⃣','⭐'];
  const a = symbols[randomInt(0,symbols.length)];
  const b = symbols[randomInt(0,symbols.length)];
  const c = symbols[randomInt(0,symbols.length)];
  let result = { a,b,c };
  if (a === b && b === c) {
    const payout = bet * 5;
    addBalance(id, payout);
    result.win = true; result.payout = payout;
  } else {
    setBalance(id, Math.round((bal - bet)*100)/100);
    result.win = false;
  }
  return result;
}

// simple shop functions
function listShop(isPremium = false) {
  const allItems = stmtAll('SELECT * FROM shop_items');
  if (!isPremium) {
    // Filter out premium items for non-premium users
    return allItems.filter(item => !item.id.startsWith('premium_'));
  }
  return allItems;
}

// list premium jobs only
function listPremiumJobs() {
  const allJobs = stmtAll('SELECT * FROM jobs');
  return allJobs.filter(job => job.id.startsWith('premium_'));
}

// list all jobs with premium filter
function listJobs(isPremium = false) {
  const allJobs = stmtAll('SELECT * FROM jobs');
  if (!isPremium) {
    // Filter out premium jobs for non-premium users
    return allJobs.filter(job => !job.id.startsWith('premium_'));
  }
  return allJobs;
}

// list all house-type items (id starts with 'house' or name contains 'Haus')
function listHouses() {
  const items = listShop();
  return items.filter(i => (i && (typeof i.id === 'string' && i.id.toLowerCase().startsWith('house')) || (i && typeof i.name === 'string' && /haus/i.test(i.name))));
}

function buyItem(userId, itemId, isPremium = false) {
  const item = stmtGet('SELECT * FROM shop_items WHERE id = ?', itemId);
  if (!item) throw new Error('Item not found');
  
  // Check if item is premium-only
  if (item.id.startsWith('premium_') && !isPremium) {
    throw new Error('Dieses Item ist nur für Premium-Mitglieder verfügbar! Werde Premium mit /setpremium');
  }
  
  if (item.stock !== null && item.stock <= 0) throw new Error('Item out of stock');
  const bal = getBalance(userId);
  if (bal < item.price) throw new Error('Insufficient funds');
  setBalance(userId, Math.round((bal - item.price)*100)/100);
  // add to inventory (json)
  const u = ensureUser(userId);
  const inv = JSON.parse(u.inventory || '[]');
  inv.push({ id: item.id, name: item.name });
  stmtRun('UPDATE users SET inventory = ? WHERE id = ?', JSON.stringify(inv), u.id);
  if (item.stock !== null) stmtRun('UPDATE shop_items SET stock = stock - 1 WHERE id = ?', itemId);
  return item;
}

function getInventory(userId) {
  const u = ensureUser(userId);
  const inv = JSON.parse(u.inventory || '[]');
  return inv;
}

function leaderboard(limit = 10) {
  return stmtAll('SELECT id, balance FROM users ORDER BY balance DESC LIMIT ?', limit);
}

function sellItem(userId, itemId) {
  // simplistic: sell for 50% price
  const item = stmtGet('SELECT * FROM shop_items WHERE id = ?', itemId);
  if (!item) throw new Error('Item not sold in shop');
  const u = ensureUser(userId);
  const inv = JSON.parse(u.inventory || '[]');
  const idx = inv.findIndex(i => i.id === itemId);
  if (idx === -1) throw new Error('You do not own this item');
  inv.splice(idx, 1);
  stmtRun('UPDATE users SET inventory = ? WHERE id = ?', JSON.stringify(inv), u.id);
  const gain = Math.round(item.price * 0.5 * 100) / 100;
  addBalance(u.id, gain);
  // restock
  if (item.stock !== null) stmtRun('UPDATE shop_items SET stock = stock + 1 WHERE id = ?', itemId);
  return gain;
}

function useItem(userId, itemId) {
  // example: potion_small heals (no health system implemented) - just remove and return effect
  const item = stmtGet('SELECT * FROM shop_items WHERE id = ?', itemId);
  if (!item) throw new Error('Item not found');
  const u = ensureUser(userId);
  const inv = JSON.parse(u.inventory || '[]');
  const idx = inv.findIndex(i => i.id === itemId);
  if (idx === -1) throw new Error('You do not own this item');
  inv.splice(idx, 1);
  stmtRun('UPDATE users SET inventory = ? WHERE id = ?', JSON.stringify(inv), u.id);
  return item;
}

// job management
function listJobs() { return stmtAll('SELECT * FROM jobs'); }
function getJob(id) {
  if (!id && id !== 0) return null;
  try {
    const row = stmtGet('SELECT * FROM jobs WHERE id = ?', id);
    if (row) return row;
    // fallback: try listJobs and case-insensitive match by id or name, or numeric index
    const all = listJobs();
    const idStr = String(id).toLowerCase();
    let found = all.find(j => String(j.id) === id) || all.find(j => (''+j.id).toLowerCase() === idStr);
    if (!found) {
      // also allow matching by name (case-insensitive)
      found = all.find(j => (j.name || '').toLowerCase() === idStr);
    }
    if (!found) {
      // allow numeric index (1-based) to select by position
      const maybeNum = Number(id);
      if (!isNaN(maybeNum) && maybeNum > 0 && maybeNum <= all.length) {
        found = all[maybeNum - 1];
      }
    }
    return found || null;
  } catch (e) {
    console.error('[error] getJob failed:', e && (e.message || e));
    try {
      const all = listJobs();
      const idStr = String(id).toLowerCase();
      return all.find(j => String(j.id) === id) || all.find(j => (''+j.id).toLowerCase() === idStr) || all.find(j => (j.name || '').toLowerCase() === idStr) || null;
    } catch (e2) { return null; }
  }
}

function takeJob(userId, jobId, isPremium = false) {
  if (!jobId) throw new Error('no job id provided');
  // normalize jobId to avoid case/whitespace issues and be case-insensitive
  try { jobId = String(jobId).trim().toLowerCase(); } catch(e) { /* noop */ }
  let uid = normalizeIdForDb(userId);
  // ensure user exists and get canonical id
  const ensured = ensureUser(uid);
  if (ensured && ensured.id) {
    // ensure we use the canonical id returned by ensureUser (handles @lid -> @c.us cases)
    uid = ensured.id;
  }
  const j = getJob(jobId);
  if (!j) throw new Error('job not found');
  
  // Check if job is premium-only
  if (j.id.startsWith('premium_') && !isPremium) {
    throw new Error('Dieser Job ist nur für Premium-Mitglieder verfügbar! Werde Premium mit /setpremium');
  }
  
  try {
    // Use canonical job id from the job record to avoid storing ambiguous values
    const canonicalJobId = j.id;
    console.debug('[debug] takeJob updating', { rawUserId: userId, canonicalUid: uid, requestedJob: jobId, canonicalJobId });
    const stmt = db.prepare('UPDATE users SET job = ? WHERE id = ?');
    if (!stmt || typeof stmt.run !== 'function') {
      // fallback: try updating via our stmtRun wrapper
      try { stmtRun('UPDATE users SET job = ? WHERE id = ?', canonicalJobId, uid); }
      catch(e) { console.error('[error] fallback update users job failed:', e); }
    } else {
      stmt.run(canonicalJobId, uid);
    }

    let after = stmtGet('SELECT * FROM users WHERE id = ?', uid);
    console.debug('[debug] takeJob after update', { rawUserId: userId, canonicalUid: uid, after, expectedJob: canonicalJobId });

    // verify update succeeded against canonical job id
    if (!after || after.job !== canonicalJobId) {
      console.warn('[warn] takeJob: initial update did not persist, attempting stmtRun fallback', { uid, after, expectedJob: canonicalJobId });
      try {
        // try explicit stmtRun which logs before/after in stmtRun wrapper
        stmtRun('UPDATE users SET job = ? WHERE id = ?', canonicalJobId, uid);
      } catch (e) {
        console.error('[error] takeJob fallback stmtRun failed:', e && (e.message || e));
      }
      after = stmtGet('SELECT * FROM users WHERE id = ?', uid);
      console.debug('[debug] takeJob after fallback', { uid, after, expectedJob: canonicalJobId });

      if (!after || after.job !== canonicalJobId) {
        console.error('[error] takeJob update did not persist after fallback', { uid, after, expectedJob: canonicalJobId });
        throw new Error('failed to set job');
      }
    }

    return after;
  } catch (e) {
    console.error('[error] takeJob failed:', e && (e.message || e));
    throw e;
  }
}
function quitJob(userId) {
  const u = ensureUser(userId);
  try {
    const stmt = db.prepare('UPDATE users SET job = ? WHERE id = ?');
    if (stmt && typeof stmt.run === 'function') {
      stmt.run(null, u.id);
    } else {
      stmtRun('UPDATE users SET job = ? WHERE id = ?', null, u.id);
    }
    const after = stmtGet('SELECT * FROM users WHERE id = ?', u.id);
    if (after && after.job) {
      console.error('[error] quitJob failed to remove job', { userId: u.id, after });
      throw new Error('failed to quit job');
    }
    return after;
  } catch (e) {
    console.error('[error] quitJob failed:', e && (e.message || e));
    throw e;
  }
}

// houses
function buyHouse(userId, houseId) {
  const item = stmtGet('SELECT * FROM shop_items WHERE id = ?', houseId);
  if (!item) throw new Error('House item not found');
  const bal = getBalance(userId);
  if (bal < item.price) throw new Error('Insufficient funds');
  setBalance(userId, Math.round((bal - item.price)*100)/100);
  const uu = ensureUser(userId);
  stmtRun('UPDATE users SET house = ? WHERE id = ?', item.id, uu.id);
  return item; 
}
function houseInfo(userId) { const u = ensureUser(userId); if(!u.house) return null; return stmtGet('SELECT * FROM shop_items WHERE id = ?', u.house); }

// lotto: buy ticket: user provides numbers as comma list or random
function buyLottoTicket(groupId, userId, numbers) {
  const nums = Array.isArray(numbers) ? numbers : (''+numbers).split(',').map(n=>Number(n)).filter(Boolean).slice(0,6);
  const nstr = JSON.stringify(nums);
  stmtRun('INSERT INTO lotto_tickets (group_id, user_id, numbers) VALUES (?, ?, ?)', groupId, userId, nstr);
}

function drawLotto(groupId) {
  // draw random 6 numbers 1..49
  const numbers = [];
  while (numbers.length < 6) { const r = randomInt(1,50); if (!numbers.includes(r)) numbers.push(r); }
  // find winners (exact match) and payout
  const tickets = stmtAll('SELECT * FROM lotto_tickets WHERE group_id = ?', groupId);
  const winners = tickets.filter(t => {
    try { const tn = JSON.parse(t.numbers); return JSON.stringify(tn.sort()) === JSON.stringify(numbers.sort()); } catch(e){return false}
  });
  // simple payout: split pot equally; pot= tickets.length * 10
  const pot = tickets.length * 10;
  if (winners.length > 0) {
    const per = Math.round((pot / winners.length) * 100) / 100;
    winners.forEach(w => addBalance(w.user_id, per));
  }
  // clear tickets
  stmtRun('DELETE FROM lotto_tickets WHERE group_id = ?', groupId);
  return { numbers, winners: winners.map(w=>w.user_id), pot };
}

// sanitize existing users: clear any non-existing job ids (run at startup)
function sanitizeUserJobs() {
  let cleaned = 0;
  try {
    const users = stmtAll('SELECT id, balance FROM users ORDER BY balance DESC LIMIT ?', 1000) || [];
    for (const u of users) {
      try {
        const full = stmtGet('SELECT * FROM users WHERE id = ?', u.id);
        if (full && full.job) {
          const j = getJob(full.job);
          if (!j) {
            console.log('[info] sanitizeUserJobs: removing unknown job for user', { userId: u.id, badJob: full.job });
            stmtRun('UPDATE users SET job = ? WHERE id = ?', null, u.id);
            cleaned++;
          }
        }
      } catch (e) { console.debug('[debug] sanitizeUserJobs per-user check failed', e && (e.message || e)); }
    }
  } catch (e) {
    console.error('[error] sanitizeUserJobs failed:', e && (e.message || e));
  }
  return cleaned;
}

// Premium system functions
function setPremium(userId, isPremium) {
  const u = ensureUser(userId);
  try {
    stmtRun('UPDATE users SET is_premium = ? WHERE id = ?', isPremium ? 1 : 0, u.id);
    console.debug('[debug] setPremium updated user', { userId: u.id, isPremium });
    return true;
  } catch (e) {
    console.error('[error] setPremium failed:', e && (e.message || e));
    throw new Error('Failed to set premium status');
  }
}

function isPremium(userId) {
  const u = ensureUser(userId);
  return !!(u && u.is_premium);
}

function setPremiumFrame(userId, frameId) {
  const u = ensureUser(userId);
  try {
    stmtRun('UPDATE users SET premium_frame = ? WHERE id = ?', frameId, u.id);
    console.debug('[debug] setPremiumFrame updated user', { userId: u.id, frameId });
    return true;
  } catch (e) {
    console.error('[error] setPremiumFrame failed:', e && (e.message || e));
    throw new Error('Failed to set premium frame');
  }
}

function getPremiumFrame(userId) {
  const u = ensureUser(userId);
  return u && u.premium_frame ? u.premium_frame : 1;
}

// XP and Level System Functions
function addXP(userId, amount) {
  const u = ensureUser(userId);
  const currentXP = u.xp || 0;
  const currentLevel = u.level || 1;
  const newXP = currentXP + amount;
  
  // Calculate new level (exponential: level 1 = 100 XP, level 2 = 250 XP, level 3 = 450 XP, etc.)
  const newLevel = Math.floor(Math.sqrt(newXP / 50)) + 1;
  const leveledUp = newLevel > currentLevel;
  
  try {
    stmtRun('UPDATE users SET xp = ?, level = ? WHERE id = ?', newXP, newLevel, u.id);
    console.debug('[debug] addXP updated user', { userId: u.id, oldXP: currentXP, newXP, oldLevel: currentLevel, newLevel, leveledUp });
    
    // Check for achievements
    checkAchievements(userId, { xp: newXP, level: newLevel, leveledUp });
    
    return { xp: newXP, level: newLevel, leveledUp, xpGained: amount };
  } catch (e) {
    console.error('[error] addXP failed:', e && (e.message || e));
    return { xp: currentXP, level: currentLevel, leveledUp: false, xpGained: 0 };
  }
}

function getXPForNextLevel(level) {
  return Math.pow(level, 2) * 50;
}

function getXPProgress(userId) {
  const u = ensureUser(userId);
  const currentXP = u.xp || 0;
  const currentLevel = u.level || 1;
  const currentLevelXP = getXPForNextLevel(currentLevel - 1);
  const nextLevelXP = getXPForNextLevel(currentLevel);
  const progressXP = currentXP - currentLevelXP;
  const neededXP = nextLevelXP - currentLevelXP;
  const progressPercent = Math.floor((progressXP / neededXP) * 100);
  
  return {
    currentXP,
    currentLevel,
    progressXP,
    neededXP,
    nextLevelXP,
    progressPercent: Math.max(0, Math.min(100, progressPercent))
  };
}

function addAchievement(userId, achievementId) {
  const u = ensureUser(userId);
  let achievements = [];
  try {
    achievements = u.achievements ? JSON.parse(u.achievements) : [];
  } catch (e) {
    achievements = [];
  }
  
  if (!achievements.includes(achievementId)) {
    achievements.push(achievementId);
    try {
      stmtRun('UPDATE users SET achievements = ? WHERE id = ?', JSON.stringify(achievements), u.id);
      console.debug('[debug] addAchievement updated user', { userId: u.id, achievementId, totalAchievements: achievements.length });
      return true;
    } catch (e) {
      console.error('[error] addAchievement failed:', e && (e.message || e));
      return false;
    }
  }
  return false;
}

function getAchievements(userId) {
  const u = ensureUser(userId);
  try {
    return u.achievements ? JSON.parse(u.achievements) : [];
  } catch (e) {
    return [];
  }
}

function checkAchievements(userId, data) {
  const achievements = [];
  
  // Level-based achievements
  if (data.level >= 5) achievements.push('level_5');
  if (data.level >= 10) achievements.push('level_10');
  if (data.level >= 25) achievements.push('level_25');
  if (data.level >= 50) achievements.push('level_50');
  if (data.level >= 100) achievements.push('level_100');
  
  // XP-based achievements
  if (data.xp >= 1000) achievements.push('xp_1k');
  if (data.xp >= 5000) achievements.push('xp_5k');
  if (data.xp >= 10000) achievements.push('xp_10k');
  if (data.xp >= 50000) achievements.push('xp_50k');
  
  // Add new achievements
  const newAchievements = [];
  for (const achievement of achievements) {
    if (addAchievement(userId, achievement)) {
      newAchievements.push(achievement);
    }
  }
  
  return newAchievements;
}

function getXPLeaderboard(limit = 10) {
  try {
    return stmtAll('SELECT id, xp, level FROM users ORDER BY xp DESC LIMIT ?', limit);
  } catch (e) {
    console.error('[error] getXPLeaderboard failed:', e && (e.message || e));
    return [];
  }
}

function getLevelLeaderboard(limit = 10) {
  try {
    return stmtAll('SELECT id, xp, level FROM users ORDER BY level DESC, xp DESC LIMIT ?', limit);
  } catch (e) {
    console.error('[error] getLevelLeaderboard failed:', e && (e.message || e));
    return [];
  }
}

function updateLastMessage(userId) {
  const u = ensureUser(userId);
  const now = Math.floor(Date.now() / 1000);
  try {
    stmtRun('UPDATE users SET last_message = ? WHERE id = ?', now, u.id);
    return true;
  } catch (e) {
    console.error('[error] updateLastMessage failed:', e && (e.message || e));
    return false;
  }
}

const cleanedCount = sanitizeUserJobs();
if (cleanedCount > 0) console.log('[info] sanitizeUserJobs removed jobs for', cleanedCount, 'users');

module.exports = {
  getBalance, setBalance, addBalance, transfer, give,
  getUser,
  claimDaily, work, coinflip, dice, slots,
  listShop, buyItem, getInventory, sellItem, useItem,
  leaderboard,
  listJobs, listPremiumJobs, getJob, takeJob, quitJob, sanitizeUserJobs,
  buyHouse, houseInfo,
  buyLottoTicket, drawLotto, listHouses,
  setPremium, isPremium, setPremiumFrame, getPremiumFrame,
  addXP, getXPProgress, getXPForNextLevel, addAchievement, getAchievements, 
  checkAchievements, getXPLeaderboard, getLevelLeaderboard, updateLastMessage
};
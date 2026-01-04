const fs = require('fs');
const path = require('path');
let useDb = !!process.env.MONGODB_URI;
let mongoClient = null;
let db = null;
const cache = {};

function filePathFor(name) {
  return path.join(__dirname, `${name}.json`);
}

async function init() {
  if (useDb) {
    try {
      const { MongoClient } = require('mongodb');
      mongoClient = new MongoClient(process.env.MONGODB_URI, { useUnifiedTopology: true });
      await mongoClient.connect();
      db = mongoClient.db();
      // preload docs into cache
      const docs = await db.collection('bot_state').find({}).toArray();
      for (const d of docs) cache[d._id] = d.data;
      console.log('[info] storage: connected to MongoDB and preloaded state');
    } catch (e) {
      console.error('[error] storage.init (mongodb) failed:', e);
      throw e;
    }
  } else {
    // noop for file mode
    console.log('[info] storage: using filesystem fallback');
  }
}

async function load(name, defaultValue) {
  if (cache.hasOwnProperty(name)) return cache[name];
  if (useDb) {
    const doc = await db.collection('bot_state').findOne({ _id: name });
    const v = doc ? doc.data : defaultValue;
    cache[name] = v;
    return v;
  }

  const fp = filePathFor(name);
  try {
    if (fs.existsSync(fp)) {
      const raw = fs.readFileSync(fp, 'utf8');
      const parsed = raw.trim() ? JSON.parse(raw) : defaultValue;
      cache[name] = parsed;
      return parsed;
    } else {
      fs.writeFileSync(fp, JSON.stringify(defaultValue, null, 2));
      cache[name] = defaultValue;
      return defaultValue;
    }
  } catch (e) {
    console.error('[error] storage.load failed for', name, e);
    try { fs.writeFileSync(fp, JSON.stringify(defaultValue, null, 2)); } catch (er) {}
    cache[name] = defaultValue;
    return defaultValue;
  }
}

async function save(name, data) {
  cache[name] = data;
  if (useDb) {
    await db.collection('bot_state').updateOne({ _id: name }, { $set: { data, updated: new Date() } }, { upsert: true });
    return;
  }
  const fp = filePathFor(name);
  fs.writeFileSync(fp, JSON.stringify(data, null, 2));
}

async function close() {
  if (mongoClient) await mongoClient.close();
}

module.exports = { init, load, save, close };

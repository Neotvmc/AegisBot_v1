console.log("[Bot] Whatsapp Bot wird gestartet...");

// Save stats on exit
process.on('SIGINT', () => {
    console.log('[info] Saving group stats before exit...');
    saveGroupStats();
    saveAfkUsers();
    process.exit(0);
});

process.on('SIGTERM', () => {
    console.log('[info] Saving group stats before exit...');
    saveGroupStats();
    saveAfkUsers();
    process.exit(0);
});

process.on('uncaughtException', (err) => { 
    // Ignore common Puppeteer errors that don't affect functionality
    if (err.message && (err.message.includes('Execution context was destroyed') || 
                       err.message.includes('Protocol error') ||
                       err.message.includes('Target closed'))) {
        console.debug('[debug] Ignoring Puppeteer context error:', err.message);
        return;
    }
    console.error('[Fehler!] uncaughtException:', err); 
});
process.on('unhandledRejection', (reason, p) => { 
    // Ignore common Puppeteer errors that don't affect functionality
    if (reason && reason.message && (reason.message.includes('Execution context was destroyed') || 
                                   reason.message.includes('Protocol error') ||
                                   reason.message.includes('Target closed'))) {
        console.debug('[debug] Ignoring Puppeteer rejection:', reason.message);
        return;
    }
    console.error('[Fehler!] unhandledRejection:', reason); 
});

const { Client, LocalAuth } = require("whatsapp-web.js");
const qrcode = require("qrcode-terminal");
const fs = require("fs");
const econ = require('./economy/economy');

// Robustness: Override LocalAuth.logout to handle Windows EBUSY (file locked) errors
if (LocalAuth && LocalAuth.prototype && typeof LocalAuth.prototype.logout === 'function') {
    const originalLogout = LocalAuth.prototype.logout;
    LocalAuth.prototype.logout = async function(...args) {
        try {
            await originalLogout.apply(this, args);
            return;
        } catch (e) {
            const msg = e && (e.message || e.toString());
            if (msg && (msg.includes('EBUSY') || msg.includes('resource busy') || msg.includes('locked'))) {
                console.warn('[warn] LocalAuth.logout encountered EBUSY/locked file. Will retry manual removal with backoff.');
                const dir = this.userDataDir;
                if (!dir) return;

                // Try manual remove with exponential backoff
                for (let i = 0; i < 6; i++) {
                    try {
                        await fs.promises.rm(dir, { recursive: true, force: true });
                        console.warn('[warn] Session dir removed after retry');
                        return;
                    } catch (err) {
                        if (err && err.code === 'EBUSY') {
                            const wait = 100 * Math.pow(2, i); // 100,200,400...
                            await new Promise(r => setTimeout(r, wait));
                            continue;
                        }
                        console.error('[error] Unexpected error while removing session dir:', err);
                        throw err;
                    }
                }

                console.warn('[warn] Could not remove session dir due to persistent EBUSY; ignoring');
                return;
            }

            // rethrow other errors
            throw e;
        }
    };
}

let prefix = "/";
let warns = {};
let config = { prefix };

// Spam settings
const spamConfig = {
    windowMs: 7000, // time window in ms
    max: 5,         // max messages in window to consider as spam
    warnCooldownMs: 10000 // don't warn same user again within this cooldown
};
const spamTracker = {}; // { [groupId]: { [userId]: { timestamps: [], lastWarnAt: 0 } } }

// Config laden (persistenter Prefix)
if (fs.existsSync("config.json")) {
    try {
        const rawConfig = fs.readFileSync("config.json", "utf8");
        const parsed = rawConfig.trim() ? JSON.parse(rawConfig) : {};
        if (parsed.prefix) prefix = parsed.prefix;
        config = { ...config, ...parsed };
        // ensure groupPrefixes exists to support per-group prefixes
        if (!config.groupPrefixes) config.groupPrefixes = {};
        console.log('[debug] Lädt Datei config.json, prefix ist auf=', prefix);
    } catch (err) {
        console.error('[warn] Failed to parse config.json, resetting to default:', err);
        config = { prefix };
        fs.writeFileSync("config.json", JSON.stringify(config, null, 2));
    }
} else {
    // write default config
    fs.writeFileSync("config.json", JSON.stringify(config, null, 2));
} 

// Ensure default: in groups the bot only responds when mentioned unless disabled
if (typeof config.requireMentionInGroup === 'undefined') {
    config.requireMentionInGroup = true;
    saveConfig();
} 
// Ensure groupPrefixes exists (per-group prefix mapping)
if (typeof config.groupPrefixes === 'undefined') {
    config.groupPrefixes = {};
    saveConfig();
} 
// Ensure groupAutospam exists (per-group toggle for autospam)
if (typeof config.groupAutospam === 'undefined') {
    config.groupAutospam = {};
    saveConfig();
}
// Ensure groupWelcomeMessages exists (per-group welcome messages)
if (typeof config.groupWelcomeMessages === 'undefined') {
    config.groupWelcomeMessages = {};
    saveConfig();
}
// Ensure groupGoodbyeMessages exists (per-group goodbye messages)
if (typeof config.groupGoodbyeMessages === 'undefined') {
    config.groupGoodbyeMessages = {};
    saveConfig();
}
// Ensure groupRules exists (per-group rules)
if (typeof config.groupRules === 'undefined') {
    config.groupRules = {};
    saveConfig();
} 

// Warns laden (sicheres Laden, falls Datei leer/korrupt)
if (fs.existsSync("warns.json")) {
    try {
        const raw = fs.readFileSync("warns.json", "utf8");
        warns = raw.trim() ? JSON.parse(raw) : {};
    } catch (err) {
        console.error('[warn] Failed to parse warns.json, resetting to {}:', err);
        warns = {};
        fs.writeFileSync("warns.json", JSON.stringify(warns, null, 2));
    }
}

function saveWarns() {
    fs.writeFileSync("warns.json", JSON.stringify(warns, null, 2));
}

// Bot-level warns persistence (global, not per-group)
let botWarns = {}; // { [userId]: count }
if (fs.existsSync("botwarns.json")) {
    try {
        const raw = fs.readFileSync("botwarns.json", "utf8");
        botWarns = raw.trim() ? JSON.parse(raw) : {};
    } catch (err) {
        console.error('[warn] Failed to parse botwarns.json, resetting to {}:', err);
        botWarns = {};
        fs.writeFileSync("botwarns.json", JSON.stringify(botWarns, null, 2));
    }
} else {
    fs.writeFileSync("botwarns.json", JSON.stringify(botWarns, null, 2));
}

function saveBotWarns() {
    fs.writeFileSync("botwarns.json", JSON.stringify(botWarns, null, 2));
}

function saveConfig() {
    fs.writeFileSync("config.json", JSON.stringify(config, null, 2));
} 

// Registry persistence (registered users)
let registry = {}; // { [userId]: { name, registeredAt } }
if (fs.existsSync("registry.json")) {
    try {
        const raw = fs.readFileSync("registry.json", "utf8");
        registry = raw.trim() ? JSON.parse(raw) : {};
    } catch (err) {
        console.error('[warn] Failed to parse registry.json, resetting to {}:', err);
        registry = {};
        fs.writeFileSync("registry.json", JSON.stringify(registry, null, 2));
    }
} else {
    fs.writeFileSync("registry.json", JSON.stringify(registry, null, 2));
}
function saveRegistry() {
    fs.writeFileSync("registry.json", JSON.stringify(registry, null, 2));
}

// cached bot self id (lazy-resolved)
let botSelfId = null;

// Tempban-Persistenz und Scheduler (group-level tempbans) 
let tempbans = {}; // { [groupId]: [ { userId, unbanAt, attempts } ] }
const tempbanTimers = {}; // key: `${groupId}|${userId}` -> timeout

// Bot-level permanent bans (maintained in config.botBanned array)
// Bot-level temporary bans persisted separately
let botTempBans = []; // [ { userId, unbanAt } ]
const botTempTimers = {}; // key: userId -> timeout

// Lade tempbans sicher
if (fs.existsSync("tempbans.json")) {
    try {
        const raw = fs.readFileSync("tempbans.json", "utf8");
        tempbans = raw.trim() ? JSON.parse(raw) : {};
    } catch (err) {
        console.error('[warn] Failed to parse tempbans.json, resetting to {}:', err);
        tempbans = {};
        fs.writeFileSync("tempbans.json", JSON.stringify(tempbans, null, 2));
    }
} else {
    fs.writeFileSync("tempbans.json", JSON.stringify(tempbans, null, 2));
}

// Bot-tempbans persistent file
function loadBotTempBans() {
    try {
        if (fs.existsSync("bottempbans.json")) {
            const raw = fs.readFileSync("bottempbans.json", "utf8");
            botTempBans = raw.trim() ? JSON.parse(raw) : [];
        } else {
            fs.writeFileSync("bottempbans.json", JSON.stringify(botTempBans, null, 2));
        }
    } catch (e) {
        console.error('[warn] Failed to load bottempbans.json, resetting:', e && (e.message || e));
        botTempBans = [];
        fs.writeFileSync("bottempbans.json", JSON.stringify(botTempBans, null, 2));
    }
}

function saveBotTempBans() {
    fs.writeFileSync("bottempbans.json", JSON.stringify(botTempBans, null, 2));
}

function scheduleBotUnban(userId, unbanAt) {
    const key = userId;
    const delay = Math.max(0, unbanAt - Date.now());
    if (botTempTimers[key]) clearTimeout(botTempTimers[key]);
    botTempTimers[key] = setTimeout(() => {
        botTempBans = botTempBans.filter(b => b.userId !== userId);
        delete botTempTimers[key];
        saveBotTempBans();
        console.log('[info] Bot-tempban expired and removed for', userId);
    }, delay);
}

// load existing bot tempbans and schedule unbans
loadBotTempBans();
for (const b of botTempBans) {
    if (b && b.userId && b.unbanAt) {
        if (Date.now() >= b.unbanAt) {
            // expired; will be cleaned next save or at schedule
            continue;
        }
        scheduleBotUnban(b.userId, b.unbanAt);
    }
}

function saveTempbans() {
    fs.writeFileSync("tempbans.json", JSON.stringify(tempbans, null, 2));
}

// Group statistics tracking
let groupStats = {}; // { [groupId]: { messages: { [userId]: count }, totalMessages: number, joinDate: timestamp } }
if (fs.existsSync("groupStats.json")) {
    try {
        const raw = fs.readFileSync("groupStats.json", "utf8");
        groupStats = raw.trim() ? JSON.parse(raw) : {};
    } catch (err) {
        console.error('[warn] Failed to parse groupStats.json, resetting to {}:', err);
        groupStats = {};
        fs.writeFileSync("groupStats.json", JSON.stringify(groupStats, null, 2));
    }
} else {
    fs.writeFileSync("groupStats.json", JSON.stringify(groupStats, null, 2));
}

function saveGroupStats() {
    fs.writeFileSync("groupStats.json", JSON.stringify(groupStats, null, 2));
}

// AFK tracking
let afkUsers = {}; // { [userId]: { reason: string, since: timestamp, groupId: string } }
if (fs.existsSync("afkUsers.json")) {
    try {
        const raw = fs.readFileSync("afkUsers.json", "utf8");
        afkUsers = raw.trim() ? JSON.parse(raw) : {};
    } catch (err) {
        console.error('[warn] Failed to parse afkUsers.json, resetting to {}:', err);
        afkUsers = {};
        fs.writeFileSync("afkUsers.json", JSON.stringify(afkUsers, null, 2));
    }
} else {
    fs.writeFileSync("afkUsers.json", JSON.stringify(afkUsers, null, 2));
}

function saveAfkUsers() {
    fs.writeFileSync("afkUsers.json", JSON.stringify(afkUsers, null, 2));
}

// Mutes (stummgeschaltete Nutzer) mit Persistenz
let mutes = {}; // { [groupId]: [ { userId, unmuteAt } ] }
const muteTimers = {}; // key: `${groupId}|${userId}` -> timeout

if (fs.existsSync("mutes.json")) {
    try {
        const raw = fs.readFileSync("mutes.json", "utf8");
        mutes = raw.trim() ? JSON.parse(raw) : {};
    } catch (err) {
        console.error('[warn] Failed to parse mutes.json, resetting to {}:', err);
        mutes = {};
        fs.writeFileSync("mutes.json", JSON.stringify(mutes, null, 2));
    }
} else {
    fs.writeFileSync("mutes.json", JSON.stringify(mutes, null, 2));
}

function saveMutes() {
    fs.writeFileSync("mutes.json", JSON.stringify(mutes, null, 2));
}

function scheduleUnmute(groupId, userId, unmuteAt) {
    const key = `${groupId}|${userId}`;
    if (muteTimers[key]) clearTimeout(muteTimers[key]);
    const delay = Math.max(0, unmuteAt - Date.now());
    muteTimers[key] = setTimeout(async () => {
        try {
            // remove from store
            if (mutes[groupId]) {
                mutes[groupId] = mutes[groupId].filter(e => e.userId !== userId);
                if (mutes[groupId].length === 0) delete mutes[groupId];
                saveMutes();
            }
            // try to notify group
            const chat = await client.getChatById(groupId);
            try {
                const r = await resolveMention(userId);
                await chat.sendMessage(`🔓 @${r.name} wurde entsperrt (Mute abgelaufen).`, { mentions: r.contact ? [r.contact] : [] });
            } catch (e) {
                const fb = registry[userId] && registry[userId].name ? ('@'+registry[userId].name) : ('<@'+userId+'>');
                await chat.sendMessage(`🔓 ${fb} wurde entsperrt (Mute abgelaufen).`);
            }
        } catch (e) {
            console.error('[error] scheduleUnmute failed:', e);
        } finally {
            delete muteTimers[key];
        }
    }, delay);
}

const TEMPBAN_MAX_RETRIES = 5;
const TEMPBAN_RETRY_INTERVAL_MS = 60 * 1000; // 1 minute

function scheduleUnban(groupId, userId, unbanAt, attempts = 0) {
    const key = `${groupId}|${userId}`;
    if (tempbanTimers[key]) {
        clearTimeout(tempbanTimers[key]);
    }

    const now = Date.now();
    let delay = unbanAt - now;
    if (delay < 0) delay = 0;

    tempbanTimers[key] = setTimeout(async () => {
        try {
            const chat = await client.getChatById(groupId);
            // Try to add participant
            try {
                const res = await chat.addParticipants([userId]);
                // consider success if no exception and res not a string error
                console.log('[debug] tempban unban addParticipants result:', res);
                try {
                    const r = await resolveMention(userId);
                    await chat.sendMessage(`✅ @${r.name} wurde nach temporärem Bann wieder zur Gruppe hinzugefügt.`, { mentions: r.contact ? [r.contact] : [] });
                } catch (e) {
                    const fallback = registry[userId] && registry[userId].name ? registry[userId].name : userId.replace(/@.*/, '');
                    await chat.sendMessage(`✅ ${fallback} wurde nach temporärem Bann wieder zur Gruppe hinzugefügt.`);
                }
                // remove from tempbans
                if (tempbans[groupId]) {
                    tempbans[groupId] = tempbans[groupId].filter(e => e.userId !== userId);
                    if (tempbans[groupId].length === 0) delete tempbans[groupId];
                    saveTempbans();
                }
                clearTimeout(tempbanTimers[key]);
                delete tempbanTimers[key];
            } catch (err) {
                console.error('[error] tempban unban add failed:', err);
                if (attempts < TEMPBAN_MAX_RETRIES) {
                    // update attempts in store
                    tempbans[groupId] = tempbans[groupId] || [];
                    const entry = tempbans[groupId].find(e => e.userId === userId);
                    if (entry) { entry.attempts = attempts + 1; saveTempbans(); }
                    // retry later
                    tempbanTimers[key] = setTimeout(() => scheduleUnban(groupId, userId, Date.now() + TEMPBAN_RETRY_INTERVAL_MS, attempts + 1), TEMPBAN_RETRY_INTERVAL_MS);
                } else {
                    console.warn('[warn] tempban unban failed after max retries, giving up for', userId, groupId);
                }
            }
        } catch (e) {
            console.error('[error] tempban unban failed to get chat:', e);
            if (attempts < TEMPBAN_MAX_RETRIES) {
                tempbanTimers[key] = setTimeout(() => scheduleUnban(groupId, userId, Date.now() + TEMPBAN_RETRY_INTERVAL_MS, attempts + 1), TEMPBAN_RETRY_INTERVAL_MS);
            }
        }
    }, delay);
}


const client = new Client({
    authStrategy: new LocalAuth()
});

client.on("qr", qr => {
    qrcode.generate(qr, { small: true });
});

client.on("ready", () => {
    console.log("WhatsApp Bot ist bereit!");
    
    // Initialize premium users
    initializePremiumUsers();
    
    // Schedule any pending tempbans loaded from disk
    try {
        for (const [gid, entries] of Object.entries(tempbans)) {
            for (const e of entries) {
                if (e && e.userId && e.unbanAt) {
                    scheduleUnban(gid, e.userId, e.unbanAt, e.attempts || 0);
                }
            }
        }
    } catch (e) {
        console.error('[error] scheduling pending tempbans failed:', e);
    }

    // Schedule pending mutes
    try {
        for (const [gid, entries] of Object.entries(mutes)) {
            for (const e of entries) {
                if (e && e.userId && e.unmuteAt) {
                    scheduleUnmute(gid, e.userId, e.unmuteAt);
                }
            }
        }
    } catch (e) {
        console.error('[error] scheduling pending mutes failed:', e);
    }
});

// Handle when bot joins a group
client.on("group_join", async (notification) => {
    try {
        const groupId = notification.id._serialized;
        console.log('[debug] Bot joined group:', groupId);
        
        // Wait a bit for the group to be fully initialized
        await new Promise(resolve => setTimeout(resolve, 2000));
        
        try {
            const group = await client.getChatById(groupId);
            
            // Check if custom welcome message exists
            const customWelcome = config.groupWelcomeMessages && config.groupWelcomeMessages[groupId];
            
            if (customWelcome) {
                // Send custom welcome message
                await group.sendMessage(customWelcome);
            } else {
                // Send default welcome message
                await group.sendMessage(formatSmartBotMessage('Willkommen', [
                    '👋 *Hey, ich bin AegisBot!*',
                    '',
                    '📝 *Erste Schritte:*',
                    '1️⃣ Alle Nutzer (auch Admins) müssen sich registrieren',
                    '2️⃣ Verwende: /register <dein_name>',
                    '3️⃣ Danach kannst du alle Bot-Befehle nutzen',
                    '',
                    '📋 *Wichtige Befehle:*',
                    '• /menu - Alle verfügbaren Befehle',
                    '• /dsgvo - Datenschutzerklärung',
                    '• /agb - Allgemeine Geschäftsbedingungen',
                    '• /setprefix <prefix> - Gruppenprefix ändern (Admin)',
                    '',
                    '🎉 _Viel Spaß mit AegisBot!_'
                ], '🤖 AegisBot'));
            }
            
            // Set antispam to OFF for new groups
            if (!config.groupAutospam) config.groupAutospam = {};
            config.groupAutospam[groupId] = false;
            saveConfig();
            
            // Initialize group stats
            if (!groupStats[groupId]) {
                groupStats[groupId] = {
                    messages: {},
                    totalMessages: 0,
                    joinDate: new Date().toISOString()
                };
                saveGroupStats();
            }
            
            console.log('[debug] Welcome message sent to group:', groupId);
        } catch (e) {
            console.error('[error] Failed to send welcome message to group:', groupId, e);
        }
    } catch (e) {
        console.error('[error] group_join event handler failed:', e);
    }
});

// Handle group updates (user joins/leaves)
client.on("group_update", async (notification) => {
    try {
        if (!notification.id || !notification.id._serialized) return;
        
        const groupId = notification.id._serialized;
        const participants = notification.participants || [];
        
        // Check if this is a join or leave event
        const isJoin = notification.action === 'add' || (notification.participants && notification.participants.length > 0);
        const isLeave = notification.action === 'remove';
        
        if (isJoin && participants.length > 0) {
            // User(s) joined
            for (const participant of participants) {
                const userId = participant.id ? participant.id._serialized : participant;
                
                // Skip if it's the bot itself
                if (userId === (botSelfId || (await client.info).wid._serialized)) continue;
                
                const customWelcome = config.groupWelcomeMessages && config.groupWelcomeMessages[groupId];
                
                if (customWelcome) {
                    try {
                        const group = await client.getChatById(groupId);
                        const contact = await client.getContactById(userId);
                        const welcomeMsg = customWelcome.replace(/{user}/g, contact.pushname || contact.number || userId)
                                                         .replace(/{mention}/g, `@${userId}`);
                        
                        await group.sendMessage(welcomeMsg, { mentions: [contact] });
                    } catch (e) {
                        console.error('[error] Failed to send custom welcome to user:', e);
                    }
                }
            }
        } else if (isLeave && participants.length > 0) {
            // User(s) left
            for (const participant of participants) {
                const userId = participant.id ? participant.id._serialized : participant;
                
                const customGoodbye = config.groupGoodbyeMessages && config.groupGoodbyeMessages[groupId];
                
                if (customGoodbye) {
                    try {
                        const group = await client.getChatById(groupId);
                        const contact = await client.getContactById(userId);
                        const goodbyeMsg = customGoodbye.replace(/{user}/g, contact.pushname || contact.number || userId)
                                                        .replace(/{mention}/g, `@${userId}`);
                        
                        await group.sendMessage(goodbyeMsg, { mentions: [contact] });
                    } catch (e) {
                        console.error('[error] Failed to send custom goodbye to user:', e);
                    }
                }
            }
        }
    } catch (e) {
        console.error('[error] group_update handler failed:', e);
    }
});

// Helper function to format bot messages with elegant design
function formatBotMessage(title, content, footer = null) {
    const lines = [];
    lines.push('+-------------------------+');
    lines.push(`|    🤖 AegisBot ${title}    |`);
    lines.push('+-------------------------+');
    lines.push('');
    
    if (Array.isArray(content)) {
        lines.push(...content);
    } else {
        lines.push(content);
    }
    
    lines.push('');
    lines.push('---------------------------');
    lines.push(footer || '© Powered by AegisBot');
    
    return lines.join('\n');
}

// Helper function to automatically choose between standard and premium message format
function formatSmartBotMessage(title, content, footer = null, userId = null) {
    // Check if user is premium
    if (userId && econ.isPremium(userId)) {
        const userFrame = econ.getPremiumFrame(userId);
        return formatPremiumBotMessage(title, content, footer, userFrame);
    } else {
        return formatBotMessage(title, content, footer);
    }
}

// Helper function to format PREMIUM bot messages with special design
function formatPremiumBotMessage(title, content, footer = null, design = 1) {
    const lines = [];
    
    if (design === 1) {
        // Design 1: Diamond Premium Frame (Original)
        lines.push('◆◇◆◇◆◇◆◇◆◇◆◇◆◇◆◇◆◇◆◇◆◇◆◇◆◇◆');
        lines.push(`◇  💎 AegisBot Premium ${title}  ◇`);
        lines.push('◆◇◆◇◆◇◆◇◆◇◆◇◆◇◆◇◆◇◆◇◆◇◆◇◆◇◆');
        lines.push('');
        
        if (Array.isArray(content)) {
            lines.push(...content);
        } else {
            lines.push(content);
        }
        
        lines.push('');
        lines.push('◇◆◇◆◇◆◇◆◇◆◇◆◇◆◇◆◇◆◇◆◇◆◇◆◇◆◇');
        lines.push(footer || '💎 Diamond Premium by AegisBot');
        
    } else if (design === 2) {
        // Design 2: Golden Luxury Frame
        lines.push('★═══════════════════════════★');
        lines.push(`║  🏆 AegisBot Gold ${title}  ║`);
        lines.push('★═══════════════════════════★');
        lines.push('');
        
        if (Array.isArray(content)) {
            lines.push(...content);
        } else {
            lines.push(content);
        }
        
        lines.push('');
        lines.push('═══════════════════════════');
        lines.push(footer || '🏆 Golden Luxury by AegisBot');
        
    } else if (design === 3) {
        // Design 3: Royal Crown Frame
        lines.push('♔♕♔♕♔♕♔♕♔♕♔♕♔♕♔♕♔♕♔♕♔♕♔♕♔♕♔');
        lines.push(`♕  👑 AegisBot Royal ${title}  ♕`);
        lines.push('♔♕♔♕♔♕♔♕♔♕♔♕♔♕♔♕♔♕♔♕♔♕♔♕♔♕♔');
        lines.push('');
        
        if (Array.isArray(content)) {
            lines.push(...content);
        } else {
            lines.push(content);
        }
        
        lines.push('');
        lines.push('♕♔♕♔♕♔♕♔♕♔♕♔♕♔♕♔♕♔♕♔♕♔♕♔♕♔♕');
        lines.push(footer || '👑 Royal Crown by AegisBot');
        
    } else if (design === 4) {
        // Design 4: Neon Cyber Frame
        lines.push('▓▒░▓▒░▓▒░▓▒░▓▒░▓▒░▓▒░▓▒░▓▒░▓▒░▓▒░▓▒░▓');
        lines.push(`░  ⚡ AegisBot Cyber ${title}  ░`);
        lines.push('▓▒░▓▒░▓▒░▓▒░▓▒░▓▒░▓▒░▓▒░▓▒░▓▒░▓▒░▓▒░▓');
        lines.push('');
        
        if (Array.isArray(content)) {
            lines.push(...content);
        } else {
            lines.push(content);
        }
        
        lines.push('');
        lines.push('░▒▓░▒▓░▒▓░▒▓░▒▓░▒▓░▒▓░▒▓░▒▓░▒▓░▒▓░▒▓░');
        lines.push(footer || '⚡ Cyber Neon by AegisBot');
        
    } else if (design === 5) {
        // Design 5: Mystic Stars Frame
        lines.push('✦✧✦✧✦✧✦✧✦✧✦✧✦✧✦✧✦✧✦✧✦✧✦✧✦✧✦');
        lines.push(`✧  ✨ AegisBot Mystic ${title}  ✧`);
        lines.push('✦✧✦✧✦✧✦✧✦✧✦✧✦✧✦✧✦✧✦✧✦✧✦✧✦✧✦');
        lines.push('');
        
        if (Array.isArray(content)) {
            lines.push(...content);
        } else {
            lines.push(content);
        }
        
        lines.push('');
        lines.push('✧✦✧✦✧✦✧✦✧✦✧✦✧✦✧✦✧✦✧✦✧✦✧✦✧✦✧');
        lines.push(footer || '✨ Mystic Stars by AegisBot');
    }
    
    return lines.join('\n');
}

// Helper function to calculate if a user is premium
function calculateIsPremium(authorId) {
    try {
        return econ.isPremium(authorId);
    } catch (e) {
        console.error('[error] calculateIsPremium failed:', e);
        return false;
    }
}

// Helper function to determine user rank
function getUserRank(isOwner, isCoOwner, isModerator, isTrialModerator, isGroupAdmin, isPremium) {
    if (isOwner) return '👑 Owner';
    if (isCoOwner) return '🤝 Co-Owner';
    if (isModerator) return '🛡️ Moderator';
    if (isTrialModerator) return '🔰 Trial Moderator';
    if (isGroupAdmin) return '⚡ Admin';
    if (isPremium) return '💎 Premium';
    return '👤 User';
}

// Initialize premium users on bot startup
function initializePremiumUsers() {
    try {
        // Add +49 1590 6214146 as premium user
        const premiumUserId = '4915906214146@c.us';
        console.log('[info] Setting premium status for', premiumUserId);
        econ.setPremium(premiumUserId, true);
        console.log('[info] Premium status successfully set for', premiumUserId);
    } catch (e) {
        console.error('[error] Failed to initialize premium users:', e);
    }
}

client.on("message", async msg => {
    const chat = await msg.getChat();

    // EARLY CHECK: Bot shutdown status - check before any processing
    try {
        let botShutdown = {};
        if (fs.existsSync('botShutdown.json')) {
            const raw = fs.readFileSync('botShutdown.json', 'utf8');
            botShutdown = raw.trim() ? JSON.parse(raw) : {};
        }

        if (botShutdown.isShutdown) {
            // Only allow trial mod+ to use commands when bot is shutdown
            const authorId = normalizeId(msg.author) || normalizeId(msg.from);
            
            // Quick role check for shutdown bypass
            let canBypassShutdown = false;
            if (config && config.owner && authorId) {
                const ownerNormalized = normalizeId(config.owner);
                if (ownerNormalized === authorId) canBypassShutdown = true;
            }
            if (!canBypassShutdown && config && config.coOwner && authorId) {
                const coOwners = Array.isArray(config.coOwner) ? config.coOwner : [config.coOwner];
                for (let co of coOwners) {
                    const coNormalized = normalizeId(co);
                    if (coNormalized === authorId) {
                        canBypassShutdown = true;
                        break;
                    }
                }
            }
            if (!canBypassShutdown && config && config.moderators && authorId) {
                const moderators = Array.isArray(config.moderators) ? config.moderators : [config.moderators];
                for (let mod of moderators) {
                    const modNormalized = normalizeId(mod);
                    if (modNormalized === authorId) {
                        canBypassShutdown = true;
                        break;
                    }
                }
            }
            if (!canBypassShutdown && config && config.trialModerators && authorId) {
                const trialMods = Array.isArray(config.trialModerators) ? config.trialModerators : [config.trialModerators];
                for (let trial of trialMods) {
                    const trialNormalized = normalizeId(trial);
                    if (trialNormalized === authorId) {
                        canBypassShutdown = true;
                        break;
                    }
                }
            }

            // If user cannot bypass shutdown, ignore ALL messages (not just commands)
            if (!canBypassShutdown) {
                return; // Completely ignore the message
            }
        }
    } catch (e) {
        console.debug('[debug] Early shutdown check failed:', e);
    }

    // Allow private chats too (process messages from both groups and private chats)

    // Command Parsing: accept configured prefix or common alternate prefixes (so users can use $, !, . as well)
    const rawBody = (typeof msg.body === 'string') ? msg.body : '';
    // Determine group id for per-group prefix lookup
    const groupId = chat && chat.id && chat.id._serialized ? chat.id._serialized : (chat.id ? String(chat.id) : '');
    // effective prefix: group-specific if set, otherwise global config or fallback
    const effectivePrefix = (chat.isGroup && config.groupPrefixes && config.groupPrefixes[groupId]) ? config.groupPrefixes[groupId] : (config.prefix || prefix);

    let usedPrefix = null;
    let isCommand = false;
    let args = [];
    let command = null;

    // primary: configured (effective) prefix ONLY - do not accept alternative prefixes
    if (rawBody.startsWith(effectivePrefix)) {
        usedPrefix = effectivePrefix;
        isCommand = true;
    }

    if (isCommand && usedPrefix) {
        args = rawBody.slice(usedPrefix.length).trim().split(/ +/);
        command = (args.shift() || '').toLowerCase();
    }

    // Track whether a command handler sent a reply; wrap msg.reply for this message to set handled=true
    let __handled = false;
    try {
        const __originalReply = msg.reply.bind(msg);
        msg.reply = async (...a) => {
            __handled = true;
            try { return await __originalReply(...a); } catch (e) { __handled = true; throw e; }
        };
    } catch (e) {
        console.error('[error] failed to wrap msg.reply for handled detection:', e);
    }

    // Debug: log incoming message type
    console.debug('[debug] New message:', { fromMe: msg.fromMe, isCommand, author: msg.author, from: msg.from });

    // groupId was computed earlier above for prefix handling

    // If this is a private chat, ensure no leftover spam-tracker entry exists for this id
    try {
        if (!chat.isGroup && spamTracker[groupId]) delete spamTracker[groupId];
    } catch (e) {}

    // Gruppe initialisieren
    if (!warns[groupId]) warns[groupId] = {};

    // ping handling moved to centralized dispatch (below) to respect mention settings



    // helper: Prüfe, ob Absender Gruppenadmin ist (robust, mehrere Teilnehmer-Formate)
    const normalizeId = (id) => {
        if (!id) return '';
        if (typeof id === 'string') return id;
        if (id._serialized) return id._serialized;
        if (id.id && id.id._serialized) return id.id._serialized;
        return '';
    };

    // Versuche, Kontaktinfo des Absenders zu holen (wichtig, weil msg.author manchmal '@lid' ist)
    let authorContact = null;
    try {
        authorContact = await msg.getContact();
    } catch (e) {
        console.warn('[warn] msg.getContact() failed:', e && (e.message || e));
    }

    // Hilfs-Funktion: löst eine @lid ID auf eine @c.us ID im Browser-Kontext (falls möglich)
    const resolveLidToCjid = async (lid) => {
        if (!lid || !lid.includes('@lid')) return null;
        try {
            // Check if client and pupPage are available
            if (!client || !client.pupPage) return null;
            
            const res = await client.pupPage.evaluate((lid) => {
                try {
                    // Check if WhatsApp Store is available
                    if (!window.Store || !window.Store.WidFactory || !window.Store.LidUtils) return null;
                    
                    const wid = window.Store.WidFactory.createWid(lid);
                    const phone = window.Store.LidUtils.getPhoneNumber(wid);
                    if (!phone) return null;
                    if (typeof phone === 'string') return phone.endsWith('@c.us') ? phone : phone + '@c.us';
                    if (phone._serialized) return phone._serialized;
                    if (phone.id && phone.id._serialized) return phone.id._serialized;
                    return null;
                } catch (e) {
                    return null;
                }
            }, lid);
            return res;
        } catch (e) {
            // Ignore Puppeteer context errors
            if (e.message && (e.message.includes('Execution context was destroyed') || 
                             e.message.includes('Protocol error') ||
                             e.message.includes('Target closed'))) {
                console.debug('[debug] Puppeteer context error in resolveLidToCjid, ignoring:', e.message);
            }
            return null;
        }
    };

    // Helper: resolve a jid to a human-friendly name and Contact object for mentions
    async function resolveMention(jid) {
        if (!jid || typeof jid !== 'string') return { name: String(jid || ''), contact: null };
        try {
            // Normalize simple numeric IDs and try to resolve known @lid values
            let normalized = jid;
            if (/^\d+$/.test(normalized)) normalized = normalized + '@c.us';
            if (normalized.includes('@lid')) {
                const resolved = await resolveLidToCjid(normalized).catch(() => null);
                if (resolved) normalized = resolved;
            }

            console.debug('[debug] resolveMention: processing', jid, '-> normalized:', normalized);

            // Try to get the actual contact from WhatsApp
            let contact = null;
            try {
                contact = await client.getContactById(normalized);
                console.debug('[debug] resolveMention: got contact', contact.id._serialized);
            } catch (e) {
                console.debug('[debug] resolveMention: getContactById failed, using fallback');
                contact = null;
            }

            const name = contact ? (contact.pushname || contact.name || normalized.replace(/@.*/, '')) : 
                         (registry[jid] && registry[jid].name ? registry[jid].name : normalized.replace(/@.*/, ''));
            
            console.debug('[debug] resolveMention: final result - name:', name, 'has contact:', !!contact);
            return { name, contact };
        } catch (e) {
            console.debug('[debug] resolveMention failed for', jid, ':', e.message);
            const fallbackName = registry[jid] && registry[jid].name ? registry[jid].name : jid.replace(/@.*/, '');
            return { name: fallbackName, contact: null };
        }
    }

    // Bestimme authorId; bevorzugt Kontakt-ID wenn vorhanden (z.B. '491...'@c.us)
    let authorId = normalizeId(authorContact && authorContact.id) || normalizeId(msg.author) || normalizeId(msg.from);

    // Wenn wir eine @lid haben, versuche sie in eine @c.us umzuwandeln
    if (authorId && authorId.includes('@lid')) {
        const resolved = await resolveLidToCjid(authorId);
        if (resolved) {
            console.log('[debug] resolved author @lid ->', resolved);
            authorId = resolved;
        } else {
            console.log('[debug] could not resolve author @lid to c.us');
        }
    }

    // Falls die Nachricht von diesem Gerät gesendet wurde (du bist "der Bot"), verwende die eigene ID
    if (msg.fromMe) {
        try {
            let selfId = (client.info && client.info.wid && client.info.wid._serialized) || null;
            if (!selfId) {
                try {
                    // Check if client and pupPage are available
                    if (client && client.pupPage) {
                        const wid = await client.pupPage.evaluate(() => {
                            try {
                                // Check if WhatsApp Store is available
                                if (!window.Store || !window.Store.User) return null;
                                return window.Store.User.getMaybeMePnUser() || window.Store.User.getMaybeMeLidUser();
                            } catch (e) { return null; }
                        });
                        if (wid) selfId = (wid._serialized) ? wid._serialized : (typeof wid === 'string' ? wid : null);
                    }
                } catch (e) {
                    // Ignore Puppeteer context errors
                    if (e.message && (e.message.includes('Execution context was destroyed') || 
                                     e.message.includes('Protocol error') ||
                                     e.message.includes('Target closed'))) {
                        console.debug('[debug] Puppeteer context error getting selfId, ignoring:', e.message);
                    }
                }
            }

            if (selfId) {
                console.log('[debug] message.fromMe detected, using selfId:', selfId);
                authorId = selfId;
                // Versuche, Kontaktinfo des eigenen Accounts zu holen
                try {
                    authorContact = await client.getContactById(selfId).catch(() => null);
                } catch (e) {
                    authorContact = null;
                }
            } else {
                console.log('[debug] message.fromMe but could not determine selfId');
            }
        } catch (e) {
            console.error('[error] Fehler beim Ermitteln der eigenen ID für msg.fromMe:', e);
        }
    }

    // participants kann verschiedene Formen haben (Array, Collection, Objekt)
    let participants = chat.participants || chat.groupMetadata?.participants;
    try {
        if (participants && typeof participants.serialize === 'function') {
            participants = participants.serialize();
        }
        if (participants && !Array.isArray(participants) && typeof participants === 'object') {
            participants = Object.values(participants);
        }
    } catch (e) {
        console.error('[error] beim Normalisieren der Teilnehmer:', e);
    }

    let isGroupAdmin = false;

    const jidToNumber = (jid) => {
        const s = normalizeId(jid);
        return s ? s.replace(/[^0-9]/g, '') : '';
    };

    const authorBare = jidToNumber(authorId);

    // Primary: check participants array (match by full jid or bare number)
    if (participants && Array.isArray(participants)) {
        isGroupAdmin = participants.some(p => {
            const pid = normalizeId(p.id || p);
            const pidBare = jidToNumber(pid);
            const matches = (pid === authorId) || (pidBare && authorBare && pidBare === authorBare);
            const adminFlag = p.isAdmin || p.isSuperAdmin || p.admin === 'admin' || p.role === 'admin' || p.admin === 'superadmin';
            if (matches && adminFlag) {
                console.log('[debug] Admin-Check: matched participant entry', { pid, pidBare, authorId, authorBare, adminFlag });
                return true;
            }
            return false;
        });
    }

    // Secondary: try groupMetadata map lookup (some versions expose a Map keyed by serialized ids)
    if (!isGroupAdmin) {
        try {
            const gmParts = chat.groupMetadata && chat.groupMetadata.participants;
            if (gmParts && typeof gmParts.get === 'function') {
                // direct key lookup
                const direct = gmParts.get(authorId) || gmParts.get(authorBare) || gmParts.get(authorBare + '@c.us');
                if (direct) {
                    const adminFlag = direct.isAdmin || direct.isSuperAdmin || direct.admin === 'admin' || direct.role === 'admin' || direct.admin === 'superadmin';
                    if (adminFlag) {
                        console.log('[debug] Admin-Check: matched groupMetadata.get(authorId)');
                        isGroupAdmin = true;
                    }
                } else {
                    // iterate and compare bare numbers
                    for (const v of gmParts.values()) {
                        const pid = normalizeId(v.id || v);
                        const pidBare = jidToNumber(pid);
                        if (pidBare && authorBare && pidBare === authorBare) {
                            const adminFlag = v.isAdmin || v.isSuperAdmin || v.admin === 'admin' || v.role === 'admin' || v.admin === 'superadmin';
                            if (adminFlag) {
                                console.log('[debug] Admin-Check: matched groupMetadata iteration', { pid, pidBare });
                                isGroupAdmin = true;
                                break;
                            }
                        }
                    }
                }
            }
        } catch (e) {
            console.error('[error] Error reading groupMetadata participants for admin check:', e);
        }
    }

    // Tertiary fallback: compare author's number to chat.owner
    if (!isGroupAdmin) {
        try {
            if (chat.owner) {
                const ownerId = normalizeId(chat.owner);
                const ownerBare = jidToNumber(ownerId);
                if (ownerId === authorId || (ownerBare && authorBare && ownerBare === authorBare)) {
                    console.log('[debug] Admin-Check: matched chat.owner');
                    isGroupAdmin = true;
                }
            }
        } catch (e) {
            console.error('[error] Fallback check (chat.owner) failed:', e);
        }
    }

    // Owner override: config.owner grants full access regardless of group admin
    let isOwner = false;
    let isCoOwner = false;
    let isModerator = false;
    let isTrialModerator = false;
    try {
        if (config && config.owner) {
            let confOwner = config.owner;
            if (typeof confOwner !== 'string') confOwner = String(confOwner);
            confOwner = confOwner.trim();
            // if bare digits, append @c.us
            if (/^\d+$/.test(confOwner)) confOwner = confOwner + '@c.us';
            const ownerNormalized = normalizeId(confOwner) || confOwner;
            const ownerBare = jidToNumber(ownerNormalized);
            if (ownerNormalized === authorId || (ownerBare && authorBare && ownerBare === authorBare)) {
                isOwner = true;
                isGroupAdmin = true; // owner may act as admin anywhere
                console.log('[debug] Owner-Check: matched owner, granting admin rights', { owner: ownerNormalized, authorId });
            }
        }

        // Co-owner support: config.coOwner can be a string or array
        if (config && config.coOwner) {
            let confCo = config.coOwner;
            const arr = Array.isArray(confCo) ? confCo : [confCo];
            for (let co of arr) {
                try {
                    if (typeof co !== 'string') co = String(co);
                    co = co.trim();
                    if (/^\d+$/.test(co)) co = co + '@c.us';
                    const coNormalized = normalizeId(co) || co;
                    const coBare = jidToNumber(coNormalized);
                    if (coNormalized === authorId || (coBare && authorBare && coBare === authorBare)) {
                        isCoOwner = true;
                        console.log('[debug] CoOwner-Check: matched co-owner', { co: coNormalized, authorId });
                        break;
                    }
                } catch (e2) {
                    console.error('[error] co-owner normalization failed:', e2 && (e2.message || e2));
                }
            }
        }

        // Moderator support: config.moderators is an array of ids
        if (config && config.moderators) {
            let confMods = config.moderators;
            const arr = Array.isArray(confMods) ? confMods : [confMods];
            for (let mod of arr) {
                try {
                    if (typeof mod !== 'string') mod = String(mod);
                    mod = mod.trim(); if (/^\d+$/.test(mod)) mod = mod + '@c.us';
                    const modNormalized = normalizeId(mod) || mod;
                    const modBare = jidToNumber(modNormalized);
                    if (modNormalized === authorId || (modBare && authorBare && modBare === authorBare)) {
                        isModerator = true;
                        console.log('[debug] Moderator-Check: matched moderator', { mod: modNormalized, authorId });
                        break;
                    }
                } catch (e3) {
                    console.error('[error] moderator normalization failed:', e3 && (e3.message || e3));
                }
            }
        }

        // Trial Moderator support: config.trialModerators is an array of ids
        if (config && config.trialModerators) {
            let confTrialMods = config.trialModerators;
            const arr = Array.isArray(confTrialMods) ? confTrialMods : [confTrialMods];
            for (let trialMod of arr) {
                try {
                    if (typeof trialMod !== 'string') trialMod = String(trialMod);
                    trialMod = trialMod.trim(); if (/^\d+$/.test(trialMod)) trialMod = trialMod + '@c.us';
                    const trialModNormalized = normalizeId(trialMod) || trialMod;
                    const trialModBare = jidToNumber(trialModNormalized);
                    if (trialModNormalized === authorId || (trialModBare && authorBare && trialModBare === authorBare)) {
                        isTrialModerator = true;
                        console.log('[debug] TrialModerator-Check: matched trial moderator', { trialMod: trialModNormalized, authorId });
                        break;
                    }
                } catch (e4) {
                    console.error('[error] trial moderator normalization failed:', e4 && (e4.message || e4));
                }
            }
        }
    } catch (e) {
        console.error('[error] owner/co-owner/moderator check failed:', e);
    }

    if (!isGroupAdmin) {
        // Ausführliche Debug-Info für den Fall, dass Admin nicht erkannt wird
        try {
            console.log('[debug] Admin-Check fehlgeschlagen. msg.author=', msg.author, 'msg.from=', msg.from, 'msg.fromMe=', msg.fromMe, 'authorId=', authorId, 'authorBare=', authorBare, 'chat.id=', normalizeId(chat.id));
            console.log('[debug] raw participants:', participants);
            const partInfo = (participants && Array.isArray(participants)) ? participants.map(p => ({ id: normalizeId(p.id||p), rawId: p.id, isAdmin: !!p.isAdmin, isSuperAdmin: !!p.isSuperAdmin, adminField: p.admin, roleField: p.role })) : [];
            console.log('[debug] normalized participants:', partInfo);
        } catch (e) {
            console.error('[error] Admin-Check failed to log participants:', e);
        }
    }

    // VERBOSE DEBUG: log parsed command, args, authorId and admin state for troubleshooting
    try {
        console.debug('[debug] parsed_command', { isCommand, usedPrefix, command, args, authorId, authorBare, isGroupAdmin, chatIsGroup: !!chat.isGroup, mentionedIds: msg.mentionedIds, body: rawBody });
    } catch (e) {
        console.error('[error] failed to log parsed_command:', e);
    }

    // --- Mention / command normalization ---
    try {
        // lazily determine and cache our own WhatsApp id for mention checks
        if (!botSelfId) {
            try {
                botSelfId = (client.info && client.info.wid && client.info.wid._serialized) || null;
                if (!botSelfId) {
                    try {
                        // Check if client and pupPage are available
                        if (client && client.pupPage) {
                            const wid = await client.pupPage.evaluate(() => {
                                try { 
                                    // Check if WhatsApp Store is available
                                    if (!window.Store || !window.Store.User) return null;
                                    return window.Store.User.getMaybeMePnUser() || window.Store.User.getMaybeMeLidUser(); 
                                } catch (e) { return null; }
                            });
                            if (wid) botSelfId = (wid._serialized) ? wid._serialized : (typeof wid === 'string' ? wid : null);
                        }
                    } catch (e) {
                        // Ignore Puppeteer context errors
                        if (e.message && (e.message.includes('Execution context was destroyed') || 
                                         e.message.includes('Protocol error') ||
                                         e.message.includes('Target closed'))) {
                            console.debug('[debug] Puppeteer context error getting botSelfId, ignoring:', e.message);
                        } else {
                            console.debug('[debug] failed to determine botSelfId:', e && (e.message || e));
                        }
                    }
                }
            } catch (e) {
                console.debug('[debug] failed to determine botSelfId:', e && (e.message || e));
            }
        }

        const mentions = msg.mentionedIds || [];
        const botMentioned = botSelfId && mentions && mentions.includes(botSelfId);

        // If configured, require that group commands mention the bot explicitly
        if (chat.isGroup && config.requireMentionInGroup) {
            if (!botMentioned) {
                // If the message used a prefix, allow it (prefix implies command intent); otherwise ignore
                if (isCommand) {
                    console.debug('[debug] Prefix used without mention; accepting command because prefix present', { cmd: command, authorId, body: rawBody });
                } else {
                    console.debug('[debug] Ignoring message: requireMentionInGroup active and bot not mentioned', { authorId, body: rawBody });
                    isCommand = false;
                    command = null;
                    args = [];
                }
            } else {
                // If bot was mentioned and no explicit prefix was used, allow mention-style commands like "@Bot ping"
                if (!isCommand) {
                    const cleaned = rawBody.replace(/@\S+/g, '').trim();
                    if (cleaned.length > 0) {
                        args = cleaned.split(/ +/);
                        command = (args.shift() || '').toLowerCase();
                        isCommand = !!command;
                    }
                }
            }
        }


    } catch (e) {
        console.error('[error] failed during mention/command normalization:', e);
    }

    // ENFORCE: Command cooldown (5 seconds, Premium users bypass)
    if (isCommand) {
        try {
            const isPremiumUser = econ.isPremium(authorId);
            if (!isPremiumUser && !isTrialModerator && !isModerator && !isCoOwner && !isOwner) {
                let commandCooldowns = {};
                if (fs.existsSync('commandCooldowns.json')) {
                    const raw = fs.readFileSync('commandCooldowns.json', 'utf8');
                    commandCooldowns = raw.trim() ? JSON.parse(raw) : {};
                }

                const now = Date.now();
                const lastCommand = commandCooldowns[authorId] || 0;
                const cooldownMs = 5000; // 5 seconds

                if (now - lastCommand < cooldownMs) {
                    const remaining = Math.ceil((cooldownMs - (now - lastCommand)) / 1000);
                    return msg.reply(formatSmartBotMessage('Cooldown', [
                        '⏰ *Command-Cooldown aktiv*',
                        '',
                        `⏱️ *Verbleibende Zeit:* ${remaining} Sekunden`,
                        '🔄 *Status:* Bitte warte kurz',
                        '',
                        '💎 _Premium-Nutzer haben keinen Cooldown!_'
                    ], '⏰ Cooldown-System', authorId));
                }

                // Update cooldown
                commandCooldowns[authorId] = now;
                fs.writeFileSync('commandCooldowns.json', JSON.stringify(commandCooldowns, null, 2));
            }
        } catch (e) {
            console.debug('[debug] Command cooldown check failed:', e);
        }
    }

    // ENFORCE: Check command lock status
    if (isCommand && command) {
        try {
            let commandLocks = {};
            if (fs.existsSync('commandLocks.json')) {
                const raw = fs.readFileSync('commandLocks.json', 'utf8');
                commandLocks = raw.trim() ? JSON.parse(raw) : {};
            }

            if (commandLocks[command] && commandLocks[command].isLocked && !isTrialModerator && !isModerator && !isCoOwner && !isOwner) {
                return msg.reply(formatSmartBotMessage('Command gesperrt', [
                    '🔒 *Command ist gesperrt*',
                    '',
                    `📝 *Command:* /${command}`,
                    '🚫 *Status:* Dieser Command ist für normale Nutzer deaktiviert',
                    `📝 *Grund:* ${commandLocks[command].reason || 'Gesperrt durch Moderator'}`,
                    '⏳ *Wartezeit:* Bis zur Entsperrung durch Moderator',
                    '',
                    '🛡️ _Nur Moderatoren können derzeit diesen Command nutzen!_'
                ], '🔒 Command gesperrt', authorId));
            }
        } catch (e) {
            console.debug('[debug] Command lock check failed:', e);
        }
    }

    // ENFORCE: Check group lock status
    if (chat.isGroup) {
        try {
            let groupLocks = {};
            if (fs.existsSync('groupLocks.json')) {
                const raw = fs.readFileSync('groupLocks.json', 'utf8');
                groupLocks = raw.trim() ? JSON.parse(raw) : {};
            }

            const groupId = chat.id._serialized;
            if (groupLocks[groupId] && groupLocks[groupId].isLocked && !isTrialModerator && !isModerator && !isCoOwner && !isOwner) {
                return msg.reply(formatSmartBotMessage('Gruppe gesperrt', [
                    '🔒 *Gruppe ist gesperrt*',
                    '',
                    '🚫 *Status:* Commands sind für normale Nutzer deaktiviert',
                    `📝 *Grund:* ${groupLocks[groupId].reason || 'Gruppenwartung'}`,
                    '⏳ *Wartezeit:* Bis zur Entsperrung durch Moderator',
                    '',
                    '🛡️ _Nur Moderatoren können derzeit Befehle nutzen!_'
                ], '🔒 Gruppe gesperrt', authorId));
            }
            
            // Track group statistics
            try {
                if (!groupStats[groupId]) {
                    groupStats[groupId] = {
                        messages: {},
                        totalMessages: 0,
                        joinDate: new Date().toISOString()
                    };
                }
                if (!groupStats[groupId].messages[authorId]) {
                    groupStats[groupId].messages[authorId] = 0;
                }
                groupStats[groupId].messages[authorId]++;
                groupStats[groupId].totalMessages++;
                // Save stats periodically (every 10 messages to reduce I/O)
                if (groupStats[groupId].totalMessages % 10 === 0) {
                    saveGroupStats();
                }
            } catch (e) {
                console.debug('[debug] Group stats tracking failed:', e);
            }
        } catch (e) {
            console.debug('[debug] Group lock check failed:', e);
        }
    }

    // ENFORCE: require registration before using any commands (must register via /register)
    try {
        // Always allow register/unregister. In private chats allow /menu and /me as well so users can register and view info there.
        const allowedIfUnregistered = ['register','unregister','runtime','ping'];
        if (!chat.isGroup) {
            allowedIfUnregistered.push('menu','me','runtime','ping');
        }
        const uid = authorId || normalizeId(msg.author) || normalizeId(msg.from);
        // Block any recognized command for unregistered users (including commands handled outside main switch)
        if (command && uid && !registry[uid] && !allowedIfUnregistered.includes(command)) {
            console.debug('[debug] registration block (strict):', { uid, command, body: rawBody, allowedIfUnregistered });
            try {
                const r = await resolveMention(uid);
                await msg.reply(`@${r.name} Du bist noch nicht registriert. Bitte registriere dich zuerst mit /register`, { mentions: r.contact ? [r.contact] : [] });
            } catch (e) {
                try { 
                    const fallback = registry[uid] && registry[uid].name ? ('@'+registry[uid].name) : uid.replace(/@.*/, '');
                    await msg.reply(`${fallback} Du bist noch nicht registriert. Bitte registriere dich zuerst mit /register`); 
                } catch (e2) { /* ignore */ }
            }
            return;
        }
    } catch (e) {
        console.error('[error] registration check failed:', e && (e.stack || e));
    }

    // --- BOT BAN CHECKS (permanent & temp) - block commands from banned users ---
    try {
        let uid = authorId || normalizeId(msg.author) || normalizeId(msg.from);
        // normalize to canonical JID if possible
        if (typeof uid === 'string' && /^\d+$/.test(uid)) uid = uid + '@c.us';

        // normalize config.botBanned to canonical JIDs and ensure array
        config.botBanned = config.botBanned || [];
        const confBanned = (Array.isArray(config.botBanned) ? config.botBanned : [config.botBanned]).map(b => {
            if (typeof b !== 'string') b = String(b);
            b = b.trim(); if (/^\d+$/.test(b)) return b + '@c.us'; return b;
        });

        if (confBanned.includes(uid)) {
            // permanent ban
            if (isCommand) return msg.reply('🚫 Du wurdest vom Bot gesperrt und kannst keine Befehle verwenden.');
            return; // don't process any messages
        }
        // check temp bans
        const tb = (botTempBans || []).find(b => b && b.userId === uid);
        if (tb && tb.unbanAt && Date.now() < tb.unbanAt) {
            if (isCommand) return msg.reply('⏰ Du wurdest vorübergehend vom Bot gesperrt.');
            return;
        }
        if (tb && tb.unbanAt && Date.now() >= tb.unbanAt) {
            // expired - remove it
            botTempBans = (botTempBans || []).filter(b => b && b.userId !== uid);
            saveBotTempBans();
        }
    } catch (e) {
        console.debug('[debug] bot ban check failed:', e && (e.message || e));
    }

    // MUTE CHECK - lösche Nachrichten von stummgeschalteten Nutzern
    try {
        const gid = groupId;
        let uid = authorId || normalizeId(msg.author) || normalizeId(msg.from);

        // debug: show current mutes for group
        console.debug('[debug] Mute check start. gid=', gid, 'raw uid=', uid, 'mutesForGroup=', mutes[gid] || []);

        // If uid looks like @lid and we have no direct match, try to resolve to @c.us
        let resolvedUid = uid;
        if (uid && uid.includes('@lid')) {
            try {
                const resolved = await resolveLidToCjid(uid);
                if (resolved) {
                    resolvedUid = resolved;
                    console.log('[debug] Resolved mute-check author @lid ->', resolvedUid);
                } else {
                    console.log('[debug] Could not resolve author @lid during mute check:', uid);
                }
            } catch (e) {
                console.error('[error] resolveLidToCjid failed during mute check:', e && (e.stack || e));
            }
        }

        console.debug('[debug] Mute check compare. resolvedUid=', resolvedUid);

        if (resolvedUid && mutes[gid]) {
            const entry = mutes[gid].find(e => {
                if (!e || !e.userId) return false;
                if (e.userId === resolvedUid) return true;
                // compare bare numbers
                const a = (e.userId || '').replace(/[^0-9]/g, '');
                const b = (resolvedUid || '').replace(/[^0-9]/g, '');
                return a && b && a === b;
            });

            console.debug('[debug] Mute check result entry=', entry);

            if (entry) {
                const now = Date.now();
                if (entry.unmuteAt > now) {
                    console.log('[debug] Mute active - deleting message from', resolvedUid, 'in', gid, 'entry=', entry);
                    // delete message
                    let deleted = false;
                    try {
                        await msg.delete(true);
                        deleted = true;
                        console.log('[debug] Message deleted for everyone (mute)');
                    } catch (errDel) {
                        console.debug('[debug] delete for everyone failed (mute):', errDel && (errDel.stack || errDel));
                        try {
                            await msg.delete(false);
                            deleted = true;
                            console.log('[debug] Message deleted locally (mute)');
                        } catch (errLoc) {
                            console.error('[error] local delete failed (mute):', errLoc && (errLoc.stack || errLoc));
                        }
                    }
                    // do not process further if deletion attempted
                    if (deleted) return;
                    else return; // either way stop processing this message
                } else {
                    // expired - clean up
                    console.log('[debug] Mute expired for', entry.userId, '- cleaning');
                    mutes[gid] = mutes[gid].filter(e => e.userId !== entry.userId);
                    if (mutes[gid].length === 0) delete mutes[gid];
                    saveMutes();
                }
            }
        }
    } catch (e) {
        console.error('[error] Mute check failed:', e && (e.stack || e));
    }

    // XP SYSTEM - Award XP for messages (but not for commands or bot messages)
    try {
        if (!msg.fromMe && authorId && registry[authorId]) {
            const user = econ.getUser(authorId);
            const lastMessage = user.last_message || 0;
            const now = Math.floor(Date.now() / 1000);
            
            // Only award XP if at least 30 seconds have passed since last message (prevent spam)
            if (now - lastMessage >= 30) {
                let xpAmount = 5; // Base XP for messages
                
                // Bonus XP for longer messages
                if (rawBody.length > 50) xpAmount += 2;
                if (rawBody.length > 100) xpAmount += 3;
                
                // Premium users get 50% more XP
                if (econ.isPremium(authorId)) {
                    xpAmount = Math.floor(xpAmount * 1.5);
                }
                
                const result = econ.addXP(authorId, xpAmount);
                econ.updateLastMessage(authorId);
                
                // Notify on level up
                if (result.leveledUp) {
                    const progress = econ.getXPProgress(authorId);
                    try {
                        const r = await resolveMention(authorId);
                        await msg.reply(formatSmartBotMessage('Level Up!', [
                            '🎉 *Level Up!*',
                            '',
                            `👤 *Spieler:* @${r.name}`,
                            `📈 *Neues Level:* ${result.level}`,
                            `⭐ *XP Gesamt:* ${result.xp.toLocaleString('de-DE')}`,
                            `🎯 *Nächstes Level:* ${progress.neededXP.toLocaleString('de-DE')} XP`,
                            '',
                            '🚀 _Weiter so! Jede Nachricht bringt dich voran!_'
                        ], '🎊 Leveling System', authorId), { mentions: r.contact ? [r.contact] : [] });
                    } catch (e) {
                        const fallback = registry[authorId] && registry[authorId].name ? registry[authorId].name : authorId.replace(/@.*/, '');
                        await msg.reply(formatSmartBotMessage('Level Up!', [
                            '🎉 *Level Up!*',
                            '',
                            `👤 *Spieler:* ${fallback}`,
                            `📈 *Neues Level:* ${result.level}`,
                            `⭐ *XP Gesamt:* ${result.xp.toLocaleString('de-DE')}`,
                            `🎯 *Nächstes Level:* ${progress.neededXP.toLocaleString('de-DE')} XP`,
                            '',
                            '🚀 _Weiter so! Jede Nachricht bringt dich voran!_'
                        ], '🎊 Leveling System', authorId));
                    }
                }
            }
        }
    } catch (e) {
        console.error('[error] XP system failed:', e && (e.stack || e));
    }

    // SPECIAL: Allow bare 'prefix' keyword to show current group prefix even without using the command prefix
    try {
        const _cleanedLower = (rawBody || '').trim().toLowerCase();
        if (_cleanedLower === 'prefix' || _cleanedLower.startsWith('prefix ')) {
            if (!chat.isGroup) {
                try {
                    await msg.reply('🚫 Diesen Befehl kannst du nur in Gruppen nutzen.');
                } catch (e) {
                    console.error('[error] failed to send prefix-private reply:', e && (e.stack || e));
                }
                return;
            }

            try {
                const grpPrefix = (config.groupPrefixes && config.groupPrefixes[chat.id._serialized]) ? config.groupPrefixes[chat.id._serialized] : (config.prefix || prefix);
                await msg.reply(`Der aktuelle Prefix für diese Gruppe ist: \`${grpPrefix}\``);
            } catch (e) {
                console.error('[error] failed to send prefix reply:', e && (e.stack || e));
            }
            return;
        }
    } catch (e) {
        console.error('[error] prefix keyword handler failed:', e && (e.stack || e));
    }

    // GROUP FEATURES: welcome, goodbye, rules, stats, afk (must be before economy switch)
    // /welcome <nachricht> - Setzt benutzerdefinierte Willkommensnachricht (nur Gruppenadmins)
    if (command === 'welcome') {
        if (!chat.isGroup) {
            return msg.reply(formatSmartBotMessage('Welcome', [
                '🚫 *Nur in Gruppen*',
                '',
                '⚠️ *Problem:* Dieser Befehl ist nur in Gruppen verfügbar',
                '',
                '📝 _Verwende diesen Befehl in einer Gruppe!_'
            ], '🚫 Welcome-System', authorId));
        }
        if (!isGroupAdmin) {
            return msg.reply(formatSmartBotMessage('Welcome', [
                '🛑 *Keine Berechtigung*',
                '',
                '⚠️ *Problem:* Nur Gruppenadmins können die Willkommensnachricht setzen',
                '',
                'ℹ️ Wende dich an einen Gruppenadmin!'
            ], '🛡️ Welcome-System', authorId));
        }
        
        const groupId = chat.id._serialized;
        const welcomeMessage = args.join(' ').trim();
        
        if (!welcomeMessage) {
            // Show current welcome message or remove it
            const current = config.groupWelcomeMessages && config.groupWelcomeMessages[groupId];
            if (current) {
                return msg.reply(formatSmartBotMessage('Welcome', [
                    '📝 *Aktuelle Willkommensnachricht:*',
                    '',
                    current,
                    '',
                    '💡 *Tipp:* Verwende /welcome <nachricht> zum Ändern',
                    '🗑️ *Entfernen:* /welcome reset'
                ], '📝 Welcome-System', authorId));
            } else {
                return msg.reply(formatSmartBotMessage('Welcome', [
                    '📝 *Keine benutzerdefinierte Nachricht*',
                    '',
                    '⚠️ *Status:* Standard-Willkommensnachricht wird verwendet',
                    '',
                    '💡 *Tipp:* Verwende /welcome <nachricht> zum Setzen',
                    '📝 *Platzhalter:* {user} oder {mention} für den Benutzernamen'
                ], '📝 Welcome-System', authorId));
            }
        }
        
        if (welcomeMessage.toLowerCase() === 'reset') {
            if (config.groupWelcomeMessages && config.groupWelcomeMessages[groupId]) {
                delete config.groupWelcomeMessages[groupId];
                saveConfig();
                return msg.reply(formatSmartBotMessage('Welcome', [
                    '✅ *Willkommensnachricht zurückgesetzt*',
                    '',
                    '🔄 *Status:* Standard-Nachricht wird wieder verwendet',
                    '',
                    '✅ _Zurücksetzung erfolgreich!_'
                ], '✅ Welcome-System', authorId));
            } else {
                return msg.reply(formatSmartBotMessage('Welcome', [
                    'ℹ️ *Keine benutzerdefinierte Nachricht*',
                    '',
                    '⚠️ *Status:* Es gibt keine Nachricht zum Zurücksetzen',
                    '',
                    '💡 _Verwende /welcome <nachricht> zum Setzen!_'
                ], 'ℹ️ Welcome-System', authorId));
            }
        }
        
        if (!config.groupWelcomeMessages) config.groupWelcomeMessages = {};
        config.groupWelcomeMessages[groupId] = welcomeMessage;
        saveConfig();
        
        await msg.reply(formatSmartBotMessage('Welcome', [
            '✅ *Willkommensnachricht gesetzt*',
            '',
            '📝 *Nachricht:*',
            welcomeMessage,
            '',
            '💡 *Platzhalter:*',
            '• {user} - Benutzername',
            '• {mention} - @Mention',
            '',
            '✅ _Nachricht wird bei neuen Mitgliedern gesendet!_'
        ], '✅ Welcome-System', authorId));
    }

    // /goodbye <nachricht> - Setzt benutzerdefinierte Abschiedsnachricht (nur Gruppenadmins)
    if (command === 'goodbye') {
        if (!chat.isGroup) {
            return msg.reply(formatSmartBotMessage('Goodbye', [
                '🚫 *Nur in Gruppen*',
                '',
                '⚠️ *Problem:* Dieser Befehl ist nur in Gruppen verfügbar',
                '',
                '📝 _Verwende diesen Befehl in einer Gruppe!_'
            ], '🚫 Goodbye-System', authorId));
        }
        if (!isGroupAdmin) {
            return msg.reply(formatSmartBotMessage('Goodbye', [
                '🛑 *Keine Berechtigung*',
                '',
                '⚠️ *Problem:* Nur Gruppenadmins können die Abschiedsnachricht setzen',
                '',
                'ℹ️ Wende dich an einen Gruppenadmin!'
            ], '🛡️ Goodbye-System', authorId));
        }
        
        const groupId = chat.id._serialized;
        const goodbyeMessage = args.join(' ').trim();
        
        if (!goodbyeMessage) {
            const current = config.groupGoodbyeMessages && config.groupGoodbyeMessages[groupId];
            if (current) {
                return msg.reply(formatSmartBotMessage('Goodbye', [
                    '📝 *Aktuelle Abschiedsnachricht:*',
                    '',
                    current,
                    '',
                    '💡 *Tipp:* Verwende /goodbye <nachricht> zum Ändern',
                    '🗑️ *Entfernen:* /goodbye reset'
                ], '📝 Goodbye-System', authorId));
            } else {
                return msg.reply(formatSmartBotMessage('Goodbye', [
                    '📝 *Keine benutzerdefinierte Nachricht*',
                    '',
                    '⚠️ *Status:* Keine Abschiedsnachricht gesetzt',
                    '',
                    '💡 *Tipp:* Verwende /goodbye <nachricht> zum Setzen',
                    '📝 *Platzhalter:* {user} oder {mention} für den Benutzernamen'
                ], '📝 Goodbye-System', authorId));
            }
        }
        
        if (goodbyeMessage.toLowerCase() === 'reset') {
            if (config.groupGoodbyeMessages && config.groupGoodbyeMessages[groupId]) {
                delete config.groupGoodbyeMessages[groupId];
                saveConfig();
                return msg.reply(formatSmartBotMessage('Goodbye', [
                    '✅ *Abschiedsnachricht zurückgesetzt*',
                    '',
                    '🔄 *Status:* Nachricht entfernt',
                    '',
                    '✅ _Zurücksetzung erfolgreich!_'
                ], '✅ Goodbye-System', authorId));
            } else {
                return msg.reply(formatSmartBotMessage('Goodbye', [
                    'ℹ️ *Keine benutzerdefinierte Nachricht*',
                    '',
                    '⚠️ *Status:* Es gibt keine Nachricht zum Zurücksetzen',
                    '',
                    '💡 _Verwende /goodbye <nachricht> zum Setzen!_'
                ], 'ℹ️ Goodbye-System', authorId));
            }
        }
        
        if (!config.groupGoodbyeMessages) config.groupGoodbyeMessages = {};
        config.groupGoodbyeMessages[groupId] = goodbyeMessage;
        saveConfig();
        
        await msg.reply(formatSmartBotMessage('Goodbye', [
            '✅ *Abschiedsnachricht gesetzt*',
            '',
            '📝 *Nachricht:*',
            goodbyeMessage,
            '',
            '💡 *Platzhalter:*',
            '• {user} - Benutzername',
            '• {mention} - @Mention',
            '',
            '✅ _Nachricht wird bei austretenden Mitgliedern gesendet!_'
        ], '✅ Goodbye-System', authorId));
    }

    // /rules - Zeigt oder bearbeitet Gruppenregeln (nur Gruppenadmins zum Bearbeiten)
    if (command === 'rules') {
        if (!chat.isGroup) {
            return msg.reply(formatSmartBotMessage('Rules', [
                '🚫 *Nur in Gruppen*',
                '',
                '⚠️ *Problem:* Dieser Befehl ist nur in Gruppen verfügbar',
                '',
                '📝 _Verwende diesen Befehl in einer Gruppe!_'
            ], '🚫 Rules-System', authorId));
        }
        
        const groupId = chat.id._serialized;
        const action = args[0] ? args[0].toLowerCase() : null;
        
        if (action === 'set' || action === 'add') {
            if (!isGroupAdmin) {
                return msg.reply(formatSmartBotMessage('Rules', [
                    '🛑 *Keine Berechtigung*',
                    '',
                    '⚠️ *Problem:* Nur Gruppenadmins können Regeln setzen',
                    '',
                    'ℹ️ Wende dich an einen Gruppenadmin!'
                ], '🛡️ Rules-System', authorId));
            }
            
            const rulesText = args.slice(1).join(' ').trim();
            if (!rulesText) {
                return msg.reply(formatSmartBotMessage('Rules', [
                    '❌ *Keine Regeln angegeben*',
                    '',
                    '⚠️ *Problem:* Du musst Regeln angeben',
                    '',
                    '📝 _Beispiel: /rules set Regel 1 | Regel 2 | Regel 3_'
                ], '❌ Rules-System', authorId));
            }
            
            if (!config.groupRules) config.groupRules = {};
            config.groupRules[groupId] = rulesText;
            saveConfig();
            
            return msg.reply(formatSmartBotMessage('Rules', [
                '✅ *Regeln gesetzt*',
                '',
                '📝 *Regeln:*',
                rulesText,
                '',
                '✅ _Regeln wurden erfolgreich gespeichert!_'
            ], '✅ Rules-System', authorId));
        }
        
        if (action === 'remove' || action === 'delete' || action === 'reset') {
            if (!isGroupAdmin) {
                return msg.reply(formatSmartBotMessage('Rules', [
                    '🛑 *Keine Berechtigung*',
                    '',
                    '⚠️ *Problem:* Nur Gruppenadmins können Regeln entfernen',
                    '',
                    'ℹ️ Wende dich an einen Gruppenadmin!'
                ], '🛡️ Rules-System', authorId));
            }
            
            if (config.groupRules && config.groupRules[groupId]) {
                delete config.groupRules[groupId];
                saveConfig();
                return msg.reply(formatSmartBotMessage('Rules', [
                    '✅ *Regeln entfernt*',
                    '',
                    '🔄 *Status:* Gruppenregeln wurden gelöscht',
                    '',
                    '✅ _Regeln erfolgreich entfernt!_'
                ], '✅ Rules-System', authorId));
            } else {
                return msg.reply(formatSmartBotMessage('Rules', [
                    'ℹ️ *Keine Regeln vorhanden*',
                    '',
                    '⚠️ *Status:* Es gibt keine Regeln zum Entfernen',
                    '',
                    '💡 _Verwende /rules set <regeln> zum Setzen!_'
                ], 'ℹ️ Rules-System', authorId));
            }
        }
        
        // Show rules
        const rules = config.groupRules && config.groupRules[groupId];
        if (rules) {
            return msg.reply(formatSmartBotMessage('Gruppenregeln', [
                '📋 *Regeln dieser Gruppe:*',
                '',
                rules,
                '',
                '💡 *Tipp:* Nur Admins können Regeln mit /rules set <regeln> ändern'
            ], '📋 Rules-System', authorId));
        } else {
            return msg.reply(formatSmartBotMessage('Rules', [
                '📋 *Keine Regeln gesetzt*',
                '',
                '⚠️ *Status:* Diese Gruppe hat noch keine Regeln',
                '',
                '💡 *Tipp:* Admins können Regeln mit /rules set <regeln> setzen'
            ], '📋 Rules-System', authorId));
        }
    }

    // /stats - Zeigt Gruppenstatistiken
    if (command === 'stats') {
        if (!chat.isGroup) {
            return msg.reply(formatSmartBotMessage('Stats', [
                '🚫 *Nur in Gruppen*',
                '',
                '⚠️ *Problem:* Dieser Befehl ist nur in Gruppen verfügbar',
                '',
                '📝 _Verwende diesen Befehl in einer Gruppe!_'
            ], '🚫 Stats-System', authorId));
        }
        
        const groupId = chat.id._serialized;
        const stats = groupStats[groupId];
        
        if (!stats || !stats.messages || Object.keys(stats.messages).length === 0) {
            return msg.reply(formatSmartBotMessage('Stats', [
                '📊 *Keine Statistiken verfügbar*',
                '',
                '⚠️ *Status:* Noch keine Nachrichten getrackt',
                '',
                '💡 _Statistiken werden automatisch gesammelt!_'
            ], '📊 Stats-System', authorId));
        }
        
        // Get top 10 users by message count
        const userStats = Object.entries(stats.messages)
            .map(([userId, count]) => ({ userId, count }))
            .sort((a, b) => b.count - a.count)
            .slice(0, 10);
        
        let statsText = `📊 *Gruppenstatistiken*\n\n`;
        statsText += `📈 *Gesamt:* ${stats.totalMessages} Nachrichten\n`;
        if (stats.joinDate) {
            const joinDate = new Date(stats.joinDate);
            statsText += `📅 *Seit:* ${joinDate.toLocaleDateString('de-DE')}\n\n`;
        }
        statsText += `🏆 *Top 10 aktivste Nutzer:*\n\n`;
        
        for (let i = 0; i < userStats.length; i++) {
            const user = userStats[i];
            try {
                const contact = await client.getContactById(user.userId);
                const name = contact.pushname || contact.number || user.userId.replace(/@.*/, '');
                const medal = i === 0 ? '🥇' : i === 1 ? '🥈' : i === 2 ? '🥉' : `${i + 1}.`;
                statsText += `${medal} ${name}: ${user.count} Nachrichten\n`;
            } catch (e) {
                const name = registry[user.userId] ? registry[user.userId].name : user.userId.replace(/@.*/, '');
                const medal = i === 0 ? '🥇' : i === 1 ? '🥈' : i === 2 ? '🥉' : `${i + 1}.`;
                statsText += `${medal} ${name}: ${user.count} Nachrichten\n`;
            }
        }
        
        await msg.reply(statsText);
    }

    // /afk <grund> - Setzt AFK-Status
    if (command === 'afk') {
        if (!chat.isGroup) {
            return msg.reply(formatSmartBotMessage('AFK', [
                '🚫 *Nur in Gruppen*',
                '',
                '⚠️ *Problem:* Dieser Befehl ist nur in Gruppen verfügbar',
                '',
                '📝 _Verwende diesen Befehl in einer Gruppe!_'
            ], '🚫 AFK-System', authorId));
        }
        
        const groupId = chat.id._serialized;
        const reason = args.join(' ').trim() || 'AFK';
        
        // Check if user is already AFK
        if (afkUsers[authorId]) {
            const afkInfo = afkUsers[authorId];
            const afkSince = new Date(afkInfo.since);
            const timeAway = Math.floor((Date.now() - afkInfo.since) / 1000 / 60); // minutes
            
            return msg.reply(formatSmartBotMessage('AFK', [
                'ℹ️ *Du bist bereits AFK*',
                '',
                `📝 *Grund:* ${afkInfo.reason}`,
                `⏰ *Seit:* ${timeAway} Minuten`,
                `📅 *Datum:* ${afkSince.toLocaleString('de-DE')}`,
                '',
                '💡 *Tipp:* Schreibe eine Nachricht, um deinen AFK-Status zu entfernen'
            ], 'ℹ️ AFK-System', authorId));
        }
        
        // Set AFK status
        afkUsers[authorId] = {
            reason: reason,
            since: Date.now(),
            groupId: groupId
        };
        saveAfkUsers();
        
        await msg.reply(formatSmartBotMessage('AFK', [
            '✅ *AFK-Status gesetzt*',
            '',
            `📝 *Grund:* ${reason}`,
            '⏰ *Status:* Du bist jetzt als AFK markiert',
            '',
            '💡 *Tipp:* Schreibe eine Nachricht, um deinen AFK-Status automatisch zu entfernen'
        ], '✅ AFK-System', authorId));
    }

    // DISPATCH: Economy commands (robust switch - placed after mute check to respect mutes)
    try {
        if (isCommand) {
            const cmd = command;
            console.debug('[debug] dispatching economy command', { cmd, args, authorId, usedPrefix });
            switch (cmd) {
                case 'balance':
                case 'bal': {
                    console.debug('[debug] handling balance');
                    let target = authorId;
                    if (msg.mentionedIds && msg.mentionedIds.length > 0) target = msg.mentionedIds[0];
                    const bal = econ.getBalance(target);
                    try {
                        await msg.reply(formatSmartBotMessage('Economy', [
                            '💰 *Kontostand*',
                            '',
                            `👤 *Nutzer:* <@${target}>`,
                            `💵 *Guthaben:* ${bal.toLocaleString('de-DE')} Coins`,
                            '✅ *Status:* Aktiv',
                            '',
                            '💰 _Verwende /daily für deine täglichen Coins!_'
                        ], '💰 Economy-System', authorId));
                    } catch (e) {
                        try {
                            const rr = await resolveMention(target);
                            await msg.reply(formatSmartBotMessage('Economy', [
                                '💰 *Kontostand*',
                                '',
                                `👤 *Nutzer:* @${rr.name}`,
                                `💵 *Guthaben:* ${bal.toLocaleString('de-DE')} Coins`,
                                '✅ *Status:* Aktiv',
                                '',
                                '💰 _Verwende /daily für deine täglichen Coins!_'
                            ], '💰 Economy-System', authorId), { mentions: rr.contact ? [rr.contact] : [] });
                        } catch (e2) {
                            const fallback = registry[target] && registry[target].name ? ('@'+registry[target].name) : target.replace(/@.*/, '');
                            await msg.reply(formatSmartBotMessage('Economy', [
                                '💰 *Kontostand*',
                                '',
                                `👤 *Nutzer:* ${fallback}`,
                                `💵 *Guthaben:* ${bal.toLocaleString('de-DE')} Coins`,
                                '✅ *Status:* Aktiv',
                                '',
                                '💰 _Verwende /daily für deine täglichen Coins!_'
                            ], '💰 Economy-System', authorId));
                        }
                    }
                    break;
                }
                case 'daily': {
                    console.debug('[debug] handling daily');
                    const res = econ.claimDaily(authorId);
                    if (!res.ok) {
                        await msg.reply(formatSmartBotMessage('Economy', [
                            '⏰ *Daily noch nicht verfügbar!*',
                            '',
                            `⏱️ *Verbleibende Zeit:* ${Math.floor(res.remaining / 60)}m ${res.remaining % 60}s`,
                            '🕐 *Nächstes Daily:* In wenigen Stunden',
                            '',
                            '⏰ _Komm später wieder für deine täglichen Coins!_'
                        ], '⏰ Daily-System aktiv', authorId));
                    } else {
                        await msg.reply(formatSmartBotMessage('Economy', [
                            '✅ *Daily erfolgreich abgeholt!*',
                            '',
                            `💰 *Belohnung:* +${res.amount.toLocaleString('de-DE')} Coins`,
                            `💵 *Neuer Kontostand:* ${econ.getBalance(authorId).toLocaleString('de-DE')} Coins`,
                            '',
                            '⏰ _Nächstes Daily in 24 Stunden verfügbar!_'
                        ], '✅ Daily-System', authorId));
                    }
                    break;
                }
                case 'work': {
                    console.debug('[debug] handling work');
                    const res = econ.work(authorId);
                    console.debug('[debug] work result', res);
                    if (!res.ok) {
                        if (res.error === 'no job') return await msg.reply(formatSmartBotMessage('Economy', [
                            '❌ *Kein Job vorhanden!*',
                            '',
                            '🔧 *Problem:* Du hast keinen Job',
                            '🔧 *Lösung:* Sieh dir verfügbare Jobs an',
                            '',
                            '💼 _Verwende /jobs um Jobs zu sehen und /job take <id> um einen anzunehmen!_'
                        ], '💼 Job-System', authorId));
                        
                        if (res.error === 'cooldown') return await msg.reply(formatSmartBotMessage('Economy', [
                            '⏰ *Cooldown aktiv!*',
                            '',
                            `⏱️ *Wartezeit:* ${res.remaining} Sekunden`,
                            '🔄 *Status:* Arbeitszeit noch nicht verfügbar',
                            '',
                            '⏰ _Warte kurz und versuche es dann erneut!_'
                        ], '⏰ Cooldown-System', authorId));
                        
                        if (res.error === 'invalid job') return await msg.reply(formatSmartBotMessage('Economy', [
                            '❌ *Ungültiger Job!*',
                            '',
                            '🔧 *Problem:* Dein Job existiert nicht mehr',
                            '🔧 *Lösung:* Kündige und nimm einen neuen Job',
                            '',
                            '📝 _Verwende /job quit und dann /jobs für neue Jobs!_'
                        ], '⚠️ Job-Fehler', authorId));
                        
                        return await msg.reply(formatSmartBotMessage('Economy', [
                            '❌ *Arbeits-Fehler!*',
                            '',
                            `🔧 *Fehler:* ${res.error || 'Unbekannter Fehler'}`,
                            '❌ *Status:* Arbeiten fehlgeschlagen',
                            '',
                            '🔧 _Versuche es erneut oder kontaktiere Support!_'
                        ], '❌ System-Fehler', authorId));
                    }
                    await msg.reply(formatSmartBotMessage('Economy', [
                        '✅ *Arbeit erfolgreich!*',
                        '',
                        `💰 *Verdienst:* +${res.pay.toLocaleString('de-DE')} Coins`,
                        `💵 *Neuer Kontostand:* ${econ.getBalance(authorId).toLocaleString('de-DE')} Coins`,
                        '✅ *Status:* Arbeit abgeschlossen',
                        '',
                        '⏰ _Du kannst in 5 Minuten wieder arbeiten!_'
                    ], '💼 Job-System', authorId));
                    break;
                }
                case 'pay': {
                    console.debug('[debug] handling pay', { args });
                    if (!msg.mentionedIds || msg.mentionedIds.length === 0) return await msg.reply(formatSmartBotMessage('Economy', [
                        '❌ *Fehler bei Überweisung*',
                        '',
                        '🔧 *Problem:* Keine Person markiert',
                        '🔧 *Lösung:* Markiere eine Person',
                        '',
                        '📝 _Beispiel: /pay @user 50_'
                    ], '💸 Transfer-System', authorId));
                    const to = msg.mentionedIds[0];
                    const num = args.find(a => /^\d+(?:\.\d+)?$/.test(a));
                    if (!num) return await msg.reply(formatSmartBotMessage('Economy', [
                        '❌ *Ungültiger Betrag*',
                        '',
                        '🔧 *Problem:* Kein Betrag angegeben',
                        '🔧 *Lösung:* Gib einen Betrag an',
                        '',
                        '📝 _Beispiel: /pay @user 50_'
                    ], '💸 Transfer-System', authorId));
                    const amount = Number(num);
                    if (amount <= 0) return await msg.reply(formatSmartBotMessage('Economy', [
                        '❌ *Ungültiger Betrag*',
                        '',
                        '🔧 *Problem:* Betrag muss positiv sein',
                        '🔧 *Lösung:* Verwende einen Betrag > 0',
                        '',
                        '📝 _Beispiel: /pay @user 50_'
                    ], '💸 Transfer-System', authorId));
                    try {
                        const r = econ.transfer(authorId, to, amount, 'pay');
                        try {
                            const rr = await resolveMention(to);
                            await msg.reply(formatSmartBotMessage('Economy', [
                                '✅ *Überweisung erfolgreich!*',
                                '',
                                `💰 *Betrag:* ${amount.toLocaleString('de-DE')} Coins`,
                                `👤 *Empfänger:* @${rr.name}`,
                                `💸 *Steuer:* ${r.tax.toLocaleString('de-DE')} Coins (${r.taxPercent}%)`,
                                `💵 *Empfangen:* ${r.net.toLocaleString('de-DE')} Coins`,
                                '',
                                '✅ _Überweisung wurde erfolgreich abgewickelt!_'
                            ], '💸 Transfer-System', authorId), { mentions: rr.contact ? [rr.contact] : [] });
                        } catch (e) {
                            const fallback = registry[to] && registry[to].name ? registry[to].name : to.replace(/@.*/, '');
                            await msg.reply(formatSmartBotMessage('Economy', [
                                '✅ *Überweisung erfolgreich!*',
                                '',
                                `💰 *Betrag:* ${amount.toLocaleString('de-DE')} Coins`,
                                `👤 *Empfänger:* ${fallback}`,
                                `💸 *Steuer:* ${r.tax.toLocaleString('de-DE')} Coins (${r.taxPercent}%)`,
                                `💵 *Empfangen:* ${r.net.toLocaleString('de-DE')} Coins`,
                                '',
                                '✅ _Überweisung wurde erfolgreich abgewickelt!_'
                            ], '💸 Transfer-System', authorId));
                        }
                    } catch (errPay) {
                        await msg.reply(formatSmartBotMessage('Economy', [
                            '❌ *Überweisung fehlgeschlagen*',
                            '',
                            `🔧 *Fehler:* ${errPay.message || 'Unbekannter Fehler'}`,
                            '❌ *Status:* Transfer nicht möglich',
                            '',
                            '💰 _Überprüfe dein Guthaben und versuche es erneut!_'
                        ], '❌ Transfer-Fehler', authorId));
                    }
                    break;
                }
                case 'leaderboard':
                case 'leaderbord': {
                    console.debug('[debug] handling leaderboard');
                    const rows = econ.leaderboard(10);
                    if (!rows || rows.length === 0) return await msg.reply(formatSmartBotMessage('Economy', [
                        '📊 *Bestenliste leer*',
                        '',
                        '📊 *Status:* Keine Einträge vorhanden',
                        '💡 *Tipp:* Sammle Coins und erscheine hier!',
                        '',
                        '💰 _Verwende /daily und /work um Coins zu verdienen!_'
                    ], '📊 Leaderboard-System', authorId));
                    
                    const mentions = [];
                    const lines = ['🏆 *Top 10 Bestenliste*', ''];
                    
                    for (const [idx, row] of (rows||[]).entries()) {
                        try {
                            const r = await resolveMention(row.id);
                            lines.push(`${idx+1}. @${r.name} – ${Math.round(row.balance*100)/100} Coins`);
                            if (r.contact) {
                                mentions.push(r.contact);
                            }
                        } catch (e) {
                            const fallback = registry[row.id] && registry[row.id].name ? registry[row.id].name : row.id.replace(/@.*/, '');
                            lines.push(`${idx+1}. @${fallback} – ${Math.round(row.balance*100)/100} Coins`);
                        }
                    }
                    
                    lines.push('');
                    lines.push('🎯 _Sammle Coins und klettere die Rangliste hoch!_');
                    
                    try {
                        console.debug('[debug] Leaderboard sending with mentions:', mentions.length);
                        await msg.reply(formatSmartBotMessage('Economy', lines, '📊 Leaderboard-System'), { mentions });
                    } catch (e) {
                        console.debug('[debug] Leaderboard mention reply failed:', e.message);
                        await msg.reply(formatSmartBotMessage('Economy', lines, '📊 Leaderboard-System'));
                    }
                    break;
                }
                case 'menu': {
                    console.debug('[debug] handling menu');
                    
                    // Calculate if user is premium
                    const isPremium = calculateIsPremium(authorId);

                    const menuLines = [
                        '📋 *HauptMenü*',
                        '',
                        '💰 *Wirtschaft:*',
                        ' 💵 /balance [@user] – Zeige Kontostand',
                        ' 🎁 /daily – Hole dein Daily',
                        ' 💼 /work – Arbeite (Cooldown 5min)',
                        ' 💸 /pay @user <betrag> – Zahle Coins',
                        ' 🏆 /leaderboard – Bestenliste',
                        '',
                        '🎮 *Spiele:*',
                        ' 🪙 /coinflip <betrag> <kopf|zahl>',
                        ' 🎲 /dice <betrag> <1-6>',
                        ' 🎰 /slots <betrag>',
                        ' 🎫 /lotto buy [n1,n2,..] | /lotto draw (Admin)',
                        '',
                        '🛒 *Shop & Inventar:*',
                        ' 🛍️ /shop – Liste im Shop',
                        ' 💳 /buy <itemId> – Kauf',
                        ' 🎒 /inventory – Inventar',
                        ' 💰 /sell <itemId> – Verkauf',
                        ' 🔧 /use <itemId> – Verwenden',
                        '',
                        '💼 *Jobs:*',
                        ' 💼 /jobs – Verfügbare Jobs',
                        ' 👔 /job – Zeige deinen Job',
                        ' ✅ /job take <jobId> – Job annehmen',
                        ' ❌ /job quit – Job kündigen',
                        '',
                        '🏠 *Häuser:*',
                        ' 🏠 /house list – Häuser anzeigen',
                        ' 🏡 /house buy <houseId>',
                        ' 🏠 /house info – Deine Hausinfo',
                        '',
                        '🔧 *Sonstiges:*',
                        ' 📋 /menu – Dieses Menü',
                        ' 👤 /me – Zeige deine persönlichen Infos',
                        ' 📊 /level [@user] – Level & XP anzeigen',
                        ' 🏆 /leaderboard [coins|xp|level] – Ranglisten',
                        ' 🏅 /achievements [@user] – Erfolge anzeigen',
                        ' ✍️ /register [nickname] – Registriere dich (erforderlich)',
                        ' 🚪 /unregister – Abmelden',
                        ' 🔒 /dsgvo – Datenschutzerklärung',
                        ' 📜 /agb – AGB (öffentlich)',
                        ' ⚡ /runtime – Bot-Ping/Latenz in ms'
                    ];

                    // Premium Extended Menu
                    if (isPremium) {
                        menuLines.push('');
                        menuLines.push('💎 *Premium-Bereich:*');
                        menuLines.push(' ⚡ Sofortige Bot-Antworten');
                        menuLines.push(' 💰 Doppelte Daily-Belohnungen');
                        menuLines.push(' 💼 Premium-Jobs (500-2000 Coins)');
                        menuLines.push(' 🛍️ Exklusive Premium-Items');
                        menuLines.push(' 💎 Premium-Status in /me');
                        menuLines.push(' 🎨 5 exklusive Premium-Rahmen');
                        menuLines.push(' 🎨 /setrand list – Zeige alle Rahmen');
                        menuLines.push(' 🖼️ /setrand <1-5> – Rahmen auswählen');
                    }

                    // Moderation section only for group admins or the bot owner
                    if (isGroupAdmin || isOwner) {
                        menuLines.push('');
                        menuLines.push('🛡️ *Moderation:*');
                        menuLines.push(' ⚠️ /warn @user <reason> – Verwarnen');
                        menuLines.push(' 📋 /warn list – Zeigt alle Verwarnungen');
                        menuLines.push(' ❌ /delwarn @user – Verwarnung löschen');
                        menuLines.push(' 👢 /kick @user – Kick aus der Gruppe');
                        menuLines.push(' ⬆️ /promote @user – Promote to admin');
                        menuLines.push(' ⬇️ /demote @user – Demote from admin');
                        menuLines.push(' 🔒 /lock – Gruppe sperren');
                        menuLines.push(' 🔓 /unlock – Gruppe entsperren');
                        menuLines.push(' ⚙️ /setprefix <prefix|reset> – Gruppenprefix setzen');
                        menuLines.push(' 🚫 /autospam (an|aus) – Autospam konfigurieren');
                        menuLines.push(' ⏰ /tempban @user <minutes> – Temporärer Bann');
                        menuLines.push(' 🔇 /mute @user <minutes> – Stummschalten');
                        menuLines.push(' 🔊 /unmute @user – Stummschaltung aufheben');
                        menuLines.push(' 📋 /mutes – Liste stummgeschalteter Nutzer');
                        
                        // Trial Moderator Extended Menu
                        if (isTrialModerator && !isModerator && !isCoOwner && !isOwner) {
                            menuLines.push('');
                            menuLines.push('🔰 *Trial Moderator-Bereich:*');
                            menuLines.push('  Grundlegende Moderationsbefehle');
                            menuLines.push(' ⚠️ Warn/Kick-Berechtigung');
                            menuLines.push('  Mute-Berechtigung');
                            menuLines.push(' 📋  Moderation-Statistiken');
                        }
                        
                        // Full Moderator Extended Menu
                        if (isModerator && !isCoOwner && !isOwner) {
                            menuLines.push('');
                            menuLines.push('🛡️ *Moderator-Bereich:*');
                            menuLines.push(' 📋 Erweiterte Moderationsbefehle');
                            menuLines.push(' ⏰ Tempban-Berechtigung');
                            menuLines.push('  Gruppen-Lock/Unlock');
                            menuLines.push(' ⚙️ Gruppeneinstellungen');
                        }
                        
                        menuLines.push('');
                        menuLines.push('👑 *Owner / Admin* (sichtbar für Admins/Owner):');
                        menuLines.push(' 📋 /owner – Zeige aktuellen Bot-Owner');
                    } else {
                        menuLines.push('');
                        menuLines.push('ℹ️ *Hinweis:* Moderationsbefehle sind nur für Gruppenadmins sichtbar.');
                        menuLines.push('👑 /owner zeigt den Bot-Owner an. Änderungen in `config.json`.');
                    }

                    // Co-Owner Extended Menu
                    if (isCoOwner && !isOwner) {
                        menuLines.push('');
                        menuLines.push('🤝 *Co-Owner-Bereich:*');
                        menuLines.push(' 📋 /setpremium @user – Premium-Status setzen');
                        menuLines.push(' ❌ /removepremium @user – Premium-Status entfernen');
                        menuLines.push(' ⚙️ Erweiterte Bot-Konfiguration');
                        menuLines.push(' ️ Vollständige Moderationsrechte');
                        menuLines.push(' 📋  System-Administration');
                    }

                    // Owner Extended Menu
                    if (isOwner) {
                        menuLines.push('');
                        menuLines.push('👑 *Owner-Bereich:*');
                        menuLines.push(' 📋  /setpremium @user – Premium-Status setzen');
                        menuLines.push(' ❌ /removepremium @user – Premium-Status entfernen');
                        menuLines.push('  Vollständige Bot-Kontrolle');
                        menuLines.push(' 🤝 Co-Owner/Moderator-Verwaltung');
                        menuLines.push(' 📋 System-Administration');
                        menuLines.push(' 📋 Alle Berechtigungen');
                    }

                    menuLines.push('');
                    menuLines.push('🎉 _Viel Spaß mit AegisBot!_');

                    // Use smart message formatting based on user status
                    await msg.reply(formatSmartBotMessage('System', menuLines, '📋 Befehlsübersicht', authorId));
                    break;
                }
                case 'me': {
                    console.debug('[debug] handling me');
                    try {
                        const u = econ.getUser(authorId) || {};
                        const balance = econ.getBalance(authorId);
                        const inv = econ.getInventory(authorId) || [];
                        const job = u.job ? econ.getJob(u.job) : null;
                        const house = u.house ? econ.houseInfo(authorId) : null;
                        // Safe resolved registration name (avoid ReferenceError if undefined)
                        const regName = (registry && registry[authorId] && registry[authorId].name) ? registry[authorId].name : null;

                        const lastDaily = u.daily_last ? new Date(Number(u.daily_last) * 1000).toUTCString() : 'Nie';
                        const lastWork = u.work_last ? new Date(Number(u.work_last) * 1000).toUTCString() : 'Nie';
                        let workRemaining = null;
                        try {
                            if (u.work_last) {
                                const now = Date.now();
                                const last = Number(u.work_last) * 1000;
                                const cooldownMs = 5 * 60 * 1000;
                                if (now - last < cooldownMs) workRemaining = Math.ceil((cooldownMs - (now - last)) / 1000);
                            }
                        } catch (e) { /* ignore */ }

                        // Premium status check
                        const isPremiumUser = econ.isPremium(authorId);
                        
                        // Get XP/Level progress
                        const progress = econ.getXPProgress(authorId);
                        const achievements = econ.getAchievements(authorId);
                        
                        // Get user rank
                        const userRank = getUserRank(isOwner, isCoOwner, isModerator, isTrialModerator, isGroupAdmin, isPremiumUser);

                        const lines = [
                            '👤 *Deine Informationen*',
                            ''
                        ];
                        if (regName) lines.push(`📝 *Name:* ${regName}`);
                        lines.push(`🆔 *ID:* ${authorId}`);
                        lines.push(`🏆 *Rank:* ${userRank}`);
                        lines.push(`💰 *Kontostand:* ${balance.toLocaleString('de-DE')} Coins`);
                        lines.push('');
                        lines.push('📊 *Level & XP:*');
                        lines.push('🎯 *Level:* ' + progress.currentLevel);
                        lines.push(`⭐ *XP:* ${progress.currentXP.toLocaleString('de-DE')}`);
                        lines.push(`📈 *Fortschritt:* ${progress.progressXP.toLocaleString('de-DE')}/${progress.neededXP.toLocaleString('de-DE')} XP (${progress.progressPercent}%)`);
                        lines.push(`🎯 *Nächstes Level:* ${progress.nextLevelXP.toLocaleString('de-DE')} XP`);
                        
                        if (isPremiumUser) {
                            lines.push('');
                            lines.push(`💎 *Premium-Status:* Aktiv (+50% XP Bonus)`);
                        }
                        
                        lines.push('');
                        lines.push(`💼 *Job:* ${job ? `${job.name} (${job.id}) – ${job.pay_min}-${job.pay_max} Coins` : 'Kein Job'}`);
                        lines.push(`🏠 *Haus:* ${house ? `${house.name} (${house.id})` : 'Keins'}`);
                        lines.push(`🎒 *Inventar:* ${inv.length} Gegenstände${inv.length>0 ? ' – ' + inv.slice(0,8).map(i => i.name).join(', ') : ''}`);
                        
                        if (achievements.length > 0) {
                            lines.push('');
                            lines.push(`🏆 *Erfolge:* ${achievements.length} freigeschaltet`);
                            lines.push(`🎖️ *Neueste:* ${achievements.slice(-3).join(', ')}`);
                        }
                        
                        lines.push('');
                        lines.push(`📅 *Aktivitäten:*`);
                        lines.push(`🎁 *Daily zuletzt:* ${lastDaily}`);
                        lines.push(`💼 *Letztes Work:* ${lastWork}${workRemaining ? ` – Wartezeit: ${workRemaining}s` : ''}`);
                        lines.push('');
                        lines.push(`🔑 *Berechtigungen:*`);
                        if (isGroupAdmin) lines.push(`⚡ *Gruppenadmin:* Ja`);
                        if (isTrialModerator) lines.push(`🔰 *Trial Moderator:* Ja`);
                        if (isModerator) lines.push(`🛡️ *Bot-Moderator:* Ja`);
                        if (isCoOwner) lines.push(`🤝 *Co-Owner:* Ja`);
                        if (isOwner) lines.push(`👑 *Owner:* Ja`);
                        if (isPremiumUser) lines.push(`💎 *Premium-Mitglied:* Ja`);
                        lines.push('');
                        lines.push('📋 _Verwende /menu für alle verfügbaren Befehle!_');

                        try {
                            const r = await resolveMention(authorId);
                            if (isPremiumUser) {
                                const userFrame = econ.getPremiumFrame(authorId);
                                await msg.reply(formatPremiumBotMessage('Profile', lines, '💎 Premium Profile', userFrame), { mentions: r.contact ? [r.contact] : [] });
                            } else {
                                await msg.reply(formatBotMessage('Profile', lines, '👤 Benutzer-Profil'), { mentions: r.contact ? [r.contact] : [] });
                            }
                        } catch (e) {
                            if (isPremiumUser) {
                                const userFrame = econ.getPremiumFrame(authorId);
                                await msg.reply(formatPremiumBotMessage('Profile', lines, '💎 Premium Profile', userFrame));
                            } else {
                                await msg.reply(formatBotMessage('Profile', lines, '👤 Benutzer-Profil'));
                            }
                        }
                    } catch (e) {
                        console.error('[error] /me failed:', e);
                        await msg.reply(formatSmartBotMessage('System', [
                            '❌ *Fehler beim Laden des Profils*',
                            '',
                            '🔧 *Problem:* Profildaten konnten nicht abgerufen werden',
                            '❌ *Status:* Systemfehler',
                            '',
                            '🔧 _Versuche es später erneut oder kontaktiere Support!_'
                        ], '❌ System-Fehler', authorId));
                    }
                    break;
                }
                case 'setrand': {
                    console.debug('[debug] handling setrand');
                    
                    // Check if user is premium
                    const isPremiumUser = econ.isPremium(authorId);
                    if (!isPremiumUser) {
                        await msg.reply(formatSmartBotMessage('Premium', [
                            '💎 *Premium-Feature*',
                            '',
                            '🔧 *Problem:* Nur Premium-Mitglieder können Rahmen ändern',
                            '🔧 *Lösung:* Werde Premium-Mitglied',
                            '',
                            '📞 _Kontaktiere einen Owner für Premium-Status!_'
                        ], '💎 Premium erforderlich', authorId));
                        break;
                    }

                    const subCommand = args[0];
                    
                    if (!subCommand || subCommand.toLowerCase() === 'list') {
                        // Show all available frames
                        const currentFrame = econ.getPremiumFrame(authorId);
                        const frameLines = [
                            '🎨 *Premium-Rahmen Auswahl*',
                            '',
                            `🖼️ *Aktueller Rahmen:* Design ${currentFrame}`,
                            '',
                            '🎭 *Verfügbare Designs:*',
                            '',
                            '💎 *Design 1:* Diamond Premium',
                            '   ✨ Klassischer Diamant-Rahmen ✨',
                            '',
                            '🏆 *Design 2:* Golden Luxury',
                            '   ✨ Luxuriöser Gold-Rahmen ✨',
                            '',
                            '👑 *Design 3:* Royal Crown',
                            '   ✨ Königlicher Kronen-Rahmen ✨',
                            '',
                            '⚡ *Design 4:* Neon Cyber',
                            '   ✨ Futuristischer Cyber-Rahmen ✨',
                            '',
                            '🌟 *Design 5:* Mystic Stars',
                            '   ✨ Mystischer Sternen-Rahmen ✨',
                            '',
                            '📝 *Verwendung:* `/setrand <1-5>`',
                            '👑 _Beispiel: /setrand 3 für Royal Crown_'
                        ];
                        
                        await msg.reply(formatPremiumBotMessage('Frames', frameLines, '🎨 Premium Frame Gallery', currentFrame));
                        break;
                    }
                    
                    // Set specific frame
                    const frameId = parseInt(subCommand);
                    if (isNaN(frameId) || frameId < 1 || frameId > 5) {
                        await msg.reply(formatSmartBotMessage('Premium', [
                            '❌ *Ungültige Rahmen-ID*',
                            '',
                            '🔧 *Problem:* Rahmen-ID muss zwischen 1-5 sein',
                            '📋 *Verfügbar:* 1, 2, 3, 4, 5',
                            '',
                            '📝 _Verwende /setrand list für alle Designs_'
                        ], '🎨 Rahmen-Auswahl', authorId));
                        break;
                    }
                    
                    try {
                        econ.setPremiumFrame(authorId, frameId);
                        
                        const frameNames = {
                            1: '💎 Diamond Premium',
                            2: '🏆 Golden Luxury', 
                            3: '👑 Royal Crown',
                            4: '⚡ Neon Cyber',
                            5: '🌟 Mystic Stars'
                        };
                        
                        await msg.reply(formatPremiumBotMessage('Success', [
                            '✅ *Rahmen erfolgreich geändert!*',
                            '',
                            `🎨 *Neuer Rahmen:* ${frameNames[frameId]}`,
                            `🆔 *Design-ID:* ${frameId}`,
                            '',
                            '✅ *Aktiviert:* Alle deine Bot-Nachrichten verwenden jetzt diesen Rahmen!',
                            '',
                            '📝 _Verwende /setrand list um andere Designs zu sehen_'
                        ], '🎨 Premium Frame aktiviert', frameId));
                        
                    } catch (e) {
                        console.error('[error] /setrand failed:', e);
                        await msg.reply(formatSmartBotMessage('Premium', [
                            '❌ *Rahmen-Änderung fehlgeschlagen*',
                            '',
                            '🔧 *Problem:* Rahmen konnte nicht gesetzt werden',
                            '❌ *Status:* Systemfehler',
                            '',
                            '🔧 _Versuche es später erneut!_'
                        ], '❌ System-Fehler', authorId));
                    }
                    break;
                }
                case 'level':
                case 'xp': {
                    console.debug('[debug] handling level/xp');
                    
                    let target = authorId;
                    if (msg.mentionedIds && msg.mentionedIds.length > 0) {
                        target = msg.mentionedIds[0];
                    }
                    
                    const progress = econ.getXPProgress(target);
                    const achievements = econ.getAchievements(target);
                    
                    try {
                        const r = await resolveMention(target);
                        await msg.reply(formatSmartBotMessage('Level', [
                            '📊 *Level & XP Informationen*',
                            '',
                            `👤 *Spieler:* @${r.name}`,
                            `🎯 *Level:* ${progress.currentLevel}`,
                            `⭐ *XP Gesamt:* ${progress.currentXP.toLocaleString('de-DE')}`,
                            '',
                            `📈 *Fortschritt zu Level ${progress.currentLevel + 1}:*`,
                            `📊 *Aktuell:* ${progress.progressXP.toLocaleString('de-DE')} / ${progress.neededXP.toLocaleString('de-DE')} XP`,
                            `📈 *Fortschritt:* ${progress.progressPercent}%`,
                            `📊 *Benötigt:* ${(progress.neededXP - progress.progressXP).toLocaleString('de-DE')} XP`,
                            '',
                            `🏆 *Erfolge:* ${achievements.length} freigeschaltet`,
                            '',
                            '💬 _Schreibe Nachrichten um XP zu sammeln!_'
                        ], '📊 Leveling System', target), { mentions: r.contact ? [r.contact] : [] });
                    } catch (e) {
                        const fallback = registry[target] && registry[target].name ? registry[target].name : target.replace(/@.*/, '');
                        await msg.reply(formatSmartBotMessage('Level', [
                            '📊 *Level & XP Informationen*',
                            '',
                            `👤 *Spieler:* ${fallback}`,
                            `🎯 *Level:* ${progress.currentLevel}`,
                            `⭐ *XP Gesamt:* ${progress.currentXP.toLocaleString('de-DE')}`,
                            '',
                            `📈 *Fortschritt zu Level ${progress.currentLevel + 1}:*`,
                            `📊 *Aktuell:* ${progress.progressXP.toLocaleString('de-DE')} / ${progress.neededXP.toLocaleString('de-DE')} XP`,
                            `📈 *Fortschritt:* ${progress.progressPercent}%`,
                            `📊 *Benötigt:* ${(progress.neededXP - progress.progressXP).toLocaleString('de-DE')} XP`,
                            '',
                            `🏆 *Erfolge:* ${achievements.length} freigeschaltet`,
                            '',
                            '💬 _Schreibe Nachrichten um XP zu sammeln!_'
                        ], '📊 Leveling System', target));
                    }
                    break;
                }
                case 'leaderboard':
                case 'lb': {
                    console.debug('[debug] handling leaderboard');
                    
                    const type = args[0] ? args[0].toLowerCase() : 'coins';
                    
                    if (type === 'xp' || type === 'level') {
                        const leaderboard = type === 'xp' ? econ.getXPLeaderboard(10) : econ.getLevelLeaderboard(10);
                        
                        if (!leaderboard || leaderboard.length === 0) {
                            await msg.reply(formatSmartBotMessage('Leaderboard', [
                                '🏆 *XP/Level Leaderboard*',
                                '',
                                '📊 *Keine Daten verfügbar*',
                                '',
                                '💬 _Schreibe Nachrichten um auf dem Leaderboard zu erscheinen!_'
                            ], '🏆 Rangliste', authorId));
                            break;
                        }
                        
                        const lines = [
                            `🏆 *${type === 'xp' ? 'XP' : 'Level'} Leaderboard*`,
                            ''
                        ];
                        
                        for (let i = 0; i < leaderboard.length; i++) {
                            const entry = leaderboard[i];
                            const medal = i === 0 ? '🥇' : i === 1 ? '🥈' : i === 2 ? '🥉' : `${i + 1}.`;
                            const name = registry[entry.id] && registry[entry.id].name ? registry[entry.id].name : entry.id.replace(/@.*/, '');
                            
                            if (type === 'xp') {
                                lines.push(`${medal} *${name}* – ${entry.xp.toLocaleString('de-DE')} XP (Level ${entry.level})`);
                            } else {
                                lines.push(`${medal} *${name}* – Level ${entry.level} (${entry.xp.toLocaleString('de-DE')} XP)`);
                            }
                        }
                        
                        lines.push('');
                        lines.push('💰 _Verwende /leaderboard coins für Coin-Rangliste_');
                        
                        await msg.reply(formatSmartBotMessage('Leaderboard', lines, '🏆 XP/Level Rangliste'));
                        break;
                    }
                    
                    // Original coin leaderboard
                    const leaderboard = econ.leaderboard(10);
                    if (!leaderboard || leaderboard.length === 0) {
                        await msg.reply(formatSmartBotMessage('Leaderboard', [
                            '💰 *Coin Leaderboard*',
                            '',
                            '📊 *Keine Daten verfügbar*',
                            '',
                            '💰 _Verwende /daily und /work um Coins zu sammeln!_'
                        ], '🏆 Rangliste', authorId));
                        break;
                    }
                    
                    const lines = [
                        '💰 *Coin Leaderboard*',
                        ''
                    ];
                    
                    for (let i = 0; i < leaderboard.length; i++) {
                        const entry = leaderboard[i];
                        const medal = i === 0 ? '🥇' : i === 1 ? '🥈' : i === 2 ? '🥉' : `${i + 1}.`;
                        const name = registry[entry.id] && registry[entry.id].name ? registry[entry.id].name : entry.id.replace(/@.*/, '');
                        lines.push(`${medal} *${name}* – ${entry.balance.toLocaleString('de-DE')} Coins`);
                    }
                    
                    lines.push('');
                    lines.push('📊 _Verwende /leaderboard xp für XP-Rangliste_');
                    
                    await msg.reply(formatSmartBotMessage('Leaderboard', lines, '💰 Economy-System'));
                    break;
                }
                case 'achievements':
                case 'erfolge': {
                    console.debug('[debug] handling achievements');
                    
                    let target = authorId;
                    if (msg.mentionedIds && msg.mentionedIds.length > 0) {
                        target = msg.mentionedIds[0];
                    }
                    
                    const achievements = econ.getAchievements(target);
                    const progress = econ.getXPProgress(target);
                    
                    const achievementNames = {
                        'level_5': '🎖️ Level 5 erreicht',
                        'level_10': '🏅 Level 10 erreicht',
                        'level_25': '🏆 Level 25 erreicht',
                        'level_50': '👑 Level 50 erreicht',
                        'level_100': '💎 Level 100 erreicht',
                        'xp_1k': '⭐ 1.000 XP gesammelt',
                        'xp_5k': '⭐ 5.000 XP gesammelt',
                        'xp_10k': '⭐ 10.000 XP gesammelt',
                        'xp_50k': '⭐ 50.000 XP gesammelt'
                    };
                    
                    const lines = [
                        '🏆 *Erfolge & Achievements*',
                        ''
                    ];
                    
                    try {
                        const r = await resolveMention(target);
                        lines.push(`👤 *Spieler:* @${r.name}`);
                    } catch (e) {
                        const fallback = registry[target] && registry[target].name ? registry[target].name : target.replace(/@.*/, '');
                        lines.push(`👤 *Spieler:* ${fallback}`);
                    }
                    
                    lines.push(`🎯 *Level:* ${progress.currentLevel}`);
                    lines.push(`🏆 *Erfolge:* ${achievements.length}/9 freigeschaltet`);
                    lines.push('');
                    
                    if (achievements.length > 0) {
                        lines.push('🏆 *Freigeschaltete Erfolge:*');
                        for (const achievement of achievements) {
                            const name = achievementNames[achievement] || achievement;
                            lines.push(`✅ ${name}`);
                        }
                        lines.push('');
                    }
                    
                    // Show next achievements to unlock
                    const nextAchievements = [];
                    if (progress.currentLevel < 5) nextAchievements.push('🎖️ Level 5 erreichen');
                    else if (progress.currentLevel < 10) nextAchievements.push('🏅 Level 10 erreichen');
                    else if (progress.currentLevel < 25) nextAchievements.push('🏆 Level 25 erreichen');
                    else if (progress.currentLevel < 50) nextAchievements.push('👑 Level 50 erreichen');
                    else if (progress.currentLevel < 100) nextAchievements.push('💎 Level 100 erreichen');
                    
                    if (progress.currentXP < 1000) nextAchievements.push('⭐ 1.000 XP sammeln');
                    else if (progress.currentXP < 5000) nextAchievements.push('⭐ 5.000 XP sammeln');
                    else if (progress.currentXP < 10000) nextAchievements.push('⭐ 10.000 XP sammeln');
                    else if (progress.currentXP < 50000) nextAchievements.push('⭐ 50.000 XP sammeln');
                    
                    if (nextAchievements.length > 0) {
                        lines.push('🎯 *Nächste Ziele:*');
                        for (const next of nextAchievements.slice(0, 3)) {
                            lines.push(`🎯 ${next}`);
                        }
                        lines.push('');
                    }
                    
                    lines.push('⭐ _Sammle XP durch Nachrichten und Commands!_');
                    
                    try {
                        const r = await resolveMention(target);
                        await msg.reply(formatSmartBotMessage('Achievements', lines, '🏆 Erfolgs-System', target), { mentions: r.contact ? [r.contact] : [] });
                    } catch (e) {
                        await msg.reply(formatSmartBotMessage('Achievements', lines, '🏆 Erfolgs-System', target));
                    }
                    break;
                }
                case 'setowner': {
                    // Disabled: setting owner via command is not allowed. Owner must be set in config.json manually.
                    await msg.reply('⚠️ Dieser Befehl ist deaktiviert. Setze den Bot-Owner in der Datei `config.json` (Eigenschaft `owner`).');
                    break;
                }
                case 'owner': {
                    console.debug('[debug] handling owner', { args });
                    const sub = args[0] ? args[0].toLowerCase() : null;
                    if (!sub) {
                        let lines = [];
                        if (config.owner) lines.push(`👑 Bot-Owner: ${config.owner.replace(/@.*/, '')}`);
                        if (config.coOwner) lines.push(`🤝 Bot-Co-Owner: ${config.coOwner.replace(/@.*/, '')}`);
                        if (lines.length === 0) return await msg.reply('⚠️ Es ist kein Bot-Owner oder Co-Owner gesetzt.');

                        let text = lines.join('\n');
                        const ments = [];
                        try {
                            if (config.owner) {
                                const r = await resolveMention(config.owner);
                                text = text.replace(config.owner.replace(/@.*/, ''), r.name);
                                if (r.contact) ments.push(r.contact);
                            }
                        } catch (e) {}
                        try {
                            if (config.coOwner) {
                                const r = await resolveMention(config.coOwner);
                                text = text.replace(config.coOwner.replace(/@.*/, ''), r.name);
                                if (r.contact) ments.push(r.contact);
                            }
                        } catch (e) {}

                        return await msg.reply(text, { mentions: ments.filter(Boolean) });
                    }
                    if (sub === 'clear' || sub === 'remove') {
                        // Disabled: require manual removal in config.json to avoid accidental or unauthorized clears
                        return await msg.reply('❌ Dieser Befehl ist deaktiviert. Entferne den Bot-Owner manuell aus der Datei `config.json` (Property `owner`).');
                    }
                    if (sub === 'set') {
                        if (!isGroupAdmin) return await msg.reply('🚫 Keine Berechtigung.');
                        const target = (msg.mentionedIds && msg.mentionedIds[0]) || args[1];
                        if (!target) return await msg.reply('Usage: /owner set @user');
                        let ownerId = normalizeId(target) || String(target);
                        if (/^\d+$/.test(ownerId)) ownerId = ownerId + '@c.us';
                        if (ownerId && ownerId.includes('@lid')) {
                            try { const resolved = await resolveLidToCjid(ownerId); if (resolved) ownerId = resolved; } catch (e) { console.error('[error] resolveLidToCjid failed in owner set', e); }
                        }
                        // allow setting both owner and co-owner via owner command
                        const sub2 = args[1] ? args[1].toLowerCase() : null;
                        if (sub2 === 'co' || sub2 === 'coowner') {
                            // Disabled: setting co-owner via command is not allowed. Require manual edit in config.json
                            return await msg.reply('❌ Dieser Befehl ist deaktiviert. Setze den Bot-Co-Owner manuell in der Datei `config.json` (Property `coOwner`).');
                        }
                        config.owner = ownerId; saveConfig();
                        try {
                            const r = await resolveMention(ownerId);
                            return await msg.reply(`❌ Bot-Owner gesetzt auf ${r.name}`, { mentions: r.contact ? [r.contact] : [] });
                        } catch (e) {
                            const fallback = registry[ownerId] && registry[ownerId].name ? ('@'+registry[ownerId].name) : ('@' + String(ownerId).replace(/@.*/, ''));
                            return await msg.reply(`❌ Bot-Owner gesetzt auf ${fallback}`);
                        }
                    }
                    return await msg.reply('Usage: /owner | /owner set @user | /owner clear');
                    break;
                }
                case 'setprefix': {
                    // setprefix <prefix> | setprefix reset - only in groups and only for group admins
                    if (!chat.isGroup) return await msg.reply('🚫 Dieser Befehl ist nur in Gruppen verfügbar.');
                    if (!isGroupAdmin) return await msg.reply('🚫 Keine Berechtigung. Nur Gruppenadmins können den Prefix der Gruppe ändern.');
                    const newp = args[0];
                    if (!newp) return await msg.reply('Usage: /setprefix <prefix> | /setprefix reset');
                    if (newp.toLowerCase() === 'reset' || newp.toLowerCase() === 'clear') {
                        if (config.groupPrefixes && config.groupPrefixes[groupId]) {
                            delete config.groupPrefixes[groupId];
                            saveConfig();
                            return await msg.reply(`❌ Gruppenspezifischer Prefix wurde zurückgesetzt. Der Bot verwendet jetzt globalen Prefix \`${config.prefix || prefix}\`.`);
                        } else {
                            return await msg.reply('⚠️ Es ist kein gruppenspezifischer Prefix gesetzt.');
                        }
                    }
                    if (/\s/.test(newp)) return await msg.reply('❌ Prefix darf keine Leerzeichen enthalten.');
                    if (newp.length > 3) return await msg.reply('❌ Prefix darf maximal 3 Zeichen lang sein.');
                    config.groupPrefixes = config.groupPrefixes || {};
                    config.groupPrefixes[groupId] = newp;
                    saveConfig();
                    return await msg.reply(`✅ Neuer Prefix für diese Gruppe: \`${newp}\``);
                }
                case 'register': {
                    // /register [nickname] - register yourself
                    try {
                        const uid = authorId || normalizeId(msg.author) || normalizeId(msg.from);
                        if (!uid) return await msg.reply('❌ Konnte deine ID nicht bestimmen. Versuche es später erneut.');
                        const provided = args.join(' ').trim();
                        let name = provided || null;
                        if (!name) {
                            try {
                                const c = await msg.getContact().catch(() => null);
                                name = c ? (c.pushname || c.shortName || c.name) : null;
                            } catch (e) { /* ignore */ }
                        }
                        if (!name) name = uid.replace(/[^0-9]/g, '');
                        registry[uid] = { name: name, registeredAt: Date.now() };
                        saveRegistry();
                        try {
                            const r = await resolveMention(uid);
                            await msg.reply(`✅ @${r.name} Du bist nun registriert als: ${name}`, { mentions: r.contact ? [r.contact] : [] });
                        } catch (e) {
                            try {
                                const r = await resolveMention(uid);
                                await msg.reply(`✅ @${r.name} Du bist nun registriert als: ${name}`, { mentions: r.contact ? [r.contact] : [] });
                            } catch (e) {
                                const fallbackName = registry[uid] && registry[uid].name ? ('@'+registry[uid].name) : ('@' + String(uid).replace(/@.*/, ''));
                                await msg.reply(`✅ ${fallbackName} Du bist nun registriert als: ${name}`);
                            }
                        }
                    } catch (e) {
                        console.error('[error] /register failed:', e && (e.stack || e));
                        await msg.reply('❌ Registrierung fehlgeschlagen.');
                    }
                    break;
                }
                case 'unregister': {
                    // /unregister - remove your registration
                    try {
                        const uid = authorId || normalizeId(msg.author) || normalizeId(msg.from);
                        if (!uid) return await msg.reply('❌ Konnte deine ID nicht bestimmen. Versuche es später erneut.');
                        if (!registry[uid]) {
                            try {
                                const r = await resolveMention(uid);
                                return await msg.reply(`⚠️ ${r.name} Du bist nicht registriert.`, { mentions: r.contact ? [r.contact] : [] });
                            } catch (e) {
                                try {
                                    const r = await resolveMention(uid);
                                    return await msg.reply(`⚠️ ${r.name} Du bist nicht registriert.`, { mentions: r.contact ? [r.contact] : [] });
                                } catch (e) {
                                    const fallback = registry[uid] && registry[uid].name ? ('@'+registry[uid].name) : ('@' + String(uid).replace(/@.*/, ''));
                                    return await msg.reply(`⚠️ ${fallback} Du bist nicht registriert.`);
                                }
                            }
                        }
                        delete registry[uid];
                        saveRegistry();
                        try {
                            const r = await resolveMention(uid);
                            await msg.reply(`❌ ${r.name} Du wurdest abgemeldet.`, { mentions: r.contact ? [r.contact] : [] });
                        } catch (e) {
                            try {
                                const r = await resolveMention(uid);
                                await msg.reply(`❌ ${r.name} Du wurdest abgemeldet.`, { mentions: r.contact ? [r.contact] : [] });
                            } catch (e) {
                                const fallbackName = registry[uid] && registry[uid].name ? registry[uid].name : uid;
                                await msg.reply(`❌ ${fallbackName} Du wurdest abgemeldet.`);
                            }
                        }
                    } catch (e) {
                        console.error('[error] /unregister failed:', e && (e.stack || e));
                        await msg.reply('❌ Fehler beim Abmelden.');
                    }
                    break;
                }
                case 'coinflip': {
                    console.debug('[debug] handling coinflip', { args });
                    const num = args.find(a => /^\d+(?:\.\d+)?$/.test(a));
                    const choice = args.find(a => /^(kopf|zahl)$/i.test(a));
                    if (!num || !choice) return await msg.reply('Usage: /coinflip <betrag> <kopf|zahl>');
                    const bet = Number(num);
                    try {
                        const r = econ.coinflip(authorId, bet, choice.toLowerCase());
                        if (r.win) await msg.reply(`🎉 Gewinn! Die Münze zeigte ${r.flip}. Du gewinnst ${r.payout} Coins!`);
                        else await msg.reply(`❌ Verloren. Die Münze zeigte ${r.flip}. Besser Glück beim nächsten Mal.`);
                    } catch (errGame) { await msg.reply('❌ Fehler: ' + (errGame.message || 'Spiel fehlgeschlagen')); }
                    break;
                }
                case 'dice': {
                    console.debug('[debug] handling dice', { args });
                    const num = args.find(a => /^\d+(?:\.\d+)?$/.test(a));
                    const guess = args.find(a => /^[1-6]$/.test(a));
                    if (!num || !guess) return await msg.reply('Usage: /dice <betrag> <1-6>');
                    const bet = Number(num);
                    const g = Number(guess);
                    try {
                        const r = econ.dice(authorId, bet, g);
                        if (r.win) await msg.reply(`🎉 Richtig! Die Zahl war ${r.roll}. Du gewinnst ${r.payout} Coins!`);
                        else await msg.reply(`❌ Falsch. Die Zahl war ${r.roll}.`);
                    } catch (errGame) { await msg.reply('❌ Fehler: ' + (errGame.message || 'Spiel fehlgeschlagen')); }
                    break;
                }
                case 'slots': {
                    console.debug('[debug] handling slots', { args });
                    const num = args.find(a => /^\d+(?:\.\d+)?$/.test(a));
                    if (!num) return await msg.reply('Usage: /slots <betrag>');
                    const bet = Number(num);
                    try {
                        const r = econ.slots(authorId, bet);
                        const board = `${r.a} | ${r.b} | ${r.c}`;
                        if (r.win) await msg.reply(`🎰 ${board}\n🎉 Triple! Du gewinnst ${r.payout} Coins!`);
                        else await msg.reply(`🎰 ${board}\n❌ Leider verloren.`);
                    } catch (errGame) { await msg.reply('❌ Fehler: ' + (errGame.message || 'Slots fehlgeschlagen')); }
                    break;
                }
                case 'lotto': {
                    console.debug('[debug] handling lotto', { args });
                    const sub = (args && args[0]) ? args[0].toLowerCase() : '';
                    if (sub === 'buy') {
                        const nums = args[1] || null;
                        try { econ.buyLottoTicket(groupId, authorId, nums || []); await msg.reply('🎫 Lotto-Ticket gekauft. Viel Glück!'); } catch (errL) { console.error('[error] /lotto buy failed:', errL); await msg.reply('Fehler beim Kaufen des Lotto-Tickets.'); }
                    } else if (sub === 'draw') {
                        if (!isGroupAdmin) return await msg.reply('🚫 Keine Berechtigung.');
                        try { const res = econ.drawLotto(groupId); await msg.reply(`🎫 Lotto gezogen: Zahlen ${res.numbers.join(', ')}\nGewinner: ${res.winners.length ? res.winners.join(', ') : 'Keine Gewinner'}\nPott: ${res.pot} Coins`); } catch (errD) { console.error('[error] /lotto draw failed:', errD); await msg.reply('Fehler beim Ziehen des Lottos.'); }
                    } else { await msg.reply('Usage: /lotto buy [n1,n2,...]  oder /lotto draw (nur Admins)'); }
                    break;
                }
                case 'shop': {
                    console.debug('[debug] handling shop');
                    // Calculate premium status to show premium items
                    const isPremiumUser = econ.isPremium(authorId);
                    const items = econ.listShop(isPremiumUser);
                    if (!items || items.length === 0) return await msg.reply('🛍️ Shop ist leer.');
                    const lines = items.map(i => `${i.id}: ${i.name} – ${i.price} Coins – ${i.description}`);
                    await msg.reply(`🛍️ Shop:\n${lines.join('\n')}`);
                    break;
                }
                case 'buy': {
                    console.debug('[debug] handling buy', { args });
                    const itemId = args[0];
                    if (!itemId) return await msg.reply('Usage: /buy <itemId>');
                    try { 
                        const isPremiumUser = econ.isPremium(authorId);
                        const item = econ.buyItem(authorId, itemId, isPremiumUser); 
                        await msg.reply(`✅ Du hast ${item.name} gekauft für ${item.price} Coins.`); 
                    } catch (errB) { 
                        await msg.reply('Fehler: ' + (errB.message || 'Kauf fehlgeschlagen')); 
                    }
                    break;
                }
                case 'inventory':
                case 'inv': {
                    console.debug('[debug] handling inventory');
                    const inv = econ.getInventory(authorId);
                    if (!inv || inv.length === 0) return await msg.reply('🎒 Dein Inventar ist leer.');
                    const lines = inv.map((it, idx) => `${idx+1}. ${it.name} (${it.id})`);
                    await msg.reply(`🎒 Dein Inventar:\n${lines.join('\n')}`);
                    break;
                }
                case 'id': {
                    console.debug('[debug] handling id');
                    try {
                        let target = null;
                        if (msg.mentionedIds && msg.mentionedIds.length > 0) {
                            target = msg.mentionedIds[0];
                        } else if (msg.hasQuotedMsg) {
                            const quoted = await msg.getQuotedMessage();
                            target = (quoted && (quoted.author || quoted.from)) || null;
                        }
                        if (!target) return await msg.reply('❌ Bitte antworte auf eine Nachricht oder markiere einen Nutzer mit @, z.B. `/id @user`.');
                        try {
                            const r = await resolveMention(target);
                            await msg.reply(`❌ Die ID von ${r.name} ist: ${target}`, { mentions: r.contact ? [r.contact] : [] });
                        } catch (e) {
                            const fallback = registry[target] && registry[target].name ? registry[target].name : target.replace(/@.*/, '');
                            await msg.reply(`❌ Die ID von ${fallback} ist: ${target}`);
                        }
                    } catch (e) {
                        console.error('[error] /id failed:', e && (e.stack || e));
                        await msg.reply('❌ Fehler beim Abrufen der ID.');
                    }
                    break;
                }
                case 'sell': {
                    console.debug('[debug] handling sell', { args });
                    const itemId = args[0];
                    if (!itemId) return await msg.reply('Usage: /sell <itemId>');
                    try { const gain = econ.sellItem(authorId, itemId); await msg.reply(`❌ Du hast ${gain} Coins erhalten (Verkauf).`); } catch (errS) { await msg.reply('Fehler: ' + (errS.message || 'Verkauf fehlgeschlagen')); }
                    break;
                }
                case 'use': {
                    console.debug('[debug] handling use', { args });
                    const itemId = args[0];
                    if (!itemId) return await msg.reply('Usage: /use <itemId>');
                    try { const it = econ.useItem(authorId, itemId); await msg.reply(`❌ Du hast ${it.name} verwendet.`); } catch (errU) { await msg.reply('Fehler: ' + (errU.message || 'Gebrauch fehlgeschlagen')); }
                    break;
                }
                case 'jobs': {
                    console.debug('[debug] handling jobs');
                    // Calculate premium status to show premium jobs
                    const isPremiumUser = econ.isPremium(authorId);
                    const jobs = econ.listJobs(isPremiumUser);
                    if (!jobs || jobs.length === 0) return await msg.reply('❌ Keine Jobs verfügbar.');
                    const lines = jobs.map(j => `${j.id}: ${j.name} – ${j.pay_min}-${j.pay_max} Coins – ${j.description}`);
                    await msg.reply(`💼 Verfügbare Jobs:\n${lines.join('\n')}`);
                    break;
                }
                case 'job': {
                    console.debug('[debug] handling job', { args });
                    const sub = args[0] ? args[0].toLowerCase() : null;
                    // show current job
                    if (!sub) {
                        try {
                            const dbInfo = econ.getUser(authorId);
                            if (!dbInfo || !dbInfo.job) return await msg.reply('Du hast aktuell keinen Job.');
                            console.debug('[debug] /job show', { authorId, storedJob: dbInfo.job });
                            const job = econ.getJob(dbInfo.job);
                            console.debug('[debug] /job show resolved job', { authorId, storedJob: dbInfo.job, job });
                            if (!job) return await msg.reply('❌ Du hast einen ungültigen Job. Bitte k–ndige mit `/job quit` und nimm einen neuen Job an.');
                            return await msg.reply(`💼 Dein Job: ${job.name} – ${job.pay_min}-${job.pay_max} Coins`);
                        } catch (e) {
                            console.error('[error] /job show failed:', e);
                            return await msg.reply('❌ Fehler beim Abrufen deines Jobs.');
                        }
                    }

                    // take a job
                    if (sub === 'take') {
                        const jobId = args[1];
                        if (!jobId) return await msg.reply('Usage: /job take <jobId>');
                        try {
                            // Calculate premium status
                            const isPremiumUser = econ.isPremium(authorId);
                            const after = await econ.takeJob(authorId, jobId, isPremiumUser);
                            const jobObjInput = econ.getJob(jobId);
                            const jobObjStored = econ.getJob(after && after.job ? after.job : jobId);
                            console.debug('[debug] /job take success', { authorId, jobId, isPremiumUser, stored: after && after.job, jobObjInput, jobObjStored });
                            if (jobObjStored) await msg.reply(`✅ Job ${jobObjStored.name} (${jobObjStored.id}) angenommen.`);
                            else if (jobObjInput) await msg.reply(`✅ Job ${jobObjInput.name} (${jobObjInput.id}) angenommen.`);
                            else await msg.reply(`✅ Job ${jobId} angenommen.`);
                        } catch (errJ) {
                            console.error('[error] /job take failed:', errJ);
                            await msg.reply('❌ Fehler: ' + (errJ.message || 'Job konnte nicht angenommen werden'));
                        }
                        return;
                    }

                    // quit job
                    if (sub === 'quit') {
                        try {
                            await econ.quitJob(authorId);
                            console.debug('[debug] /job quit success', { authorId });
                            await msg.reply('❌ Du hast deinen Job gekündigt.');
                        } catch (errJ) {
                            console.error('[error] /job quit failed:', errJ);
                            await msg.reply('❌ Fehler: ' + (errJ.message || 'K–ndigung fehlgeschlagen'));
                        }
                        return;
                    }

                    // unknown subcommand
                    await msg.reply('Usage: /job | /job take <jobId> | /job quit');
                    break;
                }
                case 'house': {
                    console.debug('[debug] handling house', { args });
                    const sub = args[0] ? args[0].toLowerCase() : null;
                            if (sub === 'list') {
                        console.debug('[debug] handling house list');
                        try {
                            const houses = econ.listHouses();
                            if (!houses || houses.length === 0) return await msg.reply('Keine Häuser im Shop.');
                            const lines = houses.map(h => `${h.id}: ${h.name} – ${h.price} Coins`);
                            await msg.reply(`🏠 Verfügbare Häuser:\n${lines.join('\n')}`);
                        } catch (errL) {
                            console.error('[error] /house list failed:', errL);
                            await msg.reply('❌ Fehler beim Anzeigen der H–user.');
                        }
                    } else if (sub === 'buy') {
                        const idHouse = args[1];
                        if (!idHouse) return await msg.reply('Usage: /house buy <houseId>');
                        try { const h = econ.buyHouse(authorId, idHouse); await msg.reply(`🏠 Du hast ein Haus gekauft: ${h.name}`); } catch (errH) { await msg.reply('Fehler: ' + (errH.message || 'Haus-Kauf fehlgeschlagen')); }
                    } else if (sub === 'info') {
                        try { const info = econ.houseInfo(authorId); if (!info) return await msg.reply('❌ Du besitzt kein Haus.'); await msg.reply(`🏠 Haus: ${info.name} – ${info.description} – Preis: ${info.price} Coins`); } catch (e) { console.error('[error] /house info failed:', e); await msg.reply('Fehler beim Abrufen der Haus-Info.'); }
                    } else { await msg.reply('Usage: /house list | /house buy <houseId>  oder /house info'); }
                    break;
                }
                case 'take': {
                    // accept "take job <jobId>" as a convenience
                    if (args && args[0] && args[0].toLowerCase() === 'job') {
                        const jobId = args[1];
                        if (!jobId) return await msg.reply('Usage: take job <jobId>');
                        try {
                            // Calculate premium status
                            const isPremiumUser = econ.isPremium(authorId);
                            const after = await econ.takeJob(authorId, jobId, isPremiumUser);
                            const jobObj = econ.getJob(after && after.job ? after.job : jobId);
                            if (jobObj) await msg.reply(`✅ Job ${jobObj.name} (${jobObj.id}) angenommen.`);
                            else await msg.reply(`✅ Job ${jobId} angenommen.`);
                        } catch (err) {
                            console.error('[error] take job failed:', err);
                            await msg.reply('❌ Fehler: ' + (err && (err.message || 'Job konnte nicht angenommen werden')));
                        }
                    }
                    break;
                }
                case 'logout': {
                    console.debug('[debug] handling logout');
                    if (!isOwner && !isCoOwner && !isModerator) {
                        return await msg.reply(formatSmartBotMessage('System', [
                            '🚫 *Keine Berechtigung*',
                            '',
                            '⚠️ *Problem:* Nur Owner/Co-Owner/Moderator können den Bot abmelden',
                            '🔒 *Status:* Zugriff verweigert',
                            '',
                            '🛡️ _Wende dich an einen Moderator!_'
                        ], '🚫 Logout-Fehler', authorId));
                    }
                    
                    try {
                        await msg.reply(formatSmartBotMessage('System', [
                            '🔄 *Bot wird abgemeldet...*',
                            '',
                            '⏳ *Status:* Logout wird durchgeführt',
                            '🔓 *Aktion:* Session wird gelöscht',
                            '',
                            '📱 _Nach dem Neustart wird ein QR-Code angezeigt!_'
                        ], '🔄 Logout-Prozess', authorId));
                        
                        console.log('[info] Bot logout initiated by', authorId);
                        
                        // Destroy the client and clear session
                        await client.destroy();
                        
                        // Exit the process so it can be restarted
                        process.exit(0);
                        
                    } catch (e) {
                        console.error('[error] /logout failed:', e && (e.stack || e));
                        return await msg.reply(formatSmartBotMessage('System', [
                            '❌ *Logout fehlgeschlagen*',
                            '',
                            '⚠️ *Problem:* Fehler beim Abmelden',
                            '🔧 *Lösung:* Versuche es erneut oder starte den Bot manuell neu',
                            '',
                            '🆘 _Kontaktiere Support bei anhaltenden Problemen!_'
                        ], '❌ Logout-Fehler', authorId));
                    }
                    break;
                }
                default: {
                    // unknown command: suggest similar commands
                    try {
                        // If this command is handled by other handlers (outside the economy switch), skip the "unknown" suggestion
                        const EXTERNALLY_HANDLED = ['warn','delwarn','kick','promote','demote','lock','unlock','tempban','mute','unmute','mutes','del','whoami','setprefix','setowner','owner','dsgvo','agb','autospam','antispam','runtime','ping','allcmds','me','menu','botban','botunban','bottempban','id','fixjobs','botwarn','botdelwarn','setpremium','removepremium','logout','todo','fixrands','join','joingroup','rank','berechtigungen','shutdown','an','grplock','grpunlock','cmdlock','cmdunlock','grpid','welcome','goodbye','rules','stats','afk'];
                        if (EXTERNALLY_HANDLED.includes(command)) {
                            console.debug('[debug] skipping unknown suggestion for externally-handled command', { command });
                            break;
                        }

                        const KNOWN_COMMANDS = ['ping','menu','me','balance','bal','daily','work','pay','leaderboard','leaderbord','coinflip','dice','slots','lotto','shop','buy','inventory','inv','sell','use','jobs','job','house','take','warn','delwarn','kick','promote','demote','lock','unlock','tempban','mute','unmute','mutes','del','fixjobs','allcmds','botwarn','botdelwarn','logout','todo','fixrands','join','joingroup','rank','berechtigungen','shutdown','an','grplock','grpunlock'];

                        function levenshtein(a, b) {
                            if (a === b) return 0;
                            if (a.length === 0) return b.length;
                            if (b.length === 0) return a.length;
                            let v0 = new Array(b.length + 1).fill(0);
                            let v1 = new Array(b.length + 1).fill(0);
                            for (let i = 0; i <= b.length; i++) v0[i] = i;
                            for (let i = 0; i < a.length; i++) {
                                v1[0] = i + 1;
                                for (let j = 0; j < b.length; j++) {
                                    const cost = a[i] === b[j] ? 0 : 1;
                                    v1[j + 1] = Math.min(v1[j] + 1, v0[j + 1] + 1, v0[j] + cost);
                                }
                                for (let k = 0; k < v0.length; k++) v0[k] = v1[k];
                            }
                            return v0[b.length];
                        }

                        function getSuggestions(input, candidates, max = 3) {
                            if (!input) return [];
                            const inLower = input.toLowerCase();
                            // prioritize prefix and contains matches
                            const prefixMatches = candidates.filter(c => c.startsWith(inLower));
                            const containsMatches = candidates.filter(c => !c.startsWith(inLower) && c.includes(inLower));
                            const scored = candidates
                                .filter(c => !prefixMatches.includes(c) && !containsMatches.includes(c))
                                .map(c => ({ c, d: levenshtein(inLower, c) }))
                                .sort((a, b) => a.d - b.d)
                                .map(x => x.c);

                            const merged = [...prefixMatches, ...containsMatches, ...scored];
                            // compute normalized similarity and filter
                            const uniq = [...new Set(merged)].slice(0, 10);
                            const withScore = uniq.map(c => {
                                const d = levenshtein(inLower, c);
                                const score = 1 - (d / Math.max(inLower.length, c.length));
                                return { c, score };
                            }).filter(x => x.score >= 0.3).sort((a, b) => b.score - a.score).slice(0, max).map(x => x.c);
                            return withScore;
                        }

                        const suggestions = getSuggestions(command, KNOWN_COMMANDS, 4);
                        if (suggestions && suggestions.length > 0) {
                            const line = suggestions.map(s => `${usedPrefix}${s}`).join(', ');
                            await msg.reply(`❌ Diesen Command gibt es nicht. Meintest du vielleicht: ${line}`);
                        } else {
                            await msg.reply('❌ Diesen Command gibt es nicht. Nutze `/menu` für eine Liste der Befehle.');
                        }
                    } catch (e) {
                        console.error('[error] unknown-command suggestion failed:', e);
                    }
                    break;
                }
            }
        }
    } catch (e) {
        console.error('[error] economy dispatch failed:', e);
    }

    // AUTOSPAM - pr–fe, ob Nutzer viele Nachrichten in kurzer Zeit sendet (nur Gruppen)
    try {
        if (!msg.fromMe && chat.isGroup) {
            const gid = groupId;
            spamTracker[gid] = spamTracker[gid] || {};
            let uid = authorId || normalizeId(msg.author) || normalizeId(msg.from);
            // normalize uid to consistent form for warns map
            try {
                if (uid && typeof uid === 'string') {
                    if (/^\d+$/.test(uid)) uid = uid + '@c.us';
                    if (uid.includes('@lid')) {
                        const resolved = await resolveLidToCjid(uid).catch(() => null);
                        if (resolved) uid = resolved;
                    }
                } else {
                    uid = normalizeId(uid) || uid;
                }
            } catch (e) { console.debug('[debug] autospam uid normalization failed', e && (e.message || e)); }

            if (uid) {
                // per-group autospam toggle - default: enabled
                const autoSpamEnabled = (config.groupAutospam && typeof config.groupAutospam[gid] !== 'undefined') ? config.groupAutospam[gid] : true;
                if (autoSpamEnabled) {
                    const now = Date.now();
                    spamTracker[gid][uid] = spamTracker[gid][uid] || { timestamps: [], lastWarnAt: 0 };
                    const entry = spamTracker[gid][uid];
                    entry.timestamps.push(now);
                    const cutoff = now - spamConfig.windowMs;
                    entry.timestamps = entry.timestamps.filter(t => t >= cutoff);

                    if (entry.timestamps.length >= spamConfig.max && (!entry.lastWarnAt || now - entry.lastWarnAt > spamConfig.warnCooldownMs)) {
                        entry.lastWarnAt = now;
                        // Issue automatic warn
                        warns[gid] = warns[gid] || {};
                        const prev = warns[gid][uid] || 0;
                        warns[gid][uid] = prev + 1;
                        saveWarns();
                        try {
                            const r = await resolveMention(uid);
                            await msg.reply(`⚠️ Automatische Verwarnung wegen Spam: @${r.name} (${warns[gid][uid]}/3)`, { mentions: r.contact ? [r.contact] : [] });
                        } catch (e) {
                            const fallback = registry[uid] && registry[uid].name ? registry[uid].name : uid.replace(/@.*/, '');
                            msg.reply(`⚠️ Automatische Verwarnung wegen Spam: ${fallback} (${warns[gid][uid]}/3)`);
                        }

                        // If reaches 3, kick
                        if (warns[gid][uid] >= 3) {
                            try {
                                const r = await resolveMention(uid);
                                await msg.reply(`🚨 @${r.name} hat 3 Warns erreicht und wird aus der Gruppe entfernt.`, { mentions: r.contact ? [r.contact] : [] });
                            } catch (e) {
                                const fallback = registry[uid] && registry[uid].name ? registry[uid].name : uid.replace(/@.*/, '');
                                msg.reply(`🚨 ${fallback} hat 3 Warns erreicht und wird aus der Gruppe entfernt.`);
                            }
                            try {
                                await chat.removeParticipants([uid]);
                                msg.reply('✅ Person wurde entfernt.');
                                delete warns[gid][uid];
                                saveWarns();
                            } catch (err) {
                                msg.reply('❌ Fehler: Bot muss Admin sein.');
                            }
                        }
                    }
                }
            }
        }
    } catch (e) {
        console.error('[error] Autospam check failed:', e);
    }

    // /ping - simple ping (für alle)
    if (command === 'ping') {
        try {
            const t0 = Date.now();
            const latency = Date.now() - t0;
            await msg.reply(formatSmartBotMessage('System', [
                '🏓 *Pong!*',
                '',
                `⚡ *Latenz:* ${latency} ms`,
                '✅ *Status:* Online und bereit',
                '',
                '⚡ _Bot reagiert schnell und zuverlässig!_'
            ], '🏓 Ping-Test', authorId));
            return;
        } catch (e) {
            console.error('[error] /ping failed:', e && (e.stack || e));
            return msg.reply(formatSmartBotMessage('System', [
                '❌ *Ping-Fehler*',
                '',
                '⚠️ *Problem:* Latenz konnte nicht gemessen werden',
                '❌ *Status:* Systemfehler',
                '',
                '🔧 _Versuche es erneut oder kontaktiere Support!_'
            ], '❌ Ping-Fehler', authorId));
        }
    }

    // /runtime - Zeigt die aktuellen Ping/Latenz des Bots in ms (verfügbar für alle, au–er Bot-gesperrte)
    if (command === 'runtime') {
        try {
            const t0 = Date.now();
            const latency = Date.now() - t0;
            await msg.reply(formatSmartBotMessage('System', [
                '⚡ *Runtime-Status*',
                '',
                `⚡ *Latenz:* ${latency} ms`,
                '✅ *Status:* Online und aktiv',
                '⚡ *Uptime:* Läuft stabil',
                '',
                '🤖 _Bot ist bereit für deine Befehle!_'
            ], '⚡ Runtime-Check', authorId));
            return;
        } catch (e) {
            console.error('[error] /runtime failed:', e && (e.stack || e));
            return msg.reply(formatSmartBotMessage('System', [
                '❌ *Runtime-Fehler*',
                '',
                '⚠️ *Problem:* Runtime-Daten nicht verfügbar',
                '❌ *Status:* Systemfehler',
                '',
                '🔧 _Versuche es erneut oder kontaktiere Support!_'
            ], '❌ Runtime-Fehler', authorId));
        }
    }

    // /whoami - Debug: zeigt authorId, owner, Kontaktinfo und ob der Bot dich als Admin sieht
    if (command === "whoami") {
        try {
            const contact = authorContact || await msg.getContact().catch(() => null);
            const contactId = normalizeId(contact && contact.id) || 'N/A';
            const contactNumber = contact && contact.number ? contact.number : (contactId !== 'N/A' ? contactId.replace(/[^0-9]/g, '') : 'N/A');
            const ownerId = chat.owner ? normalizeId(chat.owner) : 'N/A';
            const participantsInfo = (participants && Array.isArray(participants)) ? participants.slice(0,10).map(p => ({ id: normalizeId(p.id||p), isAdmin: !!p.isAdmin, adminField: p.admin, roleField: p.role })) : [];
            try {
                const ra = await resolveMention(authorId);
                const ro = ownerId && ownerId !== 'N/A' ? await resolveMention(ownerId).catch(() => null) : null;
                await msg.reply(`authorId: ${ra.name}\nauthorContactId: ${contactId}\nauthorContactNumber: ${contactNumber}\nownerId: ${ro ? ro.name : (ownerId && ownerId !== 'N/A' ? ownerId : 'N/A')}\nisGroupAdmin: ${isGroupAdmin}\nparticipants (sample): ${JSON.stringify(participantsInfo)}`, { mentions: [ra.contact].filter(Boolean).concat(ro && ro.contact ? [ro.contact] : []) });
            } catch (e) {
                const fallbackAuthor = registry[authorId] && registry[authorId].name ? registry[authorId].name : authorId.replace(/@.*/, '');
                const fallbackOwner = ownerId && ownerId !== 'N/A' ? (registry[ownerId] && registry[ownerId].name ? registry[ownerId].name : ownerId.replace(/@.*/, '')) : 'N/A';
                await msg.reply(`authorId: ${fallbackAuthor}\nauthorContactId: ${contactId}\nauthorContactNumber: ${contactNumber}\nownerId: ${fallbackOwner}\nisGroupAdmin: ${isGroupAdmin}\nparticipants (sample): ${JSON.stringify(participantsInfo)}`);
            }
        } catch (e) {
            console.error('[error] /whoami failed:', e);
            msg.reply('❌ Fehler beim Ausführen von /whoami. Sieh in der Konsole nach.');
        }
    }

    // /grpid - Shows group ID (available for everyone)
    if (command === "grpid") {
        if (!chat.isGroup) {
            return msg.reply('🚫 Dieser Befehl ist nur in Gruppen verfügbar.');
        }
        
        const groupId = chat.id._serialized;
        return msg.reply(formatSmartBotMessage('Gruppen-ID', [
            '🆔 *Gruppen-Informationen*',
            '',
            `📋 *Gruppen-ID:* ${groupId}`,
            `📱 *Chat-Typ:* Gruppe`,
            '',
            '📝 _Diese ID wird für Bot-Konfigurationen verwendet_'
        ], '🆔 Gruppen-Info', authorId));
    }

    // /setprefix (group-specific)
    if (command === "setprefix") {
        if (!chat.isGroup) return msg.reply('🚫 Dieser Befehl ist nur in Gruppen verfügbar.');
        if (!isGroupAdmin) return msg.reply('🛡️ Keine Berechtigung. Nur Gruppenadmins können den Prefix der Gruppe ändern.');
        if (!args[0]) return msg.reply('Usage: /setprefix <prefix> | /setprefix reset');
        const newp = args[0];
        if (newp.toLowerCase() === 'reset' || newp.toLowerCase() === 'clear') {
            if (config.groupPrefixes && config.groupPrefixes[groupId]) {
                delete config.groupPrefixes[groupId];
                saveConfig();
                return msg.reply(`✅ Gruppenspezifischer Prefix wurde zurückgesetzt. Der Bot verwendet jetzt globalen Prefix \`${config.prefix || prefix}\`.`);
            } else {
                return msg.reply('⚠️ Es ist kein gruppenspezifischer Prefix gesetzt.');
            }
        }
        if (/\s/.test(newp)) return msg.reply('❌ Prefix darf keine Leerzeichen enthalten.');
        if (newp.length > 3) return msg.reply('❌ Prefix darf maximal 3 Zeichen lang sein.');
        config.groupPrefixes = config.groupPrefixes || {};
        config.groupPrefixes[groupId] = newp;
        saveConfig();
        return msg.reply(`✅ Neuer Prefix für diese Gruppe: \`${newp}\``);
    }

    // /autospam (group-specific on|off)
    if (command === 'autospam') {
        if (!chat.isGroup) return msg.reply('🚫 Dieser Befehl ist nur in Gruppen verfügbar.');
        if (!isGroupAdmin) return msg.reply('🛡️ Keine Berechtigung. Nur Gruppenadmins können Autospam konfigurieren.');
        const opt = args[0] ? String(args[0]).toLowerCase() : null;
        if (!opt) {
            const cur = (config.groupAutospam && typeof config.groupAutospam[groupId] !== 'undefined') ? (config.groupAutospam[groupId] ? 'an' : 'aus') : 'an';
            return msg.reply(`Autospam ist derzeit: \`${cur}\` (Nutze /autospam an oder /autospam aus)`);
        }
        if (['an','on','true','ein'].includes(opt)) {
            config.groupAutospam = config.groupAutospam || {};
            config.groupAutospam[groupId] = true;
            saveConfig();
            return msg.reply('✅ Autospam aktiviert für diese Gruppe.');
        }
        if (['aus','off','false'].includes(opt)) {
            config.groupAutospam = config.groupAutospam || {};
            config.groupAutospam[groupId] = false;
            saveConfig();
            return msg.reply('✅ Autospam deaktiviert für diese Gruppe.');
        }
        return msg.reply('Usage: /autospam an|aus');
    }

    // /antispam (group-specific on|off) - alias for autospam
    if (command === 'antispam') {
        if (!chat.isGroup) return msg.reply('🚫 Dieser Befehl ist nur in Gruppen verfügbar.');
        if (!isGroupAdmin) return msg.reply('🛡️ Keine Berechtigung. Nur Gruppenadmins können Antispam konfigurieren.');
        const opt = args[0] ? String(args[0]).toLowerCase() : null;
        if (!opt) {
            const cur = (config.groupAutospam && typeof config.groupAutospam[groupId] !== 'undefined') ? (config.groupAutospam[groupId] ? 'an' : 'aus') : 'aus';
            return msg.reply(`Antispam ist derzeit: \`${cur}\` (Nutze /antispam an oder /antispam aus)`);
        }
        if (['an','on','true','ein'].includes(opt)) {
            config.groupAutospam = config.groupAutospam || {};
            config.groupAutospam[groupId] = true;
            saveConfig();
            return msg.reply('✅ Antispam aktiviert für diese Gruppe.');
        }
        if (['aus','off','false'].includes(opt)) {
            config.groupAutospam = config.groupAutospam || {};
            config.groupAutospam[groupId] = false;
            saveConfig();
            return msg.reply('✅ Antispam deaktiviert für diese Gruppe.');
        }
        return msg.reply('Usage: /antispam an|aus');
    }

    // /dsgvo - Datenschutzerkl?rung (für alle Nutzer)
    if (command === 'dsgvo') {
        const privacy = `🔒 Aktualisierte Datenschutzerklärung für AegisBot (DSGVO-konform)
Stand: 30.12.2025
Verantwortlicher: Betreiber des WhatsApp-Bots "AegisBot" 

1. Zweck der Datenverarbeitung
AegisBot verarbeitet personenbezogene Daten ausschlie–lich zur Bereitstellung von Moderations- und Automatisierungsfunktionen in WhatsApp-Gruppen

2. Verarbeitete Daten
AegisBot verarbeitet folgende Daten:

- Telefonnummern
- Nachrichteninhalte, soweit sie zur Funktion notwendig sind
- Log-Daten 
- Registrierungsdaten

3. Speicherdauer
Registrierte Nutzerdaten werden nur so lange gespeichert, wie der Nutzer registriert ist.
Sobald ein Nutzer /unregister ausführt, werden seine Daten vollständig gelöscht.

Log-Daten können technisch bedingt l–nger gespeichert werden, jedoch nur zur Sicherstellung der Funktionsf–higkeit.

Nachrichteninhalte werden nur temporär verarbeitet und nicht dauerhaft gespeichert.

4. Rechtsgrundlage
Art. 6 Abs. 1 lit. b DSGVO – Nutzung des Bots

Art. 6 Abs. 1 lit. f DSGVO – Funktionssicherheit, Missbrauchsvermeidung

5. Weitergabe von Daten
Es erfolgt keine Weitergabe an Dritte, au–er wenn gesetzlich vorgeschrieben oder technisch notwendig ist

6. Rechte der Nutzer
Nutzer können jederzeit:

- Auskunft –ber gespeicherte Daten erhalten
- Löschung verlangen
- Widerspruch einlegen
- Berichtigung verlangen

Anfragen können an den Inhaber gesendet werden (+49 15174203668)

7. Sicherheit
Es werden angemessene technische und organisatorische Ma–nahmen getroffen, um Daten vor unbefugtem Zugriff zu sch–tzen.`;
        return msg.reply(privacy);
    }

    // Common guard: prevent group-only commands from being used in private chats
    // Centralized check to provide a consistent message.
    try {
        if (!chat.isGroup && command) {
            const GROUP_ONLY = new Set(['warn','delwarn','kick','promote','demote','lock','unlock','tempban','mute','unmute','mutes','setprefix','prefix','autospam','antispam']);
            if (GROUP_ONLY.has(command)) {
                return msg.reply('🚫 Diesen Befehl kannst du nur in Gruppen nutzen.');
            }
        }
    } catch (e) {
        console.error('[error] group-only guard failed:', e && (e.stack || e));
    }

    // handle prefixed '/prefix' command (consistent with bare keyword)
    if (command === 'prefix') {
        if (!chat.isGroup) return msg.reply('🚫 Diesen Befehl kannst du nur in Gruppen nutzen.');
        try {
            const grpPrefix = (config.groupPrefixes && config.groupPrefixes[groupId]) ? config.groupPrefixes[groupId] : (config.prefix || prefix);
            return msg.reply(`Der aktuelle Prefix für diese Gruppe ist: \`${grpPrefix}\``);
        } catch (e) {
            console.error('[error] /prefix handler failed:', e && (e.stack || e));
            return msg.reply('❌ Fehler beim Abrufen des Prefixes.');
        }
    }

    // /agb - Allgemeine Geschäftsbedingungen (für alle Nutzer)
    if (command === 'agb') {
        const agb = `📜 AGB für AegisBot
Stand: 30.12.2025
Geltungsbereich: Diese Allgemeinen Geschäftsbedingungen gelten für die Nutzung des WhatsApp-Bots "AegisBot".

1. Leistungsbeschreibung
AegisBot ist ein Moderations- und Automatisierungsbot für WhatsApp-Gruppen.
Der Bot bietet u.?a.:

- Moderationsfunktionen
- Automatische Reaktionen
- Nutzerregistrierung und Rollenverwaltung
- Logging zur Funktionssicherheit

Es besteht kein Anspruch auf st–ndige Verfügbarkeit, fehlerfreie Funktion oder vollständige Leistung.

2. Nutzungsvoraussetzungen
Die Nutzung erfolgt freiwillig.

Durch das Interagieren mit dem Bot akzeptieren Nutzer diese AGB und die Datenschutzerkl?rung.

Der Betreiber kann Funktionen jederzeit ändern, erweitern oder entfernen.

3. Registrierung und Abmeldung
Nutzer können sich –ber entsprechende Befehle registrieren.

Registrierungsdaten werden in einer Datei gespeichert.

Bei Nutzung von /unregister werden alle personenbezogenen Registrierungsdaten vollständig gelöscht.

Ohne Registrierung stehen ggf. eingeschr–nkte Funktionen zur Verf–gung.

4. Pflichten der Nutzer
Nutzer verpflichten sich, den Bot nicht zu verwenden für:

- rechtswidrige Inhalte
- Spam, Belöstigung oder Missbrauch
- technische Angriffe oder Manipulation
- Umgehung von Sicherheitsmechanismen

Moderatoren können Nutzer bei Verst––en sperren oder entfernen

5. Haftungsausschluss
Der Betreiber haftet nicht für:

- Sch–den durch Fehlfunktionen
- Datenverlust
- Missbrauch durch Dritte
- Ausf–lle oder technische Probleme
- falsche Nutzung durch Nutzer

Die Nutzung erfolgt auf eigenes Risiko.

6. Datenverarbeitung
Die Verarbeitung personenbezogener Daten erfolgt ausschlie–lich gem–– der Datenschutzerkl?rung.

7. Beendigung der Nutzung
Nutzer können die Nutzung jederzeit beenden.

Der Betreiber kann den Dienst jederzeit einstellen oder Nutzer ausschlie–en.

Bei Abmeldung werden personenbezogene Registrierungsdaten gelöscht.

8. Änderungen der AGB
Der Betreiber beh–lt sich vor, diese AGB jederzeit zu ändern.
Durch die weitere Nutzung des Bots gelten die Änderungen als akzeptiert.`;
        return msg.reply(agb);
    }

    // /fixjobs - Owner/CoOwner/Moderator: bereinigt ungültige Job-Eintr–ge
    if (command === 'fixjobs') {
        if (!isOwner && !isCoOwner && !isModerator) return msg.reply('🛡️ Nur Owner/Co-Owner/Moderator kann dies ausführen.');
        try {
            const cleaned = econ.sanitizeUserJobs();
            msg.reply(`✅ Bereinigt: ${cleaned} Nutzer hatten ungültige Jobs entfernt.`);
        } catch (errF) {
            console.error('[error] /fixjobs failed:', errF);
            msg.reply('❌ Fehler beim Bereinigen: ' + (errF && (errF.message || 'unknown')));
        }
    }

    // /warn @person OR /warn list
    if (command === "warn") {
        const sub = args[0] ? String(args[0]).toLowerCase() : null;

        // /warn list - list all warns in the current group (admin-only)
        if (sub === 'list' || sub === 'liste') {
            if (!isGroupAdmin) return msg.reply(formatSmartBotMessage('Moderation', [
                '🛡️ *Keine Berechtigung*',
                '',
                '⚠️ *Problem:* Nur Gruppenadmins können Verwarnungen einsehen',
                '🛡️ *Status:* Zugriff verweigert',
                '',
                '🛡️ _Wende dich an einen Gruppenadmin!_'
            ], '🛡️ Moderation-System'));
            const groupWarns = warns[groupId] || {};
            const uids = Object.keys(groupWarns);
            if (!uids || uids.length === 0) return msg.reply(formatSmartBotMessage('Moderation', [
                '✅ *Keine Verwarnungen*',
                '',
                '✅ *Status:* Diese Gruppe hat keine aktiven Verwarnungen',
                '✅ *Ergebnis:* Alle Mitglieder verhalten sich vorbildlich',
                '',
                '🎉 _Weiter so! Gruppe läuft perfekt!_'
            ], '🛡️ Moderation-System'));
            const lines = ['⚠️ *Aktive Verwarnungen*', ''];
            const mentionsForWarnList = [];
            for (const uid of uids) {
                try {
                    const r = await resolveMention(uid);
                    lines.push(`? @${r.name} – ${groupWarns[uid]}/3 Warns`);
                    if (r.contact) {
                        mentionsForWarnList.push(r.contact);
                    }
                } catch (e) {
                    const fallbackName = registry[uid] && registry[uid].name ? registry[uid].name : uid.replace(/@.*/, '');
                    lines.push(`? @${fallbackName} – ${groupWarns[uid]}/3 Warns`);
                }
            }
            lines.push('');
            lines.push('⚠️ _Bei 3 Warns erfolgt automatischer Kick!_');
            try {
                console.debug('[debug] Warn list sending with mentions:', mentionsForWarnList.length);
                await msg.reply(formatSmartBotMessage('Moderation', lines, '⚠️ Warn-System', authorId), { mentions: mentionsForWarnList });
            } catch (e) {
                console.debug('[debug] Warn list mention reply failed:', e.message);
                await msg.reply(formatSmartBotMessage('Moderation', lines, '⚠️ Warn-System', authorId));
            }
            return;
        }

        if (!isGroupAdmin) return msg.reply(formatSmartBotMessage('Moderation', [
            '🛡️ *Keine Berechtigung*',
            '',
            '⚠️ *Problem:* Nur Gruppenadmins können Verwarnungen aussprechen',
            '🛡️ *Status:* Zugriff verweigert',
            '',
            '🛡️ _Wende dich an einen Gruppenadmin!_'
        ], '🛡️ Moderation-System'));

        if (!msg.mentionedIds || msg.mentionedIds.length === 0) {
            return msg.reply(formatSmartBotMessage('Moderation', [
                '❌ *Keine Person markiert*',
                '',
                '⚠️ *Problem:* Du musst eine Person markieren',
                '🛡️ *Lösung:* Markiere die Person zum Verwarnen',
                '',
                '📝 _Beispiel: /warn @user Grund_'
            ], '⚠️ Warn-System'));
        }

        // normalize target mention to canonical id (@c.us where possible)
        let targetRaw = msg.mentionedIds[0];
        let target = targetRaw;
        try {
            if (typeof target === 'string') {
                if (/^\d+$/.test(target)) target = target + '@c.us';
                if (target.includes('@lid')) {
                    const resolved = await resolveLidToCjid(target).catch(() => null);
                    if (resolved) target = resolved;
                }
            } else {
                target = normalizeId(target) || target;
            }
        } catch (e) {
            console.error('[error] warn target normalization failed:', e && (e.message || e));
        }

        warns[groupId] = warns[groupId] || {};
        if (!warns[groupId][target]) warns[groupId][target] = 0;
        warns[groupId][target]++;

        console.debug('[debug] warn applied', { groupId, raw: targetRaw, normalized: target, count: warns[groupId][target] });
        saveWarns();

        // show warn message with elegant design
        try {
            const r = await resolveMention(target);
            await msg.reply(formatSmartBotMessage('Moderation', [
                '✅ *Verwarnung ausgesprochen*',
                '',
                `👤 *Nutzer:* @${r.name}`,
                `⚠️ *Warns:* ${warns[groupId][target]}/3`,
                '✅ *Status:* Verwarnung registriert',
                '',
                warns[groupId][target] >= 3 ? '🚨 _Maximale Warns erreicht! Kick wird ausgeführt..._' : '⚠️ _Bei 3 Warns erfolgt automatischer Kick!_'
            ], '⚠️ Warn-System'), { mentions: r.contact ? [r.contact] : [] });
        } catch (e) {
            const fallback = registry[target] && registry[target].name ? registry[target].name : target.replace(/@.*/, '');
            await msg.reply(formatSmartBotMessage('Moderation', [
                '✅ *Verwarnung ausgesprochen*',
                '',
                `👤 *Nutzer:* ${fallback}`,
                `⚠️ *Warns:* ${warns[groupId][target]}/3`,
                '✅ *Status:* Verwarnung registriert',
                '',
                warns[groupId][target] >= 3 ? '🚨 _Maximale Warns erreicht! Kick wird ausgeführt..._' : '⚠️ _Bei 3 Warns erfolgt automatischer Kick!_'
            ], '⚠️ Warn-System'));
        }

        // Automatischer Kick
        if (warns[groupId][target] >= 3) {
            try {
                const r = await resolveMention(target);
                await msg.reply(formatSmartBotMessage('Moderation', [
                    '🚨 *Automatischer Kick*',
                    '',
                    `👤 *Nutzer:* @${r.name}`,
                    `⚠️ *Warns:* 3/3 erreicht`,
                    '👢 *Aktion:* Entfernung aus der Gruppe',
                    '',
                    '🚨 _Warn-Limit erreicht - Kick wird ausgeführt!_'
                ], '🚨 Auto-Kick'), { mentions: r.contact ? [r.contact] : [] });
            } catch (e) {
                const fallback = registry[target] && registry[target].name ? registry[target].name : target.replace(/@.*/, '');
                await msg.reply(formatSmartBotMessage('Moderation', [
                    '🚨 *Automatischer Kick*',
                    '',
                    `👤 *Nutzer:* ${fallback}`,
                    `⚠️ *Warns:* 3/3 erreicht`,
                    '👢 *Aktion:* Entfernung aus der Gruppe',
                    '',
                    '🚨 _Warn-Limit erreicht - Kick wird ausgeführt!_'
                ], '🚨 Auto-Kick'));
            }

            try {
                await chat.removeParticipants([target]);
                try {
                    const r2 = await resolveMention(target);
                    await msg.reply(`❌ ${r2.name} wurde entfernt.`, { mentions: r2.contact ? [r2.contact] : [] });
                } catch (e) {
                    msg.reply("? Person wurde entfernt.");
                }
                // Entferne gespeicherte Warns
                if (warns[groupId] && warns[groupId][target]) {
                    delete warns[groupId][target];
                    saveWarns();
                }
            } catch (err) {
                msg.reply("? Fehler: Bot muss Admin sein.");
            }
        }
    }

    // /delwarn @user - Entfernt alle Warns von einem User (nur Gruppenadmins)
    if (command === "delwarn") {
        if (!isGroupAdmin) return msg.reply(formatSmartBotMessage('Moderation', [
            '🚫 *Keine Berechtigung*',
            '',
            '⚠️ *Problem:* Nur Gruppenadmins können Verwarnungen löschen',
            '🚫 *Status:* Zugriff verweigert',
            '',
            '🛡️ _Wende dich an einen Gruppenadmin!_'
        ], '🛡️ Moderation-System'));
        if (!msg.mentionedIds || msg.mentionedIds.length === 0) return msg.reply(formatSmartBotMessage('Moderation', [
            '❌ *Keine Person markiert*',
            '',
            '⚠️ *Problem:* Du musst eine Person markieren',
            '🔧 *Lösung:* Markiere die Person zum L–schen der Warns',
            '',
            '📝 _Beispiel: /delwarn @user_'
        ], '⚠️ Warn-System'));
        let targetDel = msg.mentionedIds[0];
        try {
            if (typeof targetDel === 'string') {
                if (/^\d+$/.test(targetDel)) targetDel = targetDel + '@c.us';
                if (targetDel.includes('@lid')) {
                    const resolved = await resolveLidToCjid(targetDel).catch(() => null);
                    if (resolved) targetDel = resolved;
                }
            } else {
                targetDel = normalizeId(targetDel) || targetDel;
            }
        } catch (e) {
            console.error('[error] delwarn target normalization failed:', e && (e.message || e));
        }
        if (!warns[groupId] || !warns[groupId][targetDel]) {
            return msg.reply(formatSmartBotMessage('Moderation', [
                '✅ *Keine Verwarnungen vorhanden*',
                '',
                '✅ *Status:* Diese Person hat keine aktiven Warns',
                'ℹ️ *Info:* Nichts zu löschen',
                '',
                '? _Person ist bereits warn-frei!_'
            ], '⚠️ Warn-System'));
        }
        const warnCount = warns[groupId][targetDel];
        delete warns[groupId][targetDel];
        saveWarns();
        try {
            const r = await resolveMention(targetDel);
            await msg.reply(formatSmartBotMessage('Moderation', [
                '✅ *Verwarnungen gelöscht*',
                '',
                `👤 *Nutzer:* @${r.name}`,
                `🗑️ *Gelöschte Warns:* ${warnCount}`,
                '✅ *Status:* Warn-Historie bereinigt',
                '',
                '✅ _Alle Verwarnungen wurden erfolgreich entfernt!_'
            ], '⚠️ Warn-System'), { mentions: r.contact ? [r.contact] : [] });
        } catch (e) {
            const fallback = registry[targetDel] && registry[targetDel].name ? registry[targetDel].name : targetDel.replace(/@.*/, '');
            msg.reply(formatSmartBotMessage('Moderation', [
                '✅ *Verwarnungen gelöscht*',
                '',
                `👤 *Nutzer:* ${fallback}`,
                `🗑️ *Gelöschte Warns:* ${warnCount}`,
                '✅ *Status:* Warn-Historie bereinigt',
                '',
                '✅ _Alle Verwarnungen wurden erfolgreich entfernt!_'
            ], '⚠️ Warn-System'));
        }
    }

    // /kick @user - entfernt die markierte Person aus der Gruppe (nur Gruppenadmins)
    if (command === "kick") {
        if (!isGroupAdmin) return msg.reply(formatSmartBotMessage('Moderation', [
            '🚫 *Keine Berechtigung*',
            '',
            '⚠️ *Problem:* Nur Gruppenadmins können Nutzer kicken',
            '🚫 *Status:* Zugriff verweigert',
            '',
            '🛡️ _Wende dich an einen Gruppenadmin!_'
        ], '🛡️ Moderation-System'));
        if (!msg.mentionedIds || msg.mentionedIds.length === 0) return msg.reply(formatSmartBotMessage('Moderation', [
            '❌ *Keine Person markiert*',
            '',
            '⚠️ *Problem:* Du musst eine Person markieren',
            '🔧 *Lösung:* Markiere die Person zum Kicken',
            '',
            '📝 _Beispiel: /kick @user_'
        ], '👢 Kick-System'));
        let targetKick = msg.mentionedIds[0];
        try {
            if (typeof targetKick === 'string') {
                if (/^\d+$/.test(targetKick)) targetKick = targetKick + '@c.us';
                if (targetKick.includes('@lid')) {
                    const resolved = await resolveLidToCjid(targetKick).catch(() => null);
                    if (resolved) targetKick = resolved;
                }
            } else {
                targetKick = normalizeId(targetKick) || targetKick;
            }

            await chat.removeParticipants([targetKick]);
            try {
                const r = await resolveMention(targetKick);
                await msg.reply(formatSmartBotMessage('Moderation', [
                    '✅ *Nutzer gekickt*',
                    '',
                    `👤 *Nutzer:* @${r.name}`,
                    '👢 *Aktion:* Aus der Gruppe entfernt',
                    '✅ *Status:* Kick erfolgreich ausgeführt',
                    '',
                    '✅ _Nutzer wurde erfolgreich aus der Gruppe entfernt!_'
                ], '👢 Kick-System'), { mentions: r.contact ? [r.contact] : [] });
            } catch (e) {
                const norm = targetKick;
                const display = registry[targetKick] && registry[targetKick].name ? ('@'+registry[targetKick].name) : ('@' + String(norm).replace(/@.*/, ''));
                const contactObj = { id: { _serialized: norm } };
                await msg.reply(formatSmartBotMessage('Moderation', [
                    '✅ *Nutzer gekickt*',
                    '',
                    `👤 *Nutzer:* ${display}`,
                    '👢 *Aktion:* Aus der Gruppe entfernt',
                    '✅ *Status:* Kick erfolgreich ausgeführt',
                    '',
                    '✅ _Nutzer wurde erfolgreich aus der Gruppe entfernt!_'
                ], '👢 Kick-System'), { mentions: [contactObj] });
            }
            if (warns[groupId] && warns[groupId][targetKick]) {
                delete warns[groupId][targetKick];
                saveWarns();
            }
        } catch (err) {
            console.error('[error] /kick failed:', err);
            msg.reply(formatSmartBotMessage('Moderation', [
                '❌ *Kick fehlgeschlagen*',
                '',
                '⚠️ *Problem:* Nutzer konnte nicht entfernt werden',
                '⚠️ *Mögliche Ursachen:*',
                ' ? Bot ist kein Admin',
                ' ? Nutzer ist Admin/Owner',
                ' ? Technischer Fehler',
                '',
                '🔧 _Überprüfe die Bot-Berechtigungen!_'
            ], '? Kick-Fehler'));
        }
    }

    // /allcmds - listet alle verfügbaren Befehle auf
    if (command === "allcmds") {
        const cmds = [
            "/ping",
            "/whoami",
            "/setprefix <prefix>  (nur Gruppenadmins)",
            "/dsgvo – Datenschutzerkl?rung (?ffentlich)",
            "/agb – AGB (?ffentlich)",
            "/autospam (an|aus)  (nur Gruppenadmins)", 
            "/runtime – Zeigt die Bot-Ping/Latenz in ms",
            "/warn @user  (nur Gruppenadmins)",
            "/delwarn @user  (nur Gruppenadmins)",
            "/kick @user  (nur Gruppenadmins)",
            "/promote @user  (nur Gruppenadmins)",
            "/demote @user  (nur Gruppenadmins)",
            "/lock  (nur Gruppenadmins)",
            "/unlock  (nur Gruppenadmins)",
            "/tempban @user <minutes>  (nur Gruppenadmins)",
            "/mute @user <seconds>  (nur Gruppenadmins)",
            "/unmute @user  (nur Gruppenadmins)",
            "/mutes  (nur Gruppenadmins)",
            "/del <anzahl>  (nur Gruppenadmins)",
            "/fixjobs  (nur Owner/Co-Owner/Moderator)",
            "/menu",
            "/me",
            "--- Wirtschaft (Economy):",
            "/balance [@user]",
            "/daily",
            "/work",
            "/pay @user <betrag>",
            "/leaderboard",
            "/coinflip <betrag> <kopf|zahl>",
            "/dice <betrag> <1-6>",
            "/slots <betrag>",
            "/lotto buy [n1,n2,...]",
            "/lotto draw  (nur Gruppenadmins)",
            "/shop",
            "/buy <itemId>",
            "/inventory",
            "/sell <itemId>",
            "/use <itemId>",
            "/jobs",
            "/job  (zeigt deinen Job)",
            "/job take <jobId>",
            "/job quit",
            "/house list",
            "/house buy <houseId>",
            "/house info",
            "/allcmds"
            
        ];
        msg.reply(formatSmartBotMessage('System', [
            '📋 *Alle verfügbaren Befehle*',
            '',
            '⚙️ *System:*',
            ' ⚡ /ping – Bot-Ping testen',
            ' ⏱️ /runtime – Bot-Latenz anzeigen',
            ' 🧩 /whoami – Debug-Informationen',
            ' 📂 /menu – HauptMen? anzeigen',
            ' 🙋 /me – Pers–nliche Informationen',
            ' 🛡️ /dsgvo – Datenschutzerkl?rung',
            ' 📜 /agb – Allgemeine Geschäftsbedingungen',
            '',
            '🛡️ *Moderation (nur Gruppenadmins):*',
            ' ⚙️ /setprefix <prefix> – Gruppenprefix setzen',
            ' 🚫 /autospam (an|aus) – Autospam konfigurieren',
            ' ⚠️ /warn @user – Nutzer verwarnen',
            ' 🧹 /delwarn @user – Verwarnung löschen',
            ' 🥾 /kick @user – Nutzer kicken',
            ' ⬆️ /promote @user – Zum Admin machen',
            ' ⬇️ /demote @user – Admin-Rechte entziehen',
            ' 🔒 /lock – Gruppe sperren',
            ' 🔓 /unlock – Gruppe entsperren',
            ' ⏳ /tempban @user <minutes> – Temporärer Bann',
            ' 🔇 /mute @user <seconds> – Stummschalten',
            ' 🔊 /unmute @user – Stummschaltung aufheben',
            ' 📢 /mutes – Stummgeschaltete anzeigen',
            ' 🗑️ /del – Nachricht löschen (auf Nachricht antworten)',
            '',
            '💰 *Wirtschaft:*',
            ' 💳 /balance [@user] – Kontostand anzeigen',
            ' 🎁 /daily – T–gliche Coins abholen',
            ' 🛠️ /work – Arbeiten (15min Cooldown)',
            ' 💸 /pay @user <betrag> – Coins –berweisen',
            ' 🏆 /leaderboard – Bestenliste anzeigen',
            '',
            '🎰 *Casino:*',
            ' 🪙 /coinflip <betrag> <kopf|zahl> – M–nzwurf',
            ' 🎲 /dice <betrag> <1-6> – W–rfelspiel',
            ' 🎰 /slots <betrag> – Spielautomaten',
            ' 🧾 /lotto buy [zahlen] – Lotto-Ticket kaufen',
            ' 🎟️ /lotto draw – Lotto ziehen (nur Admins)',
            '',
            '🛒 *Shop & Inventar:*',
            ' 🛍️ /shop – Shop anzeigen',
            ' 💵 /buy <itemId> – Item kaufen',
            ' 🎒 /inventory – Inventar anzeigen',
            ' 💱 /sell <itemId> – Item verkaufen',
            ' 🧪 /use <itemId> – Item verwenden',
            '',
            '💼 *Jobs:*',
            ' 📋 /jobs – Verfügbare Jobs anzeigen',
            ' 🧑‍💼 /job – Aktuellen Job anzeigen',
            ' 🤝 /job take <jobId> – Job annehmen',
            ' 🚪 /job quit – Job kündigen',
            '',
            '🏠 *Immobilien:*',
            ' 🏘️ /house list – Verfügbare H–user',
            ' 🏡 /house buy <houseId> – Haus kaufen',
            ' 🏠 /house info – Haus-Informationen',
            '',
            '👑 *Owner/Moderator:*',
            ' 🧰 /fixjobs – Ungültige Jobs bereinigen',
            ' 💎 /setpremium @user – Premium-Status setzen (Owner/Co-Owner)',
            ' ❌💎 /removepremium @user – Premium-Status entfernen (Owner/Co-Owner)',
            ' 📚 /allcmds – Diese Befehlsliste'
        ], '📋 Vollständige Befehlsübersicht'));

    // -------------------- ECONOMY COMMANDS --------------------
    // /balance [@user]
    if (command === 'balance' || command === 'bal') {
        try {
            let target = authorId;
            if (msg.mentionedIds && msg.mentionedIds.length > 0) target = msg.mentionedIds[0];
            const bal = econ.getBalance(target);
            try {
                const r = await resolveMention(target);
                await msg.reply(`💰 Kontostand von ${r.name}: ${bal} Coins`, { mentions: r.contact ? [r.contact] : [] });
            } catch (e) {
                const fallback = registry[target] && registry[target].name ? ('@'+registry[target].name) : ('@' + String(target).replace(/@.*/, ''));
                msg.reply(`💰 Kontostand von ${fallback}: ${bal} Coins`);
            }
        } catch (e) {
            console.error('[error] /balance failed:', e);
            msg.reply('? Fehler beim Abrufen des Kontostands.');
        }
    }

    // /daily
    if (command === 'daily') {
        try {
            const res = econ.claimDaily(authorId);
            if (!res.ok) {
                msg.reply(`? Du kannst dein Daily in ${res.remaining} Sekunden erneut abholen.`);
            } else {
                msg.reply(`? Du hast ${res.amount} Coins erhalten. Aktueller Kontostand: ${econ.getBalance(authorId)}`);
            }
        } catch (e) {
            console.error('[error] /daily failed:', e);
            msg.reply('?Fehler beim Beanspruchen des Daily.');
        }
    }

    // /work
    if (command === 'work') {
        try {
            console.debug('[debug] /work invoked', { authorId });
            const res = econ.work(authorId);
            console.debug('[debug] /work result', res);
            if (!res.ok) {
                if (res.error === 'no job') return await msg.reply('Du hast keinen Job. Sieh dir /jobs an und nimm einen an.');
                if (res.error === 'cooldown') return await msg.reply(`❌ Bitte warte noch ${res.remaining} Sekunden, bevor du wieder arbeiten kannst.`);
                return await msg.reply('❌ Fehler beim Arbeiten.');
            }
            await msg.reply(`💼 Du hast gearbeitet und ${res.pay} Coins verdient. Aktueller Kontostand: ${econ.getBalance(authorId)}`);
        } catch (e) {
            console.error('[error] /work failed:', e);
            try { await msg.reply('❌ Fehler beim Arbeiten: ' + (e && (e.message || e))); } catch (e2) { console.error('[error] failed to send /work error reply:', e2); }
        }
    }

    // /pay @user <betrag>
    if (command === 'pay') {
        try {
            if (!msg.mentionedIds || msg.mentionedIds.length === 0) return msg.reply('Bitte markiere eine Person, an die du zahlen m–chtest.');
            const to = msg.mentionedIds[0];
            const num = args.find(a => /^\d+(?:\.\d+)?$/.test(a));
            if (!num) return msg.reply('Bitte gib einen Betrag an, z.B. `/pay @user 50`');
            const amount = Number(num);
            if (amount <= 0) return msg.reply('Ungültiger Betrag.');
            try {
                const r = econ.transfer(authorId, to, amount, 'pay');
                try {
                    const rr = await resolveMention(to);
                    await msg.reply(`❌ Du hast ${amount} Coins an ${rr.name} –berwiesen. Steuer: ${r.tax} Coins (${r.taxPercent}%). Empf–nger erhielt ${r.net} Coins.`, { mentions: rr.contact ? [rr.contact] : [] });
                } catch (e) {
                    try {
                        const rr = await resolveMention(to);
                        msg.reply(`? Du hast ${amount} Coins an ${rr.name} –berwiesen. Steuer: ${r.tax} Coins (${r.taxPercent}%). Empf–nger erhielt ${r.net} Coins.`, { mentions: rr.contact ? [rr.contact] : [] });
                    } catch (e2) {
                        const fallback = registry[to] && registry[to].name ? registry[to].name : to.replace(/@.*/, '');
                        msg.reply(`? Du hast ${amount} Coins an ${fallback} –berwiesen. Steuer: ${r.tax} Coins (${r.taxPercent}%). Empf–nger erhielt ${r.net} Coins.`);
                    }
                }
            } catch (errPay) {
                msg.reply('? Fehler: ' + (errPay.message || '–berweisung fehlgeschlagen'));
            }
        } catch (e) {
            console.error('[error] /pay failed:', e);
            msg.reply('? Fehler beim Ausf–hren von /pay.');
        }
    }

    // /leaderboard
    if (command === 'leaderboard' || command === 'leaderbord') {
        try {
            const rows = econ.leaderboard(10);
            if (!rows || rows.length === 0) return msg.reply('Keine Eintr–ge in der Bestenliste.');
            const lines = [];
            const lbMents = [];
            for (let i = 0; i < rows.length; i++) {
                const row = rows[i];
                try {
                    const r = await resolveMention(row.id);
                    lines.push(`${i+1}. ${r.name} – ${Math.round(row.balance*100)/100} Coins`);
                    if (r.contact) lbMents.push(r.contact);
                } catch (e) {
                    try {
                        const rr = await resolveMention(row.id);
                        lines.push(`${i+1}. ${rr.name} – ${Math.round(row.balance*100)/100} Coins`);
                        if (rr.contact) lbMents.push(rr.contact);
                    } catch (e2) {
                        const fallback = registry[row.id] && registry[row.id].name ? registry[row.id].name : row.id.replace(/@.*/, '');
                        lines.push(`${i+1}. ${fallback} – ${Math.round(row.balance*100)/100} Coins`);
                    }
                }
            }
            msg.reply(`🏆 Bestenliste:\n${lines.join('\n')}`, { mentions: lbMents.filter(Boolean) });
        } catch (e) {
            console.error('[error] /leaderboard failed:', e);
            msg.reply('? Fehler beim Abrufen der Bestenliste.');
        }
    }

    // /coinflip <betrag> <kopf|zahl>
    if (command === 'coinflip') {
        try {
            const num = args.find(a => /^\d+(?:\.\d+)?$/.test(a));
            const choice = args.find(a => /^(kopf|zahl)$/i.test(a));
            if (!num || !choice) return msg.reply(formatSmartBotMessage('Casino', [
                '❌ *Ungültige Parameter*',
                '',
                '⚠️ *Problem:* Betrag oder Wahl fehlt',
                '🔧 *Lösung:* Gib Betrag und Wahl an',
                '',
                '📝 _Beispiel: /coinflip 50 kopf_'
            ], '🪙 Coinflip-Spiel', authorId));
            const bet = Number(num);
            try {
                const r = econ.coinflip(authorId, bet, choice.toLowerCase());
                if (r.win) {
                    await msg.reply(formatSmartBotMessage('Casino', [
                        '🎉 *GEWINN!*',
                        '',
                        `🪙 *Münze zeigte:* ${r.flip}`,
                        `💰 *Gewinn:* +${r.payout.toLocaleString('de-DE')} Coins`,
                        `💰 *Neuer Kontostand:* ${econ.getBalance(authorId).toLocaleString('de-DE')} Coins`,
                        '',
                        '🎉 _Glückwunsch! Du hast richtig getippt!_'
                    ], '🎉 Coinflip-Gewinn', authorId));
                } else {
                    await msg.reply(formatSmartBotMessage('Casino', [
                        '❌ *Verloren*',
                        '',
                        `🪙 *Münze zeigte:* ${r.flip}`,
                        `💸 *Verlust:* -${bet.toLocaleString('de-DE')} Coins`,
                        `💰 *Neuer Kontostand:* ${econ.getBalance(authorId).toLocaleString('de-DE')} Coins`,
                        '',
                        '🍀 _Besser Glück beim nächsten Mal!_'
                    ], '❌ Coinflip-Verlust', authorId));
                }
            } catch (errGame) {
                msg.reply(formatSmartBotMessage('Casino', [
                    '❌ *Spiel-Fehler*',
                    '',
                    `❌ *Fehler:* ${errGame.message || 'Unbekannter Fehler'}`,
                    '❌ *Status:* Coinflip fehlgeschlagen',
                    '',
                    '💰 _Überprüfe dein Guthaben und versuche es erneut!_'
                ], '? Coinflip-Fehler', authorId));
            }
        } catch (e) {
            console.error('[error] /coinflip failed:', e);
            msg.reply(formatSmartBotMessage('Casino', [
                '❌ *System-Fehler*',
                '',
                '⚠️ *Problem:* Coinflip konnte nicht ausgeführt werden',
                '❌ *Status:* Systemfehler',
                '',
                '🔧 _Versuche es später erneut!_'
            ], '? System-Fehler', authorId));
        }
    }

    // /dice <betrag> <1-6>
    if (command === 'dice') {
        try {
            const num = args.find(a => /^\d+(?:\.\d+)?$/.test(a));
            const guess = args.find(a => /^[1-6]$/.test(a));
            if (!num || !guess) return msg.reply(formatSmartBotMessage('Casino', [
                '❌ *Ungültige Parameter*',
                '',
                '⚠️ *Problem:* Betrag oder Zahl fehlt',
                '🔧 *Lösung:* Gib Betrag und Zahl (1-6) an',
                '',
                '📝 _Beispiel: /dice 50 3_'
            ], '🎲 Dice-Spiel', authorId));
            const bet = Number(num);
            const g = Number(guess);
            try {
                const r = econ.dice(authorId, bet, g);
                if (r.win) {
                    await msg.reply(formatSmartBotMessage('Casino', [
                        '🎉 *RICHTIG!*',
                        '',
                        `🎲 *Gewürfelt:* ${r.roll}`,
                        `🎯 *Dein Tipp:* ${g}`,
                        `💰 *Gewinn:* +${r.payout.toLocaleString('de-DE')} Coins`,
                        `💰 *Neuer Kontostand:* ${econ.getBalance(authorId).toLocaleString('de-DE')} Coins`,
                        '',
                        '🎉 _Perfekt getippt! Du hast gewonnen!_'
                    ], '🎉 Dice-Gewinn', authorId));
                } else {
                    await msg.reply(formatSmartBotMessage('Casino', [
                        '❌ *Falsch*',
                        '',
                        `🎲 *Gewürfelt:* ${r.roll}`,
                        `🎯 *Dein Tipp:* ${g}`,
                        `💸 *Verlust:* -${bet.toLocaleString('de-DE')} Coins`,
                        `💰 *Neuer Kontostand:* ${econ.getBalance(authorId).toLocaleString('de-DE')} Coins`,
                        '',
                        '🍀 _Nächstes Mal klappt es bestimmt!_'
                    ], '❌ Dice-Verlust', authorId));
                }
            } catch (errGame) {
                msg.reply(formatSmartBotMessage('Casino', [
                    '❌ *Spiel-Fehler*',
                    '',
                    `❌ *Fehler:* ${errGame.message || 'Unbekannter Fehler'}`,
                    '❌ *Status:* Dice-Spiel fehlgeschlagen',
                    '',
                    '💰 _Überprüfe dein Guthaben und versuche es erneut!_'
                ], '? Dice-Fehler', authorId));
            }
        } catch (e) {
            console.error('[error] /dice failed:', e);
            msg.reply(formatSmartBotMessage('Casino', [
                '❌ *System-Fehler*',
                '',
                '⚠️ *Problem:* Dice-Spiel konnte nicht ausgeführt werden',
                '❌ *Status:* Systemfehler',
                '',
                '🔧 _Versuche es später erneut!_'
            ], '? System-Fehler', authorId));
        }
    }

    // /slots <betrag>
    if (command === 'slots') {
        try {
            const num = args.find(a => /^\d+(?:\.\d+)?$/.test(a));
            if (!num) return msg.reply(formatSmartBotMessage('Casino', [
                '❌ *Ungültiger Parameter*',
                '',
                '⚠️ *Problem:* Kein Betrag angegeben',
                '🔧 *Lösung:* Gib einen Betrag an',
                '',
                '📝 _Beispiel: /slots 50_'
            ], '🎰 Slots-Spiel', authorId));
            const bet = Number(num);
            try {
                const r = econ.slots(authorId, bet);
                const board = `${r.a} | ${r.b} | ${r.c}`;
                if (r.win) {
                    await msg.reply(formatSmartBotMessage('Casino', [
                        '🎰 *TRIPLE! JACKPOT!*',
                        '',
                        `🎰 *Ergebnis:* ${board}`,
                        `💰 *Gewinn:* +${r.payout.toLocaleString('de-DE')} Coins`,
                        `💰 *Neuer Kontostand:* ${econ.getBalance(authorId).toLocaleString('de-DE')} Coins`,
                        '',
                        '🎉 _Unglaublich! Du hast den Jackpot geknackt!_'
                    ], '🎰 Slots-Jackpot', authorId));
                } else {
                    await msg.reply(formatSmartBotMessage('Casino', [
                        '❌ *Kein Gewinn*',
                        '',
                        `🎰 *Ergebnis:* ${board}`,
                        `💸 *Verlust:* -${bet.toLocaleString('de-DE')} Coins`,
                        `💰 *Neuer Kontostand:* ${econ.getBalance(authorId).toLocaleString('de-DE')} Coins`,
                        '',
                        '🍀 _Beim nächsten Spin klappt es bestimmt!_'
                    ], '❌ Slots-Verlust', authorId));
                }
            } catch (errGame) {
                msg.reply(formatSmartBotMessage('Casino', [
                    '❌ *Spiel-Fehler*',
                    '',
                    `❌ *Fehler:* ${errGame.message || 'Unbekannter Fehler'}`,
                    '❌ *Status:* Slots fehlgeschlagen',
                    '',
                    '💰 _Überprüfe dein Guthaben und versuche es erneut!_'
                ], '? Slots-Fehler', authorId));
            }
        } catch (e) {
            console.error('[error] /slots failed:', e);
            msg.reply(formatSmartBotMessage('Casino', [
                '❌ *System-Fehler*',
                '',
                '⚠️ *Problem:* Slots konnte nicht ausgeführt werden',
                '❌ *Status:* Systemfehler',
                '',
                '🔧 _Versuche es später erneut!_'
            ], '? System-Fehler', authorId));
        }
    }

    // /lotto buy [n1,n2,...]   and /lotto draw
    if (command === 'lotto') {
        try {
            const sub = (args && args[0]) ? args[0].toLowerCase() : '';
            if (sub === 'buy') {
                const nums = args[1] || null; // e.g. "1,2,3,4,5,6"
                try {
                    econ.buyLottoTicket(groupId, authorId, nums || []);
                    msg.reply('🎫 Lotto-Ticket gekauft. Viel Glück!');
                } catch (errL) {
                    console.error('[error] /lotto buy failed:', errL);
                    msg.reply('? Fehler beim Kaufen des Lotto-Tickets.');
                }
            } else if (sub === 'draw') {
                if (!isGroupAdmin) return msg.reply('Keine Berechtigung.');
                try {
                    const res = econ.drawLotto(groupId);
                    msg.reply(`🎫 Lotto gezogen: Zahlen ${res.numbers.join(', ')}\nGewinner: ${res.winners.length ? res.winners.join(', ') : 'Keine Gewinner'}\nPott: ${res.pot} Coins`);
                } catch (errD) {
                    console.error('[error] /lotto draw failed:', errD);
                    msg.reply('? Fehler beim Ziehen des Lottos.');
                }
            } else {
                msg.reply('Usage: /lotto buy [n1,n2,...]  oder /lotto draw (nur Admins)');
            }
        } catch (e) {
            console.error('[error] /lotto handling failed:', e);
            msg.reply('? Fehler beim Lotto-Befehl.');
        }
    }

    // /shop
    if (command === 'shop') {
        try {
            // Calculate premium status to show premium items
            const isPremiumUser = econ.isPremium(authorId);
            const items = econ.listShop(isPremiumUser);
            if (!items || items.length === 0) return msg.reply(formatSmartBotMessage('Shop', [
                '🛒 *Shop ist leer*',
                '',
                '🛒 *Status:* Keine Artikel verfügbar',
                '💰 *Tipp:* Komm später wieder!',
                '',
                '🛒 _Der Shop wird regelmäßig mit neuen Items gefüllt!_'
            ], '🛒 Shop-System', authorId));
            const lines = ['🛍️ *Verfügbare Artikel*', ''];
            items.forEach(i => {
                lines.push(`🛍️ *${i.name}* (ID: ${i.id})`);
                lines.push(`  💰 Preis: ${i.price.toLocaleString('de-DE')} Coins`);
                lines.push(`  📝 ${i.description}`);
                lines.push('');
            });
            lines.push('🛒 _Verwende /buy <itemId> zum Kaufen!_');
            msg.reply(formatSmartBotMessage('Shop', lines, '🛒 Shop-System'));
        } catch (e) {
            console.error('[error] /shop failed:', e);
            msg.reply(formatSmartBotMessage('Shop', [
                '❌ *Shop-Fehler*',
                '',
                '⚠️ *Problem:* Shop konnte nicht geladen werden',
                '❌ *Status:* Systemfehler',
                '',
                '🔧 _Versuche es später erneut!_'
            ], '? Shop-Fehler', authorId));
        }
    }

    // /buy <itemId>
    if (command === 'buy') {
        try {
            const itemId = args[0];
            if (!itemId) return msg.reply(formatSmartBotMessage('Shop', [
                '❌ *Ungültiger Parameter*',
                '',
                '⚠️ *Problem:* Keine Item-ID angegeben',
                '🔧 *Lösung:* Gib eine Item-ID an',
                '',
                '📝 _Beispiel: /buy item1_'
            ], '🛒 Kauf-System', authorId));
            try {
                const isPremiumUser = econ.isPremium(authorId);
                const item = econ.buyItem(authorId, itemId, isPremiumUser);
                msg.reply(formatSmartBotMessage('Shop', [
                    '✅ *Kauf erfolgreich!*',
                    '',
                    `🛍️ *Artikel:* ${item.name}`,
                    `💰 *Preis:* ${item.price.toLocaleString('de-DE')} Coins`,
                    `💰 *Neuer Kontostand:* ${econ.getBalance(authorId).toLocaleString('de-DE')} Coins`,
                    '',
                    '📦 _Das Item wurde zu deinem Inventar hinzugefügt!_'
                ], '🛒 Kauf-System', authorId));
            } catch (errB) {
                msg.reply(formatSmartBotMessage('Shop', [
                    '❌ *Kauf fehlgeschlagen*',
                    '',
                    `❌ *Fehler:* ${errB.message || 'Unbekannter Fehler'}`,
                    '❌ *Status:* Kauf nicht möglich',
                    '',
                    '💰 _Überprüfe dein Guthaben und die Item-ID!_'
                ], '? Kauf-Fehler', authorId));
            }
        } catch (e) {
            console.error('[error] /buy failed:', e);
            msg.reply(formatSmartBotMessage('Shop', [
                '❌ *System-Fehler*',
                '',
                '⚠️ *Problem:* Kauf konnte nicht ausgeführt werden',
                '❌ *Status:* Systemfehler',
                '',
                '🔧 _Versuche es später erneut!_'
            ], '? System-Fehler', authorId));
        }
    }

    // /inventory
    if (command === 'inventory' || command === 'inv') {
        try {
            const inv = econ.getInventory(authorId);
            if (!inv || inv.length === 0) return msg.reply(formatSmartBotMessage('Inventar', [
                '📦 *Inventar ist leer*',
                '',
                '📦 *Status:* Keine Gegenstände vorhanden',
                '💰 *Tipp:* Kaufe Items im Shop!',
                '',
                '🛒 _Verwende /shop um verfügbare Items zu sehen!_'
            ], '📦 Inventar-System', authorId));
            const lines = ['📦 *Dein Inventar*', ''];
            inv.forEach((it, idx) => {
                lines.push(`${idx+1}. *${it.name}* (ID: ${it.id})`);
            });
            lines.push('');
            lines.push('🔧 _Verwende /use <itemId> zum Verwenden oder /sell <itemId> zum Verkaufen!_');
            msg.reply(formatSmartBotMessage('Inventar', lines, '📦 Inventar-System'));
        } catch (e) {
            console.error('[error] /inventory failed:', e);
            msg.reply(formatSmartBotMessage('Inventar', [
                '❌ *Inventar-Fehler*',
                '',
                '⚠️ *Problem:* Inventar konnte nicht geladen werden',
                '❌ *Status:* Systemfehler',
                '',
                '🔧 _Versuche es später erneut!_'
            ], '? Inventar-Fehler', authorId));
        }
    }

    // /sell <itemId>
    if (command === 'sell') {
        try {
            const itemId = args[0];
            if (!itemId) return msg.reply(formatSmartBotMessage('Shop', [
                '❌ *Ungültiger Parameter*',
                '',
                '⚠️ *Problem:* Keine Item-ID angegeben',
                '🔧 *Lösung:* Gib eine Item-ID an',
                '',
                '📝 _Beispiel: /sell item1_'
            ], '💰 Verkauf-System', authorId));
            try {
                const gain = econ.sellItem(authorId, itemId);
                msg.reply(formatSmartBotMessage('Shop', [
                    '✅ *Verkauf erfolgreich!*',
                    '',
                    `💰 *Erlös:* +${gain.toLocaleString('de-DE')} Coins`,
                    `💰 *Neuer Kontostand:* ${econ.getBalance(authorId).toLocaleString('de-DE')} Coins`,
                    '',
                    '📦 _Das Item wurde aus deinem Inventar entfernt!_'
                ], '💰 Verkauf-System', authorId));
            } catch (errS) {
                msg.reply(formatSmartBotMessage('Shop', [
                    '❌ *Verkauf fehlgeschlagen*',
                    '',
                    `❌ *Fehler:* ${errS.message || 'Unbekannter Fehler'}`,
                    '❌ *Status:* Verkauf nicht möglich',
                    '',
                    '📦 _Überprüfe dein Inventar und die Item-ID!_'
                ], '? Verkauf-Fehler', authorId));
            }
        } catch (e) {
            console.error('[error] /sell failed:', e);
            msg.reply(formatSmartBotMessage('Shop', [
                '❌ *System-Fehler*',
                '',
                '⚠️ *Problem:* Verkauf konnte nicht ausgeführt werden',
                '❌ *Status:* Systemfehler',
                '',
                '🔧 _Versuche es später erneut!_'
            ], '? System-Fehler', authorId));
        }
    }

    // /use <itemId>
    if (command === 'use') {
        try {
            const itemId = args[0];
            if (!itemId) return msg.reply(formatSmartBotMessage('Inventar', [
                '❌ *Ungültiger Parameter*',
                '',
                '⚠️ *Problem:* Keine Item-ID angegeben',
                '🔧 *Lösung:* Gib eine Item-ID an',
                '',
                '📝 _Beispiel: /use item1_'
            ], '🎁 Item-Nutzung', authorId));
            try {
                const it = econ.useItem(authorId, itemId);
                msg.reply(formatSmartBotMessage('Inventar', [
                    '✅ *Item verwendet!*',
                    '',
                    `🎁 *Item:* ${it.name}`,
                    '✅ *Status:* Erfolgreich verwendet',
                    '',
                    '📦 _Das Item wurde aus deinem Inventar entfernt!_'
                ], '🎁 Item-Nutzung', authorId));
            } catch (errU) {
                msg.reply(formatSmartBotMessage('Inventar', [
                    '❌ *Verwendung fehlgeschlagen*',
                    '',
                    `❌ *Fehler:* ${errU.message || 'Unbekannter Fehler'}`,
                    '❌ *Status:* Item kann nicht verwendet werden',
                    '',
                    '📦 _Überprüfe dein Inventar und die Item-ID!_'
                ], '? Verwendungs-Fehler', authorId));
            }
        } catch (e) {
            console.error('[error] /use failed:', e);
            msg.reply(formatSmartBotMessage('Inventar', [
                '❌ *System-Fehler*',
                '',
                '⚠️ *Problem:* Item-Verwendung konnte nicht ausgeführt werden',
                '❌ *Status:* Systemfehler',
                '',
                '🔧 _Versuche es später erneut!_'
            ], '? System-Fehler', authorId));
        }
    }

    // /jobs
    if (command === 'jobs') {
        try {
            // Calculate premium status to show premium jobs
            const isPremiumUser = econ.isPremium(authorId);
            const jobs = econ.listJobs(isPremiumUser);
            if (!jobs || jobs.length === 0) return msg.reply(formatSmartBotMessage('Jobs', [
                '💼 *Keine Jobs verfügbar*',
                '',
                '💼 *Status:* Aktuell keine Stellenangebote',
                '� *Tip p:* Komm später wieder!',
                '',
                '💼 _Neue Jobs werden regelmäßig hinzugefügt!_'
            ], '💼 Job-System', authorId));
            const lines = ['💼 *Verfügbare Jobs*', ''];
            jobs.forEach(j => {
                const isPremiumJob = j.id.startsWith('premium_');
                lines.push(`💼 *${j.name}* (ID: ${j.id})${isPremiumJob ? ' 💎' : ''}`);
                lines.push(`  💰 Gehalt: ${j.pay_min}-${j.pay_max} Coins`);
                lines.push(`  📝 ${j.description}`);
                lines.push('');
            });
            lines.push('💼 _Verwende /job take <jobId> um einen Job anzunehmen!_');
            msg.reply(formatSmartBotMessage('Jobs', lines, '💼 Job-System'));
        } catch (e) {
            console.error('[error] /jobs failed:', e);
            msg.reply(formatSmartBotMessage('Jobs', [
                '❌ *Job-System Fehler*',
                '',
                '⚠️ *Problem:* Jobs konnten nicht geladen werden',
                '❌ *Status:* Systemfehler',
                '',
                '🔧 _Versuche es später erneut!_'
            ], '? Job-Fehler', authorId));
        }
    }


    // /house buy <houseId>, /house info
    if (command === 'house') {
        try {
            const sub = args[0] ? args[0].toLowerCase() : null;
            if (sub === 'buy') {
                const idHouse = args[1];
                if (!idHouse) return msg.reply(formatBotMessage('Immobilien', [
                    '❌ *Ungültiger Parameter*',
                    '',
                    '⚠️ *Problem:* Keine Haus-ID angegeben',
                    '🔧 *Lösung:* Gib eine Haus-ID an',
                    '',
                    '📝 _Beispiel: /house buy house1_'
                ], '🏠 Immobilien-System'));
                try {
                    const h = econ.buyHouse(authorId, idHouse);
                    msg.reply(formatBotMessage('Immobilien', [
                        '✅ *Hauskauf erfolgreich!*',
                        '',
                        `🏠 *Haus:* ${h.name}`,
                        `💰 *Preis:* ${h.price ? h.price.toLocaleString('de-DE') : 'N/A'} Coins`,
                        `💰 *Neuer Kontostand:* ${econ.getBalance(authorId).toLocaleString('de-DE')} Coins`,
                        '',
                        '🏠 _Herzlichen Glückwunsch zu deinem neuen Zuhause!_'
                    ], '🏠 Immobilien-System'));
                } catch (errH) {
                    msg.reply(formatBotMessage('Immobilien', [
                        '❌ *Hauskauf fehlgeschlagen*',
                        '',
                        `❌ *Fehler:* ${errH.message || 'Unbekannter Fehler'}`,
                        '❌ *Status:* Kauf nicht möglich',
                        '',
                        '💰 _Überprüfe dein Guthaben und die Haus-ID!_'
                    ], '? Kauf-Fehler'));
                }
            } else if (sub === 'info') {
                try {
                    const info = econ.houseInfo(authorId);
                    if (!info) return msg.reply(formatBotMessage('Immobilien', [
                        '🏠 *Kein Haus vorhanden*',
                        '',
                        '🏠 *Status:* Du besitzt kein Haus',
                        '💰 *Tipp:* Kaufe ein Haus mit /house buy!',
                        '',
                        '🏠 _Verwende /house list um verfügbare Häuser zu sehen!_'
                    ], '🏠 Immobilien-System'));
                    msg.reply(formatBotMessage('Immobilien', [
                        '🏠 *Dein Haus*',
                        '',
                        `🏠 *Name:* ${info.name}`,
                        `📝 *Beschreibung:* ${info.description}`,
                        `💰 *Wert:* ${info.price ? info.price.toLocaleString('de-DE') : 'N/A'} Coins`,
                        '',
                        '🏠 _Du bist stolzer Hausbesitzer!_'
                    ], '🏠 Immobilien-System'));
                } catch (e) {
                    console.error('[error] /house info failed:', e);
                    msg.reply(formatBotMessage('Immobilien', [
                        '❌ *Haus-Info Fehler*',
                        '',
                        '⚠️ *Problem:* Haus-Informationen nicht verfügbar',
                        '❌ *Status:* Systemfehler',
                        '',
                        '🔧 _Versuche es später erneut!_'
                    ], '? System-Fehler'));
                }
            } else {
                msg.reply(formatBotMessage('Immobilien', [
                    '❌ *Ungültiger Befehl*',
                    '',
                    '📋 *Verfügbare Optionen:*',
                    ' 📋 /house list – Verfügbare H–user anzeigen',
                    ' 📋 /house buy <houseId> – Haus kaufen',
                    ' 📋 /house info – Deine Haus-Informationen',
                    '',
                    '🏠 _Wähle eine der verfügbaren Optionen!_'
                ], '🏠 Immobilien-System'));
            }
        } catch (e) {
            console.error('[error] /house handling failed:', e);
            msg.reply(formatBotMessage('Immobilien', [
                '❌ *System-Fehler*',
                '',
                '⚠️ *Problem:* Haus-Befehl konnte nicht ausgeführt werden',
                '❌ *Status:* Systemfehler',
                '',
                '🔧 _Versuche es später erneut!_'
            ], '? System-Fehler'));
        }
    }

    // -------------------- END ECONOMY COMMANDS --------------------

    // If this was a command but no handler replied, log and notify (helps debugging silent commands)
    if (isCommand) {
        if (!__handled) {
            console.warn('[warn] Command was not handled or produced no reply:', { command, args, authorId, authorBare, isGroupAdmin });
            try {
                await msg.reply('Befehl wurde nicht ausgeführt oder schlug fehl. Sieh in der Bot-Konsole nach (debug logs).');
            } catch (e) {
                console.error('[error] failed to send unhandled-command notification:', e);
            }
        }
    }
    }

    // /mutes - zeigt aktuelle Stummschaltungen in der Gruppe (nur Gruppenadmins)
    if (command === "mutes") {
        if (!isGroupAdmin) return msg.reply(formatSmartBotMessage('Moderation', [
            '🚫 *Keine Berechtigung*',
            '',
            '⚠️ *Problem:* Nur Gruppenadmins können Stummschaltungen einsehen',
            '🚫 *Status:* Zugriff verweigert',
            '',
            '🛡️ _Wende dich an einen Gruppenadmin!_'
        ], '🛡️ Moderation-System'));
        const muteList = mutes[groupId] || [];
        if (muteList.length === 0) {
            return msg.reply(formatSmartBotMessage('Moderation', [
                '✅ *Keine Stummschaltungen*',
                '',
                '✅ *Status:* Keine aktiven Mutes in dieser Gruppe',
                '🎰 *Ergebnis:* Alle Mitglieder können frei sprechen',
                '',
                '✅ _Gruppe läuft ohne Einschränkungen!_'
            ], '🔇 Mute-System'));
        }
        const lines = ['🔇 *Aktive Stummschaltungen*', ''];
        const muteMentions = [];
        for (const e of muteList) {
            const secondsLeft = e.unmuteAt ? Math.max(0, Math.ceil((e.unmuteAt - Date.now())/1000)) : 'unbekannt';
            const timeLeft = secondsLeft !== 'unbekannt' ? `${Math.floor(secondsLeft/60)}m ${secondsLeft%60}s` : 'unbekannt';
            
            try {
                const r = await resolveMention(e.userId);
                lines.push(`? @${r.name} – ${timeLeft} verbleibend`);
                if (r.contact) {
                    muteMentions.push(r.contact);
                }
            } catch (err) {
                const userName = registry[e.userId] && registry[e.userId].name ? registry[e.userId].name : e.userId.replace(/@.*/, '');
                lines.push(`? @${userName} – ${timeLeft} verbleibend`);
            }
        }
        lines.push('');
        lines.push('🔇 _Stummschaltungen werden automatisch aufgehoben!_');
        try {
            console.debug('[debug] Mutes list sending with mentions:', muteMentions.length);
            await msg.reply(formatSmartBotMessage('Moderation', lines, '🔇 Mute-System', authorId), { mentions: muteMentions });
        } catch (e) {
            console.debug('[debug] Mutes list mention reply failed:', e.message);
            await msg.reply(formatSmartBotMessage('Moderation', lines, '🔇 Mute-System', authorId));
        }
    }

    // /del - l–scht die zitierte Nachricht und die /del-Nachricht selbst (nur Gruppenadmins)
    if (command === "del") {
        if (!isGroupAdmin) return msg.reply(formatSmartBotMessage('Moderation', [
            '🚫 *Keine Berechtigung*',
            '',
            '⚠️ *Problem:* Nur Gruppenadmins können Nachrichten löschen',
            '🚫 *Status:* Zugriff verweigert',
            '',
            '🛡️ _Wende dich an einen Gruppenadmin!_'
        ], '🛡️ Moderation-System'));
        if (!msg.hasQuotedMsg) return msg.reply(formatSmartBotMessage('Moderation', [
            '❌ *Keine Nachricht zitiert*',
            '',
            '⚠️ *Problem:* Du musst auf eine Nachricht antworten',
            '🔧 *Lösung:* Antworte auf die zu löschende Nachricht',
            '',
            '🗑️ _Antworte auf eine Nachricht und verwende dann /del_'
        ], '🗑️ Delete-System'));
        try {
            const quotedMsg = await msg.getQuotedMessage();
            if (!quotedMsg) return msg.reply(formatSmartBotMessage('Moderation', [
                '❌ *Nachricht nicht gefunden*',
                '',
                '⚠️ *Problem:* Zitierte Nachricht konnte nicht geladen werden',
                '❌ *Status:* Nachricht nicht verfügbar',
                '',
                'ℹ️ Versuche es mit einer anderen Nachricht!'
            ], '❌ Delete-Fehler'));

            let quotedDeletedForEveryone = false;
            let quotedDeletedLocally = false;
            let cmdDeletedForEveryone = false;
            let cmdDeletedLocally = false;

            // Versuche, die zitierte Nachricht für alle zu löschen
            try {
                await quotedMsg.delete(true);
                quotedDeletedForEveryone = true;
            } catch (err) {
                console.debug('[debug] quoted delete for everyone failed:', err && (err.message || err));
                try {
                    await quotedMsg.delete(false);
                    quotedDeletedLocally = true;
                } catch (err2) {
                    console.error('[error] quoted delete local failed:', err2);
                }
            }

            // Versuche, die /del-Nachricht (Command) zu löschen - zuerst for everyone, dann lokal
            try {
                await msg.delete(true);
                cmdDeletedForEveryone = true;
            } catch (e) {
                try {
                    await msg.delete(false);
                    cmdDeletedLocally = true;
                } catch (e2) {
                    console.error('[error] deleting /del command message failed:', e2);
                }
            }

            // Best–tigungsnachricht nur senden, wenn mindestens eine Löschung erfolgreich war
            if (quotedDeletedForEveryone || quotedDeletedLocally) {
                const deleteType = quotedDeletedForEveryone ? 'für alle' : 'lokal';
                // Wenn auch die Command-Nachricht entfernt wurde, keine zus–tzliche Best–tigung n–tig (um Chat sauber zu halten)
                if (!(cmdDeletedForEveryone || cmdDeletedLocally)) {
                    await chat.sendMessage(formatSmartBotMessage('Moderation', [
                        '✅ *Nachricht gelöscht*',
                        '',
                        `🗑️ *Löschung:* ${deleteType}`,
                        '✅ *Status:* Erfolgreich ausgeführt',
                        '',
                        '✅ _Nachricht wurde entfernt!_'
                    ], '🗑️ Delete-System'));
                }
            } else {
                // Falls gar nichts gelöscht werden konnte, antworte mit Fehler
                return msg.reply(formatSmartBotMessage('Moderation', [
                    '❌ *Löschung fehlgeschlagen*',
                    '',
                    '⚠️ *Problem:* Nachricht konnte nicht gelöscht werden',
                    '⚠️ *Mögliche Ursachen:*',
                    ' ? Bot ist kein Admin',
                    ' ? Nachricht zu alt (48h Limit)',
                    ' ? Technischer Fehler',
                    '',
                    '🔧 _Überprüfe die Bot-Berechtigungen!_'
                ], '? Delete-Fehler'));
            }
        } catch (e) {
            console.error('[error] /del failed:', e);
            msg.reply(formatSmartBotMessage('Moderation', [
                '❌ *Delete-System Fehler*',
                '',
                '⚠️ *Problem:* Löschvorgang konnte nicht ausgeführt werden',
                '❌ *Status:* Systemfehler',
                '',
                '🔧 _Versuche es später erneut!_'
            ], '? System-Fehler'));
        }
    }

    // /promote @user - macht die markierte Person zum Gruppenadmin (nur Gruppenadmins)
    if (command === "promote") {
        if (!isGroupAdmin) return msg.reply(formatSmartBotMessage('Moderation', [
            '🚫 *Keine Berechtigung*',
            '',
            '⚠️ *Problem:* Nur Gruppenadmins können andere promoten',
            '🚫 *Status:* Zugriff verweigert',
            '',
            '🛡️ _Wende dich an einen Gruppenadmin!_'
        ], '🛡️ Moderation-System'));
        if (!msg.mentionedIds || msg.mentionedIds.length === 0) return msg.reply(formatSmartBotMessage('Moderation', [
            '❌ *Keine Person markiert*',
            '',
            '⚠️ *Problem:* Du musst eine Person markieren',
            '🔧 *Lösung:* Markiere die Person zum Promoten',
            '',
            '📝 _Beispiel: /promote @user_'
        ], '⬆️ Promote-System'));
        const targetPromote = msg.mentionedIds[0];
        try {
            const res = await chat.promoteParticipants([targetPromote]);
            // res may be { status: 200 } or true
            if ((res && res.status === 200) || res === true) {
                try {
                    const r = await resolveMention(targetPromote);
                    await msg.reply(formatSmartBotMessage('Moderation', [
                        '✅ *Nutzer befördert*',
                        '',
                        `👤 *Nutzer:* @${r.name}`,
                        '👑 *Neue Rolle:* Gruppenadmin',
                        '✅ *Status:* Beförderung erfolgreich',
                        '',
                        '👑 _Nutzer hat jetzt Admin-Rechte in der Gruppe!_'
                    ], '⬆️ Promote-System'), { mentions: r.contact ? [r.contact] : [] });
                } catch (e) {
                    const fallback = registry[targetPromote] && registry[targetPromote].name ? registry[targetPromote].name : targetPromote.replace(/@.*/, '');
                    await msg.reply(formatSmartBotMessage('Moderation', [
                        '✅ *Nutzer befördert*',
                        '',
                        `👤 *Nutzer:* ${fallback}`,
                        '👑 *Neue Rolle:* Gruppenadmin',
                        '✅ *Status:* Beförderung erfolgreich',
                        '',
                        '👑 _Nutzer hat jetzt Admin-Rechte in der Gruppe!_'
                    ], '⬆️ Promote-System'));
                }
            } else {
                msg.reply(formatSmartBotMessage('Moderation', [
                    '❌ *Beförderung fehlgeschlagen*',
                    '',
                    '⚠️ *Problem:* Nutzer konnte nicht befördert werden',
                    `📋 *Antwort:* ${JSON.stringify(res)}`,
                    '',
                    '🔧 _Überprüfe die Bot-Berechtigungen!_'
                ], '? Promote-Fehler'));
            }
        } catch (err) {
            console.error('[error] /promote failed:', err);
            msg.reply(formatSmartBotMessage('Moderation', [
                '❌ *Beförderung fehlgeschlagen*',
                '',
                '⚠️ *Problem:* Nutzer konnte nicht befördert werden',
                '⚠️ *Mögliche Ursachen:*',
                ' ? Bot ist kein Admin',
                ' ? Nutzer ist bereits Admin',
                ' ? Technischer Fehler',
                '',
                '🔧 _Überprüfe die Bot-Berechtigungen!_'
            ], '? Promote-Fehler'));
        }
    }

    // /tempban @user <minutes> - kickt den user und f–gt ihn nach der Zeit automatisch wieder hinzu (nur Gruppenadmins)
    if (command === "tempban") {
        if (!isGroupAdmin) return msg.reply(formatSmartBotMessage('Moderation', [
            '🚫 *Keine Berechtigung*',
            '',
            '⚠️ *Problem:* Nur Gruppenadmins können temporäre Banns aussprechen',
            '🚫 *Status:* Zugriff verweigert',
            '',
            '🛡️ _Wende dich an einen Gruppenadmin!_'
        ], '🛡️ Moderation-System'));
        if (!msg.mentionedIds || msg.mentionedIds.length === 0) return msg.reply(formatSmartBotMessage('Moderation', [
            '❌ *Keine Person markiert*',
            '',
            '⚠️ *Problem:* Du musst eine Person markieren',
            '🔧 *Lösung:* Markiere die Person für temporären Bann',
            '',
            '📝 _Beispiel: /tempban @user 15_'
        ], '⏰ TempBan-System'));
        const targetTemp = msg.mentionedIds[0];
        // parse minutes from args (first numeric token)
        const numToken = args.find(a => /^\d+$/.test(a));
        const minutes = parseInt(numToken || args[1] || args[0]);
        if (!minutes || isNaN(minutes) || minutes <= 0) return msg.reply(formatSmartBotMessage('Moderation', [
            '❌ *Ungültige Dauer*',
            '',
            '⚠️ *Problem:* Keine gültige Zeitangabe',
            '🔧 *Lösung:* Gib die Dauer in Minuten an',
            '',
            '📝 _Beispiel: /tempban @user 15_'
        ], '⏰ TempBan-System'));

        const unbanAt = Date.now() + minutes * 60 * 1000;
        const unbanDate = new Date(unbanAt).toLocaleString('de-DE');

        // kick now
        try {
            await chat.removeParticipants([targetTemp]);
            try {
                const r = await resolveMention(targetTemp);
                await msg.reply(formatSmartBotMessage('Moderation', [
                    '⏰ *Temporärer Bann ausgesprochen*',
                    '',
                    `👤 *Nutzer:* @${r.name}`,
                    `⏰ *Dauer:* ${minutes} Minuten`,
                    `🔓 *Entsperrung:* ${unbanDate}`,
                    '⏰ *Status:* Nutzer wurde temporär entfernt',
                    '',
                    '⏰ _Nutzer wird automatisch wieder hinzugefügt!_'
                ], '⏰ TempBan-System'), { mentions: r.contact ? [r.contact] : [] });
            } catch (e) {
                const fallback = registry[targetTemp] && registry[targetTemp].name ? registry[targetTemp].name : targetTemp.replace(/@.*/, '');
                await msg.reply(formatSmartBotMessage('Moderation', [
                    '⏰ *Temporärer Bann ausgesprochen*',
                    '',
                    `👤 *Nutzer:* ${fallback}`,
                    `⏰ *Dauer:* ${minutes} Minuten`,
                    `🔓 *Entsperrung:* ${unbanDate}`,
                    '⏰ *Status:* Nutzer wurde temporär entfernt',
                    '',
                    '⏰ _Nutzer wird automatisch wieder hinzugefügt!_'
                ], '⏰ TempBan-System'));
            }

            tempbans[groupId] = tempbans[groupId] || [];
            // prevent duplicate
            if (!tempbans[groupId].some(e => e.userId === targetTemp)) {
                tempbans[groupId].push({ userId: targetTemp, unbanAt, attempts: 0 });
                saveTempbans();
                scheduleUnban(groupId, targetTemp, unbanAt, 0);
            } else {
                msg.reply(formatSmartBotMessage('Moderation', [
                    '⚠️ *Bereits gebannt*',
                    '',
                    '⚠️ *Status:* Diese Person ist bereits temporär gebannt',
                    'ℹ️ *Info:* Kein weiterer Bann n–tig',
                    '',
                    '⏰ _Warte auf automatische Entsperrung!_'
                ], '⏰ TempBan-System'));
            }
        } catch (err) {
            console.error('[error] /tempban remove failed:', err);
            msg.reply(formatSmartBotMessage('Moderation', [
                '❌ *TempBan fehlgeschlagen*',
                '',
                '⚠️ *Problem:* Nutzer konnte nicht entfernt werden',
                '⚠️ *Mögliche Ursachen:*',
                ' ❌ Bot ist kein Admin',
                ' ? Nutzer ist Admin/Owner',
                ' ? Technischer Fehler',
                '',
                '🔧 _Überprüfe die Bot-Berechtigungen!_'
            ], '? TempBan-Fehler'));
        }
    }

    // /botban @user - permanent bot-level ban (Owner/CoOwner/Moderator only)
    if (command === 'botban') {
        if (!isOwner && !isCoOwner && !isModerator) return msg.reply('🚫 Keine Berechtigung.');
        if (!msg.mentionedIds || msg.mentionedIds.length === 0) return msg.reply('👤 Bitte markiere eine Person zum Bot-Bannen.');
        let target = msg.mentionedIds[0];
        try {
            if (typeof target === 'string') {
                if (/^\d+$/.test(target)) target = target + '@c.us';
                if (target.includes('@lid')) {
                    const resolved = await resolveLidToCjid(target).catch(() => null);
                    if (resolved) target = resolved;
                }
            } else {
                target = normalizeId(target) || target;
            }
            config.botBanned = config.botBanned || [];
            if (!config.botBanned.includes(target)) {
                config.botBanned.push(target);
                saveConfig();
            }
            // also remove any tempban
            botTempBans = (botTempBans || []).filter(b => b.userId !== target);
            saveBotTempBans();
            try {
                const r = await resolveMention(target);
                await msg.reply(`❌ @${r.name} wurde permanent vom Bot gesperrt.`, { mentions: r.contact ? [r.contact] : [] });
            } catch (e2) {
                const fallback = registry[target] && registry[target].name ? registry[target].name : target.replace(/@.*/, '');
                await msg.reply(`❌ ${fallback} wurde permanent vom Bot gesperrt.`);
            }
        } catch (e) {
            console.error('[error] /botban failed:', e);
            msg.reply('? Fehler beim Bot-Bannen.');
        }
    }

    // /botunban @user - remove from permanent bot-ban
    if (command === 'botunban') {
        if (!isOwner && !isCoOwner && !isModerator) return msg.reply('🚫 Keine Berechtigung.');
        if (!msg.mentionedIds || msg.mentionedIds.length === 0) return msg.reply('👤 Bitte markiere eine Person zum Entfernen des Bot-Banns.');
        let target = msg.mentionedIds[0];
        try {
            if (typeof target === 'string') {
                if (/^\d+$/.test(target)) target = target + '@c.us';
                if (target.includes('@lid')) {
                    const resolved = await resolveLidToCjid(target).catch(() => null);
                    if (resolved) target = resolved;
                }
            } else {
                target = normalizeId(target) || target;
            }
            config.botBanned = config.botBanned || [];
            if (config.botBanned.includes(target)) {
                config.botBanned = config.botBanned.filter(x => x !== target);
                saveConfig();
            }
            try {
                const r = await resolveMention(target);
                await msg.reply(`❌ @${r.name} wurde vom Bot-Bann entfernt.`, { mentions: r.contact ? [r.contact] : [] });
            } catch (e2) {
                const fallback = registry[target] && registry[target].name ? registry[target].name : target.replace(/@.*/, '');
                await msg.reply(`❌ ${fallback} wurde vom Bot-Bann entfernt.`);
            }
        } catch (e) {
            console.error('[error] /botunban failed:', e);
            msg.reply('? Fehler beim Entfernen des Bot-Banns.');

        }
    }

    // /bottempban @user <minutes> - temporary ban on bot commands
    if (command === 'bottempban') {
        if (!isOwner && !isCoOwner && !isModerator) return msg.reply('🚫 Keine Berechtigung.');
        if (!msg.mentionedIds || msg.mentionedIds.length === 0) return msg.reply('👤 Bitte markiere eine Person zum temporären Bot-Bannen.');
        let target = msg.mentionedIds[0];
        const numToken = args.find(a => /^\d+$/.test(a));
        const minutes = parseInt(numToken || args[1] || args[0]);
        if (!minutes || isNaN(minutes) || minutes <= 0) return msg.reply('⏰ Bitte gib eine gültige Dauer in Minuten an, z.B. `/bottempban @User 15`');
        try {
            if (typeof target === 'string') {
                if (/^\d+$/.test(target)) target = target + '@c.us';
                if (target.includes('@lid')) {
                    const resolved = await resolveLidToCjid(target).catch(() => null);
                    if (resolved) target = resolved;
                }
            } else {
                target = normalizeId(target) || target;
            }
            const unbanAt = Date.now() + minutes * 60 * 1000;
            // add to botTempBans and schedule
            botTempBans = botTempBans || [];
            if (!botTempBans.some(b => b.userId === target)) {
                botTempBans.push({ userId: target, unbanAt });
                saveBotTempBans();
                scheduleBotUnban(target, unbanAt);
                try {
                    const r = await resolveMention(target);
                    await msg.reply(`❌ @${r.name} wurde für ${minutes} Minuten vom Bot gesperrt.`, { mentions: r.contact ? [r.contact] : [] });
                } catch (e2) {
                    const fallback = registry[target] && registry[target].name ? registry[target].name : target.replace(/@.*/, '');
                    await msg.reply(`❌ ${fallback} wurde für ${minutes} Minuten vom Bot gesperrt.`);
                }
            } else {
                await msg.reply('⚠️ Hinweis: Diese Person ist bereits temporär vom Bot gesperrt.');
            }
        } catch (e) {
            console.error('[error] /bottempban failed:', e);
            msg.reply('? Fehler beim temporären Bot-Bannen.');
        }
    }

    // /botwarn @user - give a bot warning (Moderator or higher only). At 3 warns -> 1 day tempban.
    if (command === 'botwarn') {
        if (!isOwner && !isCoOwner && !isModerator) return msg.reply('🚫 Keine Berechtigung.');
        if (!msg.mentionedIds || msg.mentionedIds.length === 0) return msg.reply('? Bitte markiere eine Person für den Bot-Warn.');
        let target = msg.mentionedIds[0];
        try {
            if (typeof target === 'string') {
                if (/^\d+$/.test(target)) target = target + '@c.us';
                if (target.includes('@lid')) {
                    const resolved = await resolveLidToCjid(target).catch(() => null);
                    if (resolved) target = resolved;
                }
            } else {
                target = normalizeId(target) || target;
            }
            botWarns = botWarns || {};
            botWarns[target] = (botWarns[target] || 0) + 1;
            saveBotWarns();
            if (botWarns[target] >= 3) {
                // reset warns and apply 1 day temp ban
                botWarns[target] = 0;
                saveBotWarns();
                const unbanAt = Date.now() + 24 * 60 * 60 * 1000;
                botTempBans = botTempBans || [];
                if (!botTempBans.some(b => b.userId === target)) {
                    botTempBans.push({ userId: target, unbanAt });
                    saveBotTempBans();
                    scheduleBotUnban(target, unbanAt);
                }
                try {
                    const r = await resolveMention(target);
                    await msg.reply(`🚨 @${r.name} hat 3 Bot-Warns erhalten und wurde für 1 Tag vom Bot gesperrt (bis ${new Date(unbanAt).toUTCString()}).`, { mentions: r.contact ? [r.contact] : [] });
                } catch (e2) {
                    const fallback = registry[target] && registry[target].name ? registry[target].name : target.replace(/@.*/, '');
                    await msg.reply(`❌ ${fallback} hat 3 Bot-Warns erhalten und wurde für 1 Tag vom Bot gesperrt (bis ${new Date(unbanAt).toUTCString()}).`);
                }
            } else {
                try {
                    const r = await resolveMention(target);
                    await msg.reply(`⚠️ @${r.name} wurde ein Bot-Warn hinzugefügt. Aktuelle Bot-Warns: ${botWarns[target]}/3`, { mentions: r.contact ? [r.contact] : [] });
                } catch (e2) {
                    const fallback = registry[target] && registry[target].name ? registry[target].name : target.replace(/@.*/, '');
                    await msg.reply(`⚠️ ${fallback} wurde ein Bot-Warn hinzugefügt. Aktuelle Bot-Warns: ${botWarns[target]}/3`);
                }
            }
        } catch (e) {
            console.error('[error] /botwarn failed:', e);
            msg.reply('? Fehler beim Setzen des Bot-Warns.');
        }
    }

    // /botdelwarn @user - clear all bot warns (Moderator or higher only)
    if (command === 'botdelwarn') {
        if (!isOwner && !isCoOwner && !isModerator) return msg.reply('🚫 Keine Berechtigung.');
        if (!msg.mentionedIds || msg.mentionedIds.length === 0) return msg.reply('? Bitte markiere eine Person zum L–schen der Bot-Warns.');
        let target = msg.mentionedIds[0];
        try {
            if (typeof target === 'string') {
                if (/^\d+$/.test(target)) target = target + '@c.us';
                if (target.includes('@lid')) {
                    const resolved = await resolveLidToCjid(target).catch(() => null);
                    if (resolved) target = resolved;
                }
            } else {
                target = normalizeId(target) || target;
            }
            botWarns = botWarns || {};
            if (botWarns[target]) {
                delete botWarns[target];
                saveBotWarns();
            }
            try {
                const r = await resolveMention(target);
                await msg.reply(`✅ Alle Bot-Warns für @${r.name} wurden nun gelöscht.`, { mentions: r.contact ? [r.contact] : [] });
            } catch (e2) {
                const fallback = registry[target] && registry[target].name ? registry[target].name : target.replace(/@.*/, '');
                await msg.reply(`❌ Alle Bot-Warns für ${fallback} wurden nun gelöscht.`);
            }
        } catch (e) {
            console.error('[error] /botdelwarn failed:', e);
            msg.reply('❌ Fehler beim Löschen der Bot-Warns.');
        }
    }

    // /join <gruppenlink> OR /join allow/deny <id>
    if (command === 'join') {
        const subCommand = args[0];
        
        // Handle /join allow/deny <id>
        if (subCommand === 'allow' || subCommand === 'deny') {
            if (!isTrialModerator && !isModerator && !isCoOwner && !isOwner) {
                return msg.reply(formatSmartBotMessage('Join', [
                    '🚫 *Keine Berechtigung*',
                    '',
                    '⚠️ *Problem:* Nur Trial Moderator+ können Join-Anfragen bearbeiten',
                    '🚫 *Status:* Zugriff verweigert',
                    '',
                    '🛡️ _Wende dich an einen Moderator!_'
                ], '🚫 Join-System', authorId));
            }

            const requestId = parseInt(args[1]);
            
            if (!requestId) {
                return msg.reply(formatSmartBotMessage('Join', [
                    '❌ *Keine Request-ID*',
                    '',
                    '⚠️ *Problem:* Du musst eine Request-ID angeben',
                    '🔧 *Lösung:* Gib die 4-stellige ID an',
                    '',
                    '📝 _Beispiel: /join allow 1234_'
                ], '📝 Join-System', authorId));
            }

            try {
                let joinRequests = [];
                if (fs.existsSync('joinRequests.json')) {
                    const raw = fs.readFileSync('joinRequests.json', 'utf8');
                    const parsed = raw.trim() ? JSON.parse(raw) : [];
                    joinRequests = Array.isArray(parsed) ? parsed : [];
                }

                const request = joinRequests.find(r => r.id === requestId);
                if (!request) {
                    return msg.reply(formatSmartBotMessage('Join', [
                        '❌ *Anfrage nicht gefunden*',
                        '',
                        `🔍 *Gesuchte ID:* ${requestId}`,
                        '⚠️ *Problem:* Anfrage mit dieser ID existiert nicht',
                        '',
                        '📋 _Überprüfe die ID!_'
                    ], '📝 Join-System', authorId));
                }

                if (request.status !== 'pending') {
                    return msg.reply(`❌ Anfrage ${requestId} wurde bereits ${request.status === 'approved' ? 'akzeptiert' : 'abgelehnt'}.`);
                }

                if (subCommand === 'allow') {
                    // Try to join the group
                    try {
                        const inviteCode = request.groupLink.split('/').pop();
                        
                        // Get list of groups before joining to find the new one after
                        const groupsBefore = await client.getChats();
                        const groupIdsBefore = new Set(groupsBefore.filter(c => c.isGroup).map(g => g.id._serialized));
                        
                        await client.acceptInvite(inviteCode);
                        request.status = 'approved';
                        request.approvedBy = authorId;
                        request.approvedAt = new Date().toISOString();

                        // Wait a bit for the group to be available
                        await new Promise(resolve => setTimeout(resolve, 3000));
                        
                        // Find the new group by comparing before/after
                        try {
                            const groupsAfter = await client.getChats();
                            const groups = groupsAfter.filter(c => c.isGroup);
                            
                            // Find the group that wasn't in the list before
                            let newGroup = null;
                            for (const group of groups) {
                                if (!groupIdsBefore.has(group.id._serialized)) {
                                    newGroup = group;
                                    break;
                                }
                            }
                            
                            // If we couldn't find it by comparison, try to get it by invite info
                            if (!newGroup) {
                                // Try to get group info from invite code
                                try {
                                    // Get all groups and try to find one that matches
                                    // This is a fallback if the comparison method didn't work
                                    const allGroups = await client.getChats();
                                    const groupChats = allGroups.filter(c => c.isGroup);
                                    if (groupChats.length > 0) {
                                        // Use the first group as fallback (not ideal but better than nothing)
                                        // In practice, the comparison should work
                                        newGroup = groupChats.find(g => {
                                            // Try to match by checking if we can get group info
                                            return true; // We'll just use the first one as last resort
                                        }) || groupChats[0];
                                    }
                                } catch (e) {
                                    console.error('[error] Fallback group finding failed:', e);
                                }
                            }
                            
                            if (newGroup) {
                                const groupId = newGroup.id._serialized;
                                console.log('[debug] Found new group:', groupId);
                                
                                // Send welcome message
                                await newGroup.sendMessage(formatSmartBotMessage('Willkommen', [
                                    '👋 *Hey, ich bin AegisBot!*',
                                    '',
                                    '📝 *Erste Schritte:*',
                                    '1️⃣ Alle Nutzer (auch Admins) müssen sich registrieren',
                                    '2️⃣ Verwende: /register <dein_name>',
                                    '3️⃣ Danach kannst du alle Bot-Befehle nutzen',
                                    '',
                                    '📋 *Wichtige Befehle:*',
                                    '• /menu - Alle verfügbaren Befehle',
                                    '• /dsgvo - Datenschutzerklärung',
                                    '• /agb - Allgemeine Geschäftsbedingungen',
                                    '• /setprefix <prefix> - Gruppenprefix ändern (Admin)',
                                    '',
                                    '🎉 _Viel Spaß mit AegisBot!_'
                                ], '🤖 AegisBot'));
                                
                                // Set antispam to OFF for new groups
                                if (!config.groupAutospam) config.groupAutospam = {};
                                config.groupAutospam[groupId] = false;
                                saveConfig();
                                
                                console.log('[debug] Welcome message sent to group:', groupId);
                            } else {
                                console.error('[error] Could not find the new group after joining');
                            }
                        } catch (e) {
                            console.error('[error] Failed to send welcome message:', e);
                        }

                        await msg.reply(formatSmartBotMessage('Join', [
                            '✅ *Anfrage akzeptiert*',
                            '',
                            `🆔 *Request-ID:* ${requestId}`,
                            `👤 *Von:* ${request.requestedByName}`,
                            '🤖 *Status:* Bot ist der Gruppe beigetreten',
                            '💬 *Willkommensnachricht:* Wird gesendet',
                            '🚫 *Antispam:* Standardmäßig deaktiviert',
                            '',
                            '✅ _Erfolgreich beigetreten!_'
                        ], '✅ Join-System', authorId));

                    } catch (e) {
                        console.error('[error] Failed to join group:', e);
                        await msg.reply(`❌ Fehler beim Beitreten zur Gruppe: ${e.message}`);
                        return;
                    }
                } else {
                    request.status = 'denied';
                    request.deniedBy = authorId;
                    request.deniedAt = new Date().toISOString();

                    await msg.reply(formatSmartBotMessage('Join', [
                        '❌ *Anfrage abgelehnt*',
                        '',
                        `🆔 *Request-ID:* ${requestId}`,
                        `👤 *Von:* ${request.requestedByName}`,
                        '🚫 *Status:* Anfrage wurde abgelehnt',
                        '',
                        '❌ _Anfrage abgelehnt!_'
                    ], '❌ Join-System', authorId));
                }

                // Save updated requests
                fs.writeFileSync('joinRequests.json', JSON.stringify(joinRequests, null, 2));

            } catch (e) {
                console.error('[error] /join allow/deny failed:', e);
                await msg.reply('❌ Fehler beim Bearbeiten der Anfrage.');
            }
            return;
        }
        
        // Handle normal /join <gruppenlink> - only in private chat
        if (chat.isGroup) {
            return msg.reply(formatSmartBotMessage('Join', [
                '🚫 *Fehler*',
                '',
                '⚠️ *Problem:* Dieser Befehl ist nur im Privatchat verfügbar',
                '🔧 *Lösung:* Schreibe dem Bot privat',
                '',
                '📱 _Öffne einen Privatchat mit dem Bot!_'
            ], '🚫 Join-Fehler', authorId));
        }

        const groupLink = args[0];
        if (!groupLink) {
            return msg.reply(formatSmartBotMessage('Join', [
                '❌ *Kein Gruppenlink*',
                '',
                '⚠️ *Problem:* Du musst einen Gruppenlink angeben',
                '🔧 *Lösung:* Gib den WhatsApp-Gruppenlink an',
                '',
                '📝 _Beispiel: /join https://chat.whatsapp.com/..._'
            ], '📝 Join-System', authorId));
        }

        // Validate WhatsApp group link
        if (!groupLink.includes('chat.whatsapp.com/') || !groupLink.match(/chat\.whatsapp\.com\/[A-Za-z0-9]+/)) {
            return msg.reply(formatSmartBotMessage('Join', [
                '❌ *Kein gültiger WhatsApp-Gruppenlink*',
                '',
                '⚠️ *Problem:* Der Link ist kein gültiger WhatsApp-Gruppenlink',
                '🔧 *Lösung:* Verwende einen echten WhatsApp-Gruppenlink',
                '',
                '📝 _Format: https://chat.whatsapp.com/XXXXXXXXX_'
            ], '❌ Join-Fehler', authorId));
        }

        try {
            let joinRequests = [];
            if (fs.existsSync('joinRequests.json')) {
                const raw = fs.readFileSync('joinRequests.json', 'utf8');
                const parsed = raw.trim() ? JSON.parse(raw) : [];
                joinRequests = Array.isArray(parsed) ? parsed : [];
            }

            // Generate 4-digit ID
            const requestId = Math.floor(1000 + Math.random() * 9000);
            
            const newRequest = {
                id: requestId,
                groupLink: groupLink,
                requestedBy: authorId,
                requestedByName: registry[authorId] ? registry[authorId].name : authorId.replace(/@.*/, ''),
                createdAt: new Date().toISOString(),
                status: 'pending'
            };

            joinRequests.push(newRequest);
            fs.writeFileSync('joinRequests.json', JSON.stringify(joinRequests, null, 2));

            // Send to configured join group
            if (config.joinRequestGroup) {
                try {
                    console.log('[debug] Sending join request to group:', config.joinRequestGroup);
                    const joinGroup = await client.getChatById(config.joinRequestGroup);
                    await joinGroup.sendMessage(formatSmartBotMessage('Join-Anfrage', [
                        '📥 *Neue Beitrittsanfrage*',
                        '',
                        `🆔 *Request-ID:* ${requestId}`,
                        `👤 *Von:* ${newRequest.requestedByName}`,
                        `🔗 *Gruppenlink:* ${groupLink}`,
                        `📅 *Datum:* ${new Date().toLocaleDateString('de-DE')}`,
                        '',
                        `✅ *Akzeptieren:* /join allow ${requestId}`,
                        `❌ *Ablehnen:* /join deny ${requestId}`,
                        '',
                        '🛡️ _Nur Trial Moderator+ können entscheiden!_'
                    ], '📥 Join-System'));
                    console.log('[debug] Join request message sent successfully');
                } catch (e) {
                    console.error('[error] Failed to send join request to group:', e);
                    console.error('[error] Group ID was:', config.joinRequestGroup);
                    // Also inform the user about the error
                    await msg.reply(formatSmartBotMessage('Join', [
                        '⚠️ *Warnung*',
                        '',
                        '✅ *Anfrage gespeichert*',
                        '❌ *Problem:* Nachricht konnte nicht an die Join-Gruppe gesendet werden',
                        '',
                        '🔧 *Lösung:* Ein Owner sollte /joingroup here in der Zielgruppe verwenden',
                        '',
                        `🆔 *Request-ID:* ${requestId}`,
                        '⏳ *Status:* Warte auf manuelle Prüfung'
                    ], '⚠️ Join-System', authorId));
                }
            } else {
                console.log('[debug] No joinRequestGroup configured');
                await msg.reply(formatSmartBotMessage('Join', [
                    '⚠️ *Warnung*',
                    '',
                    '✅ *Anfrage gespeichert*',
                    '❌ *Problem:* Keine Join-Gruppe konfiguriert',
                    '',
                    '🔧 *Lösung:* Ein Owner muss /joingroup here in der Zielgruppe verwenden',
                    '',
                    `🆔 *Request-ID:* ${requestId}`,
                    '⏳ *Status:* Warte auf manuelle Prüfung'
                ], '⚠️ Join-System', authorId));
            }

            await msg.reply(formatSmartBotMessage('Join', [
                '✅ *Anfrage gesendet*',
                '',
                `🆔 *Request-ID:* ${requestId}`,
                '📤 *Status:* Anfrage wurde weitergeleitet',
                '⏳ *Wartezeit:* Warte auf Moderator-Entscheidung',
                '',
                '🛡️ _Ein Trial Moderator oder höher wird deine Anfrage prüfen!_'
            ], '📥 Join-System', authorId));

        } catch (e) {
            console.error('[error] /join failed:', e);
            await msg.reply(formatSmartBotMessage('Join', [
                '❌ *Anfrage fehlgeschlagen*',
                '',
                '⚠️ *Problem:* Systemfehler beim Senden',
                '❌ *Status:* Anfrage nicht gesendet',
                '',
                '🔧 _Versuche es später erneut!_'
            ], '❌ System-Fehler', authorId));
        }
    }

    // /joingroup <gruppenlink> - Owner only, sets join request target group
    if (command === 'joingroup') {
        if (!isOwner) {
            return msg.reply(formatSmartBotMessage('Join-Config', [
                '🚫 *Keine Berechtigung*',
                '',
                '⚠️ *Problem:* Nur der Bot-Owner kann die Join-Gruppe setzen',
                '🚫 *Status:* Zugriff verweigert',
                '',
                '👑 _Wende dich an den Bot-Owner!_'
            ], '🚫 Join-System', authorId));
        }

        const groupLink = args[0];
        if (!groupLink) {
            return msg.reply(formatSmartBotMessage('Join-Config', [
                '❌ *Kein Gruppenlink*',
                '',
                '⚠️ *Problem:* Du musst einen Gruppenlink angeben',
                '🔧 *Lösung:* Gib den WhatsApp-Gruppenlink an',
                '',
                '📝 _Beispiel: /joingroup https://chat.whatsapp.com/..._'
            ], '⚙️ Join-Config', authorId));
        }

        try {
            // Extract group ID from link or use current group
            let groupId;
            if (groupLink === 'here' || groupLink === 'hier') {
                if (!chat.isGroup) {
                    return msg.reply('❌ Du musst in einer Gruppe sein um "here" zu verwenden.');
                }
                groupId = chat.id._serialized;
            } else {
                // For links, we need to join the group first to get the real group ID
                // Extract invite code from WhatsApp link
                const match = groupLink.match(/chat\.whatsapp\.com\/([A-Za-z0-9]+)/);
                if (!match) {
                    return msg.reply('❌ Ungültiger WhatsApp-Gruppenlink.');
                }
                
                const inviteCode = match[1];
                try {
                    // Get list of groups before joining
                    const groupsBefore = await client.getChats();
                    const groupIdsBefore = new Set(groupsBefore.filter(c => c.isGroup).map(g => g.id._serialized));
                    
                    // Accept the invite to get the group
                    await client.acceptInvite(inviteCode);
                    // Wait a bit for the group to be available
                    await new Promise(resolve => setTimeout(resolve, 3000));
                    
                    // Find the new group by comparing before/after
                    const groupsAfter = await client.getChats();
                    const groups = groupsAfter.filter(c => c.isGroup);
                    
                    // Find the group that wasn't in the list before
                    let newGroup = null;
                    for (const group of groups) {
                        if (!groupIdsBefore.has(group.id._serialized)) {
                            newGroup = group;
                            break;
                        }
                    }
                    
                    if (newGroup) {
                        groupId = newGroup.id._serialized;
                        
                        // Send welcome message to the group
                        try {
                            await newGroup.sendMessage(formatSmartBotMessage('Willkommen', [
                                '👋 *Hey, ich bin AegisBot!*',
                                '',
                                '📝 *Erste Schritte:*',
                                '1️⃣ Alle Nutzer (auch Admins) müssen sich registrieren',
                                '2️⃣ Verwende: /register <dein_name>',
                                '3️⃣ Danach kannst du alle Bot-Befehle nutzen',
                                '',
                                '📋 *Wichtige Befehle:*',
                                '• /menu - Alle verfügbaren Befehle',
                                '• /dsgvo - Datenschutzerklärung',
                                '• /agb - Allgemeine Geschäftsbedingungen',
                                '• /setprefix <prefix> - Gruppenprefix ändern (Admin)',
                                '',
                                '🎉 _Viel Spaß mit AegisBot!_'
                            ], '🤖 AegisBot'));
                            
                            // Set antispam to OFF for new groups
                            if (!config.groupAutospam) config.groupAutospam = {};
                            config.groupAutospam[groupId] = false;
                            saveConfig();
                        } catch (e) {
                            console.error('[error] Failed to send welcome message in joingroup:', e);
                        }
                    } else {
                        // Fallback: try to get group by invite code (this might not work)
                        return msg.reply(formatSmartBotMessage('Join-Config', [
                            '⚠️ *Gruppe nicht gefunden*',
                            '',
                            '⚠️ *Problem:* Konnte die Gruppe nach dem Beitreten nicht finden',
                            '🔧 *Lösung:* Verwende /joingroup here in der Zielgruppe',
                            '',
                            '📝 _Tipp: Gehe in die Gruppe und schreibe dort /joingroup here_'
                        ], '⚙️ Join-Config', authorId));
                    }
                } catch (e) {
                    console.error('[error] Failed to join group to get ID:', e);
                    return msg.reply(formatSmartBotMessage('Join-Config', [
                        '❌ *Fehler beim Beitreten*',
                        '',
                        '⚠️ *Problem:* Konnte der Gruppe nicht beitreten',
                        '🔧 *Lösung:* Verwende /joingroup here in der Zielgruppe',
                        '',
                        '📝 _Tipp: Gehe in die Gruppe und schreibe dort /joingroup here_'
                    ], '⚙️ Join-Config', authorId));
                }
            }

            config.joinRequestGroup = groupId;
            saveConfig();

            await msg.reply(formatSmartBotMessage('Join-Config', [
                '✅ *Join-Gruppe gesetzt*',
                '',
                `🆔 *Gruppen-ID:* ${groupId}`,
                '📥 *Funktion:* Join-Anfragen werden hier gesendet',
                '🛡️ *Berechtigung:* Trial Moderator+ können entscheiden',
                '',
                '✅ _Join-System ist jetzt aktiv!_'
            ], '⚙️ Join-Config', authorId));

        } catch (e) {
            console.error('[error] /joingroup failed:', e);
            await msg.reply('❌ Fehler beim Setzen der Join-Gruppe.');
        }
    }



    // /cmdlock <command> - lock command for normal users (Moderator+ only)
    if (command === 'cmdlock') {
        if (!isModerator && !isCoOwner && !isOwner) {
            return msg.reply(formatSmartBotMessage('Command-Lock', [
                '🚫 *Keine Berechtigung*',
                '',
                '⚠️ *Problem:* Nur Moderator+ können Commands sperren',
                '🚫 *Status:* Zugriff verweigert',
                '',
                '🛡️ _Wende dich an einen Moderator!_'
            ], '🚫 Command-Lock-System', authorId));
        }

        const targetCommand = args[0];
        if (!targetCommand) {
            return msg.reply(formatSmartBotMessage('Command-Lock', [
                '❌ *Kein Command angegeben*',
                '',
                '⚠️ *Problem:* Du musst einen Command angeben',
                '🔧 *Lösung:* Gib den Command-Namen an',
                '',
                '📝 _Beispiel: /cmdlock balance_'
            ], '📝 Command-Lock-System', authorId));
        }

        // Check if command exists
        const VALID_COMMANDS = ['balance','bal','daily','work','pay','leaderboard','coinflip','dice','slots','lotto','shop','buy','inventory','inv','sell','use','jobs','job','house','level','achievements','setrand','me','menu','ping','runtime'];
        if (!VALID_COMMANDS.includes(targetCommand)) {
            return msg.reply(formatSmartBotMessage('Command-Lock', [
                '❌ *Command nicht gefunden*',
                '',
                `🔍 *Gesuchter Command:* ${targetCommand}`,
                '⚠️ *Problem:* Dieser Command existiert nicht oder kann nicht gesperrt werden',
                '',
                '📋 _Nur Economy- und Standard-Commands können gesperrt werden!_'
            ], '❌ Command-Lock-System', authorId));
        }

        try {
            let commandLocks = {};
            if (fs.existsSync('commandLocks.json')) {
                const raw = fs.readFileSync('commandLocks.json', 'utf8');
                commandLocks = raw.trim() ? JSON.parse(raw) : {};
            }

            commandLocks[targetCommand] = {
                isLocked: true,
                lockedBy: authorId,
                lockedAt: new Date().toISOString(),
                reason: args.slice(1).join(' ') || 'Gesperrt durch Moderator'
            };

            fs.writeFileSync('commandLocks.json', JSON.stringify(commandLocks, null, 2));

            await msg.reply(formatSmartBotMessage('Command-Lock', [
                '🔒 *Command gesperrt*',
                '',
                `📝 *Command:* /${targetCommand}`,
                '🚫 *Status:* Normale Nutzer können diesen Command nicht mehr nutzen',
                '🛡️ *Ausnahme:* Trial Moderator+ haben weiterhin Zugriff',
                `📝 *Grund:* ${commandLocks[targetCommand].reason}`,
                `👤 *Von:* ${registry[authorId] ? registry[authorId].name : authorId.replace(/@.*/, '')}`,
                '',
                '🔓 _Verwende /cmdunlock um den Command wieder freizugeben!_'
            ], '🔒 Command-Lock-System', authorId));

        } catch (e) {
            console.error('[error] /cmdlock failed:', e);
            await msg.reply('❌ Fehler beim Sperren des Commands.');
        }
    }

    // /cmdunlock <command> - unlock command for all users (Moderator+ only)
    if (command === 'cmdunlock') {
        if (!isModerator && !isCoOwner && !isOwner) {
            return msg.reply(formatSmartBotMessage('Command-Unlock', [
                '🚫 *Keine Berechtigung*',
                '',
                '⚠️ *Problem:* Nur Moderator+ können Commands entsperren',
                '🚫 *Status:* Zugriff verweigert',
                '',
                '🛡️ _Wende dich an einen Moderator!_'
            ], '🚫 Command-Unlock-System', authorId));
        }

        const targetCommand = args[0];
        if (!targetCommand) {
            return msg.reply(formatSmartBotMessage('Command-Unlock', [
                '❌ *Kein Command angegeben*',
                '',
                '⚠️ *Problem:* Du musst einen Command angeben',
                '🔧 *Lösung:* Gib den Command-Namen an',
                '',
                '📝 _Beispiel: /cmdunlock balance_'
            ], '📝 Command-Unlock-System', authorId));
        }

        // Check if command exists
        const VALID_COMMANDS = ['balance','bal','daily','work','pay','leaderboard','coinflip','dice','slots','lotto','shop','buy','inventory','inv','sell','use','jobs','job','house','level','achievements','setrand','me','menu','ping','runtime'];
        if (!VALID_COMMANDS.includes(targetCommand)) {
            return msg.reply(formatSmartBotMessage('Command-Unlock', [
                '❌ *Command nicht gefunden*',
                '',
                `🔍 *Gesuchter Command:* ${targetCommand}`,
                '⚠️ *Problem:* Dieser Command existiert nicht oder kann nicht entsperrt werden',
                '',
                '📋 _Nur Economy- und Standard-Commands können entsperrt werden!_'
            ], '❌ Command-Unlock-System', authorId));
        }

        try {
            let commandLocks = {};
            if (fs.existsSync('commandLocks.json')) {
                const raw = fs.readFileSync('commandLocks.json', 'utf8');
                commandLocks = raw.trim() ? JSON.parse(raw) : {};
            }

            if (commandLocks[targetCommand]) {
                commandLocks[targetCommand].isLocked = false;
                commandLocks[targetCommand].unlockedBy = authorId;
                commandLocks[targetCommand].unlockedAt = new Date().toISOString();
            }

            fs.writeFileSync('commandLocks.json', JSON.stringify(commandLocks, null, 2));

            await msg.reply(formatSmartBotMessage('Command-Unlock', [
                '🔓 *Command entsperrt*',
                '',
                `📝 *Command:* /${targetCommand}`,
                '✅ *Status:* Alle registrierten Nutzer können den Command wieder nutzen',
                '🎉 *Zugriff:* Command ist wieder vollständig verfügbar',
                `👤 *Von:* ${registry[authorId] ? registry[authorId].name : authorId.replace(/@.*/, '')}`,
                '',
                '🤖 _Command ist wieder für alle einsatzbereit!_'
            ], '🔓 Command-Unlock-System', authorId));

        } catch (e) {
            console.error('[error] /cmdunlock failed:', e);
            await msg.reply('❌ Fehler beim Entsperren des Commands.');
        }
    }

    // /grplock - lock group for normal users (Moderator+ only)
    if (command === 'grplock') {
        if (!chat.isGroup) {
            return msg.reply('🚫 Dieser Befehl ist nur in Gruppen verfügbar.');
        }

        if (!isModerator && !isCoOwner && !isOwner) {
            return msg.reply(formatSmartBotMessage('Group-Lock', [
                '🚫 *Keine Berechtigung*',
                '',
                '⚠️ *Problem:* Nur Moderator+ können Gruppen sperren',
                '🚫 *Status:* Zugriff verweigert',
                '',
                '🛡️ _Wende dich an einen Moderator!_'
            ], '🚫 Group-Lock-System', authorId));
        }

        try {
            let groupLocks = {};
            if (fs.existsSync('groupLocks.json')) {
                const raw = fs.readFileSync('groupLocks.json', 'utf8');
                groupLocks = raw.trim() ? JSON.parse(raw) : {};
            }

            const groupId = chat.id._serialized;
            groupLocks[groupId] = {
                isLocked: true,
                lockedBy: authorId,
                lockedAt: new Date().toISOString(),
                reason: args.join(' ') || 'Gruppenwartung'
            };

            fs.writeFileSync('groupLocks.json', JSON.stringify(groupLocks, null, 2));

            await msg.reply(formatSmartBotMessage('Group-Lock', [
                '🔒 *Gruppe gesperrt*',
                '',
                '🚫 *Status:* Normale Nutzer können keine Befehle mehr nutzen',
                '🛡️ *Ausnahme:* Trial Moderator+ haben weiterhin Zugriff',
                `📝 *Grund:* ${groupLocks[groupId].reason}`,
                `👤 *Von:* ${registry[authorId] ? registry[authorId].name : authorId.replace(/@.*/, '')}`,
                '',
                '🔓 _Verwende /grpunlock um die Gruppe wieder freizugeben!_'
            ], '🔒 Group-Lock-System', authorId));

        } catch (e) {
            console.error('[error] /grplock failed:', e);
            await msg.reply('❌ Fehler beim Sperren der Gruppe.');
        }
    }

    // /grpunlock - unlock group for all users (Moderator+ only)
    if (command === 'grpunlock') {
        if (!chat.isGroup) {
            return msg.reply('🚫 Dieser Befehl ist nur in Gruppen verfügbar.');
        }

        if (!isModerator && !isCoOwner && !isOwner) {
            return msg.reply(formatSmartBotMessage('Group-Unlock', [
                '🚫 *Keine Berechtigung*',
                '',
                '⚠️ *Problem:* Nur Moderator+ können Gruppen entsperren',
                '🚫 *Status:* Zugriff verweigert',
                '',
                '🛡️ _Wende dich an einen Moderator!_'
            ], '🚫 Group-Unlock-System', authorId));
        }

        try {
            let groupLocks = {};
            if (fs.existsSync('groupLocks.json')) {
                const raw = fs.readFileSync('groupLocks.json', 'utf8');
                groupLocks = raw.trim() ? JSON.parse(raw) : {};
            }

            const groupId = chat.id._serialized;
            if (groupLocks[groupId]) {
                groupLocks[groupId].isLocked = false;
                groupLocks[groupId].unlockedBy = authorId;
                groupLocks[groupId].unlockedAt = new Date().toISOString();
            }

            fs.writeFileSync('groupLocks.json', JSON.stringify(groupLocks, null, 2));

            await msg.reply(formatSmartBotMessage('Group-Unlock', [
                '🔓 *Gruppe entsperrt*',
                '',
                '✅ *Status:* Alle registrierten Nutzer können wieder Befehle nutzen',
                '🎉 *Zugriff:* Gruppe ist wieder vollständig verfügbar',
                `👤 *Von:* ${registry[authorId] ? registry[authorId].name : authorId.replace(/@.*/, '')}`,
                '',
                '🤖 _Gruppe ist wieder für alle einsatzbereit!_'
            ], '🔓 Group-Unlock-System', authorId));

        } catch (e) {
            console.error('[error] /grpunlock failed:', e);
            await msg.reply('❌ Fehler beim Entsperren der Gruppe.');
        }
    }

    // /shutdown - disable bot for all users except trial mod+ (Owner/CoOwner only)
    if (command === 'shutdown') {
        if (!isOwner && !isCoOwner) {
            return msg.reply(formatSmartBotMessage('Shutdown', [
                '🚫 *Keine Berechtigung*',
                '',
                '⚠️ *Problem:* Nur Owner/Co-Owner können den Bot herunterfahren',
                '🚫 *Status:* Zugriff verweigert',
                '',
                '👑 _Wende dich an den Bot-Owner!_'
            ], '🚫 Shutdown-System', authorId));
        }

        try {
            let botShutdown = {};
            if (fs.existsSync('botShutdown.json')) {
                const raw = fs.readFileSync('botShutdown.json', 'utf8');
                botShutdown = raw.trim() ? JSON.parse(raw) : {};
            }

            botShutdown.isShutdown = true;
            botShutdown.shutdownBy = authorId;
            botShutdown.shutdownAt = new Date().toISOString();
            botShutdown.reason = args.join(' ') || 'Wartungsarbeiten';

            fs.writeFileSync('botShutdown.json', JSON.stringify(botShutdown, null, 2));

            await msg.reply(formatSmartBotMessage('Shutdown', [
                '🔴 *Bot heruntergefahren*',
                '',
                '🚫 *Status:* Bot ist für normale Nutzer deaktiviert',
                '🛡️ *Ausnahme:* Trial Moderator+ können weiterhin Befehle nutzen',
                `📝 *Grund:* ${botShutdown.reason}`,
                `👤 *Von:* ${registry[authorId] ? registry[authorId].name : authorId.replace(/@.*/, '')}`,
                '',
                '🔧 _Verwende /an um den Bot wieder zu aktivieren!_'
            ], '🔴 Shutdown-System', authorId));

        } catch (e) {
            console.error('[error] /shutdown failed:', e);
            await msg.reply('❌ Fehler beim Herunterfahren des Bots.');
        }
    }

    // /an - enable bot for all users (Owner/CoOwner only)
    if (command === 'an') {
        if (!isOwner && !isCoOwner) {
            return msg.reply(formatSmartBotMessage('Startup', [
                '🚫 *Keine Berechtigung*',
                '',
                '⚠️ *Problem:* Nur Owner/Co-Owner können den Bot aktivieren',
                '🚫 *Status:* Zugriff verweigert',
                '',
                '👑 _Wende dich an den Bot-Owner!_'
            ], '🚫 Startup-System', authorId));
        }

        try {
            let botShutdown = {};
            if (fs.existsSync('botShutdown.json')) {
                const raw = fs.readFileSync('botShutdown.json', 'utf8');
                botShutdown = raw.trim() ? JSON.parse(raw) : {};
            }

            botShutdown.isShutdown = false;
            botShutdown.startupBy = authorId;
            botShutdown.startupAt = new Date().toISOString();

            fs.writeFileSync('botShutdown.json', JSON.stringify(botShutdown, null, 2));

            await msg.reply(formatSmartBotMessage('Startup', [
                '🟢 *Bot aktiviert*',
                '',
                '✅ *Status:* Bot ist wieder für alle Nutzer verfügbar',
                '🎉 *Zugriff:* Alle registrierten Nutzer können Befehle nutzen',
                `👤 *Von:* ${registry[authorId] ? registry[authorId].name : authorId.replace(/@.*/, '')}`,
                '',
                '🤖 _Bot ist wieder vollständig einsatzbereit!_'
            ], '🟢 Startup-System', authorId));

        } catch (e) {
            console.error('[error] /an failed:', e);
            await msg.reply('❌ Fehler beim Aktivieren des Bots.');
        }
    }

    // /berechtigungen - show permissions for all user roles
    if (command === 'berechtigungen') {
        await msg.reply(formatSmartBotMessage('Berechtigungen', [
            '🛡️ *Berechtigungsübersicht*',
            '',
            '👤 *Nutzer (Standard):*',
            '• Economy-Befehle (/balance, /daily, /work)',
            '• Spiele (/coinflip, /dice, /slots, /lotto)',
            '• Shop & Inventar (/shop, /buy, /sell, /inventory)',
            '• Jobs (/jobs, /job take/quit)',
            '• Häuser (/house list/buy/info)',
            '• Level-System (/level, /achievements)',
            '',
            '💎 *Premium-Nutzer:*',
            '• Alle Standard-Befehle',
            '• Doppelte Daily-Belohnungen',
            '• Premium-Jobs (500-2000 Coins)',
            '• Exklusive Premium-Items',
            '• 5 Premium-Rahmen (/setrand)',
            '• Sofortige Bot-Antworten',
            '',
            '🔰 *Trial Moderator:*',
            '• Alle Premium-Befehle',
            '• TODO-System (/todo add, /todo list)',
            '• Join-Anfragen bearbeiten (/join allow/deny)',
            '• Basis-Moderationsbefehle',
            '',
            '🛡️ *Moderator:*',
            '• Alle Trial Moderator-Befehle',
            '• TODO löschen (/todo remove)',
            '• Erweiterte Moderation (/warn, /kick, /mute)',
            '• Tempban & Gruppensperren',
            '• Gruppen-Lock (/grplock, /grpunlock)',
            '',
            '🤝 *Co-Owner:*',
            '• Alle Moderator-Befehle',
            '• Premium-Status setzen (/setpremium, /removepremium)',
            '• Bot-Shutdown (/shutdown, /an)',
            '• Rahmen reparieren (/fixrands)',
            '',
            '👑 *Owner:*',
            '• Alle verfügbaren Befehle',
            '• Join-Gruppe setzen (/joingroup)',
            '• Vollständige Bot-Kontrolle',
            '• System-Administration',
            '',
            '📋 _Verwende /rank um deinen aktuellen Rang zu sehen!_'
        ], '🛡️ Berechtigungs-System', authorId));
    }

    // /rank - show user rank and permissions
    if (command === 'rank') {
        const userRank = getUserRank(isOwner, isCoOwner, isModerator, isTrialModerator, isGroupAdmin, calculateIsPremium(authorId));
        
        await msg.reply(formatSmartBotMessage('Rang', [
            '🏆 *Dein aktueller Rang*',
            '',
            `👤 *Rang:* ${userRank}`,
            `🆔 *User-ID:* ${authorId.replace(/@.*/, '')}`,
            '',
            '📋 *Verfügbare Befehle für deinen Rang:*',
            isOwner ? '👑 *Owner:* Alle Befehle verfügbar' :
            isCoOwner ? '🤝 *Co-Owner:* Fast alle Befehle verfügbar' :
            isModerator ? '🛡️ *Moderator:* Erweiterte Moderation + Economy' :
            isTrialModerator ? '🔰 *Trial Moderator:* Basis-Moderation + TODO' :
            calculateIsPremium(authorId) ? '💎 *Premium:* Alle Standard-Befehle + Premium-Features' :
            '👤 *Nutzer:* Standard Economy- und Spiel-Befehle',
            '',
            '📖 _Verwende /menu um alle verfügbaren Befehle zu sehen!_'
        ], '🏆 Rang-System', authorId));
    }

    // /todo commands - for Trial Moderator and above
    if (command === 'todo') {
        const sub = args[0] ? args[0].toLowerCase() : null;
        
        if (sub === 'add') {
            if (!isTrialModerator && !isModerator && !isCoOwner && !isOwner) {
                return msg.reply(formatSmartBotMessage('TODO', [
                    '🚫 *Keine Berechtigung*',
                    '',
                    '⚠️ *Problem:* Nur Trial Moderator oder höher können TODOs hinzufügen',
                    '🚫 *Status:* Zugriff verweigert',
                    '',
                    '🛡️ _Wende dich an einen Moderator!_'
                ], '📝 TODO-System', authorId));
            }
            
            const todoText = args.slice(1).join(' ');
            if (!todoText) {
                return msg.reply(formatSmartBotMessage('TODO', [
                    '❌ *Keine TODO-Nachricht*',
                    '',
                    '⚠️ *Problem:* Du musst eine TODO-Nachricht angeben',
                    '🔧 *Lösung:* Gib eine Nachricht nach /todo add an',
                    '',
                    '📝 _Beispiel: /todo add Server neustarten_'
                ], '📝 TODO-System', authorId));
            }
            
            try {
                let todos = [];
                if (fs.existsSync('todos.json')) {
                    const raw = fs.readFileSync('todos.json', 'utf8');
                    const parsed = raw.trim() ? JSON.parse(raw) : [];
                    // Ensure todos is always an array
                    todos = Array.isArray(parsed) ? parsed : [];
                }
                
                const newTodo = {
                    id: Math.floor(1000 + Math.random() * 9000), // 4-digit ID
                    text: todoText,
                    author: authorId,
                    authorName: registry[authorId] ? registry[authorId].name : authorId.replace(/@.*/, ''),
                    createdAt: new Date().toISOString(),
                    completed: false
                };
                
                todos.push(newTodo);
                fs.writeFileSync('todos.json', JSON.stringify(todos, null, 2));
                
                await msg.reply(formatSmartBotMessage('TODO', [
                    '✅ *TODO hinzugefügt*',
                    '',
                    `📝 *TODO:* ${todoText}`,
                    `🆔 *ID:* ${newTodo.id}`,
                    `👤 *Erstellt von:* ${newTodo.authorName}`,
                    '',
                    '📋 _Verwende /todo list um alle TODOs zu sehen!_'
                ], '📝 TODO-System', authorId));
                
            } catch (e) {
                console.error('[error] /todo add failed:', e);
                await msg.reply(formatSmartBotMessage('TODO', [
                    '❌ *TODO-Erstellung fehlgeschlagen*',
                    '',
                    '⚠️ *Problem:* Systemfehler beim Hinzufügen',
                    '❌ *Status:* TODO nicht gespeichert',
                    '',
                    '🔧 _Versuche es später erneut!_'
                ], '❌ System-Fehler', authorId));
            }
            
        } else if (sub === 'list') {
            if (!isTrialModerator && !isModerator && !isCoOwner && !isOwner) {
                return msg.reply(formatSmartBotMessage('TODO', [
                    '🚫 *Keine Berechtigung*',
                    '',
                    '⚠️ *Problem:* Nur Trial Moderator oder höher können TODOs einsehen',
                    '🚫 *Status:* Zugriff verweigert',
                    '',
                    '🛡️ _Wende dich an einen Moderator!_'
                ], '📝 TODO-System', authorId));
            }
            
            try {
                let todos = [];
                if (fs.existsSync('todos.json')) {
                    const raw = fs.readFileSync('todos.json', 'utf8');
                    const parsed = raw.trim() ? JSON.parse(raw) : [];
                    // Ensure todos is always an array
                    todos = Array.isArray(parsed) ? parsed : [];
                }
                
                const activeTodos = todos.filter(t => !t.completed);
                
                if (activeTodos.length === 0) {
                    return msg.reply(formatSmartBotMessage('TODO', [
                        '📋 *TODO-Liste leer*',
                        '',
                        '✅ *Status:* Keine offenen TODOs',
                        '🎉 *Ergebnis:* Alle Aufgaben erledigt!',
                        '',
                        '📝 _Verwende /todo add um neue TODOs hinzuzufügen!_'
                    ], '📝 TODO-System', authorId));
                }
                
                const lines = ['📋 *Aktive TODOs*', ''];
                activeTodos.forEach((todo, index) => {
                    const date = new Date(todo.createdAt).toLocaleDateString('de-DE');
                    lines.push(`${index + 1}. *ID ${todo.id}*`);
                    lines.push(`   📝 ${todo.text}`);
                    lines.push(`   👤 Von: ${todo.authorName} (${date})`);
                    lines.push('');
                });
                
                lines.push('🔧 _Verwende /todo remove <ID> um TODOs zu löschen!_');
                
                await msg.reply(formatSmartBotMessage('TODO', lines, '📝 TODO-System', authorId));
                
            } catch (e) {
                console.error('[error] /todo list failed:', e);
                await msg.reply(formatSmartBotMessage('TODO', [
                    '❌ *TODO-Liste laden fehlgeschlagen*',
                    '',
                    '⚠️ *Problem:* Systemfehler beim Laden der TODOs',
                    '❌ *Status:* Liste nicht verfügbar',
                    '',
                    '🔧 _Versuche es später erneut!_'
                ], '❌ System-Fehler', authorId));
            }
            
        } else if (sub === 'remove') {
            if (!isModerator && !isCoOwner && !isOwner) {
                return msg.reply(formatSmartBotMessage('TODO', [
                    '🚫 *Keine Berechtigung*',
                    '',
                    '⚠️ *Problem:* Nur Moderator oder höher können TODOs löschen',
                    '🚫 *Status:* Zugriff verweigert',
                    '',
                    '🛡️ _Wende dich an einen Moderator!_'
                ], '📝 TODO-System', authorId));
            }
            
            const todoId = args[1];
            if (!todoId) {
                return msg.reply(formatSmartBotMessage('TODO', [
                    '❌ *Keine TODO-ID angegeben*',
                    '',
                    '⚠️ *Problem:* Du musst eine TODO-ID angeben',
                    '🔧 *Lösung:* Gib die ID der TODO an',
                    '',
                    '📝 _Beispiel: /todo remove 1234567890_'
                ], '📝 TODO-System', authorId));
            }
            
            try {
                let todos = [];
                if (fs.existsSync('todos.json')) {
                    const raw = fs.readFileSync('todos.json', 'utf8');
                    const parsed = raw.trim() ? JSON.parse(raw) : [];
                    // Ensure todos is always an array
                    todos = Array.isArray(parsed) ? parsed : [];
                }
                
                const todoIndex = todos.findIndex(t => t.id == todoId);
                if (todoIndex === -1) {
                    return msg.reply(formatSmartBotMessage('TODO', [
                        '❌ *TODO nicht gefunden*',
                        '',
                        `🔍 *Gesuchte ID:* ${todoId}`,
                        '⚠️ *Problem:* TODO mit dieser ID existiert nicht',
                        '',
                        '📋 _Verwende /todo list um alle TODOs zu sehen!_'
                    ], '📝 TODO-System', authorId));
                }
                
                const removedTodo = todos[todoIndex];
                todos.splice(todoIndex, 1);
                fs.writeFileSync('todos.json', JSON.stringify(todos, null, 2));
                
                await msg.reply(formatSmartBotMessage('TODO', [
                    '✅ *TODO gelöscht*',
                    '',
                    `🆔 *ID:* ${removedTodo.id}`,
                    `📝 *TODO:* ${removedTodo.text}`,
                    `👤 *Erstellt von:* ${removedTodo.authorName}`,
                    '',
                    '🗑️ _TODO erfolgreich entfernt!_'
                ], '📝 TODO-System', authorId));
                
            } catch (e) {
                console.error('[error] /todo remove failed:', e);
                await msg.reply(formatSmartBotMessage('TODO', [
                    '❌ *TODO-Löschung fehlgeschlagen*',
                    '',
                    '⚠️ *Problem:* Systemfehler beim Löschen',
                    '❌ *Status:* TODO nicht gelöscht',
                    '',
                    '🔧 _Versuche es später erneut!_'
                ], '❌ System-Fehler', authorId));
            }
            
        } else {
            return msg.reply(formatSmartBotMessage('TODO', [
                '❌ *Unbekannter TODO-Befehl*',
                '',
                '📋 *Verfügbare Befehle:*',
                ' 📝 /todo add <nachricht> - TODO hinzufügen (Trial Mod+)',
                ' 📋 /todo list - Alle TODOs anzeigen (Trial Mod+)',
                ' 🗑️ /todo remove <id> - TODO löschen (Moderator+)',
                '',
                '🛡️ _Verschiedene Berechtigungen je nach Rang!_'
            ], '📝 TODO-System', authorId));
        }
    }

    // /fixrands - fix all premium frames and remove invalid ones (Owner/CoOwner only)
    if (command === 'fixrands') {
        if (!isOwner && !isCoOwner) return msg.reply(formatSmartBotMessage('System', [
            '🚫 *Keine Berechtigung*',
            '',
            '⚠️ *Problem:* Nur Owner/Co-Owner können Rahmen reparieren',
            '🚫 *Status:* Zugriff verweigert',
            '',
            '👑 _Wende dich an den Bot-Owner!_'
        ], '🔧 Rahmen-System', authorId));

        try {
            // Get all users from leaderboard (top 1000 users by balance)
            let fixedCount = 0;
            let removedCount = 0;
            
            const allUsers = econ.leaderboard(1000); // Get top 1000 users
            
            for (const userRow of allUsers) {
                const userId = userRow.id;
                const userFrame = econ.getPremiumFrame(userId);
                
                // Check if frame is invalid (not 1-5)
                if (userFrame && (userFrame < 1 || userFrame > 5)) {
                    // Remove invalid frame - reset to default frame 1
                    econ.setPremiumFrame(userId, 1);
                    removedCount++;
                } else if (userFrame >= 1 && userFrame <= 5) {
                    // Frame is valid, count as fixed
                    fixedCount++;
                }
            }

            await msg.reply(formatSmartBotMessage('System', [
                '✅ *Rahmen-Reparatur abgeschlossen*',
                '',
                `🔧 *Überprüfte Benutzer:* ${allUsers.length}`,
                `✅ *Gültige Rahmen:* ${fixedCount}`,
                `❌ *Reparierte ungültige Rahmen:* ${removedCount}`,
                '✅ *Status:* Alle Rahmen sind jetzt gültig (1-5)',
                '',
                '💎 _Benutzer mit reparierten Rahmen können neue wählen mit /setrand!_'
            ], '🔧 Rahmen-System', authorId));

        } catch (e) {
            console.error('[error] /fixrands failed:', e);
            await msg.reply(formatSmartBotMessage('System', [
                '❌ *Rahmen-Reparatur fehlgeschlagen*',
                '',
                '⚠️ *Problem:* Systemfehler bei der Rahmen-Reparatur',
                '❌ *Status:* Reparatur nicht möglich',
                '',
                '🔧 _Versuche es später erneut!_'
            ], '❌ System-Fehler', authorId));
        }
    }

    // /setpremium @user - set premium status (Owner/CoOwner only)
    if (command === 'setpremium') {
        if (!isOwner && !isCoOwner) return msg.reply(formatSmartBotMessage('Premium', [
            '🚫 *Keine Berechtigung*',
            '',
            '⚠️ *Problem:* Nur Owner/Co-Owner können Premium-Status setzen',
            '🚫 *Status:* Zugriff verweigert',
            '',
            '👑 _Wende dich an den Bot-Owner!_'
        ], '💎 Premium-System', authorId));
        
        if (!msg.mentionedIds || msg.mentionedIds.length === 0) return msg.reply(formatSmartBotMessage('Premium', [
            '❌ *Keine Person markiert*',
            '',
            '⚠️ *Problem:* Du musst eine Person markieren',
            '🔧 *Lösung:* Markiere die Person für Premium-Status',
            '',
            '📝 _Beispiel: /setpremium @user_'
        ], '💎 Premium-System', authorId));
        
        let target = msg.mentionedIds[0];
        try {
            if (typeof target === 'string') {
                if (/^\d+$/.test(target)) target = target + '@c.us';
                if (target.includes('@lid')) {
                    const resolved = await resolveLidToCjid(target).catch(() => null);
                    if (resolved) target = resolved;
                }
            } else {
                target = normalizeId(target) || target;
            }
            
            // Set premium status in economy system
            econ.setPremium(target, true);
            
            try {
                const r = await resolveMention(target);
                await msg.reply(formatPremiumBotMessage('Activation', [
                    '✅ *Premium-Status aktiviert*',
                    '',
                    `👤 *Nutzer:* @${r.name}`,
                    '💎 *Status:* Premium-Mitglied',
                    '✨ *Vorteile:* Sofortige Bot-Antworten, doppelte Daily-Belohnungen, Premium-Jobs & Items',
                    '🎁 *Bonus:* Zugang zu 5 exklusiven Premium-Rahmen (/setrand)',
                    '',
                    '💎 _Premium-Status erfolgreich aktiviert!_'
                ], '💎 Diamond Premium by AegisBot', 2), { mentions: r.contact ? [r.contact] : [] });
            } catch (e2) {
                const fallback = registry[target] && registry[target].name ? registry[target].name : target.replace(/@.*/, '');
                await msg.reply(formatPremiumBotMessage('Activation', [
                    '✅ *Premium-Status aktiviert*',
                    '',
                    `👤 *Nutzer:* ${fallback}`,
                    '💎 *Status:* Premium-Mitglied',
                    '✨ *Vorteile:* Sofortige Bot-Antworten, doppelte Daily-Belohnungen, Premium-Jobs & Items',
                    '🎁 *Bonus:* Zugang zu 5 exklusiven Premium-Rahmen (/setrand)',
                    '',
                    '💎 _Premium-Status erfolgreich aktiviert!_'
                ], '💎 Diamond Premium by AegisBot', 2));
            }
        } catch (e) {
            console.error('[error] /setpremium failed:', e);
            msg.reply(formatSmartBotMessage('Premium', [
                '? *Premium-Aktivierung fehlgeschlagen*',
                '',
                '⚠️ *Problem:* Premium-Status konnte nicht gesetzt werden',
                '❌ *Status:* Systemfehler',
                '',
                '🔧 _Versuche es später erneut!_'
            ], '💎 Premium-Fehler', authorId));
        }
    }

    // /removepremium @user - remove premium status (Owner/CoOwner only)
    if (command === 'removepremium') {
        if (!isOwner && !isCoOwner) return msg.reply(formatSmartBotMessage('Premium', [
            '🚫 *Keine Berechtigung*',
            '',
            '⚠️ *Problem:* Nur Owner/Co-Owner können Premium-Status entfernen',
            '🚫 *Status:* Zugriff verweigert',
            '',
            '👑 _Wende dich an den Bot-Owner!_'
        ], '💎 Premium-System', authorId));
        
        if (!msg.mentionedIds || msg.mentionedIds.length === 0) return msg.reply(formatSmartBotMessage('Premium', [
            '❌ *Keine Person markiert*',
            '',
            '⚠️ *Problem:* Du musst eine Person markieren',
            '🔧 *Lösung:* Markiere die Person zum Entfernen des Premium-Status',
            '',
            '📝 _Beispiel: /removepremium @user_'
        ], '💎 Premium-System', authorId));
        
        let target = msg.mentionedIds[0];
        try {
            if (typeof target === 'string') {
                if (/^\d+$/.test(target)) target = target + '@c.us';
                if (target.includes('@lid')) {
                    const resolved = await resolveLidToCjid(target).catch(() => null);
                    if (resolved) target = resolved;
                }
            } else {
                target = normalizeId(target) || target;
            }
            
            // Remove premium status in economy system
            econ.setPremium(target, false);
            
            try {
                const r = await resolveMention(target);
                await msg.reply(formatSmartBotMessage('Premium', [
                    '? *Premium-Status entfernt*',
                    '',
                    `👤 *Nutzer:* @${r.name}`,
                    '👤 *Status:* Standard-Mitglied',
                    '🔄 *Änderung:* Premium-Vorteile entfernt',
                    '',
                    '❌ _Premium-Status erfolgreich entfernt!_'
                ], '💎 Premium-System', authorId), { mentions: r.contact ? [r.contact] : [] });
            } catch (e2) {
                const fallback = registry[target] && registry[target].name ? registry[target].name : target.replace(/@.*/, '');
                await msg.reply(formatSmartBotMessage('Premium', [
                    '? *Premium-Status entfernt*',
                    '',
                    `👤 *Nutzer:* ${fallback}`,
                    '👤 *Status:* Standard-Mitglied',
                    '🔄 *Änderung:* Premium-Vorteile entfernt',
                    '',
                    '❌ _Premium-Status erfolgreich entfernt!_'
                ], '💎 Premium-System', authorId));
            }
        } catch (e) {
            console.error('[error] /removepremium failed:', e);
            msg.reply(formatSmartBotMessage('Premium', [
                '? *Premium-Entfernung fehlgeschlagen*',
                '',
                '⚠️ *Problem:* Premium-Status konnte nicht entfernt werden',
                '❌ *Status:* Systemfehler',
                '',
                '🔧 _Versuche es später erneut!_'
            ], '? Premium-Fehler', authorId));
        }
    }

    if (command === 'fixrands') {
        if (!isOwner && !isCoOwner) return msg.reply(formatSmartBotMessage('System', [
            '🚫 *Keine Berechtigung*',
            '',
            '⚠️ *Problem:* Nur Owner/Co-Owner können Rahmen reparieren',
            '🚫 *Status:* Zugriff verweigert',
            '',
            '👑 _Wende dich an den Bot-Owner!_'
        ], '🔧 Rahmen-System', authorId));

        try {
            // Get all users from leaderboard (top 1000 users by balance)
            let fixedCount = 0;
            let removedCount = 0;
            
            const allUsers = econ.leaderboard(1000); // Get top 1000 users
            
            for (const userRow of allUsers) {
                const userId = userRow.id;
                const userFrame = econ.getPremiumFrame(userId);
                
                // Check if frame is invalid (not 1-5)
                if (userFrame && (userFrame < 1 || userFrame > 5)) {
                    // Remove invalid frame - reset to default frame 1
                    econ.setPremiumFrame(userId, 1);
                    removedCount++;
                } else if (userFrame >= 1 && userFrame <= 5) {
                    // Frame is valid, count as fixed
                    fixedCount++;
                }
            }

            await msg.reply(formatSmartBotMessage('System', [
                '✅ *Rahmen-Reparatur abgeschlossen*',
                '',
                `🔧 *Überprüfte Benutzer:* ${allUsers.length}`,
                `✅ *Gültige Rahmen:* ${fixedCount}`,
                `❌ *Reparierte ungültige Rahmen:* ${removedCount}`,
                '✅ *Status:* Alle Rahmen sind jetzt gültig (1-5)',
                '',
                '� _Bmenutzer mit reparierten Rahmen können neue wählen mit /setrand!_'
            ], '🔧 Rahmen-System', authorId));

        } catch (e) {
            console.error('[error] /fixrands failed:', e);
            await msg.reply(formatSmartBotMessage('System', [
                '❌ *Rahmen-Reparatur fehlgeschlagen*',
                '',
                '⚠️ *Problem:* Systemfehler bei der Rahmen-Reparatur',
                '❌ *Status:* Reparatur nicht möglich',
                '',
                '🔧 _Versuche es später erneut!_'
            ], '❌ System-Fehler', authorId));
        }
    }

    if (command === "mute") {
        if (!isGroupAdmin) return msg.reply(formatSmartBotMessage('Moderation', [
            '🚫 *Keine Berechtigung*',
            '',
            '⚠️ *Problem:* Nur Gruppenadmins können Nutzer stummschalten',
            '🚫 *Status:* Zugriff verweigert',
            '',
            '🛡️ _Wende dich an einen Gruppenadmin!_'
        ], '🛡️ Moderation-System'));
        if (!msg.mentionedIds || msg.mentionedIds.length === 0) return msg.reply(formatSmartBotMessage('Moderation', [
            '❌ *Keine Person markiert*',
            '',
            '⚠️ *Problem:* Du musst eine Person markieren',
            '🔧 *Lösung:* Markiere die Person zum Stummschalten',
            '',
            '📝 _Beispiel: /mute @user 60_'
        ], '🔇 Mute-System'));
        const targetMute = msg.mentionedIds[0];
        const numToken = args.find(a => /^\d+$/.test(a));
        const seconds = parseInt(numToken || args[1] || args[0]);
        if (!seconds || isNaN(seconds) || seconds <= 0) return msg.reply(formatSmartBotMessage('Moderation', [
            '❌ *Ungültige Dauer*',
            '',
            '⚠️ *Problem:* Keine gültige Zeitangabe',
            '🔧 *Lösung:* Gib die Dauer in Sekunden an',
            '',
            '📝 _Beispiel: /mute @user 60_'
        ], '🔇 Mute-System'));
        const unmuteAt = Date.now() + seconds * 1000;
        const unmuteDate = new Date(unmuteAt).toLocaleString('de-DE');
        mutes[groupId] = mutes[groupId] || [];
        // accept also if target is provided as @lid – resolve to c.us for storage if possible
        let storeUser = targetMute;
        if (typeof storeUser === 'string' && storeUser.includes('@lid')) {
            const resolved = await resolveLidToCjid(storeUser);
            if (resolved) storeUser = resolved;
        }
        if (!mutes[groupId].some(e => e.userId === storeUser || (e.userId && e.userId.replace(/[^0-9]/g,'') === (storeUser.replace(/[^0-9]/g,''))))) {
            mutes[groupId].push({ userId: storeUser, unmuteAt });
            saveMutes();
            scheduleUnmute(groupId, storeUser, unmuteAt);
            try {
                const r = await resolveMention(targetMute);
                await msg.reply(formatSmartBotMessage('Moderation', [
                    '🔇 *Nutzer stummgeschaltet*',
                    '',
                    `👤 *Nutzer:* @${r.name}`,
                    `⏰ *Dauer:* ${seconds} Sekunden`,
                    `🔓 *Entsperrung:* ${unmuteDate}`,
                    '🔇 *Status:* Nachrichten werden gelöscht',
                    '',
                    '⏰ _Stummschaltung wird automatisch aufgehoben!_'
                ], '🔇 Mute-System'), { mentions: r.contact ? [r.contact] : [] });
            } catch (e) {
                const fallback = registry[targetMute] && registry[targetMute].name ? registry[targetMute].name : targetMute.replace(/@.*/, '');
                await msg.reply(formatSmartBotMessage('Moderation', [
                    '🔇 *Nutzer stummgeschaltet*',
                    '',
                    `👤 *Nutzer:* ${fallback}`,
                    `⏰ *Dauer:* ${seconds} Sekunden`,
                    `🔓 *Entsperrung:* ${unmuteDate}`,
                    '🔇 *Status:* Nachrichten werden gelöscht',
                    '',
                    '? _Steummschaltung wird automatisch aufgehoben!_'
                ], '🔇 Mute-System'));
            }
        } else {
            msg.reply(formatSmartBotMessage('Moderation', [
                'ℹ️ *Bereits stummgeschaltet*',
                '',
                'ℹ️ *Status:* Diese Person ist bereits stummgeschaltet',
                'ℹ️ *Info:* Keine weitere Aktion n–tig',
                '',
                '⏰ _Warte auf automatische Entsperrung!_'
            ], '🔇 Mute-System'));
        }
    }

    // /unmute @user 
    if (command === "unmute") {
        if (!isGroupAdmin) return msg.reply(formatSmartBotMessage('Moderation', [
            '🚫 *Keine Berechtigung*',
            '',
            '⚠️ *Problem:* Nur Gruppenadmins können Stummschaltungen aufheben',
            '🚫 *Status:* Zugriff verweigert',
            '',
            '🛡️ _Wende dich an einen Gruppenadmin!_'
        ], '🛡️ Moderation-System'));
        if (!msg.mentionedIds || msg.mentionedIds.length === 0) return msg.reply(formatSmartBotMessage('Moderation', [
            '❌ *Keine Person markiert*',
            '',
            '⚠️ *Problem:* Du musst eine Person markieren',
            '🔧 *Lösung:* Markiere die Person zum Entstummen',
            '',
            '📝 _Beispiel: /unmute @user_'
        ], '🔊 Unmute-System'));
        const targetUnmute = msg.mentionedIds[0];
        // try to normalize id
        let norm = targetUnmute;
        if (typeof norm === 'string' && norm.includes('@lid')) {
            const resolved = await resolveLidToCjid(norm);
            if (resolved) norm = resolved;
        }
        if (mutes[groupId] && mutes[groupId].some(e => e.userId === norm || (e.userId && e.userId.replace(/[^0-9]/g,'') === (norm.replace(/[^0-9]/g,''))))) {
            mutes[groupId] = mutes[groupId].filter(e => !(e.userId === norm || (e.userId && e.userId.replace(/[^0-9]/g,'') === (norm.replace(/[^0-9]/g,'')))));
            if (mutes[groupId].length === 0) delete mutes[groupId];
            saveMutes();
            const key = `${groupId}|${norm}`;
            if (muteTimers[key]) { clearTimeout(muteTimers[key]); delete muteTimers[key]; }
            try {
                const r = await resolveMention(targetUnmute);
                await msg.reply(formatSmartBotMessage('Moderation', [
                    'ℹ️ *Stummschaltung aufgehoben*',
                    '',
                    `👤 *Nutzer:* @${r.name}`,
                    'ℹ️ *Status:* Kann wieder schreiben',
                    'ℹ️ *Aktion:* Mute erfolgreich entfernt',
                    '',
                    '✅ _Nutzer kann wieder normal teilnehmen!_'
                ], '🔊 Unmute-System'), { mentions: r.contact ? [r.contact] : [] });
            } catch (e) {
                const fallback = registry[targetUnmute] && registry[targetUnmute].name ? registry[targetUnmute].name : targetUnmute.replace(/@.*/, '');
                await msg.reply(formatSmartBotMessage('Moderation', [
                    'ℹ️ *Stummschaltung aufgehoben*',
                    '',
                    `👤 *Nutzer:* ${fallback}`,
                    'ℹ️ *Status:* Kann wieder schreiben',
                    'ℹ️ *Aktion:* Mute erfolgreich entfernt',
                    '',
                    '✅ _Nutzer kann wieder normal teilnehmen!_'
                ], '🔊 Unmute-System'));
            }
        } else {
            msg.reply(formatSmartBotMessage('Moderation', [
                '? *Nicht stummgeschaltet*',
                '',
                'ℹ️ *Status:* Diese Person ist nicht stummgeschaltet',
                'ℹ️ *Info:* Keine Aktion erforderlich',
                '',
                '? _Nutzer kann bereits normal schreiben!_'
            ], '🔊 Unmute-System'));
        }
    }
    // /demote @user - entfernt Adminrechte von der markierten Person (nur Gruppenadmins)
    if (command === "demote") {
        if (!isGroupAdmin) return msg.reply(formatSmartBotMessage('Moderation', [
            '🚫 *Keine Berechtigung*',
            '',
            '⚠️ *Problem:* Nur Gruppenadmins können andere degradieren',
            '🚫 *Status:* Zugriff verweigert',
            '',
            '🛡️ _Wende dich an einen Gruppenadmin!_'
        ], '🛡️ Moderation-System'));
        if (!msg.mentionedIds || msg.mentionedIds.length === 0) return msg.reply(formatSmartBotMessage('Moderation', [
            '❌ *Keine Person markiert*',
            '',
            '⚠️ *Problem:* Du musst eine Person markieren',
            '🔧 *Lösung:* Markiere die Person zum Degradieren',
            '',
            '📝 _Beispiel: /demote @user_'
        ], 'ℹ️? Demote-System'));
        const targetDemote = msg.mentionedIds[0];
        try {
            const res = await chat.demoteParticipants([targetDemote]);
            if ((res && res.status === 200) || res === true) {
                try {
                    const r = await resolveMention(targetDemote);
                    await msg.reply(formatSmartBotMessage('Moderation', [
                        '? *Nutzer degradiert*',
                        '',
                        `👤 *Nutzer:* @${r.name}`,
                        '👑 *Neue Rolle:* Normales Mitglied',
                        'ℹ️ *Status:* Admin-Rechte entfernt',
                        '',
                        'ℹ️ _Nutzer hat keine Admin-Rechte mehr!_'
                    ], 'ℹ️? Demote-System'), { mentions: r.contact ? [r.contact] : [] });
                } catch (e) {
                    await msg.reply(formatSmartBotMessage('Moderation', [
                        '? *Nutzer degradiert*',
                        '',
                        `👤 *Nutzer:* <@${targetDemote}>`,
                        '👑 *Neue Rolle:* Normales Mitglied',
                        'ℹ️ *Status:* Admin-Rechte entfernt',
                        '',
                        'ℹ️ _Nutzer hat keine Admin-Rechte mehr!_'
                    ], 'ℹ️? Demote-System'));
                }
            } else {
                msg.reply(formatSmartBotMessage('Moderation', [
                    '? *Degradierung fehlgeschlagen*',
                    '',
                    '⚠️ *Problem:* Nutzer konnte nicht degradiert werden',
                    `📋 *Antwort:* ${JSON.stringify(res)}`,
                    '',
                    '🔧 _Überprüfe die Bot-Berechtigungen!_'
                ], '? Demote-Fehler'));
            }
        } catch (err) {
            console.error('[error] /demote failed:', err);
            msg.reply(formatSmartBotMessage('Moderation', [
                '? *Degradierung fehlgeschlagen*',
                '',
                '⚠️ *Problem:* Nutzer konnte nicht degradiert werden',
                '⚠️ *Mögliche Ursachen:*',
                ' ? Bot ist kein Admin',
                ' ? Nutzer ist kein Admin',
                ' ? Technischer Fehler',
                '',
                '🔧 _Überprüfe die Bot-Berechtigungen!_'
            ], '? Demote-Fehler'));
        }
    }

    // /lock - schlie–t die Gruppe, sodass nur Admins schreiben d–rfen (nur Gruppenadmins)
    if (command === "lock") {
        if (!isGroupAdmin) return msg.reply(formatSmartBotMessage('Moderation', [
            '🚫 *Keine Berechtigung*',
            '',
            '⚠️ *Problem:* Nur Gruppenadmins können die Gruppe sperren',
            '🚫 *Status:* Zugriff verweigert',
            '',
            '🛡️ _Wende dich an einen Gruppenadmin!_'
        ], '🛡️ Moderation-System'));
        try {
            const success = await chat.setMessagesAdminsOnly(true);
            if (success) {
                msg.reply(formatSmartBotMessage('Moderation', [
                    'ℹ️ *Gruppe gesperrt*',
                    '',
                    'ℹ️ *Status:* Nur Admins können schreiben',
                    'ℹ️ *Berechtigung:* Normale Mitglieder stummgeschaltet',
                    'ℹ️? *Schutz:* Gruppe ist jetzt gesch–tzt',
                    '',
                    'ℹ️ _Verwende /unlock zum Entsperren!_'
                ], 'ℹ️? Lock-System'));
            } else {
                msg.reply(formatSmartBotMessage('Moderation', [
                    '? *Sperrung fehlgeschlagen*',
                    '',
                    '⚠️ *Problem:* Gruppe konnte nicht gesperrt werden',
                    'ℹ️ *Status:* Aktion nicht erfolgreich',
                    '',
                    '🔧 _Überprüfe die Bot-Berechtigungen!_'
                ], '? Lock-Fehler'));
            }
        } catch (err) {
            console.error('[error] /lock failed:', err);
            msg.reply(formatSmartBotMessage('Moderation', [
                '? *Sperrung fehlgeschlagen*',
                '',
                '⚠️ *Problem:* Gruppe konnte nicht gesperrt werden',
                '⚠️ *Mögliche Ursachen:*',
                ' ? Bot ist kein Admin',
                ' ? Keine Berechtigung für Gruppeneinstellungen',
                ' ? Technischer Fehler',
                '',
                '🔧 _Überprüfe die Bot-Berechtigungen!_'
            ], '? Lock-Fehler'));
        }
    }

    // /unlock - Öffnet die Gruppe, sodass alle schreiben dürfen (nur Gruppenadmins)
    if (command === "unlock") {
        if (!isGroupAdmin) return msg.reply(formatSmartBotMessage('Moderation', [
            '🛑 *Keine Berechtigung*',
            '',
            '⚠️ *Problem:* Nur Gruppenadmins können die Gruppe entsperren',
            '❗*Status:* Zugriff verweigert',
            '',
            'ℹ️ Wende dich an einen Gruppenadmin!'
        ], '🛡️ Moderation-System'));
        try {
            const success = await chat.setMessagesAdminsOnly(false);
            if (success) {
                msg.reply(formatSmartBotMessage('Moderation', [
                    '✅ *Gruppe entsperrt*',
                    '',
                    '❗*Status:* Alle können wieder schreiben',
                    '✅ *Berechtigung:* Normale Mitglieder entsperrt',
                    '✅ *Freigabe:* Gruppe ist wieder offen',
                    '',
                    '✅ Alle Mitglieder können wieder teilnehmen!'
                ], '🛡️ Unlock-System'));
            } else {
                msg.reply(formatSmartBotMessage('Moderation', [
                    ' ⚠️ *Entsperrung fehlgeschlagen*',
                    '',
                    '⚠️ *Problem:* Gruppe konnte nicht entsperrt werden',
                    '❗*Status:* Aktion nicht erfolgreich',
                    '',
                    'ℹ️ Überprüfe die Bot-Berechtigungen!'
                ], '❌ Unlock-Fehler'));
            }
        } catch (err) {
            console.error('[error] /unlock failed:', err);
            msg.reply(formatSmartBotMessage('Moderation', [
                '⚠️ *Entsperrung fehlgeschlagen*',
                '',
                '⚠️ *Problem:* Gruppe konnte nicht entsperrt werden',
                'ℹ️ *Mögliche Ursachen:*',
                '❌ Bot ist kein Admin',
                '❌ Keine Berechtigung für Gruppeneinstellungen',
                '❌ Technischer Fehler',
                '',
                'ℹ️ Überprüfe die Bot-Berechtigungen!'
            ], '❌ Unlock-Fehler'));
        }
    }

    // Remove AFK status when user sends a message (must be after all command checks)
    if (chat.isGroup && afkUsers[authorId] && !isCommand) {
        const afkInfo = afkUsers[authorId];
        const timeAway = Math.floor((Date.now() - afkInfo.since) / 1000 / 60); // minutes
        
        delete afkUsers[authorId];
        saveAfkUsers();
        
        try {
            const contact = await client.getContactById(authorId);
            await msg.reply(`👋 Willkommen zurück, @${contact.pushname || contact.number || authorId.replace(/@.*/, '')}! Du warst ${timeAway} Minuten AFK.`, { mentions: [contact] });
        } catch (e) {
            const name = registry[authorId] ? registry[authorId].name : authorId.replace(/@.*/, '');
            await msg.reply(`👋 Willkommen zurück, ${name}! Du warst ${timeAway} Minuten AFK.`);
        }
    }
});

console.log("[Bot] client.initialize wird aufgerufen...");
client.initialize();
console.log("[Bot] client.initialize() wurde aufgerufen...");
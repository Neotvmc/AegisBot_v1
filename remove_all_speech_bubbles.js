const fs = require('fs');

let content = fs.readFileSync('index.js', 'utf8');

// Replace ALL remaining speech bubble emojis with appropriate contextual emojis
content = content.replace(/💭\? _Nachricht wurde entfernt!_/g, '✅ _Nachricht wurde entfernt!_');
content = content.replace(/💭\? Promote-System/g, '⬆️ Promote-System');
content = content.replace(/💭 \*\*Neue Rolle:\*\*/g, '👑 **Neue Rolle:**');
content = content.replace(/💭 \*\*Status:\*\* Beförderung erfolgreich/g, '✅ **Status:** Beförderung erfolgreich');
content = content.replace(/💭 _Nutzer hat jetzt Admin-Rechte in der Gruppe!_/g, '👑 _Nutzer hat jetzt Admin-Rechte in der Gruppe!_');
content = content.replace(/💭 \*\*Antwort:\*\*/g, '📋 **Antwort:**');
content = content.replace(/💭 \*\*Bereits gebannt\*\*/g, '⚠️ **Bereits gebannt**');
content = content.replace(/💭 \*\*Status:\*\* Diese Person ist bereits temporär gebannt/g, '⚠️ **Status:** Diese Person ist bereits temporär gebannt');
content = content.replace(/💭 _Warte auf automatische Entsperrung!_/g, '⏰ _Warte auf automatische Entsperrung!_');
content = content.replace(/💭 Keine Berechtigung\./g, '🚫 Keine Berechtigung.');
content = content.replace(/💭 Bitte markiere eine Person/g, '👤 Bitte markiere eine Person');
content = content.replace(/💭 Bitte gib eine gültige Dauer/g, '⏰ Bitte gib eine gültige Dauer');
content = content.replace(/💭 Hinweis: Diese Person ist bereits temporär vom Bot gesperrt\./g, '⚠️ Hinweis: Diese Person ist bereits temporär vom Bot gesperrt.');
content = content.replace(/💭 \${fallback} wurde ein Bot-Warn hinzugefügt/g, '⚠️ ${fallback} wurde ein Bot-Warn hinzugefügt');
content = content.replace(/💭 _Wende dich an den Bot-Owner!_/g, '👑 _Wende dich an den Bot-Owner!_');
content = content.replace(/💭 Premium-System/g, '💎 Premium-System');
content = content.replace(/💭 \*\*Status:\*\* Premium-Mitglied/g, '💎 **Status:** Premium-Mitglied');
content = content.replace(/💭 \*\*Vorteile:\*\*/g, '✨ **Vorteile:**');
content = content.replace(/💭 \*\*Bonus:\*\*/g, '🎁 **Bonus:**');
content = content.replace(/💭 _Premium-Status erfolgreich aktiviert!_/g, '💎 _Premium-Status erfolgreich aktiviert!_');
content = content.replace(/💭 \*\*Status:\*\* Standard-Mitglied/g, '👤 **Status:** Standard-Mitglied');
content = content.replace(/💭 \*\*Änderung:\*\*/g, '🔄 **Änderung:**');
content = content.replace(/💭 _Premium-Status erfolgreich entfernt!_/g, '❌ _Premium-Status erfolgreich entfernt!_');
content = content.replace(/💭 \*\*Nutzer stummgeschaltet\*\*/g, '🔇 **Nutzer stummgeschaltet**');
content = content.replace(/💭 \*\*Status:\*\* Nachrichten werden gelöscht/g, '🔇 **Status:** Nachrichten werden gelöscht');

// Replace any remaining speech bubbles with generic info emoji
content = content.replace(/💭/g, 'ℹ️');

fs.writeFileSync('index.js', content, 'utf8');

console.log('ALL speech bubble emojis have been completely removed!');
import { randomUUID } from 'node:crypto';

export function needsAdminUpdate(targetVersion, installedVersion) {
  if (!targetVersion) return true;
  if (!installedVersion) return false;
  const parts = value => String(value).split(/[.+-]/).map(part => Number(part) || 0);
  const target = parts(targetVersion), installed = parts(installedVersion);
  for (let i = 0; i < Math.max(target.length, installed.length); i++) {
    const difference = (installed[i] || 0) - (target[i] || 0);
    if (difference) return difference < 0;
  }
  return false;
}

export function queueAdminMessage(db, { recipients, title, body, targetVersion = null, emergency = false,
  id = randomUUID(), createdAt = new Date().toISOString() }) {
  const message = { id, title, body, createdAt, ...(emergency ? { emergency: true } : {}), ...(targetVersion ? { targetVersion } : {}),
    recipientIds: [...new Set(recipients.map((user) => String(user.id)))], readBy: [] };
  db.adminMessages.unshift(message);
  db.adminMessages = db.adminMessages.slice(0, 500);
  return message;
}

export function pendingAdminMessages(db, userId, installedVersion) {
  return db.adminMessages
    .filter((message) => message.active !== false && message.recipientIds.includes(String(userId)) &&
      !message.readBy.includes(String(userId)) && needsAdminUpdate(message.targetVersion, installedVersion))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
    .slice(0, 500)
    .map(({ id, title, body, createdAt, emergency }) => ({ id, title, body, createdAt, ...(emergency ? { emergency: true } : {}) }));
}

export function acknowledgeAdminMessage(db, userId, messageId) {
  const message = db.adminMessages.find((item) => item.id === messageId &&
    item.recipientIds.includes(String(userId)));
  if (!message) return false;
  if (!message.readBy.includes(String(userId))) message.readBy.push(String(userId));
  return true;
}

// Previously sent dashboard notifications can be shown to their original
// recipients. Support-report pushes and messages without recipient evidence
// must never be treated as announcements.
export function importLegacyAdminMessages(db) {
  const ids = new Set(db.adminMessages.map((message) => message.id));
  for (const log of db.notificationLogs) {
    if (log.type !== 'admin' || !log.meta?.sentByAdminId ||
        log.meta?.type === 'reportUpdated' || log.meta?.deliveryMode === 'notificationOnly' || log.meta?.adminMessageId || ids.has(log.id)) continue;
    const recipients = [...new Set((log.deliveryLog || []).map((item) => item.userId).filter(Boolean))];
    if (!recipients.length) continue;
    db.adminMessages.push({ id: log.id, title: log.title, body: log.body,
      createdAt: log.createdAt || log.at || new Date(0).toISOString(),
      recipientIds: recipients.map(String), readBy: [] });
    ids.add(log.id);
  }
  db.adminMessages.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  db.adminMessages = db.adminMessages.slice(0, 500);
}

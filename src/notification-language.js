// Localize per device: members of the same house may use different languages.
export function localizedNotification(payload, languageCode) {
  const ar = languageCode === 'ar';
  const data = payload.data;
  const announcement = data.alertType === 'announcement';
  const reminder = data.type === 'reminderCreated';
  const emergency = data.emergency === 'true';
  const prefix = announcement ? (emergency ? (ar ? 'إعلان عائلي طارئ' : 'Emergency family announcement') : (ar ? 'إعلان العائلة' : 'Family announcement')) : reminder
    ? (ar ? 'تذكير العائلة' : 'Family reminder')
    : emergency
      ? (ar ? 'احتياج طارئ' : 'Emergency need')
      : (ar ? 'احتياج المنزل' : 'House need');
  const body = data.note || (announcement ? (ar ? 'شارك أحد أفراد العائلة إعلانًا. افتحه لإضافة ردك.' : 'A family member shared an announcement. Open it to reply.') : reminder
    ? (ar ? 'أضاف أحد أفراد العائلة تذكيرًا.' : 'A family member added a reminder.')
    : emergency
      ? (ar ? 'أحد أفراد العائلة يحتاج هذا الآن.' : 'A family member needs this now.')
      : (ar ? 'أضاف أحد أفراد العائلة احتياجًا.' : 'A family member added a need.'));
  const notification = { title: `${prefix}: ${data.title}`, body };
  return {
    ...payload,
    notification,
    data: { ...data, body },
    apns: {
      ...payload.apns,
      payload: {
        ...payload.apns?.payload,
        aps: { ...payload.apns?.payload?.aps, alert: notification },
      },
    },
  };
}

export async function sendLocalizedNotification(messaging, payload, owners) {
  const responses = new Array(owners.length);
  for (const language of ['en', 'ar']) {
    const indices = owners.flatMap((owner, index) =>
      (owner.languageCode === 'ar' ? 'ar' : 'en') === language ? [index] : []);
    if (!indices.length) continue;
    const result = await messaging.sendEachForMulticast({
      ...localizedNotification(payload, language),
      tokens: indices.map((index) => owners[index].token),
    });
    indices.forEach((index, offset) => { responses[index] = result.responses[offset]; });
  }
  const successCount = responses.filter((response) => response.success).length;
  return { responses, successCount, failureCount: responses.length - successCount };
}

// Android owns its accumulated chat preview; APNs keeps native alert delivery.
export function chatPushEnvelope({ tokens, data, title, body }) {
  return { tokens, data, android: { priority: 'high', ttl: 86400000 },
    apns: { headers: { 'apns-priority': '10', 'apns-push-type': 'alert' },
      payload: { aps: { alert: { title, body }, sound: 'default',
        'thread-id': 'com.idea.hoomy.hoomy.FAMILY_CHAT' } } } };
}

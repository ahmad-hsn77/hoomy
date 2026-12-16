// General announcements use their own inbox, audience and history.
async function announcements() {
  const payload = await api('/admin/announcements');
  const draft = state.announcementDraft;
  const users = payload.users || [];
  state.announcementUsers = users;
  // Accounts removed since the draft was started cannot remain selected.
  draft.userIds = draft.userIds.filter(id => users.some(user => user.id === id));
  const items = payload.items || [];
  return `
    <section class="announcement-intro">
      <div class="announcement-emblem">${icon('bell')}</div>
      <div><span class="announcement-eyebrow">A NOTE FROM THE TEAM</span><h2>A little update. A closer community.</h2>
      <p>Send a general message directly to your users’ Home screen.</p></div>
      <span class="announcement-channel">Home dialog</span>
    </section>
    <div class="announcement-layout">
      <section class="card announcement-composer">
        <div class="announcement-section-head"><span class="announcement-step">01</span><div><h2 class="card-title">Write your announcement</h2><p class="card-subtitle">Clear, helpful, and from the Hoomy team.</p></div></div>
        <form class="stack" data-form="send-announcement">
          <label class="form-field"><span>Delivery</span><select class="field" id="announcementDeliveryMode"><option value="announcement" ${draft.deliveryMode !== 'notificationOnly' ? 'selected' : ''}>Announcement + notification</option><option value="notificationOnly" ${draft.deliveryMode === 'notificationOnly' ? 'selected' : ''}>Notification only — no Home dialog</option></select></label>
          <label class="form-field"><span>Update version (optional)</span><input class="field" id="announcementUpdateVersion" placeholder="e.g. 0.1.992" value="${escapeHtml(draft.targetVersion || '')}" /><small>For update announcements, only accounts reporting an older installed version receive the message. Leave empty for general announcements.</small></label>
          <label class="form-field"><span>Title <small data-announcement-title-count>${draft.title.length}/80</small></span><input id="announcementTitle" class="field" maxlength="80" required dir="auto" placeholder="A new chapter for your family" value="${escapeHtml(draft.title)}" /></label>
          <label class="form-field"><span>Message <small data-announcement-body-count>${draft.body.length}/3000</small></span><textarea id="announcementBody" class="field textarea announcement-body" maxlength="3000" required dir="auto" placeholder="What would you like your community to know?">${escapeHtml(draft.body)}</textarea></label>
          <div class="announcement-section-head audience-head"><span class="announcement-step">02</span><div><h2 class="card-title">Choose your audience</h2><p class="card-subtitle">Every selected account receives an in-app message.</p></div></div>
          <fieldset class="announcement-audience"><legend class="sr-only">Announcement audience</legend>
            ${[['all', 'All users', `${users.length} accounts`], ['selected', 'Selected users', 'Choose recipients']].map(([value, name, detail]) => `<label><input type="radio" name="announcementAudience" value="${value}" ${draft.target === value ? 'checked' : ''} /><span><strong>${name}</strong><small>${detail}</small></span></label>`).join('')}
          </fieldset>
          <div data-announcement-picker ${draft.target === 'all' ? 'hidden' : ''}>
            <label class="form-field"><span>Find a recipient</span><input class="field" type="search" id="announcementSearch" placeholder="Search name, email or phone" /></label>
            <div class="announcement-recipients">${users.map(user => `<label class="announcement-recipient"><input type="checkbox" name="announcementUserIds" value="${escapeHtml(user.id)}" ${draft.userIds.includes(user.id) ? 'checked' : ''} /><span><strong>${escapeHtml(user.name || 'Hoomy user')}</strong><small>${escapeHtml(user.email || user.phone || user.id)}</small></span></label>`).join('') || '<p class="empty-note">No user accounts yet.</p>'}</div>
            <p class="card-subtitle" data-announcement-no-match hidden>No recipients match your search.</p>
          </div>
          <p class="announcement-delivery-note">Appears when users open Home. Push delivery is also attempted for registered devices.</p>
          <div data-announcement-result role="status" ${state.announcementResult ? '' : 'hidden'} class="announcement-result ${state.announcementResult?.error ? 'danger-note' : 'success-note'}">${escapeHtml(state.announcementResult?.text || '')}</div>
          <div class="announcement-submit"><span data-announcement-audience-count></span><button class="button primary" type="submit" ${state.announcementSending ? 'disabled' : ''}>${state.announcementSending ? 'Sending…' : 'Send announcement'}</button></div>
        </form>
      </section>
      <aside class="announcement-preview-column">
        <div class="announcement-preview-label"><span class="announcement-eyebrow">LIVE PREVIEW</span><span>In-app message</span></div>
        <div class="announcement-preview-stage"><article class="announcement-preview-dialog">
          <header><span class="announcement-preview-brand">${icon('bell')} Hoomy team</span><h3 dir="auto" data-announcement-preview-title></h3></header>
          <p dir="auto" data-announcement-preview-body></p><footer><span>Got it</span></footer>
        </article></div>
        <div class="announcement-preview-note"><strong>A message that feels personal</strong><p>Users see one announcement at a time. Once dismissed, it stays read for that account.</p></div>
      </aside>
    </div>
    <section class="card announcement-history"><div class="card-header"><div><h2 class="card-title">Sent announcements</h2><p class="card-subtitle">General messages and their in-app read progress.</p></div><span class="announcement-history-count">${items.length} sent</span></div>
      ${items.length ? items.map(item => `<article class="announcement-history-item"><div><time>${escapeHtml(formatDate(item.createdAt))}</time><h3 dir="auto">${item.emergency ? '<span class="announcement-urgent-label">Emergency</span> ' : ''}${escapeHtml(item.title)}</h3><p dir="auto">${escapeHtml(item.body)}</p></div><div class="announcement-history-stats"><strong>${Number(item.recipientCount) || 0} recipient${Number(item.recipientCount) === 1 ? '' : 's'}</strong><span>${Number(item.readCount) || 0} read</span><button type="button" class="button" data-toggle-announcement="${escapeHtml(item.id)}" data-announcement-active="${item.active !== false}">${item.active === false ? 'Activate' : 'Deactivate'}</button><button type="button" class="button" data-check-announcement="${escapeHtml(item.id)}">Check availability</button><span data-announcement-status role="status"></span></div></article>`).join('') : '<div class="announcement-empty"><span class="announcement-emblem">' + icon('bell') + '</span><h3>Your first update starts here</h3><p>Sent announcements will appear here with their audience and read count.</p></div>'}
    </section>`;
}

function updateAnnouncementPreview() {
  if (state.page !== 'announcements') return;
  const draft = state.announcementDraft;
  const root = document.querySelector('#content');
  root.querySelector('[data-announcement-preview-title]').textContent = draft.title || 'Your announcement title';
  root.querySelector('[data-announcement-preview-body]').textContent = draft.body || 'Your message will appear here. Share news, a helpful update, or a note to your community.';
  root.querySelector('[data-announcement-title-count]').textContent = `${draft.title.length}/80`;
  root.querySelector('[data-announcement-body-count]').textContent = `${draft.body.length}/3000`;
  root.querySelector('[data-announcement-picker]').hidden = draft.target === 'all';
  const count = draft.target === 'all' ? state.announcementUsers.length : draft.userIds.length;
  root.querySelector('[data-announcement-audience-count]').textContent = `${count} recipient${count === 1 ? '' : 's'}`;
  root.querySelector('[type=submit]').disabled = state.announcementSending || !count;
  const onlyPush = draft.deliveryMode === 'notificationOnly';
  root.querySelector('.announcement-preview-column').hidden = onlyPush;
  root.querySelector('.announcement-delivery-note').textContent = onlyPush
    ? 'Push notification only. No announcement or Home dialog will be created. Delivery requires a registered device.'
    : 'Appears when users open Home. Push delivery is also attempted for registered devices.';
  if (!state.announcementSending) root.querySelector('[type=submit]').textContent = onlyPush ? 'Send notification' : 'Send announcement';
}

function filterAnnouncementUsers() {
  const query = [state.search, document.querySelector('#announcementSearch')?.value || ''].join(' ').trim().toLocaleLowerCase();
  let visible = 0;
  document.querySelectorAll('.announcement-recipient').forEach(node => {
    node.hidden = !query.split(/\s+/).every(word => node.textContent.toLocaleLowerCase().includes(word));
    if (!node.hidden) visible++;
  });
  const empty = document.querySelector('[data-announcement-no-match]');
  if (empty) empty.hidden = visible > 0 || !query;
}

async function submitAnnouncement(form) {
  if (state.announcementSending || !form.reportValidity()) return;
  const draft = state.announcementDraft;
  const recipientCount = draft.target === 'all' ? state.announcementUsers.length : draft.userIds.length;
  const resultNode = form.querySelector('[data-announcement-result]');
  const showResult = (text, error = false) => {
    state.announcementResult = { text, error };
    if (!form.isConnected) return;
    resultNode.textContent = text;
    resultNode.className = `announcement-result ${error ? 'danger-note' : 'success-note'}`;
    resultNode.hidden = false;
  };
  if (!draft.title.trim() || !draft.body.trim() || !recipientCount) {
    showResult('Add a title, message and at least one recipient.', true);
    return;
  }
  state.announcementSending = true;
  const button = form.querySelector('[type=submit]');
  button.disabled = true;
  button.textContent = 'Sending…';
  // Snapshot the draft before starting the request. Failed sends keep it intact.
  const payload = { title: draft.title.trim(), body: draft.body.trim(), target: draft.target, userIds: [...draft.userIds], targetVersion: draft.targetVersion || null, deliveryMode: draft.deliveryMode || 'announcement' };
  try {
    const result = await api('/admin/announcements', { method: 'POST', body: JSON.stringify(payload) });
    if (result.deliveryMode === 'notificationOnly') showResult(`Notification only: ${result.successCount} device deliveries, ${result.failureCount} failed. No Home dialog was created.`);
    else showResult(`Announcement saved for ${result.inAppRecipientCount} user${result.inAppRecipientCount === 1 ? '' : 's'}.${result.pushError ? ' Push is unavailable; the Home dialog will still appear.' : ' Users will see it when they open Home.'}`);
    state.announcementDraft = { title: '', body: '', target: 'all', userIds: [] };
    if (state.page === 'announcements') await render('announcements');
  } catch (error) {
    showResult(error.message || 'Could not send. Your draft is still here.', true);
  } finally {
    state.announcementSending = false;
    if (state.page === 'announcements' && document.querySelector('#announcementTitle')) {
      updateAnnouncementPreview();
      document.querySelector('[data-form="send-announcement"] [type=submit]').textContent = state.announcementDraft.deliveryMode === 'notificationOnly' ? 'Send notification' : 'Send announcement';
    }
  }
}

document.querySelector('#content').addEventListener('input', event => {
  if (state.page !== 'announcements') return;
  if (event.target.id === 'announcementUpdateVersion') state.announcementDraft.targetVersion = event.target.value.trim();
  if (event.target.id === 'announcementDeliveryMode') state.announcementDraft.deliveryMode = event.target.value;
  if (event.target.id === 'announcementTitle') state.announcementDraft.title = event.target.value;
  if (event.target.id === 'announcementBody') state.announcementDraft.body = event.target.value;
  if (event.target.id === 'announcementSearch') filterAnnouncementUsers();
  if (event.target.name === 'announcementAudience') state.announcementDraft.target = event.target.value;
  if (event.target.name === 'announcementUserIds') state.announcementDraft.userIds = [...document.querySelectorAll('[name="announcementUserIds"]:checked')].map(node => node.value);
  updateAnnouncementPreview();
});

document.querySelector('#content').addEventListener('click', async event => {
  const button = event.target.closest('[data-check-announcement]');
  if (!button || button.disabled) return;
  button.disabled = true;
  const output = button.parentElement.querySelector('[data-announcement-status]');
  output.textContent = 'Checking…';
  try {
    const result = await api(`/admin/announcements/${encodeURIComponent(button.dataset.checkAnnouncement)}/availability`);
    output.textContent = result.available ? `Active: ${result.pendingCount} eligible users still have it unread.` : result.status === 'not_found' ? 'No longer available on the server.' : result.status === 'disabled' ? 'Deactivated by admin — hidden in the app.' : 'No eligible unread recipients.';
  } catch (error) { output.textContent = error.message || 'Could not check availability.'; }
  finally { button.disabled = false; }
});

document.querySelector('#content').addEventListener('click', async event => {
  const button = event.target.closest('[data-toggle-announcement]');
  if (!button || button.disabled) return;
  button.disabled = true;
  const output = button.parentElement.querySelector('[data-announcement-status]');
  const active = button.dataset.announcementActive !== 'true';
  try {
    await api(`/admin/announcements/${encodeURIComponent(button.dataset.toggleAnnouncement)}/availability`,
      { method: 'PATCH', body: JSON.stringify({ active }) });
    button.dataset.announcementActive = String(active);
    button.textContent = active ? 'Deactivate' : 'Activate';
    output.textContent = active ? 'Active. Available to eligible unread recipients.' : 'Deactivated. Hidden from future app inbox checks.';
  } catch (error) { output.textContent = error.message || 'Could not change availability.'; }
  finally { button.disabled = false; }
});

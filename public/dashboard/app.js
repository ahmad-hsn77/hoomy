const navItems = [
  { id: "feedback", label: "Feedback", icon: "message-circle", title: "User Feedback & Problems", subtitle: "Review reports, reply to users, and manage status." },
  { id: "overview", label: "Overview", icon: "layout-dashboard", title: "Overview Dashboard", subtitle: "Live family app operations snapshot." },
  { id: "users", label: "Users", icon: "users", title: "Users", subtitle: "Search accounts, status, roles, and support context." },
  { id: "houses", label: "Houses", icon: "home", title: "House Directory", subtitle: "Inspect households, members, and house-level activity." },
  { id: "needs", label: "Reported requests", icon: "shopping-bag", title: "Needs and Alerts", subtitle: "Monitor urgent/open/done household requests." },
  { id: "messages", label: "Reported messages", icon: "message-square", title: "Message reports", subtitle: "Review messages reported for moderation." },
  { id: "reminders", label: "Reminders", icon: "alarm-clock", title: "Reminder Debugger", subtitle: "Find missed, recurring, or birthday reminders." },
  { id: "reports", label: "Reports", icon: "flag", title: "Reports and Feedback", subtitle: "Handle reports, tickets, and feedback." },
  { id: "announcements", label: "Announcements", icon: "bell", title: "General Announcements", subtitle: "Keep your community in the loop with a message from Hoomy." },
  { id: "notifications", label: "Notify", icon: "bell", title: "Notification Controls", subtitle: "Review token health and notification readiness." },
  { id: "versions", label: "Versions", icon: "rocket", title: "App Version Control", subtitle: "Control latest version, minimum supported version, and release notes." },
  { id: "health", label: "Health", icon: "activity", title: "System Health", subtitle: "Backend, database, notification, and route health." },
  { id: "admins", label: "Admins", icon: "shield", title: "Admin Users", subtitle: "Manage dashboard operators and permissions." },
  { id: "audit", label: "Audit", icon: "clipboard-list", title: "Audit Log", subtitle: "Trace admin and system actions across the app." },
];

const liveBackendUrl = "/api";
const legacyLocalBackendUrl = "http://127.0.0.1:3000";
const savedApiUrl = localStorage.getItem("hoomyAdminApiUrl");
const initialApiUrl =
  !savedApiUrl || savedApiUrl === legacyLocalBackendUrl || savedApiUrl.includes("up.railway.app")
    ? liveBackendUrl
    : savedApiUrl;
localStorage.removeItem("hoomyNotificationSendLogs");
const savedNotificationLogs = [];

const state = {
  page: "overview",
  search: "",
  status: "all",
  offset: 0,
  limit: 10,
  apiUrl: initialApiUrl,
  authToken: localStorage.getItem("hoomyAdminSessionToken") || "",
  admin: JSON.parse(localStorage.getItem("hoomyAdminActor") || "null"),
  loginMode: "email",
  loginError: "",
  announcementDraft: { title: "", body: "", target: "all", userIds: [] },
  announcementResult: null,
  announcementSending: false,
  notificationTarget: "all",
  notificationResult: "",
  notificationResultTone: "success",
  notificationLogs: Array.isArray(savedNotificationLogs) ? savedNotificationLogs : [],
  versionResult: "",
  versionResultTone: "success",
  accountMenuOpen: false,
  drawer: null,
  modal: null,
  reportUnreadCount: 0,
};

if (savedApiUrl !== initialApiUrl) {
  localStorage.setItem("hoomyAdminApiUrl", initialApiUrl);
}

const content = document.querySelector("#content");
const navList = document.querySelector("#navList");
const title = document.querySelector("#pageTitle");
const subtitle = document.querySelector("#pageSubtitle");
const globalSearch = document.querySelector("#globalSearch");
const accountMenu = document.querySelector("#accountMenu");

function init() {
  navList.innerHTML = navItems
    .map((item) => `<button class="nav-item" data-page="${item.id}"><span class="nav-icon">${icon(item.icon)}</span><span>${item.label}</span>${["reports", "feedback"].includes(item.id) ? '<span class="report-unread-badge" data-report-nav-badge hidden></span>' : ''}</button>`)
    .join("");
  navList.addEventListener("click", (event) => {
    const button = event.target.closest("[data-page]");
    if (!button) return;
    state.offset = 0;
    state.status = "all";
    render(button.dataset.page);
  });
  globalSearch.addEventListener("input", (event) => {
    state.search = event.target.value.trim();
    state.offset = 0;
    if (state.page === "announcements") {
      filterAnnouncementUsers();
      return;
    }
    if (state.page === "notifications") {
      filterNotificationUsers();
      return;
    }
    render(state.page);
  });
  document.querySelector("#refreshButton").addEventListener("click", () => render(state.page));
  accountMenu.addEventListener("click", handleAccountMenuClick);
  accountMenu.addEventListener("submit", handleAccountMenuSubmit);
  content.addEventListener("click", handleContentClick);
  content.addEventListener("submit", handleContentSubmit);
  render("overview");
  setInterval(refreshReportBadges, 30000);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) refreshReportBadges();
  });
}

function reportUnreadBadge(report) {
  const count = Number(report.adminUnreadCount) || 0;
  return `<span class="report-unread-badge" data-report-badge="${escapeHtml(report.id)}" ${count ? '' : 'hidden'} aria-label="${count} unread user updates">${count > 99 ? '99+' : count}</span>`;
}

let refreshingReportBadges = false;
async function refreshReportBadges() {
  if (!state.authToken || !hasPermission('reports:view') || document.hidden || refreshingReportBadges) return;
  const token = state.authToken;
  refreshingReportBadges = true;
  try {
    const ids = [...document.querySelectorAll('[data-report-badge]')].map((node) => node.dataset.reportBadge);
    const data = await api(`/admin/feedback/unread?ids=${encodeURIComponent(ids.join(','))}`);
    if (state.authToken !== token) return;
    state.reportUnreadCount = data.unreadCount;
    document.querySelectorAll('[data-report-nav-badge]').forEach((node) => updateReportBadge(node, data.unreadCount));
    const counts = new Map(data.reports.map((report) => [report.id, report.unreadCount]));
    document.querySelectorAll('[data-report-badge]').forEach((node) => {
      if (counts.has(node.dataset.reportBadge)) updateReportBadge(node, counts.get(node.dataset.reportBadge));
    });
  } catch (_) { /* Keep the last count when disconnected. */ }
  finally { refreshingReportBadges = false; }
}

function updateReportBadge(node, count) {
  node.hidden = !count;
  node.textContent = count > 99 ? '99+' : String(count);
  node.setAttribute('aria-label', `${count} unread user updates`);
}

async function render(pageId = state.page) {
  if (!state.authToken) {
    state.reportUnreadCount = 0;
    document.querySelectorAll('[data-report-nav-badge]').forEach((node) => updateReportBadge(node, 0));
    document.body.classList.add("logged-out");
    state.drawer = null;
    state.modal = null;
    state.accountMenuOpen = false;
    title.textContent = "Admin Login";
    subtitle.textContent = "Sign in to manage Hoomy operations.";
    renderAccountMenu();
    content.innerHTML = loginScreen();
    return;
  }

  document.body.classList.remove("logged-out");
  state.page = pageId;
  const meta = navItems.find((item) => item.id === pageId) || navItems[0];
  title.textContent = meta.title;
  subtitle.textContent = meta.subtitle;
  document.querySelectorAll(".nav-item").forEach((item) => {
    item.classList.toggle("active", item.dataset.page === pageId);
  });
  renderAccountMenu();

  content.innerHTML = shell(loadingState());
  try {
    const html = await pageHtml(pageId);
    content.innerHTML = shell(html);
    if (pageId === "notifications") filterNotificationUsers();
    if (pageId === "announcements") { updateAnnouncementPreview(); filterAnnouncementUsers(); }
    refreshReportBadges();
  } catch (error) {
    content.innerHTML = shell(errorState(error.message || "Could not load dashboard data."));
  }
}

function shell(inner) {
  return `
    ${inner}
    ${state.drawer ? detailDrawer(state.drawer) : ""}
    ${state.modal ? destructiveModal(state.modal) : ""}
  `;
}

async function pageHtml(pageId) {
  const pages = {
    feedback,
    overview,
    users,
    houses,
    needs,
    messages,
    reminders,
    reports,
    announcements,
    notifications,
    versions,
    health,
    admins,
    audit,
    recovery: supportRecoveryPage,
  };
  return pages[pageId]();
}

async function api(path, options = {}) {
  let response;
  try {
    response = await fetch(`${state.apiUrl}${path}`, {
      ...options,
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${state.authToken}`,
        ...(options.headers || {}),
      },
    });
  } catch (error) {
    throw new Error(`Could not reach the backend at ${state.apiUrl}. Check Railway deployment health and API URL.`);
  }
  const text = await response.text();
  let body = {};
  try {
    body = text ? JSON.parse(text) : {};
  } catch (_) {
    body = { message: text };
  }
  if (!response.ok) {
    if (response.status === 404 && path.startsWith("/admin/")) {
      if (body.message && !text.trimStart().startsWith('<')) {
        throw new Error(body.message);
      }
      throw new Error(`Backend route not found: ${path.split('?')[0]}. Check the dashboard backend URL and deploy the latest backend files to Railway.`);
    }
    if (response.status === 401) {
      throw new Error("Admin session expired or rejected. Sign in again, or verify your configured admin token.");
    }
    if (response.status === 403) {
      throw new Error(body.message || "Your admin account does not have permission for this action.");
    }
    throw new Error(body.message || `Request failed: ${response.status}`);
  }
  return body;
}

async function authApi(path, body) {
  let response;
  try {
    response = await fetch(`${state.apiUrl}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  } catch (error) {
    throw new Error(`Could not reach the backend at ${state.apiUrl}. Check Railway deployment health and API URL.`);
  }
  const text = await response.text();
  let payload = {};
  try {
    payload = text ? JSON.parse(text) : {};
  } catch (_) {
    payload = { message: text };
  }
  if (!response.ok) {
    if (response.status === 404) {
      throw new Error("Live backend does not have admin login yet. Redeploy the updated backend to Railway first.");
    }
    throw new Error(payload.message || `Login failed: ${response.status}`);
  }
  return payload;
}

function listQuery(extra = {}) {
  const params = new URLSearchParams({
    limit: state.limit,
    offset: state.offset,
    status: state.status,
    search: state.search,
    ...extra,
  });
  return params.toString();
}

function hasPermission(permission) {
  const permissions = Array.isArray(state.admin?.permissions) ? state.admin.permissions : [];
  return state.admin?.role === "super_admin" || permissions.includes("all") || permissions.includes(permission);
}

async function overview() {
  const payload = await api("/admin/overview");
  const metrics = payload.metrics || {};
  const activity = payload.recentActivity || [];
  return `
    <div class="overview-simple"><div class="grid metrics overview-metrics">
      ${overviewMetric("Users", metrics.totalUsers ?? 0, "")}
      ${overviewMetric("Active houses", metrics.activeHouses ?? 0, "")}
      ${overviewMetric("Open Needs", metrics.openNeeds ?? 0, `${metrics.urgentNeeds ?? 0} urgent`, false)}
      ${overviewMetric("Messages today", metrics.messagesToday ?? 0, "")}
    </div>
    <div class="overview-status-strip">
      <span>Backend <b>Connected</b></span>
      <span>Database <b>${payload.health?.databaseReady ? "Ready" : "Not ready"}</b></span>
      <span>Notifications <b>${payload.health?.firebaseAdminConfigured ? "Configured" : "Not configured"}</b></span>
    </div>
    <div class="overview-layout">
      <section class="card">
        <div class="card-header"><div><h2 class="card-title">Recent Activity</h2><p class="card-subtitle">System and admin events.</p></div></div>
        ${activity.length ? `<div class="list">${activity.slice(0, 8).map(logItem).join("")}</div>` : emptyState("No recent activity", "Activity will appear after families use the app or admins take actions.")}
      </section>
    </div></div>
  `;
}

function identityBackendWarning(items, kind) {
  const pattern = kind === 'users' ? /^User [a-f0-9]{8}$/i : /^House [a-f0-9]{8}$/i;
  const placeholders = (items || []).some(item => pattern.test(item.name || ''));
  return placeholders ? `<div class="empty-note danger-note" role="status"><strong>The connected backend is returning generated ${kind} names.</strong><br>Deploy the updated backend to restore real names. Refreshing this dashboard alone cannot restore names removed by the server.</div>` : '';
}

async function users() {
  const payload = await api(`/admin/users?${listQuery()}`);
  return `
    ${identityBackendWarning(payload.items, 'users')}
    <div class="users-toolbar"><div class="users-count"><strong>${escapeHtml(payload.total ?? 0)}</strong><span class="users-count-label">Users <span class="users-count-caption">matching filters</span></span></div><div class="filters" aria-label="Filter users by status">${["all", "active", "suspended", "deleted"].map((status) => `<button class="filter-chip ${state.status === status ? "active" : ""}" type="button" data-status="${status}" aria-pressed="${state.status === status}">${label(status)}</button>`).join("")}</div></div>
    <section class="card users-directory">
      ${payload.items?.length ? table(["User", "Role", "Version", "Status", "Houses", "Action"], payload.items.map((user) => [
        entity(user.name, user.email || user.phone || "No contact", initials(user.name)),
        `<span class="user-role">${escapeHtml(user.relation || "Member")}</span>`,
        appVersionBadge(user.lastAppVersion, user.lastPlatform),
        pill(user.status || "active", user.status === "suspended" ? "warning" : user.status === "deleted" ? "danger" : "success"),
        `<span class="user-house-count">${escapeHtml(user.houseCount ?? 0)}</span>`,
        `<button class="button user-details-button" data-drawer='${jsonAttr(user)}'>View profile <span aria-hidden="true">↗</span></button>${hasPermission('users:recover') ? `<button type="button" class="button recovery-help-button" data-user-recovery="${escapeHtml(user.id)}" aria-label="Help reset password for ${escapeHtml(user.name)}"><span class="recovery-action-icon">${icon('shield')}</span><span class="recovery-action-copy"><strong>Help reset password</strong><small>Verify ownership first</small></span></button>` : ''}`,
      ])) : emptyState("No users found", "Try another search or status filter.")}
    </section>
    ${pagination(payload)}
  `;
}

async function houses() {
  const payload = await api(`/admin/houses?${listQuery()}`);
  return `
    ${identityBackendWarning(payload.items, 'houses')}
    <div class="users-toolbar houses-toolbar"><div class="users-count"><strong>${escapeHtml(payload.total ?? 0)}</strong><span class="users-count-label">Houses <span class="users-count-caption">matching filters</span></span></div><div class="filters" aria-label="Filter houses by status">${["all", "active", "archived"].map((status) => `<button class="filter-chip ${state.status === status ? "active" : ""}" type="button" data-status="${status}" aria-pressed="${state.status === status}">${label(status)}</button>`).join("")}</div></div>
    <section class="card houses-directory">
      ${payload.items?.length ? table(["House", "Code", "Members", "Open Needs", "Status", "Subscription"], payload.items.map((house) => [
        entity(house.name, `${house.remindersCount ?? 0} reminders`, initials(house.name)),
        `<span class="house-code">${escapeHtml(house.specialNumber || "—")}</span>`,
        `<span class="house-member-count">${escapeHtml(house.membersCount ?? 0)} <small>members</small></span>`,
        `<span class="user-house-count">${escapeHtml(house.openNeedsCount ?? 0)}</span>`,
        pill(house.status || "active", house.status === "archived" ? "warning" : "success"),
        houseSubscriptionCell(house),
      ])) : emptyState("No houses found", "Houses will appear here after users create or join them.")}
    </section>
    ${pagination(payload)}
  `;
}

function houseSubscriptionCell(house) {
  const expiry = new Date(house.subscription?.paidUntil || "");
  const hasDate = Number.isFinite(expiry.getTime());
  const date = hasDate ? [expiry.getFullYear(), String(expiry.getMonth() + 1).padStart(2, "0"), String(expiry.getDate()).padStart(2, "0")].join("-") : "";
  const active = house.subscription?.active === true;
  const canEdit = state.admin?.role === "super_admin" && hasPermission("subscriptions:manage");
  return `<div class="subscription-panel">
    <div class="subscription-summary">
      <span class="subscription-icon" aria-hidden="true">${icon("calendar-days")}</span>
      <div><strong>Family plan</strong><small>${hasDate ? `Paid through ${escapeHtml(expiry.toLocaleDateString(undefined, { dateStyle: "medium" }))}` : "No payment date set"}</small></div>
      ${pill(active ? "Active" : hasDate ? "Expired" : "Inactive", active ? "success" : "warning")}
    </div>
    ${canEdit ? `<details class="subscription-editor">
      <summary>${hasDate ? "Edit payment date" : "Set payment date"}</summary>
      <form data-form="house-subscription" data-house-id="${escapeHtml(house.id)}">
        <label>Paid through<input type="date" name="paidThrough" value="${escapeHtml(date)}"></label>
        <div class="subscription-actions"><button class="button primary" type="submit">Save date</button>
          ${hasDate ? '<button class="button ghost" type="submit" value="clear">Clear date</button>' : ""}
        </div>
        <small data-subscription-error role="alert"></small>
      </form>
    </details>` : ""}
  </div>`;
}

async function needs() {
  const payload = await api(`/admin/needs?${listQuery()}`);
  return `
    <div class="users-toolbar requests-toolbar"><div class="users-count"><strong>${escapeHtml(payload.total ?? 0)}</strong><span class="users-count-label">Reported requests<span class="users-count-caption">matching filters</span></span></div><div class="filters" aria-label="Filter reported requests">${["all", "urgent", "open", "bought"].map((status) => `<button class="filter-chip ${state.status === status ? "active" : ""}" type="button" data-status="${status}" aria-pressed="${state.status === status}">${label(status)}</button>`).join("")}</div></div>
    <div class="request-grid">
      ${(payload.items || []).map((need) => `
        <article class="request-card ${need.emergency ? "request-urgent" : ""}">
          <div class="entity"><div class="request-icon">${icon("shopping-bag")}</div><div><div class="entity-main">${escapeHtml(need.title)}</div><div class="entity-sub">${escapeHtml(need.houseName)} · ${escapeHtml(need.requesterName)}</div></div></div>
          <div class="filters">${pill(need.emergency ? "Urgent" : need.status === "bought" ? "Done" : need.status || "open", need.emergency ? "danger" : "info")} ${need.quantity ? pill(need.quantity, "success") : ""}</div>
          ${need.note ? `<p class="request-note" dir="auto">${escapeHtml(need.note)}</p>` : ""}
          <div class="request-footer">${need.bought ? detailInline([["Done by", need.completedByName || need.bought.byName || "Refresh after backend update"], ["Price", need.bought.price || "-"]]) : detailInline([["Created", formatDate(need.createdAt)], ["Targets", need.targetMemberIds?.length || "All"]])}</div>
        </article>
      `).join("") || emptyState("No reported requests", "Family requests appear here when a member reports them.")}
    </div>
    ${pagination(payload)}
  `;
}

async function messages() {
  const payload = await api(`/admin/messages?${listQuery()}`);
  return `
    ${toolbar(["all", "reported", "hidden", "resolved"], "Open Case", "messages")}
    <section class="card">
      ${payload.items?.length ? table(["Message", "House", "Risk", "Action"], payload.items.map((message) => [
        entity(message.text || "Media/system message", `${message.senderName} · ${formatDate(message.createdAt)}`, "MS"),
        message.houseName,
        pill(message.risk, message.moderationStatus === "reported" ? "danger" : message.moderationStatus === "hidden" ? "warning" : "info"),
        `<button class="button" data-modal='${jsonAttr({ title: "Hide message?", body: message.text || "This message", action: "Hide" })}' data-message-id="${message.id}">Moderate</button>`,
      ])) : emptyState("No messages found", "Messages reported for moderation will appear here.")}
    </section>
    ${pagination(payload)}
  `;
}

async function reminders() {
  const payload = await api(`/admin/reminders?${listQuery()}`);
  const canDeleteReminders = hasPermission("reminders:delete");
  const canStopReminders = hasPermission("reminders:stop");
  const hasReminderActions = canDeleteReminders || canStopReminders;
  const headers = ["Reminder", "House", "Repeat", "State", ...(hasReminderActions ? ["Action"] : [])];
  return `
    ${toolbar(["all", "active", "stopped", "deleted", "once", "daily", "weekly"], "Run Debug", "reminders")}
    <section class="card">
      ${payload.items?.length ? table(headers, payload.items.map((reminder) => [
        entity(reminder.title, `${reminder.creatorName} · ${formatDate(reminder.dueAt)}`, "RM"),
        reminder.houseName,
        reminder.recurrence || "once",
        pill(reminder.state || reminder.deliveryStatus, reminder.state === "deleted" ? "danger" : reminder.state === "stopped" ? "warning" : "success"),
        ...(hasReminderActions ? [`<div class="filters">${canStopReminders && reminder.state === "active" ? `<button class="button" data-action="stop-reminder" data-reminder-id="${escapeHtml(reminder.id)}" data-reminder-title="${escapeHtml(reminder.title || "Reminder")}">Stop</button>` : ""}${canDeleteReminders && reminder.state !== "deleted" ? `<button class="button danger" data-action="delete-reminder" data-reminder-id="${escapeHtml(reminder.id)}" data-reminder-title="${escapeHtml(reminder.title || "Reminder")}">Delete</button>` : ""}</div>`] : []),
      ])) : emptyState("No reminders found", "Reminder data will appear here.")}
    </section>
    ${pagination(payload)}
  `;
}

async function reports() {
  const payload = await api(`/admin/reports?${listQuery()}`);
  return `
    ${dateRangePicker()}
    ${toolbar(["all", "new", "in_progress", "reported", "hidden", "resolved", "closed"], "Export Reports", "reports")}
    <section class="card">
      ${payload.items?.length ? table(["Report", "House", "Status", "Created", "Action"], payload.items.map((report) => [
        report.type === "feedback" ? `${entity(report.title, report.userName, "FB")} ${reportUnreadBadge(report)}
          <details class="report-preview">
            <summary><span class="report-preview-icon" aria-hidden="true">☰</span><span>Read feedback</span><span class="report-preview-chevron" aria-hidden="true">⌄</span></summary>
            <div class="report-preview-content">
              <div class="report-preview-label">USER FEEDBACK</div>
              <p class="report-preview-text" dir="auto">${escapeHtml(report.description || report.summary || "No description provided.")}</p>
              ${report.description && report.expected ? `<div class="report-preview-expected"><strong>Expected behavior</strong><p class="report-preview-text" dir="auto">${escapeHtml(report.expected)}</p></div>` : ""}
              <dl class="report-preview-context">
                <div><dt>Screen</dt><dd>${escapeHtml(report.screen || "Not selected")}</dd></div>
                <div><dt>Action</dt><dd>${escapeHtml((report.process || "Not selected").replaceAll("_", " "))}</dd></div>
              </dl>
              <div class="report-preview-meta">${escapeHtml(report.appVersion || "Unknown version")} · ${escapeHtml(report.platform || "Unknown platform")}</div>
            </div>
          </details>` : entity(report.title, report.summary || "No summary", "RP"),
        escapeHtml(report.houseName),
        pill(report.status, report.status === "reported" ? "danger" : "warning"),
        formatDate(report.createdAt),
        report.type === "feedback" ? `<button class="button primary" data-drawer='${jsonAttr({ ...report, status: report.status === "resolved" ? "closed" : report.status, replies: report.replies || [], feedbackReport: true })}'>View report & reply</button>` : "—",
      ])) : emptyState("No reports found", "User feedback and reported messages appear here.")}
    </section>
    ${pagination(payload)}
  `;
}

async function feedback() {
  const payload = await api(`/admin/feedback?${listQuery()}`);
  return `<section class="feedback-inbox">
    <header class="feedback-inbox-header">
      <span class="feedback-inbox-icon" aria-hidden="true">${icon("message-circle")}</span>
      <div><h2>Support inbox</h2><p>Review feedback, track issues, and reply to families.</p></div>
    </header>
    ${toolbar(["all", "new", "in_progress", "closed"], "Export Feedback", "feedback")}
    <div class="feedback-inbox-grid">${payload.items?.length ? payload.items.map(feedbackInboxCard).join("") : emptyState("No matching reports", "Try changing the search or status filter.")}</div>
    ${pagination(payload)}
  </section>`;
}

function feedbackInboxCard(report) {
  const types = { problem: "Problem", idea: "Idea", feedback: "Feedback" };
  const statuses = { new: "New", in_progress: "In progress", closed: "Closed" };
  const type = Object.hasOwn(types, report.type) ? report.type : "feedback";
  const status = Object.hasOwn(statuses, report.status) ? report.status : "new";
  const replies = report.replies?.length || 0;
  return `<article class="card feedback-inbox-card">
    <div class="feedback-badges">
      <span class="feedback-badge type-${type}">${types[type]}</span>
      <span class="feedback-badge status-${status}">${statuses[status]}</span>
      ${reportUnreadBadge(report)}
    </div>
    <h3 dir="auto">${escapeHtml(report.title || types[type])}</h3>
    <p class="feedback-inbox-preview" dir="auto">${escapeHtml(report.description || "")}</p>
    <div class="feedback-inbox-meta"><span dir="auto">${escapeHtml(report.userName || "Member")}</span><time datetime="${escapeHtml(report.createdAt || "")}">${escapeHtml(formatDate(report.createdAt) || "")}</time></div>
    <footer class="feedback-inbox-footer">
      <small>${replies} ${replies === 1 ? "reply" : "replies"}</small>
      <button class="button primary" data-drawer='${jsonAttr({ ...report, feedbackReport: true })}'>View report &amp; reply <span aria-hidden="true">→</span></button>
    </footer>
  </article>`;
}

async function notifications() {
  const payload = await api("/admin/notifications");
  if (Array.isArray(payload.notificationLogs)) {
    state.notificationLogs = payload.notificationLogs;
  }
  return `
    <div class="grid metrics">
      ${metricCard("FCM Tokens", payload.tokens || 0, "registered", true)}
      ${metricCard("Firebase Admin", payload.firebaseAdminConfigured ? "Ready" : "Missing", "service account", payload.firebaseAdminConfigured)}
      ${metricCard("Channels", Object.keys(payload.channels || {}).length, "configured", true)}
      ${metricCard("Users", payload.users?.length || 0, "push-capable", true)}
    </div>
    <section class="card pad announcement-link">
      <div><h2 class="card-title">General announcements</h2><p class="card-subtitle">Write messages that appear in the Home opening dialog, with their own audience and history.</p></div>
      <button class="button primary" data-action="open-announcements">Create announcement</button>
    </section>
    <section class="card">
      <div class="card-header"><div><h2 class="card-title">Notification Log</h2><p class="card-subtitle">Every notification order from the app and dashboard, including success and failure details.</p></div></div>
      ${notificationSendLog()}
    </section>
    <section class="card">
      <div class="card-header"><div><h2 class="card-title">Token Health</h2><p class="card-subtitle">Users with registered push tokens.</p></div></div>
      <div data-notification-users>
      ${payload.users?.length ? table(["User", "Token", "Need Alerts", "Chat"], payload.users.map((user) => [
        entity(user.name, [user.email, user.phone, user.id].filter(Boolean).join(" · "), "NT"),
        pill(user.tokenRegistered ? `${user.tokenCount || 1} device(s)` : "Missing", user.tokenRegistered ? "success" : "warning"),
        user.notificationPreferences?.needAlerts ? "On" : "Off",
        user.notificationPreferences?.chatMessages ? "On" : "Off",
      ])) : emptyState("No FCM tokens", "Tokens appear after mobile clients register with the backend.")}
      </div>
    </section>
  `;
}

function filterNotificationUsers() {
  const query = state.search.toLocaleLowerCase();
  for (const selector of [".recipient-option", "[data-notification-users] tbody tr:not([data-notification-search-empty])", ".notification-log-item"]) {
    const items = [...content.querySelectorAll(selector)];
    for (const item of items) {
      const text = item.textContent.toLocaleLowerCase();
      item.hidden = !query.split(/\s+/).every((term) => text.includes(term));
    }
    const parent = items[0]?.parentElement;
    if (!parent) continue;
    let empty = parent.querySelector(":scope > [data-notification-search-empty]");
    if (!empty) {
      empty = document.createElement(selector.includes("tbody") ? "tr" : "div");
      empty.dataset.notificationSearchEmpty = "";
      empty.className = "empty-note";
      if (selector.includes("tbody")) {
        const cell = document.createElement("td");
        cell.colSpan = 4;
        cell.textContent = "No users match your search.";
        empty.append(cell);
      } else {
        empty.textContent = selector === ".notification-log-item"
          ? "No notifications match your search." : "No recipients match your search.";
      }
      parent.append(empty);
    }
    empty.hidden = !query || items.some((item) => !item.hidden);
  }
}

async function versions() {
  const payload = await api("/admin/versions");
  const canEditVersions = state.admin?.role === "super_admin";
  return `
    <section class="card pad stack">
      <div>
        <h2 class="card-title">Version Policy</h2>
        <p class="card-subtitle">Connected to ${escapeHtml(state.apiUrl)}. This is the live backend policy, not local APK metadata.</p>
      </div>
      ${detailInline([
        ["Latest version", payload.latestVersion || "-"],
        ["Minimum supported", payload.minimumSupportedVersion || "None"],
        ["Force update", payload.forceUpdate ? "On" : "Off"],
        ["Update URL", payload.updateUrl || "Not set"],
      ])}
      <p class="text-muted">${escapeHtml(payload.releaseNotes || "No release notes configured.")}</p>
      ${state.versionResult ? `<div class="empty-note ${state.versionResultTone === "danger" ? "danger-note" : "success-note"}">${escapeHtml(state.versionResult)}</div>` : ""}
      ${canEditVersions ? `<form class="stack" data-form="version-policy">
        <div class="grid two compact">
          <label class="form-field"><span>Latest Version</span><input class="field" id="versionLatest" value="${escapeHtml(payload.latestVersion || "")}" placeholder="0.1.92" /></label>
          <label class="form-field"><span>Minimum Supported Version</span><input class="field" id="versionMinimum" value="${escapeHtml(payload.minimumSupportedVersion || "")}" placeholder="Optional" /></label>
        </div>
        <label class="form-field"><span>Update URL</span><input class="field" id="versionUpdateUrl" value="${escapeHtml(payload.updateUrl || "")}" placeholder="https://github.com/.../releases/latest" /></label>
        <label class="form-field"><span>Release Notes</span><textarea class="field textarea" id="versionReleaseNotes" placeholder="What changed in this version">${escapeHtml(payload.releaseNotes || "")}</textarea></label>
        <label class="toggle-row">
          <span>
            <strong>Force Update</strong>
            <small>Users below the required version must update before continuing.</small>
          </span>
          <span class="checkbox"><input id="versionForceUpdate" type="checkbox" ${payload.forceUpdate ? "checked" : ""} /><span></span></span>
        </label>
        <div class="filters"><button class="button primary" type="submit">Save Live Policy</button></div>
      </form>` : emptyState("Super admin required", "Only super admins can change the live version and update URL policy.")}
    </section>
  `;
}

async function health() {
  const payload = await api("/admin/health");
  return `
    <div class="grid three">
      ${healthCard("Backend", "Healthy", "Admin API responded", "success")}
      ${healthCard("Database", payload.databaseReady ? "Ready" : "Not ready", payload.databaseConfigured ? "Mongo configured" : "Memory only", payload.databaseReady ? "success" : "warning")}
      ${healthCard("Firebase Admin", payload.firebaseAdminConfigured ? "Ready" : "Missing", "Push notification admin", payload.firebaseAdminConfigured ? "success" : "warning")}
    </div>
    <section class="card pad stack">
      <h2 class="card-title">Raw Health Payload</h2>
      <pre class="code">${escapeHtml(JSON.stringify(payload, null, 2))}</pre>
    </section>
  `;
}

async function admins() {
  const payload = await api("/admin/admin-users");
  return `
    ${toolbar(["all", "super_admin", "support", "moderator"], "Invite Admin", "admins")}
    <section class="card pad stack">
      <h2 class="card-title">Create Admin Login</h2>
      <form class="grid two compact" data-form="create-admin">
        <label><input id="newAdminRecovery" type="checkbox" /> Allow manually verified account recovery</label>
        <label class="form-field"><span>Name</span><input class="field" id="newAdminName" /></label>
        <label class="form-field"><span>Email</span><input class="field" id="newAdminEmail" type="email" /></label>
        <label class="form-field"><span>Password</span><input class="field" id="newAdminPassword" type="password" minlength="8" /></label>
        <label class="form-field"><span>Role</span><select class="field" id="newAdminRole"><option value="support">Support</option><option value="moderator">Moderator</option><option value="admin">Admin</option><option value="super_admin">Super Admin</option></select></label>
        <div class="filters"><button class="button primary" type="submit">Create Admin</button></div>
      </form>
    </section>
    <section class="card">
      ${table(["Admin", "Role", "Permissions", "Status", "Recovery access"], (payload.items || []).map((admin) => [
        entity(admin.name, admin.id, "AD"),
        admin.role,
        admin.permissions?.join(", ") || "-",
        pill(admin.status, admin.status === "configured" ? "success" : "warning"),
        state.admin?.role === 'super_admin' && admin.role !== 'super_admin'
          ? `<button class="button" data-recovery-permission="${escapeHtml(admin.id)}" data-allowed="${admin.permissions?.includes('users:recover') === true}">${admin.permissions?.includes('users:recover') ? 'Revoke recovery' : 'Grant recovery'}</button>` : '—',

      ]))}
    </section>
    ${permissionMatrix()}
  `;
}

async function audit() {
  const payload = await api(`/admin/audit-log?${listQuery()}`);
  return `
    ${dateRangePicker()}
    ${toolbar(["all", "user", "message", "version", "notification"], "Export", "audit")}
    <section class="card">
      ${payload.items?.length ? `<div class="list">${payload.items.map(logItem).join("")}</div>` : emptyState("No audit events", "Admin actions and recent system events will appear here.")}
    </section>
    ${pagination(payload)}
  `;
}

function loginScreen() {
  return `
    <section class="login-wrap">
      <div class="card pad login-card stack">
        <div>
          <h2 class="card-title">Sign in to Hoomy Admin</h2>
          <p class="card-subtitle">Use email/password, or use the super admin token for setup.</p>
        </div>
        <div class="filters">
          <button class="filter-chip ${state.loginMode === "email" ? "active" : ""}" data-action="login-mode-email" type="button">Email Login</button>
          <button class="filter-chip ${state.loginMode === "token" ? "active" : ""}" data-action="login-mode-token" type="button">Super Admin Token</button>
        </div>
        <form class="stack" data-form="${state.loginMode === "token" ? "token-login" : "email-login"}">
          <label class="form-field">
            <span>Backend URL</span>
            <input class="field" id="loginApiUrl" value="${escapeHtml(state.apiUrl)}" />
          </label>
          ${
            state.loginMode === "token"
              ? `<label class="form-field"><span>Super admin token</span><input class="field" id="loginToken" type="password" placeholder="ADMIN_DASHBOARD_TOKEN" autocomplete="current-password" /></label>`
              : `
                <label class="form-field"><span>Email</span><input class="field" id="loginEmail" type="email" autocomplete="username" /></label>
                <label class="form-field"><span>Password</span><input class="field" id="loginPassword" type="password" autocomplete="current-password" /></label>
              `
          }
          ${state.loginError ? `<div class="empty-note danger-note">${escapeHtml(state.loginError)}</div>` : ""}
          <button class="button primary" type="submit">Sign In</button>
        </form>
      </div>
    </section>
  `;
}

function renderAccountMenu() {
  if (!state.authToken) {
    accountMenu.innerHTML = "";
    return;
  }

  accountMenu.innerHTML = `
    <div class="account-menu">
      <button class="avatar-button" type="button" data-action="toggle-account-menu" title="Account menu">
        ${escapeHtml(initials(state.admin?.name || "Admin"))}
      </button>
      ${
        state.accountMenuOpen
          ? `<div class="account-popover">
              <div class="account-summary">
                <div class="avatar">${escapeHtml(initials(state.admin?.name || "Admin"))}</div>
                <div>
                  <div class="entity-main">${escapeHtml(state.admin?.name || "Admin")}</div>
                  <div class="entity-sub">${escapeHtml(label(state.admin?.role || "admin"))}</div>
                </div>
              </div>
              <form class="stack" data-form="account-settings">
                <label class="form-field">
                  <span>Backend URL</span>
                  <input class="field" id="accountApiUrlInput" value="${escapeHtml(state.apiUrl)}" />
                </label>
                <button class="button primary" type="submit">Save URL</button>
              </form>
              <button class="button account-logout" type="button" data-action="logout">Log Out</button>
            </div>`
          : ""
      }
    </div>
  `;
}

function toolbar(chips, action, group) {
  return `<div class="card pad"><div class="filters">${chips.map((chip) => `<button class="filter-chip ${state.status === chip ? "active" : ""}" type="button" data-status="${chip}">${label(chip)}</button>`).join("")}<button class="button primary" type="button">${action}</button></div></div>`;
}

function pagination(payload) {
  const total = payload.total || 0;
  const start = total === 0 ? 0 : (payload.offset || 0) + 1;
  const end = Math.min((payload.offset || 0) + (payload.items?.length || 0), total);
  return `
    <div class="card pad pagination-footer">
      <span class="text-muted">Showing ${start}-${end} of ${total}</span>
      <div class="filters">
        <button class="button" data-page-step="prev" ${state.offset <= 0 ? "disabled" : ""}>Previous</button>
        <button class="button" data-page-step="next" ${payload.nextOffset == null ? "disabled" : ""}>Next</button>
        <select class="field small" id="limitSelect">
          ${[10, 25, 50, 100].map((value) => `<option value="${value}" ${state.limit === value ? "selected" : ""}>${value}</option>`).join("")}
        </select>
      </div>
    </div>
  `;
}

function dateRangePicker() {
  return `
    <section class="card pad">
      <div class="filters">
        ${["Today", "7 days", "30 days", "Custom"].map((item, index) => `<button class="filter-chip ${index === 2 ? "active" : ""}" type="button">${item}</button>`).join("")}
        <input class="field date" type="date" />
        <input class="field date" type="date" />
        <button class="button">Apply</button>
      </div>
    </section>
  `;
}

function permissionMatrix() {
  const rows = ["Users", "Houses", "Messages", "Reminders", "Reports", "Versions", "Notifications", "System Health", "Audit Log"];
  const cols = ["View", "Create", "Edit", "Delete", "Export", "Sensitive"];
  return `
    <section class="card">
      <div class="card-header"><div><h2 class="card-title">Permission Matrix</h2><p class="card-subtitle">Reference UI for role capabilities.</p></div></div>
      <p class="card-subtitle">Manage family subscriptions (<code>subscriptions:manage</code>): Super Admin only.</p>
      <table class="table permission-table">
        <thead><tr><th>Area</th>${cols.map((col) => `<th>${col}</th>`).join("")}</tr></thead>
        <tbody>${rows.map((row) => `<tr><td>${row}</td>${cols.map((col, index) => `<td><label class="checkbox"><input type="checkbox" ${index < 3 || (row === "Reminders" && (col === "Edit" || col === "Delete")) ? "checked" : ""} /><span></span></label></td>`).join("")}</tr>`).join("")}</tbody>
      </table>
    </section>
  `;
}

function feedbackReportText(report) {
  const type = report.title === "Problem report" ? "problem" : report.title === "Improvement idea" ? "idea" : report.type;
  const status = report.status === "resolved" ? "closed" : report.status;
  const value = (text) => text == null || text === "" ? "Not specified" : String(text);
  return [
    "# Hoomy report", "",
    `Title: ${value(report.title)}`,
    `Report ID: ${value(report.id)}`,
    `Type: ${value(type)}`,
    `Status: ${value(status).replaceAll("_", " ")}`,
    `Created: ${value(report.createdAt)}`,
    `Updated: ${value(report.updatedAt)}`,
    `App version: ${value(report.appVersion)}`,
    `Platform: ${value(report.platform)}`,
    `Device model: ${value(report.deviceModel)}`,
    `OS version: ${value(report.osVersion)}`,
    `App language: ${value(report.language)}`,
    `Frequency: ${value(report.frequency).replaceAll("_", " ")}`,
    `Network: ${value(report.network).replaceAll("_", " ")}`,
    `Screen: ${value(report.screen)}`,
    `Action: ${value(report.process).replaceAll("_", " ")}`,
    "", "## Description", value(report.description || report.summary),
    "", "## Expected behavior", value(report.expected),
    "", "## Steps to reproduce", value(report.steps),
    "", "## Conversation",
    ...(report.replies || []).map((reply) =>
      `\n${reply.author === "support" ? "Hoomy support" : "User"} — ${value(reply.createdAt)}\n${value(reply.text)}`),
    ...((report.replies || []).length ? [] : ["No replies yet."]),
  ].join("\n");
}

function feedbackReportDrawer(report) {
  const status = report.status === "resolved" ? "closed" : report.status;
  const statusNames = { new: "New", in_progress: "In progress", closed: "Closed" };
  const type = report.title === "Problem report" ? "problem" : report.title === "Improvement idea" ? "idea" : report.type;
  const typeNames = { problem: "Problem", idea: "Idea", feedback: "Feedback" };
  const replies = report.replies || [];
  return `
    <aside class="drawer feedback-drawer" role="dialog" aria-modal="true" aria-label="Report and replies">
      <div class="drawer-header feedback-header">
        <div><div class="feedback-eyebrow">USER SUPPORT</div><h2 class="card-title">Report & replies</h2><p class="card-subtitle">${escapeHtml(report.userName || "Member")} · ${formatDate(report.createdAt)}</p></div>
        <button class="icon-button" data-action="close-drawer" aria-label="Close report">×</button>
      </div>
      <div class="drawer-body feedback-body">
        <div class="feedback-copy-tools">
          <button class="button" data-action="copy-feedback-report">Copy report</button>
          <span data-copy-report-status role="status" aria-live="polite"></span>
        </div>
        <textarea data-copy-report-manual hidden readonly aria-label="Report text to copy" rows="8"></textarea>
        <section class="feedback-summary">
          <div class="feedback-badges"><span class="feedback-badge type-${["problem", "idea", "feedback"].includes(type) ? type : "feedback"}">${escapeHtml(typeNames[type] || type)}</span><span class="feedback-badge status-${["new", "in_progress", "closed"].includes(status) ? status : "new"}">${escapeHtml(statusNames[status] || status)}</span></div>
          <h3>${escapeHtml(report.title)}</h3>
          <p class="feedback-copy">${escapeHtml(report.description)}</p>
          ${report.steps ? `<div class="feedback-expected"><strong>Steps to reproduce</strong><p class="feedback-copy">${escapeHtml(report.steps)}</p></div>` : ""}
          ${report.expected ? `<div class="feedback-expected"><strong>Expected behavior</strong><p class="feedback-copy">${escapeHtml(report.expected)}</p></div>` : ""}
          <dl class="feedback-context">${[["Screen", report.screen], ["Action", report.process?.replaceAll("_", " ")], ["Frequency", report.frequency?.replaceAll("_", " ")], ["Network", report.network?.replaceAll("_", " ")], ["Device", report.deviceModel], ["OS version", report.osVersion], ["App language", report.language], ["Version", report.appVersion], ["Platform", report.platform]].map(([label, value]) => `<div><dt>${label}</dt><dd>${escapeHtml(value || "Not specified")}</dd></div>`).join("")}</dl>
        </section>
        <form class="feedback-status-form" data-form="feedback-status" data-feedback-id="${escapeHtml(report.id)}">
          <label>Report status<select name="status">${Object.entries(statusNames).map(([value, label]) => `<option value="${value}" ${status === value ? "selected" : ""}>${label}</option>`).join("")}</select></label>
          <button class="button" type="submit">Save status</button><p data-feedback-error role="alert"></p>
        </form>
        <section class="feedback-conversation">
          <div class="feedback-section-title"><h3>Conversation</h3><span>${replies.length} ${replies.length === 1 ? "reply" : "replies"}</span></div>
          <div class="feedback-thread">${replies.map((reply) => `<article class="feedback-message ${reply.author === "support" ? "from-support" : "from-user"}"><div class="feedback-message-meta"><strong>${reply.author === "support" ? "Hoomy support" : escapeHtml(report.userName || "User")}</strong><time>${formatDate(reply.createdAt)}</time></div><p class="feedback-copy" dir="auto">${escapeHtml(reply.text)}</p></article>`).join("") || '<div class="feedback-no-replies"><strong>Start the conversation</strong><p>Your reply will appear in the user’s report history.</p></div>'}</div>
        </section>
        <form class="feedback-composer" data-form="feedback-reply" data-feedback-id="${escapeHtml(report.id)}">
          <label for="support-report-reply">Reply to ${escapeHtml(report.userName || "user")}</label>
          <textarea id="support-report-reply" name="text" required maxlength="3000" rows="4" placeholder="Write a helpful reply…" dir="auto"></textarea>
          <div class="feedback-composer-footer"><span>Visible to the report owner</span><button class="button primary" type="submit">Send reply →</button></div><p data-feedback-error role="alert"></p>
        </form>
      </div>
    </aside>
    <div class="scrim" data-action="close-drawer"></div>
  `;
}
function detailDrawer(item) {
  if (item.feedbackReport) return feedbackReportDrawer(item);
  const versionRows = item.lastAppVersion || item.lastPlatform
    ? detailInline([
        ["App version", item.lastAppVersion || "Unknown"],
        ["Platform", item.lastPlatform || "Unknown"],
        ["Last active", formatDate(item.lastActiveAt)],
      ])
    : "";
  return `
    <aside class="drawer">
      <div class="drawer-header">
        <div><h2 class="card-title">${escapeHtml(item.title || item.name || "Details")}</h2><p class="card-subtitle">Detail drawer</p></div>
        <button class="icon-button" data-action="close-drawer">×</button>
      </div>
      <div class="drawer-body stack">${versionRows}<pre class="code">${escapeHtml(JSON.stringify(item, null, 2))}</pre></div>
    </aside>
    <div class="scrim" data-action="close-drawer"></div>
  `;
}

function destructiveModal(config) {
  return `
    <div class="modal">
      <div class="card pad modal-card stack">
        <h2 class="card-title">${escapeHtml(config.title || "Confirm action")}</h2>
        <p class="text-muted">${escapeHtml(config.body || "This action cannot be undone.")}</p>
        <textarea class="field textarea" placeholder="Reason or note"></textarea>
        <div class="filters"><button class="button" data-action="close-modal">Cancel</button><button class="button danger" data-action="confirm-modal">${escapeHtml(config.action || "Confirm")}</button></div>
      </div>
    </div>
  `;
}

function loadingState() {
  return `<section class="card pad stack"><div class="skeleton wide"></div><div class="skeleton"></div><div class="skeleton short"></div></section>`;
}

function emptyState(title, body) {
  return `<div class="empty-note"><strong>${title}</strong><br /><span>${body}</span></div>`;
}

function errorState(message) {
  return `<section class="card pad stack"><h2 class="card-title">Could not load data</h2><p class="text-muted">${escapeHtml(message)}</p><button class="button primary" data-action="refresh">Retry</button></section>`;
}

function metricCard(labelText, value, trend, positive) {
  return `<article class="card metric-card"><div class="metric-label">${escapeHtml(labelText)}</div><div class="metric-value">${escapeHtml(value)}</div><div class="metric-trend ${positive ? "" : "down"}">${positive ? "↑" : "↓"} ${escapeHtml(trend)}</div></article>`;
}

function healthCard(name, status, detail, tone) {
  return `<article class="card pad stack"><div class="entity"><div class="avatar">HL</div><div><div class="entity-main">${escapeHtml(name)}</div><div class="entity-sub">${escapeHtml(detail)}</div></div></div>${pill(status, tone)}</article>`;
}

function table(headers, rows) {
  return `<table class="table"><thead><tr>${headers.map((h) => `<th>${escapeHtml(h)}</th>`).join("")}</tr></thead><tbody>${rows.map((row) => `<tr>${row.map((cell) => `<td>${cell}</td>`).join("")}</tr>`).join("")}</tbody></table>`;
}

function entity(main, sub, avatar) {
  return `<div class="entity"><div class="avatar">${escapeHtml(avatar)}</div><div><div class="entity-main">${escapeHtml(main || "-")}</div><div class="entity-sub">${escapeHtml(sub || "-")}</div></div></div>`;
}

function pill(text, tone = "") {
  return `<span class="pill ${tone}">${escapeHtml(text || "-")}</span>`;
}

function barChart(values, labels) {
  const max = Math.max(...values, 1);
  return `<div class="chart-bars">${values.map((value, index) => `<div class="bar" style="height:${Math.max(12, (value / max) * 100)}%"><span>${escapeHtml(labels[index])}</span></div>`).join("")}</div>`;
}

function logItem(entry) {
  return `<div class="list-item activity-item"><div class="activity-copy"><div class="entity-main">${escapeHtml(entry.type || "event")}</div><div class="entity-sub activity-description">${escapeHtml(entry.description || "")}</div></div><div class="filters activity-meta">${pill(formatDate(entry.at), "info")} ${pill(entry.tone || "info", entry.tone || "info")}</div></div>`;
}

function notificationSendLog() {
  if (!state.notificationLogs.length) {
    return emptyState("No notification sends yet", "Reminder, need, test, and admin notification results will appear here.");
  }
  return `<div class="notification-log">${state.notificationLogs.map(notificationLogItem).join("")}</div>`;
}

function notificationLogItem(entry) {
  const deliveryRows = entry.deliveryLog?.length
    ? table(["Recipient", "Device", "Status", "Detail"], entry.deliveryLog.map((item) => [
      entity(item.userName, item.userId, "NT"),
      escapeHtml(item.tokenPrefix ? `${item.tokenPrefix}...` : "-"),
      pill(item.status === "success" ? "Delivered" : "Failed", item.status === "success" ? "success" : "danger"),
      escapeHtml(item.status === "success" ? "Accepted by Firebase" : item.message || item.code || "Failed"),
    ]))
    : `<div class="empty-note danger-note">${escapeHtml(entry.summary || "Send failed before any device token accepted the request.")}</div>`;
  const recipientCount = entry.recipientCount ?? 0;
  const tokenCount = entry.tokenCount ?? 0;
  const meta = `${formatDate(entry.at)} | ${label(entry.type || "notification")} | ${recipientCount} recipient(s) | ${tokenCount} token(s)`;
  return `
    <article class="notification-log-item">
      <div class="notification-log-head">
        <div>
          <div class="entity-main">${escapeHtml(entry.title || "Notification")}</div>
          <div class="entity-sub">${escapeHtml(meta)}</div>
        </div>
        ${pill(entry.summary || entry.status, entry.status)}
      </div>
      ${entry.body ? `<p class="notification-log-body">${escapeHtml(entry.body)}</p>` : ""}
      ${deliveryRows}
    </article>
  `;
}

function addNotificationLog(entry) {
  const nextEntry = {
    id: `notification-${Date.now()}`,
    at: new Date().toISOString(),
    ...entry,
  };
  state.notificationLogs = [nextEntry, ...state.notificationLogs].slice(0, 25);

}

function detailInline(rows) {
  return `<div class="detail-block">${rows.map(([key, value]) => `<div class="kv"><span class="kv-label">${escapeHtml(key)}</span><span class="kv-value">${escapeHtml(value)}</span></div>`).join("")}</div>`;
}

function appVersionBadge(version, platform) {
  const cleanVersion = version || "Unknown";
  const cleanPlatform = platform ? ` · ${platform}` : "";
  const tone = version ? "info" : "warning";
  return `${pill(cleanVersion, tone)}<div class="entity-sub">${escapeHtml(cleanPlatform.replace(/^ · /, "") || "No app start yet")}</div>`;
}

async function handleContentClick(event) {
  if (event.target.closest('[data-action="open-announcements"]')) {
    await render("announcements");
    return;
  }
  const statusButton = event.target.closest("[data-status]");
  if (statusButton) {
    state.status = statusButton.dataset.status;
    state.offset = 0;
    render();
    return;
  }
  const pageButton = event.target.closest("[data-page-step]");
  if (pageButton) {
    state.offset = Math.max(0, state.offset + (pageButton.dataset.pageStep === "next" ? state.limit : -state.limit));
    render();
    return;
  }
  const drawerButton = event.target.closest("[data-drawer]");
  if (drawerButton) {
    const report = JSON.parse(drawerButton.dataset.drawer);
    if (report.feedbackReport) {
      try {
        const latest = await api(`/admin/feedback/${encodeURIComponent(report.id)}`);
        state.drawer = { ...latest, feedbackReport: true };
        await render();
        // A reply arriving after this snapshot must remain unread.
        await api(`/admin/feedback/${encodeURIComponent(report.id)}/read`, {
          method: 'POST', body: JSON.stringify({ through: latest.userActivityCount }),
        });
        refreshReportBadges();
      } catch (error) { alert(error.message); }
      return;
    }
    state.drawer = report;
    render();
    return;
  }
  const modalButton = event.target.closest("[data-modal]");
  if (modalButton) {
    state.modal = JSON.parse(modalButton.dataset.modal);
    render();
    return;
  }
  const action = event.target.closest("[data-action]")?.dataset.action;
  if (action === "login-mode-email") {
    state.loginMode = "email";
    state.loginError = "";
    render();
  } else if (action === "login-mode-token") {
    state.loginMode = "token";
    state.loginError = "";
    render();
  } else if (action === "refresh") {
    render();
  } else if (action === "copy-feedback-report") {
    if (!state.drawer?.feedbackReport) return;
    const text = feedbackReportText(state.drawer);
    const status = content.querySelector("[data-copy-report-status]");
    const manual = content.querySelector("[data-copy-report-manual]");
    try {
      await navigator.clipboard.writeText(text);
      status.textContent = "Copied — ready to paste into your chat.";
      manual.hidden = true;
    } catch (_) {
      manual.value = text;
      manual.hidden = false;
      manual.focus();
      manual.select();
      status.textContent = "Copy the selected report text below.";
    }
  } else if (action === "resolve-feedback") {
    const button = event.target.closest("[data-feedback-id]");
    if (!button || button.disabled) return;
    button.disabled = true;
    api(`/admin/feedback/${encodeURIComponent(button.dataset.feedbackId)}`, {
      method: "PATCH", body: JSON.stringify({ status: "resolved" }),
    }).then(() => render()).catch((error) => {
      button.disabled = false;
      alert(error.message);
    });
  } else if (action === "close-drawer") {
    state.drawer = null;
    render();
  } else if (action === "delete-reminder") {
    const button = event.target.closest("[data-reminder-id]");
    state.modal = {
      kind: "delete-reminder",
      reminderId: button?.dataset.reminderId,
      title: "Delete reminder?",
      body: `This will remove ${button?.dataset.reminderTitle || "this reminder"} from the live app and stop it from appearing in reminder lists.`,
      action: "Delete",
    };
    render();
  } else if (action === "stop-reminder") {
    const button = event.target.closest("[data-reminder-id]");
    state.modal = {
      kind: "stop-reminder",
      reminderId: button?.dataset.reminderId,
      title: "Stop reminder?",
      body: `This will stop ${button?.dataset.reminderTitle || "this reminder"} from ringing and hide it from the family app.`,
      action: "Stop",
    };
    render();
  } else if (action === "confirm-modal" && ["delete-reminder", "stop-reminder"].includes(state.modal?.kind)) {
    const reminderId = state.modal.reminderId;
    const isStop = state.modal.kind === "stop-reminder";
    state.modal = null;
    content.innerHTML = shell(loadingState());
    try {
      await api(
        isStop
          ? `/admin/reminders/${encodeURIComponent(reminderId)}/stop`
          : `/admin/reminders/${encodeURIComponent(reminderId)}`,
        { method: isStop ? "PATCH" : "DELETE" }
      );
      await render("reminders");
    } catch (error) {
      state.modal = {
        title: isStop ? "Stop failed" : "Delete failed",
        body: error.message || (isStop ? "Could not stop the reminder." : "Could not delete the reminder."),
        action: "Close",
      };
      render();
    }
  } else if (action === "close-modal" || action === "confirm-modal") {
    state.modal = null;
    render();
  }
}

function handleAccountMenuClick(event) {
  const action = event.target.closest("[data-action]")?.dataset.action;
  if (action === "toggle-account-menu") {
    state.accountMenuOpen = !state.accountMenuOpen;
    renderAccountMenu();
  } else if (action === "logout") {
    state.authToken = "";
    state.admin = null;
    state.announcementDraft = { title: "", body: "", target: "all", userIds: [] };
    state.announcementResult = null;
    state.announcementUsers = [];
    state.accountMenuOpen = false;
    state.drawer = null;
    state.modal = null;
    localStorage.removeItem("hoomyAdminSessionToken");
    localStorage.removeItem("hoomyAdminActor");
    render();
  }
}

function handleAccountMenuSubmit(event) {
  const form = event.target.closest("[data-form='account-settings']");
  if (!form) return;
  event.preventDefault();
  state.apiUrl = document.querySelector("#accountApiUrlInput").value.trim().replace(/\/$/, "");
  localStorage.setItem("hoomyAdminApiUrl", state.apiUrl);
  state.accountMenuOpen = false;
  renderAccountMenu();
}

async function handleContentSubmit(event) {
  const form = event.target.closest("[data-form]");
  if (!form) return;
  event.preventDefault();
  const formType = form.dataset.form;
  if (formType === "support-recovery") { await submitSupportRecovery(form); return; }
  if (formType === "send-announcement") {
    await submitAnnouncement(form);
    return;
  }

  if (formType === "house-subscription") {
    const errorBox = form.querySelector("[data-subscription-error]");
    const clear = event.submitter?.value === "clear";
    const date = new FormData(form).get("paidThrough");
    if (!clear && !date) { errorBox.textContent = "Choose an expiry date."; return; }
    if (clear && !confirm("Clear this family's subscription?")) return;
    const buttons = [...form.querySelectorAll("button")];
    buttons.forEach(button => button.disabled = true);
    errorBox.textContent = "";
    try {
      await api(`/admin/houses/${encodeURIComponent(form.dataset.houseId)}/subscription`, {
        method: "PATCH", body: JSON.stringify({ paidUntil: clear ? null : new Date(`${date}T23:59:59.999`).toISOString() }),
      });
      await render();
    } catch (error) { errorBox.textContent = error.message; }
    finally { buttons.forEach(button => button.disabled = false); }
    return;
  }

  if (formType === "feedback-reply" || formType === "feedback-status") {
    const button = form.querySelector("button[type=submit]");
    if (button.disabled) return;
    const data = new FormData(form);
    const text = (data.get("text") || "").trim();
    if (formType === "feedback-reply" && !text) return;
    button.disabled = true;
    form.querySelector("[data-feedback-error]").textContent = "";
    try {
      const updatedReport = await api(`/admin/feedback/${encodeURIComponent(form.dataset.feedbackId)}${formType === "feedback-reply" ? "/replies" : ""}`, {
        method: formType === "feedback-reply" ? "POST" : "PATCH",
        body: JSON.stringify(formType === "feedback-reply" ? { text } : { status: data.get("status") }),
      });
      if (state.drawer?.feedbackReport && state.drawer.id === form.dataset.feedbackId) {
        state.drawer = { ...state.drawer, ...(formType === "feedback-reply" ? updatedReport : { status: data.get("status") }) };
      }
      if (formType === "feedback-reply") form.reset();
      await render();
    } catch (error) {
      form.querySelector("[data-feedback-error]").textContent = error.message;
      button.disabled = false;
    }
    return;
  }

  try {
    if (formType === "email-login" || formType === "token-login") {
      state.apiUrl = document.querySelector("#loginApiUrl").value.trim().replace(/\/$/, "");
      localStorage.setItem("hoomyAdminApiUrl", state.apiUrl);
      const payload =
        formType === "token-login"
          ? await authApi("/admin/auth/token-login", {
              token: document.querySelector("#loginToken").value.trim(),
            })
          : await authApi("/admin/auth/login", {
              email: document.querySelector("#loginEmail").value.trim(),
              password: document.querySelector("#loginPassword").value,
            });
      state.authToken = payload.token;
      state.admin = payload.admin;
      state.loginError = "";
      state.accountMenuOpen = false;
      localStorage.setItem("hoomyAdminSessionToken", payload.token);
      localStorage.setItem("hoomyAdminActor", JSON.stringify(payload.admin));
      render("overview");
      return;
    }

    if (formType === "create-admin") {
      await api("/admin/admin-users", {
        method: "POST",
        body: JSON.stringify({
          name: document.querySelector("#newAdminName").value.trim(),
          email: document.querySelector("#newAdminEmail").value.trim(),
          password: document.querySelector("#newAdminPassword").value,
          role: document.querySelector("#newAdminRole").value,
          allowRecovery: document.querySelector("#newAdminRecovery").checked,
        }),
      });
      render("admins");
    }

    if (formType === "version-policy") {
      const latestVersion = document.querySelector("#versionLatest").value.trim();
      const minimumSupportedVersion = document.querySelector("#versionMinimum").value.trim();
      const updateUrl = document.querySelector("#versionUpdateUrl").value.trim();
      const releaseNotes = document.querySelector("#versionReleaseNotes").value.trim();
      const forceUpdate = document.querySelector("#versionForceUpdate").checked;
      await api("/admin/versions", {
        method: "PUT",
        body: JSON.stringify({
          latestVersion,
          minimumSupportedVersion,
          updateUrl,
          releaseNotes,
          forceUpdate,
        }),
      });
      state.versionResult = "Live version policy updated successfully.";
      state.versionResultTone = "success";
      render("versions");
      return;
    }

    if (formType === "send-notification") {
      const userIds = [...document.querySelectorAll("input[name='notificationUserIds']:checked")]
        .map((item) => item.value);
      const result = await api("/admin/notifications/send", {
        method: "POST",
        body: JSON.stringify({
          title: document.querySelector("#notificationTitle").value.trim(),
          body: document.querySelector("#notificationBody").value.trim(),
          target: state.notificationTarget,
          userIds,
        }),
      });
      state.notificationResult = result.inAppRecipientCount != null
        ? `Saved in-app for ${result.inAppRecipientCount} users. ${result.pushError ? 'Push unavailable: ' + result.pushError : `${result.successCount} push deliveries, ${result.failureCount} failed.`}`
        : `Sent to ${result.recipientCount} users across ${result.tokenCount} device tokens. ${result.failureCount} failed.`;
      state.notificationResultTone = result.pushError || result.failureCount > 0 ? "danger" : "success";
      addNotificationLog(result.notificationLog || {
        title: document.querySelector("#notificationTitle").value.trim(),
        body: document.querySelector("#notificationBody").value.trim(),
        type: "admin",
        selectedUserCount: userIds.length,
        status: result.pushError || result.failureCount > 0 ? "warning" : "success",
        summary: result.inAppRecipientCount != null
          ? `${result.inAppRecipientCount} in-app inboxes; ${result.pushError ? 'push unavailable' : `${result.successCount} push deliveries`}`
          : `${result.successCount} delivered, ${result.failureCount} failed`,
        recipientCount: result.recipientCount,
        tokenCount: result.tokenCount,
        deliveryLog: result.deliveryLog || [],
      });
      render("notifications");
    }
  } catch (error) {
    if (formType === "email-login" || formType === "token-login") {
      state.loginError = error.message || "Login failed";
      render();
      return;
    }
    if (formType === "send-notification") {
      state.notificationResult = `Failed: ${error.message || "Could not send notification"}`;
      state.notificationResultTone = "danger";
      addNotificationLog({
        title: document.querySelector("#notificationTitle")?.value.trim() || "Notification",
        body: document.querySelector("#notificationBody")?.value.trim() || "",
        type: "admin",
        selectedUserCount: [...document.querySelectorAll("input[name='notificationUserIds']:checked")].length,
        status: "danger",
        summary: error.message || "Could not send notification",
        recipientCount: 0,
        tokenCount: 0,
        deliveryLog: [],
      });
      render("notifications");
      return;
    }
    if (formType === "version-policy") {
      state.versionResult = `Failed: ${error.message || "Could not update version policy"}`;
      state.versionResultTone = "danger";
      render("versions");
      return;
    }
    state.modal = {
      title: "Action failed",
      body: error.message || "Could not complete the action.",
      action: "Close",
    };
    render();
  }
}

content.addEventListener("change", (event) => {
  if (event.target.id === "limitSelect") {
    state.limit = Number(event.target.value);
    state.offset = 0;
    render();
  } else if (event.target.id === "notificationTarget") {
    state.notificationTarget = event.target.value;
    state.notificationResult = "";
    state.notificationResultTone = "success";
    render("notifications");
  }
});

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function readStoredArray(key) {
  try {
    const value = JSON.parse(localStorage.getItem(key) || "[]");
    return Array.isArray(value) ? value : [];
  } catch (_) {
    return [];
  }
}

function jsonAttr(value) {
  return escapeHtml(JSON.stringify(value));
}

function label(value) {
  if (value === "bought") return "Done";
  return String(value).replaceAll("_", " ").replace(/\b\w/g, (char) => char.toUpperCase());
}

function icon(name) {
  const paths = {
    "layout-dashboard": '<rect x="3" y="3" width="7" height="8" rx="1.5"></rect><rect x="14" y="3" width="7" height="5" rx="1.5"></rect><rect x="14" y="12" width="7" height="9" rx="1.5"></rect><rect x="3" y="15" width="7" height="6" rx="1.5"></rect>',
    users: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"></path><circle cx="9" cy="7" r="4"></circle><path d="M22 21v-2a4 4 0 0 0-3-3.87"></path><path d="M16 3.13a4 4 0 0 1 0 7.75"></path>',
    home: '<path d="M3 10.5 12 3l9 7.5"></path><path d="M5 10v10h14V10"></path><path d="M9 20v-6h6v6"></path>',
    "shopping-bag": '<path d="M6 8h12l-1 13H7L6 8Z"></path><path d="M9 8a3 3 0 0 1 6 0"></path><path d="M9 13h6"></path>',
    "message-square": '<path d="M21 15a4 4 0 0 1-4 4H8l-5 3V7a4 4 0 0 1 4-4h10a4 4 0 0 1 4 4v8Z"></path><path d="M8 9h8"></path><path d="M8 13h5"></path>',
    "calendar-days": '<rect x="3" y="5" width="18" height="16" rx="3"></rect><path d="M7 3v4m10-4v4M3 10h18m-13 5h2m4 0h2"></path>',
    "alarm-clock": '<circle cx="12" cy="13" r="7"></circle><path d="M12 10v4l3 2"></path><path d="m5 3-3 3"></path><path d="m19 3 3 3"></path>',
    flag: '<path d="M5 22V4"></path><path d="M5 4h12l-1 5 1 5H5"></path>',
    bell: '<path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9"></path><path d="M10 21h4"></path>',
    rocket: '<path d="M4.5 16.5c-1 1-1.5 3-1.5 4.5 1.5 0 3.5-.5 4.5-1.5"></path><path d="M9 15 4 10l4-2 7-5h6v6l-5 7-2 4-5-5Z"></path><circle cx="16" cy="8" r="1.5"></circle>',
    activity: '<path d="M22 12h-4l-3 8-6-16-3 8H2"></path>',
    shield: '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z"></path><path d="m9 12 2 2 4-4"></path>',
    "clipboard-list": '<rect x="5" y="4" width="14" height="18" rx="2"></rect><path d="M9 4a3 3 0 0 1 6 0"></path><path d="M9 12h6"></path><path d="M9 16h6"></path>',
  };
  return `<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">${paths[name] || paths["layout-dashboard"]}</svg>`;
}

function initials(name = "") {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase() || "")
    .join("") || "NA";
}

function formatDate(value) {
  if (!value) return "-";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

init();

function overviewMetric(name, value, detail) {
 return `<article class="card overview-metric"><span>${escapeHtml(name)}</span><strong>${escapeHtml(Number(value).toLocaleString())}</strong>${name === "Open Needs" ? `<small>${escapeHtml(detail)}</small>` : ""}</article>`;
}

let recoveryUserId = null;
async function supportRecoveryPage() {
  if (!recoveryUserId || !hasPermission('users:recover')) throw new Error('Select an account from Users.');
  const details = await api(`/admin/users/${encodeURIComponent(recoveryUserId)}/recovery`);
  const userName = details.userName || recoveryUserId;
  const houses = (details.houseNames || []).join(', ') || 'No house linked';
  return `<div class="recovery-page">
    <button class="recovery-back" type="button" data-recovery-back>Back to users</button>
    <section class="recovery-hero"><span class="recovery-hero-icon">${icon('shield')}</span><div><span class="recovery-eyebrow">SUPPORT WORKSPACE</span><h2>Help with account recovery</h2><p>A guided, verified way to help a member sign in again.</p></div><span class="recovery-method">Manual phone verification</span></section>
    <div class="recovery-workspace">
      <section class="card recovery-form-card">
        <header class="recovery-panel-heading"><h3>Verify, then issue access</h3><p>The member will choose their own password.</p></header>
        ${details.eligible ? `<form class="stack" data-form="support-recovery">
          <section class="recovery-step"><div class="recovery-step-heading"><span>01</span><div><h4>Confirm phone ownership</h4><p>Call back the number already saved on the account.</p></div></div>
            <label class="form-field"><span>Full saved phone number</span><input name="phone" class="field" type="tel" required autocomplete="off" placeholder="Include the country code" /></label>
            <p class="recovery-field-hint">Matches the saved number ending ${escapeHtml(details.maskedPhone || 'unavailable')}.</p>
          </section>
          <section class="recovery-step"><div class="recovery-step-heading"><span>02</span><div><h4>Record the verification</h4><p>Leave a clear record for the next support agent.</p></div></div>
            <label class="form-field"><span>Verification evidence / ticket reference</span><textarea name="evidence" class="field textarea" minlength="20" maxlength="1000" required placeholder="Callback time, channel, how ownership was confirmed, and support ticket reference."></textarea></label>
            <p class="recovery-field-hint">20–1000 characters. Do not include passwords, codes, or document copies.</p>
          </section>
          <label class="recovery-attestation"><input name="verified" type="checkbox" required /><span><strong>Phone ownership verified</strong><small>I verified that the requester controls the account’s saved phone number.</small></span></label>
          <button class="button primary recovery-issue-button" type="submit"><span class="recovery-action-icon">${icon('shield')}</span>Issue 10-minute recovery link</button>
          <p class="recovery-submit-note">One use · Expires in 10 minutes · Existing sessions end after reset</p>
          <section class="recovery-outcome" data-recovery-outcome hidden><span class="recovery-eyebrow" data-recovery-result-label>RECOVERY STATUS</span><p data-recovery-result role="status"></p><div data-recovery-link></div></section>
        </form>` : `<div class="recovery-ineligible"><span class="recovery-hero-icon">${icon('shield')}</span><h4>This account cannot use phone-assisted recovery</h4><p>The member needs a saved phone number, no verified recovery email, and an active adult account. Use email recovery when available.</p></div>`}
      </section>
      <aside class="recovery-sidebar"><section class="card recovery-account"><span class="recovery-eyebrow">YOU’RE HELPING</span><div class="recovery-person"><span class="avatar">${escapeHtml(initials(userName))}</span><div><h3>${escapeHtml(userName)}</h3><small>Account ${escapeHtml(recoveryUserId)}</small></div></div>
        <div class="recovery-account-row"><span class="recovery-small-icon">${icon('home')}</span><div><small>Household</small><strong>${escapeHtml(houses)}</strong></div></div>
        <div class="recovery-account-row"><span class="recovery-small-icon">${icon('users')}</span><div><small>Saved phone</small><strong>${escapeHtml(details.maskedPhone || 'Not available')}</strong></div></div>
        <span class="recovery-eligibility ${details.eligible ? '' : 'unavailable'}">${details.eligible ? 'Eligible for assisted recovery' : 'Not eligible for this method'}</span>
      </section>
      <section class="recovery-guidance"><span class="recovery-small-icon">${icon('shield')}</span><h3>Keep recovery in the right hands</h3><p>Knowing a name, household details, or phone number alone is not proof of ownership.</p><p>Share the link only through the independently verified phone channel. Issuing another link invalidates the previous one.</p></section></aside>
    </div>
    <section class="card recovery-history"><header class="card-header"><div><h3 class="card-title">Verification history</h3><p class="card-subtitle">Previous support recovery actions for this account.</p></div><span class="recovery-history-count">${details.history.length} records</span></header>
    ${details.history.length ? details.history.map(entry => `<article class="recovery-history-entry"><span class="recovery-history-icon">${icon('clipboard-list')}</span><div><div class="recovery-history-heading"><strong>${escapeHtml(formatDate(entry.issuedAt))}</strong><span class="recovery-history-status">${entry.completedAt ? 'Completed' : 'Issued'}</span></div><p>${escapeHtml(entry.evidence)}</p><small>Operator: ${escapeHtml(entry.actorId)}</small></div></article>`).join('') : `<div class="recovery-history-empty"><span class="recovery-small-icon">${icon('clipboard-list')}</span><div><strong>A fresh start</strong><p>No support recovery requests for this account yet.</p></div></div>`}
    </section></div>`;

}
async function submitSupportRecovery(form) {
  if (!form.reportValidity()) return;
  const button = form.querySelector('[type=submit]');
  if (button.disabled) return;
  button.disabled = true;
  const originalButton = button.innerHTML;
  button.textContent = 'Issuing recovery link…';
  const outcome = form.querySelector('[data-recovery-outcome]');
  outcome.hidden = false;
  outcome.classList.remove('recovery-outcome-error');
  const result = form.querySelector('[data-recovery-result]');
  result.textContent = 'Verifying the request…';
  const output = form.querySelector('[data-recovery-link]');
  output.replaceChildren();
  try {
    const data = new FormData(form);
    const evidence = String(data.get('evidence') || '').trim();
    if (evidence.length < 20 || evidence.length > 1000) {
      form.querySelector('[name=evidence]').focus();
      throw new Error(`Verification evidence needs 20–1000 characters after trimming spaces. You entered ${evidence.length}.`);
    }
    const response = await api(`/admin/users/${encodeURIComponent(recoveryUserId)}/recovery`, { method: 'POST',
      body: JSON.stringify({ phone: data.get('phone'), evidence, verified: form.querySelector('[name=verified]').checked }) });
    const url = new URL(state.apiUrl.replace(/\/$/, '') + response.recoveryPath, location.href).href;
    result.textContent = `Expires ${formatDate(response.expiresAt)}. Share only through the verified phone channel. User chooses the password. Issuing another link invalidates this one.`;
    const field = document.createElement('textarea'); field.className = 'field recovery-link-field'; field.readOnly = true;
    field.setAttribute('aria-label', 'Single-use recovery link'); field.value = url;
    const copy = document.createElement('button'); copy.type = 'button'; copy.className = 'button recovery-copy-button'; copy.textContent = 'Copy recovery link';
    copy.onclick = async () => { try { await navigator.clipboard.writeText(url); copy.textContent = 'Copied'; } catch { field.focus(); field.select(); } };
    output.append(field, copy);
    form.querySelector('[name=phone]').value = ''; form.querySelector('[name=verified]').checked = false;
  } catch (error) { outcome.classList.add('recovery-outcome-error'); result.textContent = error.message || 'Recovery could not be issued.'; }
  finally { button.disabled = false; button.innerHTML = originalButton; }
}
content.addEventListener('click', async event => {
  const recovery = event.target.closest('[data-user-recovery]');
  if (recovery) {
    recoveryUserId = recovery.dataset.userRecovery;
    await render('recovery');
    title.textContent = 'Account recovery'; subtitle.textContent = 'Verify ownership before granting recovery access.';
    return;
  }
  if (event.target.closest('[data-recovery-back]')) { recoveryUserId = null; await render('users'); return; }
  const permission = event.target.closest('[data-recovery-permission]');
  if (!permission || permission.disabled) return;
  permission.disabled = true;
  try {
    await api(`/admin/admin-users/${encodeURIComponent(permission.dataset.recoveryPermission)}/recovery-permission`,
      { method: 'PATCH', body: JSON.stringify({ allowed: permission.dataset.allowed !== 'true' }) });
    await render('admins');
  } catch (error) { permission.textContent = error.message; permission.disabled = false; }
});

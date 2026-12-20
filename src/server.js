import { queueAdminMessage, needsAdminUpdate, pendingAdminMessages, acknowledgeAdminMessage, importLegacyAdminMessages } from './admin-inbox.js';
import { sendLocalizedNotification, chatPushEnvelope } from './notification-language.js';
import 'dotenv/config';
import { HeadObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import bcrypt from 'bcryptjs';
import cors from 'cors';
import express from 'express';
import { applicationDefault, cert, initializeApp } from 'firebase-admin/app';
import { getMessaging } from 'firebase-admin/messaging';
import http from 'node:http';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs/promises';
import jwt from 'jsonwebtoken';
import { MongoClient } from 'mongodb';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Server } from 'socket.io';
import { v4 as uuid } from 'uuid';
import { canReceiveHouseLocation, createLocationCipher, isSecureTransport, redactLocation, validLocation } from './location-security.js';

import { createMongoIncrementalStore } from './mongo-incremental-store.js';
import { registerDailyTaskRoutes } from './daily-tasks.js';
import { createEmailAuth } from './email-auth.js';

const asyncRoute = (handler) => (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
const app = express();
const requireHttps = process.env.NODE_ENV === 'production' || process.env.REQUIRE_HTTPS === 'true';
const proxyHops = Number(process.env.TRUST_PROXY_HOPS || 0);
if (!Number.isInteger(proxyHops) || proxyHops < 0) throw new Error('Invalid TRUST_PROXY_HOPS');
if (proxyHops) app.set('trust proxy', proxyHops);
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: process.env.CORS_ORIGIN || '*' },
  allowRequest: (req, callback) => callback(null, !requireHttps || isSecureTransport(req, proxyHops > 0)),
});

app.use((req, res, next) => {
  if (requireHttps && !req.secure) return res.status(426).json({ message: 'HTTPS is required' });
  next();
});
// Operational dashboard access does not confer access to family coordinates.
// Same-process API alias preserves all existing auth, permission and privacy middleware.
app.use((req, _res, next) => {
  if (req.url === '/api' || req.url.startsWith('/api/') || req.url.startsWith('/api?')) {
    req.url = req.url.slice(4) || '/';
  }
  next();
});
app.get('/dashboard', (req, res, next) => {
  if (req.path.endsWith('/')) return next();
  res.redirect(302, '/dashboard/');
});
app.use('/dashboard/', express.static(fileURLToPath(new URL('../public/dashboard/', import.meta.url)), {
  dotfiles: 'deny',
  setHeaders(res) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'same-origin');
  },
}));
app.use('/admin', (_req, res, next) => {
  const json = res.json.bind(res);
  res.json = (body) => json(redactLocation(body));
  next();
});
app.use(cors({ origin: process.env.CORS_ORIGIN || '*' }));
app.use(express.json({ limit: '8mb' }));

const jwtSecret = process.env.JWT_SECRET || 'dev-secret';
if (process.env.NODE_ENV === 'production' && jwtSecret === 'dev-secret') {
  throw new Error('JWT_SECRET is required in production');
}
const emailAuth = createEmailAuth(jwtSecret, {
  apiKey: process.env.RESEND_API_KEY?.trim(),
  from: process.env.AUTH_EMAIL_FROM?.trim(),
});
const mediaStorageDir = process.env.MEDIA_STORAGE_DIR?.trim() || path.join(process.cwd(), 'media');
const mediaPublicPath = '/media';
const mediaStorageDriver = process.env.MEDIA_STORAGE_DRIVER?.trim().toLowerCase() || 'local';
const r2Config = {
  accountId: process.env.R2_ACCOUNT_ID?.trim(),
  bucket: process.env.R2_BUCKET?.trim(),
  accessKeyId: process.env.R2_ACCESS_KEY_ID?.trim(),
  secretAccessKey: process.env.R2_SECRET_ACCESS_KEY?.trim(),
  endpoint: process.env.R2_ENDPOINT?.trim(),
  publicBaseUrl: process.env.R2_PUBLIC_BASE_URL?.trim()?.replace(/\/+$/, ''),
};
let r2Client = null;
let firebaseApp = null;
let firebaseMessaging = null;

function parseFirebaseServiceAccount() {
  const rawJson = process.env.FIREBASE_SERVICE_ACCOUNT_JSON?.trim();
  const rawBase64 = process.env.FIREBASE_SERVICE_ACCOUNT_BASE64?.trim();

  if (!rawJson && !rawBase64) return null;

  const candidates = [
    rawBase64
      ? {
          name: 'FIREBASE_SERVICE_ACCOUNT_BASE64',
          value: Buffer.from(rawBase64, 'base64').toString('utf8'),
        }
      : null,
    rawJson ? { name: 'FIREBASE_SERVICE_ACCOUNT_JSON', value: rawJson } : null,
  ].filter(Boolean);

  const errors = [];
  for (const candidate of candidates) {
    try {
      const serviceAccount = JSON.parse(candidate.value);
      if (serviceAccount.private_key) {
        serviceAccount.private_key = serviceAccount.private_key.replace(/\\n/g, '\n');
      }
      serviceAccount.__source = candidate.name;
      return serviceAccount;
    } catch (error) {
      errors.push(`${candidate.name}: ${error.message}`);
    }
  }
  throw new Error(`Could not parse Firebase service account env. ${errors.join(' | ')}`);
}

const firebaseConfigStatus = {
  hasServiceAccountJson: Boolean(process.env.FIREBASE_SERVICE_ACCOUNT_JSON),
  hasServiceAccountBase64: Boolean(process.env.FIREBASE_SERVICE_ACCOUNT_BASE64),
  hasGoogleCredentialsPath: Boolean(process.env.GOOGLE_APPLICATION_CREDENTIALS),
};

await fs.mkdir(mediaStorageDir, { recursive: true }).catch((error) => {
  console.warn('Media storage directory could not be created', {
    path: mediaStorageDir,
    message: error.message,
  });
});
app.use(mediaPublicPath, express.static(mediaStorageDir, {
  immutable: true,
  maxAge: '30d',
}));

try {
  const serviceAccount = parseFirebaseServiceAccount();
  if (serviceAccount) {
    firebaseApp = initializeApp({
      credential: cert(serviceAccount),
    });
    firebaseMessaging = getMessaging(firebaseApp);
    console.log('Firebase Admin initialized from service account env', {
      source: serviceAccount.__source,
      projectId: serviceAccount.project_id,
      clientEmail: serviceAccount.client_email,
    });
  } else if (process.env.GOOGLE_APPLICATION_CREDENTIALS) {
    firebaseApp = initializeApp({
      credential: applicationDefault(),
    });
    firebaseMessaging = getMessaging(firebaseApp);
    console.log('Firebase Admin initialized from GOOGLE_APPLICATION_CREDENTIALS');
  } else {
    console.warn('Firebase Admin is not configured at startup', firebaseConfigStatus);
  }
} catch (error) {
  console.warn('Firebase Admin initialization failed', {
    message: error.message,
    ...firebaseConfigStatus,
  });
}

/*
if (process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
  try {
    firebaseApp = initializeApp({
      credential: cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON)),
    });
  } catch (error) {
    console.warn('Firebase Admin initialization failed:', error.message);
  }
} else if (process.env.GOOGLE_APPLICATION_CREDENTIALS) {
  try {
    firebaseApp = initializeApp({
      credential: applicationDefault(),
    });
  } catch (error) {
    console.warn('Firebase Admin initialization failed:', error.message);
  }
}
*/

const defaultAppLatestVersion = process.env.APP_LATEST_VERSION?.trim() || '0.1.95';
const defaultAppMinimumSupportedVersion = process.env.APP_MIN_SUPPORTED_VERSION?.trim() || '';
const legacyDefaultAppLatestVersion = '0.1.4';

const db = {
  users: [],
  houses: [],
  alerts: [],
  reminders: [],
  messages: [],
  shortcuts: [],
  dailyTasks: [],
  passwordResetRequests: [],
  adminAuditLogs: [],
  notificationLogs: [],
  adminMessages: [],
  adminUsers: [],
  feedback: [],
  activityNotifications: [],
  appVersionPolicy: {
    latestVersion: defaultAppLatestVersion,
    minimumSupportedVersion: defaultAppMinimumSupportedVersion,
    updateUrl: process.env.APP_UPDATE_URL?.trim() || '',
    releaseNotes: process.env.APP_UPDATE_NOTES?.trim() || '',
    forceUpdate: process.env.APP_FORCE_UPDATE === 'true',
  },
};

const dataStoreConfig = {
  driver: process.env.DATA_STORE_DRIVER?.trim() || 'mongo_document',
  uri: process.env.MONGODB_URI?.trim(),
  databaseName: process.env.MONGODB_DB?.trim() || 'hoomy',
  collectionName: process.env.MONGODB_COLLECTION?.trim() || 'app_state',
  documentId: process.env.MONGODB_DOCUMENT_ID?.trim() || 'main',
  mysqlUrl: process.env.MYSQL_URL?.trim() || process.env.DATABASE_URL?.trim(),
  allowMessageCountDrop: process.env.ALLOW_MESSAGE_COUNT_DROP === 'true',
};
const locationCipher = createLocationCipher(process.env, {
  required: process.env.NODE_ENV === 'production' || Boolean(dataStoreConfig.uri || dataStoreConfig.mysqlUrl),
});
let mongoClient = null;
let dataCollection = null;
let mongoDatabase = null;
let mysqlPool = null;
let dataStoreReady = false;
let persistTimer = null;
let persistChain = Promise.resolve();
const arrayDataKeys = Object.keys(db).filter((key) => Array.isArray(db[key]));
const objectDataKeys = Object.keys(db).filter((key) => !Array.isArray(db[key]));

function recordIdFor(key, item, index) {
  return idOf(item?.id) || idOf(item?._id) || `${key}-${index}`;
}

function storedRecord(item, key, index) {
  return {
    ...item,
    _id: recordIdFor(key, item, index),
    __order: index,
  };
}

function publicStoredRecord(item) {
  const { _id: _storedId, __order: _order, ...record } = item;
  return record;
}

function loadDbState(state = {}) {
  state = locationCipher.decryptState(state);
  for (const key of Object.keys(db)) {
    if (Array.isArray(state[key])) {
      db[key] = state[key];
    } else if (
      state[key] &&
      typeof state[key] === 'object' &&
      !Array.isArray(db[key]) &&
      typeof db[key] === 'object'
    ) {
      Object.assign(db[key], state[key]);
    }
  }
  normalizeAppVersionPolicy();
}

function normalizeAppVersionPolicy() {
  if (!db.appVersionPolicy.latestVersion) {
    db.appVersionPolicy.latestVersion = defaultAppLatestVersion;
  }
  if (
    !process.env.APP_LATEST_VERSION &&
    db.appVersionPolicy.latestVersion === legacyDefaultAppLatestVersion &&
    !db.appVersionPolicy.updatedAt
  ) {
    db.appVersionPolicy.latestVersion = defaultAppLatestVersion;
  }
  if (db.appVersionPolicy.minimumSupportedVersion == null) {
    db.appVersionPolicy.minimumSupportedVersion = defaultAppMinimumSupportedVersion;
  }
  if (db.appVersionPolicy.updateUrl == null) db.appVersionPolicy.updateUrl = '';
  if (db.appVersionPolicy.releaseNotes == null) db.appVersionPolicy.releaseNotes = '';
  db.appVersionPolicy.forceUpdate = db.appVersionPolicy.forceUpdate === true;
}

function dbSnapshot() {
  return Object.fromEntries(
    Object.keys(db).map((key) => [key, Array.isArray(db[key]) ? [...db[key]] : db[key]])
  );
}

async function connectDataStore() {
  if (dataStoreConfig.driver === 'mysql') {
    await connectMysqlDataStore();
    return;
  }

  if (!dataStoreConfig.uri) {
    if (process.env.NODE_ENV === 'production') throw new Error('MONGODB_URI is required in production');
    console.warn('MongoDB is not configured. Data will be stored in memory only.');
    return;
  }
  mongoClient = new MongoClient(dataStoreConfig.uri);
  await mongoClient.connect();
  mongoDatabase = mongoClient.db(dataStoreConfig.databaseName);

  if (dataStoreConfig.driver === 'mongo_collections') {
    await loadMongoCollectionsDataStore();
    dataStoreReady = true;
    return;
  }

  dataCollection = mongoDatabase.collection(dataStoreConfig.collectionName);

  const saved = await dataCollection.findOne({ _id: dataStoreConfig.documentId });
  if (saved?.state) {
    loadDbState(saved.state);
    console.log('Loaded Hoomy data from MongoDB', {
      database: dataStoreConfig.databaseName,
      collection: dataStoreConfig.collectionName,
      users: db.users.length,
      houses: db.houses.length,
    });
  } else {
    await persistDbNow();
    console.log('Initialized empty Hoomy data document in MongoDB', {
      database: dataStoreConfig.databaseName,
      collection: dataStoreConfig.collectionName,
    });
  }
  dataStoreReady = true;
}

async function loadMongoCollectionsDataStore() {
  for (const key of arrayDataKeys) {
    const records = await mongoDatabase
      .collection(key)
      .find({})
      .sort({ __order: 1, createdAt: 1 })
      .toArray();
    db[key] = locationCipher.decryptState(records.map(publicStoredRecord));
  }
  for (const key of objectDataKeys) {
    const saved = await mongoDatabase.collection('app_meta').findOne({ _id: key });
    if (saved?.value && typeof saved.value === 'object') {
      db[key] = { ...db[key], ...locationCipher.decryptState(saved.value) };
    }
  }
  const totalRecords = arrayDataKeys.reduce((sum, key) => sum + db[key].length, 0);
  if (totalRecords === 0) {
    const legacy = await mongoDatabase
      .collection(dataStoreConfig.collectionName)
      .findOne({ _id: dataStoreConfig.documentId });
    if (legacy?.state) {
      loadDbState(legacy.state);
      await persistDbNow();
      console.log('Migrated legacy app_state document into MongoDB collections');
    }
  }
  normalizeAppVersionPolicy();
  console.log('Loaded Hoomy data from MongoDB collections', {
    database: dataStoreConfig.databaseName,
    users: db.users.length,
    houses: db.houses.length,
    messages: db.messages.length,
  });
}

async function connectMysqlDataStore() {
  if (!dataStoreConfig.mysqlUrl) {
    if (process.env.NODE_ENV === 'production') throw new Error('MYSQL_URL is required in production');
    console.warn('MySQL is not configured. Data will be stored in memory only.');
    return;
  }
  const mysql = await import('mysql2/promise');
  mysqlPool = mysql.createPool(dataStoreConfig.mysqlUrl);
  await ensureMysqlSchema();
  await loadMysqlDataStore();
  dataStoreReady = true;
}

async function ensureMysqlSchema() {
  const connection = await mysqlPool.getConnection();
  try {
    for (const key of arrayDataKeys) {
      await connection.execute(`
        CREATE TABLE IF NOT EXISTS \`${key}\` (
          id VARCHAR(191) NOT NULL PRIMARY KEY,
          sort_order INT NOT NULL DEFAULT 0,
          data JSON NOT NULL,
          updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);
    }
    await connection.execute(`
      CREATE TABLE IF NOT EXISTS app_meta (
        id VARCHAR(191) NOT NULL PRIMARY KEY,
        data JSON NOT NULL,
        updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);
  } finally {
    connection.release();
  }
}

async function loadMysqlDataStore() {
  for (const key of arrayDataKeys) {
    const [rows] = await mysqlPool.query(
      `SELECT data FROM \`${key}\` ORDER BY sort_order ASC`
    );
    db[key] = locationCipher.decryptState(rows.map((row) =>
      typeof row.data === 'string' ? JSON.parse(row.data) : row.data
    ));
  }
  const [metaRows] = await mysqlPool.query('SELECT id, data FROM app_meta');
  for (const row of metaRows) {
    if (!objectDataKeys.includes(row.id)) continue;
    const value = typeof row.data === 'string' ? JSON.parse(row.data) : row.data;
    db[row.id] = { ...db[row.id], ...locationCipher.decryptState(value) };
  }
  normalizeAppVersionPolicy();
  console.log('Loaded Hoomy data from MySQL tables', {
    users: db.users.length,
    houses: db.houses.length,
    messages: db.messages.length,
  });
}

function persistDb() {
  if (!dataCollection && !mongoDatabase && !mysqlPool) return;
  clearTimeout(persistTimer);
  persistTimer = setTimeout(() => {
    persistDbNow().catch((error) => {
      console.warn('MongoDB persistence failed', {
        message: error.message,
      });
    });
  }, 25);
}

const mongoIncrementalStore = createMongoIncrementalStore({
  encryptState: locationCipher.encryptState,
  recordIdFor,
  allowMessageCountDrop: dataStoreConfig.allowMessageCountDrop,
});

async function persistDbNow() {
  if (!dataCollection && !mongoDatabase && !mysqlPool) return;
  // Capture now, including nested fields, so queued updates cannot mutate an
  // earlier write. Compare and commit inside the queue to preserve ordering.
  const state = structuredClone(dbSnapshot());
  persistChain = persistChain.catch(() => {}).then(() =>
    dataStoreConfig.driver === 'mysql'
      ? persistMysqlSnapshot(locationCipher.encryptState(state))
      : mongoIncrementalStore.persist(state, {
          document: dataStoreConfig.driver === 'mongo_collections' ? null : dataCollection,
          database: mongoDatabase,
          documentId: dataStoreConfig.documentId,
        })
  );
  await persistChain;
}
async function persistMysqlSnapshot(state) {
  const connection = await mysqlPool.getConnection();
  try {
    await connection.beginTransaction();
    for (const key of arrayDataKeys) {
      await connection.query(`DELETE FROM \`${key}\``);
      const records = state[key] || [];
      for (let index = 0; index < records.length; index += 1) {
        const item = records[index];
        await connection.execute(
          `INSERT INTO \`${key}\` (id, sort_order, data) VALUES (?, ?, ?)`,
          [recordIdFor(key, item, index), index, JSON.stringify(item)]
        );
      }
    }
    for (const key of objectDataKeys) {
      await connection.execute(
        'REPLACE INTO app_meta (id, data) VALUES (?, ?)',
        [key, JSON.stringify(state[key])]
      );
    }
    await connection.commit();
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

const defaultNotificationPreferences = {
  needAlerts: true,
  emergencyAlerts: true,
  chatMessages: true,
};

const notificationChannels = {
  emergencyAlerts: 'hoomy_emergency_alerts_alarm_v2',
  needAlerts: 'hoomy_need_alerts_high_v2',
  chatMessages: 'hoomy_chat_messages_default_v4',
  reminders: 'hoomy_reminders_alarm_v1',
};
const allowedMessageReactions = ['❤️', '😂', '👍', '🙏', '😮', '😢'];

const adminDashboardToken = process.env.ADMIN_DASHBOARD_TOKEN?.trim();
const fallbackAdminDashboardToken =
  process.env.NODE_ENV === 'production' ? null : 'dev-admin-token';
function normalize(value) {
  return value?.toString().trim().toLowerCase() || '';
}

function publicUser(user) {
  const { passwordHash, firebasePhoneUid, verifiedPhone, phoneResetAuthTime, authVersion, fcmTokens, fcmTokenLanguages, supportRecovery, supportRecoveryHistory, ...safeUser } = user;
  return {
    ...safeUser,
    notificationPreferences: {
      ...defaultNotificationPreferences,
      ...(safeUser.notificationPreferences || {}),
    },
  };
}

function findUserByIdentity({ email, phone, childName }) {
  const normalizedEmail = normalize(email);
  const normalizedPhone = normalize(phone);
  const normalizedChildName = normalize(childName);

  return db.users.find((user) => {
    return (
      (normalizedEmail && normalize(user.email) === normalizedEmail) ||
      (normalizedPhone && normalize(user.phone) === normalizedPhone) ||
      (normalizedChildName && user.childMode && normalize(user.name) === normalizedChildName)
    );
  });
}

function sign(user) {
  return jwt.sign({ userId: user.id, authVersion: user.authVersion || 0 }, jwtSecret, { expiresIn: '30d' });
}

function signAdmin(admin) {
  return jwt.sign(
    {
      admin: true,
      adminId: admin.id,
      role: admin.role,
      bootstrap: admin.bootstrap === true,
    },
    jwtSecret,
    { expiresIn: '12h' }
  );
}

const superAdminPermissions = ['all', 'reminders:delete', 'reminders:stop', 'subscriptions:manage'];

function adminPermissions(admin) {
  const permissions = Array.isArray(admin.permissions) ? admin.permissions : [];
  if (admin.role === 'super_admin') {
    return [...new Set([...superAdminPermissions, ...permissions])];
  }
  return permissions;
}

function publicAdmin(admin) {
  return {
    id: admin.id,
    name: admin.name,
    email: admin.email || null,
    role: admin.role,
    status: admin.status || 'active',
    permissions: adminPermissions(admin),
    createdAt: admin.createdAt || null,
    lastLoginAt: admin.lastLoginAt || null,
  };
}

function requireAuth(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) return res.status(401).json({ message: 'Missing token' });

  try {
    const payload = jwt.verify(token, jwtSecret);
    const user = db.users.find((item) => item.id === payload.userId);
    if (!user || (payload.authVersion || 0) !== (user.authVersion || 0) ||
        ['suspended', 'disabled', 'deleted'].includes(user.status)) return res.status(401).json({ message: 'Invalid token' });
    req.user = user;
    next();
  } catch {
    res.status(401).json({ message: 'Invalid token' });
  }
}

const dashboardSessions = new Map();
const dashboardSessionLifetime = 12 * 60 * 60 * 1000;
const dashboardCookie = 'hoomy_admin_session';
const dashboardCookieOptions = { httpOnly: true, sameSite: 'strict', path: '/api/admin' };

setInterval(() => {
  for (const [id, session] of dashboardSessions) {
    if (session.expiresAt <= Date.now()) dashboardSessions.delete(id);
  }
}, 60_000).unref();

function dashboardSessionId(req) {
  return /(?:^|;\s*)hoomy_admin_session=([a-f0-9]{64})(?=;|$)/.exec(req.headers.cookie || '')?.[1];
}

function dashboardRequest(req) {
  return req.get('X-Hoomy-Dashboard') === '1' &&
    [undefined, 'same-origin'].includes(req.get('Sec-Fetch-Site'));
}

function respondToAdminLogin(req, res, admin) {
  const token = signAdmin(admin);
  res.set('Cache-Control', 'no-store');
  if (!req.get('X-Hoomy-Dashboard')) return res.json({ token, admin: publicAdmin(admin) });
  if (!dashboardRequest(req)) return res.status(403).json({ message: 'Dashboard origin rejected' });
  dashboardSessions.delete(dashboardSessionId(req));
  const id = randomBytes(32).toString('hex');
  dashboardSessions.set(id, { token, expiresAt: Date.now() + dashboardSessionLifetime });
  res.cookie(dashboardCookie, id, { ...dashboardCookieOptions, secure: req.secure || requireHttps, maxAge: dashboardSessionLifetime });
  return res.json({ admin: publicAdmin(admin) });
}

function requireAdmin(req, res, next) {
  const header = req.headers.authorization || '';
  const session = dashboardRequest(req) ? dashboardSessions.get(dashboardSessionId(req)) : null;
  const token = header.startsWith('Bearer ') ? header.slice(7) :
    session?.expiresAt > Date.now() ? session.token : null;
  const expectedToken = adminDashboardToken || fallbackAdminDashboardToken;
  if (!token) return res.status(401).json({ message: 'Missing admin session' });

  if (expectedToken && token === expectedToken) {
    req.adminActor = {
      id: 'dashboard-super-admin',
      name: 'Super Admin',
      role: 'super_admin',
      permissions: superAdminPermissions,
      bootstrap: true,
    };
    return next();
  }

  try {
    const payload = jwt.verify(token, jwtSecret);
    if (payload.admin !== true) return res.status(401).json({ message: 'Invalid admin session' });

    if (payload.bootstrap === true && payload.adminId === 'dashboard-super-admin') {
      req.adminActor = {
        id: 'dashboard-super-admin',
        name: 'Super Admin',
        role: 'super_admin',
        permissions: superAdminPermissions,
        bootstrap: true,
      };
      return next();
    }

    const admin = db.adminUsers.find((item) => item.id === payload.adminId);
    if (!admin || admin.status !== 'active') {
      return res.status(401).json({ message: 'Admin account is not active' });
    }
    req.adminActor = publicAdmin(admin);
    return next();
  } catch {
    return res.status(401).json({ message: 'Invalid admin session' });
  }
}

function requireSuperAdmin(req, res, next) {
  if (req.adminActor?.role !== 'super_admin') {
    return res.status(403).json({ message: 'Super admin permission is required' });
  }
  next();
}

function adminCan(actor, permission) {
  const permissions = adminPermissions(actor || {});
  return actor?.role === 'super_admin' || permissions.includes('all') || permissions.includes(permission);
}

function requireAdminPermission(permission) {
  return (req, res, next) => {
    if (!adminCan(req.adminActor, permission)) {
      return res.status(403).json({ message: `${permission} permission is required` });
    }
    next();
  };
}

function requireHouseMember(req, res, next) {
  const house = db.houses.find((item) => item.id === req.params.houseId);
  if (!house) return res.status(404).json({ message: 'House not found' });

  const membership = house.members.find((item) => item.userId === req.user.id);
  if (!membership) return res.status(403).json({ message: 'Not a house member' });

  req.house = house;
  req.membership = membership;
  next();
}

function houseState(house, userId) {
  return {
    house,
    houses: housesForUser(userId),
    user: familyMemberForHouse(house, db.users.find((user) => idOf(user.id) === idOf(userId)) || {}),
    members: houseMembers(house),
    alerts: houseAlerts(house),
    reminders: familyFeaturesAllowed(house) ? houseReminders(house) : [],
    messages: familyFeaturesAllowed(house) ? houseMessages(house) : [],
    shortcuts: houseShortcuts(house, userId),
  };
}

function unreadActivityCount(houseId, userId) {
  return db.activityNotifications.filter((item) => item.houseId === houseId && !(item.readBy || []).includes(userId)).length;
}

function createActivityNotification({ houseId, actorId, text, type = 'activity', targetId = null }) {
  const item = { id: uuid(), houseId, actorId, text, type, targetId, createdAt: new Date().toISOString(), readBy: [] };
  db.activityNotifications.push(item);
  persistDb();
  houseChannel(houseId).emit('activityNotificationCreated', item);
  return item;
}

function houseSummary(house, user) {
  const membership = house.members.find((member) => idOf(member.userId) === idOf(user.id));
  return {
    house,
    subscription: houseSubscription(house),
    unreadNotificationCount: unreadActivityCount(house.id, user.id),
    houses: housesForUser(user.id),
    user: familyMemberForHouse(house, {
      ...user,
      relation: membership?.relation || membership?.role || user.relation || 'Member',
    }),
  };
}

function houseMembers(house) {
  return house.members.map((member) => ({
    ...member,
    user: familyMemberForHouse(house, db.users.find((user) => idOf(user.id) === idOf(member.userId)) || {}),
  }));
}

function houseAlerts(house) {
  return db.alerts.filter((item) => idOf(item.houseId) === idOf(house.id));
}

function houseReminders(house) {
  return db.reminders.filter((item) =>
    idOf(item.houseId) === idOf(house.id) &&
    !item.deletedAt &&
    !item.stoppedAt
  );
}

function adminHouseReminders(house) {
  return db.reminders.filter((item) => idOf(item.houseId) === idOf(house.id));
}

function messageForClient(message) {
  if (!message) return message;
  const {
    audioBase64: _audioBase64,
    imageBase64: _imageBase64,
    ...safeMessage
  } = message;
  return {
    ...safeMessage,
    audioUrl: message.audioUrl || null,
    imageUrl: message.imageUrl || null,
    audioSizeBytes: message.audioSizeBytes || null,
    imageSizeBytes: message.imageSizeBytes || null,
  };
}

function houseMessages(house, options = {}) {
  return houseMessagePage(house, options).messages;
}

function houseMessagePage(house, options = {}) {
  const limit = parseMessageLimit(options.limit);
  const before = parseMessageBefore(options.before);
  const beforeId = options.beforeId?.toString() || '';
  const filtered = db.messages
    .filter((item) => {
      if (item.system) return false;
      if (idOf(item.houseId) !== idOf(house.id)) return false;
      if (!before) return true;
      const itemTime = new Date(item.createdAt).getTime();
      const beforeTime = before.getTime();
      if (itemTime < beforeTime) return true;
      if (itemTime > beforeTime || !beforeId) return false;
      return compareMessagesDescending(item, { id: beforeId, createdAt: before }) > 0;
    })
    .sort(compareMessagesDescending);
  const page = filtered.slice(0, limit + 1);
  return {
    messages: page
      .slice(0, limit)
      .reverse()
      .map(messageForClient),
    hasMore: page.length > limit,
  };
}

function parseMessageLimit(value) {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return 30;
  return Math.min(parsed, 50);
}

function parseMessageBefore(value) {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function compareMessagesDescending(a, b) {
  const aTime = dateMs(a.createdAt);
  const bTime = dateMs(b.createdAt);
  const timeDiff = bTime - aTime;
  if (timeDiff !== 0) return timeDiff;
  return idOf(b.id).localeCompare(idOf(a.id));
}

function alertBoughtMessage(alert, buyer, bought = {}) {
  const details = [
    cleanDetail('Note', alert.note),
    cleanDetail('Requested quantity', alert.quantity),
    cleanDetail('Bought quantity', bought.quantity),
    cleanDetail('Price', bought.price),
    cleanDetail('Done note', bought.note),
  ].filter(Boolean);
  const lines = [`${alert.title} has been done by ${buyer.name}.`];
  if (details.length > 0) lines.push(...details);
  return lines.join('\n');
}

function cleanDetail(label, value) {
  const text = value?.toString().trim();
  return text ? `${label}: ${text}` : null;
}

function houseShortcuts(house, userId) {
  return db.shortcuts.filter((item) => idOf(item.houseId) === idOf(house.id) && (!userId || idOf(item.createdBy) === idOf(userId)));
}

function adminListQuery(query) {
  const limit = Math.min(Math.max(Number.parseInt(query.limit, 10) || 25, 1), 100);
  const offset = Math.max(Number.parseInt(query.offset, 10) || 0, 0);
  const search = normalize(query.search);
  const status = normalize(query.status);
  return { limit, offset, search, status };
}

function paginate(items, { limit, offset }) {
  return {
    items: items.slice(offset, offset + limit),
    total: items.length,
    limit,
    offset,
    nextOffset: offset + limit < items.length ? offset + limit : null,
  };
}

function matchesSearch(values, search) {
  if (!search) return true;
  return values.some((value) => normalize(value).includes(search));
}

function dateMs(value) {
  const parsed = new Date(value || 0).getTime();
  return Number.isNaN(parsed) ? 0 : parsed;
}

function houseForId(houseId) {
  return db.houses.find((house) => idOf(house.id) === idOf(houseId));
}

function userForId(userId) {
  return db.users.find((user) => idOf(user.id) === idOf(userId));
}

function updateUserClientInfo(user, { appVersion, platform } = {}) {
  if (!user) return false;
  let changed = false;
  const cleanAppVersion = appVersion?.toString().trim();
  const cleanPlatform = platform?.toString().trim();
  if (cleanAppVersion && user.lastAppVersion !== cleanAppVersion) {
    user.lastAppVersion = cleanAppVersion;
    changed = true;
  }
  if (cleanPlatform && user.lastPlatform !== cleanPlatform) {
    user.lastPlatform = cleanPlatform;
    changed = true;
  }
  const now = new Date().toISOString();
  user.lastActiveAt = now;
  user.updatedAt = now;
  return true;
}

function adminUserSummary(user) {
  return {
    id: user.id, name: user.name || 'Unnamed user',
    houseCount: housesForUser(user.id).length,
    status: user.status || 'active',
    lastAppVersion: user.lastAppVersion || null,
    lastPlatform: user.lastPlatform || null,
  };
}

function houseSubscription(house) {
  const paidUntil = house.subscriptionPaidUntil || null;
  return { active: paidUntil !== null && Date.parse(paidUntil) > Date.now(), paidUntil,
    enforced: process.env.REQUIRE_FAMILY_SUBSCRIPTION !== 'false' };
}

function familyFeaturesAllowed(house) {
  return process.env.REQUIRE_FAMILY_SUBSCRIPTION === 'false' || (house != null && houseSubscription(house).active);
}

function requireFamilySubscription(req, res, next) {
  if (!familyFeaturesAllowed(req.house)) {
    return res.status(402).json({ code: 'family_subscription_required', message: 'An active Hoomy Family Plan is required. Open the plan on Home to contact support.' });
  }
  next();
}

function familyMemberForHouse(house, user) {
  const value = publicUser(user);
  return familyFeaturesAllowed(house) ? value : { ...value, lastLocation: null, locationStatusUpdatedAt: null };
}

app.get('/houses/:houseId/subscription', requireAuth, requireHouseMember, (req, res) => {
  res.json(houseSubscription(req.house));
});

app.patch('/admin/houses/:houseId/subscription', requireAdmin, requireAdminPermission('subscriptions:manage'), asyncRoute(async (req, res) => {
  if (req.adminActor.role !== 'super_admin') return res.status(403).json({ message: 'Super admin required' });
  const house = houseForId(req.params.houseId);
  if (!house) return res.status(404).json({ message: 'House not found' });
  const paidUntil = req.body.paidUntil;
  const expiry = typeof paidUntil === 'string' ? Date.parse(paidUntil) : NaN;
  if (paidUntil !== null && (!Number.isFinite(expiry) || expiry <= Date.now())) {
    return res.status(400).json({ message: 'Choose a future expiry date or clear the subscription.' });
  }
  house.subscriptionPaidUntil = paidUntil === null ? null : new Date(expiry).toISOString();
  recordAdminAction(req, 'house.subscription.updated', { type: 'house', id: house.id,
    description: house.subscriptionPaidUntil ? `Subscription set through ${house.subscriptionPaidUntil}` : 'Subscription cleared' });
  await persistDbNow();
  houseChannel(house.id).emit('familySubscriptionChanged', { houseId: house.id });
  res.json(houseSubscription(house));
}));

function adminHouseSummary(house) {
  const alerts = houseAlerts(house);
  const reminders = houseReminders(house);
  const messages = houseMessages(house, { limit: 5 });
  return {
    ...house,
    membersCount: house.members.length,
    subscription: houseSubscription(house),
    openNeedsCount: alerts.filter((alert) => alert.status !== 'bought').length,
    urgentNeedsCount: alerts.filter((alert) => alert.emergency === true).length,
    remindersCount: reminders.length,
    recentMessagesCount: messages.length,
    status: house.status || 'active',
  };
}

function adminAlertSummary(alert) {
  const house = houseForId(alert.houseId);
  const creator = userForId(alert.createdBy);
  return {
    ...alert,
    houseName: house?.name || 'Unknown house',
    requesterName: creator?.name || 'Former member',
    completedByName: alert.bought ? userForId(alert.bought.by)?.name || alert.bought.byName || 'Former member' : null,
  };
}

function adminMessageSummary(message) {
  const house = houseForId(message.houseId);
  const sender = userForId(message.senderId);
  const reported = message.reported === true || message.flagged === true;
  return {
    ...messageForClient(message),
    houseName: house?.name || 'Unknown house',
    senderName: sender?.name || 'Former member',
    moderationStatus: message.moderationStatus || (reported ? 'reported' : 'normal'),
    risk: reported ? 'Needs review' : message.system ? 'System' : 'Normal',
  };
}

function adminReminderSummary(reminder) {
  const house = houseForId(reminder.houseId);
  const creator = userForId(reminder.createdBy);
  const state = reminder.deletedAt ? 'deleted' : reminder.stoppedAt ? 'stopped' : 'active';
  return {
    ...reminder,
    houseName: house?.name || 'Unknown house',
    creatorName: creator?.name || 'Former member',
    state,
    deliveryStatus: reminder.deliveryStatus || (state === 'active' ? 'scheduled' : state),
  };
}

function adminOverview() {
  const openNeeds = db.alerts.filter((alert) => alert.status !== 'bought');
  const todayStart = new Date();
  todayStart.setHours(0, 0, 0, 0);
  const messagesToday = db.messages.filter((message) => dateMs(message.createdAt) >= todayStart.getTime());
  return {
    metrics: {
      totalUsers: db.users.length,
      activeHouses: db.houses.filter((house) => house.status !== 'archived').length,
      openNeeds: openNeeds.length,
      urgentNeeds: openNeeds.filter((alert) => alert.emergency === true).length,
      reminders: db.reminders.length,
      messagesToday: messagesToday.length,
      shortcuts: db.shortcuts.length,
    },
    health: adminHealth(),
    recentActivity: recentAdminActivity(),
  };
}

function adminHealth() {
  return {
    api: 'healthy',
    databaseConfigured: Boolean(dataStoreConfig.uri),
    databaseReady: dataStoreReady,
    firebaseAdminConfigured: Boolean(firebaseMessaging),
    latestVersion: db.appVersionPolicy.latestVersion,
    minimumSupportedVersion: db.appVersionPolicy.minimumSupportedVersion,
  };
}

function recentAdminActivity() {
  const systemEvents = [
    ...db.alerts.map((alert) => ({
      id: alert.id,
      type: alert.status === 'bought' ? 'need.done' : 'need.created',
      description: 'Household request activity',
      at: alert.bought?.at || alert.createdAt,
      tone: alert.emergency ? 'danger' : 'info',
    })),
    ...db.messages.slice(-20).map((message) => ({
      id: message.id,
      type: message.system ? 'message.system' : 'message.created',
      description: 'Household message activity',
      at: message.createdAt,
      tone: message.system ? 'warning' : 'success',
    })),
...db.adminAuditLogs.map((entry) => ({ ...entry, description: entry.type || 'Admin action' })),
  ];
  return systemEvents.sort((a, b) => dateMs(b.at) - dateMs(a.at)).slice(0, 20);
}

function recordAdminAction(req, action, target = {}) {
  const entry = {
    id: uuid(),
    type: action,
    description: target.description || action,
    actorId: req.adminActor?.id || 'dashboard',
    actorName: req.adminActor?.name || 'Dashboard Admin',
    targetType: target.type || null,
    targetId: target.id || null,
    at: new Date().toISOString(),
    tone: target.tone || 'info',
  };
  db.adminAuditLogs.unshift(entry);
  db.adminAuditLogs = db.adminAuditLogs.slice(0, 500);
  persistDb();
  return entry;
}

function firstHouseForUser(userId) {
  return db.houses.find((house) => house.members.some((member) => member.userId === userId));
}

function housesForUser(userId) {
  return db.houses.filter((house) => house.members.some((member) => idOf(member.userId) === idOf(userId)));
}

function authState(user, extra = {}) {
  const house = firstHouseForUser(user.id);
  return {
    ...extra,
    user: publicUser(user),
    houses: housesForUser(user.id),
    ...(house ? houseState(house, user.id) : {}),
  };
}

async function createHouseMessage({
  houseId,
  senderId,
  text,
  system = false,
  notify = true,
  replyToMessageId = null,
  audio = false,
  audioBase64 = null,
  audioUrl = null,
  audioStoragePath = null,
  audioSizeBytes = null,
  audioStorageDriver = null,
  audioMimeType = null,
  audioDurationSeconds = null,
  image = false,
  imageBase64 = null,
  imageUrl = null,
  imageStoragePath = null,
  imageSizeBytes = null,
  imageStorageDriver = null,
  imageMimeType = null,
  encryptedText = null,
  encryptionNonce = null,
  encryptionAlgorithm = null,
  encryptionVersion = null,
  notificationBody = null,
}) {
  if (system) {
    const notification = createActivityNotification({ houseId, actorId: senderId, text });
    await persistDbNow();
    return notification;
  }
  const replyTo = replyToMessageId
    ? db.messages.find((item) => item.houseId === houseId && item.id === replyToMessageId)
    : null;
  const message = {
    id: uuid(),
    houseId,
    text,
    senderId,
    system,
    receivedBy: [senderId],
    seenBy: [],
    reactions: [],
    replyToMessageId: replyTo?.id || null,
    replyToSenderId: replyTo?.senderId || null,
    replyToText: replyTo?.text || null,
    replyToEncryptedText: replyTo?.encryptedText || null,
    replyToEncryptionNonce: replyTo?.encryptionNonce || null,
    replyToEncryptionAlgorithm: replyTo?.encryptionAlgorithm || null,
    replyToEncryptionVersion: replyTo?.encryptionVersion || null,
    edited: false,
    editedAt: null,
    audio: Boolean(audio),
    audioBase64: null,
    audioUrl: audio ? audioUrl : null,
    audioStoragePath: audio ? audioStoragePath : null,
    audioSizeBytes: audio ? audioSizeBytes : null,
    audioStorageDriver: audio ? audioStorageDriver : null,
    audioMimeType: audio ? audioMimeType : null,
    audioDurationSeconds: audio ? audioDurationSeconds : null,
    image: Boolean(image),
    imageBase64: null,
    imageUrl: image ? imageUrl : null,
    imageStoragePath: image ? imageStoragePath : null,
    imageSizeBytes: image ? imageSizeBytes : null,
    imageStorageDriver: image ? imageStorageDriver : null,
    imageMimeType: image ? imageMimeType : null,
    encryptedText,
    encryptionNonce,
    encryptionAlgorithm,
    encryptionVersion,
    createdAt: new Date().toISOString(),
  };
  db.messages.push(message);
  await persistDbNow();
  houseChannel(houseId).emit('messageCreated', messageForClient(message));
  const house = db.houses.find((item) => item.id === houseId);
  const sender = db.users.find((item) => item.id === senderId);
  if (house && notify) {
    sendMessagePush({ house, message, sender, bodyOverride: notificationBody }).catch((error) => {
      console.warn('Message push failed:', error.message);
    });
  }
  return message;
}

function markMessageReceived(message, userId) {
  message.receivedBy = Array.isArray(message.receivedBy) ? message.receivedBy : [];
  if (!message.receivedBy.some((id) => idOf(id) === idOf(userId))) {
    message.receivedBy.push(userId);
  }
}

function markMessageSeen(message, userId) {
  markMessageReceived(message, userId);
  message.seenBy = Array.isArray(message.seenBy) ? message.seenBy : [];
  if (!message.seenBy.some((id) => idOf(id) === idOf(userId))) {
    message.seenBy.push(userId);
  }
}

function setMessageReaction(message, userId, emoji) {
  message.reactions = Array.isArray(message.reactions) ? message.reactions : [];
  message.reactions = message.reactions.filter((reaction) => idOf(reaction.userId) !== idOf(userId));
  if (emoji) {
    message.reactions.push({
      userId,
      emoji,
      reactedAt: new Date().toISOString(),
    });
  }
}

function removeBadPushTokens(tokens, response) {
  let removedAny = false;
  response.responses.forEach((item, index) => {
    if (!item.success && item.error?.code?.includes('registration-token')) {
      const badToken = tokens[index];
      db.users.forEach((user) => {
        if ((user.fcmTokens || []).includes(badToken)) removedAny = true;
        user.fcmTokens = (user.fcmTokens || []).filter((token) => token !== badToken);
      });
    }
  });
  if (removedAny) persistDb();
}

function idOf(value) {
  return value == null ? '' : value.toString();
}

function mediaExtensionForMime(mimeType = '') {
  const normalized = mimeType.toLowerCase();
  if (normalized.includes('png')) return 'png';
  if (normalized.includes('webp')) return 'webp';
  if (normalized.includes('gif')) return 'gif';
  if (normalized.includes('mp4')) return 'm4a';
  if (normalized.includes('mpeg')) return 'mp3';
  if (normalized.includes('ogg')) return 'ogg';
  if (normalized.includes('wav')) return 'wav';
  return normalized.startsWith('audio/') ? 'm4a' : 'jpg';
}

function r2Endpoint() {
  return r2Config.endpoint || (r2Config.accountId
    ? `https://${r2Config.accountId}.r2.cloudflarestorage.com`
    : null);
}

function getR2Client() {
  if (r2Client) return r2Client;
  const endpoint = r2Endpoint();
  if (!r2Config.bucket || !endpoint || !r2Config.accessKeyId || !r2Config.secretAccessKey) {
    const error = new Error('R2 media storage is not fully configured');
    error.statusCode = 500;
    throw error;
  }

  r2Client = new S3Client({
    region: 'auto',
    endpoint,
    credentials: {
      accessKeyId: r2Config.accessKeyId,
      secretAccessKey: r2Config.secretAccessKey,
    },
  });
  return r2Client;
}

function publicR2MediaUrl(objectKey) {
  if (!r2Config.publicBaseUrl) {
    const error = new Error('R2_PUBLIC_BASE_URL is required so the app can read uploaded media');
    error.statusCode = 500;
    throw error;
  }
  return `${r2Config.publicBaseUrl}/${objectKey.split('/').map(encodeURIComponent).join('/')}`;
}

function createMediaObjectKey({ houseId, type, mimeType }) {
  const extension = mediaExtensionForMime(mimeType);
  return `${idOf(houseId)}/${Date.now()}-${uuid()}.${extension}`;
}

function requireR2MediaStorage() {
  if (mediaStorageDriver !== 'r2') {
    const error = new Error('Direct media upload requires MEDIA_STORAGE_DRIVER=r2');
    error.statusCode = 500;
    throw error;
  }
  getR2Client();
}

function sanitizeUploadedMedia({ url, storagePath, sizeBytes, mimeType, type, houseId }) {
  const cleanStoragePath = storagePath?.toString().trim() || '';
  const cleanUrl = url?.toString().trim() || '';
  const expectedBaseUrl = r2Config.publicBaseUrl?.replace(/\/+$/, '');
  const cleanMimeType = mimeType?.toString().trim() || (type === 'audio' ? 'audio/mp4' : 'image/jpeg');
  const parsedSize = Number(sizeBytes);

  if (!cleanStoragePath || !cleanStoragePath.startsWith(`${idOf(houseId)}/`)) {
    const error = new Error('Uploaded media path is invalid');
    error.statusCode = 400;
    throw error;
  }
  if (!expectedBaseUrl || !cleanUrl.startsWith(`${expectedBaseUrl}/`)) {
    const error = new Error('Uploaded media URL is invalid');
    error.statusCode = 400;
    throw error;
  }
  if (!Number.isFinite(parsedSize) || parsedSize <= 0) {
    const error = new Error('Uploaded media size is invalid');
    error.statusCode = 400;
    throw error;
  }

  return {
    url: cleanUrl,
    storagePath: cleanStoragePath,
    sizeBytes: Math.round(parsedSize),
    mimeType: cleanMimeType,
    type,
    storageDriver: 'r2',
  };
}

async function validateUploadedR2Media(media) {
  requireR2MediaStorage();
  const response = await getR2Client().send(new HeadObjectCommand({
    Bucket: r2Config.bucket,
    Key: media.storagePath,
  }));
  const remoteSize = Number(response.ContentLength);
  if (Number.isFinite(remoteSize) && remoteSize > 0 && remoteSize !== media.sizeBytes) {
    const error = new Error('Uploaded media size does not match');
    error.statusCode = 400;
    throw error;
  }
  return {
    ...media,
    sizeBytes: Number.isFinite(remoteSize) && remoteSize > 0 ? remoteSize : media.sizeBytes,
    mimeType: response.ContentType || media.mimeType,
  };
}

async function storeMessageMedia({ base64, mimeType, houseId, type }) {
  const cleanBase64 = base64?.toString().replace(/^data:[^;]+;base64,/, '') || '';
  const buffer = Buffer.from(cleanBase64, 'base64');
  if (buffer.length === 0) {
    const error = new Error('Media data is empty');
    error.statusCode = 400;
    throw error;
  }

  const objectKey = createMediaObjectKey({ houseId, type, mimeType });
  if (mediaStorageDriver === 'r2') {
    await getR2Client().send(new PutObjectCommand({
      Bucket: r2Config.bucket,
      Key: objectKey,
      Body: buffer,
      ContentType: mimeType,
      CacheControl: 'public, max-age=2592000, immutable',
    }));
    return {
      url: publicR2MediaUrl(objectKey),
      storagePath: objectKey,
      sizeBytes: buffer.length,
      mimeType,
      type,
      storageDriver: 'r2',
    };
  }

  const folder = path.join(mediaStorageDir, idOf(houseId));
  await fs.mkdir(folder, { recursive: true });
  const fileName = path.basename(objectKey);
  const filePath = path.join(folder, fileName);
  await fs.writeFile(filePath, buffer);

  return {
    url: `${mediaPublicPath}/${encodeURIComponent(idOf(houseId))}/${encodeURIComponent(fileName)}`,
    storagePath: path.relative(mediaStorageDir, filePath).replace(/\\/g, '/'),
    sizeBytes: buffer.length,
    mimeType,
    type,
    storageDriver: 'local',
  };
}

function tokensForUsers(users) {
  return users.flatMap((user) =>
    (user.fcmTokens || []).map((token) => ({
      token,
      userId: idOf(user.id),
      userName: user.name,
      languageCode: user.fcmTokenLanguages?.[token] || 'en',
    }))
  );
}

function logPushResult(type, response, extra = {}) {
  console.log(`${type} push result`, {
    successCount: response.successCount,
    failureCount: response.failureCount,
    ...extra,
  });
}

function logPushFailures(type, response, tokenOwners) {
  response.responses.forEach((item, index) => {
    if (item.success) return;
    const owner = tokenOwners[index] || {};
    console.warn(`${type} push token failed`, {
      userId: owner.userId,
      userName: owner.userName,
      tokenPrefix: owner.token ? owner.token.slice(0, 12) : '',
      code: item.error?.code,
      message: item.error?.message,
    });
  });
}

function pushDeliveryLog(response, tokenOwners) {
  return (response.responses || []).map((item, index) => {
    const owner = tokenOwners[index] || {};
    return {
      userId: owner.userId || null,
      userName: owner.userName || 'Unknown user',
      tokenPrefix: owner.token ? owner.token.slice(0, 12) : '',
      status: item.success ? 'success' : 'failed',
      code: item.error?.code || null,
      message: item.error?.message || null,
    };
  });
}

function recordNotificationLog(entry) {
  const normalized = {
    id: uuid(),
    at: new Date().toISOString(),
    type: entry.type || 'notification',
    title: entry.title || 'Notification',
    body: entry.body || '',
    status: entry.status || 'success',
    summary: entry.summary || '',
    recipientCount: entry.recipientCount || 0,
    tokenCount: entry.tokenCount || 0,
    successCount: entry.successCount || 0,
    failureCount: entry.failureCount || 0,
    deliveryLog: entry.deliveryLog || [],
    meta: entry.meta || {},
  };
  db.notificationLogs.unshift(normalized);
  db.notificationLogs = db.notificationLogs.slice(0, 500);
  persistDb();
  return normalized;
}

function recordNotificationResponse({ type, title, body, response, tokenOwners, recipientCount, meta = {} }) {
  return recordNotificationLog({
    type,
    title,
    body,
    status: response.failureCount > 0 ? 'warning' : 'success',
    summary: `${response.successCount} delivered, ${response.failureCount} failed`,
    recipientCount,
    tokenCount: tokenOwners.length,
    successCount: response.successCount,
    failureCount: response.failureCount,
    deliveryLog: pushDeliveryLog(response, tokenOwners),
    meta,
  });
}

function recordNotificationFailure({ type, title, body, error, recipientCount = 0, tokenCount = 0, meta = {} }) {
  return recordNotificationLog({
    type,
    title,
    body,
    status: 'danger',
    summary: error?.message || 'Notification send failed',
    recipientCount,
    tokenCount,
    successCount: 0,
    failureCount: tokenCount,
    deliveryLog: [],
    meta: {
      ...meta,
      code: error?.code || null,
    },
  });
}

function recordReminderScheduleLog({ reminder, house, actor, action }) {
  const title = `Family reminder: ${reminder.title}`;
  const body = reminder.note || `${actor.name} ${action === 'updated' ? 'updated' : 'added'} a reminder.`;
  return recordNotificationLog({
    type: 'reminder',
    title,
    body,
    status: 'success',
    summary: action === 'updated'
      ? 'Reminder notification schedule updated'
      : 'Reminder notification schedule created',
    recipientCount: house.members.length,
    tokenCount: 0,
    successCount: 1,
    failureCount: 0,
    deliveryLog: [{
      userId: actor.id,
      userName: actor.name || 'Mobile user',
      tokenPrefix: 'schedule',
      status: 'success',
      code: null,
      message: action === 'updated'
        ? 'Reminder schedule update accepted by backend'
        : 'Reminder schedule accepted by backend',
    }],
    meta: {
      houseId: house.id,
      reminderId: reminder.id,
      action,
      dueAt: reminder.dueAt,
      ringTimes: reminder.ringTimes || [],
      recurrence: reminder.recurrence || 'once',
      isBirthday: reminder.isBirthday === true,
      source: 'backend',
    },
  });
}

async function sendAdminNotification({ recipients, title, body, data = {} }) {
  if (!firebaseMessaging) {
    const error = new Error('Firebase Admin is not configured');
    error.statusCode = 503;
    recordNotificationFailure({
      type: 'admin',
      title,
      body,
      error,
      recipientCount: recipients.length,
      meta: data,
    });
    throw error;
  }

  const tokenOwners = tokensForUsers(recipients);
  const tokens = tokenOwners.map((item) => item.token);
  if (tokens.length === 0) {
    const error = new Error('No FCM tokens found for selected users');
    error.statusCode = 400;
    recordNotificationFailure({
      type: 'admin',
      title,
      body,
      error,
      recipientCount: recipients.length,
      meta: data,
    });
    throw error;
  }

  const response = await firebaseMessaging.sendEachForMulticast({
    tokens,
    notification: { title, body },
    data: pushData({
      type: 'adminNotification',
      title,
      body,
      ...data,
    }),
    android: {
      priority: 'high',
      notification: {
        channelId: data.emergency === true ? notificationChannels.emergencyAlerts : notificationChannels.needAlerts,
        icon: 'ic_notification_house',
        sound: data.emergency === true ? 'emergency_ring' : 'default',
        priority: 'high',
        visibility: 'public',
      },
    },
    apns: {
      payload: {
        aps: {
          sound: data.emergency === true ? 'emergency_ring.wav' : 'default',
        },
      },
    },
  });
  removeBadPushTokens(tokens, response);
  logPushFailures('Admin notification', response, tokenOwners);
  logPushResult('Admin notification', response, {
    tokenCount: tokens.length,
    recipientCount: recipients.length,
  });
  const notificationLog = recordNotificationResponse({
    type: 'admin',
    title,
    body,
    response,
    tokenOwners,
    recipientCount: recipients.length,
    meta: data,
  });
  return {
    successCount: response.successCount,
    failureCount: response.failureCount,
    tokenCount: tokens.length,
    recipientCount: recipients.length,
    deliveryLog: notificationLog.deliveryLog,
    notificationLog,
  };
}

function pushData(values) {
  return Object.fromEntries(
    Object.entries(values).map(([key, value]) => [
      key,
      value == null ? '' : String(value),
    ])
  );
}

function normalizeRingTimes(value, dueAt) {
  const values = Array.isArray(value) ? value : [];
  const normalized = new Set();
  values.forEach((item) => {
    const match = item?.toString().trim().match(/^(\d{1,2}):(\d{1,2})$/);
    if (!match) return;
    const hour = Number(match[1]);
    const minute = Number(match[2]);
    if (!Number.isInteger(hour) || !Number.isInteger(minute)) return;
    if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return;
    normalized.add(`${hour.toString().padStart(2, '0')}:${minute.toString().padStart(2, '0')}`);
  });
  if (normalized.size === 0 && dueAt) {
    const parsedDueAt = new Date(dueAt);
    if (!Number.isNaN(parsedDueAt.getTime())) {
      normalized.add(
        `${parsedDueAt.getHours().toString().padStart(2, '0')}:${parsedDueAt.getMinutes().toString().padStart(2, '0')}`
      );
    }
  }
  return [...normalized].sort();
}

function normalizeReminderRecurrence(value) {
  return ['once', 'daily', 'weekly'].includes(value) ? value : 'once';
}

function normalizeReminderWeekdays(value, recurrence) {
  if (recurrence !== 'weekly') return [];
  const values = Array.isArray(value) ? value : [];
  return [...new Set(values
    .map((item) => Number(item))
    .filter((day) => Number.isInteger(day) && day >= 1 && day <= 7))]
    .sort((a, b) => a - b);
}

function logPushError(type, error, extra = {}) {
  console.warn(`${type} push failed`, {
    code: error.code,
    message: error.message,
    stack: error.stack,
    ...extra,
  });
}

async function sendMessagePush({ house, message, sender, bodyOverride = null }) {
  if (!familyFeaturesAllowed(house)) return;
  const senderName = sender?.name || 'Family';
  const title = message.system ? 'Family update' : `${senderName} in family chat`;
  const body = message.audio
    ? 'Voice message'
    : message.image
      ? 'Photo'
      : bodyOverride || message.text || 'New family message';
  if (!firebaseMessaging) {
    console.warn('Message push skipped: Firebase Admin is not configured');
    return;
  }

  const recipientIds = house.members
    .map((member) => idOf(member.userId))
    .filter((userId) => userId !== idOf(message.senderId));
  const recipients = db.users.filter((user) =>
    recipientIds.includes(idOf(user.id)) &&
    (user.notificationPreferences?.chatMessages ?? true)
  );
  const tokenOwners = tokensForUsers(recipients);
  const tokens = tokenOwners.map((item) => item.token);
  if (tokens.length === 0) {
    console.warn('Message push skipped: no recipient FCM tokens', {
      houseId: house.id,
      recipientIds,
      recipientCount: recipients.length,
    });
    return;
  }

  try {
    const response = await firebaseMessaging.sendEachForMulticast(chatPushEnvelope({
      tokens, title, body,
      data: pushData({
        type: 'messageCreated',
        messageId: message.id,
        houseId: house.id,
        senderId: message.senderId,
        title,
        body,
        system: message.system ? 'true' : 'false',
        audio: message.audio ? 'true' : 'false',
        image: message.image ? 'true' : 'false',
        encryptedText: message.encryptedText,
        encryptionNonce: message.encryptionNonce,
        encryptionAlgorithm: message.encryptionAlgorithm,
        encryptionVersion: message.encryptionVersion,
      }),
    }));

    removeBadPushTokens(tokens, response);
    logPushFailures('Message', response, tokenOwners);
    logPushResult('Message', response, {
      houseId: house.id,
      tokenCount: tokens.length,
      messageId: message.id,
    });
  } catch (error) {
    logPushError('Message', error, {
      houseId: house.id,
      tokenCount: tokens.length,
      messageId: message.id,
    });
    throw error;
  }
}

function alertRecipientUserIds({ house, alert, creatorId }) {
  const memberIds = house.members.map((member) => idOf(member.userId));
  const hasExplicitTargets = Array.isArray(alert.targetMemberIds) && alert.targetMemberIds.length > 0;
  const requestedIds = hasExplicitTargets ? alert.targetMemberIds.map(idOf) : memberIds;

  const filteredIds = [...new Set(requestedIds.map(idOf))].filter((userId) => memberIds.includes(userId));
  if (hasExplicitTargets) return filteredIds;
  return filteredIds.filter((userId) => userId !== idOf(creatorId));
}

async function sendAlertPush({ house, alert, creator }) {
  const emergency = alert.emergency === true;
  const title = alert.type === 'announcement' ? `Family announcement: ${alert.title}` : emergency ? `Emergency need: ${alert.title}` : `House need: ${alert.title}`;
  const body = alert.note || `${creator.name} added a house need.`;
  if (!firebaseMessaging) {
    console.warn('Alert push skipped: Firebase Admin is not configured');
    recordNotificationFailure({
      type: emergency ? 'emergency_alert' : 'alert',
      title,
      body,
      error: new Error('Firebase Admin is not configured'),
      meta: { houseId: house.id, alertId: alert.id, emergency },
    });
    return;
  }

  const recipientIds = alertRecipientUserIds({ house, alert, creatorId: creator.id });
  const recipients = db.users.filter((user) =>
    recipientIds.includes(idOf(user.id)) &&
    (emergency
      ? (user.notificationPreferences?.emergencyAlerts ?? true)
      : (user.notificationPreferences?.needAlerts ?? true))
  );
  const tokenOwners = tokensForUsers(recipients);
  const tokens = tokenOwners.map((item) => item.token);
  if (tokens.length === 0) {
    console.warn('Alert push skipped: no recipient FCM tokens', {
      houseId: house.id,
      alertId: alert.id,
      recipientIds,
      recipientCount: recipients.length,
    });
    recordNotificationFailure({
      type: emergency ? 'emergency_alert' : 'alert',
      title,
      body,
      error: new Error('No recipient FCM tokens'),
      recipientCount: recipients.length,
      meta: { houseId: house.id, alertId: alert.id, emergency, recipientIds },
    });
    return;
  }

  try {
    const payload = {
      tokens,
      data: pushData({
        type: 'alertCreated',
        alertType: alert.type || 'need',
        alertId: alert.id,
        houseId: house.id,
        title: alert.title,
        note: alert.note || '',
        body,
        createdBy: creator.id,
        emergency: emergency ? 'true' : 'false',
        targetMemberIds: alert.targetMemberIds.join(','),
      }),
      android: {
        priority: 'high',
      },
      fcmOptions: {
        analyticsLabel: emergency ? 'emergency_alert' : 'need_alert',
      },
      apns: {
        headers: {
          'apns-priority': '10',
          'apns-push-type': 'alert',
        },
        payload: {
          aps: {
            alert: { title, body },
            sound: emergency ? 'emergency_ring.wav' : 'default',
            interruptionLevel: emergency ? 'time-sensitive' : 'active',
          },
        },
      },
    };

    payload.notification = { title, body };
    payload.android.notification = {
      channelId: emergency ? notificationChannels.emergencyAlerts : notificationChannels.needAlerts,
      icon: 'ic_notification_house',
      sound: emergency ? 'emergency_ring' : 'default',
      priority: emergency ? 'max' : 'high',
      visibility: 'public',
    };

    const response = await sendLocalizedNotification(firebaseMessaging, payload, tokenOwners);
    removeBadPushTokens(tokens, response);
    logPushFailures('Alert', response, tokenOwners);
    logPushResult('Alert', response, {
      houseId: house.id,
      alertId: alert.id,
      tokenCount: tokens.length,
      emergency,
    });
    recordNotificationResponse({
      type: emergency ? 'emergency_alert' : 'alert',
      title,
      body,
      response,
      tokenOwners,
      recipientCount: recipients.length,
      meta: { houseId: house.id, alertId: alert.id, emergency },
    });
  } catch (error) {
    logPushError('Alert', error, {
      houseId: house.id,
      alertId: alert.id,
      tokenCount: tokens.length,
      emergency,
    });
    recordNotificationFailure({
      type: emergency ? 'emergency_alert' : 'alert',
      title,
      body,
      error,
      recipientCount: recipients.length,
      tokenCount: tokens.length,
      meta: { houseId: house.id, alertId: alert.id, emergency },
    });
    throw error;
  }
}

async function sendReminderPush({ house, reminder, creator }) {
  if (!familyFeaturesAllowed(house)) return;
  const title = `Family reminder: ${reminder.title}`;
  const body = reminder.note || `${creator.name} added a reminder.`;
  if (!firebaseMessaging) {
    console.warn('Reminder push skipped: Firebase Admin is not configured');
    recordNotificationFailure({
      type: 'reminder',
      title,
      body,
      error: new Error('Firebase Admin is not configured'),
      meta: { houseId: house.id, reminderId: reminder.id },
    });
    return;
  }

  const recipientIds = house.members
    .map((member) => idOf(member.userId))
    .filter((userId) => userId !== idOf(creator.id));
  const recipients = db.users.filter((user) => recipientIds.includes(idOf(user.id)));
  const tokenOwners = tokensForUsers(recipients);
  const tokens = tokenOwners.map((item) => item.token);
  if (tokens.length === 0) {
    console.warn('Reminder push skipped: no recipient FCM tokens', {
      houseId: house.id,
      reminderId: reminder.id,
      recipientIds,
      recipientCount: recipients.length,
    });
    recordNotificationFailure({
      type: 'reminder',
      title,
      body,
      error: new Error('No recipient FCM tokens'),
      recipientCount: recipients.length,
      meta: { houseId: house.id, reminderId: reminder.id, recipientIds },
    });
    return;
  }

  try {
    const response = await sendLocalizedNotification(firebaseMessaging, {
      tokens,
      notification: { title, body },
      data: pushData({
        type: 'reminderCreated',
        reminderId: reminder.id,
        houseId: house.id,
        title: reminder.title,
        note: reminder.note || '',
        body,
        dueAt: reminder.dueAt,
        ringTimes: JSON.stringify(reminder.ringTimes || []),
        createdBy: creator.id,
        isBirthday: reminder.isBirthday ? 'true' : 'false',
        birthdayMemberId: reminder.birthdayMemberId || '',
      }),
      android: {
        priority: 'high',
        notification: {
          channelId: notificationChannels.needAlerts,
          icon: 'ic_notification_house',
          sound: 'default',
          priority: 'high',
          visibility: 'public',
        },
      },
      fcmOptions: {
        analyticsLabel: 'family_reminder',
      },
      apns: {
        headers: {
          'apns-priority': '10',
          'apns-push-type': 'alert',
        },
        payload: {
          aps: {
            alert: { title, body },
            sound: 'default',
          },
        },
      },
    }, tokenOwners);

    removeBadPushTokens(tokens, response);
    logPushFailures('Reminder', response, tokenOwners);
    logPushResult('Reminder', response, {
      houseId: house.id,
      reminderId: reminder.id,
      tokenCount: tokens.length,
    });
    recordNotificationResponse({
      type: 'reminder',
      title,
      body,
      response,
      tokenOwners,
      recipientCount: recipients.length,
      meta: { houseId: house.id, reminderId: reminder.id },
    });
  } catch (error) {
    logPushError('Reminder', error, {
      houseId: house.id,
      reminderId: reminder.id,
      tokenCount: tokens.length,
    });
    recordNotificationFailure({
      type: 'reminder',
      title,
      body,
      error,
      recipientCount: recipients.length,
      tokenCount: tokens.length,
      meta: { houseId: house.id, reminderId: reminder.id },
    });
    throw error;
  }
}

async function sendReminderCancellationPush({ house, reminder, action }) {
  if (!firebaseMessaging) {
    console.warn('Reminder cancellation push skipped: Firebase Admin is not configured');
    return;
  }

  const recipients = db.users.filter((user) =>
    house.members.some((member) => idOf(member.userId) === idOf(user.id))
  );
  const tokenOwners = tokensForUsers(recipients);
  const tokens = tokenOwners.map((item) => item.token);
  if (tokens.length === 0) {
    console.warn('Reminder cancellation push skipped: no recipient FCM tokens', {
      houseId: house.id,
      reminderId: reminder.id,
      recipientCount: recipients.length,
    });
    return;
  }

  try {
    const response = await firebaseMessaging.sendEachForMulticast({
      tokens,
      data: pushData({
        type: action === 'stopped' ? 'reminderStopped' : 'reminderDeleted',
        reminderId: reminder.id,
        houseId: house.id,
        title: reminder.title || '',
      }),
      android: {
        priority: 'high',
      },
      apns: {
        headers: {
          'apns-priority': '5',
          'apns-push-type': 'background',
        },
        payload: {
          aps: {
            contentAvailable: true,
          },
        },
      },
    });

    removeBadPushTokens(tokens, response);
    logPushFailures('Reminder cancellation', response, tokenOwners);
    logPushResult('Reminder cancellation', response, {
      houseId: house.id,
      reminderId: reminder.id,
      action,
      tokenCount: tokens.length,
    });
  } catch (error) {
    logPushError('Reminder cancellation', error, {
      houseId: house.id,
      reminderId: reminder.id,
      action,
      tokenCount: tokens.length,
    });
  }
}

async function migrateStoredMessageMedia() {
  let migrated = 0;
  for (const message of db.messages) {
    if (message.image === true && message.imageBase64 && !message.imageUrl) {
      const media = await storeMessageMedia({
        base64: message.imageBase64,
        mimeType: message.imageMimeType || 'image/jpeg',
        houseId: message.houseId,
        type: 'image',
      });
      message.imageUrl = media.url;
      message.imageStoragePath = media.storagePath;
      message.imageSizeBytes = media.sizeBytes;
      message.imageStorageDriver = media.storageDriver;
      message.imageBase64 = null;
      migrated += 1;
    }

    if (message.audio === true && message.audioBase64 && !message.audioUrl) {
      const media = await storeMessageMedia({
        base64: message.audioBase64,
        mimeType: message.audioMimeType || 'audio/mp4',
        houseId: message.houseId,
        type: 'audio',
      });
      message.audioUrl = media.url;
      message.audioStoragePath = media.storagePath;
      message.audioSizeBytes = media.sizeBytes;
      message.audioStorageDriver = media.storageDriver;
      message.audioBase64 = null;
      migrated += 1;
    }
  }

  if (migrated > 0) {
    await persistDbNow();
    console.log('Migrated message media out of app state', { migrated });
  }
}

function createHouseCode({ id, name, createdAt }) {
  const namePart = normalize(name)
    .replace(/[^a-z0-9]+/g, '')
    .slice(0, 8)
    .toUpperCase() || 'HOUSE';
  const timePart = new Date(createdAt).getTime().toString(36).toUpperCase();
  const idPart = id.replace(/-/g, '').slice(0, 6).toUpperCase();
  return `${namePart}-${timePart}-${idPart}`;
}

app.get('/health', (_req, res) => {
  res.json({
    ok: true,
    capabilities: { adminRealNames: true, androidChatDataOnly: true },
    name: 'hoomy-backend',
    firebaseAdminConfigured: Boolean(firebaseMessaging),
    firebaseConfigStatus,
    databaseConfigured: Boolean(dataStoreConfig.uri),
    databaseReady: dataStoreReady,
  });
});

app.get('/app/update', (req, res) => {
  const currentVersion = req.query.currentVersion?.toString() || '';
  const policy = db.appVersionPolicy;

  res.json({
    latestVersion: policy.latestVersion,
    minimumSupportedVersion: policy.minimumSupportedVersion,
    updateUrl: policy.updateUrl,
    releaseNotes: policy.releaseNotes,
    forceUpdate: policy.forceUpdate,
    currentVersion,
  });
});

app.get('/', (_req, res) => {
  res.json({
    ok: true,
    name: 'hoomy-backend',
    message: 'Hoomy backend is running',
    health: '/health',
  });
});

app.post('/admin/auth/token-login', (req, res) => {
  const token = req.body.token?.toString().trim();
  const expectedToken = adminDashboardToken || fallbackAdminDashboardToken;
  if (!expectedToken) {
    return res.status(503).json({ message: 'Admin dashboard token is not configured' });
  }
  if (!token || token !== expectedToken) {
    return res.status(401).json({ message: 'Invalid super admin token' });
  }
  const admin = {
    id: 'dashboard-super-admin',
    name: 'Super Admin',
    role: 'super_admin',
    status: adminDashboardToken ? 'configured' : 'dev_fallback',
    permissions: superAdminPermissions,
    bootstrap: true,
  };
  recordAdminAction({ adminActor: admin }, 'admin.auth.token_login', {
    type: 'admin',
    id: admin.id,
    description: 'Super admin signed in with dashboard token',
    tone: 'success',
  });
  respondToAdminLogin(req, res, admin);
});

app.post('/admin/auth/login', async (req, res) => {
  const email = req.body.email?.toString().trim().toLowerCase();
  const password = req.body.password?.toString() || '';
  if (!email || !password) {
    return res.status(400).json({ message: 'Email and password are required' });
  }
  const admin = db.adminUsers.find((item) => normalize(item.email) === normalize(email));
  if (!admin || admin.status !== 'active') {
    return res.status(401).json({ message: 'Invalid admin credentials' });
  }
  const ok = await bcrypt.compare(password, admin.passwordHash || '');
  if (!ok) return res.status(401).json({ message: 'Invalid admin credentials' });
  admin.lastLoginAt = new Date().toISOString();
  recordAdminAction({ adminActor: publicAdmin(admin) }, 'admin.auth.login', {
    type: 'admin',
    id: admin.id,
    description: `${admin.name} signed in`,
    tone: 'success',
  });
  persistDb();
  respondToAdminLogin(req, res, admin);
});

app.post('/admin/auth/logout', (req, res) => {
  if (!dashboardRequest(req)) return res.status(403).json({ message: 'Dashboard origin rejected' });
  dashboardSessions.delete(dashboardSessionId(req));
  res.clearCookie(dashboardCookie, { ...dashboardCookieOptions, secure: req.secure || requireHttps });
  res.set('Cache-Control', 'no-store').json({ ok: true });
});

app.get('/admin/auth/me', requireAdmin, (req, res) => {
  res.set('Cache-Control', 'no-store').json({ admin: req.adminActor });
});

app.get('/admin/overview', requireAdmin, (_req, res) => {
  res.json(adminOverview());
});

app.get('/admin/users', requireAdmin, (req, res) => {
  const query = adminListQuery(req.query);
  const status = query.status === 'all' ? '' : query.status;
  const users = db.users
    .map(adminUserSummary)
    .filter((user) =>
      matchesSearch([user.name, user.email, user.phone, user.relation, user.status], query.search)
    )
    .filter((user) => !status || normalize(user.status) === status)
    .sort((a, b) => dateMs(b.lastActiveAt) - dateMs(a.lastActiveAt));
  res.json(paginate(users, query));
});

app.get('/admin/users/:userId', requireAdmin, (req, res) => {
  const user = userForId(req.params.userId);
  if (!user) return res.status(404).json({ message: 'User not found' });
  res.json(adminUserSummary(user));
});

const recoveryDigest = token => createHash('sha256').update(token).digest('hex');
const recoveryPhone = value => String(value || '')
  .replace(/[٠-٩]/g, digit => String(digit.charCodeAt(0) - 0x660))
  .replace(/[۰-۹]/g, digit => String(digit.charCodeAt(0) - 0x6f0))
  .replace(/[^0-9]/g, '').replace(/^00/, '');
function supportRecoveryEligible(user) {
  return user && !user.childMode && !user.emailVerifiedAt &&
    (user.status || 'active') === 'active' && user.passwordHash && recoveryPhone(user.phone).length >= 7;
}
app.get('/admin/users/:userId/recovery', requireAdmin, requireAdminPermission('users:recover'), (req, res) => {
  const user = userForId(req.params.userId);
  if (!user) return res.status(404).json({ message: 'User not found' });
  const phone = recoveryPhone(user.phone);
  res.json({ eligible: Boolean(supportRecoveryEligible(user)),
    userName: user.name || 'Unnamed user',
    houseNames: housesForUser(user.id).map(house => house.name || 'Unnamed house'),
    maskedPhone: phone ? '••••' + phone.slice(-4) : null,
    history: (user.supportRecoveryHistory || []).map(({ tokenHash, ...entry }) => entry) });
});
app.post('/admin/users/:userId/recovery', requireAdmin, requireAdminPermission('users:recover'), asyncRoute(async (req, res) => {
  const user = userForId(req.params.userId);
  if (!supportRecoveryEligible(user)) return res.status(400).json({ message: 'Recovery requires an active adult account without verified email, with a saved phone number.' });
  const evidence = typeof req.body.evidence === 'string' ? req.body.evidence.trim() : '';
  if (req.body.verified !== true) {
    return res.status(400).json({ field: 'verified', message: 'Tick Phone ownership verified after completing the ownership check.' });
  }
  if (evidence.length < 20 || evidence.length > 1000) {
    return res.status(400).json({ field: 'evidence', message: `Verification evidence must contain 20–1000 characters after trimming spaces. You entered ${evidence.length}.` });
  }
  if (recoveryPhone(req.body.phone) !== recoveryPhone(user.phone)) {
    return res.status(400).json({ field: 'phone', message: 'The phone number does not match this account. Enter the complete saved number, not just its last four digits. Local and country-code formats must match the saved number.' });
  }
  const now = Date.now();
  if ((user.supportRecoveryHistory || []).filter(entry => Date.parse(entry.issuedAt) > now - 3600000).length >= 3) {
    return res.status(429).json({ message: 'Recovery limit reached. Try again later.' });
  }
  const token = randomBytes(32).toString('base64url');
  const entry = { id: uuid(), issuedAt: new Date(now).toISOString(), expiresAt: new Date(now + 600000).toISOString(),
    actorId: req.adminActor.id, evidence, method: 'manual_saved_phone' };
  user.supportRecovery = { tokenHash: recoveryDigest(token), expiresAt: entry.expiresAt,
    authVersion: user.authVersion || 0, phoneHash: recoveryDigest(recoveryPhone(user.phone)), verificationId: entry.id };
  user.supportRecoveryHistory = [entry, ...(user.supportRecoveryHistory || [])].slice(0, 20);
  recordAdminAction(req, 'user.recovery_issued', { type: 'user', id: user.id,
    description: 'Support recovery issued after recorded manual phone verification' });
  await persistDbNow();
  res.json({ recoveryPath: '/account-recovery#token=' + token, expiresAt: entry.expiresAt });
}));
const supportResetLimits = new Map();
app.post('/auth/support-reset-password', asyncRoute(async (req, res) => {
  const now = Date.now();
  for (const [ip, value] of supportResetLimits) if (value.until <= now) supportResetLimits.delete(ip);
  const limit = supportResetLimits.get(req.ip) || { count: 0, until: now + 60000 };
  if (supportResetLimits.size >= 10000 || ++limit.count > 10) return res.status(429).json({ message: 'Please try again later.' });
  supportResetLimits.set(req.ip, limit);
  const token = req.body.token;
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token) || !validAuthPassword(req.body.newPassword)) {
    return res.status(400).json({ message: 'Use the recovery link and a password of 8 characters or more, up to 72 UTF-8 bytes.' });
  }
  const digest = recoveryDigest(token);
  const user = db.users.find(item => item.supportRecovery?.tokenHash &&
    timingSafeEqual(Buffer.from(item.supportRecovery.tokenHash, 'hex'), Buffer.from(digest, 'hex')));
  const recovery = user?.supportRecovery;
  const invalid = () => res.status(401).json({ message: 'Recovery link is invalid or expired. Contact support.' });
  if (!supportRecoveryEligible(user) || !recovery || Date.parse(recovery.expiresAt) <= now ||
      recovery.authVersion !== (user.authVersion || 0) || recovery.phoneHash !== recoveryDigest(recoveryPhone(user.phone))) return invalid();
  const previousHash = user.passwordHash;
  const hash = await bcrypt.hash(req.body.newPassword, 10);
  if (user.supportRecovery !== recovery || user.passwordHash !== previousHash ||
      !supportRecoveryEligible(user) || recovery.phoneHash !== recoveryDigest(recoveryPhone(user.phone)) || Date.parse(recovery.expiresAt) <= Date.now()) return invalid();
  user.passwordHash = hash;
  user.authVersion = (user.authVersion || 0) + 1;
  user.supportRecovery = null;
  user.fcmTokens = [];
  const entry = user.supportRecoveryHistory?.find(item => item.id === recovery.verificationId);
  if (entry) entry.completedAt = new Date().toISOString();
  io.in('session:' + user.id).disconnectSockets(true);
  await persistDbNow();
  res.json({ ok: true });
}));
app.get('/account-recovery', (_req, res) => {
  res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; form-action 'none'; frame-ancestors 'none'" });
  res.type('html').send(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Hoomy account recovery</title>
  <style>body{font:16px system-ui;background:#f3fbf7;color:#193b32;max-width:420px;margin:10vh auto;padding:24px}form{background:white;border:1px solid #d7e8df;border-radius:24px;padding:28px}label,input,button{display:block;box-sizing:border-box;width:100%}input,button{font:inherit;padding:14px;border:1px solid #ccdcd4;border-radius:12px;margin:10px 0 20px}button{background:#0f766e;color:white}p{line-height:1.6}</style>
  <form id="recovery"><h1>Choose a new password</h1><p>Support has verified your recovery request. This link can be used once and expires in 10 minutes.</p><label>New password<input id="password" type="password" minlength="8" required autocomplete="new-password"></label><label>Confirm password<input id="confirm" type="password" minlength="8" required autocomplete="new-password"></label><button>Reset password</button><p id="status" role="status"></p></form>
  <script>const token=new URLSearchParams(location.hash.slice(1)).get('token');history.replaceState(null,'',location.pathname);const form=document.querySelector('form'),status=document.querySelector('#status');if(!token){status.textContent='Open the complete recovery link provided by support.';form.querySelector('button').disabled=true;}form.onsubmit=async event=>{event.preventDefault();const password=document.querySelector('#password').value;if(password!==document.querySelector('#confirm').value){status.textContent='Passwords do not match.';return;}const button=form.querySelector('button');button.disabled=true;try{const response=await fetch(new URL('auth/support-reset-password',location.href),{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({token,newPassword:password})});const result=await response.json();if(!response.ok)throw Error(result.message);form.reset();status.textContent='Password reset. Return to Hoomy and sign in with your new password.';}catch(error){status.textContent=error.message||'Could not reset. Try again.';button.disabled=false;}};</script></html>`);
});

app.patch('/admin/users/:userId/status', requireAdmin, (req, res) => {
  const user = userForId(req.params.userId);
  if (!user) return res.status(404).json({ message: 'User not found' });
  const status = ['active', 'suspended', 'deleted'].includes(req.body.status)
    ? req.body.status
    : 'active';
  user.status = status;
  user.suspensionReason = req.body.reason?.toString() || null;
  user.updatedAt = new Date().toISOString();
  recordAdminAction(req, 'user.status.updated', {
    type: 'user',
    id: user.id,
    description: `User ${user.id} set to ${status}`,
    tone: status === 'suspended' ? 'warning' : 'success',
  });
  persistDb();
  res.json(adminUserSummary(user));
});

app.get('/admin/houses', requireAdmin, (req, res) => {
  const query = adminListQuery(req.query);
  const status = query.status === 'all' ? '' : query.status;
  const houses = db.houses
    .map(adminHouseSummary)
    .filter((house) =>
      matchesSearch([house.name, house.specialNumber, house.address, house.status], query.search)
    )
    .filter((house) => !status || normalize(house.status) === status)
    .sort((a, b) => dateMs(b.createdAt) - dateMs(a.createdAt));
  res.json(paginate(houses, query));
});

app.get('/admin/houses/:houseId', requireAdmin, (req, res) => {
  const house = houseForId(req.params.houseId);
  if (!house) return res.status(404).json({ message: 'House not found' });
  res.json({
    ...adminHouseSummary(house),
    members: houseMembers(house),
    reminders: adminHouseReminders(house).map(adminReminderSummary),
    shortcuts: houseShortcuts(house),
  });
});

app.get('/admin/needs', requireAdmin, requireAdminPermission('reports:view'), (req, res) => {
  const query = adminListQuery(req.query);
  const status = query.status === 'all' ? '' : query.status;
  const needs = db.alerts
    .filter((alert) => db.feedback.some((report) => report.needId === alert.id && report.houseId === alert.houseId))
    .map(adminAlertSummary)
    .filter((alert) =>
      matchesSearch([alert.title, alert.note, alert.quantity, alert.houseName, alert.requesterName], query.search)
    )
    .filter((alert) => !status || normalize(alert.status || 'open') === status || (status === 'urgent' && alert.emergency))
    .sort((a, b) => dateMs(b.createdAt) - dateMs(a.createdAt));
  res.json(paginate(needs, query));
});

app.post('/admin/needs/:needId/access', requireAdmin, requireSuperAdmin, asyncRoute(async (req, res) => {
  const reason = typeof req.body.reason === 'string' ? req.body.reason.trim() : '';
  if (reason.length < 15 || reason.length > 1000) return res.status(400).json({ message: 'Provide an investigation reason between 15 and 1000 characters.' });
  const alert = db.alerts.find((item) => item.id === req.params.needId);
  if (!alert) return res.status(404).json({ message: 'Request not found' });
  if (!db.feedback.some((report) => report.needId === alert.id && report.houseId === alert.houseId)) return res.status(403).json({ message: 'A user report is required.' });
  recordAdminAction(req, 'need.exceptional_access', { type: 'need', id: alert.id, description: reason });
  await persistDbNow();
  res.set('Cache-Control', 'no-store');
  res.json(adminAlertSummary(alert));
}));

function reportedMessage(message) {
  return db.feedback.some((report) => report.messageId === message.id &&
    report.houseId === message.houseId && report.sharedMessage === true);
}

app.post('/admin/messages/:messageId/access', requireAdmin, requireSuperAdmin, asyncRoute(async (req, res) => {
  const reason = typeof req.body.reason === 'string' ? req.body.reason.trim() : '';
  if (reason.length < 15 || reason.length > 1000) {
    return res.status(400).json({ message: 'Provide an investigation reason between 15 and 1000 characters.' });
  }
  const message = db.messages.find((item) => idOf(item.id) === idOf(req.params.messageId));
  if (!message) return res.status(404).json({ message: 'Message not found' });
  if (!reportedMessage(message)) return res.status(403).json({ message: 'A user report sharing this message is required.' });
  recordAdminAction(req, 'message.exceptional_access', {
    type: 'message', id: message.id, description: reason,
  });
  await persistDbNow();
  res.set('Cache-Control', 'no-store');
  res.json(adminMessageSummary(message));
}));

app.get('/admin/messages', requireAdmin, requireAdminPermission('reports:view'), (req, res) => {
  const query = adminListQuery(req.query);
  const status = query.status === 'all' ? '' : query.status;
  const messages = db.messages
    .filter(reportedMessage)
    .map(adminMessageSummary)
    .filter((message) =>
      matchesSearch([message.text, message.houseName, message.senderName, message.moderationStatus], query.search)
    )
    .filter((message) => !status || normalize(message.moderationStatus) === status)
    .sort((a, b) => dateMs(b.createdAt) - dateMs(a.createdAt));
  res.json(paginate(messages, query));
});

app.patch('/admin/messages/:messageId/moderation', requireAdmin, requireAdminPermission('reports:view'), (req, res) => {
  const message = db.messages.find((item) => idOf(item.id) === idOf(req.params.messageId));
  if (!message) return res.status(404).json({ message: 'Message not found' });
  if (!reportedMessage(message)) return res.status(403).json({ message: 'Only reported messages can be moderated.' });
  message.reportedForModeration = true;
  const moderationStatus = ['normal', 'reported', 'hidden', 'resolved'].includes(req.body.status)
    ? req.body.status
    : 'resolved';
  message.moderationStatus = moderationStatus;
  message.moderationNote = req.body.note?.toString() || '';
  recordAdminAction(req, 'message.moderated', {
    type: 'message',
    id: message.id,
    description: `Message ${message.id} set to ${moderationStatus}`,
    tone: moderationStatus === 'hidden' ? 'danger' : 'info',
  });
  persistDb();
  houseChannel(message.houseId).emit('messageUpdated', messageForClient(message));
  res.json(adminMessageSummary(message));
});

app.get('/admin/reminders', requireAdmin, (req, res) => {
  const query = adminListQuery(req.query);
  const status = query.status === 'all' ? '' : query.status;
  const reminders = db.reminders
    .map(adminReminderSummary)
    .filter((reminder) =>
      matchesSearch([reminder.title, reminder.note, reminder.houseName, reminder.creatorName, reminder.recurrence], query.search)
    )
    .filter((reminder) =>
      !status ||
      normalize(reminder.state) === status ||
      normalize(reminder.recurrence || 'once') === status ||
      normalize(reminder.deliveryStatus) === status
    )
    .sort((a, b) => dateMs(a.dueAt) - dateMs(b.dueAt));
  res.json(paginate(reminders, query));
});

app.delete('/admin/reminders/:reminderId', requireAdmin, requireAdminPermission('reminders:delete'), (req, res) => {
  const reminder = db.reminders.find((item) => idOf(item.id) === idOf(req.params.reminderId));
  if (!reminder) return res.status(404).json({ message: 'Reminder not found' });

  if (!reminder.deletedAt) {
    reminder.deletedAt = new Date().toISOString();
    reminder.deletedBy = req.adminActor.id;
    reminder.stoppedAt = reminder.stoppedAt || reminder.deletedAt;
    reminder.stoppedBy = reminder.stoppedBy || req.adminActor.id;
    reminder.deliveryStatus = 'deleted';
    reminder.updatedAt = reminder.deletedAt;
  }

  recordAdminAction(req, 'reminder.deleted', {
    type: 'reminder',
    id: reminder.id,
    description: `${reminder.title || 'Reminder'} deleted by admin`,
    tone: 'warning',
  });
  persistDb();
  houseChannel(reminder.houseId).emit('reminderDeleted', { id: reminder.id, houseId: reminder.houseId });
  const house = houseForId(reminder.houseId);
  if (house) {
    sendReminderCancellationPush({ house, reminder, action: 'deleted' }).catch((error) => {
      console.warn('Reminder deletion cancellation push failed:', error.message);
    });
  }
  res.json({ ok: true, reminder: adminReminderSummary(reminder) });
});

app.patch('/admin/reminders/:reminderId/stop', requireAdmin, requireAdminPermission('reminders:stop'), (req, res) => {
  const reminder = db.reminders.find((item) => idOf(item.id) === idOf(req.params.reminderId));
  if (!reminder) return res.status(404).json({ message: 'Reminder not found' });

  if (!reminder.stoppedAt) {
    reminder.stoppedAt = new Date().toISOString();
    reminder.stoppedBy = req.adminActor.id;
    reminder.deliveryStatus = 'stopped';
    reminder.updatedAt = reminder.stoppedAt;
  }

  recordAdminAction(req, 'reminder.stopped', {
    type: 'reminder',
    id: reminder.id,
    description: `${reminder.title || 'Reminder'} stopped by admin`,
    tone: 'warning',
  });
  persistDb();
  houseChannel(reminder.houseId).emit('reminderDeleted', { id: reminder.id, houseId: reminder.houseId });
  const house = houseForId(reminder.houseId);
  if (house) {
    sendReminderCancellationPush({ house, reminder, action: 'stopped' }).catch((error) => {
      console.warn('Reminder stop cancellation push failed:', error.message);
    });
  }
  res.json({ ok: true, reminder: adminReminderSummary(reminder) });
});

function feedbackUserActivityCount(item) {
  return 1 + (item.replies || []).filter((reply) => reply.author === 'user').length;
}

function feedbackAdminUnread(item) {
  return Math.max(0, feedbackUserActivityCount(item) - (item.adminReadUserActivityCount || 0));
}

app.get('/admin/feedback/unread', requireAdmin, requireAdminPermission('reports:view'), (req, res) => {
  const ids = new Set(String(req.query.ids || '').split(',').slice(0, 50));
  res.json({ unreadCount: db.feedback.reduce((total, item) => total + feedbackAdminUnread(item), 0),
    reports: db.feedback.filter((item) => ids.has(item.id)).map((item) => ({ id: item.id, unreadCount: feedbackAdminUnread(item) })) });
});

app.get('/admin/feedback/:id', requireAdmin, requireAdminPermission('reports:view'), (req, res) => {
  const item = db.feedback.find((entry) => entry.id === req.params.id);
  if (!item) return res.status(404).json({ message: 'Report not found' });
  res.json({ ...feedbackForUser(item), userName: userForId(item.userId)?.name || 'Former member',
    appVersion: item.appVersion, platform: item.platform, userActivityCount: feedbackUserActivityCount(item), adminUnreadCount: feedbackAdminUnread(item) });
});

app.post('/admin/feedback/:id/read', requireAdmin, requireAdminPermission('reports:view'), asyncRoute(async (req, res) => {
  const item = db.feedback.find((entry) => entry.id === req.params.id);
  if (!item) return res.status(404).json({ message: 'Report not found' });
  const through = req.body.through;
  if (!Number.isSafeInteger(through) || through < 0 || through > feedbackUserActivityCount(item)) return res.status(400).json({ message: 'Invalid read position' });
  item.adminReadUserActivityCount = Math.max(item.adminReadUserActivityCount || 0, through);
  await persistDbNow();
  res.json({ unreadCount: feedbackAdminUnread(item) });
}));

app.get('/admin/reports', requireAdmin, requireAdminPermission('reports:view'), (req, res) => {
  const query = adminListQuery(req.query);
  const reports = db.messages
    .filter(reportedMessage)
    .map(adminMessageSummary)
    .filter((message) => ['reported', 'hidden'].includes(message.moderationStatus))
    .map((message) => ({
      id: `message-${message.id}`,
      type: 'message',
      title: 'Reported chat message',
      status: message.moderationStatus,
      houseName: message.houseName,
      targetId: message.id,
      createdAt: message.createdAt,
      summary: message.text,
    }));
  reports.push(...db.feedback.map((item) => ({
    ...item,
    userActivityCount: feedbackUserActivityCount(item), adminUnreadCount: feedbackAdminUnread(item),
    title: item.type === 'problem' ? 'Problem report' : item.type === 'idea' ? 'Improvement idea' : 'User feedback',
    summary: item.description + (item.expected ? `\nExpected: ${item.expected}` : ''),
    houseName: item.houseId ? houseForId(item.houseId)?.name || 'Unknown house' : 'No house',
    userName: userForId(item.userId)?.name || 'Member',
    type: 'feedback',
  })));
  const filtered = reports.filter((item) =>
    (!query.status || query.status === 'all' || item.status === query.status) &&
    matchesSearch([item.title, item.summary, item.userName, item.houseName], query.search)
  ).sort((a, b) => dateMs(b.createdAt) - dateMs(a.createdAt));
  res.json(paginate(filtered, query));
});

function notifyReportOwner(item, action) {
  const owner = userForId(item.userId);
  if (!owner || !firebaseMessaging || !(owner.fcmTokens || []).length) return;
  const arabicLetters = (item.description.match(/(?=\p{Letter})\p{Script_Extensions=Arabic}/gu) || []).length;
  const latinLetters = (item.description.match(/(?=\p{Letter})\p{Script_Extensions=Latin}/gu) || []).length;
  const arabic = arabicLetters === latinLetters ? /^ar(?:[-_]|$)/i.test(item.language || '') : arabicLetters > latinLetters;
  const bodies = {
    received: ['We received your report. Our team will review it.', 'تم استلام تقريرك، وسيقوم فريقنا بمراجعته.'],
    supportReply: ['Our team replied to your report.', 'أرسل فريقنا ردًا على تقريرك.'],
    userReply: ['Your reply has been received by our team.', 'تم استلام ردك من قبل فريقنا.'],
    new: ['Your report is open for review.', 'تقريرك مفتوح للمراجعة.'],
    in_progress: ['Our team is reviewing your report.', 'يقوم فريقنا بمراجعة تقريرك.'],
    resolved: ['Your report has been resolved.', 'تم حل تقريرك.'],
    closed: ['Your report has been closed.', 'تم إغلاق تقريرك.'],
  };
  const body = bodies[action]?.[arabic ? 1 : 0];
  if (!body) return;
  // Generic previews avoid exposing private report details on the lock screen.
  sendAdminNotification({ recipients: [owner], title: arabic ? 'تقارير هومي' : 'Hoomy reports', body,
    data: { type: 'reportUpdated', reportId: item.id, action } }).catch((error) => {
    console.warn('Report notification failed', { reportId: item.id, message: error.message });
  });
}

app.post('/feedback', requireAuth, asyncRoute(async (req, res) => {
  const type = req.body.type;
  const description = typeof req.body.description === 'string' ? req.body.description.trim() : '';
  const expected = typeof req.body.expected === 'string' ? req.body.expected.trim() : '';
  const screen = req.body.screen || null;
  const process = req.body.process || null;
  if ((screen && !['home', 'chat', 'calendar', 'settings', 'account', 'house', 'map', 'other'].includes(screen)) ||
      (process && !['opening', 'navigation', 'sending_message', 'sending_media', 'viewing_image', 'playing_audio', 'opening_keyboard', 'loading_history', 'needs', 'reminders', 'location', 'notifications', 'account', 'other'].includes(process))) {
    return res.status(400).json({ message: 'Invalid screen or action' });
  }
  if (!['problem', 'idea', 'feedback'].includes(type) || description.length < 5 || description.length > 3000 || expected.length > 1000) {
    return res.status(400).json({ message: 'Choose a type and describe your feedback (5–3000 characters).' });
  }
  const frequency = req.body.frequency || null;
  const network = req.body.network || null;
  const steps = req.body.steps == null ? '' : req.body.steps;
  if ((frequency && !['every_time', 'sometimes', 'once'].includes(frequency)) ||
      (network && !['wifi', 'mobile', 'both', 'not_sure'].includes(network)) ||
      typeof steps !== 'string' || steps.length > 2000) {
    return res.status(400).json({ message: 'Invalid feedback details' });
  }
  const diagnosticText = (value, max) => typeof value === 'string' ? value.trim().slice(0, max) : '';
  const recent = db.feedback.filter((item) => item.userId === req.user.id && dateMs(item.createdAt) > Date.now() - 3600000);
  if (recent.length >= 10) return res.status(429).json({ message: 'Please try again later.' });
  const houseId = req.body.houseId;
  if (houseId && !housesForUser(req.user.id).some((house) => house.id === houseId)) {
    return res.status(403).json({ message: 'House access denied' });
  }
  const item = {
    id: uuid(), userId: req.user.id, houseId: houseId || null, type,
    description, expected, status: 'new', createdAt: new Date().toISOString(),
    screen, process,
    frequency, network, steps: steps.trim(),
    deviceModel: diagnosticText(req.body.deviceModel, 120),
    osVersion: diagnosticText(req.body.osVersion, 120),
    language: diagnosticText(req.body.language, 20),
    appVersion: typeof req.body.appVersion === 'string' ? req.body.appVersion.slice(0, 40) : '',
    platform: typeof req.body.platform === 'string' ? req.body.platform.slice(0, 40) : '',
  };
  if (req.body.messageId != null) {
    const message = db.messages.find((entry) => entry.id === req.body.messageId && entry.houseId === houseId);
    if (!houseId || !message) return res.status(404).json({ message: 'Message not found in this house.' });
    item.messageId = message.id;
    item.sharedMessage = req.body.shareMessage === true;
    item.description += '\n\nMessage ID: ' + message.id;
    if (item.sharedMessage) {
      message.reported = true;
      item.description += '\nShared message: ' + (message.text || (message.image ? 'Photo' : message.audio ? 'Voice message' : 'Message'));
    }
  }
  if (req.body.needId != null) {
    const alert = db.alerts.find((entry) => entry.id === req.body.needId && entry.houseId === houseId);
    if (!houseId || !alert) return res.status(404).json({ message: 'Request not found in this house.' });
    item.needId = alert.id;
    item.description += '\n\nShared family request: ' + alert.title +
      '\nRequest ID: ' + alert.id + '\nNotes: ' + (alert.note || '') +
      '\nQuantity: ' + (alert.quantity || '') + '\nStatus: ' + (alert.status || 'open');
  }
  // Detect the report's language rather than relying on the app's UI language.
  const arabicLetters = (description.match(/(?=\p{Letter})\p{Script_Extensions=Arabic}/gu) || []).length;
  const latinLetters = (description.match(/(?=\p{Letter})\p{Script_Extensions=Latin}/gu) || []).length;
  const arabic = arabicLetters === latinLetters
    ? /^ar(?:[-_]|$)/i.test(item.language)
    : arabicLetters > latinLetters;
  item.replies = [{
    id: uuid(), author: 'support', createdAt: item.createdAt,
    text: arabic
      ? 'رد تلقائي: شكرًا لتواصلك معنا ومساعدتنا في تحسين هومي! تم استلام تقريرك، وسيقوم فريقنا بمراجعته.'
      : 'Automatic reply: Thank you for contacting us and helping improve Hoomy! We have received your report, and our team will review it.',
  }];
  db.feedback.push(item);
  await persistDbNow();
  notifyReportOwner(item, 'received');
  res.status(201).json({ id: item.id, status: item.status });
}));

app.patch('/admin/feedback/:id', requireAdmin, requireAdminPermission('reports:view'), asyncRoute(async (req, res) => {
  const item = db.feedback.find((entry) => entry.id === req.params.id);
  if (!item) return res.status(404).json({ message: 'Feedback not found' });
  if (!['new', 'in_progress', 'resolved', 'closed'].includes(req.body.status)) return res.status(400).json({ message: 'Invalid status' });
  const changed = item.status !== req.body.status;
  item.status = req.body.status;
  item.updatedAt = new Date().toISOString();
  await persistDbNow();
  if (changed) notifyReportOwner(item, item.status);
  res.json({ ok: true });
}));

function feedbackForUser(item) {
  return {
    id: item.id, title: item.title || item.description.slice(0, 80), type: item.type,
    description: item.description, expected: item.expected, screen: item.screen,
    process: item.process, status: item.status === 'resolved' ? 'closed' : item.status,
    frequency: item.frequency, network: item.network, steps: item.steps,
    deviceModel: item.deviceModel, osVersion: item.osVersion, language: item.language,
    createdAt: item.createdAt, updatedAt: item.updatedAt,
    unreadCount: feedbackUserUnread(item),
    replies: (item.replies || []).map(({ id, author, text, createdAt }) => ({ id, author, text, createdAt })),
  };
}

function feedbackUserUnread(item) {
  return Math.max(0, (item.replies || []).filter((reply) => reply.author === 'support').length -
    (item.userReadReplyCount || 0));
}

app.get('/feedback-unread', requireAuth, (req, res) => {
  res.json({ unreadCount: db.feedback.filter((item) => item.userId === req.user.id)
    .reduce((total, item) => total + feedbackUserUnread(item), 0) });
});

app.post('/feedback/:id/read', requireAuth, asyncRoute(async (req, res) => {
  const item = db.feedback.find((entry) => entry.id === req.params.id && entry.userId === req.user.id);
  if (!item) return res.status(404).json({ message: 'Report not found' });
  const count = Number(req.body.count);
  if (!Number.isInteger(count) || count < 0) return res.status(400).json({ message: 'Invalid reply count' });
  item.userReadReplyCount = Math.max(item.userReadReplyCount || 0,
    Math.min(count, (item.replies || []).filter((reply) => reply.author === 'support').length));
  await persistDbNow();
  res.json({ ok: true });
}));

app.get('/feedback', requireAuth, (req, res) => {
  const items = db.feedback.filter((item) => item.userId === req.user.id)
    .sort((a, b) => dateMs(b.createdAt) - dateMs(a.createdAt));
  res.json(paginate(items.map(feedbackForUser), adminListQuery(req.query)));
});

app.get('/feedback/:id', requireAuth, (req, res) => {
  const item = db.feedback.find((entry) => entry.id === req.params.id && entry.userId === req.user.id);
  if (!item) return res.status(404).json({ message: 'Report not found' });
  res.json(feedbackForUser(item));
});

app.get('/admin/feedback', requireAdmin, requireAdminPermission('reports:view'), (req, res) => {
  const query = adminListQuery(req.query);
  const items = db.feedback.map((item) => ({ ...feedbackForUser(item),
    userActivityCount: feedbackUserActivityCount(item), adminUnreadCount: feedbackAdminUnread(item),
    userName: userForId(item.userId)?.name || 'Member', appVersion: item.appVersion, platform: item.platform,
  })).filter((item) => (!query.status || query.status === 'all' || item.status === query.status) &&
    matchesSearch([item.title, item.description, item.userName], query.search))
    .sort((a, b) => dateMs(b.createdAt) - dateMs(a.createdAt));
  res.json(paginate(items, query));
});

async function replyToFeedback(req, res, admin) {
  const item = db.feedback.find((entry) => entry.id === req.params.id && (admin || entry.userId === req.user.id));
  if (!item) return res.status(404).json({ message: 'Report not found' });
  const text = typeof req.body.text === 'string' ? req.body.text.trim() : '';
  if (!text || text.length > 3000) return res.status(400).json({ message: 'Reply must be 1–3000 characters' });
  const recent = (item.replies || []).filter((reply) => reply.authorId === (admin ? req.adminActor.id : req.user.id) && dateMs(reply.createdAt) > Date.now() - 3600000);
  if (recent.length >= 30) return res.status(429).json({ message: 'Please try again later' });
  item.replies ||= [];
  item.replies.push({ id: uuid(), author: admin ? 'support' : 'user', authorId: admin ? req.adminActor.id : req.user.id,
    text, createdAt: new Date().toISOString() });
  item.updatedAt = new Date().toISOString();
  // A follow-up from the user reopens the conversation so it is not overlooked.
  if (!admin && ['closed', 'resolved'].includes(item.status)) item.status = 'new';
  await persistDbNow();
  notifyReportOwner(item, admin ? 'supportReply' : 'userReply');
  res.status(201).json(feedbackForUser(item));
}

app.post('/feedback/:id/replies', requireAuth, asyncRoute((req, res) => replyToFeedback(req, res, false)));
app.post('/admin/feedback/:id/replies', requireAdmin, requireAdminPermission('reports:view'), asyncRoute((req, res) => replyToFeedback(req, res, true)));

app.get('/admin/notifications', requireAdmin, (_req, res) => {
  const usersWithTokens = db.users.filter((user) => (user.fcmTokens || []).length > 0);
  res.json({
    tokens: usersWithTokens.reduce((total, user) => total + (user.fcmTokens || []).length, 0),
    users: usersWithTokens.map((user) => ({
      id: user.id,
      name: user.name || 'Unnamed user',
      
      tokenRegistered: (user.fcmTokens || []).length > 0,
      tokenCount: (user.fcmTokens || []).length,
      notificationPreferences: publicUser(user).notificationPreferences,
    })),
    firebaseAdminConfigured: Boolean(firebaseMessaging),
    channels: notificationChannels,
    notificationLogs: db.notificationLogs.slice(0, 100).map((entry) => ({
      id: entry.id, at: entry.at, type: entry.type, status: entry.status,
      title: 'Notification delivery', recipientCount: entry.recipientCount,
      tokenCount: entry.tokenCount,
    })),
  });
});

app.get('/admin/announcements', requireAdmin, (_req, res) => {
  res.json({
    users: db.users.map((user) => ({ id: user.id, name: user.name || 'Unnamed user',
       })),
    items: db.adminMessages.map(({ id, title, body, createdAt, recipientIds, readBy, emergency, active }) => ({
      id, title, body, createdAt, active: active !== false, emergency: emergency === true, recipientCount: recipientIds.length,
      readCount: readBy.length,
    })),
  });
});

app.get('/admin/announcements/:id/availability', requireAdmin, (req, res) => {
  const message = db.adminMessages.find(item => item.id === req.params.id);
  if (!message) return res.json({ available: false, status: 'not_found', pendingCount: 0 });
  if (message.active === false) return res.json({ available: false, active: false, status: 'disabled', pendingCount: 0 });
  const pendingCount = db.users.filter(user => message.recipientIds.includes(String(user.id)) &&
    !message.readBy.includes(String(user.id)) && needsAdminUpdate(message.targetVersion, user.lastAppVersion)).length;
  res.json({ available: pendingCount > 0, status: pendingCount ? 'available' : 'no_pending_recipients', pendingCount });
});

app.patch('/admin/announcements/:id/availability', requireAdmin, asyncRoute(async (req, res) => {
  if (typeof req.body.active !== 'boolean') return res.status(400).json({ message: 'active must be true or false' });
  const message = db.adminMessages.find(item => item.id === req.params.id);
  if (!message) return res.status(404).json({ message: 'Announcement not found' });
  message.active = req.body.active;
  await persistDbNow();
  recordAdminAction(req, 'announcement.availability_changed', { type: 'notification', id: message.id,
    description: message.active ? 'Announcement activated' : 'Announcement deactivated' });
  res.json({ ok: true, active: message.active });
}));

app.post(['/admin/announcements', '/admin/notifications/send'], requireAdmin, async (req, res) => {
  const title = req.body.title?.toString().trim();
  const body = req.body.body?.toString().trim();
  const target = req.body.target === 'selected' ? 'selected' : 'all';
  const userIds = Array.isArray(req.body.userIds) ? req.body.userIds.map(idOf).filter(Boolean) : [];

  if (!title || !body) {
    return res.status(400).json({ message: 'Notification title and body are required' });
  }
  if (title.length > 80 || body.length > 3000) {
    return res.status(400).json({ message: 'Use up to 80 characters for the title and 3000 for the message' });
  }
  if (target === 'selected' && userIds.length === 0) {
    return res.status(400).json({ message: 'Choose at least one user' });
  }

  const targetVersion = req.body.targetVersion?.toString().trim() || null;
  if (targetVersion && !/^\d+(?:\.\d+)+(?:\+\d+)?$/.test(targetVersion)) {
    return res.status(400).json({ message: 'Enter a valid update version' });
  }
  const recipients = db.users.filter((user) =>
    needsAdminUpdate(targetVersion, user.lastAppVersion) && (target === 'all' || userIds.includes(idOf(user.id))));
  if (!recipients.length) return res.status(400).json({ message: 'No recipients found' });

  try {
    const notificationOnly = req.body.deliveryMode === 'notificationOnly';
    const message = notificationOnly ? { id: uuid(), emergency: req.body.emergency === true } :
      queueAdminMessage(db, { recipients, title, body, targetVersion, emergency: req.body.emergency === true });
    // Persist independently of FCM, including recipients without a push token.
    await persistDbNow();
    let result;
    try {
      result = await sendAdminNotification({
        recipients, title, body,
        data: {
          emergency: message.emergency === true,
          ...(notificationOnly ? { deliveryMode: 'notificationOnly' } : { adminMessageId: message.id }),
          sentByAdminId: req.adminActor.id,
          sentByAdminName: req.adminActor.name,
          target,
        },
      });
    } catch (error) {
      if (notificationOnly) throw error;
      result = { successCount: 0, failureCount: 0,
        recipientCount: recipients.length, tokenCount: 0,
        pushError: error.message || 'Push delivery unavailable' };
    }
    recordAdminAction(req, 'notification.sent', {
      type: 'notification', id: message.id,
      description: notificationOnly ? `Push-only notification sent to ${recipients.length} users` : `Admin message saved for ${recipients.length} users`,
      tone: result.pushError || result.failureCount > 0 ? 'warning' : 'success',
    });
    res.json({ ok: true, ...result, deliveryMode: notificationOnly ? 'notificationOnly' : 'announcement',
      ...(notificationOnly ? {} : { adminMessageId: message.id }),
      inAppRecipientCount: notificationOnly ? 0 : recipients.length });
  } catch (error) {
    res.status(error.statusCode || 500).json({ message: error.message || 'Could not send notification' });
  }
});

app.get('/users/me/admin-messages', requireAuth, (req, res) => {
  res.json({ items: pendingAdminMessages(db, req.user.id, req.query.currentVersion || req.user.lastAppVersion) });
});

app.post('/users/me/admin-messages/:messageId/read', requireAuth, asyncRoute(async (req, res) => {
  if (!acknowledgeAdminMessage(db, req.user.id, req.params.messageId)) {
    return res.status(404).json({ message: 'Admin message not found' });
  }
  await persistDbNow();
  res.json({ ok: true });
}));

app.get('/admin/versions', requireAdmin, (_req, res) => {
  res.json(db.appVersionPolicy);
});

app.put('/admin/versions', requireAdmin, requireSuperAdmin, (req, res) => {
  const policy = db.appVersionPolicy;
  const latestVersion = req.body.latestVersion?.toString().trim();
  const minimumSupportedVersion = req.body.minimumSupportedVersion?.toString().trim() || '';
  const updateUrl = req.body.updateUrl?.toString().trim() || '';
  const releaseNotes = req.body.releaseNotes?.toString().trim() || '';
  if (!latestVersion) {
    return res.status(400).json({ message: 'Latest version is required' });
  }
  if (updateUrl) {
    try {
      const parsedUrl = new URL(updateUrl);
      if (!['http:', 'https:'].includes(parsedUrl.protocol)) {
        return res.status(400).json({ message: 'Update URL must start with http or https' });
      }
    } catch {
      return res.status(400).json({ message: 'Update URL must be a valid URL' });
    }
  }
  policy.latestVersion = latestVersion;
  policy.minimumSupportedVersion = minimumSupportedVersion;
  policy.updateUrl = updateUrl;
  policy.releaseNotes = releaseNotes;
  policy.forceUpdate = req.body.forceUpdate === true;
  policy.updatedAt = new Date().toISOString();
  policy.updatedBy = req.adminActor.id;
  recordAdminAction(req, 'version.policy.updated', {
    type: 'version',
    id: policy.latestVersion,
    description: `Version policy updated to ${policy.latestVersion}`,
    tone: 'info',
  });
  persistDb();
  res.json(policy);
});

app.get('/admin/health', requireAdmin, (_req, res) => {
  res.json(adminHealth());
});

app.get('/admin/admin-users', requireAdmin, (_req, res) => {
  const superAdmin = {
    id: 'dashboard-super-admin',
    name: 'Super Admin',
    email: null,
    role: 'super_admin',
    status: adminDashboardToken ? 'configured' : 'dev_fallback',
    permissions: superAdminPermissions,
    createdAt: null,
    lastLoginAt: null,
  };
  const admins = [superAdmin, ...db.adminUsers.map(publicAdmin)];
  res.json({
    items: admins,
    total: admins.length,
  });
});

app.patch('/admin/admin-users/:id/recovery-permission', requireAdmin, requireSuperAdmin, asyncRoute(async (req, res) => {
  const admin = db.adminUsers.find(item => item.id === req.params.id);
  if (!admin || admin.role === 'super_admin') return res.status(400).json({ message: 'Choose a regular support operator' });
  if (typeof req.body.allowed !== 'boolean') return res.status(400).json({ message: 'allowed must be boolean' });
  admin.permissions = (admin.permissions || []).filter(permission => permission !== 'users:recover');
  if (req.body.allowed) admin.permissions.push('users:recover');
  recordAdminAction(req, 'admin.recovery_permission_changed', { type: 'admin', id: admin.id,
    description: req.body.allowed ? 'Account recovery permission granted' : 'Account recovery permission removed' });
  await persistDbNow();
  res.json({ ok: true });
}));

app.post('/admin/admin-users', requireAdmin, requireSuperAdmin, async (req, res) => {
  const name = req.body.name?.toString().trim();
  const email = req.body.email?.toString().trim().toLowerCase();
  const password = req.body.password?.toString() || '';
  const role = ['admin', 'support', 'moderator', 'super_admin'].includes(req.body.role)
    ? req.body.role
    : 'support';
  const permissions = Array.isArray(req.body.permissions)
    ? req.body.permissions.map((item) => item.toString()).filter(Boolean)
    : role === 'super_admin'
      ? superAdminPermissions
      : ['overview:view', 'users:view', 'houses:view', 'needs:view', 'reports:view'];

  if (req.body.allowRecovery === true && !permissions.includes('users:recover')) permissions.push('users:recover');

  if (!name || !email || !password) {
    return res.status(400).json({ message: 'Name, email, and password are required' });
  }
  if (password.length < 8) {
    return res.status(400).json({ message: 'Admin password must be at least 8 characters' });
  }
  const duplicate = db.adminUsers.find((item) => normalize(item.email) === normalize(email));
  if (duplicate) return res.status(409).json({ message: 'Admin email already exists' });

  const admin = {
    id: uuid(),
    name,
    email,
    role,
    permissions,
    status: 'active',
    passwordHash: await bcrypt.hash(password, 10),
    createdAt: new Date().toISOString(),
    createdBy: req.adminActor.id,
    lastLoginAt: null,
  };
  db.adminUsers.push(admin);
  recordAdminAction(req, 'admin.created', {
    type: 'admin',
    id: admin.id,
    description: `${admin.name} admin account created`,
    tone: 'success',
  });
  persistDb();
  res.status(201).json(publicAdmin(admin));
});

app.get('/admin/audit-log', requireAdmin, (req, res) => {
  const query = adminListQuery(req.query);
  const logs = recentAdminActivity()
    .filter((entry) =>
      matchesSearch([entry.type, entry.description, entry.actorName, entry.targetType, entry.targetId], query.search)
    )
    .sort((a, b) => dateMs(b.at) - dateMs(a.at));
  res.json(paginate(logs, query));
});

function authEmail(value) {
  const email = typeof value === 'string' ? normalize(value) : '';
  return email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : '';
}

function validAuthPassword(value) {
  return typeof value === 'string' && value.length >= 8 && Buffer.byteLength(value) <= 72;
}

function invalidEmailCode(res) {
  return res.status(400).json({ message: 'The email code is incorrect or expired.' });
}

function verifiedRecoveryUser(email) {
  const user = findUserByIdentity({ email });
  return user && user.emailVerifiedAt && !user.childMode && (user.status || 'active') === 'active' ? user : null;
}

function resetCodeKey(user, email) {
  return JSON.stringify(['reset', user?.id || null, email, user?.authVersion || 0]);
}

function emailCodeRequest(purpose) {
  return asyncRoute(async (req, res) => {
    const email = authEmail(req.body.email);
    if (!email) return res.status(400).json({ message: 'Enter a valid email address.' });
    const existing = findUserByIdentity({ email });
    if (existing && (purpose === 'signup' ||
        (purpose === 'link' && existing.id !== req.user.id))) {
      return res.status(409).json({ message: 'This email is already linked to another Hoomy account.' });
    }
    if (!emailAuth.ready) return res.status(503).json({ message: 'Email verification is unavailable.' });
    const user = purpose === 'reset' ? verifiedRecoveryUser(email) : req.user;
    const eligible = purpose === 'signup'
      ? !existing
      : Boolean(user && !user.childMode && (!existing || existing.id === user.id));
    const delivery = emailAuth.issue({
      key: purpose === 'reset' ? resetCodeKey(user, email) : JSON.stringify([purpose, user?.id || null, email]),
      purpose, email, ip: req.ip, eligible, arabic: req.body.language === 'ar',
    });
    if (purpose === 'reset') {
      // Keep the response identical regardless of account and delivery status.
      void delivery;
      return res.status(202).json({ ok: true });
    }
    const status = await delivery;
    if (status === 429) return res.status(429).json({ message: 'Wait before requesting another code.' });
    if (status === 502) return res.status(502).json({ message: 'Could not send the email. Try again shortly.' });
    if (purpose === 'link' && !eligible) {
      return res.status(409).json({ message: 'This recovery email cannot be used.' });
    }
    res.status(202).json({ ok: true });
  });
}

app.post('/auth/register/email-code', emailCodeRequest('signup'));
app.post('/auth/forgot-password', emailCodeRequest('reset'));
app.post('/auth/recovery-email/code', requireAuth, emailCodeRequest('link'));

app.post('/auth/register', asyncRoute(async (req, res) => {
  const { name, password, code } = req.body;
  const childMode = req.body.childMode === true;
  const email = childMode ? null : authEmail(req.body.email);
  const phone = !childMode && typeof req.body.phone === 'string' ? req.body.phone.trim() : null;
  const normalizedName = typeof name === 'string' ? name.trim() : '';
  if (!normalizedName) return res.status(400).json({ message: 'Name is required' });
  if (!childMode && ((!email && !phone) ||
      (req.body.email && !email) || (phone && !/^\+?[0-9]{7,15}$/.test(phone)) ||
      !validAuthPassword(password))) {
    return res.status(400).json({ message: 'Enter a valid email and a password of at least 8 characters and at most 72 UTF-8 bytes.' });
  }
  if (email && !emailAuth.consume(JSON.stringify(['signup', null, email]), code)) {
    return invalidEmailCode(res);
  }
  const passwordHash = childMode ? null : await bcrypt.hash(password, 10);
  if (findUserByIdentity({ email, phone, childName: childMode ? normalizedName : null })) {
    return res.status(409).json({ message: 'User already exists' });
  }
  const user = {
    id: uuid(),
    name: normalizedName,
    email,
    emailVerifiedAt: email ? new Date().toISOString() : null,
    phone,
    childMode,
    outsideHouse: true,
    passwordHash,
    notificationPreferences: { ...defaultNotificationPreferences },
    createdAt: new Date().toISOString(),
  };
  db.users.push(user);
  await persistDbNow();
  res.status(201).json({ token: sign(user), user: publicUser(user) });
}));

app.post('/auth/reset-password', asyncRoute(async (req, res) => {
  const { code, newPassword } = req.body;
  const email = authEmail(req.body.email);
  if (!email || !validAuthPassword(newPassword)) {
    return res.status(400).json({ message: 'Enter a valid email and a password of at least 8 characters and at most 72 UTF-8 bytes.' });
  }
  const user = verifiedRecoveryUser(email);
  if (!user || !emailAuth.consume(resetCodeKey(user, email), code)) {
    return invalidEmailCode(res);
  }
  const previousHash = user.passwordHash;
  const hash = await bcrypt.hash(newPassword, 10);
  if (verifiedRecoveryUser(email) !== user || user.passwordHash !== previousHash) return invalidEmailCode(res);
  user.passwordHash = hash;
  user.authVersion = (user.authVersion || 0) + 1;
  io.in('session:' + user.id).disconnectSockets(true);
  await persistDbNow();
  res.json({ ok: true });
}));

app.post('/auth/recovery-email', requireAuth, asyncRoute(async (req, res) => {
  const { code, password } = req.body;
  const email = authEmail(req.body.email);
  const currentHash = req.user.passwordHash;
  if (!email || req.user.childMode || !currentHash || typeof password !== 'string' ||
      Buffer.byteLength(password) > 72 || !await bcrypt.compare(password, currentHash) ||
      req.user.passwordHash !== currentHash || (req.user.status || 'active') !== 'active') {
    return res.status(403).json({ message: 'Enter your current Hoomy password and a valid email.' });
  }
  const existing = findUserByIdentity({ email });
  if (existing && existing.id !== req.user.id) {
    return res.status(409).json({ message: 'This email is already linked to another Hoomy account.' });
  }
  if (!emailAuth.consume(JSON.stringify(['link', req.user.id, email]), code)) return invalidEmailCode(res);
  req.user.email = email;
  req.user.emailVerifiedAt = new Date().toISOString();
  await persistDbNow();
  res.json({ user: publicUser(req.user) });
}));

app.post('/auth/login', async (req, res) => {
  const { email, phone, childName, password } = req.body;
  const user = findUserByIdentity({ email, phone, childName });
  if (!user || (user.status || 'active') !== 'active' || (user.childMode && (!childName || email || phone))) return res.status(401).json({ message: 'Invalid credentials' });

  if (!user.childMode) {
    const hash = user.passwordHash;
    const ok = await bcrypt.compare(typeof password === 'string' ? password : '', hash || '');
    if (!ok || user.passwordHash !== hash || (user.status || 'active') !== 'active') {
      return res.status(401).json({ message: 'Invalid credentials' });
    }
  }

  res.json(authState(user, { token: sign(user) }));
});

app.get('/auth/me', requireAuth, (req, res) => {
  const updatedClientInfo = updateUserClientInfo(req.user, {
    appVersion: req.query.appVersion,
    platform: req.query.platform,
  });
  if (updatedClientInfo) persistDb();
  res.json(authState(req.user));
});

app.put('/users/me/client-info', requireAuth, (req, res) => {
  updateUserClientInfo(req.user, {
    appVersion: req.body.appVersion,
    platform: req.body.platform,
  });
  persistDb();
  res.json({ ok: true, user: publicUser(req.user) });
});

app.put('/users/me/profile', requireAuth, (req, res) => {
  if (Object.prototype.hasOwnProperty.call(req.body, 'name')) {
    const name = req.body.name?.toString().trim();
    if (!name) return res.status(400).json({ message: 'Name is required' });
    if (req.user.childMode) {
      const duplicate = db.users.find(
        (user) => user.id !== req.user.id && user.childMode && normalize(user.name) === normalize(name)
      );
      if (duplicate) return res.status(409).json({ message: 'A child account with this name already exists' });
    }
    req.user.name = name;
  }

  if (Object.prototype.hasOwnProperty.call(req.body, 'phone')) {
    const phone = req.body.phone?.toString().trim() || null;
    if (!req.user.childMode && !phone && !req.user.email) {
      return res.status(400).json({ message: 'Phone or email is required' });
    }
    if (phone) {
      const duplicate = db.users.find(
        (user) => user.id !== req.user.id && normalize(user.phone) === normalize(phone)
      );
      if (duplicate) return res.status(409).json({ message: 'Account with this phone number already exists' });
    }
    req.user.phone = phone;
  }

  if (Object.prototype.hasOwnProperty.call(req.body, 'birthDate')) {
    req.user.birthDate = req.body.birthDate ? req.body.birthDate.toString() : null;
  }
  persistDb();
  res.json({ user: publicUser(req.user) });
});

app.post('/devices/fcm-token', requireAuth, (req, res) => {
  const token = req.body.token?.toString().trim();
  if (!token) return res.status(400).json({ message: 'FCM token is required' });

  for (const user of db.users) {
    if (user !== req.user && user.fcmTokens?.includes(token)) {
      user.fcmTokens = user.fcmTokens.filter((item) => item !== token);
    }
  }
  req.user.fcmTokens = req.user.fcmTokens || [];
  if (!req.user.fcmTokens.includes(token)) req.user.fcmTokens.push(token);
  req.user.fcmTokenLanguages ||= {};
  req.user.fcmTokenLanguages[token] = req.body.languageCode === 'ar' ? 'ar' : 'en';
  persistDb();

  res.json({ ok: true, tokenCount: req.user.fcmTokens.length });
});

app.delete('/devices/fcm-token', requireAuth, asyncRoute(async (req, res) => {
  const token = typeof req.body.token === 'string' ? req.body.token.trim() : '';
  if (!token) return res.status(400).json({ message: 'FCM token is required' });
  if (req.user.fcmTokens?.includes(token)) {
    req.user.fcmTokens = req.user.fcmTokens.filter((item) => item !== token);
    await persistDbNow();
  }
  res.json({ ok: true });
}));

app.post('/devices/test-notification', requireAuth, async (req, res) => {
  const title = req.body.title?.toString() || 'Hoomy alert test';
  const body = req.body.body?.toString() || 'Backend push notifications are connected.';
  if (!firebaseMessaging) {
    recordNotificationFailure({
      type: 'test',
      title,
      body,
      error: new Error('Firebase Admin is not configured'),
      recipientCount: 1,
      meta: { userId: req.user.id, emergency: req.body.emergency === true },
    });
    return res.status(503).json({ message: 'Firebase Admin is not configured' });
  }

  const tokenOwners = tokensForUsers([req.user]);
  const tokens = tokenOwners.map((item) => item.token);
  if (tokens.length === 0) {
    recordNotificationFailure({
      type: 'test',
      title,
      body,
      error: new Error('No FCM token registered for this user'),
      recipientCount: 1,
      meta: { userId: req.user.id, emergency: req.body.emergency === true },
    });
    return res.status(400).json({ message: 'No FCM token registered for this user' });
  }

  let response;
  try {
    response = await firebaseMessaging.sendEachForMulticast({
      tokens,
      notification: { title, body },
      data: pushData({
        type: 'alertCreated',
        alertId: `test-${Date.now()}`,
        houseId: firstHouseForUser(req.user.id)?.id || '',
        title: 'Backend test',
        body,
        createdBy: req.user.id,
        emergency: req.body.emergency === true ? 'true' : 'false',
        targetMemberIds: req.user.id,
      }),
      android: {
        priority: 'high',
        notification: {
          channelId: req.body.emergency === true
            ? notificationChannels.emergencyAlerts
            : notificationChannels.needAlerts,
          icon: 'ic_notification_house',
          sound: req.body.emergency === true ? 'emergency_ring' : 'default',
          priority: req.body.emergency === true ? 'max' : 'high',
          visibility: 'public',
        },
      },
      apns: {
        headers: {
          'apns-priority': '10',
          'apns-push-type': 'alert',
        },
        payload: {
          aps: {
            alert: { title, body },
            sound: req.body.emergency === true ? 'emergency_ring.wav' : 'default',
            interruptionLevel: req.body.emergency === true ? 'time-sensitive' : 'active',
          },
        },
      },
    });
  } catch (error) {
    logPushError('Test alert', error, { userId: req.user.id, tokenCount: tokens.length });
    recordNotificationFailure({
      type: 'test',
      title,
      body,
      error,
      recipientCount: 1,
      tokenCount: tokens.length,
      meta: { userId: req.user.id, emergency: req.body.emergency === true },
    });
    return res.status(500).json({
      message: 'Firebase test notification failed',
      code: error.code,
      error: error.message,
    });
  }

  removeBadPushTokens(tokens, response);
  logPushFailures('Test alert', response, tokenOwners);
  logPushResult('Test alert', response, { userId: req.user.id, tokenCount: tokens.length });
  const notificationLog = recordNotificationResponse({
    type: 'test',
    title,
    body,
    response,
    tokenOwners,
    recipientCount: 1,
    meta: { userId: req.user.id, emergency: req.body.emergency === true },
  });
  res.json({
    ok: response.failureCount === 0,
    successCount: response.successCount,
    failureCount: response.failureCount,
    notificationLog,
    errors: response.responses.flatMap((item, index) => {
      if (item.success) return [];
      return [{
        tokenPrefix: tokens[index]?.slice(0, 12) || '',
        code: item.error?.code,
        message: item.error?.message,
      }];
    }),
  });
});

app.post('/devices/notification-log', requireAuth, (req, res) => {
  const type = req.body.type?.toString().trim() || 'device';
  if (type === 'message' || type === 'chat') {
    return res.status(400).json({ message: 'Chat notifications are not logged for privacy' });
  }
  const title = req.body.title?.toString().trim() || 'Device notification';
  const body = req.body.body?.toString().trim() || '';
  const status = ['success', 'warning', 'danger', 'info'].includes(req.body.status)
    ? req.body.status
    : 'success';
  const summary = req.body.summary?.toString().trim() || 'Reported by mobile app';
  const meta = req.body.meta && typeof req.body.meta === 'object' && !Array.isArray(req.body.meta)
    ? req.body.meta
    : {};
  const notificationLog = recordNotificationLog({
    type,
    title,
    body,
    status,
    summary,
    recipientCount: 1,
    tokenCount: 0,
    successCount: status === 'danger' ? 0 : 1,
    failureCount: status === 'danger' ? 1 : 0,
    deliveryLog: [{
      userId: req.user.id,
      userName: req.user.name || 'Mobile user',
      tokenPrefix: 'local',
      status: status === 'danger' ? 'failed' : 'success',
      code: null,
      message: summary,
    }],
    meta: {
      ...meta,
      source: 'mobile',
      userId: req.user.id,
    },
  });
  res.status(201).json({ ok: true, notificationLog });
});

app.put('/users/me/notification-preferences', requireAuth, (req, res) => {
  const current = {
    ...defaultNotificationPreferences,
    ...(req.user.notificationPreferences || {}),
  };
  req.user.notificationPreferences = {
    needAlerts: req.body.needAlerts ?? current.needAlerts,
    emergencyAlerts: req.body.emergencyAlerts ?? current.emergencyAlerts,
    chatMessages: req.body.chatMessages ?? current.chatMessages,
  };
  persistDb();
  res.json({ user: publicUser(req.user) });
});

app.post('/houses', requireAuth, (req, res) => {
  const { name, address, location, role = 'Parent' } = req.body;
  if (!name) return res.status(400).json({ message: 'House name is required' });
  if (location != null && !validLocation(location)) return res.status(400).json({ message: 'Valid house location is required' });

  const createdAt = new Date().toISOString();
  const house = {
    id: uuid(),
    name,
    address: address || '',
    location: location == null ? null : { lat: location.lat, lng: location.lng },
    createdBy: req.user.id,
    members: [{ userId: req.user.id, role, relation: role, admin: true }],
    createdAt,
    visibility: 'private',
  };
  house.specialNumber = createHouseCode(house);
  db.houses.push(house);
  if (location) req.user.outsideHouse = false;
  persistDb();
  res.status(201).json(houseState(house, req.user.id));
});

app.put('/houses/:houseId/location', requireAuth, requireHouseMember, requireFamilySubscription, (req, res) => {
  const location = req.body.location;
  if (!validLocation(location)) {
    return res.status(400).json({ message: 'Valid house location is required' });
  }

  req.house.location = { lat: location.lat, lng: location.lng };
  req.house.address = req.body.address?.toString() || req.house.address || '';
  persistDb();

  res.json(houseState(req.house, req.user.id));
});

app.post('/houses/join', requireAuth, (req, res) => {
  const houseCode = normalize(req.body.houseCode).replace(/[^a-z0-9]/g, '');
  const relation = req.body.relation || 'Member';
  if (!houseCode) return res.status(400).json({ message: 'House special number is required' });

  const house = db.houses.find((item) => normalize(item.specialNumber).replace(/[^a-z0-9]/g, '') === houseCode);
  if (!house) return res.status(404).json({ message: 'House not found' });

  const membership = house.members.find((item) => idOf(item.userId) === idOf(req.user.id));
  if (membership) {
    membership.relation = relation;
    membership.role = relation;
    persistDb();
    houseChannel(house.id).emit('memberUpdated', { houseId: house.id, user: publicUser(req.user), relation });
    return res.json(houseState(house, req.user.id));
  }

  house.members.push({ userId: req.user.id, role: relation, relation, admin: false });
  persistDb();
  houseChannel(house.id).emit('memberAdded', { houseId: house.id, user: publicUser(req.user), relation });
  res.status(201).json(houseState(house, req.user.id));
});

app.get('/houses/:houseId/state', requireAuth, requireHouseMember, (req, res) => {
  res.json(houseState(req.house, req.user.id));
});

app.get('/houses/:houseId/summary', requireAuth, requireHouseMember, (req, res) => {
  res.json(houseSummary(req.house, req.user));
});

registerDailyTaskRoutes(app, { db, requireAuth, requireHouseMember, asyncRoute, persistDbNow,
  changed: (houseId) => houseChannel(houseId).emit('dailyTasksChanged', { houseId }) });

app.get('/houses/:houseId/sections/members', requireAuth, requireHouseMember, (req, res) => {
  res.json({ members: houseMembers(req.house) });
});

app.get('/houses/:houseId/sections/alerts', requireAuth, requireHouseMember, (req, res) => {
  res.json({ alerts: houseAlerts(req.house) });
});

app.get('/houses/:houseId/sections/reminders', requireAuth, requireHouseMember, requireFamilySubscription, (req, res) => {
  res.json({ reminders: houseReminders(req.house) });
});

app.get('/houses/:houseId/sections/messages', requireAuth, requireHouseMember, requireFamilySubscription, (req, res) => {
  const page = houseMessagePage(req.house, {
    limit: req.query.limit,
    before: req.query.before,
    beforeId: req.query.beforeId,
  });
  res.json(page);
});

app.get('/houses/:houseId/sections/shortcuts', requireAuth, requireHouseMember, (req, res) => {
  res.json({ shortcuts: houseShortcuts(req.house, req.user.id) });
});

app.post('/houses/:houseId/members', requireAuth, requireHouseMember, (req, res) => {
  const { name, relation, phone, childMode = false } = req.body;
  const normalizedName = name?.toString().trim();
  const normalizedPhone = phone?.toString().trim();
  if (childMode && !normalizedName) return res.status(400).json({ message: 'Child account name is required' });
  if (!childMode && !normalizedPhone) return res.status(400).json({ message: 'Phone number is required' });

  const user = childMode
    ? findUserByIdentity({ childName: normalizedName })
    : findUserByIdentity({ phone: normalizedPhone });

  if (!user) {
    return res.status(404).json({ message: childMode ? 'Child account not found' : 'Account with this phone number was not found' });
  }

  if (user.id === req.user.id) {
    return res.status(400).json({ message: 'You cannot add your own account as a family member' });
  }

  if (req.house.members.some((item) => item.userId === user.id)) {
    return res.status(409).json({ message: 'This account is already a member of this house' });
  }

  req.house.members.push({ userId: user.id, role: relation || 'Member', relation: relation || 'Member', admin: false });
  persistDb();

  houseChannel(req.house.id).emit('memberAdded', { houseId: req.house.id, user: publicUser(user), relation });
  res.status(201).json(houseState(req.house, req.user.id));
});

app.put('/houses/:houseId/members/me/status', requireAuth, requireHouseMember, requireFamilySubscription, (req, res) => {
  if (req.body.location != null && !validLocation(req.body.location)) {
    return res.status(400).json({ message: 'Valid member location is required' });
  }
  if (typeof req.body.outsideHouse !== 'boolean') {
    return res.status(400).json({ message: 'outsideHouse must be a boolean' });
  }
  req.user.outsideHouse = Boolean(req.body.outsideHouse);
  req.user.lastLocation = req.body.location == null ? null : { lat: req.body.location.lat, lng: req.body.location.lng };
  req.user.locationStatusUpdatedAt = new Date().toISOString();
  persistDb();

  const payload = {
    houseId: req.house.id,
    user: publicUser(req.user),
    relation: req.membership.relation || req.membership.role || 'Member',
  };
  houseChannel(req.house.id).emit('memberUpdated', payload);
  res.json(payload);
});

app.get('/houses/:houseId/notifications', requireAuth, requireHouseMember, (req, res) => {
  const limit = parseMessageLimit(req.query.limit);
  const before = req.query.before ? new Date(req.query.before) : null;
  if (before && Number.isNaN(before.getTime())) return res.status(400).json({ message: 'Invalid cursor' });
  const cursor = { createdAt: before, id: req.query.beforeId?.toString() || '' };
  const items = db.activityNotifications.filter((item) => item.houseId === req.house.id &&
    (!before || compareMessagesDescending(item, cursor) > 0)).sort(compareMessagesDescending).slice(0, limit + 1);
  const page = items.slice(0, limit).map(({ readBy, ...item }) => ({ ...item, read: (readBy || []).includes(req.user.id) }));
  const last = page.at(-1);
  res.json({ items: page, hasMore: items.length > limit,
    nextBefore: last?.createdAt || null, nextBeforeId: last?.id || null,
    unreadCount: unreadActivityCount(req.house.id, req.user.id) });
});

app.post('/houses/:houseId/notifications/read', requireAuth, requireHouseMember, asyncRoute(async (req, res) => {
  const all = req.body.all === true;
  const ids = req.body.ids;
  if (!Array.isArray(ids) || ids.length > 50 || ids.some((id) => typeof id !== 'string')) return res.status(400).json({ message: 'Invalid notification IDs' });
  for (const item of db.activityNotifications) {
    if (item.houseId !== req.house.id || (!all && !ids.includes(item.id))) continue;
    item.readBy ||= [];
    if (!item.readBy.includes(req.user.id)) item.readBy.push(req.user.id);
  }
  await persistDbNow();
  const unreadCount = unreadActivityCount(req.house.id, req.user.id);
  houseChannel(req.house.id).emit('activityNotificationsRead', { userId: req.user.id, houseId: req.house.id, ids, all, unreadCount });
  res.json({ unreadCount });
}));

app.post('/houses/:houseId/alerts', requireAuth, requireHouseMember, asyncRoute(async (req, res) => {
  const type = req.body.type || 'need';
  if (!['need', 'announcement'].includes(type)) return res.status(400).json({ message: 'Invalid request type' });
  const announcement = type === 'announcement';
  const title = typeof req.body.title === 'string' ? req.body.title.trim() : '';
  if (!title || title.length > 2000) return res.status(400).json({ message: 'Title must be 1–2000 characters' });
  const targetMemberIds = Array.isArray(req.body.targetMemberIds)
    ? [...req.body.targetMemberIds]
    : [];

  const alert = {
    id: uuid(),
    houseId: req.house.id,
    title,
    type,
    ...(announcement ? { replies: [] } : {}),
    note: announcement ? '' : req.body.note || '',
    emergency: Boolean(req.body.emergency),
    quantity: announcement ? null : req.body.quantity || null,
    targetMemberIds: announcement ? [] : targetMemberIds,
    createdBy: req.user.id,
    status: 'open',
    bought: null,
    createdAt: new Date().toISOString(),
  };
  db.alerts.push(alert);
  persistDb();
  houseChannel(req.house.id).emit('alertCreated', alert);
  await createHouseMessage({
    houseId: req.house.id,
    senderId: req.user.id,
    text: announcement ? `Family announcement: ${alert.title}` : alert.emergency ? `Emergency need: ${alert.title}` : `Need added: ${alert.title}`,
    system: true,
    notify: false,
  });
  sendAlertPush({ house: req.house, alert, creator: req.user }).catch((error) => {
    console.warn('Alert push failed:', error.message);
  });
  res.status(201).json(alert);
}));

app.post('/houses/:houseId/alerts/:alertId/acknowledgement', requireAuth, requireHouseMember, asyncRoute(async (req, res) => {
  const alert = db.alerts.find(item => item.id === req.params.alertId && item.houseId === req.house.id);
  if (!alert) return res.status(404).json({ message: 'Request not found' });
  if (alert.type === 'announcement' || alert.status === 'bought') return res.status(400).json({ message: 'Only open need requests can be acknowledged' });
  if (!['seen', 'doing'].includes(req.body.status)) return res.status(400).json({ message: 'Choose seen or doing' });
  alert.acknowledgements ||= [];
  const previous = alert.acknowledgements.find(item => item.userId === req.user.id);
  if (previous) { previous.status = req.body.status; previous.updatedAt = new Date().toISOString(); }
  else alert.acknowledgements.push({ userId: req.user.id, status: req.body.status, updatedAt: new Date().toISOString() });
  await persistDbNow();
  houseChannel(req.house.id).emit('alertUpdated', alert);
  res.json(alert);
}));

app.post('/houses/:houseId/alerts/:alertId/replies', requireAuth, requireHouseMember, asyncRoute(async (req, res) => {
  const alert = db.alerts.find((item) => item.id === req.params.alertId && item.houseId === req.house.id);
  if (!alert) return res.status(404).json({ message: 'Announcement not found' });
  if (alert.type !== 'announcement') return res.status(400).json({ message: 'Only family announcements accept replies' });
  const text = typeof req.body.text === 'string' ? req.body.text.trim() : '';
  if (!text || text.length > 1000 || req.body.replyToMessageId || req.body.replyTo) {
    return res.status(400).json({ message: 'Reply must be 1–1000 characters and belong to the announcement' });
  }
  alert.replies ||= [];
  if (alert.replies.length >= 1000 || alert.replies.filter((reply) => reply.userId === req.user.id &&
      dateMs(reply.createdAt) > Date.now() - 3600000).length >= 30) {
    return res.status(429).json({ message: 'Please try again later' });
  }
  alert.replies.push({ id: uuid(), userId: req.user.id, text, createdAt: new Date().toISOString() });
  await persistDbNow();
  houseChannel(req.house.id).emit('alertUpdated', alert);
  createActivityNotification({
    houseId: req.house.id, actorId: req.user.id,
    text: req.user.name + ' replied to announcement: ' + alert.title,
    type: 'announcementReply', targetId: alert.id,
  });
  const recipientIds = alertRecipientUserIds({ house: req.house, alert, creatorId: req.user.id });
  if (alert.createdBy !== req.user.id) recipientIds.push(alert.createdBy);
  const recipients = db.users.filter((user) => user.id !== req.user.id &&
    req.house.members.some((member) => idOf(member.userId) === idOf(user.id)) &&
    recipientIds.includes(idOf(user.id)) && user.notificationPreferences?.needAlerts !== false);
  void sendAdminNotification({
    recipients, title: 'New announcement reply',
    body: req.user.name + ': ' + text,
    data: { type: 'alertCreated', alertId: alert.id, houseId: req.house.id,
      title: 'New announcement reply', body: req.user.name + ': ' + text, createdBy: req.user.id },
  }).catch(() => {});
  res.status(201).json(alert);
}));

app.post('/houses/:houseId/alerts/:alertId/bought', requireAuth, requireHouseMember, asyncRoute(async (req, res) => {
  const alert = db.alerts.find((item) => item.id === req.params.alertId && item.houseId === req.house.id);
  if (!alert) return res.status(404).json({ message: 'Alert not found' });
  if (alert.type === 'announcement') return res.status(400).json({ message: 'Announcements cannot be marked bought' });

  alert.status = 'bought';
  alert.bought = {
    by: req.user.id,
    byName: req.user.name,
    quantity: req.body.quantity || null,
    price: req.body.price || null,
    note: req.body.note || null,
    at: new Date().toISOString(),
  };
  persistDb();

  houseChannel(req.house.id).emit('alertBought', alert);
  await createHouseMessage({
    houseId: req.house.id,
    senderId: req.user.id,
    text: alertBoughtMessage(alert, req.user, alert.bought),
    system: true,
  });
  res.json(alert);
}));

app.delete('/houses/:houseId/alerts/:alertId', requireAuth, requireHouseMember, asyncRoute(async (req, res) => {
  const index = db.alerts.findIndex((item) => item.id === req.params.alertId && item.houseId === req.house.id);
  if (index === -1) return res.status(404).json({ message: 'Alert not found' });

  const alert = db.alerts[index];
  if (idOf(alert.createdBy) !== idOf(req.user.id)) {
    return res.status(403).json({ message: 'Only the member who added this need can cancel it' });
  }

  db.alerts.splice(index, 1);
  persistDb();
  houseChannel(req.house.id).emit('alertDeleted', { id: alert.id, houseId: req.house.id });
  await createHouseMessage({
    houseId: req.house.id,
    senderId: req.user.id,
    text: `${req.user.name} canceled ${alert.title}.`,
    system: true,
  });
  res.json({ ok: true, id: alert.id });
}));

app.post('/houses/:houseId/reminders', requireAuth, requireHouseMember, requireFamilySubscription, asyncRoute(async (req, res) => {
  const isBirthday = req.body.isBirthday === true;
  const recurrence = normalizeReminderRecurrence(req.body.recurrence);
  const recurrenceWeekdays = normalizeReminderWeekdays(req.body.recurrenceWeekdays, recurrence);
  if (recurrence === 'weekly' && recurrenceWeekdays.length === 0) {
    return res.status(400).json({ message: 'Choose at least one reminder day' });
  }
  const birthdayMemberId = req.body.birthdayMemberId ? idOf(req.body.birthdayMemberId) : null;
  if (isBirthday) {
    if (!birthdayMemberId) {
      return res.status(400).json({ message: 'Choose the birthday family member' });
    }
    const isHouseMember = req.house.members.some((member) => idOf(member.userId) === birthdayMemberId);
    if (!isHouseMember) {
      return res.status(400).json({ message: 'Birthday member is not in this house' });
    }
  }
  const reminder = {
    id: uuid(),
    houseId: req.house.id,
    title: req.body.title,
    note: req.body.note || '',
    dueAt: req.body.dueAt,
    ringTimes: normalizeRingTimes(req.body.ringTimes, req.body.dueAt),
    recurrence,
    recurrenceWeekdays,
    createdBy: req.user.id,
    isBirthday,
    birthdayMemberId: isBirthday ? birthdayMemberId : null,
    createdAt: new Date().toISOString(),
  };
  db.reminders.push(reminder);
  persistDb();
  houseChannel(req.house.id).emit('reminderCreated', reminder);
  createActivityNotification({ houseId: req.house.id, actorId: req.user.id, text: 'Reminder added: ' + reminder.title, type: 'reminderCreated', targetId: reminder.id });
  await persistDbNow();
  recordReminderScheduleLog({
    reminder,
    house: req.house,
    actor: req.user,
    action: 'created',
  });
  sendReminderPush({ house: req.house, reminder, creator: req.user }).catch((error) => {
    console.warn('Reminder push failed:', error.message);
  });
  res.status(201).json(reminder);
}));

app.put('/houses/:houseId/reminders/:reminderId', requireAuth, requireHouseMember, requireFamilySubscription, asyncRoute(async (req, res) => {
  const reminder = db.reminders.find((item) =>
    item.id === req.params.reminderId &&
    item.houseId === req.house.id &&
    !item.deletedAt &&
    !item.stoppedAt
  );
  if (!reminder) return res.status(404).json({ message: 'Reminder not found' });
  const isBirthday = req.body.isBirthday === true;
  const recurrence = normalizeReminderRecurrence(req.body.recurrence);
  const recurrenceWeekdays = normalizeReminderWeekdays(req.body.recurrenceWeekdays, recurrence);
  if (recurrence === 'weekly' && recurrenceWeekdays.length === 0) {
    return res.status(400).json({ message: 'Choose at least one reminder day' });
  }
  const birthdayMemberId = req.body.birthdayMemberId ? idOf(req.body.birthdayMemberId) : null;
  if (isBirthday) {
    if (!birthdayMemberId) {
      return res.status(400).json({ message: 'Choose the birthday family member' });
    }
    const isHouseMember = req.house.members.some((member) => idOf(member.userId) === birthdayMemberId);
    if (!isHouseMember) {
      return res.status(400).json({ message: 'Birthday member is not in this house' });
    }
  }

  reminder.title = req.body.title || reminder.title;
  reminder.note = req.body.note ?? reminder.note;
  reminder.dueAt = req.body.dueAt || reminder.dueAt;
  reminder.ringTimes = normalizeRingTimes(req.body.ringTimes, reminder.dueAt);
  reminder.recurrence = recurrence;
  reminder.recurrenceWeekdays = recurrenceWeekdays;
  reminder.isBirthday = isBirthday;
  reminder.birthdayMemberId = isBirthday ? birthdayMemberId : null;
  persistDb();

  houseChannel(req.house.id).emit('reminderUpdated', reminder);
  createActivityNotification({ houseId: req.house.id, actorId: req.user.id, text: 'Reminder updated: ' + reminder.title, type: 'reminderUpdated', targetId: reminder.id });
  await persistDbNow();
  recordReminderScheduleLog({
    reminder,
    house: req.house,
    actor: req.user,
    action: 'updated',
  });
  res.json(reminder);
}));

app.delete('/houses/:houseId/reminders/:reminderId', requireAuth, requireHouseMember, requireFamilySubscription, asyncRoute(async (req, res) => {
  const reminder = db.reminders.find((item) =>
    item.id === req.params.reminderId &&
    item.houseId === req.house.id &&
    !item.deletedAt
  );
  if (!reminder) return res.status(404).json({ message: 'Reminder not found' });

  const deletedAt = new Date().toISOString();
  reminder.deletedAt = deletedAt;
  reminder.deletedBy = req.user.id;
  reminder.stoppedAt = reminder.stoppedAt || deletedAt;
  reminder.stoppedBy = reminder.stoppedBy || req.user.id;
  reminder.deliveryStatus = 'deleted';
  reminder.updatedAt = deletedAt;
  persistDb();
  houseChannel(req.house.id).emit('reminderDeleted', { id: reminder.id, houseId: req.house.id });
  createActivityNotification({ houseId: req.house.id, actorId: req.user.id, text: 'Reminder canceled: ' + reminder.title, type: 'reminderDeleted', targetId: reminder.id });
  await persistDbNow();
  sendReminderCancellationPush({ house: req.house, reminder, action: 'deleted' }).catch((error) => {
    console.warn('Reminder deletion cancellation push failed:', error.message);
  });
  res.json({ ok: true, id: reminder.id });
}));

app.post('/houses/:houseId/messages/media-upload', requireAuth, requireHouseMember, requireFamilySubscription, async (req, res) => {
  const type = req.body.type?.toString();
  const mimeType = req.body.mimeType?.toString() || (type === 'audio' ? 'audio/mp4' : 'image/jpeg');
  const sizeBytes = Number(req.body.sizeBytes);

  if (!['audio', 'image'].includes(type)) {
    return res.status(400).json({ message: 'Media type is invalid' });
  }
  if (!Number.isFinite(sizeBytes) || sizeBytes <= 0) {
    return res.status(400).json({ message: 'Media size is invalid' });
  }

  try {
    requireR2MediaStorage();
    const objectKey = createMediaObjectKey({
      houseId: req.house.id,
      type,
      mimeType,
    });
    const command = new PutObjectCommand({
      Bucket: r2Config.bucket,
      Key: objectKey,
      ContentType: mimeType,
      CacheControl: 'public, max-age=2592000, immutable',
    });
    const uploadUrl = await getSignedUrl(getR2Client(), command, { expiresIn: 300 });
    res.json({
      uploadUrl,
      method: 'PUT',
      headers: {
        'Content-Type': mimeType,
        'Cache-Control': 'public, max-age=2592000, immutable',
      },
      url: publicR2MediaUrl(objectKey),
      storagePath: objectKey,
      storageDriver: 'r2',
      sizeBytes: Math.round(sizeBytes),
      mimeType,
      type,
      expiresInSeconds: 300,
    });
  } catch (error) {
    res.status(error.statusCode || 500).json({ message: error.message || 'Could not create media upload URL' });
  }
});

app.post('/houses/:houseId/messages', requireAuth, requireHouseMember, requireFamilySubscription, async (req, res) => {
  const replyToMessageId = req.body.replyToMessageId ? req.body.replyToMessageId.toString() : null;
  if (replyToMessageId) {
    const replyTo = db.messages.find((item) => item.houseId === req.house.id && item.id === replyToMessageId);
    if (!replyTo) return res.status(404).json({ message: 'Reply message not found' });
  }
  const audio = req.body.audio === true;
  const image = req.body.image === true;
  const text = (req.body.text || '').toString().trim();
  const encryptedText = req.body.encryptedText?.toString() || null;
  const encryptionNonce = req.body.encryptionNonce?.toString() || null;
  const encryptionAlgorithm = req.body.encryptionAlgorithm?.toString() || null;
  const encryptionVersion = Number.isFinite(Number(req.body.encryptionVersion))
    ? Math.max(1, Math.round(Number(req.body.encryptionVersion)))
    : null;
  const encryptedPayloadPresent = Boolean(encryptedText || encryptionNonce || encryptionAlgorithm || encryptionVersion);
  const audioBase64 = req.body.audioBase64?.toString() || null;
  const audioMimeType = req.body.audioMimeType?.toString() || 'audio/mp4';
  const audioUrl = req.body.audioUrl?.toString() || null;
  const audioStoragePath = req.body.audioStoragePath?.toString() || null;
  const audioSizeBytes = Number(req.body.audioSizeBytes);
  const audioDurationSeconds = Number.isFinite(Number(req.body.audioDurationSeconds))
    ? Math.max(0, Math.round(Number(req.body.audioDurationSeconds)))
    : null;
  const imageBase64 = req.body.imageBase64?.toString() || null;
  const imageMimeType = req.body.imageMimeType?.toString() || 'image/jpeg';
  const imageUrl = req.body.imageUrl?.toString() || null;
  const imageStoragePath = req.body.imageStoragePath?.toString() || null;
  const imageSizeBytes = Number(req.body.imageSizeBytes);
  const audioUploaded = Boolean(audioUrl || audioStoragePath);
  const imageUploaded = Boolean(imageUrl || imageStoragePath);

  if (audio && !audioBase64 && !audioUploaded) return res.status(400).json({ message: 'Audio data is required' });
  if (image && !imageBase64 && !imageUploaded) return res.status(400).json({ message: 'Image data is required' });
  if (!audio && !image && !text) return res.status(400).json({ message: 'Message text is required' });
  if (encryptedPayloadPresent && audio) return res.status(400).json({ message: 'Voice messages cannot include encrypted text' });
  if (encryptedPayloadPresent && image) return res.status(400).json({ message: 'Image messages cannot include encrypted text' });
  if (encryptedPayloadPresent && (!encryptedText || !encryptionNonce || !encryptionAlgorithm || !encryptionVersion)) {
    return res.status(400).json({ message: 'Encrypted message payload is incomplete' });
  }

  try {
    const audioMedia = audio
      ? audioUploaded
        ? await validateUploadedR2Media(sanitizeUploadedMedia({
            url: audioUrl,
            storagePath: audioStoragePath,
            sizeBytes: audioSizeBytes,
            mimeType: audioMimeType,
            houseId: req.house.id,
            type: 'audio',
          }))
        : await storeMessageMedia({
            base64: audioBase64,
            mimeType: audioMimeType,
            houseId: req.house.id,
            type: 'audio',
          })
      : null;
    const imageMedia = image
      ? imageUploaded
        ? await validateUploadedR2Media(sanitizeUploadedMedia({
            url: imageUrl,
            storagePath: imageStoragePath,
            sizeBytes: imageSizeBytes,
            mimeType: imageMimeType,
            houseId: req.house.id,
            type: 'image',
          }))
        : await storeMessageMedia({
            base64: imageBase64,
            mimeType: imageMimeType,
            houseId: req.house.id,
            type: 'image',
          })
      : null;

    const message = await createHouseMessage({
      houseId: req.house.id,
      senderId: req.user.id,
      text: encryptedPayloadPresent ? 'Encrypted message' : audio ? text || 'Voice message' : image ? text || 'Photo' : text,
      replyToMessageId,
      audio,
      audioUrl: audioMedia?.url || null,
      audioStoragePath: audioMedia?.storagePath || null,
      audioSizeBytes: audioMedia?.sizeBytes || null,
      audioStorageDriver: audioMedia?.storageDriver || null,
      audioMimeType,
      audioDurationSeconds,
      image,
      imageUrl: imageMedia?.url || null,
      imageStoragePath: imageMedia?.storagePath || null,
      imageSizeBytes: imageMedia?.sizeBytes || null,
      imageStorageDriver: imageMedia?.storageDriver || null,
      imageMimeType,
      encryptedText,
      encryptionNonce,
      encryptionAlgorithm,
      encryptionVersion,
      notificationBody: encryptedPayloadPresent ? text : null,
    });
    res.status(201).json(messageForClient(message));
  } catch (error) {
    res.status(error.statusCode || 500).json({ message: error.message || 'Could not store message media' });
  }
});

app.put('/houses/:houseId/messages/:messageId', requireAuth, requireHouseMember, requireFamilySubscription, (req, res) => {
  const message = db.messages.find((item) => item.houseId === req.house.id && item.id === req.params.messageId);
  if (!message) return res.status(404).json({ message: 'Message not found' });
  if (message.system) return res.status(400).json({ message: 'System messages cannot be edited' });
  if (message.audio) return res.status(400).json({ message: 'Voice messages cannot be edited' });
  if (message.image) return res.status(400).json({ message: 'Image messages cannot be edited' });
  if (message.senderId !== req.user.id) return res.status(403).json({ message: 'You can edit only your own messages' });

  const text = (req.body.text || '').toString().trim();
  const encryptedText = req.body.encryptedText?.toString() || null;
  const encryptionNonce = req.body.encryptionNonce?.toString() || null;
  const encryptionAlgorithm = req.body.encryptionAlgorithm?.toString() || null;
  const encryptionVersion = Number.isFinite(Number(req.body.encryptionVersion))
    ? Math.max(1, Math.round(Number(req.body.encryptionVersion)))
    : null;
  const encryptedPayloadPresent = Boolean(encryptedText || encryptionNonce || encryptionAlgorithm || encryptionVersion);
  if (!text) return res.status(400).json({ message: 'Message text is required' });
  if (encryptedPayloadPresent && (!encryptedText || !encryptionNonce || !encryptionAlgorithm || !encryptionVersion)) {
    return res.status(400).json({ message: 'Encrypted message payload is incomplete' });
  }

  message.text = encryptedPayloadPresent ? 'Encrypted message' : text;
  message.encryptedText = encryptedPayloadPresent ? encryptedText : null;
  message.encryptionNonce = encryptedPayloadPresent ? encryptionNonce : null;
  message.encryptionAlgorithm = encryptedPayloadPresent ? encryptionAlgorithm : null;
  message.encryptionVersion = encryptedPayloadPresent ? encryptionVersion : null;
  message.edited = true;
  message.editedAt = new Date().toISOString();
  persistDb();
  houseChannel(req.house.id).emit('messageUpdated', messageForClient(message));
  res.json(messageForClient(message));
});

app.post('/houses/:houseId/messages/:messageId/received', requireAuth, requireHouseMember, requireFamilySubscription, (req, res) => {
  const message = db.messages.find((item) => item.houseId === req.house.id && item.id === req.params.messageId);
  if (!message) return res.status(404).json({ message: 'Message not found' });
  markMessageReceived(message, req.user.id);
  persistDb();
  houseChannel(req.house.id).emit('messageUpdated', messageForClient(message));
  res.json(messageForClient(message));
});

app.put('/houses/:houseId/messages/:messageId/reaction', requireAuth, requireHouseMember, requireFamilySubscription, (req, res) => {
  const message = db.messages.find((item) => item.houseId === req.house.id && item.id === req.params.messageId);
  if (!message) return res.status(404).json({ message: 'Message not found' });

  const emoji = req.body.emoji ? req.body.emoji.toString() : null;
  if (emoji && !allowedMessageReactions.includes(emoji)) {
    return res.status(400).json({ message: 'Unsupported reaction' });
  }

  setMessageReaction(message, req.user.id, emoji);
  persistDb();
  houseChannel(req.house.id).emit('messageUpdated', messageForClient(message));
  res.json(messageForClient(message));
});

app.post('/houses/:houseId/messages/seen', requireAuth, requireHouseMember, requireFamilySubscription, (req, res) => {
  const updated = [];
  for (const message of db.messages) {
    if (message.system || message.houseId !== req.house.id || message.senderId === req.user.id) continue;
    const before = JSON.stringify({ receivedBy: message.receivedBy, seenBy: message.seenBy });
    markMessageSeen(message, req.user.id);
    const after = JSON.stringify({ receivedBy: message.receivedBy, seenBy: message.seenBy });
    if (before !== after) updated.push(message);
  }
  if (updated.length > 0) {
    persistDb();
    for (const message of updated) houseChannel(req.house.id).emit('messageUpdated', messageForClient(message));
  }
  res.json({ ok: true, messages: updated.map(messageForClient) });
});

app.post('/houses/:houseId/shortcuts', requireAuth, requireHouseMember, (req, res) => {
  const shortcut = {
    id: uuid(),
    houseId: req.house.id,
    label: req.body.label,
    actionType: req.body.actionType,
    actionValue: req.body.actionValue,
    createdBy: req.user.id,
  };
  db.shortcuts.push(shortcut);
  persistDb();
  houseChannel(req.house.id).emit('shortcutCreated', shortcut);
  res.status(201).json(shortcut);
});

app.put('/houses/:houseId/shortcuts/:shortcutId', requireAuth, requireHouseMember, (req, res) => {
  const shortcut = db.shortcuts.find((item) => item.id === req.params.shortcutId && item.houseId === req.house.id && item.createdBy === req.user.id);
  if (!shortcut) return res.status(404).json({ message: 'Shortcut not found' });

  shortcut.label = req.body.label || shortcut.label;
  shortcut.actionType = req.body.actionType || shortcut.actionType;
  shortcut.actionValue = req.body.actionValue || shortcut.actionValue;
  persistDb();

  houseChannel(req.house.id).emit('shortcutUpdated', shortcut);
  res.json(shortcut);
});

app.delete('/houses/:houseId/shortcuts/:shortcutId', requireAuth, requireHouseMember, (req, res) => {
  const index = db.shortcuts.findIndex((item) => item.id === req.params.shortcutId && item.houseId === req.house.id && item.createdBy === req.user.id);
  if (index === -1) return res.status(404).json({ message: 'Shortcut not found' });

  const [shortcut] = db.shortcuts.splice(index, 1);
  persistDb();
  houseChannel(req.house.id).emit('shortcutDeleted', { id: shortcut.id, houseId: req.house.id, createdBy: req.user.id });
  res.json({ ok: true, id: shortcut.id });
});

io.use((socket, next) => {
  try {
    if (requireHttps && !isSecureTransport(socket.request, proxyHops > 0)) throw new Error('HTTPS required');
    const payload = jwt.verify(socket.handshake.auth?.token || '', jwtSecret);
    const user = db.users.find((item) => item.id === payload.userId);
    if (!user || (payload.authVersion || 0) !== (user.authVersion || 0) ||
        ['suspended', 'disabled', 'deleted'].includes(user.status)) throw new Error('Unauthorized');
    socket.userId = payload.userId;
    socket.sessionExpiresAt = payload.exp * 1000;
    next();
  } catch {
    next(new Error('Unauthorized'));
  }
});

io.on('connection', (socket) => {
  socket.join('session:' + socket.userId);
  socket.on('joinHouse', (houseId) => {
    if (typeof houseId !== 'string') return;
    const house = db.houses.find((item) => item.id === houseId);
    if (canReceiveHouseLocation({ userId: socket.userId, expiresAt: socket.sessionExpiresAt }, house, db.users)) {
      socket.join(houseId);
    } else {
      socket.leave(houseId);
    }
  });
});

function houseChannel(houseId) {
  return {
    emit(event, payload) {
      const house = db.houses.find((item) => item.id === houseId);
      if (/^(message|reminder|memberUpdated)/.test(event) && !familyFeaturesAllowed(house)) return;
      const room = io.sockets.adapter.rooms.get(houseId);
      for (const socketId of room || []) {
        const socket = io.sockets.sockets.get(socketId);
        if (!socket) continue;
        if (!canReceiveHouseLocation({ userId: socket.userId, expiresAt: socket.sessionExpiresAt }, house, db.users)) {
          socket.leave(houseId);
          continue;
        }
        socket.emit(event, event === 'memberAdded' && payload?.user && !familyFeaturesAllowed(house)
          ? { ...payload, user: familyMemberForHouse(house, payload.user) } : payload);
      }
    },
  };
}

const port = Number(process.env.PORT || 8080);
await connectDataStore().catch((error) => {
  if (process.env.NODE_ENV === 'production' || dataStoreConfig.uri || dataStoreConfig.mysqlUrl) throw error;
  console.warn('MongoDB connection failed. Data will be stored in memory only.', {
    message: error.message,
  });
});
// Copy legacy Hoomy action messages into the notification feed once. Keep the
// source records archived for recovery; chat endpoints exclude system records.
// Historical push logs are not new general announcements.
const activityIds = new Set(db.activityNotifications.map((item) => item.id));
for (const message of db.messages) {
  if (!message.system || activityIds.has(message.id)) continue;
  db.activityNotifications.push({ id: message.id, houseId: message.houseId,
    actorId: message.senderId, text: message.text, type: 'activity',
    createdAt: message.createdAt, readBy: [...(message.seenBy || [])] });
  activityIds.add(message.id);
}
// Rewrite legacy plaintext location fields before accepting requests. Missing
// decryption keys fail startup, instead of falling back to an empty database.
await persistDbNow();
if (dataStoreConfig.driver === 'mongo_collections' && mongoDatabase) {
  const legacyCollection = mongoDatabase.collection(dataStoreConfig.collectionName);
  const legacy = await legacyCollection.findOne({ _id: dataStoreConfig.documentId });
  if (legacy?.state) {
    await legacyCollection.updateOne({ _id: dataStoreConfig.documentId }, {
      $set: { state: locationCipher.encryptState(locationCipher.decryptState(legacy.state)) },
    });
  }
}
await migrateStoredMessageMedia().catch((error) => {
  console.warn('Stored message media migration failed', {
    message: error.message,
  });
});

server.listen(port, () => {
  console.log(`Hoomy backend listening on ${port}`);
});

let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  const drained = new Promise((resolve) => server.close(resolve));
  io.close();
  clearTimeout(persistTimer);
  try {
    await drained;
    clearTimeout(persistTimer);
    await persistDbNow();
    await mongoClient?.close();
    await mysqlPool?.end();
    process.exit(0);
  } catch (error) {
    console.error('Shutdown persistence failed', { message: error.message });
    process.exit(1);
  }
}
process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);

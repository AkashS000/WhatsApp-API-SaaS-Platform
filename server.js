const express = require('express');
const cors = require('cors');
const path = require('path');
const { Client, LocalAuth } = require('whatsapp-web.js');
const QRCode = require('qrcode');
const { v4: uuidv4 } = require('uuid');

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static(__dirname));

// Firebase Realtime Database URL
const FIREBASE_DB_URL = (process.env.FIREBASE_DB_URL || 'https://cafe-be13a-default-rtdb.firebaseio.com').replace(/\/$/, '');

// Active WhatsApp Clients Memory Store
const activeClients = new Map();
const qrCodes = new Map();
const clientStatus = new Map();

// Firebase REST Helpers
async function getUserData(userId) {
  try {
    const res = await fetch(`${FIREBASE_DB_URL}/wa_api_users/${encodeURIComponent(userId)}.json`);
    return await res.json();
  } catch (e) {
    return null;
  }
}

async function saveUserData(userId, data) {
  try {
    await fetch(`${FIREBASE_DB_URL}/wa_api_users/${encodeURIComponent(userId)}.json`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data)
    });
  } catch (e) {
    console.error('Firebase Save Error:', e.message);
  }
}

async function findUserByApiKey(apiKey) {
  try {
    const res = await fetch(`${FIREBASE_DB_URL}/wa_api_users.json`);
    const allUsers = await res.json();
    if (!allUsers) return null;
    for (const [uid, val] of Object.entries(allUsers)) {
      if (val && val.apiKey === apiKey) return uid;
    }
  } catch (e) {}
  return null;
}

// Serve SaaS Web Portal on Root URL
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

// 1. Initialize User WhatsApp Instance & Generate API Key
app.post('/api/instance/init', async (req, res) => {
  const { userId } = req.body;
  if (!userId) return res.status(400).json({ error: 'userId is required' });

  let userData = await getUserData(userId);
  if (!userData || !userData.apiKey) {
    const newApiKey = 'wa_live_' + uuidv4().replace(/-/g, '');
    userData = {
      apiKey: newApiKey,
      status: 'INITIALIZING',
      messagesSent: 0,
      createdAt: Date.now()
    };
    await saveUserData(userId, userData);
  }

  if (activeClients.has(userId)) {
    return res.json({
      status: clientStatus.get(userId) || 'INITIALIZING',
      qr: qrCodes.get(userId) || null,
      apiKey: userData.apiKey
    });
  }

  clientStatus.set(userId, 'INITIALIZING');

  const client = new Client({
    authStrategy: new LocalAuth({ clientId: `user_${userId}` }),
    webVersionCache: {
      type: 'remote',
      remotePath: 'https://raw.githubusercontent.com/wppconnect-team/wa-version/main/html/2.2412.54.html'
    },
    puppeteer: {
      headless: 'new',
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-accelerated-2d-canvas',
        '--no-first-run',
        '--no-zygote',
        '--disable-gpu',
        '--disable-extensions',
        '--js-flags=--max-old-space-size=350'
      ]
    }
  });

  client.on('qr', async (qr) => {
    const qrDataUrl = await QRCode.toDataURL(qr);
    qrCodes.set(userId, qrDataUrl);
    clientStatus.set(userId, 'QR_READY');
    await saveUserData(userId, { status: 'QR_READY' });
  });

  client.on('ready', async () => {
    qrCodes.delete(userId);
    clientStatus.set(userId, 'CONNECTED');
    const info = client.info;
    await saveUserData(userId, {
      status: 'CONNECTED',
      connectedNumber: info ? info.wid.user : 'Connected',
      connectedName: info ? info.pushname : 'WhatsApp User'
    });
  });

  client.on('disconnected', async () => {
    clientStatus.set(userId, 'DISCONNECTED');
    activeClients.delete(userId);
    await saveUserData(userId, { status: 'DISCONNECTED' });
  });

  activeClients.set(userId, client);
  client.initialize();

  res.json({
    status: 'INITIALIZING',
    apiKey: userData.apiKey,
    message: 'Instance booting up'
  });
});

// 2. Get Live QR & Connection Status
app.get('/api/instance/status/:userId', async (req, res) => {
  const { userId } = req.params;
  const userData = (await getUserData(userId)) || {};

  res.json({
    status: clientStatus.get(userId) || userData.status || 'OFFLINE',
    qr: qrCodes.get(userId) || null,
    apiKey: userData.apiKey || null,
    connectedNumber: userData.connectedNumber || null,
    messagesSent: userData.messagesSent || 0
  });
});

// 3. Regenerate API Key
app.post('/api/instance/regenerate-key', async (req, res) => {
  const { userId } = req.body;
  if (!userId) return res.status(400).json({ error: 'userId required' });

  const newApiKey = 'wa_live_' + uuidv4().replace(/-/g, '');
  await saveUserData(userId, { apiKey: newApiKey });
  res.json({ success: true, apiKey: newApiKey });
});

// 4. Logout / Disconnect Instance
app.post('/api/instance/logout', async (req, res) => {
  const { userId } = req.body;
  const client = activeClients.get(userId);
  if (client) {
    try { await client.logout(); } catch (e) {}
    activeClients.delete(userId);
  }
  clientStatus.set(userId, 'DISCONNECTED');
  qrCodes.delete(userId);
  await saveUserData(userId, { status: 'DISCONNECTED', connectedNumber: null });
  res.json({ success: true });
});

// 5. PUBLIC REST API FOR CUSTOMERS (Website / App Integration)
app.post('/api/v1/send-message', async (req, res) => {
  const apiKey = req.headers['x-api-key'] || req.body.api_key;
  const { phone, message } = req.body;

  if (!apiKey || !phone || !message) {
    return res.status(400).json({
      success: false,
      error: 'Missing required fields: api_key, phone, message'
    });
  }

  const matchedUserId = await findUserByApiKey(apiKey);
  if (!matchedUserId) {
    return res.status(401).json({ success: false, error: 'Invalid API Key' });
  }

  const client = activeClients.get(matchedUserId);
  if (!client || clientStatus.get(matchedUserId) !== 'CONNECTED') {
    return res.status(503).json({
      success: false,
      error: 'WhatsApp instance is not connected. Please scan QR on dashboard.'
    });
  }

  try {
    let cleanPhone = String(phone).replace(/\D/g, '');
    if (cleanPhone.length === 10) cleanPhone = '91' + cleanPhone;
    const chatId = `${cleanPhone}@c.us`;

    const sentMsg = await client.sendMessage(chatId, message);

    const currentData = (await getUserData(matchedUserId)) || {};
    await saveUserData(matchedUserId, { messagesSent: (currentData.messagesSent || 0) + 1 });

    res.json({
      success: true,
      messageId: sentMsg.id._serialized,
      to: cleanPhone,
      status: 'SENT'
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`WAAPI SaaS Platform running on port ${PORT}`));

// baileys-server.js
// Run with: node baileys-server.js

import makeWASocket, {
  DisconnectReason,
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
} from '@whiskeysockets/baileys';
import QRCode from 'qrcode';

const SUPABASE_FUNCTION_URL = 'https://wziulrwvfcvynfzmpyxk.supabase.co/functions/v1/whatsapp-bot';
const SUPABASE_ANON_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Ind6aXVscnd2ZmN2eW5mem1weXhrIiwicm9sZSI6ImFub24iLCJpYXQiOjE3NjY3NjQ4OTMsImV4cCI6MjA4MjM0MDg5M30.Ws3Se1SlNoJ9_EBP-oqzOqbtvu4ypbyAdJuN3Qt6FOc';
const USER_ID = '955f7b9f-1e35-4766-91d0-714aba7b2485';

function headers() {
  return {
    'Content-Type': 'application/json',
    // Required so the backend function accepts the request
    apikey: SUPABASE_ANON_KEY,
    Authorization: 'Bearer ' + SUPABASE_ANON_KEY,
  };
}

async function callBackend(action, data) {
  const res = await fetch(SUPABASE_FUNCTION_URL, {
    method: 'POST',
    headers: headers(),
    body: JSON.stringify({ action, userId: USER_ID, data }),
  });

  const text = await res.text();
  if (!res.ok) {
    throw new Error(action + ' failed: ' + res.status + ' ' + text);
  }

  try {
    return JSON.parse(text);
  } catch {
    return { raw: text };
  }
}

// Helper to update connection status
async function updateConnectionStatus(isConnected, phoneNumber = null) {
  const out = await callBackend('update_connection', { isConnected, phoneNumber });
  console.log('[backend] update_connection ok:', out);
}

async function connectToWhatsApp() {
  const { state, saveCreds } = await useMultiFileAuthState('auth_info');
  const { version } = await fetchLatestBaileysVersion();

  const sock = makeWASocket({
    version,
    auth: state,
    printQRInTerminal: false, // Using image file instead
  });

  sock.ev.on('creds.update', saveCreds);

  // IMPORTANT: heartbeat so the dashboard updates even if connection.update is flaky
  let lastSentConnected = null;
  let lastSentPhone = null;

  setInterval(async () => {
    try {
      const currentPhone = sock.user?.id?.split(':')[0] || null;
      const currentConnected = Boolean(sock.user);

      // Only send when something changes
      if (currentConnected !== lastSentConnected || currentPhone !== lastSentPhone) {
        lastSentConnected = currentConnected;
        lastSentPhone = currentPhone;
        await updateConnectionStatus(currentConnected, currentPhone);
      }
    } catch (e) {
      console.error('[backend] heartbeat update_connection error:', e?.message || e);
    }
  }, 15000);

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      try {
        // Save QR code as image file
        await QRCode.toFile('whatsapp-qr.png', qr);
        console.log('\n✅ QR Code saved as whatsapp-qr.png');
        console.log('📁 File location: C:\\Users\\TeddySec\\bot\\whatsapp-qr.png');
        console.log('📱 Open this file and scan it with WhatsApp\n');
      } catch (err) {
        console.error('❌ Error saving QR code:', err);
        // Fallback: print to terminal
        console.log('\n📱 QR Code (scan with WhatsApp):\n');
        console.log(qr);
      }
    }

    if (connection === 'close') {
      try {
        await updateConnectionStatus(false);
      } catch (e) {
        console.error('[backend] update_connection(close) error:', e?.message || e);
      }

      const shouldReconnect =
        lastDisconnect?.error?.output?.statusCode !== DisconnectReason.loggedOut;

      if (shouldReconnect) {
        console.log('Reconnecting...');
        connectToWhatsApp();
      } else {
        console.log('Logged out. Delete auth_info folder and restart to reconnect.');
      }
    } else if (connection === 'open') {
      console.log('✅ Connected to WhatsApp!');

      const currentPhone = sock.user?.id?.split(':')[0] || null;

      try {
        await updateConnectionStatus(true, currentPhone);
      } catch (e) {
        console.error('[backend] update_connection(open) error:', e?.message || e);
      }

      // Sync groups (best-effort)
      try {
        const groups = await sock.groupFetchAllParticipating();
        await callBackend('sync_groups', {
          groups: Object.values(groups).map((g) => ({
            id: g.id,
            name: g.subject,
            description: g.desc,
            participants: g.participants,
          })),
        });
        console.log('📋 Groups synced!');
      } catch (e) {
        console.error('[backend] sync_groups error:', e?.message || e);
      }
    }
  });

  // Handle incoming messages
  sock.ev.on('messages.upsert', async ({ messages }) => {
    for (const msg of messages) {
      if (!msg.key.fromMe && msg.message) {
        const text =
          msg.message.conversation || msg.message.extendedTextMessage?.text || '';

        if (!text) continue;

        console.log('📩 Received:', text, 'from', msg.pushName);

        try {
          const data = await callBackend('process_message', {
            message: text,
            groupId: msg.key.remoteJid,
            senderId: msg.key.participant || msg.key.remoteJid,
            senderName: msg.pushName,
          });

          if (data?.response) {
            await sock.sendMessage(msg.key.remoteJid, { text: data.response });
            console.log('📤 Sent response:', data.response);
          }
        } catch (e) {
          console.error('[backend] process_message error:', e?.message || e);
        }
      }
    }
  });

  // Check for scheduled messages every minute
  setInterval(async () => {
    try {
      const data = await callBackend('send_scheduled', {});
      for (const msg of data.messages || []) {
        if (msg.groupId) {
          await sock.sendMessage(msg.groupId, { text: msg.content });
          console.log('📤 Sent scheduled message to', msg.groupId);
        }
      }
    } catch (e) {
      console.error('[backend] send_scheduled error:', e?.message || e);
    }
  }, 60000);
}

connectToWhatsApp();

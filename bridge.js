const {
  default: makeWASocket,
  useMultiFileAuthState,
  downloadMediaMessage,
  DisconnectReason,
} = require('@whiskeysockets/baileys');
const express = require('express');
const axios = require('axios');
const pino = require('pino');
const qrcode = require('qrcode-terminal');
const fs = require('fs');
const path = require('path');

const app = express();
app.use(express.json({ limit: '50mb' }));

// الإعدادات: بحد أقصى 4 جلسات (أرقام) و 5 مجموعات
const SESSION_IDS = ['phone_1', 'phone_2', 'phone_3', 'phone_4'].slice(0, 4);
const ALLOWED_GROUPS = new Set([
  // ضع معرفات المجموعات هنا (بحد أقصى 5 مجموعات)، أو اتركها فارغة للسماح بالكل
  // '120363000000000001@g.us',
]);
const PYTHON_API_URL = 'http://127.0.0.1:8000/process';
const sockets = {};

async function startSession(sessionId) {
  const authDir = path.join(__dirname, `auth_${sessionId}`);
  const { state, saveCreds } = await useMultiFileAuthState(authDir);

  const sock = makeWASocket({
    auth: state,
    logger: pino({ level: 'silent' }),
  });

  sockets[sessionId] = sock;
  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', (update) => {
    const { connection, lastDisconnect, qr } = update;
    if (qr) {
      console.log(`\n[${sessionId}] امسح رمز QR التالي لربط الرقم:`);
      qrcode.generate(qr, { small: true });
    }
    if (connection === 'close') {
      const shouldReconnect =
        lastDisconnect?.error?.output?.statusCode !== DisconnectReason.loggedOut;
      if (shouldReconnect) startSession(sessionId);
    } else if (connection === 'open') {
      console.log(`[${sessionId}] تم الاتصال بنجاح!`);
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;

    for (const msg of messages) {
      if (!msg.message || msg.key.fromMe) continue;

      const remoteJid = msg.key.remoteJid;
      // التحقق من حد الـ 5 مجموعات إذا تم تحديدها
      if (ALLOWED_GROUPS.size > 0 && !ALLOWED_GROUPS.has(remoteJid)) continue;
      if (ALLOWED_GROUPS.size > 5) {
        console.warn('تم تجاوز الحد الأقصى المسموح به (5 مجموعات).');
        continue;
      }

      // استخراج النص والتحقق من الكلمة المفتاحية "MENA" بحروف كبيرة
      const text =
        msg.message.conversation ||
        msg.message.extendedTextMessage?.text ||
        '';
      if (!text.includes('MENA')) continue; // تحقق حساس لحالة الأحرف (Case-sensitive)

      // التحقق من أن الرسالة عبارة عن رد (Reply) على مقطع فيديو
      const contextInfo = msg.message.extendedTextMessage?.contextInfo;
      const quotedMsg = contextInfo?.quotedMessage;
      if (!quotedMsg?.videoMessage) continue;

      try {
        // تحميل الفيديو المقتبس
        const fakeQuoted = {
          key: {
            remoteJid,
            id: contextInfo.stanzaId,
            participant: contextInfo.participant,
          },
          message: quotedMsg,
        };
        const videoBuffer = await downloadMediaMessage(fakeQuoted, 'buffer', {});

        // إرسال الفيديو إلى خادم بايثون للمعالجة
        await axios.post(PYTHON_API_URL, {
          session_id: sessionId,
          chat_jid: remoteJid,
          quoted_id: msg.key.id,
          text: text,
          video_base64: videoBuffer.toString('base64'),
        });
      } catch (err) {
        console.error(`[${sessionId}] خطأ أثناء معالجة الرسالة:`, err.message);
      }
    }
  });
}

// نقطة استقبال الملفات المعالجة من بايثون لإرسالها في المحادثة
app.post('/send-result', async (req, res) => {
  const { session_id, chat_jid, sticker_path, audio_path } = req.body;
  const sock = sockets[session_id];
  if (!sock) return res.status(404).json({ error: 'Session not found' });

  try {
    if (sticker_path && fs.existsSync(sticker_path)) {
      await sock.sendMessage(chat_jid, { sticker: fs.readFileSync(sticker_path) });
    }
    if (audio_path && fs.existsSync(audio_path)) {
      await sock.sendMessage(chat_jid, {
        audio: fs.readFileSync(audio_path),
        mimetype: 'audio/ogg; codecs=opus',
        ptt: true, // إرسال كرسالة صوتية
      });
    }
    res.json({ status: 'sent' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.listen(3000, () => {
  console.log('WhatsApp Bridge يعمل على المنفذ 3000');
  SESSION_IDS.forEach((id) => startSession(id));
});

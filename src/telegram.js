import 'dotenv/config';
import { readFile } from 'node:fs/promises';

const TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const CHAT_ID = process.env.TELEGRAM_CHAT_ID;

function assertConfigured() {
  if (!TOKEN || !CHAT_ID) {
    throw new Error('TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID must be set');
  }
}

export async function sendMessage(text, opts = {}) {
  assertConfigured();
  const body = { chat_id: CHAT_ID, text };
  // Default to Markdown; pass { parseMode: null } for plain text (e.g. when sending URLs).
  if (opts.parseMode !== null) body.parse_mode = opts.parseMode ?? 'Markdown';
  if (opts.disablePreview) body.disable_web_page_preview = true;
  const res = await fetch(`https://api.telegram.org/bot${TOKEN}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    throw new Error(`Telegram sendMessage failed: ${res.status} ${await res.text()}`);
  }
}

export async function sendPhoto(filePath, caption = '', opts = {}) {
  assertConfigured();
  const buf = await readFile(filePath);
  const form = new FormData();
  form.append('chat_id', CHAT_ID);
  if (caption) {
    form.append('caption', caption);
    // Default to Markdown; pass { parseMode: null } for plain text (e.g. when caption contains a URL).
    if (opts.parseMode !== null) form.append('parse_mode', opts.parseMode ?? 'Markdown');
  }
  form.append('photo', new Blob([buf], { type: 'image/png' }), 'image.png');
  const res = await fetch(`https://api.telegram.org/bot${TOKEN}/sendPhoto`, {
    method: 'POST',
    body: form,
  });
  if (!res.ok) {
    throw new Error(`Telegram sendPhoto failed: ${res.status} ${await res.text()}`);
  }
}

if (process.argv[2] === 'test') {
  await sendMessage('Tennis bot: telegram test ok');
  console.log('Sent. Check your Telegram.');
}

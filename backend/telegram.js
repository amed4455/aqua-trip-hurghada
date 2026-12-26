// رسايل تليجرام لصاحب الشركة. الـ token بيتحط من الداشبورد ومبيرجعش للمتصفح تاني ولا بيتكتب في اللوج
const TOKEN_RE = /^\d{6,12}:[\w-]{30,60}$/;

async function call(token, method, params = {}) {
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(params),
      signal: AbortSignal.timeout(8000),
    });
    const data = await res.json().catch(() => ({}));
    return { ok: data.ok === true, status: res.status, result: data.result, description: data.description || '' };
  } catch (err) {
    return { ok: false, status: 0, description: err.name };
  }
}

// بيرجّع 'sent' أو 'blocked' (العميل قفل البوت أو مسح المحادثة) أو 'failed'
async function sendMessage(token, chatId, text, buttons) {
  const params = { chat_id: chatId, text, link_preview_options: { is_disabled: true } };
  if (buttons && buttons.length) params.reply_markup = { inline_keyboard: [buttons] };
  let r = await call(token, 'sendMessage', params);
  if (!r.ok && (r.status === 429 || r.status >= 500)) {
    await new Promise((resolve) => setTimeout(resolve, 1500));
    r = await call(token, 'sendMessage', params);
  }
  if (r.ok) return 'sent';
  if (r.status === 403 || /chat not found/i.test(r.description)) return 'blocked';
  console.error('فشل رسالة تليجرام:', r.status, r.description);
  return 'failed';
}

module.exports = { TOKEN_RE, call, sendMessage };

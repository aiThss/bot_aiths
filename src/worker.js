import * as cheerio from 'cheerio';

const PINBALL_REPORT_TIME_ZONE = 'Asia/Bangkok';
const PINBALL_REPORT_HOUR = 22;
const PINBALL_REPORT_STATE_KEY = 'pinball_daily_report_state';

const CHECK_INPUT_PROMPT = '🔍 Nhập tên hoặc SĐT khách hàng (từ 3 ký tự):';
const GETLINK_INPUT_PROMPT = '🌐 Nhập tên miền hoặc URL cần quét:';
const SEARCH_INPUT_PROMPT = '🔎 Nhập từ khóa cần tìm:';

const BOT_COMMANDS = [
  { command: 'c', description: 'Tra cứu thẻ & bi: /c tên/SĐT' },
  { command: 'xoa', description: 'Lấy bản ghi Pinball gần đây để cập nhật / xoá' },
  { command: 'baocao', description: 'Xem báo cáo ngày đã chốt hoặc chọn ngày' },
  { command: 'g', description: 'Quét liên kết: /g tenmien.com hoặc /g link tenmien.com' },
  { command: 's', description: 'Tìm kiếm web: /s từ khóa' },
  { command: 'w', description: 'Dự báo thời tiết Hà Nội: /w [số giờ]' },
  { command: 'weather', description: 'Dự báo thời tiết Hà Nội: /weather [số giờ]' },
  { command: 'id', description: 'Xem Telegram Chat ID của bạn' },
  { command: 'help', description: 'Xem hướng dẫn sử dụng bot' }
];

const HELP_TEXT = [
  '🤖 <b>Menu chức năng</b>',
  '',
  '• <b>/c tên/SĐT</b> — tra cứu số dư thẻ & bi của khách',
  '• <b>/xoa [tên/SĐT/ngày]</b> — lấy các bản ghi gần đây để cập nhật hoặc xoá (VD: <code>/xoa</code>, <code>/xoa 0816...</code>, <code>/xoa hôm nay</code>)',
  '• <b>/baocao</b> — xem báo cáo ngày đã chốt gần nhất',
  '  Dùng <code>/baocao hôm nay</code>, <code>/baocao hôm qua</code> hoặc <code>/baocao 04/08/2026</code> để chọn ngày',
  '• <b>/g tenmien.com</b> — quét link & tên miền (VD: <code>/g google.com</code> hoặc <code>/g link google.com</code>)',
  '• <b>/s từ khóa</b> — tìm kiếm web',
  '• <b>/w [số giờ]</b> hoặc <b>/weather [số giờ]</b> — xem thời tiết Hà Nội (mặc định 6 giờ tới, VD: <code>/w 12</code>)',
  '• <b>/id</b> — xem ID để thêm vào danh sách nhận thông báo',
  '',
  'Bạn cũng có thể bấm nút <b>Menu</b> cạnh ô nhập tin nhắn.'
].join('\n');

// ----------------------------------------------------
// Helpers & Telegram API Client
// ----------------------------------------------------
function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' }
  });
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function getAdminChatIds(env) {
  return [...new Set(
    [env.ADMIN_CHAT_ID, env.ADMIN_CHAT_IDS]
      .filter(Boolean)
      .join(',')
      .split(/[,;\s]+/)
      .map((value) => value.trim())
      .filter((value) => /^-?\d+$/.test(value))
  )];
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 15000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function telegramApi(env, method, payload = {}) {
  const res = await fetchWithTimeout(
    `https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload)
    },
    15000
  );
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok === false) {
    throw new Error(data.description || `Telegram API ${method} HTTP ${res.status}`);
  }
  return data.result;
}

function sendMessage(env, chatId, text, extra = {}) {
  return telegramApi(env, 'sendMessage', { chat_id: chatId, text, ...extra });
}

function deleteMessage(env, chatId, messageId) {
  return telegramApi(env, 'deleteMessage', { chat_id: chatId, message_id: messageId }).catch(() => {});
}

function answerCallbackQuery(env, callbackQueryId, text, extra = {}) {
  const payload = { callback_query_id: callbackQueryId, ...extra };
  if (text !== undefined) payload.text = text;
  return telegramApi(env, 'answerCallbackQuery', payload).catch(() => {});
}

function editMessageReplyMarkup(env, chatId, messageId, replyMarkup) {
  return telegramApi(env, 'editMessageReplyMarkup', {
    chat_id: chatId,
    message_id: messageId,
    reply_markup: replyMarkup
  });
}

function editMessageText(env, chatId, messageId, text, extra = {}) {
  return telegramApi(env, 'editMessageText', {
    chat_id: chatId,
    message_id: messageId,
    text,
    ...extra
  }).catch(() => {});
}

function constantTimeEqual(a, b) {
  const enc = new TextEncoder();
  const ba = enc.encode(String(a || ''));
  const bb = enc.encode(String(b || ''));
  if (ba.length === 0 || ba.length !== bb.length) return false;
  let diff = 0;
  for (let i = 0; i < ba.length; i++) {
    diff |= ba[i] ^ bb[i];
  }
  return diff === 0;
}

function getPrivateAdminChatIds(env) {
  return getAdminChatIds(env).filter((id) => /^\d+$/.test(id));
}

async function handleAdminHubNotify(request, env) {
  const expected = String(env.INTERNAL_AUTH_SECRET || '').trim();
  const provided = request.headers.get('x-internal-secret') || '';
  if (!expected || !constantTimeEqual(provided, expected)) {
    return jsonResponse({ error: 'Unauthorized' }, 401);
  }

  const payload = await request.json().catch(() => null);
  if (!payload || typeof payload !== 'object') {
    return jsonResponse({ error: 'Invalid payload' }, 400);
  }

  const privateAdminIds = getPrivateAdminChatIds(env);
  if (privateAdminIds.length === 0) {
    return jsonResponse({ error: 'No private ADMIN_CHAT_IDS configured' }, 500);
  }

  const timeStr = escapeHtml(
    payload.timeLabel ||
      new Date().toLocaleString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' })
  );
  const ip = escapeHtml(payload.ip || 'Không rõ');
  const location = escapeHtml(payload.location || 'Không rõ');
  const ua = escapeHtml(String(payload.userAgent || 'Không rõ').slice(0, 140));

  let text = '';
  let replyMarkup;

  if (payload.type === 'challenge') {
    const challengeId = String(payload.challengeId || '').trim();
    const otp = escapeHtml(String(payload.otp || '').trim());
    if (!/^[a-f0-9-]{16,64}$/i.test(challengeId) || !/^\d{6}$/.test(otp)) {
      return jsonResponse({ error: 'Invalid challenge parameters' }, 400);
    }
    text = [
      '🔐 <b>Yêu cầu đăng nhập admin.aiths.cloud</b>',
      '',
      `🔑 <b>Mã OTP (hiệu lực 3 phút):</b> <code>${otp}</code>`,
      '',
      `🌐 <b>IP:</b> <code>${ip}</code>`,
      `📍 <b>Vị trí:</b> ${location}`,
      `💻 <b>Thiết bị:</b> ${ua}`,
      `🕒 <b>Thời gian:</b> ${timeStr}`,
      '',
      '<i>Bấm nút bên dưới để duyệt 1 chạm hoặc nhập mã 6 số trên trình duyệt.</i>'
    ].join('\n');
    replyMarkup = {
      inline_keyboard: [[
        { text: '✅ Duyệt đăng nhập', callback_data: `adm:ok:${challengeId}` },
        { text: '❌ Từ chối', callback_data: `adm:no:${challengeId}` }
      ]]
    };
  } else if (payload.type === 'alert') {
    const method = escapeHtml(payload.method || 'Không rõ');
    text = [
      '🛡️ <b>Đăng nhập thành công — admin.aiths.cloud</b>',
      '',
      `🔓 <b>Phương thức:</b> ${method}`,
      `🌐 <b>IP:</b> <code>${ip}</code>`,
      `📍 <b>Vị trí:</b> ${location}`,
      `💻 <b>Thiết bị:</b> ${ua}`,
      `🕒 <b>Thời gian:</b> ${timeStr}`,
      '',
      '<i>Nếu không phải bạn, bấm nút bên dưới ngay lập tức để khóa tất cả phiên.</i>'
    ].join('\n');
    replyMarkup = {
      inline_keyboard: [[
        { text: '🚨 Đăng xuất tất cả thiết bị', callback_data: 'adm:revoke_all' }
      ]]
    };
  } else {
    return jsonResponse({ error: 'Unsupported notification type' }, 400);
  }

  const results = await Promise.allSettled(
    privateAdminIds.map((chatId) =>
      sendMessage(env, chatId, text, {
        parse_mode: 'HTML',
        reply_markup: replyMarkup
      })
    )
  );
  const failed = results.filter((r) => r.status === 'rejected');
  if (failed.length === privateAdminIds.length) {
    return jsonResponse(
      { error: failed[0]?.reason?.message || 'Failed to deliver Telegram message' },
      502
    );
  }
  return jsonResponse({ ok: true, delivered: privateAdminIds.length - failed.length });
}

// ----------------------------------------------------
// Pinball Helpers
// ----------------------------------------------------
function normalizeActionLabel(value) {
  return /^Lấy$/i.test(String(value || '').trim()) ? 'Lấy' : 'Gửi';
}

function formatDepositTime(value) {
  const match = String(value || '').match(/^(\d{1,2}):(\d{2})/);
  if (!match) return String(value || 'Không rõ');
  return match[1].padStart(2, '0') + 'h' + match[2];
}

function formatDepositDate(value) {
  const match = String(value || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return String(value || 'Không rõ');
  return match[3] + '/' + match[2] + '/' + match[1];
}

function getLegacyDepositDate(id) {
  let date = new Date();
  if (/^[0-9a-f]{24}$/i.test(String(id || ''))) {
    const seconds = Number.parseInt(String(id).slice(0, 8), 16);
    if (Number.isFinite(seconds)) date = new Date(seconds * 1000);
  }
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Ho_Chi_Minh',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(date);
  const getPart = (type) => parts.find((part) => part.type === type)?.value || '';
  return getPart('year') + '-' + getPart('month') + '-' + getPart('day');
}

function getPinballAppUrl(env) {
  const configuredUrl = String(env.PINBALL_APP_URL || '').trim();
  const candidates = [configuredUrl, 'https://pinball.aiths.cloud'].filter(Boolean);

  for (const candidate of candidates) {
    try {
      const url = new URL(candidate);
      if (url.hostname.toLowerCase() === 'pinball.babyress.games') {
        return new URL('https://pinball.aiths.cloud');
      }
      if (url.protocol === 'http:' || url.protocol === 'https:') return url;
    } catch (_) {}
  }

  throw new Error('PINBALL_APP_URL không hợp lệ');
}

function buildPinballActionKeyboard(env, id) {
  const recordId = String(id || '').trim();
  if (!/^[0-9a-f]{24}$/i.test(recordId)) return {};

  const miniAppUrl = new URL('/telegram/record', getPinballAppUrl(env));
  miniAppUrl.searchParams.set('record', recordId);

  return {
    reply_markup: {
      inline_keyboard: [[
        { text: '✏️ Cập nhật', web_app: { url: miniAppUrl.href } },
        { text: '🗑️ Xoá bản ghi', callback_data: 'pb:del:' + recordId }
      ]]
    }
  };
}

function buildPinballUpdateActionKeyboard(env, id, historyId) {
  const recordId = String(id || '').trim();
  const updateId = String(historyId || '').trim();
  if (!/^[0-9a-f]{24}$/i.test(recordId) || !/^[0-9a-f]{24}$/i.test(updateId)) return {};

  const miniAppUrl = new URL('/telegram/record', getPinballAppUrl(env));
  miniAppUrl.searchParams.set('record', recordId);

  return {
    reply_markup: {
      inline_keyboard: [
        [
          { text: '✏️ Cập nhật', web_app: { url: miniAppUrl.href } },
          { text: '↩️ Xoá thay đổi', callback_data: 'pb:undo:' + recordId + ':' + updateId }
        ],
        [
          { text: '🗑️ Xoá bản ghi', callback_data: 'pb:del:' + recordId }
        ]
      ]
    }
  };
}

function buildPinballUpdateUndoConfirmKeyboard(id, historyId) {
  return {
    inline_keyboard: [[
      { text: 'Huỷ', callback_data: 'pb:undo-no:' + id + ':' + historyId },
      { text: 'Xác nhận xoá thay đổi', callback_data: 'pb:undo-yes:' + id + ':' + historyId }
    ]]
  };
}

function buildPinballDeleteConfirmKeyboard(id) {
  return {
    inline_keyboard: [[
      { text: 'Huỷ', callback_data: 'pb:no:' + id },
      { text: 'Xác nhận xoá', callback_data: 'pb:yes:' + id }
    ]]
  };
}

function isAuthorizedPinballAdmin(env, fromId, chatId) {
  const adminIds = getAdminChatIds(env);
  const uId = String(fromId || '');
  const cId = String(chatId || '');
  return Boolean(uId && cId && (adminIds.includes(uId) || adminIds.includes(cId)));
}

function describePinballApiError(error) {
  return error?.message || 'Không thể kết nối tới Pinball.';
}

async function pinballFetchJson(env, pathWithQuery, method = 'GET') {
  const endpoint = new URL(pathWithQuery, getPinballAppUrl(env));
  const res = await fetchWithTimeout(endpoint.href, {
    method,
    headers: { Authorization: 'Bearer ' + env.BOT_TOKEN }
  }, 15000);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.message || data.error || `HTTP ${res.status}`);
  }
  return data;
}

function parsePinballTotalText(value) {
  const text = String(value || '');
  const match =
    text.match(/Thẻ:\s*(\d+)\s*\|\s*Bi:\s*(\d+)/i) ||
    text.match(/(\d+)\s*thẻ\s*[·|+]\s*(\d+)\s*bi/i);
  if (!match) return null;
  return {
    cards: Number.parseInt(match[1], 10),
    balls: Number.parseInt(match[2], 10)
  };
}

function getPinballTotalsFromPayload(payload) {
  const totalText = parsePinballTotalText(payload.totalText);
  if (totalText) return totalText;

  const cards = Number(payload.totalCards);
  const balls = Number(payload.totalBalls);
  if (Number.isInteger(cards) && cards >= 0 && Number.isInteger(balls) && balls >= 0) {
    return { cards, balls };
  }
  return null;
}

async function fetchPinballCustomerTotals(env, payload) {
  const payloadTotals = getPinballTotalsFromPayload(payload);
  if (payloadTotals) return payloadTotals;

  const phone = String(payload.phone || '').trim();
  if (!phone) return null;

  try {
    const endpoint = new URL('/api/deposits', getPinballAppUrl(env));
    endpoint.searchParams.set('phone', phone);
    endpoint.searchParams.set('limit', '1');
    const res = await fetchWithTimeout(endpoint.href, {}, 15000);
    const data = await res.json().catch(() => ({}));
    const deposits = Array.isArray(data?.deposits) ? data.deposits : [];
    if (deposits.length === 0) return { cards: 0, balls: 0 };
    return parsePinballTotalText(deposits[0]?.totalText);
  } catch (error) {
    console.error('Failed to fetch Pinball customer totals:', error.message);
    return null;
  }
}

function formatPinballTotalLine(totals) {
  if (!totals) return '• <b>Tổng:</b> Không lấy được số dư';
  return '• <b>Tổng:</b> ' + totals.cards + ' thẻ + ' + totals.balls + ' bi';
}

// ----------------------------------------------------
// Daily Pinball Report (KV + Cron)
// ----------------------------------------------------
function getPinballReportDateParts(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: PINBALL_REPORT_TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(date);
  const getPart = (type) => parts.find((part) => part.type === type)?.value || '';
  return {
    date: getPart('year') + '-' + getPart('month') + '-' + getPart('day'),
    displayDate: getPart('day') + '/' + getPart('month') + '/' + getPart('year')
  };
}

function getPinballReportDeadline(date) {
  return new Date(date + 'T' + String(PINBALL_REPORT_HOUR).padStart(2, '0') + ':00:00+07:00');
}

function getPreviousPinballReportDate(date) {
  return getPinballReportDateParts(
    new Date(getPinballReportDeadline(date).getTime() - 24 * 60 * 60 * 1000)
  ).date;
}

function getMostRecentlyCompletedPinballReportDate(now = new Date()) {
  const { date } = getPinballReportDateParts(now);
  return now.getTime() >= getPinballReportDeadline(date).getTime()
    ? date
    : getPreviousPinballReportDate(date);
}

function isValidPinballReportDate(date) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const parsed = new Date(date + 'T00:00:00+07:00');
  return !Number.isNaN(parsed.getTime()) && getPinballReportDateParts(parsed).date === date;
}

function getRequestedPinballReportDate(argument, now = new Date()) {
  const normalizedArgument = String(argument || '').trim().toLowerCase();
  const today = getPinballReportDateParts(now).date;

  if (!normalizedArgument) return getMostRecentlyCompletedPinballReportDate(now);
  if (['hom nay', 'hôm nay', 'today'].includes(normalizedArgument)) return today;
  if (['hom qua', 'hôm qua', 'yesterday'].includes(normalizedArgument)) {
    return getPreviousPinballReportDate(today);
  }

  const vietnameseDate = normalizedArgument.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  const date = vietnameseDate
    ? vietnameseDate[3] + '-' + vietnameseDate[2].padStart(2, '0') + '-' + vietnameseDate[1].padStart(2, '0')
    : normalizedArgument;

  return isValidPinballReportDate(date) ? date : null;
}

function formatDailyPinballReports(report) {
  const summary = [
    '📊 <b>Báo cáo Pinball ngày ' + escapeHtml(formatDepositDate(report.date)) + '</b>',
    '',
    '• Khách đã gửi: <b>' + report.uniqueCustomers + '</b>',
    '• Lượt ghi nhận: <b>' + report.totalRecords + '</b>',
    '• Tổng thẻ gửi: <b>' + report.cardsDeposited + '</b>',
    '• Tổng bi gửi: <b>' + report.ballsDeposited + '</b>',
    '',
    '<b>Chi tiết khách:</b>'
  ].join('\n');

  const customerLines = report.customers.map((customer) =>
    '• ' + escapeHtml(customer.fullName) + ': <b>' + customer.cardsDeposited + '</b> thẻ, <b>' + customer.ballsDeposited + '</b> bi'
  );

  if (customerLines.length === 0) return [summary + '\n• Không có lượt gửi'];

  const messages = [];
  let message = summary;
  customerLines.forEach((line) => {
    if ((message + '\n' + line).length > 3900) {
      messages.push(message);
      message = '<b>Chi tiết khách (tiếp):</b>\n' + line;
      return;
    }
    message += '\n' + line;
  });
  messages.push(message);
  return messages;
}

async function fetchDailyPinballReport(env, date) {
  const report = await pinballFetchJson(env, '/api/bot/daily-report?date=' + encodeURIComponent(date), 'GET');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(report.date || ''))) {
    throw new Error('Pinball trả về dữ liệu báo cáo không hợp lệ.');
  }
  return {
    date: report.date,
    totalRecords: Number(report.totalRecords) || 0,
    uniqueCustomers: Number(report.uniqueCustomers) || 0,
    cardsDeposited: Number(report.cardsDeposited) || 0,
    ballsDeposited: Number(report.ballsDeposited) || 0,
    customers: Array.isArray(report.customers)
      ? report.customers.map((customer) => ({
          fullName: String(customer?.fullName || 'Không rõ'),
          cardsDeposited: Number(customer?.cardsDeposited) || 0,
          ballsDeposited: Number(customer?.ballsDeposited) || 0
        }))
      : []
  };
}

async function sendDailyPinballReport(env, date = getPinballReportDateParts().date) {
  const adminIds = getAdminChatIds(env);
  const report = await fetchDailyPinballReport(env, date);
  const messages = formatDailyPinballReports(report);
  const results = await Promise.allSettled(
    adminIds.map(async (chatId) => {
      for (const message of messages) {
        await sendMessage(env, chatId, message, { parse_mode: 'HTML' });
      }
    })
  );
  const failed = results.filter((r) => r.status === 'rejected');
  if (failed.length === adminIds.length) {
    throw failed[0]?.reason || new Error('Failed to send daily report');
  }
  console.log('Sent daily Pinball report for ' + date);
  return report;
}

async function sendMissedDailyPinballReportIfNeeded(env, now = new Date()) {
  const date = getMostRecentlyCompletedPinballReportDate(now);
  let lastSentDate = null;
  if (env.BOT_KV) {
    const state = await env.BOT_KV.get(PINBALL_REPORT_STATE_KEY, 'json').catch(() => null);
    lastSentDate = state?.lastSentDate || null;
  }

  if (lastSentDate === date) {
    console.log('Daily Pinball report for ' + date + ' was already sent.');
    return null;
  }

  const report = await sendDailyPinballReport(env, date);
  if (env.BOT_KV) {
    await env.BOT_KV.put(PINBALL_REPORT_STATE_KEY, JSON.stringify({ lastSentDate: date }));
  }
  return report;
}

// ----------------------------------------------------
// Webhook HTTP Handlers
// ----------------------------------------------------
async function handleDokployWebhook(request, env) {
  const url = new URL(request.url);
  const rawBody = await request.json().catch(() => ({}));

  const title = rawBody.title || rawBody.event || rawBody.appName || (rawBody.status ? `Dokploy ${rawBody.status}` : undefined);
  const message = rawBody.message || rawBody.description || rawBody.text || rawBody.details || (typeof rawBody === 'object' && Object.keys(rawBody).length > 0 ? JSON.stringify(rawBody) : '');
  const timestamp = rawBody.timestamp || rawBody.createdAt || rawBody.date;

  const appName = url.searchParams.get('appName') || url.searchParams.get('serviceName') || rawBody.appName || rawBody.applicationName || rawBody.serviceName || rawBody.projectName || rawBody.name || rawBody.application?.name || rawBody.project?.name || null;
  let appUrl = url.searchParams.get('appUrl') || url.searchParams.get('url') || rawBody.url || rawBody.appUrl || rawBody.applicationUrl || rawBody.domain || rawBody.host || rawBody.application?.url || null;

  if (!appUrl && typeof message === 'string') {
    const urlMatch = message.match(/https?:\/\/[^\s"'<>]+/i);
    if (urlMatch) appUrl = urlMatch[0];
  }

  if (!title && !message) {
    return jsonResponse({ error: 'Missing title and message in payload' }, 400);
  }

  try {
    let timeStr = '';
    try {
      const date = timestamp ? new Date(timestamp) : new Date();
      timeStr = date.toLocaleString('vi-VN', { timeZone: 'Asia/Bangkok' });
    } catch (_) {
      timeStr = new Date().toLocaleString('vi-VN', { timeZone: 'Asia/Bangkok' });
    }

    const fullText = `${title || ''} ${message || ''} ${rawBody.status || ''} ${rawBody.event || ''}`.toLowerCase();
    const isSuccess = /success|thành công|done|ok|completed/i.test(fullText);
    const isError = /fail|error|lỗi|failed|err/i.test(fullText);

    let icon = 'ℹ️';
    const statusLabel = title ? escapeHtml(title) : 'Thông báo Dokploy';
    if (isSuccess && !isError) icon = '✅';
    else if (isError) icon = '❌';
    else if (/restart|khởi động/i.test(fullText)) icon = '🔄';
    else if (/backup|sao lưu/i.test(fullText)) icon = '💾';
    else if (/cleanup|dọn dẹp/i.test(fullText)) icon = '🧹';

    let telegramMessage = `${icon} <b>[Dokploy Deployment]</b> ${statusLabel}\n\n`;
    if (appName) telegramMessage += `📦 <b>Dự án / Service:</b> <code>${escapeHtml(appName)}</code>\n`;
    const formattedMessage = message ? escapeHtml(message) : '';
    if (formattedMessage && formattedMessage !== statusLabel) {
      telegramMessage += `📝 <b>Chi tiết:</b>\n${formattedMessage}\n\n`;
    }
    telegramMessage += `🕒 <b>Thời gian:</b> ${timeStr}`;

    const telegramOptions = { parse_mode: 'HTML' };
    if (appUrl && /^https?:\/\//i.test(appUrl)) {
      telegramOptions.reply_markup = {
        inline_keyboard: [[{ text: '🌐 Mở Website', url: appUrl }]]
      };
    }

    const queryChatId = url.searchParams.get('chatId') || url.searchParams.get('chat_id');
    const targetChatIds = queryChatId ? [queryChatId] : getAdminChatIds(env);

    const deliveryResults = await Promise.allSettled(
      targetChatIds.map(async (chatId) => {
        try {
          return await sendMessage(env, chatId, telegramMessage, telegramOptions);
        } catch (_) {
          const plainMessage = `${icon} [Dokploy] ${title || 'Thông báo'}\n` +
            (appName ? `Dự án: ${appName}\n` : '') +
            `Chi tiết: ${message || ''}\nThời gian: ${timeStr}` +
            (appUrl ? `\nLink: ${appUrl}` : '');
          return await sendMessage(env, chatId, plainMessage);
        }
      })
    );

    const failed = deliveryResults.filter((r) => r.status === 'rejected');
    if (failed.length === targetChatIds.length) {
      return jsonResponse({ error: `Failed to send Telegram notification: ${failed[0]?.reason?.message || 'Unknown'}` }, 500);
    }

    return jsonResponse({ success: true, message: 'Notification sent to Telegram' });
  } catch (error) {
    return jsonResponse({ error: 'Failed to send Telegram notification: ' + error.message }, 500);
  }
}

async function handlePinballWebhook(request, env) {
  const payload = await request.json().catch(() => ({}));
  const adminIds = getAdminChatIds(env);

  const hasStructuredPayload = Boolean(
    payload.fullName && payload.phone && payload.actorName && payload.depositTime && payload.depositDate
  );
  const hasLegacyPayload = Boolean(payload.id && payload.title && payload.type);

  if (!hasStructuredPayload && !hasLegacyPayload) {
    return jsonResponse({ error: 'Missing required Pinball webhook fields' }, 400);
  }

  const isUpdatePayload = String(payload.event || '').trim().toUpperCase() === 'UPDATE';
  if (isUpdatePayload) {
    if (
      !hasStructuredPayload ||
      !/^[0-9a-f]{24}$/i.test(String(payload.id || '')) ||
      !/^[0-9a-f]{24}$/i.test(String(payload.historyId || ''))
    ) {
      return jsonResponse({ error: 'Missing Pinball update identifiers' }, 400);
    }

    try {
      const customerName = String(payload.fullName).trim();
      const phone = String(payload.phone).trim();
      const staffName = String(payload.actorName).trim();
      const content = String(payload.content || 'Không có mô tả thay đổi.').trim();
      const totals = getPinballTotalsFromPayload(payload);
      const message = [
        '✏️ <b>Cập nhật mới từ Pinball!</b>',
        '',
        '• <b>Khách hàng:</b> ' + escapeHtml(customerName),
        '• <b>Số điện thoại:</b> ' + escapeHtml(phone),
        '• <b>Thay đổi:</b> ' + escapeHtml(content),
        formatPinballTotalLine(totals),
        '• <b>Nhân viên:</b> ' + escapeHtml(staffName) +
          ' cập nhật lúc ' + escapeHtml(formatDepositTime(payload.depositTime)) +
          ' ' + escapeHtml(formatDepositDate(payload.depositDate))
      ].join('\n');

      const telegramOptions = {
        parse_mode: 'HTML',
        ...buildPinballUpdateActionKeyboard(env, payload.id, payload.historyId)
      };

      const deliveryResults = await Promise.allSettled(
        adminIds.map((chatId) => sendMessage(env, chatId, message, telegramOptions))
      );
      const failed = deliveryResults.filter((r) => r.status === 'rejected');
      if (failed.length === adminIds.length) {
        throw failed[0]?.reason || new Error('Failed to deliver update');
      }
      return jsonResponse({ success: true, message: 'Update notification sent to admin' });
    } catch (error) {
      return jsonResponse({ error: 'Failed to send Telegram update notification: ' + error.message }, 500);
    }
  }

  try {
    const actionGroups = { 'Gửi': [], 'Lấy': [] };
    let customerName, phone, staffName, depositTime, depositDate;

    if (hasStructuredPayload) {
      customerName = String(payload.fullName).trim();
      phone = String(payload.phone).trim();
      staffName = String(payload.actorName).trim();
      depositTime = String(payload.depositTime).trim();
      depositDate = String(payload.depositDate).trim();

      const cards = Number(payload.cards || 0);
      const balls = Number(payload.balls || 0);
      if (cards > 0) actionGroups[normalizeActionLabel(payload.cardAction)].push(String(cards) + ' thẻ');
      if (balls > 0) actionGroups[normalizeActionLabel(payload.ballAction)].push(String(balls) + ' bi');
    } else {
      const title = String(payload.title);
      const type = String(payload.type);
      const customerMatch = title.match(/^(.*?)\s*\(([^()]*)\)\s*$/);
      const detailMatch = type.match(/^(.*?)\s*\(Bởi\s+(.*?)\s+lúc\s+([^)]+)\)\s*$/i);

      customerName = customerMatch ? customerMatch[1].trim() : title.trim();
      phone = customerMatch ? customerMatch[2].trim() : 'Không rõ';
      staffName = detailMatch ? detailMatch[2].trim() : 'Không rõ';
      depositTime = detailMatch ? detailMatch[3].trim() : 'Không rõ';
      depositDate = getLegacyDepositDate(payload.id);

      const rawAction = detailMatch ? detailMatch[1].trim() : type.trim();
      rawAction.split(/\s*\+\s*/).forEach((part) => {
        const actionMatch = part.match(/^(Gửi|Lấy)\s+(.+)$/i);
        const label = actionMatch ? normalizeActionLabel(actionMatch[1]) : 'Gửi';
        const item = (actionMatch ? actionMatch[2] : part).trim();
        if (item) actionGroups[label].push(item);
      });
    }

    const actionLines = ['Gửi', 'Lấy']
      .filter((label) => actionGroups[label].length > 0)
      .map((label) => '• <b>' + label + ':</b> ' + escapeHtml(actionGroups[label].join(', ')));
    if (actionLines.length === 0) actionLines.push('• <b>Thao tác:</b> Không thay đổi thẻ hoặc bi');

    const customerTotals = await fetchPinballCustomerTotals(env, { ...payload, phone });
    const message = [
      '🔔 <b>Thông báo mới từ Pinball!</b>',
      '',
      '• <b>Tên khách hàng:</b> ' + escapeHtml(customerName),
      '• <b>Số điện thoại:</b> ' + escapeHtml(phone),
      ...actionLines,
      formatPinballTotalLine(customerTotals),
      '• <b>Nhân viên:</b> ' + escapeHtml(staffName) +
        ' tạo lúc ' + escapeHtml(formatDepositTime(depositTime)) +
        ' ' + escapeHtml(formatDepositDate(depositDate))
    ].join('\n');

    const telegramOptions = { parse_mode: 'HTML', ...buildPinballActionKeyboard(env, payload.id) };
    const deliveryResults = await Promise.allSettled(
      adminIds.map((chatId) => sendMessage(env, chatId, message, telegramOptions))
    );
    const failed = deliveryResults.filter((r) => r.status === 'rejected');
    if (failed.length === adminIds.length) {
      throw failed[0]?.reason || new Error('Failed to deliver notification');
    }
    return jsonResponse({ success: true, message: 'Notification sent to admin' });
  } catch (error) {
    return jsonResponse({ error: 'Failed to send Telegram notification: ' + error.message }, 500);
  }
}

// ----------------------------------------------------
// Bot Command Logic (Weather, GetLink, Search, Check, Baocao)
// ----------------------------------------------------
function decodeWeatherCode(code) {
  const map = {
    0: '☀️ Trời quang đãng', 1: '🌤️ Ít mây', 2: '⛅ Mây rải rác', 3: '☁️ Nhiều mây / U ám',
    45: '🌫️ Sương mù', 48: '🌫️ Sương muối / Sương băng',
    51: '🌧️ Mưa phùn nhẹ', 53: '🌧️ Mưa phùn vừa', 55: '🌧️ Mưa phùn dày đặc',
    56: '🌨️ Mưa phùn lạnh nhẹ', 57: '🌨️ Mưa phùn lạnh dày',
    61: '🌧️ Mưa rào nhẹ', 63: '🌧️ Mưa rào vừa', 65: '🌧️ Mưa rào nặng hạt',
    66: '🌨️ Mưa rào lạnh nhẹ', 67: '🌨️ Mưa rào lạnh nặng',
    71: '❄️ Tuyết rơi nhẹ', 73: '❄️ Tuyết rơi vừa', 75: '❄️ Tuyết rơi dày', 77: '❄️ Hạt tuyết',
    80: '🌧️ Mưa phùn ngắt quãng', 81: '🌧️ Mưa rào vừa', 82: '🌧️ Mưa rào rất to',
    85: '❄️ Tuyết rơi ngắt quãng nhẹ', 86: '❄️ Tuyết rơi ngắt quãng nặng',
    95: '⛈️ Dông bão', 96: '⛈️ Dông kèm mưa đá nhẹ', 99: '⛈️ Dông kèm mưa đá rất to'
  };
  return map[code] || '❓ Chưa rõ trạng thái';
}

async function handleWeather(env, chatId, arg) {
  try {
    let hours = 6;
    if (arg) {
      const parsed = parseInt(arg.split(/\s+/)[0], 10);
      if (!isNaN(parsed) && parsed > 0) hours = Math.min(parsed, 48);
    }

    const url = 'https://api.open-meteo.com/v1/forecast?latitude=21.0285&longitude=105.8542&hourly=temperature_2m,precipitation_probability,weathercode&timezone=Asia%2FBangkok';
    const res = await fetchWithTimeout(url, {}, 10000);
    const data = await res.json();
    const hourly = data.hourly;
    if (!hourly || !hourly.time) throw new Error('Cấu trúc dữ liệu API thời tiết không hợp lệ.');

    const localISO = new Date().toLocaleString('sv', { timeZone: 'Asia/Bangkok' }).replace(' ', 'T');
    const currentHourStr = localISO.substring(0, 13) + ':00';
    let startIndex = hourly.time.findIndex((t) => t >= currentHourStr);
    if (startIndex === -1) startIndex = 0;

    let message = `🌤️ *Dự báo thời tiết Hà Nội (${hours} giờ tới)*\n\n`;
    const endIndex = Math.min(startIndex + hours, hourly.time.length);
    for (let i = startIndex; i < endIndex; i++) {
      const timePart = hourly.time[i].split('T')[1];
      message += `🕒 *${timePart}* | 🌡️ *${hourly.temperature_2m[i]}°C* | 💧 *Mưa: ${hourly.precipitation_probability[i]}%* | ${decodeWeatherCode(hourly.weathercode[i])}\n`;
    }

    await sendMessage(env, chatId, message, { parse_mode: 'Markdown' });
  } catch (error) {
    await sendMessage(env, chatId, `❌ Lỗi khi lấy dữ liệu thời tiết: ${error.message}`);
  }
}

function normalizeTargetUrl(input) {
  let target = String(input || '').trim();
  if (!target) return null;
  target = target.replace(/^(?:link|url|getlink|site|web|scan)\s+/i, '').trim();
  if (['link', 'url', 'getlink', 'site', 'web', 'scan'].includes(target.toLowerCase())) return null;
  target = target.replace(/\s+/g, '');
  if (!target) return null;
  if (!/^https?:\/\//i.test(target)) target = 'https://' + target;
  const parsed = new URL(target);
  parsed.hash = '';
  if (!parsed.hostname.includes('.') && parsed.hostname !== 'localhost') {
    parsed.hostname += '.com';
  }
  return parsed;
}

function cleanText(value, fallback = 'Liên kết') {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  return text || fallback;
}

function deduplicateLinks(items) {
  const seen = new Set();
  return items.filter((item) => {
    const key = item.url.toLowerCase().replace(/\/$/, '');
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

async function fetchWebsiteHtml(url) {
  const headers = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'vi,en-US;q=0.9,en;q=0.8'
  };

  try {
    const res = await fetchWithTimeout(url.href, { headers, redirect: 'follow' }, 15000);
    if (!res.ok) throw new Error(`Trang trả về HTTP ${res.status}.`);
    return { html: await res.text(), finalUrl: res.url || url.href };
  } catch (error) {
    if (url.protocol === 'https:') {
      const httpUrl = new URL(url.href);
      httpUrl.protocol = 'http:';
      try {
        const res = await fetchWithTimeout(httpUrl.href, { headers, redirect: 'follow' }, 15000);
        if (res.ok) return { html: await res.text(), finalUrl: res.url || httpUrl.href };
      } catch (_) {}
    }
    throw error;
  }
}

async function runGetLink(env, chatId, target) {
  let targetUrl;
  try { targetUrl = normalizeTargetUrl(target); } catch (_) { targetUrl = null; }
  if (!targetUrl) {
    return sendMessage(env, chatId, '⚠️ Tên miền hoặc URL không hợp lệ. Ví dụ: /g google.com hoặc /g link google.com');
  }

  const statusMsg = await sendMessage(env, chatId, '🔎 Đang quét liên kết từ: ' + targetUrl.href);
  try {
    const { html, finalUrl: rawFinal } = await fetchWebsiteHtml(targetUrl);
    const finalUrl = new URL(rawFinal, targetUrl.href);
    const hostname = finalUrl.hostname.toLowerCase().replace(/^www\./, '');
    const brandName = hostname.split('.')[0];
    const $ = cheerio.load(html);
    const mirrors = [], external = [], internal = [];

    const classify = (title, rawUrl) => {
      try {
        const absolute = new URL(rawUrl, finalUrl.href);
        if (!['http:', 'https:'].includes(absolute.protocol)) return;
        absolute.hash = '';
        const linkHost = absolute.hostname.toLowerCase().replace(/^www\./, '');
        const item = { title: cleanText(title, linkHost), url: absolute.href };
        if (linkHost === hostname) internal.push(item);
        else if (linkHost.includes(brandName)) mirrors.push(item);
        else external.push(item);
      } catch (_) {}
    };

    $('a[href]').each((_, el) => classify($(el).text(), $(el).attr('href')));
    const searchableText = $('script').map((_, el) => $(el).html()).get().join('\n');
    const domainRegex = /(?:https?:\/\/)?(?:[a-z0-9-]+\.)+[a-z]{2,24}(?:\/[a-z0-9._~:/?#\[\]@!$&'()*+,;=%-]*)?/gi;
    (searchableText.match(domainRegex) || []).slice(0, 100).forEach((value) => {
      classify('Tên miền được phát hiện', /^https?:\/\//i.test(value) ? value : 'https://' + value);
    });

    const uniqueMirrors = deduplicateLinks(mirrors).slice(0, 8);
    const uniqueExternal = deduplicateLinks(external).slice(0, 8);
    const uniqueInternal = deduplicateLinks(internal).slice(0, 6);
    await deleteMessage(env, chatId, statusMsg.message_id);

    if (!uniqueMirrors.length && !uniqueExternal.length && !uniqueInternal.length) {
      return sendMessage(env, chatId, '⚠️ Trang mở được nhưng không tìm thấy liên kết công khai trong HTML. Trang có thể tải nội dung bằng JavaScript.');
    }

    const lines = ['🔗 <b>Kết quả quét:</b> ' + escapeHtml(finalUrl.href), ''];
    const appendGroup = (heading, items) => {
      if (!items.length) return;
      lines.push('<b>' + heading + '</b>');
      items.forEach((item) => lines.push('• <a href="' + escapeHtml(item.url) + '">' + escapeHtml(item.title) + '</a>'));
      lines.push('');
    };
    appendGroup('🌐 Tên miền/cổng liên quan', uniqueMirrors);
    appendGroup('📢 Liên kết ngoài', uniqueExternal);
    if (!uniqueMirrors.length && !uniqueExternal.length) appendGroup('🏠 Liên kết trong trang', uniqueInternal);
    else if (uniqueInternal.length) lines.push('🏠 Có thêm ' + uniqueInternal.length + ' liên kết nội bộ.');

    return sendMessage(env, chatId, lines.join('\n').slice(0, 4000), {
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true }
    });
  } catch (error) {
    await deleteMessage(env, chatId, statusMsg.message_id);
    return sendMessage(env, chatId, '❌ Không quét được trang: ' + (error?.message || 'Không thể truy cập trang.'));
  }
}

function decodeDuckDuckGoUrl(href) {
  try {
    const parsed = new URL(href, 'https://duckduckgo.com');
    const redirect = parsed.searchParams.get('uddg');
    return redirect ? decodeURIComponent(redirect) : parsed.href;
  } catch (_) {
    return href;
  }
}

async function runSearch(env, chatId, query) {
  const statusMsg = await sendMessage(env, chatId, '🔎 Đang tìm kiếm: ' + query);
  try {
    let results = [];
    let sourceName = '';

    if (env.GOOGLE_API_KEY && env.GOOGLE_CSE_ID) {
      try {
        const gUrl = new URL('https://www.googleapis.com/customsearch/v1');
        gUrl.searchParams.set('q', query);
        gUrl.searchParams.set('key', env.GOOGLE_API_KEY);
        gUrl.searchParams.set('cx', env.GOOGLE_CSE_ID);
        gUrl.searchParams.set('num', '5');
        const res = await fetchWithTimeout(gUrl.href, {}, 10000);
        const data = await res.json();
        results = (data.items || []).map((item) => ({
          title: cleanText(item.title, item.link),
          url: item.link,
          snippet: cleanText(item.snippet, '')
        }));
        if (results.length) sourceName = 'Google Custom Search';
      } catch (_) {}
    }

    if (!results.length) {
      try {
        const ddgUrl = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}&kl=vn-vi`;
        const res = await fetchWithTimeout(ddgUrl, {
          headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124 Safari/537.36',
            'Accept-Language': 'vi,en-US;q=0.9,en;q=0.8'
          }
        }, 15000);
        const $ = cheerio.load(await res.text());
        const ddgResults = [];
        $('.result, .results_links').each((_, el) => {
          const link = $(el).find('.result__a, .result-link').first();
          const href = link.attr('href');
          if (!href) return;
          const snippet = $(el).find('.result__snippet, .result-snippet').first().text();
          ddgResults.push({
            title: cleanText(link.text(), href),
            url: decodeDuckDuckGoUrl(href),
            snippet: cleanText(snippet, '')
          });
        });
        results = deduplicateLinks(ddgResults).slice(0, 5);
        if (results.length) sourceName = 'DuckDuckGo';
      } catch (_) {}
    }

    if (!results.length) {
      for (const lang of ['vi', 'en']) {
        try {
          const wUrl = `https://${lang}.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(query)}&utf8=1&format=json&srlimit=5`;
          const res = await fetchWithTimeout(wUrl, { headers: { 'User-Agent': 'PinballTelegramBot/1.0' } }, 10000);
          const data = await res.json();
          results = (data?.query?.search || []).map((item) => ({
            title: item.title,
            url: `https://${lang}.wikipedia.org/wiki/${encodeURIComponent(item.title.replace(/ /g, '_'))}`,
            snippet: cleanText(String(item.snippet || '').replace(/<\/?[^>]+>/g, ''), '')
          }));
          if (results.length) {
            sourceName = 'Wikipedia';
            break;
          }
        } catch (_) {}
      }
    }

    await deleteMessage(env, chatId, statusMsg.message_id);
    if (!results.length) return sendMessage(env, chatId, '⚠️ Không tìm thấy kết quả. Hãy thử từ khóa cụ thể hơn.');

    const lines = ['🔎 <b>Kết quả cho:</b> ' + escapeHtml(query), ''];
    results.slice(0, 5).forEach((item, index) => {
      lines.push('<b>' + (index + 1) + '.</b> <a href="' + escapeHtml(item.url) + '">' + escapeHtml(item.title) + '</a>');
      if (item.snippet) lines.push(escapeHtml(item.snippet));
      lines.push('');
    });
    lines.push('<i>Nguồn: ' + escapeHtml(sourceName) + '</i>');

    return sendMessage(env, chatId, lines.join('\n').slice(0, 4000), {
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true }
    });
  } catch (error) {
    await deleteMessage(env, chatId, statusMsg.message_id);
    return sendMessage(env, chatId, '❌ Tìm kiếm thất bại: ' + (error?.message || 'Lỗi mạng'));
  }
}

async function runCheck(env, chatId, fromId, query) {
  if (!isAuthorizedPinballAdmin(env, fromId, chatId)) {
    return sendMessage(env, chatId, '⚠️ Bạn không có quyền sử dụng chức năng này.');
  }
  const q = String(query || '').trim();
  if (q.length < 3) {
    return sendMessage(env, chatId, '⚠️ Vui lòng nhập từ khóa tìm kiếm từ 3 ký tự trở lên (tên hoặc SĐT).');
  }

  const statusMsg = await sendMessage(env, chatId, '🔍 Đang tra cứu thông tin khách hàng: ' + q + '...');
  try {
    const endpoint = new URL('/api/deposits/lookup', getPinballAppUrl(env));
    endpoint.searchParams.set('q', q);
    const res = await fetchWithTimeout(endpoint.href, {}, 15000);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.message || `HTTP ${res.status}`);
    const suggestions = Array.isArray(data?.suggestions) ? data.suggestions : [];
    await deleteMessage(env, chatId, statusMsg.message_id);

    if (suggestions.length === 0) {
      return sendMessage(env, chatId, '❌ Không tìm thấy khách hàng nào khớp với từ khóa "<code>' + escapeHtml(q) + '</code>".', { parse_mode: 'HTML' });
    }

    const lines = ['🔍 <b>Kết quả tra cứu khách hàng:</b>', ''];
    suggestions.forEach((item) => {
      const statusEmoji = item.activeDeposits > 0 ? '🟢' : '⚪';
      lines.push(statusEmoji + ' <b>' + escapeHtml(item.fullName) + '</b>');
      lines.push('📱 SĐT: <code>' + escapeHtml(item.phone) + '</code>');
      lines.push('💳 Đang giữ: <b>' + item.totalCards + '</b> thẻ | 🟡 <b>' + item.totalBalls + '</b> bi');
      lines.push('');
    });
    return sendMessage(env, chatId, lines.join('\n').slice(0, 4000), { parse_mode: 'HTML' });
  } catch (error) {
    await deleteMessage(env, chatId, statusMsg.message_id);
    return sendMessage(env, chatId, '❌ Tra cứu thất bại: ' + (error?.message || 'Lỗi kết nối.'));
  }
}

function formatDepositActionSummary(item) {
  const parts = [];
  const cards = Number(item.cards || 0);
  const balls = Number(item.balls || 0);
  if (cards > 0) parts.push(`${String(item.cardAction || 'Gửi thẻ').replace(/\s*thẻ$/i, '')} ${cards} thẻ`);
  if (balls > 0) parts.push(`${String(item.ballAction || 'Gửi bi').replace(/\s*bi$/i, '')} ${balls} bi`);
  return parts.length > 0 ? parts.join(', ') : 'Không đổi thẻ/bi';
}

function formatPinballRecordCard(item) {
  const actor = item.createdByName || item.createdBy?.displayName || item.actorName || 'Không rõ';
  const totals = parsePinballTotalText(item.totalText);
  return [
    '📌 <b>Chi tiết bản ghi Pinball</b>',
    '',
    '• <b>Khách hàng:</b> ' + escapeHtml(item.fullName || 'Không rõ'),
    '• <b>Số điện thoại:</b> ' + escapeHtml(item.phone || 'Không rõ'),
    '• <b>Thao tác:</b> ' + escapeHtml(formatDepositActionSummary(item)),
    formatPinballTotalLine(totals),
    '• <b>Nhân viên:</b> ' + escapeHtml(actor) +
      ' lúc ' + escapeHtml(formatDepositTime(item.depositTime)) +
      ' ' + escapeHtml(formatDepositDate(item.depositDate)),
    '• <b>ID:</b> <code>' + escapeHtml(item.id) + '</code>'
  ].join('\n');
}

async function fetchPinballDeposits(env, queryArg) {
  const endpoint = new URL('/api/deposits', getPinballAppUrl(env));
  const q = String(queryArg || '').trim();

  if (!q) {
    endpoint.searchParams.set('limit', '8');
  } else {
    const parsedDate = getRequestedPinballReportDate(q);
    if (parsedDate) {
      endpoint.searchParams.set('date', parsedDate);
      endpoint.searchParams.set('limit', '10');
    } else if (/^[\d\s.+()-]{3,}$/.test(q)) {
      endpoint.searchParams.set('phone', q.replace(/\D/g, ''));
      endpoint.searchParams.set('limit', '8');
    } else {
      endpoint.searchParams.set('name', q);
      endpoint.searchParams.set('limit', '8');
    }
  }

  const res = await fetchWithTimeout(endpoint.href, {}, 15000);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || `HTTP ${res.status}`);
  return Array.isArray(data?.deposits) ? data.deposits : [];
}

async function runListRecordsForAction(env, chatId, fromId, queryArg) {
  if (!isAuthorizedPinballAdmin(env, fromId, chatId)) {
    return sendMessage(env, chatId, '⚠️ Bạn không có quyền sử dụng chức năng này.');
  }

  const statusMsg = await sendMessage(env, chatId, '🔎 Đang tải danh sách bản ghi Pinball...');
  try {
    const deposits = await fetchPinballDeposits(env, queryArg);
    await deleteMessage(env, chatId, statusMsg.message_id);

    if (deposits.length === 0) {
      return sendMessage(env, chatId, '⚠️ Không tìm thấy bản ghi nào khớp điều kiện.', { parse_mode: 'HTML' });
    }

    const title = queryArg
      ? `📋 <b>Bản ghi Pinball cho "<code>${escapeHtml(queryArg)}</code>":</b>`
      : '📋 <b>Các bản ghi Pinball gần đây nhất:</b>';

    const lines = [title, ''];
    const inline_keyboard = [];

    deposits.forEach((item, idx) => {
      const action = formatDepositActionSummary(item);
      const timeStr = `${formatDepositTime(item.depositTime)} ${formatDepositDate(item.depositDate)}`;
      lines.push(`<b>${idx + 1}. ${escapeHtml(item.fullName)}</b> (<code>${escapeHtml(item.phone)}</code>)`);
      lines.push(`   • ${escapeHtml(action)} — ${escapeHtml(timeStr)}`);
      inline_keyboard.push([
        {
          text: `${idx + 1}. ${item.fullName} (${action} • ${formatDepositTime(item.depositTime)})`.slice(0, 60),
          callback_data: 'pb:pick:' + item.id
        }
      ]);
    });

    lines.push('');
    lines.push('👇 <i>Bấm vào bản ghi bên dưới để xem chi tiết &amp; cập nhật / xoá:</i>');

    return sendMessage(env, chatId, lines.join('\n').slice(0, 4000), {
      parse_mode: 'HTML',
      reply_markup: { inline_keyboard }
    });
  } catch (error) {
    await deleteMessage(env, chatId, statusMsg.message_id);
    return sendMessage(env, chatId, '❌ Không tải được danh sách bản ghi: ' + describePinballApiError(error));
  }
}

// ----------------------------------------------------
// Telegram Update Router
// ----------------------------------------------------
async function handleCallbackQuery(env, cb) {
  const data = String(cb.data || '');
  const chatId = cb.message?.chat?.id;
  const messageId = cb.message?.message_id;
  const fromId = cb.from?.id;

  const checkAdmin = async () => {
    if (!isAuthorizedPinballAdmin(env, fromId, chatId)) {
      await answerCallbackQuery(env, cb.id, 'Bạn không có quyền thao tác.', { show_alert: true });
      return false;
    }
    return true;
  };

  let m;
  if (data === 'adm:revoke_all' || (m = data.match(/^adm:(ok|no):([a-f0-9-]{16,64})$/i))) {
    const privateAdminIds = getPrivateAdminChatIds(env);
    const isPrivateDm = cb.message?.chat?.type === 'private';
    const allowed =
      isPrivateDm &&
      privateAdminIds.includes(String(fromId || '')) &&
      privateAdminIds.includes(String(chatId || ''));
    if (!allowed) {
      await answerCallbackQuery(env, cb.id, 'Chỉ chủ sở hữu trong chat riêng tư mới được xác nhận.', { show_alert: true });
      return;
    }
    if (!env.ADMIN_HUB || !env.INTERNAL_AUTH_SECRET) {
      await answerCallbackQuery(env, cb.id, 'Chưa kết nối ADMIN_HUB.', { show_alert: true });
      return;
    }

    const action = data === 'adm:revoke_all' ? 'revoke_all' : m[1] === 'ok' ? 'approve' : 'deny';
    const challengeId = data === 'adm:revoke_all' ? null : m[2];
    const nowVn = new Date().toLocaleString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' });

    try {
      const res = await env.ADMIN_HUB.fetch('https://admin-hub.internal/internal/telegram/decision', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-internal-secret': env.INTERNAL_AUTH_SECRET
        },
        body: JSON.stringify({
          action,
          challengeId,
          telegramUserId: String(fromId)
        })
      });
      const resp = await res.json().catch(() => ({}));
      if (!res.ok) {
        const msg = resp.error || 'Yêu cầu đã hết hạn hoặc không hợp lệ.';
        await answerCallbackQuery(env, cb.id, msg, { show_alert: true });
        if (action !== 'revoke_all' && messageId) {
          await editMessageReplyMarkup(env, chatId, messageId, { inline_keyboard: [] }).catch(() => {});
        }
        return;
      }

      if (action === 'approve') {
        await answerCallbackQuery(env, cb.id, '✅ Đã duyệt đăng nhập!');
        if (messageId) {
          await editMessageText(
            env,
            chatId,
            messageId,
            `✅ <b>Đã duyệt đăng nhập admin.aiths.cloud</b>\n🕒 ${escapeHtml(nowVn)}`,
            { parse_mode: 'HTML', reply_markup: { inline_keyboard: [] } }
          );
        }
      } else if (action === 'deny') {
        await answerCallbackQuery(env, cb.id, '❌ Đã từ chối đăng nhập.');
        if (messageId) {
          await editMessageText(
            env,
            chatId,
            messageId,
            `❌ <b>Đã từ chối yêu cầu đăng nhập admin.aiths.cloud</b>\n🕒 ${escapeHtml(nowVn)}`,
            { parse_mode: 'HTML', reply_markup: { inline_keyboard: [] } }
          );
        }
      } else {
        const revoked = Number(resp.revoked || 0);
        await answerCallbackQuery(env, cb.id, `🚨 Đã đăng xuất ${revoked} phiên!`, { show_alert: true });
        if (messageId) {
          await editMessageReplyMarkup(env, chatId, messageId, { inline_keyboard: [] }).catch(() => {});
        }
        await sendMessage(
          env,
          chatId,
          `🚨 <b>Đã thu hồi toàn bộ phiên đăng nhập admin.aiths.cloud</b> (${revoked} phiên)\n🕒 ${escapeHtml(nowVn)}`,
          { parse_mode: 'HTML' }
        );
      }
    } catch (error) {
      await answerCallbackQuery(env, cb.id, 'Lỗi kết nối ADMIN_HUB: ' + (error?.message || 'Unknown'), { show_alert: true });
    }
    return;
  }

  if ((m = data.match(/^pb:pick:([0-9a-f]{24})$/i))) {
    if (!(await checkAdmin())) return;
    const recordId = m[1];
    await answerCallbackQuery(env, cb.id, 'Đang tải bản ghi...');
    try {
      const endpoint = new URL('/api/deposits', getPinballAppUrl(env));
      endpoint.searchParams.set('limit', '200');
      const res = await fetchWithTimeout(endpoint.href, {}, 15000);
      const payload = await res.json().catch(() => ({}));
      const found = (payload.deposits || []).find((d) => String(d.id).toLowerCase() === recordId.toLowerCase());
      const cardText = found
        ? formatPinballRecordCard(found)
        : `📌 <b>Bản ghi Pinball</b>\n\n• <b>ID:</b> <code>${escapeHtml(recordId)}</code>\n<i>(Bản ghi cũ ngoài 200 lượt gần nhất — vẫn có thể cập nhật hoặc xoá bên dưới)</i>`;
      return sendMessage(env, chatId, cardText, {
        parse_mode: 'HTML',
        ...buildPinballActionKeyboard(env, recordId)
      });
    } catch (error) {
      return sendMessage(env, chatId, '❌ Không tải được chi tiết bản ghi: ' + describePinballApiError(error));
    }
  }
  if ((m = data.match(/^pb:undo:([0-9a-f]{24}):([0-9a-f]{24})$/i))) {
    if (!(await checkAdmin())) return;
    await answerCallbackQuery(env, cb.id);
    return editMessageReplyMarkup(env, chatId, messageId, buildPinballUpdateUndoConfirmKeyboard(m[1], m[2]));
  }
  if ((m = data.match(/^pb:undo-no:([0-9a-f]{24}):([0-9a-f]{24})$/i))) {
    if (!(await checkAdmin())) return;
    await answerCallbackQuery(env, cb.id, 'Đã huỷ');
    return editMessageReplyMarkup(env, chatId, messageId, buildPinballUpdateActionKeyboard(env, m[1], m[2]).reply_markup);
  }
  if ((m = data.match(/^pb:undo-yes:([0-9a-f]{24}):([0-9a-f]{24})$/i))) {
    if (!(await checkAdmin())) return;
    await answerCallbackQuery(env, cb.id, 'Đang xoá thay đổi...');
    try {
      const resp = await pinballFetchJson(env, `/api/bot/deposits/${m[1]}/history/${m[2]}`, 'DELETE');
      await editMessageReplyMarkup(env, chatId, messageId, { inline_keyboard: [] }).catch(() => {});
      const actorName = resp?.actorName ? ' của ' + resp.actorName : '';
      return sendMessage(env, chatId, '✅ Đã xoá thay đổi' + actorName + ' trên bản ghi Pinball.');
    } catch (error) {
      return sendMessage(env, chatId, '❌ Không xoá được thay đổi: ' + describePinballApiError(error));
    }
  }
  if ((m = data.match(/^pb:del:([0-9a-f]{24})$/i))) {
    if (!(await checkAdmin())) return;
    await answerCallbackQuery(env, cb.id);
    return editMessageReplyMarkup(env, chatId, messageId, buildPinballDeleteConfirmKeyboard(m[1]));
  }
  if ((m = data.match(/^pb:no:([0-9a-f]{24})$/i))) {
    if (!(await checkAdmin())) return;
    await answerCallbackQuery(env, cb.id, 'Đã huỷ');
    return editMessageReplyMarkup(env, chatId, messageId, buildPinballActionKeyboard(env, m[1]).reply_markup);
  }
  if ((m = data.match(/^pb:yes:([0-9a-f]{24})$/i))) {
    if (!(await checkAdmin())) return;
    await answerCallbackQuery(env, cb.id, 'Đang xoá bản ghi...');
    try {
      const resp = await pinballFetchJson(env, `/api/bot/deposits/${m[1]}`, 'DELETE');
      await editMessageReplyMarkup(env, chatId, messageId, { inline_keyboard: [] }).catch(() => {});
      const customerName = resp?.fullName ? ' của ' + resp.fullName : '';
      const restoredParts = [];
      if (resp?.restoredCards > 0) restoredParts.push(resp.restoredCards + ' thẻ');
      if (resp?.restoredBalls > 0) restoredParts.push(resp.restoredBalls + ' bi');
      const restoredText = restoredParts.length ? ' Đã hoàn ' + restoredParts.join(' và ') + ' vào số đang giữ.' : '';
      return sendMessage(env, chatId, '✅ Đã xoá bản ghi' + customerName + '.' + restoredText);
    } catch (error) {
      return sendMessage(env, chatId, '❌ Không xoá được bản ghi: ' + describePinballApiError(error));
    }
  }

  await answerCallbackQuery(env, cb.id);
}

async function handleMessage(env, msg) {
  const chatId = msg.chat?.id;
  const fromId = msg.from?.id;
  const text = String(msg.text || '').trim();
  if (!chatId || !text) return;

  // Handle commands
  if (text.startsWith('/')) {
    const firstSpace = text.indexOf(' ');
    const rawCmd = (firstSpace === -1 ? text : text.slice(0, firstSpace)).slice(1).split('@')[0].toLowerCase();
    const arg = firstSpace === -1 ? '' : text.slice(firstSpace + 1).trim();

    if (rawCmd === 'start' || rawCmd === 'help') {
      return sendMessage(env, chatId, HELP_TEXT, { parse_mode: 'HTML' });
    }
    if (rawCmd === 'id') {
      const adminIds = getAdminChatIds(env);
      const isConfigured = adminIds.includes(String(chatId));
      const status = isConfigured
        ? '✅ Chat này đang nhận thông báo Pinball.'
        : '⚠️ Chat này chưa có trong ADMIN_CHAT_IDS.';
      return sendMessage(env, chatId, [
        '🆔 <b>Telegram Chat ID</b>',
        '',
        '<code>' + escapeHtml(chatId) + '</code>',
        '',
        'User ID: <code>' + escapeHtml(fromId) + '</code>',
        status,
        '',
        'Thêm vào Worker Secret <code>ADMIN_CHAT_IDS</code> theo mẫu:',
        '<code>' + escapeHtml(chatId) + '</code>'
      ].join('\n'), { parse_mode: 'HTML' });
    }
    if (rawCmd === 'w' || rawCmd === 'weather') {
      return handleWeather(env, chatId, arg);
    }
    if (rawCmd === 'g' || rawCmd === 'getlink') {
      let targetUrl = null;
      if (arg) { try { targetUrl = normalizeTargetUrl(arg); } catch (_) {} }
      if (targetUrl) return runGetLink(env, chatId, arg);
      return sendMessage(env, chatId, GETLINK_INPUT_PROMPT, {
        reply_markup: { force_reply: true, selective: true, input_field_placeholder: 'Ví dụ: google.com hoặc link google.com' }
      });
    }
    if (rawCmd === 's' || rawCmd === 'search') {
      if (arg) return runSearch(env, chatId, arg);
      return sendMessage(env, chatId, SEARCH_INPUT_PROMPT, {
        reply_markup: { force_reply: true, selective: true, input_field_placeholder: 'Nhập nội dung cần tìm kiếm' }
      });
    }
    if (rawCmd === 'c' || rawCmd === 'check') {
      if (!isAuthorizedPinballAdmin(env, fromId, chatId)) {
        return sendMessage(env, chatId, '⚠️ Bạn không có quyền sử dụng chức năng này.');
      }
      if (arg) return runCheck(env, chatId, fromId, arg);
      return sendMessage(env, chatId, CHECK_INPUT_PROMPT, {
        reply_markup: { force_reply: true, selective: true, input_field_placeholder: 'Tên hoặc số điện thoại' }
      });
    }
    if (rawCmd === 'xoa' || rawCmd === 'banghi' || rawCmd === 'records') {
      return runListRecordsForAction(env, chatId, fromId, arg);
    }
    if (rawCmd === 'baocao') {
      if (!isAuthorizedPinballAdmin(env, fromId, chatId)) {
        return sendMessage(env, chatId, '⚠️ Bạn không có quyền xem báo cáo Pinball.');
      }
      const reportDate = getRequestedPinballReportDate(arg);
      if (!reportDate) {
        return sendMessage(env, chatId, [
          '⚠️ Ngày báo cáo chưa đúng.',
          'Dùng: <code>/baocao</code>, <code>/baocao hôm nay</code>, <code>/baocao hôm qua</code> hoặc <code>/baocao 04/08/2026</code>.'
        ].join('\n'), { parse_mode: 'HTML' });
      }
      try {
        const report = await fetchDailyPinballReport(env, reportDate);
        for (const message of formatDailyPinballReports(report)) {
          await sendMessage(env, chatId, message, { parse_mode: 'HTML' });
        }
      } catch (error) {
        return sendMessage(env, chatId, '❌ Không lấy được báo cáo: ' + describePinballApiError(error));
      }
      return;
    }
    return;
  }

  // Handle ForceReply prompts
  const replyText = String(msg.reply_to_message?.text || '').trim();
  if (replyText === CHECK_INPUT_PROMPT) return runCheck(env, chatId, fromId, text);
  if (replyText === GETLINK_INPUT_PROMPT) return runGetLink(env, chatId, text);
  if (replyText === SEARCH_INPUT_PROMPT) return runSearch(env, chatId, text);
}

async function handleTelegramUpdate(env, update) {
  try {
    if (update.callback_query) {
      await handleCallbackQuery(env, update.callback_query);
    } else if (update.message) {
      await handleMessage(env, update.message);
    }
  } catch (error) {
    console.error('Telegram update error:', error);
  }
}

// ----------------------------------------------------
// Cloudflare Worker Export
// ----------------------------------------------------
export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const { pathname } = url;

    if (request.method === 'GET' && (pathname === '/' || pathname === '/health')) {
      return jsonResponse({ status: 'ok', service: 'bot-aiths', runtime: 'cloudflare-workers' });
    }

    if (request.method === 'POST' && pathname === '/internal/admin-auth/notify') {
      return handleAdminHubNotify(request, env);
    }

    if (request.method === 'POST' && pathname === '/webhook/dokploy') {
      return handleDokployWebhook(request, env);
    }

    if (request.method === 'POST' && pathname === '/webhook/pinball') {
      return handlePinballWebhook(request, env);
    }

    if (request.method === 'POST' && pathname === '/webhook/telegram') {
      if (env.TELEGRAM_WEBHOOK_SECRET) {
        const token = request.headers.get('x-telegram-bot-api-secret-token');
        if (token !== env.TELEGRAM_WEBHOOK_SECRET) {
          return jsonResponse({ error: 'Unauthorized' }, 401);
        }
      }
      const update = await request.json().catch(() => null);
      if (update) {
        ctx.waitUntil(handleTelegramUpdate(env, update));
      }
      return jsonResponse({ ok: true });
    }

    if (request.method === 'POST' && pathname === '/setup-commands') {
      const auth = request.headers.get('authorization');
      if (auth !== `Bearer ${env.BOT_TOKEN}`) {
        return jsonResponse({ error: 'Unauthorized' }, 401);
      }
      await Promise.all([
        telegramApi(env, 'setMyCommands', { commands: BOT_COMMANDS }),
        telegramApi(env, 'setChatMenuButton', { menu_button: { type: 'commands' } })
      ]);
      return jsonResponse({ ok: true });
    }

    return jsonResponse({ error: 'Not Found' }, 404);
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(
      sendMissedDailyPinballReportIfNeeded(env).catch((error) => {
        console.error('Scheduled Pinball daily report failed:', describePinballApiError(error));
      })
    );
  }
};

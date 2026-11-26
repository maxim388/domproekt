/**
 * ДОМПРОЕКТ — приём заявок с сайта в Google Sheets
 * и уведомление владельца в Telegram.
 *
 * УСТАНОВКА
 * 1. Создайте Google-таблицу для заявок.
 * 2. Откройте «Расширения → Apps Script» и вставьте этот код в файл Code.gs.
 * 3. В конфигурации ниже укажите ID таблицы. Его можно взять из URL:
 *    https://docs.google.com/spreadsheets/d/ВОТ_ЭТОТ_ID/edit
 *    Если скрипт создан из самой таблицы (контейнерный скрипт), ID можно оставить пустым.
 * 4. Проверьте TELEGRAM_BOT_TOKEN и TELEGRAM_CHAT_ID: уведомления отправляет
 *    этот серверный скрипт, поэтому токен не попадает в код сайта.
 * 5. Запустите функцию setupSheet() один раз и выдайте разрешения.
 * 6. Нажмите «Развернуть → Новое развёртывание → Веб-приложение».
 *    Запуск от имени: владелец таблицы.
 *    Доступ: «Все» (Anyone).
 * 7. Скопируйте URL развёртывания, заканчивающийся на /exec,
 *    и вставьте его в index.html в константу SHEETS_URL.
 * 8. После изменения кода создавайте новую версию развёртывания.
 *
 * ⚠️ ЗАМЕНИТЬ: SPREADSHEET_ID.
 * ⚠️ Не публикуйте этот файл и не передавайте токен Telegram третьим лицам.
 */

const CONFIG = Object.freeze({
  SPREADSHEET_ID: 'ВСТАВЬТЕ_ID_ТАБЛИЦЫ',
  SHEET_NAME: 'Заявки',
  TIMEZONE: 'Europe/Minsk',
  MAX_MESSAGE_LENGTH: 1000,
  DUPLICATE_PHONE_SECONDS: 300,
  TELEGRAM_BOT_TOKEN: '9109588636:AAENlI_ud_7DKu0nHzMQlo4fxAOcvrTx1UY',
  TELEGRAM_CHAT_ID: '615137898'
});

const HEADERS = [
  'Дата и время',
  'Имя',
  'Телефон',
  'Сообщение',
  'Промокод',
  'UTM Source',
  'UTM Medium',
  'UTM Campaign',
  'UTM Term',
  'UTM Content',
  'Страница заявки',
  'Страница входа',
  'Referrer',
  'ID заявки',
  'Статус',
  'Согласие',
  'Дата согласия'
];

const UTM_KEYS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content'];

/**
 * Здоровье веб-приложения и подсказка при открытии URL в браузере.
 */
function doGet() {
  return jsonResponse_({
    ok: true,
    service: 'domproekt-leads',
    message: 'Сервис приёма заявок работает. Отправка выполняется методом POST.'
  });
}

/**
 * Приём заявки с сайта.
 * Поддерживает application/x-www-form-urlencoded и JSON.
 */
function doPost(e) {
  const lock = LockService.getScriptLock();

  try {
    const input = parsePayload_(e);

    // Honeypot: бот заполнил скрытое поле — отвечаем успехом, но ничего не сохраняем.
    if (clean_(input.website, 200)) {
      return jsonResponse_({ ok: true, ignored: true });
    }

    const lead = validateLead_(input);
    const cache = CacheService.getScriptCache();
    const idKey = 'lead_id_' + hash_(lead.requestId);
    const phoneKey = 'lead_phone_' + hash_(lead.phone);

    lock.waitLock(30000);

    const sheet = getOrCreateSheet_();
    ensureHeaders_(sheet);

    const isDuplicateRequest = Boolean(cache.get(idKey));
    const isDuplicatePhone = Boolean(cache.get(phoneKey));

    if (isDuplicateRequest || isDuplicatePhone) {
      cache.put(idKey, '1', 21600);
      return jsonResponse_({ ok: true, duplicate: true, requestId: lead.requestId });
    }

    const row = buildRow_(lead);
    sheet.appendRow(row.map(safeCell_));

    cache.put(idKey, '1', 21600);
    cache.put(phoneKey, '1', CONFIG.DUPLICATE_PHONE_SECONDS);

    // Заявка уже сохранена. Отпускаем блокировку до сетевого запроса,
    // чтобы медленный Telegram не задерживал другие заявки.
    try {
      lock.releaseLock();
    } catch (error) {
      // Блокировка уже могла быть освобождена.
    }

    const telegramSent = notifyTelegram_(lead);

    return jsonResponse_({
      ok: true,
      requestId: lead.requestId,
      telegram: telegramSent
    });
  } catch (error) {
    console.error('DOMProekt lead error: ' + (error && error.stack ? error.stack : error));
    return jsonResponse_({
      ok: false,
      error: 'Не удалось обработать заявку. Попробуйте ещё раз или свяжитесь с оператором по телефону.'
    });
  } finally {
    try {
      lock.releaseLock();
    } catch (error) {
      // Блокировка могла не быть получена — освобождать нечего.
    }
  }
}

/**
 * Создаёт лист, заголовки и оформление. Запустите один раз после установки.
 */
function setupSheet() {
  const sheet = getOrCreateSheet_();
  ensureHeaders_(sheet);
  styleSheet_(sheet);
  return 'Готово: лист «' + CONFIG.SHEET_NAME + '» настроен.';
}

function parsePayload_(e) {
  const input = {};

  if (e && e.parameter) {
    Object.keys(e.parameter).forEach(function (key) {
      input[key] = e.parameter[key];
    });
  }

  if (e && e.postData && e.postData.contents) {
    try {
      const parsed = JSON.parse(e.postData.contents);
      if (parsed && typeof parsed === 'object') {
        Object.keys(parsed).forEach(function (key) {
          input[key] = parsed[key];
        });
      }
    } catch (error) {
      // Обычная отправка формы приходит как x-www-form-urlencoded,
      // её поля уже находятся в e.parameter.
    }
  }

  return input;
}

function validateLead_(input) {
  const name = clean_(input.name, 80).replace(/\s+/g, ' ');
  const phone = normalizePhone_(input.phone);
  const message = clean_(input.message, CONFIG.MAX_MESSAGE_LENGTH);
  const promo = clean_(input.promo, 20).replace(/\s+/g, '').toUpperCase();
  const consent = clean_(input.consent, 20).toLowerCase();

  if (name.length < 2 || name.length > 80) {
    throw new Error('Некорректное имя.');
  }

  if (!/^\+375\d{9}$/.test(phone)) {
    throw new Error('Некорректный телефон.');
  }

  if (consent !== 'yes' && consent !== 'true' && consent !== 'on' && consent !== '1') {
    throw new Error('Нет согласия на обработку персональных данных.');
  }

  const requestId = clean_(input.request_id, 100) || Utilities.getUuid();
  const now = new Date();
  const consentAtRaw = clean_(input.consent_at, 50);
  const consentAt = consentAtRaw ? new Date(consentAtRaw) : now;
  const consentAtValid = !isNaN(consentAt.getTime()) ? consentAt : now;

  const utm = {};
  UTM_KEYS.forEach(function (key) {
    utm[key] = clean_(input[key], 250).replace(/\s+/g, ' ');
  });

  return {
    receivedAt: now,
    requestId: requestId,
    name: name,
    phone: phone,
    message: message,
    promo: promo,
    page: clean_(input.page, 2000),
    landingPage: clean_(input.landing_page, 2000),
    referrer: clean_(input.referrer, 2000),
    consentAt: consentAtValid,
    utm: utm
  };
}

function buildRow_(lead) {
  return [
    Utilities.formatDate(lead.receivedAt, CONFIG.TIMEZONE, 'dd.MM.yyyy HH:mm:ss'),
    lead.name,
    lead.phone,
    lead.message,
    lead.promo,
    lead.utm.utm_source,
    lead.utm.utm_medium,
    lead.utm.utm_campaign,
    lead.utm.utm_term,
    lead.utm.utm_content,
    lead.page,
    lead.landingPage,
    lead.referrer,
    lead.requestId,
    'Новая',
    'Да',
    Utilities.formatDate(lead.consentAt, CONFIG.TIMEZONE, 'dd.MM.yyyy HH:mm:ss')
  ];
}

/**
 * Отправляет уведомление в Telegram. Ошибка уведомления не отменяет
 * сохранение заявки в таблице.
 */
function notifyTelegram_(lead) {
  const token = String(CONFIG.TELEGRAM_BOT_TOKEN || '').trim();
  const chatId = String(CONFIG.TELEGRAM_CHAT_ID || '').trim();

  if (!token || !chatId || token.indexOf('ВСТАВЬТЕ') !== -1 || chatId.indexOf('ВСТАВЬТЕ') !== -1) {
    return false;
  }

  try {
    const response = UrlFetchApp.fetch('https://api.telegram.org/bot' + token + '/sendMessage', {
      method: 'post',
      contentType: 'application/json',
      payload: JSON.stringify({
        chat_id: chatId,
        text: buildTelegramMessage_(lead),
        parse_mode: 'HTML',
        disable_web_page_preview: true
      }),
      muteHttpExceptions: true
    });

    const code = response.getResponseCode();
    let data = null;

    try {
      data = JSON.parse(response.getContentText());
    } catch (error) {
      data = null;
    }

    if (code < 200 || code >= 300 || !data || !data.ok) {
      console.error('DOMProekt Telegram error: HTTP ' + code + ' ' + response.getContentText().slice(0, 300));
      return false;
    }

    return true;
  } catch (error) {
    console.error('DOMProekt Telegram exception: ' + (error && error.message ? error.message : error));
    return false;
  }
}

function buildTelegramMessage_(lead) {
  const lines = [
    '<b>Новая заявка — ДОМПРОЕКТ</b>',
    '',
    '<b>Имя:</b> ' + escapeTelegramHtml_(lead.name),
    '<b>Телефон:</b> ' + escapeTelegramHtml_(lead.phone)
  ];

  if (lead.message) {
    lines.push('<b>О проекте:</b> ' + escapeTelegramHtml_(lead.message.slice(0, 1000)));
  }

  if (lead.promo) {
    lines.push('<b>Промокод:</b> ' + escapeTelegramHtml_(lead.promo));
  }

  const utm = UTM_KEYS
    .filter(function (key) { return Boolean(lead.utm[key]); })
    .map(function (key) {
      return escapeTelegramHtml_(key.replace('utm_', '').toUpperCase())
        + ': ' + escapeTelegramHtml_(lead.utm[key].slice(0, 250));
    });

  if (utm.length) {
    lines.push('', '<b>UTM:</b> ' + utm.join(' · '));
  }

  if (lead.page) {
    lines.push('', '<b>Страница:</b> ' + escapeTelegramHtml_(lead.page.slice(0, 400)));
  }

  if (lead.referrer) {
    lines.push('<b>Referrer:</b> ' + escapeTelegramHtml_(lead.referrer.slice(0, 300)));
  }

  lines.push('<b>Заявка:</b> ' + escapeTelegramHtml_(lead.requestId));
  return lines.join('\n');
}

function escapeTelegramHtml_(value) {
  return String(value == null ? '—' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function getSpreadsheet_() {
  const id = String(CONFIG.SPREADSHEET_ID || '').trim();

  if (id && id.indexOf('ВСТАВЬТЕ') === -1) {
    return SpreadsheetApp.openById(id);
  }

  const active = SpreadsheetApp.getActiveSpreadsheet();
  if (!active) {
    throw new Error('Укажите SPREADSHEET_ID в CONFIG или создайте скрипт из Google-таблицы.');
  }

  return active;
}

function getOrCreateSheet_() {
  const spreadsheet = getSpreadsheet_();
  let sheet = spreadsheet.getSheetByName(CONFIG.SHEET_NAME);

  if (!sheet) {
    sheet = spreadsheet.insertSheet(CONFIG.SHEET_NAME);
  }

  return sheet;
}

function ensureHeaders_(sheet) {
  if (sheet.getLastRow() === 0) {
    sheet.getRange(1, 1, 1, HEADERS.length).setValues([HEADERS]);
    return;
  }

  const firstRow = sheet.getRange(1, 1, 1, HEADERS.length).getValues()[0];
  const matches = HEADERS.every(function (header, index) {
    return String(firstRow[index] || '').trim() === header;
  });

  if (!matches) {
    throw new Error('Заголовки листа «' + CONFIG.SHEET_NAME + '» не совпадают с ожидаемыми. Запустите setupSheet() или используйте чистый лист.');
  }
}

function styleSheet_(sheet) {
  sheet.setFrozenRows(1);
  sheet.setRowHeight(1, 32);

  const headerRange = sheet.getRange(1, 1, 1, HEADERS.length);
  headerRange
    .setBackground('#1f1f1f')
    .setFontColor('#ffffff')
    .setFontWeight('bold')
    .setVerticalAlignment('middle')
    .setHorizontalAlignment('left');

  const widths = [150, 150, 145, 280, 110, 120, 120, 140, 120, 140, 260, 260, 240, 190, 100, 90, 150];
  widths.forEach(function (width, index) {
    sheet.setColumnWidth(index + 1, width);
  });

  const statusRule = SpreadsheetApp.newDataValidation()
    .requireValueInList(['Новая', 'В работе', 'Договор', 'Отказ'], true)
    .setAllowInvalid(false)
    .build();
  sheet.getRange(2, 15, Math.max(sheet.getMaxRows() - 1, 1), 1).setDataValidation(statusRule);

  if (!sheet.getFilter()) {
    sheet.getRange(1, 1, Math.max(sheet.getLastRow(), 1), HEADERS.length).createFilter();
  }
}

function normalizePhone_(raw) {
  const digits = String(raw || '').replace(/\D/g, '');

  if (digits.length === 12 && digits.indexOf('375') === 0) {
    return '+' + digits;
  }

  if (digits.length === 11 && digits.indexOf('80') === 0) {
    return '+375' + digits.slice(2);
  }

  if (digits.length === 9) {
    return '+375' + digits;
  }

  return '';
}

function clean_(value, maxLength) {
  return String(value == null ? '' : value)
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .trim()
    .slice(0, maxLength);
}

/**
 * Защита от формул в Google Sheets. Апостроф в начале ячейки
 * заставляет таблицу трактовать значение как текст.
 */
function safeCell_(value) {
  const text = String(value == null ? '' : value);
  return /^[=+\-@]/.test(text) ? "'" + text : text;
}

function hash_(value) {
  return Utilities.base64EncodeWebSafe(
    Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, String(value))
  ).slice(0, 44);
}

function jsonResponse_(object) {
  return ContentService
    .createTextOutput(JSON.stringify(object))
    .setMimeType(ContentService.MimeType.JSON);
}

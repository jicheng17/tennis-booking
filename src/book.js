import 'dotenv/config';
import { chromium } from 'playwright';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { config, getNextTargetDate, buildFacilityBookingUrl } from './config.js';
import { sendMessage, sendPhoto } from './telegram.js';

const SHOTS = 'screenshots';

function log(msg) {
  console.log(`[${new Date().toISOString()}] ${msg}`);
}

function fmtDateLocal(d, tz = config.timeZone) {
  return d.toLocaleDateString('en-CA', { timeZone: tz });
}

function fmtDayMonth(d, tz = config.timeZone) {
  // Page renders dates as "8/5" (no leading zeros), so build the string manually.
  const ymd = d.toLocaleDateString('en-CA', { timeZone: tz });
  const [, month, day] = ymd.split('-').map(Number);
  return `${day}/${month}`;
}

function fmtTimeAmPm(hour) {
  const hh = hour > 12 ? hour - 12 : hour === 0 ? 12 : hour;
  const ampm = hour >= 12 ? 'PM' : 'AM';
  return `${String(hh).padStart(2, '0')}:00 ${ampm}`;
}

async function dumpState(page, label) {
  await mkdir(SHOTS, { recursive: true });
  const ts = Date.now();
  const png = path.join(SHOTS, `${label}-${ts}.png`);
  const html = path.join(SHOTS, `${label}-${ts}.html`);
  let url = '';
  try { url = page.url(); } catch {}
  try { await page.screenshot({ path: png, fullPage: true }); } catch (e) { log(`screenshot failed: ${e.message}`); }
  try { await writeFile(html, await page.content()); } catch (e) { log(`html dump failed: ${e.message}`); }
  return { png, html, url };
}

async function waitUntilSnipeTime() {
  const tz = config.timeZone;
  const now = new Date();
  const todayStr = fmtDateLocal(now, tz);
  const target = new Date(`${todayStr}T${config.snipeTimeSGT}+08:00`);
  const ms = target.getTime() - now.getTime();
  if (ms <= 0) {
    log(`Snipe time already passed by ${-ms}ms, proceeding immediately.`);
    return;
  }
  log(`Sleeping ${ms}ms until ${target.toISOString()} (${config.snipeTimeSGT} SGT)`);
  await new Promise(r => setTimeout(r, ms));
}

// GitHub Actions cron only supports minute precision. Sleep until the wall clock
// reaches HH:00:10 SGT so we hit the booking system 10s after the top of the hour.
async function alignToTenSecPastHour() {
  const now = new Date();
  const sgtTime = now.toLocaleString('sv-SE', { timeZone: config.timeZone }).split(' ')[1];
  const [, mm, ss] = sgtTime.split(':').map(Number);
  if (mm !== 0) {
    log(`Cron fired at SGT minute :${String(mm).padStart(2, '0')} (not :00) — skipping align.`);
    return;
  }
  if (ss >= 10) {
    log(`Already past HH:00:10 SGT (currently :00:${String(ss).padStart(2, '0')}) — running immediately.`);
    return;
  }
  const sleepMs = (10 - ss) * 1000 - now.getMilliseconds();
  log(`Aligning to HH:00:10 SGT — sleeping ${sleepMs}ms...`);
  await new Promise(r => setTimeout(r, Math.max(0, sleepMs)));
}

async function login(page) {
  log('Loading login page...');
  await page.goto(config.loginUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });

  const userInput = page.locator(
    'input[name="login"], input[type="email"], input#Login, input[name="Login"], input[name="username"]'
  ).filter({ visible: true }).first();
  const passInput = page.locator(
    'input[name="password"], input[type="password"], input#Password'
  ).filter({ visible: true }).first();

  log('Waiting for username field...');
  await userInput.waitFor({ timeout: 20000 });
  log('Filling credentials...');
  await userInput.fill(process.env.KALLANG_USERNAME);
  await passInput.fill(process.env.KALLANG_PASSWORD);

  log('Submitting login (Enter key)...');
  await passInput.press('Enter');

  const off = u => !u.toString().toLowerCase().includes('/login');
  try {
    await page.waitForURL(off, { timeout: 15000 });
  } catch {
    log('Enter did not navigate; trying visible submit button as fallback.');
    const visibleSubmit = page
      .locator('form button, form input[type="submit"]')
      .filter({ visible: true })
      .filter({ hasText: /login|log in|sign in/i })
      .first();
    if ((await visibleSubmit.count()) === 0) {
      const anyVisible = page.locator('button').filter({ visible: true }).filter({ hasText: /login|log in|sign in/i }).first();
      await anyVisible.click({ timeout: 10000 });
    } else {
      await visibleSubmit.click({ timeout: 10000 });
    }
    await page.waitForURL(off, { timeout: 30000 });
  }

  if (page.url().toLowerCase().includes('/login')) {
    throw new Error(`Login failed (still at ${page.url()})`);
  }
  log(`Logged in. URL: ${page.url()}`);
}

async function gotoFacilityBooking(page, dateStr) {
  const url = buildFacilityBookingUrl(dateStr);
  log(`Navigating to Facility Booking for ${dateStr}...`);
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(3500);
  log(`URL: ${page.url()}`);
}

async function setFacilityType(page, typeName) {
  log(`Ensuring Facility Type = "${typeName}"...`);

  const trigger = page.locator('div, button')
    .filter({ hasText: /Facility Type/ })
    .filter({ visible: true })
    .first();

  const triggerText = (await trigger.innerText().catch(() => '')) || '';
  if (triggerText.toLowerCase().includes(typeName.slice(0, 8).toLowerCase())) {
    log(`Already set: "${triggerText.replace(/\s+/g, ' ').trim()}"`);
    return;
  }

  await trigger.click();
  await page.waitForTimeout(600);

  const option = page
    .locator('li, button, div, span')
    .filter({ hasText: new RegExp(`^${typeName}$|^${typeName.split(' ')[0]}\\s+${typeName.split(' ').slice(1).join(' ')}$`, 'i') })
    .filter({ visible: true })
    .first();

  if ((await option.count()) === 0) {
    const fallback = page.locator(`text=${typeName}`).filter({ visible: true }).first();
    await fallback.waitFor({ timeout: 8000 });
    await fallback.click();
  } else {
    await option.click();
  }
  await page.waitForTimeout(2000);
  log('Facility Type selected.');
}

async function findBookButton(page, dateLabel, timeLabel) {
  // Find the X position of the target date column header.
  // Header DOM: <td class="cp-calendar-date-box"><div class="cp-calendar-day">FRIDAY</div><div class="cp-calendar-date">8/5</div></td>
  const dateHeader = page
    .locator('.cp-calendar-date-box')
    .filter({ has: page.locator('.cp-calendar-date', { hasText: new RegExp(`^${dateLabel}$`) }) })
    .first();

  if ((await dateHeader.count()) === 0) {
    log(`  date column "${dateLabel}" not in current view`);
    return null;
  }
  const headerBox = await dateHeader.boundingBox();
  if (!headerBox) return null;
  const targetX = headerBox.x + headerBox.width / 2;
  log(`  date column "${dateLabel}" at X=${Math.round(targetX)}`);

  // Each bookable slot is .cp-calendar-item.is-bookable, with a .calendar-item-start child showing the time.
  const cards = page.locator('.cp-calendar-item.is-bookable');
  const count = await cards.count();
  log(`  ${count} bookable slots on page`);

  for (let i = 0; i < count; i++) {
    const card = cards.nth(i);
    const startText = (await card.locator('.calendar-item-start').innerText().catch(() => '')).trim();
    if (startText !== timeLabel) continue;

    const box = await card.boundingBox();
    if (!box) continue;
    const cardX = box.x + box.width / 2;
    const dx = Math.abs(cardX - targetX);
    if (dx < 80) {
      log(`  matched ${startText} at X=${Math.round(cardX)} (dx=${Math.round(dx)})`);
      // Click target is the .cp-btn-classes-action div wrapping the "Book now" span.
      return card.locator('.cp-btn-classes-action').first();
    }
  }

  log(`  no slot matched ${dateLabel} ${timeLabel}`);
  return null;
}

// Detects a slot card at the target date/time that the user has already reserved
// (booked, family-booked, or in active pre-reservation). Calendar cards have
// classes like `.cp-calendar-item.is-bookable` (still bookable) vs e.g.
// `.cp-calendar-item.is-booked` (already yours) — combined with state spans
// `.calendar-item-state-booked`, `-familybooking`, `-activeprereservation`.
async function isSlotBookedByUser(page, dateLabel, timeLabel) {
  const dateHeader = page
    .locator('.cp-calendar-date-box')
    .filter({ has: page.locator('.cp-calendar-date', { hasText: new RegExp(`^${dateLabel}$`) }) })
    .first();
  if ((await dateHeader.count()) === 0) return false;
  const headerBox = await dateHeader.boundingBox();
  if (!headerBox) return false;
  const targetX = headerBox.x + headerBox.width / 2;

  const cards = page.locator('.cp-calendar-item');
  const count = await cards.count();
  for (let i = 0; i < count; i++) {
    const card = cards.nth(i);
    const isBookable = await card.evaluate(el => el.classList.contains('is-bookable')).catch(() => false);
    if (isBookable) continue;

    const bookedSpan = card.locator(
      '.calendar-item-state-booked, .calendar-item-state-familybooking, .calendar-item-state-activeprereservation'
    );
    if ((await bookedSpan.count()) === 0) continue;

    const startText = (await card.locator('.calendar-item-start').innerText().catch(() => '')).trim();
    if (startText !== timeLabel) continue;

    const box = await card.boundingBox();
    if (!box) continue;
    const cardX = box.x + box.width / 2;
    if (Math.abs(cardX - targetX) < 80) return true;
  }
  return false;
}

async function dismissAnyOpenModal(page) {
  for (const sel of ['button:has-text("Close")', 'button:has-text("Cancel")', 'button[aria-label="Close"]', 'button:has-text("×")']) {
    const el = page.locator(sel).filter({ visible: true }).first();
    if ((await el.count()) > 0) {
      await el.click().catch(() => {});
      await page.waitForTimeout(400);
      return;
    }
  }
  await page.keyboard.press('Escape').catch(() => {});
  await page.waitForTimeout(400);
}

async function bookOneSlot(page, dateLabel, timeLabel, opts) {
  const { dryRun } = opts;
  log(`--- Try booking ${dateLabel} ${timeLabel} (dryRun=${dryRun}) ---`);

  let bookBtn = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    bookBtn = await findBookButton(page, dateLabel, timeLabel);
    if (bookBtn) break;
    if (attempt < 3) await page.waitForTimeout(400);
  }
  if (!bookBtn) {
    if (await isSlotBookedByUser(page, dateLabel, timeLabel)) {
      log(`  ${timeLabel} on ${dateLabel} is already booked by user — skipping`);
      return { status: 'already-booked', time: timeLabel };
    }
    log(`  no bookable ${timeLabel} slot for ${dateLabel}`);
    return { status: 'not-available', time: timeLabel };
  }

  log('  clicking Book now');
  await bookBtn.click();
  await page.waitForTimeout(1500);

  log('  waiting for Next button');
  const nextBtn = page.locator('.cp-btn-next, .baf-button:has-text("Next")').filter({ visible: true }).first();
  await nextBtn.waitFor({ timeout: 10000 });
  await nextBtn.click();
  await page.waitForTimeout(2000);

  if (dryRun) {
    log('  DRY_RUN: stopping before Pay now, dismissing modal');
    await dismissAnyOpenModal(page);
    return { status: 'dry-run', time: timeLabel };
  }

  log('  waiting for Pay now button');
  const payBtn = page.locator('.baf-button').filter({ hasText: /Pay\s*now/i }).filter({ visible: true }).first();
  await payBtn.waitFor({ timeout: 10000 });
  await payBtn.click();

  // Pay now redirects to EZYPAY's hosted payment page.
  log('  waiting for EZYPAY payment page to load...');
  await page.waitForLoadState('domcontentloaded', { timeout: 20000 }).catch(() => {});
  await page.waitForTimeout(8000);

  const paymentUrl = page.url();
  log(`  payment URL: ${paymentUrl}`);

  const ssPath = path.join(
    SHOTS,
    `payment-${dateLabel.replace('/', '-')}-${timeLabel.replace(/[ :]/g, '_')}-${Date.now()}.png`
  );
  await page.screenshot({ path: ssPath, fullPage: true });

  // Plain-text caption so URL chars don't conflict with Markdown parsing.
  await sendPhoto(
    ssPath,
    `Tennis booked ${dateLabel} ${timeLabel}\n\nPay here: ${paymentUrl}`,
    { parseMode: null }
  );

  return { status: 'booked', time: timeLabel, paymentUrl, ssPath };
}

async function main() {
  for (const v of ['KALLANG_USERNAME', 'KALLANG_PASSWORD', 'TELEGRAM_BOT_TOKEN', 'TELEGRAM_CHAT_ID']) {
    if (!process.env[v]) {
      console.error(`Missing required env var: ${v}`);
      process.exit(1);
    }
  }

  await mkdir(SHOTS, { recursive: true });

  const dryRun = process.env.DRY_RUN === 'true';
  const dev = process.env.DEV === 'true';
  const targetDate = process.env.TARGET_DATE ? new Date(process.env.TARGET_DATE) : getNextTargetDate();
  const targetStr = fmtDateLocal(targetDate);
  const dateLabel = fmtDayMonth(targetDate);

  log(`Target: ${targetStr} (${dateLabel}) ${config.targetStartHour}:00-${config.targetEndHour}:00 SGT`);
  log(`Mode: ${dev ? 'dev' : dryRun ? 'dry-run' : 'live'}`);

  if (process.env.SKIP_ALIGN !== 'true') {
    await alignToTenSecPastHour();
  }

  const browser = await chromium.launch({ headless: process.env.HEADLESS !== 'false' });
  const context = await browser.newContext({ viewport: { width: 1366, height: 900 } });
  const page = await context.newPage();

  try {
    await login(page);
    await gotoFacilityBooking(page, targetStr);

    if (dev) {
      log('DEV: dumping state after navigation+filter, exiting.');
      const s = await dumpState(page, 'after-filter');
      await sendPhoto(s.png, `*Dev*: ${s.url}`);
      return;
    }

    // Opt-in: only wait for snipe time when explicitly enabled (e.g. for the snipe-style cron).
    if (process.env.WAIT_FOR_SNIPE === 'true') {
      await waitUntilSnipeTime();
      log('Reloading after snipe time to fetch released slots...');
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(2500);
    }

    const startHour = parseInt(process.env.START_HOUR ?? config.targetStartHour, 10);
    const endHour = parseInt(process.env.END_HOUR ?? config.targetEndHour, 10);
    log(`Booking hours: ${startHour}:00 to ${endHour}:00`);
    const times = [];
    for (let h = startHour; h < endHour; h++) {
      times.push(fmtTimeAmPm(h));
    }

    const results = [];
    for (let i = 0; i < times.length; i++) {
      const tl = times[i];
      // After a successful live booking the page is on EZYPAY; navigate back.
      if (i > 0 && !page.url().includes('FacilityBooking')) {
        log('Re-navigating to facility booking page for next slot...');
        await gotoFacilityBooking(page, targetStr);
      }
      try {
        const r = await bookOneSlot(page, dateLabel, tl, { dryRun });
        results.push(r);
      } catch (err) {
        log(`Slot ${tl} ERROR: ${err.message}`);
        const s = await dumpState(page, `error-${tl.replace(/[ :]/g, '_')}`);
        await sendPhoto(s.png, `ERROR ${dateLabel} ${tl}\n${err.message}`, { parseMode: null }).catch(() => {});
        results.push({ status: 'error', time: tl, error: err.message });
        await dismissAnyOpenModal(page);
      }
    }

    // 'booked' results already sent their own photo+payment URL.
    // For 'not-available' slots, send a single summary photo of the calendar.
    const notAvail = results.filter(r => r.status === 'not-available');
    if (notAvail.length > 0) {
      if (!page.url().includes('FacilityBooking')) {
        await gotoFacilityBooking(page, targetStr);
      }
      const s = await dumpState(page, 'no-slot');
      const missing = notAvail.map(r => r.time).join(', ');
      await sendPhoto(
        s.png,
        `No slot available for ${dateLabel}: ${missing}`,
        { parseMode: null }
      ).catch(e => log(`telegram send failed: ${e.message}`));
    }
    log(`Done. Results: ${results.map(r => `${r.time}=${r.status}`).join(', ')}`);
  } catch (err) {
    log(`FATAL: ${err.message}`);
    const s = await dumpState(page, 'fatal');
    try {
      await sendPhoto(s.png, `*FATAL*\nURL: \`${s.url}\`\nError: \`${err.message}\``);
    } catch (e) {
      console.error('Telegram send also failed:', e.message);
    }
    process.exitCode = 1;
  } finally {
    await browser.close();
  }
}

main();

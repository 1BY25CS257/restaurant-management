import { createServer } from 'node:http';
import { readFile, readFileSync, existsSync } from 'node:fs';
import { promisify } from 'node:util';
import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { MongoClient } from 'mongodb';

const readFileAsync = promisify(readFile);
const scryptAsync = promisify(scrypt);
const htmlFile = new URL('./index.html', import.meta.url);
const assetsDirectory = new URL('./assets/', import.meta.url);
const sessions = new Map();
const sessionDuration = 8 * 60 * 60 * 1000;

function loadLocalEnv() {
  const envFile = new URL('./.env', import.meta.url);
  if (!existsSync(envFile)) return;
  for (const line of readFileSync(envFile, 'utf8').split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!match || process.env[match[1]]) continue;
    process.env[match[1]] = match[2].replace(/^(['"])(.*)\1$/, '$2');
  }
}

function json(res, status, data) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(data));
}

async function readJson(req, maxBytes = 10_000) {
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > maxBytes) throw new Error('Request is too large.');
  }
  return JSON.parse(body || '{}');
}

const asMinutes = value => {
  const [hours, minutes] = value.split(':').map(Number);
  return hours * 60 + minutes;
};
const localDate = (date = new Date()) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
const allowedTimes = new Set(['17:00','17:30','18:00','18:30','19:00','19:30','20:00','20:30','21:00']);
const tableCapacity = { '01':2, '02':2, '03':4, '04':4, '05':6, '06':6 };
const menuBasePrices = {
"Dal Makhani":18,
"Paneer Butter Masala":20,
"Vegetable Chow Mein":14,
"Fresh Lime Soda":5,
"Orange Soda":5,
"Classic Cola":4,
"Gajar Halwa":10,
"Jalebi with Rabri":11,
"Chocolate Brownie with Ice Cream":12,
  'Dilli Chaat Tasting':12,'Tandoori Broccoli':14,'Dum Pukht Galouti Kebab':21,'Achari Paneer Tikka':16,
  'Old Delhi Butter Chicken':24,'Kashmiri Morel Yakhni':28,'Hyderabadi Dum Biryani':25,
  'Coastal Prawn Biryani':29,'Gulab Jamun Brûlée':12,'Mango & Saffron Kulfi':11,
  'Kokum & Pink Pepper Spritz':13,'Darjeeling First Flush':8,
  'Lucknowi Chicken Korma':23,'Amritsari Fish Tikka':19,
  'Kerala Coconut Prawn Curry':26,'Rose Cardamom Phirni':10,
  'Nalli Nihari':27,'Malai Kofta':20,'Truffle Cheese Naan':15,'Saffron Rasmalai':12,
  'Jhol Momo':14,'Thakali Dal Bhat':18,'Sel Roti & Aloo Tarkari':13,
  'Nepali Veg Thali':21,'Nepali Non-Veg Thali':26,'Machha Tareko':22,
  'Newari Buff Choila':24,'Gundruk Ko Jhol':15,'Mutton Haleem':22,
  'Sarson da Saag & Makki di Roti':18,'Amritsari Kulcha':16,
  'Punjabi Chole Bhature':17,'Punjabi Tandoori Chicken':24
};
const menuMarkets = { IN:{currency:'INR',rate:52,locale:'en-IN'},US:{currency:'USD',rate:1,locale:'en-US'},GB:{currency:'GBP',rate:.79,locale:'en-GB'},AE:{currency:'AED',rate:3.67,locale:'en-AE'} };
const priceFactorForOutlet = name => /Airport|Heathrow/i.test(name)?1.15:/Brooklyn|Indiranagar|Shoreditch/i.test(name)?0.95:1;

loadLocalEnv();
const uri = process.env.MONGODB_URI;
if (!uri || uri.includes('<username>')) {
  console.error('Set MONGODB_URI in .env before starting the restaurant app. See README.md.');
  process.exit(1);
}

const client = new MongoClient(uri);
await client.connect();
const db = client.db(process.env.MONGODB_DB || 'saffron_silk');
const customers = db.collection('customers');
const bookings = db.collection('bookings');
const restaurantOrders = db.collection('orders');
const staffAccounts = db.collection('staff_accounts');
const customerAccounts = db.collection('customer_accounts');
const dishPhotos = db.collection('dish_photos');
await customers.createIndex({ phone: 1 }, { unique: true });
await bookings.createIndex({ date: 1, table: 1, time: 1 });
await staffAccounts.createIndex({ email: 1 }, { unique: true });
await customerAccounts.createIndex({ email: 1 }, { unique: true });
await dishPhotos.createIndex({ slug: 1 }, { unique: true });

const staffEmail = (process.env.STAFF_EMAIL || '').trim().toLowerCase();
const staffPassword = process.env.STAFF_PASSWORD || '';
const staffRole = process.env.STAFF_ROLE || 'Manager';
const permittedRoles = new Set(['Staff', 'Manager', 'Owner', 'Chairman']);
if ((staffEmail && !staffPassword) || (!staffEmail && staffPassword)) {
  console.error('Configure both STAFF_EMAIL and STAFF_PASSWORD in .env to enable staff login.');
  process.exit(1);
}
if (staffEmail && staffEmail.includes('<')) {
  console.error('Replace the STAFF_EMAIL and STAFF_PASSWORD placeholders in .env.');
  process.exit(1);
}
if (staffEmail && staffPassword.length < 12) {
  console.error('STAFF_PASSWORD must be at least 12 characters.');
  process.exit(1);
}
if (staffEmail && !permittedRoles.has(staffRole)) {
  console.error('STAFF_ROLE must be Staff, Manager, Owner, or Chairman.');
  process.exit(1);
}
if (staffEmail) {
  const existingStaff = await staffAccounts.findOne({ email: staffEmail });
  if (!existingStaff) {
    const salt = randomBytes(16);
    const passwordHash = await scryptAsync(staffPassword, salt, 64);
    await staffAccounts.insertOne({ email: staffEmail, name: staffEmail.split('@')[0], role: staffRole, salt: salt.toString('hex'), passwordHash: passwordHash.toString('hex'), createdAt: new Date() });
  }
}

function sessionFromRequest(req) {
  const cookie = req.headers.cookie || '';
  const token = cookie.split(';').map(part => part.trim()).find(part => part.startsWith('ss_session='))?.slice('ss_session='.length);
  const session = token ? sessions.get(token) : null;
  if (!session || session.expiresAt < Date.now()) {
    if (token) sessions.delete(token);
    return null;
  }
  return { token, ...session };
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');

    if (url.pathname === '/api/auth/setup-status' && req.method === 'GET') {
      return json(res, 200, { setupRequired: await staffAccounts.countDocuments() === 0 });
    }

    if (url.pathname === '/api/auth/setup' && req.method === 'POST') {
      const remote = req.socket.remoteAddress || '';
      if (remote !== '127.0.0.1' && remote !== '::1' && !remote.endsWith('::ffff:127.0.0.1')) return json(res, 403, { error: 'Create the first Manager account from this computer.' });
      if (await staffAccounts.countDocuments() !== 0) return json(res, 409, { error: 'Staff setup is already complete. Sign in instead.' });
      const input = await readJson(req);
      const name = typeof input.name === 'string' ? input.name.trim() : '';
      const email = typeof input.email === 'string' ? input.email.trim().toLowerCase() : '';
      const password = typeof input.password === 'string' ? input.password : '';
      if (name.length < 2 || name.length > 100) return json(res, 400, { error: 'Enter your name.' });
      if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json(res, 400, { error: 'Enter a valid work email.' });
      if (password.length < 12 || password.length > 256) return json(res, 400, { error: 'Choose a password with at least 12 characters.' });
      const salt = randomBytes(16);
      const passwordHash = await scryptAsync(password, salt, 64);
      let account;
      try {
        const inserted = await staffAccounts.insertOne({ email, name, role: 'Manager', salt: salt.toString('hex'), passwordHash: passwordHash.toString('hex'), createdAt: new Date() });
        account = { _id: inserted.insertedId, name, role: 'Manager' };
      } catch (error) {
        if (error.code === 11000) return json(res, 409, { error: 'That staff email already exists.' });
        throw error;
      }
      const token = randomBytes(32).toString('hex');
      sessions.set(token, { name: account.name, role: account.role, expiresAt: Date.now() + sessionDuration });
      const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
      res.setHeader('set-cookie', `ss_session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${sessionDuration / 1000}${secure}`);
      return json(res, 201, { name: account.name, role: account.role });
    }

    if (url.pathname === '/api/auth/login' && req.method === 'POST') {
      const input = await readJson(req);
      const email = typeof input.email === 'string' ? input.email.trim().toLowerCase() : '';
      const password = typeof input.password === 'string' ? input.password : '';
      if (email.length > 254 || password.length > 256) return json(res, 401, { error: 'Email or password is incorrect.' });
      const account = await staffAccounts.findOne({ email });
      if (!account || !password) return json(res, 401, { error: 'Email or password is incorrect.' });
      const candidate = await scryptAsync(password, Buffer.from(account.salt, 'hex'), 64);
      const expected = Buffer.from(account.passwordHash, 'hex');
      if (candidate.length !== expected.length || !timingSafeEqual(candidate, expected)) return json(res, 401, { error: 'Email or password is incorrect.' });
      const token = randomBytes(32).toString('hex');
      sessions.set(token, { name: account.name, role: account.role, expiresAt: Date.now() + sessionDuration });
      const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
      res.setHeader('set-cookie', `ss_session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${sessionDuration / 1000}${secure}`);
      return json(res, 200, { name: account.name, role: account.role });
    }

    if (url.pathname === '/api/customer/register' && req.method === 'POST') {
      const input = await readJson(req);
      const name = typeof input.name === 'string' ? input.name.trim() : '';
      const email = typeof input.email === 'string' ? input.email.trim().toLowerCase() : '';
      const password = typeof input.password === 'string' ? input.password : '';
      if (name.length < 2 || name.length > 100) return json(res, 400, { error: 'Enter your name.' });
      if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json(res, 400, { error: 'Enter a valid email address.' });
      if (password.length < 12 || password.length > 256) return json(res, 400, { error: 'Choose a password with at least 12 characters.' });
      const salt = randomBytes(16);
      const passwordHash = await scryptAsync(password, salt, 64);
      try {
        await customerAccounts.insertOne({ email, name, role: 'Customer', salt: salt.toString('hex'), passwordHash: passwordHash.toString('hex'), createdAt: new Date() });
      } catch (error) {
        if (error.code === 11000) return json(res, 409, { error: 'An account already exists for that email. Sign in instead.' });
        throw error;
      }
      const token = randomBytes(32).toString('hex');
      sessions.set(token, { name, role: 'Customer', expiresAt: Date.now() + sessionDuration });
      const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
      res.setHeader('set-cookie', `ss_session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${sessionDuration / 1000}${secure}`);
      return json(res, 201, { name, role: 'Customer' });
    }

    if (url.pathname === '/api/customer/login' && req.method === 'POST') {
      const input = await readJson(req);
      const email = typeof input.email === 'string' ? input.email.trim().toLowerCase() : '';
      const password = typeof input.password === 'string' ? input.password : '';
      const account = email.length <= 254 ? await customerAccounts.findOne({ email }) : null;
      if (!account || !password || password.length > 256) return json(res, 401, { error: 'Email or password is incorrect.' });
      const candidate = await scryptAsync(password, Buffer.from(account.salt, 'hex'), 64);
      const expected = Buffer.from(account.passwordHash, 'hex');
      if (candidate.length !== expected.length || !timingSafeEqual(candidate, expected)) return json(res, 401, { error: 'Email or password is incorrect.' });
      const token = randomBytes(32).toString('hex');
      sessions.set(token, { name: account.name, role: 'Customer', expiresAt: Date.now() + sessionDuration });
      const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
      res.setHeader('set-cookie', `ss_session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${sessionDuration / 1000}${secure}`);
      return json(res, 200, { name: account.name, role: 'Customer' });
    }

    if (url.pathname === '/api/auth/me' && req.method === 'GET') {
      const session = sessionFromRequest(req);
      if (!session) return json(res, 401, { error: 'Sign in required.' });
      return json(res, 200, { name: session.name, role: session.role });
    }

    if (url.pathname === '/api/auth/logout' && req.method === 'POST') {
      const session = sessionFromRequest(req);
      if (session) sessions.delete(session.token);
      res.setHeader('set-cookie', 'ss_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0');
      return json(res, 200, { ok: true });
    }

    const photoMatch = url.pathname.match(/^\/api\/menu-photos\/([a-z0-9-]+)$/);
    if (photoMatch && req.method === 'GET') {
      const photo = await dishPhotos.findOne({ slug: photoMatch[1] });
      if (!photo) return json(res, 404, { error: 'No real photo uploaded for this dish.' });
      const bytes = Buffer.isBuffer(photo.data) ? photo.data : photo.data.value();
      res.writeHead(200, { 'content-type': photo.contentType, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
      return res.end(bytes);
    }

    if (photoMatch && req.method === 'POST') {
      const session = sessionFromRequest(req);
      if (!session || !['Staff', 'Manager', 'Owner', 'Chairman'].includes(session.role)) return json(res, 401, { error: 'Staff sign in required to update dish photos.' });
      const input = await readJson(req, 7_500_000);
      const match = typeof input.dataUrl === 'string' ? input.dataUrl.match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/]+={0,2})$/) : null;
      if (!match) return json(res, 400, { error: 'Choose a JPG, PNG, or WebP image.' });
      const data = Buffer.from(match[2], 'base64');
      if (!data.length || data.length > 5 * 1024 * 1024) return json(res, 413, { error: 'Dish photos must be 5 MB or smaller.' });
      await dishPhotos.updateOne({ slug: photoMatch[1] }, { $set: { contentType: match[1], data, updatedAt: new Date() } }, { upsert: true });
      return json(res, 200, { ok: true });
    }

    if (photoMatch && req.method === 'DELETE') {
      const session = sessionFromRequest(req);
      if (!session || !['Staff', 'Manager', 'Owner', 'Chairman'].includes(session.role)) return json(res, 401, { error: 'Staff sign in required to update dish photos.' });
      await dishPhotos.deleteOne({ slug: photoMatch[1] });
      return json(res, 200, { ok: true });
    }

    if (url.pathname === '/api/revenue' && req.method === 'GET') {
      const session = sessionFromRequest(req);
      if (!session) return json(res, 401, { error: 'Sign in required.' });
      if (!['Manager', 'Owner', 'Chairman'].includes(session.role)) return json(res, 403, { error: 'Revenue access is restricted.' });
      return json(res, 200, { amount: 2840 });
    }

    if (url.pathname === '/api/orders' && req.method === 'GET') {
      const session = sessionFromRequest(req);
      if (!session || session.role === 'Customer') return json(res, 401, { error: 'Staff sign in required.' });
      const records = await restaurantOrders.find().sort({ createdAt: -1 }).limit(50).toArray();
      const customerIds = records.map(record => record.customerId);
      const customerRecords = customerIds.length ? await customers.find({ _id: { $in: customerIds } }, { projection: { name: 1 } }).toArray() : [];
      const customerById = new Map(customerRecords.map(customer => [customer._id.toString(), customer]));
      return json(res, 200, records.map(record => {
        const customer = customerById.get(record.customerId.toString());
        return {
          mongoId: record._id.toString(), id: `#SS-${record._id.toString().slice(-6).toUpperCase()}`,
          time: new Date(record.createdAt).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' }),
          name: customer?.name || 'Guest', initials: (customer?.name || 'Guest').split(/\s+/).map(part => part[0]).join('').slice(0, 2).toUpperCase(),
          type: record.fulfillment, items: record.items.map(item => `${item.quantity}× ${item.name}`),
          total: record.totalLocalized, totalDisplay: new Intl.NumberFormat(record.locale, { style: 'currency', currency: record.currency, maximumFractionDigits: 0 }).format(record.totalLocalized), status: record.status
        };
      }));
    }

    if (url.pathname === '/api/orders' && req.method === 'POST') {
      const input = await readJson(req);
      const name = typeof input.name === 'string' ? input.name.trim() : '';
      const phone = typeof input.phone === 'string' ? input.phone.trim() : '';
      const digits = phone.replace(/\D/g, '');
      const country = menuMarkets[input.country] ? input.country : '';
      const outlet = typeof input.outlet === 'string' ? input.outlet.trim() : '';
      const fulfillment = ['Takeaway', 'Dine in'].includes(input.fulfillment) ? input.fulfillment : '';
      if (name.length < 2 || name.length > 100) return json(res, 400, { error: 'Enter a valid name.' });
      if (digits.length < 7 || digits.length > 15 || phone.length > 24) return json(res, 400, { error: 'Enter a valid phone number.' });
      if (!country || !outlet || !fulfillment || !Array.isArray(input.items) || input.items.length < 1 || input.items.length > 20) return json(res, 400, { error: 'Your order details are incomplete.' });
      const items = [];
      for (const item of input.items) {
        if (!menuBasePrices[item.name] || !Number.isInteger(item.quantity) || item.quantity < 1 || item.quantity > 20) return json(res, 400, { error: 'One of the menu items is unavailable.' });
        items.push({ name: item.name, quantity: item.quantity, unitPriceUSD: menuBasePrices[item.name] });
      }
      const totalBaseUSD = items.reduce((sum, item) => sum + item.unitPriceUSD * item.quantity, 0);
      const totalLocalized = Math.round(totalBaseUSD * menuMarkets[country].rate * priceFactorForOutlet(outlet));
      const now = new Date();
      await customers.updateOne({ phone }, { $set: { name, updatedAt: now }, $setOnInsert: { phone, createdAt: now }, $inc: { orderCount: 1 } }, { upsert: true });
      const customer = await customers.findOne({ phone }, { projection: { _id: 1 } });
      const result = await restaurantOrders.insertOne({ customerId: customer._id, items, fulfillment, country, outlet, currency: menuMarkets[country].currency, locale: menuMarkets[country].locale, totalBaseUSD, totalLocalized, status: 'New', createdAt: now });
      return json(res, 201, { id: result.insertedId.toString(), total: totalLocalized, currency: menuMarkets[country].currency });
    }

    if (url.pathname === '/api/bookings' && req.method === 'GET') {
      const date = url.searchParams.get('date') || '';
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return json(res, 400, { error: 'Choose a valid date.' });
      const records = await bookings.find({ date }, { projection: { _id: 0, time: 1, table: 1, guests: 1 } }).toArray();
      return json(res, 200, records);
    }

    if (url.pathname === '/api/bookings' && req.method === 'POST') {
      const input = await readJson(req);
      const name = typeof input.name === 'string' ? input.name.trim() : '';
      const phone = typeof input.phone === 'string' ? input.phone.trim() : '';
      const digits = phone.replace(/\D/g, '');
      const { date, time, table, guests } = input;
      const occasion = typeof input.occasion === 'string' ? input.occasion.trim() : '';
      const message = typeof input.message === 'string' ? input.message.trim() : '';
      if (name.length < 2 || name.length > 100) return json(res, 400, { error: 'Enter a valid name.' });
      if (digits.length < 7 || digits.length > 15 || phone.length > 24) return json(res, 400, { error: 'Enter a valid phone number.' });
      if (occasion.length > 40 || message.length > 500) return json(res, 400, { error: 'Special requests must be 500 characters or fewer.' });
      if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(`${date}T12:00:00`))) return json(res, 400, { error: 'Choose a valid booking date.' });
      if (date < localDate()) return json(res, 400, { error: 'Choose today or a future date.' });
      if (!allowedTimes.has(time)) return json(res, 400, { error: 'Choose an available booking time.' });
      if (!Object.hasOwn(tableCapacity, table) || !Number.isInteger(guests) || guests < 1 || guests > tableCapacity[table]) return json(res, 400, { error: 'That table cannot fit your party.' });
      if (date === localDate() && asMinutes(time) <= new Date().getHours() * 60 + new Date().getMinutes()) return json(res, 400, { error: 'That booking time has passed.' });

      const existing = await bookings.find({ date, table }, { projection: { time: 1 } }).toArray();
      const start = asMinutes(time);
      const overlap = existing.some(record => start < asMinutes(record.time) + 90 && asMinutes(record.time) < start + 90);
      if (overlap) return json(res, 409, { error: 'That table was just reserved. Please choose another.' });

      const now = new Date();
      await customers.updateOne(
        { phone },
        { $set: { name, updatedAt: now }, $setOnInsert: { phone, createdAt: now }, $inc: { bookingCount: 1 } },
        { upsert: true }
      );
      const customer = await customers.findOne({ phone }, { projection: { _id: 1 } });
      await bookings.insertOne({ customerId: customer._id, date, time, table, guests, occasion, message, createdAt: now });
      return json(res, 201, { ok: true });
    }

    if (url.pathname.startsWith('/assets/') && req.method === 'GET') {
      const relativeAsset = decodeURIComponent(url.pathname.slice('/assets/'.length));
      if (!relativeAsset || relativeAsset.includes('..') || relativeAsset.includes('\\')) return json(res, 400, { error: 'Invalid asset path.' });
      const assetUrl = new URL(relativeAsset, assetsDirectory);
      if (!assetUrl.pathname.startsWith(assetsDirectory.pathname)) return json(res, 400, { error: 'Invalid asset path.' });
      const contentTypes = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' };
      const contentType = contentTypes[relativeAsset.slice(relativeAsset.lastIndexOf('.')).toLowerCase()];
      if (!contentType) return json(res, 404, { error: 'Asset not found.' });
      try {
        const asset = await readFileAsync(assetUrl);
        res.writeHead(200, { 'content-type': contentType, 'cache-control': 'public, max-age=86400' });
        return res.end(asset);
      } catch (error) {
        if (error.code === 'ENOENT') return json(res, 404, { error: 'Asset not found.' });
        throw error;
      }
    }
    if ((url.pathname === '/' || url.pathname === '/index.html') && req.method === 'GET') {
      const html = await readFileAsync(htmlFile);
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(html);
    }
    json(res, 404, { error: 'Not found.' });
  } catch (error) {
    if (error instanceof SyntaxError) return json(res, 400, { error: 'Invalid request data.' });
    if (error.message === 'Request is too large.') return json(res, 413, { error: error.message });
    console.error('Request failed:', error.message);
    json(res, 500, { error: 'The request could not be completed.' });
  }
});

const port = Number(process.env.PORT || 3000);
const host = process.env.HOST || '127.0.0.1';
server.listen(port, host, () => console.log(`Saffron & Silk is running at http://localhost:${port}`));
process.on('SIGINT', async () => { server.close(); await client.close(); process.exit(0); });
process.on('SIGTERM', async () => { server.close(); await client.close(); process.exit(0); });

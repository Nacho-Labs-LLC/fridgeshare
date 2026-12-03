const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { promisify } = require('node:util');
const scrypt = promisify(crypto.scrypt);
const PIN_PATTERN = /^\d{8}$/;
const MAX_ENTRIES = 4096;
function validPin(pin) { return typeof pin === 'string' && PIN_PATTERN.test(pin); }
function safeCompare(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  return crypto.timingSafeEqual(crypto.createHash('sha256').update(a).digest(), crypto.createHash('sha256').update(b).digest());
}
async function hashPin(pin) {
  if (!validPin(pin)) throw Object.assign(new Error('PIN must be exactly eight digits.'), { statusCode: 400 });
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = (await scrypt(pin, salt, 32)).toString('hex');
  return { algorithm: 'scrypt', salt, hash };
}
function validHash(value) {
  return value && value.algorithm === 'scrypt' && /^[a-f0-9]{32}$/.test(value.salt) && /^[a-f0-9]{64}$/.test(value.hash);
}
class PinAuth {
  constructor({ filePath, idleTimeoutMs = 300000, now = Date.now }) {
    this.filePath = filePath;
    this.idleTimeoutMs = idleTimeoutMs;
    this.now = now;
    this.credentials = {};
    this.sessions = new Map();
    this.attempts = new Map();
  }
  async initialize(pin, provisionedHash) {
    try { this.credentials = JSON.parse(await fs.readFile(this.filePath, 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (!validHash(this.credentials.instance)) {
      if (pin) await this.setPin('instance', pin);
      else if (provisionedHash) {
        const value = typeof provisionedHash === 'string' ? JSON.parse(provisionedHash) : provisionedHash;
        if (!validHash(value)) throw new Error('Invalid provisioned PIN hash.');
        this.credentials.instance = value;
        await this.save();
      }
      // Unprovisioned installations fail closed: never public setup or generated credentials.
    }
  }
  async save() {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
    const temporary = `${this.filePath}.${crypto.randomBytes(8).toString('hex')}.tmp`;
    await fs.writeFile(temporary, JSON.stringify(this.credentials), { mode: 0o600 });
    await fs.rename(temporary, this.filePath);
    await fs.chmod(this.filePath, 0o600);
  }
  hasPin(key) { return Boolean(validHash(this.credentials[key])); }
  // The HTTP caller must run this inside the existing mutation gate. Recheck
  // after KDF work as well, so competing initializations can never overwrite.
  async initializePinIfMissing(key, pin, authorize = () => {}) {
    authorize();
    if (this.hasPin(key)) throw Object.assign(new Error('Admin PIN already configured. Use the current PIN to change it.'), { statusCode: 409 });
    const entry = await hashPin(pin);
    authorize();
    if (this.hasPin(key)) throw Object.assign(new Error('Admin PIN already configured. Use the current PIN to change it.'), { statusCode: 409 });
    const previous = this.credentials[key];
    this.credentials[key] = entry;
    try { await this.save(); }
    catch (error) {
      if (previous === undefined) delete this.credentials[key]; else this.credentials[key] = previous;
      throw error;
    }
  }
  async setPin(key, pin) { this.credentials[key] = await hashPin(pin); await this.save(); }
  async verify(key, pin) {
    // Shared across clients AND verification endpoints. Fixed windows recover
    // automatically; neither a successful guess nor a new IP resets the budget.
    const bucketKey = `credential:${key}`;
    if (!this.throttle(bucketKey, 20)) {
      const retryAfter = Math.max(1, Math.ceil(((this.attempts.get(bucketKey)?.until || this.now() + 60000) - this.now()) / 1000));
      throw Object.assign(new Error('Too many PIN attempts. Try again shortly.'), { statusCode: 429, code: 'PIN_RATE_LIMITED', retryAfter });
    }
    const entry = this.credentials[key];
    if (!validPin(pin) || !validHash(entry)) return false;
    return safeCompare((await scrypt(pin, entry.salt, 32)).toString('hex'), entry.hash);
  }
  throttle(key, limit = 5) {
    const now = this.now();
    for (const [id, value] of this.attempts) if (value.until <= now) this.attempts.delete(id);
    const bucket = this.attempts.get(key) || { count: 0, until: now + 60000 };
    if (bucket.count >= limit || (!this.attempts.has(key) && this.attempts.size >= MAX_ENTRIES)) return false;
    bucket.count++;
    this.attempts.set(key, bucket);
    return true;
  }
  issue(value) {
    for (const key of this.sessions.keys()) this.session(key);
    if (this.sessions.size >= MAX_ENTRIES) this.sessions.delete(this.sessions.keys().next().value);
    const token = crypto.randomBytes(32).toString('base64url');
    this.sessions.set(token, { ...value, expiresAt: this.now() + this.idleTimeoutMs });
    return token;
  }
  session(token) {
    const session = this.sessions.get(token);
    if (!session) return null;
    if (session.expiresAt <= this.now()) { this.sessions.delete(token); return null; }
    return session;
  }
  activity(token) {
    const session = this.session(token);
    if (session) session.expiresAt = this.now() + this.idleTimeoutMs;
  }
  revoke(predicate) { for (const [token, value] of this.sessions) if (predicate(value)) this.sessions.delete(token); }
  async deleteBoard(id) {
    delete this.credentials[`board:${id}:admin`]; delete this.credentials[`board:${id}:editor`];
    this.revoke((session) => session.boardId === id);
    await this.save();
  }
}
module.exports = { PinAuth, hashPin, validPin, safeCompare };
if (require.main === module) {
  // Read via stdin, keeping the PIN out of process arguments and shell history.
  let value = '';
  process.stdin.on('data', (chunk) => { value += chunk; });
  process.stdin.on('end', async () => {
    try { process.stdout.write(JSON.stringify(await hashPin(value.trim())) + '\n'); }
    catch (error) { process.stderr.write(error.message + '\n'); process.exitCode = 1; }
  });
}

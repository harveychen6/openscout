import { randomBytes, scryptSync, timingSafeEqual, createHash } from 'node:crypto';
import type { Db } from './db.js';

const hashPattern = /^scrypt:([a-f0-9]{32}):([a-f0-9]{128})$/;
export function passwordHash(password: string): string {
  if (password.length < 12 || password.length > 256) throw new Error('密码长度必须为 12–256 个字符');
  const salt = randomBytes(16).toString('hex');
  return `scrypt:${salt}:${scryptSync(password, salt, 64).toString('hex')}`;
}
export function validatePasswordHash(hash: string) {
  if (!hashPattern.test(hash)) throw new Error('请先通过 npm run password 设置 DASHBOARD_PASSWORD_HASH');
}
export function verifyPassword(password: string, hash: string): boolean {
  const match = hashPattern.exec(hash);
  if (!match || password.length > 256) return false;
  return timingSafeEqual(scryptSync(password, match[1], 64), Buffer.from(match[2], 'hex'));
}
const digest = (token: string) => createHash('sha256').update(token).digest('hex');
export interface Session { csrf: string; expires_at: number }
export class Auth {
  // Bounded in-memory limiter; requests use socket IP, never untrusted forwarding headers.
  private attempts = new Map<string, { count: number; until: number }>();
  constructor(private db: Db, private hash: string, public secureCookie = false) { validatePasswordHash(hash); }
  login(ip: string, password: string): { token: string; csrf: string } | 'limited' | null {
    const now = Date.now();
    for (const [key, value] of this.attempts) if (value.until <= now) this.attempts.delete(key);
    const prior = this.attempts.get(ip);
    if (prior && prior.count >= 5) return 'limited';
    // Refuse new source addresses if the bounded map is full.
    if (!prior && this.attempts.size >= 1000) return 'limited';
    this.attempts.set(ip, { count: (prior?.count || 0) + 1, until: prior?.until || now + 15 * 60 * 1000 });
    if (!verifyPassword(password, this.hash)) return null;
    this.attempts.delete(ip);
    const token = randomBytes(32).toString('hex'), csrf = randomBytes(32).toString('hex');
    this.db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(now);
    this.db.prepare('INSERT INTO sessions(token_hash,csrf,expires_at) VALUES(?,?,?)').run(digest(token), csrf, now + 12 * 3600000);
    return { token, csrf };
  }
  read(cookie = ''): { token: string; session: Session } | null {
    const tokens = cookie.split(';').map(x => x.trim()).filter(x => x.startsWith('openscout_session='));
    if (tokens.length !== 1) return null;
    const token = tokens[0].slice('openscout_session='.length);
    if (!/^[a-f0-9]{64}$/.test(token)) return null;
    const session = this.db.prepare('SELECT csrf,expires_at FROM sessions WHERE token_hash=? AND expires_at > ?').get(digest(token), Date.now()) as Session | undefined;
    return session ? { token, session } : null;
  }
  logout(token: string) { this.db.prepare('DELETE FROM sessions WHERE token_hash=?').run(digest(token)); }
  cookie(token: string, clear = false): string {
    return `openscout_session=${clear ? '' : token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${clear ? 0 : 43200}${this.secureCookie ? '; Secure' : ''}`;
  }
}

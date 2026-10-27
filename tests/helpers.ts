import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../src/db.js';
export function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'openscout-test-'));
  const db = openDatabase(dir);
  return { dir, db, close() { db.close(); rmSync(dir, { recursive: true, force: true }); } };
}
export const repository = { full_name: 'test/scout', description: 'Test deployment tool', html_url: 'https://github.com/test/scout', language: 'TypeScript', stargazers_count: 130, updated_at: '2026-10-01T00:00:00Z', fork: false };
export const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });

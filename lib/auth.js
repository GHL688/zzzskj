import { getDb, initTables, getEnv } from '@/lib/db';

// 签名密钥由现有两个服务端密钥派生，不新增环境变量；任一密钥轮换后旧令牌自动失效
function secretMaterial() {
  const { ADMIN_PASSWORD, TURSO_AUTH_TOKEN } = getEnv();
  return `${ADMIN_PASSWORD || ''}\n${TURSO_AUTH_TOKEN || ''}`;
}

const encoder = new TextEncoder();

function toHex(buffer) {
  return [...new Uint8Array(buffer)].map(b => b.toString(16).padStart(2, '0')).join('');
}

function toBase64Url(buffer) {
  let binary = '';
  for (const byte of new Uint8Array(buffer)) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(text) {
  const base64 = text.replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(base64 + '='.repeat((4 - (base64.length % 4)) % 4));
  return Uint8Array.from(binary, c => c.charCodeAt(0));
}

async function hmacKey() {
  return crypto.subtle.importKey(
    'raw',
    encoder.encode(secretMaterial()),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify']
  );
}

// 临时密码入库前做带服务端密钥的 HMAC，数据库泄露也无法离线枚举 6 位密码
export async function hashTempPassword(password) {
  const key = await hmacKey();
  const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(`temp:${password}`));
  return toHex(signature);
}

export function isHashedTempPassword(value) {
  return /^[a-f0-9]{64}$/.test(value || '');
}

// 把历史明文临时密码一次性迁移为哈希存储，原密码仍可正常登录
let migrationPromise = null;
export function migrateLegacyTempPasswords() {
  if (!migrationPromise) {
    migrationPromise = (async () => {
      await initTables();
      const db = getDb();
      const rows = await db.execute(`SELECT password FROM temp_passwords`);
      for (const row of rows.rows) {
        if (!isHashedTempPassword(row.password)) {
          const hashed = await hashTempPassword(row.password);
          await db.execute({
            sql: `UPDATE temp_passwords SET password = ? WHERE password = ?`,
            args: [hashed, row.password]
          });
        }
      }
    })().catch(err => {
      migrationPromise = null;
      throw err;
    });
  }
  return migrationPromise;
}

// Cookie 只存签名令牌（类型 + 过期时间），不存密码本身
export async function createAuthToken(payload) {
  const body = toBase64Url(encoder.encode(JSON.stringify(payload)));
  const key = await hmacKey();
  const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(body));
  return `${body}.${toBase64Url(signature)}`;
}

export async function verifyAuthToken(token) {
  if (!token || typeof token !== 'string') return null;
  const [body, signature, ...rest] = token.split('.');
  if (!body || !signature || rest.length > 0) return null;
  try {
    const key = await hmacKey();
    const valid = await crypto.subtle.verify('HMAC', key, fromBase64Url(signature), encoder.encode(body));
    if (!valid) return null;
    const payload = JSON.parse(new TextDecoder().decode(fromBase64Url(body)));
    if (!payload.exp || payload.exp <= Date.now()) return null;
    return payload;
  } catch {
    return null;
  }
}

// 管理员校验：令牌签名有效且类型为 admin
export async function verifyAdmin(request) {
  const payload = await verifyAuthToken(request.cookies.get('auth')?.value);
  return payload?.type === 'admin';
}

// 通用授权校验：管理员，或未过期未吊销的临时密码令牌
export async function verifyAuthorized(request) {
  const payload = await verifyAuthToken(request.cookies.get('auth')?.value);
  if (!payload) return null;
  if (payload.type === 'admin') return { isAdmin: true, expireAt: null };

  if (payload.type === 'temp' && payload.sub) {
    await migrateLegacyTempPasswords();
    const db = getDb();
    const now = Date.now();
    const row = await db.execute({
      sql: `SELECT expireAt FROM temp_passwords WHERE password = ? AND revoked = 0 AND (expireAt IS NULL OR expireAt > ?)`,
      args: [payload.sub, now]
    });
    if (row.rows.length > 0) {
      return { isAdmin: false, expireAt: row.rows[0].expireAt || null };
    }
  }
  return null;
}

// 常量时间比较，避免密码逐字符猜测的时序侧信道
export async function safeEqual(a, b) {
  const [hashA, hashB] = await Promise.all([
    crypto.subtle.digest('SHA-256', encoder.encode(String(a ?? ''))),
    crypto.subtle.digest('SHA-256', encoder.encode(String(b ?? '')))
  ]);
  const bytesA = new Uint8Array(hashA);
  const bytesB = new Uint8Array(hashB);
  let diff = 0;
  for (let i = 0; i < bytesA.length; i++) diff |= bytesA[i] ^ bytesB[i];
  return diff === 0;
}

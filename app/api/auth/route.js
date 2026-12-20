import { NextResponse } from 'next/server';
import { getDb, initTables, getEnv } from '@/lib/db';
import { createAuthToken, hashTempPassword, migrateLegacyTempPasswords, safeEqual } from '@/lib/auth';

export const runtime = 'edge';
export const dynamic = 'force-dynamic';

function getClientIp(request) {
  // Cloudflare 注入的 cf-connecting-ip 不可伪造；x-forwarded-for 可被客户端任意填写，不能用于限流
  return request.headers.get('cf-connecting-ip')
    || request.headers.get('x-real-ip')
    || 'unknown';
}

export async function POST(request) {
  await initTables();
  await migrateLegacyTempPasswords();
  const { password, remember } = await request.json();
  const { ADMIN_PASSWORD: adminPassword } = getEnv();
  const ip = getClientIp(request);
  const db = getDb();
  const now = Date.now();
  const maxFailTimes = 5;
  const lockSeconds = 600;

  // 根据请求协议判断是否使用 Secure，避免 http 预览环境 cookie 不生效
  const isHttps = request.nextUrl.protocol === 'https:';

  const failRow = await db.execute({
    sql: `SELECT count, lockedUntil FROM login_fails WHERE ip = ?`,
    args: [ip]
  });
  let failData = failRow.rows[0];

  // 如果还在锁定期内，直接拒绝
  if (failData && failData.lockedUntil && failData.lockedUntil > now) {
    return NextResponse.json({ error: '密码错误次数过多，请10分钟后再试' }, { status: 429 });
  }

  // 如果锁定期已过，重置计数
  let currentCount = 0;
  if (failData && failData.lockedUntil && failData.lockedUntil <= now) {
    currentCount = 0;
  } else if (failData) {
    currentCount = failData.count;
  }

  // 1. 校验管理员密码，Cookie 只发签名令牌，不存密码本身
  if (adminPassword && await safeEqual(password, adminPassword)) {
    await db.execute({ sql: `DELETE FROM login_fails WHERE ip = ?`, args: [ip] });
    const response = NextResponse.json({ success: true, type: 'admin' });
    const maxAge = remember ? 60 * 60 * 24 : 60 * 60 * 12;
    const token = await createAuthToken({ type: 'admin', exp: now + maxAge * 1000 });
    const cookieOptions = { httpOnly: true, secure: isHttps, sameSite: 'lax', path: '/' };
    if (remember) cookieOptions.maxAge = maxAge;
    response.cookies.set('auth', token, cookieOptions);
    return response;
  }

  // 2. 校验临时密码（库中只存带密钥的哈希）
  const hashed = await hashTempPassword(password ?? '');
  const tempRow = await db.execute({
    sql: `SELECT password, expireAt, durationSeconds FROM temp_passwords
          WHERE password = ? AND revoked = 0 AND (expireAt IS NULL OR expireAt > ?)`,
    args: [hashed, now]
  });
  if (tempRow.rows.length > 0) {
    const temp = tempRow.rows[0];
    await db.execute({ sql: `DELETE FROM login_fails WHERE ip = ?`, args: [ip] });
    const response = NextResponse.json({ success: true, type: 'temp' });
    const maxAge = temp.durationSeconds > 0 ? Math.min(temp.durationSeconds, 86400) : 86400;
    const exp = temp.expireAt ? Math.min(temp.expireAt, now + maxAge * 1000) : now + maxAge * 1000;
    const token = await createAuthToken({ type: 'temp', sub: hashed, exp });
    const cookieOptions = { httpOnly: true, secure: isHttps, sameSite: 'lax', path: '/', maxAge };
    response.cookies.set('auth', token, cookieOptions);
    return response;
  }

  // 3. 记录失败次数
  const newCount = currentCount + 1;
  const lockedUntil = newCount >= maxFailTimes ? now + lockSeconds * 1000 : null;

  await db.execute({
    sql: `INSERT INTO login_fails (ip, count, lockedUntil)
          VALUES (?, ?, ?)
          ON CONFLICT(ip) DO UPDATE SET count = excluded.count, lockedUntil = excluded.lockedUntil`,
    args: [ip, newCount, lockedUntil]
  });

  const remainTimes = maxFailTimes - newCount;
  const errorMsg = remainTimes > 0 ? `密码错误，还可尝试${remainTimes}次` : '密码错误次数过多，请10分钟后再试';
  return NextResponse.json({ error: errorMsg }, { status: 401 });
}

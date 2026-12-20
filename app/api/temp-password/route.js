import { NextResponse } from 'next/server';
import { getDb, initTables } from '@/lib/db';
import { hashTempPassword, migrateLegacyTempPasswords, verifyAdmin } from '@/lib/auth';

export const runtime = 'edge';
export const dynamic = 'force-dynamic';

async function cleanExpired(db) {
  const now = Date.now();
  await db.execute({
    sql: `DELETE FROM temp_passwords WHERE revoked = 1 OR (expireAt IS NOT NULL AND expireAt < ?)`,
    args: [now]
  });
}

// 安全随机生成 6 位数字密码
function generatePassword() {
  const buffer = new Uint32Array(1);
  crypto.getRandomValues(buffer);
  return String(100000 + (buffer[0] % 900000));
}

export async function POST(request) {
  if (!(await verifyAdmin(request))) return NextResponse.json({ error: '未授权' }, { status: 401 });
  await initTables();
  await migrateLegacyTempPasswords();

  const { durationSeconds } = await request.json();
  const db = getDb();

  // 库中只存哈希，明文仅在本次响应里返回一次
  let password;
  let hashed;
  let isUnique = false;
  for (let i = 0; i < 5; i++) {
    password = generatePassword();
    hashed = await hashTempPassword(password);
    const check = await db.execute({ sql: `SELECT password FROM temp_passwords WHERE password = ?`, args: [hashed] });
    if (check.rows.length === 0) { isUnique = true; break; }
  }
  if (!isUnique) {
    return NextResponse.json({ error: '密码生成冲突，请重试' }, { status: 500 });
  }

  const createdAt = Date.now();
  const expireAt = durationSeconds === -1 ? null : createdAt + durationSeconds * 1000;

  await db.execute({
    sql: `INSERT INTO temp_passwords (password, createdAt, expireAt, durationSeconds, revoked) VALUES (?, ?, ?, ?, 0)`,
    args: [hashed, createdAt, expireAt, durationSeconds]
  });

  await cleanExpired(db);
  return NextResponse.json({ password, createdAt, expireAt });
}

export async function GET(request) {
  if (!(await verifyAdmin(request))) return NextResponse.json({ error: '未授权' }, { status: 401 });
  await initTables();
  await migrateLegacyTempPasswords();

  const db = getDb();
  const now = Date.now();
  const rows = await db.execute(`SELECT password, createdAt, expireAt, durationSeconds, revoked FROM temp_passwords ORDER BY createdAt DESC LIMIT 50`);

  const list = rows.rows.map(row => {
    let status;
    if (row.revoked) status = 'expired';
    else if (row.expireAt === null) status = 'forever';
    else if (now < row.expireAt) status = 'active';
    else status = 'expired';
    // 明文不可恢复，列表只给吊销用的 id
    return { id: row.password, createdAt: row.createdAt, expireAt: row.expireAt, durationSeconds: row.durationSeconds, status };
  });

  return NextResponse.json(list);
}

export async function DELETE(request) {
  if (!(await verifyAdmin(request))) return NextResponse.json({ error: '未授权' }, { status: 401 });
  await initTables();
  await migrateLegacyTempPasswords();

  const { searchParams } = new URL(request.url);
  const id = searchParams.get('id') || searchParams.get('password');
  if (!id) return NextResponse.json({ error: '参数缺失' }, { status: 400 });

  const db = getDb();
  await db.execute({ sql: `UPDATE temp_passwords SET revoked = 1 WHERE password = ?`, args: [id] });

  return NextResponse.json({ success: true });
}

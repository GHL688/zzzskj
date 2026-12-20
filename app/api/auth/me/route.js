import { NextResponse } from 'next/server';
import { verifyAuthorized } from '@/lib/auth';

export const runtime = 'edge';
export const dynamic = 'force-dynamic';

export async function GET(request) {
  try {
    const auth = await verifyAuthorized(request);
    if (auth?.isAdmin) {
      return NextResponse.json({ isAdmin: true });
    }
    if (auth) {
      return NextResponse.json({ isAdmin: false, expireAt: auth.expireAt, isForever: auth.expireAt === null });
    }
  } catch (e) {}

  return NextResponse.json({ isAdmin: false });
}

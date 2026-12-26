import { NextResponse } from 'next/server';

export const dynamic = 'force-dynamic';

export function GET() {
  const apiPublicUrl = (process.env.API_PUBLIC_URL || 'http://127.0.0.1:4100').replace(/\/+$/, '');
  return NextResponse.json({ apiPublicUrl });
}

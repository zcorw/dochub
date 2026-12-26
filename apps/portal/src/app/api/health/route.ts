import { NextResponse } from 'next/server';

export function GET() {
  return NextResponse.json({
    status: 'ok',
    service: 'dochub-portal',
    timestamp: new Date().toISOString(),
  });
}

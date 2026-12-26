import type { Metadata } from 'next';
import type { ReactNode } from 'react';

export const metadata: Metadata = {
  title: 'DocHub — Rokid Document Hub',
  description: 'Multi-project Notion & local document hub for Rokid apps and agents',
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="zh-CN">
      <body style={{ fontFamily: 'system-ui, -apple-system, sans-serif', margin: 0, padding: 24 }}>
        {children}
      </body>
    </html>
  );
}

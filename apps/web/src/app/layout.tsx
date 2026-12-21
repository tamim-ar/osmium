import type { Metadata } from 'next';
import './globals.css';
import { Providers } from '@/components/providers';
import { AppShell } from '@/components/shell';

export const metadata: Metadata = {
  title: 'OSMIUM — Open-source Developer & QA Operations Platform',
  description:
    'OSMIUM is an open-source Developer & QA Operations Platform that brings project management, repositories, Git synchronization, QA management, test automation, monitoring, analytics, and AI-powered engineering assistance into one unified workspace.',
  icons: { icon: '/osmium-logo.svg' },
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" suppressHydrationWarning>
      <body>
        <Providers>
          <AppShell>{children}</AppShell>
        </Providers>
      </body>
    </html>
  );
}

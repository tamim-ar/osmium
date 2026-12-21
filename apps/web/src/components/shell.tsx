'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useQuery } from '@tanstack/react-query';
import {
  Activity,
  BarChart3,
  Bot,
  Bug,
  ClipboardCheck,
  FolderGit2,
  GitBranch,
  LayoutDashboard,
  Moon,
  Play,
  RefreshCw,
  Send,
  Settings,
  Sun,
  Wrench,
} from 'lucide-react';
import { api } from '@/lib/api';
import { OsmiumLogo } from './logo';
import { useTheme } from './providers';

const NAV_ITEMS = [
  { href: '/', label: 'Overview', icon: LayoutDashboard },
  { href: '/projects', label: 'Projects', icon: FolderGit2 },
  { href: '/repositories', label: 'Repositories', icon: GitBranch },
  { href: '/sync', label: 'Sync', icon: RefreshCw },
  { href: '/qa', label: 'QA Management', icon: ClipboardCheck },
  { href: '/automation', label: 'Test Automation', icon: Play },
  { href: '/api-testing', label: 'API Testing', icon: Send },
  { href: '/defects', label: 'Defects', icon: Bug },
  { href: '/monitoring', label: 'Monitoring', icon: Activity },
  { href: '/ai', label: 'AI Assistant', icon: Bot },
  { href: '/analytics', label: 'Analytics', icon: BarChart3 },
  { href: '/tools', label: 'Developer Tools', icon: Wrench },
  { href: '/settings', label: 'Settings', icon: Settings },
] as const;

interface HealthSummary {
  status: 'ok' | 'degraded';
  database?: { ok: boolean };
  engine?: { status: 'ok' | 'unavailable'; version?: string | null };
}

export function AppShell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const { theme, toggleTheme } = useTheme();

  const health = useQuery({
    queryKey: ['health'],
    queryFn: () => api.get<HealthSummary>('/health'),
    refetchInterval: 30_000,
  });

  const apiOk = health.isSuccess;
  const dbOk = health.data?.database?.ok ?? false;
  const engineOk = health.data?.engine?.status === 'ok';

  const isFullBleed = pathname === '/ai';

  return (
    <div className={`flex bg-[var(--bg)] text-[var(--text)] ${isFullBleed ? 'h-screen overflow-hidden' : 'min-h-screen'}`}>
      <aside className="flex w-60 shrink-0 flex-col border-r border-[var(--border)] bg-[var(--surface)]">
        <div className="flex h-14 items-center gap-2.5 border-b border-[var(--border)] px-4">
          <OsmiumLogo size={28} />
          <div>
            <div className="text-sm font-bold tracking-[0.16em]">OSMIUM</div>
            <div className="text-[10px] text-[var(--text-muted)]">Dev &amp; QA Ops</div>
          </div>
        </div>
        <nav className="flex-1 space-y-0.5 overflow-y-auto p-2">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const active = item.href === '/' ? pathname === '/' : pathname.startsWith(item.href);
            return (
              <Link
                key={item.href}
                href={item.href}
                className={`flex items-center gap-2.5 rounded-md px-3 py-2 text-xs font-medium transition-colors ${
                  active
                    ? 'bg-[var(--accent)]/15 text-[var(--accent)]'
                    : 'text-[var(--text-muted)] hover:bg-[var(--surface-elevated)] hover:text-[var(--text)]'
                }`}
              >
                <Icon className="h-4 w-4 shrink-0" />
                <span>{item.label}</span>
              </Link>
            );
          })}
        </nav>
        <div className="space-y-1.5 border-t border-[var(--border)] p-3 text-[11px]">
          <StatusRow label="API Server" ok={apiOk} loading={health.isLoading} />
          <StatusRow label="JSON Database" ok={dbOk} loading={health.isLoading} />
          <StatusRow label="Python Engine" ok={engineOk} loading={health.isLoading} />
        </div>
      </aside>

      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-14 items-center justify-between border-b border-[var(--border)] bg-[var(--surface)] px-6">
          <div className="text-xs text-[var(--text-muted)]">Your Entire Engineering Ecosystem</div>
          <button
            type="button"
            onClick={toggleTheme}
            className="inline-flex items-center gap-1.5 rounded-md border border-[var(--border)] bg-[var(--surface-elevated)] px-2.5 py-1.5 text-xs font-medium hover:border-[var(--accent)]"
            aria-label="Toggle theme"
          >
            {theme === 'dark' ? <Sun className="h-3.5 w-3.5" /> : <Moon className="h-3.5 w-3.5" />}
            <span>{theme === 'dark' ? 'Light' : 'Dark'}</span>
          </button>
        </header>
        <main className={isFullBleed ? 'flex min-h-0 flex-1 flex-col overflow-hidden' : 'flex-1 overflow-y-auto p-6'}>{children}</main>
      </div>
    </div>
  );
}

function StatusRow({ label, ok, loading }: { label: string; ok: boolean; loading: boolean }) {
  const color = loading ? 'bg-[var(--warning)]' : ok ? 'bg-[var(--success)]' : 'bg-[var(--danger)]';
  const text = loading ? 'Checking' : ok ? 'Online' : 'Offline';
  return (
    <div className="flex items-center justify-between">
      <span className="text-[var(--text-muted)]">{label}</span>
      <span className="inline-flex items-center gap-1.5 font-medium">
        <span className={`h-2 w-2 rounded-full ${color}`} />
        {text}
      </span>
    </div>
  );
}

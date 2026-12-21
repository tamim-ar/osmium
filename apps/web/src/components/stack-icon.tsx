import React from 'react';

interface IconProps {
  className?: string;
  title?: string;
}

function SvgBox({
  title,
  className = 'h-4 w-4 shrink-0',
  viewBox = '0 0 24 24',
  children,
}: IconProps & { viewBox?: string; children: React.ReactNode }) {
  return (
    <svg
      viewBox={viewBox}
      className={className}
      role="img"
      aria-label={title}
      xmlns="http://www.w3.org/2000/svg"
    >
      {title && <title>{title}</title>}
      {children}
    </svg>
  );
}

export function LanguageLogo({ language, className = 'h-4 w-4 shrink-0' }: { language?: string | null; className?: string }) {
  const key = (language ?? '').trim().toLowerCase();

  if (key === 'typescript' || key === 'ts') {
    return (
      <SvgBox title="TypeScript" className={className}>
        <rect width="24" height="24" rx="4" fill="#3178C6" />
        <text x="12" y="16.5" textAnchor="middle" fill="#fff" fontSize="10.5" fontWeight="700" fontFamily="ui-sans-serif, system-ui, sans-serif">
          TS
        </text>
      </SvgBox>
    );
  }
  if (key === 'javascript' || key === 'js') {
    return (
      <SvgBox title="JavaScript" className={className}>
        <rect width="24" height="24" rx="4" fill="#F7DF1E" />
        <text x="12.5" y="17" textAnchor="middle" fill="#1E1E1E" fontSize="10.5" fontWeight="800" fontFamily="ui-sans-serif, system-ui, sans-serif">
          JS
        </text>
      </SvgBox>
    );
  }
  if (key === 'python' || key === 'py') {
    return (
      <SvgBox title="Python" className={className}>
        <path d="M11.9 2C7.4 2 7.7 4 7.7 4v2.1h4.4v.7H5.9S3 6.5 3 11.1s2.5 4.4 2.5 4.4h1.5v-2.1s-.1-2.5 2.5-2.5h4.3s2.4 0 2.4-2.3V4.4S16.6 2 11.9 2zm-2.4 1.4a.8.8 0 110 1.6.8.8 0 010-1.6z" fill="#3776AB" />
        <path d="M12.1 22c4.5 0 4.2-2 4.2-2v-2.1h-4.4v-.7h6.2s2.9.3 2.9-4.3-2.5-4.4-2.5-4.4H17v2.1s.1 2.5-2.5 2.5h-4.3S7.8 13.1 7.8 15.4v4.2S7.4 22 12.1 22zm2.4-1.4a.8.8 0 110-1.6.8.8 0 010 1.6z" fill="#FFD43B" />
      </SvgBox>
    );
  }
  if (key === 'html') {
    return (
      <SvgBox title="HTML5" className={className}>
        <path d="M3 2l1.6 18L12 22l7.4-2L21 2H3z" fill="#E34F26" />
        <path d="M12 4v16.3l5.9-1.6L19.2 4H12z" fill="#EF652A" />
        <path d="M12 8.2H8.4l.2 2.4H12V8.2zm0 7.1l-2.3-.6-.1-1.7H7.3l.3 3.4L12 17.7v-2.4z" fill="#EBEBEB" />
        <path d="M12 8.2v2.4h3.2l-.3 3.9-2.9.8v2.4l4.4-1.2.6-8.3H12z" fill="#fff" />
      </SvgBox>
    );
  }
  if (key === 'css' || key === 'scss') {
    return (
      <SvgBox title="CSS3" className={className}>
        <path d="M3 2l1.6 18L12 22l7.4-2L21 2H3z" fill="#1572B6" />
        <path d="M12 4v16.3l5.9-1.6L19.2 4H12z" fill="#33A9DC" />
        <path d="M7.5 8h9l-.2 2.2H12l3.9 1.6-.4 4.2-3.5 1-3.5-1-.2-2.2h2.1l.1 1 1.5.4 1.5-.4.2-1.8H7.8l-.3-2.2h4.4L8 9.9 7.5 8z" fill="#fff" />
      </SvgBox>
    );
  }
  if (key === 'kotlin') {
    return (
      <SvgBox title="Kotlin" className={className}>
        <defs>
          <linearGradient id="osmium-kt" x1="0" y1="1" x2="1" y2="0">
            <stop offset="0%" stopColor="#7F52FF" />
            <stop offset="50%" stopColor="#C711E1" />
            <stop offset="100%" stopColor="#E44857" />
          </linearGradient>
        </defs>
        <path d="M2 2h20L12 12l10 10H2V2z" fill="url(#osmium-kt)" />
      </SvgBox>
    );
  }
  if (key === 'java') {
    return (
      <SvgBox title="Java" className={className}>
        <rect width="24" height="24" rx="4" fill="#1E293B" />
        <path d="M7 13h8v3a4 4 0 01-8 0v-3zm8 1h1.5a1.5 1.5 0 010 3H15" stroke="#5382A1" strokeWidth="1.6" fill="none" strokeLinecap="round" />
        <path d="M10 10c0-1.5 1.5-1.5 1.5-3S10 5.5 10 4.5M13 10c0-1.2 1.2-1.2 1.2-2.5" stroke="#F89820" strokeWidth="1.6" fill="none" strokeLinecap="round" />
      </SvgBox>
    );
  }
  if (key === 'php') {
    return (
      <SvgBox title="PHP" className={className}>
        <ellipse cx="12" cy="12" rx="11" ry="7.5" fill="#777BB4" />
        <text x="12" y="15" textAnchor="middle" fill="#fff" fontSize="8.2" fontStyle="italic" fontWeight="800" fontFamily="ui-sans-serif, system-ui, sans-serif">
          php
        </text>
      </SvgBox>
    );
  }
  if (key === 'c#') {
    return (
      <SvgBox title="C#" className={className}>
        <polygon points="12,1.5 21.5,6.8 21.5,17.2 12,22.5 2.5,17.2 2.5,6.8" fill="#68217A" />
        <text x="12" y="15.8" textAnchor="middle" fill="#fff" fontSize="10" fontWeight="700" fontFamily="ui-sans-serif, system-ui, sans-serif">
          C#
        </text>
      </SvgBox>
    );
  }
  if (key === 'jupyter notebook') {
    return (
      <SvgBox title="Jupyter Notebook" className={className}>
        <path d="M4.5 9.5a8.5 8.5 0 0115 0H17a6 6 0 00-10 0H4.5z" fill="#F37626" />
        <path d="M4.5 14.5a8.5 8.5 0 0015 0H17a6 6 0 01-10 0H4.5z" fill="#F37626" />
        <circle cx="19" cy="4.5" r="2" fill="#767677" />
        <circle cx="5" cy="19.5" r="1.5" fill="#9E9E9E" />
        <circle cx="18.5" cy="20" r="1.2" fill="#616162" />
      </SvgBox>
    );
  }
  if (key === 'shell' || key === 'bash') {
    return (
      <SvgBox title="Shell" className={className}>
        <rect width="24" height="24" rx="4" fill="#1F2937" />
        <path d="M6 8l4 4-4 4M12 16h6" stroke="#4EAA25" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" fill="none" />
      </SvgBox>
    );
  }
  if (key === 'batchfile' || key === 'powershell') {
    return (
      <SvgBox title={language ?? 'Script'} className={className}>
        <rect width="24" height="24" rx="4" fill="#0F172A" />
        <path d="M6 8l4 4-4 4M12 16h6" stroke="#38BDF8" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" fill="none" />
      </SvgBox>
    );
  }
  if (key === 'go') {
    return (
      <SvgBox title="Go" className={className}>
        <rect width="24" height="24" rx="4" fill="#00ADD8" />
        <text x="12" y="16" textAnchor="middle" fill="#fff" fontSize="10.5" fontWeight="800" fontFamily="ui-sans-serif, system-ui, sans-serif">
          Go
        </text>
      </SvgBox>
    );
  }
  if (key === 'dart') {
    return (
      <SvgBox title="Dart" className={className}>
        <path d="M5 5h9l6 6v8l-5 3H8l-3-3V5z" fill="#0175C2" />
        <path d="M5 19l9-9 6 9H5z" fill="#13B9FD" />
      </SvgBox>
    );
  }
  if (key === 'c++' || key === 'c') {
    return (
      <SvgBox title={language ?? 'C'} className={className}>
        <polygon points="12,1.5 21.5,6.8 21.5,17.2 12,22.5 2.5,17.2 2.5,6.8" fill="#00599C" />
        <text x="12" y="15.8" textAnchor="middle" fill="#fff" fontSize="9.5" fontWeight="700" fontFamily="ui-sans-serif, system-ui, sans-serif">
          {language}
        </text>
      </SvgBox>
    );
  }

  return (
    <SvgBox title={language ?? 'Repository'} className={className}>
      <rect width="24" height="24" rx="4" fill="#334155" />
      <path d="M8 9l-3 3 3 3M16 9l3 3-3 3M13.5 7l-3 10" stroke="#CBD5E1" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" fill="none" />
    </SvgBox>
  );
}

export interface StackBadgeInfo {
  id: string;
  label: string;
  color: string;
  short: string;
}

export function detectStacks(name: string, description = '', language?: string | null): StackBadgeInfo[] {
  const hay = `${name} ${description}`.toLowerCase();
  const lang = (language ?? '').toLowerCase();
  const stacks: StackBadgeInfo[] = [];
  const add = (id: string, label: string, color: string, short: string) => {
    if (!stacks.some((s) => s.id === id)) stacks.push({ id, label, color, short });
  };

  if (/\bnext\b|osmium/.test(hay)) add('nextjs', 'Next.js', '#111827', 'N');
  if (/\breact\b/.test(hay)) add('react', 'React', '#087EA4', 'R');
  if (/\blaravel\b/.test(hay)) add('laravel', 'Laravel', '#FF2D20', 'L');
  if (/\bwordpress\b|wp-/.test(hay)) add('wordpress', 'WordPress', '#21759B', 'W');
  if (/\bplaywright\b/.test(hay)) add('playwright', 'Playwright', '#2EAD33', 'PW');
  if (/\bjmeter\b/.test(hay)) add('jmeter', 'JMeter', '#D22128', 'JM');
  if (/\bapi-testing\b/.test(hay)) add('api', 'API', '#6366F1', 'API');
  if (/\bsqa\b|manual-testing|qa-/.test(hay)) add('qa', 'QA', '#16A34A', 'QA');
  if (/\bdocker\b|\bdevops\b/.test(hay)) add('docker', 'DevOps', '#2496ED', 'DO');
  if (/\byolo\b|classify|agroscan|ricescan|guava-ai|diagnose-rbc|image-processing/.test(hay)) add('ai', 'AI / ML', '#D97706', 'AI');
  if (lang === 'kotlin' || /\bandroid\b/.test(hay)) add('android', 'Android', '#3DDC84', 'A');
  if (/\bbeecrowd\b|\bcodeforces\b|\bhackerrank\b|\bleetcode\b/.test(hay)) add('dsa', 'DSA', '#8B5CF6', 'CP');
  if (/\biptv\b/.test(hay)) add('media', 'Media', '#EC4899', 'TV');

  return stacks.slice(0, 3);
}

export function StackChip({ stack }: { stack: StackBadgeInfo }) {
  return (
    <span
      title={stack.label}
      className="inline-flex items-center gap-1 rounded border border-[var(--border)] bg-[var(--surface)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--text)]"
    >
      <span
        className="inline-flex h-3.5 min-w-3.5 items-center justify-center rounded-sm px-0.5 text-[8px] font-bold leading-none text-white"
        style={{ backgroundColor: stack.color }}
      >
        {stack.short}
      </span>
      {stack.label}
    </span>
  );
}

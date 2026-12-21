'use client';

import { useState } from 'react';
import { Button, Card, PageHeader, Textarea } from '@/components/ui';

type ToolId = 'json' | 'base64' | 'jwt' | 'uuid' | 'timestamp' | 'url';

export default function DeveloperToolsPage() {
  const [tool, setTool] = useState<ToolId>('json');
  const [input, setInput] = useState('{"osmium": true, "mode": "local-first"}');
  const [output, setOutput] = useState('');

  const runTool = () => {
    try {
      if (tool === 'json') {
        setOutput(JSON.stringify(JSON.parse(input), null, 2));
      } else if (tool === 'base64') {
        setOutput(`Encoded:\n${btoa(unescape(encodeURIComponent(input)))}\n\nDecoded:\n${(() => { try { return decodeURIComponent(escape(atob(input.trim()))); } catch { return '(input is not valid base64)'; } })()}`);
      } else if (tool === 'jwt') {
        const parts = input.trim().split('.');
        if (parts.length < 2) throw new Error('Expected a JWT with at least 2 dot-separated segments.');
        const decode = (seg: string) => JSON.stringify(JSON.parse(atob(seg.replace(/-/g, '+').replace(/_/g, '/'))), null, 2);
        setOutput(`HEADER:\n${decode(parts[0] as string)}\n\nPAYLOAD:\n${decode(parts[1] as string)}`);
      } else if (tool === 'uuid') {
        setOutput(Array.from({ length: 5 }, () => crypto.randomUUID()).join('\n'));
      } else if (tool === 'timestamp') {
        const raw = input.trim();
        if (/^\d+$/.test(raw)) {
          const num = Number(raw);
          const ms = num < 10_000_000_000 ? num * 1000 : num;
          setOutput(`ISO: ${new Date(ms).toISOString()}\nLocal: ${new Date(ms).toString()}`);
        } else {
          const d = raw ? new Date(raw) : new Date();
          setOutput(`ISO: ${d.toISOString()}\nUnix (s): ${Math.floor(d.getTime() / 1000)}\nUnix (ms): ${d.getTime()}`);
        }
      } else if (tool === 'url') {
        setOutput(`Encoded:\n${encodeURIComponent(input)}\n\nDecoded:\n${decodeURIComponent(input)}`);
      }
    } catch (err) {
      setOutput(`Error: ${(err as Error).message}`);
    }
  };

  return (
    <div>
      <PageHeader title="Developer Tools" description="100% local-only browser utilities — no data leaves your machine." />

      <div className="mb-4 flex flex-wrap gap-2">
        {([
          ['json', 'JSON Formatter'],
          ['base64', 'Base64'],
          ['jwt', 'JWT Decoder'],
          ['uuid', 'UUID Generator'],
          ['timestamp', 'Timestamp'],
          ['url', 'URL Encoder'],
        ] as const).map(([id, label]) => (
          <Button key={id} variant={tool === id ? 'primary' : 'secondary'} onClick={() => { setTool(id); setOutput(''); }}>
            {label}
          </Button>
        ))}
      </div>

      <Card className="space-y-3">
        <div>
          <label className="mb-1 block text-[11px] text-[var(--text-muted)]">Input</label>
          <Textarea value={input} onChange={(e) => setInput(e.target.value)} rows={6} className="font-mono" />
        </div>
        <Button onClick={runTool}>Run Tool</Button>
        {output && (
          <div>
            <label className="mb-1 block text-[11px] text-[var(--text-muted)]">Output</label>
            <pre className="max-h-96 overflow-auto rounded border border-[var(--border)] bg-[var(--bg)] p-3 font-mono text-xs">{output}</pre>
          </div>
        )}
      </Card>
    </div>
  );
}

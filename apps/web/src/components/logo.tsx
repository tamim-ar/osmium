export function OsmiumLogo({ size = 28 }: { size?: number }) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 64 64"
      width={size}
      height={size}
      className="shrink-0"
      aria-label="OSMIUM logo"
    >
      <rect x="2" y="2" width="60" height="60" rx="14" className="fill-slate-900 stroke-slate-700" strokeWidth="2" />
      <path
        d="M32 14c-9.941 0-18 8.059-18 18s8.059 18 18 18 18-8.059 18-18S41.941 14 32 14zm0 8.5c5.247 0 9.5 4.253 9.5 9.5s-4.253 9.5-9.5 9.5-9.5-4.253-9.5-9.5 4.253-9.5 9.5-9.5z"
        fill="#3b82f6"
      />
      <path d="M44.728 19.272l-6.01 6.01" className="stroke-slate-900" strokeWidth="3.5" strokeLinecap="square" />
      <circle cx="44" cy="20" r="3" fill="#60a5fa" />
    </svg>
  );
}

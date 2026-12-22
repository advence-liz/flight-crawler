/** Floating trip-assistant mascot: a friendly ginger cat matching the site's cat mascot palette. */
export default function TripMascot({ size = 32, className }: { size?: number; className?: string }) {
  return (
    <svg
      className={className}
      data-testid="trip-mascot"
      viewBox="0 0 64 64"
      width={size}
      height={size}
      aria-hidden="true"
      focusable="false"
    >
      <path d="M15 26 12.5 8.5c-.3-2 1.5-2.8 3-1.6L27 16" fill="#ffd28a" stroke="#c97b3d" strokeWidth="2.5" strokeLinejoin="round" />
      <path d="M49 26l2.5-17.5c.3-2-1.5-2.8-3-1.6L37 16" fill="#ffd28a" stroke="#c97b3d" strokeWidth="2.5" strokeLinejoin="round" />
      <path d="m17 22-1-10 8 5Z" fill="#ff9d9d" />
      <path d="m47 22 1-10-8 5Z" fill="#ff9d9d" />
      <ellipse cx="32" cy="37" rx="22" ry="20" fill="#ffd28a" stroke="#c97b3d" strokeWidth="2.5" />
      <ellipse cx="23" cy="35" rx="4.8" ry="5.6" fill="#fff" />
      <ellipse cx="41" cy="35" rx="4.8" ry="5.6" fill="#fff" />
      <ellipse cx="23" cy="35" rx="2.3" ry="3.8" fill="#3a2b2b" />
      <ellipse cx="41" cy="35" rx="2.3" ry="3.8" fill="#3a2b2b" />
      <circle cx="24.3" cy="33.3" r="1.1" fill="#fff" />
      <circle cx="42.3" cy="33.3" r="1.1" fill="#fff" />
      <ellipse cx="15.5" cy="43" rx="4.2" ry="2.7" fill="#ff9d8a" opacity=".62" />
      <ellipse cx="48.5" cy="43" rx="4.2" ry="2.7" fill="#ff9d8a" opacity=".62" />
      <path d="m32 42-2 2.2h4Z" fill="#e88080" />
      <path d="M27.5 46c1.5 1.6 3.2 1.8 4.5.2 1.3 1.6 3 1.4 4.5-.2" fill="none" stroke="#b85f5f" strokeWidth="1.8" strokeLinecap="round" />
      <path d="M11 40h7M46 40h7M11.5 45l6.5-1.5M52.5 45 46 43.5" stroke="#9a724f" strokeWidth="1.5" strokeLinecap="round" />
      <path d="M54 7.5c.5 2.7 1.5 3.7 4.2 4.2-2.7.5-3.7 1.5-4.2 4.2-.5-2.7-1.5-3.7-4.2-4.2 2.7-.5 3.7-1.5 4.2-4.2Z" fill="#ffd24a" stroke="#e0a622" strokeWidth="1" strokeLinejoin="round" />
    </svg>
  );
}

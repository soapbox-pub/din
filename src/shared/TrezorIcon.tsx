/** Trezor's padlock, which is what a Trezor looks like: drawn as Lucide's icons are, to stand in for one. */
export function TrezorIcon({ className, strokeWidth = 2 }: { className?: string; strokeWidth?: number }) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width="24"
      height="24"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden
    >
      <path d="M8 10V7a4 4 0 0 1 8 0v3" />
      <path d="M5.5 10h13v8.5L12 21.5l-6.5-3z" />
    </svg>
  );
}

import { AUTOMATION_ORBIT_MINI_SPEC } from '@local/dsh-better-shared/client';

export function BetterAutomationIcon({ size = 16 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="2.2" />
      <circle cx="17.5" cy="6.5" r="2" />
      <circle cx="6.5" cy="17.5" r="2" />
      <path d="M5.2 15.6A7.8 7.8 0 0 1 14.5 4.6" />
      <path d="m12.2 3.5 2.6 1.2-1.3 2.5" />
      <path d="M18.8 8.4A7.8 7.8 0 0 1 9.5 19.4" />
      <path d="m11.8 20.5-2.6-1.2 1.3-2.5" />
    </svg>
  );
}

export function BetterAutomationMiniIcon({ size = 13 }) {
  const { core, satA, satB, orbitPath } = AUTOMATION_ORBIT_MINI_SPEC;
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx={core.cx} cy={core.cy} r={core.r} />
      <circle cx={satA.cx} cy={satA.cy} r={satA.r} />
      <circle cx={satB.cx} cy={satB.cy} r={satB.r} />
      <path d={orbitPath} />
    </svg>
  );
}

import type { SVGProps } from 'react';

interface IconProps extends SVGProps<SVGSVGElement> {
  size?: number;
  color?: string;
}

function BaseIcon({ size = 14, color = 'currentColor', children, ...rest }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke={color}
      strokeWidth="1.45"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      style={{ flexShrink: 0, display: 'inline-block', verticalAlign: 'middle' }}
      {...rest}
    >
      {children}
    </svg>
  );
}

export function LatexIcon({ size = 16, color = 'currentColor' }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke={color}
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      style={{ flexShrink: 0, display: 'inline-block', verticalAlign: 'middle' }}
    >
      <path d="M3 6h6M6 6v9" />
      <path d="M10.5 10.5h4.5M10.5 14h4.5M10.5 17.5h5M10.5 10.5v7" />
      <path d="M16.5 6.5l4.5 8.5M21 6.5l-4.5 8.5" />
    </svg>
  );
}

export function PlayIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <path d="M4.5 3.2 12.6 8l-8.1 4.8V3.2Z" />
    </BaseIcon>
  );
}

export function StopIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <rect x="4" y="4" width="8" height="8" rx="1.2" />
    </BaseIcon>
  );
}

export function SplitPdfIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <rect x="2.2" y="2.8" width="11.6" height="10.4" rx="1.6" />
      <path d="M8 2.8v10.4" />
    </BaseIcon>
  );
}

export function SyncIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <path d="M3 5.5h10M10.2 3 13 5.5 10.2 8" />
      <path d="M13 10.5H3M5.8 8 3 10.5 5.8 13" />
    </BaseIcon>
  );
}

export function CleanIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <path d="M3.5 4.5h9M6 4.5V3.3c0-.4.3-.8.8-.8h2.4c.5 0 .8.4.8.8v1.2" />
      <path d="M4.8 4.5l.6 8.1c.1.5.5.9 1 .9h3.2c.5 0 .9-.4 1-.9l.6-8.1" />
    </BaseIcon>
  );
}

export function WordCountIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <path d="M12.2 3.2H4.2L8.8 8l-4.6 4.8h8" />
    </BaseIcon>
  );
}

export function PinIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <path d="M9.6 2.6 13.4 6.4 11.4 8.4l.4 2.4-2.2-2.2-3.4 3.4-2.2-2.2 3.4-3.4-2.2-2.2 2.4.4 2-2Z" />
      <path d="M5.1 10.9 2.6 13.4" />
    </BaseIcon>
  );
}

export function FolderOpenIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <path d="M2.2 4.4c0-.7.5-1.2 1.2-1.2h2.8l1.2 1.4h5.2c.7 0 1.2.5 1.2 1.2v6c0 .7-.5 1.2-1.2 1.2H3.4c-.7 0-1.2-.5-1.2-1.2V4.4Z" />
    </BaseIcon>
  );
}

export function FileIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <path d="M4 2.4h5l3 3v8.2H4V2.4Z" />
      <path d="M9 2.4v3h3" />
    </BaseIcon>
  );
}

export function SparkleIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <path d="M8 2.2 9.5 6.5 13.8 8 9.5 9.5 8 13.8 6.5 9.5 2.2 8 6.5 6.5 8 2.2Z" />
    </BaseIcon>
  );
}

export function RefreshIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <path d="M12.8 8A4.8 4.8 0 1 1 11.4 4.6" />
      <path d="M11.6 2.5v2.4H9.2" />
    </BaseIcon>
  );
}

export function SearchIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <circle cx="7.2" cy="7.2" r="4.4" />
      <path d="m10.6 10.6 3 3" />
    </BaseIcon>
  );
}

export function PopOutIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <path d="M9.5 2.8h3.7v3.7M13.2 2.8 7.5 8.5" />
      <path d="M12 9v3.2a1 1 0 0 1-1 1H3.8a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1H7" />
    </BaseIcon>
  );
}

export function ResetLayoutIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <rect x="2.2" y="2.8" width="11.6" height="10.4" rx="1.5" />
      <path d="M6 2.8v10.4M10 2.8v10.4" />
    </BaseIcon>
  );
}

export function MoonIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <path d="M12.6 9.8A5 5 0 0 1 6.2 3.4a5.2 5.2 0 1 0 6.4 6.4Z" />
    </BaseIcon>
  );
}

export function DownloadIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <path d="M8 2.8v7.4M5.2 7.6 8 10.4l2.8-2.8" />
      <path d="M3.2 12.8h9.6" />
    </BaseIcon>
  );
}

export function ChevronRightIcon(props: IconProps) {
  return (
    <BaseIcon {...props} size={props.size ?? 12}>
      <path d="M6 3.5 10.5 8 6 12.5" />
    </BaseIcon>
  );
}

export function WorkbenchIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <rect x="2.2" y="2.8" width="11.6" height="10.4" rx="1.5" />
      <path d="M6.2 2.8v10.4" />
    </BaseIcon>
  );
}

export function EditorIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <path d="M11.2 2.6 13.4 4.8 6 12.2 3.2 12.8 3.8 10 11.2 2.6Z" />
    </BaseIcon>
  );
}

export function CloseIcon(props: IconProps) {
  return (
    <BaseIcon {...props} size={props.size ?? 12}>
      <path d="M4.2 4.2 11.8 11.8M11.8 4.2 4.2 11.8" />
    </BaseIcon>
  );
}

export function TocIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <path d="M2.6 4.2h1.2M6 4.2h7.4" />
      <path d="M2.6 8h1.2M6 8h7.4" />
      <path d="M2.6 11.8h1.2M6 11.8h5.4" />
    </BaseIcon>
  );
}

import minimalistCss from '@local/dsh-better-shared/minimalist.css';
import baseCss from './better-latex.css';
import { ensureStyles } from './composer-bridge.js';
import { LatexStudioWorkbench as RawLatexStudioWorkbench } from './studio-shell.js';

const COMBINED_CSS = `${minimalistCss}\n${baseCss}`;

export function LatexStudioWorkbench(props: any) {
  ensureStyles('dsh-better-latex-core', COMBINED_CSS);
  return <RawLatexStudioWorkbench {...props} />;
}

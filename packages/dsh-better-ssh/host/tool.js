import { authorizeHost, codec, configuredHost, pathUnder, remoteTarget } from './policy.js';

const linkGuide = [
  'When citing or delivering files or folders on a remote SSH server in chat or in Markdown/DOCX/PDF/HTML deliverables, prefer calling `remote_file_link(alias, path, label)` and emitting its returned Markdown link (or URL hyperlink in DOCX/PDF/HTML).',
  'This tool only formats an HTTP link for Better Sidebar on this DSH desktop; it never connects to SSH or opens a tab.',
  'Never use `file://` URLs for remote Linux paths. If only one SSH host is unlocked for this session, a standard Markdown absolute POSIX path link like `[report.md](/srv/project/report.md)` is also routed to remote preview automatically.',
].join(' ');
const object = (properties, required) => ({ type: 'object', properties, required, additionalProperties: false });
const str = { type: 'string' };

function markdownLabel(label, path) {
  const raw = typeof label === 'string' && label.trim() ? label.trim() : (path.split('/').filter(Boolean).at(-1) || '打开远程文件或目录');
  return raw.slice(0, 120).replace(/[\r\n]/g, ' ').replace(/[[\]\\]/g, '\\$&');
}

export function buildLinkPrompt({ allowedHosts } = {}) {
  if (!Array.isArray(allowedHosts)) return linkGuide;
  if (!allowedHosts.length) return '';
  return `${linkGuide} Unlocked SSH hosts for this session: ${allowedHosts.join(', ')}.`;
}

export function makeLinkTool(config, getSsh, bridge, resolveScope) {
  return {
    name: 'remote_file_link', description: linkGuide,
    parameters: object({
      alias: { ...str, description: 'An SSH host alias unlocked for the current workspace/session' },
      path: { ...str, description: 'The full absolute POSIX path on that configured host' },
      label: { ...str, description: 'Optional display text for the Markdown hyperlink; defaults to the filename' },
    }, ['alias', 'path']),
    output: {
      schema: object({ url: str, markdown: str, authorized: { type: 'boolean' } }, ['url', 'markdown', 'authorized']),
      render: (_args, result) => [{ type: 'text', text: JSON.stringify(result) }],
    },
    async execute(args, exec) {
      if (!bridge.active) throw new Error('The desktop link bridge is unavailable');
      const alias = args?.alias;
      const path = args?.path;
      if (!remoteTarget(alias, path)) {
        throw new Error('Use a valid configured SSH alias and an absolute POSIX path without .. or .dsh-better-ssh');
      }
      const scope = typeof resolveScope === 'function' ? await resolveScope(exec)
        : await resolveScope?.resolveExecution?.(exec);
      try {
        authorizeHost(config, scope, alias);
        configuredHost(getSsh(), alias);
      } catch (error) {
        if (error?.code === 'host_locked') {
          throw new Error('This SSH host is locked for the current workspace or session; unlock it in the Remote files panel first');
        }
        throw new Error('Use a configured SSH alias available in DSH');
      }
      const roots = config.roots.get(alias) ?? [];
      const authorized = roots.some(root => pathUnder(root, path));
      const url = codec.format({ alias, path }, config.port);
      if (!url) throw new Error('This path is too long to encode as a document link');
      const label = markdownLabel(args?.label, path);
      return {
        url,
        markdown: '[' + label + '](' + url.replace(/[()]/g, c => c === '(' ? '%28' : '%29') + ')',
        authorized,
      };
    },
    isConcurrencySafe: () => true,
  };
}

export { linkGuide };

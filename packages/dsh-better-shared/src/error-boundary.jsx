import { Component } from 'react';
import { copyTextFallback } from './composer-bridge.js';
import css from './error-boundary.css';

const DEFAULT_LABELS = {
  title: 'Preview couldn’t render',
  description: 'Retry this preview without changing the document.',
  retry: 'Retry preview',
  copy: 'Copy diagnostic',
  copied: 'Diagnostic copied.',
  copyFailed: 'Could not copy. Check clipboard permissions.',
  compactTitle: 'Implementation plan',
};

export function readPreviewFailureLabels(t) {
  return Object.fromEntries(Object.entries(DEFAULT_LABELS).map(([name, fallback]) => {
    const key = 'previewFailure' + name[0].toUpperCase() + name.slice(1);
    try {
      const label = t?.(key);
      return [name, typeof label === 'string' && label.trim() && label !== key ? label : fallback];
    } catch {
      return [name, fallback];
    }
  }));
}

export class PluginErrorBoundary extends Component {
  state = { resetKey: this.props.resetKey, failed: false, copyStatus: null };
  copyRequest = 0;

  static getDerivedStateFromProps(props, state) {
    if (!Object.is(props.resetKey, state.resetKey)) {
      return { resetKey: props.resetKey, failed: false, copyStatus: null };
    }
    return null;
  }

  static getDerivedStateFromError() {
    return { failed: true, copyStatus: null };
  }

  componentDidUpdate(prevProps) {
    if (!Object.is(prevProps.resetKey, this.props.resetKey)) this.copyRequest++;
  }

  componentWillUnmount() {
    this.copyRequest++;
  }

  retry = () => {
    this.copyRequest++;
    this.setState({ failed: false, copyStatus: null });
  };

  copyDiagnostic = async () => {
    const request = ++this.copyRequest;
    this.setState({ copyStatus: null });
    const copied = await copyTextFallback('PREVIEW_RENDER_FAILED · ' + this.props.surfaceId);
    if (request === this.copyRequest && this.state.failed) {
      this.setState({ copyStatus: copied ? 'copied' : 'copyFailed' });
    }
  };

  render() {
    const { children, labels = DEFAULT_LABELS, variant } = this.props;
    if (!this.state.failed) return children;
    if (variant === 'compact') return <span>{labels.compactTitle}</span>;

    return <div className="dsh-preview-fault-slot">
      <style>{css}</style>
      <div className="dsh-preview-fault">
        <div role="alert">
          <div className="dsh-preview-fault-heading"><span aria-hidden="true" />{labels.title}</div>
          <p className="dsh-preview-fault-detail">{labels.description}</p>
        </div>
        <div className="dsh-preview-fault-actions">
          <button type="button" className="dsh-preview-fault-retry" onClick={this.retry}>{labels.retry}</button>
          <button type="button" onClick={this.copyDiagnostic}>{labels.copy}</button>
        </div>
        <p className="dsh-preview-fault-status" role="status">{labels[this.state.copyStatus] ?? ''}</p>
      </div>
    </div>;
  }
}

import * as React from 'react'

/** Props for the plugin-local render failure boundary. */
export interface GitScmErrorBoundaryProps {
  readonly children?: React.ReactNode
  /** Reset the panel to its known-good Changes view. */
  readonly onReturnToChanges: () => void
}

/** State held only while a descendant render is broken. */
interface GitScmErrorBoundaryState {
  readonly error: Error | null
}

/**
 * Keep one bad repository response or view renderer from unmounting the entire
 * Source Control contribution. The fallback deliberately uses literal copy:
 * locale rendering can itself be the failure this boundary is diagnosing.
 */
export class GitScmErrorBoundary extends React.Component<
  GitScmErrorBoundaryProps,
  GitScmErrorBoundaryState
> {
  override state: GitScmErrorBoundaryState = { error: null }

  static getDerivedStateFromError(error: unknown): Partial<GitScmErrorBoundaryState> {
    return { error: error instanceof Error ? error : new Error(String(error)) }
  }

  override componentDidCatch(error: Error, info: React.ErrorInfo): void {
    // The fallback prints the message; the component stack remains available in
    // DevTools without introducing a logging or telemetry dependency.
    void error
    void info
  }

  private readonly retry = (): void => {
    this.setState({ error: null })
  }

  private readonly returnToChanges = (): void => {
    this.props.onReturnToChanges()
  }

  override render(): React.ReactNode {
    const error = this.state.error
    if (error === null) return this.props.children
    return React.createElement(
      'div',
      { className: 'git-scm-notice git-scm-notice--error', role: 'alert' },
      React.createElement('span', { className: 'git-scm-notice-title' }, 'Source Control view crashed'),
      React.createElement('pre', { className: 'git-scm-pre' }, error.message || error.name),
      React.createElement(
        'div',
        { className: 'git-scm-notice-actions' },
        React.createElement(
          'button',
          { type: 'button', className: 'git-scm-button', onClick: this.returnToChanges },
          'Return to Changes',
        ),
        React.createElement(
          'button',
          { type: 'button', className: 'git-scm-button', onClick: this.retry },
          'Retry',
        ),
      ),
    )
  }
}

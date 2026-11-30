import { Component, type ErrorInfo, type ReactNode } from 'react'
import styles from './ErrorBoundary.module.css'

interface ErrorBoundaryProps {
  children: ReactNode
}

interface ErrorBoundaryState {
  error: Error | null
}

/**
 * Last-resort boundary around the whole app.
 *
 * A render throw anywhere in the tree — a malformed `ComponentDef` from a
 * freshly promoted app, a renderer reading a field the host stopped sending —
 * unmounts React's entire tree and leaves a blank white screen with no way
 * back: the shell that owns the Settings sheet and the reconnect button is
 * gone with it. This renders a card the user can act on instead, and logs the
 * error so the console still has the stack.
 *
 * Deliberately NOT a retry: the state that produced the throw is still in the
 * stores, so re-rendering the same tree throws again. A reload re-runs the
 * handshake and rebuilds every store from the host's snapshots.
 */
export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null }

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error }
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('[moumantai] unrecoverable render error', error, info.componentStack)
  }

  render(): ReactNode {
    const { error } = this.state
    if (!error) return this.props.children
    return (
      <div className={styles.root} role="alert">
        <div className={styles.card}>
          <span className="material-symbols-rounded" aria-hidden>
            error
          </span>
          <h1 className={styles.title}>Something broke</h1>
          <p className={styles.detail}>{error.message || 'The screen failed to render.'}</p>
          <button type="button" className={styles.reload} onClick={() => location.reload()}>
            Reload
          </button>
        </div>
      </div>
    )
  }
}

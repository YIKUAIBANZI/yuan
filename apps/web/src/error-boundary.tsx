import { Component } from 'react';
import type { ReactNode } from 'react';

type Props = { fallback: ReactNode | ((reset: () => void) => ReactNode); onError?: () => void; children: ReactNode };

/** 一块画崩了只收这一块：换成 fallback，别把整页带白。 */
export class ErrorBoundary extends Component<Props, { failed: boolean }> {
  override state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  override componentDidCatch(error: unknown) {
    console.error(error);
    this.props.onError?.();
  }
  reset = () => { this.setState({ failed: false }); };
  override render() {
    if (!this.state.failed) return this.props.children;
    const { fallback } = this.props;
    return typeof fallback === 'function' ? fallback(this.reset) : fallback;
  }
}

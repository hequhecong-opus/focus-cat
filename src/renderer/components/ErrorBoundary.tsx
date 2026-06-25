import React from 'react';

interface ErrorBoundaryProps {
  children: React.ReactNode;
}
interface ErrorBoundaryState {
  hasError: boolean;
  error?: Error;
}

/**
 * 最小全局 ErrorBoundary：任何子树渲染抛错时降级为兜底 UI，避免整页白屏。
 * 仍保留 componentDidCatch 上报，便于在控制台排查。
 */
export class ErrorBoundary extends React.Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { hasError: true, error };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo) {
    console.error('[ErrorBoundary] render error:', error, info.componentStack);
  }

  handleReset = () => {
    this.setState({ hasError: false, error: undefined });
  };

  render() {
    if (this.state.hasError) {
      return (
        <div className="empty-state" role="alert">
          <div className="empty-emoji">😿</div>
          <p>出错了，请重启应用</p>
          {this.state.error && (
            <p className="empty-hint">{String(this.state.error.message || this.state.error)}</p>
          )}
          <button className="btn-small" onClick={this.handleReset}>重试</button>
        </div>
      );
    }
    return this.props.children;
  }
}

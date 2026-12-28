import { Component, type ErrorInfo, type ReactNode } from "react";

import CatchMessageRender from "./CatchMsgRenderer";

type MessageItemErrorBoundaryProps = {
  children: ReactNode;
  messageId?: string;
  source?: object;
};

type MessageItemErrorBoundaryState = {
  hasError: boolean;
  source?: object;
};

class MessageItemErrorBoundary extends Component<
  MessageItemErrorBoundaryProps,
  MessageItemErrorBoundaryState
> {
  state: MessageItemErrorBoundaryState = { hasError: false, source: this.props.source };

  static getDerivedStateFromProps(
    props: MessageItemErrorBoundaryProps,
    state: MessageItemErrorBoundaryState,
  ) {
    return props.source !== state.source ? { hasError: false, source: props.source } : null;
  }

  static getDerivedStateFromError() {
    return { hasError: true };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("Chat message render failed", error instanceof Error ? error.name : typeof error, info.componentStack);
  }

  render() {
    if (this.state.hasError) {
      return (
        <div
          id={this.props.messageId && `chat_${this.props.messageId}`}
          className="desktop-message-row relative flex px-5 py-3"
          role="status"
        >
          <CatchMessageRender renderFailed />
        </div>
      );
    }

    return this.props.children;
  }
}

export default MessageItemErrorBoundary;

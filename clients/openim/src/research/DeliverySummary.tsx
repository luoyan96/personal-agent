import type { ReactNode } from "react";

import "./delivery-summary.scss";

export function DeliverySummary({
  title,
  actions,
  status,
  children,
}: {
  title?: ReactNode;
  actions?: ReactNode;
  status?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div className="delivery-summary">
      {title && <div className="delivery-summary-title">{title}</div>}
      {actions && <div className="delivery-summary-actions">{actions}</div>}
      {status && <div className="delivery-summary-status">{status}</div>}
      {children}
    </div>
  );
}

export function DeliveryDetails({
  label,
  open,
  children,
}: {
  label: ReactNode;
  open?: boolean;
  children: ReactNode;
}) {
  return (
    <details className="delivery-details" open={open}>
      <summary>{label}</summary>
      <div className="delivery-details-content">{children}</div>
    </details>
  );
}

import type { ReactNode } from "react";

import type {
  DeliveryReferenceGroup,
  DeliveryReferenceLocation,
} from "./delivery-references";
import { DeliveryDetails } from "./DeliverySummary";

export function DeliveryReferences({
  groups,
  renderLocation,
  children,
}: {
  groups: readonly DeliveryReferenceGroup[];
  renderLocation?: (
    location: DeliveryReferenceLocation,
    group: DeliveryReferenceGroup,
  ) => ReactNode;
  children?: ReactNode;
}) {
  if (!groups.length) return null;
  return (
    <DeliveryDetails label={`参考资料（${groups.length} 份）`}>
      <ul className="delivery-reference-files">
        {groups.map((group) => (
          <li key={group.key} className="delivery-reference-file">
            {group.locations.length ? (
              <details>
                <summary>{group.title}</summary>
                <ul className="delivery-reference-locations">
                  {group.locations.map((location) => (
                    <li key={location.key}>
                      {renderLocation
                        ? renderLocation(location, group)
                        : location.label}
                      {location.detail && (
                        <span className="delivery-reference-detail">
                          {location.detail}
                        </span>
                      )}
                    </li>
                  ))}
                </ul>
              </details>
            ) : (
              <span>{group.title}</span>
            )}
          </li>
        ))}
      </ul>
      {children}
    </DeliveryDetails>
  );
}

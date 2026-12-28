import { Button, Result } from "antd";
import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import {
  type Location,
  useLocation,
  useNavigate,
  useRouteError,
} from "react-router-dom";

const ChatErrorElement = ({ conversation = false }: { conversation?: boolean }) => {
  const { t } = useTranslation();
  const error = useRouteError();
  const location: Location<unknown> = useLocation();
  const { pathname, search, hash, state } = location;
  const navigate = useNavigate();

  useEffect(() => {
    console.error("ChatErrorElement");
  }, [error]);

  return (
    <div
      className="flex h-full min-w-0 flex-1 items-center justify-center overflow-auto"
      role="alert"
    >
      <Result
        status="error"
        subTitle={t("chatRecovery.unavailable")}
        extra={[
          <Button
            key="retry"
            type="primary"
            onClick={() =>
              navigate({ pathname, search, hash }, { replace: true, state })
            }
          >
            {t("retry")}
          </Button>,
          <Button
            key="leave"
            onClick={() =>
              navigate(conversation ? "/chat" : "/contact", { replace: true })
            }
          >
            {t(
              conversation
                ? "chatRecovery.backToConversations"
                : "chatRecovery.openContacts",
            )}
          </Button>,
        ]}
      />
    </div>
  );
};

export default ChatErrorElement;

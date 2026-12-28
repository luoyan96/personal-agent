import { FC } from "react";
import { useTranslation } from "react-i18next";

import styles from "./message-item.module.scss";

const CatchMessageRender: FC<{ renderFailed?: boolean }> = ({ renderFailed }) => {
  const { t } = useTranslation();

  return <div className={styles.bubble}>{t(renderFailed ? "messageDescription.renderFailed" : "messageDescription.catchMessage")}</div>;
};

export default CatchMessageRender;

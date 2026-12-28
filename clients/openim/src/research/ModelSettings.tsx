import {
  ApiOutlined,
  CheckCircleOutlined,
  DeleteOutlined,
  PlusOutlined,
} from "@ant-design/icons";
import {
  Alert,
  AutoComplete,
  Button,
  Checkbox,
  Input,
  Modal,
  Select,
  Spin,
  Switch,
} from "antd";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { RequestFor, ResponseFor } from "@research-agent-platform/contracts";
import {
  PersonalModelBaseUrl,
  PersonalModelInput,
  PersonalModelProbeInput,
  personalModelProviderPresets,
} from "@research-agent-platform/contracts";
import { researchApi, ResearchApiError, supportsCustomPersonalModels } from "./api";
import { useResearchStore } from "./store";
import { useResearchRead } from "./useResearchRead";
import { SettingsDisclosure } from "./SettingsDisclosure";
import {
  ModelChecks,
  type ModelProbeResult,
  type ModelProbeCheck,
} from "./ModelChecks";
import "./model-settings.scss";

type Configuration = ResponseFor<"personalModels">["data"]["configurations"][number];
type Provider = Configuration["provider"];
type Draft = {
  id?: string;
  version?: number;
  name: string;
  provider: Provider;
  model: string;
  baseUrl: string;
  enabled: boolean;
  apiKey: string;
  hasApiKey: boolean;
  removeApiKey: boolean;
  defaultWanted: boolean;
};
const providers = {
  deepseek: {
    name: "DeepSeek",
    model: personalModelProviderPresets.deepseek.models[0],
  },
  qwen: {
    name: "通义千问",
    model: "qwen-plus",
  },
  doubao: {
    name: "豆包",
    model: "",
  },
  custom: {
    name: "自定义 OpenAI 兼容",
    model: "",
  },
} as const;
const modelLabel = (provider: Provider, model: string) =>
  provider === "deepseek"
    ? { "deepseek-flash": "DeepSeek Flash", "deepseek-v4-pro": "DeepSeek V4 Pro" }[
        model
      ] || model
    : model;
const validKey = (key: string) => /^[\x21-\x7e]{8,512}$/.test(key);
function enteredBaseUrl(value: string) {
  const candidate = value.trim();
  if (
    !PersonalModelBaseUrl.safeParse(candidate).success ||
    !/^https:\/\/[^/]/i.test(candidate) ||
    /[\\?#\s\p{Cc}]/u.test(candidate) ||
    /^https:\/\/[^/]*@/i.test(candidate)
  )
    return;
  try {
    return new URL(candidate).href
      .replace(/\/+$/u, "")
      .replace(/(?:\/chat\/completions)+$/u, "");
  } catch {
    return;
  }
}
const newDraft = (defaultWanted: boolean): Draft => ({
  name: "",
  provider: "deepseek",
  model: providers.deepseek.model,
  baseUrl: "",
  enabled: true,
  apiKey: "",
  hasApiKey: false,
  removeApiKey: false,
  defaultWanted,
});
const editDraft = (config: Configuration, defaultWanted = config.isDefault): Draft => ({
  ...config,
  apiKey: "",
  removeApiKey: false,
  defaultWanted,
});

export function ModelSettings({
  open,
  onClose,
  embedded = false,
}: {
  open: boolean;
  onClose: () => void;
  embedded?: boolean;
}) {
  const actorId = useResearchStore((s) => s.actor?.member.id);
  const actorGeneration = useResearchStore((s) => s.generation);
  const scope = `${open}:${actorGeneration}:${actorId}`;
  const latestScope = useRef(scope);
  latestScope.current = scope;
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  // A close/reopen of the same actor must invalidate work from the old modal.
  // Comparing a boolean open flag alone would let that response clear a new Key.
  const epoch = useRef(0);
  const confirmation = useRef<ReturnType<typeof Modal.confirm>>();
  const activeProbe = useRef<AbortController>();
  useLayoutEffect(() => {
    epoch.current++;
    confirmation.current?.destroy();
    return () => {
      epoch.current++;
      confirmation.current?.destroy();
      activeProbe.current?.abort();
      activeProbe.current = undefined;
    };
  }, [scope]);
  const captureCurrent = () => {
    const requestEpoch = epoch.current;
    return () =>
      mounted.current &&
      open &&
      epoch.current === requestEpoch &&
      latestScope.current === scope &&
      useResearchStore.getState().generation === actorGeneration &&
      useResearchStore.getState().actor?.member.id === actorId;
  };
  const close = () => {
    epoch.current++;
    confirmation.current?.destroy();
    setDraft(undefined);
    setFailure("");
    setNotice("");
    clearChecks();
    onClose();
  };
  const read = useResearchRead(
    (signal) => researchApi("personalModels", { signal }),
    `personal-models:${actorId}`,
    open && !!actorId,
  );
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState<Draft>();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");
  const [notice, setNotice] = useState("");
  const [replacingKey, setReplacingKey] = useState(false);
  const [checking, setChecking] = useState<ModelProbeCheck>();
  const [checks, setChecks] = useState<Partial<ModelProbeResult>>({});
  const [checkFailure, setCheckFailure] = useState("");
  const clearChecks = useCallback(() => {
    activeProbe.current?.abort();
    activeProbe.current = undefined;
    setChecking(undefined);
    setChecks({});
    setCheckFailure("");
  }, []);
  const configs = read.data?.data.configurations || [];
  const editorVisible = !!read.data && (embedded || editing || configs.length === 0);
  const customSupported = !!read.data && supportsCustomPersonalModels();
  const selected = configs.find((c) => c.id === draft?.id);
  const sameEndpoint =
    !!selected &&
    !!draft &&
    draft.provider === selected.provider &&
    (draft.provider !== "custom" || enteredBaseUrl(draft.baseUrl) === selected.baseUrl);
  const hasSavedKey = !!draft?.hasApiKey && sameEndpoint;
  const controlsBusy = busy || !!checking;
  useEffect(() => {
    setEditing(false);
    setDraft(undefined);
    setBusy(false);
    setFailure("");
    setNotice("");
    setReplacingKey(false);
    clearChecks();
  }, [scope, clearChecks]);
  useEffect(() => {
    if (!open || !editorVisible || !read.data || draft) return;
    const settings = read.data.data;
    const config =
      settings.configurations.find((c) => c.isDefault) || settings.configurations[0];
    setDraft(config ? editDraft(config) : newDraft(true));
  }, [open, editorVisible, read.data, draft]);
  const select = (next: Draft) => {
    setDraft(next);
    setFailure("");
    setNotice("");
    setReplacingKey(false);
    clearChecks();
  };
  const patch = (next: Partial<Draft>) => {
    setDraft((current) => (current ? { ...current, ...next } : current));
    setNotice("");
    setFailure("");
    if (
      "baseUrl" in next ||
      "provider" in next ||
      "apiKey" in next ||
      "removeApiKey" in next
    ) {
      clearChecks();
    } else if ("model" in next) {
      setChecks(({ models, modelIds }) => ({ models, modelIds }));
      setCheckFailure("");
    }
  };

  const probe = async (check: ModelProbeCheck) => {
    const isCurrent = captureCurrent();
    if (
      !draft ||
      !customSupported ||
      controlsBusy ||
      activeProbe.current ||
      !isCurrent()
    )
      return;
    const body: RequestFor<"probePersonalModel">["body"] = {
      check,
      provider: draft.provider,
      ...(draft.provider === "custom" ? { baseUrl: draft.baseUrl.trim() } : {}),
      ...(check !== "models" && draft.model.trim()
        ? { model: draft.model.trim() }
        : {}),
      ...(draft.apiKey
        ? { apiKey: draft.apiKey }
        : hasSavedKey && draft.id && !draft.removeApiKey
        ? { configurationId: draft.id, expectedVersion: draft.version }
        : {}),
    };
    setCheckFailure("");
    if (draft.provider === "custom" && !enteredBaseUrl(draft.baseUrl)) {
      setCheckFailure("请填写公开的 HTTPS 接口地址，例如 https://api.example.com/v1。");
      return;
    }
    if (check !== "models" && !body.model) {
      setCheckFailure("请先填写模型 ID，或从服务返回的模型列表中选择。");
      return;
    }
    if (
      (!body.apiKey && !body.configurationId) ||
      (body.apiKey && !validKey(body.apiKey))
    ) {
      setCheckFailure("请填写此接口地址对应的完整 API Key。");
      return;
    }
    if (!PersonalModelProbeInput.safeParse(body).success) {
      setCheckFailure("请核对服务商提供的模型 ID。");
      return;
    }
    const controller = new AbortController();
    activeProbe.current = controller;
    setChecking(check);
    const currentProbe = () => isCurrent() && activeProbe.current === controller;
    try {
      const result = (
        await researchApi("probePersonalModel", {
          body,
          signal: controller.signal,
          idempotencyKey: crypto.randomUUID(),
        })
      ).data;
      if (!currentProbe()) return;
      setChecks((previous) => ({
        ...previous,
        ...(check === "models"
          ? { models: result.models, modelIds: result.modelIds }
          : { connection: result.connection }),
        ...(check === "capabilities"
          ? { capabilities: result.capabilities, persisted: result.persisted }
          : {}),
      }));
      if (result.persisted) await read.refresh();
    } catch (error) {
      if (currentProbe())
        setCheckFailure(
          error instanceof ResearchApiError && error.status === 404
            ? "检测入口暂不可用，请刷新模型设置或联系管理员更新服务。"
            : error instanceof Error
            ? error.message
            : "检测未完成，请重试。",
        );
    } finally {
      if (currentProbe()) {
        activeProbe.current = undefined;
        setChecking(undefined);
      }
    }
  };

  const save = async () => {
    const isCurrent = captureCurrent();
    if (!draft || controlsBusy || !isCurrent()) return;
    const submitted = draft;
    const body: RequestFor<"createPersonalModel">["body"] = {
      name: submitted.name.trim(),
      provider: submitted.provider,
      model: submitted.model.trim(),
      enabled: submitted.enabled,
      ...(submitted.provider === "custom" ? { baseUrl: submitted.baseUrl.trim() } : {}),
      ...(submitted.apiKey ? { apiKey: submitted.apiKey } : {}),
      ...(submitted.removeApiKey ? { removeApiKey: true } : {}),
    };
    if (body.apiKey && !validKey(body.apiKey)) {
      setFailure("请输入完整的新 API Key（8–512 个字符），不能提交脱敏预览或空白。");
      return;
    }
    const validated = PersonalModelInput.safeParse(body);
    if (!validated.success) {
      setFailure(
        !body.name
          ? "请填写配置名称。"
          : submitted.provider === "custom" && !enteredBaseUrl(submitted.baseUrl)
          ? "请填写公开的 HTTPS 接口地址，例如 https://api.example.com/v1。"
          : submitted.provider === "custom"
          ? "请填写服务商提供的有效模型 ID。"
          : "请填写有效模型名称；豆包请使用你的模型接入点 ID。DeepSeek 请选择列表中的模型。",
      );
      return;
    }
    if (submitted.provider === "custom" && !enteredBaseUrl(submitted.baseUrl)) {
      setFailure("请填写公开的 HTTPS 接口地址，例如 https://api.example.com/v1。");
      return;
    }
    if (
      submitted.hasApiKey &&
      !sameEndpoint &&
      !submitted.apiKey &&
      !submitted.removeApiKey
    ) {
      setFailure(
        "接口地址已变更，请填写新地址对应的 API Key，或移除已保存的密钥并停用。",
      );
      return;
    }
    if (
      submitted.defaultWanted &&
      (!submitted.enabled ||
        submitted.removeApiKey ||
        !(submitted.apiKey || hasSavedKey))
    ) {
      setFailure("默认模型需要启用并保存 API Key。");
      return;
    }
    setEditing(true);
    setBusy(true);
    setFailure("");
    setNotice("");
    let saved: Configuration | undefined;
    try {
      saved = submitted.id
        ? (
            await researchApi("updatePersonalModel", {
              params: { id: submitted.id },
              body: { ...body, expectedVersion: submitted.version! },
            })
          ).data
        : (await researchApi("createPersonalModel", { body })).data;
      if (!isCurrent()) return;
      setDraft(editDraft(saved, submitted.defaultWanted));
      setReplacingKey(false);
      clearChecks();
      const settings = (await researchApi("personalModels")).data;
      if (!isCurrent()) return;
      if (
        (submitted.defaultWanted && settings.defaultConfigurationId !== saved.id) ||
        (!submitted.defaultWanted && settings.defaultConfigurationId === saved.id)
      ) {
        await researchApi("defaultPersonalModel", {
          body: {
            expectedVersion: settings.version,
            configurationId: submitted.defaultWanted ? saved.id : null,
          },
        });
        if (!isCurrent()) return;
      }
      await read.refresh();
      if (isCurrent()) setNotice("配置已保存。");
    } catch (error) {
      if (isCurrent()) {
        setFailure(
          (saved ? "配置已保存，但默认模型状态未完成更新。" : "") +
            (error instanceof Error ? error.message : "保存失败，请重试。"),
        );
        await read.refresh();
      }
    } finally {
      if (isCurrent()) setBusy(false);
    }
  };
  const remove = () => {
    if (!draft?.id || controlsBusy) return;
    const isCurrent = captureCurrent();
    const id = draft.id,
      version = draft.version!;
    confirmation.current = Modal.confirm({
      title: "删除这个模型配置？",
      content:
        "已保存的密钥也会移除。如果它是默认模型，需要明确选择另一配置后才能继续聊天。",
      okText: "删除配置",
      cancelText: "取消",
      okButtonProps: { danger: true },
      onOk: async () => {
        if (!isCurrent()) return;
        setBusy(true);
        setFailure("");
        try {
          const result = await researchApi("deletePersonalModel", {
            params: { id },
            body: { expectedVersion: version },
          });
          if (!isCurrent()) return;
          const first =
            result.data.configurations.find((c) => c.isDefault) ||
            result.data.configurations[0];
          setDraft(first ? editDraft(first) : newDraft(true));
          clearChecks();
          setNotice("配置已删除。");
          await read.refresh();
        } catch (error) {
          if (isCurrent())
            setFailure(error instanceof Error ? error.message : "删除失败。");
          throw error;
        } finally {
          if (isCurrent()) setBusy(false);
        }
      },
    });
  };
  const defaultConfig = configs.find(
    (c) => c.id === read.data?.data.defaultConfigurationId,
  );
  const keyPreview = useResearchRead(
    (signal) =>
      researchApi("personalModelKeyPreview", { params: { id: selected!.id }, signal }),
    `model-key-preview:${selected?.id}:${selected?.version}`,
    open && !!actorId && hasSavedKey,
  );
  const preview = keyPreview.data?.data;
  const checkingPreview = keyPreview.loading || selected?.version !== draft?.version;
  const maskedKey =
    preview &&
    selected &&
    preview.configurationId === selected.id &&
    preview.version === selected.version &&
    preview.version === draft?.version
      ? preview.apiKeyPreview
      : null;
  const cancelEdit = () => {
    if (!configs.length) return close();
    confirmation.current?.destroy();
    if (embedded) return select(editDraft(selected || defaultConfig || configs[0]));
    setEditing(false);
    setDraft(undefined);
    setReplacingKey(false);
    setFailure("");
    setNotice("");
    clearChecks();
  };
  const savedCapabilities =
    hasSavedKey &&
    draft?.version === selected?.version &&
    draft?.model.trim() === selected?.model &&
    !draft?.apiKey &&
    !draft?.removeApiKey
      ? selected?.capabilities
      : undefined;
  const editor = editorVisible && (
    <>
      <div className="model-settings-layout">
        <aside className="model-settings-list" aria-label="我的模型">
          <h3>我的模型</h3>
          <div className="model-config-rows">
            {configs.map((config) => (
              <button
                key={config.id}
                className="model-config-row"
                aria-pressed={draft?.id === config.id}
                disabled={controlsBusy}
                onClick={() => select(editDraft(config))}
              >
                <ApiOutlined style={{ fontSize: 22 }} rev={undefined} />
                <span>
                  {config.name}
                  <small>
                    {providers[config.provider].name}
                    {" · "}
                    {modelLabel(config.provider, config.model)}
                    {config.isDefault ? " · 默认" : !config.enabled ? " · 已停用" : ""}
                  </small>
                </span>
              </button>
            ))}
          </div>
          <Button
            className="model-add"
            icon={<PlusOutlined rev={undefined} />}
            disabled={controlsBusy || configs.length >= 20 || !read.data}
            onClick={() => select(newDraft(configs.length === 0))}
          >
            添加模型
          </Button>
        </aside>
        <section className="model-settings-form">
          {!draft ? (
            <Spin />
          ) : (
            <>
              <h2>{providers[draft.provider].name}</h2>
              <div className="model-form-fields">
                <label>
                  模型服务
                  <Select
                    aria-label="模型服务"
                    value={draft.provider}
                    disabled={controlsBusy || !!draft.id}
                    onChange={(provider: Provider) =>
                      patch({
                        provider,
                        model: providers[provider].model,
                        baseUrl: "",
                        apiKey: "",
                      })
                    }
                    options={Object.entries(providers).map(([value, provider]) => ({
                      value,
                      label: provider.name,
                      disabled: value === "custom" && !customSupported,
                    }))}
                  />
                  {draft.id && (
                    <small className="model-key-help">
                      使用另一个服务商时，请添加配置并填写其 API Key。
                    </small>
                  )}
                  {!customSupported && !draft.id && (
                    <small className="model-key-help">
                      当前后台版本暂不支持自定义接口和模型检测。
                    </small>
                  )}
                </label>
                {draft.provider === "custom" && (
                  <label>
                    HTTPS 接口地址
                    <Input
                      aria-label="HTTPS 接口地址"
                      value={draft.baseUrl}
                      placeholder="https://api.example.com/v1"
                      maxLength={512}
                      disabled={controlsBusy}
                      autoComplete="off"
                      spellCheck={false}
                      onChange={(event) => {
                        patch({ baseUrl: event.target.value, apiKey: "" });
                        setReplacingKey(false);
                      }}
                    />
                    <small className="model-key-help">
                      使用服务商提供的 OpenAI
                      兼容基础地址。启用为默认模型后，请求会发往此服务。
                    </small>
                  </label>
                )}
                <div className="model-form-two">
                  <label>
                    配置名称
                    <Input
                      aria-label="配置名称"
                      value={draft.name}
                      placeholder="例如：科研日常"
                      maxLength={200}
                      disabled={controlsBusy}
                      onChange={(event) => patch({ name: event.target.value })}
                    />
                  </label>
                  <label>
                    {draft.provider === "custom" ? "模型 ID" : "模型"}
                    {draft.provider === "deepseek" ? (
                      <Select
                        aria-label="模型"
                        value={draft.model}
                        disabled={controlsBusy}
                        onChange={(model) => patch({ model })}
                        options={personalModelProviderPresets.deepseek.models.map(
                          (value) => ({
                            value,
                            label: modelLabel("deepseek", value),
                          }),
                        )}
                      />
                    ) : (
                      <AutoComplete
                        aria-label={draft.provider === "custom" ? "模型 ID" : "模型"}
                        value={draft.model}
                        options={(checks.modelIds ?? []).map((id) => ({ value: id }))}
                        filterOption={(query, option) =>
                          !!option?.value.toLowerCase().includes(query.toLowerCase())
                        }
                        placeholder={
                          draft.provider === "qwen"
                            ? "例如：qwen-plus"
                            : draft.provider === "custom"
                            ? "例如：vendor/model-name"
                            : "请输入 ep- 开头的模型接入点 ID"
                        }
                        disabled={controlsBusy}
                        allowClear
                        onChange={(model) => patch({ model: (model ?? "").slice(0, 128) })}
                      />
                    )}
                  </label>
                </div>
                {draft.provider !== "custom" && (
                  <SettingsDisclosure
                    className="model-api-details"
                    label="查看接口地址"
                  >
                    <Input
                      aria-label="接口地址"
                      value={
                        selected?.provider === draft.provider
                          ? selected.baseUrl
                          : personalModelProviderPresets[draft.provider].baseUrl
                      }
                      readOnly
                      title="官方服务的固定接口地址"
                    />
                  </SettingsDisclosure>
                )}
                <div>
                  <label>
                    API Key
                    <div className="model-key-line">
                      {hasSavedKey && !replacingKey ? (
                        <>
                          <Input
                            aria-label="已保存的 API Key"
                            readOnly
                            value={
                              draft.removeApiKey
                                ? "待移除，尚未保存"
                                : maskedKey ||
                                  (checkingPreview
                                    ? "正在读取密钥预览…"
                                    : "已保存，首尾预览暂不可用")
                            }
                          />
                          <Button
                            disabled={controlsBusy || draft.removeApiKey}
                            onClick={() => setReplacingKey(true)}
                          >
                            更换
                          </Button>
                        </>
                      ) : (
                        <Input.Password
                          aria-label="模型 API Key"
                          value={draft.apiKey}
                          disabled={controlsBusy || draft.removeApiKey}
                          placeholder={
                            hasSavedKey ? "输入完整的新 API Key" : "输入你的 API Key"
                          }
                          autoComplete="off"
                          onChange={(event) =>
                            patch({
                              apiKey: event.target.value,
                              removeApiKey: false,
                            })
                          }
                        />
                      )}
                      {replacingKey && (
                        <Button
                          disabled={controlsBusy}
                          onClick={() => {
                            patch({ apiKey: "" });
                            setReplacingKey(false);
                          }}
                        >
                          取消更换
                        </Button>
                      )}
                      {hasSavedKey && !draft.removeApiKey && (
                        <span className="model-key-status">
                          <CheckCircleOutlined rev={undefined} />{" "}
                          {draft.apiKey ? "新 Key 待保存" : "已保存"}
                        </span>
                      )}
                    </div>
                  </label>
                  <p className="model-key-help">
                    {draft.hasApiKey && !hasSavedKey
                      ? "接口地址已变更，请填写此地址对应的 API Key。"
                      : hasSavedKey
                      ? replacingKey
                        ? "填写完整的新 Key 后保存；留空会保留原密钥。"
                        : checkingPreview
                        ? "正在核对已保存密钥的首尾预览，原密钥已保留。"
                        : maskedKey
                        ? "仅显示已保存密钥的首尾，中间已隐藏。"
                        : "原密钥已保留，当前服务暂未提供首尾预览。"
                      : "密钥仅用于你自己的模型请求，不向联系人展示。"}
                  </p>
                  {draft.hasApiKey && (
                    <Checkbox
                      checked={draft.removeApiKey}
                      disabled={controlsBusy}
                      onChange={(event) =>
                        patch({
                          removeApiKey: event.target.checked,
                          ...(event.target.checked
                            ? { enabled: false, defaultWanted: false, apiKey: "" }
                            : {}),
                        })
                      }
                    >
                      移除已保存的密钥并停用
                    </Checkbox>
                  )}
                </div>
                {customSupported && (
                  <ModelChecks
                    result={checks}
                    savedCapabilities={savedCapabilities}
                    checking={checking}
                    disabled={controlsBusy || !read.data?.data.platformEnabled}
                    error={checkFailure}
                    fixedModels={draft.provider === "deepseek"}
                    onCheck={(check) => void probe(check)}
                  />
                )}
              </div>
              <div className="model-default">
                <label className="model-toggle-label">
                  <Switch
                    aria-label="默认用于日常 Agent 聊天"
                    checked={draft.defaultWanted}
                    disabled={controlsBusy || !draft.enabled || draft.removeApiKey}
                    onChange={(defaultWanted) => patch({ defaultWanted })}
                  />
                  用于日常 Agent 聊天
                </label>
                <Checkbox
                  className="mt-3"
                  checked={draft.enabled}
                  disabled={controlsBusy || draft.removeApiKey}
                  onChange={(event) =>
                    patch({
                      enabled: event.target.checked,
                      ...(!event.target.checked ? { defaultWanted: false } : {}),
                    })
                  }
                >
                  启用此配置
                </Checkbox>
              </div>
              <p className="model-privacy">仅你可以管理这些配置。</p>
            </>
          )}
          {read.data?.data.source === "legacy_lab" && (
            <p className="model-privacy">当前沿用原团队模型；个人配置仅由你管理。</p>
          )}
          {read.data && !read.data.data.platformEnabled && (
            <Alert
              className="model-error"
              type="warning"
              message="平台模型服务当前未启用。配置可以保存，聊天暂不可用。"
            />
          )}
          {failure && (
            <Alert className="model-error" type="error" showIcon message={failure} />
          )}
          {notice && (
            <p role="status" className="model-privacy">
              {notice}
            </p>
          )}
        </section>
      </div>
      <div className="model-settings-footer">
        <Button
          type="text"
          danger
          icon={<DeleteOutlined rev={undefined} />}
          disabled={!draft?.id || controlsBusy}
          onClick={remove}
        >
          删除配置
        </Button>
        <div className="model-footer-actions">
          <Button disabled={busy} onClick={cancelEdit}>
            取消
          </Button>
          <Button
            type="primary"
            loading={busy}
            disabled={!draft || !read.data || !!checking}
            onClick={() => void save()}
          >
            保存
          </Button>
        </div>
      </div>
    </>
  );
  const content = (
    <>
      {!read.data && !read.error && <Spin className="model-settings-reading" />}
      {read.error && (
        <Alert
          className="model-error"
          type="error"
          message={read.error}
          action={<Button onClick={read.refresh}>重试</Button>}
        />
      )}
      {read.data && (
        <section className="model-saved-summary" aria-label="当前默认模型">
          <span>当前默认模型</span>
          <div>
            <strong>
              {defaultConfig
                ? modelLabel(defaultConfig.provider, defaultConfig.model)
                : read.data.data.source === "legacy_lab"
                ? "沿用课题组模型"
                : "尚未选择默认模型"}
            </strong>
            {defaultConfig && <small>{providers[defaultConfig.provider].name}</small>}
          </div>
          {defaultConfig && (
            <small>
              {!read.data.data.platformEnabled
                ? "平台模型服务未启用"
                : !defaultConfig.enabled
                ? "配置已停用"
                : !defaultConfig.hasApiKey
                ? "尚未保存 API Key"
                : "已启用"}
            </small>
          )}
          {!editorVisible && <Button onClick={() => setEditing(true)}>编辑模型</Button>}
        </section>
      )}
      {editor}
    </>
  );
  if (embedded)
    return (
      <section
        className="model-settings-modal model-settings-page"
        aria-label="模型设置"
      >
        <header className="my-section-heading">
          <h2>模型设置</h2>
          <p>为你的 Agent 选择使用的模型。</p>
        </header>
        {content}
      </section>
    );
  return (
    <Modal
      open={open}
      onCancel={close}
      footer={null}
      width={800}
      centered
      className="model-settings-modal"
      title={
        <>
          <h1>模型设置</h1>
          <p>为你的 Agent 选择使用的模型。</p>
        </>
      }
      destroyOnClose
    >
      {content}
    </Modal>
  );
}

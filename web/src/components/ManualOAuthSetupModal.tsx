// The setup shown before installing a connector whose OAuth client only the user can register: the vendor's
// page, its note, the client ID, and the client secret when the vendor needs one. The credentials travel only
// inside the saved server, where the existing OAuth path keeps the secret sensitive.
import { useState } from "react";
import { ExternalLink, Lock } from "lucide-react";
import { Modal, Pill, Spinner } from "./ui";
import type { McpServerInput } from "../lib/mcp";
import { connectorToMcpInput, type CatalogHttpConnector } from "../lib/catalog";
import { useT } from "../i18n";

const errorText = (error: unknown, fallback: string) =>
  error instanceof Error && error.message ? error.message : fallback;

export function ManualOAuthSetupModal({
  connector,
  busy = false,
  onClose,
  onConfirm,
}: {
  connector: CatalogHttpConnector;
  busy?: boolean;
  onClose: () => void;
  onConfirm: (input: McpServerInput) => Promise<void> | void;
}) {
  const t = useT();
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const [error, setError] = useState("");

  const secretRequired = connector.auth.clientSecretRequired === true;
  const canConfirm = Boolean(connector.auth.setupUrl) && clientId.trim().length > 0 && (!secretRequired || clientSecret.trim().length > 0) && !busy;

  const submit = async () => {
    setError("");
    if (!clientId.trim()) {
      setError(t("connectors.oauth.clientIdRequired"));
      return;
    }
    if (secretRequired && !clientSecret.trim()) {
      setError(t("connectors.oauth.clientSecretRequired"));
      return;
    }
    try {
      await onConfirm(
        connectorToMcpInput(connector, {
          oauth: { clientId: clientId.trim(), clientSecret: clientSecret.trim() },
        }),
      );
    } catch (err) {
      setError(errorText(err, `Couldn't install ${connector.name}`));
    }
  };

  return (
    <Modal
      onClose={() => {
        if (!busy) onClose();
      }}
      title={t("connectors.oauth.title", { name: connector.name })}
      className="manual-oauth-modal w-[min(480px,94vw)]"
    >
      <form
        className="dialog-body flex flex-col gap-4 p-4 sm:p-5"
        onSubmit={(e) => {
          e.preventDefault();
          if (canConfirm) void submit();
        }}
      >
        <div role="note" className="flex flex-col gap-2 rounded-2xl border border-line bg-card p-3.5 text-[12.5px] leading-5">
          <p className="text-fg">{t("connectors.oauth.body")}</p>
          {connector.auth.note && <p className="text-muted">{connector.auth.note}</p>}
          {!connector.auth.setupUrl && (
            <p role="alert" className="text-danger">{t("connectors.oauth.missingSetup")}</p>
          )}
          {connector.auth.setupUrl && (
            <a
              href={connector.auth.setupUrl}
              target="_blank"
              rel="noreferrer noopener"
              className="inline-flex w-fit items-center gap-1.5 font-medium text-fg underline decoration-line-strong underline-offset-2"
            >
              {t("connectors.oauth.openSetup", { vendor: connector.vendor })}
              <ExternalLink size={12} aria-hidden="true" />
            </a>
          )}
        </div>

        <label className="flex flex-col gap-1.5 text-[12.5px] font-medium text-fg">
          {t("connectors.oauth.clientId")}
          <input
            type="text"
            value={clientId}
            disabled={busy}
            autoComplete="off"
            spellCheck={false}
            aria-label={t("connectors.oauth.clientId")}
            onChange={(e) => setClientId(e.target.value)}
            className="h-9 rounded-lg border border-line bg-elevated px-2.5 font-mono text-[12.5px] text-fg outline-none placeholder:text-faint focus:border-line-strong"
          />
        </label>

        <label className="flex flex-col gap-1.5 text-[12.5px] font-medium text-fg">
          <span className="flex flex-wrap items-center gap-1.5">
            {t("connectors.oauth.clientSecret")}
            <span className="inline-flex items-center gap-1 rounded-full bg-pill-soft px-2 py-px text-[10.5px] font-normal text-muted">
              {secretRequired ? (
                <>
                  <Lock size={10} aria-hidden="true" />
                  {t("connectors.oauth.required")}
                </>
              ) : (
                t("connectors.oauth.optional")
              )}
            </span>
          </span>
          <input
            type="password"
            value={clientSecret}
            disabled={busy}
            autoComplete="off"
            spellCheck={false}
            aria-label={t("connectors.oauth.clientSecret")}
            onChange={(e) => setClientSecret(e.target.value)}
            className="h-9 rounded-lg border border-line bg-elevated px-2.5 font-mono text-[12.5px] text-fg outline-none placeholder:text-faint focus:border-line-strong"
          />
          <span className="text-[12px] font-normal text-muted">{t("connectors.oauth.secretHint")}</span>
        </label>

        {error && (
          <p role="alert" className="rounded-xl border border-line px-3 py-2 text-[12.5px] text-danger">
            {error}
          </p>
        )}

        <div className="flex items-center justify-end gap-2 border-t border-line pt-3">
          <Pill variant="soft" disabled={busy} onClick={onClose}>
            {t("common.cancel")}
          </Pill>
          <Pill
            type="submit"
            disabled={!canConfirm}
            aria-label={`${t("connectors.oauth.submit")} ${connector.name}`}
          >
            {busy && <Spinner size={12} />}
            {t("connectors.oauth.submit")}
          </Pill>
        </div>
      </form>
    </Modal>
  );
}

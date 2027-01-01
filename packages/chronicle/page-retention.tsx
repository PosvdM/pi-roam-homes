import { Button } from "@earendil-works/elanor-react";
import { ErrorLine, RowNote, useAction, useMessages } from "@earendil-works/pi-roam/v1/web";
import { useEffect, useRef, useState } from "react";
import { InlineConfirm } from "../core/settings-ui.tsx";
import styles from "./page.module.css";
import type { RetentionInfo } from "./page-kind.ts";
import { type Curate, isConfirmed, keptOf, words } from "./page-shared.tsx";

type Kind = "keep" | "remove";
/** 确认时所见的状态。`revision` 改变后确认失效。 */
type Asked = { readonly kind: Kind; readonly revision: string };
type Notice = { readonly kind: "kept" | "stale" | "expired" } | { readonly kind: "failed"; readonly error: string };

type RetentionProps = {
	readonly device: string;
	readonly session: string;
	readonly title: string;
	readonly info: RetentionInfo | undefined;
	readonly curate: Curate | undefined;
	/** 操作后更新页面。`all` 为重新读取全部内容，否则保持阅读位置。 */
	readonly reload: (all: boolean) => Promise<void>;
	/** 档案已不存在，`removed` 表示由本次操作删除。离开页面后也会调用，以清除已缓存的内容。 */
	readonly onGone: (removed: boolean) => void;
};

/** 收录状态与操作。只有本机来源、状态明确且不在等待移除的会话可以操作，其他会话只显示状态。 */
export function Retention({ device, session, title, info, curate, reload, onGone }: RetentionProps) {
	const { t } = useMessages(words);
	const { run, pending } = useAction(curate);
	const [asked, setAsked] = useState<Asked>();
	const [notice, setNotice] = useState<Notice>();
	const [settling, setSettling] = useState(false);
	const alive = useRef(true);
	useEffect(() => {
		alive.current = true;
		return () => {
			alive.current = false;
		};
	}, []);
	const phase = info?.phase ?? "unknown";
	const blocked = phase === "unknown" || phase === "removing";
	const usable = curate !== undefined && info?.local === true && !blocked && info.revision !== "";
	const busy = pending || settling;
	// 操作期间的变化由服务端核对，不撤销确认。
	const expired = asked !== undefined && !busy && (!usable || info.revision !== asked.revision);
	useEffect(() => {
		if (!expired) return;
		setAsked(undefined);
		setNotice({ kind: "expired" });
	}, [expired]);

	const ask = (kind: Kind) => {
		if (!usable) return;
		setNotice(undefined);
		setAsked({ kind, revision: info.revision });
	};
	const confirm = async ({ kind, revision }: Asked) => {
		if (curate === undefined) return;
		const answer = await run((ctx) => curate[kind]({ device, session, revision }, ctx));
		if (answer.kind === "busy") return;
		const status = answer.kind === "done" ? answer.value.status : undefined;
		if (status === "removed") return onGone(true);
		if (status === "missing") onGone(false);
		if (!alive.current) return;
		setAsked(undefined);
		setNotice(
			answer.kind === "failed"
				? { kind: "failed", error: answer.error }
				: status === "kept" || status === "stale"
					? { kind: status }
					: undefined,
		);
		setSettling(true);
		// 失败时请求可能已生效，同样重新读取实际状态。
		await reload(status === "stale" || status === "missing");
		if (alive.current) setSettling(false);
	};

	const source = t("confirmSource", device, session);
	return (
		<>
			<div className={styles.retention} data-chronicle-retention={phase} data-local={String(info?.local === true)}>
				<span className={styles.state}>{useStateText(device, info)}</span>
				{usable ? (
					<div className={styles.actions}>
						{phase === "permanent" ? null : (
							<Button
								data-chronicle-keep=""
								density="compact"
								disabled={busy}
								focusableWhenDisabled
								hierarchy="tertiary"
								onClick={() => ask("keep")}
							>
								{t("keep")}
							</Button>
						)}
						<Button
							data-chronicle-delete=""
							density="compact"
							disabled={busy}
							focusableWhenDisabled
							hierarchy="tertiary"
							semantic="negative"
							onClick={() => ask("remove")}
						>
							{t("remove")}
						</Button>
					</div>
				) : null}
			</div>
			{asked === undefined || expired ? null : (
				<div className={styles.confirm} data-chronicle-curate-confirm={asked.kind}>
					<InlineConfirm
						key={asked.kind}
						danger={asked.kind === "remove"}
						title={t(asked.kind === "keep" ? "keepTitle" : "removeTitle", title)}
						text={(asked.kind === "keep"
							? [source, t("keepText"), t("keepBackup")]
							: [source, t("removeText"), t("removeCopies"), t("removeFinal")]
						).map((text) => (
							<span className={styles.line} key={text}>
								{text}
							</span>
						))}
						confirmLabel={t(asked.kind === "keep" ? "keep" : "remove")}
						cancelLabel={t("cancel")}
						disabled={busy}
						onConfirm={() => void confirm(asked)}
						onCancel={() => setAsked(undefined)}
					/>
				</div>
			)}
			{notice === undefined ? null : (
				<div className={styles.failure} data-chronicle-curate-notice={notice.kind}>
					{notice.kind === "kept" ? (
						<output>
							<RowNote>{t("kept")}</RowNote>
						</output>
					) : (
						<ErrorLine text={notice.kind === "failed" ? notice.error : t(notice.kind)} />
					)}
				</div>
			)}
		</>
	);
}

/** 浏览器定时器可设置的最长时间。 */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** 是否已过预计时间。页面停留期间到时也会更新，过后不再计时。 */
function usePast(due: number | undefined): boolean {
	const [now, setNow] = useState(Date.now);
	const past = due !== undefined && now >= due;
	useEffect(() => {
		if (due === undefined || past) return;
		const timer = setTimeout(() => setNow(Date.now()), Math.min(Math.max(due - Date.now(), 0), MAX_TIMER_MS));
		return () => clearTimeout(timer);
	}, [due, now, past]);
	return past;
}

function useStateText(device: string, info: RetentionInfo | undefined): string {
	const { t } = useMessages(words);
	const past = usePast(info?.due);
	if (info === undefined) return t("unconfirmed");
	if (!info.local) return t("joined", t(keptOf(info)), t("atSource", device));
	if (info.phase === "removing") return t("joined", t("removing"), t("removal"));
	// 到预计时间后还须核实最后活动，原会话已归档或无权读取时会一直等待。
	if (info.phase === "unresolved" || (info.phase === "active" && past)) return t("joined", t("notKept"), t("unverified"));
	if (info.phase === "active") return info.due === undefined ? t("notKept") : t("joined", t("notKept"), t("due", info.due));
	if (info.phase === "unknown") return t("unconfirmed");
	if (info.sync === "pending") return t("joined", t("permanent"), t("syncPending"));
	if (info.sync === "local" || info.transport === "folder" || info.transport === "github")
		return t("joined", t("permanent"), t("syncLocal"));
	return t("joined", t("permanent"), t(isConfirmed(info) ? "syncConfirmed" : "syncUnknown"));
}

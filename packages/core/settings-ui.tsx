import { IconButton, Stack } from "@earendil-works/elanor-react";
import {
	ActionRow,
	ChoiceRow,
	ExpandLessIcon,
	ExpandMoreIcon,
	RefreshIcon,
	RowList,
	RowNote,
	WarningIcon,
} from "@earendil-works/pi-roam/v1/web";
import { type ReactNode, useCallback, useEffect, useId, useState } from "react";
import styles from "./settings-ui.module.css";

/** 页面隐藏时暂停轮询。恢复可见时立即检查，读写尚未结束时跳过本轮。 */
export function useSyncPolling(
	pollInterval: number | undefined,
	inFlight: { readonly current: number },
	refresh: () => Promise<void>,
) {
	useEffect(() => {
		if (pollInterval === undefined) return;
		let cancelled = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const visible = () => typeof document === "undefined" || document.visibilityState === "visible";
		const clear = () => {
			if (timer !== undefined) {
				clearTimeout(timer);
				timer = undefined;
			}
		};
		const schedule = () => {
			clear();
			if (cancelled || !visible()) return;
			timer = setTimeout(() => {
				timer = undefined;
				if (cancelled || !visible()) return;
				void poll();
			}, pollInterval);
		};
		const poll = async () => {
			if (inFlight.current === 0) await refresh();
			schedule();
		};
		const onVisibility = () => {
			if (!visible()) return clear();
			clear();
			void poll();
		};
		schedule();
		document.addEventListener("visibilitychange", onVisibility);
		return () => {
			cancelled = true;
			clear();
			document.removeEventListener("visibilitychange", onVisibility);
		};
	}, [pollInterval, inFlight, refresh]);
}

type SyncLineProps = {
	readonly device: string;
	readonly status: string;
	readonly when: string;
	readonly tone: "good" | "busy" | "muted" | "warning" | "error";
	readonly refreshLabel: string;
	readonly onRefresh: () => void;
	readonly disabled: boolean;
};

export function SyncLine({ device, status, when, tone, refreshLabel, onRefresh, disabled }: SyncLineProps) {
	return (
		<RowNote
			data={{ "data-homes-status": tone }}
			end={
				<IconButton
					aria-label={refreshLabel}
					className={styles.refresh}
					data-homes-refresh=""
					density="default"
					disabled={disabled}
					focusableWhenDisabled
					hierarchy="tertiary"
					onClick={onRefresh}
				>
					<RefreshIcon />
				</IconButton>
			}
		>
			<span className={styles.status}>
				<span aria-hidden="true" className={styles.dot} />
				<span className={styles.wrap}>{[device, status, when].filter(Boolean).join(" · ")}</span>
			</span>
		</RowNote>
	);
}

type FoldProps = {
	readonly id: string;
	readonly title: string;
	readonly summary?: string;
	readonly open: boolean;
	readonly onChange: (open: boolean) => void;
	readonly children: ReactNode;
};

export function Fold({ id, title, summary, open, onChange, children }: FoldProps) {
	const panel = useId();
	// 首次展开时才加载内容。收起后保留已挂载的表单，以免丢失草稿。
	const [visited, setVisited] = useState(open);
	useEffect(() => {
		if (open) setVisited(true);
	}, [open]);
	// Pi Roam 1.12 未导出 FoldRow，ChoiceRow 只接收 data-*。为原生整行按钮补上折叠语义。
	const describeButton = useCallback(
		(label: HTMLSpanElement | null) => {
			const button = label?.closest("button");
			button?.setAttribute("aria-expanded", String(open));
			button?.setAttribute("aria-controls", panel);
		},
		[open, panel],
	);
	return (
		<>
			<RowList>
				<ChoiceRow
					Icon={undefined}
					data={{ "data-homes-fold": id }}
					name={
						<span className={styles.wrap} ref={describeButton}>
							{title}
						</span>
					}
					description={summary ? <span className={styles.wrap}>{summary}</span> : undefined}
					end={open ? <ExpandLessIcon /> : <ExpandMoreIcon />}
					onChoose={() => onChange(!open)}
				/>
			</RowList>
			<div hidden={!open} id={panel}>
				{open || visited ? (
					<Stack align="stretch" gap="small">
						{children}
					</Stack>
				) : null}
			</div>
		</>
	);
}

type InlineConfirmProps = {
	readonly title: string;
	readonly text: ReactNode;
	readonly confirmLabel: string;
	readonly cancelLabel: string;
	readonly confirmFirst?: boolean;
	readonly danger?: boolean;
	readonly disabled?: boolean;
	readonly onConfirm: () => void;
	readonly onCancel: () => void;
};

export function InlineConfirm({
	title,
	text,
	confirmLabel,
	cancelLabel,
	confirmFirst = false,
	danger,
	disabled,
	onConfirm,
	onCancel,
}: InlineConfirmProps) {
	const heading = useId();
	const details = useId();
	const cancel = (
		<ActionRow
			key="cancel"
			data={{ "data-homes-cancel": "" }}
			disabled={disabled}
			label={<span className={styles.wrap}>{cancelLabel}</span>}
			onChoose={onCancel}
			plain
		/>
	);
	const accept = (
		<ActionRow
			key="accept"
			data={{ "data-homes-accept": "" }}
			danger={danger}
			disabled={disabled}
			label={<span className={styles.wrap}>{confirmLabel}</span>}
			onChoose={onConfirm}
		/>
	);
	return (
		<section aria-labelledby={heading} aria-describedby={details} data-homes-confirm="">
			<RowNote Icon={danger ? WarningIcon : undefined}>
				<strong className={styles.title} id={heading}>
					{title}
				</strong>
				<span className={styles.wrap} id={details}>
					{text}
				</span>
			</RowNote>
			<RowList>{confirmFirst ? [accept, cancel] : [cancel, accept]}</RowList>
		</section>
	);
}

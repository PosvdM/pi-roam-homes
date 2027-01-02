import { LinkIcon, useMessages } from "@earendil-works/pi-roam/v1/web";
import { Fragment, memo } from "react";
import styles from "./page.module.css";
import type { SessionSummary } from "./page-kind.ts";
import {
	buildExcerpt,
	cleanPreview,
	type DeviceIconKind,
	deviceKindOf,
	formatClock,
	parseTitleAttachment,
} from "./page-list-format.ts";
import { archiveKey, keptOf, words } from "./page-shared.tsx";

const ICON_PROPS = {
	fill: "none",
	stroke: "currentColor",
	strokeLinecap: "round",
	strokeLinejoin: "round",
	strokeWidth: 1.7,
	viewBox: "0 0 24 24",
} as const;

export function DeviceIcon({ device, className }: { readonly device: string; readonly className?: string }) {
	const kind: DeviceIconKind = deviceKindOf(device);
	return (
		<svg {...ICON_PROPS} aria-hidden="true" className={className}>
			{kind === "mac" ? (
				<>
					<rect height="13" rx="2" width="16" x="4" y="4" />
					<path d="M2 20h20" />
				</>
			) : kind === "cloud" ? (
				<path d="M7 19h11a4.5 4.5 0 0 0 0-9 6.5 6.5 0 1 0-12 1 4 4 0 0 0 1 8Z" />
			) : kind === "phone" ? (
				<>
					<rect height="20" rx="2" width="12" x="6" y="2" />
					<path d="M11 19h2" />
				</>
			) : (
				<>
					<rect height="14" rx="2" width="20" x="2" y="3" />
					<path d="M8 21h8m-4-4v4" />
				</>
			)}
		</svg>
	);
}

function PhotoIcon({ className }: { readonly className?: string }) {
	return (
		<svg {...ICON_PROPS} aria-hidden="true" className={className}>
			<rect height="16" rx="2" width="18" x="3" y="4" />
			<path d="M3 16l5-5 4 4 3-3 6 6" />
			<circle cx="15.5" cy="8.5" r="1" />
		</svg>
	);
}

function BookmarkIcon({ className }: { readonly className?: string }) {
	return (
		<svg {...ICON_PROPS} aria-hidden="true" className={className}>
			<path d="M6 21V4q0-1 1-1h10q1 0 1 1v17l-6-4Z" />
		</svg>
	);
}

function ClippedMarked({
	text,
	terms,
	clip,
	lead,
	keepStartWidth,
}: {
	readonly text: string;
	readonly terms: readonly string[];
	readonly clip: boolean;
	readonly lead: number;
	readonly keepStartWidth?: number;
}) {
	const excerpt = buildExcerpt(text, terms, { clip, lead, keepStartWidth });
	return (
		<>
			{excerpt.clippedStart && !excerpt.segments[0]?.text.startsWith("…") ? "…" : null}
			{excerpt.segments.map((segment, index) =>
				segment.hit ? (
					<mark className={styles.mark} data-chronicle-mark="" key={`${index}-hit`}>
						{segment.text}
					</mark>
				) : (
					<Fragment key={`${index}-plain`}>{segment.text}</Fragment>
				),
			)}
		</>
	);
}

export type SessionRowProps = {
	readonly row: SessionSummary;
	readonly terms: readonly string[];
	readonly showRetention: boolean;
	readonly continuedFrom: string | undefined;
	readonly onOpen: (row: SessionSummary) => void;
};

/** 编年史列表单行：桌面为左时刻、中标题与净化预览、右设备与条数的两行索引；窄屏自动切换三行。 */
export const SessionRow = memo(function SessionRow({ row, terms, showRetention, continuedFrom, onOpen }: SessionRowProps) {
	const { t } = useMessages(words);
	const searching = terms.length > 0;
	const hasTitle = Boolean(row.title);
	const rawTitle = row.title || t("untitled");
	const titleInfo = hasTitle
		? parseTitleAttachment(rawTitle, terms)
		: { hasAttachmentIcon: false, display: rawTitle, full: rawTitle };
	const previewText = cleanPreview(row.preview, terms);
	const statusKey = keptOf(row.retention);
	const statusLabel = t(statusKey);
	const titleOnlyHit = searching && row.match === undefined;
	const clock = formatClock(row.at);
	const fullTime = t("at", row.at);

	const rowClass = searching ? `${styles.result} ${styles.resultHit}` : styles.result;
	const statusClass =
		statusKey === "permanent"
			? `${styles.status} ${styles.statusKept}`
			: statusKey === "removing"
				? `${styles.status} ${styles.statusRemoving}`
				: styles.status;

	const ariaLabel = t(
		"rowLabel",
		titleInfo.full,
		row.device,
		fullTime,
		row.count,
		statusLabel,
		continuedFrom === undefined ? "" : t("continuedFrom", continuedFrom),
	);

	return (
		<button
			aria-label={ariaLabel}
			className={rowClass}
			data-chronicle-session={row.session}
			data-scroll-anchor={archiveKey(row)}
			type="button"
			onClick={() => onOpen(row)}
		>
			<time className={styles.rowTime} dateTime={new Date(row.at).toISOString()} title={fullTime}>
				{clock}
			</time>
			<span className={styles.rowHeading} title={titleInfo.full}>
				{titleInfo.hasAttachmentIcon ? <PhotoIcon className={styles.titleIcon} /> : null}
				<span className={styles.rowName}>
					<ClippedMarked clip={searching} keepStartWidth={36} lead={12} terms={terms} text={titleInfo.display} />
				</span>
			</span>
			<span className={styles.rowDevice}>
				<DeviceIcon className={styles.deviceIcon} device={row.device} />
				<span className={styles.deviceName}>{row.device}</span>
			</span>
			<span className={styles.rowPreview}>
				{!searching && continuedFrom !== undefined ? (
					<span className={styles.rowHint} data-chronicle-continued-from={continuedFrom}>
						<LinkIcon className={styles.hintIcon} />
						{t("continuedFrom", continuedFrom)}
					</span>
				) : null}
				{titleOnlyHit ? (
					<span className={styles.rowHint} data-chronicle-title-hit="">
						{t("titleMatch")}
					</span>
				) : null}
				<ClippedMarked clip={searching} keepStartWidth={44} lead={22} terms={terms} text={previewText} />
			</span>
			<span className={styles.rowFacts}>
				<span className={styles.onlyMobile}>
					<span className={styles.mobileDevice}>
						<DeviceIcon className={styles.deviceIcon} device={row.device} />
						<span>{row.device}</span>
					</span>
					<span aria-hidden="true" className={styles.sep}>
						{" · "}
					</span>
				</span>
				<span>{t("countShort", row.count)}</span>
				{showRetention ? (
					<>
						<span aria-hidden="true" className={styles.sep}>
							{" · "}
						</span>
						<span className={statusClass} data-chronicle-row-status={statusKey} title={statusLabel}>
							{statusKey === "permanent" ? <BookmarkIcon className={styles.statusIcon} /> : null}
							{statusLabel}
						</span>
					</>
				) : null}
			</span>
		</button>
	);
});

import {
	ActionRow,
	ErrorLine,
	InputRow,
	RowHeading,
	RowList,
	RowNote,
	SearchIcon,
	useAction,
	useMessages,
} from "@earendil-works/pi-roam/v1/web";
import { type ReactNode, useEffect, useState } from "react";
import { Fold } from "../core/settings-ui.tsx";
import { type FoldProps, type Message, type Query, useSessionNames, words } from "./settings-shared.tsx";
import styles from "./web.module.css";

const RESULT_LIMIT = 30;
const AROUND_RADIUS = 3;
/** 与 contract.ts 中 Query 的长度上限一致。 */
const QUERY_MAX = 256;
const DEVICE_MAX = 40;

type SearchFoldProps = FoldProps & {
	readonly query: Query;
	readonly ownDevice: string;
	/** 改变时清除结果，避免继续显示刚禁录的会话。 */
	readonly stale: string;
};

/** 关键词和结果保存在折叠区之外，收起后不渲染。 */
export function SearchFold({ query, ownDevice, stale, open, onChange }: SearchFoldProps) {
	const { t } = useMessages(words);
	const action = useAction(query);
	const [text, setText] = useState("");
	const [device, setDevice] = useState("");
	const [found, setFound] = useState<{ readonly stale: string; readonly messages: readonly Message[] }>();
	const results = found?.stale === stale ? found.messages : undefined;
	const search = async () => {
		const wanted = text.trim();
		if (wanted === "" || action.pending) return;
		const only = device.trim();
		const answer = await action.run((ctx) =>
			query.search({ query: wanted, limit: RESULT_LIMIT, ...(only === "" ? {} : { device: only }) }, ctx),
		);
		if (answer.kind === "done") setFound({ stale, messages: answer.value.messages });
	};
	return (
		<Fold id="search" title={t("foldSearch")} open={open} onChange={onChange}>
			{open ? (
				<>
					<RowNote>{t("searchNote")}</RowNote>
					<RowList>
						<InputRow
							data={{ "data-chronicle-query": "" }}
							label={t("query")}
							description={t("queryHint")}
							value={text}
							onChange={(value) => setText(value.slice(0, QUERY_MAX))}
							onSubmit={() => void search()}
						/>
						<InputRow
							data={{ "data-chronicle-device": "" }}
							label={t("deviceFilter")}
							description={t("deviceFilterWhat")}
							placeholder={ownDevice}
							value={device}
							onChange={(value) => setDevice(value.slice(0, DEVICE_MAX))}
							onSubmit={() => void search()}
						/>
						<ActionRow
							Icon={SearchIcon}
							data={{ "data-chronicle-search": "" }}
							disabled={text.trim() === "" || action.pending}
							label={t("searchAct")}
							onChoose={() => void search()}
						/>
					</RowList>
					<ErrorLine text={action.error} />
					{results?.length === 0 ? <RowNote>{t("noResults")}</RowNote> : null}
					{results === undefined || results.length === 0 ? null : <ResultList query={query} results={results} />}
					{results?.length === RESULT_LIMIT ? <RowNote>{t("limited", RESULT_LIMIT)}</RowNote> : null}
				</>
			) : null}
		</Fold>
	);
}

function ResultList({ query, results }: { readonly query: Query; readonly results: readonly Message[] }) {
	const { t } = useMessages(words);
	const nameOf = useSessionNames(results.map((message) => message.session));
	const [picked, setPicked] = useState<string>();
	return (
		<ul className={styles.messages} data-chronicle-results="">
			{results.map((message) => {
				const key = keyOf(message);
				const open = picked === key;
				return (
					<MessageItem key={key} message={message} session={nameOf(message.session)}>
						<RowList>
							<ActionRow
								data={{ "data-chronicle-around-toggle": "" }}
								label={t(open ? "aroundHide" : "around")}
								onChoose={() => setPicked(open ? undefined : key)}
							/>
						</RowList>
						{open ? <Around message={message} query={query} session={nameOf(message.session)} /> : null}
					</MessageItem>
				);
			})}
		</ul>
	);
}

type AroundProps = { readonly message: Message; readonly query: Query; readonly session: string };

function Around({ message, query, session: name }: AroundProps) {
	const { t } = useMessages(words);
	const { overlap, error } = useAction(query);
	const [messages, setMessages] = useState<readonly Message[]>();
	const { device, session, conversation, entry } = message;
	useEffect(() => {
		let current = true;
		void overlap((ctx) => query.read({ device, session, conversation, entry, radius: AROUND_RADIUS }, ctx)).then((found) => {
			if (current && found.kind === "done") setMessages(found.value.messages);
		});
		return () => {
			current = false;
		};
	}, [overlap, query, device, session, conversation, entry]);
	if (error !== undefined) return <ErrorLine text={error} />;
	if (messages === undefined) return <RowNote>{t("loading")}</RowNote>;
	if (messages.length === 0) return <RowNote>{t("gone")}</RowNote>;
	return (
		<>
			<RowHeading>{t("aroundTitle")}</RowHeading>
			<ul className={styles.messages} data-chronicle-around="">
				{messages.map((each) => (
					<MessageItem key={keyOf(each)} current={each.entry === entry} message={each} session={name} />
				))}
			</ul>
		</>
	);
}

type MessageItemProps = {
	readonly message: Message;
	readonly session: string;
	readonly current?: boolean;
	readonly children?: ReactNode;
};

/** 归档消息按纯文本显示，不解析 Markdown、链接或 HTML。 */
function MessageItem({ message, session, current = false, children }: MessageItemProps) {
	const { t } = useMessages(words);
	const source = t("source", t(message.role), message.at, message.device, session);
	return (
		<li aria-current={current ? "true" : undefined}>
			<RowNote>
				<span className={styles.wrap}>{current ? t("joined", t("match"), source) : source}</span>
			</RowNote>
			<p className={styles.text} dir="auto">
				{message.text}
			</p>
			{children}
		</li>
	);
}

function keyOf({ device, session, conversation, entry }: Message): string {
	return JSON.stringify([device, session, conversation, entry]);
}

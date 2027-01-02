import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import { HistoryIcon, MenuBookIcon, thingPage } from "@earendil-works/pi-roam/v1/web";
import { connectionWords } from "./connections-view.tsx";
import { Archive, messages } from "./contract.ts";
import { BrowsePage, BrowseView, placeRoute } from "./page.tsx";
import { Browse, browseMessages } from "./page-kind.ts";
import { words as pageWords } from "./page-shared.tsx";
import { ArchiveSettings, words } from "./settings.tsx";

export default defineFacet((_host, self) => {
	thingPage(self, Archive, {
		title: messages.message("title"),
		icon: HistoryIcon,
		views: [],
		configuration: true,
		// 全局只有一份档案，权限由会话授权决定，因此不提供共享、移动和删除。
		face: { share: false, manage: [] },
		settings: { component: ArchiveSettings },
	});
	// 侧栏自动列出有视图的对象，并按名称排序。种子名称“编年史”使入口排在“定时任务”之后。
	thingPage(self, Browse, {
		title: browseMessages.message("title"),
		icon: MenuBookIcon,
		views: [{ id: BrowseView, title: browseMessages.message("title"), area: "main", component: BrowsePage, route: placeRoute }],
		face: { share: false, manage: [] },
	});
	self.contribute(Translations, [
		...messages.translations,
		...browseMessages.translations,
		...words.translations,
		...pageWords.translations,
		...connectionWords.translations,
	]);
});

import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import { HistoryIcon, thingPage } from "@earendil-works/pi-roam/v1/web";
import { Archive, messages } from "./contract.ts";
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
	self.contribute(Translations, [...messages.translations, ...words.translations]);
});

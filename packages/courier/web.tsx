import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import { InboxIcon, thingPage } from "@earendil-works/pi-roam/v1/web";
import { Inbox, messages } from "./contract.ts";
import { InboxSettings, words } from "./settings.tsx";

export default defineFacet((_host, self) => {
	thingPage(self, Inbox, {
		title: messages.message("title"),
		icon: InboxIcon,
		views: [],
		configuration: true,
		// 全局只有一个信箱，代理的权限由授权会话决定，因此不提供共享、移动和删除。
		face: { share: false, manage: [] },
		settings: { component: InboxSettings },
	});
	self.contribute(Translations, [...messages.translations, ...words.translations]);
});

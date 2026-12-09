// The management page: the environment list and the create/edit form of
// data/ui/index.html. Everything from the service is set as text, never HTML.
import {
	AGAIN,
	type Api,
	createApi,
	createBody,
	type Environment,
	type EnvironmentEvent,
	type EnvironmentForm,
	type Exit,
	editBody,
	environmentPath,
	errorText,
	isId,
	launch,
	type ProxyForm,
	proxyForm,
	proxyLabel,
	readEvents,
	request,
	ServiceLost,
	splitProxy,
	takeToken,
} from "./logic.js";

const $ = <T extends HTMLElement = HTMLElement>(id: string) =>
	document.getElementById(id) as T;
const input = (id: string) => $<HTMLInputElement>(id);

function element<K extends keyof HTMLElementTagNameMap>(
	tag: K,
	props: Partial<HTMLElementTagNameMap[K]> = {},
	...children: (Node | string)[]
): HTMLElementTagNameMap[K] {
	const node = Object.assign(document.createElement(tag), props);
	node.append(...children);
	return node;
}

const button = (text: string, onclick: () => void, props = {}) =>
	element("button", {
		type: "button",
		className: "btn",
		textContent: text,
		onclick,
		...props,
	});

const STATES = {
	stopped: "已停止",
	starting: "启动中",
	running: "运行中",
	stopping: "关闭中",
};
const SYSTEMS: Record<string, string> = {
	macos: "macOS",
	windows: "Windows",
	linux: "Linux",
};
const VERDICTS = {
	same: "是",
	"ip-changed": "是（只有出口 IP 变了）",
	moved: "否：国家或时区变了，不能启动，请新建环境",
};

let api: Api;
let environments: Environment[] = [];
let unreadable: { id: string; error: string }[] = [];
/** Newer than the identity's exit: from a launch, a check or an event. */
const exits = new Map<string, Exit>();
const busy = new Set<string>();
/** The environment the form edits, as it was when opened; null creates one. */
let opened: Environment | null = null;
/** One list of events for each list request in flight. */
const loading = new Set<EnvironmentEvent[]>();
let loads = 0;
/** Counts the forms opened and closed: an answer for an earlier one is dropped. */
let form = 0;

const time = (value: string | null) =>
	value ? new Date(value).toLocaleString("zh-CN") : "从未";
const place = (exit: Exit) => `${exit.country} · ${exit.timezone}`;
const nameOf = (id: string) =>
	environments.find((environment) => environment.id === id)?.name || id;

function showError(error: unknown) {
	if (error instanceof ServiceLost) return lost();
	$("error").textContent = errorText(error);
	$("error").hidden = false;
}

function lost() {
	$("lost").textContent = AGAIN;
	$("lost").hidden = false;
}

function notice(text: string) {
	const box = element("div", { className: "note" }, element("span", {}, text));
	box.append(button("知道了", () => box.remove()));
	$("notices").append(box);
}

/** Run an action, one at a time per `key`, its failure shown. */
async function act(key: string, work: () => Promise<void>) {
	if (busy.has(key)) return;
	busy.add(key);
	$("error").hidden = true;
	render();
	try {
		await work();
	} catch (error) {
		showError(error);
	} finally {
		busy.delete(key);
		render();
	}
}

let dialogs: Promise<unknown> = Promise.resolve();

/** A confirmation in the page; one waits for the one before it. */
function confirmDialog(
	title: string,
	text: string,
	items: string[],
	ok: string,
): Promise<boolean> {
	const answer = dialogs.then(
		() =>
			new Promise<boolean>((resolve) => {
				const dialog = $<HTMLDialogElement>("confirm");
				$("confirm-title").textContent = title;
				$("confirm-text").textContent = text;
				$("confirm-items").replaceChildren(
					...items.map((item) => element("li", { className: "mono" }, item)),
				);
				$("confirm-ok").textContent = ok;
				dialog.returnValue = "";
				dialog.addEventListener(
					"close",
					() => resolve(dialog.returnValue === "ok"),
					{ once: true },
				);
				dialog.showModal();
			}),
	);
	dialogs = answer;
	return answer;
}

async function load() {
	const events: EnvironmentEvent[] = [];
	const sequence = ++loads;
	loading.add(events);
	try {
		const answer = await api<{
			environments: Environment[];
			unreadable: typeof unreadable;
		}>("GET", "/api/environments");
		// The service reports an interrupted creation once, so it is kept here.
		for (const { id, error } of answer.unreadable)
			if (id.startsWith(".new-")) notice(error);
		if (sequence !== loads) return;
		environments = answer.environments;
		unreadable = answer.unreadable.filter(({ id }) => !id.startsWith(".new-"));
		// The answer may be older than an event that arrived while it came.
		for (const event of events) apply(event);
	} finally {
		loading.delete(events);
	}
	render();
}

function apply(event: EnvironmentEvent): boolean {
	const environment = environments.find(({ id }) => id === event.id);
	if (!environment) return false;
	environment.state = event.state;
	if (event.exit) exits.set(event.id, event.exit);
	return true;
}

function onEvent(event: EnvironmentEvent) {
	for (const events of loading) events.push(event);
	const known = apply(event);
	// A list already on its way may be older than the change.
	if (event.change || (!known && !loading.size)) load().catch(showError);
	if (event.warning) {
		let warning = event.warning;
		for (const { id } of environments)
			warning = warning.replaceAll(id, `「${nameOf(id)}」`);
		notice(warning);
	}
	render();
}

function start(id: string) {
	return act(id, async () => {
		const result = await launch(api, id, (keys) =>
			confirmDialog(
				`启动「${nameOf(id)}」前请确认`,
				"这台 Mac 上有些信息和上次不同，网站会看到下面这些项变了。确认后按新值启动。",
				keys,
				"确认并启动",
			),
		);
		if (!result) return;
		exits.set(id, result.exit);
		await load();
	});
}

// A key of its own: a launch still in flight must not swallow its stop.
const stop = (id: string) =>
	act(`stop ${id}`, async () => {
		await api("POST", environmentPath(id, "stop"));
		await load();
	});

const remove = (id: string) =>
	act(id, async () => {
		const confirmed = await confirmDialog(
			`删除「${nameOf(id)}」`,
			"这个环境连同它的 Cookie 和登录状态会移到废纸篓。运行中的环境不能删除。",
			[],
			"移到废纸篓",
		);
		if (!confirmed) return;
		await api("DELETE", environmentPath(id));
		await load();
	});

function row(environment: Environment) {
	const { id, state, proxy } = environment;
	const working = busy.has(id);
	const actions = element("div", { className: "row actions" });
	actions.append(
		state === "stopped"
			? button("启动", () => start(id), {
					className: "btn primary",
					disabled: working,
				})
			: button("关闭", () => stop(id), { disabled: busy.has(`stop ${id}`) }),
		button("编辑", () => openForm(environment)),
		button("删除", () => remove(id), {
			disabled: working || state !== "stopped",
			title: state === "stopped" ? "" : "运行中的环境不能删除",
		}),
	);
	const tr = element(
		"tr",
		{},
		element(
			"td",
			{},
			element("div", {}, environment.name),
			element("div", { className: "hint" }, environment.memo),
		),
		element("td", { className: proxy ? "mono" : "" }, proxyLabel(proxy)),
	);
	const exit = exits.get(id) ?? environment.exit;
	tr.append(
		element(
			"td",
			{},
			element("div", { className: "mono" }, exit.ip),
			element("div", {}, place(exit)),
		),
		element("td", {}, SYSTEMS[environment.os] ?? environment.os),
		element("td", {}, time(environment.lastUsedAt)),
		element(
			"td",
			{},
			element(
				"span",
				{ className: "status" },
				element("span", {
					className: state === "running" ? "dot on" : "dot",
				}),
				STATES[state],
			),
		),
		element("td", {}, actions),
	);
	tr.dataset.id = id;
	tr.dataset.state = state;
	return tr;
}

function render() {
	const running = environments.filter(({ state }) => state === "running");
	$("count").textContent =
		`${environments.length} 个环境 · ${running.length} 个运行中`;
	const query = input("search").value.trim().toLowerCase();
	$("rows").replaceChildren(
		...environments
			.filter(({ name, memo }) =>
				`${name}\n${memo}`.toLowerCase().includes(query),
			)
			.map(row),
	);
	$("unreadable").hidden = !unreadable.length;
	$("unreadable-rows").replaceChildren(
		...unreadable.map(({ id, error }) =>
			element(
				"li",
				{},
				element("span", {}, element("code", {}, id), ` ${error}`),
				...(isId(id)
					? [button("删除", () => remove(id), { disabled: busy.has(id) })]
					: []),
			),
		),
	);
	renderForm();
}

/** The parts of the form that follow the environment's state, not its fields. */
function renderForm() {
	const current = environments.find(({ id }) => id === opened?.id);
	const stopped = !opened || current?.state === "stopped";
	$<HTMLFieldSetElement>("proxy-fields").disabled = !stopped;
	$("proxy-locked").hidden = stopped;
	input("canvas-noise").disabled = !stopped;
	$("canvas-locked").hidden = stopped;
	const saving = busy.has("save");
	$<HTMLButtonElement>("save").disabled = saving;
	// A save closes the form when it ends, so no other form is opened meanwhile.
	$<HTMLButtonElement>("back").disabled = saving;
	$<HTMLButtonElement>("cancel").disabled = saving;
	$<HTMLButtonElement>("save-start").disabled = saving || !stopped;
	$("saving").hidden = !saving;
	$<HTMLButtonElement>("check").disabled = busy.has("check");
}

function proxyInputs(): ProxyForm {
	const scheme = document.querySelector<HTMLInputElement>(
		'input[name="scheme"]:checked',
	)?.value as ProxyForm["scheme"];
	return {
		scheme,
		host: input("host").value,
		port: input("port").value,
		username: input("username").value,
		password: input("password").value,
	};
}

function fillProxy(proxy: ProxyForm) {
	const radio = document.querySelector<HTMLInputElement>(
		`input[name="scheme"][value="${proxy.scheme}"]`,
	);
	if (radio) radio.checked = true;
	for (const key of ["host", "port", "username", "password"] as const)
		input(key).value = proxy[key];
	$("endpoint").hidden = proxy.scheme === "direct";
	$("paste-error").hidden = true;
}

function formValues(): EnvironmentForm {
	return {
		name: input("name").value,
		memo: input("memo").value,
		proxy: proxyInputs(),
		os: $<HTMLSelectElement>("os").value,
		locale: input("locale").value.trim(),
		width: input("width").value,
		height: input("height").value,
		canvasNoise: input("canvas-noise").checked,
	};
}

function details(list: string, entries: [string, string][]) {
	$(list).replaceChildren(
		...entries.flatMap(([term, value]) => [
			element("dt", {}, term),
			element("dd", {}, value),
		]),
	);
}

function openForm(environment: Environment | null) {
	form++;
	opened = environment && structuredClone(environment);
	$<HTMLFormElement>("form").reset();
	$("error").hidden = true;
	$("list-view").hidden = true;
	$("form-view").hidden = false;
	$("form-title").textContent = environment ? "编辑环境" : "新建环境";
	$("save").textContent = environment ? "保存" : "创建";
	$("save-start").textContent = environment ? "保存并启动" : "创建并启动";
	$("identity-options").hidden = !!environment;
	$("saved").hidden = !environment;
	$("password-hint").hidden = !environment;
	$("system-proxies").replaceChildren();
	$("exit").replaceChildren();
	input("name").value = environment?.name ?? "";
	input("memo").value = environment?.memo ?? "";
	input("canvas-noise").checked = environment?.canvasNoise ?? false;
	fillProxy(proxyForm(environment?.proxy ?? false));
	if (environment) {
		details("identity", [
			["系统", SYSTEMS[environment.os] ?? environment.os],
			["国家", environment.exit.country],
			["时区", environment.exit.timezone],
			["创建时出口", environment.exit.ip],
			["创建于", time(environment.createdAt)],
		]);
		$("data-path").textContent = `environments/${environment.id}/user-data`;
	}
	renderForm();
}

function closeForm() {
	form++;
	opened = null;
	$("form-view").hidden = true;
	$("list-view").hidden = false;
	// A password typed and not saved does not stay in the page.
	$<HTMLFormElement>("form").reset();
}

function leaveForm() {
	closeForm();
	load().catch(showError);
}

function save(andStart: boolean) {
	if (!$<HTMLFormElement>("form").reportValidity()) return;
	// The fields do not hold what was pasted, and may still say direct.
	if (!$("paste-error").hidden)
		return showError(new Error("粘贴的代理地址没有填入，请先填好代理字段。"));
	const editing = opened;
	return act("save", async () => {
		const values = formValues();
		const patch = editing && editBody(editing, values);
		const saved = editing
			? await api<Environment>("PATCH", environmentPath(editing.id), patch)
			: await api<Environment>("POST", "/api/environments", createBody(values));
		// A new proxy's exit is not the one last seen.
		if (patch?.proxy !== undefined) exits.delete(saved.id);
		closeForm();
		await load();
		if (andStart) void start(saved.id);
	});
}

function checkExit() {
	const id = opened?.id;
	if (!id) return;
	return act("check", async () => {
		$("exit").replaceChildren();
		const exit = await api<Exit & { verdict: keyof typeof VERDICTS }>(
			"POST",
			environmentPath(id, "check"),
		);
		exits.set(id, exit);
		if (opened?.id !== id) return;
		details("exit", [
			["出口 IP", exit.ip],
			["国家", exit.country],
			["时区", exit.timezone],
			["与身份一致", VERDICTS[exit.verdict]],
		]);
	});
}

/**
 * Pasted into the one field, an address fills the parts. The field is emptied
 * either way: it is not a password field, and the text may hold one.
 */
function paste(text: string) {
	input("paste").value = "";
	if (!text.trim()) return;
	const { scheme } = proxyInputs();
	const parts = splitProxy(text, scheme === "direct" ? "http" : scheme);
	if (parts) fillProxy(parts);
	else $("paste-error").hidden = false;
}

function systemProxy() {
	const asked = form;
	return act(`system ${asked}`, async () => {
		const { proxies } = await api<{
			proxies: { scheme: "http" | "socks5"; host: string; port: number }[];
		}>("GET", "/api/system-proxy");
		if (form !== asked) return;
		const fill = ({ scheme, host, port }: (typeof proxies)[number]) =>
			fillProxy({
				scheme,
				host,
				port: String(port),
				username: "",
				password: "",
			});
		if (proxies.length === 1) fill(proxies[0]);
		$("system-proxies").replaceChildren(
			...(proxies.length === 0
				? [element("span", { className: "hint" }, "系统没有开启代理。")]
				: proxies.length === 1
					? []
					: proxies.map((proxy) =>
							button(`${proxy.scheme}://${proxy.host}:${proxy.port}`, () =>
								fill(proxy),
							),
						)),
		);
	});
}

let stream: AbortController | null = null;
let token = "";

/** The event stream, then the list, so no change falls between them. */
async function connect() {
	if (stream) return;
	const controller = new AbortController();
	stream = controller;
	const ended = () => {
		if (!controller.signal.aborted) lost();
	};
	try {
		const events = await request(
			(path, init) => fetch(path, { ...init, signal: controller.signal }),
			token,
			"GET",
			"/api/events",
		);
		if (!events.body) throw new ServiceLost();
		readEvents(events.body, onEvent).then(ended, ended);
	} catch (error) {
		if (controller.signal.aborted) return;
		throw error;
	}
	await load();
}

// A hidden tab holds no stream: each takes one of the few connections the
// browser allows this origin, which every tab shares.
function visibility() {
	if (!document.hidden) return connect().catch(showError);
	stream?.abort();
	stream = null;
}

async function main() {
	const taken = await takeToken({
		location,
		history,
		storage: () => sessionStorage,
		fetcher: fetch,
	});
	if (!taken) throw new ServiceLost();
	token = taken;
	api = createApi((...args) => fetch(...args), token);

	$("new").onclick = () => openForm(null);
	$("back").onclick = leaveForm;
	$("cancel").onclick = leaveForm;
	$("paste-dismiss").onclick = () => {
		$("paste-error").hidden = true;
	};
	// Fields filled by hand answer a paste that failed.
	$("endpoint").oninput = () => {
		$("paste-error").hidden = true;
	};
	$("save-start").onclick = () => save(true);
	$("form").onsubmit = (event) => {
		event.preventDefault();
		void save(false);
	};
	$("check").onclick = checkExit;
	$("system-proxy").onclick = systemProxy;
	input("search").oninput = render;
	input("paste").onchange = () => paste(input("paste").value);
	input("paste").onpaste = (event) => {
		event.preventDefault();
		paste(event.clipboardData?.getData("text") ?? "");
	};
	for (const radio of document.getElementsByName("scheme"))
		radio.onchange = () => {
			$("endpoint").hidden = proxyInputs().scheme === "direct";
			$("paste-error").hidden = true;
		};

	document.addEventListener("visibilitychange", visibility);
	await (document.hidden ? load() : connect());
	$("list-view").hidden = false;
}

main().then(
	() => {
		$("connecting").hidden = true;
	},
	(error) => {
		$("connecting").hidden = true;
		showError(error);
	},
);

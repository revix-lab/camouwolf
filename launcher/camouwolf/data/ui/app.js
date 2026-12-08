// Exchanges the one-time code `camouwolf ui` put in the fragment for the
// service's token, kept in sessionStorage only, and drops the fragment from
// the address bar and the history.
const TOKEN_KEY = "camouwolfToken";

async function token() {
	const code = new URLSearchParams(location.hash.slice(1)).get("code");
	history.replaceState(null, "", location.pathname);
	if (code) {
		const response = await fetch("/api/session", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ code }),
		});
		if (response.ok) {
			sessionStorage.setItem(TOKEN_KEY, (await response.json()).token);
		}
	}
	return sessionStorage.getItem(TOKEN_KEY);
}

async function main() {
	const status = document.getElementById("status");
	const value = await token();
	const health =
		value &&
		(await fetch("/api/health", { headers: { "X-Camouwolf-Token": value } }));
	status.textContent = health?.ok
		? "The Camouwolf service is running."
		: "Run `camouwolf ui` to open this page.";
}

main();

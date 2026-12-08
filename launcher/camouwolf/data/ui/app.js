// Exchanges the one-time code `camouwolf ui` put in the fragment for the
// service's token, kept in sessionStorage only, and drops the fragment from
// the address bar and the history.
const TOKEN_KEY = "camouwolfToken";
const AGAIN = "Could not reach the Camouwolf service. Run `camouwolf ui` again.";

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
	const value = await token();
	const health =
		value &&
		(await fetch("/api/health", { headers: { "X-Camouwolf-Token": value } }));
	return health?.ok ? "The Camouwolf service is running." : AGAIN;
}

const status = document.getElementById("status");
main().then(
	(message) => {
		status.textContent = message;
	},
	() => {
		status.textContent = AGAIN;
	},
);

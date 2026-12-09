import { serviceStatus } from "dcodebrowser/dcodebrowser/service-cli.js";

const [root] = process.argv.slice(2);
if (!root) throw new Error("Expected an isolated service root");
const status = await serviceStatus(root);
process.stdout.write(
	JSON.stringify({
		state: status.state,
		port: status.state === "running" ? status.service.port : undefined,
	}),
);

# Browser protocol tests

These Vitest tests exercise DCodeBrowser’s input and browser protocol patches
through the public launcher. See the [workspace test instructions](../README.md).
To run this project alone after building the launcher:

```sh
DCODEBROWSER_EXECUTABLE_PATH=/path/to/dcodebrowser pnpm exec vitest run --project protocols
```

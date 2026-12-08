# Browser protocol tests

These Vitest tests exercise Camouwolf’s input and browser protocol patches
through the public launcher. See the [workspace test instructions](../README.md).
To run this project alone after building the launcher:

```sh
CAMOUWOLF_EXECUTABLE_PATH=/path/to/camouwolf pnpm exec vitest run --project protocols
```

# PiES module template

Copy this folder into your own package and change its package name, panel kind and panel id. Add the package to the PiES workspace and to the dependencies of the browser and/or desktop application. Build the module before building that application. Do not add it to the built-in panel list: Theia loads its frontend extension, and `registerPiesPanel` supplies the widget, side tab and PiES menu command.

The template uses only the public module SDK. Tests can import `createMockPiesApi` from `@pies/theia-extension/lib/browser/module-sdk/mock` without starting Theia or Python. The repository's `scripts/test-modules.mjs` demonstrates immutable snapshots, focused subscriptions and stale-edit rejection.

This is a build-time extension package. Runtime installation of untrusted modules is outside the current scope. See [the module author guide](../../docs/module-api.md) for the API, lifecycle and compatibility policy.

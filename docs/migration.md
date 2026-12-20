# Moving a TypeSOL project to TypeHelm

You can try the compiler without editing your program. Build the [TypeHelm checkout](../README.md#try-the-compiler)
next to your project. From your project directory, run the following commands.

```sh
node ../TypeHelm/dist/bin.js check
node ../TypeHelm/dist/bin.js build
```

Build locally with the [tested toolchain](../README.md#quick-start). Before changing anything, save your
previous build manifest and back up your program keypair privately. Keep the original compiler and source
commit if you need to reproduce an existing deployment.

## Switch the project when ready

If your project already imports `typesol`, you can keep those imports and your existing config.
Replace the old compiler dependency with the npm alias below. Run the tests before committing the lockfile.

```sh
npm install --save-dev --save-exact typesol@npm:@typehelm/cli@0.52.0-beta.3
npx --no-install typesol check
npm test
```

To switch to the new names, remove the old compiler dependency and follow these steps.

1. Rename `typesol.json` to `typehelm.json`. Keep the programs and addresses unchanged. The CLI rejects a directory containing both files.
2. Run `npm install --save-dev --save-exact typehelm@npm:@typehelm/cli@0.52.0-beta.3` or install the built checkout with `npm install -D typehelm@file:../TypeHelm`. Update any scripts and editor settings that refer to the old package.
3. Change program imports to `"typehelm"` and test imports to `"typehelm/testing"`. Update the editor plugin to `"typehelm/ts-plugin"` if you use it.
4. Run `npx --no-install typehelm check`, `npx --no-install typehelm build` and your project tests. Compare the binary and IDL to the versions you saved.

The local package also provides the `typesol` command. Use one compiler package per project to avoid conflicting CLI links.
For older projects, the CLI still reads `typesol.json` and accepts imports from `"typesol"`.

## What changes in a build

When any source imports `"typehelm"`, the C header, IDL description and fixed-layout documentation identify TypeHelm.
The generated client uses the IDL's label in its comments. Account layouts and instruction data stay the same.
Programs using only legacy imports keep their original labels. TypeHelm reads both IDL descriptions.
Regenerate clients with TypeHelm before using the new IDLs. Older generators may only recognize
`Built with TypeSOL` when decoding fixed layouts. The build manifest identifies the compiler package separately from its version.

The runtime keeps the `TypeSOL:` log prefix and the original runtime filenames so the rename alone does not
change deployed bytecode. Docker runs the native TypeHelm compiler for both import names. Existing TypeSOL projects need no
source edits. For a historical deployment, keep the original manifest, source and release record.
The [CLI reference](cli.md#build---docker-and-verify---docker) explains compiler selection.

## Environment variables

The CLI reads `TYPEHELM_SBF_SDK`, `TYPEHELM_TOOLCHAIN`, `TYPEHELM_RPC_TIMEOUT`, `TYPEHELM_DOCKER_CPUS` and
`TYPEHELM_DOCKER_MEMORY`. The corresponding `TYPESOL_` names still work. When both are set, the TypeHelm value wins.

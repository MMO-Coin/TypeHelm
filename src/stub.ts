/**
 * `import ... from "typehelm"` in TypeHelm programs is for the compiler and the type checker: the declarations live in
 * lib/typesol.d.ts and the code is compiled to SBF by `typehelm build`. Running it under Node is a mistake.
 */
throw new Error('"typehelm" programs are compiled to Solana SBF with `typehelm build`; they do not run in Node.js.');
export {};

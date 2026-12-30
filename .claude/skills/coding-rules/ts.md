# TypeScript and JavaScript

1. No new `any`, non-null `!` or `as` cast that only silences the compiler. Narrow the type, or check the value.
2. Ask the value or syntax tree, not its printed string. Do not detect errors or types by matching formatted output.
3. Handle "unknown" on its own: `NaN`, `Infinity` and `undefined` must not fall through a comparison as if it were `false`.
4. A number as text may have an exponent (`1e-7`), and integers past 2^53 lose precision.
5. Compare floating-point results with a tolerance that scales with their size. Do not replace an exact result with a floating one, or let a tolerance turn a nonzero value into zero.
6. Guard a call into a library that input from outside can make throw.
7. Translate or convert only what the target supports; check that it can read what you write.
8. Await or return every promise. No floating promises.
9. Run the project's type check, linter and formatter on the files you changed, if it has them.

---
name: coding-rules
description: Shared code quality rules, preloaded by coding and reviewing agents. Language guides lie next to this file.
user-invocable: false
---

# Coding rules

The repository's own rules (AGENTS.md, CLAUDE.md, contributing guide, linter config) win over these.

1. Before you change code, read it and its callers. A change to a shared function changes every caller.
2. Reuse the helper, type or pattern that is already there.
3. Make the smallest change that does the task properly, in the style of the code around it. No unrelated edits, unused options or abstractions with one use.
4. Fix the cause, for every input that reaches it, not only the listed examples.
5. Do not special-case the tests or detect that code runs under test.
6. Check input from outside. Do not swallow errors, and do not show users raw internal error text.
7. Do not hand-edit generated files; change the generator or its overrides.
8. Add a changelog entry if the project keeps one. It says which input now gives which result; run each example it names.
9. A result can depend on more than the input: stored or assigned values, declarations, settings, and names that shadow built-ins. Read them, and test with them.
10. Bound the work that input from outside can cause: a call or recursion must not hang or exhaust memory, and a size limit counts exponents and expanded results, not only the input's length. Time a new check on a common path with large inputs.

Language guides apply on top. They are chosen from the file names: `node <this skill's directory>/guides.mjs <file>...` prints those that fit.
